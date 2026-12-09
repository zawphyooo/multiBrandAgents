import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { capabilityMatrix } from '../src/platform.js';
import { createSecretStore } from '../src/secrets.js';
import { startServer } from '../src/server.js';

test('localhost startup, sign-in and provider availability in a data path with spaces', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'MBA platform test '));
  let app;
  t.after(async () => {
    if (app) await app.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  });

  // A real .exe that supports --version lets Windows CI exercise the platform
  // gate even on a clean machine with no vendor CLI installations.
  const builtins = ['claude', 'codex', 'agy'];
  if (process.platform === 'win32') {
    for (const provider of builtins) {
      const key = 'COMMAND_CENTER_' + provider.toUpperCase() + '_PATH';
      const previous = process.env[key];
      process.env[key] = process.execPath;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
  }

  // On Windows the DPAPI store goes to a scratch folder inside the test data dir, never %LOCALAPPDATA%\MBA.
  const secretStore = process.platform === 'win32'
    ? createSecretStore({ dataDir, platform: 'win32', dpapi: { dir: join(dataDir, 'MBA secrets') } })
    : undefined;
  app = await startServer({ dataDir, port: 0, secretStore });
  const page = await fetch(app.origin);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="composer"/);
  const url = app.origin + '/api/providers';
  assert.equal((await fetch(url)).status, 401);
  const login = await fetch(app.origin + '/api/login', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: app.launchTicket }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const response = await fetch(url, { headers: { Cookie: cookie, 'X-CSRF-Token': csrf } });
  assert.equal(response.status, 200);
  const providers = await response.json();
  assert.equal(providers.find(p => p.provider === 'manual')?.status, 'ready');
  if (process.platform === 'win32') {
    for (const provider of builtins) {
      const row = providers.find(p => p.provider === provider);
      if (provider === 'claude') {
        // claude passed the containment gate on Windows, so it is really probed: node.exe's "v24.x" is not a
        // Claude Code version, which reads as unsupported (not as a platform denial).
        assert.equal(row?.status, 'unsupported-version', provider);
        continue;
      }
      // codex and agy stay gated: located and resolved, never spawned.
      assert.equal(row?.status, 'unverified-platform', provider);
      assert.equal(row.launch?.ok, true, `${provider}: node.exe resolves to a direct .exe launch`);
    }
  }
  const matrix = await (await fetch(app.origin + '/api/platform', { headers: { Cookie: cookie, 'X-CSRF-Token': csrf } })).json();
  assert.deepEqual(matrix, capabilityMatrix());
  if (process.platform === 'win32') {
    assert.deepEqual(matrix.capabilities.filter(c => c.allowed).map(c => c.id), ['ui', 'manual-planning', 'api-planning']);
    const settings = await (await fetch(app.origin + '/api/settings', { headers: { Cookie: cookie, 'X-CSRF-Token': csrf } })).json();
    assert.equal(settings.secretStore.backend, 'dpapi');
    assert.equal(settings.secretStore.unavailable, false, settings.secretStore.message);
  }
});
