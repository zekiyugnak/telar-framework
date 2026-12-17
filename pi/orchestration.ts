import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { computeReadiness, computePlanWarnings } = require('../scripts/tl-telar-wu-scheduler.js');
const { classify, resolveRoster } = require('../scripts/tl-telar-reviewer-roster.js');
const { planRecipe } = require('../scripts/tl-telar-workflow-recipes.js');
export type Unit = {
  id: string; title: string; spec: string; file_scope: string[]; deps: string[];
  data_contracts: string[]; edge_cases: string[]; test_plan: string[]; risk_tier: 'trivial' | 'standard' | 'critical';
  recipe?: string; difficulty?: 'easy' | 'normal' | 'hard';
};
export type Plan = { design: string; units: Unit[] };
// What the checkout looked like when the run started: its commit and the state of every file that
// already differed from it. Tells a change made during the run from one that was there before.
// `unknown`: the checkpoint of an earlier version had no such record, so nothing is known about
// the files until the final stage has settled them. `unreviewed`: sensitive files the user
// accepted without a passed Security review; they are named at COMMIT-READY. `rejected`: the
// versions of such files that a review rejected, separated by spaces.
export type Origin = { head: string | null; files: Record<string, string>; unknown?: true; unreviewed?: string[]; rejected?: Record<string, string> };
export type RunState = {
  request: string; plan: Plan; phase: 'design' | 'plan' | 'approve' | 'implement' | 'validate' | 'review' | 'final' | 'complete';
  completed: string[]; current?: string; testArgv: string[]; primary: string; counterpart: string;
  architect?: string; verifier?: string;
  policy?: EffectiveWorkflow;
  writers?: Record<string, string[]>;
  acceptedReviewer?: string; // a non-default counterpart that the user confirmed for this run
  riskRaised?: string[]; // transient: tiers raised to critical when the plan was parsed (shown once, not persisted)
  repaired?: string[]; // finished units the final stage must review again (files changed or tier raised since); cleared only by a passing review
  origin?: Origin;
  verification?: { contractId: string; pendingCandidate?: string; attempts: { candidate: string; status: 'PASS' | 'FAIL' | 'BLOCKED'; attemptId?: string }[] };
};
export const maxFileBytes = 24 * 1024;

export type WorkflowRoles = { supervisor: string; architect: string; developer: string; reviewer: string; verifier: string; planCritic?: string; efforts?: Record<string, string> };
export type EffectiveWorkflow = {
  digest: string; roles: WorkflowRoles; validation: string[]; verification: string | null;
  units: { id: string; recipe: string; difficulty: string; beforeWrite: string[]; afterValidation: string[] }[];
};

export function resolveWorkflow(plan: Plan, custom: unknown, roles: WorkflowRoles, validation: string[], verification: string | null = null): EffectiveWorkflow {
  const units = plan.units.map(unit => {
    const recipe = unit.recipe ?? 'feature';
    return { id: unit.id, recipe, difficulty: unit.difficulty ?? 'normal', ...planRecipe(recipe, { mode: 'orchestrate', custom }) };
  });
  const { supervisor, architect, developer, reviewer, verifier, planCritic, efforts } = roles;
  const data = { roles: { supervisor, architect, developer, reviewer, verifier, ...(planCritic && { planCritic }), ...(efforts && { efforts: Object.fromEntries(Object.entries(efforts).sort(([a], [b]) => a.localeCompare(b))) }) }, validation: [...validation], verification, units };
  return { digest: `sha256:${createHash('sha256').update(JSON.stringify(data)).digest('hex')}`, ...data };
}

function writerFamily(label: string): string | undefined {
  if (label === 'human/manual') return 'human';
  const [provider, name] = label.split('/');
  if (!name) return;
  if (provider === 'openai-codex' && name.startsWith('gpt-')) return 'codex';
  if (provider === 'gemini' || ((provider === 'google' || provider === 'google-vertex') && name.startsWith('gemini-'))) return 'gemini';
  if (provider === 'claude' || provider === 'anthropic') return 'claude';
}

