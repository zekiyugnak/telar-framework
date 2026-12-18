'use strict';
// tl-telar-model-ask.js: research and plan critique through a scripted `agy acp`. No live model, no network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./fixtures/review-harness');
const { ask } = require('../../scripts/tl-telar-model-ask');
const { review } = require('../../scripts/tl-telar-model-review');
const { runJob } = require('../../scripts/tl-telar-model-run');
const GeminiAcp = require('../../scripts/providers/gemini-acp');

const { ALL_ON, TIMING, userSettings, project, readEvents, assertNoProcesses } = harness;

// Claude Code sets these for what it starts, also for these tests; with them no other host is accepted.
for (const name of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION']) delete process.env[name];

const PAID = { providers: { gemini: { enabled: true, paidTiers: ['ultra'] } } };
const NEON = { tier: { id: 'ultra' }, models: ['gemini-4-neon'] };
const CARBON = { tier: { id: 'ultra' }, models: ['gemini-4.9-carbon'] };
const CLAIMS = (claims) => ({ text: JSON.stringify({ summary: 'Short answer.', claims }) });
const fetchOf = (url, extra) => ({ kind: 'fetch', title: `Read ${url}`, rawInput: { url }, ...extra });
const READ_A = { approval: fetchOf('https://example.org/a') }; // the turn reads the page that SOURCED names
const SOURCED = { ...CLAIMS([{ text: 'A is true.', source: 'https://example.org/a' }, { text: 'B is likely.', source: null }]), ...READ_A };
const FAKE_TOKEN = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`; // made up
const PLAN = 'docs/plan.md';
const PLAN_TEXT = '# Plan\n\n1. Add the table.\n2. Backfill it before the app reads it.\n';
const OBJECTIONS = { text: JSON.stringify({ summary: 'Adds a table.', objections: [
  { where: 'step 2', quote: 'Backfill it before the app reads it.', problem: 'No order is enforced.', scenario: 'The app reads first.', severity: 'high' },
  { where: 'step 1', quote: 'not in the plan at all', problem: 'x', scenario: 'y', severity: 'low' }] }) };

async function withUser(settings, body) {
  userSettings(settings);
  try { return await body(); } finally { userSettings(ALL_ON); }
}

/** One ask with a scripted agy; `scenario` is its scenario and `options` the call. */
async function run(repo, options, scenario = {}) {
  const before = readEvents(repo.log).length;
  const result = await ask({ cwd: repo.dir, timeout: 20, ...options }, { command: (provider) => harness.command(repo, provider, scenario), timing: TIMING });
  const events = readEvents(repo.log).slice(before);
  await assertNoProcesses(events);
  const prompts = events.filter((event) => event.method === 'session/prompt').map((event) => event.params.prompt[0].text);
  const replies = Object.fromEntries(events.filter((event) => event.reply?.result?.outcome).map((event) => [event.reply.id, event.reply.result.outcome]));
  return { result, events, prompts, replies, allowed: Object.values(replies).filter(({ optionId }) => optionId === 'allow').length, methods: events.filter((event) => event.method).map((event) => event.method) };
}

const researcher = { role: 'researcher', question: 'Which sign-in methods does the CLI offer?' };
const critic = { role: 'planCritic', plan: PLAN };
const withPlan = (settings) => { const repo = project(settings === undefined ? {} : { settings }); repo.write(PLAN, PLAN_TEXT); return repo; };

test('with nothing turned on both roles go to Claude and no provider starts', async () => {
  await withUser(null, async () => {
    const repo = withPlan();
    for (const [options, claude] of [[researcher, 'sonnet'], [critic, 'opus']]) {
      const { result, events } = await run(repo, options);
      assert.deepEqual([result.status, result.errorClass, result.fallback.family, result.fallback.effort, events], ['error', 'not_enabled', claude, 'high', []], options.role);
    }
  });
});

test('research sends the question only, into an empty directory, and marks claims without a source', async () => {
  await withUser(PAID, async () => {
    const repo = project({ settings: null });
    repo.write('secret-project-file.js', 'const projectCode = 1;\n');
    const { result, events, prompts, methods } = await run(repo, researcher, { ...NEON, turns: [SOURCED] });
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.model.family, 'neon');
    assert.deepEqual(result.sentFiles, []);
    assert.deepEqual(events.find((event) => event.workDir).workDir, {});
    assert.ok(prompts[0].includes(researcher.question));
    assert.ok(!/projectCode|secret-project-file/.test(prompts.join()), 'no project content in the prompt');
    assert.deepEqual(result.claims.map(({ unsourced, source }) => [unsourced, source]), [[false, 'https://example.org/a'], [true, null]]);
    assert.ok(methods.includes('session/set_mode'));
    assert.deepEqual(events.filter((event) => event.turnMode).map((event) => event.turnMode), ['default'], 'plan mode is never used');
    assert.ok(result.warnings.some((warning) => /not proven/.test(warning)), 'the unproven web permission is stated');
  });
});

test('a source that is no web address counts as no source, and no source at all is no answer', async () => {
  await withUser(PAID, async () => {
    const repo = project({ settings: null });
    const odd = await run(repo, researcher, { ...NEON, turns: [{ ...CLAIMS([{ text: 'A.', source: 'https://example.org/a' }, { text: 'B.', source: 'file:///etc/passwd' }, { text: 'C.', source: 'see the docs' }]), ...READ_A }] });
    assert.deepEqual(odd.result.claims.map(({ unsourced, unverified }) => [unsourced, unverified]), [[false, false], [true, false], [true, false]]);
    const none = await run(repo, researcher, { ...NEON, turns: [{ ...CLAIMS([{ text: 'A.', source: null }]), ...READ_A }] });
    assert.deepEqual([none.allowed, none.result.status, none.result.errorClass, none.result.fallback], [1, 'error', 'no_sources', { family: 'sonnet', effort: 'high', reason: 'neon: no_sources' }]);
    const empty = await run(repo, researcher, { ...NEON, turns: [{ ...CLAIMS([]), ...READ_A }] });
    assert.deepEqual([empty.allowed, empty.result.errorClass], [1, 'no_sources']);
  });
});

test('an address that no web read stands behind is no source', async () => {
  const invented = CLAIMS([{ text: 'A.', source: 'https://never-read.example.org/page' }]);
  await withUser(PAID, async () => {
    const repo = project({ settings: null });
    const unread = [
      ['no tool at all', {}],
      ['a rejected search', { approval: { kind: 'other', name: 'search_web', rawInput: { query: 'x' } } }],
      ['a search that ran, which names no page', { tool: { name: 'search_web', args: { query: 'x' } } }],
      ['a read that was rejected after it was reported', {
        toolBefore: { toolCallId: 't1', name: 'read_url_content', args: { Url: 'https://example.org/a' } },
        approval: { kind: 'other', name: 'read_url_content', rawInput: { Url: 'https://example.org/a' } } }],
      ['a read that failed', { ...READ_A, tool: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' } }],
    ];
    for (const [name, turn] of unread) {
      const { result } = await run(repo, researcher, { ...NEON, turns: [{ ...invented, ...turn }] });
      assert.deepEqual([result.status, result.errorClass, result.fallback?.family], ['error', 'no_sources', 'sonnet'], name);
    }
    // One page was read: the claims stay, and those that name another page are marked.
    const claims = CLAIMS([{ text: 'A.', source: 'https://example.org/a#part' }, { text: 'B.', source: 'https://never-read.example.org/page' }]);
    const mixed = await run(repo, researcher, { ...NEON, turns: [{ ...claims, ...READ_A }] });
    assert.deepEqual(mixed.result.claims?.map(({ unsourced, unverified }) => [unsourced, unverified]), [[false, false], [false, true]], mixed.result.error);
    // agy can also read without asking; that is a read too, and nothing outside the work directory.
    const observed = await run(repo, researcher, { ...NEON, turns: [{ ...claims, tool: { name: 'read_url_content', args: { Url: 'https://example.org/a' } } }] });
    assert.deepEqual([observed.result.status, observed.result.outsideRead, observed.result.claims?.map(({ unverified }) => unverified)], ['ok', false, [false, true]], observed.result.error);
  });
  // Web search is off for Codex, so nothing that it names was read.
  await withUser({ providers: { codex: { enabled: true } }, roles: { researcher: ['sol:high'] } }, async () => {
    const { result } = await run(project({ settings: null }), researcher, { turns: [invented] });
    assert.deepEqual([result.status, result.errorClass, result.fallback], ['error', 'no_sources', { family: 'sonnet', effort: 'high', reason: 'sol: no_sources' }]);
  });
});

test('research needs at least one claim whose source was read; only http/https and a final slash may differ', async () => {
  await withUser(PAID, async () => {
    const repo = project({ settings: null });
    const go = (read, ...sources) => run(repo, researcher, { ...NEON, turns: [{ ...CLAIMS(sources.map((source) => ({ text: 'A.', source }))), approval: fetchOf(read) }] });
    const page = 'https://example.org/a';
    const unread = [['invented', page, 'https://never-read.example.org/x'], ['invented and none', page, 'https://never-read.example.org/x', null], ['a page below', page, 'https://example.org/a/b'],
      ['another host', page, 'https://www.example.org/a'], ['another port', page, 'https://example.org:8443/a'], ['another query', page, 'https://example.org/a?b=1'], ['other letters', page, 'https://example.org/A'],
      ['two slashes', page, 'https://example.org/a//'], ['a slash in the query', `${page}?next=`, `${page}?next=/`]];
    for (const [name, read, ...sources] of unread) {
      const { result, allowed } = await go(read, ...sources);
      assert.deepEqual([allowed, result.status, result.errorClass, result.claims, result.fallback], [1, 'error', 'no_sources', [], { family: 'sonnet', effort: 'high', reason: 'neon: no_sources' }], name);
    }
    for (const [read, source] of [[page, 'http://example.org/a'], [page, 'https://example.org/a/'], ['http://example.org/a/', page], ['https://example.org', 'http://example.org/']]) {
      const { result } = await go(read, source);
      assert.deepEqual([result.status, result.claims.map(({ unverified }) => unverified)], ['ok', [false]], `${read} ${source}: ${result.error}`);
    }
  });
});

test('research may read the web one approved request at a time, and nothing else is allowed', async () => {
  await withUser(PAID, async () => {
    const repo = project({ settings: null });
    const approval = [
      fetchOf('https://example.org/a', { title: 'Read a page' }), fetchOf('http://localhost:8080/x'), fetchOf('file:///etc/passwd'),
      { kind: 'other', name: 'search_web', title: 'search' }, { name: 'read_url_content' }, { kind: 'fetch' },
      { kind: 'edit', name: 'write_file' }, { kind: 'execute', name: 'run_command' },
    ];
    const { result, replies } = await run(repo, researcher, { ...NEON, turns: [{ ...SOURCED, approval }] });
    assert.equal(result.status, 'ok', result.error);
    assert.deepEqual(approval.map((_, index) => replies[String(index + 1)]), ['allow', ...Array(7).fill('deny')].map((optionId) => ({ outcome: 'selected', optionId })), 'only the public page, and only once');
    assert.deepEqual(result.toolCalls, ['web read approved: https://example.org/a'], 'the record names the address, not the title');
  });
});

test('the number of web approvals is limited for the whole run, not for each turn', async () => {
  await withUser(PAID, async () => {
    const many = (from) => Array.from({ length: 5 }, (_, index) => fetchOf(`https://example.org/${from + index}`));
    const answer = CLAIMS([{ text: 'A.', source: 'https://example.org/0' }]);
    const { result, allowed, prompts } = await run(project({ settings: null }), researcher, { ...NEON, turns: [{ text: 'not json', approval: many(0) }, { ...answer, approval: many(5) }] });
    assert.equal(result.status, 'ok', result.error);
    assert.deepEqual([prompts.length, allowed], [2, 8]);
  });
});

