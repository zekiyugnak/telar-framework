import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { maxFileBytes, parseState, renderPlan, scopedPath, type RunState } from './orchestration.ts';

export type Files = Record<string, string | null>;
export type Checkpoint = {
  version: 1; run: RunState; baseline: Files; accepted: Files;
  pending?: { unit: string; before: Files; after: Files };
};
export const activePlan = '.tl-telar/plans/active-plan.md';
const stateFile = '.tl-telar/context/pi-orchestration.json';
const lockFile = '.tl-telar/context/orchestration-lock.json';
const executionState = '.tl-telar/context/execution-state.md';

async function stat(file: string) {
  try { return await lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// Exact project-relative paths only; never traverse a pre-existing symlink.
async function projectFile(root: string, path: string, createParents = false): Promise<string> {
  const parts = path.split('/');
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const st = await stat(current);
    const leaf = i === parts.length - 1;
    if (st && (leaf ? !st.isFile() : !st.isDirectory())) throw new Error(`Not a regular project path: ${path}`);
    if (!st && !leaf && createParents) await mkdir(current);
  }
  return current;
}

async function readText(file: string, limit: number): Promise<string | null> {
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > limit) throw new Error(`Expected a regular text file of at most ${limit} bytes.`);
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset <= limit) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    if (offset > limit) throw new Error('File grew beyond its permitted size.');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset));
    if (text.includes('\x00')) throw new Error('Binary files cannot be orchestrated.');
    return text;
  } finally { await handle.close(); }
}

async function atomicWrite(file: string, text: string, mode: number) {
  const temporary = join(dirname(file), `.telar-${randomUUID()}.tmp`);
  await writeFile(temporary, text, { flag: 'wx', mode });
  try { await rename(temporary, file); }
  finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function readFiles(root: string, paths: string[]): Promise<Files> {
  const out: Files = Object.create(null);
  let size = 0;
  for (const path of paths) {
    if (!scopedPath(path)) throw new Error(`Invalid scope: ${path}`);
    const text = await readText(await projectFile(root, path), maxFileBytes);
    size += Buffer.byteLength(text ?? '');
    if (size > 72 * 1024) throw new Error('Scoped source content exceeds 72 KiB.');
    out[path] = text;
  }
  return out;
}

export async function writeScoped(root: string, before: Files, after: Files, lease: () => Promise<void>) {
  const current = await readFiles(root, Object.keys(after));
  for (const [path, text] of Object.entries(after)) {
    if (current[path] !== before[path] && current[path] !== text) throw new Error(`Unreviewed concurrent edit in ${path}; no proposal applied.`);
  }
  for (const [path, text] of Object.entries(after)) {
    if (text === null || before[path] === undefined) throw new Error('Deletion or undeclared replacement is not supported.');
    await lease();
    const file = await projectFile(root, path, true);
    const st = await stat(file);
    const actual = await readText(file, maxFileBytes);
    if (actual === text) continue; // replay a partially applied, journaled patch
    if (actual !== before[path]) throw new Error(`File changed before applying the proposal: ${path}`);
    await atomicWrite(file, text, (st?.mode ?? 0o644) & 0o777);
  }
}

export async function prepareStatePaths(root: string) {
  for (const path of [stateFile, activePlan, executionState, lockFile]) await projectFile(root, path);
}

function fileMap(value: unknown, allowed: Set<string>, all = false): Files {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid checkpoint file map.');
  const entries = Object.entries(value);
  if ((all && entries.length !== allowed.size) || entries.some(([p, s]) => !allowed.has(p)
    || (s !== null && (typeof s !== 'string' || Buffer.byteLength(s) > maxFileBytes || s.includes('\x00'))))) throw new Error('Invalid checkpoint file contents.');
  return Object.assign(Object.create(null), value);
}

export async function loadCheckpoint(root: string): Promise<Checkpoint | null> {
  const text = await readText(await projectFile(root, stateFile), 2 * 1024 * 1024);
  if (text === null) return null;
  const value = JSON.parse(text);
  if (value?.version !== 1) throw new Error('Unsupported Pi orchestration checkpoint.');
  const run = parseState(value.run);
  const allowed = new Set(run.plan.units.flatMap(unit => unit.file_scope));
  const result: Checkpoint = { version: 1, run, baseline: fileMap(value.baseline, allowed, true), accepted: fileMap(value.accepted, allowed, true) };
  if (value.pending !== undefined) {
    const pending = value.pending;
    if (!pending || run.phase !== 'implement' || pending.unit !== run.current) throw new Error('Invalid pending write journal.');
    const unitPaths = new Set(run.plan.units.find(unit => unit.id === pending.unit)!.file_scope);
    const after = fileMap(pending.after, unitPaths);
    if (!Object.keys(after).length || Object.values(after).includes(null)) throw new Error('Invalid pending writes.');
    result.pending = { unit: pending.unit, after, before: fileMap(pending.before, unitPaths, true) };
  }
  return result;
}

export async function sharedPlanOwner(root: string): Promise<'pi' | 'other' | undefined> {
  const plan = await readText(await projectFile(root, activePlan), 192 * 1024);
  if (plan?.includes('<!-- status: in-progress -->')) return plan.startsWith('# Active Plan\n<!-- owner: pi -->\n') ? 'pi' : 'other';
}

export async function saveCheckpoint(root: string, checkpoint: Checkpoint) {
  const { run } = checkpoint;
  // JSON is the source of truth. Markdown projections can be recreated on resume.
  await atomicWrite(await projectFile(root, stateFile, true), JSON.stringify(checkpoint, null, 2) + '\n', 0o600);
  await atomicWrite(await projectFile(root, activePlan, true), renderPlan(run), 0o600);
  const rows = run.plan.units.map(u => `| ${u.id} | ${run.completed.includes(u.id) ? 'COMPLETE' : run.current === u.id ? 'IN-PROGRESS' : 'PENDING'} | ${run.current === u.id ? run.phase.toUpperCase() : '—'} | 0 | ${run.primary} |`);
  const md = ['# Execution State', '<!-- owner: pi -->', `Phase: ${run.phase}`, '', '## Work Unit Status', '| WU | Status | Phase | Retries | Developer Model |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
  await atomicWrite(await projectFile(root, executionState, true), md, 0o600);
}
