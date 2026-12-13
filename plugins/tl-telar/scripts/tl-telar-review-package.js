'use strict';
/**
 * Decides what an external reviewer may see: the owner's project settings, the secret checks, and
 * the review package (intent, patch, files). When something is doubtful it is not sent, and the
 * package says what was left out. Used by tl-telar-model-review.js and tl-telar-review-select.js.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ReviewError } = require('./providers/stdio-rpc');

const GIT_TIMEOUT_MS = 30_000;
const SETTINGS = '.tl-telar/models.json';

const inputError = (message) => new ReviewError('input_error', message);
// File systems that ignore case also open some other Unicode spellings of a name.
const fold = (name) => name.normalize('NFKC').toLowerCase();

// --- Repository ------------------------------------------------------------------------------------

function git(root, args, { literal = true } = {}) {
  const out = spawnSync('git', [...(literal ? ['--literal-pathspecs'] : []), '-c', 'core.fsmonitor=false', ...args],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  if (out.error || out.status !== 0) throw inputError(`git ${args[0]} failed: ${out.error ? out.error.code : out.stderr.split('\n')[0]}`);
  return out.stdout;
}

const gitRoot = (cwd) => fs.realpathSync(git(cwd, ['rev-parse', '--show-toplevel']).trim());

/** The commit where the current branch left `base`, so that later work on `base` is not part of the change. */
function resolveBase(root, base) {
  if (!base || base.startsWith('-')) throw inputError('--base must be a commit');
  const commit = git(root, ['rev-parse', '--verify', `${base}^{commit}`]).trim();
  try { return git(root, ['merge-base', commit, 'HEAD']).trim(); }
  catch { throw inputError(`${base} and HEAD have no common commit; choose another --base, or fetch more history if this is a shallow clone`); }
}

/**
 * Throws unless git ignores and does not track the path, so that it cannot come from or go into the
 * repository. Stricter than requirePrivateState in tl-telar-workflow-state.js, which compares exact
 * names only and lets git start the configured file system monitor.
 */
function requireLocal(root, name) {
  git(root, ['check-ignore', '-q', '--no-index', '--', name], { literal: false }); // also fails below a symbolic link
  // Also another spelling of the same file, and a submodule or link in place of a parent directory.
  const provides = (tracked) => `${fold(name)}/`.startsWith(`${fold(tracked)}/`);
  if (git(root, ['ls-files', '-z']).split('\0').filter(Boolean).some(provides)) throw inputError(`${name} is tracked by git`);
}

/** The owner's settings for this project. A file that the repository itself could provide counts as absent. */
function readProjectSettings(root) {
  try {
    requireLocal(root, SETTINGS);
    return JSON.parse(readRegular(root, SETTINGS).toString('utf8')) || {};
  } catch { return {}; }
}

// --- Paths and file content ------------------------------------------------------------------------

function checkPath(name) {
  const parts = name.split(/[\\/]/);
  if (!name || path.isAbsolute(name) || parts.includes('..') || parts.some((part) => fold(part) === '.git')) throw inputError(`path is not inside the repository: ${name}`);
  return path.posix.normalize(name);
}

/** Content of a readable regular file, or null. Symbolic links are not followed, in no part of the path. */
function readRegular(root, name) {
  const file = path.join(root, name);
  try {
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(path.dirname(file)) !== path.dirname(file)) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
  } catch { return null; }
}

/** UTF-8 or UTF-16 text, or null for binary content. */
function decodeText(content) {
  if (content[0] === 0xff && content[1] === 0xfe) return content.subarray(2).toString('utf16le');
  if (content[0] === 0xfe && content[1] === 0xff) return new TextDecoder('utf-16be').decode(content);
  if (!content.includes(0)) return content.toString('utf8');
  // UTF-16 without a byte order mark: mostly ASCII text has a zero in every second byte.
  const zeros = [0, 0];
  for (let i = 0; i < content.length; i += 1) if (content[i] === 0) zeros[i % 2] += 1;
  const half = content.length / 2;
  if (Number.isInteger(half) && zeros[0] === 0 && zeros[1] > half * 0.7) return content.toString('utf16le');
  if (Number.isInteger(half) && zeros[1] === 0 && zeros[0] > half * 0.7) return new TextDecoder('utf-16be').decode(content);
  return null;
}

