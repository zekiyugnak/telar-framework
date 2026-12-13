'use strict';
// The .gitignore part of scripts/orchestration-setup.sh, run against a throwaway project.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '../../scripts/orchestration-setup.sh');

test('setup ignores the model permission file and the run records, once', () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'telar-setup-')));
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    fs.writeFileSync(path.join(cwd, 'pubspec.yaml'), 'name: demo\n');
    fs.writeFileSync(path.join(cwd, '.gitignore'), 'build/\n# tl-telar orchestrator state (working files, not durable)\n.tl-telar/temp/\n');
    const setup = () => {
      const out = spawnSync('bash', [SCRIPT], { cwd, encoding: 'utf8', input: '', env: { ...process.env, CLAUDE_PROJECT_DIR: cwd }, timeout: 60_000 });
      assert.equal(out.status, 0, out.stdout + out.stderr);
      return fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8');
    };
    const first = setup();
    for (const line of ['build/', '.tl-telar/temp/', '.tl-telar/models.json', '.tl-telar/runs/']) {
      assert.equal(first.split('\n').filter((entry) => entry === line).length, 1, line);
    }
    for (const name of ['.tl-telar/models.json', '.tl-telar/runs/x.json']) execFileSync('git', ['check-ignore', '-q', '--no-index', '--', name], { cwd });
    assert.equal(setup(), first, 'a second run changes nothing');
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});
