#!/usr/bin/env node
'use strict';
/**
 * Chooses the reviewers for one change from its risk level, its author and its paths.
 * Run with --help for the usage.
 *
 * Prints { risk, raised, reviewers: [{ family, effort }], rubrics: { <family>: [path] } }.
 * --risk is required because the roster only sees file names: money or authorization logic in an
 * ordinary file is for the caller to judge. A sensitive path raises the level; nothing lowers it.
 * The third reviewer joins risky work only, on request or with "third": "gemini" in the project's
 * .tl-telar/models.json (not if that file comes with the repository).
 */

const { parseArgs } = require('node:util');
const { gitRoot, readProjectSettings } = require('./tl-telar-review-package');
const { classify, resolveRoster } = require('./tl-telar-reviewer-roster');
const catalog = require('../resources/models/catalog.json');

const USAGE = `Usage: tl-telar-review-select.js --risk small|normal|risky --writer claude|gpt|gemini
         [--default-domain <domain>] [--third gemini] <path>...

Prints the risk, the reviewers and their rubrics for one change as JSON.
Exit codes: 0 selected, 3 wrong input.
`;

const ROSTER_TIERS = { small: 'trivial', normal: 'standard', risky: 'critical' };
const WRITERS = ['claude', 'gpt', 'gemini'];
const OPUS_DOMAINS = ['mobile', 'backend-data']; // where Opus found clearly more than Sol
const OPUS = catalog.review.normal.find((reviewer) => reviewer.family === 'opus');

function select({ risk, writer, defaultDomain, third, paths }) {
  if (!Object.hasOwn(ROSTER_TIERS, risk ?? '')) throw new Error('--risk must be small, normal or risky');
  if (!WRITERS.includes(writer)) throw new Error('--writer must be claude, gpt or gemini');
  if (third !== undefined && !Object.hasOwn(catalog.third, third)) throw new Error(`unknown third reviewer: ${third}`);
  if (!paths.length) throw new Error('at least one changed path is required');

  const { domains, hasSensitive } = classify(paths, defaultDomain);
  const level = hasSensitive ? 'risky' : risk;
  let reviewers = [...catalog.review[level]];
  const needsOpus = writer !== 'claude' || (level === 'small' && domains.some((domain) => OPUS_DOMAINS.includes(domain)));
  if (needsOpus && !reviewers.some((reviewer) => reviewer.family === 'opus')) reviewers = level === 'small' ? [OPUS] : [OPUS, ...reviewers];
  if (third && level === 'risky') reviewers.push(catalog.third[third]);

  // External reviewers get the security criteria only. An unknown domain can leave that list empty.
  const roster = resolveRoster(paths, defaultDomain, { riskTier: ROSTER_TIERS[level] }).reviewers;
  const rubricsFor = ({ family }) => [...new Set(roster.filter((entry) => family === 'opus' || entry.role === 'Security').map((entry) => entry.rubric))];
  const rubrics = Object.fromEntries(reviewers.map((reviewer) => [reviewer.family, rubricsFor(reviewer)]));
  return { risk: level, raised: level !== risk, reviewers, rubrics };
}

/** The setting of the enclosing repository, if there is one. */
function projectThird() {
  try { return readProjectSettings(gitRoot(process.cwd())).third; } catch { return undefined; }
}

function main() {
  if (process.argv.includes('--help')) { process.stdout.write(USAGE); return; }
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      risk: { type: 'string' }, writer: { type: 'string' }, 'default-domain': { type: 'string' }, third: { type: 'string' },
    } });
    const { risk, writer, 'default-domain': defaultDomain, third = projectThird() } = values;
    process.stdout.write(`${JSON.stringify(select({ risk, writer, defaultDomain, third, paths: positionals }), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 3;
  }
}

module.exports = { select };
if (require.main === module) main();
