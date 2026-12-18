const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const SCRIPT = 'scripts/tl-telar-flow-reminder.js';
const LIMIT = 4096;

// The source tree is always checked. The generated Codex package is checked too
// once the generator has copied the script there.
const generatedPackage = path.join(root, 'plugins/tl-telar');
const packages = [root, ...(fs.existsSync(path.join(generatedPackage, SCRIPT)) ? [generatedPackage] : [])];

function project(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'telar-flow-')));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function run(pkg, { cwd, input, env = {}, script } = {}) {
  const base = { ...process.env, ...env };
  delete base.CLAUDE_PROJECT_DIR;
  Object.assign(base, env);
  const stdin = input !== undefined ? input : JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd });
  const result = spawnSync(process.execPath, [script || path.join(pkg, SCRIPT)], { input: stdin, encoding: 'utf8', env: base, cwd: os.tmpdir() });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function context(result) {
  const out = JSON.parse(result.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(typeof out.hookSpecificOutput.additionalContext, 'string');
  return out.hookSpecificOutput.additionalContext;
}

function installed(dir) { fs.mkdirSync(path.join(dir, '.tl-telar'), { recursive: true }); }
function custom(dir, text) { installed(dir); fs.writeFileSync(path.join(dir, '.tl-telar/flows.md'), text); }
const PROJECT_LINE = 'Project file .tl-telar/flows.md (not part of the Telar plugin)\n';
const defaultText = (pkg) => fs.readFileSync(path.join(pkg, 'resources/flows.md'), 'utf8').trim();

test('the shipped flow text is small and carries the agreed flows', () => {
  const text = defaultText(root);
  assert.ok(text.length <= 1100, `flows.md is ${text.length} characters`);
  for (const flow of ['bug:', 'hotfix:', 'feature', 'planning:', 'research:', 'review:']) assert.ok(text.includes(flow), flow);
  assert.match(text, /not permission to start/);
  assert.match(text, /skipped/);
  assert.match(text, /150k tokens, start no new large job/);
  assert.doesNotMatch(text, /flow\.md/, 'no instruction to write a state file');
});

const skill = fs.readFileSync(path.join(root, 'skills/telar-flow/SKILL.md'), 'utf8');

const VERSION = /\d+\.\d+|\b(?:gpt|gemini|claude|opus|sonnet|haiku|fable|sol|astra|carbon|neon|hydrogen)[ -]?\d/i;

test('the flow skill is small, names no model version and no retired setting', () => {
  // Characters, not tokens: a fixed ceiling that keeps the text well below the agreed 4,000 tokens.
  assert.ok(skill.length <= 6000, `SKILL.md is ${skill.length} characters`);
  for (const name of ['GPT-5', 'Opus 5', 'gpt-6.2-sol']) assert.match(name, VERSION);
  assert.doesNotMatch(skill, VERSION);
  assert.doesNotMatch(skill, /external_review|gemini-free/);
  for (const text of [skill, defaultText(root)]) assert.doesNotMatch(text, /orchestrat/i);
});

/** The flags, their values and the fixed words of a command line or of one form in a usage text. */
function parseCommand(text) {
  const flagPattern = /(--[a-z][a-z-]*)(?: ("?<[^>]+>"?|\.\.\.|[\w|]+))?/g;
  const flags = [...text.matchAll(flagPattern)].map(([, flag, value]) => ({ flag, value }));
  const required = [...text.replace(/\[[^\]]*\]/g, '').matchAll(flagPattern)].map(([, flag]) => flag);
  const words = text.replace(flagPattern, '').replace(/<[^>]+>/g, '').match(/\w+/g) ?? [];
  return { flags, required, words };
}

const isFixed = (value) => value !== undefined && /^[\w|]+$/.test(value);