const OPTIONS = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'deny', kind: 'reject_once' }];
/** What a research run without earlier tool calls answers to one permission request. */
function decide(toolCall, options = OPTIONS) {
  const adapter = new GeminiAcp({ command: [], access: 'none' });
  adapter.web = true;
  return adapter.decline('session/request_permission', { toolCall: { toolCallId: 't1', ...toolCall }, options }).result.outcome.optionId;
}

test('a web read is approved only with exactly one complete address and nothing else that it could do', () => {
  const url = 'https://example.org/docs';
  const good = {
    rawInput: { kind: 'fetch', rawInput: { url } }, args: { kind: 'fetch', name: 'read_url_content', args: { Url: url } },
    'the same address twice': { kind: 'fetch', rawInput: { url }, args: { Url: url, toolSummary: `Reading ${url}.` } },
    'a list of one': { kind: 'fetch', rawInput: { urls: [url] } }, 'other harmless fields': { kind: 'fetch', rawInput: { url, description: 'Read the docs', timeout: 5 } },
  };
  for (const [name, toolCall] of Object.entries(good)) assert.equal(decide(toolCall), 'allow', name);
  const bad = {
    'no input': { kind: 'fetch' }, 'address null': { kind: 'fetch', rawInput: { url: null } }, 'address only in the title': { kind: 'fetch', title: `Read ${url}` },
    'address only in a text': { kind: 'fetch', rawInput: { summary: `Read ${url}` } }, 'incomplete address': { kind: 'fetch', rawInput: { url: 'example.org/docs' } },
    'URL': { kind: 'fetch', rawInput: { URL: 'http://169.254.169.254/' } }, uri: { kind: 'fetch', rawInput: { uri: 'file:///etc/hosts' } },
    urls: { kind: 'fetch', rawInput: { urls: ['http://localhost:8080/'] } }, 'args.url': { kind: 'fetch', args: { url: 'http://localhost/' } },
    'two addresses': { kind: 'fetch', rawInput: { urls: [url, 'https://example.org/other'] } }, 'public and local address': { kind: 'fetch', rawInput: { url }, args: { Url: 'http://localhost/' } },
    'public address and null': { kind: 'fetch', rawInput: { url }, args: { Url: null } }, 'nested address': { kind: 'fetch', rawInput: { url, options: { proxy: { href: 'http://localhost/' } } } },
    'another address in an unknown field': { kind: 'fetch', rawInput: { url, next: 'http://localhost/' } },
    'command in the input': { kind: 'fetch', rawInput: { url, CommandLine: 'id' } }, 'command as a list': { kind: 'fetch', rawInput: { url, command: ['id'] } },
    'command tool': { kind: 'fetch', name: 'run_command', rawInput: { url } }, 'file tool': { kind: 'fetch', name: 'write_file', rawInput: { url } },
    'path in the input': { kind: 'fetch', rawInput: { url, path: '/tmp/x' } }, 'path in the locations': { kind: 'fetch', rawInput: { url }, locations: [{ path: '/tmp/x' }] },
    'input as text': { kind: 'fetch', rawInput: JSON.stringify({ url, CommandLine: 'id' }), args: { Url: url } },
    'another kind': { kind: 'other', rawInput: { url } }, 'no kind': { name: 'read_url_content', rawInput: { url } },
  };
  for (const [name, toolCall] of Object.entries(bad)) assert.equal(decide(toolCall), 'deny', name);
  assert.equal(decide(good.rawInput, OPTIONS.slice(1)), 'deny', 'never a lasting approval');
});

