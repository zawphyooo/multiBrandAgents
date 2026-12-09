import assert from 'node:assert/strict';
import test from 'node:test';
import { consensusFixtureNames, fixtures } from './fixtures/flow-runs.mjs';
import { collapsedRanges, layoutGraph } from '../public/flow-layout.js';
import {
  buildFlowGraph, cardSig, decisionNodeIds, needsRunRetry, nodeIdForKey, normalizeState, pausedKeys,
} from '../public/flow-model.js';
import { en, my } from '../public/i18n.js';

const clone = value => structuredClone(value);
const ids = run => buildFlowGraph(run).nodes.map(node => node.id);

test('every fixture builds a graph without throwing, including the legacy minimal run', () => {
  for (const [name, run] of Object.entries(fixtures)) {
    const graph = buildFlowGraph(run);
    assert.ok(graph.nodes.some(node => node.id === 'task'), `${name}: task node`);
    assert.ok(graph.nodes.some(node => node.id === 'outcome'), `${name}: outcome node`);
  }
  assert.doesNotThrow(() => buildFlowGraph(undefined));
  assert.doesNotThrow(() => buildFlowGraph({}));
  assert.doesNotThrow(() => buildFlowGraph({ mode: 'consensus', consensus: { rounds: [{ round: 1 }] } }));
});

test('id sets match the node identity rule for representative fixtures', () => {
  assert.deepEqual(ids(fixtures['consensus-settled-r1']), ['task', 'draft', 'round-1-r0', 'round-1-r1', 'round-1-r2', 'outcome']);
  assert.deepEqual(ids(fixtures['existing-source-local']), ['task', 'input', 'round-1-r0', 'round-1-r1', 'round-1-r2', 'ghost-next', 'outcome']);
  assert.deepEqual(ids(fixtures['clarify-skipped']), ['task', 'clarify', 'draft', 'ghost-next', 'outcome']);
  assert.deepEqual(ids(fixtures['clarify-done-brief']), ['task', 'clarify', 'brief', 'draft', 'ghost-next', 'outcome']);
  assert.deepEqual(ids(fixtures['classic-workflow-completed']), ['task', 'step-0', 'step-1', 'step-2', 'outcome']);
  assert.deepEqual(ids(fixtures['classic-review-failed']), ['task', 'source', 'step-0', 'outcome']);
  assert.deepEqual(ids(fixtures['legacy-minimal-fields']), ['task', 'outcome']);
  assert.deepEqual(ids(fixtures['budget-paused-revising']), ['task', 'draft', 'round-1-r0', 'round-1-r1', 'round-1-r2', 'round-1-revise', 'ghost-next', 'outcome']);
});

test('item nodes use the runner key as id; draft and input are mutually exclusive; no inputs without a plan', () => {
  for (const [name, run] of Object.entries(fixtures)) {
    const graph = buildFlowGraph(run);
    for (const node of graph.nodes) {
      if (node.itemKey) assert.equal(node.id, node.itemKey, `${name}: ${node.id}`);
      else assert.ok(!/^(draft|clarify|step-\d+|round-\d+-.+)$/.test(node.id), `${name}: ${node.id} looks like an item id but has no itemKey`);
    }
    assert.ok(!(graph.index.has('draft') && graph.index.has('input')), `${name}: draft and input together`);
    assert.ok(!(graph.index.has('draft') && graph.index.has('source') && graph.mode === 'consensus'), name);
  }
});

