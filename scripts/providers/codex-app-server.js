'use strict';
/**
 * Provider for the Codex App Server (`codex app-server`, stdio): one process per run, ChatGPT sign-in
 * only, every approval request declined. The sandbox is read-only. With write access it also lets the
 * model change its working directory (a copy of the project) and a directory for temporary files.
 *
 * The sandbox limits writing and the network, not reading: Codex can read every file that the user can
 * read, and what it reads goes to OpenAI.
 *
 * Codex runs a command that matches an allow rule (<configuration folder>/rules/*.rules) outside the
 * sandbox, whatever policy the thread reports and although no approval is ever given. Checked for 0.177.4:
 * only the non-interactive command of the CLI has --ignore-rules. The App Server has no option, request field or configuration key
 * for it (`ignoreRules` in its schema belongs to automatic approval reviews). So writing does not start
 * while there is an allow rule, and a read-only run carries a warning.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { ReviewError, StdioRpc } = require('./stdio-rpc');

// MCP servers are added per run. These settings apply to our thread only; user configuration is never written.
const LEAN_CONFIG = {
  'features.plugins': false, 'features.apps': false, 'features.hooks': false,
  'agents.enabled': false, 'skills.include_instructions': false, web_search: 'disabled',
};

/**
 * The write sandbox as thread settings. Not the sandboxPolicy of a turn: the server never reports that
 * one back, while the reply that opens a thread shows the policy of the thread (see checkSandbox).
 */
const writeConfig = (scratch) => ({
  'sandbox_workspace_write.writable_roots': [scratch], 'sandbox_workspace_write.network_access': false,
  // Without these two the shared temporary directories are writable, and other projects can lie there.
  'sandbox_workspace_write.exclude_slash_tmp': true, 'sandbox_workspace_write.exclude_tmpdir_env_var': true,
  'shell_environment_policy.set.TMPDIR': scratch,
});

const READS_EVERYTHING = 'the sandbox does not limit reading, so the model can read files outside the project and send them to OpenAI; outsideRead shows only what its commands reveal';

/**
 * How many rules of a rules file may let a command run outside the sandbox. Counts in doubt: a rule without
 * a decision is an allow rule, and code that builds rules counts as one. Never returns what a rule says.
 */
function countAllowRules(text) {
  const decisions = /^(allow|prompt|forbidden|deny)$/;
  // Without comments, and without the content of strings other than a decision, which could look like code.
  const code = text.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#.*/g,
    (token) => (token[0] === '#' ? '' : decisions.test(token.slice(1, -1)) ? `"${token.slice(1, -1)}"` : '""'));
  const [before, ...rules] = code.split(/\b(?:prefix_rule|network_rule)\b/);
  const allowing = rules.filter((rule) => {
    const found = [...rule.matchAll(/\bdecision\s*=\s*("\w+")?/g)].map((match) => match[1]);
    return found.length !== 1 || !['"prompt"', '"forbidden"', '"deny"'].includes(found[0]);
  }).length;
  const builds = /\b(?:def|for|load|lambda)\b/.test(code) || (!rules.length && before.replace(/\bhost_executable\b/g, '').match(/\w\s*\(/));
  return allowing || (builds ? 1 : 0);
}

/**
 * The allow rules that a thread would load, from the folders that the server itself names as configuration
 * layers: { count, folders }. `unclear` says why the answer cannot be trusted.
 */
