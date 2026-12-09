// Pure model of what a run will execute, derived from the effective composer selection. No DOM and no requests: the page
// renders it as an ordered list with a nested parallel reviewer list and one repeat boundary, and the call estimate reads the
// same snapshot (see currentSelection() in app.js), so the two always agree.

const isModel = provider => Boolean(provider) && provider !== 'manual';
const who = entry => (!entry?.provider ? { missing: true } : entry.provider === 'manual' ? { manual: true } : { provider: entry.provider });

/**
 * previewModel(selection) -> { items: [...], calls }
 * item: { id, role, who?, source?, rounds?, reviewers?, revise? }
 *  - role: 'clarify' | 'brief' | 'draft' | 'input' | 'review' | 'revise' | 'loop'
 *  - who: { provider } | { manual: true } (Paste Markdown) | { missing: true } (a placeholder) | undefined (no model)
 *  - input items carry source 'paste' | 'linked'
 * selection (from currentSelection): { strategy, existing, source, clarify, maxRounds, author, reviewers, mode, steps }
 */
export function previewModel(selection = {}) {
  const items = [];
  if (selection.strategy === 'classic') {
    const steps = selection.steps ?? [];
    const mode = selection.mode ?? (selection.existing ? 'review' : 'workflow');
    if (mode !== 'workflow') items.push({ id: 'input', role: 'input', source: selection.source ?? 'paste' });
    const roles = mode === 'workflow' ? ['draft', 'review', 'revise'] : mode === 'review-revise' ? ['review', 'revise'] : ['review'];
    roles.forEach((role, index) => items.push({ id: `step-${index}`, role, who: who(steps[index]) }));
    return { items, calls: steps.filter(step => isModel(step?.provider)).length };
  }
  const author = who(selection.author);
  if (selection.existing) items.push({ id: 'input', role: 'input', source: selection.source ?? 'paste' });
  else {
    if (selection.clarify) {
      items.push({ id: 'clarify', role: 'clarify', who: author });
      items.push({ id: 'brief', role: 'brief' });
    }
    items.push({ id: 'draft', role: 'draft', who: author });
  }
  const reviewers = (selection.reviewers ?? []).map((entry, index) => ({ id: `reviewer-${index}`, who: who(entry) }));
  items.push({
    id: 'loop', role: 'loop', rounds: Math.max(1, Number(selection.maxRounds) || 1),
    reviewers: reviewers.length ? reviewers : [{ id: 'reviewer-none', who: { missing: true } }],
    revise: { id: 'revise', who: author },
  });
  return { items };
}

/** Stable fingerprint: the page repaints the preview only when this changes (typing in the prompt does not). */
export const previewSig = (model, language = '') => `${language}|${JSON.stringify(model)}`;
