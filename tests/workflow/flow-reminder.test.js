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
  assert.ok(text.length <= 1000, `flows.md is ${text.length} characters`);
  for (const flow of ['bug:', 'hotfix:', 'feature', 'planning:', 'research:', 'review:']) assert.ok(text.includes(flow), flow);
  assert.match(text, /not permission to start/);
  assert.match(text, /skipped/);
  assert.doesNotMatch(text, /flow\.md/, 'no instruction to write a state file');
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
