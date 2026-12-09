import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtures } from './fixtures/flow-runs.mjs';
import { FLOW_WARN, buildFlowGraph, callsByKey, cardSig, compactTelemetry, detailsSig, planWarnings, totalInput } from '../public/flow-model.js';
import { metaParts, tooltipText, warnText } from '../public/flow-telemetry.js';
import { Runner } from '../src/runner.js';
import { normalizeUsage } from '../src/usage.js';

const clone = value => structuredClone(value);
const v2 = (usage, extra = {}) => ({ v: 2, durationMs: 430_000, model: 'm', usage, ...extra });
const record = (key, extra = {}) => ({ seq: 1, key, stage: 'review', round: 1, provider: 'claude', outcome: 'completed', disposition: 'completed', durationMs: 1000, promptBytes: 1000, parts: { plan: 600, instructions: 400 }, usage: null, toolCalls: null, peakContextTokens: null, ...extra });
const withReview = (patch, calls) => {
  const run = clone(fixtures['consensus-settled-r1']);
  Object.assign(run.consensus.rounds[0].reviews[0], patch);
  if (calls) run.calls = calls;
  return run;
};
const nodeOf = (run, id = 'round-1-r0') => buildFlowGraph(run).index.get(id);

test('compact telemetry carries input, cached share, cost, tools, peak and prompt size', () => {
  const run = withReview(
    { provider: 'claude', telemetry: v2({ inputTokens: 580_000, cacheReadTokens: 510_000, outputTokens: 4300, estimatedCostUsd: 2.57 }, { toolCalls: 12, peakContextTokens: 120_000 }) },
    [record('round-1-r0', { promptBytes: 38_000, toolCalls: 12, peakContextTokens: 120_000 })],
  );
  const tel = nodeOf(run).telemetry;
  assert.equal(tel.input, 580_000);
  assert.equal(tel.cached, 510_000);
  assert.equal(tel.cachedPct, 88);
  assert.equal(tel.cost, 2.57);
  assert.equal(tel.toolCalls, 12);
  assert.equal(tel.peak, 120_000);
  assert.equal(tel.promptBytes, 38_000);
  assert.deepEqual(tel.tokens, { in: 580_000, out: 4300 });
  assert.deepEqual(tel.warn, []);
  assert.equal(metaParts(tel, ms => `${Math.round(ms / 1000)}s`).join(' · '), '430s · 580k (88%) · $2.57');
  assert.match(tooltipText(tel, ms => `${ms}ms`), /in 580k \(88% cached\) · out 4\.3k · 12 tool calls · peak context 120k · prompt 37 KB/);
});

test('legacy records: agy input gains its cache reads; an unknown cache count gives an unknown share', () => {
  const agy = nodeOf(withReview({ provider: 'agy', telemetry: { durationMs: 5, usage: { inputTokens: 1000, outputTokens: 5, cacheReadTokens: 9000 } } })).telemetry;
  assert.equal(agy.input, 10_000);
  assert.equal(agy.cachedPct, 90);
  const api = nodeOf(withReview({ provider: 'api:x', telemetry: v2({ inputTokens: 1000, outputTokens: 5 }) })).telemetry;
  assert.equal(api.input, 1000);
  assert.equal(api.cached, null);
  assert.equal(api.cachedPct, null);
  const noUsage = nodeOf(withReview({ telemetry: { durationMs: 10 } })).telemetry;
  assert.equal(noUsage.input, null);
  assert.equal(noUsage.tokens, null);
  assert.deepEqual(metaParts(noUsage, ms => `${ms}ms`), ['10ms']);
});

test('each warning appears on the right side of its threshold only', () => {
  const peakAt = tokens => nodeOf(withReview({ telemetry: v2({ inputTokens: 10 }, { peakContextTokens: tokens }) })).telemetry.warn.map(w => w.code);
  assert.deepEqual(peakAt(FLOW_WARN.peakTokens), []);
  assert.deepEqual(peakAt(FLOW_WARN.peakTokens + 1), ['peak']);
  const promptAt = bytes => nodeOf(withReview({ telemetry: v2({ inputTokens: 10 }) }, [record('round-1-r0', { promptBytes: bytes })])).telemetry.warn.map(w => w.code);
  assert.deepEqual(promptAt(FLOW_WARN.promptBytes), []);
  assert.deepEqual(promptAt(FLOW_WARN.promptBytes + 1), ['prompt']);

  // plan size: over the target and grew more than 10%
  const run = clone(fixtures['consensus-6round-unsettled']);
  const sized = (a, b) => {
    const copy = clone(run);
    copy.consensus.plans = [{ ...copy.consensus.plans[0], text: 'x'.repeat(a) }, { ...copy.consensus.plans[1], text: 'x'.repeat(b) }];
    copy.limits = { planTargetKiB: 8 };
    return copy;
  };
  assert.deepEqual(planWarnings(sized(1000, 1100)).map(w => w.code), []);
  assert.deepEqual(planWarnings(sized(1000, 1101)).map(w => w.code), ['planGrew']);
  assert.deepEqual(planWarnings(sized(1000, 8192)).map(w => w.code), ['planGrew']);
  assert.deepEqual(planWarnings(sized(1000, 8193)).map(w => w.code).sort(), ['planGrew', 'planOver']);
  assert.match(warnText(planWarnings(sized(1000, 8193))[0]), /Plan v2/);
  // a revision node whose plan grew carries the warning
  const grown = sized(1000, 5000);
  grown.consensus.rounds[0].revision.telemetry = v2({ inputTokens: 1 });
  const revNode = buildFlowGraph(grown).index.get('round-1-revise');
  assert.equal(revNode.planVersion, 2);
  assert.ok(revNode.telemetry.warn.some(w => w.code === 'planGrew'));
  assert.ok(!revNode.telemetry.warn.some(w => w.code === 'planOver'), 'only the latest plan can be over target');
});

