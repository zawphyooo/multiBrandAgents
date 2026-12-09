import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from './fixtures/flow-runs.mjs';
import { buildFlowGraph, detailsSig } from '../public/flow-model.js';

const clone = value => structuredClone(value);

test('detailsSig: per-section signatures react to exactly what each section reads', () => {
  const sig = (run, view, lang = 'en') => detailsSig(buildFlowGraph(run), run, view, lang);
  // approval id replacement, for a review and for the draft
  const a = sig(fixtures['pending-approval'], 'round-1-r1');
  const b = sig(fixtures['pending-approval-replaced'], 'round-1-r1');
  assert.notEqual(a.actions, b.actions);
  const d1 = clone(fixtures['pending-approval-draft']);
  const d2 = clone(d1);
  d2.pendingApprovals[0].id = 'a9';
  assert.notEqual(sig(d1, 'draft').actions, sig(d2, 'draft').actions);
  assert.equal(sig(d1, 'draft').body, sig(d2, 'draft').body, 'an approval swap does not touch the body');
  // lock release
  const locked = sig(fixtures['interrupted-locked'], 'round-1-r0');
  const free = clone(fixtures['interrupted-locked']);
  delete free.consensus.rounds[0].reviews[0].lock;
  assert.notEqual(sig(free, 'round-1-r0').actions, locked.actions);
  // run.state change with the item unchanged (sibling completion => run becomes failed)
  const running = clone(fixtures['parallel-sibling-failed-running']);
  const before = sig(running, 'round-1-r0').actions;
  running.state = 'failed';
  assert.notEqual(sig(running, 'round-1-r0').actions, before);
  // classic: run.index and the current step's lock
  const classic = clone(fixtures['classic-completed-retry-from']);
  const c0 = sig(classic, 'step-0').actions;
  classic.steps[classic.index - 1].lock = true;
  classic.index -= 1;
  assert.notEqual(sig(classic, 'step-0').actions, c0);
  // transcript growth, report / plan arrival, budget pause, language
  const clarify = clone(fixtures['clarify-awaiting-user']);
  const t0 = sig(clarify, 'clarify').body;
  clarify.consensus.clarify.transcript.push({ role: 'user', text: 'x' });
  assert.notEqual(sig(clarify, 'clarify').body, t0);
  const outcome = clone(fixtures['consensus-6round-unsettled']);
  const o0 = sig(outcome, 'outcome');
  outcome.consensus.report = '# new report';
  assert.notEqual(sig(outcome, 'outcome').body, o0.body);
  const o1 = sig(outcome, 'outcome');
  outcome.consensus.plans.push({ version: 99, text: 't', hash: 'h99' });
  assert.notEqual(sig(outcome, 'outcome').actions, o1.actions);
  const pause = clone(fixtures['budget-paused-reviewing']);
  const p0 = sig(pause, 'outcome').actions;
  pause.consensus.budgetPause.needed = 9;
  assert.notEqual(sig(pause, 'outcome').actions, p0);
  assert.notEqual(sig(fixtures['held-draft'], 'draft', 'en').body, sig(fixtures['held-draft'], 'draft', 'my').body);
  assert.notEqual(sig(fixtures['consensus-settled-r1'], 'doc:report', 'en').body, sig(fixtures['consensus-settled-r1'], 'doc:report', 'my').body);
  assert.notEqual(sig(fixtures['consensus-6round-unsettled'], 'doc:plan:1').body, sig(fixtures['consensus-6round-unsettled'], 'doc:plan:2').body);
});

test('detailsSig never changes on run.live', () => {
  for (const name of ['pending-approval', 'pending-approval-draft', 'clarify-skipped', 'parallel-sibling-failed-running', 'classic-review-revise-retry-branch']) {
    const run = clone(fixtures[name]);
    const graph = buildFlowGraph(run);
    const views = [...graph.nodes.map(node => node.id), 'overview', 'doc:report', 'doc:diff'];
    const before = views.map(view => detailsSig(graph, run, view, 'en'));
    run.live = { draft: { activity: 'x', liveText: 'y' }, 'round-1-r1': { activity: 'z', liveText: 'w' }, 'step-1': { liveText: 'q' } };
    assert.deepEqual(views.map(view => detailsSig(buildFlowGraph(run), run, view, 'en')), before, name);
  }
});

