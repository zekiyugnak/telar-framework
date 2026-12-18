'use strict';
// Only paths that the old and the repaired reviewer roster classify the same way.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ALL_ON, ALLOW_ALL, SANDBOX, userSettings, project } = require('./fixtures/review-harness'); // also moves HOME into a sandbox
const { select } = require('../../scripts/tl-telar-review-select');
const { loadModels } = require('../../scripts/tl-telar-models');
const { resolveRoster } = require('../../scripts/tl-telar-reviewer-roster');

/** The settings of a project with the given permissions; every provider is on for the user. */
const modelsFor = (settings) => loadModels(project({ settings }).dir);
const BOTH = modelsFor(ALLOW_ALL);
const CODEX = modelsFor({ allow: { codex: ['read'] } });
const GEMINI = modelsFor({ allow: { gemini: ['read'] } });
const NONE = modelsFor(null);
const names = (out) => out.reviewers.map((reviewer) => reviewer.family);
const choose = (options) => select({ writer: 'claude', models: BOTH, paths: ['src/util.ts'], ...options });
const families = (options) => names(choose(options));

test('three risk levels and the writers', () => {
  const expected = {
    small: { claude: ['sol'], gpt: ['opus'], gemini: ['opus'], opus: ['sol'], sol: ['opus'], carbon: ['opus'] },
    normal: { claude: ['opus'], gpt: ['opus'], gemini: ['opus'], opus: ['opus'], sol: ['opus'], carbon: ['opus'] },
    risky: { claude: ['opus', 'sol'], gpt: ['opus', 'carbon'], gemini: ['opus', 'sol'], opus: ['opus', 'sol'], sol: ['opus', 'carbon'], carbon: ['opus', 'sol'] },
  };
  for (const [risk, writers] of Object.entries(expected)) {
    for (const [writer, reviewers] of Object.entries(writers)) {
      const out = choose({ risk, writer });
      assert.deepEqual(names(out), reviewers, `${risk} ${writer}`);
      assert.ok(out.reviewers.every((reviewer) => reviewer.effort === 'high'));
      assert.deepEqual([out.risk, out.raised, out.warnings], [risk, false, []]);
    }
  }
});

test('risky code is never reviewed by a model of the provider that wrote it', () => {
  for (const writer of ['sol', 'astra', 'gpt']) {
    for (const models of [CODEX, NONE]) {
      const out = choose({ risk: 'risky', writer, models });
      assert.deepEqual(names(out), ['opus', 'opus'], writer);
      assert.match(out.warnings.join(), /^no_second_family/);
      assert.deepEqual(out.skipped.map(({ family, errorClass }) => [family, errorClass]), [['sol', 'same_family'], ['carbon', 'not_permitted']]);
    }
    assert.deepEqual(names(choose({ risk: 'risky', writer, models: GEMINI })), ['opus', 'carbon']);
    assert.deepEqual(names(choose({ risk: 'risky', writer, third: 'astra' })), ['opus', 'carbon'], 'nor as the third reviewer');
  }
  assert.deepEqual(names(choose({ risk: 'risky', writer: 'neon', third: 'carbon' })), ['opus', 'sol']);
  // A preference for the writer's other models changes nothing.
  const astra = modelsFor({ ...ALLOW_ALL, roles: { reviewer: ['astra:high', 'sol:high'] } });
  assert.deepEqual(names(choose({ risk: 'risky', writer: 'sol', models: astra })), ['opus', 'opus']);
  assert.deepEqual(names(choose({ risk: 'risky', models: astra })), ['opus', 'astra']);
});

