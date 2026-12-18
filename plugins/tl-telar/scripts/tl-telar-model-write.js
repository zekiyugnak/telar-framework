#!/usr/bin/env node
'use strict';
/**
 * Lets an external model write code in a copy of the project and hands the result back as a patch.
 * Run with --help for the usage.
 *
 * The model never works in the project itself. It gets a copy outside of it, without secrets, links,
 * repository data and files that git does not track; afterwards the files are compared, checked and turned
 * into .tl-telar/runs/<id>.patch. A run that fails for any reason leaves no patch and no change. Nothing is
 * applied, staged, committed or pushed here: --apply is a separate command that writes to the working tree only.
 *
 * Off by default. The owner turns the provider on in ~/.telar/models.json and allows "write" for the
 * project in .tl-telar/models.json, which git must ignore. "read" does not include it.
 *
 * Known limits, also for the documentation:
 *   - The model can read files outside the project. The sandbox stops writing and the network, not
 *     reading, and whatever the model reads goes to its provider. `outsideRead` is a hint, not a guard.
 *   - Codex runs a command that one of its own allow rules matches (*.rules, for example in ~/.codex/rules)
 *     outside the sandbox, and its App Server has no setting against that. So writing does not start while
 *     there is such a rule. A CODEX_HOME of its own, with its own sign-in and without rules, is a way out.
 *   - The check for files with a second name (hard links) is a hint as well. It looks at the copy after the
 *     turn, so a link that was removed again before the end is not seen.
 *   - Dependencies are not installed in the copy, so the model may be unable to run the tests.
 *   - A process that the model starts in a session of its own can outlive the run, see stdio-rpc.js. It keeps
 *     its sandbox, and the only directories it may write to are removed.
 *   - Running the tests on an applied patch executes the model's code outside of any sandbox. That is
 *     why a fresh Opus reads the patch first (`reviewRequired`). --reviewed-by records that the caller says
 *     so. Nothing here can prove it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { inputError, gitRoot, requireLocal, checkPath, checkEncrypted, readRegular, readRequiredText } = require('./tl-telar-review-package');
const { HOSTS, runJob, installedProgram, lockFile, RUNS_DIR, PRECONDITIONS } = require('./tl-telar-model-run');
const { checkScope, collectCopy, writeFiles, compareCopy, checkChanges, buildPatch, describeChanges, applyPatch, revertPatch, replaceFile, digest, MAX_FILES, MAX_PATCH_BYTES } = require('./tl-telar-write-package');
const { ReviewError } = require('./providers/stdio-rpc');

const DEFAULT_TIMEOUT_SEC = 1800;
const MAX_TIMEOUT_SEC = 3600;
const MAX_SUMMARY_CHARS = 4000;
const MAX_LISTED = 50;
const REVIEWER = 'opus';
const DECLARATION = `reviewedBy is what the caller of --apply declared. It is not proof that ${REVIEWER} read the patch.`;

const USAGE = `Usage: tl-telar-model-write.js --task <file> --scope <path> [--scope <path>]...
         [--family <family>] [--model <full name>] [--effort <effort>] [--timeout <seconds>]
         [--host ${Object.keys(HOSTS).join('|')}]
       tl-telar-model-write.js --resume <run-id> [--task <file>] [--timeout <seconds>] [--host ...]
       tl-telar-model-write.js --apply <run-id> --reviewed-by ${REVIEWER}
       tl-telar-model-write.js --revert <run-id>

An external model does the task in a copy of the project. The result is a patch in ${RUNS_DIR}/<run-id>.patch
and JSON on standard output. The project does not change until --apply. Order: run, a fresh Opus reads
the patch, --apply, tests, and --revert if needed. Neither command touches the index, a commit or a branch.

--scope        a file or directory that may change; required. A directory covers only ordinary source files.
               Everything that could run or take effect by itself needs an entry with its exact name:
               configuration, manifests, lock files, CI, data and text files, names that start with a dot,
               executable files, database migrations, and all files below scripts, bin, ci, build, hooks,
               agents, skills or commands. A file that git does not track is only copied when it has an
               entry as well. An ignore file (.gitignore) can never change.
--resume       continues the thread of an earlier run in a new copy of the project as it is now. --task
               replaces the task, for example with review findings. New files of an applied earlier run are
               copied too, as long as nobody changed them; otherwise --revert that run first.
--reviewed-by  required for --apply: you declare that a fresh Opus has read this patch. This is recorded as
               your declaration; it is not checked and proves nothing.
--revert       brings the old contents and permissions back, also after an --apply that was interrupted.
               They are kept in ${RUNS_DIR}/<run-id>.before/ until then. An interruption can leave files named
               .telar-*.tmp next to the files of the patch; --revert removes them.
--timeout      up to ${MAX_TIMEOUT_SEC} (default ${DEFAULT_TIMEOUT_SEC}); start the command in the background.
--host         who runs Telar (default claude). The models of the host itself are never started from here.

Off by default: needs {"providers":{"codex":{"enabled":true}}} in ~/.telar/models.json and
{"allow":{"codex":["write"]}} in .tl-telar/models.json of the project, which git must ignore.

Warning: the model cannot write outside its copy, but it CAN READ files outside the project, and what
it reads goes to its provider. Do not allow "write" on a machine where that is not acceptable.
Codex runs commands that match its own allow rules (*.rules) outside its sandbox. Writing does not start
while there is such a rule.

Exit codes: 0 done, 2 the run failed, 3 a precondition failed.
`;

const recordName = (id) => `${RUNS_DIR}/${id}.json`;
const patchName = (id) => `${RUNS_DIR}/${id}.patch`;
const backupName = (id) => `${RUNS_DIR}/${id}.before`;

// --- Prompt ------------------------------------------------------------------------------------------

function buildPrompt({ task, scope }, previous) {
  return [
    'You are changing code in a copy of a project. The current directory is that copy. Your work is handed back as the difference between the files before and after.',
    previous && 'There was an earlier attempt at this. The copy is new and shows the project as it is now; changes of yours that were not taken over are missing from it, so make them again where they are still right.',
    `## Task\n\n${task}`,
    `## What you may change\n\nOnly these paths, and the ordinary source files below them if they are directories:\n\n${scope.map((name) => `- ${name}`).join('\n')}`,
    `## Rules

- One change outside these paths refuses the whole work. So does a link of any kind, a binary file, a changed file permission, a new executable file, a changed .gitignore, a password or key, more than ${MAX_FILES} changed files or a difference of more than ${MAX_PATCH_BYTES / 1000} KB.
- The same applies to every file that could run or take effect by itself, unless the list above names the file itself: configuration, manifests, lock files, CI, data and text files, names that start with a dot, executable files, database migrations, and files below scripts, bin, ci, build, hooks, agents, skills or commands.
- A file cannot become a directory, nor a directory a file, and two names must not differ only in upper and lower case.
- Use nothing outside the current directory: do not read other files of this computer. There is no internet.
- Dependencies are not installed and cannot be. Run the checks that work without them, and say which ones you could not run. Put temporary files into $TMPDIR.
- Secrets, binary files, links and files that git does not track are missing from the copy. If the task needs one, say so and do not invent it.
- This is not a git repository. Do not create one.
- Make the smallest change that does the task, in the style of the code around it.
- Do not ask questions. End with a short summary: what you changed, what you ran with which result, and what is left open.`,
  ].filter(Boolean).join('\n\n');
}

// --- Run ---------------------------------------------------------------------------------------------

/** Applied to new requests and to stored ones: a run record is a local file that anyone here can edit. */
function checkRequest(request, options) {
  const task = options.resume && options.task ? readTask(gitRoot(options.cwd), options.task) : request.task;
  if (typeof task !== 'string' || !task.trim()) throw inputError('the task is empty');
  return { ...request, task, scope: checkScope(request.scope) };
}