export function independentOfWriters(reviewer: string, writers: readonly string[]): boolean {
  const family = writerFamily(reviewer);
  return !!family && family !== 'human' && writers.length > 0 && writers.every(label => {
    const wrote = writerFamily(label);
    return wrote && wrote !== family;
  });
}

export function unitReviewers(unit: Unit, model: string): { role: string; rubric: string }[] {
  return resolveRoster(unit.file_scope, 'web', { riskTier: unit.risk_tier, reviewerModel: model }).reviewers;
}

export function sensitivePath(path: string): boolean { return classify([path], 'web').hasSensitive; }

export function scopedPath(path: string): boolean {
  return path.length <= 240 && path.split('/').every(part => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)
    && !['node_modules', 'vendor'].includes(part)) && !/(?:^|[/.])(?:secrets?|credentials?|id_rsa|id_ed25519)(?:[./_-]|$)/i.test(path)
    && !/\.(?:pem|p12|pfx|key|jks|keystore)$/i.test(path);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function line(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 1000 && !/[\r\n\x00-\x1f]/.test(value);
}
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.length <= 12 && value.every(line); }
function schedulerUnits(plan: Plan) { return plan.units.map(u => ({ id: u.id, deps: u.deps, fileScope: u.file_scope })); }

// `raised` (optional) collects one visible line per unit whose tier was raised to critical
// because its file_scope holds a sensitive path. Tiers are only ever raised, never lowered.
export function parsePlan(value: unknown, raised?: string[]): Plan {
  if (!record(value) || !line(value.design) || !Array.isArray(value.units) || value.units.length < 1 || value.units.length > 8) {
    throw new Error('The draft must contain a design and 1–8 work units.');
  }
  const units = value.units.map((u: unknown): Unit => {
    if (!record(u) || typeof u.id !== 'string' || !/^WU-\d{3}$/.test(u.id) || !line(u.title) || !line(u.spec)
      || !strings(u.file_scope) || !u.file_scope.length || !u.file_scope.every(scopedPath) || new Set(u.file_scope).size !== u.file_scope.length
      || !strings(u.deps) || !strings(u.data_contracts) || !u.data_contracts.length || !strings(u.edge_cases) || !u.edge_cases.length
      || !strings(u.test_plan) || !u.test_plan.length || (u.risk_tier !== 'trivial' && u.risk_tier !== 'standard' && u.risk_tier !== 'critical')
      || (u.recipe !== undefined && (typeof u.recipe !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(u.recipe)))
      || (u.difficulty !== undefined && u.difficulty !== 'easy' && u.difficulty !== 'normal' && u.difficulty !== 'hard')) {
      throw new Error('Invalid work unit: require exact safe paths, contracts, edge cases, tests, and a risk tier.');
    }
    let risk_tier: Unit['risk_tier'] = u.risk_tier;
    if (risk_tier !== 'critical' && classify(u.file_scope, 'web').hasSensitive) {
      raised?.push(`${u.id}: risk_tier ${risk_tier} → critical (sensitive path in file_scope)`);
      risk_tier = 'critical';
    }
    return { id: u.id, title: u.title, spec: u.spec, file_scope: u.file_scope, deps: u.deps,
      data_contracts: u.data_contracts, edge_cases: u.edge_cases, test_plan: u.test_plan, risk_tier,
      ...(typeof u.recipe === 'string' ? { recipe: u.recipe } : {}), ...(u.difficulty ? { difficulty: u.difficulty as Unit['difficulty'] } : {}) };
  });
  const ids = new Set(units.map(u => u.id));
  if (ids.size !== units.length || units.some(u => u.deps.some(dep => !ids.has(dep)) || new Set(u.deps).size !== u.deps.length)) {
    throw new Error('Duplicate work-unit IDs/dependencies or unknown dependency.');
  }
  const files = [...new Set(units.flatMap(u => u.file_scope))];
  if (files.length > 16 || files.some(f => files.some(other => other.startsWith(`${f}/`)))) throw new Error('Work-unit file scopes conflict or exceed 16 files.');
  const plan = { design: value.design, units };
  const wus = schedulerUnits(plan);
  const warnings = computePlanWarnings(wus);
  if (warnings.length) throw new Error(warnings.join('\n'));
  computeReadiness({ wus, statusOf: () => 'PENDING', maxParallel: 1 });
  return plan;
}