test('only public addresses can be read', () => {
  const bad = ['http://localhost/', 'http://localhost./', 'http://a.localhost/', 'http://router/', 'http://metadata.google.internal/', 'http://metadata.google.internal./', 'http://printer.local../',
    'http://router.lan/', 'http://wiki.corp/', 'http://x.home.arpa/', 'http://127.0.0.1.nip.io/', 'https://user:pw@example.org/', 'file:///etc/passwd', 'ftp://example.org/', 'https:example.org', ' https://example.org/',
    'http://0.0.0.0/', 'http://10.0.0.5/', 'http://127.0.0.1./', 'http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://169.254.169.254/', 'http://172.31.0.1/', 'http://192.168.1.1/',
    'http://100.64.0.1/', 'http://100.100.100.200/', 'http://198.18.0.1/', 'http://198.19.255.255/', 'http://224.0.0.1/', 'http://240.0.0.1/', 'http://255.255.255.255/', 'http://192.0.0.1/', 'http://203.0.113.1/',
    'http://[::]/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:8.8.8.8]/', 'http://[::127.0.0.1]/', 'http://[64:ff9b::a9fe:a9fe]/', 'http://[64:ff9b:1::1]/', 'http://[2002:7f00:1::]/', 'http://[2001:0:1::1]/',
    'http://[2001:db8::1]/', 'http://[fe80::1]/', 'http://[fe90::1]/', 'http://[febf::1]/', 'http://[fec0::1]/', 'http://[fc00::1]/', 'http://[fd00::1]/', 'http://[ff02::1]/'];
  const good = ['https://example.org/', 'http://example.org:8080/a?b=c', 'https://example.org./', 'https://8.8.8.8/', 'https://100.63.255.255/', 'https://100.128.0.1/', 'https://198.17.0.1/', 'https://172.32.0.1/', 'https://[2606:4700:4700::1111]/', 'https://[2a00:1450::1]/'];
  assert.deepEqual(bad.filter((url) => decide({ kind: 'fetch', rawInput: { url } }) !== 'deny'), [], 'approved by mistake');
  assert.deepEqual(good.filter((url) => decide({ kind: 'fetch', rawInput: { url } }) !== 'allow'), [], 'refused by mistake');
});

