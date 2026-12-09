// Pure helpers for implement runs in the UI: unified-diff parser, file grouping, call estimate, warning catalogue,
// badges and the node a hold or wait points at. No DOM access; strings are i18n keys (tk) resolved by the caller.
import { tk } from './i18n.js';

/**
 * Parses `git diff` text into [{ path, oldPath, status: 'A'|'D'|'M'|'R', binary, oldMode, newMode, added, removed,
 * hunks: [{ header, lines: [{ type: 'add'|'del'|'ctx'|'meta', text, oldNo, newNo }] }] }]. Content is never interpreted.
 */
export function parseUnifiedDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;
  const unquote = p => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p);
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(line);
      file = { path: m ? unquote(m[2]) : line.slice(11), oldPath: m ? unquote(m[1]) : null, status: 'M', binary: false, oldMode: null, newMode: null, added: 0, removed: 0, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith('new file mode ')) { file.status = 'A'; file.newMode = line.slice(14); continue; }
      if (line.startsWith('deleted file mode ')) { file.status = 'D'; file.oldMode = line.slice(18); continue; }
      if (line.startsWith('old mode ')) { file.oldMode = line.slice(9); continue; }
      if (line.startsWith('new mode ')) { file.newMode = line.slice(9); continue; }
      if (line.startsWith('rename from ')) { file.status = 'R'; file.oldPath = line.slice(12); continue; }
      if (line.startsWith('rename to ')) { file.status = 'R'; file.path = line.slice(10); continue; }
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') { file.binary = true; continue; }
      if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ') || line.startsWith('similarity index')) continue;
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (h) {
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('+')) { hunk.lines.push({ type: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ }); file.added += 1; }
    else if (line.startsWith('-')) { hunk.lines.push({ type: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null }); file.removed += 1; }
    else if (line.startsWith('\\')) hunk.lines.push({ type: 'meta', text: line, oldNo: null, newNo: null });
    else if (line.startsWith(' ') || line === '') {
      if (line === '' ) continue;
      hunk.lines.push({ type: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return files;
}

/** Groups files for the viewer: source, tests, config, docs, lockfiles/generated. */
export function fileGroup(path) {
  if (/(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|go\.sum|Gemfile\.lock)$/.test(path)) return 'lock';
  if (/(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[a-z]+$/.test(path)) return 'tests';
  if (/\.(md|markdown|txt|rst)$/i.test(path)) return 'docs';
  if (/\.(json|ya?ml|toml|ini|cfg)$|(^|\/)\./.test(path)) return 'config';
  return 'source';
}

export const LARGE_FILE_LINES = 400;

/** Same formula as the server (src/implement.js estimateImplementCalls). */
export function estimateImplement({ implementer = 'manual', reviewers = [], maxRounds = 3, maxGateFixes = 2 } = {}) {
  const automated = reviewers.filter(r => r && r.provider && r.provider !== 'manual').length;
  const impl = implementer === 'manual' ? 0 : 1;
  return { expected: impl + automated, upper: maxRounds * (impl * (1 + maxGateFixes) + automated) };
}

export const warningKeys = {
  'sensitive-paths': tk('impl.warn.sensitivePaths'),
  'dependency-manifest-changed': tk('impl.warn.dependencyManifest'),
  'gate-definition-changed': tk('impl.warn.gateDefinition'),
  'binary-added': tk('impl.warn.binaryAdded'),
  'large-file': tk('impl.warn.largeFile'),
  'symlink-escape': tk('impl.warn.symlinkEscape'),
  'filtered-path-changed': tk('impl.warn.filteredPath'),
  'possible-secret': tk('impl.warn.possibleSecret'),
  'flaky-check': tk('impl.warn.flakyCheck'),
  'user-attested-check': tk('impl.warn.attestedCheck'),
  'unjailed-check': tk('impl.warn.unjailedCheck'),
  'partial-coverage': tk('impl.warn.partialCoverage'),
};

export const holdKeys = {
  'setup-failed': tk('impl.hold.setupFailed'),
  'setup-rerun': tk('impl.hold.setupRerun'),
  'baseline-failing': tk('impl.hold.baselineFailing'),
  'user-check': tk('impl.hold.userCheck'),
  'no-changes': tk('impl.hold.noChanges'),
  oscillating: tk('impl.hold.oscillating'),
  'checks-failing': tk('impl.hold.checksFailing'),
  'snapshot-too-large': tk('impl.hold.snapshotTooLarge'),
  'diff-too-large': tk('impl.hold.diffTooLarge'),
  'disclosure-changed': tk('impl.hold.disclosureChanged'),
  'policy-needs-amendment': tk('impl.hold.policyNeedsAmendment'),
  integrity: tk('impl.hold.integrity'),
  'pass-failed': tk('impl.hold.passFailed'),
  'hooks-changed': tk('impl.hold.hooksChanged'),
  'delivery-interrupted': tk('impl.hold.deliveryInterrupted'),
  'landing-integrity': tk('impl.hold.landingIntegrity'),
};

/** i18n key of a pass kind (List timeline, details panel). */
export const passKeys = {
  implement: tk('impl.pass.implement'), 'fix-checks': tk('impl.pass.fixChecks'), 'fix-review': tk('impl.pass.fixReview'), 'fix-user': tk('impl.pass.fixUser'),
  integrate: tk('impl.pass.integrate'), 'resolve-conflicts': tk('impl.pass.resolveConflicts'),
};

export const decisionKeys = {
  retry: tk('impl.decision.retry'), 'retry-no-scripts': tk('impl.decision.retryNoScripts'), fix: tk('impl.decision.fix'),
  cancel: tk('impl.decision.cancel'), 'run-no-scripts': tk('impl.decision.runNoScripts'), 'run-full': tk('impl.decision.runFull'),
  'amend-advisory': tk('impl.decision.amendAdvisory'), 'record-pass': tk('impl.decision.recordPass'), 'record-fail': tk('impl.decision.recordFail'),
  'end-unsettled': tk('impl.decision.endUnsettled'), discard: tk('impl.decision.discard'), rerun: tk('impl.decision.rerun'),
  amend: tk('impl.decision.amend'), 'review-anyway': tk('impl.decision.reviewAnyway'), confirm: tk('impl.decision.confirm'),
  'keep-manual': tk('impl.decision.keepManual'), 'new-name': tk('impl.decision.newName'), 'switch-manual': tk('impl.decision.switchManual'),
  restore: tk('impl.decision.restore'), finish: tk('impl.decision.finish'), rollback: tk('impl.decision.rollback'), recheck: tk('impl.decision.recheck'),
};

export const unsettledKeys = {
  'blocking-findings': tk('impl.unsettled.blocking'), 'checks-failing': tk('impl.unsettled.checks'),
  'no-checks': tk('impl.unsettled.noChecks'), 'incomplete-evidence': tk('impl.unsettled.incomplete'),
};

/** [labelKey, pillClass] for the run badge and history rows. */
export function implementBadge(run) {
  const impl = run?.implement ?? {};
  if (run?.state === 'awaiting-approval') return [tk('impl.badge.ready'), 'pill-lime'];
  if (run?.state === 'awaiting-changes') return [tk('impl.badge.yourTurn'), 'pill-amber'];
  if (impl.outcome === 'kept') return [tk('impl.badge.kept'), 'pill-lime'];
  if (impl.outcome === 'merged') return [tk('impl.badge.merged'), 'pill-lime'];
  if (impl.outcome === 'applied') return [tk('impl.badge.applied'), 'pill-lime'];
  if (impl.outcome === 'discarded') return [tk('impl.badge.discarded'), ''];
  if (run?.state === 'held' && impl.hold?.kind === 'checks-failing') return [tk('impl.badge.checksFailing'), 'pill-warn'];
  if (run?.state === 'unsettled') return [tk('badge.unsettled'), 'pill-amber'];
  if (run?.state === 'budget-reached') return [tk('badge.budget'), 'pill-amber'];
  if (run?.state === 'running' || run?.state === 'queued') return [tk('badge.running'), 'pill-live'];
  if (['waiting', 'held'].includes(run?.state)) return [null, 'pill-amber'];
  return [null, 'pill-warn'];
}

/** Every pass, gate and batch of the latest round with a candidate, for summaries. */
export function latestOf(impl) {
  const rounds = impl?.rounds ?? [];
  const round = rounds.at(-1);
  const pass = round?.passes?.at(-1);
  const gate = rounds.flatMap(r => r.gates ?? []).at(-1);
  const batch = rounds.flatMap(r => r.batches ?? []).at(-1);
  const diff = rounds.map(r => r.diff).filter(Boolean).at(-1);
  return { round, pass, gate, batch, diff };
}

/** Test-node badge: { key, params } */
export function gateBadge(gate) {
  if (!gate) return null;
  const results = gate.results ?? [];
  const failed = results.filter(r => r.state === 'failed' && r.required !== false).length;
  const passed = results.filter(r => r.state === 'passed').length;
  if (gate.state === 'skipped') return { key: tk('impl.badge.noChecks'), params: null };
  if (gate.state === 'pending-user') return { key: tk('impl.badge.userCheck'), params: null };
  if (failed) return { key: tk('impl.badge.failed'), params: { count: failed } };
  if (results.some(r => r.flaky)) return { key: tk('impl.badge.flaky'), params: { passed, total: results.length } };
  if (results.some(r => r.attested)) return { key: tk('impl.badge.attested'), params: { passed, total: results.length } };
  return { key: tk('impl.badge.passed'), params: { passed, total: results.length } };
}

/** The node id a hold or wait points at (Flow decisions). */
export function implementDecisionIds(run) {
  const impl = run?.implement;
  if (!impl) return [];
  const round = impl.rounds?.at(-1);
  const n = round?.round;
  const ids = [];
  if (run.state === 'awaiting-changes' && n) ids.push(`round-${n}-impl`);
  if (run.state === 'held' && impl.hold) {
    const kind = impl.hold.kind;
    if (!n || ((kind === 'setup-failed' && impl.hold.detail?.stage === 'base') || kind === 'baseline-failing')) ids.push('prepare');
    else if (['setup-failed', 'setup-rerun', 'user-check', 'checks-failing'].includes(kind)) ids.push(`round-${n}-gate`);
    else if (['integrity'].includes(kind)) ids.push('outcome');
    else ids.push(`round-${n}-impl`);
  }
  if (['waiting', 'held'].includes(run.state) && !impl.hold && n) {
    for (const rev of round.batches?.at(-1)?.reviews ?? []) if (['waiting', 'held', 'failed'].includes(rev.state)) ids.push(`round-${n}-${rev.slotId}`);
  }
  if (run.state === 'awaiting-approval' || run.state === 'unsettled') ids.push('outcome');
  return ids;
}
