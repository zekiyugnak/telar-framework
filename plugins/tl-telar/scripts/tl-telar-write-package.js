'use strict';
/**
 * The files behind tl-telar-model-write.js: the copy of the project that an external model may change,
 * the difference between that copy and the project, the checks on it, and applying and reverting a patch.
 *
 * What the model says about its work is never used. The difference comes from comparing files, against
 * contents that stayed in this process. One forbidden change refuses the whole patch; nothing is
 * taken out of it silently.
 */

const { spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inputError, checkPath, readRegular, checkSecretName, isSecretFilter, findSecretText } = require('./tl-telar-review-package');
const { ReviewError } = require('./providers/stdio-rpc');

const MAX_FILES = 30;
const MAX_PATCH_BYTES = 400_000;
const MAX_FILE_BYTES = 5_000_000;
const MAX_COPY_BYTES = 200_000_000;
const MAX_TREE_ENTRIES = 200_000;
const GIT_TIMEOUT_MS = 60_000;

// Neither copied nor accepted back: repository data, Telar's own state and the settings of agents.
const PROTECTED = ['.git', '.tl-telar', '.claude', '.codex', '.agents'];

// A directory in the scope covers only files that do nothing until other code uses them. All others can
// run or take effect by themselves (manifests, configuration, CI, hooks, instructions of agents, build
// scripts, database migrations), and that list has no end. So this one names what is allowed.
const SOURCE = /\.([cm]?[jt]sx?|vue|svelte|astro|css|s[ac]ss|less|html?|graphql|gql|proto|py|rs|go|java|kt|swift|mm?|c|h|cc|cpp|hpp|cs|dart|rb|php|scala|ex|lua)$/;
const SPECIAL_DIRECTORIES = ['agents', 'skills', 'commands', 'hooks', 'githooks', 'git-hooks', 'workflows', 'scripts', 'bin', 'ci', 'build', 'alembic'];
// Database migrations in any language: migrations, migration, migrate, post_migrate, db-migrations.
const MIGRATIONS = /(^|[-_.])migrat(e|ions?)$/;
// Source files by name, but a tool runs or loads them without being asked.
const SPECIAL_FILES = [
  /^webpack\.\w+\.\w+$/, /^setup[-_]?(tests?|proxy)\./,
  /\.(config|conf|setup|workspace)\.\w+$/, /^(gulpfile|gruntfile|dangerfile|rakefile|fastfile|package|extconf)\.\w+$/,
  /^(noxfile|fabfile|tasks|manage|conftest|sitecustomize|usercustomize)\.py$/, /^(build|setup|install|preinstall|postinstall|prepare|release|deploy)\.\w+$/,
];

const fold = (name) => name.normalize('NFKC').toLowerCase();
const digest = (content) => createHash('sha256').update(content).digest('hex');
const isProtected = (name) => fold(name).split('/').some((part) => PROTECTED.includes(part));
// Never, not even by name: a changed ignore file can put .tl-telar/ and secrets in front of `git add`, and --revert needs .tl-telar/ ignored.
const isIgnoreFile = (name) => fold(path.posix.basename(name)) === '.gitignore';
const isBelow = (name, parent) => parent === '.' || name === parent || name.startsWith(`${parent}/`);
const inScope = (name, scope) => scope.some((entry) => isBelow(name, entry));
const isText = (content) => !content.includes(0) && Buffer.from(content.toString('utf8')).equals(content);
const hasSecretName = (name) => { try { checkSecretName(name); return false; } catch { return true; } };
/** src/a/b.js -> src, src/a */
const parentsOf = (name) => name.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));

function isOrdinarySource(name) {
  const parts = fold(name).split('/');
  const file = parts.at(-1);
  return !parts.some((part) => part.startsWith('.')) && !parts.slice(0, -1).some((part) => SPECIAL_DIRECTORIES.includes(part) || MIGRATIONS.test(part))
    && SOURCE.test(file) && !SPECIAL_FILES.some((pattern) => pattern.test(file));
}

// --- Git -------------------------------------------------------------------------------------------

