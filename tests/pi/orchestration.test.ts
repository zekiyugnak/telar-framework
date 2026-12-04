import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advance, parsePlan, renderPlan, type RunState } from '../../pi/orchestration.ts';
import { resolveRoles } from '../../pi/model-policy.ts';

const unit = (id: string, file: string, deps: string[] = []) => ({ id, title: id, spec: 'Change this project file', file_scope: [file], deps, data_contracts: ['Text file'], edge_cases: ['Empty input'], test_plan: ['Run test'], risk_tier: 'standard' });
const plan = parsePlan({ design: 'A testable change', units: [unit('WU-002', 'b.txt', ['WU-001']), unit('WU-001', 'a.txt')] });

test('native role overrides are pinned, available and independent from the developer family', () => {
  const codex = { provider: 'openai-codex', id: 'a' };
  const gemini = { provider: 'google', id: 'gemini-b' };
  const allowed = [codex, gemini];
  assert.deepEqual(resolveRoles(codex, allowed, { architect: 'google/gemini-b', reviewer: 'google/gemini-b' }),
    { architect: gemini, developer: codex, reviewer: gemini, verifier: gemini });
  for (const overrides of [{ reviewer: 'openai-codex/a' }, { developer: 'anthropic/claude' }, { verifier: 'openai-codex/a' }, { manager: 'openai-codex/a' }]) {
    assert.throws(() => resolveRoles(codex, allowed, overrides));
  }
});

test('rejects cycles and unsafe paths before execution', () => {
  for (const units of [[unit('WU-001', '../a')], [unit('WU-001', 'a', ['WU-001'])], [unit('WU-001', '.git/config')],
    [unit('WU-001', 'a.txt'), unit('WU-002', 'a.txt')]]) {
    assert.throws(() => parsePlan({ design: 'A design', units }));
  }
});

test('sensitive paths cannot downgrade a work unit or skip the security lens', async () => {
  assert.throws(() => parsePlan({ design: 'Change auth', units: [unit('WU-001', 'src/AuthProvider.ts')] }), /critical/);
  const sensitive = { ...unit('WU-001', 'src/AuthProvider.ts'), risk_tier: 'critical' };
  assert.equal(parsePlan({ design: 'Change auth', units: [sensitive] }).units[0].risk_tier, 'critical');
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

test('final review failure never yields complete status', async () => {
  const state: RunState = { request: 'Update files', plan, phase: 'final', completed: ['WU-001', 'WU-002'], testArgv: ['test'], primary: 'openai-codex/a', counterpart: 'google/gemini-b' };
  const noop = async () => {};
  await assert.rejects(advance(state, { persist: noop, design: noop, planReview: noop, approve: noop, implement: noop, validate: noop, review: noop, final: async () => { throw new Error('Final review FAIL'); } }), /Final review FAIL/);
  assert.equal(state.phase, 'final');
});
