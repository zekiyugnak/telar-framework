'use strict';
// Shared stdio plumbing for the scripted provider stand-ins. No network, no model.
// argv[2] is a JSON scenario. Keys every fake understands:
//   log          file that receives one JSON line per event (process, requests, replies, work dir)
//   turns        one script per turn: { findings | text, error, hang, interrupt: 'ignore' | 'finish',
//                approval, die, delayMs, commands, malformed }
//   resumeError  JSON-RPC error for resuming a thread
//   silent       method that never gets a reply
//   stubborn     ignore stdin EOF and SIGTERM
//   helper       start a child process that outlives this one unless its group is killed;
//                'holds output' also keeps this process's stdout open
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const scenario = JSON.parse(process.argv[2]);
const log = (event) => fs.appendFileSync(scenario.log, `${JSON.stringify(event)}\n`);
log({ pid: process.pid, args: process.argv.slice(3), env: process.env, cwd: process.cwd() });

function filesIn(dir, prefix = '') {
  return Object.assign({}, ...fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const rel = prefix + entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return { [rel]: 'SYMLINK' };
    return entry.isDirectory() ? filesIn(full, `${rel}/`) : { [rel]: fs.readFileSync(full, 'utf8') };
  }));
}

// Handlers return the result, throw a JSON-RPC error object, or return undefined to answer later.
function serve(handlers, { envelope = {}, onReply }) {
  const send = (message) => process.stdout.write(`${JSON.stringify({ ...envelope, ...message })}\n`);
  let turnCount = 0;
  const nextTurn = () => {
    log({ workDir: filesIn(process.cwd()) });
    turnCount += 1;
    const script = (scenario.turns || [])[turnCount - 1] || {};
    if (script.die) process.exit(1);
    return script;
  };
  const receive = (message) => {
    log(message.method ? { method: message.method, params: message.params, jsonrpc: message.jsonrpc } : { reply: message });
    if (!message.method) return onReply(message);
    const handler = handlers[message.method];
    if (scenario.silent === message.method) return undefined;
    if (message.id === undefined) return handler && handler(message.params);
    try {
      if (!handler) throw { code: -32601, message: `unknown method ${message.method}` };
      const result = handler(message.params || {}, message.id);
      return result === undefined ? undefined : send({ id: message.id, result });
    } catch (error) {
      return send({ id: message.id, error: { code: error.code || -32603, message: error.message, data: error.data } });
    }
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    lines.forEach((line) => receive(JSON.parse(line)));
  });
  process.stdin.on('end', () => { if (!scenario.stubborn) process.exit(0); });
  if (scenario.stubborn) {
    process.on('SIGTERM', () => log({ signal: 'SIGTERM' }));
    setTimeout(() => process.exit(0), 60_000); // only matters when a test run is aborted
  }
  if (scenario.helper) startHelper(scenario.helper === 'holds output');
  return { send, nextTurn };
}

function startHelper(holdsOutput) {
  const helper = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60_000)"], { stdio: ['ignore', holdsOutput ? 'inherit' : 'ignore', 'ignore'] });
  log({ pid: helper.pid });
  helper.unref();
}

const answer = (script) => script.text ?? JSON.stringify({ findings: script.findings || [] });

// A resumable thread is one that an earlier process of the same scenario log saved.
const persist = (id) => log({ persisted: id });
const isPersisted = (id) => fs.readFileSync(scenario.log, 'utf8').includes(JSON.stringify({ persisted: id }));

module.exports = { scenario, log, serve, startHelper, answer, persist, isPersisted };
