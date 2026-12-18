#!/usr/bin/env node
'use strict';

/**
 * Summary of external model runs and quota, read from the run records in .tl-telar/runs/*.json.
 *
 *   node scripts/tl-telar-runs.js [--days 30] [--json] [--dir <runs dir>]
 *   node scripts/tl-telar-runs.js note <runId> --proven N --trivial N --unproven N [--dir <runs dir>]
 *
 * Reads files only: no network, no provider call. A value a record does not carry is shown as
 * "unknown", never as 0. Broken or old-format records are skipped and counted.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DIR = path.join('.tl-telar', 'runs');
const DEFAULT_DAYS = 30;
const LIMIT_NOTE = 'Only external runs are listed. Tokens of Claude agents are not in these records.';
const OUTCOMES = ['proven', 'trivial', 'unproven'];
const HELP = `Usage:
  tl-telar-runs.js [--days N] [--json] [--dir DIR]
  tl-telar-runs.js note <runId> --proven N --trivial N --unproven N [--dir DIR]

Summarises .tl-telar/runs/*.json: runs per model and role, error classes, returns to Claude,
tokens, time, findings, and the last quota per window. ${LIMIT_NOTE}
\`note\` adds how the findings of one run turned out (at least one of the three counts).`;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => (Number.isInteger(value) && value >= 0 ? value : null);

/** The records of a directory: { records: [{ file, record }], skipped }. */
function readRecords(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort(); } catch { /* no directory */ }
  const records = [];
  let skipped = 0;
  for (const name of names) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const started = Date.parse(record?.startedAt);
      if (!isObject(record) || typeof record.status !== 'string' || !Number.isFinite(started)) throw new Error('not a run record');
      records.push({ file: name, record, started });
    } catch { skipped += 1; }
  }
  return { records, skipped };
}

const modelOf = (record) => record.model?.resolved || record.model?.family || record.request?.family || 'unknown';
const roleOf = (record) => (typeof record.role === 'string' ? record.role : 'unknown');

function newRow(model, role) {
  return { model, role, runs: 0, ok: 0, errors: {}, returnsToClaude: { total: 0, unknown: 0 }, tokens: { total: 0, unknown: 0 }, wallSec: { total: 0, unknown: 0 },
    findings: { total: 0, unknown: 0 }, outcomes: { proven: 0, trivial: 0, unproven: 0, noted: 0 } };
}

function addRecord(row, record) {
  row.runs += 1;
  if (record.status === 'ok') row.ok += 1;
  else row.errors[record.errorClass || 'unknown'] = (row.errors[record.errorClass || 'unknown'] || 0) + 1;
  // A successful run never went back to Claude. A failed one says so only through `fallback`; without it, unknown.
  if (isObject(record.fallback)) row.returnsToClaude.total += 1;
  else if (record.status !== 'ok') row.returnsToClaude.unknown += 1;
  const tokens = count(record.tokens?.total);
  if (tokens === null) row.tokens.unknown += 1; else row.tokens.total += tokens;
  if (Number.isFinite(record.wallSec) && record.wallSec >= 0) row.wallSec.total += record.wallSec; else row.wallSec.unknown += 1;
  // A failed run lists no findings because it did not finish, not because there were none.
  const listed = Array.isArray(record.findings) ? record.findings.length : null;
  if (listed === null || (record.status !== 'ok' && listed === 0)) row.findings.unknown += 1; else row.findings.total += listed;
  if (isObject(record.outcome)) {
    row.outcomes.noted += 1;
    for (const key of OUTCOMES) row.outcomes[key] += count(record.outcome[key]) ?? 0;
  }
}

/** Latest known usage per quota window; a window whose percentage is not a number stays "unknown". */
function lastQuota(entries) {
  const windows = new Map();
  let withoutQuota = 0;
  for (const { record, started } of entries) {
    const quota = isObject(record.quota?.after) ? record.quota.after : record.quota?.before;
    if (!isObject(quota) || !Array.isArray(quota.windows)) { withoutQuota += 1; continue; }
    for (const window of quota.windows) {
      if (!isObject(window)) continue;
      const key = [window.name ?? 'unknown', window.windowDurationMins ?? '', window.model ?? ''].join('|');
      if (windows.has(key) && windows.get(key).started > started) continue;
      windows.set(key, {
        name: window.name ?? 'unknown', ...(window.model && { model: window.model }),
        windowMins: Number.isFinite(window.windowDurationMins) ? window.windowDurationMins : 'unknown',
        usedPercent: Number.isFinite(window.usedPercent) ? window.usedPercent : 'unknown',
        resetsAt: Number.isFinite(window.resetsAt) ? new Date(window.resetsAt * 1000).toISOString() : 'unknown',
        asOf: new Date(started).toISOString(), started,
      });
    }
  }
  return { windows: [...windows.values()].map(({ started, ...rest }) => rest), runsWithoutQuota: withoutQuota };
}

