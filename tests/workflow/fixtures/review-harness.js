'use strict';
// Throwaway repositories and scripted providers for the model-review tests.
// HOME points into the sandbox, so neither the real git config nor real provider settings are read.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { review } = require('../../../scripts/tl-telar-model-review');

const SANDBOX = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'telar-review-tests-')));
process.env.HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(process.env.HOME);
process.on('exit', () => fs.rmSync(SANDBOX, { recursive: true, force: true }));

/** Writes ~/.telar/models.json of the sandbox; text is written as it is, null removes the file. */
function userSettings(value) {
  const file = path.join(process.env.HOME, '.telar/models.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (value === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}
const ALL_ON = { providers: { codex: { enabled: true }, gemini: { enabled: true } } };
userSettings(ALL_ON);

const TIMING = { requestMs: 8000, interruptMs: 300, graceMs: 300, quotaMs: 4000, minTimeoutSec: 0 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const codexWindow = (usedPercent) => ({ quota: { rateLimits: { primary: { usedPercent, windowDurationMins: 300, resetsAt: 1797706382 } } } });
const geminiBucket = (remaining) => ({ usage: JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models',
  buckets: [{ id: 'weekly', remaining_fraction: remaining, reset_time: '2026-12-20T00:00:00Z' }] }] } } }) });

// What differs between the providers when the same contract test runs against both.
const PROVIDERS = {
  codex: {
    family: 'sol', fake: 'fake-app-server.js', model: 'gpt-6.10-sol',
    newThread: 'thread/start', resumeThread: 'thread/resume', startTurn: 'turn/start', cancelTurn: 'turn/interrupt',
    used: codexWindow, usedRaw: codexWindow,
    withoutFamily: { models: [[['gpt-7-astra']]] },
    turnError: { message: 'failed for owner@example.com in org-SECRETID', codexErrorInfo: 'other' },
    quotaError: { code: -32000, message: 'limit', data: { codexErrorInfo: 'usageLimitExceeded' } },
    signedOut: { account: null },
  },
  gemini: {
    family: 'carbon', fake: 'fake-agy.js', model: 'gemini-4.10-carbon',
    newThread: 'session/new', resumeThread: 'session/load', startTurn: 'session/prompt', cancelTurn: 'session/cancel',
    used: (percent) => geminiBucket((100 - percent) / 100), usedRaw: geminiBucket,
    withoutFamily: { models: ['gemini-4-hydrogen'] },
    turnError: { code: -32603, message: 'failed for owner@example.com in org-SECRETID' },
    quotaError: { code: -32603, message: 'RESOURCE_EXHAUSTED: quota' },
    signedOut: { signedOut: true },
  },
};

let count = 0;

const ALLOW_ALL = { allow: { codex: ['read'], gemini: ['read'] }, allowFreePlan: ['gemini'] };

/** A repository with one commit, one modified file and one new file. `settings` is its .tl-telar/models.json. */
function project({ settings = ALLOW_ALL, ignored = true } = {}) {
  count += 1;
  const dir = path.join(SANDBOX, `repo-${count}`);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  write('.gitignore', ignored ? '.tl-telar/\n' : 'other/\n');
  write('src/a.js', 'const a = 1;\nconst b = 2;\nmodule.exports = a + b;\n');
  write('src/context.js', 'const context = true;\n');
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  write('src/a.js', 'const a = 1;\nconst b = 3;\nmodule.exports = a - b;\n');
  write('src/new.js', 'exports.fresh = true;\n');
  write('.tl-telar/intent.md', 'Subtract instead of add.\n');
  if (settings) write('.tl-telar/models.json', JSON.stringify(settings));
  return { dir, git, write, log: path.join(SANDBOX, `log-${count}.ndjson`) };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function assertNoProcesses(events) {
  const pids = events.filter((event) => event.pid).map((event) => event.pid);
  for (let i = 0; i < 40 && pids.some(alive); i += 1) await sleep(50);
  assert.deepEqual(pids.filter(alive), [], 'a provider process outlived the review');
}

const readEvents = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
const command = (repo, provider, scenario) =>
  [process.execPath, path.join(__dirname, PROVIDERS[provider].fake), JSON.stringify({ log: repo.log, ...scenario })];
const readRecord = (repo, runId) => JSON.parse(fs.readFileSync(path.join(repo.dir, '.tl-telar/runs', `${runId}.json`), 'utf8'));
const firstRun = (provider) => ({ family: PROVIDERS[provider].family, base: 'HEAD', intent: '.tl-telar/intent.md', risk: 'normal' });

/** Runs one review and returns its result, its run record and what the fake saw during this run only. */
async function run(repo, provider, scenario = {}, options = {}, timing = {}) {
  const before = readEvents(repo.log).length;
  const base = options.resume ? {} : firstRun(provider);
  const result = await review({ cwd: repo.dir, timeout: 20, ...base, ...options }, { command: command(repo, provider, scenario), timing: { ...TIMING, ...timing } });
  const events = readEvents(repo.log).slice(before);
  await assertNoProcesses(events);
  return {
    result, events,
    record: result.runId ? readRecord(repo, result.runId) : null,
    methods: events.filter((event) => event.method).map((event) => event.method),
    params: (method) => events.filter((event) => event.method === method).map((event) => event.params),
  };
}

/** Runs a review in its own process and sends a signal once the fake has logged a matching event during this run. */
async function signalled(repo, provider, scenario, isReady, { signal = 'SIGTERM', options = firstRun(provider) } = {}) {
  const before = readEvents(repo.log).length;
  const script = `require(${JSON.stringify(require.resolve('../../../scripts/tl-telar-model-review'))})
    .review(${JSON.stringify({ cwd: repo.dir, timeout: 60, ...options })},${JSON.stringify({ command: command(repo, provider, scenario), timing: TIMING })})
    .then((result) => console.log(JSON.stringify(result)));`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  const closed = new Promise((resolve) => child.on('close', resolve));
  while (child.exitCode === null && !readEvents(repo.log).slice(before).some(isReady)) await sleep(50);
  child.kill(signal);
  await closed;
  return { output: output ? JSON.parse(output) : null }; // null after SIGKILL
}

const finding = (extra = {}) => ({
  file: 'src/a.js', line: 3, quote: 'module.exports = a - b;', problem: 'p', trigger_scenario: 't', severity: 'high', confidence: 'high', ...extra,
});

module.exports = { PROVIDERS, TIMING, SANDBOX, ALL_ON, ALLOW_ALL, userSettings, project, run, signalled, command, finding, readEvents, readRecord, assertNoProcesses, sleep };
