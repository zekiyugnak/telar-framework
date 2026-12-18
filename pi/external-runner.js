#!/usr/bin/env node
'use strict';
/**
 * One question of a Pi command to one external model, through the shared runner and its checks (subscription,
 * permission, plan, quota, secrets). A process of its own, because the runner takes over the stop signals of its
 * process, and so that Pi can end it. Started by external-model.ts only.
 *
 * argv[2]: a JSON file { family, prompt, sentFiles }. Prints the result of runJob; `answer` is the model's JSON value.
 */

const fs = require('node:fs');
const path = require('node:path');
const { runJob, installedProgram, parseJson } = require('../scripts/tl-telar-model-run');
const { loadModels, planProblem, providerOf } = require('../scripts/tl-telar-models');
const { gitRoot, checkSecretName, checkEncrypted } = require('../scripts/tl-telar-review-package');
const { ReviewError } = require('../scripts/providers/stdio-rpc');

const TIMEOUT_SEC = 540;
// Pi kills this process 5 s after it asked it to stop. Ending a provider can take this time twice, and a provider that
// is still alive then would go on without anyone who could stop it.
const GRACE_MS = 1500;

async function ask({ family, prompt, sentFiles, effort }) {
  const cwd = process.cwd();
  let run;
  // A free plan may be read by the provider. As for a plan file in tl-telar-model-ask.js, "allowFreePlan" does not count.
  const beforeTurn = ({ plan }) => {
    const problem = planProblem({ ...loadModels(gitRoot(cwd)), allowFreePlan: [] }, providerOf(family), plan);
    if (!problem) return;
    run.sentFiles = []; // the runner lists them just before the turn, but nothing went out
    throw new ReviewError(problem.errorClass, problem.message);
  };
  return runJob({
    kind: 'pi', roles: ['planCritic'], host: 'pi', cwd, timeout: TIMEOUT_SEC, family, effort, turn: { beforeTurn },
    emptyResult: { answer: null },
    newRequest: () => ({}), checkRequest: (request) => request, useReserve: () => false,
    prepare: ({ root, record }) => {
      run = record;
      const files = sentFiles.map((name) => path.relative(root, path.resolve(fs.realpathSync(cwd), name)));
      files.forEach(checkSecretName);
      if (files.length) checkEncrypted(root, files);
      return { sentFiles: files };
    },
    fill: () => undefined, // everything is in the prompt; the work directory stays empty
    converse: async ({ ask: send }) => {
      const first = await send(prompt);
      try { return { answer: parseJson(first) }; }
      catch { return { answer: parseJson(await send('Your answer was not JSON. Return the same answer again as raw JSON and nothing else.')) }; }
    },
  }, { command: installedProgram, timing: { graceMs: GRACE_MS } });
}

ask(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))).then((result) => {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status !== 'ok') process.exitCode = 2;
});
