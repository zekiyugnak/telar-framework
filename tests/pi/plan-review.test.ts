import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runPlanReview } from '../../pi/plan-review.ts';

const codex = { provider: 'openai-codex', id: 'gpt-5.6-sol' };
const gemini = { provider: 'google', id: 'gemini-3.1-pro-preview' };
const input = {
  planPath: 'docs/PLAN.md',
  planText: 'Implement bounded plan review. Validate each reviewer verdict independently.',
  userRequest: 'Add standalone native plan review.',
  iteration: 2,
};
function verdict(role: string, iteration = 2) {
  return { reviewer: role, iteration, verdict: 'PASS', blockers: [], advisories: [], reviewed_files: [input.planPath] };
}

test('PASS requires three independent lenses spanning both native families', async () => {
  const seen: string[] = [];
  const result = await runPlanReview(input, { primary: gemini, counterpart: codex }, async (model, review) => {
    assert.match(review.system, /PLAN-RIGOR GATE|FEASIBILITY REVIEWER|SCOPE & ALIGNMENT REVIEWER/);
    assert.match(review.system, /A1\. A referenced file path/);
    const payload = JSON.parse(review.data);
    assert.deepEqual(payload, input);
    seen.push(`${review.role}:${model.provider}`);
    return JSON.stringify(verdict(review.role));
  });
  assert.deepEqual(seen.sort(), ['completeness:google', 'feasibility:google', 'scope-alignment:openai-codex']);
  assert.equal(result.overall_verdict, 'PASS');
  assert.deepEqual(result.blocking_reviewers, []);
});

test('rejects same-family and Claude panels before any model call', async () => {
  for (const counterpart of [codex, { provider: 'anthropic', id: 'claude-sonnet' }]) {
    await assert.rejects(runPlanReview(input, { primary: codex, counterpart }, async () => {
      assert.fail('must not call a model');
    }), /opposite native model family/);
  }
});

test('wrong role, wrong iteration, unstructured output, and contradictory PASS fail closed', async () => {
  const finding = { rule: 'B2', summary: 'Missing test plan', evidence: [{ file: input.planPath, line: 1, snippet: 'Implement bounded plan review.' }], explanation: 'No test is specified.' };
  for (const invalid of [
    JSON.stringify(verdict('feasibility')),
    JSON.stringify(verdict('completeness', 1)),
    'PASS',
    JSON.stringify({ ...verdict('completeness'), blockers: [finding] }),
  ]) {
    let attempts = 0;
    const result = await runPlanReview(input, { primary: codex, counterpart: gemini }, async (_model, review) => {
      if (review.role !== 'completeness') return JSON.stringify(verdict(review.role));
      attempts++;
      return invalid;
    });
    assert.equal(attempts, 2);
    assert.equal(result.overall_verdict, 'FAIL');
    assert.deepEqual(result.blocking_reviewers, ['completeness']);
    assert.equal(result.all_blockers[0].rule, 'X1-malformed-response');
  }
});

test('valid blockers are preserved and iteration three requests escalation', async () => {
  const finding = { rule: 'C1', summary: 'Out of scope', evidence: [{ file: input.planPath, line: 1, snippet: 'Implement bounded plan review.' }], explanation: 'Beyond the original request.' };
  const result = await runPlanReview({ ...input, iteration: 3 }, { primary: codex, counterpart: gemini }, async (_model, review) => {
    const base = verdict(review.role, 3);
    return JSON.stringify(review.role === 'scope-alignment' ? { ...base, verdict: 'FAIL', blockers: [finding] } : base);
  });
  assert.equal(result.overall_verdict, 'FAIL');
  assert.deepEqual(result.all_blockers, [finding]);
  assert.equal(result.max_iterations_reached, true);
});

// One rule for the Pi gate, the Workflow script and the prose skill: the limit is reached only
// when the third iteration FAILs. A PASS in iteration three needs no escalation.
const limitCases = [[1, 'PASS', false], [1, 'FAIL', false], [2, 'FAIL', false], [3, 'PASS', false], [3, 'FAIL', true]] as const;

test('the iteration limit is reached only by a FAIL in iteration three', async () => {
  for (const [iteration, outcome, reached] of limitCases) {
    const result = await runPlanReview({ ...input, iteration }, { primary: codex, counterpart: gemini }, async (_model, review) => {
      if (outcome === 'FAIL' && review.role === 'completeness') throw new Error('no verdict');
      return JSON.stringify(verdict(review.role, iteration));
    });
    assert.equal(result.overall_verdict, outcome);
    assert.equal(result.max_iterations_reached, reached, `${outcome} in iteration ${iteration}`);
  }
});

test('the Workflow script and the prose skill use the same iteration limit', async () => {
  const gate = new URL('../../skills/orchestration/plan-review-gate/', import.meta.url);
  // The Workflow runtime supplies these globals and wraps the body, hence the top-level return.
  const source = readFileSync(new URL('workflow/plan-review.mjs', gate), 'utf8').replace('export const meta', 'const meta');
  const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<{ overall_verdict: string; max_iterations_reached: boolean }>;
  const workflow = new AsyncFunction('args', 'agent', 'parallel', 'phase', 'log', source);
  const run = (planText: string, iteration: number, outcome: string) => workflow({ planText, userRequest: input.userRequest, iteration },
    async () => ({ verdict: outcome, blockers: [], advisories: [] }), (jobs: (() => Promise<unknown>)[]) => Promise.all(jobs.map(job => job())), () => {}, () => {});
  for (const [iteration, outcome, reached] of limitCases) {
    const result = await run(input.planText, iteration, outcome);
    assert.equal(result.overall_verdict, outcome);
    assert.equal(result.max_iterations_reached, reached, `workflow: ${outcome} in iteration ${iteration}`);
  }
  assert.equal((await run('stub', 3, 'PASS')).max_iterations_reached, true, 'an empty plan is a FAIL');
  assert.equal((await run('stub', 2, 'PASS')).max_iterations_reached, false);
  assert.match(readFileSync(new URL('SKILL.md', gate), 'utf8'), /"max_iterations_reached": <true only if overall_verdict is FAIL and iteration >= 3>/);
});

test('invalid advisory evidence cannot silently accompany a PASS', async () => {
  const result = await runPlanReview(input, { primary: codex, counterpart: gemini }, async (_model, review) => {
    const base = verdict(review.role);
    return JSON.stringify(review.role === 'scope-alignment' ? { ...base, advisories: [{
      rule: 'M1', summary: 'Accessibility not specified',
      evidence: [{ file: input.planPath, line: 1, snippet: 'Not actually written in the plan.' }],
    }] } : base);
  });
  assert.equal(result.overall_verdict, 'FAIL');
  assert.deepEqual(result.blocking_reviewers, ['scope-alignment']);
});

test('provider failure does not reroute or allow a partial PASS', async () => {
  const result = await runPlanReview(input, { primary: codex, counterpart: gemini }, async (_model, review) => {
    if (review.role === 'scope-alignment') throw new Error('provider unavailable');
    return JSON.stringify(verdict(review.role));
  });
  assert.equal(result.overall_verdict, 'FAIL');
  assert.deepEqual(result.blocking_reviewers, ['scope-alignment']);
  assert.equal(result.all_blockers[0].rule, 'X2-reviewer-unavailable');
});
