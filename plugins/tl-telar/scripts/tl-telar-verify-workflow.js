#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { evaluateAttempt, verificationContractId } = require('./tl-telar-verification-evidence.js');
const { snapshot } = require('./tl-telar-workflow-state.js');
const { runBrowserProof, validateBrowserProof } = require('./tl-telar-browser-proof.js');
const { journalVerification, checkVerification } = require('./tl-telar-verification-journal.js');
const hash = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const digestFixture = 'sha256:' + '0'.repeat(64);
const exec = promisify(execFile);
const FILE = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.test\.[cm]?js$/;

function parseTap(output) {
  if (typeof output !== 'string' || !/^TAP version 13\r?\n/.test(output)) return;
  const counts = {};
  for (const name of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
    const matches = [...output.matchAll(new RegExp(`^# ${name} (\\d+)\\r?$`, 'gm'))];
    if (matches.length !== 1) return;
    counts[name] = Number(matches[0][1]);
  }
  if (!Number.isSafeInteger(counts.tests) || !counts.tests || counts.pass !== counts.tests ||
      counts.fail || counts.cancelled || counts.skipped || counts.todo) return;
  // A passing TAP case is the atomic test outcome; internal assert() counts are not exposed by Node.
  return { executedTests: counts.tests, passedAssertions: counts.pass };
}

function prepareContract(config) {
  if (!Array.isArray(config?.criteria) || config.criteria.length > 16) throw new Error('Expected 1–16 verification criteria.');
  const criteria = config.criteria.map(item => {
    if (item?.method === 'command' && item.runnerId === 'node-test' && Array.isArray(item.files) && item.files.length && item.files.length <= 8 &&
      item.files.every(file => typeof file === 'string' && FILE.test(file) && !file.split('/').includes('node_modules'))) {
      return { ...item, runnerConfigDigest: hash(JSON.stringify(item.files)) };
    }
    if (item?.method === 'interactive-browser' && item.runnerId === 'playwright-live' &&
      [undefined, 'declared', 'native-guided'].includes(item.driver)) {
      const browser = { url: item.url, candidate: digestFixture, steps: item.steps };
      const target = validateBrowserProof(browser);
      if (target.origin !== item.origin) throw new Error('Approved browser origin does not match the target.');
      return { ...item, runnerConfigDigest: hash(JSON.stringify([item.url, item.steps, item.driver ?? 'declared'])) };
    }
    throw new Error('Unsupported or invalid verification runner.');
  });
  return { criteria, contractId: verificationContractId(criteria) };
}

async function runVerification(config, candidate, { runCommand, runBrowser, approvedContract } = {}) {
  let prepared;
  try { prepared = prepareContract(config); }
  catch (error) { return { status: 'BLOCKED', reason: error.message, criteria: [] }; }
  const { criteria, contractId } = prepared;
  if ((approvedContract && contractId !== approvedContract) || typeof candidate !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(candidate)) {
    return { status: 'BLOCKED', reason: 'Verification contract or candidate is not approved.', criteria: [] };
  }
  const attempt = { runId: randomUUID(), attemptId: randomUUID(), candidate };
  const artifacts = new Map();
  const events = [];
  for (const item of criteria) {
    const toolCallId = randomUUID();
    const event = { version: 1, ...attempt, contractId, criterionId: item.id, method: item.method, environment: item.environment,
      runnerId: item.runnerId, toolCallId, status: 'BLOCKED' };
    try {
      if (item.method === 'command' && runCommand) {
        const result = await runCommand(process.execPath, ['--test', '--test-reporter=tap', ...item.files]);
        if (result.code !== 0) event.status = 'FAIL';
        else {
          const count = parseTap(result.stdout);
          if (count) {
            event.observed = { exitCode: 0, ...count };
            event.observation = `${count.executedTests} TAP case(s) executed and passed.`;
            artifacts.set(toolCallId, Buffer.from(result.stdout));
          }
        }
      } else if (item.method === 'interactive-browser' && runBrowser) {
        const result = await runBrowser({ url: item.url, candidate, steps: item.steps, driver: item.driver ?? 'declared' });
        event.observed = result.observed;
        event.observation = result.observation;
        artifacts.set(toolCallId, Buffer.from(JSON.stringify(result)));
      }
      const artifact = artifacts.get(toolCallId);
      if (artifact) Object.assign(event, { status: 'PASS', artifact: toolCallId, artifactDigest: hash(artifact) });
    } catch { /* Unavailable, incomplete or interrupted => BLOCKED. Never reroute. */ }
    events.push(event);
  }
  const outcome = evaluateAttempt({ criteria, contractId, runId: attempt.runId, candidate }, attempt, events, id => artifacts.get(id));
  return { ...outcome, candidate, contractId, attemptId: attempt.attemptId };
}

