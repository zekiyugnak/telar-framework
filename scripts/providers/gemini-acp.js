'use strict';
/**
 * Review provider for the Antigravity CLI (`agy acp`, Agent Client Protocol over stdio).
 * agy has no read-only mode: `plan` mode still writes to its own folder. So the package travels in
 * the prompt, the working directory is empty, the mode must be confirmed as `default` before every
 * turn, every permission request is rejected (one exception: web reading for a job without project
 * access, see decline), and every tool call is reported.
 *
 * How agy is paid cannot be proved: the protocol lists the sign-in methods that agy offers, but never
 * says which one is active. Checked instead: the Google account must be on offer, the agy settings name
 * no other method, API provider or credits, no API key is in the environment, and the runner stops when
 * the session names no plan. A key or Google Cloud sign-in kept elsewhere, for example in the keychain,
 * would not be noticed if the session still names a plan. `unproven` says so in every result.
 *
 * Limits of web reading: an address is judged by its text. A DNS name that resolves to a private address and
 * a redirect to one are not caught, because agy does the reading. A rejected request is trusted to stay undone.
 *
 * Own turn fields, both optional: `web` (true: the job may read the web) and `beforeTurn(activity)`. The
 * latter is called before anything of a turn is sent, with the live activity object, and stops the turn by
 * throwing. agy names the plan only when a session opens, so with beforeTurn every later turn first opens an
 * empty second session to read the plan again, and then sets model, effort and mode of the first one anew.
 * Whether agy itself looks the plan up again then is not proven.
 * `activity.webReads` maps tool call ids to the public addresses that were approved, or read without asking.
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { ReviewError, StdioRpc, capture } = require('./stdio-rpc');

const AUTH_REQUIRED = -32000; // ACP error code
const GOOGLE_ACCOUNT = 'oauth-personal';
const PAID_SIGN_INS = ['gemini-api-key', 'agent-platform', 'vertex-ai'];
const UNPROVEN = 'agy does not report which sign-in is active; nothing that Telar can see points to a paid one, but that is not a proof';

const plain = (text) => String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
const isSet = (value) => value !== null && value !== false && String(value).trim() !== '';

// --- Web reading -------------------------------------------------------------------------------------

const WEB_READ_KIND = 'fetch'; // ACP tool kind for "retrieving external data"; agy's own kind for web search is unproven
const WEB_TOOLS = ['read_url_content', 'search_web'];
const WEB_APPROVALS = 8; // single approvals per run, so that research cannot read without limit

const addressList = (type, ranges) => {
  const list = new net.BlockList();
  for (const range of ranges) { const [address, prefix] = range.split('/'); list.addSubnet(address, Number(prefix), type); }
  return list;
};
const NOT_PUBLIC_V4 = addressList('ipv4', ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4']);
// Only 2000::/3 is public at all. That leaves out loopback, fc00::/7, fe80::/10, multicast, and the IPv4-mapped, IPv4-compatible and NAT64 forms.
const GLOBAL_V6 = addressList('ipv6', ['2000::/3']);
const NOT_PUBLIC_V6 = addressList('ipv6', ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']); // Teredo and other special ones, documentation, 6to4
const LOCAL_NAME = /(^|\.)(localhost|localdomain|local|internal|intranet|private|lan|corp|home|home\.arpa)$/;

function isPublicHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (net.isIPv4(host)) return !NOT_PUBLIC_V4.check(host, 'ipv4');
  if (net.isIPv6(host)) return GLOBAL_V6.check(host, 'ipv6') && !NOT_PUBLIC_V6.check(host, 'ipv6');
  // Names such as 127.0.0.1.nip.io exist only to point to the address in them.
  return host.includes('.') && !LOCAL_NAME.test(host) && !/(^|\.)\d+\.\d+\.\d+\.\d+\./.test(host);
}

/** The address without its fragment if it is a complete http(s) URL of a public host, or undefined. */
function publicWebAddress(value) {
  // The URL parser repairs a missing //, white space and backslashes; another program may read those differently.
  if (typeof value !== 'string' || !/^https?:\/\/[^\s\\\p{Cc}]+$/iu.test(value)) return undefined;
  let url;
  try { url = new URL(value); } catch { return undefined; }
  if (url.username || url.password || !isPublicHost(url.hostname)) return undefined;
  url.hash = '';
  return url.href;
}

