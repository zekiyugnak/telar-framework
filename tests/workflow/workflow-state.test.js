const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { snapshot, changes, requirePrivateState, decideTransition } = require('../../scripts/tl-telar-workflow-state.js');

function fixture(fn) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telar-state-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'A');
    git('add', 'tracked.txt');
    fs.writeFileSync(path.join(cwd, 'untracked.txt'), 'U');
    fs.writeFileSync(path.join(cwd, '.gitignore'), '.tl-telar/\n');
    return fn(cwd, git);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

test('baseline preserves pre-existing dirt and detects content, deletion and index changes', () => fixture((cwd, git) => {
  const before = snapshot(cwd);
  assert.deepEqual(changes(before, snapshot(cwd)), []);
  git('add', 'untracked.txt');
  assert.notEqual(snapshot(cwd).candidate, before.candidate);
  assert.deepEqual(changes(before, snapshot(cwd)), []);
  fs.writeFileSync(path.join(cwd, 'untracked.txt'), 'V');
  fs.rmSync(path.join(cwd, 'tracked.txt'));
  const after = snapshot(cwd);
  assert.notEqual(after.candidate, before.candidate);
  assert.deepEqual(changes(before, after), ['tracked.txt', 'untracked.txt']);
}));

test('a tracked directory replaced by a same-named file is a change, not an ENOTDIR crash', () => fixture((cwd, git) => {
  fs.mkdirSync(path.join(cwd, 'dir/sub'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'dir/a.txt'), 'A');
  fs.writeFileSync(path.join(cwd, 'dir/sub/b.txt'), 'B');
  git('add', 'dir');
  const before = snapshot(cwd);
  fs.rmSync(path.join(cwd, 'dir'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'dir'), 'now a file');
  const after = snapshot(cwd); // must not throw ENOTDIR (direct child and nested child)
  assert.notEqual(after.candidate, before.candidate);
  assert.deepEqual(changes(before, after), ['dir', 'dir/a.txt', 'dir/sub/b.txt']);
}));

test('source-bearing checkpoint must be ignored and not staged', () => fixture((cwd, git) => {
  const rel = '.tl-telar/context/pi-orchestration.json';
  requirePrivateState(cwd, rel);
  fs.mkdirSync(path.join(cwd, '.tl-telar/context'), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), '{}');
  git('add', '-f', rel);
  assert.throws(() => requirePrivateState(cwd, rel), /ignored and untracked/);
}));

test('transition requires current candidate, verified acceptance and independent review', () => {
  const candidate = 'sha256:' + '1'.repeat(64);
  const state = { phase: 'review', candidate, verification: { candidate, status: 'PASS' } };
  const review = { candidate, actor: 'google/gemini', status: 'PASS' };
  const args = { candidate, implementer: 'openai-codex/gpt', reviews: [review], requiredReviewers: ['google/gemini'] };
  assert.equal(decideTransition(state, args).status, 'READY');
  for (const alter of [{ reviews: [] }, { candidate: 'sha256:' + '2'.repeat(64) }, { implementer: review.actor },
    { reviews: [{ ...review, status: 'FAIL' }, review] }]) assert.equal(decideTransition(state, { ...args, ...alter }).status, 'BLOCKED');
  assert.equal(decideTransition({ ...state, phase: 'implement' }, args).status, 'BLOCKED');
});