// ---- Phase 2: clarify and outcome signatures -------------------------------------------------------------------------

test('clarify.actions reacts to ready, limitReached, skipped, briefDraft and run.state, never to run.live', () => {
  const sig = run => detailsSig(buildFlowGraph(run), run, 'clarify', 'en').actions;
  const base = clone(fixtures['clarify-awaiting-user']);
  const before = sig(base);
  const edit = patch => {
    const run = clone(base);
    patch(run);
    return sig(run);
  };
  assert.notEqual(edit(run => { run.consensus.clarify.ready = true; }), before, 'ready');
  assert.notEqual(edit(run => { run.consensus.clarify.limitReached = true; }), before, 'limitReached');
  assert.notEqual(edit(run => { run.consensus.clarify.skipped = true; }), before, 'skipped');
  assert.notEqual(edit(run => { run.consensus.clarify.briefDraft = 'new brief'; }), before, 'briefDraft');
  assert.notEqual(edit(run => { run.state = 'held'; }), before, 'run.state');
  assert.equal(edit(run => { run.live = { clarify: { activity: 'x', liveText: 'streaming' } }; }), before, 'run.live');
  // the header shows the ready pill and the message
  const header = run => detailsSig(buildFlowGraph(run), run, 'clarify', 'en').header;
  const ready = clone(base);
  ready.consensus.clarify.ready = true;
  assert.notEqual(header(ready), header(base));
});

test('outcome.actions reacts to the rounds count and the rounds ceiling; outcome.body to the unresolved set', () => {
  const run = clone(fixtures['consensus-6round-unsettled']);
  const graph = buildFlowGraph(run);
  const actions = (value, ctx) => detailsSig(buildFlowGraph(value), value, 'outcome', 'en', ctx).actions;
  const body = value => detailsSig(buildFlowGraph(value), value, 'outcome', 'en').body;
  assert.notEqual(actions(run, { totalRoundsCeiling: 10 }), actions(run, { totalRoundsCeiling: 6 }), 'ceiling');
  const more = clone(run);
  more.consensus.rounds.push({ ...clone(more.consensus.rounds.at(-1)), round: 7 });
  assert.notEqual(actions(more, { totalRoundsCeiling: 10 }), actions(run, { totalRoundsCeiling: 10 }), 'rounds count');
  // same number of unresolved points, different content: the body must change
  const withItems = patchText => {
    const value = clone(run);
    value.consensus.rounds.at(-1).reviews[0] = { ...value.consensus.rounds.at(-1).reviews[0], settled: false, blockingSection: patchText };
    return value;
  };
  const one = withItems('- Missing rollback plan');
  const two = withItems('- Missing monitoring plan');
  assert.notEqual(body(one), body(two));
  assert.equal(body(one), body(clone(one)));
  assert.ok(graph.index.has('outcome'));
});

test('detailsSig sections: a telemetry-only update cannot rebuild the header, summary, decision controls or body', () => {
  const base = clone(fixtures['held-with-denials']);
  const next = clone(base);
  next.consensus.rounds[0].reviews[0].telemetry = { durationMs: 1234, model: 'm2', usage: { inputTokens: 5, outputTokens: 7 } };
  const before = detailsSig(buildFlowGraph(base), base, 'round-1-r0', 'en');
  const after = detailsSig(buildFlowGraph(next), next, 'round-1-r0', 'en');
  assert.deepEqual(Object.keys(before).sort(), ['actions', 'body', 'header', 'summary', 'telemetry']);
  for (const section of ['header', 'summary', 'actions', 'body']) assert.equal(after[section], before[section], `${section} is unchanged by telemetry`);
  assert.notEqual(after.telemetry, before.telemetry);
  // a message change reaches the summary (and the controls that quote it) but not the header or the body
  const messaged = clone(base);
  messaged.consensus.rounds[0].reviews[0].message = 'Held for review';
  const m = detailsSig(buildFlowGraph(messaged), messaged, 'round-1-r0', 'en');
  assert.notEqual(m.summary, before.summary);
  assert.equal(m.header, before.header);
  assert.equal(m.body, before.body);
  // language reaches every section
  const my = detailsSig(buildFlowGraph(base), base, 'round-1-r0', 'my');
  for (const section of ['header', 'summary', 'actions', 'body', 'telemetry']) assert.notEqual(my[section], before[section], `${section} follows the language`);
});
