'use strict';
/**
 * Provider for Claude Code (`claude -p`), only for a host that is not Claude itself; there Claude reviews
 * as an agent of the host. Reads the work directory and changes nothing.
 *
 * Subscription only. The child gets none of the variables that could pay another way (see childEnv), and
 * before any content is sent two answers of the CLI must agree: `claude auth status` shows a claude.ai
 * login with a paid plan, and the first session reports that it uses no API key. That session only runs the
 * local command /usage. It also tells how much of the plan is used and whether usage credits are on; the
 * runner stops before credits could pay. When one of these answers is missing, nothing is sent. Its tools and
 * MCP servers are checked as well: the turns use the same flags. Every turn is checked again.
 * Not checked live yet: only a scripted stand-in has run this.
 *
 * Usage credits. `claude -p` never asks before it uses them. Depending on the plan, Fable is billed to credits
 * from the first token, so it only runs when the account says that they are off. The other models run up to 80%
 * of a limit on an account with credits. Remaining risk: the limit is read before a turn, so a single large turn
 * that starts below 80% can pass 100%, and credits then pay for the rest. Only turning credits off prevents that.
 *
 * Every turn is a process of its own and no session is stored, so a later run starts a new thread and gets
 * its earlier findings in the prompt.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ReviewError, StdioRpc, capture } = require('./stdio-rpc');
const catalog = require('../../resources/models/catalog.json');

const ENV = ['CLAUDE_CONFIG_DIR'];
// --restricted: no settings files, so no apiKeyHelper, hooks or variables from there, and file tools only see the
// working directory. --safe-mode: no CLAUDE.md, plugins or skills, also none from the reviewed change.
// --tools does not affect MCP tools, so they are denied by name. Not --bare: it ignores the claude.ai login and wants an API key.
const FLAGS = ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--safe-mode', '--strict-mcp-config',
  '--no-session-persistence', '--disallowedTools', 'mcp__*', '--tools', 'Read,Grep,Glob'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS = Object.keys(catalog.families).filter((name) => catalog.families[name].provider === 'claude');
const CREDIT_MODELS = ['fable']; // credits can pay for these below every limit

const ERROR_CLASSES = {
  authentication_failed: 'auth', oauth_org_not_allowed: 'auth', account_on_hold: 'auth', billing_error: 'paid_route_blocked', rate_limit: 'quota',
  cloud_credential_error: 'paid_route_blocked', // it tried a cloud provider, which bills by use
  overloaded: 'unavailable', server_error: 'unavailable', model_not_found: 'model_unresolved',
};
const PATHS = { Read: ['file_path'], Grep: ['path'], Glob: ['path', 'pattern'] };
// Not in --tools, but the CLI adds them: the first returns an answer that has a schema, the second cannot be removed.
const OWN_TOOLS = ['StructuredOutput', 'EndConversation'];
const EXPECTED_TOOLS = [...Object.keys(PATHS), ...OWN_TOOLS];

/** One name for a file that has several, such as /var and /private/var on macOS. */
function realPath(file) {
  try { return fs.realpathSync(file); } catch { return file; }
}

/** What the first message of a session must confirm. A missing answer is no confirmation. */
function sessionProblem({ apiKeySource, mcp_servers: servers, tools }) {
  if (apiKeySource !== 'none') return new ReviewError('paid_route_blocked', 'the Claude session does not confirm that it runs without an API key, so it was stopped');
  if (!Array.isArray(servers) || servers.length) {
    return new ReviewError('sandbox_bypass', `the Claude session does not confirm that it has no MCP servers (${(servers ?? []).map?.(({ name }) => name).join(', ') || 'not reported'}), so it was stopped`);
  }
  const extra = Array.isArray(tools) ? tools.filter((name) => !EXPECTED_TOOLS.includes(name)) : ['not reported'];
  return extra.length ? new ReviewError('sandbox_bypass', `the Claude session has other tools than the ones for reading (${extra.join(', ')}), so it was stopped`) : undefined;
}

/** The output of one process: one JSON message per line and no requests. */
class ClaudeStream extends StdioRpc {
  receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    this.onMessage(message);
  }
}

class ClaudeCli {
  static minTimeoutSec = 0;
  static packageInPrompt = false;
  static access = ['read'];
  static defaultProgram = () => 'claude';

  constructor({ command, cwd, deadline, timing }) {
    this.options = { cwd, deadline, timing, env: ENV };
    this.command = command;
    this.closed = new AbortController();
    this.activity = { commands: [], toolCalls: [], declinedRequests: [], reads: [], refusedReads: [], reported: null, reroutedTo: null, tokens: null, plan: null };
  }

  async preflight() {
    await this.checkLogin();
    const quota = await this.quota();
    return { route: 'subscription', quota, models: MODELS.map((name) => ({ name, hidden: false, efforts: EFFORTS })) };
  }

