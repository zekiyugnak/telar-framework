const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { journalVerification, checkVerification } = require('../../scripts/tl-telar-verification-journal.js');
const { snapshot } = require('../../scripts/tl-telar-workflow-state.js');

const contract = 'sha256:' + '1'.repeat(64);
async function fixture(fn) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'telar-journal-')));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    fs.writeFileSync(path.join(root, '.gitignore'), '.tl-telar/\n');
    await fn(root);
  } finally { fs.rmSync(root, { force: true, recursive: true }); }
}

test('verification journal requires current candidate, contract and actual completed attempt', () => fixture(async root => {
  const opts = { root, phase: 'WU-001', contract };
  assert.equal(checkVerification(opts).status, 'BLOCKED');
  await journalVerification(opts, async ({ candidate }) => ({ status: 'PASS', candidate, contractId: contract }));
  assert.equal(checkVerification(opts).status, 'PASS');
  assert.equal(checkVerification({ ...opts, contract: 'sha256:' + '2'.repeat(64) }).status, 'BLOCKED');
  fs.writeFileSync(path.join(root, 'new.txt'), 'different candidate');
  assert.equal(checkVerification(opts).status, 'BLOCKED');
}));

test('active attempt excludes competing writers and interrupted proof is fail-closed', () => fixture(async root => {
  const opts = { root, phase: 'final', contract };
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const running = journalVerification(opts, async () => { await hold; throw new Error('fixture interrupted'); });
  assert.equal(checkVerification(opts).status, 'BLOCKED');
  const occupied = await journalVerification(opts, () => assert.fail('second writer'));
  assert.equal(occupied.status, 'BLOCKED');
  release();
  assert.equal((await running).status, 'BLOCKED');
  assert.equal(checkVerification(opts).status, 'BLOCKED');
}));

test('bridge refuses stale runtime results and stops after three failures for this candidate', () => fixture(async root => {
  const opts = { root, phase: 'final', contract };
  let calls = 0;
  const stale = async () => { calls++; return { status: 'PASS', candidate: 'sha256:' + '9'.repeat(64), contractId: contract }; };
  for (let i = 0; i < 4; i++) assert.equal((await journalVerification(opts, stale)).status, 'BLOCKED');
  assert.equal(calls, 3);
  assert.equal(checkVerification(opts).status, 'BLOCKED');
  assert.match(snapshot(root).candidate, /^sha256:/);
}));
