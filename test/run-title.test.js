import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSecretStore } from '../src/secrets.js';
import { deriveRunTitle, validateRename } from '../src/run-title.js';
import { startServer } from '../src/server.js';
import { fixtures } from './fixtures/flow-runs.mjs';

const words = text => text.split(/\s+/).length;

test('deriveRunTitle shortens real task prompts without a model call', () => {
  const cases = [
    ['You are the lead UI/UX designer for the MultiBrand Agents (MBA) web app (localhost command center that runs Claude, Codex and Antigravity). Do an initial UI/visual design review of the app and write a plan that combines Phase 3 of the flow work with a broader UI improvement pass.', 'MBA UI/visual design review + Phase 3 plan'],
    ['Study the current multi-brand-agents codebase (a localhost command center that runs Claude). Write an implementation plan for the next iteration.', 'Next-iteration plan for multi-brand-agents'],
    ['Plan a redesign of the MultiBrand Agents (MBA) web UI into an n8n-style node flow', 'MBA web UI redesign plan'],
    ['Please can you review the login flow and fix the bugs', 'Review the login flow'],
  ];
  for (const [prompt, expected] of cases) {
    const title = deriveRunTitle({ prompt });
    assert.equal(title, expected);
    assert.ok(title.length <= 60 && words(title) <= 8, title);
    assert.ok(!/^consensus:/i.test(title) && !/you are/i.test(title));
  }
});

test('deriveRunTitle uses the first heading of an existing plan and always returns something', () => {
  assert.equal(deriveRunTitle({ prompt: 'ignored', sourceText: 'intro\n\n# Flow Phase 3 Plan\nbody', sourceName: 'p.md' }), 'Flow Phase 3 Plan');
  assert.equal(deriveRunTitle({ sourceText: 'no heading', sourceName: 'notes.md' }), 'notes');
  assert.equal(deriveRunTitle({ prompt: '' }), 'Untitled run');
  const long = deriveRunTitle({ prompt: 'word '.repeat(80) });
  assert.ok(long.length <= 60 && words(long) <= 8);
});

test('validateRename trims, strips control characters and enforces 1-120 characters', () => {
  assert.equal(validateRename('  Hello\u0000  world \n'), 'Hello world');
  assert.throws(() => validateRename('   '), /empty/);
  assert.throws(() => validateRename(5), /text/);
  assert.throws(() => validateRename('x'.repeat(121)), /120/);
  assert.equal(validateRename('x'.repeat(120)).length, 120);
});

test('PATCH /api/runs/:id renames a run, checks origin and CSRF, and survives later saves of the old object', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-rename-'));
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }) });
  t.after(async () => { await app.shutdown(); await rm(dataDir, { recursive: true, force: true }); });
  const login = await fetch(app.origin + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.origin }, body: JSON.stringify({ ticket: app.launchTicket }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const run = { ...structuredClone(fixtures['consensus-settled-r1']), id: '44444444-4444-4444-8444-444444444444', title: 'Consensus: old long title' };
  app.runner.save(run);
  const patch = (body, { origin = app.origin, token = csrf } = {}) => fetch(`${app.origin}/api/runs/${run.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(origin ? { Origin: origin } : {}), ...(token ? { 'X-CSRF-Token': token } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal((await patch({ title: 'x' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await patch({ title: 'x' }, { token: 'bad' })).status, 403);
  assert.equal((await patch({ title: '   ' })).status, 400);
  assert.equal((await patch({ title: 'y'.repeat(121) })).status, 400);
  const events = [];
  app.runner.on('update', id => events.push(id));
  const ok = await patch({ title: '  Short title  ' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).title, 'Short title');
  assert.deepEqual(events, [run.id]);
  assert.equal(app.runner.list().find(entry => entry.id === run.id).title, 'Short title');
  app.runner.save(run); // a pipeline still holding the old object
  assert.equal(app.runner.get(run.id).title, 'Short title');
});

test('GET /api/runs/:id answers 404 for a deleted or unknown run (the page then reconciles history)', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-404-'));
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }) });
  t.after(async () => { await app.shutdown(); await rm(dataDir, { recursive: true, force: true }); });
  const login = await fetch(app.origin + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.origin }, body: JSON.stringify({ ticket: app.launchTicket }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const missing = await fetch(`${app.origin}/api/runs/00000000-0000-4000-8000-000000000000`, { headers: { Cookie: cookie, 'X-CSRF-Token': csrf } });
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).error, /not found/);
});
