'use strict';
// Scripted stand-in for the Antigravity CLI (`agy --version`, `agy usage --json`, `agy acp`), shaped after
// recorded 1.5.30 traffic. Common scenario keys: see fake-rpc.js. Gemini-only keys:
//   version, usage   raw stdout of the two one-shot commands
//   versionHelper    `agy --version` leaves a helper behind that holds its output open
//   usageHangs       `agy usage` starts such a helper and never ends
//   tier, loadTier   plan object of the session/new and session/load reply (null: not reported)
//   laterTier        plan object of every session/new reply after the first one: the account changed meanwhile
//   authMethods      sign-in methods offered by the initialize reply, which does not say which one is active
//   models           values of the model option
//   stuck            option id whose changes are accepted but have no effect
//   laterReset       every session/new after the first one silently puts model, effort and mode of all sessions back to the defaults
//   laterStuck       like stuck, but only after the second session/new
//   turns[]          also: flipMode (the agent leaves the default mode),
//                    tool: { name, args, locations, ... } or a list: reported after the approvals; other fields, such as
//                    sessionUpdate, toolCallId, status and kind, replace the usual ones. toolBefore: the same, before the approvals
//                    approval (true: a write request; or one toolCall object, or a list of them, e.g. { kind: 'fetch', rawInput: { url } });
//                    the requests of a run are numbered: JSON-RPC id "1" belongs to toolCallId "t1", and so on
const { scenario, log, serve, startHelper, answer, persist, isPersisted } = require('./fake-rpc');

const DEFAULT_USAGE = { command: { data: { groups: [
  { name: 'Gemini Models', buckets: [{ id: 'weekly', remaining_fraction: 0.9, reset_time: '2026-12-20T00:00:00Z' }] },
  { name: 'Claude models', buckets: [{ id: 'weekly', remaining_fraction: 0, reset_time: '2026-12-20T00:00:00Z' }] },
] } } };
const USAGE = { inputTokens: 100, outputTokens: 10, cachedReadTokens: 40, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 110 };