const ADDRESS_FIELD = /ur[il]s?$|^(href|links?|address|addresses)$/;
const LOCAL_FIELD = /command|cmd|shell|path|file|folder|directory|cwd|^(script|dir|program|executable|argv)$/;
const CONTENT_FIELD = /content|text|body|data|output|diff/; // e.g. fileContent: never repeated in a record
const LOCAL_TOOL = /command|cmd|shell|bash|terminal|exec|write|edit|delete|move|file|dir|grep|browser/;
const LOCAL_KINDS = ['read', 'edit', 'delete', 'move', 'execute'];

/**
 * What a tool call says about itself. agy does not document its fields, so all of rawInput and args is looked at.
 *   web      it can only be web access: the kind or the name says so, and nothing in it is local
 *   address  the only address in the address fields, if that is public
 *   only     true when no other field, such as a text, names another address
 *   local    something in it is local. Without web and local it does not say what it is.
 *   places   the paths, commands and addresses that make it local
 * The title is for people and counts for nothing.
 */
function describeCall({ kind, name, rawInput, args, locations }) {
  const inFields = new Map(); // text -> public address or undefined
  const anywhere = new Set();
  const places = [];
  let local = LOCAL_KINDS.includes(kind) || LOCAL_TOOL.test(plain(name ?? ''));
  const visit = (field, value) => {
    if (LOCAL_FIELD.test(field) && isSet(value)) {
      local = true;
      if (typeof value === 'string' && !CONTENT_FIELD.test(field)) places.push(value);
    }
    if (Array.isArray(value)) value.forEach((entry) => visit(field, entry));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([key, inner]) => visit(plain(key), inner));
    else if (ADDRESS_FIELD.test(field)) {
      const address = publicWebAddress(value);
      inFields.set(address ?? `${value}`, address);
      anywhere.add(address ?? `${value}`);
      if (isSet(value) && !address) { local = true; places.push(`${value}`); } // a private address, a file, or something unreadable
    } else if (typeof value === 'string') {
      for (const [found] of value.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi)) {
        const text = found.replace(/[.,;:)\]]+$/, '');
        anywhere.add(publicWebAddress(text) ?? text);
      }
    }
  };
  visit('', rawInput);
  visit('', args);
  // A location is a file, unless it repeats the address.
  for (const { path: place } of locations ?? []) visit(publicWebAddress(place) ? 'url' : 'path', place);
  const web = !local && (kind === WEB_READ_KIND || WEB_TOOLS.includes(name));
  return { web, local, places, address: inFields.size === 1 ? [...inFields.values()][0] : undefined, only: anywhere.size === 1 && typeof rawInput !== 'string' && typeof args !== 'string' };
}

// --- Sign-in and errors ------------------------------------------------------------------------------

/**
 * What the settings say about a paid sign-in, or undefined. The setting for the sign-in is not documented,
 * so every value and every key is looked at: one of the known names, or an API key field that is filled in.
 * The answer is one of our own words, never a text from the file, because that could be the key.
 */