test('after a local tool there are no more web approvals, in no later turn either', async () => {
  await withUser(PAID, async () => {
    const repo = project({ settings: null });
    const local = {
      'a command': { name: 'run_command', args: { CommandLine: 'ls' } }, 'an unknown tool': { name: 'something_new' },
      'a fetch that has a path': { name: 'x', kind: 'fetch', locations: [{ path: 'notes.txt' }] },
      'a local address': { name: 'read_url_content', args: { Url: 'http://localhost/' } },
    };
    for (const [name, tool] of Object.entries(local)) {
      const { allowed, result } = await run(repo, researcher, { ...NEON, turns: [{ ...SOURCED, toolBefore: tool }] });
      assert.deepEqual([allowed, result.status, result.fallback?.family], [0, 'error', 'sonnet'], name);
    }
    const later = await run(repo, researcher, { ...NEON, turns: [{ text: 'not json', tool: local['a command'] }, SOURCED] });
    assert.deepEqual([later.prompts.length, later.allowed], [2, 0]);
    const asked = await run(repo, researcher, { ...NEON, turns: [{ ...SOURCED, approval: [{ kind: 'execute', name: 'run_command' }, READ_A.approval] }] });
    assert.deepEqual([asked.replies['1'].optionId, asked.allowed], ['deny', 0], 'a request for a command closes the web too');
    // Web tools close nothing, not even when agy reports them before it fills in the address.
    const web = [{ name: 'search_web', args: { query: 'x' } }, { toolCallId: 't1', kind: 'fetch' }];
    const open = await run(repo, researcher, { ...NEON, turns: [{ ...SOURCED, toolBefore: web }] });
    assert.deepEqual([open.allowed, open.result.status], [1, 'ok'], open.result.error);
    const filledIn = [{ toolCallId: 't9', kind: 'fetch' }, { sessionUpdate: 'tool_call_update', toolCallId: 't9', locations: [{ path: '/etc/hosts' }] }];
    assert.equal((await run(repo, researcher, { ...NEON, turns: [{ ...SOURCED, toolBefore: filledIn }] })).allowed, 0, 'a later update shows the path');
  });
});

test('research that read a file outside its empty directory fails and goes to Claude', async () => {
  await withUser(PAID, async () => {
    const tool = { name: 'view_file', locations: [{ path: '/Users/someone/private/notes.txt' }] };
    const { result, allowed } = await run(project({ settings: null }), researcher, { ...NEON, turns: [{ ...SOURCED, tool }] });
    assert.deepEqual([allowed, result.status, result.errorClass, result.outsideRead, result.claims], [1, 'error', 'outside_read', true, []]);
    assert.deepEqual(result.fallback, { family: 'sonnet', effort: 'high', reason: 'neon: outside_read' });
  });
});

