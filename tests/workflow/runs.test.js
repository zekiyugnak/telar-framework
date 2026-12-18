'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'tl-telar-runs.js');
const DAY = 86_400_000;

function runsDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telar-runs-'));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  return dir;
}
const cli = (args) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|TOKEN|SECRET/.test(key)));
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
};
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const window = (usedPercent, resetsAt = 1797706382) => ({ name: 'primary', usedPercent, windowDurationMins: 10080, resetsAt });
const ok = (extra) => ({ status: 'ok', runId: 'x', startedAt: ago(1), role: 'reviewer', model: { family: 'sol', resolved: 'sol-1' },
  tokens: { total: 100 }, wallSec: 10, findings: [{}, {}], quota: { before: null, after: { windows: [window(21)] } }, ...extra });

test('summary groups by model and role and counts errors, returns, tokens, time, findings', () => {
  const dir = runsDir({
    'a.json': ok({}),
    'b.json': ok({ status: 'error', errorClass: 'quota', fallback: { family: 'opus' }, findings: [], tokens: { total: 50 } }),
    'c.json': ok({ role: 'writer' }),
  });
  const out = JSON.parse(cli(['--json', '--dir', dir]).stdout);
  assert.equal(out.runs, 3);
  const row = out.rows.find((r) => r.role === 'reviewer');
  assert.deepEqual([row.runs, row.ok, row.errors, row.returnsToClaude.total, row.tokens.total, row.wallSec.total, row.findings.total], [2, 1, { quota: 1 }, 1, 150, 20, 2]);
  assert.match(out.note, /Claude agents/);
});

test('missing values stay unknown and are never counted as zero', () => {
  const dir = runsDir({ 'a.json': ok({ tokens: null, wallSec: undefined, findings: undefined, quota: null, role: undefined }) });
  const text = cli(['--dir', dir]).stdout;
  assert.match(text, /sol-1 \/ unknown/);
  assert.match(text, /tokens unknown,/);
  assert.match(text, /findings unknown/);
  assert.match(text, /unknown \(no run recorded a quota\)/);
  const out = JSON.parse(cli(['--json', '--dir', dir]).stdout);
  assert.equal(out.quota.runsWithoutQuota, 1);
});

test('a failed record without `fallback` shows back-to-Claude as unknown, in text and json', () => {
  const dir = runsDir({
    'a.json': ok({}),
    'b.json': ok({ status: 'error', errorClass: 'timeout', findings: [{}] }),
    'c.json': ok({ status: 'error', errorClass: 'quota', fallback: { family: 'opus' }, findings: [{}] }),
  });
  const row = JSON.parse(cli(['--json', '--dir', dir]).stdout).rows[0];
  assert.deepEqual(row.returnsToClaude, { total: 1, unknown: 1 });
  assert.match(cli(['--dir', dir]).stdout, /back to Claude 1\+ \(1 unknown\)/);
  const all = runsDir({ 'a.json': ok({ status: 'error', errorClass: 'timeout' }) });
  assert.match(cli(['--dir', all]).stdout, /back to Claude unknown,/);
  assert.deepEqual(JSON.parse(cli(['--json', '--dir', all]).stdout).rows[0].returnsToClaude, { total: 0, unknown: 1 });
});

test('a failed run with an empty findings list counts its findings as unknown, not zero', () => {
  const dir = runsDir({ 'a.json': ok({ findings: [] }), 'b.json': ok({ status: 'error', errorClass: 'timeout', findings: [], fallback: {} }) });
  const row = JSON.parse(cli(['--json', '--dir', dir]).stdout).rows[0];
  assert.deepEqual(row.findings, { total: 0, unknown: 1 });
  assert.match(cli(['--dir', dir]).stdout, /findings 0\+ \(1 unknown\)/);
  const failedOnly = runsDir({ 'a.json': ok({ status: 'error', errorClass: 'timeout', findings: [], fallback: {} }) });
  assert.match(cli(['--dir', failedOnly]).stdout, /findings unknown/);
});