function paidSignIn(value, key = '') {
  if (!isSet(value)) return undefined;
  const named = (text) => PAID_SIGN_INS.find((name) => plain(name) === plain(text));
  const found = named(key) ?? (plain(key).endsWith('apikey') ? 'API key' : undefined);
  if (found || typeof value !== 'object') return found ?? named(value);
  for (const [name, inner] of Object.entries(value)) {
    const deeper = paidSignIn(inner, name);
    if (deeper) return deeper;
  }
  return undefined;
}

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
  static access = ['none', 'read'];
  /** Full path on purpose: the `agy` on PATH can be the Antigravity IDE launcher. */
  static defaultProgram = () => path.join(os.homedir(), '.local/bin/agy');

  constructor({ command, cwd, deadline, timing, access }) {
    this.options = { cwd, deadline, timing };
    this.access = access;
    this.web = false;
    this.webClosed = false; // for good, once the model used a local tool: what it saw there could leave in an address
    this.webApproved = 0; // in all turns together
    this.calls = new Map(); // tool calls by id, as far as agy described them
    this.refused = new Set(); // ids
    this.reports = []; // one per tool call, see report()
    this.turns = 0;
    this.command = command;
    this.messages = new Map(); // text per message id; reset for every turn
    this.abort = new AbortController();
    this.activity = { commands: [], toolCalls: [], declinedRequests: [], webReads: new Map(), reported: null, reroutedTo: null, tokens: null, plan: null };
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
    const { authMethods } = await this.rpc.request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'telar-review', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    if (!authMethods?.some(({ id }) => id === GOOGLE_ACCOUNT)) throw new ReviewError('paid_route_blocked', `agy does not offer the Google account sign-in (${GOOGLE_ACCOUNT})`);
    // The plan and the models are only known from a session reply. No content is sent before run().
    const session = await this.rpc.request('session/new', { cwd: this.options.cwd, mcpServers: [] });
    this.useSession(session.sessionId, session);
    const efforts = this.option('thought_level')?.options.map((option) => option.value) || [];
    const models = (this.option('model')?.options || []).map((option) => ({ name: option.value, hidden: false, efforts }));
    return { route: 'subscription', unproven: UNPROVEN, quota, models };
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
    const signIn = paidSignIn(settings);
    if (signIn) throw new ReviewError('paid_route_blocked', `the agy settings name the sign-in ${signIn}; only ${GOOGLE_ACCOUNT} is accepted`);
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

  useSession(sessionId, session) {
    this.sessionId = sessionId;
    this.configOptions = session.configOptions || [];
    this.usePlan(session);
  }

  usePlan({ _meta }) { this.activity.plan = _meta?.antigravity?.tier?.id ?? null; }

  option(id) { return this.configOptions.find((option) => option.id === id); }

  /**
   * Model, effort and mode, confirmed by agy's own report. set_mode is the documented way to set the
   * mode, but its reply is empty, so the mode option is what proves it. With `anew` everything is sent
   * again: what agy reported earlier may no longer be true.
   */
  async prepare(job, { anew = false } = {}) {
    const { sessionId } = this;
    const wanted = { model: job.model, thought_level: job.effort, mode: 'default' };
    for (const [configId, value] of Object.entries(wanted)) {
      if (!anew && this.option(configId)?.currentValue === value) continue;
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
    // The conversation stays in its own session; a second one only serves to read the plan. Whether opening it
    // changes the settings of the first one is not known, so those are then sent and confirmed again.
    const anew = Boolean(job.beforeTurn) && this.turns > 0;
    if (anew) this.usePlan(await this.rpc.request('session/new', { cwd: this.options.cwd, mcpServers: [] }));
    job.beforeTurn?.(this.activity);
    this.turns += 1;
    await this.prepare(job, { anew });
    // Only a job that sends no project files may read the web, and only when it asks; no other turn field can open anything.
    this.web = this.access === 'none' && job.web === true;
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
      this.observe(update, { isNew: true });
    } else if (update.sessionUpdate === 'tool_call_update') {
      this.observe({ ...this.calls.get(update.toolCallId), ...update }); // names only what changed
    } else if (update.sessionUpdate === 'config_option_update') {
      this.configOptions = update.configOptions;
    } else if (update.sessionUpdate === 'current_mode_update') {
      this.configOptions = this.configOptions.map((option) => (option.id === 'mode' ? { ...option, currentValue: update.currentModeId } : option));
    }
  }

  /** Keeps track of a reported tool call: which page it reads, or that it is a local one. */
  observe(call, { isNew = false } = {}) {
    const { toolCallId: id, status } = call;
    this.calls.set(id, call);
    const described = describeCall(call);
    const { web, address } = described;
    if (!web) this.webClosed = true;
    if (!web || status === 'failed') this.activity.webReads.delete(id);
    else if (address && !this.refused.has(id)) this.activity.webReads.set(id, address);
    this.report(call, described, isNew);
  }

  /**
   * Puts a tool call into the activity, and corrects it when a later update says more. What was once seen in a
   * call stays, because an update can replace its fields. `commands` holds every call that ran, or may have run,
   * except web reads that the job may do: the "//" of their address would look like a file outside the work
   * directory. A refused call did not run, unless agy says that it was completed.
   */
  report({ toolCallId: id, name, args, locations, status }, { web, local, places }, isNew) {
    let report = isNew ? undefined : this.reports.findLast((entry) => entry.id === id);
    if (!report) this.reports.push(report = { id, name: undefined, parts: new Set(), local: false, shownAt: undefined });
    const { parts } = report;
    report.name = name ?? report.name;
    for (const part of [...(locations ?? []).map((location) => location.path), args?.CommandLine, args?.Url, ...places]) if (part) parts.add(part);
    report.local ||= local;
    report.ran = (report.local || !web || !this.web) && (!this.refused.has(id) || status === 'completed');
    report.text = [report.name, ...parts].filter(Boolean).join(' ');
    const { activity } = this;
    if (isNew || report.ran) report.shownAt ??= activity.toolCalls.push('') - 1;
    if (report.shownAt !== undefined) activity.toolCalls[report.shownAt] = report.text.slice(0, 200);
    activity.commands = this.reports.filter(({ ran }) => ran).map(({ text }) => ({ text }));
  }

  /**
   * Every request of the agent is rejected, except one narrow case: a job without project access that asks
   * for web reading (turn.web) gets a few single approvals. Reading is what ACP calls the tool kind "fetch";
   * which kind agy really sends for its web search is not proven, so anything else is rejected and the
   * research then has no sources. `plan` mode is never used: it still writes to agy's own folder.
   */
  decline(method, params) {
    const { options = [], toolCall } = params;
    if (method !== 'session/request_permission') {
      this.activity.declinedRequests.push(method);
      return { error: { code: -32601, message: 'not supported by the review client' } };
    }
    const approve = this.webApproval(params);
    const id = toolCall?.toolCallId;
    const call = { ...this.calls.get(id), ...toolCall }; // later updates name only what changed since
    if (id !== undefined) this.calls.set(id, call);
    if (approve) {
      this.webApproved += 1;
      this.activity.toolCalls.push(`web read approved: ${approve.address}`);
      this.activity.webReads.set(id, approve.address);
      return { result: { outcome: { outcome: 'selected', optionId: approve.optionId } } };
    }
    if (!describeCall(toolCall ?? {}).web) this.webClosed = true;
    if (id !== undefined) this.refused.add(id);
    this.activity.webReads.delete(id);
    // A call that was reported before its request counted as one that ran; now it is known that it did not.
    if (this.reports.some((entry) => entry.id === id)) this.report(call, describeCall(call), false);
    this.activity.declinedRequests.push(method);
    // Not reject_always: that could be stored in the user's settings.
    const reject = options.find((option) => option.kind === 'reject_once');
    return { result: { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } } };
  }

  /** The allow_once option and the address of a web read that may be approved now, or undefined. Never allow_always. */
  webApproval({ toolCall, options = [] }) {
    if (!this.web || this.webClosed || this.webApproved >= WEB_APPROVALS || toolCall?.kind !== WEB_READ_KIND) return undefined;
    const { web, address, only } = describeCall(toolCall);
    const option = options.find(({ kind }) => kind === 'allow_once');
    return web && address && only && option ? { optionId: option.optionId, address } : undefined;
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
