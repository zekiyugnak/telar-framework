'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const hash = data => `sha256:${createHash('sha256').update(data).digest('hex')}`;
const MAX_FILE = 32 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;

function snapshot(cwd) {
  const root = fs.realpathSync(cwd);
  const gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', timeout: 5000 }).trim();
  if (fs.realpathSync(gitRoot) !== root) throw new Error('Candidate snapshot requires the Git root.');
  const raw = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  const names = [...new Set(text.split('\0').filter(Boolean))].sort();
  const files = Object.create(null);
  let total = 0;
  for (const name of names) {
    if (path.isAbsolute(name) || name.split('/').some(p => p === '..' || p === '.git')) throw new Error('Invalid candidate path.');
    const file = path.resolve(root, name);
    const parent = path.dirname(file);
    // Refuse replaced parent directories rather than hash outside the checkout.
    // A deleted ancestor is safe to represent as absent. So is an ancestor replaced by a
    // regular file (ENOTDIR): the tracked path no longer exists, which is a change.
    const absent = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';
    try { if (fs.realpathSync(parent) !== parent) throw new Error(`Symlinked candidate parent: ${name}`); }
    catch (error) { if (!absent(error)) throw error; }
    let st;
    try { st = fs.lstatSync(file); } catch (error) { if (absent(error)) continue; throw error; }
    if (st.isSymbolicLink()) {
      files[name] = `link:${hash(fs.readlinkSync(file, 'buffer'))}`;
      continue;
    }
    if (!st.isFile()) throw new Error(`Unsupported candidate entry (e.g. a submodule): ${name}`);
    if (st.size > MAX_FILE || total + st.size > MAX_TOTAL) throw new Error('Candidate snapshot exceeds its size budget.');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const info = fs.fstatSync(fd);
      if (!info.isFile() || info.size !== st.size || info.ino !== st.ino || info.dev !== st.dev) throw new Error(`Candidate changed while hashing: ${name}`);
      const data = Buffer.alloc(info.size);
      let n = 0;
      while (n < data.length) {
        const got = fs.readSync(fd, data, n, data.length - n, n);
        if (!got) break;
        n += got;
      }
      const end = fs.fstatSync(fd);
      if (n !== data.length || end.size !== info.size || end.mtimeMs !== info.mtimeMs || end.ctimeMs !== info.ctimeMs) throw new Error(`Candidate changed while hashing: ${name}`);
      files[name] = `${info.mode & 0o111 ? 'executable' : 'file'}:${hash(data)}`;
      total += data.length;
    } finally { fs.closeSync(fd); }
  }
  const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000 });
  if (head.error || ![0, 128].includes(head.status)) throw new Error('Could not determine candidate Git HEAD.');
  const index = hash(execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: root, maxBuffer: 8 * 1024 * 1024, timeout: 10000 }));
  return { files, index, head: head.status === 0 ? head.stdout.trim() : null,
    candidate: hash(JSON.stringify([head.stdout.trim(), index, Object.entries(files)])) };
}

function changes(before, after) {
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].sort()
    .filter(name => before.files[name] !== after.files[name]);
}

function requirePrivateState(cwd, rel) {
  if (typeof rel !== 'string' || !rel.startsWith('.tl-telar/') || rel.split('/').some(p => !p || p === '..' || p === '.')) {
    throw new Error('Invalid runtime checkpoint path.');
  }
  const ignored = spawnSync('git', ['check-ignore', '-q', '--no-index', '--', rel], { cwd, timeout: 5000 });
  const tracked = execFileSync('git', ['ls-files', '-z', '--', rel], { cwd, timeout: 5000 });
  if (ignored.status !== 0 || tracked.length) throw new Error('Runtime checkpoint must be ignored and untracked.');
}

// Call only with receipts/reviews obtained from the runtime, never agent-provided JSON.
function decideTransition(state, input) {
  const blocked = reason => ({ status: 'BLOCKED', reason });
  if (!state || !input || !['review', 'final'].includes(state.phase)) return blocked('wrong_phase');
  const { candidate, implementer, requiredReviewers, reviews } = input;
  if (typeof candidate !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(candidate) || state.candidate !== candidate ||
    state.verification?.candidate !== candidate || state.verification?.status !== 'PASS') return blocked('missing_candidate_evidence');
  if (typeof implementer !== 'string' || !implementer || !Array.isArray(requiredReviewers) || !requiredReviewers.length || !Array.isArray(reviews) ||
    requiredReviewers.some(actor => !actor || typeof actor !== 'string' || actor === implementer ||
      !reviews.some(r => r?.actor === actor && r.candidate === candidate && r.status === 'PASS') ||
      reviews.some(r => r?.actor === actor && r.candidate === candidate && r.status !== 'PASS'))) return blocked('missing_independent_review');
  return { status: 'READY', candidate };
}

module.exports = { snapshot, changes, requirePrivateState, decideTransition };
