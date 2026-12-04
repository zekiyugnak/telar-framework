import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFiles, writeScoped } from '../../pi/project-state.ts';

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