test('Pi selects independent eligible families, never Claude, and gives all required rubrics', () => {
  const paths = ['src/auth/session.ts'];
  const ready = choose({ risk: 'normal', writer: 'sol', host: 'pi', paths });
  assert.deepEqual(ready.reviewers, [{ family: 'carbon', effort: 'high', via: 'script' }]);
  assert.equal(ready.risk, 'risky');
  assert.deepEqual(ready.rubrics.carbon, [...new Set(resolveRoster(paths, undefined, { riskTier: 'critical' }).reviewers.map(entry => entry.rubric))]);
  assert.deepEqual(choose({ risk: 'risky', writer: 'sol', host: 'pi', paths, models: NONE }).reviewers, []);
  assert.deepEqual(families({ risk: 'small', writer: 'carbon', host: 'pi' }), ['sol']);
});

test('without a usable external model Claude reviews and the result says why', () => {
  const small = choose({ risk: 'small', models: NONE });
  assert.deepEqual(small.reviewers, [{ family: 'opus', effort: 'high' }]);
  assert.deepEqual(small.skipped.map(({ family }) => family), ['sol', 'carbon']);
  assert.match(small.skipped[0].error, /\{"allow":\{"codex":\["read"\]\}\}/);
  assert.deepEqual(small.warnings, []);
  const risky = choose({ risk: 'risky', models: NONE });
  assert.deepEqual(names(risky), ['opus', 'opus']);
  assert.match(risky.warnings.join(), /^no_second_family/);
  assert.deepEqual(names(choose({ risk: 'small', models: GEMINI })), ['carbon'], 'the next model of the role');
});

test('Opus stays for code by others even when the settings prefer another Claude model', () => {
  const models = modelsFor({ ...ALLOW_ALL, roles: { reviewer: ['sonnet:high'] } });
  assert.deepEqual(names(choose({ risk: 'small', models })), ['sonnet']);
  for (const risk of ['small', 'normal', 'risky']) assert.equal(names(choose({ risk, writer: 'gpt', models }))[0], 'opus');
  assert.deepEqual(names(choose({ risk: 'risky', models })), ['opus', 'opus']);
});

test('a sensitive path raises the level and nothing lowers it', () => {
  for (const file of ['src/auth/session.ts', 'supabase/migrations/x.sql']) {
    for (const risk of ['small', 'normal']) {
      const out = choose({ risk, paths: ['src/util.ts', file] });
      assert.deepEqual([out.risk, out.raised], ['risky', true]);
      assert.deepEqual(names(out), ['opus', 'sol']);
    }
    const already = choose({ risk: 'risky', paths: [file] });
    assert.deepEqual([already.risk, already.raised], ['risky', false]);
  }
  assert.equal(choose({ risk: 'risky', paths: ['README.md'] }).risk, 'risky');
});

test('small mobile and database work goes to Opus', () => {
  for (const file of ['lib/screens/home.dart', 'supabase/functions/pay/index.ts']) assert.deepEqual(families({ risk: 'small', paths: [file] }), ['opus']);
  assert.deepEqual(families({ risk: 'small', paths: ['src/util.ts'] }), ['sol']);
});

test('Opus gets every roster rubric once, Sol only the security ones', () => {
  for (const options of [{ paths: ['supabase/migrations/x.sql'] }, { paths: ['src/auth/session.ts'], defaultDomain: 'web' }]) {
    const { rubrics } = choose({ risk: 'normal', ...options });
    const roster = resolveRoster(options.paths, options.defaultDomain, { riskTier: 'critical' }).reviewers;
    assert.deepEqual(rubrics.opus, [...new Set(roster.map((reviewer) => reviewer.rubric))]);
    assert.deepEqual(rubrics.sol, roster.filter((reviewer) => reviewer.role === 'Security').map((reviewer) => reviewer.rubric));
    assert.ok(rubrics.sol.length > 0);
  }
  const { rubrics } = choose({ risk: 'risky', third: 'fable', paths: ['supabase/migrations/x.sql'] });
  assert.deepEqual(rubrics.fable, rubrics.opus, 'every Claude model');
  const unknownDomain = choose({ risk: 'normal', paths: ['src/auth/session.ts'] });
  assert.equal(unknownDomain.risk, 'risky');
  assert.ok(Array.isArray(unknownDomain.rubrics.sol));
});

