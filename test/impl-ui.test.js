import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildFlowGraph, decisionSummary, detailsSig } from '../public/flow-model.js';
import { collapsedRanges, layoutGraph, NODE_H, NODE_H_MY } from '../public/flow-layout.js';
import { decisionKeys, estimateImplement, holdKeys, implementBadge, implementDecisionIds, parseUnifiedDiff, warningKeys } from '../public/impl-model.js';
import { en, my } from '../public/i18n.js';
import { collectUnresolved } from '../public/unresolved.js';
import { holdCatalogue } from '../src/implement.js';
import { implLimitSpecs } from '../src/settings.js';

const review = (slotId, extra = {}) => ({ slotId, provider: 'api:x', label: `R ${slotId}`, state: 'completed', verdict: 'SETTLED', settled: true, blockingCount: 0, ...extra });
function implRun(state, { rounds = 1, hold, gateState = 'passed', reviewState = 'completed', settled = true, outcome } = {}) {
  const roundList = Array.from({ length: rounds }, (_, i) => ({
    round: i + 1, kind: 'normal', state: 'reviewed',
    passes: [{ id: `p${i + 1}-1`, kind: i === 0 ? 'implement' : 'fix-review', manual: true, state: 'completed', sha: `c${i}`, tree: `t${i}` }],
    gates: [{ id: `g${i + 1}`, sha: `c${i}`, tree: `t${i}`, policyRev: 1, state: gateState, results: [{ name: 'test', state: gateState === 'passed' ? 'passed' : 'failed', required: true, attempts: [{ n: 1, exitCode: gateState === 'passed' ? 0 : 1, log: { hash: 'a'.repeat(64) } }] }] }],
    batches: [{ id: `b${i + 1}`, kind: 'initial', sha: `c${i}`, gateId: `g${i + 1}`, state: 'completed', reviewerSet: ['r1', 'r2'], reviews: [review('r1', { state: reviewState, settled, verdict: settled ? 'SETTLED' : 'NEEDS_REVISION', blockingSection: settled ? 'None.' : '- [High] a.js:1 bug' }), review('r2')] }],
    diff: { patch: { hash: 'b'.repeat(64) }, exportPatch: { hash: 'c'.repeat(64) }, files: [], stats: {}, warnings: [] },
  }));
  return {
    id: 'run-1', mode: 'implement', state, title: 'Implement: x', planOf: 'plan-1', callsUsed: 2, maxModelCalls: 10,
    implement: {
      plan: { version: 2, text: '# Plan\n\n## 1. Change a.js\nDo it.\n', hash: 'h' }, stage: 'reviewing', outcome,
      implementer: { provider: 'manual' }, reviewers: [{ slotId: 'r1' }, { slotId: 'r2' }], config: { maxRounds: 5, maxGateFixes: 2 },
      policy: { rev: 1, checks: [{ name: 'test', required: true }] }, repo: { branch: 'mba/x-1', state: 'ready' }, prepare: { state: 'done' },
      counters: { round: rounds }, setups: [], rounds: roundList, hold,
    },
  };
}

test('buildImplement: ids, kinds, shared column for implement and test, edges, groups, badges', () => {
  const graph = buildFlowGraph(implRun('awaiting-approval'));
  assert.deepEqual(graph.nodes.map(n => n.id), ['task', 'plan', 'prepare', 'round-1-impl', 'round-1-gate', 'round-1-r1', 'round-1-r2', 'outcome']);
  assert.deepEqual(graph.nodes.map(n => n.kind), ['task', 'plan', 'prepare', 'implement', 'test', 'review', 'review', 'outcome']);
  const impl = graph.index.get('round-1-impl');
  const gate = graph.index.get('round-1-gate');
  assert.equal(impl.column, gate.column);
  assert.deepEqual([impl.lane, gate.lane], [0, 1]);
  assert.equal(graph.index.get('round-1-r1').column, impl.column + 1);
  assert.ok(graph.edges.some(e => e.id === 'round-1-impl->round-1-gate'));
  assert.ok(graph.edges.some(e => e.id === 'round-1-gate->round-1-r1'));
  assert.ok(graph.edges.some(e => e.id === 'round-1-r2->outcome'));
  assert.equal(graph.groups[0].id, 'round-1');
  assert.equal(graph.groups[0].labelKey, 'flow.group.implRound');
  assert.equal(gate.badge.key, 'impl.badge.passed');
  assert.equal(gate.state, 'completed', 'passed maps to completed');
  assert.equal(graph.index.get('outcome').variant, 'awaiting-approval');
  assert.deepEqual(decisionSummary(graph, implRun('awaiting-approval')).nodeId, 'outcome');
});

