import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { reviewAb } from '../scripts/review-ab.mjs';
import { byCallType, callRows, diffShare, loadRuns, renderReport, renderReplay, replayPrompts, revisionShares } from '../scripts/usage-report.mjs';

const body = n => Array.from({ length: n }, (_, i) => `## S${i}\nbody ${i} text`).join('\n');
const plan1 = `# P\n${body(60)}`;
const plan2 = plan1.replace('body 7 ', 'BODY 7 ');
const tel = (input, cached, extra = {}) => ({ model: 'm', durationMs: 4000, usage: { inputTokens: input, cacheReadTokens: cached, outputTokens: 400, estimatedCostUsd: 0.5 }, ...extra });
const art = (text, source) => ({ text, hash: text.length + source, source });
const review = (slot, round, planText) => ({ slotId: slot, label: `R${slot}`, provider: 'codex', model: 'gpt-x', state: 'completed', artifact: art(`# Review ${round}`, 'codex'), telemetry: tel(1000, 800) });
const run = {
  id: 'abcdef12-0000-4000-8000-000000000000', mode: 'consensus', prompt: 'task', context: '', toolRestrictions: false, limits: { planTargetKiB: 48 },
  project: { root: '/repo', accessMode: 'live-readonly' },
  consensus: {
    maxRounds: 3, author: { provider: 'claude' },
    initialDraft: { provider: 'claude', model: 'o', state: 'completed', artifact: art(plan1, 'claude'), telemetry: tel(5000, 4000) },
    plans: [{ version: 1, text: plan1, hash: 'h1' }, { version: 2, text: plan2, hash: 'h2' }],
    rounds: [
      { round: 1, planVersion: 1, reviews: [review('r0', 1)], revision: { targetVersion: 2, provider: 'claude', model: 'o', state: 'completed', artifact: art(plan2, 'claude'), resolutionNotes: 'notes', telemetry: tel(3000, 2000) } },
      { round: 2, planVersion: 2, reviews: [review('r0', 2)] },
    ],
  },
};

test('usage report: per-call rows, call types, visible output share and revision diff share', () => {
  const rows = callRows(run);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].usage.cachedTokens, 4000);
  const types = byCallType(rows);
  assert.equal(types.find(t => t.type === 'codex review, round 1').calls, 1);
  assert.equal(types.find(t => t.type === 'codex review, round 2+').calls, 1);
  assert.ok(types.find(t => t.type === 'claude draft').visibleShare > 0);
  assert.ok(diffShare(plan1, plan2) < 0.1);
  assert.ok(diffShare('a\nb\nc', 'x\ny\nz') >= 1);
  assert.equal(revisionShares(run).length, 1);
  assert.match(renderReport([run]), /abcdef12: 4 calls, cost \$2\.00 from 4 of 4 calls/);
});

test('replay rebuilds every prompt by part and simulates the package only when asked', () => {
  const faithful = replayPrompts(run);
  assert.ok(faithful.every(row => row.planMode !== 'package'));
  const sim = replayPrompts(run, { assumeRestricted: true });
  const round2 = sim.find(row => row.label.startsWith('round 2 review'));
  assert.equal(round2.planMode, 'package');
  assert.ok(round2.bytes < faithful.find(row => row.label.startsWith('round 2 review')).bytes);
  assert.equal(Object.values(round2.parts).reduce((a, b) => a + b, 0), round2.bytes);
  assert.match(renderReplay(run, { assumeRestricted: true }), /SIMULATION/);
});

test('loadRuns opens the database read-only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'runs.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE runs (id TEXT PRIMARY KEY, created TEXT NOT NULL, data TEXT NOT NULL)');
  db.prepare('INSERT INTO runs VALUES (?, ?, ?)').run(run.id, '2026', JSON.stringify(run));
  db.close();
  assert.equal(loadRuns(file, { ids: ['abcdef12'] }).length, 1);
  assert.equal(loadRuns(file, { ids: ['zzz'] }).length, 0);
});

test('review-ab: two calls per returning reviewer, restrictions on, package arm uses the context folder, nothing written to the run', async () => {
  const seen = [];
  const adapter = async (provider, options) => {
    seen.push(options);
    const pkg = options.prompt.includes('change package');
    return { state: 'completed', text: '# r', telemetry: { v: 2, usage: { inputTokens: pkg ? 100 : 400, cacheReadTokens: 0 }, toolCalls: 2 } };
  };
  const before = JSON.stringify(run);
  const out = await reviewAb(run, 2, { adapter });
  assert.deepEqual(out.results.map(r => r.planMode), ['inline', 'package']);
  assert.ok(seen.every(o => o.liveReadOnly === true && o.unrestricted === false));
  assert.equal(seen[0].extraWorkspaces.length, 0);
  assert.equal(seen[1].extraWorkspaces.length, 1);
  assert.equal(out.reduction, 0.75);
  assert.ok(out.allPackage);
  assert.equal(JSON.stringify(run), before);
  await assert.rejects(reviewAb(run, 1, { adapter }), /2 or higher/);
});
