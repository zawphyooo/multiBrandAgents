#!/usr/bin/env node
// Phase 4 keep test (plans/context-window-plan.md). NOTE: this makes real provider calls through the adapter.
//   node scripts/review-ab.mjs <runId> --round <n> [--db path] [--adapter ./fake.mjs] [--out dir]
// Takes one stored round of a finished run (previous plan, current plan, prior reviews, resolution notes). For each returning
// reviewer it sends two calls with the same provider, model, effort and restrictions ON: one with the inline plan and one
// with the change package. Prints planMode, prompt bytes, usage and tool calls per call and writes both reviews to a temp
// folder. Nothing is written to the run. --adapter replaces the real provider adapter (used for dry runs with fakes).
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packageStats } from '../src/change-package.js';
import { buildConsensusReviewPrompt, isReturningReviewer } from '../src/consensus.js';
import { runProvider } from '../src/providers.js';
import { measurePrompt, normalizeUsage } from '../src/usage.js';
import { loadRuns } from './usage-report.mjs';

export async function reviewAb(run, round, { adapter = runProvider, outDir, timeoutMinutes = 15 } = {}) {
  const c = run.consensus;
  const roundObj = c?.rounds?.find(r => r.round === round);
  if (!roundObj || round < 2) throw new Error('Choose a stored round of 2 or higher.');
  const prevRound = c.rounds.find(r => r.round === round - 1);
  const currentPlan = c.plans.find(p => p.version === roundObj.planVersion);
  const prevPlan = c.plans.find(p => p.version === prevRound.planVersion);
  const projects = run.projects ?? (run.project ? [run.project] : []);
  const live = projects.find(p => p.accessMode === 'live-readonly');
  if (!live) throw new Error('The package arm needs a live read-only folder on the run.');
  const ctx = await mkdtemp(join(tmpdir(), 'mba-review-ab-ctx-'));
  await chmod(ctx, 0o700);
  const planPath = join(ctx, `plan-v${currentPlan.version}.md`);
  await writeFile(planPath, currentPlan.text, { mode: 0o400 });
  const results = [];
  try {
    for (const rev of roundObj.reviews) {
      if (!isReturningReviewer(prevRound.reviews.find(r => r.slotId === rev.slotId), rev)) continue;
      const stats = packageStats(prevPlan, currentPlan, planPath);
      for (const planMode of ['inline', 'package']) {
        const prompt = buildConsensusReviewPrompt({
          taskPrompt: run.prompt, context: run.context, round, maxRounds: c.maxRounds, reviewerLabel: rev.label, currentPlan,
          previousRounds: c.rounds.filter(r => r.round < round), brief: c.brief?.text, liveReadOnly: true, workspaceRoot: live.root,
          folders: [], unrestricted: false, returning: true, planPackage: planMode === 'package' ? { text: stats.text } : null,
          planTargetBytes: (run.limits?.planTargetKiB ?? 48) * 1024,
        });
        const result = await adapter(rev.provider, {
          prompt, model: rev.model, effort: rev.effort, workspaceRoot: live.root, liveReadOnly: true, unrestricted: false,
          allowWorkspaceHooks: Boolean(live.allowWorkspaceHooks), extraWorkspaces: planMode === 'package' ? [{ root: ctx, allowWorkspaceHooks: false }] : [],
          timeoutMinutes, allowTools: [], signal: new AbortController().signal,
        });
        const usage = result.telemetry?.usage ? normalizeUsage(rev.provider, result.telemetry) : null;
        const file = outDir ? join(outDir, `${rev.slotId}-${planMode}.md`) : null;
        if (file && typeof result.text === 'string') await writeFile(file, result.text);
        results.push({ slotId: rev.slotId, provider: rev.provider, planMode, state: result.state, promptBytes: measurePrompt(prompt).bytes, input: usage?.inputTokens ?? null, toolCalls: result.telemetry?.toolCalls ?? null, file });
      }
    }
  } finally {
    await rm(ctx, { recursive: true, force: true });
  }
  const sum = mode => results.filter(r => r.planMode === mode).reduce((a, r) => a + (r.input ?? 0), 0);
  const known = results.every(r => r.input !== null);
  const inline = sum('inline');
  const pack = sum('package');
  return { results, inlineInput: inline, packageInput: pack, reduction: known && inline > 0 ? 1 - pack / inline : null, allPackage: results.filter(r => r.planMode === 'package').every(r => r.state === 'completed') };
}

async function main() {
  const argv = process.argv.slice(2);
  const get = name => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
  const id = argv.find(a => !a.startsWith('--') && a !== get('--round') && a !== get('--db') && a !== get('--adapter') && a !== get('--out'));
  const round = Number(get('--round'));
  if (!id || !Number.isInteger(round)) { console.error('Usage: review-ab.mjs <runId> --round <n> [--db path] [--adapter module] [--out dir]'); process.exit(2); }
  const [run] = loadRuns(get('--db') ?? join(homedir(), '.multi-brand-agents', 'runs.sqlite'), { ids: [id] });
  if (!run) { console.error('Run not found.'); process.exit(1); }
  const outDir = get('--out') ? resolve(get('--out')) : await mkdtemp(join(tmpdir(), 'mba-review-ab-'));
  await mkdir(outDir, { recursive: true });
  const adapter = get('--adapter') ? (await import(pathToFileURL(resolve(get('--adapter'))).href)).default : runProvider;
  const out = await reviewAb(run, round, { adapter, outDir });
  console.log('slot | provider | planMode | state | prompt bytes | input tokens | tool calls');
  for (const r of out.results) console.log([r.slotId, r.provider, r.planMode, r.state, r.promptBytes, r.input ?? '—', r.toolCalls ?? '—'].join(' | '));
  console.log(`\ncumulative input: inline ${out.inlineInput}, package ${out.packageInput}, reduction ${out.reduction === null ? 'unknown' : `${Math.round(out.reduction * 100)}%`} (keep needs >= 25%, every package call completed, and no material finding missed in your judgement)`);
  console.log(`reviews written to ${outDir}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
