// "Set up git here" (init-repo) and the auto-deliver start-form option. Throwaway repos only; no provider calls.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGit } from '../src/gitrepo.js';
import { jailAvailable } from '../src/jail.js';
import { git, hasGit, repoFingerprint, tempDir, write } from './helpers/git-fixture.mjs';
import { makeHarness, planRunFixture, settledReview, workspace } from './helpers/impl-harness.mjs';

const skip = !hasGit();
const fix = run => writeFileSync(join(workspace(run), 'lib/a.js'), 'module.exports = 2;\n');

/** A harness whose plan run points at `root` (replaces the default source repo as the primary folder). */
function harnessAt(root) {
  const h = makeHarness();
  return { ...h, planId: planRunFixture(h.runner, { root }) };
}

test('init-repo: a folder without git gets git init -b main and one initial commit (.gitignore respected); preflight then passes', { skip }, async () => {
  const dir = tempDir('mba-init-');
  write(dir, 'lib/a.js', 'module.exports = 1;\n');
  write(dir, '.gitignore', 'secret.txt\n');
  write(dir, 'secret.txt', 'x\n');
  const h = harnessAt(dir);
  const before = await h.runner.impl.preflight(h.planId, { folder: dir });
  assert.equal(before.refusals[0].id, 'not-git');
  const res = await h.runner.impl.initRepo(h.planId, dir);
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'not-git');
  assert.equal(res.initialized, true);
  assert.equal(git(dir, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/main');
  assert.deepEqual(git(dir, 'ls-files').trim().split('\n').sort(), ['.gitignore', 'lib/a.js']);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD').trim(), '1');
  assert.equal(git(dir, 'log', '-1', '--format=%an <%ae>').trim(), `${res.identity.name} <${res.identity.email}>`);
  assert.ok(!existsSync(join(dir, '.git', 'hooks', 'pre-commit.sample')), 'no template hooks copied');
  const after = await h.runner.impl.preflight(h.planId, { folder: dir });
  assert.deepEqual(after.refusals, []);
  assert.equal(after.target.dirty, 0);
  await assert.rejects(h.runner.impl.initRepo(h.planId, dir), e => e.status === 409, 'a repo with commits is not set up again');
});

test('init-repo: a repository with no commits gets one initial commit; the repo identity is used, hooks never run', { skip }, async () => {
  const dir = tempDir('mba-init-');
  git(dir, 'init', '-q', '-b', 'trunk');
  git(dir, 'config', 'user.name', 'Repo Owner');
  git(dir, 'config', 'user.email', 'owner@example.com');
  chmodSync(write(dir, '.git/hooks/pre-commit', '#!/bin/sh\ntouch hook-ran\nexit 1\n'), 0o755);
  write(dir, 'README.md', '# hi\n');
  const h = harnessAt(dir);
  assert.equal((await h.runner.impl.preflight(h.planId, { folder: dir })).refusals[0].id, 'no-commits');
  const res = await h.runner.impl.initRepo(h.planId, dir);
  assert.equal(res.kind, 'no-commits');
  assert.equal(res.initialized, false);
  assert.equal(res.identity.fallback, false);
  assert.equal(git(dir, 'log', '-1', '--format=%an <%ae>').trim(), 'Repo Owner <owner@example.com>');
  assert.equal(git(dir, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/trunk');
  assert.ok(!existsSync(join(dir, 'hook-ran')));
  assert.deepEqual((await h.runner.impl.preflight(h.planId, { folder: dir })).refusals, []);
});

test('init-repo refusals: home dir and /, a path that is not the plan folder, too many files, a file over 50 MB; nothing is written', { skip }, async () => {
  const g = createGit();
  for (const folder of [homedir(), '/']) {
    const res = await g.initRepo(folder, { kind: 'not-git' });
    assert.equal(res.ok, false);
    assert.equal(res.refusal.id, 'protected-folder');
  }
  const dir = tempDir('mba-init-');
  const other = tempDir('mba-init-other-');
  const h = harnessAt(dir);
  await assert.rejects(h.runner.impl.initRepo(h.planId, other), /primary project folder/);
  await assert.rejects(h.runner.impl.initRepo(h.planId, 'relative/path'), /primary project folder/);
  assert.ok(!existsSync(join(other, '.git')));
  for (let i = 0; i <= 5000; i++) writeFileSync(join(dir, `f${i}.txt`), '');
  await assert.rejects(h.runner.impl.initRepo(h.planId, dir), /more than 5000/);
  assert.ok(!existsSync(join(dir, '.git')), 'refused before git init');
  const big = tempDir('mba-init-big-');
  writeFileSync(join(big, 'huge.bin'), '');
  truncateSync(join(big, 'huge.bin'), 51 * 1024 * 1024);
  const res = await g.initRepo(big, { kind: 'not-git' });
  assert.equal(res.refusal.id, 'file-too-large');
  assert.ok(!existsSync(join(big, '.git')));
});

test('init-repo route: refused while implementation is off; CSRF required; only the plan folder; then sets up git', { skip }, async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { startServer } = await import('../src/server.js');
  const { createSecretStore } = await import('../src/secrets.js');
  const saved = {};
  for (const name of ['CLAUDE', 'CODEX', 'AGY']) {
    saved[name] = process.env[`COMMAND_CENTER_${name}_PATH`];
    process.env[`COMMAND_CENTER_${name}_PATH`] = `/nonexistent/${name.toLowerCase()}`;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[`COMMAND_CENTER_${name}_PATH`];
      else process.env[`COMMAND_CENTER_${name}_PATH`] = value;
    }
  });
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-init-srv-'));
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }), adapter: async () => ({ state: 'completed', text: settledReview() }) });
  t.after(async () => { await app.shutdown(); await rm(dataDir, { recursive: true, force: true }); });
  const login = await fetch(app.origin + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.origin }, body: JSON.stringify({ ticket: app.launchTicket }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const call = (method, path, body, token = csrf) => fetch(app.origin + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: app.origin, Cookie: cookie, 'X-CSRF-Token': token }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const dir = tempDir('mba-init-');
  write(dir, 'a.txt', 'a\n');
  const planRunId = planRunFixture(app.runner, { root: dir });
  const off = await call('POST', '/api/implement/init-repo', { planRunId, folder: dir });
  assert.equal(off.status, 400);
  assert.match((await off.json()).error, /turned off/);
  const settings = (await (await call('GET', '/api/settings')).json()).settings;
  settings.implementation = { ...settings.implementation, enabled: true, root: tempDir('mba-init-implroot-') };
  assert.equal((await call('PUT', '/api/settings', settings)).status, 200);
  assert.equal((await call('POST', '/api/implement/init-repo', { planRunId, folder: dir }, 'bad')).status, 403);
  assert.equal((await call('POST', '/api/implement/init-repo', { planRunId, folder: tempDir('mba-init-x-') })).status, 400);
  assert.ok(!existsSync(join(dir, '.git')));
  const ok = await call('POST', '/api/implement/init-repo', { planRunId, folder: dir });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).files, 1);
  assert.equal(git(dir, 'ls-files').trim(), 'a.txt');
});

