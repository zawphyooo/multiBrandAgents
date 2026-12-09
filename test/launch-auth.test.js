// Browser sign-in hardening: single-use, short-lived launch tickets; a port-specific session cookie that is not enough
// on its own (every API call, reads and the event stream included, also needs the origin-bound CSRF token).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server.js';
import { createSecretStore } from '../src/secrets.js';

const boot = (dataDir, extra = {}) => startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }), ...extra });

async function login(app, ticket = app.launchTicket) {
  const response = await fetch(app.origin + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.origin }, body: JSON.stringify({ ticket }),
  });
  if (response.status !== 200) return { status: response.status };
  return { status: 200, cookie: response.headers.get('set-cookie').split(';')[0], csrf: (await response.json()).csrf };
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('launch ticket: single use, never stored, fresh on every start; a restart also rotates the session cookie and CSRF token', async t => {
  const dataDir = await tempDir(t, 'mba-ticket-');
  const first = await boot(dataDir);
  const firstTicket = first.launchTicket;
  assert.equal(first.launchUrl, `${first.origin}/#ticket=${firstTicket}`);
  assert.doesNotMatch(readFileSync(join(dataDir, 'session.json'), 'utf8'), new RegExp(firstTicket));
  const signedIn = await login(first);
  assert.equal(signedIn.status, 200);
  assert.equal((await login(first)).status, 401, 'consumed by the first sign-in');
  await first.shutdown();

  const second = await boot(dataDir);
  t.after(() => second.shutdown());
  assert.notEqual(second.launchTicket, firstTicket);
  assert.equal((await login(second, firstTicket)).status, 401, 'an old ticket is dead after a restart');
  // Same port is not guaranteed with port 0, so present the old session under this instance's cookie name.
  const cookie = `${second.cookieName}=${signedIn.cookie.split('=')[1]}`;
  const stale = await fetch(second.origin + '/api/session', { headers: { Cookie: cookie, 'X-CSRF-Token': signedIn.csrf } });
  assert.equal(stale.status, 401, 'the old session cookie is dead after a restart');
  const saved = JSON.parse(readFileSync(join(dataDir, 'session.json'), 'utf8'));
  assert.notEqual(saved.session, signedIn.cookie.split('=')[1], 'session.json holds a new cookie value');
  assert.notEqual(saved.csrf, signedIn.csrf, 'and a new CSRF token');
  const fresh = await login(second);
  assert.equal(fresh.status, 200);
  const oldToken = await fetch(second.origin + '/api/session', { headers: { Cookie: fresh.cookie, 'X-CSRF-Token': signedIn.csrf } });
  assert.equal(oldToken.status, 403, 'an old CSRF token does not work with the new cookie');
  assert.equal((await login(second)).status, 401, 'the new ticket is single use too');
});

test('launch ticket: expires after the TTL', async t => {
  const dataDir = await tempDir(t, 'mba-ttl-');
  let clock = 1_000_000;
  const app = await boot(dataDir, { now: () => clock, launchTicketTtlMs: 10 * 60 * 1000 });
  t.after(() => app.shutdown());
  clock += 10 * 60 * 1000 + 1;
  const expired = await fetch(app.origin + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.origin }, body: JSON.stringify({ ticket: app.launchTicket }),
  });
  assert.equal(expired.status, 401);
  assert.match((await expired.json()).error, /used or expired/);
});

test('cookie alone is not enough: reads, the CSRF token and the event stream all need the origin-bound token', async t => {
  const dataDir = await tempDir(t, 'mba-cookie-');
  const app = await boot(dataDir);
  t.after(() => app.shutdown());
  const { cookie, csrf } = await login(app);
  assert.ok(cookie.startsWith(`command_center_${new URL(app.origin).port}=`));
  for (const path of ['/api/session', '/api/runs', '/api/providers', '/api/settings']) {
    const bare = await fetch(app.origin + path, { headers: { Cookie: cookie } });
    assert.equal(bare.status, 403, `${path} without the CSRF token`);
    assert.doesNotMatch(await bare.text(), new RegExp(csrf));
  }
  const session = await fetch(app.origin + '/api/session', { headers: { Cookie: cookie, 'X-CSRF-Token': csrf } });
  assert.deepEqual(await session.json(), { ok: true }, '/api/session never hands out the token');
  assert.equal((await fetch(app.origin + '/api/events', { headers: { Cookie: cookie } })).status, 403);
  assert.equal((await fetch(app.origin + '/api/events?token=guess', { headers: { Cookie: cookie } })).status, 403);
  const issue = () => fetch(app.origin + '/api/events/token', {
    method: 'POST', headers: { Cookie: cookie, Origin: app.origin, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' }, body: '{}',
  });
  const noToken = await fetch(app.origin + '/api/events/token', {
    method: 'POST', headers: { Cookie: cookie, Origin: app.origin, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(noToken.status, 403, 'a stream token needs the CSRF token');
  const { token } = await (await issue()).json();
  assert.equal((await fetch(`${app.origin}/api/events?token=${token}`)).status, 401, 'and the cookie');
  const abort = new AbortController();
  const stream = await fetch(`${app.origin}/api/events?token=${token}`, { headers: { Cookie: cookie }, signal: abort.signal });
  assert.equal(stream.status, 200);
  abort.abort();
  assert.equal((await fetch(`${app.origin}/api/events?token=${token}`, { headers: { Cookie: cookie } })).status, 403, 'single use');
});

test('two servers on different ports keep separate sessions (no cookie clobbering)', async t => {
  const a = await boot(await tempDir(t, 'mba-port-a-'));
  const b = await boot(await tempDir(t, 'mba-port-b-'));
  t.after(async () => { await a.shutdown(); await b.shutdown(); });
  assert.notEqual(a.cookieName, b.cookieName);
  const signA = await login(a);
  const signB = await login(b);
  // A browser sends every 127.0.0.1 cookie to every port: both cookies arrive at both servers.
  const jar = `${signA.cookie}; ${signB.cookie}`;
  const check = (app, csrf) => fetch(app.origin + '/api/session', { headers: { Cookie: jar, 'X-CSRF-Token': csrf } });
  assert.equal((await check(a, signA.csrf)).status, 200);
  assert.equal((await check(b, signB.csrf)).status, 200);
  // Each server reads only its own cookie, and the other server's cookie is useless without that server's token.
  assert.equal((await fetch(a.origin + '/api/runs', { headers: { Cookie: signB.cookie.replace(b.cookieName, a.cookieName), 'X-CSRF-Token': signB.csrf } })).status, 401);
  assert.equal((await fetch(b.origin + '/api/runs', { headers: { Cookie: signB.cookie } })).status, 403);
});
