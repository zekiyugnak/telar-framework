// Light flow with a fake Pi host. Positive agy results are injected at Pi.exec; real ACP runs use a scripted CLI.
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
const bin = join(sandbox, 'bin'), log = join(sandbox, 'agy.jsonl'), forbidden = join(sandbox, 'forbidden.log');
mkdirSync(bin);
for (const name of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION']) delete process.env[name];
Object.assign(process.env, { HOME: sandbox, PATH: `${bin}${delimiter}${process.env.PATH}`, GEMINI_API_KEY: 'sentinel', ANTHROPIC_API_KEY: 'sentinel', OPENAI_API_KEY: 'sentinel' });
for (const name of ['claude', 'codex', 'litellm']) {
  writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' '${name}' >> '${forbidden}'\nexit 1\n`, { mode: 0o755 });
}

after(() => {
  try { assert.equal(existsSync(forbidden), false, 'Pi did not start a forbidden CLI'); }
  finally { rmSync(sandbox, { recursive: true, force: true }); }
});

const fake = fileURLToPath(new URL('../workflow/fixtures/fake-agy.js', import.meta.url));
const externalRunner = fileURLToPath(new URL('../../pi/external-runner.js', import.meta.url));
const reviewScript = fileURLToPath(new URL('../../scripts/tl-telar-model-review.js', import.meta.url));
const userModels = join(sandbox, '.telar/models.json');
const agy = join(bin, 'agy');
function fakeAgy(scenario: object = {}) {
  writeFileSync(log, '');
  writeFileSync(agy, `#!/bin/sh\nexec "${process.execPath}" "${fake}" '${JSON.stringify({ log, tier: { id: 'fixture-paid' }, ...scenario })}' "$@"\n`, { mode: 0o755 });
}
const agyEvents = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const agyPermission = '.tl-telar/models.json';
const authorizedAgy = { [agyPermission]: '{"allow":{"gemini":["read"]}}' };
mkdirSync(dirname(userModels));
writeFileSync(userModels, JSON.stringify({ providers: { gemini: { enabled: true, paidTiers: ['fixture-paid'], program: agy } } }));

const gpt = { provider: 'openai-codex', id: 'gpt-5.6-sol', api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api' };
const olderGpt = { ...gpt, id: 'gpt-5.5-sol' };
const gemini = { provider: 'google', id: 'gemini-3.1-pro-preview' };
const registry = {
  isUsingOAuth: (model: { provider: string }) => model.provider === 'openai-codex',
  getProviderAuthStatus: (provider?: string) => provider === 'openai-codex'
    ? { configured: true, source: 'stored', label: '' }
    : { configured: true, source: 'environment', label: 'GEMINI_API_KEY' },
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

type Request = { model: string; system: string; data: string; options: { reasoningEffort?: string; signal?: AbortSignal } };
type Setup = { model?: object; models?: object[]; answers?: Record<string, unknown>; reply?: (request: Request) => unknown; script?: (argv: string[], signal?: AbortSignal) => object; hasUI?: boolean; signal?: AbortSignal };
/**
 * One extension in a fake Pi. `script` answers for a child process; without it the real script runs, with the fake agy where configured.
 * A dialog without an entry in `answers` is answered by pressing Enter: Pi starts a selector on its first option and
 * a confirmation on "Yes". Without a UI there is no answer at all.
 */
function host(register: (pi: never) => void, root: string, { model = gpt, models = [gpt, olderGpt, gemini], answers = {}, reply, script, hasUI = true, signal }: Setup = {}) {
  const notices: { message: string; level: string }[] = [], asked: string[] = [], messages: { content: string }[] = [], requests: Request[] = [], started: string[][] = [];
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>(), events = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const answer = (title: string, other: unknown) => { asked.push(title); const key = Object.keys(answers).find(text => title.includes(text)); return key === undefined ? other : answers[key]; };
  const ctx = {
    cwd: root, hasUI, isIdle: () => true, model, scopedModels: [], signal,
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
      if (script) { resolve({ code: 0, stdout: JSON.stringify(script(argv, signal)), stderr: '', killed: false }); return; }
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
  assert.ok(existsSync(/task recipe from (\S+workflow-recipes\.json)/.exec(sections['telar-flow'])![1]));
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
  const native = await status(gpt);
  assert.match(native.message, /Pi-native Codex with ChatGPT OAuth.*\n[^]*neither Pi nor Telar checks the ChatGPT plan type/);
  assert.match(native.message, /no Claude on Pi.*agy: off/);
  for (const model of [gemini, { provider: 'anthropic', id: 'claude-opus-5-5' }]) {
    const { message, level } = await status(model);
    assert.match(message, /Telar model unavailable:.*requires the native ChatGPT Codex endpoint/);
    assert.equal(level, 'warning');
  }
});

const forbiddenModels = [gemini, { provider: 'anthropic', id: 'claude-opus-5-5' }, { provider: 'litellm', id: 'gpt-5.6-sol' }, { ...gpt, api: 'pi-virtual' }, { ...gpt, baseUrl: 'https://litellm.invalid' }];

test('/telar-okf refuses Claude, API keys, LiteLLM and native Gemini even when consent would be given', async () => {
  const { root } = project();
  for (const model of [...forbiddenModels, gpt]) {
    const pi = host(telarPi, root, { model, answers: { 'billed by use': 'Yes' } });
    pi.ctx.modelRegistry.isUsingOAuth = () => model !== gpt;
    assert.match((await pi.run('telar-okf', 'Check the citations')).message, /Nothing was sent.*(native ChatGPT Codex endpoint|requires ChatGPT OAuth)/);
    assert.deepEqual([pi.asked, pi.messages, pi.requests, pi.started], [[], [], [], []], modelLabel(model));
  }
  const native = host(telarPi, root, { reply: () => 'Suggested citation check.' });
  await native.run('telar-okf', 'Check the citations');
  assert.deepEqual(native.requests.map(({ model, data }) => [model, data]), [['openai-codex/gpt-5.6-sol', 'Check the citations']]);
  assert.match(native.requests[0].system, /# okf-knowledge-authoring/);
  assert.match(native.messages[0].content, /not applied or independently reviewed[^]*Suggested citation check/);
});

test('/telar-okf without a UI prints why a key-based Codex model was not used', async context => {
  const { root } = project();
  const printed = context.mock.method(console, 'error', () => {});
  const pi = host(telarPi, root, { hasUI: false });
  pi.ctx.modelRegistry.isUsingOAuth = () => false;
  pi.ctx.modelRegistry.getProviderAuthStatus = () => ({ configured: true, source: 'environment', label: 'OPENAI_API_KEY' });
  await pi.run('telar-okf', 'Check the citations');
  assert.deepEqual([pi.messages, printed.mock.callCount()], [[], 1]);
  assert.match(String(printed.mock.calls[0].arguments[0]), /Nothing was sent.*OPENAI_API_KEY.*requires ChatGPT OAuth/);
});

// --- Plan review ------------------------------------------------------------------------------------

const planText = 'Implement a small feature and prove its behavior with a bounded regression test.\n';
const verdict = (system: string, data: string) => ({ reviewer: /reviewer must be ([a-z-]+)/.exec(system)![1], iteration: JSON.parse(data).iteration, verdict: 'PASS', blockers: [], advisories: [], reviewed_files: ['plan.md'] });
const planFiles = { 'plan.md': planText, ...authorizedAgy };
const nativePlanReply = ({ system, data }: Request) => verdict(system, data);
function agyPlanAnswer(argv: string[]) {
  assert.equal(argv[0], externalRunner);
  const question = JSON.parse(readFileSync(argv[1], 'utf8'));
  assert.equal(question.family, 'carbon');
  const [system, data] = question.prompt.split('\n\n## Input (JSON)\n\n');
  return { question, data: JSON.parse(data), answer: verdict(system, data) };
}

test('plan review sends bounded evidence to OAuth Codex and a project-authorized agy reviewer', async () => {
  const { root } = project(planFiles);
  const pi = host(registerPlanReview, root, { reply: nativePlanReply, script: argv => {
    const { question, data, answer } = agyPlanAnswer(argv);
    assert.deepEqual(question.sentFiles, ['plan.md']);
    assert.deepEqual(data, { planPath: 'plan.md', planText, userRequest: 'Subtract instead of add.', iteration: 1 });
    return { status: 'ok', answer };
  } });
  const { message } = await pi.run('telar-review-plan', 'plan.md');
  assert.match(message, /PASS \(iteration 1 of 3\)/);
  assert.match(message, /scope-alignment: PASS · gemini\/carbon/);
  assert.deepEqual(pi.requests.map(({ model }) => model), [modelLabel(gpt), modelLabel(gpt)]);
  assert.equal(pi.started.length, 1);
  assert.equal(pi.asked.length, 1);
  assert.match(pi.asked[0], /^Original request/);
});

test('aborting the Pi command cancels plan reviewers without shutting down the session', async () => {
  const { root } = project(planFiles);
  const command = new AbortController();
  const reviewerSignals: (AbortSignal | undefined)[] = [];
  const pi = host(registerPlanReview, root, {
    signal: command.signal,
    reply: request => { reviewerSignals.push(request.options.signal); return nativePlanReply(request); },
    script: (_, signal) => { reviewerSignals.push(signal); command.abort(); return {}; },
  });
  await pi.run('telar-review-plan', 'plan.md');
  assert.equal(reviewerSignals.length, 3, 'both native roles and the external role started');
  assert.ok(reviewerSignals.every(signal => signal?.aborted));
});

test('plan review fails closed when real agy preflight cannot prove the active sign-in', async () => {
  const { root } = project(planFiles);
  fakeAgy();
  const pi = host(registerPlanReview, root, { reply: nativePlanReply });
  const { message, level } = await pi.run('telar-review-plan', 'plan.md');
  assert.equal(level, 'error');
  assert.match(message, /FAIL.*\n[^]*paid_route_blocked.*agy does not report which sign-in is active/);
  const events = agyEvents();
  assert.deepEqual(events.flatMap(({ method }) => method ?? []), ['initialize', 'session/new']);
  assert.ok(events.filter(({ env }) => env).every(({ env }) => !Object.values(env).includes('sentinel')));
  const [record] = readdirSync(join(root, '.tl-telar/runs')).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(root, '.tl-telar/runs', name), 'utf8')));
  assert.deepEqual([record.status, record.kind, record.sentFiles], ['error', 'pi', []]);
  assert.equal(existsSync(record.workDir), false);
});

test('a warning of the runner is shown once per command', async () => {
  const { root } = project(planFiles);
  const warning = 'synthetic provider diagnostic';
  const pi = host(registerPlanReview, root, { reply: nativePlanReply,
    script: argv => ({ status: 'ok', answer: agyPlanAnswer(argv).answer, warnings: [warning] }) });
  assert.match((await pi.run('telar-review-plan', 'plan.md')).message, /PASS/);
  assert.deepEqual(pi.notices.filter(({ level }) => level === 'warning').map(({ message }) => message), [`gemini/carbon: ${warning}`]);
});

for (const stubborn of [false, true]) test(`stopping plan review cleans up the agy preflight process and work directory${stubborn ? ' even if it ignores SIGTERM' : ''}`, async () => {
  const { root } = project(planFiles);
  fakeAgy({ silent: 'initialize', stubborn });
  const pi = host(registerPlanReview, root, { reply: nativePlanReply });
  const running = pi.run('telar-review-plan', 'plan.md');
  const runs = join(root, '.tl-telar/runs');
  const locks = () => readdirSync(runs).filter(name => name.endsWith('.lock'));
  const alive = () => agyEvents().filter(({ args }) => args?.[0] === 'acp').map(({ pid }) => pid).filter(pid => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  });
  try {
    for (const start = Date.now(); !agyEvents().some(({ method }) => method === 'initialize');) {
      assert.ok(Date.now() - start < 10_000, 'agy never reached preflight');
      await sleep(25);
    }
    const { workDir } = JSON.parse(readFileSync(join(runs, readdirSync(runs).find(name => name.endsWith('.json'))!), 'utf8'));
    assert.deepEqual([alive().length, existsSync(workDir)], [1, true]);
    assert.ok(!agyEvents().some(({ method }) => method === 'session/prompt'));
    pi.events.get('session_shutdown')!({}, pi.ctx);
    await running;
    assert.deepEqual([alive(), locks(), existsSync(workDir)], [[], [], false]);
  } finally {
    pi.events.get('session_shutdown')!({}, pi.ctx);
    for (const pid of alive()) process.kill(pid, 'SIGKILL');
    await running;
  }
});

