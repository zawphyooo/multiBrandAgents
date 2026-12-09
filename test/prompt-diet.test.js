import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildConsensusRevisePrompt,
  buildConsensusReviewPrompt,
  buildInitialPlanPrompt,
  hasLiveAccess,
  isReturningReviewer,
} from '../src/consensus.js';
import { Runner } from '../src/runner.js';
import { defaultLimits, validateSettings } from '../src/settings.js';

const plan = { version: 2, hash: 'a'.repeat(64), text: '# Plan\n\nbody' };
const scopeLine = 'You are a fresh session.';
const baseReview = { taskPrompt: 't', context: '', maxRounds: 3, reviewerLabel: 'R', currentPlan: plan };
const prevRound = { round: 1, reviews: [{ label: 'R', verdict: 'NEEDS_REVISION', artifact: { text: 'old review' } }], revision: { resolutionNotes: 'notes' } };

test('draft prompt asks for a size target, no restating and path:line citations', () => {
  const prompt = buildInitialPlanPrompt({ prompt: 'p', context: '', planTargetBytes: 32 * 1024 });
  assert.match(prompt, /Target at most ~32 KB/);
  assert.match(prompt, /Do not restate the task and do not duplicate detail/);
  assert.match(prompt, /Cite `path:line` for claims about existing code/);
  assert.match(buildInitialPlanPrompt({ prompt: 'p', context: '' }), /~48 KB/);
});

test('revise prompt carries the single size rule, stable edits and suggestion handling; the output contract is unchanged', () => {
  const prompt = buildConsensusRevisePrompt({ taskPrompt: 't', context: '', round: 1, currentPlan: plan, reviews: [], planTargetBytes: 48 * 1024 });
  assert.match(prompt, /plan target is 48 KB\. If the current plan is at or under it, keep the revision at or under it\./);
  assert.match(prompt, /must not be larger than the current plan/);
  assert.match(prompt, /exceed by the minimum and say so in one line of the Resolution Notes/);
  assert.match(prompt, /Never drop a required specification to save space/);
  assert.match(prompt, /byte-for-byte identical, with the same headings, numbering and order/);
  assert.match(prompt, /adopt one only if it simplifies or shortens the plan; otherwise decline it in one line/);
  assert.ok(prompt.includes('<<<RESOLUTION_NOTES>>>') && prompt.includes('<<<REVISED_PLAN>>>') && prompt.includes('<<<END_REVISED_PLAN>>>'));
  const withBrief = buildConsensusRevisePrompt({ taskPrompt: 't', context: '', round: 1, currentPlan: plan, reviews: [], brief: 'b' });
  assert.match(withBrief, /\n5\. Size:/);
});

test('review prompt: size rules in every round; the scope line only for returning reviewers in round 2+', () => {
  const r1 = buildConsensusReviewPrompt({ ...baseReview, round: 1, returning: true });
  assert.match(r1, /Keep the review under ~6 KB/);
  assert.match(r1, /name sections to cut under Non-Blocking Suggestions/);
  assert.ok(!r1.includes(scopeLine), 'round 1 never gets the scope line');
  const fresh = buildConsensusReviewPrompt({ ...baseReview, round: 2, previousRounds: [prevRound], returning: false });
  assert.ok(!fresh.includes(scopeLine));
  const back = buildConsensusReviewPrompt({ ...baseReview, round: 2, previousRounds: [prevRound], returning: true, liveReadOnly: true, workspaceRoot: '/repo' });
  assert.match(back, /Start with the prior findings and the sections the resolution notes say changed/);
  assert.match(back, /Skip re-auditing unrelated sections/);
  assert.match(back, /The repository may have changed: verify against the current files/);
});

test('without live access the scope line uses the enclosed-material wording; liveReadOnly without a workspace root counts as no access', () => {
  for (const args of [{}, { liveReadOnly: true }, { liveReadOnly: true, folders: [{ name: 'a', root: '/a', live: false }, { name: 'b', root: '/b', live: false }] }]) {
    const prompt = buildConsensusReviewPrompt({ ...baseReview, round: 2, previousRounds: [prevRound], returning: true, ...args });
    assert.match(prompt, /Re-check against the enclosed material every claim/);
    assert.ok(!/repository may have changed|current files/.test(prompt));
    assert.equal(hasLiveAccess(args.liveReadOnly, undefined, args.folders), false);
  }
  assert.equal(hasLiveAccess(true, '/repo', []), true);
  assert.equal(hasLiveAccess(false, undefined, [{ live: true }, { live: false }]), true);
});

test('isReturningReviewer: same slot item completed by the same provider and explicit model with its own output', () => {
  const prev = { state: 'completed', provider: 'codex', model: 'gpt-x', artifact: { source: 'codex' } };
  const cur = { provider: 'codex', model: 'gpt-x' };
  assert.equal(isReturningReviewer(prev, cur), true);
  assert.equal(isReturningReviewer({ ...prev, artifact: { source: 'codex (user accepted)' } }, cur), true);
  assert.equal(isReturningReviewer({ ...prev, artifact: { source: 'manual' } }, cur), false, 'manual import');
  assert.equal(isReturningReviewer({ ...prev, state: 'failed' }, cur), false);
  assert.equal(isReturningReviewer(prev, { ...cur, provider: 'agy' }), false);
  assert.equal(isReturningReviewer(prev, { ...cur, model: 'other' }), false);
  assert.equal(isReturningReviewer({ ...prev, model: '' }, { ...cur, model: '' }), false, 'two empty models never count');
  assert.equal(isReturningReviewer({ ...prev, model: undefined }, cur), false);
  assert.equal(isReturningReviewer(undefined, cur), false);
});

