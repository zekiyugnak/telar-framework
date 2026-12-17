'use strict';
/**
 * Line-delimited JSON-RPC over the stdio of one child process, shared by the review providers.
 * Owns the three things that must not differ between them: which environment variables the child
 * sees, how long a call may wait, and how the process (and anything it started) is ended.
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const ENV_ALLOWED = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_\w+|TERM|SSL_CERT_FILE|SSL_CERT_DIR)$/;
const CREDENTIAL = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH/i;

/** `extra` names the variables that only this provider needs. Telar never hands on a key, so asking for one is an error. */
function childEnv(extra = []) {
  const credential = extra.find((name) => CREDENTIAL.test(name));
  if (credential) throw new ReviewError('paid_route_blocked', `a provider must not receive ${credential}`);
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => ENV_ALLOWED.test(name) || extra.includes(name)));
}

// E-mail addresses, prefixed account ids and UUIDs that server messages may carry.
const PRIVATE_ID = /[\w.+%-]+@[\w-]+\.[\w.-]+|\b(?:user|org|acct|account|proj)[-_]\w[\w-]*|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;

class ReviewError extends Error {
  constructor(errorClass, message) {
    super(message);
    this.errorClass = errorClass;
  }

  /** For text that came from a provider: it can name the account. */
  static fromServer(errorClass, message) {
    return Object.assign(new ReviewError(errorClass, String(message).replace(PRIVATE_ID, '<id>').slice(0, 500)), { fromServer: true });
  }
}

/**
 * Ends a whole process group. Every provider process is started as the leader of its own group.
 *
 * Known limit: a process that started a session of its own is in another group and can outlive the run.
 * It cannot be found reliably. Its parent may have ended already, then nothing connects it to this run,
 * macOS has no way to ask for such descendants, and a guess could end a program of the user.
 */
function signalGroup(child, signal) {
  if (child.pid === undefined) return;
  try { process.kill(-child.pid, signal); } catch { /* the group is already gone */ }
}

