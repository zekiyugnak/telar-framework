#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readConfig, prepareContract } = require('./tl-telar-verify-workflow.js');
const { checkVerification, planIdentity } = require('./tl-telar-verification-journal.js');
const config = '.tl-telar/verification.json';
const state = '.tl-telar/context/verification/final';
const claim = /^(?:[ \t]*(?:#{1,6}|[-*])[ \t]+)?\**COMMIT-READY\b|^Plan status: completed\./m;
const block = reason => ({ decision: 'block', reason: `Telar: ${reason} Do not claim COMMIT-READY. Run the approved final verification or report BLOCKED.` });

function exists(file) {
  try { fs.lstatSync(file); return true; }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}

function stopDecision(event) {
  if (!event || event.hook_event_name !== 'Stop' || typeof event.cwd !== 'string' || !path.isAbsolute(event.cwd)) return {};
  if (!claim.test(typeof event.last_assistant_message === 'string' ? event.last_assistant_message : '')) return {};
  try {
    const root = fs.realpathSync(event.cwd);
    const plan = planIdentity(root);
    // A recorded approval opts in even if the contract is later removed.
    // Legacy projects and ordinary conversation are intentionally out of scope.
    if (!plan?.contract && !exists(path.join(root, config)) && !exists(path.join(root, state))) return {};
    if (!plan) return block('The approved active plan is missing.');
    const { contractId } = prepareContract(readConfig(root, config));
    if (plan.contract !== contractId) return block('The active plan has no matching approved verification contract.');
    const result = checkVerification({ root, phase: 'final', contract: contractId });
    return result.status === 'PASS' && result.plan === plan.digest ? {} : block('Current final verification is missing, failed or belongs to another candidate/plan.');
  } catch {
    return block('The active verification record could not be checked.');
  }
}

if (require.main === module) {
  try {
    const input = fs.readFileSync(0, 'utf8');
    const event = input.length <= 1024 * 1024 ? JSON.parse(input) : null;
    process.stdout.write(`${JSON.stringify(stopDecision(event))}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}
module.exports = { stopDecision };
