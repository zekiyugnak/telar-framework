import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { advance, parsePlan, parseState, renderPlan, unitReviewers, type RunState } from '../../pi/orchestration.ts';
import { registerOrchestration } from '../../pi/orchestrate-command.ts';
import { ExternalModel, resolveRoles } from '../../pi/model-policy.ts';

const unit = (id: string, file: string, deps: string[] = []) => ({ id, title: id, spec: 'Change this project file', file_scope: [file], deps, data_contracts: ['Text file'], edge_cases: ['Empty input'], test_plan: ['Run test'], risk_tier: 'standard' });
const plan = parsePlan({ design: 'A testable change', units: [unit('WU-002', 'b.txt', ['WU-001']), unit('WU-001', 'a.txt')] });

test('Opus reviews by default, every role can be named, and nothing else is picked', () => {
  const codex = { provider: 'openai-codex', id: 'a' };
  const gemini = { provider: 'google', id: 'gemini-b' };
  const opus = new ExternalModel('claude', 'opus'), fable = new ExternalModel('claude', 'fable');
  const allowed = [opus, fable, codex, gemini];
  assert.deepEqual(resolveRoles(codex, allowed), { architect: codex, developer: codex, reviewer: opus, verifier: opus });
  assert.deepEqual(resolveRoles(codex, allowed, { architect: 'claude/fable', reviewer: 'claude/opus', verifier: 'google/gemini-b' }),
    { architect: fable, developer: codex, reviewer: opus, verifier: gemini });
  for (const [reviewer, model] of [['google/gemini-b', gemini], ['claude/fable', fable]] as const) {
    assert.deepEqual(resolveRoles(codex, allowed, { reviewer }), { architect: codex, developer: codex, reviewer: model, verifier: model });
  }
  assert.deepEqual(resolveRoles(codex, [codex, gemini], { reviewer: 'google/gemini-b' }).reviewer, gemini, 'a named reviewer does not need Opus');
  for (const overrides of [{ reviewer: 'openai-codex/a' }, { developer: 'google/gemini-b', reviewer: 'google/gemini-b' }]) {
    assert.throws(() => resolveRoles(codex, allowed, overrides), /same family as the developer.*claude\/opus/);
  }
  assert.throws(() => resolveRoles(codex, allowed, { reviewer: 'gemini/carbon' }), /not available; no fallback/);
  for (const overrides of [{ developer: 'anthropic/claude' }, { developer: 'claude/opus' }, { verifier: 'openai-codex/a' }, { manager: 'openai-codex/a' }]) {
    assert.throws(() => resolveRoles(codex, allowed, overrides));
  }
  // A Pi provider that calls itself "claude" is not the reviewer.
  assert.throws(() => resolveRoles(codex, [codex, { provider: 'claude', id: 'opus' }]), /no independent review/);
});

test('rejects cycles and unsafe paths before execution', () => {
  for (const units of [[unit('WU-001', '../a')], [unit('WU-001', 'a', ['WU-001'])], [unit('WU-001', '.git/config')],
    [unit('WU-001', 'a.txt'), unit('WU-002', 'a.txt')]]) {
    assert.throws(() => parsePlan({ design: 'A design', units }));
  }
});

test('sensitive paths are raised to critical (visibly), never lowered, and never skip the security lens', async () => {
  for (const tier of ['standard', 'trivial']) {
    const raised: string[] = [];
    const planned = parsePlan({ design: 'Change auth', units: [{ ...unit('WU-001', 'src/AuthProvider.ts'), risk_tier: tier }] }, raised);
    assert.equal(planned.units[0].risk_tier, 'critical');
    assert.equal(raised.length, 1);
    assert.match(raised[0], /WU-001.*critical/);
    // the raised unit really gets the Security reviewer and the critical roster
    assert.ok(unitReviewers(planned.units[0], 'opus').some(r => r.role === 'Security'));
  }
  // already critical: unchanged, nothing reported
  const quiet: string[] = [];
  const sensitive = { ...unit('WU-001', 'src/AuthProvider.ts'), risk_tier: 'critical' };
  assert.equal(parsePlan({ design: 'Change auth', units: [sensitive] }, quiet).units[0].risk_tier, 'critical');
  assert.deepEqual(quiet, []);
  // never lowered: a critical unit on a non-sensitive path stays critical
  const keep = { ...unit('WU-001', 'src/a.txt'), risk_tier: 'critical' };
  assert.equal(parsePlan({ design: 'x', units: [keep] }).units[0].risk_tier, 'critical');
  // non-sensitive standard stays standard; sign-in paths count as sensitive
  assert.equal(parsePlan({ design: 'x', units: [unit('WU-001', 'src/a.txt')] }).units[0].risk_tier, 'standard');
  assert.equal(parsePlan({ design: 'x', units: [unit('WU-001', 'src/SignInScreen.tsx')] }).units[0].risk_tier, 'critical');
  // the plan call without a collector still works
  assert.equal(parsePlan({ design: 'x', units: [unit('WU-001', 'src/auth0.ts')] }).units[0].risk_tier, 'critical');
});

test('a saved plan with a sensitive standard unit is raised when the checkpoint is loaded', () => {
  const base = { request: 'Change auth', plan: { design: 'Change auth', units: [unit('WU-001', 'src/AuthProvider.ts')] },
    phase: 'implement', completed: [], testArgv: ['test'], primary: 'openai-codex/a', counterpart: 'google/gemini-b' };
  const state = parseState(JSON.parse(JSON.stringify(base)));
  assert.equal(state.plan.units[0].risk_tier, 'critical');
  assert.equal(state.riskRaised?.length, 1);
  assert.match(state.riskRaised![0], /WU-001/);
  // an already-critical saved plan reports nothing
  const critical = JSON.parse(JSON.stringify(base));
  critical.plan.units[0].risk_tier = 'critical';
  assert.equal(parseState(critical).riskRaised, undefined);
  // the rendered plan shows the raised tier to plan reviewers
  assert.match(renderPlan(state), /critical/);
});

