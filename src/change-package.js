// Phase 4 (gated, default off): the reviewer "change package" for returning reviewers in round 2+.
// One pure function renders the package, so the runtime, `usage-report.mjs --replay` and `review-ab.mjs` all agree.
import { computeLineDiff } from '../public/markdown-diff.js';

export const PACKAGE_MAX_RATIO = 0.6;

// A provider is eligible only after a one-time hand check that it can read the run-context folder in restricted live
// mode (the reviewer must be able to open the folder; check it by hand with that provider). Flip a constant to true
// only after that check.
export const packageProviders = { claude: false, codex: false, agy: false };

const headingPattern = /^(#{1,6})\s+(\S.*?)\s*#*\s*$/;
const fencePattern = /^\s{0,3}(`{3,}|~{3,})/;

function stepFence(state, line) {
  const match = fencePattern.exec(line);
  if (!match) return;
  const marker = match[1];
  if (!state.open) state.open = { char: marker[0], length: marker.length };
  else if (marker[0] === state.open.char && marker.length >= state.open.length && !line.slice(match[0].length).trim()) state.open = null;
}

function headingOf(state, line) {
  if (state.open) return null;
  const match = headingPattern.exec(line);
  return match ? `${match[1]} ${match[2]}` : null;
}

const label = heading => heading ?? '(before the first heading)';

/**
 * Walks the unfolded diff in order, tracking the current heading and code-fence state separately for the old side
 * (del + same) and the new side (add + same). Headings inside fences are ignored.
 */
export function outlineOf(prevText, planText) {
  const { rows } = computeLineDiff(prevText, planText, { contextLines: Infinity });
  const oldSide = { open: null };
  const newSide = { open: null };
  let oldHeading = null;
  let newHeading = null;
  const changed = [];
  const removed = [];
  const added = [];
  const newHeadings = new Set();
  const mark = heading => { if (!changed.includes(heading)) changed.push(heading); };
  for (const row of rows) {
    if (row.type === 'same') {
      const oh = headingOf(oldSide, row.text);
      const nh = headingOf(newSide, row.text);
      stepFence(oldSide, row.text);
      stepFence(newSide, row.text);
      if (oh) oldHeading = oh;
      if (nh) { newHeading = nh; newHeadings.add(nh); }
    } else if (row.type === 'del') {
      const oh = headingOf(oldSide, row.text);
      stepFence(oldSide, row.text);
      if (oh) { oldHeading = oh; removed.push(oh); }
      mark(label(oldHeading));
    } else if (row.type === 'add') {
      const nh = headingOf(newSide, row.text);
      stepFence(newSide, row.text);
      if (nh) { newHeading = nh; newHeadings.add(nh); added.push(nh); }
      mark(label(newHeading));
    }
  }
  const unchanged = [...newHeadings].filter(heading => !changed.includes(heading)).length;
  return {
    changed,
    removed,
    addedHeadings: added,
    unchangedHeadings: unchanged,
    addedLines: rows.filter(row => row.type === 'add').length,
    removedLines: rows.filter(row => row.type === 'del').length,
  };
}

/** Renders the package: line diff (one context line), outline and the path of the full current plan. */
export function buildChangePackage(prevPlan, plan, planPath) {
  const prevText = typeof prevPlan === 'string' ? prevPlan : prevPlan?.text ?? '';
  const planText = typeof plan === 'string' ? plan : plan?.text ?? '';
  const prevVersion = typeof prevPlan === 'object' ? prevPlan?.version : undefined;
  const version = typeof plan === 'object' ? plan?.version : undefined;
  const outline = outlineOf(prevText, planText);
  const { rows } = computeLineDiff(prevText, planText, { contextLines: 1 });
  const lines = [];
  lines.push(`Change package: Plan${version ? ` v${version}` : ''} against the plan you reviewed last round${prevVersion ? ` (v${prevVersion})` : ''}.`);
  lines.push(planPath
    ? `The full current plan is the file ${planPath}. Read it for any section you need; this package lists every added and removed line.`
    : 'You already hold the plan you reviewed last round; this package lists every added and removed line against it.');
  lines.push('');
  lines.push('Sections with changes:');
  lines.push(...(outline.changed.length ? outline.changed.map(heading => `- ${heading}`) : ['- (none)']));
  lines.push('Removed headings:');
  lines.push(...(outline.removed.length ? outline.removed.map(heading => `- ${heading}`) : ['- (none)']));
  lines.push(`Unchanged headings: ${outline.unchangedHeadings}`);
  lines.push('');
  lines.push('Line diff (- removed, + added, one unchanged line of context):');
  for (const row of rows) {
    if (row.type === 'add') lines.push(`+${row.text}`);
    else if (row.type === 'del') lines.push(`-${row.text}`);
    else if (row.type === 'same') lines.push(` ${row.text}`);
    else lines.push(`… ${row.count} unchanged lines`);
  }
  return lines.join('\n');
}

/** Package text plus its size ratio against the inline plan. */
export function packageStats(prevPlan, plan, planPath) {
  const text = buildChangePackage(prevPlan, plan, planPath);
  const planText = typeof plan === 'string' ? plan : plan?.text ?? '';
  const bytes = Buffer.byteLength(text);
  const inline = Buffer.byteLength(planText);
  return { text, bytes, inlineBytes: inline, ratio: inline > 0 ? bytes / inline : Infinity };
}

/**
 * Decides how one reviewer call receives the plan. The plan goes inline unless every condition for the package holds.
 * Returns { mode: 'inline' | 'package', reason }.
 */
export function decidePlanMode({ enabled, round, returning, unrestricted, liveAccess, provider, hasPrevPlan, ratio, eligible = packageProviders }) {
  if (!enabled) return { mode: 'inline', reason: 'disabled' };
  if (!(round > 1)) return { mode: 'inline', reason: 'round-1' };
  if (!hasPrevPlan) return { mode: 'inline', reason: 'no-previous-plan' };
  if (!returning) return { mode: 'inline', reason: 'not-returning' };
  if (unrestricted) return { mode: 'inline', reason: 'unrestricted' };
  if (!liveAccess) return { mode: 'inline', reason: 'no-live-access' };
  if (!eligible[provider]) return { mode: 'inline', reason: 'provider-not-eligible' };
  if (!(ratio <= PACKAGE_MAX_RATIO)) return { mode: 'inline', reason: 'ratio' };
  return { mode: 'package', reason: 'ok' };
}