/** Returns the raw output. `input` goes to stdin. Any status outside `accept` is an error. */
function git(cwd, args, { input, accept = [0], env = {} } = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const out = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args],
    { cwd, env: { ...inherited, ...env }, input: input ?? '', maxBuffer: 256 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (out.error || !accept.includes(out.status)) throw new ReviewError('turn_failed', `git ${args[0]} failed: ${out.error ? out.error.code : out.stderr.toString().split('\n')[0]}`);
  return out.stdout;
}

/** Git in a private directory, so that neither the project nor the user's configuration has an effect. */
const privateGit = (dir) => (args, options) => git(dir, args, {
  ...options, env: { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: path.dirname(dir) },
});

function inPrivateDir(work) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'telar-patch-'));
  try { return work(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const splitNames = (output) => output.toString('utf8').split('\0').filter(Boolean);
const joinNames = (names) => names.map((name) => `${name}\0`).join('');

/** Those of the names that git ignores in the project. Git answers 1 when there is none. */
const ignoredBy = (root, names) => new Set(names.length ? splitNames(git(root, ['check-ignore', '-z', '--stdin'], { input: joinNames(names), accept: [0, 1] })) : []);

/** Files with a git filter that may encrypt them: plain text in the working tree, but secret for the repository. */
function encryptedIn(root, names) {
  const fields = git(root, ['check-attr', '-z', '--stdin', 'filter'], { input: joinNames(names) }).toString('utf8').split('\0'); // path, attribute, value, ...
  return new Set(fields.filter((name, i) => i % 3 === 0 && name && isSecretFilter(fields[i + 2])));
}

// --- Scope and copy --------------------------------------------------------------------------------

/** Files and directories that may change. Existing or not; a directory covers the ordinary source files below it. */
function checkScope(names) {
  if (!Array.isArray(names) || !names.length) throw inputError('--scope is required');
  return names.map((name) => {
    const entry = checkPath(name).replace(/\/+$/, '');
    if (isProtected(entry) || isIgnoreFile(entry)) throw inputError(`--scope cannot contain ${entry}`);
    checkSecretName(entry);
    return entry;
  });
}

/** Throws when a parent of the path, as far as it exists, is not a real directory of the project. */
function checkParents(root, name) {
  for (const parent of parentsOf(name)) {
    const stat = fs.lstatSync(path.join(root, parent), { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) throw inputError(`${parent} is not a directory of the project`);
  }
}

function checkScopeIn(root, scope) {
  for (const name of scope.filter((entry) => entry !== '.')) {
    checkParents(root, name);
    if (fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isSymbolicLink()) throw inputError(`--scope is a symbolic link: ${name}`);
  }
  const [ignored] = ignoredBy(root, scope.filter((entry) => entry !== '.'));
  if (ignored) throw inputError(`git ignores ${ignored}, so a change there could not be handed back`);
}

/**
 * Whether an untracked file is one that an earlier run made, with the content that this run recorded.
 * Throws when it belongs to an applied patch and was changed since: the model would work without it.
 */
function isAsWritten(root, name, created) {
  if (!created) return false;
  const content = readRegular(root, name);
  if (content && created.digests.has(digest(content))) return true;
  if (!created.appliedBy) return false; // somebody else's file with the same name
  throw inputError(`${name} was added by the applied run ${created.appliedBy} and is not as that run left it, so the model would not see it. Run --revert ${created.appliedBy} first (it needs the content of the patch, so undo the later change before that), or keep the file by adding it to git, and then resume again`);
}

/**
 * The text files that git tracks, as they are in the working tree, the untracked ones that the scope
 * names exactly, and those that earlier runs of the same thread made and nobody changed since.
 * `created`: path -> { digests, appliedBy } of the files that those runs made.
 * files: path -> { content, executable }. notCopied: [{ path, reason, secret, untracked }].
 * A secret inside the scope stops the job, because the model would work without knowing about it.
 */
function collectCopy(root, scope, created = new Map()) {
  checkScopeIn(root, scope);
  const list = (...args) => splitNames(git(root, ['ls-files', '-z', ...args])).map((name) => name.replace(/\/$/, ''));
  const tracked = new Set(list('--cached'));
  const names = [...new Set([...tracked, ...list('--others', '--exclude-standard')])];
  const encrypted = encryptedIn(root, names);
  const files = new Map();
  const spelled = new Map(); // folded path of a file or directory -> the spelling that is in the copy
  const notCopied = [];
  let bytes = 0;
  for (const name of names.sort()) {
    const leaveOut = (reason, flags = {}) => {
      if (flags.secret && inScope(name, scope)) throw new ReviewError('secret_blocked', `${name} is in the scope (${reason})`);
      if (scope.includes(name)) throw inputError(`--scope names ${name}, which cannot be copied: ${reason}`);
      notCopied.push({ path: name, reason, ...flags });
    };
    const secret = { secret: true };
    const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (!stat) continue; // deleted in the working tree
    if (isProtected(name)) leaveOut('repository, Telar or agent settings');
    else if (hasSecretName(name)) leaveOut('secret name: the file NAME matches a rule for secret files; its content was not read', secret);
    else if (encrypted.has(name)) leaveOut('git filter that may encrypt it', secret);
    else if (!tracked.has(name) && !scope.includes(name) && !(inScope(name, scope) && isAsWritten(root, name, created.get(name)))) leaveOut('not tracked by git', { untracked: true });
    else if (stat.isSymbolicLink()) leaveOut('symbolic link');
    else if (stat.isDirectory()) leaveOut('nested repository or submodule');
    else if (stat.size > MAX_FILE_BYTES) leaveOut('too large');
    else {
      const content = readRegular(root, name);
      const kind = content && isText(content) && findSecretText(content.toString('utf8'));
      if (!content) leaveOut('not a readable regular file inside the project');
      else if (!isText(content)) leaveOut('binary or not UTF-8');
      else if (kind) leaveOut(kind, secret);
      else {
        for (const part of [...parentsOf(name), name]) {
          const other = spelled.get(fold(part)) ?? part;
          if (other !== part) throw new ReviewError('unavailable', `the project has ${JSON.stringify(other)} and ${JSON.stringify(part)}, which differ only in upper and lower case or in their Unicode form; Telar cannot make a copy of it`);
          spelled.set(fold(part), part);
        }
        files.set(name, { content, executable: Boolean(stat.mode & 0o100) });
        bytes += content.length;
        if (bytes > MAX_COPY_BYTES) throw new ReviewError('too_large', `the project has more than ${MAX_COPY_BYTES / 1e6} MB of text files to copy`);
      }
    }
  }
  return { files, notCopied };
}

function writeFiles(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, { content, executable }] of files) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { flag: 'wx', mode: executable ? 0o755 : 0o644 });
  }
}

