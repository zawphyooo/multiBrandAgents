import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { describeEstimate, estimateCalls } from '../public/estimate.js';
import { limitErrors } from '../public/settings.js';
import { linkWorkspace } from '../src/local-files.js';
import { Runner } from '../src/runner.js';
import { defaultLimits, defaultSettings, runLimitSpecs, validateSettings } from '../src/settings.js';

async function waitForState(runner, id, expected, timeoutMs = 2000) {
  const targets = Array.isArray(expected) ? expected : [expected];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = runner.get(id);
    if (targets.includes(run.state)) return run;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.fail(`Expected [${targets.join(', ')}], got "${runner.get(id).state}"`);
}

const planText = '# Plan v1\n\nA concrete plan.';
const settledReview = '# Peer Review\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Fine.\n\n## Blocking Findings\nNone.';
const openReview = '# Peer Review\n\nVERDICT: NOT_SETTLED\nBLOCKING_FINDINGS: 1\nSUMMARY: Not yet.\n\n## Blocking Findings\n1. [High] Something.';
const revision = '# Plan v2\n\nRevised plan.\n\n## Resolution Notes\nDone.';

function adapterFor(review, calls = []) {
  return async (provider, options) => {
    calls.push(provider);
    if (options.prompt.includes('drafting Implementation Plan v1')) return { state: 'completed', text: planText };
    if (options.prompt.includes('revising')) return { state: 'completed', text: revision };
    if (options.prompt.includes('clarifying requirements with the user')) return { state: 'completed', text: '## Understanding\nx\n\nSTATUS: READY\n\n## Requirements Brief\n### Goals\nx' };
    if (/Peer Reviewer/.test(options.prompt)) return { state: 'completed', text: review };
    return { state: 'completed', text: revision };
  };
}

const input = (extra = {}) => ({
  mode: 'consensus',
  prompt: 'Build a thing',
  author: { provider: 'claude' },
  reviewers: [{ provider: 'codex' }],
  maxRounds: 2,
  ...extra,
});

function runnerWith(limits, adapter) {
  const runner = new Runner(':memory:', adapter, { limits: () => limits });
  return runner;
}

test('settings: limits default to today\'s values and are bounded', () => {
  const defaults = validateSettings({}).limits;
  assert.deepEqual(defaults, defaultLimits());
  assert.deepEqual(defaultSettings().limits, defaults);
  assert.equal(defaults.maxRoundsCeiling, 6);
  assert.equal(defaults.totalRoundsCeiling, 10);
  assert.equal(defaults.maxReviewers, 4);
  assert.equal(defaults.clarifyMaxTurns, 5);
  assert.equal(defaults.maxModelCalls, 0);
  assert.equal(defaults.referenceFilesMax, 25);
  assert.equal(defaults.referenceContextKiB, 256);
  assert.equal(defaults.contextKiB, 256);
  assert.equal(defaults.artifactMaxKiB, 1024);

  const withCompanion = (key, value) => ({
    [key]: value,
    ...(key === 'maxRoundsCeiling' ? { totalRoundsCeiling: 30 } : {}),
    ...(key === 'totalRoundsCeiling' ? { maxRoundsCeiling: 1 } : {}),
  });
  for (const [key, spec] of Object.entries(runLimitSpecs)) {
    assert.equal(validateSettings({ limits: withCompanion(key, spec.max) }).limits[key], spec.max);
    assert.equal(validateSettings({ limits: withCompanion(key, spec.min) }).limits[key], spec.min);
    assert.throws(() => validateSettings({ limits: withCompanion(key, spec.max + 1) }), new RegExp(`limits\\.${key} must be a whole number from ${spec.min} to ${spec.max}`));
    assert.throws(() => validateSettings({ limits: withCompanion(key, spec.min - 1) }), /whole number/);
    assert.throws(() => validateSettings({ limits: withCompanion(key, 1.5) }), /whole number/);
    assert.throws(() => validateSettings({ limits: withCompanion(key, '3') }), /whole number/);
  }
  assert.equal(validateSettings({ limits: { maxModelCalls: 0 } }).limits.maxModelCalls, 0);
  assert.throws(() => validateSettings({ limits: { surprise: 1 } }), /Unknown setting "surprise" in limits/);
  assert.throws(() => validateSettings({ limits: [] }), /limits must be an object/);
});

