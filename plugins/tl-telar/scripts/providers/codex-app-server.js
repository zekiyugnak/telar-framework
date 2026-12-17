'use strict';
/**
 * Review provider for the Codex App Server (`codex app-server`, stdio): one process per run,
 * ChatGPT sign-in only, read-only sandbox, every approval request declined.
 */

const { ReviewError, StdioRpc } = require('./stdio-rpc');

// MCP servers are added per run. These settings apply to our thread only; user configuration is never written.
const LEAN_CONFIG = {
  'features.plugins': false, 'features.apps': false, 'features.hooks': false,
  'agents.enabled': false, 'skills.include_instructions': false, web_search: 'disabled',
};

const ERROR_CLASSES = {
  usageLimitExceeded: 'quota', rateLimitExceeded: 'quota', unauthorized: 'auth', modelNotFound: 'model_unresolved',
  serverOverloaded: 'unavailable', internalServerError: 'unavailable', httpConnectionFailed: 'unavailable',
  responseStreamConnectionFailed: 'unavailable', responseStreamDisconnected: 'unavailable', responseTooManyFailedAttempts: 'unavailable',
};

/** codexErrorInfo is a name, or an object whose only key is the name. */
function classify(info, fallback) {
  const name = typeof info === 'string' ? info : Object.keys(info || {})[0];
  if (/SpendLimitExceeded$/.test(name)) return 'paid_route_blocked';
  return ERROR_CLASSES[name] || fallback;
}

/** Settings that send a ChatGPT sign-in somewhere other than OpenAI's own subscription endpoint. */
function usesCustomEndpoint(config) {
  return [config, config.profiles?.[config.profile]].some((settings) => settings && (
    (settings.model_provider && settings.model_provider !== 'openai') || settings.openai_base_url || settings.model_providers?.openai
    || (settings.chatgpt_base_url && !settings.chatgpt_base_url.startsWith('https://chatgpt.com/'))));
}