function findAllowRules(layers) {
  if (!Array.isArray(layers) || !layers.length) return { count: 0, folders: [], unclear: 'Codex does not say which configuration folders it uses' };
  const folders = new Set(layers.filter((layer) => !layer.disabledReason).map(({ name = {} }) => {
    if (name.type === 'project') return name.dotCodexFolder;
    // Whether Codex loads rules from the folder of its packaged defaults is not documented, so it counts. The other layers have no folder.
    return ['user', 'system', 'packagedDefaults'].includes(name.type) ? path.dirname(name.file) : null;
  }).filter(Boolean));
  const found = { count: 0, folders: [] };
  for (const folder of [...folders].map((dir) => path.join(dir, 'rules'))) {
    try {
      const count = fs.readdirSync(folder).filter((name) => name.endsWith('.rules'))
        .reduce((sum, name) => sum + countAllowRules(fs.readFileSync(path.join(folder, name), 'utf8')), 0);
      if (count) { found.count += count; found.folders.push(folder); }
    } catch (error) { if (error.code !== 'ENOENT') found.unclear = `the rules in ${folder} cannot be read (${error.code ?? 'error'})`; }
  }
  return found;
}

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
const LOCAL_ITEMS = ['fileChange', 'mcpToolCall', 'dynamicToolCall']; // these can reach files or programs of this computer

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
  static access = ['none', 'read', 'write'];
  static defaultProgram = () => 'codex';

  constructor({ command, cwd, deadline, timing, access, scratch }) {
    this.options = { cwd, deadline, timing };
    this.access = access;
    this.writes = access === 'write';
    this.scratch = scratch;
    this.command = [...command, 'app-server'];
    this.activity = { commands: [], toolCalls: [], declinedRequests: [], reported: null, reroutedTo: null, tokens: null, plan: null };
    this.turns = new Map();
    this.running = new Map(); // item id -> its entry in activity.commands, from item/started until item/completed
    this.declinedItems = new Set();
  }

  async preflight() {
    this.rpc = new StdioRpc(this.command, {
      ...this.options,
      env: ['CODEX_HOME'],
      classify: (error, method) => classify(error.data?.codexErrorInfo, method.startsWith('turn/') ? 'turn_failed' : 'unavailable'),
      onRequest: (method, params) => this.onRequest(method, params),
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

    // Only the endpoint settings, the MCP server names and the configuration folders are taken from the user's configuration.
    const config = await this.readConfig();
    if (usesCustomEndpoint(config)) throw new ReviewError('paid_route_blocked', 'Codex is configured with a custom model provider or endpoint');
    const bypass = this.checkRules();
    const servers = Object.keys(config.mcp_servers || {}).map((name) => [`mcp_servers.${name}.enabled`, false]);
    this.config = { ...LEAN_CONFIG, ...Object.fromEntries(servers), ...(this.writes && writeConfig(this.scratch)) };
    // A ChatGPT sign-in and OpenAI's own endpoint, both checked above; the runner checks the plan.
    const unproven = [this.writes && READS_EVERYTHING, bypass].filter(Boolean).join('; ');
    return { route: 'subscription', quota, models, ...(unproven && { unproven }) };
  }

  async readConfig() {
    const { config = {}, layers } = await this.rpc.request('config/read', { includeLayers: true, cwd: this.options.cwd });
    this.layers = layers;
    return config;
  }

  /** Throws for a run that writes when an allow rule could lead out of the sandbox; returns the warning for any other run. */
  checkRules() {
    const { count, folders, unclear } = findAllowRules(this.layers);
    if (this.writes && (count || unclear)) {
      const why = count ? `Codex has ${count} allow rule(s) in ${folders.join(' and ')}` : unclear;
      throw new ReviewError('sandbox_bypass', `${why}; Codex runs a command that matches an allow rule outside the sandbox, and its App Server cannot be told to ignore the rules, so nothing was started. Writing needs a Codex without allow rules, for example a CODEX_HOME of its own with its own sign-in`);
    }
    if (!count) return unclear && `${unclear}, so an allow rule may let a command run outside the sandbox`;
    return `the run is read-only, but Codex has ${count} allow rule(s) in ${folders.join(' and ')}, and a command that matches one runs outside the sandbox: it can write files and use the network`;
  }

  async quota(ms) {
    const { rateLimits, rateLimitsByLimitId, ordinaryUsageAllowed } = await this.rpc.request('account/rateLimits/read', undefined, ms);
    const byId = Object.entries(rateLimitsByLimitId ?? {}).map(([limitId, limit]) => ({ ...limit, limitId }));
    this.limits = { allowed: ordinaryUsageAllowed ?? null, snapshots: [{ ...rateLimits }, ...byId] };
    return this.currentQuota();
  }

  /**
   * Every limit of the account as the server last reported it. Only normalModelSlug says which model a
   * limit is for, so one without it counts for every model, and so does the general one, which comes
   * first. The credit balance stays here.
   */
  currentQuota() {
    const { allowed, snapshots } = this.limits;
    const windows = new Map(); // `rateLimits` repeats one entry of rateLimitsByLimitId
    for (const [index, { limitId, normalModelSlug, ...limit }] of snapshots.entries()) {
      const model = index > 0 && normalModelSlug;
      for (const name of ['primary', 'secondary'].filter((key) => limit[key])) {
        const { usedPercent, windowDurationMins = null, resetsAt = null } = limit[name];
        const window = { name, ...(limitId && { limit: limitId }), ...(model && { model }), usedPercent, windowDurationMins, resetsAt };
        windows.set(JSON.stringify(window), window);
      }
    }
    const credits = snapshots.map((limit) => limit.credits).filter(Boolean);
    const none = credits.some(({ hasCredits, unlimited }) => hasCredits === false && unlimited === false);
    return {
      allowed, windows: [...windows.values()],
      credits: credits.some(({ hasCredits, unlimited }) => hasCredits || unlimited) || (none ? false : 'unknown'),
      spendControlReached: snapshots.some((limit) => limit.spendControlReached),
    };
  }

  /** An update is sparse: a field that is null keeps its earlier value. */
  updateLimits(update) {
    const known = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null));
    const { snapshots } = this.limits;
    const same = snapshots.filter((limit, index) => (known.limitId ? limit.limitId === known.limitId : index === 0));
    if (same.length) same.forEach((limit) => Object.assign(limit, known));
    else snapshots.push(known);
    this.checkCredits();
  }

  /** Called for every update, also between two turns: a quota that is read again later can be older than this. */
  checkCredits() {
    this.risk ??= this.creditRisk?.(this.currentQuota());
    if (this.risk) this.onRisk?.();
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
    this.creditRisk = job.creditRisk;
    const reply = await this.rpc.request(method, {
      ...params, model: job.model, cwd: this.options.cwd, sandbox: this.writes ? 'workspace-write' : 'read-only', approvalPolicy: 'never', config: this.config,
    });
    this.threadId = reply.thread.id;
    job.onThread(this.threadId);
    this.activity.reported = reply.model;
    this.checkSandbox(reply);
    if (this.writes) this.checkRules(); // again: the thread has loaded the rules only now
  }

  /** No turn starts unless the server reports exactly the sandbox that was asked for. */
  checkSandbox({ sandbox, cwd }) {
    if (!this.writes) {
      if (sandbox?.type !== 'readOnly' || sandbox.networkAccess) throw new ReviewError('turn_failed', 'Codex did not open a read-only thread');
      return;
    }
    const { writableRoots, ...rest } = sandbox ?? {};
    const own = [this.options.cwd, this.scratch];
    const asked = cwd === this.options.cwd && Array.isArray(writableRoots) && writableRoots.every((root) => own.includes(root))
      && isDeepStrictEqual(rest, { type: 'workspaceWrite', networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true });
    if (!asked) throw new ReviewError('unavailable', `Codex did not confirm the write sandbox that Telar asked for, so nothing was started: ${JSON.stringify(sandbox ?? null).slice(0, 300)}`);
  }

  async resume(threadId, job) { await this.openThread('thread/resume', { threadId }, job); }

  /**
   * One turn in the open thread; opens a new thread first when there is none. Returns the answer text.
   *
   * job.creditRisk(quota) returns an error as soon as credits could pay for more. It is asked before the
   * turn and after every limit update, during a turn and between two; a running turn is interrupted, and no
   * other one starts. Remaining risk: usage is only known when the server reports it, so a model call that
   * is already running can still cross the limit, and without any update the turn runs to its end.
   * reservePercent is the distance that keeps this away from the point where credits are used; a high value
   * leaves little of it.
   */
  async run(prompt, job) {
    if (!this.threadId) await this.openThread('thread/start', { serviceName: 'telar-review', ephemeral: false }, job);
    const limitReached = new Promise((resolve) => { this.onRisk = resolve; });
    this.checkCredits();
    if (this.risk) throw this.risk;
    const { turn: { id: turnId } } = await this.rpc.request('turn/start', {
      threadId: this.threadId, model: job.model, effort: job.effort, outputSchema: job.schema,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    });
    const { messages, completed } = this.turnState(turnId);
    const interrupt = () => this.rpc.call('turn/interrupt', { threadId: this.threadId, turnId });
    const stopped = limitReached.then(() => {
      interrupt().catch(() => {}); // the turn can be over already; an answer that was complete is kept
      return this.rpc.race(completed, this.options.timing.interruptMs, this.risk);
    });
    const turn = await this.rpc.finishTurn(Promise.race([completed, stopped]), interrupt).finally(() => { this.onRisk = null; });
    if (this.escaped) throw new ReviewError('turn_failed', `Codex changed a file outside its copy of the project; check it: ${this.escaped}`);
    if (this.risk && turn.status === 'interrupted') throw this.risk;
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
    if (method === 'account/rateLimits/updated' && this.limits) this.updateLimits(params.rateLimits); // names no thread
    if (params.threadId !== this.threadId) return;
    if (method === 'turn/completed') this.turnState(params.turn.id).complete(params.turn);
    else if (method === 'model/rerouted') this.activity.reroutedTo = params.toModel;
    else if (method === 'thread/tokenUsage/updated') this.countTokens(params.tokenUsage);
    else if (method === 'item/started') this.countTool(params.item, false);
    else if (method === 'item/completed') {
      const { item, turnId } = params;
      if (item.type === 'agentMessage') this.turnState(turnId).messages.push(item);
      else if (item.type === 'fileChange' && this.writes) this.checkChanges(item);
      else this.countTool(item, true);
    }
  }

  /**
   * Lists a command or tool once, from its start on: a turn can end while a command is still running, and
   * then no item/completed follows. Whether it was refused is certain only when it completes; until then
   * a request that was declined here counts as refused.
   */
  countTool({ id, type, command, cwd, status }, completed) {
    const isCommand = type === 'commandExecution';
    if (!isCommand && !NOTABLE_ITEMS.includes(type)) return;
    if (type === 'fileChange' && this.writes) return; // expected, so not listed as a tool call
    const entry = this.running.get(id) ?? {};
    Object.assign(entry, isCommand ? { text: command, cwd } : { text: type }, { refused: status === 'declined' || (!completed && this.declinedItems.has(id)) });
    if (!this.running.has(id)) {
      if (!isCommand) this.activity.toolCalls.push(type);
      if (isCommand || LOCAL_ITEMS.includes(type)) this.activity.commands.push(entry);
    }
    if (completed) this.running.delete(id);
    else this.running.set(id, entry);
  }

  onRequest(method, { itemId }) {
    this.activity.declinedRequests.push(method);
    if (/^item\/(commandExecution|fileChange)\/requestApproval$/.test(method)) { // other requests do not stop the item they name
      this.declinedItems.add(itemId);
      const entry = this.running.get(itemId);
      if (entry) entry.refused = true;
    }
    return decline(method);
  }

  /** A change that the server reports as done outside the two writable directories means that the sandbox did not hold. */
  checkChanges({ status, changes = [] }) {
    const own = [this.options.cwd, this.scratch];
    const inside = (file) => own.some((dir) => path.resolve(dir, file).startsWith(`${dir}${path.sep}`));
    if (status === 'completed') this.escaped ??= changes.flatMap(({ path: file, kind }) => [file, kind?.move_path]).find((file) => file && !inside(file));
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