test('every paused key, approval key and live key resolves to a node (or the group hiding it) in every fixture', () => {
  for (const [name, run] of Object.entries(fixtures)) {
    const graph = buildFlowGraph(run);
    const layout = layoutGraph(graph, { collapsed: collapsedRanges(graph) });
    const keys = [...pausedKeys(run), ...(run.pendingApprovals ?? []).map(entry => entry.itemKey), ...Object.keys(run.live ?? {})];
    for (const key of keys) {
      assert.ok(nodeIdForKey(graph, key), `${name}: ${key} has no node`);
      assert.ok(nodeIdForKey(graph, key, layout.visibleId), `${name}: ${key} has no visible node`);
    }
    assert.deepEqual(graph.unresolved, [], name);
  }
  const graph = buildFlowGraph(fixtures['consensus-30x8-unsettled']);
  const layout = layoutGraph(graph, { collapsed: collapsedRanges(graph) });
  assert.equal(nodeIdForKey(graph, 'round-5-r3'), 'round-5-r3');
  assert.equal(nodeIdForKey(graph, 'round-5-r3', layout.visibleId), 'group:2-28', 'a hidden review resolves to its folded group');
  assert.equal(nodeIdForKey(graph, 'round-30-r3', layout.visibleId), 'round-30-r3');
  assert.equal(nodeIdForKey(graph, 'nope'), null);
  assert.equal(nodeIdForKey(graph, 'nope', layout.visibleId), null);
});

test('graph invariants: edges reference nodes, acyclic, reachable from task, outcome reachable from every node', () => {
  for (const [name, run] of Object.entries(fixtures)) {
    const graph = buildFlowGraph(run);
    const nodeIds = new Set(graph.nodes.map(node => node.id));
    for (const edge of graph.edges) {
      assert.ok(nodeIds.has(edge.from) && nodeIds.has(edge.to), `${name}: dangling edge ${edge.id}`);
      assert.ok(['done', 'active', 'pending', 'blocked'].includes(edge.state), `${name}: ${edge.id} state`);
    }
    const out = new Map(graph.nodes.map(node => [node.id, []]));
    const into = new Map(graph.nodes.map(node => [node.id, []]));
    for (const edge of graph.edges) { out.get(edge.from).push(edge.to); into.get(edge.to).push(edge.from); }
    // Kahn: acyclic
    const indegree = new Map([...into].map(([id, list]) => [id, list.length]));
    const queue = [...indegree].filter(([, count]) => count === 0).map(([id]) => id);
    let visited = 0;
    while (queue.length) {
      const id = queue.shift();
      visited += 1;
      for (const next of out.get(id)) {
        indegree.set(next, indegree.get(next) - 1);
        if (indegree.get(next) === 0) queue.push(next);
      }
    }
    assert.equal(visited, graph.nodes.length, `${name}: cycle`);
    const reach = (start, adjacency) => {
      const seen = new Set([start]);
      const stack = [start];
      while (stack.length) for (const next of adjacency.get(stack.pop())) if (!seen.has(next)) { seen.add(next); stack.push(next); }
      return seen;
    };
    assert.equal(reach('task', out).size, graph.nodes.length, `${name}: unreachable from task`);
    assert.equal(reach('outcome', into).size, graph.nodes.length, `${name}: outcome unreachable from some node`);
  }
});

test('topology: skipped clarify has no brief and chains clarify to the plan; existing source uses input', () => {
  const skipped = buildFlowGraph(fixtures['clarify-skipped']);
  assert.ok(!skipped.index.has('brief'));
  assert.ok(skipped.edges.some(edge => edge.id === 'clarify->draft'));
  assert.equal(skipped.index.get('clarify').badge.key, 'flow.badge.skipped');
  const withBrief = buildFlowGraph(fixtures['clarify-done-brief']);
  assert.ok(withBrief.edges.some(edge => edge.id === 'clarify->brief') && withBrief.edges.some(edge => edge.id === 'brief->draft'));
  const existing = buildFlowGraph(fixtures['existing-source-local']);
  assert.equal(existing.index.get('task').titleKey, 'flow.node.taskReview');
  assert.ok(existing.index.has('input') && !existing.index.has('draft') && !existing.index.has('clarify') && !existing.index.has('brief'));
  assert.ok(existing.edges.some(edge => edge.id === 'input->round-1-r0'));
  const classic = buildFlowGraph(fixtures['classic-review-failed']);
  assert.ok(classic.index.has('source'));
  assert.equal(classic.index.get('step-0').titleKey, 'role.review');
  assert.equal(buildFlowGraph(fixtures['classic-workflow-completed']).index.has('source'), false);
  const limit = buildFlowGraph(fixtures['clarify-15-turns-limit']);
  assert.deepEqual(limit.index.get('clarify').badge.params, { turn: 15, max: 15 });
});

