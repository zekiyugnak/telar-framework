'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { requireLocal, readRequiredText } = require('./tl-telar-review-package');
const builtin = require('../resources/workflow-recipes.json');

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const BEFORE = ['understand', 'reproduce', 'root-cause', 'contain', 'scope', 'inspect', 'characterize', 'plan', 'approval'];
const AFTER = ['browser-proof', 'review', 'release-approval', 'report', 'permanent-fix'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = message => new Error(`Invalid workflow recipe: ${message}`);

function entries(recipe, id) {
  if (!object(recipe) || Object.keys(recipe).some(key => !['extends', 'addBefore', 'addAfter'].includes(key)) || !Object.hasOwn(builtin, recipe.extends)) {
    throw invalid(`${id} must extend a built-in recipe and may only add registered checks`);
  }
  const lists = [recipe.addBefore ?? [], recipe.addAfter ?? []];
  if (lists.some((steps, i) => !Array.isArray(steps) || steps.some(step => ![BEFORE, ['browser-proof']][i].includes(step)))) {
    throw invalid(`${id} contains an unknown or misplaced step`);
  }
  const [before, after] = lists;
  const base = builtin[recipe.extends];
  if (!base.write) {
    if (before.length || after.length) throw invalid(`${id} cannot add execution checks to a read-only recipe`);
    return { id, write: false, steps: [...base.steps] };
  }
  const split = base.steps.findIndex(step => ['fix', 'build', 'verify'].includes(step));
  const review = base.steps.indexOf('review');
  const steps = [...base.steps.slice(0, split), ...before, ...base.steps.slice(split, review), ...after, ...base.steps.slice(review)];
  if (new Set(steps).size !== steps.length) throw invalid(`${id} repeats a registered step`);
  return { id, write: base.write, steps };
}

function resolveRecipe(id, custom = {}) {
  if (!object(custom)) throw invalid('custom recipes must be an object');
  const resolved = new Map();
  for (const [key, value] of Object.entries(custom)) {
    if (!ID.test(key) || Object.hasOwn(builtin, key)) throw invalid(`${key} is invalid or reserved`);
    resolved.set(key, entries(value, key));
  }
  if (resolved.has(id)) return resolved.get(id);
  if (typeof id !== 'string' || !Object.hasOwn(builtin, id)) throw invalid(`unknown recipe ${id}`);
  return { id, write: builtin[id].write, steps: [...builtin[id].steps] };
}

function planRecipe(id, { mode = 'light', custom } = {}) {
  if (!['light', 'orchestrate'].includes(mode)) throw invalid(`unknown mode ${mode}`);
  const recipe = resolveRecipe(id, custom);
  if (!recipe.write) {
    if (mode === 'orchestrate') throw invalid(`${id} is read-only; use Light or a standalone command`);
    return { beforeWrite: recipe.steps, afterValidation: [] };
  }
  const verify = recipe.steps.indexOf('verify');
  const write = recipe.steps.findIndex(step => ['fix', 'build'].includes(step));
  return { beforeWrite: recipe.steps.slice(0, write < 0 ? verify : write).filter(step => BEFORE.includes(step)), afterValidation: recipe.steps.slice(verify + 1).filter(step => AFTER.includes(step)) };
}

function readRecipes(root) {
  const name = '.tl-telar/workflow-recipes.json';
  try { fs.lstatSync(path.join(root, name)); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  requireLocal(root, name);
  const custom = JSON.parse(readRequiredText(root, name));
  resolveRecipe('feature', custom);
  return custom;
}

module.exports = { planRecipe, readRecipes, resolveRecipe };