  async checkLogin() {
    const { cwd, deadline, timing } = this.options;
    const ms = Math.min(Math.max(deadline - Date.now(), 0), timing.requestMs);
    const { stdout, error } = await capture([...this.command, 'auth', 'status'], { cwd, ms, abort: this.closed.signal, env: ENV });
    if (error) throw new ReviewError('unavailable', `cannot run claude: ${error.code}`);
    let login;
    try { login = JSON.parse(stdout); } catch { /* no answer is no proof */ }
    if (!login?.loggedIn) {
      throw new ReviewError('auth', 'Claude Code shows no login. Run "claude auth login" with the claude.ai account; if it is signed in, the sandbox of this host may hide the login, so run this command outside of it');
    }
    const { authMethod, apiProvider, subscriptionType } = login;
    const paid = typeof subscriptionType === 'string' && !['', 'free', 'none', 'unknown'].includes(subscriptionType.trim().toLowerCase());
    if (authMethod !== 'claude.ai' || apiProvider !== 'firstParty' || !paid) {
      throw new ReviewError('paid_route_blocked', '"claude auth status" does not show a claude.ai subscription, so this call could be billed by use and was not made. Run "claude auth login" with the claude.ai account');
    }
    this.activity.plan = subscriptionType;
  }

  /** From the local command /usage, within the time that is left or within `ms`. Without its report credits count as "unknown", which stops the runner. */
  async quota(ms) {
    const { deadline, timing } = this.options;
    const limit = ms ?? Math.min(Math.max(deadline - Date.now(), 0), timing.requestMs);
    const outOfTime = ms === undefined && limit < timing.requestMs;
    const { report } = await this.converse('/usage', [], { ms: limit, late: new ReviewError(outOfTime ? 'timeout' : 'unavailable', 'claude /usage: no reply') });
    const limits = report?.rate_limits;
    // Only a clear "off" counts here: a missing block can mean that the plan has no credits, or that nothing is known.
    const creditModels = limits?.extra_usage?.is_enabled === false ? [] : CREDIT_MODELS;
    if (!limits) return { allowed: null, windows: [], credits: 'unknown', creditModels };
    const windows = (limits.limits ?? []).map(({ kind, percent, resets_at: resetsAt = null, scope }) => {
      const label = scope?.model?.display_name?.toLowerCase() ?? '';
      const model = MODELS.find((name) => label.includes(name));
      return { name: kind, ...(model && { model }), usedPercent: percent, resetsAt };
    });
    // The plan covers a request until one of its windows is full, and the runner checks them. A plan without windows is billed by use.
    return { allowed: windows.length ? true : null, windows, credits: Boolean(limits.extra_usage) && limits.extra_usage.is_enabled !== false, creditModels };
  }

  /** There is no stored session to open. The runner then starts a new thread that knows the earlier findings. */
  async resume() { throw ReviewError.fromServer('turn_failed', 'Telar stores no Claude sessions'); }

  async run(prompt, turn) {
    const { model, effort, schema } = turn;
    // A second turn is a correction. Its process knows nothing of the first one, so it gets that text as well.
    const text = this.earlier ? `${this.earlier}\n\n## What to do now\n\n${prompt}` : prompt;
    const flags = ['--model', model, '--effort', effort, ...(schema ? ['--json-schema', JSON.stringify(schema)] : [])];
    const { result } = await this.converse(text, flags, { turn });
    const answer = result.structured_output === undefined ? result.result ?? '' : JSON.stringify(result.structured_output);
    this.earlier = `${text}\n\n## Your answer\n\n${answer}`;
    return answer;
  }

  /**
   * One process from its prompt to its result: { result, report }. With `turn` it is a turn of the model until the
   * deadline, without one a local command for at most `ms`, then it fails with `late`. Ends at once when the
   * session shows an API key, an MCP server or a tool that it must not have, another model than the one asked for,
   * or a limit after which credits could pay.
   */
  async converse(text, flags, { turn, ms, late }) {
    if (this.closed.signal.aborted) throw new ReviewError('turn_failed', 'the connection was closed');
    const seen = { started: false, report: undefined, error: undefined, calls: new Map() };
    let finish;
    let stop;
    const done = new Promise((resolve, reject) => {
      finish = resolve;
      stop = (error) => { reject(error); rpc.signalGroup('SIGTERM'); }; // after this signal the CLI sends no new request
    });
    done.catch(() => {});
    const rpc = new ClaudeStream([...this.command, ...FLAGS, ...flags], {
      ...this.options, onMessage: (message) => this.onMessage(message, { seen, turn, finish, stop }),
    });
    this.rpc = rpc;
    rpc.child.stdin.end(text);
    try {
      const interrupt = async () => rpc.signalGroup('SIGTERM');
      const result = await (turn ? rpc.finishTurn(done, interrupt) : rpc.race(done, ms, late));
      return { result, report: seen.report };
    } finally {
      this.recordCalls(seen.calls.values());
      await rpc.close();
    }
  }