test('frontier rule: revision, last round reviews, ghost and blocked budget edges', () => {
  const revising = buildFlowGraph(fixtures['budget-paused-revising']);
  assert.ok(revising.edges.some(edge => edge.id === 'round-1-revise->ghost-next' && edge.state === 'blocked'));
  const reviewing = buildFlowGraph(fixtures['budget-paused-reviewing']);
  assert.ok(reviewing.edges.some(edge => edge.id === 'round-1-r0->ghost-next' && edge.state === 'blocked'));
  const drafting = buildFlowGraph(fixtures['budget-paused-drafting-0-rounds']);
  assert.ok(drafting.edges.some(edge => edge.id === 'draft->ghost-next' && edge.state === 'blocked'));
  assert.equal(drafting.index.get('outcome').variant, 'budget');
  const unsettled = buildFlowGraph(fixtures['consensus-6round-unsettled']);
  assert.ok(!unsettled.index.has('ghost-next'));
  assert.ok(unsettled.edges.some(edge => edge.id === 'round-6-r0->outcome'));
  assert.ok(unsettled.edges.some(edge => edge.id === 'round-1-revise->round-2-r0'));
  const running = buildFlowGraph(fixtures['parallel-sibling-failed-running']);
  assert.equal(running.index.get('ghost-next').titleKey, 'flow.ghost.revision');
});

test('outcome variants', () => {
  const variant = name => buildFlowGraph(fixtures[name]).index.get('outcome').variant;
  assert.equal(variant('consensus-settled-r1'), 'settled');
  assert.equal(variant('consensus-6round-unsettled'), 'unsettled');
  assert.equal(variant('budget-paused-reviewing'), 'budget');
  assert.equal(variant('consensus-10x4-accepted'), 'accepted');
  assert.equal(variant('accepted-mid-revision'), 'accepted');
  assert.equal(variant('run-failed-input-resolution'), 'run-failed');
  assert.equal(variant('cancelled-while-queued'), 'run-failed');
  assert.equal(variant('pending-approval'), 'pending');
  assert.equal(variant('failed-draft'), 'pending', 'a failed paused item is not a run-level failure');
});

test('needsDecision follows the stage-scoped paused keys, clarify awaiting the user and pending approvals', () => {
  const flagged = name => buildFlowGraph(fixtures[name]).nodes.filter(node => node.needsDecision).map(node => node.id);
  assert.deepEqual(flagged('manual-waiting-draft'), ['draft']);
  assert.deepEqual(flagged('held-draft'), ['draft']);
  assert.deepEqual(flagged('failed-draft'), ['draft']);
  assert.deepEqual(flagged('pending-approval-draft'), ['draft']);
  assert.deepEqual(flagged('manual-waiting'), ['round-1-r1']);
  assert.deepEqual(flagged('pending-approval'), ['round-1-r1']);
  assert.deepEqual(flagged('clarify-awaiting-user'), ['clarify']);
  assert.deepEqual(flagged('clarify-15-turns-limit'), ['clarify']);
  assert.deepEqual(flagged('accepted-with-leftover-held'), [], 'leftover held items after acceptance are not decisions');
  assert.deepEqual(flagged('accepted-mid-revision'), []);
  assert.deepEqual(flagged('run-failed-input-resolution'), ['outcome']);
  assert.deepEqual(flagged('classic-review-failed'), ['step-0']);
  assert.deepEqual(flagged('consensus-settled-r1'), []);
  // The parallel case: reviewer A failed while B still runs. Nothing is retryable yet but A is flagged for the user.
  assert.deepEqual(flagged('parallel-sibling-failed-running'), ['round-1-r0']);
  assert.equal(needsRunRetry(fixtures['parallel-sibling-failed-running']), false);
});