function readRequiredText(root, name) {
  checkSecretName(name);
  const content = readRegular(root, name);
  const text = content && decodeText(content);
  if (text === null) throw inputError(`not a readable text file: ${name}`);
  return text;
}

/** Why a changed path has no content to send; undefined for a deleted file. */
function omissionReason(root, name) {
  const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) return 'symbolic link';
  if (stat.isDirectory()) return 'nested repository or submodule';
  return 'not a readable regular file inside the repository';
}

// --- Secrets ---------------------------------------------------------------------------------------

// Matched against every part of a folded path, so a directory with such a name blocks as well.
// The two Firebase files are client configuration, not secrets. They are listed because they always
// contain a Google API key, which the content check cannot tell from an unrestricted one.
const SECRET_NAMES = [
  /^\.env/, /\.env$/, /^(\.npmrc|[._]netrc|\.pypirc|\.ssh|\.aws|key\.properties)$/, /^credentials(\.json)?$/, /^secrets(\..+)?$/,
  /^service[-_]?account.*\.json$/, /^(google-services\.json|googleservice-info\.plist)$/, /^id_(rsa|dsa|ecdsa|ed25519)/, /\.(pem|key|p12|pfx|jks|keystore)$/,
];
const NOT_SECRET = /^\.env\.(example|sample|template)$/;

// Private keys and tokens with a well-known prefix only. This is not a general secret scanner.
const SECRET_TEXT = [
  ['private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/g],
  ['OpenAI or Anthropic key', /(?<![A-Za-z0-9])sk-(?:(?:proj|ant|svcacct|admin|or)-[\w-]{20,}|[A-Za-z0-9]{32,})/g],
  ['GitHub token', /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{50,})/g],
  ['AWS access key', /(?<![A-Za-z0-9])A[KS]IA[A-Z0-9]{16}(?![A-Za-z0-9])/g],
  ['Google API key', /(?<![A-Za-z0-9])AIza[\w-]{35}(?![\w-])/g],
  ['Slack token', /(?<![A-Za-z0-9])xox[abeoprs]-\d[\w-]{10,}/g],
  ['Supabase key', /(?<![A-Za-z0-9])(?:sbp_[0-9a-f]{40}|sb_secret_[\w-]{20,})/g],
  ['Stripe key', /(?<![A-Za-z0-9])[rs]k_live_[A-Za-z0-9]{20,}/g],
];
// Documentation values: your-api-key, xxxx, EXAMPLE, or one character repeated.
const PLACEHOLDER = /your[-_]|example|x{4}|(.)\1{7}/i;
const JWT = /(?<![\w-])eyJ[\w-]+\.(eyJ[\w-]+)\.[\w-]+/g;

/** A Supabase service_role token, except the public one that every local Supabase stack uses. */
function isServiceRoleToken(payload) {
  try {
    const { role, iss } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return role === 'service_role' && iss !== 'supabase-demo';
  } catch { return false; }
}

function checkSecretName(name) {
  if (fold(name).split('/').some((part) => !NOT_SECRET.test(part) && SECRET_NAMES.some((pattern) => pattern.test(part)))) throw new ReviewError('secret_blocked', name);
}

/** git-crypt and transcrypt files are plain text in the working tree, but the repository marks them as secret. */
function checkEncrypted(root, names) {
  const fields = git(root, ['check-attr', '-z', 'filter', '--', ...names], { literal: false }).split('\0'); // path, attribute, value, ...
  const found = fields.findIndex((value, i) => i % 3 === 2 && /crypt/i.test(value));
  if (found !== -1) throw new ReviewError('secret_blocked', `${fields[found - 2]} (encrypted by git)`);
}

/** The kind of secret in the text, or null. Never returns the secret itself. */
function findSecretText(text) {
  const found = SECRET_TEXT.find(([, pattern]) => [...text.matchAll(pattern)].some(([match]) => !PLACEHOLDER.test(match)));
  if (found) return found[0];
  return [...text.matchAll(JWT)].some(([, payload]) => isServiceRoleToken(payload)) ? 'Supabase service_role token' : null;
}

function checkSecretText(text, where) {
  const kind = findSecretText(text);
  if (kind) throw new ReviewError('secret_blocked', `${where} (${kind})`);
}

// --- Package ---------------------------------------------------------------------------------------