test('focus and decision summary for every stage and hold', () => {
  const awaiting = implRun('awaiting-changes');
  let g = buildFlowGraph(awaiting);
  assert.deepEqual(g.focus.nodeIds, ['round-1-impl']);
  assert.equal(decisionSummary(g, awaiting).kind, 'paused');
  for (const kind of Object.keys(holdCatalogue)) {
    const run = implRun('held', { hold: { kind, detail: {}, options: holdCatalogue[kind] } });
    g = buildFlowGraph(run);
    const summary = decisionSummary(g, run);
    assert.equal(summary.kind, 'paused', kind);
    assert.ok(g.index.has(summary.nodeId), `${kind} → ${summary.nodeId}`);
  }
  const checks = implRun('held', { hold: { kind: 'checks-failing', detail: {}, options: [] }, gateState: 'failed' });
  assert.equal(decisionSummary(buildFlowGraph(checks), checks).nodeId, 'round-1-gate');
  const waitingReview = implRun('waiting', { reviewState: 'waiting', settled: undefined });
  assert.deepEqual(implementDecisionIds(waitingReview), ['round-1-r1']);
  const unsettled = implRun('unsettled');
  assert.equal(decisionSummary(buildFlowGraph(unsettled), unsettled).kind, 'unsettled');
  const failed = implRun('failed');
  assert.equal(decisionSummary(buildFlowGraph(failed), failed).kind, 'run-failed');
  const kept = implRun('completed', { outcome: 'kept' });
  assert.equal(buildFlowGraph(kept).index.get('outcome').variant, 'kept');
  assert.equal(implementBadge(kept)[0], 'impl.badge.kept');
  assert.equal(implementBadge(awaiting)[0], 'impl.badge.yourTurn');
});

test('more than three rounds fold; layout: shared column, unit width equals a plan round, narrow layout does not overlap', () => {
  const run = implRun('awaiting-approval', { rounds: 5 });
  const graph = buildFlowGraph(run);
  const collapsed = collapsedRanges(graph);
  assert.ok(collapsed.size >= 1, 'middle rounds fold');
  const layout = layoutGraph(graph, { collapsed });
  assert.ok(layout.positions.has('group:2-3') || [...collapsed][0].startsWith('group:'));
  const wide = layoutGraph(buildFlowGraph(implRun('awaiting-approval')));
  const a = wide.positions.get('round-1-impl');
  const b = wide.positions.get('round-1-gate');
  assert.equal(a.x, b.x);
  assert.ok(b.y >= a.y + a.h, 'test sits below implement');
  assert.match(wide.edgePaths.get('round-1-impl->round-1-gate'), /^M [\d.]+ [\d.]+ L [\d.]+ [\d.]+$/);
  const consensus = {
    id: 'c', mode: 'consensus', state: 'completed', consensus: {
      stage: 'settled', outcome: 'settled', maxRounds: 3, plans: [{ version: 1, hash: 'h', text: '# p' }, { version: 2, hash: 'h2', text: '# p' }],
      reviewers: [], rounds: [{ round: 1, planVersion: 1, state: 'needs-revision', reviews: [review('r1'), review('r2')], revision: { state: 'completed', targetVersion: 2 } }],
    },
  };
  assert.equal(layoutGraph(buildFlowGraph(consensus)).unitWidth, wide.unitWidth, 'round unit width equals the plan-round width');
  for (const nodeH of [NODE_H, NODE_H_MY]) {
    const narrow = layoutGraph(buildFlowGraph(implRun('awaiting-approval')), { orientation: 'vertical', width: 400, nodeH });
    const p = narrow.positions.get('round-1-impl');
    const q = narrow.positions.get('round-1-gate');
    assert.ok(q.y >= p.y + p.h, `no overlap at nodeH ${nodeH}`);
    const r = narrow.positions.get('round-1-r1');
    assert.ok(r.y >= q.y + q.h, 'reviewers below the test node');
  }
});

test('detailsSig changes on gate result, setup state, batch, hold, blob hash and preflight; not on stream ticks', () => {
  const base = implRun('waiting');
  const graph = buildFlowGraph(base);
  const sig = run => JSON.stringify(detailsSig(graph, run, 'round-1-gate', 'en'));
  const s0 = sig(base);
  const variants = [
    r => { r.implement.rounds[0].gates[0].results[0].state = 'failed'; },
    r => { r.implement.setups.push({ key: 'k', state: 'building', steps: [] }); },
    r => { r.implement.rounds[0].batches.push({ id: 'b9', kind: 'regate', state: 'running', reviews: [] }); },
    r => { r.implement.hold = { kind: 'checks-failing', options: [] }; },
    r => { r.implement.rounds[0].diff.patch.hash = 'd'.repeat(64); },
    r => { r.implement.preflightKey = 'x'; },
    r => { r.implement.journal = { op: 'deliver' }; },
  ];
  for (const change of variants) {
    const run = structuredClone(base);
    change(run);
    assert.notEqual(sig(run), s0, change.toString());
  }
  const live = structuredClone(base);
  live.live = { 'b1-r1': { liveText: 'tick', events: 9 } };
  assert.equal(sig(live), s0);
});