function acp() {
  const models = scenario.models || ['gemini-4-hydrogen', 'gemini-4.9-carbon', 'gemini-4.10-carbon'];
  const defaults = { model: models[0], thought_level: 'medium', mode: 'auto' };
  const current = { ...defaults };
  const tier = 'tier' in scenario ? scenario.tier : { id: 'free-tier', name: 'Antigravity Starter Quota' };
  let turn = null;
  let pending = 0; // permission requests of the current turn that wait for a reply
  let requests = 0;
  let sessions = 0;

  const set = (id, value) => { if (scenario.stuck !== id && !(sessions > 1 && scenario.laterStuck === id)) current[id] = value; };
  const update = (sessionId, value) => server.send({ method: 'session/update', params: { sessionId, update: value } });
  const chunk = (sessionId, kind, text, messageId) => update(sessionId, { sessionUpdate: kind, content: { type: 'text', text }, messageId });
  const select = (id, values) => ({ id, name: id, category: id, type: 'select', currentValue: current[id], options: values.map((value) => ({ value, name: value })) });
  const configOptions = () => [select('model', models), select('thought_level', ['low', 'medium', 'high', 'xhigh']), select('mode', ['default', 'auto', 'plan'])];
  const sessionReply = (sessionId, plan) => ({
    sessionId, models: { availableModels: models.map((name) => ({ modelId: `${name}-high`, name })), currentModelId: `${models[0]}-high` },
    modes: { currentModeId: current.mode, availableModes: [] }, configOptions: configOptions(),
    _meta: { antigravity: plan ? { tier: plan } : {} },
  });

  const server = serve({
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
      authMethods: 'authMethods' in scenario ? scenario.authMethods : [{ id: 'oauth-personal' }, { id: 'gemini-api-key' }, { id: 'agent-platform' }] }),
    'session/new': () => {
      if (scenario.signedOut) throw { code: -32000, message: 'Authentication required for owner@example.com' };
      sessions += 1;
      if (sessions > 1 && scenario.laterReset) Object.assign(current, defaults);
      const id = `session-${process.pid}${sessions > 1 ? `-${sessions}` : ''}`;
      persist(id);
      return sessionReply(id, sessions > 1 && 'laterTier' in scenario ? scenario.laterTier : tier);
    },
    'session/load': ({ sessionId }) => {
      if (scenario.resumeError) throw scenario.resumeError;
      if (!isPersisted(sessionId)) throw { code: -32602, message: 'session not found for owner@example.com' };
      // The real server replays the whole conversation before it answers.
      chunk(sessionId, 'user_message_chunk', 'old prompt');
      chunk(sessionId, 'agent_message_chunk', '{"findings":["REPLAYED"]}', 'step-0');
      return sessionReply(sessionId, 'loadTier' in scenario ? scenario.loadTier : tier);
    },
    'session/set_config_option': ({ configId, value }) => { set(configId, value); return { configOptions: configOptions() }; },
    // The real reply is empty: it does not say which mode is active.
    'session/set_mode': ({ modeId }) => { set('mode', modeId); return {}; },
    'session/prompt': ({ sessionId }, id) => {
      log({ turnMode: current.mode, turnModel: current.model, turnEffort: current.thought_level });
      const script = server.nextTurn();
      const end = (stopReason) => server.send({ id, result: { stopReason, usage: USAGE } });
      const tool = ({ name, args, locations = [], ...other }) => update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't', name, args: { ...args, Content: 'SOURCE-OUTPUT' }, locations, ...other });
      const finish = () => {
        if (script.malformed) update(sessionId, null);
        for (const command of script.commands || []) tool({ name: 'run_command', args: { CommandLine: command } });
        [].concat(script.tool ?? []).forEach(tool);
        if (script.flipMode) {
          current.mode = 'auto';
          update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
        }
        if (script.error) return server.send({ id, error: script.error });
        const text = answer(script);
        chunk(sessionId, 'agent_thought_chunk', 'thinking', 'step-1');
        chunk(sessionId, 'agent_message_chunk', 'I will review the change.', 'step-1');
        chunk(sessionId, 'agent_message_chunk', text.slice(0, 5), 'step-2');
        chunk(sessionId, 'agent_message_chunk', text.slice(5), 'step-2');
        return end(script.status || 'end_turn');
      };
      turn = { script, finish, end };
      [].concat(script.toolBefore ?? []).forEach(tool);
      if (script.approval) {
        // true, or one toolCall object, or a list of them; the turn goes on after the last reply.
        const calls = [].concat(script.approval === true ? [{ name: 'write_file', title: 'File x' }] : script.approval);
        pending = calls.length;
        for (const toolCall of calls) {
          requests += 1;
          server.send({ id: String(requests), method: 'session/request_permission', params: {
            sessionId, toolCall: { toolCallId: `t${requests}`, ...toolCall },
            options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'never', kind: 'reject_always' }, { optionId: 'deny', kind: 'reject_once' }],
          } });
        }
      } else if (!script.hang) setTimeout(finish, script.delayMs || 0);
      return undefined;
    },
    'session/cancel': () => {
      if (turn.script.interrupt === 'ignore') return;
      if (turn.script.interrupt === 'finish') turn.finish();
      else turn.end('cancelled');
    },
  }, { envelope: { jsonrpc: '2.0' }, onReply: () => { pending -= 1; if (pending <= 0) turn.finish(); } });
}

const command = process.argv[3];
if (command === '--version') {
  if (scenario.versionHelper) startHelper(true);
  process.stdout.write(`${scenario.version || '1.5.30'}\n`);
} else if (command === 'usage' && scenario.usageHangs) {
  startHelper(true);
  setTimeout(() => {}, 60_000);
} else if (command === 'usage') process.stdout.write(scenario.usage ?? JSON.stringify(DEFAULT_USAGE));
else if (command === 'acp') acp();
else process.exit(64);