function readTask(root, file) {
  const name = checkPath(file);
  checkEncrypted(root, [name]);
  return readRequiredText(root, name);
}

/**
 * The files that the resumed run and the runs before it in the same thread made: path -> { digests, appliedBy }.
 * git does not track them yet, so collectCopy needs this to tell them from the private files of the user.
 * `digests` are all contents that those runs recorded; `appliedBy` is the newest of them whose patch is applied.
 */
function createdEarlier(root, runId) {
  const known = new Map();
  const seen = new Set();
  let id = runId;
  while (typeof id === 'string' && /^[\w-]+$/.test(id) && !seen.has(id)) {
    seen.add(id);
    let record;
    try { record = JSON.parse(readRegular(root, recordName(id)).toString('utf8')); } catch { break; }
    for (const { path: name, change, before, after } of Array.isArray(record?.files) ? record.files : []) {
      if (!known.has(name)) known.set(name, { digests: new Set(), appliedBy: null, added: false });
      const file = known.get(name);
      [before, after].filter(Boolean).forEach((value) => file.digests.add(value));
      if (record.applied) file.appliedBy ??= id;
      if (change === 'added') file.added = true;
    }
    id = record?.resumeOf;
  }
  return new Map([...known].filter(([, file]) => file.added));
}

function prepare({ root, request, record }) {
  const copy = collectCopy(root, request.scope, createdEarlier(root, record.resumeOf));
  Object.assign(record, { scope: request.scope, notCopied: copy.notCopied });
  return { ...copy, root, record, sentFiles: [...copy.files.keys()] };
}

