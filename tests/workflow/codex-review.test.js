'use strict';
// Codex App Server specifics. The shared contract is in model-review.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { project, run, finding } = require('./fixtures/review-harness');

const LEAN = {
  'features.plugins': false, 'features.apps': false, 'features.hooks': false, 'agents.enabled': false,
  'skills.include_instructions': false, web_search: 'disabled', 'mcp_servers.docs.enabled': false, 'mcp_servers.my-db.enabled': false,
};

test('opens a persistent, read-only, lean thread and one schema-bound turn', async () => {
  const { result, events, methods, params, record } = await run(project(), 'codex');
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(events[0].args, ['app-server']);
  assert.deepEqual(methods, ['initialize', 'initialized', 'account/read', 'account/rateLimits/read', 'model/list', 'model/list', 'config/read',
    'thread/start', 'turn/start', 'account/rateLimits/read']);
  assert.equal(params('initialize')[0].capabilities, null);
  const [thread] = params('thread/start');
  assert.equal(thread.sandbox, 'read-only');
  assert.equal(thread.approvalPolicy, 'never');
  assert.equal(thread.ephemeral, false);
  assert.equal(thread.cwd, record.workDir);
  assert.equal(events[0].cwd, record.workDir);
  assert.deepEqual(thread.config, LEAN);
  const [turn] = params('turn/start');
  assert.equal(turn.effort, 'high');
  assert.equal(turn.model, 'gpt-6.10-sol');
  const { findings } = turn.outputSchema.properties;
  assert.equal(turn.outputSchema.additionalProperties, false);
  assert.equal(findings.items.additionalProperties, false);
  assert.deepEqual([...findings.items.required].sort(), Object.keys(finding()).sort());
  assert.deepEqual(Object.keys(findings.items.properties).sort(), Object.keys(finding()).sort());
});

test('resume repeats the model, sandbox, approval policy and lean configuration', async () => {
  const repo = project();
  const first = await run(repo, 'codex', {}, { model: 'gpt-6.9-sol', effort: 'low' });
  const { params, methods } = await run(repo, 'codex', {}, { resume: first.result.runId });
  const { ephemeral, serviceName, ...same } = first.params('thread/start')[0];
  assert.deepEqual(params('thread/resume')[0], { ...same, threadId: first.record.threadId });
  assert.equal(params('turn/start')[0].effort, 'low');
  assert.ok(!methods.includes('thread/start'));
});

test('a resumed thread that is not read-only stops the run instead of starting a new thread', async () => {
  const repo = project();
  const first = await run(repo, 'codex');
  const { result, methods } = await run(repo, 'codex', { threadStart: { sandbox: { type: 'dangerFullAccess' } } }, { resume: first.result.runId });
  assert.equal(result.errorClass, 'turn_failed');
  assert.ok(!methods.includes('thread/start') && !methods.includes('turn/start'));
});

test('only a ChatGPT sign-in with the built-in provider is accepted', async () => {
  const config = (values) => ({ config: { model_provider: 'openai', ...values } });
  for (const scenario of [{ account: { type: 'apiKey' } }, { account: { type: 'amazonBedrock' } }, config({ model_provider: 'my-proxy' }),
    config({ openai_base_url: 'https://gateway.example/v1' }), config({ chatgpt_base_url: 'https://chatgpt.com.example/' }), config({ model_providers: { openai: { base_url: 'x' } } }),
    config({ profile: 'work', profiles: { work: { openai_base_url: 'https://gateway.example/v1' } } })]) {
    const { result, methods } = await run(project(), 'codex', scenario);
    assert.equal(result.errorClass, 'paid_route_blocked', JSON.stringify(scenario));
    assert.ok(!methods.includes('thread/start'));
  }
  for (const values of [{}, { openai_base_url: null }, { chatgpt_base_url: 'https://chatgpt.com/backend-api/' }, { model_providers: { other: { base_url: 'x' } } }]) {
    assert.equal((await run(project(), 'codex', config(values))).result.status, 'ok', JSON.stringify(values));
  }
});

test('only the events of its own turn count', async () => {
  const { result } = await run(project(), 'codex', { turns: [{ strayTurn: true, delayMs: 200, findings: [finding()] }] });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.findings.length, 1);
});

test('tool use other than reading commands is shown', async () => {
  const { result } = await run(project(), 'codex', { turns: [{ toolItem: 'webSearch' }] });
  assert.deepEqual(result.toolCalls, ['webSearch']);
});

test('stops when ordinary usage is not allowed or the thread is not read-only', async () => {
  for (const quota of [{ ordinaryUsageAllowed: false }, { ordinaryUsageAllowed: false, rateLimits: {} },
    { rateLimits: { primary: { usedPercent: null }, secondary: { usedPercent: 100 } } }]) {
    assert.equal((await run(project(), 'codex', { quota }, { risk: 'risky' })).result.errorClass, 'quota', JSON.stringify(quota));
  }
  for (const sandbox of [{ type: 'workspaceWrite' }, { type: 'readOnly', networkAccess: true }]) {
    const { result, methods, record } = await run(project(), 'codex', { threadStart: { sandbox } });
    assert.equal(result.errorClass, 'turn_failed');
    assert.ok(!methods.includes('turn/start'));
    assert.ok(record.threadId, 'the thread id is recorded as soon as it is known');
  }
});

test('maps App Server errors to error classes', async () => {
  for (const [info, errorClass] of [['usageLimitExceeded', 'quota'], ['rateLimitExceeded', 'quota'], ['unauthorized', 'auth'], ['modelNotFound', 'model_unresolved'],
    ['serverOverloaded', 'unavailable'], ['internalServerError', 'unavailable'], [{ responseStreamDisconnected: { httpStatusCode: 502 } }, 'unavailable'],
    ['projectSpendLimitExceeded', 'paid_route_blocked'], ['contextWindowExceeded', 'turn_failed'], [null, 'turn_failed']]) {
    const { result } = await run(project(), 'codex', { turns: [{ error: { message: 'x', codexErrorInfo: info } }] });
    assert.equal(result.errorClass, errorClass, JSON.stringify(info));
  }
  assert.equal((await run(project(), 'codex', { turns: [{ status: 'interrupted' }] })).result.errorClass, 'turn_failed');
});

test('a retried stream error does not fail the turn and a rerouted model is recorded', async () => {
  const { result } = await run(project(), 'codex', { turns: [{ retry: true, reroutedTo: 'gpt-6-mini', findings: [finding()] }] });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.model.reported, 'gpt-6.10-sol');
  assert.equal(result.model.reroutedTo, 'gpt-6-mini');
});