test('the prompt-size warning shows on a running node; a crash leaves the stale attempt interrupted and a retry lists both attempts', () => {
  const run = clone(fixtures['consensus-settled-r1']);
  const review = run.consensus.rounds[0].reviews[0];
  review.state = 'running';
  delete review.telemetry;
  run.calls = [record('round-1-r0', { outcome: 'running', promptBytes: 200_000 })];
  const running = buildFlowGraph(run).index.get('round-1-r0').telemetry;
  assert.deepEqual(running.warn.map(w => w.code), ['prompt']);
  assert.notEqual(cardSig(buildFlowGraph(run).index.get('round-1-r0'), 'en'), cardSig(buildFlowGraph(withReview({}, [record('round-1-r0')])).index.get('round-1-r0'), 'en'));

  run.calls = [record('round-1-r0', { outcome: 'interrupted' }), record('round-1-r0', { seq: 2, outcome: 'completed' })];
  assert.deepEqual(callsByKey(run).get('round-1-r0').map(r => r.outcome), ['interrupted', 'completed']);
  assert.equal(compactTelemetry({ state: 'completed', telemetry: v2({ inputTokens: 1 }) }, callsByKey(run).get('round-1-r0')).attempts, 2);
  assert.equal(compactTelemetry({ state: 'pending' }, []), null);
});

test('parity: totalInput agrees with normalizeUsage on legacy and v2 inputs', () => {
  const cases = [
    ['claude', { usage: { inputTokens: 10, outputTokens: 1 } }],
    ['claude', v2({ inputTokens: 10, cacheReadTokens: 0 })],
    ['claude', v2({ inputTokens: 10, cacheReadTokens: 99 })],
    ['codex', { usage: { inputTokens: 10, cacheReadTokens: 4 } }],
    ['agy', { usage: { inputTokens: 1000, cacheReadTokens: 9000 } }],
    ['agy', { usage: { inputTokens: 1000 } }],
    ['agy', v2({ inputTokens: 10_000, cacheReadTokens: 9000 })],
    ['api:x', { usage: { inputTokens: 10 } }],
    ['api:x', v2({ inputTokens: 10, cacheReadTokens: 0 })],
    ['custom:y', { usage: { inputTokens: -5, cacheReadTokens: 'x' } }],
    ['claude', { durationMs: 5 }],
    ['claude', v2({})],
  ];
  for (const [provider, telemetry] of cases) {
    const a = totalInput(provider, telemetry);
    const b = normalizeUsage(provider, telemetry);
    assert.deepEqual(a, { input: b.inputTokens, cached: b.cachedTokens }, JSON.stringify([provider, telemetry]));
  }
});

test('the overview telemetry signature follows the usage summary, plan sizes and the target; other sections stay constant', () => {
  const run = clone(fixtures['consensus-settled-r1']);
  const sig = value => detailsSig(buildFlowGraph(value), value, 'overview', 'en');
  const before = sig(run);
  const imported = clone(run);
  imported.consensus.plans.push({ version: 2, text: 'y'.repeat(2000), hash: 'manual-import', source: 'manual' });
  const after = sig(imported);
  assert.notEqual(after.telemetry, before.telemetry, 'a manually imported plan refreshes the plan-size warnings');
  const target = clone(run);
  target.limits = { planTargetKiB: 9 };
  assert.notEqual(sig(target).telemetry, before.telemetry);
  const summed = clone(run);
  summed.usageSummary = { total: { calls: 1 } };
  assert.notEqual(sig(summed).telemetry, before.telemetry);
  for (const other of [after, sig(target), sig(summed)]) {
    assert.equal(other.summary, before.summary);
    assert.equal(other.actions, before.actions);
  }
  // header and body only move with the plan count (already true before this change), never with the summary alone
  assert.equal(sig(summed).header, before.header);
  assert.equal(sig(summed).body, before.body);
});

test('a node telemetry section moves with its own attempts and nothing else', () => {
  const base = withReview({ telemetry: v2({ inputTokens: 5 }) }, [record('round-1-r0')]);
  const next = clone(base);
  next.calls.push(record('round-1-r0', { seq: 2 }));
  const other = clone(base);
  other.calls.push(record('round-1-r1', { seq: 2 }));
  const sig = value => detailsSig(buildFlowGraph(value), value, 'round-1-r0', 'en');
  assert.notEqual(sig(next).telemetry, sig(base).telemetry);
  assert.equal(sig(other).telemetry, sig(base).telemetry);
  for (const section of ['header', 'summary', 'actions', 'body']) assert.equal(sig(next)[section], sig(base)[section]);
});

test('a pre-change run loads with correct totals and no ledger', async t => {
  const runner = new Runner(':memory:', async () => ({ state: 'failed' }));
  t.after(() => runner.close());
  const started = runner.start({ mode: 'consensus', source: '# P\n\nreal plan content that is long enough to start.', author: { provider: 'claude' }, reviewers: [{ provider: 'agy' }] });
  for (let n = 0; n < 200 && runner.get(started.id).state !== 'failed'; n++) await new Promise(resolve => setTimeout(resolve, 5));
  const old = runner.get(started.id);
  delete old.calls;
  old.consensus.rounds[0].reviews[0].telemetry = { durationMs: 7000, usage: { inputTokens: 1000, outputTokens: 5, cacheReadTokens: 9000 } };
  runner.save(old);
  const loaded = runner.get(started.id);
  assert.equal(loaded.calls, undefined);
  assert.equal(loaded.usageSummary.total.input.sum, 10_000);
  assert.equal(buildFlowGraph(loaded).index.get('round-1-r0').telemetry.input, 10_000);
});
