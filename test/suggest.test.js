import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listLocal } from '../src/local-files.js';
import { suggestPrompts } from '../src/suggest.js';

test('suggestPrompts builds task and notes suggestions from local files only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mba-suggest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'README.md'), '# Todo App\n\nA tiny todo manager for the terminal.\n\n## Usage\nrun it');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'todo-app', description: 'Terminal todos', dependencies: { chalk: '1' } }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'index.js'), '// TODO: persist\n// FIXME: crash on empty\n');
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, 'docs', 'roadmap.md'), '# Roadmap');

  const listing = await listLocal(root);
  const { context, suggestions } = await suggestPrompts(listing.root, listing.files, listing.git);

  assert.match(context, /Project: todo-app — Terminal todos/);
  assert.match(context, /Node\.js/);
  assert.match(context, /chalk/);
  assert.match(context, /TODO\/FIXME markers: 2/);
  assert.match(context, /docs\/roadmap\.md/);
  const ids = suggestions.map(s => s.id);
  assert.deepEqual(ids, ['next-iteration', 'update-plan', 'new-project', 'hardening']);
  assert.match(suggestions[0].task, /todo-app/);
  assert.match(suggestions[1].task, /docs\/roadmap\.md/);
});

test('suggestPrompts works for an empty folder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mba-suggest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const listing = await listLocal(root);
  const { suggestions } = await suggestPrompts(listing.root, listing.files, listing.git);
  assert.ok(suggestions.length >= 3);
  assert.ok(!suggestions.some(s => s.id === 'update-plan'));
});

test('countWorkMarkers counts real comment markers only, and this repository has none', async () => {
  const { countWorkMarkers } = await import('../src/suggest.js');
  const T = 'TO' + 'DO';
  const F = 'FIX' + 'ME';
  assert.equal(countWorkMarkers(`// ${T}: persist\n# ${F}(me) crash\n/* ${T} */\n * ${T} - later\nx(); // ${T} soon`), 5);
  assert.equal(countWorkMarkers(`const re = /\\b(?:${T}|${F})\\b/g;\n// Count ${T}/${F} markers\nconst s = '${T}';`), 0);

  const root = new URL('..', import.meta.url).pathname;
  const listing = await listLocal(root);
  const { context, suggestions } = await suggestPrompts(listing.root, listing.files, listing.git);
  assert.doesNotMatch(context, /markers/);
  assert.doesNotMatch(suggestions[0].task, /markers/);
});
