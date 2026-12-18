const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const agentsDir = path.join(root, 'agents');

const EXPECTED = {
  'supabase-expert': 'opus',
  'flutter-expert': 'opus',
  'web-ui-ux-specialist': 'opus',
  'web-screen-builder': 'opus',
  'mobile-screen-builder': 'opus',
  'web-frontend-expert': 'opus',
  'mobile-ui-ux-specialist': 'opus',
  'admin-panel-architect': 'opus',
  'web-design-system-architect': 'opus',
  'mobile-e2e-testing-expert': 'sonnet',
  'mobile-unit-testing-expert': 'sonnet',
  'okf-knowledge-curator': 'sonnet',
};

function snapshot() {
  const out = {};
  for (const f of fs.readdirSync(agentsDir).sort()) {
    out[f] = crypto.createHash('sha1').update(fs.readFileSync(path.join(agentsDir, f))).digest('hex');
  }
  return out;
}

function frontmatter(name) {
  const text = fs.readFileSync(path.join(agentsDir, `${name}.md`), 'utf8');
  return text.match(/^---\n([\s\S]*?)\n---/)[1];
}

// Copies scripts/ and agents/ into a temp dir so scripts resolve their paths (via
// __dirname) inside the copy and never touch the real agents/.
function withTempCopy(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'telar-agents-'));
  try {
    fs.cpSync(path.join(root, 'scripts'), path.join(tmp, 'scripts'), { recursive: true });
    fs.cpSync(agentsDir, path.join(tmp, 'agents'), { recursive: true });
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function run(tmp, script, args = []) {
  return spawnSync('node', [path.join(tmp, 'scripts', script), ...args], { cwd: tmp, encoding: 'utf8' });
}

// description === null removes the line; otherwise replaces it (or inserts after id:).
function setDescription(tmp, name, description) {
  const file = path.join(tmp, 'agents', `${name}.md`);
  let text = fs.readFileSync(file, 'utf8');
  if (/^description: .*\n/m.test(text)) {
    text = text.replace(/^description: .*\n/m, description === null ? '' : `description: ${description}\n`);
  } else if (description !== null) {
    text = text.replace(/^(id: .*\n)/m, `$1description: ${description}\n`);
  }
  fs.writeFileSync(file, text);
}

test('tier script leaves every agent unchanged, in --check and in write mode', () => {
  const realBefore = snapshot();
  withTempCopy((tmp) => {
    const tmpAgents = path.join(tmp, 'agents');
    const tmpSnapshot = () => Object.fromEntries(fs.readdirSync(tmpAgents).sort().map((f) => [f, fs.readFileSync(path.join(tmpAgents, f), 'utf8')]));
    const clean = tmpSnapshot();

    const check = run(tmp, 'apply-agent-model-tiers.js', ['--check']);
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.match(check.stdout, /written: 0,/);
    assert.deepEqual(tmpSnapshot(), clean);

    const apply = run(tmp, 'apply-agent-model-tiers.js');
    assert.equal(apply.status, 0, apply.stdout + apply.stderr);
    assert.match(apply.stdout, /written: 0,/);
    assert.deepEqual(tmpSnapshot(), clean);

    // A wrong model: --check reports it (exit 1) without writing; write mode corrects it.
    const file = path.join(tmpAgents, 'supabase-expert.md');
    const wrong = clean['supabase-expert.md'].replace(/^model: opus$/m, 'model: haiku');
    assert.notEqual(wrong, clean['supabase-expert.md']);
    fs.writeFileSync(file, wrong);

    const dirty = run(tmp, 'apply-agent-model-tiers.js', ['--check']);
    assert.equal(dirty.status, 1, dirty.stdout + dirty.stderr);
    assert.match(dirty.stdout, /written: 1,/);
    assert.equal(fs.readFileSync(file, 'utf8'), wrong);

    const fix = run(tmp, 'apply-agent-model-tiers.js');
    assert.equal(fix.status, 0, fix.stdout + fix.stderr);
    assert.equal(fs.readFileSync(file, 'utf8'), clean['supabase-expert.md']);
  });
  assert.deepEqual(snapshot(), realBefore, 'real agents/ must stay untouched');
});

test('the 12 experts carry the planned default model and a 60-300 char description', () => {
  for (const [name, model] of Object.entries(EXPECTED)) {
    const fm = frontmatter(name);
    assert.match(fm, new RegExp(`^model: ${model}$`, 'm'), `${name} model`);
    const description = (fm.match(/^description: (.*)$/m) || [])[1];
    assert.ok(description, `${name} has a description`);
    assert.ok(description.length >= 60 && description.length <= 300, `${name} description length ${description.length}`);
  }
});

test('compile-agents-md --stdout uses the frontmatter description and falls back to the first paragraph', () => {
  const agentsMd = path.join(root, 'AGENTS.md');
  const before = fs.existsSync(agentsMd) ? fs.readFileSync(agentsMd) : null;
  const run = spawnSync('node', ['scripts/compile-agents-md.js', '--stdout'], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const section = (id) => run.stdout.split(`### ${id}\n`)[1].split('\n---\n')[0];
  const desc = (name) => frontmatter(name).match(/^description: (.*)$/m)[1];
  assert.ok(section('supabase-expert').includes(desc('supabase-expert')));
  // No description in frontmatter: the first body paragraph is still used.
  assert.ok(!/^description:/m.test(frontmatter('mobile-push-notifications')));
  assert.ok(section('mobile-push-notifications').includes('Expert in push notification implementation for React Native and Flutter applications.'));
  assert.ok(!run.stdout.includes('### _template') && !run.stdout.includes('### agent-name'));
  assert.equal(before === null ? null : fs.readFileSync(agentsMd).equals(before), before === null ? null : true);
});

test('agent template lives in templates/ and is not a selectable agent', () => {
  assert.ok(!fs.existsSync(path.join(agentsDir, '_template.md')));
  assert.ok(fs.existsSync(path.join(root, 'templates/agent.md')));
  assert.equal(fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md')).length, 51);
});

test('validate-agents passes and enforces descriptions: error on the 12, warning elsewhere', () => {
  const ok = spawnSync('node', ['scripts/validate-agents.js'], { cwd: root, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  for (const name of Object.keys(EXPECTED)) {
    assert.doesNotMatch(ok.stdout, new RegExp(`ERROR.*${name}\\.md`), name);
    assert.doesNotMatch(ok.stdout, new RegExp(`${name}\\.md - (Missing frontmatter description|description must)`), name);
  }

  const realBefore = snapshot();
  const cases = [
    ['missing', null, 'Missing frontmatter description'],
    ['too short', 'x'.repeat(59), 'description must be 60-300 chars, got 59'],
    ['too long', 'x'.repeat(301), 'description must be 60-300 chars, got 301'],
  ];
  for (const [label, description, message] of cases) {
    // One of the 12: ERROR, exit 1.
    withTempCopy((tmp) => {
      setDescription(tmp, 'supabase-expert', description);
      const bad = run(tmp, 'validate-agents.js');
      assert.equal(bad.status, 1, `${label}: ${bad.stdout}`);
      assert.match(bad.stdout, new RegExp(`ERROR.*: supabase-expert\\.md - ${message}`), label);
    });
    // Outside the list: WARN only, exit 0.
    withTempCopy((tmp) => {
      setDescription(tmp, 'astro-web-expert', description);
      const warn = run(tmp, 'validate-agents.js');
      assert.equal(warn.status, 0, `${label}: ${warn.stdout}`);
      assert.match(warn.stdout, new RegExp(`WARN.*: astro-web-expert\\.md - ${message}`), label);
      assert.doesNotMatch(warn.stdout, /ERROR/, label);
    });
  }
  assert.deepEqual(snapshot(), realBefore);
});