export function renderPlan(state: RunState): string {
  const list = (key: string, values: string[]) => `- **${key}:**\n${values.map(v => `  - ${v}`).join('\n')}`;
  return ['# Active Plan', '<!-- owner: pi -->', `<!-- status: ${state.phase === 'complete' ? 'completed' : 'in-progress'} -->`, '', '## User request',
    state.request.split('\n').map(line => `> ${line}`).join('\n'), '', '## Design', state.plan.design, '', '## Work Units',
    ...state.plan.units.flatMap(u => [`### ${u.id}: ${u.title}`, `- **spec:** ${u.spec}`, `- **risk_tier:** ${u.risk_tier}`,
      ...(u.recipe ? [`- Task recipe: ${u.recipe} (${u.difficulty ?? 'normal'})`] : []),
      list('file_scope', u.file_scope), `- **deps:** [${u.deps.join(', ')}]`, list('data_contracts', u.data_contracts),
      list('edge_cases', u.edge_cases), list('test_plan', u.test_plan), '']), ''].join('\n');
}

export function parseState(value: unknown): RunState {
  if (!record(value) || typeof value.request !== 'string' || !value.request.trim() || value.request.length > 8192
    || !strings(value.testArgv) || !value.testArgv.length || !strings(value.completed)
    || !line(value.primary) || !line(value.counterpart) || (value.architect !== undefined && !line(value.architect))
    || (value.verifier !== undefined && !line(value.verifier)) || (value.acceptedReviewer !== undefined && !line(value.acceptedReviewer)) || !['design', 'plan', 'approve', 'implement', 'validate', 'review', 'final', 'complete'].includes(String(value.phase))) {
    throw new Error('Invalid Pi orchestration checkpoint.');
  }
  const raised: string[] = [];
  const state = { ...value, plan: parsePlan(value.plan, raised) } as RunState;
  if (raised.length) state.riskRaised = raised; else delete state.riskRaised;
  if (state.verification !== undefined && (!state.verification || !/^sha256:[a-f0-9]{64}$/.test(state.verification.contractId)
    || (state.verification.pendingCandidate !== undefined && (typeof state.verification.pendingCandidate !== 'string'
      || !/^sha256:[a-f0-9]{64}$/.test(state.verification.pendingCandidate)))
    || !Array.isArray(state.verification.attempts) || state.verification.attempts.length > 32 || state.verification.attempts.some(a =>
      !a || !/^sha256:[a-f0-9]{64}$/.test(a.candidate) || !['PASS', 'FAIL', 'BLOCKED'].includes(a.status)))) {
    throw new Error('Invalid workflow verification checkpoint.');
  }
  const byId = new Map(state.plan.units.map(u => [u.id, u]));
  if (state.writers !== undefined && (!record(state.writers) || Object.entries(state.writers).some(([id, writers]) =>
    !byId.has(id) || !strings(writers) || !writers.length || !writers.every(writerFamily)))) throw new Error('Invalid writer provenance in the checkpoint.');
  if (state.policy !== undefined && (!record(state.policy) || !/^sha256:[a-f0-9]{64}$/.test(state.policy.digest)
    || !record(state.policy.roles) || !['supervisor', 'architect', 'developer', 'reviewer', 'verifier'].every(key => line((state.policy!.roles as Record<string, unknown>)[key]))
    || !strings(state.policy.validation) || !Array.isArray(state.policy.units)
    || !(state.policy.verification === null || /^sha256:[a-f0-9]{64}$/.test(state.policy.verification)))) throw new Error('Invalid effective workflow checkpoint.');
  const seen = new Set<string>();
  for (const id of state.completed) {
    if (seen.has(id) || !byId.get(id)?.deps.every(dep => seen.has(dep))) throw new Error('Invalid completed work-unit sequence.');
    seen.add(id);
  }
  if ((['validate', 'review'].includes(state.phase) && !state.current)
    || (state.current !== undefined && (!['implement', 'validate', 'review'].includes(state.phase) || seen.has(state.current)
      || !byId.get(state.current)?.deps.every(dep => seen.has(dep))))
    || (['design', 'plan', 'approve'].includes(state.phase) && seen.size)
    || (['final', 'complete'].includes(state.phase) && seen.size !== byId.size)) throw new Error('Invalid checkpoint phase.');
  // Earlier versions accepted final-stage repairs without a review and left no trace of it, so
  // a checkpoint they paused in the final stage has every unit reviewed again.
  if (state.repaired === undefined && state.phase === 'final') state.repaired = [...state.completed];
  if (state.repaired !== undefined && (!strings(state.repaired) || new Set(state.repaired).size !== state.repaired.length
    || state.repaired.some(id => !seen.has(id)) || (state.repaired.length && state.phase === 'complete'))) throw new Error('Invalid repaired work units in the checkpoint.');
  // A finished unit whose tier is raised only now was reviewed by the smaller roster of an earlier
  // version. The raised tier is saved with the plan, so this mark is the only trace of it.
  const saved = (value.plan as Plan).units;
  const grown = state.phase === 'complete' ? [] : state.completed.filter(id =>
    saved.find(u => u.id === id)!.risk_tier !== byId.get(id)!.risk_tier);
  if (grown.length) state.repaired = [...new Set([...state.repaired ?? [], ...grown])];
  if (state.origin !== undefined && (!record(state.origin) || !(state.origin.head === null || /^[a-f0-9]{40,64}$/.test(String(state.origin.head)))
    || !record(state.origin.files) || Object.values(state.origin.files).some(v => typeof v !== 'string')
    || (state.origin.unknown !== undefined && state.origin.unknown !== true)
    || (state.origin.rejected !== undefined && (!record(state.origin.rejected) || Object.values(state.origin.rejected).some(v => typeof v !== 'string')))
    || (state.origin.unreviewed !== undefined && (!Array.isArray(state.origin.unreviewed) || state.origin.unreviewed.some(v => typeof v !== 'string'))))) throw new Error('Invalid start record in the checkpoint.');
  return state;
}