// Tools that can reach further than the sandboxed shell commands, which are recorded separately.
const NOTABLE_ITEMS = ['fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'subAgentActivity', 'webSearch', 'imageGeneration'];

/** Every approval, permission or question from the server is refused. */
function decline(method) {
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') return { result: { decision: 'decline' } };
  if (method === 'mcpServer/elicitation/request') return { result: { action: 'decline', content: null } };
  if (method === 'item/permissions/requestApproval') return { result: { permissions: {}, scope: 'turn' } };
  return { error: { code: -32000, message: 'declined by the review client' } };
}

class CodexAppServer {
  static minTimeoutSec = 0;
  static packageInPrompt = false;
  static defaultProgram = () => 'codex';

  constructor({ command, cwd, deadline, timing }) {
    this.options = { cwd, deadline, timing };
    this.command = [...command, 'app-server'];
    this.activity = { commands: [], toolCalls: [], declinedRequests: [], reported: null, reroutedTo: null, tokens: null, plan: null };
    this.turns = new Map();
  }

  async preflight() {
    this.rpc = new StdioRpc(this.command, {
      ...this.options,
      env: ['CODEX_HOME'],
      classify: (error, method) => classify(error.data?.codexErrorInfo, method.startsWith('turn/') ? 'turn_failed' : 'unavailable'),
      onRequest: (method) => { this.activity.declinedRequests.push(method); return decline(method); },
      onNotification: (method, params) => this.onNotification(method, params),
    });
    await this.rpc.request('initialize', { clientInfo: { name: 'telar-review', title: null, version: '1' }, capabilities: null });
    this.rpc.notify('initialized');

    const { account } = await this.rpc.request('account/read', {});
    if (!account) throw new ReviewError('auth', 'Codex is not signed in');
    if (account.type !== 'chatgpt') throw new ReviewError('paid_route_blocked', `Codex uses a ${account.type} sign-in, not a ChatGPT subscription`);
    this.activity.plan = account.planType ?? null;
    const quota = await this.quota();
    const models = await this.models();

    // Only the endpoint settings and the MCP server names are taken from the user's configuration.
    const { config = {} } = await this.rpc.request('config/read', { includeLayers: false });
    if (usesCustomEndpoint(config)) throw new ReviewError('paid_route_blocked', 'Codex is configured with a custom model provider or endpoint');
    const servers = Object.keys(config.mcp_servers || {}).map((name) => [`mcp_servers.${name}.enabled`, false]);
    this.config = { ...LEAN_CONFIG, ...Object.fromEntries(servers) };
    return { route: 'subscription', quota, models }; // a ChatGPT sign-in and OpenAI's own endpoint, both checked above
  }

  async quota(ms) {
    const { rateLimits = {}, ordinaryUsageAllowed = null } = await this.rpc.request('account/rateLimits/read', undefined, ms);
    const windows = ['primary', 'secondary'].filter((name) => rateLimits[name]).map((name) => {
      const { usedPercent, windowDurationMins = null, resetsAt = null } = rateLimits[name];
      return { name, usedPercent, windowDurationMins, resetsAt };
    });
    return { allowed: ordinaryUsageAllowed, windows };
  }

  async models() {
    const models = [];
    let cursor = null;
    do {
      const page = await this.rpc.request('model/list', { cursor, limit: 100, includeHidden: true });
      models.push(...page.data.map((entry) => ({
        name: entry.model, hidden: entry.hidden, efforts: entry.supportedReasoningEfforts.map((option) => option.reasoningEffort),
      })));
      cursor = page.nextCursor;
    } while (cursor);
    return models;
  }

  async openThread(method, params, job) {
    const reply = await this.rpc.request(method, {
      ...params, model: job.model, cwd: this.options.cwd, sandbox: 'read-only', approvalPolicy: 'never', config: this.config,
    });
    this.threadId = reply.thread.id;
    job.onThread(this.threadId);
    this.activity.reported = reply.model;
    if (reply.sandbox?.type !== 'readOnly' || reply.sandbox.networkAccess) throw new ReviewError('turn_failed', 'Codex did not open a read-only thread');
  }

  async resume(threadId, job) { await this.openThread('thread/resume', { threadId }, job); }

  /** One turn in the open thread; opens a new thread first when there is none. Returns the answer text. */
  async run(prompt, job) {
    if (!this.threadId) await this.openThread('thread/start', { serviceName: 'telar-review', ephemeral: false }, job);
    const { turn: { id: turnId } } = await this.rpc.request('turn/start', {
      threadId: this.threadId, model: job.model, effort: job.effort, outputSchema: job.schema,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    });
    const { messages, completed } = this.turnState(turnId);
    const turn = await this.rpc.finishTurn(completed, () => this.rpc.call('turn/interrupt', { threadId: this.threadId, turnId }));
    if (turn.status !== 'completed') {
      throw ReviewError.fromServer(classify(turn.error?.codexErrorInfo, 'turn_failed'), turn.error?.message || `the turn ended as ${turn.status}`);
    }
    const final = messages.filter((message) => message.phase === 'final_answer').pop() || messages.pop();
    return final?.text ?? '';
  }

  /** Kept per turn id, because events of a turn can arrive before the reply that names it. */
  turnState(turnId) {
    if (!this.turns.has(turnId)) {
      const state = { messages: [] };
      state.completed = new Promise((resolve) => { state.complete = resolve; });
      this.turns.set(turnId, state);
    }
    return this.turns.get(turnId);
  }

  onNotification(method, params) {
    if (params.threadId !== this.threadId) return;
    if (method === 'turn/completed') this.turnState(params.turn.id).complete(params.turn);
    else if (method === 'model/rerouted') this.activity.reroutedTo = params.toModel;
    else if (method === 'thread/tokenUsage/updated') this.countTokens(params.tokenUsage);
    else if (method === 'item/completed') {
      const { item, turnId } = params;
      if (item.type === 'agentMessage') this.turnState(turnId).messages.push(item);
      else if (item.type === 'commandExecution') this.activity.commands.push({ text: item.command, cwd: item.cwd });
      else if (NOTABLE_ITEMS.includes(item.type)) this.activity.toolCalls.push(item.type);
    }
  }

  // Totals cover the whole thread and repeat, so this run is the distance from the first total seen.
  countTokens({ total, last }) {
    this.tokensBefore ??= Object.fromEntries(Object.entries(total).map(([key, value]) => [key, value - last[key]]));
    const spent = (key) => total[key] - this.tokensBefore[key];
    this.activity.tokens = {
      input: spent('inputTokens'), cachedInput: spent('cachedInputTokens'), output: spent('outputTokens'),
      reasoning: spent('reasoningOutputTokens'), total: spent('totalTokens'),
    };
  }

  async close() { await this.rpc?.close(); }
}

module.exports = CodexAppServer;
