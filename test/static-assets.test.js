import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Every browser module imported by the UI must be in the server's static asset allowlist,
// otherwise the page fails to load behind a 401.
test('all public modules imported by the UI are served', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const file of ['app.js', 'settings.js', 'confirm-dialog.js', 'folders.js', 'estimate.js', 'run-settings.js', 'run-preview.js', 'i18n.js', 'flow-view.js', 'flow-telemetry.js', 'flow-model.js', 'flow-layout.js', 'flow-viewport.js', 'impl-model.js', 'impl-view.js', 'git-graph-view.js', 'prereq-view.js']) {
    const source = await readFile(new URL(`../public/${file}`, import.meta.url), 'utf8');
    for (const [, name] of source.matchAll(/from\s+'\.\/([\w.-]+\.js)'/g)) {
      assert.ok(server.includes(`'/${name}': ['${name}'`), `${name} (imported by ${file}) is missing from the server asset list`);
    }
  }
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const [, name] of html.matchAll(/<script[^>]+src="\/([\w.-]+\.js)"/g)) {
    assert.ok(server.includes(`'/${name}': ['${name}'`), `${name} (loaded by index.html) is missing from the server asset list`);
  }
});