test('draft decisions come first in decisionNodeIds; approvals precede paused items and a failed run', () => {
  for (const name of ['manual-waiting-draft', 'held-draft', 'failed-draft', 'pending-approval-draft']) {
    const run = fixtures[name];
    assert.equal(decisionNodeIds(buildFlowGraph(run), run)[0], 'draft', name);
  }
  const run = clone(fixtures['manual-waiting']);
  run.pendingApprovals = [{ id: 'z', itemKey: 'round-1-r2', tool: 'Bash', class: 'exec' }];
  assert.deepEqual(decisionNodeIds(buildFlowGraph(run), run), ['round-1-r2', 'round-1-r1']);
  const failed = clone(fixtures['run-failed-input-resolution']);
  failed.pendingApprovals = [];
  assert.deepEqual(decisionNodeIds(buildFlowGraph(failed), failed), ['outcome']);
  assert.deepEqual(pausedKeys(fixtures['consensus-settled-r1']), []);
});

test('unresolvable keys are ignored for decisions and never throw', () => {
  const run = clone(fixtures['pending-approval']);
  run.pendingApprovals.push({ id: 'x', itemKey: 'future-key', tool: 'T', class: 'write' });
  const graph = buildFlowGraph(run);
  assert.deepEqual(decisionNodeIds(graph, run), ['round-1-r1']);
  assert.deepEqual(graph.unresolved, ['future-key']);
});

test('focus priority: decisions, running nodes (all of them), ghost while queued, then outcome', () => {
  assert.equal(buildFlowGraph(fixtures['pending-approval-draft']).focus.kind, 'decision');
  const running = buildFlowGraph(fixtures['existing-source-local']);
  assert.equal(running.focus.kind, 'running');
  assert.deepEqual(running.focus.nodeIds, ['round-1-r0', 'round-1-r1']);
  assert.equal(running.focus.sig, 'running:round-1-r0,round-1-r1');
  const queued = clone(fixtures['clarify-skipped']);
  queued.consensus.initialDraft.state = 'pending';
  queued.state = 'queued';
  assert.equal(buildFlowGraph(queued).focus.kind, 'ghost');
  assert.equal(buildFlowGraph(fixtures['consensus-settled-r1']).focus.kind, 'outcome');
  assert.equal(buildFlowGraph(fixtures['run-failed-input-resolution']).focus.nodeIds[0], 'outcome');
  assert.equal(buildFlowGraph(fixtures['run-failed-input-resolution']).focus.kind, 'decision');
});

test('states and tones: accepted runs mark pending revisions skipped; reviews show settled / needs revision', () => {
  const accepted = buildFlowGraph(fixtures['accepted-mid-revision']);
  assert.equal(accepted.index.get('round-1-revise').state, 'skipped');
  assert.equal(accepted.index.get('round-1-revise').tone, 'muted');
  const settled = buildFlowGraph(fixtures['consensus-settled-r1']).index.get('round-1-r0');
  assert.deepEqual([settled.badge.key, settled.tone], ['flow.badge.settled', 'ok']);
  const needs = buildFlowGraph(fixtures['consensus-6round-unsettled']).index.get('round-1-r0');
  assert.deepEqual([needs.badge.key, needs.badge.params, needs.tone], ['flow.badge.needsRevision', { count: 2 }, 'amber']);
  assert.equal(normalizeState({ state: 'weird' }), 'pending');
  assert.equal(normalizeState(null), 'pending');
  assert.equal(normalizeState({ state: 'completed' }), 'completed');
  const live = buildFlowGraph(fixtures['parallel-sibling-failed-running']);
  assert.deepEqual([live.index.get('round-1-r0').tone, live.index.get('round-1-r1').tone], ['warn', 'live']);
});