test('validation failure stops dependencies and resume validates before reviewing', async () => {
  const state: RunState = { request: 'Update A then B', plan, phase: 'design', completed: [], testArgv: ['test'], primary: 'openai-codex/a', counterpart: 'google/gemini-b' };
  const events: string[] = [];
  let attempts = 0;
  const io = {
    persist: async () => {}, design: async () => { events.push('design'); },
    planReview: async () => { events.push('plan'); }, approve: async () => { events.push('approve'); },
    implement: async (id: string) => { events.push(`implement ${id}`); },
    validate: async (id: string) => { events.push(`validate ${id}`); if (++attempts === 1) throw new Error('test failed'); },
    review: async (id: string) => { events.push(`review ${id}`); }, final: async () => { events.push('final'); },
  };
  await assert.rejects(advance(state, io), /test failed/);
  assert.equal(state.phase, 'validate');
  assert.deepEqual(state.completed, []);
  await advance(state, io);
  assert.deepEqual(events, ['design', 'plan', 'approve', 'implement WU-001', 'validate WU-001', 'validate WU-001', 'review WU-001', 'implement WU-002', 'validate WU-002', 'review WU-002', 'final']);
  assert.equal(state.phase, 'complete');
  assert.match(renderPlan(state), /status: completed/);
});

// ---------------------------------------------------------------------------
// /telar-resume against a real Git checkout and a checkpoint on disk. Only the Pi host is
// fake: models are local functions (no provider is contacted), the child process that would ask
// Claude is answered here, and the shared lock is granted. Google has no sign-in, only an API key.
// ---------------------------------------------------------------------------
type Call = { model: string; stage: string; lens: string; unit?: string; changes?: { path: string; before: string | null; after: string | null; reviewed?: string | null }[] };
// newSessionAt: the user starts another session (/new) during this call. Pi then refuses everything from the old one.
type Options = { fail?: (call: Call) => boolean; decline?: RegExp; refusal?: unknown; units?: object[]; active?: number; newSessionAt?: (call: Call) => boolean };
type Project = {
  write(files: Record<string, string>): void; read(path: string): string | null; checkpoint(): any;
  remove(path: string): void; git(...argv: string[]): void;
  resume(options?: Options): Promise<{ calls: Call[]; confirms: string[]; notices: string[]; last: string }>;
  start(options: Options): Promise<{ calls: Call[]; confirms: string[]; notices: string[]; last: string }>;
};