test('plan review refuses forbidden or unauthorized reviewer routes before asking for evidence', async () => {
  const { root, write } = project({ 'plan.md': planText });
  const setup = { models: [gpt, olderGpt, ...forbiddenModels], answers: { 'billed by use': 'Yes' } };
  for (const reviewer of ['gemini/carbon', 'openai-codex/gpt-5.5-sol', 'anthropic/claude-opus-5-5', 'claude/opus', modelLabel(gemini), 'litellm/gpt-5.6-sol']) {
    const pi = host(registerPlanReview, root, setup);
    assert.match((await pi.run('telar-review-plan', `--reviewer ${reviewer} plan.md`)).message, /not available as a reviewer/);
    assert.deepEqual([pi.asked, pi.requests, pi.started], [[], [], []], reviewer);
  }
  write(authorizedAgy);
  for (const model of [...forbiddenModels, gpt]) {
    const pi = host(registerPlanReview, root, { ...setup, model });
    pi.ctx.modelRegistry.isUsingOAuth = () => model !== gpt;
    assert.equal((await pi.run('telar-review-plan', 'plan.md')).level, 'error');
    assert.deepEqual([pi.asked, pi.requests, pi.started], [[], [], []], modelLabel(model));
  }
});

// --- /telar-review ----------------------------------------------------------------------------------