test('topologySig is stable across state-only changes and changes when a round is added', () => {
  const run = clone(fixtures['existing-source-local']);
  const before = buildFlowGraph(run);
  run.consensus.rounds[0].reviews[0].state = 'completed';
  run.consensus.rounds[0].reviews[0].settled = true;
  run.callsUsed += 1;
  assert.equal(buildFlowGraph(run).topologySig, before.topologySig);
  const grown = clone(fixtures['consensus-6round-unsettled']);
  const sig = buildFlowGraph(grown).topologySig;
  grown.consensus.rounds.push(clone(grown.consensus.rounds.at(-1)));
  grown.consensus.rounds.at(-1).round = 7;
  assert.notEqual(buildFlowGraph(grown).topologySig, sig);
});

test('cardSig reflects what a node shows and ignores stream data', () => {
  const run = clone(fixtures['parallel-sibling-failed-running']);
  const sigOf = r => cardSig(buildFlowGraph(r).index.get('round-1-r1'), 'en');
  const base = sigOf(run);
  run.live = { 'round-1-r1': { activity: 'a', liveText: 'x'.repeat(5000) } };
  assert.equal(sigOf(run), base, 'stream payloads are excluded');
  run.consensus.rounds[0].reviews[1].state = 'completed';
  assert.notEqual(sigOf(run), base);
  const node = buildFlowGraph(run).index.get('round-1-r1');
  assert.notEqual(cardSig(node, 'en'), cardSig(node, 'my'), 'language is part of the signature');
});

test('every titleKey and badge key used by any fixture exists in both dictionaries', () => {
  for (const [name, run] of Object.entries(fixtures)) {
    for (const node of buildFlowGraph(run).nodes) {
      for (const key of [node.titleKey, node.badge?.key]) {
        if (!key) continue;
        assert.ok(Object.hasOwn(en, key), `${name}: ${key} missing in en`);
        assert.ok(Object.hasOwn(my, key), `${name}: ${key} missing in my`);
      }
    }
  }
  assert.ok(consensusFixtureNames.length > 20);
});

// ---- Phase 2: decisionSummary --------------------------------------------------------------------------------------

