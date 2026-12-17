// The light flow in Pi: reminder, billing warning, plan review and /telar-review. Pi's registry and dialogs are fake.
// `claude` is a scripted stand-in that comes first on PATH, so the real one is never started.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { registerChangeReview } from '../../pi/change-review.ts';
import { registerFlow } from '../../pi/flow.ts';
import telarPi from '../../pi/index.ts';
import { ExternalModel, modelFamily, modelLabel, paidRoute } from '../../pi/model-policy.ts';
import { registerPlanReview } from '../../pi/review-command.ts';

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'telar-pi-light-')));
after(() => rmSync(sandbox, { recursive: true, force: true }));
const bin = join(sandbox, 'bin'), log = join(sandbox, 'claude.jsonl');
mkdirSync(bin);
for (const name of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION']) delete process.env[name]; // the runner accepts no Pi inside Claude Code
Object.assign(process.env, { HOME: sandbox, PATH: `${bin}${delimiter}${process.env.PATH}`, GEMINI_API_KEY: 'sentinel', ANTHROPIC_API_KEY: 'sentinel' });

const fake = fileURLToPath(new URL('../workflow/fixtures/fake-claude.js', import.meta.url));
const reviewScript = fileURLToPath(new URL('../../scripts/tl-telar-model-review.js', import.meta.url));
function claude(scenario: object) {
  writeFileSync(log, '');
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" '${JSON.stringify({ log, ...scenario })}' "$@"\n`, { mode: 0o755 });
}
const claudeEvents = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

const gpt = { provider: 'openai-codex', id: 'gpt-5.6-sol' }, olderGpt = { provider: 'openai-codex', id: 'gpt-5.5-sol' };
const gemini = { provider: 'google', id: 'gemini-3.1-pro-preview' };
const registry = {
  isUsingOAuth: (model: { provider: string }) => model.provider === 'openai-codex',
  getProviderAuthStatus: () => ({ configured: true, source: 'environment', label: 'GEMINI_API_KEY' }),
};

let projects = 0;
function project(files: Record<string, string> = {}) {
  const root = join(sandbox, `project-${projects += 1}`);
  const write = (contents: Record<string, string>) => {
    for (const [path, text] of Object.entries(contents)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  };
  mkdirSync(root);
  const git = (...argv: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.none', ...argv], { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  write({ '.gitignore': '.tl-telar/\n', 'src/a.ts': 'export const add = (a, b) => a + b;\n', ...files });
  git('add', '-A');
  git('commit', '-qm', 'start');
  return { root, write };
}

type Request = { model: string; system: string; data: string; options: { reasoningEffort?: string } };
type Setup = { model?: object; models?: object[]; answers?: Record<string, unknown>; reply?: (request: Request) => unknown; script?: (argv: string[]) => object; hasUI?: boolean };
/**
 * One extension in a fake Pi. `script` answers for a child process; without it the real script runs, with the fake Claude.
 * A dialog without an entry in `answers` is answered by pressing Enter: Pi starts a selector on its first option and
 * a confirmation on "Yes". Without a UI there is no answer at all.
 */
function host(register: (pi: never) => void, root: string, { model = gpt, models = [gpt, olderGpt, gemini], answers = {}, reply, script, hasUI = true }: Setup = {}) {
  const notices: { message: string; level: string }[] = [], asked: string[] = [], messages: { content: string }[] = [], requests: Request[] = [], started: string[][] = [];
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>(), events = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const answer = (title: string, other: unknown) => { asked.push(title); const key = Object.keys(answers).find(text => title.includes(text)); return key === undefined ? other : answers[key]; };
  const ctx = {
    cwd: root, hasUI, isIdle: () => true, model, scopedModels: [],
    ui: !hasUI ? { notify() {}, confirm: async () => false, select: async () => undefined, input: async () => undefined } : {
      notify: (message: string, level: string) => { notices.push({ message, level }); },
      confirm: async (title: string, detail: string) => answer(`${title}\n${detail}`, true),
      select: async (title: string, options: string[]) => answer(title, options[0]), input: async (title: string) => answer(title, 'Subtract instead of add.'),
    },
    modelRegistry: { ...registry, getAvailable: () => models,
      complete: async (used: typeof gpt, { systemPrompt, messages: [{ content }] }: { systemPrompt: string; messages: { content: string }[] }, options: object) => {
        const request = { model: modelLabel(used), system: systemPrompt, data: content, options };
        requests.push(request);
        return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(reply!(request)) }] };
      } },
  };
  register({
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => events.set(name, handler),
    registerCommand: (name: string, { handler }: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, handler),
    sendMessage: (message: { content: string }) => { messages.push(message); },
    sendUserMessage: (content: string) => { messages.push({ content }); },
    exec: (command: string, argv: string[], { cwd, signal }: { cwd: string; signal?: AbortSignal }) => new Promise(resolve => {
      started.push(argv);
      assert.equal(command, 'node');
      if (script) { resolve({ code: 0, stdout: JSON.stringify(script(argv)), stderr: '', killed: false }); return; }
      let force: ReturnType<typeof setTimeout>;
      const child = execFile(process.execPath, argv, { cwd }, (error, stdout, stderr) => { clearTimeout(force); resolve({ code: error ? 1 : 0, stdout, stderr, killed: child.killed }); });
      // The same as execCommand of Pi 1.8.0 and 1.10.0: SIGTERM, and SIGKILL 5 s later.
      signal?.addEventListener('abort', () => { child.kill('SIGTERM'); force = setTimeout(() => child.kill('SIGKILL'), 5000); });
    }),
  } as never);
  return { notices, asked, messages, requests, started, events, ctx, run: async (name: string, args = '') => { await commands.get(name)!(args, ctx); return notices.at(-1)!; } };
}

