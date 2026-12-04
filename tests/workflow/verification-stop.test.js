const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const source = path.join(root, 'scripts');
const generated = path.join(root, 'plugins/tl-telar/scripts');

function fixture(fn) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'telar-stop-')));
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    fs.writeFileSync(path.join(cwd, '.gitignore'), '.tl-telar/\n');
    fs.mkdirSync(path.join(cwd, '.tl-telar/plans'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.tl-telar/plans/active-plan.md'), '# Active Plan\n<!-- status: in-progress -->\n\nDo the work.\n');
    fs.writeFileSync(path.join(cwd, 'fixture.test.js'), "require('node:test')('works', () => require('node:assert/strict').ok(true));\n");
    fs.writeFileSync(path.join(cwd, '.tl-telar/verification.json'), JSON.stringify({ criteria: [{
      id: 'fixture', requirementId: 'fixture', method: 'command', environment: 'test', runnerId: 'node-test', expected: 'Passes', files: ['fixture.test.js'],
    }] }));
    const call = (dir, script, args = [], input) => JSON.parse(execFileSync(process.execPath, [path.join(dir, script), ...args], {
      cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'],
    }));
    const ctl = (dir, ...args) => call(dir, 'tl-telar-verify-workflow.js', args);
    const stop = (dir, message, extra = {}) => call(dir, 'tl-telar-verification-stop.js', [], JSON.stringify({
      cwd, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: message, ...extra,
    }));
    return fn(cwd, ctl, stop);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

test('both shipped Stop hook scripts block unsupported completion and allow a recorded final candidate', () => fixture((cwd, ctl, stop) => {
  for (const dir of [source, generated]) {
    const contract = ctl(dir, 'describe', '.tl-telar/verification.json').contractId;
    const plan = path.join(cwd, '.tl-telar/plans/active-plan.md');
    const initial = fs.readFileSync(plan, 'utf8');
    fs.writeFileSync(plan, initial + `<!-- verification-contract: ${contract} -->\n`);
    assert.deepEqual(stop(dir, 'Waiting for the fixture.'), {});
    assert.equal(stop(dir, '## COMMIT-READY', { stop_hook_active: true }).decision, 'block');
    ctl(dir, 'run-record', '.tl-telar/verification.json', contract, 'WU-001');
    assert.equal(stop(dir, '## COMMIT-READY').decision, 'block');
    ctl(dir, 'run-record', '.tl-telar/verification.json', contract, 'final');
    assert.deepEqual(stop(dir, '## COMMIT-READY'), {});
    const original = fs.readFileSync(plan, 'utf8');
    fs.writeFileSync(plan, original.replace('in-progress', 'completed'));
    assert.deepEqual(stop(dir, 'Final summary.'), {});
    fs.writeFileSync(plan, original + '\nChanged scope.\n');
    assert.equal(stop(dir, '## COMMIT-READY').decision, 'block');
    fs.writeFileSync(plan, original);
    fs.writeFileSync(path.join(cwd, 'new-file.txt'), 'changed candidate');
    assert.equal(stop(dir, '## COMMIT-READY').decision, 'block');
    fs.writeFileSync(plan, original.replace('in-progress', 'completed'));
    assert.equal(stop(dir, 'Plan status: completed.').decision, 'block');
    assert.deepEqual(stop(dir, 'Unrelated question.'), {});
    fs.writeFileSync(plan, original);
    fs.rmSync(path.join(cwd, 'new-file.txt'));
    fs.rmSync(path.join(cwd, '.tl-telar/context'), { recursive: true, force: true });
    const contractFile = path.join(cwd, '.tl-telar/verification.json');
    fs.renameSync(contractFile, `${contractFile}.hold`);
    assert.equal(stop(dir, '## COMMIT-READY').decision, 'block');
    fs.renameSync(`${contractFile}.hold`, contractFile);
    fs.writeFileSync(plan, initial);
  }
}));

test('bundled plugin hooks point to the installed runtime', () => {
  for (const dir of [root, path.join(root, 'plugins/tl-telar')]) {
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'hooks/hooks.json'), 'utf8'));
    assert.equal(config.hooks.Stop.length, 1);
    assert.match(config.hooks.Stop[0].hooks[0].command, /CLAUDE_PLUGIN_ROOT.*scripts\/tl-telar-verification-stop\.js/);
  }
});