test('a local tool call ends research wherever agy puts its path, also in a later update', async () => {
  await withUser(PAID, async () => {
    const file = '/Users/someone/private/notes.txt';
    const update = (extra) => ({ sessionUpdate: 'tool_call_update', toolCallId: 't9', ...extra });
    const forms = {
      'args.AbsolutePath': { name: 'view_file', args: { AbsolutePath: file } },
      'rawInput.path': { name: 'view_file', kind: 'read', rawInput: { path: file } },
      'a later update': [{ toolCallId: 't9', name: 'view_file' }, update({ locations: [{ path: file }] })],
      'an update that the next one empties': [{ toolCallId: 't9', name: 'view_file' }, update({ rawInput: { path: file } }), update({ rawInput: {}, status: 'completed' })],
      'a web read that turns out to be local': [{ toolCallId: 't9', kind: 'fetch' }, update({ rawInput: { path: file } }), update({ rawInput: { url: 'https://example.org/a' } })],
      'an update without a call': update({ name: 'view_file', rawInput: { path: file } }),
      'a refused request that ran all the same': { approval: [READ_A.approval, { kind: 'read', rawInput: { path: file } }], tool: { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' } },
    };
    for (const [name, form] of Object.entries(forms)) {
      const { result, allowed } = await run(project({ settings: null }), researcher, { ...NEON, turns: [{ ...SOURCED, ...(form.approval ? form : { tool: form }) }] });
      assert.deepEqual([allowed, result.status, result.errorClass, result.outsideRead, result.claims], [1, 'error', 'outside_read', true, []], name);
      assert.deepEqual(result.fallback, { family: 'sonnet', effort: 'high', reason: 'neon: outside_read' }, name);
      assert.ok(form.approval || result.toolCalls.some((text) => text.includes(file)), `${name}: the path is shown`);
      assert.doesNotMatch(JSON.stringify(result), /SOURCE-OUTPUT/, name);
    }
    // Research has no use for any local tool, so one that names no path ends it too.
    for (const tool of [{ name: 'run_command', args: { CommandLine: 'env' } }, { name: 'something_new' }]) {
      const { result } = await run(project({ settings: null }), researcher, { ...NEON, turns: [{ ...SOURCED, tool }] });
      assert.deepEqual([result.status, result.errorClass, result.fallback?.family], ['error', 'outside_read', 'sonnet'], tool.name);
    }
  });
});

test('a local tool whose request was refused did not run and does not end research', async () => {
  await withUser(PAID, async () => {
    const local = { name: 'view_file', kind: 'read', rawInput: { path: '/Users/someone/private/notes.txt' } };
    const failed = { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' };
    const cases = {
      'request only': {}, 'the agent reports the failure': { tool: failed }, 'reported after the request': { tool: [{ toolCallId: 't2', ...local, status: 'pending' }, failed] },
      'reported before the request': { toolBefore: { toolCallId: 't2', ...local, status: 'pending' } },
    };
    for (const [name, turn] of Object.entries(cases)) {
      const { result, replies } = await run(project({ settings: null }), researcher, { ...NEON, turns: [{ ...SOURCED, approval: [READ_A.approval, local], ...turn }] });
      assert.equal(replies['2'].optionId, 'deny', name);
      // In the last case the local call closed the web before the page was asked for: no source, but no outside read either.
      const expected = name === 'reported before the request' ? ['error', 'no_sources', false] : ['ok', undefined, false];
      assert.deepEqual([result.status, result.errorClass, result.outsideRead], expected, `${name}: ${result.error}`);
    }
  });
});

test('web approval needs a role without project access and a turn that allows the web; plan critique has neither', async () => {
  await withUser(PAID, async () => {
    const approval = [{ kind: 'fetch', rawInput: { url: 'https://example.org/docs' } }, { kind: 'edit', name: 'write_file' }];
    const repo = withPlan();
    // Both guards are checked on their own: each case would be approved if only the other one existed.
    const raw = async (role, turn) => {
      const before = readEvents(repo.log).length;
      const result = await runJob({
        kind: 'guard', roles: [role], cwd: repo.dir, timeout: 20, family: 'carbon', turn: { schema: {}, ...turn }, emptyResult: {}, newRequest: () => ({}), checkRequest: (request) => request,
        useReserve: () => false, prepare: () => ({ sentFiles: [] }), converse: async ({ ask: send }) => ({ answer: await send('Hello') }),
      }, { command: (provider) => harness.command(repo, provider, { ...CARBON, turns: [{ text: 'x', approval }] }), timing: TIMING });
      assert.equal(result.status, 'ok', result.error);
      return readEvents(repo.log).slice(before).filter((event) => event.reply?.result?.outcome).map((event) => event.reply.result.outcome.optionId);
    };
    assert.deepEqual(await raw('researcher', { web: true }), ['allow', 'deny']);
    assert.deepEqual(await raw('planCritic', { web: true }), ['deny', 'deny'], 'the adapter looks at the access');
    assert.deepEqual(await raw('researcher', {}), ['deny', 'deny'], 'the adapter looks at the turn');

    const turns = [];
    const original = GeminiAcp.prototype.run;
    GeminiAcp.prototype.run = function spy(prompt, turn) { turns.push([this.access, turn.web]); return original.call(this, prompt, turn); };
    try {
      const { result, replies } = await run(repo, { ...critic, family: 'carbon' }, { ...CARBON, turns: [{ ...OBJECTIONS, approval }] });
      assert.equal(result.status, 'ok', result.error);
      assert.deepEqual(Object.values(replies).map(({ optionId }) => optionId), ['deny', 'deny']);
    } finally { GeminiAcp.prototype.run = original; }
    assert.deepEqual(turns, [['read', undefined]], 'the role does not ask for the web either');
  });
});

test('a plan with a secret in it, or one that git encrypts, goes to no provider', async () => {
  const cases = [
    ['a token', (repo) => repo.write(PLAN, `${PLAN_TEXT}\ntoken ${FAKE_TOKEN}\n`), /docs\/plan\.md \(GitHub token\)/],
    ['git-crypt', (repo) => { repo.write('.gitattributes', `${PLAN} filter=git-crypt diff=git-crypt\n`); repo.write(PLAN, PLAN_TEXT); }, /docs\/plan\.md \([^)]*encrypt[^)]*\)/],
  ];
  const providers = [['gemini', PAID, 'carbon', CARBON], ['codex', { providers: { codex: { enabled: true } } }, 'astra', {}]];
  for (const [provider, settings, family, scenario] of providers) {
    await withUser(settings, async () => {
      for (const [name, write, message] of cases) {
        const repo = project();
        write(repo);
        const { result, events } = await run(repo, { ...critic, family }, { ...scenario, turns: [OBJECTIONS] });
        assert.deepEqual([result.status, result.errorClass, result.fallback?.family, result.sentFiles, events], ['error', 'secret_blocked', 'opus', [], []], `${provider}: ${name}`);
        assert.match(result.error, message);
        assert.ok(!result.error.includes(FAKE_TOKEN));
      }
      const clean = await run(withPlan(), { ...critic, family }, { ...scenario, turns: [OBJECTIONS] });
      assert.equal(clean.result.status, 'ok', `${provider}: ${clean.result.error}`);
    });
  }
});

test('the plan of a nested repository does not go out on the permission of the outer one', async () => {
  await withUser(PAID, async () => {
    const repo = withPlan();
    repo.write('vendor/other/docs/plan.md', PLAN_TEXT);
    const nested = { ...critic, plan: 'vendor/other/docs/plan.md', family: 'carbon' };
    assert.equal((await run(repo, nested, { ...CARBON, turns: [OBJECTIONS] })).result.status, 'ok', 'an ordinary directory');
    execFileSync('git', ['init', '-q'], { cwd: path.join(repo.dir, 'vendor/other') });
    const { result, events } = await run(repo, nested, { ...CARBON, turns: [OBJECTIONS] });
    assert.deepEqual([result.errorClass, result.fallback?.family, result.sentFiles, events], ['not_permitted', 'opus', [], []]);
  });
});

test('a quote that is too short to mean anything does not count as quoted', async () => {
  await withUser(PAID, async () => {
    const quotes = ['a', '1.', 'the   ', 'Add the table.', '  2. Backfill it before the app reads it.\r\n'];
    const text = JSON.stringify({ summary: 's', objections: quotes.map((quote) => ({ where: 'w', quote, problem: 'p', scenario: 's', severity: 'low' })) });
    const { result } = await run(withPlan(), { ...critic, family: 'carbon' }, { ...CARBON, turns: [{ text }] });
    assert.deepEqual(result.objections.map(({ evidence }) => evidence), ['unverified', 'unverified', 'unverified', 'quoted', 'quoted'], result.error);
  });
});

test('plan critique sends the plan file, marks quotes that are not in the plan, and needs the read permission', async () => {
  await withUser(PAID, async () => {
    const repo = withPlan();
    const { result, prompts } = await run(repo, { ...critic, family: 'carbon' }, { ...CARBON, turns: [OBJECTIONS] });
    assert.equal(result.status, 'ok', result.error);
    assert.deepEqual(result.sentFiles, [PLAN]);
    assert.match(prompts[0], /4\t2\. Backfill it before the app reads it\./);
    assert.deepEqual(result.objections.map(({ evidence }) => evidence), ['quoted', 'unverified']);
    assert.ok(!result.warnings.some((warning) => /web access/.test(warning)), 'no web note for a role without web');

    const denied = withPlan({ allow: {} });
    const refused = await run(denied, { ...critic, family: 'carbon' }, CARBON);
    assert.deepEqual([refused.result.errorClass, refused.result.fallback.family, refused.events], ['not_permitted', 'opus', []]);
    // A plan outside the repository, a secret name and a missing file are wrong commands.
    for (const plan of ['../plan.md', '/etc/passwd']) await assert.rejects(run(repo, { ...critic, plan, family: 'carbon' }, CARBON), { errorClass: 'input_error' }, plan);
    const missing = await run(repo, { ...critic, plan: 'docs/missing.md', family: 'carbon' }, CARBON);
    assert.deepEqual([missing.result.errorClass, missing.result.fallback, missing.events], ['input_error', undefined, []]);
    const secret = await run(repo, { ...critic, plan: '.env', family: 'carbon' }, CARBON); // by its name; the file is not read
    assert.deepEqual([secret.result.errorClass, secret.result.fallback.family, secret.methods.includes('session/prompt')], ['secret_blocked', 'opus', false]);
  });
});

test('an unlisted or free plan sends nothing without allowFreePlan, for research too', async () => {
  await withUser(PAID, async () => {
    for (const tier of [{ id: 'free-tier' }, { id: 'something-new' }, null]) {
      const repo = project({ settings: { allow: { gemini: ['read'] } } });
      const { result, methods } = await run(repo, researcher, { ...NEON, tier, turns: [SOURCED] });
      assert.equal(result.errorClass, 'data_policy_blocked', JSON.stringify(tier));
      assert.ok(!methods.includes('session/prompt'));
      assert.equal(result.fallback.family, 'sonnet');
    }
    // The owner of the project accepts the free plan for made-up content.
    const accepted = project({ settings: { allowFreePlan: ['gemini'] } });
    assert.equal((await run(accepted, researcher, { ...NEON, tier: { id: 'free-tier' }, turns: [SOURCED] })).result.status, 'ok');
  });
});

test('a plan critique never goes out on a free or unknown plan, whatever the project allows', async () => {
  await withUser(PAID, async () => {
    for (const tier of [{ id: 'free-tier' }, { id: 'something-new' }, null]) {
      const repo = withPlan({ allow: { gemini: ['read'] }, allowFreePlan: ['gemini'] });
      const { result, methods } = await run(repo, { ...critic, family: 'carbon' }, { ...CARBON, tier, turns: [OBJECTIONS] });
      assert.deepEqual([result.status, result.errorClass, result.fallback?.family, result.sentFiles], ['error', 'data_policy_blocked', 'opus', []], JSON.stringify(tier));
      assert.ok(!methods.includes('session/prompt'));
    }
  });
});

test('a later turn reads the plan of the account again, and a change to a free one stops it', async () => {
  await withUser(PAID, async () => {
    const cases = [[{ ...critic, family: 'carbon' }, CARBON, OBJECTIONS, [PLAN]], [researcher, NEON, SOURCED, []]];
    for (const [options, base, answer, sentFiles] of cases) {
      const repo = withPlan({ allow: { gemini: ['read'] } });
      const turns = [{ text: 'not json' }, answer];
      const dropped = await run(repo, options, { ...base, turns, laterTier: { id: 'free-tier' } });
      assert.deepEqual([dropped.result.errorClass, dropped.prompts.length, dropped.result.plan, dropped.result.sentFiles], ['data_policy_blocked', 1, 'free-tier', sentFiles], 'the correction turn does not go out');
      const kept = await run(repo, options, { ...base, turns });
      assert.deepEqual([kept.result.status, kept.prompts.length], ['ok', 2], kept.result.error);
      const sessions = kept.events.filter((event) => event.method === 'session/prompt').map((event) => event.params.sessionId);
      assert.equal(sessions[0], sessions[1], 'the conversation stays in its own session');
    }
  });
});

test('a plan critique stops before a later turn on a free, unknown or missing plan, even with allowFreePlan', async () => {
  await withUser(PAID, async () => {
    const accepted = () => withPlan({ allow: { gemini: ['read'] }, allowFreePlan: ['gemini'] });
    for (const laterTier of [{ id: 'free-tier' }, { id: 'something-new' }, { id: '' }, {}, null]) {
      const { result, prompts } = await run(accepted(), { ...critic, family: 'carbon' }, { ...CARBON, laterTier, turns: [{ text: 'not json' }, OBJECTIONS] });
      assert.deepEqual([result.status, result.errorClass, result.fallback?.family, prompts.length, result.sentFiles, result.objections], ['error', 'data_policy_blocked', 'opus', 1, [PLAN], []], JSON.stringify(laterTier));
    }
    // The setting itself works: a question, which holds no project file, goes on.
    const question = await run(accepted(), researcher, { ...NEON, laterTier: { id: 'free-tier' }, turns: [{ text: 'not json' }, SOURCED] });
    assert.deepEqual([question.result.status, question.prompts.length], ['ok', 2], question.result.error);
  });
});

test('after the session that reads the plan again, model, effort and mode are set and confirmed anew', async () => {
  await withUser(PAID, async () => {
    const models = ['gemini-4-hydrogen', 'gemini-4.9-carbon', 'gemini-4-neon'];
    const cases = [[{ ...critic, family: 'carbon' }, 'gemini-4.9-carbon', OBJECTIONS], [researcher, 'gemini-4-neon', SOURCED]];
    for (const [options, model, answer] of cases) {
      const scenario = { tier: { id: 'ultra' }, models, laterReset: true, turns: [{ text: 'not json' }, answer] };
      const { result, events } = await run(withPlan({ allow: { gemini: ['read'] } }), options, scenario);
      assert.equal(result.status, 'ok', result.error);
      const ready = ['default', model, 'high'];
      assert.deepEqual(events.filter((event) => event.turnMode).map(({ turnMode, turnModel, turnEffort }) => [turnMode, turnModel, turnEffort]), [ready, ready], options.role);
      const calls = events.filter((event) => /^session\//.test(event.method ?? ''));
      const [first, second] = calls.flatMap(({ method }, index) => (method === 'session/new' ? [index] : []));
      const own = calls.find(({ method }) => method === 'session/prompt').params.sessionId;
      const between = calls.slice(second + 1, calls.findLastIndex(({ method }) => method === 'session/prompt'));
      assert.ok(first < second);
      assert.deepEqual(between.map(({ params }) => [params.sessionId, params.configId ?? params.modeId]), [[own, 'model'], [own, 'thought_level'], [own, 'mode'], [own, 'default']]);
      for (const [laterStuck, errorClass] of [['model', 'model_unresolved'], ['thought_level', 'model_unresolved'], ['mode', 'unavailable']]) {
        const stuck = await run(withPlan({ allow: { gemini: ['read'] } }), options, { ...scenario, laterStuck });
        assert.deepEqual([stuck.result.errorClass, stuck.prompts.length], [errorClass, 1], `${options.role}: ${laterStuck}`);
      }
    }
  });
});

test('only the Google account sign-in is accepted, and no API key reaches agy', async () => {
  await withUser(PAID, async () => {
    const repo = project({ settings: null });
    const keys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
    keys.forEach((key) => { process.env[key] = 'sk-test-secret'; });
    try {
      const { result, events } = await run(repo, researcher, { ...NEON, turns: [SOURCED] });
      assert.equal(result.status, 'ok', result.error);
      assert.ok(events.filter((event) => event.env).every((event) => keys.every((key) => !(key in event.env))), 'the key never reaches the child');
    } finally { keys.forEach((key) => { delete process.env[key]; }); }
    const offered = await run(repo, researcher, { ...NEON, authMethods: [{ id: 'gemini-api-key' }] });
    assert.deepEqual([offered.result.errorClass, offered.result.fallback.family, offered.methods.includes('session/prompt')], ['paid_route_blocked', 'sonnet', false]);
    const settings = path.join(process.env.HOME, '.gemini/antigravity-cli/settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ authType: 'gemini-api-key' }));
    try { assert.equal((await run(repo, researcher, { ...NEON })).result.errorClass, 'paid_route_blocked'); }
    finally { fs.rmSync(settings); }
  });
});

test('wrong commands are refused before anything starts', async () => {
  await withUser(PAID, async () => {
    const repo = withPlan();
    const cases = [
      [{ role: 'implementer', question: 'x' }, /role/], [{ role: 'researcher' }, /--question/], [{ role: 'researcher', question: '  ' }, /--question/],
      [{ ...researcher, plan: PLAN }, /--plan belongs/], [{ ...critic, question: 'x' }, /--question belongs/], [{ role: 'planCritic' }, /--plan/],
      [{ ...researcher, question: 'x'.repeat(20_001) }, /longer/],
    ];
    for (const [options, message] of cases) {
      await assert.rejects(run(repo, options, NEON), (error) => error.errorClass === 'input_error' && message.test(error.message), JSON.stringify(options).slice(0, 60));
    }
    assert.deepEqual(readEvents(repo.log), []);
  });
});

test('the third reviewer follows roles.thirdReviewer of the settings', async () => {
  const repo = project();
  const options = { cwd: repo.dir, timeout: 20, base: 'HEAD', intent: '.tl-telar/intent.md', risk: 'normal', role: 'thirdReviewer' };
  const go = () => review(options, { command: (provider) => harness.command(repo, provider, CARBON), timing: TIMING });
  await withUser({ ...PAID, roles: { thirdReviewer: ['carbon:high'] } }, async () => {
    const result = await go();
    assert.deepEqual([result.status, result.role, result.model.family], ['ok', 'thirdReviewer', 'carbon'], result.error);
  });
  const unset = await go(); // the shipped list is empty: nobody takes the role, so Claude does not either
  assert.deepEqual([unset.status, unset.errorClass, unset.fallback.family], ['error', 'not_enabled', null]);
});

test('Codex as the host never starts Astra or Sol, and the next provider does the work', async () => {
  await withUser({ providers: { codex: { enabled: true }, gemini: { enabled: true, paidTiers: ['ultra'] } } }, async () => {
    const repo = withPlan({ allow: { codex: ['read'], gemini: ['read'] } });
    for (const family of ['astra', 'sol']) {
      const own = await run(repo, { ...critic, family, host: 'codex' });
      assert.deepEqual([own.result.errorClass, own.events], ['host_model', []], family);
    }
    const next = await run(repo, { ...critic, host: 'codex' }, { ...CARBON, turns: [OBJECTIONS] });
    assert.deepEqual([next.result.model?.family, next.result.skipped.map(({ family, errorClass }) => [family, errorClass])], ['carbon', [['astra', 'host_model']]], next.result.error);
  });
});

test('Claude as plan critic on a Codex host has to read the plan', async () => {
  const repo = withPlan(null);
  const askOpus = (turn) => ask({ cwd: repo.dir, timeout: 60, ...critic, family: 'opus', host: 'codex' },
    { command: [process.execPath, path.join(__dirname, 'fixtures/fake-claude.js'), JSON.stringify({ log: path.join(harness.SANDBOX, `plan-${turn.tools ? 'unread' : 'read'}.ndjson`), turns: [turn] })], timing: TIMING });
  const read = await askOpus(OBJECTIONS);
  assert.deepEqual([read.status, read.objections.length, read.sentFiles], ['ok', 2, [PLAN]], read.error);
  const unread = await askOpus({ ...OBJECTIONS, tools: [] });
  assert.deepEqual([unread.errorClass, unread.objections], ['no_read', []]);
});

test('the command line takes --host', () => {
  const script = require.resolve('../../scripts/tl-telar-model-ask');
  const repo = withPlan(null);
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: repo.dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.match(cli('--help').stdout, /\[--host claude\|codex\|pi\]/);
  // Nothing can start here, also without the check: the project allows no provider.
  for (const [host, errorClass] of [['codex', 'host_model'], ['claude', 'not_permitted'], ['nobody', 'input_error']]) {
    const { status, stdout } = cli('--role', 'planCritic', '--plan', PLAN, '--family', 'astra', '--host', host);
    assert.deepEqual([status, JSON.parse(stdout).errorClass], [3, errorClass], host);
  }
});

test('the command line shows its usage and refuses a wrong role', () => {
  const script = path.join(__dirname, '../../scripts/tl-telar-model-ask.js');
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /--role researcher --question/);
  assert.match(help.stdout, /resolves to a private address[^.]*redirect/, 'the limits of the address check are stated');
  const repo = project();
  const wrong = spawnSync(process.execPath, [script, '--role', 'nobody'], { cwd: repo.dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(wrong.status, 3);
  assert.equal(JSON.parse(wrong.stdout).errorClass, 'input_error');
});

test('the schema file has one branch per role', () => {
  const schema = require('../../resources/schemas/ask-result.schema.json');
  assert.deepEqual(schema.oneOf.map(({ title }) => title), ['researcher', 'planCritic']);
});
