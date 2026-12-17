'use strict';
/**
 * The only way from Telar to an external model. Runs one job: picks the model from the settings, then
 * preflight, plan, quota, thread lock, work directory, run record and shutdown. What the job is for
 * (its request, its package, its prompt) comes from the caller.
 *
 *   runJob(job, { command, timing }) -> result        never throws for a failed job
 *
 * job
 *   kind                  'review', ... Names the run; a run can only be resumed by the same kind.
 *   roles                 roles of the catalog this job may have, the default first. The role decides the
 *                         models, the Claude fallback and the permission it needs (none, read, write).
 *   cwd, timeout          repository and seconds for everything together
 *   resume                id of an earlier run; its stored role, model and request are used again
 *   role, family, effort, model, writer   the call's own choice, all optional. `writer` is the family or
 *                         provider that wrote the work; its provider is not used.
 *   host                  who runs Telar: 'claude' (default), 'codex' or 'pi'. A host's own models are never
 *                         started from here: it opens an agent of its own for them, and they are no independent
 *                         reviewer of its work. On a host other than Claude, `family` may also name a Claude
 *                         model. Claude is the fixed base, so it needs no setting and no project permission; its
 *                         adapter checks the subscription. Inside Claude Code no other host is accepted,
 *                         because Claude would then start Claude from here.
 *   turn                 passed to the adapter for every turn, e.g. { schema }
 *   emptyResult           result fields and their values when there is no answer
 *   newRequest(root)      the job's own JSON data; stored, so that a resumed run repeats it
 *   checkRequest(request) checks new and stored requests (a record is a local file that anyone can edit)
 *   useReserve(request)   true when the job may use the part of the quota above reservePercent. It has no effect
 *                         on an account that has credits, or that does not say so: credits must never pay.
 *   prepare({ root, request, record, packageInPrompt, access }) -> work   what may be sent. `sentFiles` must
 *                         list the project files in it. Throws too_large when only this provider cannot
 *                         take it, input_error when the command is wrong.
 *   fill(dir, work)       writes the work directory, unless the adapter wants everything in the prompt.
 *                         May return a directory inside it where the provider should start. With write
 *                         access it must: that directory is the copy of the project that may be changed.
 *   converse({ ask, askFor, opening, previous, request, work, packageInPrompt, workDir }) -> result fields
 *                         ask(prompt) is one turn; every turn after the first reads the quota again.
 *                         askFor(prompt, parse) adds one correction turn when parse throws. opening: 'first', 'resumed', or 'new_thread' when the old
 *                         thread is gone. The work directory is removed afterwards.
 *   secretAdvice          optional text after a secret_blocked error
 *   fallbackWarnings(request)   optional; warnings when Claude has to take over. {} when there is no request yet.
 *
 * access    none, read or write; comes from the role in the catalog and from nowhere else. With "none" the
 *           job needs no project permission, so it gets no repository path (root is null), fill is not
 *           called, the work directory stays empty, and a job that lists files is refused. What this cannot
 *           see: project content that the caller puts into the text of its question, and files that a
 *           provider with its own shell reads by itself. So any local tool that ran sets outsideRead here, and
 *           the answer is thrown away (outside_read). With read and write such calls are normal, and
 *           outsideRead only says that one shows a path outside the work directory.
 *
 * command   the provider program with leading arguments, or (provider, models) => that. Required on
 *           purpose, so that no caller starts a real provider by accident; see installedProgram.
 *
 * result
 *   status 'ok' or 'error' with errorClass and error, runId, the job's own fields, model, plan, quota,
 *   tokens and more. Every model that was started has its own run record.
 *   attempts   [{ family, runId, status, errorClass, sentFiles, outsideRead, toolCalls }]: one entry per model
 *              that was tried, in order. sentFiles, outsideRead and toolCalls of the result cover all of them;
 *              a run record holds those of its own run, and the last one also the list.
 *   skipped    [{ family, errorClass, error }]: models that came first and did not deliver
 *   fallback   only without a result: { family, effort, reason }, the Claude model that the caller should
 *              start instead (family null: the role is left out). Absent for a wrong command
 *              (input_error) and an interrupted run. A limit of one provider is no wrong command.
 *              On another host also absent when Claude itself failed or a secret must stay here: then the
 *              warning "no_independent_review" says that nobody is left.
 *   threadFallback   'new_thread' when a resumed thread was gone and a new one was used
 *   warnings   settings that had no effect, and what the job adds
 *
 * Adapter: scripts/providers/<adapter>.js, named by the catalog only, exports a class with
 *   static minTimeoutSec, packageInPrompt, defaultProgram()
 *   static access   the kinds of access it supports; a role that needs another one is not started
 *   constructor({ command, cwd, deadline, timing, access, scratch })   `access` is the only value that may ever
 *              enable writing; nothing in `turn` can. With "write" the provider may change `cwd` and `scratch`
 *              (for temporary files) and nothing else, and the adapter must confirm that before a turn.
 *   activity   { commands: [{ text, cwd, refused }], toolCalls, declinedRequests, reads, refusedReads, reported, reroutedTo, tokens, plan }
 *              commands: every call of a local tool, not only of a shell; leave a refused one out or mark it `refused`
 *              reads, refusedReads: only from an adapter that sees every read. The full paths of the files that
 *              were read, and the calls that were refused or failed. The refused ones become a warning, and
 *              without a read of the main file of the package (MAIN_FILE) the answer is thrown away (no_read).
 *   preflight() -> { route, unproven, quota, models: [{ name, hidden, efforts }] }; sends
 *              no content. Anything but route 'subscription' stops. The adapter must check everything it can
 *              see; what it cannot see goes into `unproven`, a text that every result then shows as a warning.
 *              The plan is checked here in the runner, from activity.plan; that of Claude by its adapter.
 *              quota: { allowed, windows: [{ name, usedPercent, model }], credits, creditModels, spendControlReached }. A
 *              window with a model only counts for that one. credits: true, false or "unknown"; then a quota without
 *              percentages stops. Leave it out only where the adapter refuses an account that may use credits.
 *              creditModels: models that credits could pay for whatever the percentages say. They are not started.
 *   resume(threadId, turn), run(prompt, turn) -> text, quota(ms), close()
 *              turn: { ...job.turn, model, effort, onThread(threadId), creditRisk(quota) -> error or undefined }
 */

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inputError, gitRoot, requireLocal, checkSecretText } = require('./tl-telar-review-package');
const { loadModels, resolveRole, planProblem, providerOf, providerProblem, isBase, externalFamilies } = require('./tl-telar-models');
const { ReviewError } = require('./providers/stdio-rpc');
const catalog = require('../resources/models/catalog.json');

