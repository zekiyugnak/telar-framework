import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadCheckpoint, readFiles, saveCheckpoint, writeScoped, type Checkpoint } from '../../pi/project-state.ts';

async function project(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'telar-pi-scope-'));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}
const lease = async () => {};

test('scoped paths cannot read through symlinks', () => project(async root => {
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'secret'), 'not visible');
  await symlink(join(root, 'secret'), join(root, 'sub/file.txt'));
  await assert.rejects(readFiles(root, ['sub/file.txt']), /Not a regular project path/);
  await symlink(join(root, 'sub'), join(root, 'alias'));
  await assert.rejects(readFiles(root, ['alias/file.txt']), /Not a regular project path/);
}));

test('a checkpoint keeps its write journal when its unit is raised to critical, and its repair marks', () => project(async root => {
  const unit = { id: 'WU-001', title: 'Sign in', spec: 'Change it', file_scope: ['src/auth.ts'], deps: [], data_contracts: ['Text'],
    edge_cases: ['Empty'], test_plan: ['Run test'], risk_tier: 'standard' as const };
  const files = { 'src/auth.ts': null };
  const saved: Checkpoint = { version: 1, baseline: files, accepted: files, pending: { unit: 'WU-001', before: files, after: { 'src/auth.ts': 'A' } },
    run: { request: 'Change it', plan: { design: 'A change', units: [unit] }, phase: 'implement', completed: [], current: 'WU-001',
      testArgv: ['test'], primary: 'openai-codex/a', counterpart: 'google/gemini-b' } };
  await saveCheckpoint(root, saved);
  const loaded = (await loadCheckpoint(root))!;
  assert.equal(loaded.run.plan.units[0].risk_tier, 'critical');
  assert.equal(loaded.pending?.after['src/auth.ts'], 'A');
  assert.equal(loaded.run.repaired, undefined);

  delete loaded.pending;
  delete loaded.run.current;
  Object.assign(loaded.run, { phase: 'final', completed: ['WU-001'], repaired: ['WU-001'] });
  await saveCheckpoint(root, loaded);
  assert.deepEqual((await loadCheckpoint(root))!.run.repaired, ['WU-001']);
}));

test('journal replay keeps already applied writes and rejects concurrent edits before touching other files', () => project(async root => {
  const before = { 'a.txt': null, 'b.txt': null };
  const after = { 'a.txt': 'A', 'b.txt': 'B' };
  await writeFile(join(root, 'a.txt'), 'other');
  await assert.rejects(writeScoped(root, before, after, lease), /concurrent edit/);
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'other');
  await assert.rejects(readFile(join(root, 'b.txt')), { code: 'ENOENT' });
  await writeFile(join(root, 'a.txt'), 'A');
  await writeScoped(root, before, after, lease);
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'A');
  assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'B');
}));
