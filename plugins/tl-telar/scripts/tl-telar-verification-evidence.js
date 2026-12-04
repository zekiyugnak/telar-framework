'use strict';

const { createHash } = require('node:crypto');

const METHODS = new Set(['command', 'automated-browser', 'interactive-browser']);
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasText = value => typeof value === 'string' && value.trim().length > 0;
const isId = value => typeof value === 'string' && ID.test(value);

/**
 * Decide acceptance over runtime-normalized receipts. This does not execute
 * tests, read artifacts, attest who produced them, or authorize browser access.
 * Host adapters must establish those facts before supplying receipts. Callers
 * should pass only the active verification attempt; conflicting current receipts
 * never resolve on order alone.
 */
function evaluateVerification(criteria, receipts, candidate) {
  const invalid = reason => ({ status: 'BLOCKED', criteria: [], reason });
  if (typeof candidate !== 'string' || !DIGEST.test(candidate)) return invalid('invalid_candidate');
  if (!Array.isArray(criteria) || !criteria.length || !criteria.every(c =>
    isRecord(c) && isId(c.id) && METHODS.has(c.method) && isId(c.environment)) ||
    new Set(criteria.map(c => c.id)).size !== criteria.length) return invalid('invalid_acceptance_contract');
  if (!Array.isArray(receipts) || !receipts.every(isRecord)) return invalid('invalid_receipts');

  const results = criteria.map(c => {
    const matching = receipts.filter(r => r.criterionId === c.id && r.candidate === candidate &&
      r.method === c.method && r.environment === c.environment);
    const result = (status, reason) => ({ id: c.id, status, reason });
    if (matching.some(r => r.status === 'FAIL')) return result('FAIL', 'required_verification_failed');
    if (!matching.length) return result('BLOCKED', 'missing_current_evidence');
    if (matching.some(r => r.status !== 'PASS' || !hasText(r.artifact) || !hasText(r.observation))) {
      return result('BLOCKED', 'incomplete_or_invalid_evidence');
    }
    return result('PASS', 'required_evidence_present');
  });
  const status = results.some(r => r.status === 'FAIL') ? 'FAIL' : results.some(r => r.status === 'BLOCKED') ? 'BLOCKED' : 'PASS';
  return { status, criteria: results };
}

function digest(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function canonicalOrigin(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  } catch { return false; }
}

function verificationContractId(criteria) {
  if (!Array.isArray(criteria) || !criteria.length || Array.from(criteria).some(c => !isRecord(c) || !isId(c.id)
    || !isId(c.requirementId) || !isId(c.environment) || !isId(c.runnerId) || !hasText(c.expected) || !METHODS.has(c.method)
    || (c.runnerConfigDigest !== undefined && (typeof c.runnerConfigDigest !== 'string' || !DIGEST.test(c.runnerConfigDigest)))
    || (c.method !== 'command' && !canonicalOrigin(c.origin))) || new Set(criteria.map(c => c.id)).size !== criteria.length) {
    throw new Error('Invalid verification contract.');
  }
  const stable = criteria.map(c => [c.id, c.requirementId, c.method, c.environment, c.runnerId, c.expected,
    c.method === 'command' ? null : c.origin, c.runnerConfigDigest ?? null]);
  stable.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return digest(JSON.stringify([1, stable]));
}

const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

/**
 * Admit versioned observations from a trusted host runner. The caller owns
 * authorization, verified build identity, genuine tool events and a scoped
 * artifact reader. Never construct these inputs directly from model output.
 */
function evaluateAttempt(approval, attempt, events, readArtifact) {
  if (!isRecord(approval) || !isRecord(attempt) || !isId(attempt.runId) || !isId(attempt.attemptId)
    || typeof attempt.candidate !== 'string' || !DIGEST.test(attempt.candidate) || approval.runId !== attempt.runId
    || approval.candidate !== attempt.candidate || !Array.isArray(events) || typeof readArtifact !== 'function') {
    return { status: 'BLOCKED', criteria: [], reason: 'invalid_attempt' };
  }
  try {
    if (approval.contractId !== verificationContractId(approval.criteria)) throw new Error('Contract changed.');
  } catch { return { status: 'BLOCKED', criteria: [], reason: 'invalid_approved_contract' }; }

  const byId = new Map(approval.criteria.map(c => [c.id, c]));
  const seen = new Set();
  const receipts = [];
  for (const event of events) {
    if (!isRecord(event) || event.runId !== attempt.runId || event.attemptId !== attempt.attemptId) continue;
    const criterion = byId.get(event.criterionId);
    if (!criterion) return { status: 'BLOCKED', criteria: [], reason: 'unknown_criterion' };
    const result = status => ({ ...event, method: criterion.method, environment: criterion.environment, candidate: attempt.candidate, status });
    if (event.version !== 1 || event.candidate !== attempt.candidate || event.contractId !== approval.contractId
      || event.method !== criterion.method || event.environment !== criterion.environment || event.runnerId !== criterion.runnerId
      || !isId(event.toolCallId) || seen.has(event.toolCallId)) {
      receipts.push(result('BLOCKED'));
      continue;
    }
    seen.add(event.toolCallId);
    if (event.status !== 'PASS') {
      receipts.push(result(event.status === 'FAIL' ? 'FAIL' : 'BLOCKED'));
      continue;
    }
    const observed = event.observed;
    const observedPass = isRecord(observed) && positiveInteger(observed.passedAssertions) && (criterion.method === 'command'
      ? observed.exitCode === 0 && positiveInteger(observed.executedTests)
      : observed.origin === criterion.origin && observed.build === attempt.candidate && positiveInteger(observed.interactions));
    let intact = false;
    if (observedPass && hasText(event.artifact) && typeof event.artifactDigest === 'string' && DIGEST.test(event.artifactDigest)) {
      try {
        const bytes = readArtifact(event.artifact);
        intact = Buffer.isBuffer(bytes) && bytes.length > 0 && digest(bytes) === event.artifactDigest;
      } catch { /* Unavailable evidence blocks acceptance. */ }
    }
    receipts.push(result(intact ? 'PASS' : 'BLOCKED'));
  }
  return evaluateVerification(approval.criteria, receipts, attempt.candidate);
}

module.exports = { evaluateVerification, evaluateAttempt, verificationContractId };
