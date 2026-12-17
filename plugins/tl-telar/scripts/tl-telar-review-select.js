#!/usr/bin/env node
'use strict';
/**
 * Chooses the reviewers for one change from its risk level, its author, its paths and the settings.
 * Run with --help for the usage.
 *
 * Prints { risk, raised, reviewers: [{ family, effort }], rubrics: { <family>: [path] }, skipped, warnings }.
 * --risk is required because the roster only sees file names: money or authorization logic in an
 * ordinary file is for the caller to judge. A sensitive path raises the level; nothing lowers it.
 *
 *   small   one model of another provider, or Opus for mobile and database work
 *   normal  Opus
 *   risky   Opus and one model of another provider
 *
 * Code that Claude did not write always gets Opus, and no external model reviews code from its own
 * provider. Without a usable external model Claude takes its place; `skipped` says why, and risky work
 * gets a second fresh Opus with the warning "no_second_family". The third reviewer joins risky work
 * only, on request or when roles.thirdReviewer is set (see tl-telar-models.js); it carries its role.
 */

const { parseArgs } = require('node:util');
const { gitRoot } = require('./tl-telar-review-package');
const { classify, resolveRoster } = require('./tl-telar-reviewer-roster');
const { loadModels, resolveRole, providerOf, parseModel } = require('./tl-telar-models');
const catalog = require('../resources/models/catalog.json');

const USAGE = `Usage: tl-telar-review-select.js --risk small|normal|risky --writer <family>
         [--default-domain <domain>] [--third <family>] <path>...

--writer is the family that wrote the change (${Object.keys(catalog.families).join(', ')});
claude, gpt and gemini work too. --third also takes a provider name.
Prints the risk, the reviewers and their rubrics for one change as JSON.
Exit codes: 0 selected, 3 wrong input.
`;

const ROSTER_TIERS = { small: 'trivial', normal: 'standard', risky: 'critical' };

/** A family, or for a provider name such as "gemini" the family that Telar ships for reviews. */
function familyOf(name) {
  if (Object.hasOwn(catalog.families, name)) return name;
  return catalog.roles.reviewer.models.map(parseModel).find(({ family }) => catalog.families[family].provider === providerOf(name))?.family;
}

/** `models` comes from loadModels(). Without `third` the third reviewer is the one in the settings, if any. */
function select({ risk, writer, defaultDomain, third, paths, models }) {
  if (!Object.hasOwn(ROSTER_TIERS, risk ?? '')) throw new Error('--risk must be small, normal or risky');
  const author = providerOf(writer ?? '');
  if (!author) throw new Error(`--writer must be one of: ${Object.keys(catalog.families).join(', ')}, claude, gpt, gemini`);
  const thirdFamily = third === undefined ? undefined : familyOf(third);
  if (third !== undefined && !thirdFamily) throw new Error(`unknown third reviewer: ${third}`);
  if (!paths.length) throw new Error('at least one changed path is required');

  const { domains, hasSensitive } = classify(paths, defaultDomain);
  const level = hasSensitive ? 'risky' : risk;
  const skipped = [];
  const warnings = [...models.warnings];
  /** The first usable model of a role, or undefined. */
  const external = ({ candidates }) => {
    const found = candidates.find(({ problem }) => !problem);
    for (const { family, problem } of candidates.slice(0, found ? candidates.indexOf(found) : undefined)) skipped.push({ family, errorClass: problem.errorClass, error: problem.message });
    return found && { family: found.family, effort: found.effort };
  };

  const { claudeDefault, domains: claudeDomains } = catalog.roles.reviewer;
  const opus = parseModel(claudeDefault); // not configurable: it is what makes the other rules safe
  const reviewer = resolveRole(models, 'reviewer', { exclude: author });
  const needsOpus = level === 'normal' || author !== 'claude' || domains.some((domain) => claudeDomains.includes(domain));
  let reviewers = [opus];
  if (level === 'small' && !needsOpus) reviewers = [external(reviewer) ?? reviewer.claude];
  if (level === 'risky') {
    const second = external(reviewer);
    if (!second) warnings.push('no_second_family: no model of another provider can review this, so a second fresh Opus does');
    reviewers = [opus, second ?? opus];
    const resolved = resolveRole(models, 'thirdReviewer', { choice: thirdFamily && { family: thirdFamily }, exclude: author });
    const extra = external(resolved) ?? resolved.claude;
    if (extra && !reviewers.some(({ family }) => family === extra.family)) reviewers.push({ ...extra, role: 'thirdReviewer' });
  }

  // External reviewers get the security criteria only. An unknown domain can leave that list empty.
  const roster = resolveRoster(paths, defaultDomain, { riskTier: ROSTER_TIERS[level] }).reviewers;
  const rubricsFor = ({ family }) => [...new Set(roster.filter((entry) => providerOf(family) === 'claude' || entry.role === 'Security').map((entry) => entry.rubric))];
  const rubrics = Object.fromEntries(reviewers.map((entry) => [entry.family, rubricsFor(entry)]));
  return { risk: level, raised: level !== risk, reviewers, rubrics, skipped, warnings };
}

/** The settings of the enclosing repository, if there is one. */
function currentModels() {
  let root = null;
  try { root = gitRoot(process.cwd()); } catch { /* outside a repository */ }
  return loadModels(root);
}

function main() {
  if (process.argv.includes('--help')) { process.stdout.write(USAGE); return; }
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      risk: { type: 'string' }, writer: { type: 'string' }, 'default-domain': { type: 'string' }, third: { type: 'string' },
    } });
    const { risk, writer, 'default-domain': defaultDomain, third } = values;
    process.stdout.write(`${JSON.stringify(select({ risk, writer, defaultDomain, third, paths: positionals, models: currentModels() }), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 3;
  }
}

module.exports = { select };
if (require.main === module) main();
