'use strict';
// Codex App Server specifics. The shared contract is in model-review.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

test('a review stays possible with allow rules, but every result warns about them', async () => {
  const folder = path.join(process.env.HOME, '.codex/rules');
  const warnings = async (rules, scenario = {}) => {
    fs.rmSync(folder, { recursive: true, force: true });
    if (rules !== null) {
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'default.rules'), rules);
    }
    const { result, record } = await run(project(), 'codex', scenario);
    assert.equal(result.status, 'ok', result.error);
    assert.deepEqual(record.warnings, result.warnings);
    assert.doesNotMatch(JSON.stringify([result, record]), /RULE-CONTENT/);
    return result.warnings;
  };
  try {
    assert.deepEqual(await warnings(null), []);
    assert.deepEqual(await warnings('# prefix_rule(pattern=["RULE-CONTENT"])\nprefix_rule(pattern=["rm"], decision="forbidden")\n'), []);
    const [warning, ...more] = await warnings('prefix_rule(pattern=["RULE-CONTENT"], decision="allow")\nprefix_rule(pattern=["npm", "test"])\n');
    assert.match(warning, /^codex: .*2 allow rule\(s\).*\.codex\/rules.*outside the sandbox/);
    assert.deepEqual(more, []);
    assert.match((await warnings(null, { layers: null })).join(), /does not say which configuration folders/);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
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

test('a command or tool is listed once, also when the turn ends before it completes', async () => {
  const command = (text) => ({ type: 'commandExecution', command: text, cwd: '.' });
  const started = [command('ls'), { ...command('cat /etc/hosts'), id: 'still-running' }, { type: 'webSearch', id: 'search' }];
  const { result, record } = await run(project(), 'codex', { turns: [{ started, commands: ['ls'] }] }); // only "ls" completes
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual([record.commands, result.toolCalls, result.outsideRead], [['ls', 'cat /etc/hosts'], ['webSearch'], true]);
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

// --- Credits: they must never pay for a run ----------------------------------------------------------

const ONLY_CODEX = { allow: { codex: ['read'] } };
const HAS = { hasCredits: true, unlimited: false, balance: '987.65' };
const NONE = { hasCredits: false, unlimited: false, balance: '0' };
const limit = (usedPercent, extra = {}) => ({ primary: { usedPercent, windowDurationMins: 300, resetsAt: 1797706382 }, secondary: null, ...extra });

/** One review for each kind of work: [normal, risky], each 'ok' or the error class. A run that stops must not have opened a thread. */
async function outcomes(quota) {
  const seen = [];
  for (const risk of ['normal', 'risky']) {
    const { result, methods } = await run(project({ settings: ONLY_CODEX }), 'codex', { quota }, { risk });
    assert.equal(methods.includes('turn/start'), result.status === 'ok', JSON.stringify(quota));
    assert.equal(methods.includes('thread/start'), result.status === 'ok', JSON.stringify(quota));
    if (result.status !== 'ok') assert.deepEqual(result.fallback, { family: 'opus', effort: 'high', reason: `sol: ${result.errorClass}` });
    seen.push(result.errorClass ?? 'ok');
  }
  return seen;
}

test('the reserve is for risky work only when no credits could pay for it', async () => {
  for (const [used, credits, expected] of [
    [79, NONE, ['ok', 'ok']], [80, NONE, ['quota', 'ok']], [99, NONE, ['quota', 'ok']], [100, NONE, ['quota', 'quota']],
    [79, HAS, ['ok', 'ok']], [80, HAS, ['quota', 'quota']], [99, HAS, ['quota', 'quota']], [100, HAS, ['quota', 'quota']],
    [80, { hasCredits: false, unlimited: true, balance: null }, ['quota', 'quota']],
    // An account that does not say whether it has credits counts as one that has.
    [79, null, ['ok', 'ok']], [80, null, ['quota', 'quota']],
  ]) assert.deepEqual(await outcomes({ rateLimits: limit(used, { credits }) }), expected, `${used}% ${JSON.stringify(credits)}`);
});

test('without a usable percentage nothing is sent, with or without credits', async () => {
  for (const rateLimits of [{ primary: null, secondary: null }, { primary: null, secondary: null, credits: HAS }, limit(null), limit(10, { secondary: { usedPercent: 'x' } })]) {
    for (const ordinaryUsageAllowed of [null, true]) {
      assert.deepEqual(await outcomes({ ordinaryUsageAllowed, rateLimits }), ['quota', 'quota'], JSON.stringify(rateLimits));
    }
  }
});

test('an account with credits must confirm that ordinary usage is allowed', async () => {
  assert.deepEqual(await outcomes({ ordinaryUsageAllowed: null, rateLimits: limit(10, { credits: HAS }) }), ['quota', 'quota']);
  assert.deepEqual(await outcomes({ ordinaryUsageAllowed: null, rateLimits: limit(10) }), ['ok', 'ok']);
});

test('the strictest limit decides, and one that names another model does not count', async () => {
  const withLimit = (other, general = {}) => ({ rateLimits: limit(10, { limitId: 'codex', ...general }), rateLimitsByLimitId: { codex: limit(10, { limitId: 'codex', ...general }), other } });
  const sol = { normalModelSlug: 'gpt-6.10-sol' };
  for (const [quota, expected] of [
    [withLimit(limit(100, sol)), ['quota', 'quota']],
    [withLimit(limit(85, sol)), ['quota', 'ok']],
    [withLimit(limit(85, { ...sol, credits: HAS })), ['quota', 'quota']],
    // A limit that does not say which model it is for could be the one that applies.
    [withLimit(limit(100, { limitName: 'gpt-6.10-sol' })), ['quota', 'quota']],
    [withLimit(limit(100, { normalModelSlug: 'gpt-7-astra' })), ['ok', 'ok']],
    [withLimit(limit(10, sol), { secondary: { usedPercent: 100 } }), ['quota', 'quota']],
    [withLimit(limit(10, sol), { primary: { usedPercent: 100 }, normalModelSlug: 'gpt-7-astra' }), ['quota', 'quota']],
    [{ rateLimits: limit(10, { limitId: 'codex' }), rateLimitsByLimitId: { codex: limit(100) } }, ['quota', 'quota']],
    // Credits and the spending limit belong to the account, whichever limit reports them.
    [withLimit(limit(0, { normalModelSlug: 'gpt-7-astra', credits: HAS }), { primary: { usedPercent: 85 } }), ['quota', 'quota']],
    [withLimit(limit(0, { normalModelSlug: 'gpt-7-astra', spendControlReached: true })), ['quota', 'quota']],
    [{ rateLimits: limit(10, { spendControlReached: true }) }, ['quota', 'quota']],
    [{ rateLimits: limit(10, { spendControlReached: false }) }, ['ok', 'ok']],
  ]) assert.deepEqual(await outcomes(quota), expected, JSON.stringify(quota));
});

test('the record says whether credits were there, but not how many', async () => {
  for (const [credits, expected] of [[HAS, true], [NONE, false], [null, 'unknown']]) {
    for (const used of [10, 100, null]) {
      const { result, record } = await run(project(), 'codex', { quota: { rateLimits: limit(used, { credits, limitId: 'codex' }) } });
      assert.deepEqual([result.quota.credits, record.quota.credits], [expected, expected], `${used} ${JSON.stringify(credits)}`);
      assert.doesNotMatch(JSON.stringify([result, record]), /987|balance|SECRET/);
    }
  }
});

test('a turn that reaches the reserve is interrupted when credits could pay for the rest', async () => {
  const start = (credits) => ({ rateLimits: limit(79, { credits, limitId: 'codex' }) });
  const update = (usedPercent, extra) => ({ limitId: 'codex', primary: { usedPercent, windowDurationMins: 300, resetsAt: 1 }, secondary: null, credits: null, spendControlReached: null, ...extra });
  const reach = (credits, turn, risk = 'risky') => run(project({ settings: ONLY_CODEX }), 'codex', { quota: start(credits), turns: [turn] }, { risk });
  for (const turn of [{ hang: true, limits: [update(79), update(80)] }, { hang: true, interrupt: 'ignore', limits: [update(80)] },
    { hang: true, limits: [{ ...update(80), limitId: null }] }, { hang: true, limits: [{ ...update(90), limitId: 'new' }] }, { hang: true, limits: [update(10, { spendControlReached: true })] }]) {
    const { result, methods } = await reach(HAS, turn);
    assert.deepEqual([result.errorClass, result.fallback?.reason, result.findings], ['quota', 'sol: quota', []], JSON.stringify(turn));
    assert.ok(methods.includes('turn/interrupt'));
    assert.ok(result.wallSec < 10, 'the time limit is not waited for');
    assert.deepEqual(result.sentFiles, ['src/a.js', 'src/new.js']);
  }
  // An update can be the first to show credits; what it leaves out stays as it was.
  assert.equal((await reach(NONE, { hang: true, limits: [update(80, { credits: HAS })] })).result.errorClass, 'quota');
  const below = await reach(HAS, { limits: [update(79), { ...update(79), primary: null }], delayMs: 100 });
  assert.deepEqual([below.result.status, below.methods.includes('turn/interrupt')], ['ok', false]);
  // Without credits a turn may finish, as before.
  const free = await reach(NONE, { limits: [update(99)], delayMs: 100 });
  assert.deepEqual([free.result.status, free.methods.includes('turn/interrupt')], ['ok', false]);
  // An answer that was complete before the interruption is kept, but no further turn starts.
  const late = await reach(HAS, { hang: true, interrupt: 'finish', limits: [update(81)], findings: [finding()] });
  assert.deepEqual([late.result.status, late.result.findings.length], ['ok', 1], late.result.error);
  const second = await reach(HAS, { hang: true, interrupt: 'finish', limits: [update(81)], text: 'not json' });
  assert.deepEqual([second.result.errorClass, second.methods.filter((method) => method === 'turn/start').length], ['quota', 1]);
});

test('a limit update between two turns counts, although the quota that is read afterwards is older', async () => {
  const old = { rateLimits: limit(10, { credits: HAS, limitId: 'codex' }) };
  const turns = [{ text: 'not json' }, { findings: [finding()] }];
  for (const [usedPercent, errorClass, started] of [[85, 'quota', 1], [20, undefined, 2]]) {
    const updates = [{ limitId: 'codex', primary: { usedPercent } }];
    const { result, methods } = await run(project({ settings: ONLY_CODEX }), 'codex', { quotas: [old, { ...old, updates }, old], turns });
    assert.deepEqual([result.errorClass, methods.filter((method) => method === 'turn/start').length], [errorClass, started], result.error);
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