test('diff parser: adds, deletes, renames, binary, mode changes, no-newline markers, HTML-like content', () => {
  const text = [
    'diff --git a/src/new.js b/src/new.js', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/src/new.js', '@@ -0,0 +1,2 @@', '+<script>alert(1)</script>', '+line2',
    'diff --git a/old.txt b/old.txt', 'deleted file mode 100644', '--- a/old.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-gone', '\\ No newline at end of file',
    'diff --git a/a.md b/b.md', 'similarity index 90%', 'rename from a.md', 'rename to b.md', '@@ -1,2 +1,2 @@', ' same', '-x', '+y',
    'diff --git a/img.png b/img.png', 'new file mode 100644', 'Binary files /dev/null and b/img.png differ',
    'diff --git a/run.sh b/run.sh', 'old mode 100644', 'new mode 100755',
    '',
  ].join('\n');
  const files = parseUnifiedDiff(text);
  assert.deepEqual(files.map(f => [f.status, f.path]), [['A', 'src/new.js'], ['D', 'old.txt'], ['R', 'b.md'], ['A', 'img.png'], ['M', 'run.sh']]);
  assert.equal(files[0].hunks[0].lines[0].text, '<script>alert(1)</script>');
  assert.equal(files[0].added, 2);
  assert.equal(files[1].hunks[0].lines.at(-1).type, 'meta');
  assert.equal(files[2].oldPath, 'a.md');
  assert.deepEqual(files[2].hunks[0].lines.map(l => [l.type, l.oldNo, l.newNo]), [['ctx', 1, 1], ['del', 2, null], ['add', null, 2]]);
  assert.equal(files[3].binary, true);
  assert.deepEqual([files[4].oldMode, files[4].newMode], ['100644', '100755']);
});

test('collectUnresolved returns the outstanding findings of the latest batch of an implement run', () => {
  const run = implRun('unsettled', { settled: false });
  const data = collectUnresolved(run);
  assert.equal(data.round, 1);
  assert.equal(data.reviewers.length, 1);
  assert.match(data.reviewers[0].items[0].text, /a\.js:1 bug/);
});

test('estimate matches the server formula', () => {
  assert.deepEqual(estimateImplement({ implementer: 'claude', reviewers: [{ provider: 'api:a' }, { provider: 'api:b' }, { provider: 'api:c' }] }), { expected: 4, upper: 18 });
});

test('i18n: dynamic implement keys exist in both languages, implLimitSpecs have labels, node titles fit two lines', async () => {
  const keys = [
    ...Object.values(holdKeys), ...Object.values(decisionKeys), ...Object.values(warningKeys), 'impl.hold.generic',
    ...['preparing', 'implementing', 'testing', 'reviewing', 'fixing', 'awaiting-approval', 'unsettled', 'delivered', 'discarded'].map(s => `impl.stage.${s}`),
    ...Object.keys(implLimitSpecs).map(k => `s.impl.limit.${k}`),
    ...['repo', 'base', 'branch', 'implementer', 'checksMode', 'policyRev', 'calls'].map(k => `impl.fact.${k}`),
    ...['source', 'tests', 'config', 'docs', 'lock'].map(k => `impl.group.${k}`),
    ...['jail', 'userRun', 'unjailed'].map(k => `impl.mode.${k}`), ...['loopback', 'none', 'full'].map(k => `impl.net.${k}`),
    'impl.fail.modifiedTracked', 'impl.fail.artifactOverlap', 'impl.action.implement', 'impl.action.fix', 'impl.delivery.ready', 'impl.delivery.unsettled',
    'impl.start.rounds', 'impl.start.gateFixes', 'impl.start.budget', 'impl.diff.cumulative', 'impl.diff.incremental',
  ];
  for (const options of Object.values(holdCatalogue)) for (const option of options) assert.ok(decisionKeys[option], `decision key for ${option}`);
  for (const key of keys) {
    assert.ok(en[key], `en ${key}`);
    assert.ok(my[key], `my ${key}`);
  }
  for (const key of ['flow.node.implement', 'flow.node.fixChecks', 'flow.node.fixReview', 'flow.node.fixUser', 'flow.node.implPlan', 'flow.node.prepare', 'flow.node.test', 'flow.outcome.awaitingApproval', 'flow.outcome.kept', 'flow.outcome.discarded']) {
    assert.ok(en[key].length <= 40 && my[key].length <= 40, `${key} fits two lines at the node width`);
  }
  const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.impl-card/);
});

test('impl-view: nothing shadows the pre() helper (a shadowing parameter broke Check / Start with CLI reviewers)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../public/impl-view.js', import.meta.url), 'utf8');
  assert.match(src, /function pre\(/);
  assert.doesNotMatch(src, /(?:\(|,\s*)pre\s*(?:[,)=]|=>)|\bpre\s*=>|\b(?:const|let|var)\s+pre\b/, 'a parameter or variable named pre hides the helper');
});