/** Built from the text that was checked, so nothing is read a second time and no link is followed. */
function newFilePatch(name, text) {
  const header = `diff --git a/${name} b/${name}\nnew file mode 100644\n`;
  if (!text) return header;
  const lines = text.split('\n');
  const complete = lines.at(-1) === '';
  if (complete) lines.pop();
  return `${header}--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join('')}${complete ? '' : '\\ No newline at end of file\n'}`;
}

/**
 * The change between `base` and the working tree, including new files that are not ignored.
 * files: path -> text. omitted: changed paths whose content was not sent.
 * notReviewed: changed files of which the reviewer sees nothing, or not the difference.
 * notRequested: changed paths outside `paths`.
 */
function collectPackage(root, { base, paths, context, intent }) {
  const split = (output) => output.split('\0').filter(Boolean);
  const list = (...args) => split(git(root, [...args, '--', ...paths]));
  // Without rename detection a renamed or deleted secret still shows up under its old name.
  const changed = list('diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base)
    .map((entry) => { const [added, , ...name] = entry.split('\t'); return { name: name.join('\t'), hasDiff: added !== '-' }; });
  const untracked = list('ls-files', '-z', '--others', '--exclude-standard');
  if (!changed.length && !untracked.length) throw inputError('there is no change to review');
  const names = [...changed.map(({ name }) => name), ...untracked];
  const everything = paths.length ? split(git(root, ['diff', '--name-only', '-z', '--no-renames', base]) + git(root, ['ls-files', '-z', '--others', '--exclude-standard'])) : names;
  const notRequested = everything.filter((name) => !names.includes(name));
  names.forEach(checkSecretName);
  checkEncrypted(root, [...names, ...context]);

  const files = new Map();
  const omitted = [];
  const notReviewed = [];
  const deleted = [];
  const forced = []; // plain text that git takes for binary, for example because of a -diff attribute
  const withoutDiff = new Set(changed.filter(({ hasDiff }) => !hasDiff).map(({ name }) => name));
  for (const name of names) {
    const content = readRegular(root, name);
    const text = content && decodeText(content);
    const reason = content ? undefined : omissionReason(root, name);
    if (reason) omitted.push({ path: name, reason });
    else if (!content && withoutDiff.has(name)) notReviewed.push({ path: name, reason: 'deleted binary file' });
    else if (!content) deleted.push(name);
    else if (text === null) notReviewed.push({ path: name, reason: 'binary' });
    else {
      files.set(name, text);
      if (withoutDiff.has(name) && content.includes(0)) notReviewed.push({ path: name, reason: 'UTF-16: the new content was sent, but not the difference' });
      else if (withoutDiff.has(name)) forced.push(name);
    }
  }
  if (!files.size && !deleted.length) {
    throw inputError(`no changed file can be shown to a reviewer: ${[...omitted, ...notReviewed].map((entry) => `${entry.path} (${entry.reason})`).join(', ')}`);
  }

  // Independent of the user's git configuration. --submodule=short keeps submodule files, which are not checked, out.
  const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--submodule=short', '--src-prefix=a/', '--dst-prefix=b/'];
  const patch = [
    changed.length ? git(root, [...diff, base, '--', ...paths]) : '',
    forced.length ? git(root, [...diff, '--text', base, '--', ...forced]) : '',
    ...untracked.filter((name) => files.has(name)).map((name) => newFilePatch(name, files.get(name))),
  ].join('');
  for (const name of context) files.set(name, readRequiredText(root, name));

  checkSecretText(intent, 'the intent');
  for (const [name, text] of files) checkSecretText(text, name);
  checkSecretText(patch, 'the patch');
  return { intent, patch, files, omitted, notReviewed, notRequested, sentFiles: [...files.keys(), ...deleted].sort() };
}

function writePackage(dir, { intent, patch, files }) {
  fs.writeFileSync(path.join(dir, 'intent.md'), intent);
  fs.writeFileSync(path.join(dir, 'change.patch'), patch);
  for (const [name, text] of files) {
    const target = path.join(dir, 'files', name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

module.exports = {
  inputError, gitRoot, resolveBase, requireLocal, readProjectSettings, checkPath, readRequiredText, decodeText,
  checkSecretName, checkSecretText, findSecretText, collectPackage, writePackage,
};