test('settings: total rounds ceiling must be at least the max rounds ceiling; defaults stay within ceilings', () => {
  assert.throws(() => validateSettings({ limits: { maxRoundsCeiling: 8, totalRoundsCeiling: 7 } }), /totalRoundsCeiling \(7\) must be at least limits\.maxRoundsCeiling \(8\)/);
  assert.throws(() => validateSettings({ limits: { maxRoundsCeiling: 20 } }), /at least/, 'default total of 10 is below a ceiling of 20');
  assert.equal(validateSettings({ limits: { maxRoundsCeiling: 20, totalRoundsCeiling: 30 } }).limits.totalRoundsCeiling, 30);
  assert.throws(() => validateSettings({ limits: { maxRoundsCeiling: 2, totalRoundsCeiling: 4 }, defaults: { maxRounds: 3 } }), /defaults\.maxRounds must be a whole number from 1 to 2/);
  assert.throws(() => validateSettings({ limits: { maxReviewers: 2 }, defaults: { reviewerCount: 3 } }), /defaults\.reviewerCount must be a whole number from 1 to 2/);
  const raised = validateSettings({ limits: { maxRoundsCeiling: 12, totalRoundsCeiling: 15, maxReviewers: 8 }, defaults: { maxRounds: 12, reviewerCount: 8 } });
  assert.equal(raised.defaults.maxRounds, 12);
});

test('settings page helper reports inline errors for bad limits', () => {
  const bounds = runLimitSpecs;
  assert.deepEqual(limitErrors(defaultLimits(), bounds, { maxRounds: 3, reviewerCount: 3 }), {});
  const errors = limitErrors({ ...defaultLimits(), maxReviewers: 99, totalRoundsCeiling: 4, referenceFilesMax: undefined }, bounds, { maxRounds: 3, reviewerCount: 3 });
  assert.match(errors.maxReviewers, /1 to 8/);
  assert.match(errors.totalRoundsCeiling, /at least the max rounds ceiling \(6\)/);
  assert.match(errors.referenceFilesMax, /1 to 200/);
  assert.match(limitErrors({ ...defaultLimits(), maxRoundsCeiling: 2 }, bounds, { maxRounds: 3, reviewerCount: 1 }).maxRoundsCeiling, /default max rounds/);
});

test('runner: max rounds, reviewers and notes size follow the configured limits and quote them', async t => {
  const strict = runnerWith({ ...defaultLimits(), maxRoundsCeiling: 3, maxReviewers: 2, contextKiB: 16 }, adapterFor(settledReview));
  t.after(() => strict.close());
  assert.throws(() => strict.start(input({ maxRounds: 4 })), /between 1 and 3 \(Settings → Limits\)/);
  assert.throws(() => strict.start(input({ reviewers: [{ provider: 'codex' }, { provider: 'agy' }, { provider: 'claude' }] })), /between 1 and 2 peer reviewers.*Settings → Limits/);
  assert.throws(() => strict.start(input({ context: 'x'.repeat(16 * 1024 + 1) })), /Project notes must fit within 16 KiB \(Settings → Limits\)/);
  const ok = strict.start(input({ maxRounds: 3 }));
  await waitForState(strict, ok.id, 'completed');

  const wide = runnerWith({ ...defaultLimits(), maxRoundsCeiling: 12, totalRoundsCeiling: 20, maxReviewers: 6 }, adapterFor(settledReview));
  t.after(() => wide.close());
  const run = wide.start(input({ maxRounds: 12, reviewers: Array.from({ length: 6 }, () => ({ provider: 'codex' })) }));
  assert.equal(run.consensus.maxRounds, 12);
  assert.equal(run.consensus.reviewers.length, 6);
  await waitForState(wide, run.id, 'completed');

  // Without hooks, the built-in values apply.
  const plain = new Runner(':memory:', adapterFor(settledReview));
  t.after(() => plain.close());
  assert.throws(() => plain.start(input({ maxRounds: 7 })), /between 1 and 6/);
  assert.throws(() => plain.start(input({ reviewers: Array.from({ length: 5 }, () => ({ provider: 'codex' })) })), /between 1 and 4/);
});