// --- Difference ------------------------------------------------------------------------------------

/**
 * path -> { size, executable, linked }, or { problem } for anything that is not a plain file. Follows no
 * symbolic link. `linked`: the file has another name, and `outside`: one that is not in this directory. The
 * model can write to a file outside its copy through a second name inside it, and the sandbox would not see that.
 * This is only a hint, not a guard: it looks at the number of names after the turn. A second name that was
 * removed again before the end leaves no trace, and whatever was written through it has already happened.
 */
function listTree(dir) {
  const found = new Map();
  const links = new Map(); // file id -> number of its names in this directory
  const walk = (folder, prefix) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) { walk(path.join(folder, entry.name), `${name}/`); continue; }
      const stat = fs.lstatSync(path.join(folder, entry.name));
      const id = `${stat.dev}:${stat.ino}`;
      links.set(id, (links.get(id) ?? 0) + 1);
      if (stat.isFile()) found.set(name, { size: stat.size, executable: Boolean(stat.mode & 0o100), names: stat.nlink, id });
      else found.set(name, { problem: stat.isSymbolicLink() ? 'symbolic link' : 'not a regular file' });
      if (found.size > MAX_TREE_ENTRIES) throw new Error('it holds too many files');
    }
  };
  walk(dir, '');
  for (const file of found.values()) if (file.names > 1) Object.assign(file, { linked: true, outside: file.names > links.get(file.id) });
  return found;
}

const LINKED = 'hard link: possible escape, because writing to it also changes the other file, which can lie outside the copy';

/**
 * What the model changed: changes [{ path, before, after }] with { content, executable } or null on each
 * side, or { problem } as `after`. New files that the project's git ignores, such as caches of a test run,
 * are not part of the change; `ignored` lists them. Every file is read once, and only here.
 */