/** Manual implementer + manual reviewer, driven to the point where the review is pasted. */
async function settle(h, input = {}) {
  git(h.source, 'config', 'user.name', 'Tester');
  git(h.source, 'config', 'user.email', 't@example.com');
  const { run } = await h.start(input);
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  assert.equal(r.implement.config.autoDeliver, input.autoDeliver ?? 'none');
  fix(r);
  await h.runner.impl.snapshot(run.id);
  await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, settledReview());
  return run.id;
}

test('auto-deliver merge: on reaching awaiting-approval with complete evidence and nothing to acknowledge, the squash merge lands', { skip: skip || !jailAvailable() }, async () => {
  const h = makeHarness({ jail: true });
  const id = await settle(h, { autoDeliver: 'merge', policy: { checks: [{ name: 'check', command: 'node check.js', mode: 'jail', retries: 0 }] } });
  const r = await h.waitFor(id, ['completed', 'awaiting-approval', 'held']);
  assert.equal(r.state, 'completed', JSON.stringify(r.implement.autoDelivery));
  assert.equal(r.implement.outcome, 'merged');
  assert.equal(r.implement.approval.style, 'squash');
  assert.equal(r.implement.approval.auto, true);
  assert.equal(r.implement.autoDelivery.status, 'delivered');
  assert.equal(readFileSync(join(h.source, 'lib/a.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(git(h.source, 'rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length, 2, 'squash commit');
  assert.match(r.implement.report, /When the run settles: merge automatically \(squash\)/);
  assert.match(r.implement.report, /Delivered automatically: merge/);
});

test('auto-deliver is skipped when an acknowledgement is required: the run stays awaiting approval with a note', { skip }, async () => {
  const h = makeHarness();
  const id = await settle(h, { autoDeliver: 'merge' }); // unjailed check → `unjailed-check` must be acknowledged
  const before = repoFingerprint(h.source);
  const r = await h.waitFor(id, ['awaiting-approval', 'completed']);
  assert.equal(r.state, 'awaiting-approval');
  assert.equal(r.implement.autoDelivery.status, 'skipped');
  assert.deepEqual(r.implement.autoDelivery.acknowledge, ['unjailed-check']);
  assert.match(r.implement.report, /Auto-deliver skipped: .*unjailed-check/);
  assert.deepEqual(repoFingerprint(h.source), before);
  // Apply mode obeys the same acknowledgement rule.
  const h2 = makeHarness();
  const id2 = await settle(h2, { autoDeliver: 'apply' });
  const r2 = await h2.waitFor(id2, ['awaiting-approval', 'completed']);
  assert.equal(r2.state, 'awaiting-approval');
  assert.equal(r2.implement.autoDelivery.status, 'skipped');
  assert.equal(readFileSync(join(h2.source, 'lib/a.js'), 'utf8'), 'module.exports = 1;\n');
});

test('auto-deliver never runs from unsettled', { skip }, async () => {
  const h = makeHarness();
  git(h.source, 'config', 'user.name', 'Tester');
  git(h.source, 'config', 'user.email', 't@example.com');
  const { run } = await h.start({ autoDeliver: 'apply', maxRounds: 1 });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  fix(r);
  await h.runner.impl.snapshot(run.id);
  await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, `# Code Review — Round 1 (R)\nVERDICT: NEEDS_REVISION\nBLOCKING_FINDINGS: 1\nSUMMARY: One bug.\n\n## Blocking Findings\n- [High] lib/a.js:1 wrong value; breaks callers; return 3.\n`);
  r = await h.waitFor(run.id, ['unsettled', 'completed']);
  assert.equal(r.state, 'unsettled');
  assert.equal(r.implement.autoDelivery, undefined);
  assert.equal(r.implement.outcome, 'unsettled');
  assert.equal(readFileSync(join(h.source, 'lib/a.js'), 'utf8'), 'module.exports = 1;\n');
});
