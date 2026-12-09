// Git graph data (src/git-graph.js) and routes: read-only history of a run's folders, implement-run lanes, delivery.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGit, parseGraphLog } from '../src/gitrepo.js';
import { runFolders, runGraph, folderGraph } from '../src/git-graph.js';
import { git, hasGit, makeRepo, repoFingerprint, tempDir } from './helpers/git-fixture.mjs';
import { makeHarness, planRunFixture, settledReview, workspace } from './helpers/impl-harness.mjs';

const skip = !hasGit();

test('parseGraphLog: records split by RS/US; malformed records dropped', () => {
  const sha = 'a'.repeat(40);
  const parsed = parseGraphLog(`${sha}\x1f${'b'.repeat(40)} ${'c'.repeat(40)}\x1fAnn\x1f1700000000\x1fMerge it\x1fHEAD -> main, tag: v1\x1e\nnot-a-sha\x1f\x1f\x1f\x1f\x1f\x1e`);
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].parents.length, 2);
  assert.deepEqual(parsed[0].refs, ['HEAD -> main', 'tag: v1']);
  assert.equal(parsed[0].time, 1700000000);
});

test('run graph for any run: all local branches + HEAD of the study folder, read-only; non-git folders listed but empty', { skip }, async () => {
  const source = makeRepo();
  git(source, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(source, 'f.txt'), 'f\n');
  git(source, 'add', 'f.txt');
  git(source, 'commit', '-qm', 'feature work');
  git(source, 'checkout', '-q', 'main');
  const plain = tempDir('mba-gg-plain-');
  const before = repoFingerprint(source);
  const g = createGit();
  const run = { id: 'x', mode: 'consensus', project: { root: plain }, projects: [{ root: plain }, { root: source }] };
  assert.deepEqual(runFolders(run), [plain, source]);
  const res = await runGraph(g, run, -1);
  assert.equal(res.index, 1, 'defaults to the first git folder');
  assert.deepEqual(res.folders.map(f => f.git), [false, true]);
  assert.deepEqual(res.commits.map(c => c.subject).sort(), ['feature work', 'initial']);
  assert.ok(res.commits.some(c => c.refs.includes('feature')));
  assert.equal(res.annotations, null);
  const none = await runGraph(g, run, 0);
  assert.equal(none.folder.git, false);
  assert.deepEqual(none.commits, []);
  assert.deepEqual(repoFingerprint(source), before, 'nothing was written');
  const form = await folderGraph(g, source);
  assert.equal(form.folder.git, true);
  assert.equal(form.commits.length, 2);
  assert.equal((await folderGraph(g, plain)).folder.git, false);
  const empty = tempDir('mba-gg-empty-');
  git(empty, 'init', '-q');
  assert.deepEqual((await folderGraph(g, empty)).commits, [], 'a repo without commits has no history');
});

test('implement run graph: private branch passes annotated (gate, verdict), base marked; after a squash merge the passes are synthetic and the landing is labelled', { skip }, async () => {
  const h = makeHarness();
  git(h.source, 'config', 'user.name', 'Tester');
  git(h.source, 'config', 'user.email', 't@example.com');
  const { run } = await h.start();
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 2;\n');
  await h.runner.impl.snapshot(run.id);
  await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['awaiting-approval']);
  const g = h.runner.impl.d.git;
  const before = repoFingerprint(h.source);
  const pass = r.implement.rounds[0].passes.find(p => p.sha);
  let res = await runGraph(g, r, -1);
  assert.equal(res.annotations.base, r.implement.target.baseSha);
  assert.equal(res.annotations.nodes[pass.sha].gate, 'passed');
  assert.equal(res.annotations.nodes[pass.sha].verdicts[0].verdict, 'SETTLED');
  const node = res.commits.find(c => c.sha === pass.sha);
  assert.ok(node && node.run && !node.synthetic, 'the pass commit comes from the private repo');
  assert.ok(res.commits.some(c => c.sha === r.implement.target.baseSha));
  assert.deepEqual(repoFingerprint(h.source), before, 'read-only');
  const preview = await h.runner.impl.deliveryPreview(r.id);
  r = await h.runner.impl.deliver(r.id, { action: 'merge', expect: preview.expect, style: 'squash', acknowledge: preview.merge.acknowledge });
  assert.equal(r.implement.repo.state, 'removed');
  res = await runGraph(g, r, -1);
  const head = git(h.source, 'rev-parse', 'HEAD').trim();
  assert.deepEqual(res.annotations.delivery, { outcome: 'merged', sha: head, style: 'squash', targetRef: 'refs/heads/main' });
  const synthetic = res.commits.find(c => c.sha === pass.sha);
  assert.ok(synthetic.synthetic, 'workspace removed: the pass is drawn from the run record');
  assert.deepEqual(synthetic.parents, [r.implement.rounds[0].diff.base]);
});

test('routes: GET /api/runs/:id/git-graph (folder index only) and POST /api/git-graph (absolute path) under the usual auth', { skip }, async t => {
  const saved = {};
  for (const name of ['CLAUDE', 'CODEX', 'AGY']) {
    saved[name] = process.env[`COMMAND_CENTER_${name}_PATH`];
    process.env[`COMMAND_CENTER_${name}_PATH`] = `/nonexistent/${name.toLowerCase()}`;
  }
  const { startServer } = await import('../src/server.js');
  const { createSecretStore } = await import('../src/secrets.js');
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-gg-srv-'));
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }), adapter: async () => ({ state: 'completed', text: settledReview() }) });
  t.after(async () => {
    await app.shutdown();
    await rm(dataDir, { recursive: true, force: true });
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[`COMMAND_CENTER_${name}_PATH`];
      else process.env[`COMMAND_CENTER_${name}_PATH`] = value;
    }
  });
  const login = await fetch(app.origin + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.origin }, body: JSON.stringify({ ticket: app.launchTicket }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const call = (method, path, body, { auth = true } = {}) => fetch(app.origin + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: app.origin, ...(auth ? { Cookie: cookie, 'X-CSRF-Token': csrf } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const source = makeRepo();
  const planId = planRunFixture(app.runner, { root: source });
  assert.equal((await call('GET', `/api/runs/${planId}/git-graph`, undefined, { auth: false })).status, 401);
  const res = await (await call('GET', `/api/runs/${planId}/git-graph`)).json();
  assert.equal(res.folder.git, true);
  assert.equal(res.commits[0].subject, 'initial');
  const out = await (await call('GET', `/api/runs/${planId}/git-graph?folder=7`)).json();
  assert.equal(out.folder.root, source, 'an index outside the run falls back to its own folder');
  assert.equal((await call('POST', '/api/git-graph', { folder: 'relative/dir' })).status, 400);
  assert.equal((await call('POST', '/api/git-graph', { folder: source }, { auth: false })).status, 401);
  const form = await (await call('POST', '/api/git-graph', { folder: source })).json();
  assert.equal(form.commits.length, 1);
});
