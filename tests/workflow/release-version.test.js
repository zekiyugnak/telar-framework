const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const root = resolve(__dirname, '../..');
const text = path => readFileSync(join(root, path), 'utf8');
const json = path => JSON.parse(text(path));

test('all live Telar distribution and documentation labels match the Claude manifest', () => {
  const { version } = json('.claude-plugin/plugin.json');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(json('.claude-plugin/marketplace.json').plugins.find(entry => entry.name === 'tl-telar').version, version);
  assert.equal(json('plugins/tl-telar/.codex-plugin/plugin.json').version, version);
  assert.equal(json('package.json').version, version);
  assert.equal(text('README.md').match(/^> By .* · v(\d+\.\d+\.\d+) —/m)?.[1], version);
  assert.equal(text('CLAUDE.md').match(/^# Telar v(\d+\.\d+\.\d+)$/m)?.[1], version);
  assert.equal(text('docs/pi.md').match(/^# Telar v(\d+\.\d+\.\d+) for Pi$/m)?.[1], version);
  assert.equal(text('docs/index.html').match(/class="eyebrow">v(\d+\.\d+\.\d+) · plugin for/)?.[1], version);
  for (const file of ['README.md', 'docs/pi.md', 'docs/getting-started.html']) {
    const commands = [...text(file).matchAll(/\bpi install ([^\s<`]+)/g)].map(match => match[1]);
    assert.ok(commands.includes(`git:github.com/zekiyugnak/telar-framework@v${version}`), file);
    assert.ok(commands.every(source => /^git:github\.com\/zekiyugnak\/telar-framework@/.test(source)), file);
  }
  for (const file of readdirSync(join(root, 'docs')).filter(name => name.endsWith('.html'))) {
    assert.equal(text(`docs/${file}`).match(/<span>Telar v(\d+\.\d+\.\d+) — MIT/)?.[1], version, file);
  }
});
