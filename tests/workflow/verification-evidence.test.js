const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { evaluateVerification, evaluateAttempt, verificationContractId } = require('../../scripts/tl-telar-verification-evidence.js');

const candidate = 'sha256:' + '1'.repeat(64);
const criteria = [
  { id: 'save-unit', method: 'command', environment: 'test' },
  { id: 'save-ui', method: 'interactive-browser', environment: 'staging-fixture' },
];
const command = { criterionId: 'save-unit', candidate, method: 'command', environment: 'test', status: 'PASS',
  artifact: 'run/command.json', observation: 'Save regression: 2 assertions passed.' };
const browser = { criterionId: 'save-ui', candidate, method: 'interactive-browser', environment: 'staging-fixture', status: 'PASS',
  artifact: 'run/trace.zip', observation: 'Clicked Save; the profile persisted after reload.' };

function status(receipts) { return evaluateVerification(criteria, receipts, candidate).status; }

test('green command evidence cannot stand in for a required browser run', () => {
  assert.equal(status([command]), 'BLOCKED');
  assert.equal(status([command, { ...browser, method: 'automated-browser' }]), 'BLOCKED');
});

test('complete current receipts pass regardless of presentation order', () => {
  const result = evaluateVerification(criteria, [browser, command], candidate);
  assert.equal(result.status, 'PASS');
  assert.deepEqual(result.criteria.map(x => x.status), ['PASS', 'PASS']);
});

test('stale candidate, wrong environment and missing observed evidence block', () => {
  for (const override of [{ candidate: 'sha256:' + '2'.repeat(64) }, { environment: 'production' }, { observation: '' }, { artifact: '' }]) {
    assert.equal(status([command, { ...browser, ...override }]), 'BLOCKED');
  }
});

test('an earlier or later PASS cannot mask current failed or blocked evidence', () => {
  for (const state of ['FAIL', 'BLOCKED', 'NOT_RUN', 'unknown']) {
    const receipt = { ...browser, status: state };
    for (const pair of [[browser, receipt], [receipt, browser]]) assert.equal(status([command, ...pair]), state === 'FAIL' ? 'FAIL' : 'BLOCKED');
  }
});

test('an empty or ambiguous acceptance contract does not pass', () => {
  for (const invalid of [[], [criteria[0], { ...criteria[1], id: criteria[0].id }], [{ ...criteria[0], method: 'unknown' }]]) {
    assert.equal(evaluateVerification(invalid, [command, browser], candidate).status, 'BLOCKED');
  }
});

const approvedCriteria = [
  { ...criteria[0], requirementId: 'save', runnerId: 'node-test', expected: 'The profile is saved' },
  { ...criteria[1], requirementId: 'save', runnerId: 'playwright-live', expected: 'The profile persists after reload', origin: 'https://fixture.example' },
];
const bytes = Buffer.from('fixture artifact');
const artifactDigest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const attempt = { runId: 'run-1', attemptId: 'attempt-2', candidate };

function setup() {
  const approval = { criteria: approvedCriteria, contractId: verificationContractId(approvedCriteria), runId: attempt.runId, candidate };
  const base = { version: 1, ...attempt, contractId: approval.contractId, artifactDigest };
  return { approval, evidence: [
    { ...command, ...base, toolCallId: 'test-1', runnerId: 'node-test', observed: { exitCode: 0, executedTests: 1, passedAssertions: 2 } },
    { ...browser, ...base, toolCallId: 'browser-1', runnerId: 'playwright-live', observed: {
      origin: 'https://fixture.example', build: candidate, interactions: 2, passedAssertions: 1,
    } },
  ] };
}
const readArtifact = id => ['run/command.json', 'run/trace.zip'].includes(id) ? bytes : undefined;

test('admission requires both approved proof methods for the same requirement', () => {
  const { approval, evidence } = setup();
  assert.equal(evaluateAttempt(approval, attempt, evidence, readArtifact).status, 'PASS');
  assert.equal(evaluateAttempt(approval, attempt, [evidence[0]], readArtifact).status, 'BLOCKED');
  assert.equal(evaluateAttempt({ ...approval, criteria: approvedCriteria.slice(0, 1) }, attempt, [evidence[0]], readArtifact).status, 'BLOCKED');
  assert.equal(evaluateAttempt(approval, attempt, [command, browser], readArtifact).status, 'BLOCKED');
});

test('admission blocks wrong attempt, runner, deployment, missing and altered artifacts', () => {
  const { approval, evidence: [cli, live] } = setup();
  for (const change of [
    { attemptId: 'attempt-1' }, { runId: 'run-other' }, { runnerId: 'model-prose' }, { toolCallId: cli.toolCallId },
    { artifact: 'missing' }, { artifactDigest: 'sha256:' + '0'.repeat(64) },
    { observed: { ...live.observed, build: 'sha256:' + '0'.repeat(64) } },
    { observed: { ...live.observed, origin: 'https://elsewhere.example' } },
    { observed: { ...live.observed, interactions: 0 } },
  ]) assert.equal(evaluateAttempt(approval, attempt, [cli, { ...live, ...change }], readArtifact).status, 'BLOCKED');
  assert.equal(evaluateAttempt(approval, attempt, [cli, live], () => Buffer.from('altered')).status, 'BLOCKED');
});

test('zero tests and conflicting current failure cannot be hidden by a PASS', () => {
  const { approval, evidence: [cli, live] } = setup();
  const noOp = { ...cli, observed: { exitCode: 0, executedTests: 0, passedAssertions: 0 } };
  assert.equal(evaluateAttempt(approval, attempt, [noOp, live], readArtifact).status, 'BLOCKED');
  assert.equal(evaluateAttempt(approval, attempt, [cli, live, { ...live, toolCallId: 'browser-2', status: 'FAIL' }], readArtifact).status, 'FAIL');
});
