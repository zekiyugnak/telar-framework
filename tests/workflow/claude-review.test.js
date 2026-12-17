'use strict';
// Another host than Claude: who reviews there, and Claude as an external reviewer. Only scripted stand-ins run;
// `command` is always given, so the real claude on this computer is never started.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ALL_ON, ALLOW_ALL, SANDBOX, TIMING, userSettings, project, command: fakeOf, finding, readEvents, readRecord, assertNoProcesses } = require('./fixtures/review-harness');
const { runJob } = require('../../scripts/tl-telar-model-run');
const { collectPackage, writePackage, resolveBase } = require('../../scripts/tl-telar-review-package');
const { ReviewError } = require('../../scripts/providers/stdio-rpc');
const { loadModels } = require('../../scripts/tl-telar-models');
const { select } = require('../../scripts/tl-telar-review-select');
const schema = require('../../resources/schemas/review-result.schema.json');

// What must never reach the child, whatever it is set to.
const FORBIDDEN = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_PROFILE', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'OPENAI_API_KEY'];
for (const name of FORBIDDEN) process.env[name] = 'sentinel';
// Claude Code sets these for what it starts, also for these tests; with them no other host is accepted.
const INSIDE_CLAUDE = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION'];
for (const name of INSIDE_CLAUDE) delete process.env[name];

const FAKE = path.join(__dirname, 'fixtures/fake-claude.js');
const NO_SETTINGS = { settings: null };
const PATCH = { name: 'Read', input: { file_path: '$CWD/change.patch' } };

/** The parts of a review that the runner and the adapter need; the whole script is tested in model-review.test.js. */
const reviewJob = (repo, options) => ({
  kind: 'review', roles: ['reviewer'], cwd: repo.dir, timeout: 90, host: 'codex', writer: 'sol', turn: { schema }, emptyResult: { findings: [] },
  newRequest: (root) => ({ base: resolveBase(root, 'HEAD'), paths: [], context: [], intent: 'Subtract instead of add.' }),
  checkRequest: (request) => request, useReserve: () => false, prepare: ({ root, request }) => collectPackage(root, request), fill: writePackage,
  converse: async ({ askFor, opening }) => ({ opening, ...await askFor('Review the change.', (text) => { const value = JSON.parse(text); if (!value.findings) throw new Error('no findings'); return value; }) }),
  fallbackWarnings: () => [], ...options,
});

async function run(repo, scenario = {}, options = {}, timing = {}) {
  const before = readEvents(repo.log).length;
  const command = (provider) => (provider === 'claude' ? [process.execPath, FAKE, JSON.stringify({ log: repo.log, ...scenario })] : fakeOf(repo, provider, {}));
  const result = await runJob(reviewJob(repo, options), { command, timing: { ...TIMING, ...timing } });
  const events = readEvents(repo.log).slice(before);
  await assertNoProcesses(events);
  return { result, events, record: result.runId ? readRecord(repo, result.runId) : null, prompts: events.filter((event) => event.prompt) };
}
const opus = (repo, scenario, options, timing) => run(repo, scenario, { family: 'opus', ...options }, timing);

/** No content was sent, nobody else is named, and the owner is told. */
function assertStopped({ result, prompts }, errorClass, message) {
  assert.deepEqual([result.status, result.errorClass, result.fallback, prompts.length], ['error', errorClass, undefined, 0], result.error);
  assert.match(result.error, message);
  assert.match(result.warnings.join(), /no_independent_review/);
}

// --- The review ------------------------------------------------------------------------------------

test('Opus reviews code by GPT on a Codex host without any setting or permission', async () => {
  userSettings(null);
  try {
    const { result, record, events, prompts } = await opus(project(NO_SETTINGS), { turns: [{ findings: [finding()] }] });
    assert.deepEqual([result.status, result.findings, result.plan, result.warnings], ['ok', [finding()], 'max', []], result.error);
    assert.deepEqual(result.model, { family: 'opus', requested: null, resolved: 'opus', reported: 'claude-opus-9-1', effortSent: 'high' });
    assert.deepEqual(result.sentFiles, ['src/a.js', 'src/new.js']);
    assert.deepEqual(prompts[0].files, ['change.patch', 'files', 'files/src', 'files/src/a.js', 'files/src/new.js', 'intent.md']);
    assert.deepEqual(result.tokens, { input: 15, cachedInput: 5, output: 3, total: 18 });
    assert.deepEqual([record.threadId, record.quota.before.windows.length], [`session-${prompts.length && events.filter(({ args }) => args?.includes('--model'))[0].pid}`, 2]);
    const order = events.filter((event) => event.args).map(({ args }) => (args[0] === 'auth' ? 'auth' : args.includes('--model') ? 'turn' : 'usage'));
    assert.deepEqual(order, ['auth', 'usage', 'turn', 'usage'], 'login and quota come before the content');
  } finally { userSettings(ALL_ON); }
});