function fill(dir, { files }) {
  const tree = path.join(dir, 'tree');
  writeFiles(tree, files);
  return tree;
}

/** One turn. The patch is written last, so that a run that stops earlier leaves none. */
async function converse({ ask, previous, request, work, workDir }) {
  const { root, record, files, notCopied } = work;
  record.summary = (await ask(buildPrompt(request, previous))).slice(0, MAX_SUMMARY_CHARS); // kept when the patch is refused
  const { changes, ignored } = compareCopy(root, path.join(workDir, 'tree'), { files, notCopied });
  record.ignored = ignored;
  if (!changes.length) throw new ReviewError('no_change', 'the model changed no file; see its summary');
  let patch;
  try {
    checkChanges(root, changes, { scope: request.scope, copy: { files, notCopied } });
    patch = buildPatch(changes);
  } catch (error) {
    record.rejected = error.rejected ?? [];
    throw error;
  }
  const name = patchName(record.runId);
  requireLocal(root, name);
  fs.writeFileSync(path.join(root, name), patch, { flag: 'wx', mode: 0o600 });
  return {
    writer: request.family, patch: name, patchSha256: digest(patch), files: describeChanges(changes), reviewRequired: REVIEWER, reviewed: false, applied: false,
    nextStep: `This patch is NOT reviewed and NOT applied; the project is unchanged. A fresh Opus has to read ${name} first. Only then: --apply ${record.runId} --reviewed-by ${REVIEWER}`,
  };
}

/** Long lists stay in the run record; the caller gets their size and what matters of them. */
function shorten({ sentFiles = [], attempts = [], notCopied = [], ignored = [], files = [], ...result }) {
  const pathsOf = (list) => list.slice(0, MAX_LISTED).map((file) => file.path);
  const untracked = notCopied.filter((file) => file.untracked);
  return {
    ...result, files, deleted: files.filter(({ change }) => change === 'deleted').map((file) => file.path),
    copiedFiles: sentFiles.length, notCopiedFiles: notCopied.length, secretsNotCopied: pathsOf(notCopied.filter(({ secret }) => secret)),
    untrackedFilesNotCopied: untracked.length, untrackedNotCopied: pathsOf(untracked),
    ignoredFiles: ignored.length, ignored: ignored.slice(0, MAX_LISTED),
    attempts: attempts.map(({ sentFiles: sent, ...attempt }) => attempt),
  };
}

/** Runs one write job. Never throws for a failed run. `command` and the result are those of runJob, see shorten. */
async function write(options, { command, timing }) {
  const { cwd, timeout, resume, family, effort, model, host } = options;
  return shorten(await runJob({
    kind: 'write', roles: ['implementer'], cwd, timeout, resume, family, effort, model, host, turn: {},
    emptyResult: {
      writer: null, summary: null, patch: null, patchSha256: null, files: [], scope: [], rejected: [], notCopied: [], ignored: [],
      reviewRequired: null, reviewed: false, applied: false, nextStep: null,
    },
    newRequest: (root) => {
      if (!options.task) throw inputError('--task is required');
      return checkRequest({ task: readTask(root, options.task), scope: options.scope }, options);
    },
    checkRequest: (request) => checkRequest(request, options),
    useReserve: () => false, // the rest of the quota is kept for reviews of risky work
    prepare, fill, converse,
  }, { command, timing }));
}

// --- Apply and revert --------------------------------------------------------------------------------

/** The record and patch of a finished run. Both are local files that anyone here can edit, so nothing in them is trusted. */
function loadPatch(root, id) {
  if (!/^[\w-]+$/.test(id)) throw inputError('invalid run id');
  for (const name of [recordName(id), patchName(id), backupName(id)]) requireLocal(root, name);
  let record;
  try { record = JSON.parse(readRegular(root, recordName(id)).toString('utf8')); } catch { throw inputError(`there is no readable record of run ${id}`); }
  if (record?.kind !== 'write') throw inputError(`run ${id} is not a write run`);
  if (record.status !== 'ok') throw inputError(`run ${id} did not finish, so it has no patch`);
  const patch = readRegular(root, patchName(id));
  if (!patch || digest(patch) !== record.patchSha256) throw inputError(`the patch of run ${id} is missing or was changed after the run`);
  const isDigest = (value) => value === null || /^[0-9a-f]{64}$/.test(value);
  const { files } = record;
  const valid = Array.isArray(files) && files.length && new Set(files.map((file) => file.path)).size === files.length
    && files.every(({ path: name, before, after }) => typeof name === 'string' && checkPath(name) === name && isDigest(before) && isDigest(after) && before !== after);
  if (!valid) throw inputError(`the record of run ${id} is damaged`);
  return { record, patch, files, scope: checkScope(record.scope) };
}

