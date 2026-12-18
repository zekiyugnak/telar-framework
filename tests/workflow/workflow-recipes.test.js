'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planRecipe, resolveRecipe } = require('../../scripts/tl-telar-workflow-recipes');

const names = ['bug', 'hotfix', 'feature', 'planning', 'research', 'review', 'refactor', 'test', 'docs', 'dependencies', 'migration', 'recovery', 'release'];
test('Light offers the shared task recipes without imposing an execution gate', () => {
  for (const name of names) assert.equal(resolveRecipe(name).id, name);
  assert.deepEqual(planRecipe('bug', { mode: 'light' }), { beforeWrite: ['understand', 'reproduce', 'root-cause'], afterValidation: ['review', 'report'] });
  assert.deepEqual(planRecipe('planning', { mode: 'light' }).beforeWrite, ['goal', 'options', 'plan', 'critique', 'approval']);
});

test('writing orchestration keeps validation and independent review around optional registered checks', () => {
  const custom = { 'database-change': { extends: 'migration', addBefore: ['reproduce'], addAfter: ['browser-proof'] } };
  const recipe = planRecipe('database-change', { mode: 'orchestrate', custom });
  assert.deepEqual(recipe.beforeWrite, ['understand', 'plan', 'approval', 'reproduce']);
  assert.deepEqual(recipe.afterValidation, ['browser-proof', 'review', 'report']);
  assert.throws(() => planRecipe('research', { mode: 'orchestrate' }), /read-only/);
  assert.throws(() => planRecipe('bug', { mode: 'new-engine' }), /mode/);
  assert.throws(() => resolveRecipe('made-up'), /unknown recipe/);
});

test('custom recipes may add registered checks but cannot replace gates, add commands, or repeat steps', () => {
  const custom = recipe => ({ custom: { extends: 'bug', ...recipe } });
  for (const entry of [{ steps: ['fix'] }, { addBefore: ['exec-script'] }, { addBefore: ['review'] }, { addBefore: ['reproduce'] }, { addAfter: ['browser-proof', 'browser-proof'] }]) {
    assert.throws(() => resolveRecipe('custom', custom(entry)), /recipe|step/);
  }
  assert.throws(() => resolveRecipe('__proto__'), /unknown recipe/);
  assert.throws(() => resolveRecipe('bug', { bug: { extends: 'bug' } }), /reserved/);
});
