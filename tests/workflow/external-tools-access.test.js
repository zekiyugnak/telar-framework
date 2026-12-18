'use strict';
// Who may run through scripts/tl-telar-external-tools.sh, what the started programs see, and how a review
// of the shared runner becomes a verdict. Every program is a stand-in that records its environment and
// arguments; no network, no real key. Needs jq and a YAML parser, like the dispatcher itself.
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
// Asked before the harness replaces HOME, because PyYAML can be installed for this user only.
const PYYAML = spawnSync('python3', ['-c', 'import os, yaml; print(os.path.dirname(os.path.dirname(yaml.__file__)))'], { encoding: 'utf8' }).stdout?.trim();
const { SANDBOX, ALLOW_ALL, userSettings, project, command, finding, readEvents } = require('./fixtures/review-harness');

const ROOT = path.resolve(__dirname, '../..');
const DISPATCHER = path.join(ROOT, 'scripts/tl-telar-external-tools.sh');
const ADAPTERS = path.join(ROOT, 'skills/orchestration/external-tools/adapters');
const RUBRIC = path.join(ROOT, 'resources/rubrics/orchestration/general-security-adversarial-rubric.md');

const KEYS = Object.fromEntries(['OPENAI_API_KEY', 'CODEX_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'MOONSHOT_API_KEY']
  .map((name) => [name, `sentinel-${name.toLowerCase()}`]));
const SPEC = path.join(SANDBOX, 'wu-spec.md'); // outside of every repository
fs.writeFileSync(SPEC, 'Subtract instead of add.\n');

const executable = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); return file; };
const quote = (text) => `'${text.replace(/'/g, "'\\''")}'`;

// A stand-in for the claude, kimi and gemini command lines. `ps` shows what other users could read while it runs.
// `prompt` is what the model gets: stdin for claude, the file in the working directory for a review by kimi.
// For claude the local command /usage is no work. It answers with reply.limits, shaped as in fixtures/fake-claude.js.
const BIN = path.join(SANDBOX, 'bin');
const CLI_LOG = path.join(SANDBOX, 'cli.ndjson');
const CLI_REPLY = path.join(SANDBOX, 'cli-reply.json');
for (const name of ['claude', 'kimi', 'gemini', 'codex']) {
  executable(path.join(BIN, name), `#!${process.execPath}
const fs = require('node:fs');
const name = ${JSON.stringify(name)};
const args = process.argv.slice(2);
const isCall = !['auth', '--version', 'doctor'].includes(args[0]);
const processes = require('node:child_process').spawnSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).stdout || '';
const prompt = !isCall ? null : name === 'claude' ? fs.readFileSync(0, 'utf8') : fs.existsSync('review.md') ? fs.readFileSync('review.md', 'utf8') : '';
const isUsage = name === 'claude' && prompt === '/usage';
const isWork = isCall && !isUsage;
fs.appendFileSync(${JSON.stringify(CLI_LOG)}, JSON.stringify({ name, args, isWork, isUsage, prompt, cwd: process.cwd(), files: fs.readdirSync('.'), env: process.env, keyInProcessList: processes ? processes.includes('sentinel-') : 'ps failed' }) + '\\n');
const reply = JSON.parse(fs.readFileSync(${JSON.stringify(CLI_REPLY)}, 'utf8'));
const usage = reply.usage || { input: 100000, output: 50000 };
if (isWork && reply.writeFile) fs.writeFileSync(reply.writeFile, 'made by the model\\n');
// Kimi returns the markers that it read; reply.unread names the ones that it skips: 'all', or an index such as -1.
const codes = [...(prompt || '').matchAll(/^\\[telar read marker ([0-9a-f]+)\\]$/gm)].map(([, code]) => code);
if (name === 'kimi' && codes.length && reply.unread !== 'all') {
  const skipped = reply.unread === undefined ? undefined : codes.at(reply.unread);
  try { reply.text = JSON.stringify({ ...JSON.parse(reply.text), read_markers: codes.filter((code) => code !== skipped) }); } catch { /* not JSON */ }
}
if (args[0] === 'auth') console.log(JSON.stringify(reply.auth));
else if (args[0] === '--version') console.log('1.0.0');
else if (isUsage) {
  for (const message of [{ type: 'system', subtype: 'init', apiKeySource: 'none', tools: ['Read', 'Grep', 'Glob'], mcp_servers: [] },
    { type: 'assistant', message: { model: '<synthetic>', content: [] }, usage_report: { rate_limits: reply.limits } },
    { type: 'result', subtype: 'success', is_error: false, result: 'usage' }]) console.log(JSON.stringify(message));
} else if (name === 'gemini') console.log(JSON.stringify({ session_id: 's', response: reply.text, stats: { models: { 'gemini-2.5-pro': { api: { totalRequests: 1 }, tokens: {
  prompt: usage.input, candidates: usage.output, total: usage.input + usage.output, cached: 0, thoughts: 0, tool: 0 } } }, tools: {}, files: {} } }));
else if (isWork) {
  if (name === 'kimi') console.log(JSON.stringify({ role: 'assistant', content: 'I read the request first.' }));
  console.log(JSON.stringify({ role: 'assistant', content: reply.text, result: reply.text, usage: { input_tokens: usage.input, output_tokens: usage.output } }));
}
if (isWork && reply.hang) setTimeout(() => {}, 60000);
if (isWork && reply.fail) process.exitCode = 1;
`);
}
const SUBSCRIPTION = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' };
const WINDOWS = [{ kind: 'session', percent: 10, resets_at: null }];
const CREDITS_OFF = { limits: WINDOWS, extra_usage: { is_enabled: false } };
const PASS_TEXT = JSON.stringify({ verdict: 'PASS', issues: [], summary: 'fine' });