type Operations = {
  persist(): Promise<void>; design(): Promise<void>; planReview(): Promise<void>; approve(): Promise<void>;
  implement(id: string): Promise<void>; validate(id: string): Promise<void>; review(id: string): Promise<void>; final(): Promise<void>;
};
export async function advance(state: RunState, io: Operations): Promise<void> {
  while (state.phase !== 'complete') {
    switch (state.phase) {
      case 'design': await io.design(); state.phase = 'plan'; break;
      case 'plan': await io.planReview(); state.phase = 'approve'; break;
      case 'approve': await io.approve(); state.phase = 'implement'; break;
      case 'implement': {
        if (state.completed.length === state.plan.units.length) { state.phase = 'final'; state.repaired ??= []; break; }
        const { ready } = computeReadiness({ wus: schedulerUnits(state.plan),
          statusOf: (id: string) => state.completed.includes(id) ? 'COMPLETE' : 'PENDING', maxParallel: 1 });
        if (!state.current && !ready.length) throw new Error('No dependency-ready work unit.');
        state.current ??= ready[0];
        await io.persist();
        await io.implement(state.current!);
        state.phase = 'validate';
        break;
      }
      case 'validate': await io.validate(state.current!); state.phase = 'review'; break;
      case 'review': await io.review(state.current!); state.completed.push(state.current!); delete state.current; state.phase = 'implement'; break;
      case 'final':
        await io.final();
        if (state.repaired?.length) throw new Error(`${state.repaired.join(', ')} must pass review again.`);
        state.phase = 'complete';
        break;
    }
    await io.persist();
  }
}