// --- Model policy -----------------------------------------------------------------------------------

test('families: no Pi-run Claude, no virtual model, and an external model is known by its class', () => {
  assert.equal(modelFamily(gpt), 'Codex');
  assert.equal(modelFamily(gemini), 'Gemini');
  assert.equal(modelFamily(new ExternalModel('claude', 'opus')), 'Claude');
  assert.equal(modelFamily(new ExternalModel('gemini', 'carbon')), 'Gemini');
  for (const model of [{ provider: 'anthropic', id: 'claude-opus-5-5' }, { provider: 'claude', id: 'opus' }, { provider: 'google-ai-ultra', id: 'gemini-4-carbon' },
    { provider: 'openai-codex', id: 'auto', api: 'pi-virtual' }, undefined]) assert.equal(modelFamily(model), undefined);
});

test('a model without a sign-in is named as possibly billed, and a key never shows', () => {
  assert.equal(paidRoute(registry, gpt), undefined);
  assert.match(paidRoute(registry, gemini)!, /google\/gemini-3\.1-pro-preview.*API key.*\(GEMINI_API_KEY\).*billed by use/);
  const odd = { ...registry, getProviderAuthStatus: () => ({ source: 'environment', label: 'AIzaSecretLooking' }) };
  assert.doesNotMatch(paidRoute(odd, gemini)!, /AIza/);
  assert.match(paidRoute({ ...registry, isUsingOAuth: () => false, getProviderAuthStatus: () => ({}) }, gpt)!, /billed by use/, 'GPT on a key counts as well');
});

// --- Reminder and warning ---------------------------------------------------------------------------

test('the reminder becomes one section of the system prompt, only in a Telar project, and never names Orchestrate', async () => {
  const { root } = project({ 'docs/x.md': 'x' });
  const pi = host(registerFlow, root);
  const prompt = async () => {
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    assert.equal(await pi.events.get('before_agent_start')!(event, pi.ctx), undefined, 'no message is added and the prompt is not replaced');
    return event.systemPromptOptions.sections;
  };
  await pi.events.get('session_start')!({}, pi.ctx);
  assert.deepEqual(await prompt(), {});
  mkdirSync(join(root, '.tl-telar'));
  await pi.events.get('session_start')!({}, pi.ctx);
  const sections = await prompt();
  assert.deepEqual(Object.keys(sections), ['telar-flow']);
  assert.ok(sections['telar-flow'].startsWith(readFileSync(new URL('../../resources/flows.md', import.meta.url), 'utf8').trim()));
  assert.doesNotMatch(sections['telar-flow'], /orchestrat|telar-resume/i);
  assert.ok(existsSync(/Roles.*: (\S+SKILL\.md)\./.exec(sections['telar-flow'])![1]));
  assert.deepEqual(await prompt(), sections, 'unchanged text keeps the prompt cache');
  writeFileSync(join(root, '.tl-telar/flows.md'), '');
  await pi.events.get('session_start')!({}, pi.ctx);
  assert.deepEqual(await prompt(), {}, 'an empty project file turns it off');
});

