#!/usr/bin/env node
// Read-only usage report over recorded runs (plans/context-window-plan.md, Phase 1).
//   node scripts/usage-report.mjs --runs 3d74c507,74d8e36b   (id prefixes)   |  --all
//   node scripts/usage-report.mjs --replay 74d8e36b [--assume-restricted]
// Options: --db <path> (default ~/.multi-brand-agents/runs.sqlite, opened with { readOnly: true }). No provider calls.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { computeLineDiff } from '../public/markdown-diff.js';
import {
  buildConsensusRevisePrompt, buildConsensusReviewPrompt, buildInitialPlanPrompt, defaultPlanTargetBytes, isReturningReviewer,
} from '../src/consensus.js';
import { decidePlanMode, packageStats } from '../src/change-package.js';
import { collectItems, legacyRecords, measurePrompt, summarizeUsage } from '../src/usage.js';

const k = n => (typeof n === 'number' ? `${(n / 1000).toFixed(1)}k` : '—');
const pct = n => (typeof n === 'number' ? `${Math.round(n * 100)}%` : '—');
const usd = n => (typeof n === 'number' ? `$${n.toFixed(2)}` : '—');
const secs = ms => (typeof ms === 'number' ? `${Math.round(ms / 1000)}s` : '—');
const avg = list => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
const bytes = text => Buffer.byteLength(text ?? '');

export function loadRuns(dbPath, { ids, all }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT id, data FROM runs ORDER BY created, rowid').all();
    return rows.filter(row => all || ids.some(id => row.id.startsWith(id))).map(row => JSON.parse(row.data));
  } finally {
    db.close();
  }
}

/** One row per call: record fields plus the visible output size taken from the stored artifact. */
export function callRows(run) {
  const records = legacyRecords(run);
  const items = collectItems(run).filter(entry => entry.item.telemetry);
  return records.map((record, index) => {
    const item = items[index].item;
    const visible = (item.artifact?.text ? bytes(item.artifact.text) : 0) + (item.resolutionNotes ? bytes(item.resolutionNotes) : 0);
    return { run: run.id.slice(0, 8), ...record, outputBytes: visible || null, effort: record.effort };
  });
}

function typeOf(row) {
  const name = row.provider;
  if (row.stage === 'review') return `${name} review, ${row.round === 1 ? 'round 1' : 'round 2+'}`;
  return `${name} ${row.stage}`;
}

export function byCallType(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = typeOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups].map(([type, list]) => {
    const withUsage = list.filter(row => row.usage);
    const cachedRows = withUsage.filter(row => typeof row.usage.cachedTokens === 'number' && typeof row.usage.inputTokens === 'number');
    return {
      type,
      calls: list.length,
      avgInput: avg(withUsage.map(row => row.usage.inputTokens).filter(Number.isFinite)),
      cachedShare: cachedRows.length ? cachedRows.reduce((a, row) => a + row.usage.cachedTokens, 0) / cachedRows.reduce((a, row) => a + row.usage.inputTokens, 0) : null,
      avgOutput: avg(withUsage.map(row => row.usage.outputTokens).filter(Number.isFinite)),
      avgMs: avg(list.map(row => row.durationMs).filter(Number.isFinite)),
      avgCost: avg(withUsage.map(row => row.usage.costUsd).filter(Number.isFinite)),
      visibleShare: (() => {
        const pairs = withUsage.filter(row => row.outputBytes && row.usage.outputTokens);
        return pairs.length ? avg(pairs.map(row => row.outputBytes / 4 / row.usage.outputTokens)) : null;
      })(),
    };
  });
}

/** Whole-document line diff (one context line) of a revision, as a share of the new plan's bytes. */
export function diffShare(prevText, nextText) {
  const { rows } = computeLineDiff(prevText, nextText, { contextLines: 1 });
  const shown = rows.filter(row => row.type !== 'fold').reduce((a, row) => a + bytes(row.text) + 1, 0);
  return shown / Math.max(1, bytes(nextText));
}

