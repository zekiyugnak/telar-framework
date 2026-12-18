'use strict';
// Scripted stand-in for `codex app-server`. Common scenario keys: see fake-rpc.js. Codex-only keys:
//   account, quota, config, threadStart   override the default replies; the account has no credits unless rateLimits.credits says so
//   layers       configuration layers; default: the user layer in $HOME/.codex, so a test can put rules there
//   lateRules    text of a rules file that appears in $HOME/.codex/rules while a thread is opened
//   models       pages of [name, hidden, efforts]
//   quotas       one quota per account/rateLimits/read; the last one repeats. `updates`: rate limit updates sent just before that reply
//   turns[]      also: status, retry, reroutedTo, strayTurn (events of another turn), toolItem (an item type or a whole item),
//                started (items that only start: no item/completed follows before the turn ends; sent before an approval request, which names item "c"),
//                limits (rate limit updates sent during the turn),
//                edits (changes to the working directory, see applyEdit; made as soon as the turn starts)
const fs = require('node:fs');
const path = require('node:path');
const { scenario, serve, answer, persist, isPersisted } = require('./fake-rpc');

/** One of { path, text | base64 | link | remove | mode | repeat }. */
function applyEdit({ path: file, text, base64, link, remove, mode, repeat }) {
  if (remove) return fs.rmSync(file, { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (link !== undefined) return fs.symlinkSync(link, file);
  if (repeat !== undefined) fs.writeFileSync(file, `// ${'x'.repeat(repeat)}\n`);
  else if (text !== undefined || base64 !== undefined) fs.writeFileSync(file, text ?? Buffer.from(base64, 'base64'));
  return mode === undefined ? undefined : fs.chmodSync(file, mode);
}

/** The policy of a thread as the real server derives it from the sandbox mode and the configuration. */
function sandboxOf({ sandbox, config = {} }) {
  if (sandbox !== 'workspace-write') return { type: 'readOnly', networkAccess: false };
  const setting = (name) => config[`sandbox_workspace_write.${name}`];
  return {
    type: 'workspaceWrite', writableRoots: setting('writable_roots') ?? [], networkAccess: setting('network_access') ?? false,
    excludeTmpdirEnvVar: setting('exclude_tmpdir_env_var') ?? false, excludeSlashTmp: setting('exclude_slash_tmp') ?? false,
  };
}

const model = (name, hidden = false, efforts = ['low', 'high']) => ({
  id: name, model: name, displayName: name, description: '', hidden, isDefault: false, defaultReasoningEffort: 'low',
  supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' })),
});
// The winner is on page two, next to a higher version that is hidden.
const MODELS = [[['gpt-6.9-sol'], ['gpt-7-astra']], [['gpt-6.10-sol'], ['gpt-8-sol', true], ['gpt-9-sol-mini']]];
const USAGE = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, reasoningOutputTokens: 5, totalTokens: 110 };

let turn = null;
let spent = 0;

const sendLimits = (list = []) => list.forEach((rateLimits) => server.send({ method: 'account/rateLimits/updated', params: { rateLimits } })); // names no thread

function startTurn({ threadId }) {
  const script = server.nextTurn();
  const turnId = `turn-${Math.random()}`;
  const notify = (method, params) => server.send({ method, params: { threadId, turnId, ...params } });
  const item = (value) => notify('item/completed', { completedAtMs: 0, item: value });
  const complete = (status, error = null) => notify('turn/completed', { turn: { id: turnId, items: [], status, error } });
  const finish = () => {
    if (script.malformed) item(null);
    for (const command of script.commands || []) {
      item({ type: 'commandExecution', id: 'c', command, commandActions: [], cwd: process.cwd(), status: 'completed', aggregatedOutput: 'SOURCE-OUTPUT' });
    }
    if (script.reroutedTo) notify('model/rerouted', { fromModel: 'x', toModel: script.reroutedTo, reason: 'other' });
    spent += 1;
    const total = Object.fromEntries(Object.entries(USAGE).map(([key, value]) => [key, value * spent]));
    // The real server repeats this notification when only the rate limits changed.
    notify('thread/tokenUsage/updated', { tokenUsage: { last: USAGE, total } });
    notify('thread/tokenUsage/updated', { tokenUsage: { last: USAGE, total } });
    if (script.error) return complete('failed', script.error);
    item({ type: 'agentMessage', id: 'm0', text: 'Reading the package.', phase: 'commentary' });
    item({ type: 'agentMessage', id: 'm1', text: answer(script), phase: 'final_answer' });
    return complete(script.status || 'completed');
  };
  const stray = () => {
    notify('item/completed', { turnId: 'stray', completedAtMs: 0, item: { type: 'agentMessage', id: 's', text: '{"findings":["STRAY"]}', phase: 'final_answer' } });
    notify('turn/completed', { turn: { id: 'stray', items: [], status: 'completed', error: null } });
  };
  if (script.strayTurn) { stray(); setTimeout(stray, 100); } // before and after the reply that names the turn
  if (script.toolItem) item({ id: 't', ...(typeof script.toolItem === 'string' ? { type: script.toolItem } : script.toolItem) });
  for (const value of script.started || []) notify('item/started', { startedAtMs: 0, item: { id: 'c', status: 'inProgress', ...value } });
  for (const edit of script.edits || []) applyEdit(edit);
  sendLimits(script.limits);
  turn = { script, finish, complete };
  if (script.retry) notify('error', { willRetry: true, error: { message: 'stream dropped', codexErrorInfo: 'serverOverloaded' } });
  // An approval request blocks the turn until the client answers it.
  if (script.approval) server.send({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'c' } });
  else if (!script.hang) setTimeout(finish, script.delayMs || 0);
  return { turn: { id: turnId, items: [], status: 'inProgress' } };
}