test('a key-based model is announced once per choice, also when the reminder is off', async () => {
  const { root, write } = project();
  const pi = host(registerFlow, root, { model: gemini });
  const choose = (model: object) => pi.events.get('model_select')!({ model }, pi.ctx);
  await pi.events.get('session_start')!({}, pi.ctx);
  assert.equal(pi.notices.length, 0, 'no Telar project');
  write({ '.tl-telar/flows.md': '' });
  await pi.events.get('session_start')!({}, pi.ctx);
  assert.deepEqual(pi.notices.map(({ level }) => level), ['warning']);
  assert.match(pi.notices[0].message, /GEMINI_API_KEY.*billed by use/);
  await choose(gemini);
  assert.equal(pi.notices.length, 1);
  await choose(gpt);
  await choose(gemini);
  assert.equal(pi.notices.length, 2);
});

test('/telar-status says what a sign-in in Pi does not tell about the cost', async () => {
  const { root } = project();
  const status = async (model: object) => {
    const pi = host(telarPi, root, { model });
    pi.ctx.modelRegistry.isUsingOAuth = () => true;
    return pi.run('telar-status');
  };
  for (const model of [gpt, gemini]) assert.match((await status(model)).message, /neither Pi nor Telar checks the ChatGPT plan type/); // GPT can review for Gemini
  const { message, level } = await status({ provider: 'anthropic', id: 'claude-opus-5-5' });
  assert.match(message, /Billing: anthropic\/claude-opus-5-5 .*Pi reports.*billed per token/);
  assert.doesNotMatch(message, /ask before they use it/);
  assert.equal(level, 'warning');
});

test('/telar-okf without a UI prints why a key-based model was not used', async context => {
  const { root } = project();
  const printed = context.mock.method(console, 'error', () => {});
  const pi = host(telarPi, root, { model: gemini, hasUI: false });
  await pi.run('telar-okf', 'Check the citations');
  assert.deepEqual([pi.messages, printed.mock.callCount()], [[], 1]);
  assert.match(String(printed.mock.calls[0].arguments[0]), /Nothing was sent.*GEMINI_API_KEY.*cannot ask/);
});

// --- Plan review ------------------------------------------------------------------------------------

const planText = 'Implement a small feature and prove its behavior with a bounded regression test.\n';
const verdict = (system: string, data: string) => ({ reviewer: /reviewer must be ([a-z-]+)/.exec(system)![1], iteration: JSON.parse(data).iteration, verdict: 'PASS', blockers: [], advisories: [], reviewed_files: ['plan.md'] });
const planVerdict = JSON.stringify(verdict('reviewer must be scope-alignment', '{"iteration":1}'));

test('plan review: GPT in Pi and Opus through Claude Code, with no question about Gemini and no key for the child', async () => {
  const { root } = project({ 'plan.md': planText });
  claude({ turns: [{ text: `Here it is: ${planVerdict}` }, { text: planVerdict }] });
  const pi = host(registerPlanReview, root, { reply: ({ system, data }) => verdict(system, data) });
  const { message } = await pi.run('telar-review-plan', 'plan.md');
  assert.match(message, /PASS \(iteration 1 of 3\)/);
  assert.match(message, /scope-alignment: PASS · claude\/opus/);
  assert.deepEqual(pi.requests.map(({ model }) => model), ['openai-codex/gpt-5.6-sol', 'openai-codex/gpt-5.6-sol']);
  assert.ok(pi.asked.every(title => title.startsWith('Original request')));
  const events = claudeEvents();
  assert.equal(events.filter(({ prompt }) => prompt).length, 2, 'an answer that is not JSON gets one correction');
  assert.ok(events.filter(({ env }) => env).every(({ env }) => !Object.values(env).includes('sentinel')));
  assert.deepEqual(events.find(({ prompt }) => prompt).files, [], 'the model sees an empty directory');
  const [record] = readdirSync(join(root, '.tl-telar/runs')).map(name => JSON.parse(readFileSync(join(root, '.tl-telar/runs', name), 'utf8')));
  assert.deepEqual([record.status, record.kind, record.sentFiles, record.model.family], ['ok', 'pi', ['plan.md'], 'opus']);
});

