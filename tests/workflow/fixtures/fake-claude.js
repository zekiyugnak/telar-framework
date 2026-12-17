'use strict';
// Scripted stand-in for Claude Code (`claude auth status` and `claude -p`), shaped after its documentation and not
// after recorded traffic. No network, no model. argv[2] is a JSON scenario; see fake-rpc.js for log and stubborn.
//   login      JSON of `claude auth status` (text is printed as it is, null: no output)
//   usage      rate_limits of the /usage report; null: the report has none
//   hangUsage  number of the /usage call that never answers, counted over all processes of the log
//   keySource  apiKeySource of every session; turnKeySource only of the turns; null: there is no init message
//   init       fields that replace those of the init message of every session; turnInit only of the turns
//   turns      one script per turn, counted over all processes of the log: { findings | text, model, tools: [{ name, input, denied, failed, open }],
//              events: [message], error: { class, text }, result: fields that replace those of the result message, hang, die }
//              Without `tools` it reads the main file of the package, if there is one. open: the call never gets a result.
//              In `input`, $CWD is the work directory and $NAME its last part.
const fs = require('node:fs');
const path = require('node:path');
const { scenario, log, startHelper, answer } = require('./fake-rpc');

const LOGIN = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'owner@example.com', subscriptionType: 'max' };
const USAGE = { limits: [{ kind: 'session', percent: 10, resets_at: null }, { kind: 'weekly_all', percent: 20, resets_at: null }], extra_usage: { is_enabled: false } };
const args = process.argv.slice(3);
const send = (message) => process.stdout.write(`${JSON.stringify({ session_id: `session-${process.pid}`, ...message })}\n`);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const result = (fields) => send({ type: 'result', subtype: 'success', is_error: false, result: '', permission_denials: [], usage: { input_tokens: 2, output_tokens: 0 }, ...fields });

const countOf = (text) => fs.readFileSync(scenario.log, 'utf8').split('\n').filter((line) => line.includes(text)).length;

function init(keySource, fields) {
  const tools = ['Read', 'Grep', 'Glob', 'EndConversation', ...(flag('--json-schema') ? ['StructuredOutput'] : [])];
  if (keySource !== null) send({ type: 'system', subtype: 'init', apiKeySource: keySource ?? 'none', model: 'claude-opus-9-1', tools, mcp_servers: [], ...scenario.init, ...fields });
}

const mainFile = () => ['change.patch', 'plan.md'].filter((name) => fs.existsSync(name)).map((name) => ({ name: 'Read', input: { file_path: `$CWD/${name}` } }));

function turn(prompt) {
  const count = countOf('"prompt":');
  log({ prompt, files: fs.readdirSync(process.cwd(), { recursive: true }).map(String).sort() });
  const script = scenario.turns?.[count] ?? {};
  init('turnKeySource' in scenario ? scenario.turnKeySource : scenario.keySource, scenario.turnInit);
  if (script.die) process.exit(1);
  const model = script.model ?? `claude-${flag('--model')}-9-1`;
  const tools = script.tools ?? mainFile();
  const say = (content) => send({ type: 'assistant', parent_tool_use_id: null, message: { model, content } });
  tools.forEach(({ name, input, denied: no, failed, open }, index) => {
    const id = `t${index}`;
    say([{ type: 'tool_use', id, name, input: JSON.parse(JSON.stringify(input ?? {}).replaceAll('$CWD', process.cwd()).replaceAll('$NAME', path.basename(process.cwd()))) }]);
    const isError = Boolean(no || failed);
    if (!open) send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(isError && { is_error: true }) }] } });
  });
  (script.events ?? []).forEach(send);
  if (script.hang) { setTimeout(() => {}, 60_000); return; }
  const denied = tools.flatMap(({ name, denied: no }, index) => (no ? [{ tool_name: name, tool_use_id: `t${index}`, tool_input: {} }] : []));
  if (script.error) {
    send({ type: 'assistant', parent_tool_use_id: null, error: script.error.class, message: { model: '<synthetic>', content: [{ type: 'text', text: script.error.text }] } });
    result({ is_error: true, result: script.error.text });
    return;
  }
  const text = answer(script);
  say([{ type: 'tool_use', id: 'answer', name: 'StructuredOutput', input: {} }]);
  result({ ...(script.text === undefined ? { structured_output: JSON.parse(text) } : { result: text }), permission_denials: denied, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 }, ...script.result });
}

if (scenario.stubborn) process.on('SIGTERM', () => log({ signal: 'SIGTERM' }));
if (args[0] === 'auth') {
  const login = 'login' in scenario ? scenario.login : LOGIN;
  if (login !== null) process.stdout.write(typeof login === 'string' ? login : JSON.stringify(login));
  process.exitCode = login?.loggedIn ? 0 : 1;
} else if (args.includes('-p')) {
  if (scenario.helper) startHelper(false);
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { prompt += chunk; });
  process.stdin.on('end', () => {
    if (prompt !== '/usage') { turn(prompt); return; }
    log({ usage: true });
    if (countOf('{"usage":true}') === scenario.hangUsage) { setTimeout(() => {}, 60_000); return; }
    init(scenario.keySource);
    send({ type: 'assistant', parent_tool_use_id: null, message: { model: '<synthetic>', content: [] }, usage_report: { session: {}, rate_limits: 'usage' in scenario ? scenario.usage : USAGE } });
    result({ result: 'usage' });
  });
} else process.exit(64);
