// Plan §1: one capability matrix, enforced on the server, with the same denial code and reason for the UI, the API
// and the CLI/MCP bridge. Every Windows/Linux answer is produced on any host through an injected platform.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentRegistry } from '../src/agents.js';
import { bridgeError, createClient } from '../src/mba-client.mjs';
import { createHandler } from '../src/mcp-server.mjs';
import {
  CAPABILITIES, DENIAL_CODE, PlatformError, assertCapability, capabilityMatrix, checkCapability, detectPlatform, providerCapability,
  windowsCliProviders,
} from '../src/platform.js';
import { discover, probeBuiltin, probeCustom } from '../src/providers.js';
import { startServer } from '../src/server.js';
import { createSecretStore } from '../src/secrets.js';
import { createSettingsStore } from '../src/settings.js';
import { identityProof } from '../src/instance.js';

const ids = CAPABILITIES.map(c => c.id);

test('macOS keeps every capability on and verified', () => {
  const matrix = capabilityMatrix({ platform: 'darwin' });
  assert.equal(matrix.platform, 'darwin');
  assert.deepEqual(matrix.capabilities.map(c => c.id), ids);
  assert.ok(matrix.capabilities.every(c => c.allowed && c.verified && !c.code));
});

test('native Windows: UI, manual planning and API planning are on; the rest is unverified-platform with a reason', () => {
  const matrix = capabilityMatrix({ platform: 'win32' });
  const on = matrix.capabilities.filter(c => c.allowed).map(c => c.id);
  assert.deepEqual(on, ['ui', 'manual-planning', 'api-planning']);
  for (const cap of matrix.capabilities.filter(c => !c.allowed)) {
    assert.equal(cap.code, DENIAL_CODE, cap.id);
    assert.match(cap.reason, /Windows/, cap.id);
    assert.doesNotMatch(cap.reason, /plan §|plans\//, cap.id);
    assert.ok(cap.unlockedBy, cap.id);
  }
  assert.match(checkCapability('cli-planning', { platform: 'win32' }).reason, /Job Object/);
  // Per provider (plan §3): only CLIs that passed the containment gate on Windows are on.
  assert.deepEqual(windowsCliProviders, ['claude']);
  assert.equal(checkCapability('cli-planning', { platform: 'win32', provider: 'claude' }).allowed, true);
  for (const provider of ['codex', 'agy']) {
    const denied = checkCapability('cli-planning', { platform: 'win32', provider });
    assert.equal(denied.allowed, false, provider);
    assert.match(denied.reason, new RegExp(`${provider} CLI is not yet verified.*Verified: claude`));
  }
  assert.equal(checkCapability('custom-cli', { platform: 'win32', provider: 'custom:x' }).allowed, false);
  assert.deepEqual(matrix.capabilities.find(c => c.id === 'cli-planning').providers, ['claude']);
  assert.equal(checkCapability('api-planning', { platform: 'win32' }).allowed, true, 'verified by a native end-to-end API run');
});

test('Linux and WSL are detected and report unverified-platform for every provider feature', () => {
  assert.equal(detectPlatform({ platform: 'linux', env: {}, release: '6.8.0-generic' }), 'linux');
  assert.equal(detectPlatform({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' }, release: '5.15' }), 'wsl');
  assert.equal(detectPlatform({ platform: 'linux', env: {}, release: '5.15.153.1-microsoft-standard-WSL2' }), 'wsl');
  for (const [platform, env, release] of [['linux', {}, '6.8.0'], ['linux', { WSL_INTEROP: '/run/x' }, '5.15']]) {
    const matrix = capabilityMatrix({ platform, env, release });
    for (const cap of matrix.capabilities) {
      if (['ui', 'manual-planning'].includes(cap.id)) assert.equal(cap.allowed, true);
      else {
        assert.equal(cap.code, DENIAL_CODE);
        assert.match(cap.reason, matrix.platform === 'wsl' ? /WSL is not a supported platform/ : /Linux is not a supported platform/);
      }
    }
  }
});

test('assertCapability throws a 403 PlatformError carrying code, capability, reason and platform', () => {
  assert.doesNotThrow(() => assertCapability('implementation', { platform: 'darwin' }));
  assert.throws(() => assertCapability('nope', { platform: 'darwin' }), /Unknown capability/);
  try {
    assertCapability('implementation', { platform: 'win32' });
    assert.fail('expected a denial');
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    assert.equal(error.status, 403);
    assert.equal(error.code, DENIAL_CODE);
    assert.deepEqual(Object.keys(error.payload).sort(), ['capability', 'code', 'platform', 'reason']);
    assert.equal(error.payload.capability, 'implementation');
    assert.equal(error.payload.platform, 'win32');
  }
  assert.equal(providerCapability('manual'), 'manual-planning');
  assert.equal(providerCapability('api:openai'), 'api-planning');
  assert.equal(providerCapability('custom:x'), 'custom-cli');
  assert.equal(providerCapability('claude'), 'cli-planning');
});

function registryFor(platform, dataDir) {
  const settings = createSettingsStore({ dataDir });
  return settings.load().then(async () => {
    await settings.mutate(draft => {
      draft.settings.apiProviders.push({
        id: 'local', name: 'Local', preset: 'openai', format: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: null,
        models: ['m'], defaultModel: 'm', maxOutputTokens: 1024, timeoutMinutes: 5, enabled: true, confirmedHost: '127.0.0.1:9',
      });
    });
    const calls = [];
    const registry = createAgentRegistry({
      settings, secrets: { get: async () => null }, platform,
      discoverImpl: async provider => ({ provider, status: 'ready', models: [] }),
      apiRunner: async () => { calls.push('api'); return { state: 'completed' }; },
      builtinRunner: async () => { calls.push('builtin'); return { state: 'completed' }; },
    });
    return { registry, calls, settings };
  });
}

test('agent registry: check() and the adapter refuse gated providers on Windows; manual stays usable', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mba-cap-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { registry, calls, settings } = await registryFor('win32', dataDir);
  assert.doesNotThrow(() => registry.check('manual'));
  assert.throws(() => registry.check('codex'), error => error.code === DENIAL_CODE && /codex CLI is not yet verified/.test(error.message));
  assert.doesNotThrow(() => registry.check('claude'), 'claude passed the §3 gate on Windows');
  const api = settings.get().apiProviders.find(item => item.id === 'local');
  assert.ok(api, 'fixture API provider saved');
  {
    assert.doesNotThrow(() => registry.check('api:local'), 'API planning passed the native end-to-end run on Windows');
    const listed = (await registry.list()).find(item => item.provider === 'api:local');
    assert.notEqual(listed.status, DENIAL_CODE);
  }
  const out = await registry.adapter('codex', {});
  assert.equal(out.state, 'failed');
  assert.equal(out.code, DENIAL_CODE);
  assert.deepEqual(calls, [], 'no runner was reached');
  assert.equal(registry.liveAllowed('claude'), false);
});

test('agent registry on macOS is unchanged by the gate', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mba-cap-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { registry } = await registryFor('darwin', dataDir);
  assert.doesNotThrow(() => registry.check('claude'));
  const api = (await registry.list()).find(item => item.provider === 'api:local');
  assert.equal(api.status, 'ready');
});

test('discovery and Test CLI on Windows locate the CLI but never spawn it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mba-cap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'spawned');
  const fake = join(dir, 'fake-cli');
  writeFileSync(fake, `#!/bin/sh\ntouch "${marker}"\necho 9.9.9\n`);
  chmodSync(fake, 0o755);
  const found = await discover('codex', dir, { cliPath: fake, platform: 'win32' });
  assert.equal(found.status, DENIAL_CODE);
  assert.equal(found.code, DENIAL_CODE);
  assert.equal(found.version, undefined);
  // A path without .exe is not a Windows executable: the launch refusal joins the capability reason.
  assert.equal(found.launch.ok, false);
  assert.equal(found.launch.code, 'unsupported-wrapper');
  assert.match(found.message, /Job Object.*not a Windows executable/);
  const probe = await probeBuiltin('agy', { cliPath: fake, platform: 'win32' });
  assert.equal(probe.status, DENIAL_CODE);
  // claude is on for Windows, but a non-.exe, non-npm-shim file is still refused before anything runs.
  const claude = await discover('claude', dir, { cliPath: fake, platform: 'win32' });
  assert.equal(claude.status, 'setup-required');
  assert.equal(claude.code, 'unsupported-wrapper');
  assert.equal((await probeBuiltin('claude', { cliPath: fake, platform: 'win32' })).code, 'unsupported-wrapper');
  const custom = await probeCustom({ id: 'mine', executable: fake, versionArgs: ['--version'] }, { platform: 'win32' });
  assert.equal(custom.customId, 'mine');
  assert.equal(custom.status, DENIAL_CODE);
  assert.match(custom.reason, /Custom agent CLIs/);
  assert.equal(existsSync(marker), false, 'the CLI was never executed');
  const missing = await discover('claude', dir, { cliPath: join(dir, 'missing.exe'), platform: 'win32' });
  assert.equal(missing.status, 'setup-required', 'an absent CLI still reads as setup-required');
});

async function signIn(app) {
  const login = await fetch(app.origin + '/api/login', {
    method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: app.launchTicket }),
  });
  const { csrf } = await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return (method, path, body) => fetch(app.origin + path, {
    method, headers: { Cookie: cookie, Origin: app.origin, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('server (platform win32): matrix in GET /api/platform and Settings; gated routes answer 403 with the same code and reason', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mba-cap-'));
  const app = await startServer({ dataDir, port: 0, platform: 'win32', secretStore: createSecretStore({ dataDir, backend: null }) });
  t.after(async () => { await app.shutdown(); rmSync(dataDir, { recursive: true, force: true }); });
  const call = await signIn(app);
  const matrix = await (await call('GET', '/api/platform')).json();
  assert.deepEqual(matrix, capabilityMatrix({ platform: 'win32' }));
  const settings = await (await call('GET', '/api/settings')).json();
  assert.deepEqual(settings.platform, matrix);

  const expectDenied = async (response, capability, provider) => {
    assert.equal(response.status, 403, capability);
    const data = await response.json();
    assert.equal(data.code, DENIAL_CODE);
    assert.equal(data.capability, capability);
    assert.equal(data.reason, checkCapability(capability, { platform: 'win32', provider }).reason);
    assert.equal(data.error, data.reason);
    return data;
  };
  await expectDenied(await call('POST', '/api/implement/preflight', { planRunId: 'x' }), 'implementation');
  await expectDenied(await call('GET', '/api/implement/storage'), 'implementation');
  await expectDenied(await call('POST', '/api/git-graph', { folder: dataDir }), 'live-repo-read');
  await expectDenied(await call('POST', '/api/runs', { mode: 'single', prompt: 'x', projects: [{ root: dataDir, accessMode: 'live-readonly', files: [] }] }), 'live-repo-read');
  const cli = await call('POST', '/api/runs', { mode: 'consensus', prompt: 'Plan it', author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }] });
  await expectDenied(cli, 'cli-planning', 'codex');
  // Manual planning stays available.
  const manual = await call('POST', '/api/runs', { mode: 'consensus', prompt: 'Plan it', clarify: false, author: { provider: 'manual' }, reviewers: [{ provider: 'manual' }] });
  assert.equal(manual.status, 201, await manual.clone().text());
});

