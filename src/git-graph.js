// Data for the git graph side panel (read-only). Any run whose study folder is a git repository gets that folder's
// recent history (all local branches + HEAD, capped); an implement run whose target is that folder also gets its
// private branch (one node per snapshot pass, integration merges) and the delivery. Only `rev-parse` and `log` run,
// through gitrepo.js with the hardened environment; nothing is ever written. Folders are only those of the run.
import { existsSync } from 'node:fs';
import { graphLimit } from './gitrepo.js';

/** The run's own folders, in order, without duplicates: the implement target first, then the study folders. */
export function runFolders(run) {
  const out = [];
  const add = root => { if (typeof root === 'string' && root && !out.includes(root)) out.push(root); };
  if (run.mode === 'implement') add(run.implement?.target?.toplevel);
  for (const p of run.projects ?? []) add(p?.root);
  add(run.project?.root);
  return out;
}

function passList(impl) {
  const out = [];
  for (const round of impl.rounds ?? []) {
    for (const pass of round.passes ?? []) if (pass.sha) out.push({ round: round.round, roundKind: round.kind ?? 'normal', pass });
  }
  return out;
}

/** Per-pass annotations: round, pass kind, latest gate result and review verdicts for that commit. */
export function passAnnotations(impl) {
  const nodes = {};
  const gates = (impl.rounds ?? []).flatMap(r => r.gates ?? []);
  const batches = (impl.rounds ?? []).flatMap(r => r.batches ?? []);
  for (const { round, roundKind, pass } of passList(impl)) {
    const gate = gates.filter(g => g.sha === pass.sha).at(-1);
    const batch = batches.filter(b => b.sha === pass.sha).at(-1);
    nodes[pass.sha] = {
      round, roundKind, passKind: pass.kind, gate: gate?.state ?? null,
      verdicts: (batch?.reviews ?? []).map(r => ({ label: r.label, verdict: r.verdict ?? r.state })),
    };
  }
  return nodes;
}

/** Pass commits that git can no longer show (workspace removed) become synthetic nodes chained from the base. */
export function synthesizePasses(impl, known) {
  const out = [];
  let prev = impl.rounds?.[0]?.diff?.base ?? null;
  for (const { round, pass } of passList(impl)) {
    if (!known.has(pass.sha)) {
      const parents = [prev ?? impl.target?.baseSha].filter(Boolean);
      if (pass.kind === 'integrate' && pass.target) parents.push(pass.target);
      out.push({
        sha: pass.sha, parents, author: pass.manual ? 'Manual' : 'MBA', time: Math.floor(Date.parse(pass.finishedAt ?? pass.startedAt ?? '') / 1000) || 0,
        subject: `${pass.kind} (round ${round})`, refs: [], synthetic: true,
      });
    }
    prev = pass.sha;
  }
  return out;
}

async function implementLayer(git, run, facts, sourceCommits, head) {
  const impl = run.implement;
  const annotations = { base: impl.target?.baseSha ?? null, targetRef: impl.target?.baseRef ?? null, branch: impl.repo?.branch ?? null, nodes: passAnnotations(impl), delivery: null };
  const extra = [];
  const known = new Set(sourceCommits.map(c => c.sha));
  const repo = impl.repo;
  if (repo?.gitDir && repo.state === 'ready' && existsSync(repo.gitDir)) {
    const shas = passList(impl).map(p => p.pass.sha);
    const tips = [...(repo.branch ? [`refs/heads/${repo.branch}`] : []), ...await git.existingCommits(repo.gitDir, repo.dir ?? facts.toplevel, shas)];
    const exclude = await git.ancestorOf(repo.gitDir, repo.dir ?? facts.toplevel, impl.target.baseSha, 5);
    const priv = await git.privateLog(repo.gitDir, { tips, exclude, max: 100 });
    for (const c of priv.commits) if (!known.has(c.sha)) { extra.push({ ...c, run: true }); known.add(c.sha); }
  }
  for (const c of synthesizePasses(impl, known)) { extra.push({ ...c, run: true }); known.add(c.sha); }
  const a = impl.approval;
  if (impl.outcome === 'merged' && a?.resultCommit) annotations.delivery = { outcome: 'merged', sha: a.resultCommit, style: a.style ?? 'squash', targetRef: a.targetRef ?? null };
  if (impl.outcome === 'kept' && a?.refName) annotations.delivery = { outcome: 'kept', sha: a.resultCommit, refName: a.refName };
  if (impl.outcome === 'applied') {
    annotations.delivery = { outcome: 'applied', sha: 'uncommitted', from: a?.resultCommit ?? null };
    extra.push({ sha: 'uncommitted', parents: head ? [head] : [], author: '', time: Math.floor(Date.parse(a?.at ?? '') / 1000) || 0, subject: 'applied as uncommitted changes', refs: [], synthetic: true, run: true });
  }
  return { extra, annotations };
}

/** Graph of one folder (absolute path) without run context: for the new-run form. */
export async function folderGraph(git, folder) {
  const probe = await git.probeFolder(folder);
  if (!probe.git) return { folder: { root: folder, git: false }, commits: [] };
  const log = await git.folderLog(probe.facts);
  return { folder: { root: folder, toplevel: probe.facts.toplevel, git: true }, commits: log.commits, head: log.head, truncated: log.truncated, limit: graphLimit };
}

/**
 * Graph for a run. `index` picks one of runFolders(run) (default 0). Returns { folders, index, folder, commits, head,
 * truncated, annotations }. Folders that are not git repositories are listed with git: false.
 */
export async function runGraph(git, run, index = 0) {
  const roots = runFolders(run);
  const folders = [];
  const probes = [];
  for (const root of roots) {
    const probe = await git.probeFolder(root).catch(() => ({ git: false }));
    probes.push(probe);
    folders.push({ root, git: probe.git });
  }
  const i = Number.isInteger(index) && index >= 0 && index < roots.length ? index : Math.max(0, folders.findIndex(f => f.git));
  const probe = probes[i];
  if (!probe?.git) return { folders, index: i, folder: folders[i] ?? null, commits: [], annotations: null };
  const isTarget = run.mode === 'implement' && run.implement?.target?.toplevel && probe.facts.toplevel === run.implement.target.toplevel;
  let annotations = null;
  let commits;
  let head;
  let truncated;
  if (isTarget) {
    const src = await git.folderLog(probe.facts, { max: 150 });
    const layer = await implementLayer(git, run, probe.facts, src.commits, src.head);
    commits = [...layer.extra, ...src.commits].slice(0, graphLimit + 10);
    annotations = layer.annotations;
    head = src.head;
    truncated = src.truncated;
  } else {
    const src = await git.folderLog(probe.facts);
    commits = src.commits;
    head = src.head;
    truncated = src.truncated;
  }
  return { folders, index: i, folder: { ...folders[i], toplevel: probe.facts.toplevel }, commits, head, truncated, annotations, limit: graphLimit };
}
