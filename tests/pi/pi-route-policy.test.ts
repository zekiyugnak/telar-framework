import assert from 'node:assert/strict';
import test from 'node:test';
import { ExternalModel, piRouteProblem, resolveRoles } from '../../pi/model-policy.ts';

const codex = { provider: 'openai-codex', id: 'gpt-6.2-sol', api: 'openai-codex-responses', baseUrl: 'https://chatgpt.com/backend-api' };
const oauth = { isUsingOAuth: () => true, getProviderAuthStatus: () => ({ configured: true, source: 'stored' }) };
const key = { isUsingOAuth: () => false, getProviderAuthStatus: () => ({ source: 'environment', label: 'OPENAI_API_KEY' }) };

test('Pi permits native Codex only over OAuth and never accepts a key override', () => {
  assert.equal(piRouteProblem(oauth, codex), undefined);
  assert.match(piRouteProblem(key, codex)!, /OAuth/);
  for (const source of ['runtime', 'models_json_key', 'environment', 'fallback']) {
    assert.match(piRouteProblem({ ...oauth, getProviderAuthStatus: () => ({ configured: true, source }) }, codex)!, /requires ChatGPT OAuth/);
  }
  for (const model of [{ ...codex, api: 'pi-virtual' }, { ...codex, baseUrl: 'https://custom.invalid/backend-api' }, { ...codex, baseUrl: undefined }, { provider: 'google', id: 'gemini-4-carbon' }, { provider: 'anthropic', id: 'claude-opus' }]) {
    assert.ok(piRouteProblem(oauth, model));
  }
});

test('Pi role profiles select the newest approved family or a pinned alternative without lowering independence', () => {
  const newest = { ...codex, id: 'gpt-6.10-sol' };
  const gemini = new ExternalModel('gemini', 'carbon');
  const available = [codex, newest, gemini];
  const roles = resolveRoles(codex, available, { developer: ['openai-codex/missing', { family: 'sol', effort: 'high' }], reviewer: 'gemini/carbon' });
  assert.equal(roles.developer, newest);
  assert.equal(roles.reviewer, gemini);
  assert.equal(roles.efforts?.developer, 'high');
  assert.throws(() => resolveRoles(codex, available, { reviewer: 'claude/opus' }), /not available/);
  assert.throws(() => resolveRoles(codex, available, { reviewer: { family: 'sol' } }), /same family/);
});

test('Pi refuses Claude and separates agy eligibility from actual external preflight', () => {
  assert.match(piRouteProblem(oauth, new ExternalModel('claude', 'opus'))!, /Claude/);
  assert.equal(piRouteProblem(oauth, new ExternalModel('gemini', 'carbon')), undefined);
  assert.ok(piRouteProblem(oauth, { provider: 'gemini', id: 'carbon' }));
});
