import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportMarkdown } from '../src/local-files.js';

test('exportMarkdown asks before creating a missing output folder, then creates it on request', async t => {
  const base = await mkdtemp(join(tmpdir(), 'mba-output-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const target = join(base, 'outside', 'new-project');

  await assert.rejects(exportMarkdown(target, 'plan.md', '# Plan'), error => error.code === 'ENOROOT');
  await assert.rejects(stat(target), /ENOENT/);

  const saved = await exportMarkdown(target, 'docs/plan.md', '# Plan', { createRoot: true });
  assert.match(saved.path, /new-project[\\/]docs[\\/]plan\.md$/);
  assert.equal(await readFile(join(target, 'docs', 'plan.md'), 'utf8'), '# Plan\n');
});

test('exportMarkdown will not create a folder below a regular file', async t => {
  const base = await mkdtemp(join(tmpdir(), 'mba-output-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(join(base, 'file.txt'), 'x');
  await assert.rejects(
    exportMarkdown(join(base, 'file.txt', 'sub'), 'plan.md', '# Plan', { createRoot: true }),
    /not a directory/,
  );
});

test('exportMarkdown still rejects relative roots even with createRoot', async () => {
  await assert.rejects(exportMarkdown('relative/dir', 'plan.md', '# Plan', { createRoot: true }), /absolute/i);
});
