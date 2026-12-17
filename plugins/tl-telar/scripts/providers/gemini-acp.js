'use strict';
/**
 * Review provider for the Antigravity CLI (`agy acp`, Agent Client Protocol over stdio).
 * agy has no read-only mode: `plan` mode still writes to its own folder. So the package travels in
 * the prompt, the working directory is empty, the mode must be confirmed as `default` before every
 * turn, every permission request is rejected, and every tool call is reported.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ReviewError, StdioRpc, capture } = require('./stdio-rpc');

const AUTH_REQUIRED = -32000; // ACP error code

// agy reports backend failures as text only.
function classify({ code, message }, method) {
  if (code === AUTH_REQUIRED) return 'auth';
  if (/\b429\b|RESOURCE_EXHAUSTED|quota/i.test(message)) return 'quota';
  if (/\b503\b|UNAVAILABLE|overloaded/i.test(message)) return 'unavailable';
  return method === 'session/prompt' ? 'turn_failed' : 'unavailable';
}

class GeminiAcp {
  // agy retries a 503 on its own and can stay silent for more than a minute while it does.
  static minTimeoutSec = 180;
  static packageInPrompt = true;
  /** Full path on purpose: the `agy` on PATH can be the Antigravity IDE launcher. */
  static defaultProgram = () => path.join(os.homedir(), '.local/bin/agy');

  constructor({ command, cwd, deadline, timing }) {
    this.options = { cwd, deadline, timing };
    this.command = command;
    this.messages = new Map(); // text per message id; reset for every turn
    this.abort = new AbortController();
    this.activity = { commands: [], toolCalls: [], declinedRequests: [], reported: null, reroutedTo: null, tokens: null, plan: null };
  }

  async preflight() {
    await this.checkProgram();
    this.checkSettings();
    const quota = await this.quota();
    if (this.abort.signal.aborted) throw new ReviewError('turn_failed', 'the connection was closed');
    this.rpc = new StdioRpc([...this.command, 'acp'], {
      ...this.options,
      envelope: { jsonrpc: '2.0' },
      classify,
      onRequest: (method, params) => this.decline(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
    });
    await this.rpc.request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'telar-review', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    // The plan and the models are only known from a session reply. No content is sent before run().
    const session = await this.rpc.request('session/new', { cwd: this.options.cwd, mcpServers: [] });
    this.useSession(session.sessionId, session);
    const efforts = this.option('thought_level')?.options.map((option) => option.value) || [];
    const models = (this.option('model')?.options || []).map((option) => ({ name: option.value, hidden: false, efforts }));
    return { route: 'subscription', quota, models }; // checkSettings() ruled out an API provider and credits, and no API key reaches agy
  }

  cli(args) {
    const { cwd, timing } = this.options;
    return capture([...this.command, ...args], { cwd, ms: timing.quotaMs, abort: this.abort.signal });
  }

  /** The IDE launcher answers --version with a version, a commit hash and an architecture. */
  async checkProgram() {
    const { status, stdout, error } = await this.cli(['--version']);
    if (error) throw new ReviewError('unavailable', `cannot run ${path.basename(this.command[0])}: ${error.code}`);
    if (status !== 0 || !/\b\d+\.\d+\.\d+\b/.test(stdout) || /^[0-9a-f]{40}$/m.test(stdout)) {
      throw new ReviewError('unavailable', `${this.command[0]} is not the Antigravity CLI`);
    }
  }

  checkSettings() {
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.gemini/antigravity-cli/settings.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new ReviewError('paid_route_blocked', 'the agy settings could not be read to rule out paid usage'); }
    if (settings.modelProvider) throw new ReviewError('paid_route_blocked', 'agy is configured with an API model provider');
    if (settings.useG1Credits) throw new ReviewError('paid_route_blocked', 'agy may spend credits (useG1Credits)');
    // Tools on this list run without a permission request, so there would be nothing to reject.
    if (Object.keys(settings.permissions?.allow || {}).length) throw new ReviewError('not_permitted', 'the agy settings allow tools without asking (permissions.allow)');
  }

  /** The field names are undocumented, so anything unexpected leaves the numbers out instead of failing. */
  async quota() {
    try {
      const { groups } = JSON.parse((await this.cli(['usage', '--json'])).stdout).command.data;
      const windows = groups.filter((group) => /gemini/i.test(group.name)).flatMap((group) => group.buckets).map((bucket) => ({
        name: bucket.id, resetsAt: bucket.reset_time ?? null,
        usedPercent: Number.isFinite(bucket.remaining_fraction) ? Math.round((1 - bucket.remaining_fraction) * 100) : null,
      }));
      return { allowed: null, windows };
    } catch { return { allowed: null, windows: [] }; }
  }

  useSession(sessionId, { configOptions, _meta }) {
    this.sessionId = sessionId;
    this.configOptions = configOptions || [];
    this.activity.plan = _meta?.antigravity?.tier?.id ?? null;
  }

  option(id) { return this.configOptions.find((option) => option.id === id); }

  /**
   * Model, effort and mode, confirmed by agy's own report. set_mode is the documented way to set the
   * mode, but its reply is empty, so the mode option is what proves it.
   */
  async prepare(job) {
    const { sessionId } = this;
    const wanted = { model: job.model, thought_level: job.effort, mode: 'default' };
    for (const [configId, value] of Object.entries(wanted)) {
      if (this.option(configId)?.currentValue === value) continue;
      this.configOptions = (await this.rpc.request('session/set_config_option', { sessionId, configId, value })).configOptions || [];
    }
    await this.rpc.request('session/set_mode', { sessionId, modeId: 'default' });
    for (const [configId, value] of Object.entries(wanted)) {
      if (this.option(configId)?.currentValue !== value) throw new ReviewError(configId === 'mode' ? 'unavailable' : 'model_unresolved', `agy did not confirm ${configId} ${value}`);
    }
    this.activity.reported = this.option('model').currentValue;
    job.onThread(sessionId);
  }

  async resume(sessionId) {
    // The reply comes after a replay of the old conversation; onNotification ignores it.
    const session = await this.rpc.request('session/load', { sessionId, cwd: this.options.cwd, mcpServers: [] });
    this.useSession(sessionId, session);
  }

  /** One turn in the current session. Returns the text of the last message. */
  async run(prompt, job) {
    await this.prepare(job);
    this.messages = new Map();
    const done = this.rpc.call('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: prompt }] });
    const { stopReason, usage } = await this.rpc.finishTurn(done, () => this.rpc.notify('session/cancel', { sessionId: this.sessionId }));
    this.countTokens(usage);
    if (stopReason !== 'end_turn') throw new ReviewError('turn_failed', `the turn ended as ${stopReason}`);
    return [...this.messages.values()].pop() ?? '';
  }

  onNotification(method, { sessionId, update }) {
    if (method !== 'session/update' || sessionId !== this.sessionId) return;
    if (update.sessionUpdate === 'agent_message_chunk') {
      this.messages.set(update.messageId, (this.messages.get(update.messageId) || '') + (update.content?.text || ''));
    } else if (update.sessionUpdate === 'tool_call') {
      const { name, args = {}, locations = [] } = update;
      const text = [name, ...locations.map((location) => location.path), args.CommandLine, args.Url].filter(Boolean).join(' ');
      this.activity.commands.push({ text });
      this.activity.toolCalls.push(text.slice(0, 200));
    } else if (update.sessionUpdate === 'config_option_update') {
      this.configOptions = update.configOptions;
    } else if (update.sessionUpdate === 'current_mode_update') {
      this.configOptions = this.configOptions.map((option) => (option.id === 'mode' ? { ...option, currentValue: update.currentModeId } : option));
    }
  }

  decline(method, { options = [] }) {
    this.activity.declinedRequests.push(method);
    if (method !== 'session/request_permission') return { error: { code: -32601, message: 'not supported by the review client' } };
    // Not reject_always: that could be stored in the user's settings.
    const reject = options.find((option) => option.kind === 'reject_once');
    return { result: { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } } };
  }

  countTokens(usage) {
    if (!usage) return;
    const before = this.activity.tokens || { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0 };
    this.activity.tokens = {
      input: before.input + (usage.inputTokens || 0), cachedInput: before.cachedInput + (usage.cachedReadTokens || 0),
      output: before.output + (usage.outputTokens || 0), reasoning: before.reasoning + (usage.thoughtTokens || 0),
      total: before.total + (usage.totalTokens || 0),
    };
  }

  async close() {
    this.abort.abort();
    await this.rpc?.close();
  }
}

module.exports = GeminiAcp;