const finding = { file: 'src/a.ts', line: 1, quote: '(a, b) => a - b', problem: 'It subtracts.', trigger_scenario: 'add(1, 1)', severity: 'high', confidence: 'high' };
const ok = (findings: object[] = []) => ({ status: 'ok', findings: findings.map(entry => ({ ...entry, evidence: 'quoted' })), complete: true, warnings: [] });
const flag = (argv: string[], name: string) => argv.flatMap((value, index) => (value === name ? [argv[index + 1]] : []));
const changed = { 'src/a.ts': 'export const add = (a, b) => a - b;\n' };

test('/telar-review gives a Codex change to authorized agy and hands the findings to the session', async () => {
  const { root, write } = project(authorizedAgy);
  write(changed);
  let intent = '';
  const pi = host(registerChangeReview, root, { script: argv => { intent = readFileSync(join(root, flag(argv, '--intent')[0]), 'utf8'); return ok([finding]); } });
  const { message, level } = await pi.run('telar-review');
  assert.equal(level, 'info', message);
  assert.equal(pi.started.length, 1);
  const [argv] = pi.started;
  assert.equal(argv[0], reviewScript);
  assert.deepEqual(['--host', '--family', '--writer', '--risk', '--paths'].map(name => flag(argv, name)), [['pi'], ['carbon'], ['codex'], ['normal'], []]);
  assert.equal(intent, 'Subtract instead of add.');
  assert.ok(!existsSync(join(root, flag(argv, '--intent')[0])), 'the intent file is removed');
  assert.match(pi.messages[0].content, /\[high\] src\/a\.ts:1 It subtracts/);
  assert.deepEqual(pi.requests, []);
});