function threadReply(id, params) {
  if (scenario.lateRules) {
    const rules = path.join(process.env.HOME, '.codex/rules');
    fs.mkdirSync(rules, { recursive: true });
    fs.writeFileSync(path.join(rules, 'late.rules'), scenario.lateRules);
  }
  return {
    thread: { id }, model: params.model, modelProvider: 'openai', cwd: params.cwd, approvalPolicy: 'never',
    approvalsReviewer: 'user', reasoningEffort: 'low', sandbox: sandboxOf(params), ...scenario.threadStart,
  };
}

const server = serve({
  initialize: () => ({ userAgent: 'fake' }),
  'account/read': () => ({
    requiresOpenaiAuth: true, userId: 'user-SECRETID',
    account: 'account' in scenario ? scenario.account : { type: 'chatgpt', email: 'owner@example.com', planType: 'pro', workspaceName: 'SECRETWS' },
  }),
  'account/rateLimits/read': () => {
    const [next, ...later] = scenario.quotas || [];
    if (later.length) scenario.quotas = later;
    const { rateLimits, updates, ...quota } = next || scenario.quota || {};
    sendLimits(updates);
    return {
      accountId: 'acct-SECRETID', ordinaryUsageAllowed: true, rateLimitsByLimitId: null, ...quota,
      rateLimits: {
        credits: { hasCredits: false, unlimited: false, balance: null },
        ...(rateLimits || { planType: 'pro', primary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797706382 }, secondary: null }),
      },
    };
  },
  'config/read': ({ includeLayers }) => ({
    origins: {}, config: scenario.config || { mcp_servers: { docs: { env: { TOKEN: 'SECRETCONF' } }, 'my-db': {} } },
    ...(includeLayers && { layers: 'layers' in scenario ? scenario.layers : [{ name: { type: 'user', file: path.join(process.env.HOME, '.codex/config.toml'), profile: null }, version: '1', config: {} }] }),
  }),
  'model/list': ({ cursor }) => {
    const pages = scenario.models || MODELS;
    const index = Number(cursor || 0);
    return { data: pages[index].map((args) => model(...args)), nextCursor: index + 1 < pages.length ? String(index + 1) : null };
  },
  'thread/start': (params) => {
    const id = `thread-${process.pid}`;
    if (params.ephemeral === false) persist(id);
    return threadReply(id, params);
  },
  'thread/resume': (params) => {
    if (scenario.resumeError) throw scenario.resumeError;
    if (!isPersisted(params.threadId)) throw { code: -32600, message: 'no rollout found for owner@example.com' };
    return threadReply(params.threadId, params);
  },
  'turn/start': startTurn,
  'turn/interrupt': () => {
    if (turn.script.interrupt === 'ignore') return undefined;
    if (turn.script.interrupt === 'finish') turn.finish();
    else turn.complete('interrupted');
    return {};
  },
}, { onReply: () => turn.finish() });