test('decisionSummary: kind per fixture, node ids resolve, count matches the List notice', async () => {
  const { decisionCount, decisionSummary } = await import('../public/flow-model.js');
  const summary = name => {
    const run = fixtures[name];
    return decisionSummary(buildFlowGraph(run), run);
  };
  const expectations = {
    'pending-approval': ['approval', 'round-1-r1'],
    'pending-approval-draft': ['approval', 'draft'],
    'pending-approval-replaced': ['approval', 'round-1-r1'],
    'manual-waiting-draft': ['paused', 'draft'],
    'held-draft': ['paused', 'draft'],
    'failed-draft': ['paused', 'draft'],
    'held-with-denials': ['paused', 'round-1-r0'],
    'manual-waiting': ['paused', 'round-1-r1'],
    'clarify-awaiting-user': ['clarify-user', 'clarify'],
    'clarify-ready': ['clarify-user', 'clarify'],
    'clarify-15-turns-limit': ['clarify-user', 'clarify'],
    'clarify-agent-held': ['paused', 'clarify'],
    'run-failed-input-resolution': ['run-failed', 'outcome'],
    'cancelled-while-queued': ['run-failed', 'outcome'],
    'classic-failed-state-only': ['state-only', 'outcome'],
    'classic-review-failed': ['paused', 'step-0'],
    'consensus-6round-unsettled': ['unsettled', 'outcome'],
    'budget-paused-reviewing': ['budget', 'outcome'],
    'consensus-settled-r1': ['none', null],
    'accepted-with-leftover-held': ['none', null],
    'consensus-30x8-unsettled': ['unsettled', 'outcome'],
  };
  for (const [name, [kind, nodeId]] of Object.entries(expectations)) {
    const result = summary(name);
    assert.deepEqual([result.kind, result.nodeId], [kind, nodeId], name);
  }
  // priority: approval beats run-failed beats paused beats clarify-user beats state-only beats unsettled beats budget
  const failedWithApproval = structuredClone(fixtures['run-failed-input-resolution']);
  failedWithApproval.pendingApprovals = [{ id: 'a1', itemKey: 'draft', tool: 'Bash', class: 'exec' }];
  assert.equal(decisionSummary(buildFlowGraph(failedWithApproval), failedWithApproval).kind, 'approval');
  const pausedWithAnswerWaiting = structuredClone(fixtures['held-draft']);
  assert.equal(decisionSummary(buildFlowGraph(pausedWithAnswerWaiting), pausedWithAnswerWaiting).kind, 'paused');
  // paused reports the others as "+k more"
  const many = fixtures['held-with-denials'];
  const two = structuredClone(many);
  two.consensus.rounds[0].reviews[1] = { ...two.consensus.rounds[0].reviews[1], state: 'failed' };
  assert.equal(decisionSummary(buildFlowGraph(two), two).params.more, 1);
  // count agrees with the paused items plus approvals, computed independently of the model module
  for (const name of Object.keys(fixtures)) {
    const run = fixtures[name];
    const result = decisionSummary(buildFlowGraph(run), run);
    assert.equal(result.count, decisionCount(run), name);
    const c = run.consensus;
    let expected;
    if (run.mode === 'consensus' && c) {
      const states = ['waiting', 'held', 'failed', 'interrupted', 'cancelled'];
      const round = c.rounds?.find(r => r.round === c.currentRound);
      let paused = 0;
      if (c.stage === 'clarifying' && c.clarify?.awaiting === 'agent' && states.includes(c.clarify.state)) paused = 1;
      else if (c.stage === 'drafting' && c.initialDraft && states.includes(c.initialDraft.state)) paused = 1;
      else if (c.stage === 'revising' && round?.revision && states.includes(round.revision.state)) paused = 1;
      else if (c.stage === 'reviewing' && round) paused = (round.reviews ?? []).filter(r => states.includes(r.state)).length;
      expected = paused + (run.pendingApprovals?.length ?? 0);
    } else {
      const step = run.steps?.[run.index];
      expected = (step && ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(run.state) ? 1 : 0) + (run.pendingApprovals?.length ?? 0);
    }
    assert.equal(result.count, expected, `${name}: count equals the paused items plus approvals`);
  }
  // the folded-range resolver is honoured
  const graph = buildFlowGraph(fixtures['pending-approval']);
  assert.equal(decisionSummary(graph, fixtures['pending-approval'], id => (id === 'round-1-r1' ? 'group:1-1' : id)).nodeId, 'group:1-1');
  // an approval for an unknown item has no node to go to
  const ghostApproval = { ...structuredClone(fixtures['pending-approval']), pendingApprovals: [{ id: 'z', itemKey: 'nope', tool: 'Bash' }] };
  assert.equal(decisionSummary(buildFlowGraph(ghostApproval), ghostApproval).nodeId, null);
});

// ---- Phase 2: model labels ------------------------------------------------------------------------------------------