test('/telar-review raises sensitive work and gives agy the full critical rubric set', async () => {
  const { root, write } = project();
  write({ 'src/auth.ts': 'export const ok = true;\n' });
  const blocked = host(registerChangeReview, root);
  assert.match((await blocked.run('telar-review', '--risk small')).message, /NOT REVIEWED/);
  assert.deepEqual([blocked.started, blocked.requests], [[], []]);
  assert.match(blocked.messages[0].content, /raised.*no_independent_review/s);

  write(authorizedAgy);
  const pi = host(registerChangeReview, root, { script: () => ok() });
  const { level, message } = await pi.run('telar-review', '--risk small --third opus');
  assert.equal(level, 'info', message);
  assert.deepEqual(pi.started.map(argv => [flag(argv, '--family')[0], flag(argv, '--risk')[0]]), [['carbon', 'risky']]);
  assert.deepEqual(flag(pi.started[0], '--rubric').map(path => path.split('/').at(-1)).sort(), [
    'adversarial-review-rubric.md', 'general-security-adversarial-rubric.md', 'maintainability-design-adversarial-rubric.md',
  ]);
  assert.match(pi.messages[0].content, /raised.*no_second_family/s);
});

test('/telar-review does not execute a forbidden fallback named by the runner', async () => {
  const { root, write } = project(authorizedAgy);
  write(changed);
  const pi = host(registerChangeReview, root, { script: () => ({ status: 'error', errorClass: 'quota', error: 'used up', fallback: { family: 'opus', effort: 'high' }, warnings: [] }) });
  const { message, level } = await pi.run('telar-review', '--risk risky src/a.ts');
  assert.equal(level, 'error');
  assert.match(message, /NOT REVIEWED.*carbon: quota: used up/);
  assert.deepEqual(pi.started.map(argv => [flag(argv, '--family'), flag(argv, '--paths')]), [[['carbon'], ['src/a.ts']]]);
  assert.deepEqual(pi.requests, []);
  assert.match(pi.messages[0].content, /Do not review the change yourself/);
});