const RUNS_DIR = '.tl-telar/runs';
const TIMING = { requestMs: 60_000, interruptMs: 20_000, graceMs: 8_000, quotaMs: 10_000 };
const PROBE_MS = 120_000;
const PRECONDITIONS = ['input_error', 'not_enabled', 'not_permitted', 'same_family', 'host_model', 'secret_blocked', 'data_policy_blocked', 'auth', 'paid_route_blocked',
  'quota', 'model_unresolved', 'too_large', 'sandbox_bypass'];
// After these no other external model is tried: the command is wrong, a secret must stay here, or money is at stake.
const NO_NEXT_MODEL = ['input_error', 'secret_blocked', 'paid_route_blocked'];
/** Every host and the provider whose models it runs itself. */
const HOSTS = { claude: 'claude', codex: 'codex', pi: 'codex' };
// Claude on another host is always subscription-only: it must report credits off and has no risk-based quota reserve.
const CLAUDE_LIMITS = { reservePercent: 80 };
/** Set in every program that Claude Code starts. */
const INSIDE_CLAUDE = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION'];
/** By kind of job: the file in the work directory without which an answer rests on nothing. */
const MAIN_FILE = { review: 'change.patch', ask: 'plan.md' };
const NOBODY_LEFT = 'no_independent_review: Claude could not do this and nobody may replace it, so it is not reviewed; stop and tell the owner why';

/**
 * Detection, not protection: the read-only sandbox does not stop reads outside the package, and a
 * command can hide what it reads. Flags an absolute path outside `dir`, `..`, `~` or $HOME.
 */