test('runner: total rounds ceiling caps "+1 settlement round" and quotes the limit', async t => {
  const runner = runnerWith({ ...defaultLimits(), maxRoundsCeiling: 3, totalRoundsCeiling: 4 }, adapterFor(openReview));
  t.after(() => runner.close());
  const run = runner.start(input({ maxRounds: 3 }));
  await waitForState(runner, run.id, 'unsettled');
  runner.resumeConsensus(run.id, { extraRounds: 1 });
  const again = await waitForState(runner, run.id, 'unsettled');
  assert.equal(again.consensus.maxRounds, 4);
  assert.throws(() => runner.resumeConsensus(run.id, { extraRounds: 1 }), /Maximum total rounds limit \(4\) reached \(Settings → Limits\)/);
});

test('runner: clarify turns come from settings, can be lowered per run, and are stored on the run', async t => {
  let limits = { ...defaultLimits(), clarifyMaxTurns: 3 };
  const runner = new Runner(':memory:', adapterFor(settledReview), { limits: () => limits });
  t.after(() => runner.close());
  const first = runner.start(input({ clarify: true }));
  assert.equal(first.consensus.clarify.maxTurns, 3);
  await waitForState(runner, first.id, 'waiting');
  await runner.stop(first.id);
  limits = { ...defaultLimits(), clarifyMaxTurns: 8 };
  assert.equal(runner.get(first.id).consensus.clarify.maxTurns, 3, 'later settings changes do not alter a started run');

  const lowered = runner.start(input({ clarify: true, clarifyTurns: 2 }));
  assert.equal(lowered.consensus.clarify.maxTurns, 2);
  await waitForState(runner, lowered.id, 'waiting');
  await runner.stop(lowered.id);
  assert.throws(() => runner.start(input({ clarify: true, clarifyTurns: 9 })), /between 1 and 8 \(Settings → Limits\)/);
  assert.throws(() => runner.start(input({ clarify: true, clarifyTurns: 0 })), /between 1 and 8/);
});

test('budget: run pauses before the call that would exceed it, then raise-and-continue completes', async t => {
  const calls = [];
  const runner = runnerWith(defaultLimits(), adapterFor(settledReview, calls));
  t.after(() => runner.close());
  // Draft (1) + one reviewer (1) = 2 calls to settle; budget 1 pauses before the reviewer.
  const run = runner.start(input({ maxModelCalls: 1 }));
  assert.equal(run.maxModelCalls, 1);
  const paused = await waitForState(runner, run.id, 'budget-reached');
  assert.equal(paused.callsUsed, 1);
  assert.equal(calls.length, 1);
  assert.equal(paused.consensus.outcome, 'budget-reached');
  assert.equal(paused.consensus.budgetPause.needed, 1);
  assert.match(paused.consensus.report, /BUDGET REACHED/);
  // A paused run does not block starting others.
  runner.ensureIdle();

  assert.throws(() => runner.resumeConsensus(run.id, { extraCalls: 0 }), /whole number of calls from 1 to 500/);
  assert.throws(() => runner.resumeConsensus(run.id, { extraCalls: 1999 }), /whole number of calls/);
  runner.resumeConsensus(run.id, { extraCalls: 5 });
  const done = await waitForState(runner, run.id, 'completed');
  assert.equal(done.maxModelCalls, 6);
  assert.equal(done.callsUsed, 2);
  assert.equal(calls.length, 2);
  assert.equal(done.consensus.outcome, 'settled');
});

test('budget: accept the current plan after the budget is reached', async t => {
  const runner = runnerWith(defaultLimits(), adapterFor(openReview));
  t.after(() => runner.close());
  // draft + review = 2, revision would be the 3rd call.
  const run = runner.start(input({ maxModelCalls: 2, maxRounds: 3 }));
  const paused = await waitForState(runner, run.id, 'budget-reached');
  assert.equal(paused.callsUsed, 2);
  assert.equal(paused.consensus.stage, 'revising');
  const accepted = runner.finalizeConsensus(run.id);
  assert.equal(accepted.state, 'completed');
  assert.equal(accepted.consensus.outcome, 'accepted-by-user');
  assert.equal(accepted.consensus.budgetPause, undefined);
});