export function revisionShares(run) {
  const c = run.consensus;
  if (!c) return [];
  return (c.rounds ?? []).filter(round => round.revision?.artifact).map(round => {
    const prev = c.plans.find(p => p.version === round.planVersion);
    const next = c.plans.find(p => p.version === round.revision.targetVersion);
    return prev && next ? { run: run.id.slice(0, 8), round: round.round, version: next.version, planBytes: bytes(next.text), share: diffShare(prev.text, next.text) } : null;
  }).filter(Boolean);
}

/** Rebuilds every prompt with the current builders and the run's stored settings. No provider calls. */
export function replayPrompts(run, { assumeRestricted = false } = {}) {
  const c = run.consensus;
  if (!c) throw new Error('Replay needs a consensus run.');
  const projects = run.projects ?? (run.project ? [run.project] : []);
  const live = projects.filter(p => p.accessMode === 'live-readonly');
  const wantsLive = live.length > 0 && run.overrides?.liveRepo !== false;
  const workspaceRoot = live[0]?.root ?? projects[0]?.root;
  const folders = projects.map(p => ({ name: p.root.split('/').pop(), root: p.root, mode: p.accessMode }));
  const unrestricted = assumeRestricted ? false : run.toolRestrictions === false;
  const planTargetBytes = (run.limits?.planTargetKiB ?? 48) * 1024;
  const common = provider => ({
    brief: c.brief?.text, liveReadOnly: wantsLive, unrestricted, workspaceRoot,
    folders: folders.map(f => ({ ...f, live: wantsLive && f.mode === 'live-readonly' })), planTargetBytes,
    provider,
  });
  const out = [];
  const record = (label, prompt, extra = {}) => out.push({ label, ...measurePrompt(prompt), ...extra });
  if (c.initialDraft && !run.source) {
    const { provider, ...rest } = common(c.initialDraft.provider);
    record('draft', buildInitialPlanPrompt({ prompt: run.prompt, context: run.context, ...rest }));
  }
  for (const round of c.rounds ?? []) {
    const currentPlan = c.plans.find(p => p.version === round.planVersion);
    const prior = c.rounds.filter(r => r.round < round.round);
    const prevRound = prior.at(-1);
    const prevPlan = prevRound ? c.plans.find(p => p.version === prevRound.planVersion) : undefined;
    for (const rev of round.reviews) {
      const returning = isReturningReviewer(prevRound?.reviews.find(r => r.slotId === rev.slotId), rev);
      const { provider, ...rest } = common(rev.provider);
      const stats = prevPlan ? packageStats(prevPlan, currentPlan, '<run-context>/plan.md') : null;
      const decision = decidePlanMode({
        enabled: assumeRestricted, round: round.round, returning, unrestricted, liveAccess: wantsLive && Boolean(workspaceRoot),
        provider, hasPrevPlan: Boolean(prevPlan), ratio: stats?.ratio ?? Infinity, eligible: { claude: true, codex: true, agy: true },
      });
      const prompt = buildConsensusReviewPrompt({
        taskPrompt: run.prompt, context: run.context, round: round.round, maxRounds: c.maxRounds, reviewerLabel: rev.label,
        currentPlan, previousRounds: prior, returning, planPackage: decision.mode === 'package' ? { text: stats.text } : null, ...rest,
      });
      record(`round ${round.round} review ${rev.slotId} (${rev.provider})`, prompt, { planMode: decision.mode, reason: decision.reason, ratio: stats?.ratio ?? null, returning });
    }
    if (round.revision) {
      const { provider, ...rest } = common(round.revision.provider);
      record(`round ${round.round} revise`, buildConsensusRevisePrompt({ taskPrompt: run.prompt, context: run.context, round: round.round, currentPlan, reviews: round.reviews, ...rest }));
    }
  }
  return out;
}

const table = (head, rows) => [head.join(' | '), head.map(() => '---').join(' | '), ...rows.map(row => row.join(' | '))].join('\n');

