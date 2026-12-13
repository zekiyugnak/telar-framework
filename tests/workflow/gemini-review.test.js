'use strict';
// Antigravity CLI (`agy acp`) specifics. The shared contract is in model-review.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const catalog = require('../../resources/models/catalog.json');
const { project, run, finding, signalled, readEvents, assertNoProcesses } = require('./fixtures/review-harness');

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

test('every plan that is not verified as paid needs the gemini-free permission', async () => {
  assert.deepEqual(catalog.paidPlans.gemini, [], 'add a plan only after a live run has shown its id');
  const permissions = ['gemini'];
  for (const tier of [{ id: 'free-tier' }, { id: 'g1-ultra-tier' }, { id: 'legacy-tier' }, { name: 'x' }, null]) {
    const { result, methods } = await run(project({ permissions }), 'gemini', { tier });
    assert.equal(result.errorClass, 'data_policy_blocked', JSON.stringify(tier));
    assert.ok(!methods.includes('session/prompt'));
    assert.equal((await run(project(), 'gemini', { tier })).result.status, 'ok');
  }
  catalog.paidPlans.gemini.push('verified-tier');
  try {
    const repo = project({ permissions });
    const tier = { id: 'verified-tier' };
    const first = await run(repo, 'gemini', { tier });
    assert.equal(first.result.status, 'ok', first.result.error);
    // The loaded session reports another plan than the new one.
    const { result, methods } = await run(repo, 'gemini', { tier, loadTier: { id: 'free-tier' } }, { resume: first.result.runId });
    assert.equal(result.errorClass, 'data_policy_blocked');
    assert.ok(!methods.includes('session/prompt'));
  } finally { catalog.paidPlans.gemini.pop(); }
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
  assert.equal(result.errorClass, 'input_error');
  assert.deepEqual(events, []);
});