function findOutsideReads(commands, dir) {
  const inside = (file) => file === dir || file.startsWith(`${dir}/`) || file === '/dev/null';
  return commands.some((command) => {
    const text = command.replace(/^\S*\/(?:ba|z|da)?sh -l?c /, '');
    const absolute = [...text.matchAll(/(?:^|[\s'"=(<>|;&:,])(\/[^\s'"|;&)<>]*)/g)].map((match) => match[1]);
    return absolute.some((file) => !inside(file)) || /(^|[\s'"=/])\.\.($|[\s'"/])|(^|[\s'"=:])~|\$\{?(CODEX_)?HOME\b/.test(text);
  });
}

// --- Provider, model and quota -----------------------------------------------------------------------

function loadAdapter(provider) {
  const { adapter } = catalog.providers[provider]; // planRun keeps Claude away from here when it is the host
  if (!/^[a-z0-9-]+$/.test(adapter ?? '')) throw new ReviewError('unavailable', `${provider} has no adapter`);
  return require(`./providers/${adapter}.js`);
}

/** The real provider program: the user's setting, or the adapter's default. */
const installedProgram = (provider, models) => [models.providers[provider]?.program ?? loadAdapter(provider).defaultProgram()];

/** An exact model name, or the numerically highest visible version of the family. */
function resolveModel(models, { family, model, effort }) {
  const version = ({ name }) => name.match(family.pattern)[1].split('.').map(Number);
  const newer = (a, b) => {
    const [x, y] = [version(a), version(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
    return 0;
  };
  const candidates = models.filter((entry) => (model ? entry.name === model : !entry.hidden && new RegExp(family.pattern).test(entry.name)));
  const [found] = model ? candidates : candidates.sort(newer);
  if (!found) throw new ReviewError('model_unresolved', `no available model matches ${model || family.name}`);
  if (!found.efforts.includes(effort)) throw new ReviewError('model_unresolved', `${found.name} does not support effort ${effort}`);
  return found.name;
}

/** "unknown" when no percentage could be read, so that a missing number never looks like a passed check. */
function describeQuota({ allowed, windows, spendControlReached }) {
  const checked = windows.map((window) => ({ ...window, usedPercent: Number.isFinite(window.usedPercent) ? window.usedPercent : 'unknown' }));
  const known = allowed === false || spendControlReached || checked.some((window) => window.usedPercent !== 'unknown');
  return known ? { allowed, windows: checked, ...(spendControlReached && { spendControlReached }) } : 'unknown';
}

/**
 * The error that forbids a turn with this quota, or undefined. The strictest limit that applies to
 * `model` decides. Credits never pay for a run: where they could (`credits` true or "unknown"), the
 * reserve is closed for risky work too, because a turn can use more than what is left.
 */
function quotaProblem({ allowed, windows, credits, creditModels = [], spendControlReached }, { reservePercent }, { useReserve, model }) {
  if (creditModels.includes(model)) {
    return new ReviewError('paid_route_blocked', `usage credits could pay for ${model} from the start, and the account does not show that they are off, so it was not asked. Use another model, or turn usage credits off`);
  }
  const problem = (message) => new ReviewError('quota', message);
  const counted = windows.filter((window) => !window.model || window.model === model);
  const percents = counted.map((window) => window.usedPercent);
  const used = Math.max(0, ...percents.filter(Number.isFinite));
  if (used >= 100) {
    // An account can have several limits, and one that names no model counts for every model.
    const { limit, name, model: only } = counted.find((window) => window.usedPercent === used);
    const which = limit ? ` (limit "${limit}", ${name}${only ? '' : '; it names no model, so it counts for all'})` : '';
    return problem(`the subscription quota is used up${which}`);
  }
  if (allowed === false) return problem('the subscription quota is used up');
  if (spendControlReached) return problem('the spending limit of the account is reached');
  const unreadable = !percents.length || !percents.every(Number.isFinite);
  if (credits !== undefined && unreadable) return problem('the provider does not say how much of the quota is used, so credits could pay for this');
  if (credits) {
    const why = credits === true ? 'the account has credits' : 'the account does not say whether it has credits';
    if (allowed !== true) return problem(`${why}, and the provider does not confirm that the subscription covers this`);
    if (used >= reservePercent) return problem(`${used}% of the quota is used and ${why}; from ${reservePercent}% on they could pay for this`);
  }
  return used >= reservePercent && !useReserve ? problem(`${used}% of the quota is used; from ${reservePercent}% on it is kept for risky work`) : undefined;
}

function checkQuota(...args) {
  const problem = quotaProblem(...args);
  if (problem) throw problem;
}

function checkPlan(models, provider, plan) {
  if (isBase(provider)) return; // checked by its adapter
  const problem = planProblem(models, provider, plan);
  if (problem) throw new ReviewError(problem.errorClass, problem.message);
}

/** An adapter that does not say how it is paid counts as paid by use. */
async function openProvider(adapter, provider) {
  const { route, unproven, quota, models } = await adapter.preflight();
  if (route !== 'subscription') throw new ReviewError('paid_route_blocked', `the ${provider} adapter did not prove that a subscription pays for this`);
  return { unproven, quota, available: models };
}

/** Ends the active provider when this process is told to stop. */
function watchSignals() {
  const watch = { adapter: null, interruptedBy: undefined };
  const onSignal = (signal) => { watch.interruptedBy ??= signal; watch.adapter?.close(); };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  signals.forEach((signal) => process.on(signal, onSignal));
  watch.stop = () => signals.forEach((signal) => process.off(signal, onSignal));
  return watch;
}

// --- Run records, locks and work directories ---------------------------------------------------------

function loadRun(root, job) {
  if (!/^[\w-]+$/.test(job.resume)) throw inputError('invalid run id');
  try {
    const previous = JSON.parse(fs.readFileSync(path.join(root, RUNS_DIR, `${job.resume}.json`), 'utf8'));
    if ((previous.kind ?? 'review') !== job.kind) throw inputError(`run ${job.resume} is not a ${job.kind} run`);
    if (!/^[\w-]+$/.test(previous.threadId || '')) throw inputError(`run ${job.resume} has no thread to resume`);
    return { ...previous, request: job.checkRequest(previous.request) };
  } catch (error) { throw error instanceof ReviewError ? error : inputError(`there is no readable record of run ${job.resume}`); }
}

/** One holder per name, such as a thread id. Returns the lock file. A lock without a running process was left by a killed run. */
function lockFile(root, name, busy = 'the thread is in use by another run') {
  const file = path.join(root, RUNS_DIR, `${name.replace(/[^\w-]/g, '_')}.lock`);
  const isRunning = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false; // 0 and negative numbers would address process groups
    try { return process.kill(pid, 0); } catch (error) { return error.code === 'EPERM'; }
  };
  const create = () => { try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return true; } catch { return false; } };
  if (create()) return file;
  if (!isRunning(Number(fs.readFileSync(file, 'utf8')))) {
    fs.rmSync(file, { force: true });
    if (create()) return file;
  }
  throw inputError(`${busy} (${file})`);
}

/**
 * A new private directory outside the repository. A resumed thread gets its old path back when that
 * path is free. An existing directory is never touched: the recorded path proves nothing about it.
 */
function openWorkDir(prefix, previous) {
  const parent = fs.realpathSync(os.tmpdir());
  const name = previous ? path.basename(previous) : '';
  if (previous && path.dirname(previous) === parent && name.startsWith(prefix) && /^\w{6}$/.test(name.slice(prefix.length))) {
    try { fs.mkdirSync(previous, { mode: 0o700 }); return previous; } catch { /* taken */ }
  }
  return fs.mkdtempSync(path.join(parent, prefix));
}

/** Also removes directories that a writing model made inaccessible. Returns false when something is left. */
function removeWorkDir(dir) {
  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  const unlock = (folder) => {
    fs.chmodSync(folder, 0o700);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) unlock(path.join(folder, entry.name));
  };
  try { remove(); return true; } catch { /* tried again below */ }
  try { unlock(dir); remove(); return true; } catch { return false; }
}

const newRecord = (job) => ({
  status: 'running', runId: null, kind: job.kind, ...job.emptyResult, sentFiles: [],
  model: null, plan: null, tokens: null, quota: null, resumed: false, outsideRead: false, toolCalls: [], skipped: [], warnings: [], wallSec: 0,
  startedAt: new Date().toISOString(), commands: [], declinedRequests: [], attempts: [],
});

// --- One model ---------------------------------------------------------------------------------------

/** What the job wants to send, checked against the access of its role. */
async function prepareWork(job, { role, access, ...options }) {
  const root = access === 'none' ? null : options.root;
  const prepare = (packageInPrompt) => job.prepare({ ...options, root, access, packageInPrompt });
  let work;
  try { work = await prepare(options.packageInPrompt); }
  catch (error) {
    if (error.errorClass !== 'input_error' || !options.packageInPrompt) throw error;
    await prepare(false); // throws again when the command is wrong; otherwise only the prompt of this provider is too small
    throw new ReviewError('too_large', error.message);
  }
  if (access === 'none' && work?.sentFiles?.length) throw inputError(`the role ${role} sends no project files`);
  if (access !== 'none' && !Array.isArray(work?.sentFiles)) throw new ReviewError('turn_failed', `the ${job.kind} job does not list its sentFiles`);
  return { ...work, sentFiles: work?.sentFiles ?? [] };
}

/** Preflight, then the job's own conversation in a new or resumed thread. */
async function converse(adapter, { job, root, provider, request, work, workDir, previous, models, record, onThread, save }) {
  const { unproven, quota, available } = await openProvider(adapter, provider);
  record.quota = { before: describeQuota(quota), after: null, credits: quota.credits };
  const piHost = job.host === 'pi';
  if (piHost && unproven) throw new ReviewError('paid_route_blocked', `Pi requires proof of the active agy subscription route: ${unproven}`);
  const planSettings = piHost ? { ...models, allowFreePlan: [] } : models;
  const requireCreditsOff = (current) => {
    if (isBase(provider) && current.credits !== false) throw new ReviewError('paid_route_blocked', 'Claude did not confirm usage credits are off; nothing can be sent on this route');
  };
  requireCreditsOff(quota);
  checkPlan(planSettings, provider, adapter.activity.plan);
  const family = { ...catalog.families[request.family], name: request.family };
  const alias = isBase(provider) ? request.family : null; // Claude Code itself resolves "opus" to its newest version
  const model = resolveModel(available, { family, model: previous?.model?.resolved || request.model || alias, effort: request.effort });
  const use = [models.providers[provider] ?? CLAUDE_LIMITS, { useReserve: isBase(provider) || job.useReserve(request), model }];
  checkQuota(quota, ...use);
  if (unproven) record.warnings.push(`${provider}: ${unproven}`);
  record.model = { family: request.family, requested: request.model, resolved: model, reported: null, effortSent: request.effort };
  const creditRisk = (now) => isBase(provider) && now.credits !== false
    ? new ReviewError('paid_route_blocked', 'Claude no longer confirms usage credits are off')
    : (now.credits ? quotaProblem(now, ...use) : undefined);
  const turn = { ...job.turn, model, effort: request.effort, onThread, creditRisk };

  let opening = 'first';
  if (previous) {
    // Without an earlier result there is nothing to compare with, whether or not the thread opens.
    const hasResult = previous.status === 'ok';
    try {
      await adapter.resume(previous.threadId, turn);
      record.resumed = true;
      if (hasResult) opening = 'resumed';
    } catch (error) {
      // Only a refusal of this thread justifies a new one, not a limit, a sign-in problem or a lost connection.
      if (!error.fromServer || ['quota', 'auth', 'paid_route_blocked'].includes(error.errorClass)) throw error;
      record.threadFallback = 'new_thread';
      if (hasResult) opening = 'new_thread';
    }
  }

  // The only way to the model: plan, quota and the whole text are checked every time. The first turn
  // uses the quota from just above; a later one, such as a correction, reads what the turns before it left.
  let asked = false;
  const ask = async (prompt) => {
    if (piHost) {
      const live = loadModels(root);
      const denied = providerProblem(live, provider, 'read');
      if (denied) throw new ReviewError(denied.errorClass, denied.message);
      checkPlan({ ...live, allowFreePlan: [] }, provider, adapter.activity.plan);
    } else checkPlan(planSettings, provider, adapter.activity.plan);
    if (asked) {
      const now = await adapter.quota();
      requireCreditsOff(now);
      checkQuota(now, ...use);
    }
    asked = true;
    checkSecretText(prompt, 'the prompt');
    record.sentFiles = work.sentFiles;
    save(); // before sending: this process can be killed at any time
    return adapter.run(prompt, turn);
  };
  const askFor = async (prompt, parse) => {
    const answer = await ask(prompt);
    try { return parse(answer); }
    catch (error) {
      return parse(await ask(`${error.message}. Return your answer again as one JSON object that matches this schema, and nothing else:\n${JSON.stringify(job.turn.schema)}`));
    }
  };
  return job.converse({ ask, askFor, opening, previous, request, work, packageInPrompt: adapter.constructor.packageInPrompt, workDir });
}

/** One run with one model and its record. With a `problem` nothing is started; the record says why. */
async function attempt({ job, root, role, access, models, previous, command, limits, deadline, watch }, { provider, request, problem }) {
  const started = Date.now();
  const record = newRecord(job);
  const locks = new Map();
  let save = () => {};
  let adapter;
  let workDir;
  try {
    const runId = `${record.startedAt.replace(/\D/g, '').slice(0, 14)}-${randomBytes(4).toString('hex')}`;
    const recordName = `${RUNS_DIR}/${runId}.json`;
    let recordsAreLocal = true;
    try { requireLocal(root, recordName); } catch { recordsAreLocal = false; }
    Object.assign(record, { role, warnings: [...models.warnings] });
    if (recordsAreLocal) {
      Object.assign(record, { runId, resumeOf: job.resume, request });
      fs.mkdirSync(path.join(root, RUNS_DIR), { recursive: true });
      save = () => fs.writeFileSync(path.join(root, recordName), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    }
    if (problem) throw new ReviewError(problem.errorClass, problem.message);
    if (!recordsAreLocal) throw inputError('.tl-telar/ must be ignored by git, because run records are stored there');

    const Adapter = loadAdapter(provider);
    if (!Adapter.access?.includes(access)) throw new ReviewError('unavailable', `Telar cannot give ${provider} "${access}" access yet`);
    const { packageInPrompt } = Adapter;
    const work = await prepareWork(job, { root, request, record, packageInPrompt, role, access });
    const onThread = (threadId) => {
      record.threadId = threadId;
      if (!locks.has(threadId)) locks.set(threadId, lockFile(root, threadId));
      save();
    };
    if (previous) onThread(previous.threadId);
    workDir = openWorkDir(`telar-${job.kind}-`, previous?.workDir);
    record.workDir = workDir;
    const cwd = (!packageInPrompt && access !== 'none' && await job.fill(workDir, work)) || workDir;
    let scratch;
    if (access === 'write') {
      if (cwd === workDir) throw new ReviewError('turn_failed', `the ${job.kind} job gives no copy of the project to write in`);
      scratch = path.join(workDir, 'tmp');
      fs.mkdirSync(scratch, { recursive: true });
    }
    save();

    const program = typeof command === 'function' ? command(provider, models) : command;
    adapter = new Adapter({ command: program, cwd, deadline, timing: limits, access, scratch });
    watch.adapter = adapter;
    if (watch.interruptedBy) throw new ReviewError('turn_failed', 'interrupted');
    Object.assign(record, await converse(adapter, { job, root, provider, request, work, workDir, previous, models, record, onThread, save }));
    record.status = 'ok';
  } catch (error) {
    const known = error instanceof ReviewError ? error : new ReviewError('turn_failed', `internal error: ${error.message}`);
    const advice = known.errorClass === 'secret_blocked' && job.secretAdvice ? `. ${job.secretAdvice}` : '';
    Object.assign(record, { status: 'error', errorClass: known.errorClass, error: watch.interruptedBy ? `interrupted by ${watch.interruptedBy}` : known.message + advice });
  }

  try {
    if (adapter) {
      const { commands, toolCalls, declinedRequests, reads, refusedReads = [], tokens, plan, reported, reroutedTo } = adapter.activity;
      Object.assign(record, { commands: commands.map(({ text }) => text), toolCalls, declinedRequests, tokens, plan });
      // Without project access the work directory is empty, so a local tool that ran has looked elsewhere, whether
      // or not its text shows a path (`env`). Such an answer may rest on what this role must not see.
      record.outsideRead = access === 'none' ? commands.some(({ refused }) => !refused)
        : findOutsideReads(commands.flatMap(({ text, cwd }) => (cwd ? [text, `cd ${cwd}`] : [text])), workDir);
      if (access === 'none' && record.outsideRead && record.status === 'ok') {
        Object.assign(record, job.emptyResult, { status: 'error', errorClass: 'outside_read', error: 'the model used a local tool, although this role gets no files and its work directory is empty' });
      }
      if (refusedReads.length) record.warnings.push(`${provider}: these reads were refused or failed: ${refusedReads.join('; ').slice(0, 1000)}`);
      const mainFile = access === 'read' && reads && MAIN_FILE[job.kind];
      if (mainFile && record.status === 'ok' && !reads.includes(path.join(workDir, mainFile))) {
        Object.assign(record, job.emptyResult, { status: 'error', errorClass: 'no_read', error: `the model did not read ${mainFile}, so its answer rests on nothing and does not count` });
      }
      if (record.model) Object.assign(record.model, { reported }, reroutedTo && { reroutedTo });
      if (record.quota && !watch.interruptedBy) record.quota.after = await adapter.quota(limits.quotaMs).then(describeQuota, () => null);
    }
  } finally {
    await adapter?.close();
    watch.adapter = null;
    if (workDir && !removeWorkDir(workDir)) record.warnings.push(`the work directory could not be removed: ${workDir}`);
    record.wallSec = Math.round((Date.now() - started) / 100) / 10;
    save();
    for (const file of locks.values()) fs.rmSync(file, { force: true });
  }
  return { record, save };
}

// --- One job -----------------------------------------------------------------------------------------

/** The role, its access, the settings and the Claude model that takes over: all that a fallback needs. */
function openJob(job) {
  let root = null;
  let outside;
  try { root = gitRoot(job.cwd); } catch (error) { outside = error; }
  const previous = root && job.resume ? loadRun(root, job) : null;
  const role = (previous ? previous.role : job.role) ?? job.roles[0];
  if (!job.roles.includes(role)) throw inputError(`the role must be one of: ${job.roles.join(', ')}`);
  const { access } = catalog.roles[role];
  if (outside && (job.resume || access !== 'none')) throw outside;
  const models = loadModels(root);
  return { root, previous, role, access, models, claude: resolveRole(models, role).claude };
}

/** The request and the models to try in order. Throws for a wrong command. */
function planRun(job, { root, previous, role, access, models }, limits) {
  const hostName = job.host ?? 'claude';
  if (!Object.hasOwn(HOSTS, hostName)) throw inputError(`the host must be one of: ${Object.keys(HOSTS).join(', ')}`);
  const insideClaude = INSIDE_CLAUDE.find((name) => process.env[name]);
  if (hostName !== 'claude' && insideClaude) {
    throw inputError(`the host cannot be ${hostName}, because ${insideClaude} is set: this runs inside Claude Code, which opens an agent of its own for Claude. Leave out --host. A real ${hostName} session that was started from Claude Code or from an editor terminal with its extension has to be started from another terminal`);
  }
  const host = HOSTS[hostName];
  if (!root) throw new ReviewError('unavailable', 'an external model is only used inside a git repository, because the run is recorded there');
  const { family, effort, model = null, writer, ...own } = previous ? previous.request
    : { ...job.newRequest(access === 'none' ? null : root), ...pick(job, ['family', 'effort', 'model', 'writer']) };
  const asksClaude = !isBase(host) && Object.hasOwn(catalog.families, family ?? '') && isBase(providerOf(family));
  if (hostName === 'pi') {
    if (asksClaude) throw new ReviewError('paid_route_blocked', 'Claude is not an external model on Pi');
    if (access === 'write') throw new ReviewError('paid_route_blocked', 'Pi does not dispatch external writers');
    if (family && providerOf(family) !== 'gemini') throw new ReviewError('host_model', 'Pi only dispatches an external Gemini model through agy');
  }
  if ((previous || family !== undefined) && !asksClaude && !externalFamilies().includes(family)) throw inputError(`unknown external model family: ${family}`);
  if (writer !== undefined && !providerOf(writer)) throw inputError(`unknown writer: ${writer}`);

  const resolved = resolveRole(models, role, { choice: family && { family, effort }, exclude: writer && providerOf(writer) });
  const chosen = hostName === 'pi' ? resolved.candidates.filter(({ provider }) => provider === 'gemini')
    : asksClaude ? [{ ...resolved.claude, provider: providerOf(family) }] : resolved.candidates;
  if (hostName === 'pi') {
    const denied = providerProblem(models, 'gemini', 'read');
    if (denied) throw new ReviewError(denied.errorClass, denied.message);
    if (!chosen.length) throw new ReviewError('unavailable', 'No eligible external model is assigned on Pi; no fallback will run');
  }
  let candidates = chosen.map((candidate) => ({
    ...candidate, problem: candidate.provider === host ? hostProblem(candidate) : candidate.problem, request: { ...own, family: candidate.family, effort: effort ?? candidate.effort, model, writer },
  }));
  if (model) candidates = candidates.slice(0, 1); // a full model name belongs to one family
  for (const candidate of candidates) {
    candidate.minTimeoutSec = limits.minTimeoutSec ?? loadAdapter(candidate.provider).minTimeoutSec;
    // Only a caller that names the model can know its minimum; one from the settings is skipped instead.
    if ((family || model) && job.timeout < candidate.minTimeoutSec) throw inputError(tooShort(candidate));
  }
  return { candidates, request: { ...own, model, writer } };
}

const hostProblem = ({ family, problem }) => (problem?.errorClass === 'same_family' ? problem : { errorClass: 'host_model',
  message: `${family} is a model of the host itself and is not started from here: open a fresh agent of your own for it. That is no independent review of what the host wrote` });

const tooShort = ({ family, minTimeoutSec }) => `--timeout must be at least ${minTimeoutSec} for ${family}`;

const pick = (object, keys) => Object.fromEntries(keys.filter((key) => object[key] !== undefined && object[key] !== null).map((key) => [key, object[key]]));

/** What the caller gets: the record without the parts that only matter on disk. */
function toResult({ startedAt, commands, declinedRequests, request, workDir, ...result }) { return result; }

/** Names the Claude model that takes over, unless the command is wrong. `request` is {} when there is none yet. */
function addFallback(record, { job, claude, request = {}, reason, asked = job.family }) {
  if (record.errorClass === 'input_error') return;
  if (job.host === 'pi') {
    record.warnings.push('no_independent_review: no external fallback is allowed on Pi');
    return;
  }
  // Another host reaches Claude only through this runner, so after Claude there is nobody, nor for a package with a secret.
  if ((job.host ?? 'claude') !== 'claude' && (record.errorClass === 'secret_blocked' || providerOf(asked ?? '') === 'claude')) {
    record.warnings.push(NOBODY_LEFT);
    return;
  }
  record.fallback = { family: claude?.family ?? null, effort: claude?.effort ?? null, reason };
  if (claude) record.warnings.push(...(job.fallbackWarnings?.(request) ?? []));
}

/** Why there is no time for this model, or undefined. */
function timeProblem(candidate, { job, deadline, last }) {
  if (job.timeout < candidate.minTimeoutSec) return { errorClass: 'timeout', message: tooShort(candidate) };
  const late = last && Date.now() + candidate.minTimeoutSec * 1000 >= deadline;
  return late ? { errorClass: 'timeout', message: `not enough time left for ${candidate.family}` } : undefined;
}

const describeAttempt = (family, { runId, status, errorClass, sentFiles, outsideRead, toolCalls }) => ({
  family, runId, status, ...(errorClass && { errorClass }), sentFiles, outsideRead, toolCalls,
});

async function runJob(job, { command, timing }) {
  const deadline = Date.now() + job.timeout * 1000;
  const limits = { ...TIMING, ...timing };
  const watch = watchSignals();
  try {
    let opened;
    let plan;
    try {
      opened = openJob(job);
      plan = planRun(job, opened, limits);
    } catch (error) {
      const { errorClass = 'turn_failed', message } = error;
      const record = { ...newRecord(job), status: 'error', errorClass, error: message };
      if (opened) {
        Object.assign(record, { role: opened.role, warnings: [...opened.models.warnings] });
        addFallback(record, { job, claude: opened.claude, reason: errorClass });
      }
      return toResult(record);
    }
    const context = { ...opened, job, command, limits, deadline, watch };
    const skipped = [];
    const attempts = [];
    const warnings = new Set();
    let last;
    for (const candidate of plan.candidates) {
      let problem = candidate.problem ?? timeProblem(candidate, { job, deadline, last });
      if (!problem) {
        last = await attempt(context, candidate);
        attempts.push(describeAttempt(candidate.family, last.record));
        last.record.warnings.forEach((warning) => warnings.add(warning));
        if (last.record.status === 'ok') break;
        problem = { errorClass: last.record.errorClass, message: last.record.error };
      }
      skipped.push({ family: candidate.family, errorClass: problem.errorClass, error: problem.message });
      if (watch.interruptedBy || NO_NEXT_MODEL.includes(problem.errorClass)) break;
    }
    if (!last) {
      const [first] = plan.candidates;
      const problem = skipped[0] ? { errorClass: skipped[0].errorClass, message: skipped[0].error } : { errorClass: 'not_enabled', message: `the settings name no external model for the role ${opened.role}` };
      last = await attempt(context, { request: plan.request, ...first, problem });
    }

    const { record, save } = last;
    Object.assign(record, { skipped, attempts, warnings: [...new Set([...warnings, ...record.warnings])] });
    if (record.status !== 'ok' && !watch.interruptedBy) {
      const reason = skipped.map(({ family, errorClass }) => `${family}: ${errorClass}`).join(', ') || record.errorClass;
      addFallback(record, { job, claude: opened.claude, request: plan.request, reason, asked: plan.candidates[0]?.family });
    }
    save();
    return toResult({
      ...record,
      sentFiles: [...new Set(attempts.flatMap(({ sentFiles }) => sentFiles))].sort(),
      outsideRead: attempts.some(({ outsideRead }) => outsideRead),
      toolCalls: attempts.flatMap(({ toolCalls }) => toolCalls),
    });
  } finally { watch.stop(); }
}

/** What an account offers, without sending content. Used by `tl-telar-models.js check`. */
async function probeProvider(provider, models, { command, timing }) {
  const watch = watchSignals();
  const cwd = openWorkDir('telar-check-');
  const seen = {};
  try {
    const Adapter = loadAdapter(provider);
    const program = typeof command === 'function' ? command(provider, models) : command;
    watch.adapter = new Adapter({ command: program, cwd, deadline: Date.now() + PROBE_MS, timing: { ...TIMING, ...timing }, access: 'none' });
    const { unproven, quota, available } = await openProvider(watch.adapter, provider).finally(() => { seen.plan = watch.adapter.activity.plan; });
    if (unproven) seen.unproven = unproven;
    const families = externalFamilies().filter((name) => catalog.families[name].provider === provider);
    const newest = (name) => { try { return resolveModel(available, { family: { ...catalog.families[name], name }, effort: 'high' }); } catch { return null; } };
    Object.assign(seen, { quota: describeQuota(quota), credits: quota.credits, models: Object.fromEntries(families.map((name) => [name, newest(name)])) });
    checkPlan(models, provider, seen.plan);
    checkQuota(quota, models.providers[provider], { useReserve: true, model: null }); // without the limits of single models
  } catch (error) {
    seen.problem = { errorClass: error.errorClass ?? 'unavailable', message: watch.interruptedBy ? `interrupted by ${watch.interruptedBy}` : error.message };
  } finally {
    await watch.adapter?.close();
    fs.rmSync(cwd, { recursive: true, force: true });
    watch.stop();
  }
  return seen;
}

/** One JSON value, also when the model put it in a fenced block. */
function parseJson(text) {
  try { return JSON.parse(text.trim().replace(/^```(?:json)?\n([\s\S]*)\n```$/, '$1')); }
  catch { throw new ReviewError('bad_output', 'the answer is not JSON'); }
}

module.exports = { HOSTS, runJob, probeProvider, installedProgram, parseJson, resolveModel, findOutsideReads, lockFile, RUNS_DIR, PRECONDITIONS };