/** Runs a short command to its end and returns { status, stdout, error }. Nothing in its process group survives. */
function capture(command, { cwd, ms, abort, env }) {
  if (abort.aborted) return Promise.resolve({ status: null, stdout: '' });
  const child = spawn(command[0], command.slice(1), { cwd, env: childEnv(env), stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  const end = () => signalGroup(child, 'SIGKILL');
  const timer = setTimeout(end, ms);
  abort.addEventListener('abort', end);
  process.once('exit', end);
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.on('exit', () => {
    end();
    // A helper that left the group could still hold the output open and delay 'close' forever.
    setTimeout(() => child.stdout.destroy(), 500).unref();
  });
  return new Promise((resolve) => {
    child.on('error', (error) => resolve({ status: null, stdout, error }));
    child.on('close', (status) => resolve({ status, stdout }));
  }).finally(() => {
    clearTimeout(timer);
    abort.removeEventListener('abort', end);
    process.off('exit', end);
  });
}

class StdioRpc {
  /**
   * @param command  program and arguments
   * @param options  cwd, deadline (ms epoch), timing, env (names of extra environment variables to
   *                 pass on), envelope (fields added to every message),
   *                 classify(error, method) -> error class, onNotification(method, params),
   *                 onRequest(method, params) -> { result } or { error }
   */
  constructor(command, options) {
    Object.assign(this, options);
    this.nextId = 1;
    this.pending = new Map();
    this.failure = new Promise((_, reject) => { this.fail = reject; });
    this.failure.catch(() => {});
    // Its own process group, so that ending it also ends helpers started by a wrapper script.
    this.child = spawn(command[0], command.slice(1), { cwd: this.cwd, env: childEnv(this.env), stdio: ['pipe', 'pipe', 'ignore'], detached: true });
    this.exited = new Promise((resolve) => this.child.once('exit', resolve));
    this.child.on('error', (error) => this.fail(new ReviewError('unavailable', `cannot run ${path.basename(command[0])}: ${error.code}`)));
    const ended = () => this.fail(new ReviewError('unavailable', 'the provider process ended unexpectedly'));
    this.child.on('close', ended);
    // Without this a helper that holds the output open would hide the end until the time limit.
    this.child.on('exit', () => setTimeout(ended, 500).unref());
    this.child.stdin.on('error', () => {}); // the 'close' event reports a dead process
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    // Not readline: it also splits at U+2028/U+2029, which are legal inside JSON strings.
    this.child.stdout.on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      try { lines.forEach((line) => this.receive(line)); }
      catch { this.fail(new ReviewError('unavailable', 'the provider sent a message of an unexpected shape')); }
    });
    // Last resort when this process ends without close(); a detached child would live on.
    this.onExit = () => this.signalGroup('SIGKILL');
    process.once('exit', this.onExit);
  }

  receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method && message.id !== undefined) this.send({ id: message.id, ...this.onRequest(message.method, message.params || {}) });
    else if (message.method) this.onNotification(message.method, message.params || {});
    else if (this.pending.has(message.id)) {
      const { method, resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (!message.error) return resolve(message.result || {});
      reject(ReviewError.fromServer(this.classify(message.error, method), `${method}: ${message.error.message}`));
    }
  }

  send(message) { this.child.stdin.write(`${JSON.stringify({ ...this.envelope, ...message })}\n`); }

  notify(method, params) { this.send({ method, params }); }

  /** Sends a request without a time limit; wait for it through race() or finishTurn(). */
  call(method, params) {
    const id = this.nextId++;
    const reply = new Promise((resolve, reject) => this.pending.set(id, { method, resolve, reject }));
    this.send({ id, method, params });
    return reply;
  }

  /** Rejects when the process dies or the time is up, whichever comes first. */
  race(promise, ms, timeoutError) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError), ms); });
    return Promise.race([promise, this.failure, timeout]).finally(() => clearTimeout(timer));
  }

  timeLeft() { return Math.max(this.deadline - Date.now(), 0); }

  /** A request bounded by the run's deadline, or by `ms` when it must work after the deadline. */
  request(method, params, ms) {
    const limit = ms ?? Math.min(this.timeLeft(), this.timing.requestMs);
    const outOfTime = ms === undefined && limit < this.timing.requestMs;
    return this.race(this.call(method, params), limit, new ReviewError(outOfTime ? 'timeout' : 'unavailable', `${method}: no reply`));
  }

  /** Waits for a turn until the deadline, then interrupts it. A late result stays a timeout. */
  async finishTurn(done, interrupt) {
    const timeout = new ReviewError('timeout', 'the time limit was reached');
    try { return await this.race(done, this.timeLeft(), timeout); }
    catch (error) {
      if (error === timeout) await this.race(Promise.all([interrupt(), done]), this.timing.interruptMs, timeout).catch(() => {});
      throw error;
    }
  }

  /** stdin EOF, then SIGTERM, then SIGKILL, with a grace period in between. Safe to call twice. */
  close() {
    this.closing ??= this.end();
    return this.closing;
  }

  async end() {
    this.fail(new ReviewError('turn_failed', 'the connection was closed'));
    if (this.child.pid === undefined) { process.off('exit', this.onExit); return; }
    this.child.stdin.end();
    if (!await this.exitsInTime()) {
      this.signalGroup('SIGTERM');
      await this.exitsInTime();
    }
    this.signalGroup('SIGKILL'); // always: also ends helpers that outlived a clean exit
    process.off('exit', this.onExit);
    await this.exitsInTime();
    this.child.stdout.destroy();
  }

  exitsInTime() {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), this.timing.graceMs); });
    return Promise.race([this.exited.then(() => true), late]).finally(() => clearTimeout(timer));
  }

  signalGroup(signal) { signalGroup(this.child, signal); }
}

module.exports = { ReviewError, StdioRpc, capture };
