'use strict';
// The .gitignore part of scripts/orchestration-setup.sh, run against a throwaway project.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '../../scripts/orchestration-setup.sh');
const BASE_LINE = '.tl-telar/context/wu-*-base.txt';

test('a project from before 0.20 sees that the ignore line of the base file is missing', () => {
  /** The bash block of a document that contains the text. */
  const block = (file, text) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8').match(/^ *```bash\n[\s\S]*?^ *```$/gm)
    .find((code) => code.includes(text)).split('\n').slice(1, -1).join('\n').replaceAll('<id>', '001');
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'telar-base-')));
  const run = (code) => {
    const { status, stdout, stderr } = spawnSync('bash', ['-c', code], { cwd, encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    return stdout;
  };
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'], { cwd });
    fs.mkdirSync(path.join(cwd, '.tl-telar/context'), { recursive: true });
    const boot = block('agents/orchestrator.md', 'REQUIRED_IGNORES=(');
    const capture = block('skills/orchestration/orchestrated-execution/SKILL.md', 'git rev-parse HEAD >');
    assert.ok(run(capture).includes(`missing in .gitignore: ${BASE_LINE}`), 'the work unit starts without a boot, for example after resume');
    fs.rmSync(path.join(cwd, '.tl-telar/context/wu-001-baseline.tsv'));
    assert.ok(run(boot).includes(`added to .gitignore: ${BASE_LINE}`));
    assert.equal(run(boot), '', 'a complete file needs no message');
    assert.equal(run(capture), '');
    execFileSync('git', ['check-ignore', '-q', '.tl-telar/context/wu-001-base.txt'], { cwd });
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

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
    for (const line of ['build/', '.tl-telar/temp/', '.tl-telar/models.json', '.tl-telar/runs/', BASE_LINE]) {
      assert.equal(first.split('\n').filter((entry) => entry === line).length, 1, line);
    }
    for (const name of ['.tl-telar/models.json', '.tl-telar/runs/x.json', '.tl-telar/context/wu-001-base.txt']) execFileSync('git', ['check-ignore', '-q', '--no-index', '--', name], { cwd });
    assert.equal(setup(), first, 'a second run changes nothing');
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});
