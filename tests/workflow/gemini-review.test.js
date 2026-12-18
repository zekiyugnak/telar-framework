'use strict';
// Antigravity CLI (`agy acp`) specifics. The shared contract is in model-review.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ALL_ON, userSettings, project, run, finding, signalled, readEvents, assertNoProcesses } = require('./fixtures/review-harness');

const turnSettings = (events) => events.filter((event) => event.turnMode).map(({ turnMode, turnModel, turnEffort }) => [turnMode, turnModel, turnEffort]);
const READY = ['default', 'gemini-4.10-carbon', 'high'];

/** Runs `check` with the given agy settings file in the sandbox HOME. */
async function withSettings(text, check) {
  const settings = path.join(process.env.HOME, '.gemini/antigravity-cli/settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, text);
  try { await check(); } finally { fs.rmSync(settings); }
}

test('sends the package inside the prompt and works in an empty directory without MCP servers', async () => {
  const { result, events, params, record } = await run(project(), 'gemini');
  assert.equal(result.status, 'ok', result.error);
  assert.deepEqual(events.filter((event) => event.args).map((event) => event.args), [['--version'], ['usage', '--json'], ['acp'], ['usage', '--json']]);
  assert.ok(events.filter((event) => event.method).every((event) => event.jsonrpc === '2.0'));
  assert.deepEqual(events.find((event) => event.workDir).workDir, {});
  assert.deepEqual(params('session/new'), [{ cwd: record.workDir, mcpServers: [] }]);
  assert.deepEqual(params('initialize')[0].clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  const { text } = params('session/prompt')[0].prompt[0];
  for (const part of [/Subtract instead of add/, /\+const b = 3;/, /2\tconst b = 3;/, /exports\.fresh/, /"trigger_scenario"/]) assert.match(text, part);
});

test('model, effort and the default mode are in place before every turn, also in a loaded session', async () => {
  const repo = project();
  const first = await run(repo, 'gemini');
  const second = await run(repo, 'gemini', {}, { resume: first.result.runId });
  assert.equal(second.result.resumed, true, second.result.error);
  for (const { events, methods, params } of [first, second]) {
    assert.deepEqual(turnSettings(events), [READY]);
    assert.equal(methods[methods.indexOf('session/prompt') - 1], 'session/set_mode');
    assert.ok(params('session/set_mode').every(({ modeId }) => modeId === 'default'));
  }
  // The agent left the default mode during the first turn; the correction turn must not inherit that.
  const flipped = await run(project(), 'gemini', { turns: [{ flipMode: true, text: 'oops' }, {}] });
  assert.equal(flipped.result.status, 'ok', flipped.result.error);
  assert.deepEqual(turnSettings(flipped.events), [READY, READY]);
});

test('a setting that agy does not confirm opens no turn', async () => {
  for (const [stuck, errorClass] of [['model', 'model_unresolved'], ['thought_level', 'model_unresolved'], ['mode', 'unavailable']]) {
    const { result, methods } = await run(project(), 'gemini', { stuck });
    assert.equal(result.errorClass, errorClass, stuck);
    assert.ok(!methods.includes('session/prompt'));
  }
});

test('messages replayed by session/load are not part of the new answer', async () => {
  const repo = project();
  const first = await run(repo, 'gemini');
  const { result, methods } = await run(repo, 'gemini', { turns: [{ findings: [finding()] }] }, { resume: first.result.runId });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.findings.length, 1);
  assert.equal(methods.filter((method) => method === 'session/prompt').length, 1);
});

test('every plan that the owner has not listed as paid needs allowFreePlan', async () => {
  const settings = { allow: { gemini: ['read'] } };
  const paid = (...paidTiers) => userSettings({ providers: { gemini: { enabled: true, paidTiers } } });
  for (const tier of [{ id: 'free-tier' }, { id: 'g1-ultra-tier' }, { id: 'legacy-tier' }, { id: ' ' }, { id: 5 }, { name: 'x' }, null]) {
    const { result, methods } = await run(project({ settings }), 'gemini', { tier });
    assert.equal(result.errorClass, 'data_policy_blocked', JSON.stringify(tier));
    assert.ok(!methods.includes('session/prompt'));
    // Accepting a free plan does not accept a plan that agy does not name.
    const named = typeof tier?.id === 'string' && tier.id.trim();
    assert.equal((await run(project(), 'gemini', { tier })).result.errorClass, named ? undefined : 'data_policy_blocked', JSON.stringify(tier));
  }
  try {
    // The known free plan stays free, whatever the owner's file says; the message for another one shows what to add.
    paid('free-tier', 'FREE-tier');
    for (const id of ['free-tier', 'FREE-tier']) {
      const { result } = await run(project({ settings }), 'gemini', { tier: { id } });
      assert.equal(result.errorClass, 'data_policy_blocked', id);
      assert.ok(result.warnings.some((warning) => warning.includes(id)));
    }
    const unknown = await run(project({ settings }), 'gemini', { tier: { id: 'g1-ultra-tier' } });
    assert.match(unknown.result.error, /\{"providers":\{"gemini":\{"paidTiers":\["g1-ultra-tier"\]\}\}\}/);
    // A project file cannot declare a plan paid.
    const own = await run(project({ settings: { ...settings, providers: { gemini: { paidTiers: ['g1-ultra-tier'] } } } }), 'gemini', { tier: { id: 'g1-ultra-tier' } });
    assert.equal(own.result.errorClass, 'data_policy_blocked');
    paid('verified-tier');
    const repo = project({ settings });
    const tier = { id: 'verified-tier' };
    const first = await run(repo, 'gemini', { tier });
    assert.equal(first.result.status, 'ok', first.result.error);
    // The loaded session reports another plan than the new one.
    const { result, methods } = await run(repo, 'gemini', { tier, loadTier: { id: 'free-tier' } }, { resume: first.result.runId });
    assert.equal(result.errorClass, 'data_policy_blocked');
    assert.ok(!methods.includes('session/prompt'));
  } finally { userSettings(ALL_ON); }
});

test('settings that allow paid usage or tools without asking stop the run before agy starts a session', async () => {
  for (const [text, expected] of [['{"modelProvider":"gemini"}', 'paid_route_blocked'], ['{"useG1Credits":true}', 'paid_route_blocked'], ['{ broken', 'paid_route_blocked'],
    ['{"permissions":{"allow":["command(*)"]}}', 'not_permitted'], ['{"permissions":{"allow":"command(*)"}}', 'not_permitted'],
    ['{"permissions":{"allow":[],"deny":["command(*)"]},"useG1Credits":false}', undefined]]) {
    await withSettings(text, async () => {
      const { result, events } = await run(project(), 'gemini');
      assert.equal(result.errorClass, expected, text);
      if (expected) assert.ok(!events.some((event) => event.args?.[0] === 'acp'));
    });
  }
});

test('a sign-in other than the Google account is refused where agy shows it, and the result says what stays unproven', async () => {
  // The name of the setting is not documented, so the value counts wherever it stands.
  for (const settings of [{ authMethod: 'gemini-api-key' }, { security: { auth: { selectedType: 'agent-platform' } } }, { x: [{ y: 'Gemini-API-Key' }] }]) {
    await withSettings(JSON.stringify(settings), async () => {
      const { result, events } = await run(project(), 'gemini');
      assert.equal(result.errorClass, 'paid_route_blocked', JSON.stringify(settings));
      assert.ok(!events.some((event) => event.args?.[0] === 'acp'));
    });
  }
  // Neither the value nor a name that the user chose is repeated anywhere.
  for (const settings of [{ security: { auth: { selectedType: 'vertex-ai' } } }, { auth: 'VERTEX_AI' }, { auth: { 'gemini-api-key': true } }, { auth: { 'vertex-ai': { project: 'SECRET-P' } } },
    { apiKey: 'SECRET-KEY' }, { profiles: [{ api_key: 'SECRET-KEY' }] }, { GEMINI_API_KEY: 'SECRET-KEY' }, { mySECRETApiKey: 'x' }]) {
    await withSettings(JSON.stringify(settings), async () => {
      const { result, record, events } = await run(project(), 'gemini');
      assert.equal(result.errorClass, 'paid_route_blocked', JSON.stringify(settings));
      assert.ok(!events.some((event) => event.args?.[0] === 'acp'));
      assert.doesNotMatch(JSON.stringify([result, record]), /SECRET/);
    });
  }
  // A field that is there but not set says nothing.
  for (const settings of [{ apiKey: '' }, { apiKey: ' ' }, { apiKey: null }, { auth: { 'gemini-api-key': false } }, { note: 'how to get an api key' }]) {
    await withSettings(JSON.stringify(settings), async () => {
      const { result } = await run(project(), 'gemini');
      assert.equal(result.status, 'ok', `${JSON.stringify(settings)}: ${result.error}`);
      assert.ok(result.warnings.some((warning) => /agy does not report which sign-in is active/.test(warning)));
    });
  }
  for (const authMethods of [null, [], [{ id: 'gemini-api-key' }, { id: 'agent-platform' }]]) {
    const { result, methods } = await run(project(), 'gemini', { authMethods });
    assert.equal(result.errorClass, 'paid_route_blocked', JSON.stringify(authMethods));
    assert.ok(!methods.includes('session/new'));
  }
  await withSettings('{"authMethod":"oauth-personal"}', async () => {
    const { result } = await run(project(), 'gemini');
    assert.equal(result.status, 'ok', result.error);
    assert.ok(result.warnings.some((warning) => /agy does not report which sign-in is active/.test(warning)));
  });
});

test('every tool call is shown in the result', async () => {
  const tool = { name: 'read_url', args: { Url: 'https://example.invalid/?q=code' }, locations: [{ path: '/etc/hosts' }] };
  const { result } = await run(project(), 'gemini', { turns: [{ tool }] });
  assert.deepEqual(result.toolCalls, ['read_url /etc/hosts https://example.invalid/?q=code']);
  assert.equal(result.outsideRead, true);
});

test('the IDE launcher with the same name is refused before it can open anything', async () => {
  for (const version of [`1.104.0\n${'a'.repeat(40)}\narm64`, 'usage: something else']) {
    const { result, events } = await run(project(), 'gemini', { version });
    assert.equal(result.errorClass, 'unavailable');
    assert.deepEqual(events.map((event) => event.args), [['--version']]);
  }
});

test('a long silence inside the time limit is not an error', async () => {
  const { result } = await run(project(), 'gemini', { turns: [{ delayMs: 1500, findings: [finding()] }] }, {}, { requestMs: 1000 });
  assert.equal(result.status, 'ok', result.error);
});

test('unreadable usage is recorded as unknown and does not stop the run', async () => {
  for (const usage of ['', 'not json', '{"command":{}}', '{"command":{"data":{"groups":[{"name":"Gemini Models"}]}}}']) {
    const { result } = await run(project(), 'gemini', { usage });
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.quota.before, 'unknown');
  }
});

