import { t, tn } from './i18n.js';

// Upper bound on model calls for a run, computed from the current form choices.
// Manual (paste) steps make no model call and are not counted. No prices are modelled.
export const clarifyMaxTurns = 5; // default; the real value comes from Settings -> Limits (src/consensus.js has the same default)

const isModelCall = provider => Boolean(provider) && provider !== 'manual';

/**
 * @param {object} input
 * @param {'consensus'|'classic'} input.strategy
 * @param {boolean} [input.existing]  starting from an existing plan (no draft, no clarify)
 * @param {boolean} [input.clarify]
 * @param {number} [input.maxRounds]
 * @param {number} [input.clarifyTurns]  configured clarifying turns (Settings -> Limits)
 * @param {number} [input.budget]  model call budget for the run (0 or absent = no cap)
 * @param {{provider:string}} [input.author]
 * @param {{provider:string}[]} [input.reviewers]
 * @param {{provider:string}[]} [input.steps]  classic single-pass steps actually used
 * @param {(provider:string)=>boolean} [input.perToken]
 */
export function estimateCalls({
  strategy = 'consensus',
  existing = false,
  clarify = false,
  maxRounds = 3,
  clarifyTurns = clarifyMaxTurns,
  budget = 0,
  author,
  reviewers = [],
  steps = [],
  perToken = () => false,
} = {}) {
  let calls = 0;
  const used = [];
  if (strategy === 'consensus') {
    const rounds = Math.max(0, Number(maxRounds) || 0);
    const reviewerCalls = reviewers.filter(item => isModelCall(item.provider)).length;
    const authorCalls = isModelCall(author?.provider) ? 1 : 0;
    if (!existing) {
      if (clarify) calls += authorCalls * clarifyTurns;
      calls += authorCalls; // Plan v1 draft
    }
    calls += rounds * (reviewerCalls + authorCalls); // each round: all reviewers, then one revision
    used.push(author?.provider, ...reviewers.map(item => item.provider));
  } else {
    calls = steps.filter(item => isModelCall(item.provider)).length;
    used.push(...steps.map(item => item.provider));
  }
  const billed = [...new Set(used.filter(isModelCall).filter(perToken))];
  return { calls, budget: Number(budget) > 0 ? Number(budget) : 0, billedProviders: billed, perToken: billed.length > 0 };
}

export function describeEstimate(estimate, nameOf = id => id) {
  const base = tn('estimate.calls', estimate.calls) + (estimate.budget ? t('estimate.budget', { budget: estimate.budget }) : '');
  if (!estimate.perToken) return t('estimate.sentence', { text: base });
  return t('estimate.billed', { base, names: estimate.billedProviders.map(nameOf).join(', ') });
}