export function renderReport(runs) {
  const rows = runs.flatMap(callRows);
  const out = [];
  out.push(`## Per call (${rows.length} calls)`, '');
  out.push(table(['run', 'key', 'provider', 'model', 'effort', 'input', 'cached', 'output', 'visible/out', 'cost', 'time'], rows.map(row => [
    row.run, row.key, row.provider, row.model ?? '—', row.effort ?? '—', k(row.usage?.inputTokens), pct(row.usage && row.usage.inputTokens ? row.usage.cachedTokens / row.usage.inputTokens : null),
    k(row.usage?.outputTokens), row.outputBytes && row.usage?.outputTokens ? pct(row.outputBytes / 4 / row.usage.outputTokens) : '—', usd(row.usage?.costUsd), secs(row.durationMs),
  ])));
  out.push('', '## By call type', '');
  out.push(table(['call type', 'calls', 'avg input', 'cached', 'avg output', 'avg time', 'avg cost', 'visible output / output tokens'],
    byCallType(rows).map(g => [g.type, g.calls, k(g.avgInput), pct(g.cachedShare), k(g.avgOutput), secs(g.avgMs), usd(g.avgCost), pct(g.visibleShare)])));
  for (const run of runs) {
    const s = summarizeUsage({ ...run, calls: legacyRecords(run) });
    out.push('', `## Run ${run.id.slice(0, 8)}: ${s.total.calls} calls, cost ${usd(s.total.cost.sum)} from ${s.total.cost.n} of ${s.total.calls} calls, input ${k(s.total.input.sum)}`, '');
    const bucket = b => [b.name, b.calls, secs(b.callMs), `${k(b.input.sum)} (${b.input.n}/${b.calls})`, pct(b.cachedShare.pct), k(b.output.sum), usd(b.cost.sum)];
    out.push(table(['round', 'calls', 'call time', 'input', 'cached', 'output', 'cost'], s.byRound.map(bucket)));
    out.push('', table(['stage', 'calls', 'call time', 'input', 'cached', 'output', 'cost'], s.byStage.map(bucket)));
    const shares = revisionShares(run);
    if (shares.length) out.push('', table(['revision', 'plan bytes', 'whole-document diff / new plan'], shares.map(r => [`round ${r.round} → v${r.version}`, r.planBytes, pct(r.share)])));
  }
  return out.join('\n');
}

export function renderReplay(run, options) {
  const rows = replayPrompts(run, options);
  const parts = ['plan', 'reviews', 'resolution', 'task', 'notes', 'brief', 'reference', 'digest', 'other', 'instructions'];
  const head = ['prompt', 'bytes', ...parts, 'planMode'];
  const label = options.assumeRestricted ? `SIMULATION (--assume-restricted: restricted calls, every provider treated as eligible, package toggle on)` : 'faithful replay (recorded restrictions)';
  return [`## Replay of ${run.id.slice(0, 8)}: ${label}`, '',
    table(head, rows.map(row => [row.label, row.bytes, ...parts.map(name => row.parts[name] ?? 0), row.planMode ? `${row.planMode}${row.ratio ? ` (ratio ${pct(row.ratio)}, ${row.reason})` : ` (${row.reason})`}` : '—'])),
    '', 'Reference-file contents are not stored with a run, so they are absent from the replayed prompts.'].join('\n');
}

function main() {
  const argv = process.argv.slice(2);
  const get = name => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
  const db = get('--db') ?? join(homedir(), '.multi-brand-agents', 'runs.sqlite');
  const replay = get('--replay');
  if (replay) {
    const [run] = loadRuns(db, { ids: [replay] });
    if (!run) { console.error('Run not found.'); process.exit(1); }
    console.log(renderReplay(run, { assumeRestricted: argv.includes('--assume-restricted') }));
    return;
  }
  const ids = (get('--runs') ?? '').split(',').filter(Boolean);
  if (!ids.length && !argv.includes('--all')) { console.error('Usage: usage-report.mjs --runs <id,id> | --all | --replay <id> [--assume-restricted] [--db path]'); process.exit(2); }
  console.log(renderReport(loadRuns(db, { ids, all: argv.includes('--all') })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