test('a short command is ended with everything it started, at once or at its limit', async () => {
  // run() checks that no process of the fake is left.
  const quick = await run(project(), 'gemini', { versionHelper: true }, {}, { quotaMs: 30_000 });
  assert.equal(quick.result.status, 'ok', quick.result.error);
  assert.ok(quick.result.wallSec < 15, 'the helper is not waited for');
  const { result } = await run(project(), 'gemini', { usageHangs: true }, {}, { quotaMs: 1000 });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.quota.before, 'unknown');
  const repo = project();
  const { output } = await signalled(repo, 'gemini', { usageHangs: true }, (event) => event.args?.[0] === 'usage');
  assert.match(output.error, /interrupted by SIGTERM/);
  const events = readEvents(repo.log);
  assert.ok(!events.some((event) => event.args?.[0] === 'acp'), 'nothing is started after the signal');
  await assertNoProcesses(events);
});

test('maps ACP failures and stop reasons, and accepts one fenced JSON block', async () => {
  for (const [turn, errorClass] of [[{ error: { code: -32603, message: '503 Service Unavailable' } }, 'unavailable'], [{ error: { code: -32603, message: 'HTTP 429' } }, 'quota'],
    [{ error: { code: -32000, message: 'Authentication required' } }, 'auth'], [{ status: 'refusal' }, 'turn_failed']]) {
    assert.equal((await run(project(), 'gemini', { turns: [turn] })).result.errorClass, errorClass);
  }
  const fenced = await run(project(), 'gemini', { turns: [{ text: '```json\n{"findings":[]}\n```' }] });
  assert.equal(fenced.result.status, 'ok', fenced.result.error);
  assert.equal(fenced.methods.filter((method) => method === 'session/prompt').length, 1);
});

test('a package that is too large for one prompt is refused before launch', async () => {
  const repo = project();
  repo.write('src/new.js', `// ${'x'.repeat(500_000)}\n`);
  const { result, events } = await run(repo, 'gemini');
  // Not input_error: the command is right, only this provider cannot take the package.
  assert.deepEqual([result.errorClass, result.fallback], ['too_large', { family: 'opus', effort: 'high', reason: 'carbon: too_large' }]);
  assert.match(result.error, /--paths/);
  assert.deepEqual(events, []);
});