test('quota keeps the latest value per window; a non-numeric percentage is unknown', () => {
  const dir = runsDir({
    'old.json': ok({ startedAt: ago(5), quota: { after: { windows: [window(10)] } } }),
    'new.json': ok({ startedAt: ago(2), quota: { after: { windows: [window(40, 1797800000)] } } }),
    'bad.json': ok({ startedAt: ago(1), model: { family: 'gemini' }, quota: { after: { windows: [{ name: 'daily', usedPercent: 'unknown' }] } } }),
  });
  const { windows } = JSON.parse(cli(['--json', '--dir', dir]).stdout).quota;
  assert.equal(windows.find((w) => w.name === 'primary').usedPercent, 40);
  assert.equal(windows.find((w) => w.name === 'primary').resetsAt, new Date(1797800000 * 1000).toISOString());
  assert.deepEqual([windows.find((w) => w.name === 'daily').usedPercent, windows.find((w) => w.name === 'daily').resetsAt], ['unknown', 'unknown']);
});

test('broken, old-format and out-of-range records are skipped and counted', () => {
  const dir = runsDir({
    'good.json': ok({}), 'broken.json': '{not json', 'array.json': '[]', 'nodate.json': { status: 'ok' },
    'old.json': ok({ startedAt: ago(90) }), 'notes.txt': 'ignored',
  });
  const out = JSON.parse(cli(['--json', '--dir', dir]).stdout);
  assert.deepEqual([out.runs, out.skippedRecords, out.outsideRange], [1, 3, 1]);
  assert.equal(JSON.parse(cli(['--json', '--days', '100', '--dir', dir]).stdout).runs, 2);
});

test('an old record without role, kind or attempts still counts', () => {
  const dir = runsDir({ 'a.json': { status: 'error', runId: 'o', startedAt: ago(1), model: null, request: { family: 'sol' }, errorClass: 'not_permitted', tokens: null } });
  const out = JSON.parse(cli(['--json', '--dir', dir]).stdout);
  assert.deepEqual([out.rows[0].model, out.rows[0].role, out.rows[0].errors], ['sol', 'unknown', { not_permitted: 1 }]);
});

test('a missing directory gives an empty summary, not an error', () => {
  const r = cli(['--dir', path.join(os.tmpdir(), 'telar-no-such-dir')]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /No runs in this period/);
});

test('note adds the outcome to the record, keeps the rest and shows in the summary', () => {
  const dir = runsDir({ 'run-1.json': ok({ runId: 'run-1' }) });
  const r = cli(['note', 'run-1', '--proven', '2', '--unproven', '1', '--dir', dir]);
  assert.equal(r.status, 0, r.stderr);
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'run-1.json'), 'utf8'));
  assert.deepEqual(stored.outcome, { proven: 2, unproven: 1 });
  assert.equal(stored.model.resolved, 'sol-1');
  assert.deepEqual(fs.readdirSync(dir), ['run-1.json']);
  assert.match(cli(['--dir', dir]).stdout, /noted 1: proven 2 trivial 0 unproven 1/);
});

test('note rejects bad input and touches nothing', () => {
  const dir = runsDir({ 'run-1.json': ok({}) });
  const before = fs.readFileSync(path.join(dir, 'run-1.json'), 'utf8');
  for (const args of [['note', 'run-1', '--dir', dir], ['note', '../run-1', '--proven', '1', '--dir', dir], ['note', 'nope', '--proven', '1', '--dir', dir],
    ['note', 'run-1', '--proven', '-1', '--dir', dir], ['note', 'run-1', '--proven', 'x', '--dir', dir], ['--bogus']]) {
    assert.notEqual(cli(args).status, 0, args.join(' '));
  }
  assert.equal(fs.readFileSync(path.join(dir, 'run-1.json'), 'utf8'), before);
});

test('--help works and the script never opens a network or provider module', () => {
  assert.match(cli(['--help']).stdout, /Only external runs/);
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(source, /require\(['"](node:)?(http|https|net|child_process)['"]\)|fetch\(|providers/);
});