  /** A call counts as a read only when its result came back without an error. A refused one read nothing. */
  recordCalls(calls) {
    const { commands, reads, refusedReads } = this.activity;
    for (const { text, file, state } of calls) {
      if (state !== 'refused') commands.push({ text, refused: false });
      if (state === 'refused' || state === 'failed') refusedReads.push(text);
      if (state === 'done' && file) reads.push(realPath(path.resolve(this.options.cwd, file)));
    }
  }

  onMessage(message, { seen, turn, finish, stop }) {
    if (message.type === 'system' && message.subtype === 'init') {
      const problem = sessionProblem(message);
      if (problem) return stop(problem);
      seen.started = true;
      if (turn && !this.threadId) {
        this.threadId = message.session_id;
        turn.onThread(this.threadId);
      }
    } else if (message.type === 'rate_limit_event') {
      const { status, overageEnabled } = message.rate_limit_info ?? {};
      if (status === 'rejected') return stop(new ReviewError('quota', 'the subscription quota is used up'));
      if (status === 'allowed_warning' && overageEnabled) return stop(new ReviewError('quota', 'the plan is close to its limit and usage credits are on, so they could pay for this'));
    } else if (message.type === 'assistant') {
      seen.report = message.usage_report ?? seen.report;
      seen.error = message.error ?? seen.error;
      if (turn) this.onAnswer(message, { seen, turn, stop });
    } else if (message.type === 'system' && message.subtype === 'permission_denied') {
      this.settleCall(seen, message.tool_use_id, 'refused');
    } else if (message.type === 'user' && Array.isArray(message.message?.content)) {
      const results = message.message.content.filter(({ type }) => type === 'tool_result');
      for (const { tool_use_id: id, is_error: failed } of results) this.settleCall(seen, id, failed ? 'failed' : 'done');
    } else if (message.type === 'result') this.onResult(message, { seen, turn, finish, stop });
    return undefined;
  }

  /** A refusal is final: the tool result that follows it only repeats it as an error. */
  settleCall(seen, id, state) {
    const call = seen.calls.get(id);
    if (call && call.state !== 'refused') call.state = state;
  }

  onAnswer({ message }, { seen, turn, stop }) {
    const { model = '', content = [] } = message;
    if (model !== '<synthetic>') { // a message of the CLI itself, such as an error
      this.activity.reported = model;
      if (!model.includes(turn.model)) return stop(new ReviewError('model_unresolved', `asked for ${turn.model}, but ${model || 'an unnamed model'} answered`));
    }
    for (const { type, id, name, input = {} } of content) {
      if (type !== 'tool_use' || OWN_TOOLS.includes(name)) continue;
      if (!Object.hasOwn(PATHS, name)) {
        this.activity.toolCalls.push(name);
        return stop(new ReviewError('sandbox_bypass', `Claude called ${name}, a tool that it must not have here, so the run was stopped`));
      }
      const paths = PATHS[name].map((key) => input[key]).filter(Boolean);
      seen.calls.set(id, { text: [name, ...paths].join(' '), file: name === 'Read' ? input.file_path : undefined, state: 'open' });
    }
    return undefined;
  }

  onResult(message, { seen, turn, finish, stop }) {
    for (const { tool_use_id: id, tool_name: name } of message.permission_denials ?? []) {
      this.activity.declinedRequests.push(name);
      this.settleCall(seen, id, 'refused');
    }
    if (turn) this.countTokens(message.usage ?? {});
    if (message.is_error || message.subtype !== 'success') {
      const text = message.result || message.errors?.join('; ') || `the turn ended as ${message.subtype}`;
      return stop(ReviewError.fromServer(ERROR_CLASSES[seen.error] ?? 'turn_failed', text));
    }
    if (!seen.started) return stop(new ReviewError('paid_route_blocked', 'the Claude session did not say how it is paid, so its answer does not count'));
    return finish(message);
  }

  countTokens({ input_tokens: fresh = 0, cache_read_input_tokens: cached = 0, cache_creation_input_tokens: stored = 0, output_tokens: output = 0 }) {
    const before = this.activity.tokens ?? { input: 0, cachedInput: 0, output: 0, total: 0 };
    const input = fresh + cached + stored;
    this.activity.tokens = { input: before.input + input, cachedInput: before.cachedInput + cached, output: before.output + output, total: before.total + input + output };
  }

  async close() {
    this.closed.abort();
    await this.rpc?.close();
  }
}

module.exports = ClaudeCli;
