'use strict';
// Only paths that the old and the repaired reviewer roster classify the same way.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { select } = require('../../scripts/tl-telar-review-select');
const { resolveRoster } = require('../../scripts/tl-telar-reviewer-roster');

const families = (options) => select({ writer: 'claude', ...options }).reviewers.map((reviewer) => reviewer.family);

test('three risk levels and the writers', () => {
  const paths = ['src/util.ts'];
  const expected = {
    small: { claude: ['sol'], gpt: ['opus'], gemini: ['opus'] },
    normal: { claude: ['opus'], gpt: ['opus'], gemini: ['opus'] },
    risky: { claude: ['opus', 'sol'], gpt: ['opus', 'sol'], gemini: ['opus', 'sol'] },
  };
  for (const [risk, writers] of Object.entries(expected)) {
    for (const [writer, reviewers] of Object.entries(writers)) {
      const out = select({ risk, writer, paths });
      assert.deepEqual(out.reviewers.map((reviewer) => reviewer.family), reviewers, `${risk} ${writer}`);
      assert.ok(out.reviewers.every((reviewer) => reviewer.effort === 'high'));
      assert.deepEqual([out.risk, out.raised], [risk, false]);
    }
  }
});

test('a sensitive path raises the level and nothing lowers it', () => {
  for (const file of ['src/auth/session.ts', 'supabase/migrations/x.sql']) {
    for (const risk of ['small', 'normal']) {
      const out = select({ risk, writer: 'claude', paths: ['src/util.ts', file] });
      assert.deepEqual([out.risk, out.raised], ['risky', true]);
      assert.deepEqual(out.reviewers.map((reviewer) => reviewer.family), ['opus', 'sol']);
    }
    const already = select({ risk: 'risky', writer: 'claude', paths: [file] });
    assert.deepEqual([already.risk, already.raised], ['risky', false]);
  }
  assert.equal(select({ risk: 'risky', writer: 'claude', paths: ['README.md'] }).risk, 'risky');
});

test('small mobile and database work goes to Opus', () => {
  for (const file of ['lib/screens/home.dart', 'supabase/functions/pay/index.ts']) assert.deepEqual(families({ risk: 'small', paths: [file] }), ['opus']);
  assert.deepEqual(families({ risk: 'small', paths: ['src/util.ts'] }), ['sol']);
});

test('Opus gets every roster rubric once, Sol only the security ones', () => {
  for (const options of [{ paths: ['supabase/migrations/x.sql'] }, { paths: ['src/auth/session.ts'], defaultDomain: 'web' }]) {
    const { rubrics } = select({ risk: 'normal', writer: 'claude', ...options });
    const roster = resolveRoster(options.paths, options.defaultDomain, { riskTier: 'critical' }).reviewers;
    assert.deepEqual(rubrics.opus, [...new Set(roster.map((reviewer) => reviewer.rubric))]);
    assert.deepEqual(rubrics.sol, roster.filter((reviewer) => reviewer.role === 'Security').map((reviewer) => reviewer.rubric));
    assert.ok(rubrics.sol.length > 0);
  }
  const unknownDomain = select({ risk: 'normal', writer: 'claude', paths: ['src/auth/session.ts'] });
  assert.equal(unknownDomain.risk, 'risky');
  assert.ok(Array.isArray(unknownDomain.rubrics.sol));
});

test('a third reviewer is added only on request and only to risky work', () => {
  const paths = ['src/util.ts'];
  assert.deepEqual(families({ risk: 'risky', third: 'gemini', paths }), ['opus', 'sol', 'carbon']);
  assert.deepEqual(families({ risk: 'normal', third: 'gemini', paths }), ['opus']);
  assert.deepEqual(families({ risk: 'small', third: 'gemini', paths: ['src/auth/session.ts'] }), ['opus', 'sol', 'carbon']);
  const { rubrics } = select({ risk: 'risky', writer: 'claude', third: 'gemini', paths: ['supabase/migrations/x.sql'] });
  assert.deepEqual(rubrics.carbon, rubrics.sol);
});

test('the CLI requires its inputs and reads the project setting for the third reviewer', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telar-select-'));
  const from = (dir, ...args) => spawnSync(process.execPath, [require.resolve('../../scripts/tl-telar-review-select'), ...args], { cwd: dir, encoding: 'utf8' });
  const cli = (...args) => from(cwd, ...args);
  try {
    for (const bad of [['--writer', 'claude', 'a.ts'], ['--risk', 'huge', '--writer', 'claude', 'a.ts'], ['--risk', 'small', 'a.ts'], ['--risk', 'small', '--writer', 'x', 'a.ts'],
      ['--risk', 'small', '--writer', 'claude'], ['--risk', 'risky', '--writer', 'claude', '--third', 'x', 'a.ts'], ['--nope', 'a.ts']]) {
      const out = cli(...bad);
      assert.equal(out.status, 3, bad.join(' '));
      assert.equal(out.stdout, '');
    }
    const reviewers = (dir = cwd) => JSON.parse(from(dir, '--risk', 'risky', '--writer', 'claude', 'src/util.ts').stdout).reviewers.length;
    assert.equal(reviewers(), 2, 'outside a repository');
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(cwd, '.gitignore'), '.tl-telar/\n');
    fs.mkdirSync(path.join(cwd, '.tl-telar'));
    fs.mkdirSync(path.join(cwd, 'src'));
    fs.writeFileSync(path.join(cwd, '.tl-telar/models.json'), '{"external_review":["gemini"]}');
    assert.equal(reviewers(), 2, 'permission alone does not add a reviewer');
    fs.writeFileSync(path.join(cwd, '.tl-telar/models.json'), '{"external_review":["gemini"],"third":"gemini"}');
    assert.equal(reviewers(), 3);
    assert.equal(reviewers(path.join(cwd, 'src')), 3, 'from a subdirectory');
    git('add', '-f', '.tl-telar/models.json');
    assert.equal(reviewers(), 2, 'a setting that comes with the repository does not count');
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});