function readConfig(cwd, rel) {
  if (typeof rel !== 'string' || !/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.json$/.test(rel) ||
    rel.split('/').some(p => p === '..' || p === '.git')) throw new Error('Use a project-relative JSON contract path.');
  const file = path.resolve(cwd, rel);
  if (fs.realpathSync(file) !== file) throw new Error('Verification contract must not be a symlink.');
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > 32 * 1024) throw new Error('Expected a verification JSON file of at most 32 KiB.');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function verifyCheckout(cwd, config, approvedContract, signal, choose) {
  if (typeof approvedContract !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(approvedContract)) throw new Error('The approved contract digest is required.');
  const prepared = prepareContract(config);
  if (prepared.contractId !== approvedContract) return { status: 'BLOCKED', reason: 'Verification contract changed after approval.', criteria: [] };
  const before = snapshot(cwd);
  // Match the chosen test artifact against the candidate before executing it. Do not follow links.
  for (const item of prepared.criteria) if (item.method === 'command') {
    if (item.files.some(file => !/^(file|executable):/.test(before.files[file] ?? ''))) throw new Error('Test files must be regular files in the candidate.');
  }
  let browser;
  if (prepared.criteria.some(item => item.method === 'interactive-browser')) {
    try { browser = createRequire(path.join(cwd, 'package.json'))('playwright'); }
    catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  }
  const decision = await runVerification(config, before.candidate, { approvedContract,
    runCommand: async (cmd, args) => {
      if (signal?.aborted) throw new Error('Cancelled.');
      try {
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT; // this is a new suite, not a recursive child of the caller's suite
        const { stdout } = await exec(cmd, args, { cwd, timeout: 120000, maxBuffer: 128 * 1024, signal, env });
        return { code: 0, stdout };
      } catch (error) {
        if (typeof error.code === 'number') return { code: error.code };
        throw error;
      }
    },
    runBrowser: browser && (options => {
      if (signal?.aborted) throw new Error('Cancelled.');
      if (options.driver === 'native-guided' && typeof choose !== 'function') throw new Error('Native guided browser verifier is unavailable.');
      return runBrowserProof(options, browser, { signal, choose: options.driver === 'native-guided' ? choose : undefined });
    }),
  });
  if (signal?.aborted || before.candidate !== snapshot(cwd).candidate) return { status: 'BLOCKED', reason: 'Cancelled or candidate changed during verification.', criteria: [] };
  return decision;
}

async function main(argv) {
  const [verb, rel, approval, phase] = argv;
  const cwd = fs.realpathSync(process.cwd());
  if (verb === 'candidate' && argv.length === 1) return { candidate: snapshot(cwd).candidate };
  if (verb === 'describe' && argv.length === 2) return prepareContract(readConfig(cwd, rel));
  if (verb === 'run' && argv.length === 3) return verifyCheckout(cwd, readConfig(cwd, rel), approval);
  if ((verb === 'run-record' || verb === 'check-record') && argv.length === 4) {
    const config = readConfig(cwd, rel);
    if (prepareContract(config).contractId !== approval) return { status: 'BLOCKED', reason: 'Verification contract changed after approval.' };
    const opts = { root: cwd, phase, contract: approval };
    return verb === 'run-record' ? journalVerification(opts, () => verifyCheckout(cwd, config, approval)) : checkVerification(opts);
  }
  throw new Error('Usage: node tl-telar-verify-workflow.js candidate | describe <contract.json> | run <contract.json> <approved-digest> | run-record/check-record <contract.json> <approved-digest> <WU-001|final>');
}

if (require.main === module) main(process.argv.slice(2)).then(result => {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.status && result.status !== 'PASS') process.exitCode = result.status === 'FAIL' ? 1 : 2;
}).catch(error => { process.stderr.write(`Verification blocked: ${error.message}\n`); process.exitCode = 2; });

module.exports = { parseTap, prepareContract, readConfig, runVerification, verifyCheckout };