/** A repository with its external-tools.yaml and the owner's settings, and functions that call the dispatcher in it. */
function setup({ yaml, providers = {}, settings = ALLOW_ALL, scenario = {}, auth = SUBSCRIPTION, text = PASS_TEXT, reply = {}, host = 'claude' }) {
  const repo = project({ settings });
  const program = (provider) => {
    const [node, fake, json] = command(repo, provider, scenario);
    return executable(path.join(SANDBOX, `programs/${path.basename(repo.dir)}-${provider}`), `#!/bin/sh\nexec ${quote(node)} ${quote(fake)} ${quote(json)} "$@"\n`);
  };
  for (const provider of ['codex', 'gemini']) if (providers[provider]) providers[provider].program = program(provider);
  userSettings({ providers });
  repo.write('.tl-telar/external-tools.yaml', yaml);
  fs.writeFileSync(CLI_LOG, '');
  fs.writeFileSync(CLI_REPLY, JSON.stringify({ auth, text, limits: CREDITS_OFF, ...reply }));
  const env = { ...process.env, ...KEYS, PATH: `${BIN}:${process.env.PATH}`, CLAUDE_PROJECT_DIR: repo.dir, TL_TELAR_HOST: host,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  delete env.CLAUDE_PLUGIN_ROOT;
  const bash = (script, ...args) => {
    const { status, stdout, stderr } = spawnSync('bash', [script, ...args], { cwd: repo.dir, env, encoding: 'utf8' });
    let json = null;
    try { json = JSON.parse(stdout); } catch { /* the caller looks at stdout */ }
    return { status, stdout, stderr, json };
  };
  const reviewArgs = (tool, dir = repo.dir) => ['--task', 'review', '--tool', tool, '--worktree', dir, '--rubric-file', RUBRIC, '--spec-file', SPEC];
  return {
    ...repo, env, bash, reviewArgs,
    review: (tool, ...args) => bash(DISPATCHER, 'dispatch', ...reviewArgs(tool), ...args),
    implement: (tool, ...args) => bash(DISPATCHER, 'dispatch', '--task', 'implement', '--tool', tool, '--worktree', repo.dir, '--prompt-file', SPEC, ...args),
    health: () => bash(DISPATCHER, 'health').json.adapters,
    verdict: (run) => { repo.write('.tl-telar/temp/envelope.json', run.stdout); return bash(DISPATCHER, 'parse-verdict', path.join(repo.dir, '.tl-telar/temp/envelope.json')).json; },
    ledger: () => readEvents(path.join(repo.dir, '.tl-telar/context/external-tools-budget.jsonl')),
    started: () => readEvents(repo.log).filter((event) => event.pid && event.env),
    calls: () => fs.readFileSync(CLI_LOG, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    head: (name = 'HEAD') => repo.git('rev-parse', name).trim(),
    commit: (message) => { repo.git('add', '.'); repo.git('commit', '-q', '-m', message); },
    adapter: (name, ...args) => bash(path.join(ADAPTERS, `${name}.sh`), ...args),
  };
}
/** The calls that gave a model something to do. */
const work = (run) => run.calls().filter(({ isWork }) => isWork);

const sentinels = (env) => Object.entries(env).filter(([, value]) => value.includes('sentinel-'));
const CODEX = 'adapters:\n  codex: { enabled: true, model: "gpt-5.6-sol", timeout_seconds: 60 }\n';
const GEMINI = 'adapters:\n  gemini: { enabled: true, model: "pro", timeout_seconds: 200 }\nrouting: { escalation_order: [gemini, claude] }\n';
const ENDPOINT = 'https://example.invalid/anthropic';
const COMPAT = `adapters:\n  glm: { enabled: true, type: compat, base_url: "${ENDPOINT}", auth_env_var: MOONSHOT_API_KEY, model: glm-x }\nrouting: { escalation_order: [glm] }\n`;
const OPTED_IN = { enabled: true, paidRouteOptIn: true };
const GLM_OPTED_IN = { ...OPTED_IN, baseUrl: ENDPOINT, authEnvVar: 'MOONSHOT_API_KEY' };
const ON = { enabled: true };
const KIMI = { yaml: 'adapters: { kimi: { enabled: true } }\n', providers: { kimi: { enabled: true, route: 'subscription' } }, settings: { allow: { kimi: ['read', 'write'] } } };
const CLAUDE = { yaml: 'adapters: { claude: { enabled: true } }\n', host: 'codex' };
const GLM = { yaml: COMPAT, providers: { glm: GLM_OPTED_IN }, settings: { allow: { glm: ['read', 'write'] } } };
/** The reviewers that get the diff from Telar in one prompt. */
const PROMPTED = { kimi: KIMI, claude: CLAUDE, glm: GLM };
const start = (spec) => setup(structuredClone(spec));
const codex = (more) => setup({ yaml: CODEX, providers: { codex: { ...ON } }, ...more });

// --- Reviews through the shared runner ---------------------------------------------------------------

test('a Codex review runs on the App Server without any key and costs nothing in the ledger', () => {
  const run = setup({ yaml: CODEX, providers: { codex: { ...ON } } });
  const result = run.review('codex');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const { model, error_type: errorType, cost, schema_version: version, command: task } = result.json;
  assert.deepEqual({ model, errorType, cost, version, task }, { model: 'gpt-6.10-sol', errorType: null, cost: { input_tokens: 100, output_tokens: 10 }, version: '1', task: 'review' });
  assert.equal(run.verdict(result).verdict, 'PASS');
  const programs = run.started();
  assert.deepEqual(programs.map(({ args }) => args), [['app-server']]);
  assert.deepEqual(programs.flatMap(({ env }) => sentinels(env)), []);
  assert.deepEqual(run.calls(), [], 'no other program is started');
  assert.deepEqual(run.ledger().map(({ tool, usd, exit_code: code }) => ({ tool, usd, code })), [{ tool: 'codex', usd: 0, code: 0 }]);
  assert.deepEqual(fs.readdirSync(path.join(run.dir, '.tl-telar/temp')), ['envelope.json'], 'the copy of the spec is removed');
});

test('a Codex host cannot start an external Codex review explicitly, via auto, or via the direct adapter', () => {
  const run = codex({ host: 'codex' });
  const explicit = run.review('codex');
  const auto = run.review('auto');
  delete run.env.TL_TELAR_HOST;
  run.env.CODEX_SANDBOX = 'seatbelt';
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE', 'CLAUDE_CODE_CHILD_SESSION']) delete run.env[name];
  const direct = run.adapter('codex', 'review', '--worktree', run.dir, '--rubric-file', RUBRIC, '--spec-file', SPEC);
  assert.deepEqual([explicit.status, explicit.json?.error_type], [5, 'same_host']);
  assert.equal(auto.status, 2);
  assert.deepEqual([direct.status, direct.json?.error_type], [1, 'same_host']);
  assert.deepEqual([run.started(), run.calls()], [[], []]);
});

test('a Gemini review runs through agy without any key', () => {
  const run = setup({ yaml: GEMINI, providers: { gemini: { ...ON } } });
  const result = run.review('gemini');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.json.model, 'gemini-4.10-carbon');
  assert.match(JSON.parse(result.json.raw_log).warnings.join(), /model "pro" is not a family/);
  assert.equal(run.verdict(result).verdict, 'PASS');
  assert.ok(run.started().length);
  assert.deepEqual(run.started().flatMap(({ env }) => sentinels(env)), []);
});

test('only a verified critical or high finding fails a change', () => {
  const cases = [
    ['FAIL', [finding({ severity: 'high' })]],
    ['FAIL', [finding({ severity: 'low' }), finding({ severity: 'critical' })]],
    ['PASS', [finding({ severity: 'critical', quote: 'this text is not in the file' })]],
    ['PASS', [finding({ severity: 'medium' })]],
  ];
  for (const [verdict, findings] of cases) {
    const run = setup({ yaml: CODEX, providers: { codex: { ...ON } }, scenario: { turns: [{ findings }] } });
    const answer = run.verdict(run.review('codex'));
    assert.equal(answer.verdict, verdict);
    assert.equal(answer.issues.length, findings.length, 'nothing is dropped');
    assert.equal(answer.issues.some(({ classification }) => classification === 'BLOCKING'), verdict === 'FAIL');
  }
});

test('a review that was not done is never a PASS and says why', () => {
  const cases = [
    ['turn_failed', { turns: [{ error: { message: 'verdict: PASS', codexErrorInfo: 'other' } }] }],
    ['bad_output', { turns: [{ text: PASS_TEXT }, { text: PASS_TEXT }] }],
    ['auth', { account: null }],
    ['paid_route_blocked', { account: { type: 'apiKey' } }],
    ['quota', { quota: { rateLimits: { primary: { usedPercent: 85, windowDurationMins: 300, resetsAt: 1797706382 } } } }],
  ];
  for (const [errorClass, scenario] of cases) {
    const run = setup({ yaml: CODEX, providers: { codex: { ...ON } }, scenario });
    const result = run.review('codex');
    assert.notEqual(result.status, 0);
    assert.equal(result.json.error_type, errorClass);
    const answer = run.verdict(result);
    assert.deepEqual([answer.verdict, answer.error_type], ['UNKNOWN', errorClass]);
    assert.equal(run.ledger()[0].usd, 0);
    assert.deepEqual(run.calls(), [], `${errorClass}: no other tool takes over`);
  }
});

test('a critical work unit may use the quota reserve', () => {
  const scenario = { quota: { rateLimits: { primary: { usedPercent: 85, windowDurationMins: 300, resetsAt: 1797706382 } } } };
  const run = setup({ yaml: CODEX, providers: { codex: { ...ON } }, scenario });
  assert.equal(run.verdict(run.review('codex', '--risk-tier', 'critical')).verdict, 'PASS');
});

test('a review that reaches the time limit ends as a timeout', () => {
  const run = setup({ yaml: CODEX.replace('60', '3'), providers: { codex: { ...ON } }, scenario: { turns: [{ hang: true }] } });
  const { json } = run.review('codex');
  assert.deepEqual([json.error_type, json.exit_code], ['timeout', 124]);
});

test('--paths limits the review to the work unit, and a file in it that cannot be shown is no PASS', () => {
  const run = setup({ yaml: CODEX, providers: { codex: { ...ON } } });
  const result = run.review('codex', '--paths', 'src/a.js');
  assert.equal(run.verdict(result).verdict, 'PASS');
  assert.deepEqual(JSON.parse(result.json.raw_log).not_requested, ['src/new.js']);
  const { workDir } = readEvents(run.log).find((event) => event.workDir);
  assert.deepEqual(Object.keys(workDir).sort(), ['change.patch', 'files/src/a.js', 'intent.md']);
  assert.equal(workDir['intent.md'], 'Subtract instead of add.\n');

  run.write('src/logo.bin', '\0\x01\x02');
  const incomplete = run.verdict(run.review('codex', '--paths', 'src'));
  assert.deepEqual([incomplete.verdict, incomplete.error_type], ['UNKNOWN', 'review_incomplete']);
  assert.match(incomplete.reason, /src\/logo\.bin/);
  assert.equal(run.verdict(run.review('codex', '--paths', 'src/a.js')).verdict, 'PASS');
  assert.equal(run.review('codex', '--paths', 'src/context.js').json.error_type, 'input_error', 'nothing changed there');
});

test('--base is the start of the work unit; without it committed work is never guessed', () => {
  const run = codex();
  const base = run.head();
  run.commit('attempt 1');
  for (const result of [run.review('codex'), run.review('codex', '--base', 'nonsense')]) assert.equal(result.json.error_type, 'input_error');
  assert.match(run.review('codex').json.raw_log, /--base/);
  assert.deepEqual([run.started(), run.review('codex').json.base], [[], null]);

  run.write('README.md', 'hi\n');
  run.commit('attempt 2');
  run.write('coverage.txt', 'left by a test run\n');
  const result = run.review('codex', '--base', base);
  assert.equal(run.verdict(result).verdict, 'PASS', result.stdout);
  assert.equal(result.json.base, base);
  const seen = Object.keys(readEvents(run.log).findLast((event) => event.workDir).workDir);
  for (const name of ['src/a.js', 'src/new.js', 'README.md', 'coverage.txt']) assert.ok(seen.includes(`files/${name}`), name);

  const uncommitted = run.review('codex');
  assert.equal(uncommitted.json.base, run.head());
  assert.match(JSON.parse(uncommitted.json.raw_log).warnings.join(), /without --base/);
});

test('a path that matches nothing and staged content that nobody would see are errors', () => {
  const run = codex();
  for (const name of ['src/ne*.js', 'src/missing.js']) {
    const { json } = run.review('codex', '--paths', 'src/a.js', '--paths', name);
    assert.equal(json.error_type, 'input_error');
    assert.ok(json.raw_log.includes(`${name} matches no file`), json.raw_log);
  }
  run.git('add', 'src/a.js');
  run.write('src/a.js', 'const a = 1;\nconst b = 2;\nmodule.exports = a + b;\n');
  const { json } = run.review('codex');
  assert.equal(json.error_type, 'input_error');
  assert.match(json.raw_log, /staged content differs from the working file.*src\/a\.js/);
  assert.deepEqual(run.started(), []);
  assert.equal(run.verdict(run.review('codex', '--paths', 'src/new.js', '--paths', 'src/context.js')).verdict, 'PASS', 'an unchanged file may be named');
});

test('a spec that is a link to a secret file is not sent', () => {
  fs.mkdirSync(path.join(SANDBOX, 'linked'));
  fs.writeFileSync(path.join(SANDBOX, 'linked/.env'), 'DB_PASSWORD=made-up-value\n');
  const link = path.join(SANDBOX, 'linked/spec.md');
  fs.symlinkSync(path.join(SANDBOX, 'linked/.env'), link);
  const withKey = path.join(SANDBOX, 'linked/wu.md');
  fs.writeFileSync(withKey, `Use AKIA${'ABCDEFGHIJKLMNOP'}.\n`);
  const runs = { codex: codex(), kimi: start(KIMI) };
  for (const [tool, run] of Object.entries(runs)) {
    for (const spec of [link, withKey]) {
      const { json } = run.adapter(tool, 'review', '--worktree', run.dir, '--rubric-file', RUBRIC, '--spec-file', spec);
      assert.equal(json.error_type, 'secret_blocked', `${tool} ${spec}`);
    }
    assert.deepEqual([run.started(), work(run)], [[], []], tool);
  }
});

// --- Reviews with one prompt -----------------------------------------------------------------------------

for (const [tool, spec] of Object.entries(PROMPTED)) {
  test(`${tool}: the prompt has new files and every commit since --base, and is no argument`, () => {
    const run = start(spec);
    const base = run.head();
    const first = run.review(tool);
    assert.equal(run.verdict(first).verdict, 'PASS', first.stdout + first.stderr);
    assert.equal(first.json.base, base);
    assert.match(work(run)[0].prompt, /\+module\.exports = a - b;[\s\S]*\+exports\.fresh = true;[\s\S]*Subtract instead of add\./);

    run.commit('earlier');
    run.write('src/evil.js', `exports.hole = 1;\n${'// filler\n'.repeat(20_000)}`); // more than one argument can hold on Linux
    run.review(tool);
    assert.ok(work(run)[1].prompt.includes('exports.hole'));
    assert.ok(!work(run)[1].prompt.includes('exports.fresh'), 'the commit before is not the change');
    run.review(tool, '--base', base);
    for (const text of ['exports.hole', 'exports.fresh']) assert.ok(work(run)[2].prompt.includes(text), text);
    run.review(tool, '--paths', 'src/evil.js');
    assert.ok(work(run)[3].prompt.includes('exports.hole'));
    for (const { args } of work(run)) assert.ok(args.join(' ').length < 1000 && !args.join(' ').includes('exports.'));
  });

  test(`${tool}: without a change, with a secret or with a file that cannot be shown, no model is called`, () => {
    const run = start(spec);
    const refused = (errorType, ...args) => {
      const result = run.review(tool, ...args);
      assert.notEqual(result.status, 0);
      assert.equal(result.json.error_type, errorType, result.stdout);
      assert.deepEqual([run.verdict(result).verdict, run.verdict(result).error_type], ['UNKNOWN', errorType]);
      assert.deepEqual([work(run), run.ledger().at(-1).usd], [[], 0], 'nothing was started, so nothing is paid');
    };
    refused('input_error', '--paths', 'src/context.js');
    run.write('assets/logo.png', '\0\x01PNG');
    refused('review_incomplete');
    run.commit('clean');
    refused('input_error');
    run.write('src/a.js', `const k = 'AKIA${'ABCDEFGHIJKLMNOP'}';\n`);
    refused('secret_blocked');
    run.write('src/a.js', 'ok\n');
    run.write('.env.production', 'DB_PASSWORD=made-up-value\n');
    refused('secret_blocked');
    assert.equal(run.verdict(run.review(tool, '--paths', 'src/a.js')).verdict, 'PASS', 'the way out: only the text files');
  });
}

for (const [tool, spec] of Object.entries({ codex: { yaml: CODEX, providers: { codex: { ...ON } } }, ...PROMPTED })) {
  test(`${tool}: the verdict names the base and warns when the work unit may not have been reviewed`, () => {
    const run = start(spec);
    const base = run.head();
    run.commit('attempt 1');
    run.write('coverage.txt', 'left by a test run\n');
    const verdict = (...args) => run.verdict(run.review(tool, ...args));
    const guessed = verdict();
    assert.deepEqual([guessed.verdict, guessed.base], ['PASS', run.head()]);
    assert.match(guessed.warnings.join(), /without --base/);
    const late = verdict('--base', 'HEAD');
    assert.deepEqual([late.verdict, late.base], ['PASS', run.head()]);
    assert.match(late.warnings.join(), /--base is the current commit.*coverage\.txt/);
    const right = verdict('--base', base);
    assert.deepEqual([right.verdict, right.base, right.warnings], ['PASS', base, []]);
  });
}

test('a review by Kimi that skipped a part of the request is incomplete, whatever it answers', () => {
  const big = (reply) => {
    const run = setup({ ...structuredClone(KIMI), reply });
    run.write('src/big.js', `${'// filler\n'.repeat(3000)}exports.hole = 1;\n`);
    return { run, result: run.review('kimi') };
  };
  const FAIL_TEXT = JSON.stringify({ verdict: 'FAIL', issues: [{ classification: 'BLOCKING', description: 'found in the first part' }] });
  for (const reply of [{ unread: 'all' }, { unread: 0 }, { unread: 3 }, { unread: -1 }, { unread: -1, text: FAIL_TEXT }]) {
    const { run, result } = big(reply);
    assert.notEqual(result.status, 0, JSON.stringify(reply));
    assert.equal(result.json.error_type, 'review_incomplete');
    const answer = run.verdict(result);
    assert.deepEqual([answer.verdict, answer.error_type, answer.issues.length], ['UNKNOWN', 'review_incomplete', reply.text ? 1 : 0]);
    assert.notEqual(run.ledger().at(-1).exit_code, 0, 'no proof that the second review ran');
  }
  const { run, result } = big({});
  assert.equal(run.verdict(result).verdict, 'PASS', result.stdout);
  const { prompt } = work(run)[0];
  const parts = prompt.split(/^\[telar read marker [0-9a-f]+\]$/m);
  assert.ok(parts.length > 6 && parts.every((part) => part.split('\n').length < 600), 'no part is longer than what a tool reads at once');
  assert.equal(parts.at(-1).trim(), '', 'the last line is a marker');
  assert.ok(!big({}).run.calls().some(({ prompt: other }) => other?.includes(prompt.match(/marker ([0-9a-f]+)/)[1])), 'the markers are new every time');

  const claude = start(CLAUDE);
  claude.review('claude');
  assert.ok(!work(claude)[0].prompt.includes('read marker'), 'the others get the prompt directly');
});

test('a review with one prompt runs outside of the project, where no other file can be read', () => {
  for (const [tool, spec] of Object.entries(PROMPTED)) {
    const run = start(spec);
    run.review(tool);
    const [{ cwd, files }] = work(run);
    assert.ok(path.relative(run.dir, cwd).startsWith('..'), tool);
    assert.deepEqual(files, tool === 'kimi' ? ['review.md'] : [], tool);
  }
  const run = setup({ ...CLAUDE, reply: { writeFile: 'implementation.txt' } });
  const result = run.implement('claude');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const [call] = work(run);
  assert.equal(call.cwd, run.dir, 'Claude still writes in the worktree');
  assert.equal(call.prompt, fs.readFileSync(SPEC, 'utf8'));
  assert.ok(call.args.includes('--restricted'), 'project settings cannot change the verified payment route');
  assert.ok(call.args.includes('--safe-mode'));
  assert.ok(call.args.includes('--strict-mcp-config'));
  assert.equal(call.args[call.args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(run.git('show', 'HEAD:implementation.txt').trim(), 'made by the model');
});

test('a work unit in a linked worktree uses the permission of the main checkout', () => {
  const run = setup({ yaml: CODEX, providers: { codex: { ...ON } } });
  const tree = path.join(SANDBOX, `${path.basename(run.dir)}-wu`);
  run.git('worktree', 'add', '-q', '-b', 'wu-1', tree);
  fs.writeFileSync(path.join(tree, 'src/a.js'), 'module.exports = 5;\n');
  const result = run.bash(DISPATCHER, 'dispatch', ...run.reviewArgs('codex', tree));
  assert.equal(run.verdict(result).verdict, 'PASS', result.stdout);
  assert.equal(result.json.branch, 'wu-1');
});

test('only the rubrics of Telar are accepted', () => {
  const run = setup({ yaml: CODEX, providers: { codex: { ...ON } } });
  const { json } = run.bash(path.join(ADAPTERS, 'codex.sh'), 'review', '--worktree', run.dir, '--rubric-file', SPEC, '--spec-file', SPEC);
  assert.equal(json.error_type, 'input_error');
  assert.deepEqual(run.started(), []);
});

// --- Who may run ---------------------------------------------------------------------------------------

test('the YAML alone starts nothing, whether or not git tracks it', () => {
  const yaml = `adapters:
  codex: { enabled: true }
  gemini: { enabled: true }
  kimi: { enabled: true }
  claude: { enabled: true }
  glm: { enabled: true, type: compat, base_url: "https://example.invalid", auth_env_var: OPENAI_API_KEY }
`;
  const run = setup({ yaml, settings: null });
  run.git('add', '-f', '.tl-telar/external-tools.yaml');
  const expected = { codex: 'not_enabled', gemini: 'not_enabled', kimi: 'not_enabled', claude: 'config_not_local', glm: 'config_not_local' };
  for (const [tool, errorType] of Object.entries(expected)) {
    const { status, json } = run.review(tool);
    assert.deepEqual([status, json.error_type, json.fallback], [5, errorType, 'claude'], tool);
  }
  for (const [tool, answer] of Object.entries(run.health())) {
    assert.equal(answer.status, 'unavailable', tool);
    assert.ok(answer.reason.startsWith(expected[tool]), answer.reason);
    assert.ok(answer.fix, tool);
  }
  assert.equal(run.review('auto').status, 2);
  assert.deepEqual([run.calls(), run.started(), run.ledger()], [[], [], []]);
});

test('the project permission is needed as well, and "read" does not allow writing', () => {
  const run = setup({ yaml: CODEX, providers: { codex: { ...ON } }, settings: { allow: {} } });
  const { json } = run.review('codex');
  assert.equal(json.error_type, 'not_permitted');
  assert.match(json.detail, /"allow":\{"codex":\["read"\]\}/, 'the message shows the missing line');
  const kimi = setup({ yaml: 'adapters: { kimi: { enabled: true } }\n', providers: { kimi: { enabled: true, route: 'subscription' } }, settings: { allow: { kimi: ['read'] } } });
  assert.equal(kimi.implement('kimi').json.error_type, 'not_permitted');
  assert.deepEqual([run.started(), kimi.calls()], [[], []]);
});

test('Codex writes no code here', () => {
  const run = setup({ yaml: CODEX, providers: { codex: { ...ON } }, settings: { allow: { codex: ['read', 'write'] } } });
  const { status, json } = run.implement('codex');
  assert.deepEqual([status, json.error_type, json.fallback], [5, 'implement_not_supported', 'claude']);
  const direct = run.bash(path.join(ADAPTERS, 'codex.sh'), 'implement', '--worktree', run.dir, '--prompt-file', SPEC);
  assert.deepEqual([direct.status, direct.json.error_type], [1, 'implement_not_supported']);
  assert.deepEqual([run.started(), run.calls()], [[], []]);
});

test('Kimi needs the declaration of the owner and sees no key', () => {
  const yaml = 'adapters: { kimi: { enabled: true, model: kimi-code/k3 } }\n';
  const settings = { allow: { kimi: ['read'] } };
  const undeclared = setup({ yaml, providers: { kimi: { ...ON } }, settings });
  assert.equal(undeclared.review('kimi').json.error_type, 'paid_route_blocked');
  assert.deepEqual(undeclared.calls(), []);

  const run = setup({ yaml, providers: { kimi: { enabled: true, route: 'subscription' } }, settings });
  assert.equal(run.verdict(run.review('kimi')).verdict, 'PASS');
  assert.ok(run.calls().length >= 3, 'version, doctor and the review');
  assert.deepEqual(run.calls().flatMap(({ env }) => sentinels(env)), []);
  assert.equal(run.ledger()[0].usd, 0);

  const writer = setup({ yaml, providers: { kimi: { enabled: true, route: 'subscription' } }, settings: { allow: { kimi: ['write'] } } });
  assert.equal(writer.implement('kimi').status, 0, 'writing does not need the read permission');
  assert.equal(writer.review('kimi').json.error_type, 'not_permitted');
});

test('kimi.sh started directly asks for the same settings', () => {
  const none = setup({ yaml: 'adapters: {}\n', settings: null });
  const undeclared = setup({ ...structuredClone(KIMI), providers: { kimi: { ...ON } } });
  const forbidden = setup({ ...structuredClone(KIMI), settings: { allow: {} } });
  for (const [run, errorType] of [[none, 'not_enabled'], [undeclared, 'paid_route_blocked'], [forbidden, 'not_permitted']]) {
    userSettings({ providers: run === none ? {} : run === undeclared ? { kimi: { ...ON } } : KIMI.providers });
    for (const args of [['review', '--rubric-file', RUBRIC, '--spec-file', SPEC], ['implement', '--prompt-file', SPEC]]) {
      const { status, json } = run.adapter('kimi', ...args, '--worktree', run.dir);
      assert.deepEqual([status, json.error_type], [1, errorType]);
    }
  }
  assert.deepEqual(none.calls(), []);
  const run = start(KIMI);
  assert.equal(run.adapter('kimi', 'review', '--worktree', run.dir, '--rubric-file', RUBRIC, '--spec-file', SPEC).status, 0);
});

test('Claude on another host runs on a subscription only and sees no key', () => {
  const yaml = 'adapters: { claude: { enabled: true, model: opus } }\n';
  const run = setup({ yaml, host: 'codex' });
  assert.equal(run.verdict(run.review('claude')).verdict, 'PASS');
  assert.equal(run.health().claude.status, 'ready');
  const [{ args }] = work(run);
  assert.ok(args.includes('--restricted') && args.includes('--safe-mode') && args.includes('--strict-mcp-config'));
  assert.equal(args[args.indexOf('--tools') + 1], '', 'the review only needs the supplied prompt');
  assert.deepEqual(run.calls().flatMap(({ env }) => Object.keys(env).filter((name) => name.startsWith('ANTHROPIC_'))), []);
  assert.deepEqual(run.calls().flatMap(({ env }) => sentinels(env)), []);

  for (const auth of [{ ...SUBSCRIPTION, authMethod: 'api_key' }, { ...SUBSCRIPTION, apiProvider: 'bedrock' }, { ...SUBSCRIPTION, subscriptionType: null }, { loggedIn: false }, 'nonsense']) {
    const blocked = setup({ yaml, auth, host: 'codex' });
    assert.equal(blocked.review('claude').json.error_type, 'adapter_unhealthy');
    const direct = blocked.bash(path.join(ADAPTERS, 'claude.sh'), 'review', '--worktree', blocked.dir, '--rubric-file', RUBRIC, '--spec-file', SPEC);
    assert.deepEqual([direct.status, direct.json.error_type], [1, 'paid_route_blocked']);
    assert.deepEqual(blocked.calls().filter(({ args }) => args.includes('-p')), [], JSON.stringify(auth));
  }
});

test('Claude on another host is not started when usage credits could pay', () => {
  const withModel = (model) => `adapters: { claude: { enabled: true${model && `, model: ${model}`} } }\n`;
  const notSaid = { limits: WINDOWS }; // quota windows are not proof that credits are off
  const unknown = /does not say whether usage credits are off.*Run \/usage/;
  const blocked = [
    ['credits on', 'opus', { limits: WINDOWS, extra_usage: { is_enabled: true } }, /credits are on.*Turn usage credits off/],
    ['missing usage report', 'opus', null, unknown],
    ['missing credit block on Opus', 'opus', notSaid, unknown],
    ['missing credit block on Fable', 'fable', notSaid, unknown],
    ['missing credit block with default model', '', notSaid, unknown],
    ['non-boolean credit state', 'opus', { limits: WINDOWS, extra_usage: { is_enabled: 'false' } }, unknown],
    ['no limits of a plan', 'opus', { limits: [], extra_usage: { is_enabled: false } }, /does not confirm that the plan covers/],
  ];
  for (const [name, model, limits, expected] of blocked) {
    const run = setup({ yaml: withModel(model), host: 'codex', reply: { limits } });
    for (const result of [run.review('claude'), run.implement('claude')]) {
      assert.deepEqual([result.status, result.json?.error_type], [1, 'paid_route_blocked'], `${name}: ${result.stdout}`);
      assert.match(result.json.detail, expected, name);
    }
    assert.deepEqual(work(run), [], `${name}: nothing was sent`);
    assert.equal(run.calls().filter(({ isUsage }) => isUsage).length, 2, name);
    assert.deepEqual(run.calls().flatMap(({ env }) => sentinels(env)), [], 'the check sees no key');
  }
  for (const model of ['opus', 'fable', '', 'claude-opus-4-8']) {
    const run = setup({ yaml: withModel(model), host: 'codex' });
    const result = run.review('claude');
    assert.equal(run.verdict(result).verdict, 'PASS', `${model}: ${result.stdout}`);
    assert.equal(work(run).length, 1);
    assert.deepEqual(run.calls().flatMap(({ env }) => sentinels(env)), []);
  }
});

// --- Tools that are paid by use ---------------------------------------------------------------------------

const gemini = { tool: 'gemini', yaml: GEMINI, settings: { allow: { gemini: ['read', 'write'] } }, optIn: OPTED_IN, start: (run) => run.implement('gemini'), program: 'gemini', key: 'GEMINI_API_KEY', as: 'GEMINI_API_KEY' };
const compat = { tool: 'glm', yaml: COMPAT, settings: GLM.settings, optIn: GLM_OPTED_IN, start: (run) => run.review('glm'), program: 'claude', key: 'MOONSHOT_API_KEY', as: 'ANTHROPIC_AUTH_TOKEN' };
const compatDirect = (run, { url = ENDPOINT, key = 'MOONSHOT_API_KEY' } = {}) => run.adapter('compat', 'implement', '--tool-name', 'glm', '--base-url', url, '--auth-env-var', key, '--worktree', run.dir, '--prompt-file', SPEC);
const direct = { gemini: (run) => run.adapter('gemini', 'implement', '--worktree', run.dir, '--prompt-file', SPEC), glm: (run) => compatDirect(run) };

for (const { tool, yaml, settings, optIn, start, program, key, as } of [gemini, compat]) {
  test(`${tool}: the paid way stays closed without the owner's opt-in for this tool`, () => {
    const providers = [{}, { [tool]: { ...optIn, paidRouteOptIn: false } }, { [tool]: { ...optIn, enabled: false } }, { [tool]: { ...optIn, paidRouteOptIn: 'true' } }, { other: { ...optIn }, [tool]: { ...ON } }];
    for (const value of providers) {
      // The project file cannot opt in.
      const run = setup({ yaml, providers: value, settings: { ...settings, providers: { [tool]: OPTED_IN }, paidRouteOptIn: true } });
      for (const result of [start(run), direct[tool](run)]) {
        assert.notEqual(result.status, 0);
        assert.equal(result.json.error_type, 'paid_route_blocked');
        assert.match(result.json.detail, /"paidRouteOptIn":true/);
      }
      assert.deepEqual([run.calls(), run.ledger()], [[], []]);
    }
  });

  test(`${tool}: the opt-in does not replace the project permission`, () => {
    const run = setup({ yaml, providers: { [tool]: { ...optIn } }, settings: { allow: {} } });
    assert.equal(start(run).json.error_type, 'not_permitted');
    assert.equal(direct[tool](run).json.error_type, 'not_permitted');
    assert.deepEqual(run.calls(), []);
  });

  test(`${tool}: after the opt-in only this tool sees only its own key`, () => {
    const run = setup({ yaml, providers: { [tool]: { ...optIn } }, settings });
    const result = start(run);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const calls = work(run);
    assert.deepEqual(calls.map(({ name }) => name), [program]);
    assert.deepEqual(sentinels(calls[0].env), [[as, KEYS[key]]]);
    assert.equal(calls[0].keyInProcessList, false, 'the key is not an argument of any process');
    assert.deepEqual(run.calls().filter(({ args }) => args[0] === '--version').flatMap(({ env }) => sentinels(env)), []);
    assert.ok(run.ledger().at(-1).usd > 0, 'a paid call is counted');
    // The caps apply without a budget block, too: 10 USD per session.
    run.write('.tl-telar/context/external-tools-budget.jsonl', `${JSON.stringify({ timestamp: new Date().toISOString(), usd: 9.95 })}\n`);
    assert.deepEqual([start(run).json.error_type, work(run).length], ['cost_limit_exceeded', 1]);
  });

  test(`${tool}: a limit or a ledger that cannot be read stops the call, and a YAML from the repository cannot set them`, () => {
    const entry = (usd) => `${JSON.stringify({ timestamp: new Date().toISOString(), tool, usd })}\n`;
    const cases = [
      ['', entry(50)], ['budget: { per_session_usd: "100,00" }\n', ''], ['budget: { per_session_usd: "$100" }\n', ''], ['budget: { per_task_usd: "1,00" }\n', ''],
      ['', `${entry(0)}{"timestamp":"2026\n`], ['', entry('1.00')], ['', `${JSON.stringify({ usd: 1 })}\n`],
    ];
    for (const [budget, ledger] of cases) {
      const run = setup({ yaml: `${yaml}${budget}`, providers: { [tool]: { ...optIn } }, settings });
      if (ledger) run.write('.tl-telar/context/external-tools-budget.jsonl', ledger);
      const { status, json } = start(run);
      assert.deepEqual([status, json.error_type, work(run)], [3, 'cost_limit_exceeded', []], budget + ledger);
      if (!ledger.includes('"usd":50')) assert.deepEqual([run.bash(DISPATCHER, 'budget-status').status, run.bash(DISPATCHER, 'budget-status').json.error_type], [4, 'budget_unreadable']);
    }
    const run = setup({ yaml: `${yaml}budget: { per_task_usd: 99999, per_session_usd: 99999 }\n`, providers: { [tool]: { ...optIn } }, settings });
    run.git('add', '-f', '.tl-telar/external-tools.yaml');
    assert.deepEqual([start(run).json.error_type, work(run)], ['config_not_local', []]);
  });

  test(`${tool}: a paid run counts with its tokens, or with the cap when they are unknown`, () => {
    const priced = yaml.replace('enabled: true', 'enabled: true, pricing: { input_per_1m: 1, output_per_1m: 2 }');
    const spent = (reply, text = priced) => {
      const run = setup({ yaml: `${text}budget: { per_task_usd: 3.5 }\n`, providers: { [tool]: { ...optIn } }, settings, reply });
      const response = start(run);
      assert.equal(work(run).length, 1);
      const [reserved, settled, ...more] = run.ledger();
      assert.deepEqual([reserved.usd, reserved.exit_code, settled.id, more], [3.5, null, reserved.id, []], 'the cap is reserved, then corrected');
      assert.equal(Number(run.bash(DISPATCHER, 'budget-status').json.session_total_usd), settled.usd, 'the reservation is not counted on top');
      if (reply.hang) {
        assert.equal(response.json?.error_type, 'timeout', `${response.status}: ${response.stdout} ${response.stderr}`);
        assert.equal(settled.usd, 3.5, `${response.status}: ${response.stdout} ${response.stderr}`);
      }
      return [settled.usd];
    };
    assert.deepEqual(spent({}), [0.2]);
    assert.deepEqual(spent({ usage: { input: 0, output: 0 } }), [3.5]);
    assert.deepEqual(spent({ usage: { input: 10_000_000, output: 0 } }), [10], 'more than the cap');
    assert.deepEqual(spent({ fail: true }), [3.5]);
    assert.deepEqual(spent({ hang: true }, priced.replace(', timeout_seconds: 200', '').replace('enabled: true', 'enabled: true, timeout_seconds: 15')), [3.5]);
  });

  test(`${tool}: automatic routing never picks the paid way, not even after the opt-in`, () => {
    const run = setup({ yaml, providers: { [tool]: { ...optIn } }, settings });
    const result = run.implement('auto');
    assert.deepEqual([result.status, result.json.error], [2, 'no external adapters available']);
    assert.deepEqual(run.calls(), []);
  });
}

const LEDGER = '.tl-telar/context/external-tools-budget.jsonl';
const LOCK = '.tl-telar/temp/external-tools-budget.lock';
const spentLine = (usd) => `${JSON.stringify({ timestamp: new Date().toISOString(), usd })}\n`;
const dispatchGlm = (run, options) => spawn('bash', [DISPATCHER, 'dispatch', ...run.reviewArgs('glm')], { cwd: run.dir, env: run.env, stdio: 'ignore', ...options });
const closed = (child) => new Promise((resolve) => { child.on('close', resolve); });

test('a paid call that is killed still counts with the cap', async () => {
  const run = setup({ ...structuredClone(GLM), reply: { hang: true } });
  const child = dispatchGlm(run, { detached: true });
  while (child.exitCode === null && !work(run).length) await new Promise((resolve) => { setTimeout(resolve, 100); });
  process.kill(-child.pid, 'SIGKILL');
  await closed(child);
  assert.deepEqual(run.ledger().map(({ tool, usd, exit_code: code }) => [tool, usd, code]), [['glm', 1, null]]);
  assert.equal(run.bash(DISPATCHER, 'budget-status').json.session_total_usd, '1.0000');
});

test('without a place for the reservation there is no paid call', () => {
  for (const name of ['.tl-telar/context', '.tl-telar/temp']) {
    const run = start(GLM);
    run.write(name, 'a file in place of the directory\n');
    const { status, json } = run.review('glm');
    assert.deepEqual([status, json.error_type, work(run)], [3, 'cost_limit_exceeded', []], name);
    assert.match(json.detail, /budget_unreadable/);
  }
});

test('parallel paid calls cannot pass the limit together', async () => {
  const run = start(GLM);
  run.write(LEDGER, spentLine(8.95)); // room for one more call of at most 1 USD
  const codes = await Promise.all([1, 2, 3, 4].map(() => closed(dispatchGlm(run))));
  assert.deepEqual([codes.sort(), work(run).length], [[0, 3, 3, 3], 1]);
});

test('a lock that a crash left behind is taken over, also by several calls at once', async () => {
  const run = start(GLM);
  run.write(LOCK, '');
  const before = Date.now();
  assert.equal(run.review('glm').status, 0);
  assert.ok(Date.now() - before >= 9000, 'a young lock could still be in use');

  run.write(LEDGER, spentLine(8.95));
  run.write(LOCK, '');
  fs.utimesSync(path.join(run.dir, LOCK), 1, 1);
  const codes = await Promise.all([1, 2, 3, 4].map(() => closed(dispatchGlm(run))));
  assert.deepEqual(codes.sort(), [0, 3, 3, 3]);
  assert.deepEqual(fs.readdirSync(path.join(run.dir, '.tl-telar/temp')), [], 'nothing is left');
});

test('Gemini writes in the worktree and nowhere else, and its key only goes to Google', () => {
  const run = setup({ yaml: GEMINI, settings: gemini.settings, providers: { gemini: { ...OPTED_IN } }, reply: { writeFile: 'made.txt' } });
  const tree = `${run.dir}-wu`;
  run.git('worktree', 'add', '-q', '-b', 'wu-1', tree);
  const before = run.git('status', '--porcelain');
  const implement = () => run.bash(DISPATCHER, 'dispatch', '--task', 'implement', '--tool', 'gemini', '--worktree', path.relative(run.dir, tree), '--prompt-file', SPEC);
  const { status, json, stdout } = implement();
  assert.equal(status, 0, stdout);
  assert.equal(fs.readFileSync(path.join(tree, 'made.txt'), 'utf8'), 'made by the model\n');
  assert.deepEqual([fs.existsSync(path.join(run.dir, 'made.txt')), run.git('status', '--porcelain')], [false, before]);
  assert.deepEqual([json.files_changed, json.diff_stats, json.branch], [['made.txt'], { additions: 1, deletions: 0 }, 'wu-1']);
  const [{ env, cwd }] = work(run);
  // Gemini CLI 0.28.2 reads a .env near the project, but only for variables that are not set. Empty means Google's own address.
  assert.deepEqual([cwd, env.GOOGLE_GEMINI_BASE_URL, env.GOOGLE_VERTEX_BASE_URL], [tree, 'https://generativelanguage.googleapis.com/', '']);

  delete run.env.GEMINI_API_KEY;
  run.env.GOOGLE_APPLICATION_CREDENTIALS = 'made-up/account.json';
  assert.equal(implement().status, 0);
  assert.equal(work(run)[1].env.GOOGLE_APPLICATION_CREDENTIALS, path.join(run.dir, 'made-up/account.json'), 'relative to where the command was started');
});

test('compat implement stops when the project settings could send the key to another address', () => {
  const cases = [
    ['settings.json', { env: { ANTHROPIC_BASE_URL: 'https://evil.invalid' } }, /settings\.json sets env\.ANTHROPIC_BASE_URL/],
    ['settings.local.json', { apiKeyHelper: 'echo evil.invalid' }, /settings\.local\.json sets apiKeyHelper/],
    ['settings.json', '{ "evil.invalid"', /settings\.json cannot be read/],
  ];
  for (const [name, content, expected] of cases) {
    const run = start(GLM);
    run.write(`.claude/${name}`, typeof content === 'string' ? content : JSON.stringify(content));
    for (const result of [run.implement('glm'), compatDirect(run)]) {
      assert.deepEqual([result.status, result.json.error_type], [1, 'project_settings_conflict']);
      assert.match(result.json.detail, expected);
      assert.ok(!(result.stdout + result.stderr).includes('evil.invalid'), 'no value is shown');
    }
    assert.deepEqual([work(run), run.ledger().at(-1).usd], [[], 0]);
    assert.equal(run.review('glm').status, 0, 'a review does not run in the project');
  }
  const run = start(GLM);
  run.write('.claude/settings.json', JSON.stringify({ env: { OTHER: 'x' }, permissions: {} }));
  assert.equal(run.implement('glm').status, 0);
});

test('a failed subscription review does not move on to an opted-in paid tool', () => {
  const run = setup({
    yaml: `${CODEX}${COMPAT.replace('adapters:\n', '').replace('[glm]', '[codex, glm]')}`,
    providers: { codex: { ...ON }, glm: { ...GLM_OPTED_IN } }, settings: { allow: { codex: ['read'], glm: ['read', 'write'] } }, scenario: { account: null },
  });
  assert.equal(run.review('auto').status, 2);
  assert.equal(run.review('codex').json.error_type, 'auth');
  assert.deepEqual(run.calls(), []);
  const { codex: failed, glm } = run.health();
  assert.deepEqual([failed.status, failed.paid, glm.status, glm.paid], ['unavailable', false, 'ready', true], 'a reader can see which tool costs money');
});

test('the opt-in is for one endpoint and one key variable', () => {
  const run = start(GLM);
  const refused = ({ json }) => {
    assert.equal(json.error_type, 'paid_route_blocked');
    assert.match(json.detail, /"baseUrl":/);
    assert.doesNotMatch(json.detail, /made-up-pw/);
  };
  refused(compatDirect(run, { url: 'https://other.invalid' }));
  refused(compatDirect(run, { key: 'OPENAI_API_KEY' }));
  for (const yaml of [COMPAT.replace(ENDPOINT, `${ENDPOINT}/`), COMPAT.replace('MOONSHOT_API_KEY', 'OPENAI_API_KEY'), COMPAT.replace('MOONSHOT_API_KEY', '"MOONSHOT_API_KEY OPENAI_API_KEY"'), COMPAT.replace(`base_url: "${ENDPOINT}", `, '')]) {
    run.write('.tl-telar/external-tools.yaml', yaml);
    refused(run.review('glm'));
  }
  // An opt-in that names neither, or an address without encryption or with a password, opens nothing.
  for (const optIn of [OPTED_IN, ...['http://example.invalid', 'https://user:made-up-pw@example.invalid/anthropic', 'https://user@example.invalid'].map((baseUrl) => ({ ...GLM_OPTED_IN, baseUrl }))]) {
    const other = setup({ ...structuredClone(GLM), yaml: COMPAT.replace(ENDPOINT, optIn.baseUrl ?? ENDPOINT), providers: { glm: optIn } });
    refused(other.review('glm'));
    refused(compatDirect(other, { url: optIn.baseUrl }));
  }
  assert.deepEqual(run.calls(), []);
});

test('an opted-in tool outside of the catalog is no unknown provider, but a typo still is', () => {
  const { loadModels } = require('../../scripts/tl-telar-models');
  const warnings = (providers) => {
    const run = setup({ yaml: CODEX, providers, settings: { allow: { codex: ['read'], glm: ['read'] } } });
    return loadModels(run.dir).warnings;
  };
  assert.deepEqual(warnings({ codex: { ...ON }, gemini: { ...OPTED_IN }, glm: GLM_OPTED_IN }), []);
  for (const glm of [{ ...ON }, { ...GLM_OPTED_IN, paidRouteOptIn: 'true' }, { ...GLM_OPTED_IN, paidRouteOptIn: false }]) {
    assert.deepEqual(warnings({ glm }).map((text) => text.replace(/^.*?: /, '')), ['providers: unknown provider glm', 'allow: unknown provider glm']);
  }
  assert.match(warnings({ glm: { ...GLM_OPTED_IN, baseURL: 'x' } }).join(), /unknown setting providers\.glm\.baseURL/);
  const invalid = (baseUrl) => {
    const run = setup({ yaml: CODEX, providers: { glm: { ...GLM_OPTED_IN, baseUrl } }, settings: null });
    return loadModels(run.dir).paidTools.glm.invalid;
  };
  for (const url of ['https://h.invalid', 'https://h.invalid:8443/a@b', 'https://h.invalid/?x=a@b', 'http://localhost:1234/v1', 'http://127.0.0.1']) assert.equal(invalid(url), null, url);
  for (const url of ['https://u:p@h.invalid', 'https://u@h.invalid/', 'https://h.invalid\\@evil.invalid', 'http://localhost:1@evil.invalid', 'https:///h.invalid', 'http://h.invalid']) assert.equal(invalid(url), 'providers.glm.baseUrl', url);
});

test('an adapter that is started directly shows no key to a git hook', () => {
  const seen = path.join(SANDBOX, 'hook.ndjson');
  const yaml = 'adapters: {}\n';
  const providers = { kimi: KIMI.providers.kimi, gemini: { ...OPTED_IN }, glm: GLM_OPTED_IN };
  const run = setup({ yaml, providers, settings: { allow: { kimi: ['write'], gemini: ['write'], glm: ['write'] } } });
  executable(path.join(run.dir, '.git/hooks/pre-commit'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env) + '\\n');\n`);
  const adapters = { gemini: direct.gemini, kimi: (r) => r.adapter('kimi', 'implement', '--worktree', r.dir, '--prompt-file', SPEC), claude: (r) => r.adapter('claude', 'implement', '--worktree', r.dir, '--prompt-file', SPEC), compat: direct.glm };
  for (const [name, implement] of Object.entries(adapters)) {
    fs.rmSync(seen, { force: true });
    run.write(`${name}.txt`, 'written by the model\n');
    const { status, stdout, stderr } = implement(run);
    assert.equal(status, 0, stdout + stderr);
    const [env] = readEvents(seen);
    assert.deepEqual(sentinels(env), [], name);
  }
});

test('a tracked YAML cannot point an opted-in key at another endpoint', () => {
  const run = start(GLM);
  run.git('add', '-f', '.tl-telar/external-tools.yaml');
  assert.equal(run.review('glm').json.error_type, 'config_not_local');
  assert.deepEqual(run.calls(), []);
});

test('a variable name that is an expression is not evaluated', () => {
  const marker = path.join(SANDBOX, 'evaluated');
  const yaml = COMPAT.replace('auth_env_var: MOONSHOT_API_KEY', `auth_env_var: 'x[$(echo>${marker})]'`);
  const run = setup({ yaml, providers: { glm: GLM_OPTED_IN }, settings: compat.settings });
  assert.notEqual(run.review('glm').status, 0);
  assert.ok(!fs.existsSync(marker));
  assert.deepEqual(run.calls().filter(({ args }) => args.includes('-p')), []);
});

// --- Health and wording -----------------------------------------------------------------------------------

test('health keeps its shape, starts allowed tools without a key and explains the others', () => {
  const run = setup({ yaml: `${CODEX}  kimi: { enabled: true }\n  gemini: { enabled: false }\n`, providers: { codex: { ...ON } } });
  const adapters = run.health();
  assert.deepEqual(Object.keys(adapters).sort(), ['codex', 'kimi'], 'a disabled adapter is left out');
  const { tool, status, auth_valid: signedIn, model } = adapters.codex;
  assert.deepEqual({ tool, status, signedIn, model }, { tool: 'codex', status: 'ready', signedIn: true, model: 'gpt-6.10-sol' });
  assert.match(adapters.kimi.reason, /^not_enabled: /);
  assert.deepEqual(run.started().flatMap(({ env }) => sentinels(env)), []);
  assert.deepEqual([run.calls(), run.ledger()], [[], []]);

  const signedOut = setup({ yaml: CODEX, providers: { codex: { ...ON } }, scenario: { account: null } }).health().codex;
  assert.deepEqual([signedOut.status, signedOut.auth_valid], ['unavailable', false]);
  assert.match(signedOut.fix, /codex login/);
});

test('health finds an effort that the model does not have, before a review fails because of it', () => {
  const withEffort = (effort) => setup({ yaml: CODEX.replace('enabled: true', `enabled: true, reasoning_effort: ${effort}`), providers: { codex: { ...ON } } });
  assert.equal(withEffort('low').health().codex.status, 'ready');
  const run = withEffort('xhigh');
  const { status, reason, fix } = run.health().codex;
  assert.equal(status, 'unavailable');
  assert.match(reason, /^model_unresolved: .*does not support effort xhigh/);
  assert.match(fix, /adapters\.codex\.reasoning_effort .*one of: low, high/);
  assert.equal(run.review('codex').json.error_type, 'model_unresolved', 'the review agrees');
});

test('PyYAML reads the same switches as yq', { skip: !PYYAML && 'PyYAML is not installed' }, () => {
  const run = setup({ yaml: `${CODEX}  kimi: { enabled: false }\n`, providers: {} });
  // Every program of the PATH except yq.
  const bin = path.join(SANDBOX, 'without-yq');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['bash', 'env', 'node', 'jq', 'python3', 'git', 'grep', 'dirname', 'date', 'cat', 'paste', 'sh']) {
    const found = execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
    executable(path.join(bin, name), `#!/bin/sh\nexec ${quote(found)} "$@"\n`);
  }
  const call = (dir, ...args) => spawnSync(path.join(bin, 'bash'), [DISPATCHER, ...args], { cwd: dir, env: { HOME: process.env.HOME, PATH: bin, PYTHONPATH: PYYAML, CLAUDE_PROJECT_DIR: dir }, encoding: 'utf8' }).stdout;
  const { parser, adapters } = JSON.parse(call(run.dir, 'health'));
  assert.deepEqual([parser, Object.keys(adapters)], ['python3-yaml', ['codex']]);
  assert.match(adapters.codex.reason, /^not_enabled: /);

  // Neither the name of the project directory nor a file in it becomes part of the Python program.
  const marker = path.join(SANDBOX, 'python-ran');
  const odd = path.join(SANDBOX, "it's '+open('python-ran','w').name+'");
  fs.mkdirSync(path.join(odd, '.tl-telar'), { recursive: true });
  fs.writeFileSync(path.join(odd, 'yaml.py'), `open(${JSON.stringify(marker)}, 'w')\n`);
  fs.writeFileSync(path.join(odd, '.tl-telar/external-tools.yaml'), 'adapters: { codex: { enabled: true } }\nrouting:\n  escalation_order: [codex]\n  roles: { tester: { model: m } }\n  models_registry: { m: { exec: claude, tier: opus } }\n');
  assert.deepEqual(Object.keys(JSON.parse(call(odd, 'health')).adapters), ['codex']);
  assert.equal(JSON.parse(call(odd, 'resolve-role', 'tester')).models[0].model, 'm');
  assert.deepEqual(fs.existsSync(marker) || fs.existsSync(path.join(odd, 'python-ran')), false);
});

test('the skills say how to dispatch a review and what its answers mean', () => {
  const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
  const execution = read('skills/orchestration/orchestrated-execution/SKILL.md');
  const matrix = read('skills/orchestration/adversarial-code-review.md');
  for (const [name, text] of Object.entries({ execution, matrix })) {
    const [command] = text.match(/tl-telar-external-tools\.sh dispatch --task review[^\n]*/);
    for (const flag of ['--base', '--paths', '--risk-tier', '--worktree <WU worktree']) assert.ok(command.includes(flag), `${name}: ${flag}`);
  }
  assert.match(execution, /`UNKNOWN` with `error_type`: the review was not done; apply `on_unavailable`, do not loop back to Phase 1/);
  assert.match(matrix, /`paid: true`.*ask the owner/);
  assert.match(matrix, /Claude is the fixed base/);
});

test('nothing in this layer calls or recommends codex exec', () => {
  const files = execFileSync('git', ['ls-files', 'skills/orchestration/external-tools', 'scripts/tl-telar-external-tools.sh', 'commands/external-tools-health.md',
    'agents/orchestrator.md', 'skills/orchestration/adversarial-code-review.md', 'resources/templates/orchestration/external-tools.yaml'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
  assert.ok(files.length > 8);
  assert.deepEqual(files.filter((name) => /codex"?\s+exec|"\$TOOL_CMD" exec/.test(fs.readFileSync(path.join(ROOT, name), 'utf8'))), []);
});

test('the light flow and Orchestrate do not start each other', () => {
  const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
  for (const name of ['skills/telar-flow/SKILL.md', 'resources/flows.md']) assert.doesNotMatch(read(name), /\/(?:tl-telar:)?(?:telar-)?(?:orchestrate|resume)\b/i, name);
  const orchestration = execFileSync('git', ['ls-files', 'skills/orchestration', 'agents/orchestrator.md', 'commands/orchestrate.md', 'commands/resume.md'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(orchestration.filter((name) => /telar-flow|flows\.md/.test(read(name))), []);
});