/**
 * `action` is "apply" or "revert". Throws when the action did not succeed; the message says what was
 * written. Once the files are changed it always returns, with a warning when the record could not be updated.
 */
function settle(cwd, id, action, { reviewedBy } = {}) {
  const reverse = action === 'revert';
  if (!reverse && reviewedBy !== REVIEWER) {
    throw inputError(`--apply needs --reviewed-by ${REVIEWER}: let a fresh Opus read the patch first, and then declare it. Nothing was written`);
  }
  const root = gitRoot(cwd);
  const { record, patch, files, scope } = loadPatch(root, id);
  const lock = lockFile(root, 'apply', 'another --apply or --revert is running');
  try {
    const backup = path.join(root, backupName(id));
    const warnings = reverse ? revertPatch(root, { files, scope, backup }) : applyPatch(root, { patch, files, scope, backup });
    const at = new Date().toISOString();
    Object.assign(record, reverse ? { applied: null, reviewed: false, revertedAt: at } : { applied: { at, reviewedBy, declaration: DECLARATION } });
    // In one step as well: without a readable record there would be no --revert.
    try { replaceFile(path.join(root, recordName(id)), { content: `${JSON.stringify(record, null, 2)}\n`, mode: 0o600 }, `${id}.json.${process.pid}.tmp`); }
    catch (error) { warnings.push(`the files of the project WERE changed by this ${action}, but the run record could not be updated (${error.message})`); }
    return {
      status: 'ok', action, runId: id, filesChanged: true, writer: record.writer, files: files.map(({ path: name, change }) => ({ path: name, change })),
      ...(!reverse && { reviewRequired: REVIEWER, reviewedBy, declaration: DECLARATION, oldContents: backupName(id) }), warnings,
    };
  } finally { try { fs.rmSync(lock, { force: true }); } catch { /* a lock of an ended process does not count */ } }
}

// --- CLI ---------------------------------------------------------------------------------------------

function parseCli(argv) {
  const text = { type: 'string' };
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: {
      task: text, scope: { type: 'string', multiple: true }, family: text, model: text, effort: text, timeout: text, resume: text, apply: text, revert: text, 'reviewed-by': text, host: text,
    } }));
  } catch (error) { throw inputError(error.message); }
  const { timeout = String(DEFAULT_TIMEOUT_SEC), 'reviewed-by': reviewedBy, ...options } = values;
  const given = Object.keys(values);
  if (values.apply !== undefined && given.some((name) => !['apply', 'reviewed-by'].includes(name))) throw inputError('--apply takes the run id and --reviewed-by, nothing else');
  if (values.revert !== undefined && given.length > 1) throw inputError('--revert takes nothing but the run id');
  if (reviewedBy !== undefined && values.apply === undefined) throw inputError('--reviewed-by belongs to --apply');
  if (!/^[1-9]\d*$/.test(timeout) || Number(timeout) > MAX_TIMEOUT_SEC) throw inputError(`--timeout must be 1 to ${MAX_TIMEOUT_SEC} seconds`);
  if (values.resume !== undefined && given.some((name) => !['resume', 'task', 'timeout', 'host'].includes(name))) throw inputError('--resume repeats the settings of the earlier run; only --task, --timeout and --host can be added');
  return { ...options, reviewedBy, timeout: Number(timeout), cwd: process.cwd() };
}

async function main() {
  if (process.argv.includes('--help')) { process.stdout.write(USAGE); return; }
  let result;
  try {
    const options = parseCli(process.argv.slice(2));
    if (options.apply !== undefined) result = settle(options.cwd, options.apply, 'apply', options);
    else if (options.revert !== undefined) result = settle(options.cwd, options.revert, 'revert');
    else result = await write(options, { command: installedProgram });
  } catch (error) {
    if (!(error instanceof ReviewError)) throw error;
    result = { status: 'error', errorClass: error.errorClass, error: error.message, ...(error.rejected && { rejected: error.rejected }) };
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.status !== 'ok') process.exitCode = [...PRECONDITIONS, 'conflict'].includes(result.errorClass) ? 3 : 2;
}

module.exports = { write, settle };
if (require.main === module) main();