function compareCopy(root, dir, { files, notCopied }) {
  let found;
  let ignored;
  try {
    found = listTree(dir);
    // git cannot look up a path below a file; checkChanges refuses it.
    const fresh = [...found.keys()].filter((name) => !files.has(name) && !parentsOf(name).some((parent) => files.has(parent)));
    ignored = ignoredBy(root, fresh.filter((name) => !notCopied.some((entry) => isBelow(name, entry.path))));
  } catch (error) { throw new ReviewError('patch_rejected', `the changed copy cannot be read: ${error.message}`); }
  for (const name of ignored) if (found.get(name)?.outside) ignored.delete(name); // refused below
  const changes = [];
  for (const [name, { size, executable, linked, problem = linked && LINKED }] of found) {
    if (ignored.has(name)) continue;
    const before = files.get(name) ?? null;
    const content = problem || size > MAX_FILE_BYTES ? null : readRegular(dir, name);
    const after = content ? { content, executable } : { problem: problem || (size > MAX_FILE_BYTES ? 'too large' : 'not readable') };
    if (!before || !content || executable !== before.executable || !content.equals(before.content)) changes.push({ path: name, before, after });
  }
  for (const [name, before] of files) if (!found.has(name)) changes.push({ path: name, before, after: null });
  return { changes: changes.sort((a, b) => (a.path < b.path ? -1 : 1)), ignored: [...ignored].sort() };
}

/** Why this path must not change at all, or undefined. */
function pathProblem(name, scope) {
  if (isProtected(name)) return 'repository, Telar or agent settings';
  if (isIgnoreFile(name)) return 'an ignore file decides what git may publish, so it is never changed';
  if (hasSecretName(name)) return 'secret name';
  return inScope(name, scope) ? undefined : 'outside the scope';
}

/** Why this path must not change without an entry of its own in the scope, or undefined. */
function namingProblem({ path: name, before }, scope) {
  if (scope.includes(name) || (isOrdinarySource(name) && !before?.executable)) return undefined;
  return 'not an ordinary source file: it could run or take effect by itself, so --scope must name exactly this file';
}

/** Why this result must not be accepted, or undefined. */
function contentProblem({ before, after }) {
  if (!after) return undefined;
  if (after.problem) return after.problem;
  if (before ? before.executable !== after.executable : after.executable) return before ? 'changed permission' : 'new executable file';
  if (!isText(after.content)) return 'binary or not UTF-8';
  const kind = findSecretText(after.content.toString('utf8'));
  return kind ? `contains a secret (${kind})` : undefined;
}

/** Throws with the list in `rejected` unless every change is allowed. `copy` is what collectCopy returned. */
function checkChanges(root, changes, { scope, copy }) {
  const spelled = new Map([...(copy?.files.keys() ?? [])].map((name) => [fold(name), name]));
  const hidden = (copy?.notCopied ?? []).map((entry) => fold(entry.path));
  const inProject = (name) => fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
  const clash = ({ path: name, before }) => {
    if (before) return undefined;
    const blocked = parentsOf(name).find((parent) => { const stat = inProject(parent); return stat && !stat.isDirectory(); });
    if (blocked) return `${blocked} is a file in the project, and a patch cannot turn a file into a directory`;
    if (hidden.some((entry) => isBelow(fold(name), entry))) return 'exists in the project, but was not in the copy';
    if (spelled.has(fold(name))) return `differs from ${spelled.get(fold(name))} only in spelling`;
    const stat = inProject(name);
    if (stat?.isDirectory()) return 'is a directory in the project, and a patch cannot turn it into a file';
    return stat && 'exists in the project, but was not in the copy';
  };
  const rejected = changes
    .map((change) => ({ path: change.path, reason: pathProblem(change.path, scope) ?? clash(change) ?? contentProblem(change) ?? namingProblem(change, scope) }))
    .filter(({ reason }) => reason);
  if (changes.length > MAX_FILES) rejected.push({ path: null, reason: `${changes.length} files changed, and ${MAX_FILES} are allowed; split the task` });
  if (rejected.length) reject(rejected);
}

function reject(rejected) {
  const shown = rejected.slice(0, 10).map(({ path: name, reason }) => (name ? `${name}: ${reason}` : reason)).join('; ');
  throw Object.assign(new ReviewError('patch_rejected', `${shown}${rejected.length > 10 ? `; and ${rejected.length - 10} more` : ''}`), { rejected });
}