test('budget: no budget means no cap; settings default applies; manual steps are free; reviewers are all-or-nothing', async t => {
  const calls = [];
  const free = runnerWith(defaultLimits(), adapterFor(settledReview, calls));
  t.after(() => free.close());
  const unlimited = free.start(input());
  assert.equal(unlimited.maxModelCalls, 0);
  assert.equal((await waitForState(free, unlimited.id, 'completed')).callsUsed, 2);

  const fromSettings = runnerWith({ ...defaultLimits(), maxModelCalls: 1 }, adapterFor(settledReview));
  t.after(() => fromSettings.close());
  const inherited = fromSettings.start(input());
  assert.equal(inherited.maxModelCalls, 1);
  await waitForState(fromSettings, inherited.id, 'budget-reached');
  const overridden = fromSettings.start(input({ maxModelCalls: 0 }));
  assert.equal(overridden.maxModelCalls, 0);
  await waitForState(fromSettings, overridden.id, 'completed');
  assert.throws(() => fromSettings.start(input({ maxModelCalls: 501 })), /0 \(no cap\) to 500/);

  // Source plan provided, two reviewers, budget 1: the whole parallel round does not fit, so nothing starts.
  const two = runnerWith(defaultLimits(), adapterFor(settledReview));
  t.after(() => two.close());
  const batch = two.start(input({ source: '# Existing plan\n\nText.', reviewers: [{ provider: 'codex' }, { provider: 'agy' }], maxModelCalls: 1 }));
  const stopped = await waitForState(two, batch.id, 'budget-reached');
  assert.equal(stopped.callsUsed, 0);
  assert.equal(stopped.consensus.budgetPause.needed, 2);
});

test('reference files: count and total size follow settings and quote the limit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mba-limits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'a.md'), 'a'.repeat(100));
  await writeFile(join(root, 'b.md'), 'b'.repeat(100));
  await writeFile(join(root, 'c.md'), 'c'.repeat(100));
  await assert.rejects(linkWorkspace({ root, files: ['a.md', 'b.md', 'c.md'] }, { referenceFilesMax: 2 }), /Select up to 2 reference files \(Settings → Limits\)/);
  const ok = await linkWorkspace({ root, files: ['a.md', 'b.md'] }, { referenceFilesMax: 2 });
  assert.equal(ok.refs.length, 2);
  // Defaults when no limits are supplied: 25 files.
  await assert.rejects(linkWorkspace({ root, files: Array.from({ length: 26 }, (_, i) => `f${i}.md`) }), /Select up to 25 reference files/);
  // Total context budget: two 20 KiB files exceed a 16 KiB total.
  await writeFile(join(root, 'big1.md'), 'x'.repeat(20 * 1024));
  await writeFile(join(root, 'big2.md'), 'y'.repeat(20 * 1024));
  await assert.rejects(linkWorkspace({ root, files: ['big1.md'] }, { referenceContextKiB: 16 }), /16 KiB \(Settings → Limits\)/);
  const wide = await linkWorkspace({ root, files: ['big1.md', 'big2.md'] }, { referenceContextKiB: 64 });
  assert.equal(wide.refs.length, 2);
});

test('artifact size limit follows settings', async t => {
  const runner = runnerWith({ ...defaultLimits(), artifactMaxKiB: 64 }, adapterFor(settledReview));
  t.after(() => runner.close());
  assert.throws(
    () => runner.start(input({ source: '# Big\n\n' + 'x'.repeat(65 * 1024) })),
    /fit within 64 KiB \(Settings → Limits\)/,
  );
});

test('estimate: uses configured clarify turns and shows the budget when set', () => {
  const base = { strategy: 'consensus', maxRounds: 2, author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }] };
  assert.equal(estimateCalls({ ...base, clarify: true, clarifyTurns: 9 }).calls, 9 + 1 + 2 * 2);
  assert.equal(estimateCalls({ ...base, clarify: true }).calls, 5 + 1 + 2 * 2, 'default stays 5');
  const withBudget = estimateCalls({ ...base, budget: 20 });
  assert.equal(describeEstimate(withBudget), 'Up to 5 model calls (budget 20).');
  assert.equal(describeEstimate(estimateCalls({ ...base, budget: 0 })), 'Up to 5 model calls.');
});
