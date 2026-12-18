import assert from 'node:assert/strict';
import test from 'node:test';
import { independentOfWriters, parsePlan, resolveWorkflow, type Plan } from '../../pi/orchestration.ts';

const unit = { id: 'WU-001', title: 'Fix value', spec: 'Fix an incorrect value', file_scope: ['src/a.ts'], deps: [], data_contracts: ['Exports stay'], edge_cases: ['Zero'], test_plan: ['Run unit test'], risk_tier: 'standard', recipe: 'bug', difficulty: 'hard' };
const profile = { supervisor: 'openai-codex/gpt-6.2-sol', developer: 'openai-codex/gpt-6.2-sol', reviewer: 'gemini/carbon', verifier: 'gemini/carbon', architect: 'openai-codex/gpt-6.2-sol' };

test('a Pi writing unit keeps its recipe and difficulty independently of risk', () => {
  const plan = parsePlan({ design: 'Fix scoped value', units: [{ ...unit, file_scope: ['src/auth.ts'] }] });
  assert.deepEqual([plan.units[0].recipe, plan.units[0].difficulty, plan.units[0].risk_tier], ['bug', 'hard', 'critical']);
  assert.throws(() => resolveWorkflow({ ...plan, units: [{ ...plan.units[0], recipe: 'research' }] }, {}, profile, ['node', '--test']), /read-only/);
});

test('the effective contract hashes models, validators and recipe changes', () => {
  const plan = parsePlan({ design: 'Fix scoped value', units: [unit] });
  const make = (candidate: Plan = plan, models = profile, tests = ['node', '--test']) => resolveWorkflow(candidate, {}, models, tests);
  assert.equal(make().digest, make().digest);
  assert.notEqual(make().digest, make(plan, { ...profile, supervisor: 'openai-codex/gpt-6.3-astra' }).digest);
  assert.notEqual(make().digest, make(plan, profile, ['npm', 'test']).digest);
  assert.notEqual(make().digest, make({ ...plan, units: [{ ...plan.units[0], recipe: 'refactor' }] }).digest);
});

test('a reviewer is independent only of all actual, known candidate writers', () => {
  assert.equal(independentOfWriters('gemini/carbon', ['openai-codex/gpt-6.2-sol']), true);
  assert.equal(independentOfWriters('openai-codex/gpt-6.3-astra', ['openai-codex/gpt-6.2-sol']), false);
  assert.equal(independentOfWriters('gemini/carbon', ['openai-codex/gpt-6.2-sol', 'gemini/neon']), false);
  assert.equal(independentOfWriters('gemini/carbon', []), false);
  assert.equal(independentOfWriters('gemini/carbon', ['unknown/model']), false);
});