async function resumable(saved: { run: object; baseline: object; accepted: object; pending?: object } | null, fn: (project: Project) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'telar-pi-resume-')));
  const stateFile = join(root, '.tl-telar/context/pi-orchestration.json');
  const models = [{ provider: 'openai-codex', id: 'a' }, { provider: 'google', id: 'gemini-b' }];
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  };
  try {
    execFileSync('git', ['init', '-q', root]);
    write({ '.gitignore': '.tl-telar/\n' });
    if (saved) write({ '.tl-telar/context/pi-orchestration.json': JSON.stringify({ version: 1, ...saved }) });
    const command = (name: string, args: string) => async ({ fail = () => false, decline = /^$/, refusal = false, units = [], active = 0, newSessionAt }: Options = {}) => {
        const calls: Call[] = [], confirms: string[] = [], notices: string[] = [];
        let shutdown = () => {}, stale = false;
        const assertActive = () => { if (stale) throw new Error('This extension instance is stale.'); };
        const answer = (model: string, system: string, data: string) => {
          const input = JSON.parse(data);
          const reviewer = /reviewer must be ([a-z-]+)/.exec(system)?.[1];
          const [, stage, lens = ''] = /^Telar orchestration: (\w+)\.(?: Lens: ([^.]+)\.)?/.exec(system) ?? ['', 'plan', reviewer];
          const call = { model, stage, lens, unit: input.unit?.id, changes: input.changes };
          calls.push(call);
          if (!stale && newSessionAt?.(call)) { shutdown(); stale = true; }
          return stage === 'draft' ? { design: 'A change', units }
            : stage === 'plan' ? { reviewer, iteration: input.iteration, verdict: 'PASS', blockers: [], advisories: [], reviewed_files: [input.planPath] }
            : stage === 'implement' ? { changes: input.unit.file_scope.map((path: string) => ({ path, content: `${input.unit.id}\n` })) }
            : fail(call) ? { verdict: 'FAIL', blockers: ['defect'], candidate: input.candidate }
            : { verdict: 'PASS', blockers: [], candidate: input.candidate };
        };
        const askClaude = (file: string) => {
          const { family, prompt } = JSON.parse(readFileSync(file, 'utf8'));
          const [system, data] = prompt.split('\n\n## Input (JSON)\n\n');
          try { return { status: 'ok', answer: answer(`claude/${family}`, system, data) }; }
          catch (error) { return { status: 'error', errorClass: 'unavailable', error: (error as Error).message }; }
        };
        const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
        registerOrchestration({
          on: (_name: string, handler: () => void) => { shutdown = handler; },
          registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command.handler),
          exec: (command: string, argv: string[]) => { assertActive(); return exec(command, argv); }, // throws at once, as Pi does
        } as never);
        const exec = async (command: string, argv: string[]) => {
            if (command === 'env' && !newSessionAt) return { code: 0, stdout: '{"ok":true,"acquired":true}', stderr: '' };
            if (command === 'jq') return { code: 0, stdout: 'jq-1.7', stderr: '' };
            if (command === 'node') {
              assert.match(argv[0], /pi\/external-runner\.js$/);
              return { code: 0, stdout: JSON.stringify(askClaude(argv[1])), stderr: '' };
            }
            assert.ok(command === 'git' || command === 'env', 'a test must not start anything else'); // env: the real lock script
            const result = spawnSync(command, argv, { cwd: root, encoding: 'utf8' });
            return { code: result.status, stdout: result.stdout, stderr: result.stderr };
        };
        await commands.get(name)!(args, {
          cwd: root, hasUI: true, isIdle: () => true, model: models[active], scopedModels: [],
          modelRegistry: {
            getAvailable: () => models,
            isUsingOAuth: (model: { provider: string }) => model.provider === 'openai-codex',
            getProviderAuthStatus: () => ({ configured: true, source: 'environment', label: 'GEMINI_API_KEY' }),
            complete: async (model: { provider: string; id: string }, context: { systemPrompt: string; messages: { content: string }[] }) =>
              ({ stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(answer(`${model.provider}/${model.id}`, context.systemPrompt, context.messages[0].content)) }] }),
          },
          ui: {
            notify: (message: string) => { assertActive(); notices.push(message); },
            confirm: async (title: string, detail: string) => { confirms.push(`${title}\n${detail}`); return decline.test(title) ? refusal : true; },
            select: async (title: string, options: string[]) => { confirms.push(title); return decline.test(title) ? options[0] : 'Yes'; }, // Enter takes the first one
            input: async () => '["git","--version"]',
          },
        }).catch(error => { if (!stale) throw error; });
        return { calls, confirms, notices, last: notices.at(-1)! };
    };
    await fn({
      write,
      read: path => existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null,
      checkpoint: () => JSON.parse(readFileSync(stateFile, 'utf8')),
      remove: path => rmSync(join(root, path)),
      git: (...argv) => { execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.none', ...argv], { cwd: root, stdio: 'ignore' }); },
      resume: command('telar-resume', ''),
      start: command('telar-orchestrate', 'Change the sign-in page'),
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const auth = 'src/auth.ts', page = 'src/page.ts';
const runState = (units: object[], extra: object) => ({ request: 'Change the sign-in page', plan: { design: 'A change', units },
  completed: [], testArgv: ['git', '--version'], primary: 'openai-codex/a', counterpart: 'claude/opus', ...extra });
const critical = (id: string, file: string, deps: string[] = []) => ({ ...unit(id, file, deps), risk_tier: 'critical' });
// Both units are reviewed and the run stands at the final gate.
const finalCheckpoint = (extra: object = { repaired: [] }) => ({
  run: runState([critical('WU-001', auth), unit('WU-002', page, ['WU-001'])], { phase: 'final', completed: ['WU-001', 'WU-002'], ...extra }),
  baseline: { [auth]: 'old auth\n', [page]: null }, accepted: { [auth]: 'reviewed auth\n', [page]: 'reviewed page\n' },
});
const reviews = (calls: Call[]) => calls.filter(call => call.stage === 'review').map(call => `${call.unit} ${call.lens}`);

test('a repair made in the final stage passes its unit\'s own reviewers, Security included, before the final gate', () =>
  resumable(finalCheckpoint(), async project => {
    project.write({ [auth]: 'repaired auth\n', [page]: 'reviewed page\n' });
    const { calls, last } = await project.resume();
    assert.deepEqual(reviews(calls).sort(), ['WU-001 Code', 'WU-001 Maintainability', 'WU-001 Security']);
    assert.ok(calls.findLastIndex(call => call.stage === 'review') < calls.findIndex(call => call.stage === 'final'));
    // the reviewers see the repair itself: last reviewed text and the text that replaces it
    assert.deepEqual(calls.find(call => call.lens === 'Security')!.changes,
      [{ path: auth, before: 'old auth\n', reviewed: 'reviewed auth\n', after: 'repaired auth\n' }]);
    assert.match(last, /COMMIT-READY/);
    const { run, accepted } = project.checkpoint();
    assert.deepEqual([run.phase, run.repaired, accepted[auth]], ['complete', [], 'repaired auth\n']);
  }));

test('a rejected or interrupted repair review cannot be skipped by resuming again', () =>
  resumable(finalCheckpoint(), async project => {
    project.write({ [auth]: 'repaired auth\n', [page]: 'reviewed page\n' });
    for (const fail of [(call: Call) => call.lens === 'Security', () => { throw new Error('connection lost'); }]) {
      const { calls, last } = await project.resume({ fail });
      assert.match(last, /^Paused/);
      assert.ok(reviews(calls).includes('WU-001 Security'));
      assert.ok(!calls.some(call => call.stage === 'final'));
      const { run, accepted } = project.checkpoint();
      assert.deepEqual([run.phase, run.repaired, accepted[auth]], ['final', ['WU-001'], 'reviewed auth\n']);
    }
    const { calls, last } = await project.resume();
    assert.ok(reviews(calls).includes('WU-001 Security'));
    assert.match(last, /COMMIT-READY/);
  }));

test('a repaired file shared by two units is reviewed for both, and the unit that passed is not reviewed again', () => {
  const checkpoint = finalCheckpoint();
  (checkpoint.run as any).plan.units[1].file_scope = [auth, page];
  return resumable(checkpoint, async project => {
    project.write({ [auth]: 'repaired auth\n', [page]: 'reviewed page\n' });
    const first = await project.resume({ fail: call => call.unit === 'WU-002' && call.lens === 'Security' });
    assert.ok(['WU-001 Security', 'WU-002 Security'].every(entry => reviews(first.calls).includes(entry)));
    assert.match(first.last, /^Paused/);
    assert.deepEqual(project.checkpoint().run.repaired, ['WU-002']);
    const second = await project.resume();
    assert.deepEqual([...new Set(reviews(second.calls).map(entry => entry.split(' ')[0]))], ['WU-002']);
    assert.match(second.last, /COMMIT-READY/);
  });
});

test('an old checkpoint paused in the final stage is reviewed again, because it may hold an unreviewed repair', () =>
  resumable(finalCheckpoint({}), async project => {
    project.write({ [auth]: 'reviewed auth\n', [page]: 'reviewed page\n' });
    const { calls, last } = await project.resume();
    assert.deepEqual([...new Set(reviews(calls).map(entry => entry.split(' ')[0]))], ['WU-001', 'WU-002']);
    assert.ok(reviews(calls).includes('WU-001 Security'));
    assert.match(last, /COMMIT-READY/);
  }));

test('a final stage without repairs starts no extra review', () =>
  resumable(finalCheckpoint(), async project => {
    project.write({ [auth]: 'reviewed auth\n', [page]: 'reviewed page\n' });
    const { calls, last } = await project.resume();
    assert.deepEqual(calls.map(call => call.stage), ['final', 'final']);
    assert.match(last, /COMMIT-READY/);
  }));

test('a repair mark must name finished units of an unfinished run', () => {
  const { run } = finalCheckpoint();
  for (const extra of [{ repaired: ['WU-009'] }, { repaired: ['WU-001', 'WU-001'] }, { repaired: 'WU-001' }, { repaired: ['WU-001'], phase: 'complete' },
    { repaired: ['WU-002'], phase: 'implement', completed: ['WU-001'] }]) {
    assert.throws(() => parseState({ ...run, ...extra }), /repair/i);
  }
  assert.deepEqual(parseState({ ...run, repaired: ['WU-002'] }).repaired, ['WU-002']);
  assert.deepEqual(parseState({ ...run, repaired: ['WU-001'], phase: 'implement', completed: ['WU-001'] }).repaired, ['WU-001']);
});

// v0.19 did not know src/sessions.ts as sensitive: WU-001 passed Code + Maintainability only.
const sessions = 'src/sessions.ts';
const v019 = (extra: object) => ({
  run: runState([unit('WU-001', sessions), unit('WU-002', page, ['WU-001'])], { phase: 'implement', completed: ['WU-001'], ...extra }),
  baseline: { [sessions]: null, [page]: null }, accepted: { [sessions]: 'reviewed sessions\n', [page]: null },
});

test('a finished unit that became critical after an upgrade passes its reviewers again, also when the run pauses in between', () =>
  resumable(v019({}), async project => {
    project.write({ [sessions]: 'reviewed sessions\n' });
    // The raised tier is saved with the plan, so only the mark can tell the next resume.
    const paused = await project.resume({ fail: call => call.unit === 'WU-002' });
    assert.match(paused.last, /^Paused/);
    assert.equal(project.checkpoint().run.plan.units[0].risk_tier, 'critical');
    const { calls, last } = await project.resume();
    assert.deepEqual(reviews(calls).filter(entry => entry.startsWith('WU-001')).sort(), ['WU-001 Code', 'WU-001 Maintainability', 'WU-001 Security']);
    assert.ok(calls.findLastIndex(call => call.unit === 'WU-001') < calls.findIndex(call => call.stage === 'final'));
    assert.match(last, /COMMIT-READY/);
  }));

test('only finished units with a raised tier are marked for another review, and never in a finished run', () => {
  assert.deepEqual(parseState(v019({}).run).repaired, ['WU-001']);
  assert.deepEqual(parseState(v019({ phase: 'review', current: 'WU-002' }).run).repaired, ['WU-001']);
  assert.equal(parseState(v019({ completed: [] }).run).repaired, undefined, 'the unit still gets its full review');
  assert.deepEqual(parseState(v019({ phase: 'final', completed: ['WU-001', 'WU-002'], repaired: ['WU-002'] }).run).repaired, ['WU-002', 'WU-001']);
  const done = parseState(v019({ phase: 'complete', completed: ['WU-001', 'WU-002'] }).run);
  assert.equal(done.repaired, undefined);
  assert.equal(done.phase, 'complete');
});

// Files outside every work unit. `pausedRun` starts a fresh run that stops at the final gate.
const outsider = 'src/session.ts';
const units = [critical('WU-001', auth), unit('WU-002', page, ['WU-001'])];
const pausedRun = async (project: Project) => {
  const { last } = await project.start({ units, fail: call => call.stage === 'final' });
  assert.match(last, /^Paused.*final gate/);
};

test('a sensitive file outside every unit withholds COMMIT-READY; another file is listed', () =>
  resumable(null, async project => {
    await pausedRun(project);
    project.write({ [outsider]: 'unreviewed\n', 'docs/notes.md': 'note\n' });
    const { calls, last } = await project.resume();
    assert.match(last, /^Paused/);
    assert.doesNotMatch(last, /COMMIT-READY/);
    assert.match(last, /src\/session\.ts.*Security review.*\/telar-resume/s);
    assert.ok(!calls.some(call => call.stage === 'final'));
    project.remove(outsider);
    const ready = await project.resume();
    assert.match(ready.last, /COMMIT-READY[^]*docs\/notes\.md/);
    assert.doesNotMatch(ready.last, /\.gitignore|src\/auth\.ts/, 'neither an old change nor a unit file is listed');
  }));

test('a file renamed out of its unit to another sensitive name withholds COMMIT-READY', () =>
  resumable(null, async project => {
    await pausedRun(project);
    project.write({ [outsider]: project.read(auth)! });
    project.remove(auth);
    const { last } = await project.resume();
    assert.doesNotMatch(last, /COMMIT-READY/);
    assert.match(last, /src\/session\.ts/);
  }));

test('files that were already changed before the run neither block it nor are listed, unless they change again', () =>
  resumable(null, async project => {
    project.write({ [outsider]: 'committed\n', 'src/login.ts': 'committed\n' });
    project.git('add', '-A');
    project.git('commit', '-qm', 'start');
    project.write({ [outsider]: 'my own edit\n', 'src/token.ts': 'my own file\n' });
    project.remove('src/login.ts');
    await pausedRun(project);
    project.write({ [outsider]: 'edited during the run\n' });
    assert.match((await project.resume()).last, /^Paused.*src\/session\.ts/);
    project.write({ [outsider]: 'my own edit\n' });
    const { last, confirms } = await project.resume();
    assert.match(last, /COMMIT-READY/);
    assert.doesNotMatch(last, /session|token|login/);
    assert.deepEqual(confirms.map(text => text.split('\n')[0]), ['Resume Pi orchestration?']);
  }));

const commit = (project: Project, files: Record<string, string>) => {
  project.write(files);
  project.git('add', '-A');
  project.git('commit', '-qm', 'change');
};

test('a change that is only staged withholds COMMIT-READY, because the next commit takes it', () =>
  resumable(null, async project => {
    commit(project, { [outsider]: 'committed\n', 'docs/notes.md': 'committed\n' });
    await pausedRun(project);
    project.write({ [outsider]: 'unreviewed\n', 'src/token.ts': 'unreviewed\n', 'docs/notes.md': 'staged\n' });
    project.git('add', outsider, 'src/token.ts', 'docs/notes.md');
    project.write({ [outsider]: 'committed\n', 'docs/notes.md': 'committed\n' });
    project.remove('src/token.ts');
    const { calls, last } = await project.resume();
    assert.match(last, /^Paused/);
    assert.match(last, /src\/session\.ts \(staged\).*src\/token\.ts \(staged\)/);
    assert.match(last, /working file and.* index.*git restore --staged/s, 'undoing the working file alone is not enough');
    assert.ok(!calls.some(call => call.stage === 'final'));
    project.git('restore', '--staged', outsider, 'src/token.ts');
    assert.match((await project.resume()).last, /COMMIT-READY[^]*docs\/notes\.md \(staged\)/);
  }));

test('a file staged for deletion counts as changed, and staging a change from before the run does not', () =>
  resumable(null, async project => {
    commit(project, { [outsider]: 'committed\n', 'src/login.ts': 'committed\n' });
    project.write({ [outsider]: 'my staged edit\n', 'src/login.ts': 'my edit\n' });
    project.git('add', outsider);
    project.write({ [outsider]: 'my later edit\n' });
    await pausedRun(project);
    project.git('rm', '-q', '--cached', 'src/login.ts');
    assert.match((await project.resume()).last, /^Paused.*src\/login\.ts \(staged\)/);
    project.git('add', outsider, 'src/login.ts');
    const { last } = await project.resume();
    assert.match(last, /COMMIT-READY/);
    assert.doesNotMatch(last, /session|login/);
  }));

const outsideReviews = (calls: Call[]) => calls.filter(call => call.stage === 'review' && call.unit === 'outside');
const unreviewedText = 'Security review was not done; answering yes makes the run COMMIT-READY';

test('a sensitive file committed while the run was paused gets a real Security review; a rejection stops every resume', () =>
  resumable(null, async project => {
    commit(project, { [outsider]: 'committed\n', 'src/login.ts': 'committed\n' });
    await pausedRun(project);
    project.remove('src/login.ts');
    commit(project, { [outsider]: 'pulled\n', 'src/token.ts': 'pulled\n' });
    for (const fail of [(call: Call) => call.unit === 'outside' && call.lens === 'Security', () => { throw new Error('connection lost'); }]) {
      const { calls, last, confirms } = await project.resume({ fail });
      assert.match(last, /^Paused/);
      assert.ok(outsideReviews(calls).some(call => call.lens === 'Security'));
      assert.ok(!calls.some(call => call.stage === 'final'));
      assert.ok(!confirms.some(text => text.includes(unreviewedText)), 'a rejected review cannot be answered away');
    }
    const { calls, last, confirms } = await project.resume();
    assert.deepEqual(outsideReviews(calls).find(call => call.lens === 'Security')!.changes, [
      { path: 'src/login.ts', before: 'committed\n', after: null }, { path: outsider, before: 'committed\n', after: 'pulled\n' },
      { path: 'src/token.ts', before: null, after: 'pulled\n' }]);
    assert.ok(confirms.some(text => /^Review/.test(text) && text.includes(outsider) && text.includes('claude/opus')), 'the files were not part of the approved plan');
    assert.match(last, /COMMIT-READY/);
    assert.doesNotMatch(last, /without a Security review/);
  }));

test('a reviewed outside file is not reviewed again, unless it changes again', () =>
  resumable(null, async project => {
    commit(project, { [outsider]: 'committed\n' });
    await pausedRun(project);
    commit(project, { [outsider]: 'pulled\n' });
    const stop = { fail: (call: Call) => call.stage === 'final' };
    assert.equal(outsideReviews((await project.resume(stop)).calls).filter(call => call.lens === 'Security').length, 1);
    assert.equal(outsideReviews((await project.resume(stop)).calls).length, 0);
    commit(project, { [outsider]: 'pulled again\n' });
    assert.equal(outsideReviews((await project.resume()).calls).filter(call => call.lens === 'Security').length, 1);
  }));

test('a checkpoint without a start record has its sensitive files reviewed, on every resume until they pass', () =>
  resumable(finalCheckpoint(), async project => {
    project.write({ [auth]: 'reviewed auth\n', [page]: 'reviewed page\n', [outsider]: 'unknown\n', 'docs/notes.md': 'note\n' });
    const rejected = await project.resume({ fail: call => call.lens === 'Security' });
    assert.match(rejected.last, /^Paused.*src\/session\.ts/s);
    commit(project, { [outsider]: 'corrected\n' }); // committed after the first resume: still seen
    const { calls, last } = await project.resume();
    assert.deepEqual(outsideReviews(calls).find(call => call.lens === 'Security')!.changes, [{ path: outsider, before: null, after: 'corrected\n' }]);
    assert.match(last, /COMMIT-READY[^]*docs\/notes\.md/);
  }));

test('a sensitive file that cannot be reviewed needs an explicit yes and is named at COMMIT-READY', () =>
  resumable(null, async project => {
    const large = 'x'.repeat(30 * 1024), hidden = 'src/credentials.ts', grown = 'src/login.ts';
    commit(project, { [grown]: large });
    await pausedRun(project);
    commit(project, { [outsider]: large, [hidden]: 'PRIVATE\n', [grown]: 'small\n', 'src/token.ts': 'pulled\n' });
    const blocked = [outsider, hidden, grown];
    for (const refusal of [false, undefined, '']) {
      const { calls, last, confirms } = await project.resume({ decline: /without a Security review/, refusal });
      const question = confirms.find(text => text.includes(unreviewedText))!;
      assert.ok(blocked.every(path => question.includes(path) && last.includes(path)), question);
      assert.ok(!question.includes('src/token.ts'), 'this one can be reviewed');
      assert.match(last, /^Paused/);
      assert.ok(!calls.some(call => call.changes?.some(change => blocked.includes(change.path))), 'nothing of them is sent to a model');
    }
    const accepted = await project.resume({ fail: call => call.stage === 'final' });
    assert.ok(accepted.confirms.some(text => text.includes(unreviewedText)));
    const { last, confirms } = await project.resume();
    assert.ok(!confirms.some(text => text.includes(unreviewedText)), 'answered once');
    const listed = /COMMIT-READY[^]*accepted without a Security review[^:]*: (.*)/.exec(last)![1];
    assert.ok(blocked.every(path => listed.includes(path)) && !listed.includes('src/token.ts'), last);
  }));

test('more outside files than one review may hold are reviewed in parts, none is left out', () =>
  resumable(null, async project => {
    commit(project, { 'a.txt': 'x\n' });
    await pausedRun(project);
    const files = [1, 2, 3, 4].map(n => `src/session${n}.sql`);
    commit(project, Object.fromEntries(files.map(path => [path, 'x'.repeat(20 * 1024)])));
    const { calls, last } = await project.resume();
    const parts = outsideReviews(calls).filter(call => call.lens === 'Security').map(call => call.changes!.map(change => change.path));
    assert.ok(parts.every(part => part.length <= 3));
    assert.deepEqual([...new Set(parts.flat())], files);
    assert.match(last, /COMMIT-READY/);
  }));

test('refusing to send the files to the reviewer leads to the explicit question, not to COMMIT-READY', () =>
  resumable(null, async project => {
    commit(project, { 'a.txt': 'x\n' });
    await pausedRun(project);
    commit(project, { [outsider]: 'pulled\n' });
    const { calls, last, confirms } = await project.resume({ decline: /Security review|^Review sensitive/ });
    assert.equal(outsideReviews(calls).length, 0);
    assert.ok(confirms.some(text => text.includes(unreviewedText) && text.includes(outsider)));
    assert.match(last, /^Paused.*src\/session\.ts/);
  }));

test('another version of a unit file in the index stops the run, because the next commit takes it', () =>
  resumable(null, async project => {
    commit(project, { [auth]: 'committed\n' });
    await pausedRun(project);
    const reviewed = { [auth]: project.read(auth)!, [page]: project.read(page)! };
    project.write({ [auth]: 'unreviewed\n', [page]: 'unreviewed\n' });
    project.git('add', auth, page);
    project.write(reviewed);
    const { calls, last } = await project.resume();
    assert.match(last, /^Paused.*index.*src\/auth\.ts.*src\/page\.ts.*git add.*\/telar-resume/s);
    assert.ok(!calls.some(call => call.stage === 'final'));
    project.git('restore', '--staged', auth);
    assert.match((await project.resume()).last, /^Paused.*index.*src\/page\.ts/s);
    project.git('add', page); // exactly the reviewed text
    assert.match((await project.resume()).last, /COMMIT-READY/);
  }));

for (const again of [false, true]) test(`unit files staged before the run, wholly or in part, do not stop it${again ? ', nor does staging while units are still open' : ''}`, () =>
  resumable(null, async project => {
    commit(project, { [auth]: 'committed\n', [page]: 'committed\n' });
    project.write({ [auth]: 'staged before\n', [page]: 'staged before\n' });
    project.git('add', auth, page);
    project.write({ [page]: 'and edited before\n' });
    const open = await project.start({ units, fail: call => call.unit === 'WU-002' && call.stage === 'review' });
    assert.match(open.last, /^Paused.*review gate/);
    if (again) project.git('add', auth); // the reviewed text of a finished unit, while the next one is open
    assert.match((await project.resume()).last, /COMMIT-READY/);
  }));

test('an accepted file that a review rejected is named as rejected, unless it changed since', () =>
  resumable(null, async project => {
    commit(project, { [outsider]: 'committed\n' });
    await pausedRun(project);
    commit(project, { [outsider]: 'rejected\n' });
    const refuse = { decline: /^Review sensitive/, fail: (call: Call) => call.stage === 'final' };
    // A connection error comes first; the rejection still counts.
    await project.resume({ fail: call => { if (call.unit === 'outside' && call.lens === 'Code') throw new Error('connection lost'); return call.unit === 'outside' && call.lens === 'Security'; } });
    const question = (confirms: string[]) => confirms.find(text => /^Accept sensitive/.test(text))!;
    const asked = await project.resume({ decline: /sensitive files/ });
    assert.match(question(asked.confirms), /review rejected[^\n]*src\/session\.ts[^]*COMMIT-READY/i);
    assert.ok(!question(asked.confirms).includes('Security review was not done'), 'it was done');
    commit(project, { [outsider]: 'changed since\n' });
    const changed = await project.resume({ decline: /sensitive files/ });
    assert.ok(question(changed.confirms).includes(unreviewedText));
    assert.doesNotMatch(question(changed.confirms), /rejected/i);
    commit(project, { [outsider]: 'rejected\n' });
    assert.match(question((await project.resume(refuse)).confirms), /review rejected/i);
    const { last } = await project.resume();
    assert.match(last, /COMMIT-READY[^]*although a review rejected them[^:]*: src\/session\.ts/);
    assert.doesNotMatch(last, /without a Security review/);
  }));

test('a review that only failed to finish is not called a rejection', () =>
  resumable(null, async project => {
    commit(project, { [outsider]: 'committed\n' });
    await pausedRun(project);
    commit(project, { [outsider]: 'pulled\n' });
    await project.resume({ fail: () => { throw new Error('connection lost'); } });
    const { confirms, last } = await project.resume({ decline: /^Review sensitive/ });
    assert.ok(confirms.some(text => text.includes(unreviewedText)));
    assert.match(last, /COMMIT-READY[^]*accepted without a Security review/);
    assert.doesNotMatch(last, /rejected/i);
  }));

test('a start record with unsafe values is rejected', () => {
  const { run } = finalCheckpoint();
  for (const origin of [{ head: '--output=x', files: {} }, { head: null }, { head: null, files: { a: 1 } }, 'x',
    { head: null, files: {}, unknown: 'no' }, { head: null, files: {}, unreviewed: 'a' }, { head: null, files: {}, unreviewed: [1] },
    { head: null, files: {}, rejected: ['a'] }, { head: null, files: {}, rejected: { a: 1 } }]) {
    assert.throws(() => parseState({ ...run, origin }), /start record/i);
  }
  assert.doesNotThrow(() => parseState({ ...run, origin: { head: null, files: { a: 'absent' }, unknown: true, unreviewed: ['a'], rejected: { a: 'absent' } } }));
});

// The write journal of one unit with two files; the process died after the first one.
const pendingCheckpoint = (tier: string, files: string[]) => {
  const none = Object.fromEntries(files.map(path => [path, null]));
  return { run: runState([{ ...unit('WU-001', files[0]), file_scope: files, risk_tier: tier }], { phase: 'implement', current: 'WU-001' }),
    baseline: none, accepted: none, pending: { unit: 'WU-001', before: none, after: Object.fromEntries(files.map(path => [path, 'new\n'])) } };
};

test('a half-written unit that became critical after an upgrade asks before it continues', () =>
  resumable(pendingCheckpoint('standard', [auth, page]), async project => {
    project.write({ [auth]: 'new\n' });
    const declined = await project.resume({ decline: /critical WU-001/ });
    assert.equal(project.read(page), null, 'nothing is written without approval');
    assert.match(declined.last, /^Paused.*declined/);
    assert.match(declined.last, /src\/auth\.ts/, 'the file that may already be written is named');
    assert.doesNotMatch(declined.last, /src\/page\.ts/);
    assert.ok(project.checkpoint().pending, 'the journal survives, so the next resume asks again');
    const approved = await project.resume();
    assert.equal(approved.confirms.filter(text => /critical WU-001/.test(text)).length, 1);
    assert.equal(project.read(page), 'new\n');
    assert.ok(reviews(approved.calls).includes('WU-001 Security'));
    assert.match(approved.last, /COMMIT-READY/);
  }));

test('a half-written unit that is not critical continues without another question', () =>
  resumable(pendingCheckpoint('standard', ['src/a.ts', page]), async project => {
    const { confirms, last } = await project.resume();
    assert.deepEqual(confirms.map(text => text.split('\n')[0]), ['Resume Pi orchestration?']);
    assert.match(last, /COMMIT-READY/);
  }));

const replace = /^Replace models/, useKey = /billed by use/;

test('a fresh run uses the Pi model and Claude; a key-based Gemini model gets no request and no question', () =>
  resumable(null, async project => {
    const { calls, confirms, last } = await project.start({ units });
    assert.match(last, /COMMIT-READY/);
    assert.deepEqual([...new Set(calls.map(call => call.model))].sort(), ['claude/opus', 'openai-codex/a']);
    assert.ok(calls.filter(call => call.stage === 'review').every(call => call.model === 'claude/opus'));
    assert.ok(!confirms.some(text => useKey.test(text)));
  }));

test('a key-based model works only after a yes in the same command, also when the role profile names it', () =>
  resumable(null, async project => {
    for (const setup of [{ active: 1 }, { active: 0 }]) {
      project.write({ '.tl-telar/pi-roles.json': JSON.stringify(setup.active ? {} : { architect: 'google/gemini-b' }) });
      const declined = await project.start({ ...setup, units, decline: useKey });
      assert.deepEqual(declined.calls, []);
      assert.ok(declined.confirms.some(text => useKey.test(text) && text.includes('GEMINI_API_KEY')));
      assert.match(declined.last, /nothing was sent/);
    }
    const { calls, last } = await project.start({ units });
    assert.deepEqual(calls.filter(call => call.model === 'google/gemini-b').map(call => call.stage), ['draft']);
    assert.match(last, /COMMIT-READY/);
  }));

const otherReviewer = /as the reviewer instead of claude\/opus/;

test('a profile that names another reviewer than Opus stops with the correction, unless the user confirms it', () =>
  resumable(null, async project => {
    project.write({ '.tl-telar/pi-roles.json': JSON.stringify({ reviewer: 'openai-codex/a' }) });
    const own = await project.start({ units });
    assert.deepEqual([own.calls, own.confirms], [[], []], 'the writer\'s own family is refused without a question');
    assert.match(own.last, /same family as the developer.*claude\/opus.*pi-roles\.json/);
    project.write({ '.tl-telar/pi-roles.json': JSON.stringify({ reviewer: 'google/gemini-b' }) });
    const declined = await project.start({ units, decline: otherReviewer });
    assert.deepEqual(declined.calls, []);
    assert.match(declined.last, /reviewed by Opus.*claude\/opus.*pi-roles\.json/);
    const unpaid = await project.start({ units, decline: useKey });
    assert.deepEqual(unpaid.calls, [], 'the yes to the reviewer is no yes to its cost');
    assert.ok(unpaid.confirms.some(text => otherReviewer.test(text)) && unpaid.confirms.some(text => useKey.test(text)));
    const { calls, notices, last } = await project.start({ units });
    assert.ok(notices.some(text => /google\/gemini-b reviews the code of this run instead of claude\/opus/.test(text)));
    assert.deepEqual([...new Set(calls.filter(call => call.stage === 'review').map(call => call.model))], ['google/gemini-b']);
    assert.match(last, /COMMIT-READY/);
  }));

test('a confirmed reviewer stays after a pause, but a key-based one still needs its yes', () =>
  resumable(null, async project => {
    project.write({ '.tl-telar/pi-roles.json': JSON.stringify({ reviewer: 'google/gemini-b' }) });
    await project.start({ units, fail: call => call.stage === 'final' });
    assert.equal(project.checkpoint().run.acceptedReviewer, 'google/gemini-b');
    assert.deepEqual((await project.resume({ decline: useKey })).calls, []);
    const { calls, confirms, notices, last } = await project.resume();
    assert.ok(!confirms.some(text => replace.test(text) || otherReviewer.test(text)));
    assert.ok(confirms.some(text => useKey.test(text)) && notices.some(text => /instead of claude\/opus/.test(text)));
    assert.deepEqual(calls.map(call => `${call.stage} ${call.model}`).sort(), ['final google/gemini-b', 'final openai-codex/a']);
    assert.match(last, /COMMIT-READY/);
  }));

test('the lock is released when the user starts another session during a run', () =>
  resumable(null, async project => {
    const lock = '.tl-telar/context/orchestration-lock.json';
    let held = false;
    await project.start({ units, newSessionAt: call => { held = project.read(lock) !== null; return call.stage === 'design'; } });
    assert.ok(held, 'the run had the real lock');
    assert.equal(project.read(lock), null);
  }));

test('a paused run with Gemini as reviewer asks, then Opus reviews the finished units again', () =>
  resumable(finalCheckpoint({ repaired: [], counterpart: 'google/gemini-b', architect: 'google/gemini-b', verifier: 'google/gemini-b' }), async project => {
    project.write({ [auth]: 'reviewed auth\n', [page]: 'reviewed page\n' });
    const declined = await project.resume({ decline: replace });
    assert.deepEqual(declined.calls, []);
    assert.equal(project.checkpoint().run.counterpart, 'google/gemini-b');
    const { calls, confirms, last } = await project.resume();
    assert.match(confirms.find(text => replace.test(text))!, /Reviewer: google\/gemini-b → claude\/opus\nVerifier: google\/gemini-b → claude\/opus/);
    assert.ok(reviews(calls).includes('WU-001 Security') && reviews(calls).some(entry => entry.startsWith('WU-002')));
    assert.ok(calls.every(call => call.model !== 'google/gemini-b'));
    assert.match(last, /COMMIT-READY/);
    assert.ok(!(await project.resume()).confirms.length, 'the run is complete');
  }));

test('a paused run with Gemini as implementer continues with the active model, or with the key after two questions', () =>
  resumable(finalCheckpoint({ repaired: [], primary: 'google/gemini-b', counterpart: 'openai-codex/a' }), async project => {
    project.write({ [auth]: 'reviewed auth\n', [page]: 'reviewed page\n' });
    const stay = await project.resume({ active: 1, decline: useKey });
    assert.ok(stay.confirms.some(text => replace.test(text) && !text.includes('Implementer')), 'only the reviewer changes');
    assert.deepEqual(stay.calls, []);
    const { calls, confirms, last } = await project.resume();
    assert.match(confirms.find(text => replace.test(text))!, /Implementer: google\/gemini-b → openai-codex\/a/);
    assert.deepEqual([...new Set(calls.map(call => call.model))].sort(), ['claude/opus', 'openai-codex/a']);
    assert.match(last, /COMMIT-READY/);
  }));

test('when Claude cannot run, the run stops with the reason and nobody takes over', () =>
  resumable(null, async project => {
    const { calls, last } = await project.start({ units, fail: call => { if (call.model === 'claude/opus') throw new Error('no claude.ai subscription'); return false; } });
    assert.match(last, /^Paused.*claude\/opus did not answer.*no claude\.ai subscription/);
    assert.ok(!calls.some(call => ['implement', 'review'].includes(call.stage)));
  }));

test('final review failure never yields complete status', async () => {
  const state: RunState = { request: 'Update files', plan, phase: 'final', completed: ['WU-001', 'WU-002'], testArgv: ['test'], primary: 'openai-codex/a', counterpart: 'google/gemini-b' };
  const noop = async () => {};
  await assert.rejects(advance(state, { persist: noop, design: noop, planReview: noop, approve: noop, implement: noop, validate: noop, review: noop, final: async () => { throw new Error('Final review FAIL'); } }), /Final review FAIL/);
  assert.equal(state.phase, 'final');
});
