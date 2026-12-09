import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const publicDir = new URL('../public/', import.meta.url);

test('Phase 7: no native browser confirm() or prompt() calls remain in public/*.js', async () => {
  const entries = (await readdir(publicDir)).filter(name => name.endsWith('.js') && name !== 'i18n.js');
  assert.ok(entries.includes('confirm-dialog.js'));
  for (const name of entries) {
    const src = await readFile(new URL(name, publicDir), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /\bwindow\.(confirm|prompt)\s*\(/, `${name} still calls window.confirm/prompt`);
    // Bare confirm(...) / prompt(...) calls (ignoring method calls like ctx.confirm(...) or function definitions).
    const bareConfirm = [...code.matchAll(/(?<![.\w])(confirm|prompt)\s*\(/g)];
    assert.equal(bareConfirm.length, 0, `${name} still has bare ${bareConfirm[0]?.[0]} call`);
    // Every ctx.confirm(...) call must be awaited.
    for (const m of code.matchAll(/([^\n]*ctx\.confirm\s*\([^\n]*)/g)) {
      assert.match(m[1], /\bawait\s+ctx\.confirm\s*\(/, `${name} has un-awaited ctx.confirm: ${m[1].trim()}`);
    }
  }
});

test('Phase 7: confirm-dialog.js is CSP-clean and registered in server static assets', async () => {
  const src = await readFile(new URL('confirm-dialog.js', publicDir), 'utf8');
  assert.doesNotMatch(src, /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);
  assert.doesNotMatch(src, /\.style\b|setAttribute\(\s*['"]style['"]|\.cssText\b|\beval\s*\(/);
  assert.match(src, /export function confirmDialog\(/);

  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.ok(server.includes("'/confirm-dialog.js': ['confirm-dialog.js'"), 'confirm-dialog.js must be in server assets');
  assert.ok(server.includes('input.bind'), 'POST /api/settings/secrets should accept optional bind');
});

test('Phase 7: responsive Git Graph split rows, Settings catalog & dirty guard, and dead markup removal', async () => {
  const gg = await readFile(new URL('git-graph-view.js', publicDir), 'utf8');
  assert.match(gg, /gg-split/);
  assert.match(gg, /gg-rows/);
  assert.match(gg, /setAutoCollapsed/);

  const settings = await readFile(new URL('settings.js', publicDir), 'utf8');
  assert.match(settings, /getCapabilities/);
  assert.match(settings, /defaultModelInput/);
  assert.match(settings, /isDirty:\s*\(\)\s*=>/);
  assert.match(settings, /payload\.bind\s*=\s*bind/);

  const app = await readFile(new URL('app.js', publicDir), 'utf8');
  assert.match(app, /leaveSettingsIfAllowed/);
  assert.doesNotMatch(app, /data-stream-peek/);
  assert.doesNotMatch(app, /function tail\(/);

  const html = await readFile(new URL('index.html', publicDir), 'utf8');
  assert.doesNotMatch(html, /id="model-datalists"/);
});
