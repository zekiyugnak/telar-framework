'use strict';
// The light flow in the generated Codex package. The generator is never run here: the source is always checked, and
// the package as soon as it was generated with the flow skill in it (CI does that before the tests).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const plugin = path.join(root, 'plugins/tl-telar');
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const source = read(root, 'skills/telar-flow/SKILL.md');
const onCodex = read(root, 'skills/telar-flow/references/codex.md');
const generatedFile = path.join(plugin, 'skills/telar-flow/SKILL.md');
const generated = fs.existsSync(generatedFile) ? read(generatedFile) : null;
const skip = generated === null && 'plugins/tl-telar was not generated with the flow skill yet';

const commands = onCodex.match(/```bash\n([\s\S]*?)```/)[1].trim().split('\n');
const REVIEW = 'tl-telar-model-review.js';
const missingFlags = (line) => {
  const help = spawnSync(process.execPath, [path.join(root, 'scripts', line.match(/"\$S\/([\w-]+\.js)"/)[1]), '--help'], { encoding: 'utf8' }).stdout;
  return line.match(/--[a-z-]+/g).filter((flag) => !new RegExp(`${flag}(?![a-z-])`).test(help));
};

test('the Codex text is short, names no version and says what must hold there', () => {
  assert.ok(onCodex.length <= 3500, `${onCodex.length} characters`);
  assert.doesNotMatch(onCodex, /\d+\.\d+|orchestrat/i);
  for (const rule of [/Experimental/, /no project permission/, /Never start them through the scripts/, /Never add a key/, /no_independent_review/, /Always pass `--host codex`/, /explicitly report that usage credits are off/, /If credits are on or unknown, stop/]) assert.match(onCodex, rule);
  assert.doesNotMatch(onCodex, /a brake, not a reserve|below 80%/);
  assert.match(source, /^S="\$\{CLAUDE_PLUGIN_ROOT\}\/scripts"$/m, 'the generator writes this path from the skill folder');
});

test('the Codex commands use flags that their scripts have', () => {
  assert.equal(commands.length, 2);
  for (const line of commands) assert.deepEqual(missingFlags(line), [], line);
});

const STARTS_MODELS = /^node "\$S\/tl-telar-(model-(ask|write|review)|review-select)\.js"(?! --(apply|revert) )/;
/** Every command of a text that starts or chooses a model, and those of them without the host. */
function hostCommands(text) {
  const lines = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap((block) => block[1].split('\n')).filter((line) => STARTS_MODELS.test(line));
  return { lines, without: lines.filter((line) => !line.includes(' --host codex')) };
}

test('the generator adds --host codex to every command that starts or chooses a model', () => {
  // The generator writes files as soon as it is loaded, so only its text is read here and its pattern is used.
  const generator = read(root, 'scripts/generate-codex-plugin.js');
  const pattern = generator.match(/^const HOST_COMMANDS = \/(.+)\/gm;$/m)?.[1];
  assert.ok(pattern && generator.includes(".replace(HOST_COMMANDS, '$1 --host codex')"), 'the generator does not add the host');
  const before = hostCommands(source);
  const changed = source.replace(new RegExp(pattern, 'gm'), '$1 --host codex');
  assert.deepEqual([before.lines.length, before.without.length], [6, 6], 'ask twice, write, select, review twice');
  assert.deepEqual(hostCommands(changed).without, []);
  assert.equal(changed.match(/--host codex/g).length, 6, 'nothing else is changed');
  assert.deepEqual(hostCommands(onCodex).without, []);
});

test('every such command in the package has --host codex', { skip }, () => {
  const { lines, without } = hostCommands(generated);
  assert.deepEqual([lines.length, without], [8, []]);
});

test('the package holds the flow skill with paths that work in Codex', { skip }, () => {
  assert.match(generated, /^---\nname: "telar-flow"\ndescription: "Who does what/);
  assert.ok(generated.includes(onCodex.trim()));
  assert.ok(generated.indexOf('## When Codex is the host') < generated.indexOf('# Telar flow'), 'the differences come first');
  assert.doesNotMatch(generated, /CLAUDE_PLUGIN_ROOT|orchestrat/i);
  const folder = generated.match(/^S="<folder of this SKILL\.md>(.*)"$/m)[1];
  assert.equal(path.join(path.dirname(generatedFile), folder), path.join(plugin, 'scripts'));
});

test('the package holds the flow text, its hook and every script and provider', { skip }, () => {
  assert.equal(read(plugin, 'resources/flows.md'), read(root, 'resources/flows.md'));
  assert.match(JSON.stringify(JSON.parse(read(plugin, 'hooks/hooks.json')).hooks.SessionStart), /tl-telar-flow-reminder\.js/);
  assert.equal(JSON.parse(read(plugin, '.codex-plugin/plugin.json')).hooks, './hooks/hooks.json');
  for (const dir of ['scripts', 'scripts/providers', 'resources/models', 'resources/schemas']) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter((item) => item.isFile())) {
      assert.equal(read(plugin, dir, entry.name), read(root, dir, entry.name), `${dir}/${entry.name}`);
    }
  }
});

test('the packaged scripts find everything they need', { skip }, () => {
  for (const script of ['tl-telar-review-select.js', REVIEW, 'tl-telar-model-ask.js', 'tl-telar-models.js', 'tl-telar-runs.js']) {
    const { status, stderr } = spawnSync(process.execPath, [path.join(plugin, 'scripts', script), '--help'], { encoding: 'utf8' });
    assert.equal(status, 0, `${script} ${stderr}`);
  }
  assert.equal(typeof require(path.join(plugin, 'scripts/providers/claude-cli.js')), 'function');
});