test('/telar-review uses the newest OAuth Sol for Claude-authored work', async () => {
  const { root, write } = project();
  write({ 'src/a.ts': changed['src/a.ts'] + '// spacer\n'.repeat(4) });
  const pi = host(registerChangeReview, root, { reply: () => ({ findings: [
    finding,
    { ...finding, file: 'files/src/a.ts', line: 4, problem: 'Nearby quote.' },
    { ...finding, line: 5, problem: 'Wrong line.' },
    { ...finding, quote: 'not there', problem: 'Fabricated quote.' },
    { ...finding, quote: 'a - b', problem: 'Too short.' },
  ] }) });
  const { message, level } = await pi.run('telar-review', '--risk small --writer claude');
  assert.equal(level, 'info', message);
  assert.match(message, /1 review\(s\) done, 5 finding\(s\)/);
  assert.deepEqual([pi.started.length, pi.requests.map(({ model, options }) => [model, options.reasoningEffort])], [0, [[modelLabel(gpt), 'high']]]);
  assert.match(pi.requests[0].system, /Criteria[^]*"findings"/);
  assert.match(JSON.parse(pi.requests[0].data).patch, /^-export const add = \(a, b\) => a \+ b;$/m);
  const rows = pi.messages[0].content.split('\n').filter(line => line.startsWith('- [high]'));
  assert.deepEqual(rows.map(line => [line.split(' Scenario:')[0], line.includes('(unverified:')]), [
    ['- [high] src/a.ts:1 It subtracts.', false],
    ['- [high] files/src/a.ts:4 Nearby quote.', false],
    ['- [high] src/a.ts:5 Wrong line.', true],
    ['- [high] src/a.ts:1 Fabricated quote.', true],
    ['- [high] src/a.ts:1 Too short.', true],
  ]);
  assert.ok(!pi.asked.some(title => title.startsWith('Send this change')), 'the active model is OAuth Codex');

  const broken = host(registerChangeReview, root, { reply: () => { throw new Error('usage limit reached'); } });
  assert.match((await broken.run('telar-review', '--risk small --writer claude')).message, /NOT REVIEWED.*sol: usage limit reached/);
  assert.deepEqual([broken.started.length, broken.requests.length], [0, 1]);
});

test('/telar-review rejects malformed native findings without counting the review as done', async () => {
  const { root, write } = project();
  write(changed);
  for (const [field, value] of [
    ['line', undefined], ['trigger_scenario', undefined], ['severity', undefined], ['confidence', undefined],
    ['line', '1'], ['severity', 'blocker'], ['evidence', 'quoted'],
  ] as const) {
    const label = `${field}: ${value}`;
    const pi = host(registerChangeReview, root, { reply: () => ({ findings: [finding, { ...finding, [field]: value }] }) });
    const { message, level } = await pi.run('telar-review', '--risk small --writer claude');
    assert.equal(level, 'error', label);
    assert.match(message, /NOT REVIEWED.*sol: the answer does not match the schema/, label);
    assert.match(pi.messages[0].content, /^sol: NOT REVIEWED · the answer does not match the schema$/m, label);
    assert.deepEqual([pi.started.length, pi.requests.length], [0, 1], label);
  }
});

test('/telar-review refuses ineligible active models despite project read permission or explicit consent', async () => {
  const { root, write } = project({ [agyPermission]: '{"allow":{"codex":["read"],"gemini":["read"]}}' });
  write(changed);
  for (const model of [...forbiddenModels, gpt]) {
    const pi = host(registerChangeReview, root, { model, answers: { 'billed by use': 'Yes', 'Send this change': 'Yes' }, script: () => ok() });
    pi.ctx.modelRegistry.isUsingOAuth = () => model !== gpt;
    const { message } = await pi.run('telar-review', '--risk risky --writer claude');
    assert.match(message, /Review not done.*(native ChatGPT Codex endpoint|requires ChatGPT OAuth)/);
    assert.deepEqual([pi.started, pi.requests, pi.asked], [[], [], []], modelLabel(model));
  }
});

test('/telar-review warns about an incomplete review and names the files', async () => {
  const { root, write } = project();
  write({ ...changed, ...authorizedAgy, 'src/b.ts': 'new\n' });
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

test('/telar-review real dispatch reports an unproven agy route without sending the change', async () => {
  const { root, write } = project(authorizedAgy);
  write(changed);
  fakeAgy();
  const pi = host(registerChangeReview, root);
  const { message, level } = await pi.run('telar-review', '--risk normal');
  assert.equal(level, 'error');
  assert.match(message, /NOT REVIEWED.*carbon: paid_route_blocked:.*agy does not report which sign-in is active/);
  assert.equal(pi.started.length, 1);
  assert.deepEqual(agyEvents().flatMap(({ method }) => method ?? []), ['initialize', 'session/new']);
  assert.ok(agyEvents().filter(({ env }) => env).every(({ env }) => !Object.values(env).includes('sentinel')));
});