const catalog = {
  claude: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }, { id: 'opus[1m]', label: 'Opus 5.5 · 1M Context' }, { id: 'claude-sonnet-5', label: 'Sonnet 5' }],
  agy: [{ id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' }],
  codex: [{ id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' }],
};

test('friendlyModel: catalog label, case-insensitive id, dated or suffixed served ids, raw id fallback', async () => {
  const { friendlyModel } = await import('../public/flow-model.js');
  assert.equal(friendlyModel('claude-opus-5-5', catalog.claude), 'Opus 5.5');
  assert.equal(friendlyModel('CLAUDE-OPUS-5-5', catalog.claude), 'Opus 5.5');
  assert.equal(friendlyModel('opus[1m]', catalog.claude), 'Opus 5.5 · 1M Context');
  assert.equal(friendlyModel('claude-opus-5-5-20261001', catalog.claude), 'Opus 5.5', 'a served id that extends a catalog id');
  assert.equal(friendlyModel('claude-sonnet-5-20261001', catalog.claude), 'Sonnet 5');
  assert.equal(friendlyModel('gemini-4-carbon-high', catalog.agy), 'Gemini 4 Carbon (High)');
  assert.equal(friendlyModel('gpt-6.1-sol', catalog.codex), 'GPT-6.1 Sol');
  assert.equal(friendlyModel('some-unknown-model', catalog.claude), 'some-unknown-model', 'raw id fallback');
  assert.equal(friendlyModel('x', undefined), 'x');
  assert.equal(friendlyModel('', catalog.claude), '');
  assert.equal(friendlyModel(undefined, catalog.claude), '');
  assert.equal(friendlyModel('opus', [{ id: 'op', label: 'Op' }]), 'opus', 'a short id never matches by prefix without a dash');
});

test('modelDisplay: chosen beats served (telemetry) beats the live stream, and nothing known means CLI default', async () => {
  const { modelDisplay } = await import('../public/flow-model.js');
  assert.deepEqual(modelDisplay({ chosen: 'claude-opus-5-5', served: 'claude-sonnet-5', models: catalog.claude }), { id: 'claude-opus-5-5', label: 'Opus 5.5', source: 'chosen' });
  assert.deepEqual(modelDisplay({ served: 'claude-sonnet-5', live: 'claude-opus-5-5', models: catalog.claude }), { id: 'claude-sonnet-5', label: 'Sonnet 5', source: 'served' });
  assert.deepEqual(modelDisplay({ live: 'gpt-6.1-sol', models: catalog.codex }), { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', source: 'served' });
  assert.deepEqual(modelDisplay({ chosen: '  ', served: '', live: undefined, models: catalog.claude }), { id: '', label: '', source: 'default' });
  assert.deepEqual(modelDisplay(), { id: '', label: '', source: 'default' });
  assert.equal(modelDisplay({ chosen: 'brand-new-model', models: [] }).label, 'brand-new-model');
});

test('telemetry.model reaches the node (served model) and is part of the card signature', () => {
  const run = structuredClone(fixtures['consensus-settled-r1']);
  run.consensus.initialDraft.model = undefined;
  run.consensus.initialDraft.telemetry = { durationMs: 1200, model: 'claude-opus-5-5-20261001' };
  const graph = buildFlowGraph(run);
  assert.equal(graph.index.get('draft').telemetry.model, 'claude-opus-5-5-20261001');
  const other = structuredClone(run);
  other.consensus.initialDraft.telemetry.model = 'claude-sonnet-5';
  assert.notEqual(cardSig(graph.index.get('draft'), 'en'), cardSig(buildFlowGraph(other).index.get('draft'), 'en'));
});

// ---- Phase 2: announcements ---------------------------------------------------------------------------------------

test('diffAnnouncements: transitions only, never the first graph, never stream data', async () => {
  const { diffAnnouncements } = await import('../public/flow-model.js');
  const before = structuredClone(fixtures['existing-source-local']); // round 1 running, third reviewer pending
  const graphA = buildFlowGraph(before);
  assert.deepEqual(diffAnnouncements(null, graphA), []);
  assert.deepEqual(diffAnnouncements(graphA, buildFlowGraph(before)), [], 'nothing changed');
  const after = structuredClone(before);
  after.consensus.rounds[0].reviews[0] = { ...after.consensus.rounds[0].reviews[0], state: 'completed', settled: true };
  assert.deepEqual(diffAnnouncements(graphA, buildFlowGraph(after)).map(e => [e.kind, e.nodeId]), [['completed', 'round-1-r0']]);
  const failed = structuredClone(before);
  failed.consensus.rounds[0].reviews[1] = { ...failed.consensus.rounds[0].reviews[1], state: 'failed' };
  assert.deepEqual(diffAnnouncements(graphA, buildFlowGraph(failed)).map(e => e.kind), ['needsYou'], 'a failed review of the active stage needs the user (one message, not two)');
  const live = structuredClone(before);
  live.live = { 'round-1-r0': { activity: 'x', liveText: 'y' } };
  assert.deepEqual(diffAnnouncements(graphA, buildFlowGraph(live)), []);
  // a new round and the outcome
  const settled = structuredClone(fixtures['consensus-settled-r1']);
  const running = structuredClone(settled);
  running.state = 'running';
  running.consensus.stage = 'reviewing';
  running.consensus.outcome = undefined;
  running.consensus.rounds = [];
  const events = diffAnnouncements(buildFlowGraph(running), buildFlowGraph(settled));
  assert.deepEqual(events.map(e => e.kind).sort(), ['outcome', 'round']);
  const failedRun = structuredClone(fixtures['run-failed-input-resolution']);
  const queued = structuredClone(failedRun);
  queued.state = 'running';
  assert.deepEqual(diffAnnouncements(buildFlowGraph(queued), buildFlowGraph(failedRun)).map(e => e.kind), ['runFailed']);
  assert.deepEqual(diffAnnouncements(graphA, buildFlowGraph({ ...before, id: 'other' })), [], 'another run is never compared');
});

test('cards carry relevant metadata: the task shows mode, source and folders; the outcome shows rounds, calls and the artifact', () => {
  const run = { ...clone(fixtures['consensus-settled-r1']), projects: [{ root: '/a' }, { root: '/b' }], callsUsed: 7 };
  const graph = buildFlowGraph(run);
  const task = graph.index.get('task');
  assert.deepEqual(task.meta.a.map(item => item.key), ['flow.meta.mode.consensus', 'flow.meta.source.task']);
  assert.deepEqual(task.meta.b, [{ key: 'flow.meta.folders', params: { count: 2 }, plural: true }]);
  const outcome = graph.index.get('outcome');
  assert.equal(outcome.meta.a[0].params.count, 1, 'rounds');
  assert.ok(outcome.meta.b.some(item => item.params?.count === 7), 'calls used');
  assert.ok(outcome.meta.b.some(item => item.key === 'flow.meta.artifact'), 'artifact available');
  // legacy runs without those fields keep the same geometry and simply omit the values
  const legacy = buildFlowGraph({ mode: 'consensus', consensus: { rounds: [] } });
  assert.deepEqual(legacy.index.get('task').meta.b, []);
  assert.deepEqual(legacy.index.get('outcome').meta, { a: [], b: [] });
  // the card signature changes with metadata
  assert.notEqual(cardSig(task, 'en'), cardSig(buildFlowGraph(clone(fixtures['consensus-settled-r1'])).index.get('task'), 'en'));
});

test('review verdict badges carry a short localized form with the count', () => {
  const review = buildFlowGraph(fixtures['consensus-6round-unsettled']).index.get('round-1-r0');
  assert.equal(review.badge.verdict, 'needs-revision');
  assert.equal(review.badge.shortKey, 'flow.badge.needsRevisionShort');
  assert.deepEqual(review.badge.params, { count: 2 });
  for (const key of ['flow.badge.needsRevisionShort', 'flow.badge.settledShort', 'flow.badge.needsRevision', 'flow.badge.settled']) {
    assert.ok(en[key] && my[key], key);
    assert.ok(!/^[A-Z _()0-9{}✓]+$/.test(en[key].replace('{count}', '5')), `${key} is not an all-caps literal`);
    assert.match(my[key], /[က-႟]/, `${key} is Burmese`);
  }
  assert.ok(my['flow.badge.needsRevisionShort'].includes('{count}'));
});