test('a Pi-hosted runner refuses Claude without opening a provider or naming a fallback', async () => {
  const result = await opus(project(), {}, { host: 'pi' });
  assertStopped(result, 'paid_route_blocked', /Claude.*Pi/);
  assert.deepEqual(result.events, []);
});

test('a Codex-hosted Claude call needs an explicit credits-off report before sending', async () => {
  const limits = [{ kind: 'session', percent: 10 }];
  for (const extra_usage of [undefined, { is_enabled: true }]) {
    assertStopped(await opus(project(), { usage: { limits, extra_usage } }), 'paid_route_blocked', /credits.*off/);
  }
});

test('the child gets no key and can only read its work directory', async () => {
  process.env.CLAUDE_CONFIG_DIR = path.join(SANDBOX, 'claude-config');
  try {
    const { events } = await opus(project());
    const started = events.filter((event) => event.args);
    for (const { env, args, cwd } of started) {
      assert.deepEqual(FORBIDDEN.filter((name) => name in env), []);
      assert.ok(!Object.values(env).includes('sentinel'));
      assert.equal(env.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
      assert.match(cwd, /telar-review-/);
      if (args[0] === 'auth') continue;
      for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
      assert.equal(args[args.indexOf('--tools') + 1], 'Read,Grep,Glob');
      assert.equal(args[args.indexOf('--disallowedTools') + 1], 'mcp__*');
      assert.ok(!args.some((arg) => /bare|bypass|dangerously|^--allowed-?tools|fallback-model|add-dir|^--mcp-config/i.test(arg)), args.join(' '));
    }
    const turn = started.find(({ args }) => args.includes('--model')).args;
    assert.deepEqual(['--model', '--effort'].map((flag) => turn[turn.indexOf(flag) + 1]), ['opus', 'high']);
    assert.deepEqual(JSON.parse(turn[turn.indexOf('--json-schema') + 1]), schema);
  } finally { delete process.env.CLAUDE_CONFIG_DIR; }
});

test('an answer of the wrong shape is corrected once, with the first turn in the prompt', async () => {
  const { result, prompts } = await opus(project(), { turns: [{ text: '{"other":1}' }, {}] });
  assert.deepEqual([result.status, prompts.length], ['ok', 2], result.error);
  assert.match(prompts[1].prompt, /Review the change\.[\s\S]*\{"other":1\}[\s\S]*no findings/);
  assert.equal(result.tokens.output, 6);
});

test('a later run starts a new thread', async () => {
  const repo = project();
  const first = await opus(repo);
  const again = await run(repo, {}, { resume: first.result.runId, writer: undefined });
  assert.deepEqual([again.result.status, again.result.threadFallback, again.result.opening, again.result.model.family], ['ok', 'new_thread', 'new_thread', 'opus'], again.result.error);
});

test('reads are recorded; one outside the work directory is flagged unless it was refused', async () => {
  const inside = { name: 'Read', input: { file_path: '$CWD/files/src/a.js' } };
  const outside = { name: 'Read', input: { file_path: '/etc/hosts' } };
  for (const [more, expected, warnings] of [[[inside, { name: 'Grep', input: { pattern: '/etc/x', path: 'files' } }], false, []], [[inside, outside], true, []],
    [[{ ...outside, denied: true }], false, ['claude: these reads were refused or failed: Read /etc/hosts']]]) {
    const tools = [PATCH, ...more];
    const { result, record } = await opus(project(), { turns: [{ tools }] });
    assert.deepEqual([result.status, result.outsideRead, result.toolCalls, result.warnings], ['ok', expected, [], warnings], result.error);
    assert.equal(record.commands.length, tools.filter(({ denied }) => !denied).length);
  }
});

test('a review that did not read the patch is an error', async () => {
  const other = { name: 'Read', input: { file_path: '$CWD/files/src/a.js' } };
  const grep = { name: 'Grep', input: { pattern: 'x', path: '$CWD/change.patch' } };
  const elsewhere = { name: 'Read', input: { file_path: '$CWD/files/change.patch' } };
  for (const tools of [[], [other], [grep], [elsewhere], [{ ...PATCH, denied: true }], [{ ...PATCH, failed: true }], [{ ...PATCH, open: true }]]) {
    const { result } = await opus(project(), { turns: [{ tools, findings: [finding()] }] });
    assert.deepEqual([result.status, result.errorClass, result.findings, result.fallback], ['error', 'no_read', [], undefined], JSON.stringify(tools));
    assert.match(result.error, /did not read change\.patch/);
    const refused = tools.some(({ denied, failed }) => denied || failed);
    assert.equal(/refused or failed: Read .*change\.patch/.test(result.warnings.join()), refused);
  }
  // A relative path and another name of the directory lead to the same file, a second try counts, and so does the read before a correction.
  const relative = { name: 'Read', input: { file_path: 'change.patch' } };
  const alias = path.join(SANDBOX, 'alias');
  fs.symlinkSync(fs.realpathSync(os.tmpdir()), alias);
  const viaAlias = { name: 'Read', input: { file_path: `${alias}/$NAME/change.patch` } };
  for (const turns of [[{ tools: [relative] }], [{ tools: [viaAlias] }], [{ tools: [{ ...PATCH, failed: true }, PATCH] }], [{ text: '{"other":1}' }, { tools: [] }]]) {
    const { result } = await opus(project(), { turns });
    assert.equal(result.status, 'ok', result.error);
  }
});

test('a session with an MCP server or another tool gets no content, and a call to one ends the run', async () => {
  const tools = ['Read', 'Grep', 'Glob'];
  for (const init of [{ mcp_servers: [{ name: 'mail', status: 'connected' }] }, { mcp_servers: null }, { tools: [...tools, 'Bash'] }, { tools: [...tools, 'mcp__mail__send'] }, { tools: null }]) {
    assertStopped(await opus(project(), { init }), 'sandbox_bypass', /so it was stopped/);
    const late = await opus(project(), { turnInit: init, turns: [{ hang: true }] });
    assert.deepEqual([late.result.errorClass, late.result.findings], ['sandbox_bypass', []], JSON.stringify(init));
  }
  assert.equal((await opus(project(), { init: { tools: [...tools, 'StructuredOutput', 'EndConversation'] } })).result.status, 'ok');
  for (const name of ['Bash', 'mcp__mail__send', 'constructor']) {
    const { result } = await opus(project(), { turns: [{ tools: [PATCH, { name, input: {} }], findings: [finding()] }] });
    assert.deepEqual([result.status, result.errorClass, result.toolCalls, result.findings], ['error', 'sandbox_bypass', [name], []]);
  }
});

// --- Never a paid way ------------------------------------------------------------------------------

test('without a proven claude.ai subscription nothing is sent', async () => {
  const login = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' };
  for (const change of [{ authMethod: 'api_key' }, { authMethod: 'api_key_helper' }, { authMethod: 'oauth_token' }, { authMethod: 'third_party' }, { authMethod: undefined }, { apiProvider: 'bedrock' }, { apiProvider: undefined },
    { subscriptionType: 'free' }, { subscriptionType: '' }, { subscriptionType: null }, { subscriptionType: 5 }]) {
    assertStopped(await opus(project(), { login: { ...login, ...change } }), 'paid_route_blocked', /does not show a claude\.ai subscription.*claude auth login/);
  }
  for (const none of [{ loggedIn: false, authMethod: 'none' }, null, 'Signed in', '[]']) assertStopped(await opus(project(), { login: none }), 'auth', /claude auth login/);
});

test('a session that uses a key, or does not say so, is stopped', async () => {
  for (const keySource of ['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key', 'something new', null]) {
    assertStopped(await opus(project(), { keySource }), 'paid_route_blocked', /API key|how it is paid/);
    const late = await opus(project(), { turnKeySource: keySource });
    assert.deepEqual([late.result.errorClass, late.result.findings, late.result.fallback], ['paid_route_blocked', [], undefined]);
  }
});

test('usage credits never pay', async () => {
  const usage = (percent, enabled, extra = {}) => ({ limits: [{ kind: 'session', percent, ...extra }], extra_usage: enabled === undefined ? null : { is_enabled: enabled } });
  for (const open of [usage(99, false), { limits: [{ kind: 'session', percent: 5 }, { kind: 'weekly_scoped', percent: 100, scope: { model: { display_name: 'Sonnet' } } }], extra_usage: { is_enabled: false } }]) {
    const { result } = await opus(project(), { usage: open });
    assert.equal(result.status, 'ok', `${JSON.stringify(open)} ${result.error}`);
  }
  for (const closed of [usage(100, false), { limits: [], extra_usage: { is_enabled: false } }, usage(undefined, false), usage(100, false, { scope: { model: { display_name: 'Opus' } } })]) {
    assertStopped(await opus(project(), { usage: closed }), 'quota', /quota/);
  }
  for (const closed of [usage(80, true), usage(80), null, { limits: [], extra_usage: null }, { limits: null, extra_usage: { is_enabled: true } }]) {
    assertStopped(await opus(project(), { usage: closed }), 'paid_route_blocked', /credits.*off/);
  }
  const limit = (info) => [{ type: 'rate_limit_event', rate_limit_info: info }];
  for (const info of [{ status: 'rejected', errorCode: 'credits_required' }, { status: 'allowed_warning', overageEnabled: true }]) {
    const { result } = await opus(project(), { turns: [{ events: limit(info), hang: true }] });
    assert.deepEqual([result.errorClass, result.fallback], ['quota', undefined], JSON.stringify(info));
  }
  const harmless = await opus(project(), { turns: [{ events: limit({ status: 'allowed_warning', overageEnabled: false }) }] });
  assert.equal(harmless.result.status, 'ok');
});

test('Fable is asked only when the account shows that credits are off', async () => {
  const usage = (percent, extra) => ({ limits: [{ kind: 'session', percent }], ...extra });
  for (const open of [usage(10, { extra_usage: { is_enabled: true } }), usage(10, { extra_usage: {} }), usage(10, { extra_usage: null }), usage(10), null]) {
    for (const options of [{ family: 'fable' }, { model: 'fable' }]) {
      const stopped = await opus(project(), { usage: open }, options);
      assertStopped(stopped, 'paid_route_blocked', /usage credits.*off/);
      assert.deepEqual(stopped.result.sentFiles, []);
    }
  }
  const off = await opus(project(), { usage: usage(95, { extra_usage: { is_enabled: false } }) }, { family: 'fable' });
  assert.deepEqual([off.result.status, off.result.model.family], ['ok', 'fable'], off.result.error);
});

test('the quota question before a correction ends with the time limit of the run', async () => {
  const { result, prompts } = await opus(project(), { turns: [{ text: '{"other":1}' }], hangUsage: 2 }, { timeout: 8 }, { requestMs: 40_000 });
  assert.deepEqual([result.errorClass, result.error, prompts.length], ['timeout', 'claude /usage: no reply', 1]);
  assert.ok(result.wallSec < 25, `${result.wallSec} s`);
});

test('a result that was cut off or is marked as an error does not count', async () => {
  const errors = ['Failed to provide valid structured output'];
  for (const cut of [{ subtype: 'error_max_structured_output_retries', is_error: false, errors }, { subtype: 'error_during_execution', is_error: true, errors }, { subtype: 'error_max_turns', is_error: false },
    { subtype: 'success', is_error: true, result: 'stopped' }]) {
    const { result } = await opus(project(), { turns: [{ findings: [finding()], result: cut }] });
    assert.deepEqual([result.status, result.errorClass, result.findings], ['error', 'turn_failed', []], JSON.stringify(cut));
    assert.equal(result.error, cut.errors?.[0] ?? cut.result ?? `the turn ended as ${cut.subtype}`);
  }
});

test('only the model that was asked for counts', async () => {
  const { result } = await opus(project(), { turns: [{ model: 'claude-sonnet-9-1' }] });
  assert.deepEqual([result.errorClass, result.findings, result.model.reported], ['model_unresolved', [], 'claude-sonnet-9-1']);
});

test('errors of the CLI get their class, and account data stays out of the text', async () => {
  for (const [name, errorClass] of [['rate_limit', 'quota'], ['authentication_failed', 'auth'], ['billing_error', 'paid_route_blocked'], ['cloud_credential_error', 'paid_route_blocked'], ['server_error', 'unavailable'], ['unknown', 'turn_failed']]) {
    const { result } = await opus(project(), { turns: [{ error: { class: name, text: 'failed for owner@example.com' } }] });
    assert.deepEqual([result.errorClass, result.error], [errorClass, 'failed for <id>']);
  }
  const dead = await opus(project(), { turns: [{ die: true }] });
  assert.equal(dead.result.errorClass, 'unavailable');
  const missing = await runJob(reviewJob(project(), { family: 'opus' }), { command: [path.join(SANDBOX, 'no-claude')], timing: TIMING });
  assert.deepEqual([missing.errorClass, missing.error], ['unavailable', 'cannot run claude: ENOENT']);
});

test('a hanging turn ends at the deadline and leaves no process', async () => {
  const { result } = await opus(project(), { turns: [{ hang: true }], stubborn: true, helper: true }, { timeout: 4 });
  assert.deepEqual([result.errorClass, result.fallback], ['timeout', undefined]);
});

// --- Who may be started ----------------------------------------------------------------------------

test('a host never starts its own models, and Claude takes over', async () => {
  for (const host of ['codex']) {
    const own = await run(project(), {}, { host, family: 'sol', writer: 'claude' });
    assert.deepEqual([own.result.errorClass, own.events, own.result.fallback.family], ['host_model', [], 'opus']);
    const same = await run(project(), {}, { host, family: 'sol' });
    assert.deepEqual([same.result.errorClass, same.events], ['same_family', []]);
    const next = await run(project(), {}, { host, writer: 'claude' });
    assert.deepEqual([next.result.model.family, next.result.skipped.map(({ errorClass }) => errorClass)], ['carbon', ['host_model']], next.result.error);
  }
  const ownPi = await run(project(), {}, { host: 'pi', family: 'sol', writer: 'claude' });
  assert.deepEqual([ownPi.result.errorClass, ownPi.events, ownPi.result.fallback], ['host_model', [], undefined]);
  const agy = await run(project(), {}, { host: 'pi', family: 'carbon', writer: 'sol' });
  assert.deepEqual([agy.result.errorClass, agy.prompts, agy.result.sentFiles, agy.result.fallback], ['paid_route_blocked', [], [], undefined]);
  assert.match(agy.result.error, /proof of the active agy subscription route/);
  const nobody = await run(project(NO_SETTINGS));
  assert.deepEqual([nobody.result.fallback.family, nobody.events], ['opus', []]);
});

test('Claude stays an agent of its own host', async () => {
  for (const host of [undefined, 'claude']) {
    const { result, events } = await run(project(), {}, { host, family: 'opus' });
    assert.deepEqual([result.errorClass, result.error, events], ['input_error', 'unknown external model family: opus', []]);
    assert.equal((await run(project(), {}, { host, family: 'sol', writer: 'claude' })).result.status, 'ok');
  }
  const wrong = await run(project(), {}, { host: 'constructor', family: 'opus' });
  assert.deepEqual([wrong.result.errorClass, wrong.events], ['input_error', []]);
});

test('inside Claude Code no other host is accepted', async () => {
  for (const name of INSIDE_CLAUDE) {
    process.env[name] = '1';
    try {
      for (const host of ['codex', 'pi']) {
        const { result, events } = await opus(project(), {}, { host });
        assert.deepEqual([result.status, result.errorClass, result.fallback, events], ['error', 'input_error', undefined, []]);
        assert.match(result.error, new RegExp(`cannot be ${host}, because ${name} is set.*Leave out --host`));
      }
      assert.equal((await run(project(), {}, { host: undefined, family: 'sol', writer: 'claude' })).result.status, 'ok', 'the normal host is not affected');
    } finally { delete process.env[name]; }
  }
});

test('a secret in the change goes to nobody and nobody is named', async () => {
  const repo = project();
  repo.write('config/x.pem', 'x');
  const stopped = await opus(repo);
  assertStopped(stopped, 'secret_blocked', /x\.pem/);
  assert.deepEqual(stopped.events, []);
  // Found before any model was chosen, and outside of a repository.
  const newRequest = () => { throw new ReviewError('secret_blocked', 'x.pem'); };
  assertStopped(await opus(project(), {}, { newRequest }), 'secret_blocked', /x\.pem/);
  const outside = await runJob(reviewJob({ dir: SANDBOX }, { family: 'opus' }), { command: () => assert.fail('started'), timing: TIMING });
  assert.deepEqual([outside.status, outside.fallback], ['error', undefined]);
});

test('Claude gets no write access and no role without files', async () => {
  for (const role of ['implementer', 'researcher']) {
    const { result, events } = await opus(project(), {}, { roles: [role], prepare: () => ({ sentFiles: [] }) });
    assert.deepEqual([result.errorClass, events], ['unavailable', []], role);
  }
});

// --- Selection -------------------------------------------------------------------------------------

const choose = (settings, options) => select({ risk: 'small', writer: 'sol', host: 'codex', paths: ['src/util.ts'], models: loadModels(project({ settings }).dir), ...options });
const reviewers = (...args) => choose(...args).reviewers.map(({ family, via, role }) => [family, via, ...(role ? [role] : [])]);

test('on a Codex host GPT code goes to Opus and never back to GPT', () => {
  const OPUS = ['opus', 'script'];
  for (const writer of ['sol', 'astra', 'gpt']) {
    for (const risk of ['small', 'normal']) assert.deepEqual(reviewers(ALLOW_ALL, { writer, risk }), [OPUS]);
    assert.deepEqual(reviewers(ALLOW_ALL, { writer, risk: 'risky' }), [OPUS, ['carbon', 'script']]);
    assert.deepEqual(reviewers(ALLOW_ALL, { writer, risk: 'risky', third: 'astra' }), [OPUS, ['carbon', 'script']]);
    const alone = choose(null, { writer, risk: 'risky' });
    assert.deepEqual(alone.reviewers.map(({ family }) => family), ['opus', 'opus']);
    assert.match(alone.warnings.join(), /^no_second_family/);
  }
});

test('code by others gets a fresh agent of the host, which needs no setting', () => {
  userSettings(null);
  try {
    for (const host of ['codex', 'pi']) {
      const local = [['sol', 'agent']];
      const risky = host === 'codex' ? [['opus', 'script'], ...local] : local;
      assert.deepEqual(reviewers(null, { host, writer: 'claude' }), local);
      assert.deepEqual(reviewers(null, { host, writer: 'claude', risk: 'risky' }), risky);
      assert.deepEqual(reviewers(null, { host, writer: 'claude', risk: 'risky', third: 'carbon' }), risky, 'carbon stays off');
    }
  } finally { userSettings(ALL_ON); }
});

test('Claude and agents of the host get every rubric, the others the security ones', () => {
  const on = (host, options) => choose(ALLOW_ALL, { host, writer: 'claude', paths: ['supabase/migrations/x.sql'], ...options }).rubrics;
  const { opus: all, sol: security } = on('claude');
  assert.ok(all.length > security.length && security.length > 0);
  assert.deepEqual(on('codex', { third: 'fable' }), { opus: all, sol: all, fable: all });
  assert.deepEqual(on('codex', { writer: 'sol' }), { opus: all, carbon: security });
  assert.deepEqual(on('pi', { third: 'fable' }), { sol: all, carbon: all });
  assert.deepEqual(on('pi', { writer: 'sol' }), { carbon: all });
});

test('without --host nothing changes, and a wrong host is refused', () => {
  const plain = choose(ALLOW_ALL, { host: undefined, writer: 'claude', risk: 'risky' });
  assert.deepEqual(plain.reviewers, [{ family: 'opus', effort: 'high' }, { family: 'sol', effort: 'high' }]);
  assert.throws(() => choose(null, { host: 'constructor' }), /--host must be one of: claude, codex, pi/);
});
