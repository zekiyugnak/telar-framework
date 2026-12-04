'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { snapshot, requirePrivateState } = require('./tl-telar-workflow-state.js');

const id = /^sha256:[a-f0-9]{64}$/;
const blocked = reason => ({ status: 'BLOCKED', reason });

function location({ root, phase, contract }, create) {
  if (typeof phase !== 'string' || !/^(?:WU-[0-9]{3,6}|final)$/.test(phase) || typeof contract !== 'string' || !id.test(contract)) {
    throw new Error('Invalid verification phase or approval digest.');
  }
  const rel = `.tl-telar/context/verification/${phase}`;
  for (const name of ['state.json', 'active.lock']) requirePrivateState(root, `${rel}/${name}`);
  let current = fs.realpathSync(root);
  for (const component of rel.split('/')) {
    current = path.join(current, component);
    try {
      if (!fs.lstatSync(current).isDirectory()) throw new Error('Verification journal must not traverse symlinks.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!create) return;
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (err) { if (err.code !== 'EEXIST' || !fs.lstatSync(current).isDirectory()) throw err; }
    }
  }
  return { dir: current, file: path.join(current, 'state.json'), lock: path.join(current, 'active.lock') };
}

function load(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 512 * 1024) throw new Error('Invalid verification journal.');
    const { version, attempts } = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (version !== 1 || !Array.isArray(attempts) || attempts.length > 64 || attempts.some(a => !a || !id.test(a.candidate) || !id.test(a.contract) ||
      !['PASS', 'FAIL', 'BLOCKED'].includes(a.status))) throw new Error('Invalid verification journal.');
    return attempts;
  } finally { fs.closeSync(fd); }
}

async function journalVerification(opts, verify) {
  const files = location(opts, true);
  let lock;
  try { lock = fs.openSync(files.lock, 'wx', 0o600); }
  catch (err) { if (err.code === 'EEXIST') return blocked('Verification active or interrupted; inspect the fixture before clearing the lock.'); throw err; }
  const nonce = randomUUID();
  const temp = path.join(files.dir, `${nonce}.tmp`);
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce }), 'utf8');
    const attempts = load(files.file);
    const { candidate } = snapshot(opts.root);
    if (attempts.length >= 64 || attempts.filter(a => a.candidate === candidate && a.contract === opts.contract && a.status !== 'PASS').length >= 3) {
      return blocked('Verification retry cap reached.');
    }
    let result;
    try { result = await verify({ candidate }); } catch { result = blocked('Verification was interrupted or unavailable.'); }
    const current = snapshot(opts.root).candidate;
    const status = result?.status === 'PASS' && result.candidate === candidate && result.contractId === opts.contract && current === candidate
      ? 'PASS' : result?.status === 'FAIL' ? 'FAIL' : 'BLOCKED';
    const entry = { status, candidate, contract: opts.contract, attemptId: nonce };
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ version: 1, attempts: [...attempts, entry] }) + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, files.file);
    return { ...result, ...entry };
  } finally {
    fs.closeSync(lock);
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
    fs.unlinkSync(files.lock);
  }
}

function checkVerification(opts) {
  const files = location(opts, false);
  if (!files || fs.existsSync(files.lock)) return blocked('Verification missing, running or interrupted.');
  const latest = load(files.file).at(-1);
  if (!latest || latest.contract !== opts.contract || latest.candidate !== snapshot(opts.root).candidate) return blocked('No current verification record for this candidate and approval.');
  return latest;
}

// This journal is owned by the local workflow, not a sandbox against users or
// agents with arbitrary write access to the checkout. No CLI import of verdicts.
module.exports = { journalVerification, checkVerification };