test('plan review without a Claude subscription fails with the reason, and nothing is sent to Claude', async () => {
  const { root } = project({ 'plan.md': planText });
  for (const [login, reason] of [[null, /shows no login/], [{ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', subscriptionType: null }, /does not show a claude\.ai subscription/]] as const) {
    claude({ login });
    const { message, level } = await host(registerPlanReview, root, { reply: ({ system, data }) => verdict(system, data) }).run('telar-review-plan', 'plan.md');
    assert.equal(level, 'error');
    assert.match(message, /FAIL/);
    assert.match(message, reason);
    assert.ok(!claudeEvents().some(({ prompt }) => prompt));
  }
});

test('a warning of the runner is shown once per command', async () => {
  const { root } = project({ 'plan.md': planText });
  let attempt = 0;
  const pi = host(registerPlanReview, root, { reply: ({ system, data }) => verdict(system, data),
    script: () => ({ status: 'ok', answer: (attempt += 1) === 1 ? {} : JSON.parse(planVerdict), warnings: ['the sign-in is not proven'] }) });
  assert.match((await pi.run('telar-review-plan', 'plan.md')).message, /PASS/);
  assert.equal(attempt, 2);
  assert.deepEqual(pi.notices.filter(({ level }) => level === 'warning').map(({ message }) => message), ['claude/opus: the sign-in is not proven']);
});

for (const stubborn of [false, true]) test(`a stopped command leaves no Claude process, lock or work directory behind${stubborn ? ', also when Claude ignores SIGTERM' : ''}`, async () => {
  const { root } = project({ 'plan.md': planText });
  claude({ turns: [{ hang: true }], stubborn });
  const pi = host(registerPlanReview, root, { reply: ({ system, data }) => verdict(system, data) });
  const running = pi.run('telar-review-plan', 'plan.md');
  for (const start = Date.now(); !claudeEvents().some(({ prompt }) => prompt);) {
    assert.ok(Date.now() - start < 60_000, 'the turn never started');
    await sleep(50);
  }
  const runs = join(root, '.tl-telar/runs');
  const locks = () => readdirSync(runs).filter(name => name.endsWith('.lock'));
  for (const start = Date.now(); !locks().length && Date.now() - start < 60_000;) await sleep(50);
  const { workDir } = JSON.parse(readFileSync(join(runs, readdirSync(runs).find(name => name.endsWith('.json'))!), 'utf8'));
  const pids: number[] = claudeEvents().flatMap(({ pid }) => pid ?? []);
  const alive = () => pids.filter(pid => { try { return process.kill(pid, 0); } catch { return false; } });
  try {
    assert.deepEqual([alive().length, locks().length, existsSync(workDir)], [1, 1, true], 'the turn is running');
    pi.events.get('session_shutdown')!({}, pi.ctx);
    await running;
    assert.deepEqual([alive(), locks(), existsSync(workDir)], [[], [], false]);
  } finally { for (const pid of alive()) process.kill(pid, 'SIGKILL'); } // only the fake ones of this test
});

test('plan review uses a key-based reviewer only when it is named and confirmed; Enter is no confirmation', async () => {
  const { root } = project({ 'plan.md': planText });
  claude({});
  const options = { reply: ({ system, data }: Request) => verdict(system, data) };
  for (const answers of [{}, { 'billed by use': undefined }, { 'billed by use': 'No' }]) {
    const declined = host(registerPlanReview, root, { ...options, answers });
    assert.match((await declined.run('telar-review-plan', '--reviewer google/gemini-3.1-pro-preview plan.md')).message, /Nothing was sent/);
    assert.match(declined.asked[0], /billed by use\?\n.*GEMINI_API_KEY/);
    assert.deepEqual(declined.requests, []);
  }
  const agreed = host(registerPlanReview, root, { ...options, answers: { 'billed by use': 'Yes' } });
  assert.match((await agreed.run('telar-review-plan', '--reviewer google/gemini-3.1-pro-preview plan.md')).message, /PASS/);
  assert.equal(agreed.requests.filter(({ model }) => model.startsWith('google/')).length, 1);
  for (const reviewer of ['openai-codex/gpt-5.5-sol', 'anthropic/claude-opus-5-5', 'gemini/carbon']) {
    const refused = host(registerPlanReview, root, options);
    assert.match((await refused.run('telar-review-plan', `--reviewer ${reviewer} plan.md`)).message, /not available as a reviewer/);
  }
  assert.deepEqual(claudeEvents(), []);
});

// --- /telar-review ----------------------------------------------------------------------------------

const finding = { file: 'src/a.ts', line: 1, quote: 'a - b', problem: 'It subtracts.', trigger_scenario: 'add(1, 1)', severity: 'high', confidence: 'high' };
const ok = (findings: object[] = []) => ({ status: 'ok', findings: findings.map(entry => ({ ...entry, evidence: 'quoted' })), complete: true, warnings: [] });
const flag = (argv: string[], name: string) => argv.flatMap((value, index) => (value === name ? [argv[index + 1]] : []));
const changed = { 'src/a.ts': 'export const add = (a, b) => a - b;\n' };

test('/telar-review gives a change by GPT to Opus through the review script and hands the findings to the session', async () => {
  const { root, write } = project();
  write(changed);
  let intent = '';
  const pi = host(registerChangeReview, root, { script: argv => { intent = readFileSync(join(root, flag(argv, '--intent')[0]), 'utf8'); return ok([finding]); } });
  const { message, level } = await pi.run('telar-review');
  assert.equal(level, 'info', message);
  assert.equal(pi.started.length, 1);
  const [argv] = pi.started;
  assert.equal(argv[0], reviewScript);
  assert.deepEqual(['--host', '--family', '--writer', '--risk', '--paths'].map(name => flag(argv, name)), [['pi'], ['opus'], ['codex'], ['normal'], []]);
  assert.equal(intent, 'Subtract instead of add.');
  assert.ok(!existsSync(join(root, flag(argv, '--intent')[0])), 'the intent file is removed');
  assert.match(pi.messages[0].content, /\[high\] src\/a\.ts:1 It subtracts/);
  assert.deepEqual(pi.requests, []);
});

test('/telar-review without any external provider gives risky work to two separate Opus runs and says so', async () => {
  const { root, write } = project();
  write({ 'src/auth.ts': 'export const ok = true;\n' });
  const pi = host(registerChangeReview, root, { script: () => ok() });
  await pi.run('telar-review', '--risk small');
  assert.deepEqual(pi.started.map(argv => [flag(argv, '--family')[0], flag(argv, '--risk')[0]]), [['opus', 'risky'], ['opus', 'risky']]);
  assert.ok(flag(pi.started[0], '--rubric').some(name => name.includes('security')));
  assert.match(pi.messages[0].content, /raised.*no_second_family/s);
});

test('/telar-review: a failed model is replaced by the Claude model that the runner names; without Claude nobody reviews', async () => {
  const { root, write } = project();
  write({ ...changed, '.tl-telar/models.json': '{"allow":{"gemini":["read"]}}' });
  mkdirSync(join(sandbox, '.telar'), { recursive: true });
  writeFileSync(join(sandbox, '.telar/models.json'), '{"providers":{"gemini":{"enabled":true}}}');
  try {
    const quota = { status: 'error', errorClass: 'quota', error: 'used up', fallback: { family: 'opus', effort: 'high' }, warnings: [] };
    const pi = host(registerChangeReview, root, { script: argv => (flag(argv, '--family')[0] === 'carbon' ? quota : ok()) });
    assert.equal((await pi.run('telar-review', '--risk risky src/a.ts')).level, 'info');
    assert.deepEqual(pi.started.map(argv => flag(argv, '--family')[0]).sort(), ['carbon', 'opus', 'opus']);
    assert.deepEqual(flag(pi.started[0], '--paths'), ['src/a.ts']);
    assert.match(pi.messages[0].content, /opus \(instead of carbon\).*carbon did not review \(quota\)/s);
  } finally { rmSync(join(sandbox, '.telar'), { recursive: true }); }
  const blocked = host(registerChangeReview, root, { script: () => ({ status: 'error', errorClass: 'paid_route_blocked', error: 'no subscription', warnings: ['no_independent_review: nobody is left'] }) });
  const { message, level } = await blocked.run('telar-review', '--risk normal');
  assert.equal(level, 'error');
  assert.match(message, /NOT REVIEWED: no independent review was possible.*no subscription/);
  assert.equal(blocked.started.length, 1);
  assert.match(blocked.messages[0].content, /Do not review the change yourself/);
});

test('/telar-review opens the newest Sol of Pi for a change by Claude; without it, a fresh Opus takes over once', async () => {
  const { root, write } = project();
  write(changed);
  const pi = host(registerChangeReview, root, { reply: () => ({ findings: [finding, { ...finding, quote: 'not there' }] }), script: () => ok() });
  await pi.run('telar-review', '--risk small --writer claude');
  assert.deepEqual([pi.started.length, pi.requests.map(({ model, options }) => [model, options.reasoningEffort])], [0, [['openai-codex/gpt-5.6-sol', 'high']]]);
  assert.match(pi.requests[0].system, /Criteria[^]*"findings"/);
  assert.match(JSON.parse(pi.requests[0].data).patch, /^-export const add = \(a, b\) => a \+ b;$/m);
  assert.equal(pi.messages[0].content.match(/unverified/g)!.length, 1);
  assert.ok(!pi.asked.some(title => title.startsWith('Send this change')), 'the user works with GPT already');

  const families = (argvs: string[][]) => argvs.map(argv => flag(argv, '--family')[0]);
  const onKey = host(registerChangeReview, root, { script: () => ok([finding]) });
  onKey.ctx.modelRegistry.isUsingOAuth = () => false;
  assert.equal((await onKey.run('telar-review', '--risk small --writer claude')).level, 'info');
  assert.deepEqual([families(onKey.started), onKey.requests], [['opus'], []], 'never on an API key');
  assert.match(onKey.messages[0].content, /opus \(instead of sol\): 1 finding.*Note: sol did not review: no available model/s);
  assert.deepEqual(flag(onKey.started[0], '--writer'), ['claude']);
  const missing = host(registerChangeReview, root, { model: gemini, models: [gemini], script: () => ok() });
  await missing.run('telar-review', '--risk risky --writer gemini');
  assert.deepEqual(families(missing.started), ['opus', 'opus']);
  assert.ok(!missing.asked.some(title => title.startsWith('Send this change')), 'there is nobody to send it to');
  const broken = host(registerChangeReview, root, { reply: () => { throw new Error('usage limit reached'); }, script: () => ok() });
  await broken.run('telar-review', '--risk small --writer claude');
  assert.deepEqual([families(broken.started), broken.requests.length], [['opus'], 1]);
  assert.match(broken.messages[0].content, /opus \(instead of sol\).*sol did not review: usage limit reached/s);
  const nobody = host(registerChangeReview, root, { models: [], script: () => ({ status: 'error', errorClass: 'quota', error: 'used up', warnings: [] }) });
  assert.match((await nobody.run('telar-review', '--risk small --writer claude')).message, /NOT REVIEWED.*used up/);
  assert.equal(nobody.started.length, 1, 'once');
});

test('/telar-review gives the code to GPT only with a GPT model, a project permission or an explicit yes', async () => {
  const { root, write } = project();
  write(changed);
  const run = async (args: string, answers = {}) => {
    const pi = host(registerChangeReview, root, { model: gemini, answers, reply: () => ({ findings: [] }), script: () => ok() });
    const { level } = await pi.run('telar-review', args);
    assert.equal(level, 'info');
    return { ...pi, question: pi.asked.find(title => title.startsWith('Send this change')) };
  };
  for (const [args, scripts] of [['--risk small --writer claude', 1], ['--risk risky', 2]] as const) {
    for (const answers of [{}, { 'Send this change': undefined }]) {
      const refused = await run(args, answers);
      assert.match(refused.question!, /openai-codex\/gpt-5\.6-sol.*src\/a\.ts/s);
      assert.deepEqual([refused.requests, refused.started.map(argv => flag(argv, '--family')[0])], [[], Array(scripts).fill('opus')]);
      assert.match(refused.messages[0].content, /opus \(instead of sol\).*you did not agree/s);
    }
    const agreed = await run(args, { 'Send this change': 'Yes' });
    assert.deepEqual([agreed.requests.length, agreed.started.length], [1, scripts - 1]);
  }
  write({ '.tl-telar/models.json': '{"allow":{"codex":["write"]}}' });
  assert.ok((await run('--risk risky')).question, 'another permission does not count');
  write({ '.tl-telar/models.json': '{"allow":{"codex":["read"]}}' });
  const allowed = await run('--risk risky');
  assert.deepEqual([allowed.question, allowed.requests.length, allowed.started.length], [undefined, 1, 1]);
});

test('/telar-review warns about an incomplete review and names the files', async () => {
  const { root, write } = project();
  write({ ...changed, 'src/b.ts': 'new\n' });
  const partial = host(registerChangeReview, root, { script: () => ({ ...ok(), complete: false, omitted: [{ path: 'big.bin', reason: 'too large' }], notReviewed: [{ path: 'logo.png', reason: 'binary' }], notRequested: ['src/b.ts'] }) });
  const { message, level } = await partial.run('telar-review', '--risk normal src/a.ts');
  assert.equal(level, 'warning');
  assert.match(message, /incomplete.*big\.bin, logo\.png, src\/b\.ts/);
  assert.match(partial.messages[0].content, /incomplete.*big\.bin/);
  const native = host(registerChangeReview, root, { reply: () => ({ findings: [] }) });
  const own = await native.run('telar-review', '--risk small --writer claude src/a.ts');
  assert.deepEqual([own.level, /incomplete.*src\/b\.ts/.test(own.message)], ['warning', true]);
});

test('/telar-review sends nothing without a change, with a secret, after a cancelled question or with wrong input', async () => {
  const { root, write } = project();
  const run = async (args: string, answers = {}) => {
    const pi = host(registerChangeReview, root, { answers, script: () => ok() });
    const { message } = await pi.run('telar-review', args);
    assert.deepEqual([pi.started, pi.requests], [[], []], message);
    return message;
  };
  assert.match(await run(''), /there is no change to review/);
  write({ ...changed, '.env.local': 'A=1\n' });
  assert.match(await run(''), /\.env\.local.*rule for secret files/);
  rmSync(join(root, '.env.local'));
  assert.match(await run('', { 'How risky': undefined }), /Nothing was sent/);
  assert.match(await run('', { 'What is this change for': ' ' }), /Nothing was sent/);
  for (const args of ['--risk high', '--model x', '--base nowhere', '../outside.ts', '--writer nobody']) assert.match(await run(args), /^Review not done/);
  writeFileSync(join(root, '.gitignore'), '');
  assert.match(await run(''), /Add \.tl-telar\/ to \.gitignore/);
});

const hasHost = execFileSync(process.execPath, [reviewScript, '--help'], { encoding: 'utf8' }).includes('--host');
test('/telar-review end to end: the real review script with a scripted Claude', { skip: !hasHost && 'tl-telar-model-review.js has no --host yet' }, async () => {
  const { root, write } = project();
  write(changed);
  claude({ turns: [{ findings: [finding] }] });
  const pi = host(registerChangeReview, root);
  const { message } = await pi.run('telar-review', '--risk normal');
  assert.match(message, /1 review\(s\) done, 1 finding/);
  claude({ turns: [{ findings: [finding] }] });
  const instead = host(registerChangeReview, root, { models: [] }); // no GPT in Pi
  assert.match((await instead.run('telar-review', '--risk small --writer claude')).message, /1 review\(s\) done, 1 finding/);
  assert.match(instead.messages[0].content, /opus \(instead of sol\)/);
  assert.ok(claudeEvents().filter(({ env }) => env).every(({ env }) => !Object.values(env).includes('sentinel')));
});
