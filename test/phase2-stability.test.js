import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasGit } from './helpers/git-fixture.mjs';
import { makeHarness, settledReview } from './helpers/impl-harness.mjs';
import { startServer } from '../src/server.js';
import { Runner } from '../src/runner.js';
import { runCommand } from '../src/checks.js';
import { JAIL_REV } from '../src/jail.js';

const skipGit = !hasGit();

test('A4: server shutdown with open SSE client and active run completes cleanly without ERR_STREAM_WRITE_AFTER_END', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mba-sse-shut-')));
  let releaseAdapter;
  const adapterStarted = new Promise(r => { releaseAdapter = r; });
  const app = await startServer({
    dataDir: dir,
    port: 0,
    adapter: (_provider, { signal }) => new Promise(resolve => {
      releaseAdapter();
      signal.addEventListener('abort', () => resolve({ state: 'cancelled' }), { once: true });
    }),
  });
  try {
    // Sign in
    const loginRes = await fetch(app.origin + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.origin },
      body: JSON.stringify({ ticket: app.launchTicket }),
    });
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];
    const { csrf } = await loginRes.json();

    // Open SSE stream
    const sseAbort = new AbortController();
    const { token: streamToken } = await (await fetch(app.origin + '/api/events/token', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: app.origin, cookie, 'x-csrf-token': csrf }, body: '{}',
    })).json();
    const sseRes = await fetch(app.origin + '/api/events?token=' + streamToken, {
      headers: { cookie },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    await reader.read(); // initial retry/data frame

    // Start an active run
    const runRes = await fetch(app.origin + '/api/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.origin, cookie, 'x-csrf-token': csrf },
      body: JSON.stringify({ mode: 'workflow', prompt: 'Hello world', steps: [{ provider: 'claude' }, { provider: 'claude' }, { provider: 'claude' }] }),
    });
    assert.equal(runRes.status, 201);
    await adapterStarted;

    // Shutdown while SSE stream is open and run is active — must not throw ERR_STREAM_WRITE_AFTER_END
    await app.shutdown();
    sseAbort.abort();
  } finally {
    await app.shutdown().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A4: checks.runCommand survives early child exit without unhandled EPIPE', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mba-epipe-')));
  try {
    // Force identify() to wait briefly while a non-zero exit happens or stdin closes early
    const res = await runCommand({
      argv: ['/usr/bin/true'],
      cwd: dir,
      env: process.env,
      identify: async () => {
        await new Promise(r => setTimeout(r, 30));
        return null;
      },
      onStart: async () => {},
    });
    assert.equal(res.exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A5: Runner.save strips derived/ephemeral fields and Runner.stop aborts queued active runs', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mba-runner-save-')));
  const runner = new Runner(join(dir, 'runs.sqlite'), async () => ({ state: 'completed', text: '# ok' }));
  try {
    const run = {
      id: 'run-ephemeral-1',
      mode: 'workflow',
      state: 'queued',
      title: 'Test',
      createdAt: new Date().toISOString(),
      steps: [{ role: 'Plan', provider: 'claude', state: 'pending' }],
      index: 0,
      live: { s0: { liveText: 'huge buffer' } },
      pendingApprovals: [{ id: 'a1', tool: 'Bash' }],
      translations: 3,
      usageSummary: { totalTokens: 99 },
    };
    runner.save(run);
    const raw = JSON.parse(runner.db.prepare('SELECT data FROM runs WHERE id = ?').get(run.id).data);
    assert.equal('live' in raw, false, 'live must not be persisted');
    assert.equal('pendingApprovals' in raw, false, 'pendingApprovals must not be persisted');
    assert.equal('translations' in raw, false, 'translations must not be persisted');
    assert.equal('usageSummary' in raw, false, 'usageSummary must not be persisted');

    // Runner.stop aborts active controller even while run.state === 'queued'
    const controller = new AbortController();
    runner.active = { id: run.id, controller };
    await runner.stop(run.id);
    assert.equal(controller.signal.aborted, true, 'queued active run must be aborted by stop()');
    runner.active = undefined;
  } finally {
    runner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A5: ImplementController validates confined budget, reviewer bounds/model, mutex on import, and locked held reconcile', { skip: skipGit }, async () => {
  const canaries = [{ cli: 'claude', version: '2.0', profile: 'write', write: true, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'x' }];
  const h = makeHarness({
    jail: true,
    cliVersion: async () => '2.0',
    settings: { canaries },
    author: { provider: 'claude', label: 'Claude' },
  });

  // Confined implementer paired with manual reviewer MUST require a budget
  await assert.rejects(
    h.start({ implementer: 'confined', reviewers: [{ provider: 'manual' }], maxModelCalls: 0 }),
    /budget/i,
  );
  // Invalid reviewer model rejected
  await assert.rejects(
    h.start({ reviewers: [{ provider: 'api:fake', model: '--bad model!' }], maxModelCalls: 3 }),
    /Invalid reviewer model/,
  );

  // Start a valid manual run and test import mutex conflict (409) + valid import
  const { run } = await h.start({ reviewers: [{ provider: 'manual' }] });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(r.implement.repo.work, 'lib/a.js'), 'module.exports = 2;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['waiting']);

  // While mutex is held, import() must throw 409 conflict
  h.runner.impl.mutex.add(run.id);
  assert.throws(() => h.runner.import(run.id, settledReview()), err => err.status === 409);
  h.runner.impl.mutex.delete(run.id);

  // Valid import succeeds
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['awaiting-approval']);

  // Locked held run gets reconciled and preserves surviving gate build/attempt dirs until exit
  const buildDir = join(r.implement.repo.dir, 'gate', 'build', 'active-nonce');
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(join(buildDir, 'marker.txt'), 'alive');
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  try {
    r.state = 'held';
    r.implement.prepare = {
      ...(r.implement.prepare ?? {}),
      setupBuilding: {
        steps: [{
          name: 'install',
          state: 'running',
          lock: true,
          process: { pid: sleeper.pid, identity: { pid: sleeper.pid, pgid: sleeper.pid, lstart: 'bogus' } },
        }],
      },
    };
    h.runner.save(r);
    await h.runner.impl.reconcile(h.runner.get(run.id));
    const afterLive = h.runner.get(run.id);
    assert.equal(afterLive.state, 'held', 'held state is preserved during lock recheck');
    if (process.platform === 'darwin') {
      assert.equal(existsSync(buildDir), true, 'locked setup build dir is not deleted while process is live');
    }
    try { process.kill(-sleeper.pid, 'SIGKILL'); } catch {}
    await new Promise(resolve => sleeper.once('close', resolve));
    // Once process is gone, reconcile clears lock and removes leftover buildDir
    await h.runner.impl.reconcile(h.runner.get(run.id));
    const afterDead = h.runner.get(run.id);
    assert.equal(afterDead.implement.prepare.setupBuilding.steps[0].lock, false);
    assert.equal(existsSync(buildDir), false, 'leftover dir cleaned up after confirmed exit');
  } finally {
    try { process.kill(-sleeper.pid, 'SIGKILL'); } catch {}
  }
});
