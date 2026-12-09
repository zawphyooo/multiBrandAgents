import test from 'node:test';
import assert from 'node:assert/strict';
import { invocation } from '../src/providers.js';
import { validateRunOverrides } from '../src/settings.js';
import { buildResumedReviewPrompt } from '../src/consensus.js';
import { buildChangePackage } from '../src/change-package.js';

const id = '01a25608-1620-7582-9086-1ab81a302757';

test('resume: sessions stay ephemeral unless asked to persist', () => {
  assert.ok(invocation('claude', 'p', '/f', { unrestricted: true }).args.includes('--no-session-persistence'));
  assert.ok(invocation('codex', 'p', '/f', {}).args.includes('--ephemeral'));
  assert.ok(!invocation('claude', 'p', '/f', { unrestricted: true, persistSession: true }).args.includes('--no-session-persistence'));
  assert.ok(!invocation('codex', 'p', '/f', { persistSession: true }).args.includes('--ephemeral'));
});

test('resume: each CLI gets its own resume form', () => {
  const claude = invocation('claude', 'p', '/f', { unrestricted: true, resumeSessionId: id }).args;
  assert.deepEqual(claude.slice(claude.indexOf('--resume'), claude.indexOf('--resume') + 2), ['--resume', id]);
  const codex = invocation('codex', 'p', '/f', { resumeSessionId: id, model: 'gpt-x' }).args;
  assert.deepEqual(codex.slice(0, 3), ['exec', 'resume', id]);
  assert.ok(codex.includes('sandbox_mode="read-only"'));
  assert.ok(!codex.includes('--sandbox') && !codex.includes('--ephemeral'));
  assert.equal(codex.at(-1), '-');
  const codexOpen = invocation('codex', 'p', '/f', { resumeSessionId: id, unrestricted: true }).args;
  assert.ok(codexOpen.includes('sandbox_mode="danger-full-access"'));
  const agy = invocation('agy', 'p', '/f', { resumeSessionId: id }).args;
  assert.deepEqual(agy.slice(-2), ['--conversation', id]);
});

test('resume: session ids are validated', () => {
  assert.throws(() => invocation('claude', 'p', '/f', { resumeSessionId: '--dangerous' }), /Invalid session id/);
  assert.throws(() => invocation('codex', 'p', '/f', { resumeSessionId: 'a b' }), /Invalid session id/);
});

test('resume: run override is a boolean, off unless true', () => {
  assert.deepEqual(validateRunOverrides({ resumeReviewers: true }), { resumeReviewers: true });
  assert.equal(validateRunOverrides({ resumeReviewers: false }), undefined);
  assert.throws(() => validateRunOverrides({ resumeReviewers: 'yes' }), /Resume reviewer sessions/);
});

test('resume: prompt sends the diff and other reviews, not the full plan or own review', () => {
  const prev = { version: 1, text: '# P\n\n## A\nold line\n', hash: 'a'.repeat(64) };
  const cur = { version: 2, text: '# P\n\n## A\nnew line\n', hash: 'b'.repeat(64) };
  const diff = buildChangePackage(prev, cur, null);
  assert.match(diff, /You already hold the plan/);
  const prompt = buildResumedReviewPrompt({
    round: 2, maxRounds: 2, reviewerLabel: 'Codex', currentPlan: cur, previousPlan: prev, slotId: 'r1', planDiff: diff,
    previousRounds: [{ round: 1, reviews: [
      { slotId: 'r1', label: 'Codex', verdict: 'NEEDS_REVISION', artifact: { text: 'MY OWN REVIEW' } },
      { slotId: 'r0', label: 'Claude', verdict: 'SETTLED', artifact: { text: 'OTHER REVIEW' } },
    ], revision: { resolutionNotes: 'NOTES' } }],
  });
  assert.match(prompt, /\+new line/);
  assert.match(prompt, /-old line/);
  assert.match(prompt, /OTHER REVIEW/);
  assert.match(prompt, /NOTES/);
  assert.doesNotMatch(prompt, /MY OWN REVIEW/);
  assert.match(prompt, /VERDICT: SETTLED \| NEEDS_REVISION/);
});
