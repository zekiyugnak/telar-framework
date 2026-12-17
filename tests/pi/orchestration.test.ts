import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { advance, parsePlan, parseState, renderPlan, resolveWorkflow, unitReviewers, type RunState } from '../../pi/orchestration.ts';
import { registerOrchestration } from '../../pi/orchestrate-command.ts';
import { ExternalModel, modelLabel, resolveRoles } from '../../pi/model-policy.ts';
import type { Checkpoint } from '../../pi/project-state.ts';

const unit = (id: string, file: string, deps: string[] = []) => ({ id, title: id, spec: 'Change this project file', file_scope: [file], deps, data_contracts: ['Text file'], edge_cases: ['Empty input'], test_plan: ['Run test'], risk_tier: 'standard' as const });
const plan = parsePlan({ design: 'A testable change', units: [unit('WU-002', 'b.txt', ['WU-001']), unit('WU-001', 'a.txt')] });

const codex = { provider: 'openai-codex', id: 'gpt-5.6-sol', api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api' };
const gemini = { provider: 'google', id: 'gemini-2.5-flash' };
const carbon = new ExternalModel('gemini', 'carbon'), neon = new ExternalModel('gemini', 'neon');
const codexLabel = modelLabel(codex), agyLabel = modelLabel(carbon);

test('Pi roles default to authorized agy for review and allow exact same-policy alternatives', () => {
  const allowed = [codex, carbon, neon];
  assert.deepEqual(resolveRoles(codex, allowed), { architect: codex, developer: codex, reviewer: carbon, verifier: carbon });
  assert.deepEqual(resolveRoles(codex, allowed, { architect: 'gemini/neon', reviewer: 'gemini/carbon', verifier: 'gemini/neon' }),
    { architect: neon, developer: codex, reviewer: carbon, verifier: neon });
  assert.deepEqual(resolveRoles(codex, [codex, neon], { reviewer: 'gemini/neon' }),
    { architect: codex, developer: codex, reviewer: neon, verifier: neon });
  assert.throws(() => resolveRoles(codex, allowed, { reviewer: codexLabel }), /same family as the developer.*gemini\/carbon/);
  for (const overrides of [{ developer: 'claude/opus' }, { reviewer: 'google/gemini-2.5-flash' }, { reviewer: 'gemini/hydrogen' }]) {
    assert.throws(() => resolveRoles(codex, allowed, overrides), /not available; no fallback/);
  }
  for (const overrides of [{ developer: 'gemini/neon' }, { verifier: codexLabel }, { manager: codexLabel }]) {
    assert.throws(() => resolveRoles(codex, allowed, overrides));
  }
  assert.throws(() => resolveRoles(codex, [codex, { provider: 'gemini', id: 'carbon' }]), /no independent review/);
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
    assert.ok(unitReviewers(planned.units[0], agyLabel).some(r => r.role === 'Security'));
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
    phase: 'implement', completed: [], testArgv: ['test'], primary: codexLabel, counterpart: agyLabel };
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
  const state: RunState = { request: 'Update A then B', plan, phase: 'design', completed: [], testArgv: ['test'], primary: codexLabel, counterpart: agyLabel };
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
// /telar-resume against Git and the on-disk checkpoint. The Pi host injects the result of an
// approved agy subprocess; real adapter denial for unproven routes is tested in light-flow.test.ts.
const home = mkdtempSync(join(tmpdir(), 'telar-pi-orchestration-home-'));
after(() => rmSync(home, { recursive: true, force: true }));
process.env.HOME = home;
mkdirSync(join(home, '.telar'));
writeFileSync(join(home, '.telar/models.json'), JSON.stringify({ providers: { gemini: { enabled: true } } }));
const checkpointPath = '.tl-telar/context/pi-orchestration.json';
const projectModels = '.tl-telar/models.json';
const roleFile = '.tl-telar/pi-roles.json';
type Call = { model: string; stage: string; lens: string; unit?: string; changes?: { path: string; before: string | null; after: string | null; reviewed?: string | null }[] };
// newSessionAt: the user starts another session (/new) during this call. Pi then refuses everything from the old one.
type Options = { fail?: (call: Call) => boolean; decline?: RegExp; refusal?: unknown; units?: object[]; active?: object; oauth?: boolean; repairWriter?: string; newSessionAt?: (call: Call) => boolean };
type Project = {
  write(files: Record<string, string>): void; read(path: string): string | null; checkpoint(): Checkpoint;
  remove(path: string): void; git(...argv: string[]): void;
  resume(options?: Options): Promise<{ calls: Call[]; confirms: string[]; notices: string[]; last: string }>;
  start(options: Options): Promise<{ calls: Call[]; confirms: string[]; notices: string[]; last: string }>;
};

async function resumable(saved: Checkpoint | null, fn: (project: Project) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'telar-pi-resume-')));
  const stateFile = join(root, checkpointPath);
  const models = [codex, gemini];
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  };
  try {
    execFileSync('git', ['init', '-q', root]);
    write({ '.gitignore': '.tl-telar/\n', [projectModels]: '{"allow":{"gemini":["read"]}}' });
    if (saved) write({ [checkpointPath]: JSON.stringify(saved) });
    const command = (name: string, args: string) => async ({ fail = () => false, decline = /^$/, refusal = false, units = [], active = codex, oauth = true, repairWriter = 'human/manual', newSessionAt }: Options = {}) => {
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
        const askAgy = (file: string) => {
          const { family, prompt } = JSON.parse(readFileSync(file, 'utf8'));
          const [system, data] = prompt.split('\n\n## Input (JSON)\n\n');
          try { return { status: 'ok', answer: answer(`gemini/${family}`, system, data) }; }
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
            if (command === 'node' && argv[0] === '-e' && argv[1] === "require('node:fs').accessSync('src/page.ts')") {
              const running = spawnSync(command, argv, { cwd: root, encoding: 'utf8' });
              return { code: running.status, stdout: running.stdout, stderr: running.stderr };
            }
            if (command === 'node') {
              assert.match(argv[0], /pi\/external-runner\.js$/);
              return { code: 0, stdout: JSON.stringify(askAgy(argv[1])), stderr: '' };
            }
            assert.ok(command === 'git' || command === 'env', 'a test must not start anything else'); // env: the real lock script
            const result = spawnSync(command, argv, { cwd: root, encoding: 'utf8' });
            return { code: result.status, stdout: result.stdout, stderr: result.stderr };
        };
        await commands.get(name)!(args, {
          cwd: root, hasUI: true, isIdle: () => true, model: active, scopedModels: [],
          modelRegistry: {
            getAvailable: () => models,
            isUsingOAuth: (model: { provider: string }) => oauth && model.provider === 'openai-codex',
            getProviderAuthStatus: (provider: string) => provider === 'openai-codex' && oauth ? { configured: true, source: 'stored' } : { configured: true, source: 'environment', label: 'GEMINI_API_KEY' },
            complete: async (model: { provider: string; id: string }, context: { systemPrompt: string; messages: { content: string }[] }) =>
              ({ stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(answer(`${model.provider}/${model.id}`, context.systemPrompt, context.messages[0].content)) }] }),
          },
          ui: {
            notify: (message: string) => { assertActive(); notices.push(message); },
            confirm: async (title: string, detail: string) => { confirms.push(`${title}\n${detail}`); return decline.test(title) ? refusal : true; },
            select: async (title: string, options: string[]) => { confirms.push(title); return decline.test(title) ? options[0] : title.startsWith('Record repair authorship') ? repairWriter : 'Yes'; },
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
const runState = (units: RunState['plan']['units'], extra: Partial<RunState>): RunState => ({ request: 'Change the sign-in page', plan: { design: 'A change', units },
  phase: 'implement', completed: [], testArgv: ['git', '--version'], primary: codexLabel, counterpart: agyLabel, ...extra });
const critical = (id: string, file: string, deps: string[] = []) => ({ ...unit(id, file, deps), risk_tier: 'critical' as const });

function withProvenance(saved: Omit<Checkpoint, 'version'>): Checkpoint {
  const { run, pending } = saved;
  const roles = { supervisor: codexLabel, architect: codexLabel, developer: codexLabel, reviewer: agyLabel, verifier: agyLabel, planCritic: agyLabel };
  const policy = resolveWorkflow(parsePlan(run.plan), {}, roles, run.testArgv, run.verification?.contractId);
  const writers = Object.fromEntries([...run.completed, ...(pending ? [pending.unit] : [])].map(id => [id, [codexLabel]]));
  return { ...saved, version: 2, run: { ...run, policy, writers }, ...(pending && { pending: { ...pending, writer: codexLabel } }) };
}

// Both units are reviewed and the run stands at the final gate.
const finalCheckpoint = (extra: Partial<RunState> = { repaired: [] }) => withProvenance({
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
  checkpoint.run.plan.units[1].file_scope = [auth, page];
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

test('a checkpoint with known writers but no repair record reruns unit reviews', () =>
  resumable(finalCheckpoint({}), async project => {
    project.write({ [auth]: 'reviewed auth\n', [page]: 'reviewed page\n' });
    const { calls, last } = await project.resume();
    assert.deepEqual([...new Set(reviews(calls).map(entry => entry.split(' ')[0]))], ['WU-001', 'WU-002']);
    assert.ok(reviews(calls).includes('WU-001 Security'));
    assert.match(last, /COMMIT-READY/);
  }));

test('a final repair by the reviewer or with unknown authorship cannot pass independent review', () =>
  resumable(finalCheckpoint(), async project => {
    project.write({ [auth]: 'auth from reviewer\n', [page]: 'reviewed page\n' });
    for (const repairWriter of [agyLabel, 'Stop']) {
      const result = await project.resume({ repairWriter });
      assert.match(result.last, /authorship|independent/);
      assert.deepEqual(result.calls, []);
      assert.equal(project.checkpoint().accepted[auth], 'reviewed auth\n');
    }
  }));

test('resume proves the current proposal content still belongs to its recorded writer', () =>
  resumable(null, async project => {
    const started = await project.start({ units: [unit('WU-001', page)], fail: call => call.stage === 'review' });
    assert.match(started.last, /^Paused.*review/);
    assert.equal(project.checkpoint().run.phase, 'review');
    assert.equal(project.read(page), 'WU-001\n');
    project.write({ [page]: 'reviewer wrote this edit\n' });
    const denied = await project.resume({ repairWriter: agyLabel });
    assert.match(denied.last, /independent/);
    assert.deepEqual(denied.calls, []);
    assert.equal(project.read(page), 'reviewer wrote this edit\n');
    project.write({ [page]: 'human rewrote it\n' });
    const resumed = await project.resume();
    assert.match(resumed.last, /COMMIT-READY/);
    assert.deepEqual(project.checkpoint().run.writers?.['WU-001'], [codexLabel, 'human/manual']);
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
const priorSensitiveTier = (extra: Partial<RunState>) => withProvenance({
  run: runState([unit('WU-001', sessions), unit('WU-002', page, ['WU-001'])], { phase: 'implement', completed: ['WU-001'], ...extra }),
  baseline: { [sessions]: null, [page]: null }, accepted: { [sessions]: 'reviewed sessions\n', [page]: null },
});

test('a finished unit that became critical after an upgrade passes its reviewers again, also when the run pauses in between', () =>
  resumable(priorSensitiveTier({}), async project => {
    project.write({ [sessions]: 'reviewed sessions\n' });
    // The raised tier is saved with the plan, so only the mark can tell the next resume.
    const paused = await project.resume({ fail: call => call.unit === 'WU-001' && call.lens === 'Security' });
    assert.match(paused.last, /^Paused/);
    assert.equal(project.checkpoint().run.plan.units[0].risk_tier, 'critical');
    assert.deepEqual(project.checkpoint().run.repaired, ['WU-001']);
    assert.ok(!paused.calls.some(call => call.unit === 'WU-002'), 'the dependent unit waits for the raised gate');
    const { calls, last } = await project.resume();
    assert.deepEqual(reviews(calls).filter(entry => entry.startsWith('WU-001')).sort(), ['WU-001 Code', 'WU-001 Maintainability', 'WU-001 Security']);
    assert.ok(calls.findLastIndex(call => call.unit === 'WU-001') < calls.findIndex(call => call.stage === 'final'));
    assert.match(last, /COMMIT-READY/);
  }));

test('only finished units with a raised tier are marked for another review, and never in a finished run', () => {
  assert.deepEqual(parseState(priorSensitiveTier({}).run).repaired, ['WU-001']);
  assert.deepEqual(parseState(priorSensitiveTier({ phase: 'review', current: 'WU-002' }).run).repaired, ['WU-001']);
  assert.equal(parseState(priorSensitiveTier({ completed: [] }).run).repaired, undefined, 'the unit still gets its full review');
  assert.deepEqual(parseState(priorSensitiveTier({ phase: 'final', completed: ['WU-001', 'WU-002'], repaired: ['WU-002'] }).run).repaired, ['WU-002', 'WU-001']);
  const done = parseState(priorSensitiveTier({ phase: 'complete', completed: ['WU-001', 'WU-002'] }).run);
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
    assert.ok(confirms.some(text => /^Review/.test(text) && text.includes(outsider) && text.includes(agyLabel)), 'the files were not part of the approved plan');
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
const pendingCheckpoint = (files: string[]) => {
  const none = Object.fromEntries(files.map(path => [path, null]));
  return withProvenance({ run: runState([{ ...unit('WU-001', files[0]), file_scope: files }], { phase: 'implement', current: 'WU-001' }),
    baseline: none, accepted: none, pending: { unit: 'WU-001', before: none, after: Object.fromEntries(files.map(path => [path, 'new\n'])) } });
};

function legacyCheckpoint({ run, baseline, accepted, pending }: Checkpoint): Checkpoint {
  const { policy: _policy, writers: _writers, ...legacyRun } = run;
  const legacy = { version: 1 as const, run: legacyRun, baseline, accepted };
  return pending ? { ...legacy, pending: { unit: pending.unit, before: pending.before, after: pending.after } } : legacy;
}

test('a legacy final checkpoint with unknown authorship pauses without touching files, journal or verification history', () => {
  const candidate = `sha256:${'a'.repeat(64)}`;
  return resumable(legacyCheckpoint(finalCheckpoint({ counterpart: 'claude/opus', verification: { contractId: candidate, attempts: [{ candidate, status: 'PASS' }] } })), async project => {
    project.write({ [auth]: 'local repair\n', [page]: 'reviewed page\n' });
    const before = project.read(checkpointPath);
    const { calls, last } = await project.resume();
    assert.match(last, /^Paused.*Legacy checkpoint.*writer provenance/i);
    assert.doesNotMatch(last, /COMMIT-READY/);
    assert.deepEqual([calls, project.read(checkpointPath), project.read(auth), project.read(page)], [[], before, 'local repair\n', 'reviewed page\n']);
  });
});

test('a legacy interrupted write with unknown authorship stays journaled and is never replayed', () =>
  resumable(legacyCheckpoint(pendingCheckpoint([auth, page])), async project => {
    project.write({ [auth]: 'new\n' });
    const before = project.read(checkpointPath);
    const { calls, last } = await project.resume();
    assert.match(last, /^Paused.*Legacy checkpoint.*writer provenance/i);
    assert.deepEqual([calls, project.read(checkpointPath), project.read(auth), project.read(page)], [[], before, 'new\n', null]);
  }));

test('a half-written unit that became critical after an upgrade asks before it continues', () =>
  resumable(pendingCheckpoint([auth, page]), async project => {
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
  resumable(pendingCheckpoint(['src/a.ts', page]), async project => {
    const { confirms, last } = await project.resume();
    assert.deepEqual(confirms.map(text => text.split('\n')[0]), ['Resume Pi orchestration?']);
    assert.match(last, /COMMIT-READY/);
  }));

test('resume replays an approved interrupted write before validation of a changed workflow', () => {
  const run = runState([unit('WU-001', 'src/first.ts'), unit('WU-002', page, ['WU-001'])], { phase: 'implement', current: 'WU-002', completed: ['WU-001'],
    testArgv: ['node', '-e', "require('node:fs').accessSync('src/page.ts')"] });
  return resumable(withProvenance({ run, baseline: { 'src/first.ts': null, [page]: null }, accepted: { 'src/first.ts': 'prior\n', [page]: null },
    pending: { unit: 'WU-002', before: { [page]: null }, after: { [page]: 'replayed\n' } } }), async project => {
    project.write({ 'src/first.ts': 'prior\n' });
    const resumed = await project.resume({ active: { ...codex, id: 'gpt-6.3-astra' } });
    assert.match(resumed.last, /COMMIT-READY/);
    assert.equal(project.read(page), 'replayed\n');
    assert.ok(reviews(resumed.calls).includes('WU-001 Code'));
  });
});

test('a replacement validation contract has a separate approval showing the file and new ID', () =>
  resumable(finalCheckpoint({ verification: { contractId: `sha256:${'a'.repeat(64)}`, attempts: [] } }), async project => {
    project.write({ [auth]: 'reviewed auth\n', [page]: 'reviewed page\n', '.tl-telar/verification.json': JSON.stringify({ criteria: [
      { id: 'changed', requirementId: 'a', method: 'command', environment: 'fixture', runnerId: 'node-test', expected: 'test', files: ['test/example.test.js'] },
    ] }) });
    const { calls, confirms } = await project.resume({ decline: /^Approve changed verification contract/ });
    assert.match(confirms.find(text => text.startsWith('Approve changed verification contract')) ?? '', /\.tl-telar\/verification\.json[^]*sha256:[a-f0-9]{64}/);
    assert.deepEqual(calls, []);
    assert.equal(project.checkpoint().run.verification?.contractId, `sha256:${'a'.repeat(64)}`);
  }));

test('a fresh run uses OAuth Codex and authorized agy, never native Gemini or Claude', () =>
  resumable(null, async project => {
    const { calls, confirms, last } = await project.start({ units });
    assert.match(last, /COMMIT-READY/);
    assert.deepEqual([...new Set(calls.map(call => call.model))].sort(), [agyLabel, codexLabel]);
    assert.ok(calls.filter(call => call.stage === 'review').every(call => call.model === agyLabel));
    assert.ok(!confirms.some(text => /billed by use/.test(text)));
    const { version, run } = project.checkpoint();
    assert.equal(version, 2);
    assert.deepEqual(run.writers, { 'WU-001': [codexLabel], 'WU-002': [codexLabel] });
    assert.equal(run.policy?.roles.supervisor, codexLabel);
  }));

test('Orchestrate refuses ineligible active models and explicit role overrides before evidence is sent', () =>
  resumable(null, async project => {
    for (const opts of [{ active: gemini }, { active: { provider: 'anthropic', id: 'claude-opus' } }, { active: { ...codex, baseUrl: 'https://litellm.invalid' } }, { oauth: false }]) {
      const { calls, confirms, last } = await project.start({ ...opts, units });
      assert.deepEqual([calls, confirms], [[], []]);
      assert.match(last, /native ChatGPT Codex endpoint|requires ChatGPT OAuth/);
    }
    for (const roles of [{ architect: modelLabel(gemini) }, { reviewer: 'claude/opus' }, { developer: 'litellm/gpt-5.6-sol' }]) {
      project.write({ [roleFile]: JSON.stringify(roles) });
      const { calls, confirms, last } = await project.start({ units });
      assert.deepEqual([calls, confirms], [[], []]);
      assert.match(last, /not available; no fallback/);
    }
    project.remove(roleFile);
    project.write({ [projectModels]: '{"allow":{"gemini":["write"]}}' });
    const { calls, confirms, last } = await project.start({ units });
    assert.deepEqual([calls, confirms], [[], []]);
    assert.match(last, /no independent review is possible/);
    assert.equal(project.read(checkpointPath), null);
  }));

const otherReviewer = /as the reviewer instead of gemini\/carbon/;

test('an authorized non-default agy reviewer needs explicit consent and is preserved on unchanged resume', () =>
  resumable(null, async project => {
    project.write({ [roleFile]: JSON.stringify({ reviewer: codexLabel }) });
    const own = await project.start({ units });
    assert.deepEqual([own.calls, own.confirms], [[], []]);
    assert.match(own.last, /same family as the developer.*pi-roles\.json.*gemini\/carbon/);
    const neonLabel = modelLabel(neon);
    project.write({ [roleFile]: JSON.stringify({ reviewer: neonLabel }) });
    const declined = await project.start({ units, decline: otherReviewer });
    assert.deepEqual(declined.calls, []);
    assert.match(declined.last, /gemini\/neon was not confirmed.*nothing was sent/);
    const { calls, notices, last } = await project.start({ units, fail: call => call.stage === 'final' });
    assert.match(last, /^Paused.*final gate/);
    assert.ok(notices.some(text => /gemini\/neon reviews this run instead of gemini\/carbon/.test(text)));
    assert.deepEqual([...new Set(calls.filter(call => call.stage === 'review').map(call => call.model))], [neonLabel]);
    assert.equal(project.checkpoint().run.acceptedReviewer, neonLabel);
    const resumed = await project.resume();
    assert.deepEqual(resumed.confirms.map(text => text.split('\n')[0]), ['Resume Pi orchestration?']);
    assert.deepEqual(resumed.calls.map(call => `${call.stage} ${call.model}`).sort(), [`final ${neonLabel}`, `final ${codexLabel}`]);
    assert.match(resumed.last, /COMMIT-READY/);
  }));

test('the lock is released when the user starts another session during a run', () =>
  resumable(null, async project => {
    const lock = '.tl-telar/context/orchestration-lock.json';
    let held = false;
    await project.start({ units, newSessionAt: call => { held = project.read(lock) !== null; return call.stage === 'design'; } });
    assert.ok(held, 'the run had the real lock');
    assert.equal(project.read(lock), null);
  }));

test('a changed reviewer and verifier need new policy approval and invalidate previous unit reviews', () =>
  resumable(finalCheckpoint(), async project => {
    project.write({ [auth]: 'reviewed auth\n', [page]: 'reviewed page\n', [roleFile]: JSON.stringify({ reviewer: modelLabel(neon) }) });
    const before = project.read(checkpointPath);
    const declined = await project.resume({ decline: /^Approve changed Pi workflow/ });
    assert.deepEqual(declined.calls, []);
    assert.equal(project.read(checkpointPath), before);
    const { calls, confirms, last } = await project.resume();
    const approval = confirms.find(text => /^Approve changed Pi workflow/.test(text))!;
    assert.match(approval, /Previous roles: .*"reviewer":"gemini\/carbon".*"verifier":"gemini\/carbon"/);
    assert.match(approval, /New roles: .*"reviewer":"gemini\/neon".*"verifier":"gemini\/neon"/);
    assert.ok(reviews(calls).includes('WU-001 Security') && reviews(calls).some(entry => entry.startsWith('WU-002')));
    assert.ok(calls.filter(call => call.stage === 'review').every(call => call.model === modelLabel(neon)));
    assert.match(last, /COMMIT-READY/);
    assert.equal(project.checkpoint().run.policy?.roles.reviewer, modelLabel(neon));
    assert.ok(!(await project.resume()).confirms.length, 'the run is complete');
  }));

test('Orchestrate stops when its authorized agy reviewer cannot prove the route', () =>
  resumable(null, async project => {
    const { calls, last } = await project.start({ units, fail: call => { if (call.model === agyLabel) throw new Error('the active agy route is unproven'); return false; } });
    assert.match(last, /^Paused.*gemini\/carbon did not answer.*the active agy route is unproven/);
    assert.ok(!calls.some(call => ['implement', 'review', 'final'].includes(call.stage)));
    assert.equal(project.read(auth), null);
  }));

test('final review failure never yields complete status', async () => {
  const state: RunState = { request: 'Update files', plan, phase: 'final', completed: ['WU-001', 'WU-002'], testArgv: ['test'], primary: codexLabel, counterpart: agyLabel };
  const noop = async () => {};
  await assert.rejects(advance(state, { persist: noop, design: noop, planReview: noop, approve: noop, implement: noop, validate: noop, review: noop, final: async () => { throw new Error('Final review FAIL'); } }), /Final review FAIL/);
  assert.equal(state.phase, 'final');
});