/** A git patch of changes that passed checkChanges. Made from the contents in memory, without any filter or attribute. */
function buildPatch(changes) {
  const patch = inPrivateDir((dir) => {
    const run = privateGit(dir);
    run(['init', '-q', '--bare']);
    const sides = changes.flatMap(({ path: name, before, after }) => [{ name, side: 'before', file: before }, { name, side: 'after', file: after }]).filter(({ file }) => file);
    sides.forEach(({ file }, i) => fs.writeFileSync(path.join(dir, `blob-${i}`), file.content));
    const ids = run(['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: sides.map((_, i) => `blob-${i}\n`).join('') }).toString().trim().split('\n');
    const tree = (wanted) => {
      run(['read-tree', '--empty']);
      const entries = sides.map(({ name, side, file }, i) => (side === wanted ? `${file.executable ? '100755' : '100644'} ${ids[i]}\t${name}\0` : '')).join('');
      run(['update-index', '-z', '--index-info'], { input: entries });
      return run(['write-tree']).toString().trim();
    };
    return run(['diff-tree', '-r', '-p', '--text', '--full-index', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv',
      '--src-prefix=a/', '--dst-prefix=b/', tree('before'), tree('after')]);
  });
  if (patch.length > MAX_PATCH_BYTES) reject([{ path: null, reason: `the patch has ${Math.ceil(patch.length / 1000)} KB, and ${MAX_PATCH_BYTES / 1000} are allowed; split the task` }]);
  return patch;
}

/** What a run record keeps of the changes: digests, not contents. */
const describeChanges = (changes) => changes.map(({ path: name, before, after }) => ({
  path: name, change: !before ? 'added' : after ? 'modified' : 'deleted',
  before: before && digest(before.content), after: after && digest(after.content),
}));

// --- Applying and reverting ------------------------------------------------------------------------
//
// Before the first change to the project, the old contents and a journal are saved in the backup directory
// (.tl-telar/runs/<id>.before). It stays until the patch is reverted, so that there is a way back at any
// moment, also after this process was killed: every file then has either its old or its new content.
//
//   journal.json   { state: 'applying' | 'applied' | 'reverting', modes: { path: permission bits }, createdDirs, temp }
//   files/<path>   the old contents

const JOURNAL = 'journal.json';
const TEMP_NAME = /^\.telar-[0-9a-f]{16}\.tmp$/;

const conflict = (message) => new ReviewError('conflict', message);
const stateOf = (file) => (!file ? null : file.problem ?? digest(file.content));

function currentFile(root, name) {
  checkParents(root, name);
  const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
  if (!stat) return null;
  const content = readRegular(root, name);
  return content ? { content, executable: Boolean(stat.mode & 0o100), mode: stat.mode & 0o777 } : { problem: 'not a readable regular file' };
}

/** Writes a file under a temporary name next to the target and moves it into place, after a last look by `check`. */
function replaceFile(target, { content, mode }, temp, check = () => {}) {
  const spare = path.join(path.dirname(target), temp);
  const fd = fs.openSync(spare, 'wx', mode === undefined ? 0o666 : 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      if (mode !== undefined) fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    check();
    fs.renameSync(spare, target);
  } catch (error) { fs.rmSync(spare, { force: true }); throw error; }
}

/**
 * Brings one file of the project from the state `from` to `file` (null: no file). Throws without a change
 * when it is in another state by now. What somebody saves in the instant between this look and the rename
 * is still lost; a file system has no way to compare and replace in one step.
 */
function changeFile(root, name, from, file, temp) {
  const target = path.join(root, name);
  const check = () => { if (stateOf(currentFile(root, name)) !== from) throw conflict(`${name} was changed at the same moment`); };
  check();
  if (!file) { fs.unlinkSync(target); return; }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  replaceFile(target, file, temp, check);
}

/** Deepest first; a directory that holds something stays. */
function removeEmptyDirs(root, dirs) {
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) try { fs.rmdirSync(path.join(root, dir)); } catch { /* in use or gone */ }
}

/** The temporary name is the same for the whole run, so a kill during an earlier write of the journal leaves a file in the way. */
function saveJournal(backup, journal) {
  fs.rmSync(path.join(backup, journal.temp), { force: true });
  replaceFile(path.join(backup, JOURNAL), { content: `${JSON.stringify(journal, null, 2)}\n`, mode: 0o600 }, journal.temp);
}

/** null when there is none, for example because the patch is not applied. A local file that anyone here can edit. */
function readJournal(backup) {
  try {
    const { state, modes, createdDirs, temp } = JSON.parse(readRegular(backup, JOURNAL).toString('utf8'));
    if (!['applying', 'applied', 'reverting'].includes(state) || !TEMP_NAME.test(temp)) return null;
    return { state, modes: modes ?? {}, createdDirs: createdDirs.filter((dir) => typeof dir === 'string'), temp };
  } catch { return null; }
}

const LEFTOVERS = 'the interruption can have left files named .telar-*.tmp next to the files of the patch';

/** What a killed run left next to the files. Only names that this run could have used. */
function removeTemps(root, files, { temp }) {
  for (const dir of new Set(files.map((entry) => path.dirname(entry.path)))) fs.rmSync(path.join(root, dir, temp), { force: true });
}

/** Contents and permission bits of every file as the patch leaves it, worked out away from the project and its git settings. */
function patchedFiles(current, patch) {
  return inPrivateDir((dir) => {
    const tree = path.join(dir, 'tree');
    writeFiles(tree, [...current].filter(([, file]) => file));
    const args = ['apply', '--whitespace=nowarn'];
    try {
      privateGit(tree)([...args, '--check'], { input: patch });
      privateGit(tree)(args, { input: patch });
    } catch (error) { throw conflict(`the patch does not apply: ${error.message}`); }
    return new Map([...listTree(tree)].map(([name, { problem, executable }]) => [name, problem ? { problem } : { content: readRegular(tree, name), executable }]));
  });
}

/**
 * Applies a patch to the working tree. Only files are touched, never the index, a commit or a branch.
 * `files` is the list of describeChanges, `backup` the directory for the old contents. The result is
 * compared with that list first, so that git attributes, filters and settings of the project cannot
 * change what is written. When a step fails, the files written so far are put back, except those that
 * somebody else changed meanwhile; the error names them. Returns warnings.
 */
function applyPatch(root, { patch, files, scope, backup }) {
  const current = new Map(files.map(({ path: name }) => [name, currentFile(root, name)]));
  const earlier = readJournal(backup);
  const moved = files.filter((entry) => stateOf(current.get(entry.path)) !== entry.before).map((entry) => entry.path);
  if (files.every((entry) => stateOf(current.get(entry.path)) === entry.after)) {
    throw conflict(`this patch is already applied: every file has its new content, so nothing was written${earlier ? '. --revert brings the old contents back' : ''}`);
  }
  if (moved.length) {
    const hint = earlier && earlier.state !== 'applied' ? ` (an earlier --apply or --revert of this run was interrupted; --revert brings the old contents back; ${LEFTOVERS}, which --revert removes)` : '';
    throw conflict(`changed since the copy was made${hint}, so nothing was written: ${moved.join(', ')}`);
  }

  const result = patchedFiles(current, patch);
  const expected = files.filter((entry) => entry.after);
  if (result.size !== expected.length || expected.some((entry) => stateOf(result.get(entry.path) ?? null) !== entry.after)) throw conflict('the patch and the run record do not belong together');
  const changes = files.map(({ path: name }) => ({ path: name, before: current.get(name), after: result.get(name) ?? null }));
  checkChanges(root, changes, { scope });
  for (const { path: name, before, after } of changes) {
    if (before && after) try { fs.accessSync(path.join(root, name), fs.constants.W_OK); } catch { throw conflict(`${name} is write-protected, so nothing was written`); }
  }

  const journal = {
    state: 'applying', modes: Object.fromEntries(changes.filter(({ before }) => before).map(({ path: name, before }) => [name, before.mode])),
    createdDirs: [...new Set(expected.flatMap((entry) => parentsOf(entry.path)))].filter((dir) => !fs.existsSync(path.join(root, dir))),
    temp: `.telar-${randomBytes(8).toString('hex')}.tmp`,
  };
  try {
    if (earlier) removeTemps(root, files, earlier);
    fs.rmSync(backup, { recursive: true, force: true }); // every file has its old content, so an earlier backup holds nothing else
    fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
    writeFiles(path.join(backup, 'files'), changes.filter(({ before }) => before).map(({ path: name, before }) => [name, { content: before.content }]));
    saveJournal(backup, journal);
  } catch (error) { throw conflict(`the old contents could not be saved (${error.message}), so nothing was written`); }

  const done = [];
  try {
    for (const change of [...changes].sort((a, b) => Boolean(a.after) - Boolean(b.after))) { // deletions first
      const { path: name, before, after } = change;
      changeFile(root, name, stateOf(before), after && { content: after.content, mode: before?.mode }, journal.temp);
      done.push(change);
    }
  } catch (error) {
    const left = [];
    for (const { path: name, before, after } of done.reverse()) {
      try { changeFile(root, name, stateOf(after), before, journal.temp); } catch { left.push(name); }
    }
    removeEmptyDirs(root, journal.createdDirs);
    if (!left.length) fs.rmSync(backup, { recursive: true, force: true });
    throw conflict(`writing failed (${error.message}); ${left.length
      ? `these files were already written and were not put back, because they were changed meanwhile or cannot be written: ${left.join(', ')}. Their old contents are in ${path.relative(root, backup)}/files`
      : 'nothing of the patch is left in the project'}`);
  }
  try { saveJournal(backup, { ...journal, state: 'applied' }); }
  catch (error) { return [`the files were changed, but the note about it in ${path.relative(root, backup)} could not be finished (${error.message}); --revert still works`]; }
  return [];
}

/**
 * Brings the saved contents and permission bits back. After an interrupted apply or revert, files that
 * have their old content already are left alone. Stops before the first change when a file has neither its
 * old nor its new content. Can be repeated when it fails halfway. Returns warnings.
 */
function revertPatch(root, { files, scope, backup }) {
  const where = path.relative(root, backup);
  const journal = readJournal(backup);
  if (!journal) throw conflict(`this patch is not applied, or its saved contents in ${where} are gone`);
  const unfinished = journal.state !== 'applied';
  const states = new Map(files.map(({ path: name }) => [name, stateOf(currentFile(root, name))]));
  const todo = files.filter((entry) => !unfinished || states.get(entry.path) !== entry.before);
  const moved = todo.filter((entry) => states.get(entry.path) !== entry.after).map((entry) => entry.path);
  if (moved.length) throw conflict(`changed since the patch was applied (the old contents are in ${where}/files${unfinished ? `; an earlier --apply or --revert was interrupted, and ${LEFTOVERS}` : ''}), so nothing was written: ${moved.join(', ')}`);
  const steps = todo.map((entry) => {
    const content = entry.before && readRegular(path.join(backup, 'files'), entry.path);
    if (entry.before && (!content || digest(content) !== entry.before)) throw conflict(`the saved content of ${entry.path} in ${where}/files is missing or was changed, so nothing was written`);
    const mode = journal.modes[entry.path];
    const known = Number.isInteger(mode) && mode >= 0 && mode <= 0o777;
    const before = entry.before && { content, executable: Boolean(known && mode & 0o100), mode: known ? mode : 0o644 };
    const problem = pathProblem(entry.path, scope) ?? namingProblem({ path: entry.path, before }, scope);
    if (problem) throw conflict(`${entry.path}: ${problem}`);
    return { ...entry, file: before };
  });

  const done = [];
  try {
    saveJournal(backup, { ...journal, state: 'reverting' });
    if (unfinished) removeTemps(root, files, journal);
    for (const { path: name, after, file } of steps.sort((a, b) => Boolean(a.file) - Boolean(b.file))) {
      changeFile(root, name, after, file, journal.temp);
      done.push(name);
    }
  } catch (error) {
    throw conflict(`reverting stopped (${error.message}); ${done.length ? `already restored: ${done.join(', ')}` : 'no file was restored'}. The old contents are in ${where}/files; run --revert again when the cause is gone`);
  }
  removeEmptyDirs(root, journal.createdDirs.filter((dir) => files.some((entry) => isBelow(entry.path, dir))));
  try { fs.rmSync(backup, { recursive: true, force: true }); }
  catch (error) { return [`every file is restored, but ${where} could not be removed (${error.message})`]; }
  return [];
}

module.exports = { checkScope, collectCopy, writeFiles, compareCopy, checkChanges, buildPatch, describeChanges, applyPatch, revertPatch, replaceFile, digest, MAX_FILES, MAX_PATCH_BYTES };
