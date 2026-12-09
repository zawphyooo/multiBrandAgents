import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateCalls } from '../public/estimate.js';
import { previewModel, previewSig } from '../public/run-preview.js';

const consensus = (patch = {}) => ({
  strategy: 'consensus', existing: false, source: 'paste', clarify: true, maxRounds: 3, clarifyTurns: 5, budget: 0,
  author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }, { provider: 'agy' }], ...patch,
});
const roles = model => model.items.map(item => item.role);
// Model calls the preview implies for a consensus run, to compare with the estimate that reads the same snapshot.
function previewCalls(model, { clarifyTurns = 5 } = {}) {
  let calls = 0;
  for (const item of model.items) {
    if (item.role === 'clarify' && item.who.provider) calls += clarifyTurns;
    else if (item.role === 'draft' && item.who?.provider) calls += 1;
    else if (item.role === 'loop') {
      calls += item.rounds * (item.reviewers.filter(reviewer => reviewer.who.provider).length + (item.revise.who.provider ? 1 : 0));
    }
  }
  return calls;
}

test('new draft with clarification: clarify, brief, draft, then one repeat boundary with parallel reviewers and a revision', () => {
  const model = previewModel(consensus());
  assert.deepEqual(roles(model), ['clarify', 'brief', 'draft', 'loop']);
  const loop = model.items.at(-1);
  assert.equal(loop.rounds, 3);
  assert.deepEqual(loop.reviewers.map(reviewer => reviewer.who.provider), ['codex', 'agy']);
  assert.equal(loop.revise.who.provider, 'claude');
  assert.equal(model.items.filter(item => item.role === 'loop').length, 1, 'exactly one repeat boundary');
});

test('switching modes removes inapplicable stages immediately', () => {
  assert.deepEqual(roles(previewModel(consensus({ clarify: false }))), ['draft', 'loop']);
  assert.deepEqual(roles(previewModel(consensus({ existing: true, clarify: false }))), ['input', 'loop']);
  assert.equal(previewModel(consensus({ existing: true, source: 'linked' })).items[0].source, 'linked');
  assert.equal(previewModel(consensus({ existing: true, source: 'paste' })).items[0].source, 'paste');
  const classic = (mode, steps, existing = mode !== 'workflow') => previewModel({ strategy: 'classic', existing, mode, source: 'paste', steps: steps.map(provider => ({ provider })) });
  assert.deepEqual(roles(classic('workflow', ['claude', 'codex', 'claude'])), ['draft', 'review', 'revise']);
  assert.deepEqual(roles(classic('review-revise', ['codex', 'claude'])), ['input', 'review', 'revise']);
  assert.deepEqual(roles(classic('review', ['codex'])), ['input', 'review']);
});

test('manual participants and missing selections get their own markers', () => {
  const model = previewModel(consensus({ author: { provider: 'manual' }, reviewers: [{ provider: 'manual' }] }));
  assert.deepEqual(model.items.find(item => item.role === 'draft').who, { manual: true });
  assert.deepEqual(model.items.at(-1).reviewers[0].who, { manual: true });
  const missing = previewModel(consensus({ author: { provider: '' }, reviewers: [] }));
  assert.deepEqual(missing.items.find(item => item.role === 'draft').who, { missing: true });
  assert.deepEqual(missing.items.at(-1).reviewers, [{ id: 'reviewer-none', who: { missing: true } }]);
  assert.deepEqual(previewModel({ strategy: 'classic', mode: 'review', existing: true, steps: [{ provider: '' }] }).items.at(-1).who, { missing: true });
});

test('the preview and the call estimate agree for the same snapshot', () => {
  for (const patch of [{}, { clarify: false }, { existing: true, clarify: false }, { maxRounds: 1 }, { reviewers: [{ provider: 'manual' }, { provider: 'codex' }] }, { author: { provider: 'manual' } }]) {
    const selection = consensus(patch);
    const model = previewModel(selection);
    assert.equal(previewCalls(model), estimateCalls(selection).calls, JSON.stringify(patch));
  }
  for (const [mode, steps] of [['workflow', ['claude', 'manual', 'codex']], ['review-revise', ['codex', 'claude']], ['review', ['codex']]]) {
    const selection = { strategy: 'classic', mode, existing: mode !== 'workflow', steps: steps.map(provider => ({ provider })) };
    assert.equal(previewModel(selection).calls, estimateCalls(selection).calls, mode);
  }
});

test('previewSig ignores unrelated typing but reacts to the selection and the language', () => {
  const a = previewSig(previewModel(consensus()), 'en');
  assert.equal(a, previewSig(previewModel({ ...consensus(), prompt: 'typing more words', budget: 9 }), 'en'), 'the prompt text and the budget are not part of the preview');
  assert.notEqual(a, previewSig(previewModel(consensus({ maxRounds: 4 })), 'en'));
  assert.notEqual(a, previewSig(previewModel(consensus()), 'my'));
  assert.notEqual(a, previewSig(previewModel(consensus({ clarify: false })), 'en'));
});