test('a third reviewer is added only on request and only to risky work', () => {
  const out = choose({ risk: 'risky', third: 'carbon' });
  assert.deepEqual(out.reviewers.map(({ family, role }) => [family, role]), [['opus', undefined], ['sol', undefined], ['carbon', 'thirdReviewer']]);
  assert.deepEqual(families({ risk: 'risky', third: 'gemini' }), ['opus', 'sol', 'carbon'], 'a provider name works too');
  assert.deepEqual(families({ risk: 'normal', third: 'carbon' }), ['opus']);
  assert.deepEqual(families({ risk: 'small', third: 'carbon', paths: ['src/auth/session.ts'] }), ['opus', 'sol', 'carbon']);
  const { rubrics } = choose({ risk: 'risky', third: 'carbon', paths: ['supabase/migrations/x.sql'] });
  assert.deepEqual(rubrics.carbon, rubrics.sol);
  const without = choose({ risk: 'risky', third: 'carbon', models: CODEX });
  assert.deepEqual([names(without), without.skipped.map(({ family }) => family), without.warnings], [['opus', 'sol'], ['carbon'], []], 'nobody replaces it');
});

test('the writer can be any family, provider or alias of the catalog', () => {
  const catalog = require('../../resources/models/catalog.json');
  catalog.providers.acme = { adapter: 'codex-app-server', aliases: ['zed-ai'] };
  try {
    assert.deepEqual(families({ risk: 'risky', writer: 'zed-ai' }), ['opus', 'sol']);
    assert.throws(() => choose({ risk: 'small', writer: 'nobody' }), /opus.*claude.*codex.*gpt.*gemini.*acme.*zed-ai/);
  } finally { delete catalog.providers.acme; }
});

test('the CLI requires its inputs and reads the project setting for the third reviewer', () => {
  const from = (dir, ...args) => spawnSync(process.execPath, [require.resolve('../../scripts/tl-telar-review-select'), ...args], { cwd: dir, encoding: 'utf8' });
  for (const bad of [['--writer', 'claude', 'a.ts'], ['--risk', 'huge', '--writer', 'claude', 'a.ts'], ['--risk', 'small', 'a.ts'], ['--risk', 'small', '--writer', 'x', 'a.ts'],
    ['--risk', 'small', '--writer', 'constructor', 'a.ts'], ['--risk', 'small', '--writer', 'claude'], ['--risk', 'risky', '--writer', 'claude', '--third', 'x', 'a.ts'], ['--nope', 'a.ts']]) {
    const out = from(SANDBOX, ...bad);
    assert.equal(out.status, 3, bad.join(' '));
    assert.equal(out.stdout, '');
  }
  const reviewers = (dir) => names(JSON.parse(from(dir, '--risk', 'risky', '--writer', 'claude', 'src/util.ts').stdout));
  assert.deepEqual(reviewers(SANDBOX), ['opus', 'opus'], 'outside a repository');
  const repo = project({ settings: ALLOW_ALL });
  assert.deepEqual(reviewers(repo.dir), ['opus', 'sol'], 'permission alone does not add a third reviewer');
  repo.write('.tl-telar/models.json', JSON.stringify({ ...ALLOW_ALL, roles: { thirdReviewer: ['carbon:high'] } }));
  assert.deepEqual(reviewers(repo.dir), ['opus', 'sol', 'carbon']);
  assert.deepEqual(reviewers(path.join(repo.dir, 'src')), ['opus', 'sol', 'carbon'], 'from a subdirectory');
  userSettings(null);
  try { assert.deepEqual(reviewers(repo.dir), ['opus', 'opus'], 'without the user file'); } finally { userSettings(ALL_ON); }
  repo.git('add', '-f', '.tl-telar/models.json');
  assert.deepEqual(reviewers(repo.dir), ['opus', 'opus'], 'a setting that comes with the repository does not count');
  assert.ok(fs.existsSync(path.join(repo.dir, '.tl-telar/models.json')));
});