const review = settled => `# Peer Review\n\nVERDICT: ${settled ? 'SETTLED' : 'NEEDS_REVISION'}\nBLOCKING_FINDINGS: ${settled ? 0 : 1}\nSUMMARY: s\n\n## Blocking Findings\n${settled ? 'None — ready to settle.' : '- **[High] x**: fix'}`;
const revision = '<<<RESOLUTION_NOTES>>>\nnotes\n<<<END_RESOLUTION_NOTES>>>\n<<<REVISED_PLAN>>>\n# Revised\n\nA revised plan with enough text to count as markdown.\n<<<END_REVISED_PLAN>>>';
async function waitFor(runner, id, states) {
  const wanted = Array.isArray(states) ? states : [states];
  for (let n = 0; n < 600; n++) {
    const run = runner.get(id);
    if (wanted.includes(run.state)) return run;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`expected ${wanted}, got ${runner.get(id).state}`);
}

test('runner: scope line flows through rounds; a one-round swap on retry is not a persistent replacement', async t => {
  const seen = [];
  let failNext = true;
  const runner = new Runner(':memory:', async (provider, { prompt }) => {
    if (prompt.includes('consolidating Round')) return { state: 'completed', text: revision };
    const round = Number(prompt.match(/Peer Review — Round (\d+)/)?.[1] ?? 0);
    seen.push({ provider, round, scoped: prompt.includes(scopeLine) });
    if (round === 2 && provider === 'codex' && failNext) { failNext = false; return { state: 'failed', message: 'x' }; }
    return { state: 'completed', text: review(round >= 5), telemetry: { v: 2, durationMs: 1, usage: { inputTokens: 1 } } };
  });
  t.after(() => runner.close());
  const started = runner.start({
    mode: 'consensus', source: '# Plan\n\nSome real plan content that is long enough to start.', author: { provider: 'claude', model: 'm' },
    reviewers: [{ provider: 'codex', model: 'gpt-x' }, { provider: 'agy', model: 'gem' }], maxRounds: 5,
  });
  await waitFor(runner, started.id, 'failed');
  runner.resumeConsensus(started.id, { slotId: 'r0', provider: 'claude', model: 'opus' });
  await waitFor(runner, started.id, 'completed');
  const scoped = (round, provider) => seen.find(item => item.round === round && item.provider === provider && item.scoped !== undefined)?.scoped;
  assert.equal(seen.filter(item => item.round === 1).every(item => !item.scoped), true, 'round 1 has no scope line');
  assert.equal(seen.find(item => item.round === 2 && item.provider === 'agy').scoped, true, 'unswapped slot is returning from round 2');
  assert.equal(seen.find(item => item.round === 2 && item.provider === 'claude').scoped, false, 'swapped slot is not returning in round 2');
  assert.equal(seen.find(item => item.round === 3 && item.provider === 'codex').scoped, false, 'the swap was for one round only: round 3 runs the configured reviewer, whose prior item was the swap');
  assert.equal(seen.find(item => item.round === 4 && item.provider === 'codex').scoped, true, 'back to returning once the previous round matches');
  assert.equal(scoped(1, 'codex'), false);
});

test('runner: an empty model never counts as returning, and old runs resume with the default plan target', async t => {
  const prompts = [];
  const runner = new Runner(':memory:', async (provider, { prompt }) => {
    prompts.push(prompt);
    if (prompt.includes('consolidating Round')) return { state: 'completed', text: revision };
    return { state: 'completed', text: review(prompts.length > 4) };
  });
  t.after(() => runner.close());
  const started = runner.start({ mode: 'consensus', source: '# Plan\n\nSome real plan content that is long enough to start.', author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }], maxRounds: 2 });
  const done = await waitFor(runner, started.id, ['unsettled', 'completed']);
  assert.ok(prompts.every(prompt => !prompt.includes(scopeLine)));
  assert.equal(done.limits.planTargetKiB, 48);
  // A run stored before Phase 2 has no planTargetKiB: the default still applies.
  const old = runner.get(started.id);
  delete old.limits.planTargetKiB;
  old.state = 'failed';
  old.consensus.stage = 'revising';
  old.consensus.rounds.at(-1).revision = { targetVersion: 3, provider: 'claude', state: 'failed' };
  old.consensus.maxRounds = 5;
  runner.save(old);
  runner.resumeConsensus(started.id, {});
  await waitFor(runner, started.id, ['unsettled', 'completed', 'failed']);
  assert.match(prompts.at(-2) + prompts.at(-1), /plan target is 48 KB/);
});

test('settings: planTargetKiB defaults to 48, round-trips and rejects out-of-range values', () => {
  assert.equal(defaultLimits().planTargetKiB, 48);
  assert.equal(validateSettings({ limits: { planTargetKiB: 96 } }).limits.planTargetKiB, 96);
  assert.equal(validateSettings({}).limits.planTargetKiB, 48);
  assert.throws(() => validateSettings({ limits: { planTargetKiB: 7 } }), /limits\.planTargetKiB must be a whole number from 8 to 512/);
  assert.throws(() => validateSettings({ limits: { planTargetKiB: 513 } }), /limits\.planTargetKiB/);
});
