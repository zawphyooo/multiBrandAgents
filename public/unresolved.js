// Collects the points that kept a consensus run from settling: for each reviewer whose latest
// review did not settle, its blocking findings and disagreements, with plan sections they point at.
// Pure functions (no DOM) so they can be unit-tested.

const severityPattern = /\[(critical|blocker|high|medium|low)\]|\b(critical|blocker|high|medium|low)\s*(?:severity|priority)?\s*[:—-]/i;
const noneText = /^(?:none\b|no\s+(?:blocking|disagreements?)\b|n\/a\b|0\b|aligned\b)/i;

// Splits a Markdown section into its top-level list items (continuation lines stay with their item).
export function splitItems(markdown) {
  const text = typeof markdown === 'string' ? markdown.trim() : '';
  if (!text || noneText.test(text.replace(/^[-*>\s]+/, ''))) return [];
  const lines = text.split(/\r?\n/);
  const items = [];
  let current = null;
  for (const line of lines) {
    const top = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    const heading = /^#{3,6}\s+(.*)$/.exec(line);
    if (top || heading) {
      if (current) items.push(current);
      current = [(top ?? heading)[1]];
    } else if (current) {
      current.push(line);
    } else if (line.trim()) {
      current = [line];
    }
  }
  if (current) items.push(current);
  return items
    .map(parts => parts.join('\n').trim())
    .filter(item => item && !noneText.test(item));
}

export function severityOf(text) {
  const match = severityPattern.exec(text ?? '');
  const value = (match?.[1] ?? match?.[2] ?? '').toLowerCase();
  if (value === 'critical' || value === 'blocker') return 'critical';
  return ['high', 'medium', 'low'].includes(value) ? value : '';
}

// Plan headings with their section number (if any) and body, for linking references.
export function planSections(planText) {
  const lines = (planText ?? '').split(/\r?\n/);
  const sections = [];
  lines.forEach((line, index) => {
    const match = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) return;
    const title = match[2].trim();
    const number = /^(\d+(?:\.\d+)*)[.)]?\s/.exec(title)?.[1];
    sections.push({ title, number, line: index });
  });
  sections.forEach((section, i) => {
    const end = sections[i + 1]?.line ?? lines.length;
    section.excerpt = lines.slice(section.line + 1, end).join('\n').trim().slice(0, 600);
  });
  return sections;
}

// Finds plan sections an item refers to: "§6", "Section 6.2", "(section 4)" or a heading title quoted in the text.
export function linkSections(itemText, sections) {
  const text = itemText ?? '';
  const found = new Map();
  const numberRefs = text.matchAll(/(?:§\s*|\bsections?\s+|\bsec\.\s*)(\d+(?:\.\d+)*)/gi);
  for (const [, number] of numberRefs) {
    const exact = sections.find(s => s.number === number) ??
      sections.find(s => s.number && number.startsWith(s.number + '.'));
    if (exact) found.set(exact.line, exact);
  }
  const lower = text.toLowerCase();
  for (const section of sections) {
    const bare = section.title.replace(/^\d+(?:\.\d+)*[.)]?\s*/, '').toLowerCase();
    if (bare.length >= 6 && lower.includes(bare)) found.set(section.line, section);
  }
  return [...found.values()].slice(0, 4);
}

export function collectUnresolved(run) {
  if (run?.mode === 'implement') {
    // Implement runs: the outstanding findings of the latest review batch, judged against the settled plan.
    const rounds = run.implement?.rounds ?? [];
    const round = [...rounds].reverse().find(r => r.batches?.length);
    if (!round) return { round: 0, planVersion: undefined, reviewers: [], total: 0 };
    return collectFrom({ round: round.round, reviews: round.batches.at(-1).reviews ?? [] }, run.implement.plan);
  }
  const consensus = run?.consensus;
  const lastRound = consensus?.rounds?.at(-1);
  if (!lastRound) return { round: 0, planVersion: undefined, reviewers: [], total: 0 };
  const plan = consensus.plans?.find(p => p.version === lastRound.planVersion) ?? consensus.plans?.at(-1);
  return collectFrom(lastRound, plan);
}

function collectFrom(lastRound, plan) {
  const sections = planSections(plan?.text);
  const reviewers = (lastRound.reviews ?? [])
    .filter(review => review.state === 'completed' && review.settled !== true)
    .map(review => {
      const findings = splitItems(review.blockingSection).map(text => ({
        kind: 'finding',
        text,
        severity: severityOf(text),
        sections: linkSections(text, sections),
      }));
      const disagreements = splitItems(review.disagreementsSection).map(text => ({
        kind: 'disagreement',
        text,
        severity: severityOf(text),
        sections: linkSections(text, sections),
      }));
      return {
        slotId: review.slotId,
        label: review.label ?? review.provider,
        summary: review.summary ?? '',
        blockingCount: review.blockingCount,
        reviewText: review.artifact?.text ?? '',
        items: [...findings, ...disagreements],
      };
    });
  return {
    round: lastRound.round,
    planVersion: plan?.version,
    reviewers,
    total: reviewers.reduce((sum, r) => sum + r.items.length, 0),
  };
}