test('server (macOS) reports the full matrix and keeps implementation routes reachable', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mba-cap-'));
  const app = await startServer({ dataDir, port: 0, platform: 'darwin', secretStore: createSecretStore({ dataDir, backend: null }) });
  t.after(async () => { await app.shutdown(); rmSync(dataDir, { recursive: true, force: true }); });
  const call = await signIn(app);
  assert.deepEqual(await (await call('GET', '/api/platform')).json(), capabilityMatrix({ platform: 'darwin' }));
  const storage = await call('GET', '/api/implement/storage');
  assert.notEqual(storage.status, 403);
});

test('bridge: denials keep the code and reason; the roster and mba_agents name them', async () => {
  const reason = checkCapability('cli-planning', { platform: 'win32' }).reason;
  const error = bridgeError({ error: reason, code: DENIAL_CODE, capability: 'cli-planning', reason }, 403);
  assert.equal(error.code, DENIAL_CODE);
  assert.equal(error.message, `[${DENIAL_CODE}] ${reason}`);
  assert.equal(bridgeError({ error: 'x' }, 400).message, 'x');

  const dataDir = mkdtempSync(join(tmpdir(), 'mba-cap-'));
  writeFileSync(join(dataDir, 'session.json'), JSON.stringify({ session: 's', csrf: 'c' }));
  writeFileSync(join(dataDir, 'server.json'), JSON.stringify({ port: 1, instanceId: 'i', nonce: 'n' }));
  const rows = [
    { provider: 'claude', name: 'Claude', status: DENIAL_CODE, code: DENIAL_CODE, reason },
    { provider: 'manual', name: 'Paste Markdown', status: 'ready' },
  ];
  const fetchImpl = async (url, init) => {
    if (url.includes('/api/identity?challenge=')) {
      return new Response(JSON.stringify({ instanceId: 'i', proof: identityProof('n', new URL(url).searchParams.get('challenge')) }), { status: 200 });
    }
    if (url.endsWith('/api/providers')) return new Response(JSON.stringify(rows), { status: 200 });
    if (url.endsWith('/api/platform')) return new Response(JSON.stringify(capabilityMatrix({ platform: 'win32' })), { status: 200 });
    if (url.endsWith('/api/runs') && init.method === 'POST') {
      return new Response(JSON.stringify({ error: reason, code: DENIAL_CODE, capability: 'cli-planning', reason }), { status: 403 });
    }
    return new Response('{}', { status: 404 });
  };
  const client = createClient({ dataDir, port: 1, fetchImpl });
  await assert.rejects(client.startPlan({ task: 'x' }), err => err.code === DENIAL_CODE && err.message === `[${DENIAL_CODE}] ${reason}`);
  await assert.rejects(client.startPlan({ task: 'x', author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }] }),
    err => err.code === DENIAL_CODE && err.reason === reason);
  assert.equal((await client.platform()).platform, 'win32');
  const handle = createHandler(client);
  const agents = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mba_agents', arguments: {} } });
  assert.match(agents.result.content[0].text, new RegExp(`claude — off \\[${DENIAL_CODE}\\]: .*Job Object`));
  const started = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'plan_start', arguments: { task: 'x' } } });
  assert.equal(started.result.isError, true);
  assert.match(started.result.content[0].text, new RegExp(`^\\[${DENIAL_CODE}\\] `));
  rmSync(dataDir, { recursive: true, force: true });
});