/** The forms in the usage block of a script's --help. */
const forms = new Map();
function formsOf(script) {
  if (!forms.has(script)) {
    const help = spawnSync(process.execPath, [path.join(root, 'scripts', script), '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, script);
    const usage = help.stdout.split('Usage:')[1].split('\n\n')[0];
    forms.set(script, usage.split(script).slice(1).map(parseCommand));
  }
  return forms.get(script);
}

/** A flag with a fixed value needs that value in the usage, unless the usage has a placeholder there. */
const allows = (form, { flag, value }) => form.flags.some((known) => known.flag === flag
  && (!isFixed(value) || !isFixed(known.value) || value.split('|').every((option) => known.value.split('|').includes(option))));

/** What the skill says about commands and the scripts do not accept. */
function commandProblems(text) {
  const block = text.match(/```bash\n([\s\S]*?)```/);
  const lines = block[1].split('\n').filter((line) => line.startsWith('node '));
  const commands = lines.map((line) => { const [, script, args] = line.match(/"\$S\/([\w-]+\.js)"(.*)/); return { line, script, ...parseCommand(args) }; });
  assert.ok(commands.length);
  const problems = commands.filter(({ script, flags, required, words }) => !formsOf(script).some((form) => form.words.join() === words.join()
    && form.required.every((flag) => required.includes(flag)) && flags.every((flag) => allows(form, flag)))).map(({ line }) => line);
  const known = commands.flatMap(({ script }) => formsOf(script));
  for (const flag of parseCommand(text.replace(block[0], '')).flags) if (!known.some((form) => allows(form, flag))) problems.push(`${flag.flag} ${flag.value ?? ''}`);
  return problems;
}

test('every command and flag in the flow skill matches the --help of its script', () => {
  assert.deepEqual(commandProblems(skill), []);
});

test('the command check notices a wrong value, word or flag and a missing required flag', () => {
  for (const [right, wrong] of [
    ['--role planCritic', '--role critic'], ['small|normal|risky', 'low|mid|high'], ['--reviewed-by opus', '--reviewed-by sonnet'],
    [' --intent <file>', ''], ['" note <runId>', '" record <runId>'], ['--third', '--extra'],
  ]) {
    assert.ok(skill.includes(right), right);
    assert.equal(commandProblems(skill.replace(right, wrong)).length, 1, `${right} -> ${wrong}`);
  }
});

test('the role table names the first model and the Claude default of the catalog', () => {
  const { roles } = JSON.parse(fs.readFileSync(path.join(root, 'resources/models/catalog.json'), 'utf8'));
  for (const [role, label] of Object.entries({ researcher: 'Researcher', planCritic: 'Plan critic', implementer: 'Implementer: clear', reviewer: 'Reviewer, small' })) {
    const row = skill.split('\n').find((line) => line.startsWith(`| ${label}`));
    assert.ok(row, label);
    for (const model of [roles[role].models[0], roles[role].claudeDefault]) assert.match(row, new RegExp(`\\b${model.split(':')[0]}\\b`, 'i'), `${role}: ${model}`);
  }
});

test('SessionStart is registered for startup, resume, clear and compact next to the Stop hook', () => {
  for (const dir of [root, path.join(root, 'plugins/tl-telar')]) {
    const hooks = JSON.parse(fs.readFileSync(path.join(dir, 'hooks/hooks.json'), 'utf8')).hooks;
    assert.equal(hooks.Stop.length, 1);
    if (dir !== root && !hooks.SessionStart) continue; // generated copy is refreshed at integration
    assert.equal(hooks.SessionStart.length, 1);
    const group = hooks.SessionStart[0];
    assert.deepEqual(group.matcher.split('|').sort(), ['clear', 'compact', 'resume', 'startup']);
    assert.match(group.hooks[0].command, /CLAUDE_PLUGIN_ROOT.*scripts\/tl-telar-flow-reminder\.js/);
    assert.ok(group.hooks[0].timeout <= 10);
  }
});

for (const pkg of packages) {
  const label = path.relative(root, pkg) || 'source';

  test(`${label}: no .tl-telar directory means no output`, () => project((dir) => {
    const result = run(pkg, { cwd: dir });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
  }));

  test(`${label}: a Telar project gets the default text as valid additionalContext JSON`, () => project((dir) => {
    installed(dir);
    const result = run(pkg, { cwd: dir });
    assert.equal(result.status, 0);
    assert.equal(context(result), defaultText(pkg));
  }));

  test(`${label}: every start source is served the same way`, () => project((dir) => {
    installed(dir);
    for (const source of ['startup', 'resume', 'clear', 'compact']) {
      const result = run(pkg, { input: JSON.stringify({ hook_event_name: 'SessionStart', source, cwd: dir }) });
      assert.equal(context(result), defaultText(pkg), source);
    }
  }));

  test(`${label}: a project flows.md replaces the default and is named as the source`, () => project((dir) => {
    custom(dir, '# Mine\nhotfix: contain -> bug\n');
    assert.equal(context(run(pkg, { cwd: dir })), `${PROJECT_LINE}# Mine\nhotfix: contain -> bug`);
  }));

  test(`${label}: an empty or blank flows.md turns the reminder off`, () => project((dir) => {
    for (const body of ['', '  \n\t\n']) {
      custom(dir, body);
      const result = run(pkg, { cwd: dir });
      assert.equal(result.status, 0);
      assert.equal(result.stdout, '', JSON.stringify(body));
    }
  }));

  test(`${label}: a large flows.md is cut at 4 KB on a character boundary and says so`, () => project((dir) => {
    // Multi-byte text so that the 4096th byte falls inside a character.
    custom(dir, `line one\n${'ğ'.repeat(5000)}\n`);
    const text = context(run(pkg, { cwd: dir }));
    assert.ok(text.startsWith(`${PROJECT_LINE}line one\n`));
    assert.ok(!text.includes('�'));
    assert.match(text, /truncated at 4 KB/);
    const body = text.slice(PROJECT_LINE.length, text.lastIndexOf('\n['));
    assert.ok(Buffer.byteLength(body) <= LIMIT);
    assert.ok(Buffer.byteLength(text) < LIMIT + 200);
  }));

  test(`${label}: a replacement character at the end of a complete file is kept`, () => project((dir) => {
    custom(dir, 'ends with �');
    assert.equal(context(run(pkg, { cwd: dir })), `${PROJECT_LINE}ends with �`);
  }));

  test(`${label}: a file of exactly 4 KB is not reported as truncated`, () => project((dir) => {
    custom(dir, 'a'.repeat(LIMIT));
    const text = context(run(pkg, { cwd: dir }));
    assert.equal(text, PROJECT_LINE + 'a'.repeat(LIMIT));
  }));

  test(`${label}: symbolic links are never followed`, () => project((dir) => {
    const secret = path.join(dir, 'secret.txt');
    fs.writeFileSync(secret, 'TOP-SECRET');
    installed(dir);
    fs.symlinkSync(secret, path.join(dir, '.tl-telar/flows.md'));
    const linkedFile = run(pkg, { cwd: dir });
    assert.equal(context(linkedFile), defaultText(pkg));
    assert.ok(!linkedFile.stdout.includes('TOP-SECRET'));

    const real = path.join(dir, 'real-state');
    fs.mkdirSync(real);
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    fs.symlinkSync(real, path.join(other, '.tl-telar'));
    const linkedDir = run(pkg, { cwd: other });
    assert.equal(linkedDir.status, 0);
    assert.equal(linkedDir.stdout, '');
  }));

  test(`${label}: a directory named flows.md does not break the hook`, () => project((dir) => {
    installed(dir);
    fs.mkdirSync(path.join(dir, '.tl-telar/flows.md'));
    const result = run(pkg, { cwd: dir });
    assert.equal(result.status, 0);
    assert.equal(context(result), defaultText(pkg));
  }));

  test(`${label}: CLAUDE_PROJECT_DIR is used when the session starts in a subdirectory`, () => project((dir) => {
    installed(dir);
    const sub = path.join(dir, 'packages/app');
    fs.mkdirSync(sub, { recursive: true });
    const result = run(pkg, { cwd: sub, env: { CLAUDE_PROJECT_DIR: dir } });
    assert.equal(context(result), defaultText(pkg));
    assert.equal(run(pkg, { cwd: sub }).stdout, '');
  }));

  test(`${label}: CLAUDE_PROJECT_DIR is ignored when the session is somewhere else`, () => project((dir) => {
    const original = path.join(dir, 'original');
    custom(original, 'other project');
    for (const name of ['other', 'original-copy']) {
      fs.mkdirSync(path.join(dir, name));
      assert.equal(run(pkg, { cwd: path.join(dir, name), env: { CLAUDE_PROJECT_DIR: original } }).stdout, '', name);
    }
    assert.equal(run(pkg, { input: '{"hook_event_name":"SessionStart"}', env: { CLAUDE_PROJECT_DIR: original } }).stdout, '');
  }));

  test(`${label}: broken, empty, oversized or foreign stdin exits 0 without output`, () => project((dir) => {
    installed(dir);
    const inputs = [
      '', 'not json', '{', 'null', '[]', '42', '{"cwd": 5}', '{"cwd": "relative/path"}',
      JSON.stringify({ hook_event_name: 'Stop', cwd: dir }),
      JSON.stringify({ hook_event_name: 'SessionStart', cwd: path.join(dir, 'missing') }),
      `{"cwd":"${dir}","pad":"${'x'.repeat(2 * 1024 * 1024)}"}`,
    ];
    for (const input of inputs) {
      const result = run(pkg, { input });
      assert.equal(result.status, 0, input.slice(0, 40));
      assert.equal(result.stdout, '', input.slice(0, 40));
    }
  }));

  test(`${label}: output is a single JSON document and nothing is written to the project`, () => project((dir) => {
    installed(dir);
    const before = fs.readdirSync(dir, { recursive: true }).sort();
    const result = run(pkg, { cwd: dir });
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.trim().split('\n').length, 1);
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), before);
  }));
}

test('a package without the shipped text stays silent', () => project((dir) => {
  const project = path.join(dir, 'project');
  const pkg = path.join(dir, 'pkg/scripts');
  installed(project);
  fs.mkdirSync(pkg, { recursive: true });
  const copy = path.join(pkg, 'tl-telar-flow-reminder.js');
  fs.copyFileSync(path.join(root, SCRIPT), copy);
  const result = run(root, { cwd: project, script: copy });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
}));
