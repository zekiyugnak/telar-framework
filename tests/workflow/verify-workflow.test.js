const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseTap, runVerification } = require('../../scripts/tl-telar-verify-workflow.js');

const tap = 'TAP version 13\nok 1 - save\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';

test('TAP evidence rejects exit-zero empty, skipped or ambiguous runs', () => {
  assert.equal(parseTap(tap)?.executedTests, 1);
  for (const bad of ['', tap.replace('# pass 1', '# pass 0'), tap + '# fail 1\n', tap.replace('# skipped 0', '# skipped 1')]) assert.equal(parseTap(bad), undefined);
});

test('real command adapter observes tests and blocks missing browser capability', async () => {
  const candidate = 'sha256:' + 'a'.repeat(64);
  const command = { id: 'save', requirementId: 'save', method: 'command', environment: 'test', runnerId: 'node-test', expected: 'Saves', files: ['tests/save.test.js'] };
  const browser = { id: 'save-live', requirementId: 'save', method: 'interactive-browser', environment: 'fixture', runnerId: 'playwright-live', expected: 'Save persists', origin: 'http://127.0.0.1:3456', url: 'http://127.0.0.1:3456', steps: [{ action: 'click', role: 'button', name: 'Save' }, { action: 'expectText', text: 'Saved' }] };
  let invocation;
  const deps = { runCommand: async (exe, args) => { invocation = [exe, ...args]; return { code: 0, stdout: tap }; } };
  const ok = await runVerification({ criteria: [command] }, candidate, deps);
  assert.equal(ok.status, 'PASS');
  assert.deepEqual(invocation, [process.execPath, '--test', '--test-reporter=tap', 'tests/save.test.js']);
  assert.equal((await runVerification({ criteria: [command, browser] }, candidate, deps)).status, 'BLOCKED');
  assert.equal((await runVerification({ criteria: [command] }, candidate, { runCommand: async () => ({ code: 0, stdout: '' }) })).status, 'BLOCKED');
  assert.equal((await runVerification({ criteria: [{ ...command, files: ['--test-name-pattern=.*'] }] }, candidate, deps)).status, 'BLOCKED');
});