function summarize({ dir, days, now = Date.now() }) {
  const { records, skipped } = readRecords(dir);
  const since = now - days * 86_400_000;
  const inRange = records.filter(({ started }) => started >= since);
  const rows = new Map();
  for (const { record } of inRange) {
    const key = `${modelOf(record)}\u0000${roleOf(record)}`;
    if (!rows.has(key)) rows.set(key, newRow(modelOf(record), roleOf(record)));
    addRecord(rows.get(key), record);
  }
  return {
    days, files: records.length + skipped, skippedRecords: skipped, outsideRange: records.length - inRange.length, runs: inRange.length,
    rows: [...rows.values()].sort((a, b) => a.model.localeCompare(b.model) || a.role.localeCompare(b.role)),
    quota: lastQuota(inRange), note: LIMIT_NOTE,
  };
}

const known = (sum, runs) => {
  if (!sum.unknown) return String(sum.total);
  return sum.unknown >= runs ? 'unknown' : `${sum.total}+ (${sum.unknown} unknown)`;
};
const errorText = (errors) => Object.entries(errors).map(([name, n]) => `${name} ${n}`).join(', ') || '-';

function format(summary) {
  const lines = [`Runs of the last ${summary.days} days: ${summary.runs}` +
    ` (skipped ${summary.skippedRecords} unreadable record(s), ${summary.outsideRange} older)`, ''];
  for (const row of summary.rows) {
    lines.push(`${row.model} / ${row.role}: ${row.runs} run(s), ${row.ok} ok, errors: ${errorText(row.errors)}`);
    lines.push(`  back to Claude ${known(row.returnsToClaude, row.runs)}, tokens ${known(row.tokens, row.runs)}, time ${Math.round(row.wallSec.total)}s` +
      `${row.wallSec.unknown ? ` (${row.wallSec.unknown} unknown)` : ''}, findings ${known(row.findings, row.runs)}` +
      (row.outcomes.noted ? `, noted ${row.outcomes.noted}: proven ${row.outcomes.proven} trivial ${row.outcomes.trivial} unproven ${row.outcomes.unproven}` : ''));
  }
  if (!summary.rows.length) lines.push('No runs in this period.');
  lines.push('', 'Quota (last value seen per window):');
  for (const w of summary.quota.windows) {
    const used = w.usedPercent === 'unknown' ? 'unknown' : `${w.usedPercent}%`;
    lines.push(`  ${w.name}${w.model ? ` (${w.model})` : ''}, ${w.windowMins === 'unknown' ? 'unknown' : `${w.windowMins} min`}: used ${used}, resets ${w.resetsAt}, as of ${w.asOf}`);
  }
  if (!summary.quota.windows.length) lines.push('  unknown (no run recorded a quota)');
  if (summary.quota.runsWithoutQuota) lines.push(`  ${summary.quota.runsWithoutQuota} run(s) recorded no quota`);
  lines.push('', summary.note);
  return lines.join('\n');
}

/** Adds the outcome of the findings of one run to its record; returns the stored outcome. */
function addNote(dir, id, outcome) {
  if (!/^[\w-]+$/.test(id)) throw new Error('the run id may only contain letters, digits, _ and -');
  const file = path.join(dir, `${id}.json`);
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(`no readable record for run ${id} in ${dir}`); }
  if (!isObject(record) || typeof record.status !== 'string') throw new Error(`${id} is not a run record`);
  const mode = fs.statSync(file).mode & 0o777;
  record.outcome = outcome;
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode });
  fs.renameSync(temp, file);
  return outcome;
}

function parseArgs(argv) {
  const args = { days: DEFAULT_DAYS, json: false, dir: DEFAULT_DIR, outcome: {}, positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => { if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`); i += 1; return argv[i]; };
    const number = () => { const text = value(); if (!/^\d+$/.test(text)) throw new Error(`${arg} needs a whole number, got "${text}"`); return Number(text); };
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--days') { args.days = number(); if (args.days < 1) throw new Error('--days must be at least 1'); }
    else if (arg === '--dir') args.dir = value();
    else if (OUTCOMES.includes(arg.slice(2))) args.outcome[arg.slice(2)] = number();
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else args.positional.push(arg);
  }
  return args;
}

function main(argv, out = process.stdout) {
  const args = parseArgs(argv);
  if (args.help) { out.write(`${HELP}\n`); return 0; }
  const [command, id, ...extra] = args.positional;
  if (command === 'note') {
    if (!id || extra.length) throw new Error('usage: note <runId> --proven N --trivial N --unproven N');
    if (!Object.keys(args.outcome).length) throw new Error('note needs at least one of --proven, --trivial, --unproven');
    const stored = addNote(args.dir, id, args.outcome);
    out.write(`${args.json ? JSON.stringify({ id, outcome: stored }) : `Noted for ${id}: ${JSON.stringify(stored)}`}\n`);
    return 0;
  }
  if (command || Object.keys(args.outcome).length) throw new Error('unknown command; see --help');
  const summary = summarize({ dir: args.dir, days: args.days });
  out.write(`${args.json ? JSON.stringify(summary, null, 2) : format(summary)}\n`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { process.stderr.write(`tl-telar-runs: ${error.message}\n`); process.exitCode = 2; }
}

module.exports = { summarize, format, addNote, readRecords, main };
