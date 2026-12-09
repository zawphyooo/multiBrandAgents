import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildClarifyPrompt,
  buildConsensusReviewPrompt,
  buildResumedReviewPrompt,
  buildConsensusRevisePrompt,
  buildInitialPlanPrompt,
  buildSettlementReport,
  isReturningReviewer,
  parseClarifyOutput,
  parseReviewVerdict,
  parseRevisionOutput,
  providerNames,
} from './consensus.js';
import { folderNames, gitSnapshot, loadContexts, readLocal, runProjects } from './local-files.js';
import {
  buildPrompt,
  groupSignal,
  isMarkdown,
  processIdentity,
  providers,
  runProvider,
  sameProcess,
  toolCatalog,
  validateAllowTools,
  validEfforts,
} from './providers.js';
import { ApprovalBroker, askableFor } from './approvals.js';
import { deriveRunTitle, validateRename } from './run-title.js';
import { buildChangePackage, decidePlanMode, packageProviders, packageStats } from './change-package.js';
import { buildDigest, changesSince, changesText, fingerprint } from './digest.js';
import { count, legacyRecords, measurePrompt, normalizeUsage, summarizeUsage } from './usage.js';
import { ImplementController, implBrief, implHasLock } from './implement-run.js';
import { buildImplementationReport } from './implement.js';
import { defaultLimits, modelPattern, providerIdPattern, runBudgetHardCap, runLimitSpecs, validateRunOverrides } from './settings.js';

const roles = ['Plan', 'Review', 'Revise'];
const modeRoles = { workflow: roles, review: ['Review'], 'review-revise': ['Review', 'Revise'] };
const defaultArtifactBytes = 1024 * 1024;
const openStates = new Set(['queued', 'running', 'waiting', 'held']);
const maxClarifyAnswerBytes = 16 * 1024;
const maxClarifyBriefBytes = 64 * 1024;
const maxClarifyTranscriptBytes = 256 * 1024;
const pausedStates = ['waiting', 'held', 'failed', 'cancelled', 'interrupted'];
const maxLedgerRecords = 1000;
const timestamps = () => new Date().toISOString();

// Optional "Plan output" destination chosen in the run form; only remembered here, written on Save.
function normalizeOutput(output) {
  if (output == null) return undefined;
  const root = typeof output.root === 'string' ? output.root.trim() : '';
  const file = typeof output.file === 'string' && output.file.trim() ? output.file.trim() : 'plan.md';
  if (!root) return undefined;
  if (!isAbsolute(root) || root.length > 4096) throw new Error('Plan output folder must be an absolute path.');
  if (isAbsolute(file) || file.includes('\\') || file.split('/').some(part => part === '..' || part === '') ||
      !/\.(?:md|markdown)$/i.test(file) || file.length > 512) {
    throw new Error('Plan output file must be a relative .md path such as plan.md or docs/plan.md.');
  }
  return { root, file };
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function artifact(text, source, artifactsDir, maxBytes = defaultArtifactBytes) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maxBytes) {
    throw new Error(`Markdown must contain text and fit within ${Math.round(maxBytes / 1024)} KiB (Settings → Limits).`);
  }
  const hash = sha256(text);
  if (artifactsDir) {
    const finalPath = join(artifactsDir, `${hash}.md`);
    let exists = false;
    try {
      exists = statSync(finalPath).isFile();
    } catch {
      exists = false;
    }
    if (!exists) {
      const tmpPath = join(artifactsDir, `.tmp-${hash.slice(0, 12)}-${randomUUID()}.md`);
      try {
        writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 });
        renameSync(tmpPath, finalPath);
      } catch (err) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        throw err;
      }
    }
  }
  return { text, source, hash };
}

function checkStep(provider, model, effort) {
  if (!providers.includes(provider) && !providerIdPattern.test(String(provider))) throw new Error('Unknown provider.');
  if (model != null && (typeof model !== 'string' || !modelPattern.test(model))) {
    throw new Error('Invalid model identifier.');
  }
  if (effort != null && (typeof effort !== 'string' || !validEfforts.includes(effort))) {
    throw new Error('Invalid reasoning effort.');
  }
}

function sourceDocument(text, name, artifactsDir, maxBytes) {
  const { hash } = artifact(text, 'user', artifactsDir, maxBytes);
  const label = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200) : '';
  return label ? { text, hash, name: label } : { text, hash };
}

function brief(run) {
  const consensusMeta = run.mode === 'consensus' && run.consensus
    ? {
        outcome: run.consensus.outcome,
        round: run.consensus.currentRound,
        maxRounds: run.consensus.maxRounds,
        planVersion: run.consensus.plans?.at(-1)?.version ?? 0,
        reviewerCount: run.consensus.reviewers?.length ?? 0,
      }
    : undefined;
  return {
    id: run.id,
    state: run.state,
    title: run.title,
    createdAt: run.createdAt,
    retryOf: run.retryOf,
    mode: run.mode ?? 'workflow',
    ...(consensusMeta ? { consensus: consensusMeta } : {}),
    ...(run.mode === 'implement' ? { planOf: run.planOf, implement: implBrief(run) } : {}),
  };
}

function collectConsensusProcesses(consensus) {
  if (!consensus) return [];
  const items = [];
  if (consensus.clarify) items.push(consensus.clarify);
  if (consensus.initialDraft) items.push(consensus.initialDraft);
  for (const round of consensus.rounds ?? []) {
    for (const rev of round.reviews ?? []) items.push(rev);
    if (round.revision) items.push(round.revision);
  }
  return items;
}

function clarifyBytes(clarify) {
  return (clarify.transcript ?? []).reduce((sum, turn) => sum + Buffer.byteLength(turn.text), 0);
}

function awaitingUser(c) {
  return c?.stage === 'clarifying' && c.clarify?.awaiting === 'user';
}

function hasAnyLock(run) {
  if (run.mode === 'implement') return implHasLock(run);
  if (run.mode === 'consensus') {
    return collectConsensusProcesses(run.consensus).some(item => item.lock);
  }
  return Boolean(run.steps?.[run.index]?.lock);
}

export class Runner extends EventEmitter {
  // hooks (optional, supplied by the server): check(providerId) throws if unusable; name(id); liveAllowed(id);
  // defaultMaxRounds(). Without hooks only the built-in providers are accepted.
  constructor(file, adapter = runProvider, hooks = {}) {
    super();
    this.adapter = adapter;
    this.hooks = hooks;
    this.liveStreams = new Map();
    this.renamed = new Map();
    this.approvals = new ApprovalBroker();
    this.approvalReleases = new Map();
    this.approvals.on('change', id => this.emit('update', id));
    this.dataDir = file && file !== ':memory:' ? dirname(file) : null;
    this.digestBuilds = new Map();
    this.artifactsDir = file && file !== ':memory:' ? join(dirname(file), 'artifacts') : null;
    if (this.artifactsDir) mkdirSync(this.artifactsDir, { recursive: true, mode: 0o700 });

    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, created TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_summaries (id TEXT PRIMARY KEY, created TEXT NOT NULL, summary TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_translations (id TEXT PRIMARY KEY, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, owner INTEGER NOT NULL);
    `);
    this.saveRow = this.db.prepare('INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
    this.saveSummary = this.db.prepare('INSERT INTO run_summaries VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET summary=excluded.summary');
    this.deleteRow = this.db.prepare('DELETE FROM runs WHERE id=?');
    this.deleteSummary = this.db.prepare('DELETE FROM run_summaries WHERE id=?');
    this.lookup = this.db.prepare('SELECT data FROM runs WHERE id=?');
    this.translationCount = this.db.prepare('SELECT count FROM run_translations WHERE id=?');
    this.bumpTranslations = this.db.prepare('INSERT INTO run_translations VALUES (?, 1) ON CONFLICT(id) DO UPDATE SET count=count+1');
    this.deleteTranslations = this.db.prepare('DELETE FROM run_translations WHERE id=?');
    this.summaryRows = this.db.prepare('SELECT summary FROM run_summaries ORDER BY created DESC, rowid DESC');
    this.rows = this.db.prepare('SELECT id, created, data FROM runs ORDER BY created DESC, rowid DESC');

    this.#backfillSummaries();
    this.impl = new ImplementController(this);
  }

  /** Server wiring for implement runs (git layer, blob store, jail, settings, recipients). */
  configureImplement(deps) {
    this.impl.configure(deps);
    return this.impl;
  }

  // ---- narrow hooks used by ImplementController -------------------------------------------------------------------
  implInvoke(run, item, meta, opts) { return this.#invoke(run, item, meta, opts); }
  implSetStream(runId, key, progress) { this.#setLiveStream(runId, key, progress); }
  implClearStream(runId, key) { this.#clearLiveStream(runId, key); }
  implPauseForBudget(run, calls) { return this.#pauseForBudget(run, calls); }
  implArtifact(text, source) { return artifact(text, source, this.artifactsDir, this.#artifactMax()); }

  // Effective run limits: Settings -> Limits via hooks.limits(), always clamped to the hard ceilings in code.
  #limits() {
    const configured = this.hooks.limits?.() ?? {};
    const out = defaultLimits();
    for (const [key, spec] of Object.entries(runLimitSpecs)) {
      const value = configured[key];
      if (Number.isInteger(value) && value >= spec.min && value <= spec.max) out[key] = value;
    }
    if (out.totalRoundsCeiling < out.maxRoundsCeiling) out.totalRoundsCeiling = out.maxRoundsCeiling;
    return out;
  }

  #artifactMax() {
    return this.#limits().artifactMaxKiB * 1024;
  }

  // Counts real provider calls against the run's optional budget. Returns true (and pauses the run
  // as `budget-reached`) when `calls` more calls would exceed it; nothing has been started in that case.
  #pauseForBudget(run, calls = 1) {
    const budget = run.maxModelCalls ?? 0;
    const used = run.callsUsed ?? 0;
    if (budget > 0 && used + calls > budget) {
      const c = run.consensus ?? run.implement; // phaseOf(run)
      c.budgetPause = { stage: c.stage, needed: calls, callsUsed: used, budget, at: timestamps() };
      c.outcome = 'budget-reached';
      c.report = run.mode === 'implement' ? buildImplementationReport(run) : buildSettlementReport(run);
      run.state = 'budget-reached';
      this.save(run);
      return true;
    }
    run.callsUsed = used + calls;
    return false;
  }

  /** Counts one on-demand translation call on the run. Not part of the consensus model-call budget. */
  recordTranslation(id) {
    if (!this.lookup.get(id)) return 0;
    this.bumpTranslations.run(id);
    return this.translationCount.get(id).count;
  }

  #checkStep(provider, model, effort) {
    checkStep(provider, model, effort);
    if (providerIdPattern.test(String(provider)) && !this.hooks.check) throw new Error('Unknown provider.');
    this.hooks.check?.(provider);
  }

  #name(provider) {
    return this.hooks.name?.(provider) ?? providerNames[provider] ?? provider;
  }

  // Live read-only repo access is only granted to providers allowed to see it (never API/custom agents).
  #live(ws, provider) {
    return Boolean(ws.liveReadOnly) && (this.hooks.liveAllowed ? this.hooks.liveAllowed(provider) : true);
  }

  /**
   * Per-call tool options for one item: the allowlist (item override > per-run override > Settings default,
   * filtered to what the provider supports), the live/scratch decision (write/exec tools force scratch),
   * and the live "ask me" approval channel (Claude only). Records what was allowed on the item.
   */
  #callOpts(run, item, ws, streamKey) {
    const provider = item.provider;
    const catalog = toolCatalog[provider] ?? {};
    const supported = Object.keys(catalog).length > 0;
    // Tool restrictions OFF: built-in CLIs get full tool access; nothing is denied, allow-listed, asked or forced to scratch.
    if (run.toolRestrictions === false && Object.hasOwn(toolCatalog, provider)) {
      delete item.allowed;
      return { live: this.#live(ws, provider), allow: [], approval: undefined, unrestricted: true, extraWorkspaces: this.#live(ws, provider) ? ws.extraWorkspaces ?? [] : [] };
    }
    const requested = item.allowTools ?? run.overrides?.allowTools ?? this.hooks.allowTools?.(provider) ?? [];
    const allow = supported ? requested.filter(name => Object.hasOwn(catalog, name)) : [];
    const writes = allow.some(name => catalog[name] === 'write');
    const wantsLive = this.#live(ws, provider);
    const live = wantsLive && !writes;
    if (allow.length) item.allowed = { tools: allow, scratch: wantsLive && writes ? true : !wantsLive };
    else delete item.allowed;
    let approval;
    const ask = provider === 'claude' && (run.overrides?.askTools ?? this.hooks.toolApproval?.(provider) === 'ask');
    if (ask && this.approvals.baseUrl) {
      const { token, release } = this.approvals.register({
        runId: run.id,
        itemKey: streamKey,
        timeoutMs: (ws.timeoutMinutes ?? this.hooks.timeoutMinutes?.(provider) ?? 15) * 60_000,
        live,
        onDecision: record => {
          item.approvals = [...(item.approvals ?? []), record].slice(-50);
          this.save(run);
        },
      });
      this.approvalReleases.set(`${run.id}:${streamKey}`, release);
      approval = { url: `${this.approvals.baseUrl}/api/approvals/request`, token, askTools: askableFor({ live }) };
    }
    return {
      live,
      allow,
      approval,
      extraWorkspaces: live ? ws.extraWorkspaces ?? [] : [],
    };
  }

  // ---- run-context folder (change package, Phase 4) ---------------------------------------------------------------

  // <dataDir>/run-context/<runId>/, derived only from a UUID run id. Null for :memory: runners (the plan goes inline).
  #runContextDir(runId) {
    if (!this.dataDir || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(runId))) return null;
    return join(this.dataDir, 'run-context', runId);
  }

  #writeContextPlan(runId, plan) {
    const dir = this.#runContextDir(runId);
    if (!dir) return null;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const path = join(dir, `plan-v${plan.version}.md`);
      if (!existsSync(path)) writeFileSync(path, plan.text, { mode: 0o400, flag: 'wx' });
      return path;
    } catch {
      return null;
    }
  }

  #removeRunContext(runId) {
    const dir = this.#runContextDir(runId);
    if (dir) rmSync(dir, { recursive: true, force: true });
  }

  // Where the plan goes for one reviewer call: inline, or a change package against the plan this reviewer saw last round.
  #planDelivery(run, rev, co, ws, { roundObj, currentPlan, priorRounds, returning }) {
    const c = run.consensus;
    const enabled = run.overrides?.changePackage === true;
    const prevRound = priorRounds.at(-1);
    const prevPlan = prevRound ? c.plans.find(p => p.version === prevRound.planVersion) : undefined;
    const dir = enabled ? this.#runContextDir(run.id) : null;
    const planPath = dir ? join(dir, `plan-v${currentPlan.version}.md`) : null;
    const stats = prevPlan && planPath ? packageStats(prevPlan, currentPlan, planPath) : null;
    const decision = decidePlanMode({
      enabled: enabled && Boolean(dir),
      round: roundObj.round,
      returning,
      unrestricted: Boolean(co.unrestricted),
      liveAccess: Boolean(co.live) && Boolean(ws.workspaceRoot),
      provider: rev.provider,
      hasPrevPlan: Boolean(prevPlan),
      ratio: stats?.ratio ?? Infinity,
    });
    if (decision.mode === 'package' && this.#writeContextPlan(run.id, currentPlan)) {
      return { mode: 'package', text: stats.text, root: dir };
    }
    return { mode: 'inline' };
  }

  // Reviewer session reuse (gated: run override `resumeReviewers`). Round 2+ resumes the reviewer's own previous
  // session when the same provider, explicit model and effort return and that call reported a session id.
  #resumePlan(run, rev, { roundObj, priorRounds, prevItem, returning, currentPlan }) {
    if (run.overrides?.resumeReviewers !== true || !(roundObj.round > 1) || !returning) return null;
    if (!['claude', 'codex', 'agy'].includes(rev.provider)) return null;
    if ((prevItem?.effort ?? null) !== (rev.effort ?? null)) return null;
    const sessionId = prevItem?.telemetry?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const prevPlan = run.consensus.plans.find(p => p.version === priorRounds.at(-1)?.planVersion);
    if (!prevPlan) return null;
    return { sessionId, prevPlan, diff: buildChangePackage(prevPlan, currentPlan, null) };
  }

  // ---- repository digest (Phase 5) ---------------------------------------------------------------------------------

  // Enclosed parts for one call with live access: the digest once per folder, then what changed since its baseline.
  async #digestParts(run, ws, co) {
    if (run.overrides?.digest !== true || !co.live || !ws.workspaceRoot) return [];
    const roots = [ws.workspaceRoot, ...(co.extraWorkspaces ?? []).map(item => item.root)];
    const parts = [];
    run.digest ??= {};
    for (const root of roots) {
      const name = ws.folders?.find(item => item.root === root)?.name ?? basename(root);
      let entry = run.digest[root];
      if (!entry) {
        const key = `${run.id}:${root}`;
        if (!this.digestBuilds.has(key)) {
          this.digestBuilds.set(key, (async () => {
            const [digest, baseline] = await Promise.all([buildDigest(root), fingerprint(root)]);
            return digest && baseline ? { text: digest.text, hash: digest.hash, head: digest.head, baseline, builtAt: timestamps() } : { skipped: true };
          })().finally(() => this.digestBuilds.delete(key)));
        }
        entry = await this.digestBuilds.get(key);
        run.digest[root] ??= entry;
        entry = run.digest[root];
      }
      if (entry.skipped) continue;
      parts.push([`Repository digest (${name})`, entry.text]);
      const changes = changesText(await changesSince(root, entry.baseline));
      if (changes) parts.push([`Repository changes since the digest (${name})`, changes]);
    }
    return parts;
  }

  // Soft plan-size target snapshotted on the run; older runs fall back to the default.
  #planTargetBytes(run) {
    return (run.limits?.planTargetKiB ?? runLimitSpecs.planTargetKiB.default) * 1024;
  }

  // ---- usage ledger ------------------------------------------------------------------------------------------------

  // Runs created before the ledger existed (calls === undefined) are seeded once from their items' telemetry.
  // Must run before a provider/model swap rewrites the items (resumeConsensus calls it first).
  #seedLedger(run) {
    if (run.calls !== undefined) return;
    run.calls = legacyRecords(run);
  }

  #markHeld(run, key) {
    const record = [...(run.calls ?? [])].reverse().find(item => item.key === key);
    if (record) record.disposition = 'held';
  }

  // Thin wrapper around the adapter: one ledger record per call, written before dispatch and finalised exactly once.
  async #invoke(run, item, meta, opts) {
    this.#seedLedger(run);
    const startedMs = Date.now();
    let record = null;
    if (run.calls.length >= maxLedgerRecords) {
      run.callsTruncated = true;
    } else {
      const { bytes, parts } = measurePrompt(opts.prompt);
      record = {
        seq: run.calls.length + 1,
        key: meta.key,
        stage: meta.stage,
        round: meta.round,
        slotId: meta.slotId ?? null,
        provider: item.provider,
        model: item.model || null,
        effort: item.effort ?? null,
        outcome: 'running',
        disposition: 'running',
        startedAt: timestamps(),
        durationMs: null,
        promptBytes: bytes,
        parts,
        usage: null,
        toolCalls: null,
        peakContextTokens: null,
        outputBytes: null,
        ...(meta.planMode ? { planMode: meta.planMode } : {}),
      };
      run.calls.push(record);
      this.save(run);
    }
    let result;
    try {
      result = await this.adapter(item.provider, opts);
      return result;
    } catch (error) {
      if (record) record.outcome = 'threw';
      throw error;
    } finally {
      if (record) {
        const telemetry = result?.telemetry;
        if (result) record.outcome = result.state;
        record.disposition = record.disposition === 'running' ? record.outcome : record.disposition;
        record.durationMs = typeof telemetry?.durationMs === 'number' ? telemetry.durationMs : Date.now() - startedMs;
        record.usage = telemetry?.usage ? normalizeUsage(item.provider, telemetry) : null;
        record.toolCalls = count(telemetry?.toolCalls) ?? null;
        record.peakContextTokens = count(telemetry?.peakContextTokens) ?? null;
        record.outputBytes = typeof result?.text === 'string' ? Buffer.byteLength(result.text) : null;
        record.model = telemetry?.model || record.model;
      }
    }
  }

  #applyDenials(item, result) {
    if (result.denials?.length) item.denials = result.denials;
    else delete item.denials;
  }

  // Every linked folder with whether this provider may read it live (used by the prompt's access instruction).
  #folders(ws, provider, liveOverride) {
    const live = liveOverride ?? this.#live(ws, provider);
    return (ws.folders ?? []).map(item => ({ ...item, live: live && item.mode === 'live-readonly' }));
  }

  // Live folders other than the working directory; claude/agy receive them via --add-dir.
  #extraWorkspaces(ws, provider) {
    return this.#live(ws, provider) ? ws.extraWorkspaces ?? [] : [];
  }

  // Stores the frozen folder list and per-run overrides on a new run.
  #attachWorkspace(run, { project, projects, overrides }) {
    const list = projects?.length ? projects : project ? [project] : [];
    if (list.length) {
      run.project = list[0];
      run.projects = list;
    }
    if (overrides) run.overrides = overrides;
    // Snapshot: the per-run override wins, else the Settings default at the moment the run was created.
    run.toolRestrictions = overrides?.toolRestrictions ?? this.hooks.toolRestrictions?.() ?? true;
    if (overrides?.referenceContextKiB) run.limits.referenceContextKiB = overrides.referenceContextKiB;
  }

  #recordLabels(run, providerIds) {
    const labels = (run.providerLabels ??= {});
    for (const id of providerIds) if (id && id !== 'manual') labels[id] = this.#name(id);
  }

  #backfillSummaries() {
    const summaryCount = this.db.prepare('SELECT COUNT(*) AS n FROM run_summaries').get()?.n ?? 0;
    const runCount = this.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.n ?? 0;
    if (summaryCount === runCount) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of this.rows.all()) {
        const parsed = JSON.parse(row.data);
        this.saveSummary.run(row.id, row.created, JSON.stringify(brief(parsed)));
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  claim() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const owner = this.db.prepare("SELECT owner FROM leases WHERE name='server'").get()?.owner;
      if (owner && owner !== process.pid) {
        let active = true;
        try { process.kill(owner, 0); } catch (error) { if (error.code === 'ESRCH') active = false; }
        if (active && process.platform !== 'win32') {
          // A reused PID that is not a Node process cannot be the owner; treat the lease as stale.
          try {
            const command = execFileSync('ps', ['-o', 'command=', '-p', String(owner)], { encoding: 'utf8', timeout: 2000 });
            if (!/\bnode\b/.test(command)) active = false;
          } catch { /* keep active when ps is unavailable */ }
        }
        if (active) {
          throw new Error(
            `Another Command Center (PID ${owner}) already owns this data directory. ` +
            `Use its open browser tab, or stop it first (for example: kill -INT ${owner}).`,
          );
        }
      }
      this.db.prepare("INSERT OR REPLACE INTO leases VALUES ('server', ?)").run(process.pid);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    try {
      this.db.prepare("DELETE FROM leases WHERE name='server' AND owner=?").run(process.pid);
    } finally {
      this.db.close();
    }
  }

  get(id) {
    const row = this.lookup.get(id);
    if (!row) throw new Error('Run was not found.');
    const run = JSON.parse(row.data);
    // On-demand translations are kept outside the run JSON so they never race the active run's saves.
    const translations = this.translationCount.get(id)?.count;
    if (translations) run.translations = translations;
    run.usageSummary = summarizeUsage(run);
    const pendingApprovals = this.approvals.list(id);
    if (pendingApprovals.length) run.pendingApprovals = pendingApprovals;
    const activeStreams = this.liveStreams.get(id);
    if (activeStreams && activeStreams.size > 0) {
      run.live = Object.fromEntries(activeStreams.entries());
    }
    return run;
  }

  list() {
    return this.summaryRows.all().map(row => JSON.parse(row.summary));
  }

  save(run) {
    // A rename wins over an in-flight run object that still carries the old title.
    if (this.renamed.has(run.id)) run.title = this.renamed.get(run.id);
    // Derived / ephemeral fields attached on get() are never persisted into SQLite.
    const { usageSummary: _u, live: _l, pendingApprovals: _p, translations: _t, ...stored } = run;
    const payload = JSON.stringify(stored);
    const summary = JSON.stringify(brief(run));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.saveRow.run(run.id, run.createdAt, payload);
      this.saveSummary.run(run.id, run.createdAt, summary);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.emit('update', run.id);
  }

  #setLiveStream(runId, targetKey, progress) {
    let map = this.liveStreams.get(runId);
    if (!map) {
      map = new Map();
      this.liveStreams.set(runId, map);
    }
    const prev = map.get(targetKey) ?? { startedAt: Date.now() };
    const next = typeof progress === 'number'
      ? { ...prev, events: progress }
      : { ...prev, ...progress };
    map.set(targetKey, next);
    this.emit('stream', { id: runId, target: targetKey, stream: next });
  }

  #clearLiveStream(runId, targetKey) {
    for (const key of [...this.approvalReleases.keys()]) {
      if (key === `${runId}:${targetKey}` || (!targetKey && key.startsWith(`${runId}:`))) {
        this.approvalReleases.get(key)();
        this.approvalReleases.delete(key);
      }
    }
    const map = this.liveStreams.get(runId);
    if (!map) return;
    if (targetKey) map.delete(targetKey);
    else map.clear();
    if (map.size === 0) this.liveStreams.delete(runId);
  }

  /** Renames a run (any state). Remembered so a long-running pipeline's later saves cannot restore the old title. */
  rename(id, value) {
    const title = validateRename(value);
    const run = this.get(id);
    delete run.live;
    delete run.pendingApprovals;
    delete run.translations;
    run.title = title;
    this.renamed.set(id, title);
    this.save(run);
    return this.get(id);
  }

  delete(id) {
    const run = this.get(id);
    if (this.active?.id === id || ['running', 'queued'].includes(run.state) || hasAnyLock(run)) {
      throw new Error('Stop the active run before deleting it.');
    }
    if (run.mode === 'implement') this.impl.delete(run);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.deleteRow.run(id);
      this.deleteSummary.run(id);
      this.deleteTranslations.run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.renamed.delete(id);
    this.#clearLiveStream(id);
    this.#removeRunContext(id);
    this.emit('update', id);
    return { deleted: id };
  }

  async reconcile() {
    // Implement runs: every run with a journal or an unremoved workspace, whatever its state (§12). Works with the toggle off.
    for (const entry of this.list().filter(item => item.mode === 'implement' &&
      (['running', 'queued'].includes(item.state) || item.implement?.pending))) {
      const run = this.get(entry.id);
      delete run.live;
      try { await this.impl.reconcile(run); } catch { /* keep the run as found; the UI shows its state */ }
    }
    for (const entry of this.list().filter(item => item.mode !== 'implement' && ['running', 'queued', 'interrupted'].includes(item.state))) {
      const run = this.get(entry.id);
      for (const record of run.calls ?? []) {
        if (record.outcome === 'running') { record.outcome = 'interrupted'; record.disposition = 'interrupted'; }
      }
      if (run.mode === 'consensus') {
        const targets = collectConsensusProcesses(run.consensus).filter(
          item => item.state === 'running' || item.lock || item.process,
        );
        if (entry.state === 'interrupted' && !targets.some(t => t.lock)) continue;
        for (const item of targets) {
          const pid = item.process?.pid;
          const live = Boolean(pid && groupSignal(pid, 0));
          const identity = live ? await processIdentity(pid) : null;
          const owned = sameProcess(item.process?.identity, identity);
          item.lock = Boolean(item.process && (!pid || live));
          item.owned = owned;
          item.state = 'interrupted';
          item.message = owned
            ? 'Previous provider process is still active. Stop it before retrying.'
            : item.lock
              ? 'Previous process state is uncertain. Verify it outside the app before retrying.'
              : 'Previous provider process has exited. You can retry.';
          if (!item.lock) delete item.process;
          delete item.candidate;
        }
        run.state = 'interrupted';
        this.save(run);
        continue;
      }

      const step = run.steps[run.index];
      if (entry.state === 'interrupted' && !step?.lock) continue;
      if (entry.state === 'queued') {
        run.state = 'interrupted';
        if (step) step.message = 'Server stopped before the step started.';
      } else if (step) {
        const pid = step.process?.pid;
        const live = pid && groupSignal(pid, 0);
        const identity = live ? await processIdentity(pid) : null;
        const owned = sameProcess(step.process?.identity, identity);
        step.lock = !pid || Boolean(live);
        step.owned = owned;
        step.message = owned
          ? 'Previous provider process is still active. Stop it before retrying.'
          : step.lock
            ? 'Previous process state is uncertain. Verify it outside the app before retrying.'
            : 'Previous provider process has exited. You can retry this step.';
        delete step.candidate;
      }
      run.state = 'interrupted';
      if (step) step.state = 'interrupted';
      this.save(run);
    }
  }

  start(input, { project, projects, localSource } = {}) {
    const output = normalizeOutput(input.output);
    if (!input || typeof input !== 'object') throw new Error('Run input is required.');
    const mode = input.mode ?? 'workflow';
    if (mode === 'consensus') return this.#startConsensus(input, { project, projects, localSource, output });

    if (!Object.hasOwn(modeRoles, mode)) throw new Error('Unknown run mode.');
    const existingDocument = mode !== 'workflow';
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const context = input.context ?? '';
    const limits = this.#limits();
    if (existingDocument ? Buffer.byteLength(prompt) > 32_768 : !prompt || Buffer.byteLength(prompt) > 32_768) {
      throw new Error(existingDocument ? 'Review instructions must fit within 32 KiB.' : 'Enter a request up to 32 KiB.');
    }
    if (typeof context !== 'string' || Buffer.byteLength(context) > limits.contextKiB * 1024) {
      throw new Error(`Project notes must fit within ${limits.contextKiB} KiB (Settings → Limits).`);
    }
    const stepRoles = modeRoles[mode];
    if (!Array.isArray(input.steps) || input.steps.length !== stepRoles.length) {
      throw new Error(existingDocument ? 'Choose one provider for each selected step.' : 'Choose three workflow steps.');
    }
    const steps = input.steps.map((choice, index) => {
      const { provider, model, effort } = choice ?? {};
      this.#checkStep(provider, model, effort);
      return { role: stepRoles[index], provider, model, ...(effort ? { effort } : {}), state: 'pending' };
    });
    const source = existingDocument
      ? sourceDocument(localSource?.text ?? input.source, localSource?.name ?? input.sourceName, this.artifactsDir, this.#artifactMax())
      : undefined;
    this.ensureIdle();

    let run;
    if (existingDocument) {
      const heading = source.text.match(/^#{1,6}\s+(.+)$/m)?.[1].trim();
      const label = heading || source.name || source.text.trim().split('\n')[0];
      run = {
        id: randomUUID(),
        title: deriveRunTitle({ prompt, sourceText: source.text, sourceName: label }),
        prompt,
        context,
        mode,
        source: localSource
          ? { file: localSource.file, name: source.name, hash: source.hash, snapshotText: source.text }
          : source,
        createdAt: timestamps(),
        index: 0,
        state: 'queued',
        steps,
      };
    } else {
      run = {
        id: randomUUID(),
        title: deriveRunTitle({ prompt }),
        prompt,
        context,
        createdAt: timestamps(),
        index: 0,
        state: 'queued',
        steps,
      };
    }
    if (output) run.output = output;
    run.calls = [];
    run.limits = { referenceContextKiB: limits.referenceContextKiB, planTargetKiB: limits.planTargetKiB };
    this.#attachWorkspace(run, { project, projects, overrides: validateRunOverrides(input.overrides, limits) });
    this.#recordLabels(run, steps.map(step => step.provider));
    this.save(run);
    void this.advance(run);
    return this.get(run.id);
  }

  #startConsensus(input, { project, projects, localSource, output } = {}) {
    const hasExisting = Boolean(localSource || (typeof input.source === 'string' && input.source.trim()));
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const context = input.context ?? '';
    const limits = this.#limits();
    if (hasExisting ? Buffer.byteLength(prompt) > 32_768 : !prompt || Buffer.byteLength(prompt) > 32_768) {
      throw new Error(hasExisting ? 'Review instructions must fit within 32 KiB.' : 'Enter a task up to 32 KiB.');
    }
    if (typeof context !== 'string' || Buffer.byteLength(context) > limits.contextKiB * 1024) {
      throw new Error(`Project notes must fit within ${limits.contextKiB} KiB (Settings → Limits).`);
    }
    const authorChoice = input.author ?? {};
    this.#checkStep(authorChoice.provider, authorChoice.model, authorChoice.effort);
    if (!Array.isArray(input.reviewers) || input.reviewers.length < 1 || input.reviewers.length > limits.maxReviewers) {
      throw new Error(`Select between 1 and ${limits.maxReviewers} peer reviewers for the consensus loop (Settings → Limits).`);
    }
    const requestedRounds = Number.isInteger(input.maxRounds) ? input.maxRounds : (this.hooks.defaultMaxRounds?.() ?? 3);
    const maxRounds = Number.isInteger(input.maxRounds) ? requestedRounds : Math.min(requestedRounds, limits.maxRoundsCeiling);
    if (maxRounds < 1 || maxRounds > limits.maxRoundsCeiling) {
      throw new Error(`Max settlement rounds must be between 1 and ${limits.maxRoundsCeiling} (Settings → Limits).`);
    }
    const clarifyTurns = input.clarifyTurns == null ? limits.clarifyMaxTurns : input.clarifyTurns;
    if (!Number.isInteger(clarifyTurns) || clarifyTurns < 1 || clarifyTurns > limits.clarifyMaxTurns) {
      throw new Error(`Clarifying turns must be between 1 and ${limits.clarifyMaxTurns} (Settings → Limits).`);
    }
    const budgetInput = input.maxModelCalls == null || input.maxModelCalls === '' ? limits.maxModelCalls : input.maxModelCalls;
    if (!Number.isInteger(budgetInput) || budgetInput < 0 || budgetInput > runLimitSpecs.maxModelCalls.max) {
      throw new Error(`Model call budget must be a whole number from 0 (no cap) to ${runLimitSpecs.maxModelCalls.max}.`);
    }

    const labelCounts = new Map();
    const reviewers = input.reviewers.map((rev, idx) => {
      this.#checkStep(rev?.provider, rev?.model, rev?.effort);
      const baseName = this.#name(rev.provider);
      const count = (labelCounts.get(baseName) ?? 0) + 1;
      labelCounts.set(baseName, count);
      const metaTag = [rev.model, rev.effort].filter(Boolean).join(' · ');
      const label = metaTag
        ? `${baseName} (${metaTag})`
        : count > 1
          ? `${baseName} #${count}`
          : baseName;
      return {
        slotId: `r${idx}`,
        provider: rev.provider,
        model: rev.model,
        ...(rev.effort ? { effort: rev.effort } : {}),
        label,
      };
    });

    const source = hasExisting
      ? sourceDocument(localSource?.text ?? input.source, localSource?.name ?? input.sourceName, this.artifactsDir, this.#artifactMax())
      : undefined;

    this.ensureIdle();

    const now = timestamps();
    const author = {
      provider: authorChoice.provider,
      model: authorChoice.model,
      ...(authorChoice.effort ? { effort: authorChoice.effort } : {}),
      label: this.#name(authorChoice.provider),
    };

    const plans = [];
    const rounds = [];
    let stage = 'drafting';
    let currentRound = 0;
    let initialDraft;
    let clarify;

    if (source) {
      plans.push({
        version: 1,
        text: source.text,
        hash: source.hash,
        source: localSource ? `local:${localSource.file}` : 'user',
        createdAt: now,
      });
      stage = 'reviewing';
      currentRound = 1;
      rounds.push(this.#createConsensusRound(1, plans[0], reviewers));
    } else {
      initialDraft = {
        provider: author.provider,
        model: author.model,
        ...(author.effort ? { effort: author.effort } : {}),
        state: 'pending',
      };
      if (input.clarify === true) {
        stage = 'clarifying';
        clarify = {
          provider: author.provider,
          model: author.model,
          ...(author.effort ? { effort: author.effort } : {}),
          state: 'pending',
          awaiting: 'agent',
          maxTurns: clarifyTurns,
          agentTurns: 0,
          ready: false,
          limitReached: false,
          briefDraft: '',
          transcript: [],
        };
      }
    }

    const run = {
      id: randomUUID(),
      title: source ? deriveRunTitle({ prompt, sourceText: source.text, sourceName: source.name }) : deriveRunTitle({ prompt }),
      prompt,
      context,
      mode: 'consensus',
      callsUsed: 0,
      calls: [],
      maxModelCalls: budgetInput,
      limits: { referenceContextKiB: limits.referenceContextKiB, planTargetKiB: limits.planTargetKiB },
      ...(source
        ? {
            source: localSource
              ? { file: localSource.file, name: source.name, hash: source.hash, snapshotText: source.text }
              : source,
          }
        : {}),
      ...(output ? { output } : {}),
      createdAt: now,
      index: 0,
      state: 'queued',
      steps: [],
      consensus: {
        author,
        reviewers,
        maxRounds,
        stage,
        currentRound,
        outcome: undefined,
        ...(clarify ? { clarify } : {}),
        ...(initialDraft ? { initialDraft } : {}),
        plans,
        rounds,
        report: '',
      },
    };
    this.#attachWorkspace(run, { project, projects, overrides: validateRunOverrides(input.overrides, limits) });
    this.#recordLabels(run, [author.provider, ...reviewers.map(item => item.provider)]);
    run.consensus.report = buildSettlementReport(run);
    this.save(run);
    void this.advance(run);
    return this.get(run.id);
  }

  #createConsensusRound(roundNumber, plan, reviewers) {
    return {
      round: roundNumber,
      planVersion: plan.version,
      planHash: plan.hash,
      state: 'pending',
      reviews: reviewers.map(r => ({
        slotId: r.slotId,
        provider: r.provider,
        model: r.model,
        ...(r.effort ? { effort: r.effort } : {}),
        label: r.label,
        state: 'pending',
      })),
    };
  }

  ensureIdle(exceptId) {
    if (
      this.active ||
      this.summaryRows.all().some(({ summary }) => {
        const entry = JSON.parse(summary);
        if (entry.id === exceptId) return false;
        if (openStates.has(entry.state)) return true;
        if (entry.state === 'interrupted') {
          const full = JSON.parse(this.lookup.get(entry.id).data);
          return hasAnyLock(full);
        }
        return false;
      })
    ) {
      throw Object.assign(new Error('Finish or stop the active workflow first.'), { status: 409 });
    }
  }

  finishStep(run, text, source, telemetry) {
    const step = run.steps[run.index];
    step.artifact = artifact(text, source, this.artifactsDir, this.#artifactMax());
    if (telemetry) step.telemetry = telemetry;
    step.state = 'completed';
    delete step.candidate;
    delete step.process;
    delete step.message;
    run.index += 1;
    run.state = run.index === run.steps.length ? 'completed' : 'queued';
    this.save(run);
  }

  async #resolveWorkspaceInputs(run, { includeSource = false } = {}) {
    let sourceText;
    if (includeSource && run.source) {
      if (run.source.file) {
        const current = await readLocal(run.project.root, run.source.file);
        if (current.hash !== run.source.hash) {
          throw new Error('The linked source changed. Start a new run to review its current version.');
        }
        sourceText = current.text;
      } else {
        sourceText = run.source.text;
      }
    }
    const projects = runProjects(run);
    const localContext = projects.length ? await loadContexts(projects, { contextKiB: run.limits?.referenceContextKiB ?? 256 }) : [];
    const names = folderNames(projects);
    const folders = projects.map((item, index) => ({ name: names[index], root: item.root, mode: item.accessMode }));
    // Rule for mixed folders: the first live-readonly folder (primary first) is the working directory;
    // any other live folder is added read-only. "Run settings -> live repo off" disables all live access.
    const liveProjects = run.overrides?.liveRepo === false ? [] : projects.filter(item => item.accessMode === 'live-readonly');
    const liveReadOnly = liveProjects.length > 0;
    const cwd = liveProjects[0] ?? projects[0];
    let workspaceDrift = false;
    for (const item of liveProjects) {
      if (!item.git) continue;
      const latestGit = await gitSnapshot(item.root);
      if (latestGit && (latestGit.commit !== item.git.commit || latestGit.statusHash !== item.git.statusHash)) {
        workspaceDrift = true;
      }
    }
    return {
      sourceText,
      localContext,
      liveReadOnly,
      workspaceRoot: cwd?.root,
      allowWorkspaceHooks: Boolean(cwd?.allowWorkspaceHooks),
      extraWorkspaces: liveProjects.slice(1).map(item => ({ root: item.root, allowWorkspaceHooks: Boolean(item.allowWorkspaceHooks) })),
      folders,
      timeoutMinutes: run.overrides?.timeoutMinutes,
      workspaceDrift,
    };
  }

  async advance(run) {
    if (run.mode === 'implement') return this.impl.advance(run);
    if (run.mode === 'consensus') return this.#advanceConsensus(run);
    if (run.state !== 'queued') return;
    const step = run.steps[run.index];
    step.inputHashes = [
      ...(run.source ? [run.source.hash] : []),
      ...run.steps.slice(0, run.index).map(previous => previous.artifact.hash),
      ...runProjects(run).flatMap(item => item.refs ?? []).map(ref => ref.hash),
    ];
    if (step.provider === 'manual') {
      run.state = step.state = 'waiting';
      this.save(run);
      return;
    }
    const controller = new AbortController();
    this.active = { id: run.id, controller };
    run.state = step.state = 'running';
    step.startedAt = timestamps();
    this.save(run);
    const streamKey = `step-${run.index}`;
    try {
      let ws = {
        sourceText: run.source && !run.source.file ? run.source.text : undefined,
        localContext: [],
        liveReadOnly: false,
        workspaceRoot: undefined,
        allowWorkspaceHooks: false,
        extraWorkspaces: [],
        folders: [],
        timeoutMinutes: run.overrides?.timeoutMinutes,
        workspaceDrift: false,
      };
      if (run.source?.file || runProjects(run).length) {
        try {
          ws = await this.#resolveWorkspaceInputs(run, { includeSource: Boolean(run.source) });
        } catch (error) {
          run.state = step.state = 'failed';
          step.message = error.code ? 'Could not read a linked file.' : error.message;
          this.save(run);
          return;
        }
      }
      if (ws.workspaceDrift) run.workspaceDrift = true;
      if (controller.signal.aborted) {
        run.state = step.state = 'cancelled';
        this.save(run);
        return;
      }
      const co = this.#callOpts(run, step, ws, streamKey);
      const result = await this.#invoke(run, step, { key: streamKey, stage: 'step', round: null }, {
        prompt: buildPrompt(run, run.index, {
          sourceText: ws.sourceText,
          localContext: ws.localContext,
          liveReadOnly: co.live,
          unrestricted: co.unrestricted,
          folders: this.#folders(ws, step.provider, co.live),
        }),
        model: step.model,
        effort: step.effort,
        workspaceRoot: ws.workspaceRoot,
        liveReadOnly: co.live,
        unrestricted: co.unrestricted,
        allowWorkspaceHooks: ws.allowWorkspaceHooks,
        extraWorkspaces: co.extraWorkspaces,
        timeoutMinutes: ws.timeoutMinutes,
        allowTools: co.allow,
        approval: co.approval,
        signal: controller.signal,
        onStart: info => {
          step.process = info;
          this.save(run);
        },
        onProgress: progress => {
          step.events = typeof progress === 'number' ? progress : progress.events;
          this.#setLiveStream(run.id, streamKey, progress);
        },
      });
      this.#clearLiveStream(run.id, streamKey);
      if (result.state === 'completed') {
        this.#applyDenials(step, result); // completed despite blocked tools (restrictions off): keep them as a notice
        this.finishStep(run, result.text, step.provider, result.telemetry);
      } else {
        run.state = step.state = result.state;
        step.message = result.message;
        this.#applyDenials(step, result);
        if (result.telemetry) step.telemetry = result.telemetry;
        step.lock = result.state === 'interrupted';
        if (!step.lock) delete step.process;
        if (result.state === 'held') step.candidate = result.text;
        this.save(run);
      }
    } catch {
      this.#clearLiveStream(run.id, streamKey);
      run.state = step.state = 'failed';
      step.message = 'The runner could not complete the step.';
      delete step.process;
      this.save(run);
    } finally {
      this.active = undefined;
    }
    if (run.state === 'queued') void this.advance(run);
  }

  async #advanceConsensus(run) {
    if (run.state !== 'queued') return;
    const controller = new AbortController();
    this.active = { id: run.id, controller };

    try {
      while (run.state === 'queued') {
        let ws = {
          sourceText: run.source && !run.source.file ? run.source.text : undefined,
          localContext: [],
          liveReadOnly: false,
          workspaceRoot: undefined,
          allowWorkspaceHooks: false,
          extraWorkspaces: [],
          folders: [],
          timeoutMinutes: run.overrides?.timeoutMinutes,
          workspaceDrift: false,
        };
        if (run.source?.file || runProjects(run).length) {
          try {
            ws = await this.#resolveWorkspaceInputs(run, { includeSource: Boolean(run.source) });
          } catch (error) {
            run.state = 'failed';
            run.consensus.errorMessage = error.code ? 'Could not read a linked file.' : error.message;
            this.save(run);
            return;
          }
        }
        if (ws.workspaceDrift) run.workspaceDrift = true;
        if (controller.signal.aborted) {
          run.state = 'cancelled';
          this.save(run);
          return;
        }

        const c = run.consensus;

        if (c.stage === 'clarifying') {
          const clarify = c.clarify;
          if (clarify.awaiting === 'user') {
            clarify.state = 'waiting';
            run.state = 'waiting';
            this.save(run);
            return;
          }
          if (clarify.provider === 'manual') {
            clarify.state = 'waiting';
            run.state = 'waiting';
            this.save(run);
            return;
          }
          if (this.#pauseForBudget(run, 1)) return;
          clarify.state = 'running';
          clarify.startedAt = timestamps();
          run.state = 'running';
          this.save(run);
          const streamKey = 'clarify';

          const co = this.#callOpts(run, clarify, ws, streamKey);
          const digestParts = await this.#digestParts(run, ws, co);

          const result = await this.#invoke(run, clarify, { key: streamKey, stage: 'clarify', round: 0 }, {
            prompt: buildClarifyPrompt({
              prompt: run.prompt,
              context: run.context,
              localContext: [...digestParts, ...ws.localContext],
              transcript: clarify.transcript,
              turn: clarify.agentTurns + 1,
              maxTurns: clarify.maxTurns,
              liveReadOnly: co.live,
              unrestricted: co.unrestricted,
              workspaceRoot: ws.workspaceRoot,
              folders: this.#folders(ws, clarify.provider, co.live),
            }),
            model: clarify.model,
            effort: clarify.effort,
            workspaceRoot: ws.workspaceRoot,
            liveReadOnly: co.live,
            unrestricted: co.unrestricted,
            allowWorkspaceHooks: ws.allowWorkspaceHooks,
            extraWorkspaces: co.extraWorkspaces,
            timeoutMinutes: ws.timeoutMinutes,
            allowTools: co.allow,
            approval: co.approval,
            signal: controller.signal,
            onStart: info => {
              clarify.process = info;
              this.save(run);
            },
            onProgress: progress => {
              clarify.events = typeof progress === 'number' ? progress : progress.events;
              this.#setLiveStream(run.id, streamKey, progress);
            },
          });
          this.#clearLiveStream(run.id, streamKey);

          if (result.state === 'completed') {
            this.#applyDenials(clarify, result); // completed despite blocked tools (restrictions off): keep them as a notice
            this.#applyClarifyTurn(run, result.text, clarify.provider, result.telemetry);
            return;
          }

          clarify.state = result.state;
          clarify.message = result.message;
          this.#applyDenials(clarify, result);
          if (result.telemetry) clarify.telemetry = result.telemetry;
          clarify.lock = result.state === 'interrupted';
          if (!clarify.lock) delete clarify.process;
          if (result.state === 'held') clarify.candidate = result.text;
          run.state = result.state;
          this.save(run);
          return;
        }

        if (c.stage === 'drafting') {
          const draft = c.initialDraft;
          if (draft.provider === 'manual') {
            draft.state = 'waiting';
            run.state = 'waiting';
            this.save(run);
            return;
          }
          if (this.#pauseForBudget(run, 1)) return;
          draft.state = 'running';
          draft.startedAt = timestamps();
          run.state = 'running';
          this.save(run);
          const streamKey = 'draft';

          const co = this.#callOpts(run, draft, ws, streamKey);
          const digestParts = await this.#digestParts(run, ws, co);

          const result = await this.#invoke(run, draft, { key: streamKey, stage: 'draft', round: 0 }, {
            prompt: buildInitialPlanPrompt({
              prompt: run.prompt,
              context: run.context,
              brief: c.brief?.text,
              localContext: [...digestParts, ...ws.localContext],
              liveReadOnly: co.live,
              unrestricted: co.unrestricted,
              workspaceRoot: ws.workspaceRoot,
              folders: this.#folders(ws, draft.provider, co.live),
              planTargetBytes: this.#planTargetBytes(run),
            }),
            model: draft.model,
            effort: draft.effort,
            workspaceRoot: ws.workspaceRoot,
            liveReadOnly: co.live,
            unrestricted: co.unrestricted,
            allowWorkspaceHooks: ws.allowWorkspaceHooks,
            extraWorkspaces: co.extraWorkspaces,
            timeoutMinutes: ws.timeoutMinutes,
            allowTools: co.allow,
            approval: co.approval,
            signal: controller.signal,
            onStart: info => {
              draft.process = info;
              this.save(run);
            },
            onProgress: progress => {
              draft.events = typeof progress === 'number' ? progress : progress.events;
              this.#setLiveStream(run.id, streamKey, progress);
            },
          });
          this.#clearLiveStream(run.id, streamKey);

          if (result.state === 'completed') {
            this.#applyDenials(draft, result); // completed despite blocked tools (restrictions off): keep them as a notice
            const art = artifact(result.text, draft.provider, this.artifactsDir, this.#artifactMax());
            draft.state = 'completed';
            draft.artifact = art;
            if (result.telemetry) draft.telemetry = result.telemetry;
            delete draft.process;
            delete draft.message;
            delete draft.candidate;

            const planV1 = {
              version: 1,
              text: art.text,
              hash: art.hash,
              source: draft.provider,
              createdAt: timestamps(),
            };
            c.plans.push(planV1);
            c.stage = 'reviewing';
            c.currentRound = 1;
            c.rounds.push(this.#createConsensusRound(1, planV1, c.reviewers));
            c.report = buildSettlementReport(run);
            run.state = 'queued';
            this.save(run);
            continue;
          }

          draft.state = result.state;
          draft.message = result.message;
          this.#applyDenials(draft, result);
          if (result.telemetry) draft.telemetry = result.telemetry;
          draft.lock = result.state === 'interrupted';
          if (!draft.lock) delete draft.process;
          if (result.state === 'held') draft.candidate = result.text;
          run.state = result.state;
          this.save(run);
          return;
        }

        if (c.stage === 'reviewing') {
          const roundObj = c.rounds.find(r => r.round === c.currentRound);
          const currentPlan = c.plans.find(p => p.version === roundObj.planVersion) ?? c.plans.at(-1);
          const priorRounds = c.rounds.filter(r => r.round < roundObj.round);

          for (const rev of roundObj.reviews) {
            if (rev.state === 'pending' && rev.provider === 'manual') {
              rev.state = 'waiting';
            }
          }

          const toRun = roundObj.reviews.filter(rev => rev.state === 'pending' && rev.provider !== 'manual');
          if (toRun.length > 0) {
            // All-or-nothing: a round's reviewers run in parallel, so the whole batch must fit the budget.
            if (this.#pauseForBudget(run, toRun.length)) return;
            roundObj.state = 'running';
            run.state = 'running';
            for (const rev of toRun) {
              rev.state = 'running';
              rev.startedAt = timestamps();
            }
            this.save(run);

            await Promise.all(
              toRun.map(async rev => {
                const streamKey = `round-${roundObj.round}-${rev.slotId}`;
                try {
                  const co = this.#callOpts(run, rev, ws, streamKey);
                  const digestParts = await this.#digestParts(run, ws, co);
                  const prevItem = priorRounds.at(-1)?.reviews.find(item => item.slotId === rev.slotId);
                  const returning = isReturningReviewer(prevItem, rev);
                  const delivery = this.#planDelivery(run, rev, co, ws, { roundObj, currentPlan, priorRounds, returning });
                  const resume = this.#resumePlan(run, rev, { roundObj, priorRounds, prevItem, returning, currentPlan });
                  const callOptions = (prompt, extra = {}) => ({
                    prompt,
                    model: rev.model,
                    effort: rev.effort,
                    workspaceRoot: ws.workspaceRoot,
                    liveReadOnly: co.live,
                    unrestricted: co.unrestricted,
                    allowWorkspaceHooks: ws.allowWorkspaceHooks,
                    extraWorkspaces: delivery.mode === 'package' && !extra.resumeSessionId ? [...co.extraWorkspaces, { root: delivery.root, allowWorkspaceHooks: false }] : co.extraWorkspaces,
                    timeoutMinutes: ws.timeoutMinutes,
                    allowTools: co.allow,
                    approval: co.approval,
                    persistSession: run.overrides?.resumeReviewers === true,
                    ...extra,
                    signal: controller.signal,
                    onStart: info => {
                      rev.process = info;
                      this.save(run);
                    },
                    onProgress: progress => {
                      rev.events = typeof progress === 'number' ? progress : progress.events;
                      this.#setLiveStream(run.id, streamKey, progress);
                    },
                  });
                  let result;
                  if (resume) {
                    result = await this.#invoke(run, rev, { key: streamKey, stage: 'review', round: roundObj.round, slotId: rev.slotId, planMode: 'resume' },
                      callOptions(buildResumedReviewPrompt({
                        round: roundObj.round,
                        maxRounds: c.maxRounds,
                        reviewerLabel: rev.label,
                        currentPlan,
                        previousPlan: resume.prevPlan,
                        previousRounds: priorRounds,
                        slotId: rev.slotId,
                        planDiff: resume.diff,
                        liveReadOnly: co.live,
                        workspaceRoot: ws.workspaceRoot,
                        folders: this.#folders(ws, rev.provider, co.live),
                      }), { resumeSessionId: resume.sessionId }));
                    // A resume that fails (e.g. the session is gone) falls back once to a fresh, full-context review.
                    if (result.state === 'failed' && !controller.signal.aborted) {
                      rev.resumeFallback = result.message ?? 'Resume failed.';
                      result = null;
                    }
                  }
                  if (!result) result = await this.#invoke(run, rev, { key: streamKey, stage: 'review', round: roundObj.round, slotId: rev.slotId, planMode: delivery.mode }, callOptions(
                    buildConsensusReviewPrompt({
                      taskPrompt: run.prompt,
                      context: run.context,
                      round: roundObj.round,
                      maxRounds: c.maxRounds,
                      reviewerLabel: rev.label,
                      currentPlan,
                      previousRounds: priorRounds,
                      brief: c.brief?.text,
                      localContext: [...digestParts, ...ws.localContext],
                      liveReadOnly: co.live,
                      unrestricted: co.unrestricted,
                      workspaceRoot: ws.workspaceRoot,
                      folders: this.#folders(ws, rev.provider, co.live),
                      planTargetBytes: this.#planTargetBytes(run),
                      returning,
                      planPackage: delivery.mode === 'package' ? { text: delivery.text } : null,
                    })));
                  this.#clearLiveStream(run.id, streamKey);

                  if (result.state === 'completed') {
                    this.#applyDenials(rev, result); // completed despite blocked tools (restrictions off): keep them as a notice
                    this.#applyCompletedConsensusReview(rev, result.text, rev.provider, result.telemetry);
                  } else {
                    rev.state = result.state;
                    rev.message = result.message;
                    this.#applyDenials(rev, result);
                    if (result.telemetry) rev.telemetry = result.telemetry;
                    rev.lock = result.state === 'interrupted';
                    if (!rev.lock) delete rev.process;
                    if (result.state === 'held') rev.candidate = result.text;
                  }
                } catch {
                  this.#clearLiveStream(run.id, streamKey);
                  rev.state = 'failed';
                  rev.message = 'Reviewer failed unexpectedly.';
                  delete rev.process;
                }
                this.save(run);
              }),
            );
          }

          c.report = buildSettlementReport(run);

          if (controller.signal.aborted) {
            for (const rev of roundObj.reviews) {
              if (['pending', 'running', 'waiting'].includes(rev.state)) rev.state = 'cancelled';
            }
            roundObj.state = 'cancelled';
            run.state = 'cancelled';
            this.save(run);
            return;
          }

          const pausePriority = ['interrupted', 'failed', 'held', 'waiting'];
          const blockingPause = pausePriority.find(st => roundObj.reviews.some(r => r.state === st));
          if (blockingPause) {
            roundObj.state = blockingPause;
            run.state = blockingPause;
            this.save(run);
            return;
          }

          const allSettled = roundObj.reviews.every(r => r.settled === true);
          if (allSettled) {
            roundObj.state = 'settled';
            c.stage = 'settled';
            c.outcome = 'settled';
            c.settledPlan = currentPlan;
            c.report = buildSettlementReport(run);
            run.state = 'completed';
            this.save(run);
            return;
          }

          if (roundObj.round >= c.maxRounds) {
            roundObj.state = 'unsettled';
            c.stage = 'unsettled';
            c.outcome = 'max-rounds-reached';
            c.report = buildSettlementReport(run);
            run.state = 'unsettled';
            this.save(run);
            return;
          }

          roundObj.state = 'needs-revision';
          roundObj.revision = {
            targetVersion: currentPlan.version + 1,
            provider: c.author.provider,
            model: c.author.model,
            ...(c.author.effort ? { effort: c.author.effort } : {}),
            state: 'pending',
          };
          c.stage = 'revising';
          c.report = buildSettlementReport(run);
          run.state = 'queued';
          this.save(run);
          continue;
        }

        if (c.stage === 'revising') {
          const roundObj = c.rounds.find(r => r.round === c.currentRound);
          const currentPlan = c.plans.find(p => p.version === roundObj.planVersion) ?? c.plans.at(-1);
          const revStep = roundObj.revision;

          if (revStep.provider === 'manual') {
            revStep.state = 'waiting';
            run.state = 'waiting';
            this.save(run);
            return;
          }

          if (this.#pauseForBudget(run, 1)) return;
          revStep.state = 'running';
          revStep.startedAt = timestamps();
          run.state = 'running';
          this.save(run);
          const streamKey = `round-${roundObj.round}-revise`;

          const co = this.#callOpts(run, revStep, ws, streamKey);
          const digestParts = await this.#digestParts(run, ws, co);

          const result = await this.#invoke(run, revStep, { key: streamKey, stage: 'revise', round: roundObj.round }, {
            prompt: buildConsensusRevisePrompt({
              taskPrompt: run.prompt,
              context: run.context,
              round: roundObj.round,
              currentPlan,
              reviews: roundObj.reviews,
              brief: c.brief?.text,
              localContext: [...digestParts, ...ws.localContext],
              liveReadOnly: co.live,
              unrestricted: co.unrestricted,
              workspaceRoot: ws.workspaceRoot,
              folders: this.#folders(ws, revStep.provider, co.live),
              planTargetBytes: this.#planTargetBytes(run),
            }),
            model: revStep.model,
            effort: revStep.effort,
            workspaceRoot: ws.workspaceRoot,
            liveReadOnly: co.live,
            unrestricted: co.unrestricted,
            allowWorkspaceHooks: ws.allowWorkspaceHooks,
            extraWorkspaces: co.extraWorkspaces,
            timeoutMinutes: ws.timeoutMinutes,
            allowTools: co.allow,
            approval: co.approval,
            signal: controller.signal,
            onStart: info => {
              revStep.process = info;
              this.save(run);
            },
            onProgress: progress => {
              revStep.events = typeof progress === 'number' ? progress : progress.events;
              this.#setLiveStream(run.id, streamKey, progress);
            },
          });
          this.#clearLiveStream(run.id, streamKey);

          if (result.state === 'completed') {
            this.#applyDenials(revStep, result); // completed despite blocked tools (restrictions off): keep them as a notice
            const parsed = parseRevisionOutput(result.text);
            if (!isMarkdown(parsed.planText)) {
              this.#markHeld(run, streamKey);
              revStep.state = 'held';
              revStep.candidate = parsed.planText || result.text;
              revStep.resolutionNotes = parsed.resolutionNotes;
              if (result.telemetry) revStep.telemetry = result.telemetry;
              delete revStep.process;
              revStep.message = 'Revised plan did not match expected Markdown structure. Inspect before continuing.';
              run.state = 'held';
              this.save(run);
              return;
            }
            this.#completeConsensusRevision(run, roundObj, parsed.planText, parsed.resolutionNotes, revStep.provider, result.telemetry);
            continue;
          }

          revStep.state = result.state;
          revStep.message = result.message;
          this.#applyDenials(revStep, result);
          if (result.telemetry) revStep.telemetry = result.telemetry;
          revStep.lock = result.state === 'interrupted';
          if (!revStep.lock) delete revStep.process;
          if (result.state === 'held') {
            const parsed = parseRevisionOutput(result.text);
            revStep.candidate = parsed.planText || result.text;
            revStep.resolutionNotes = parsed.resolutionNotes;
          }
          run.state = result.state;
          this.save(run);
          return;
        }

        break;
      }
    } catch {
      run.state = 'failed';
      if (run.consensus) run.consensus.errorMessage = 'The consensus runner encountered an unexpected error.';
      this.save(run);
    } finally {
      this.#clearLiveStream(run.id);
      this.active = undefined;
    }
  }

  #applyClarifyTurn(run, text, source, telemetry) {
    const c = run.consensus;
    const clarify = c.clarify;
    const art = artifact(text, source, this.artifactsDir, this.#artifactMax());
    const parsed = parseClarifyOutput(text);
    clarify.transcript.push({ role: 'agent', text: art.text, hash: art.hash, source, questions: parsed.questions });
    clarify.agentTurns += 1;
    clarify.ready = parsed.ready;
    clarify.briefDraft = parsed.brief;
    clarify.limitReached = clarify.agentTurns >= clarify.maxTurns || clarifyBytes(clarify) >= maxClarifyTranscriptBytes;
    clarify.awaiting = 'user';
    clarify.state = 'waiting';
    if (telemetry) clarify.telemetry = telemetry;
    delete clarify.process;
    delete clarify.candidate;
    delete clarify.message;
    delete clarify.lock;
    c.report = buildSettlementReport(run);
    run.state = 'waiting';
    this.save(run);
  }

  clarify(id, input = {}) {
    const run = this.get(id);
    const c = run.consensus;
    if (run.mode !== 'consensus' || c?.stage !== 'clarifying' || !c.clarify) {
      throw new Error('This run is not in the requirements discussion stage.');
    }
    const clarify = c.clarify;
    if (['running', 'queued'].includes(run.state) || hasAnyLock(run)) {
      throw new Error('Wait for the current agent turn to finish or stop the run first.');
    }
    this.ensureIdle(id);

    if (input.action === 'draft' || input.action === 'skip') {
      if (!pausedStates.includes(run.state)) throw new Error('The run is not paused for input.');
      let briefArt;
      if (input.brief !== undefined && input.action === 'draft') {
        if (typeof input.brief !== 'string' || !input.brief.trim()) {
          throw new Error('Enter a requirements brief, or skip to draft from the task alone.');
        }
        if (Buffer.byteLength(input.brief) > maxClarifyBriefBytes) throw new Error('The brief must fit within 64 KiB.');
        briefArt = artifact(input.brief, 'user', this.artifactsDir, this.#artifactMax());
      }
      if (briefArt) c.brief = { text: briefArt.text, hash: briefArt.hash, confirmedAt: timestamps() };
      clarify.state = 'completed';
      clarify.skipped = !briefArt;
      delete clarify.process;
      delete clarify.candidate;
      delete clarify.message;
      delete clarify.lock;
      c.stage = 'drafting';
      c.report = buildSettlementReport(run);
      run.state = 'queued';
      this.save(run);
      void this.advance(run);
      return this.get(id);
    }

    if (run.state !== 'waiting' || clarify.awaiting !== 'user') {
      throw new Error('The agent is not waiting for an answer.');
    }
    const answer = typeof input.answer === 'string' ? input.answer.trim() : '';
    if (!answer) throw new Error('Enter an answer.');
    if (Buffer.byteLength(answer) > maxClarifyAnswerBytes) throw new Error('Answers must fit within 16 KiB.');
    if (clarify.limitReached) throw new Error('The discussion limit was reached. Confirm the brief to continue.');
    if (clarifyBytes(clarify) + Buffer.byteLength(answer) > maxClarifyTranscriptBytes) {
      throw new Error('The discussion is too long. Confirm the brief to continue.');
    }
    clarify.transcript.push({ role: 'user', text: answer });
    clarify.awaiting = 'agent';
    clarify.state = 'pending';
    c.report = buildSettlementReport(run);
    run.state = 'queued';
    this.save(run);
    void this.advance(run);
    return this.get(id);
  }

  #applyCompletedConsensusReview(rev, text, source, telemetry) {
    const art = artifact(text, source, this.artifactsDir, this.#artifactMax());
    const parsed = parseReviewVerdict(text);
    rev.artifact = art;
    rev.state = 'completed';
    rev.verdict = parsed.verdict;
    rev.settled = parsed.settled;
    rev.blockingCount = parsed.blockingCount;
    rev.summary = parsed.summary;
    rev.blockingSection = parsed.blockingSection;
    rev.disagreementsSection = parsed.disagreementsSection;
    rev.suggestionsSection = parsed.suggestionsSection;
    if (telemetry) rev.telemetry = telemetry;
    delete rev.process;
    delete rev.candidate;
    delete rev.message;
    delete rev.lock;
  }

  #completeConsensusRevision(run, roundObj, planText, resolutionNotes, source, telemetry) {
    const c = run.consensus;
    const revStep = roundObj.revision;
    const art = artifact(planText, source, this.artifactsDir, this.#artifactMax());
    revStep.artifact = art;
    revStep.resolutionNotes = resolutionNotes;
    revStep.state = 'completed';
    if (telemetry) revStep.telemetry = telemetry;
    delete revStep.process;
    delete revStep.candidate;
    delete revStep.message;
    delete revStep.lock;

    const nextPlan = {
      version: revStep.targetVersion,
      text: art.text,
      hash: art.hash,
      source,
      resolutionNotes,
      createdAt: timestamps(),
    };
    c.plans.push(nextPlan);
    roundObj.state = 'revised';

    const nextRoundNum = roundObj.round + 1;
    c.currentRound = nextRoundNum;
    c.stage = 'reviewing';
    c.rounds.push(this.#createConsensusRound(nextRoundNum, nextPlan, c.reviewers));
    c.report = buildSettlementReport(run);
    run.state = 'queued';
    this.save(run);
  }

  #findPausedConsensusTarget(run, targetSlotId) {
    const c = run.consensus;
    if (c.stage === 'clarifying') return { kind: 'clarify', item: c.clarify };
    if (c.stage === 'drafting') return { kind: 'draft', item: c.initialDraft };
    const roundObj = c.rounds.find(r => r.round === c.currentRound);
    if (c.stage === 'revising' && roundObj?.revision) {
      return { kind: 'revision', roundObj, item: roundObj.revision };
    }
    if (c.stage === 'reviewing' && roundObj) {
      const item = targetSlotId
        ? roundObj.reviews.find(r => r.slotId === targetSlotId)
        : roundObj.reviews.find(r => ['waiting', 'held', 'failed'].includes(r.state));
      if (item) return { kind: 'review', roundObj, item };
    }
    return null;
  }

  import(id, text, options = {}) {
    const run = this.get(id);
    if (run.mode === 'implement') return this.impl.import(id, text, options);
    if (!['waiting', 'held', 'failed'].includes(run.state)) throw new Error('This step cannot accept an artifact.');
    this.ensureIdle(id);
    if (!isMarkdown(text)) throw new Error('Supply substantive Markdown with a heading.');

    if (run.mode === 'consensus') {
      const target = this.#findPausedConsensusTarget(run, options.slotId);
      if (!target || !['waiting', 'held', 'failed'].includes(target.item.state)) {
        throw new Error('No matching paused consensus step found.');
      }
      if (target.kind === 'clarify') {
        if (target.item.awaiting !== 'agent') throw new Error('Answer the questions or confirm the brief instead.');
        this.#applyClarifyTurn(run, text, 'manual');
        return this.get(id);
      }
      if (target.kind === 'draft') {
        const art = artifact(text, 'manual', this.artifactsDir, this.#artifactMax());
        target.item.state = 'completed';
        target.item.artifact = art;
        delete target.item.candidate;
        delete target.item.message;
        const planV1 = { version: 1, text: art.text, hash: art.hash, source: 'manual', createdAt: timestamps() };
        run.consensus.plans.push(planV1);
        run.consensus.stage = 'reviewing';
        run.consensus.currentRound = 1;
        run.consensus.rounds.push(this.#createConsensusRound(1, planV1, run.consensus.reviewers));
      } else if (target.kind === 'review') {
        this.#applyCompletedConsensusReview(target.item, text, 'manual');
      } else if (target.kind === 'revision') {
        const parsed = parseRevisionOutput(text);
        this.#completeConsensusRevision(run, target.roundObj, parsed.planText || text, parsed.resolutionNotes, 'manual');
        void this.advance(run);
        return this.get(id);
      }
      run.consensus.report = buildSettlementReport(run);
      run.state = 'queued';
      this.save(run);
      void this.advance(run);
      return this.get(id);
    }

    this.finishStep(run, text, 'manual');
    void this.advance(run);
    return this.get(id);
  }

  approve(id, options = {}) {
    const run = this.get(id);
    if (run.mode === 'implement') throw new Error('Approve is not available for implement runs: reviews must pass strict validation.');
    if (run.state !== 'held') throw new Error('This step has no output awaiting review.');
    this.ensureIdle(id);

    if (run.mode === 'consensus') {
      const target = this.#findPausedConsensusTarget(run, options.slotId);
      if (!target || target.item.state !== 'held' || !target.item.candidate) {
        throw new Error('No held consensus output found.');
      }
      const acceptedSource = `${target.item.provider} (user accepted)`;
      if (target.kind === 'clarify') {
        this.#applyClarifyTurn(run, target.item.candidate, acceptedSource);
        return this.get(id);
      }
      if (target.kind === 'draft') {
        const art = artifact(target.item.candidate, acceptedSource, this.artifactsDir, this.#artifactMax());
        target.item.state = 'completed';
        target.item.artifact = art;
        delete target.item.candidate;
        delete target.item.message;
        const planV1 = { version: 1, text: art.text, hash: art.hash, source: acceptedSource, createdAt: timestamps() };
        run.consensus.plans.push(planV1);
        run.consensus.stage = 'reviewing';
        run.consensus.currentRound = 1;
        run.consensus.rounds.push(this.#createConsensusRound(1, planV1, run.consensus.reviewers));
      } else if (target.kind === 'review') {
        this.#applyCompletedConsensusReview(target.item, target.item.candidate, acceptedSource);
      } else if (target.kind === 'revision') {
        this.#completeConsensusRevision(
          run,
          target.roundObj,
          target.item.candidate,
          target.item.resolutionNotes || 'Accepted by user.',
          acceptedSource,
        );
        void this.advance(run);
        return this.get(id);
      }
      run.consensus.report = buildSettlementReport(run);
      run.state = 'queued';
      this.save(run);
      void this.advance(run);
      return this.get(id);
    }

    const step = run.steps[run.index];
    this.finishStep(run, step.candidate, step.provider + ' (user accepted)', step.telemetry);
    void this.advance(run);
    return this.get(id);
  }

  resumeConsensus(id, { slotId, provider, model, extraRounds, extraCalls, allowTools } = {}) {
    const run = this.get(id);
    if (run.mode !== 'consensus') throw new Error('This action is only available for consensus runs.');
    if (['running', 'queued'].includes(run.state) || hasAnyLock(run)) {
      throw new Error('Stop the active run first.');
    }
    this.#seedLedger(run); // before any provider/model swap below rewrites the items

    this.ensureIdle(id);
    const c = run.consensus;
    const wantsAllow = allowTools !== undefined && allowTools !== null;
    if (wantsAllow && ['budget-reached', 'unsettled'].includes(run.state)) {
      throw new Error('Allowed tools can only be set when retrying a held item.');
    }

    // Case 0: paused by the model-call budget -> raise it by `extraCalls` and continue exactly where it stopped.
    if (run.state === 'budget-reached') {
      const add = extraCalls;
      if (!Number.isInteger(add) || add < 1 || add > runLimitSpecs.maxModelCalls.max) {
        throw new Error(`Raise the budget by a whole number of calls from 1 to ${runLimitSpecs.maxModelCalls.max}.`);
      }
      const raised = (run.maxModelCalls ?? 0) + add;
      if (raised > runBudgetHardCap) throw new Error(`A run's model call budget cannot exceed ${runBudgetHardCap}.`);
      run.maxModelCalls = raised;
      delete c.budgetPause;
      c.outcome = undefined;
      c.report = buildSettlementReport(run);
      run.state = 'queued';
      this.save(run);
      void this.advance(run);
      return this.get(id);
    }

    // Case 1: Unsettled at maxRounds -> add extra rounds and start revision -> next verification round
    if (run.state === 'unsettled' && c.stage === 'unsettled') {
      const add = Number.isInteger(extraRounds) && extraRounds >= 1 && extraRounds <= 3 ? extraRounds : 1;
      const totalCeiling = this.#limits().totalRoundsCeiling;
      if (c.maxRounds + add > totalCeiling) {
        throw new Error(`Maximum total rounds limit (${totalCeiling}) reached (Settings → Limits).`);
      }
      c.maxRounds += add;
      const roundObj = c.rounds.find(r => r.round === c.currentRound);
      const currentPlan = c.plans.at(-1);
      roundObj.state = 'needs-revision';
      roundObj.revision = {
        targetVersion: currentPlan.version + 1,
        provider: provider ?? c.author.provider,
        model: provider ? model : (model ?? c.author.model),
        state: 'pending',
      };
      this.#checkStep(roundObj.revision.provider, roundObj.revision.model);
      this.#recordLabels(run, [roundObj.revision.provider]);
      c.stage = 'revising';
      c.outcome = undefined;
      c.report = buildSettlementReport(run);
      run.state = 'queued';
      this.save(run);
      void this.advance(run);
      return this.get(id);
    }

    // Case 2: Failed, cancelled, or interrupted consensus step -> reset unfinished items in current stage and re-run
    if (!['failed', 'cancelled', 'interrupted', 'held', 'waiting'].includes(run.state)) {
      throw new Error('Consensus run is already completed.');
    }
    if (provider) {
      this.#checkStep(provider, model);
      this.#recordLabels(run, [provider]);
    }

    // "Retry with these tools allowed": re-runs only the one held item with an allowlist stored on it.
    let allowList;
    if (wantsAllow) {
      const roundObj = c.rounds.find(r => r.round === c.currentRound);
      let target;
      if (c.stage === 'clarifying') target = c.clarify;
      else if (c.stage === 'drafting') target = c.initialDraft;
      else if (c.stage === 'revising') target = roundObj?.revision;
      else if (c.stage === 'reviewing') {
        if (!slotId) throw new Error('Choose which reviewer to retry.');
        target = roundObj?.reviews.find(r => r.slotId === slotId);
      }
      if (!target || target.state !== 'held') throw new Error('Only a held item can be retried with tools allowed.');
      allowList = validateAllowTools(provider ?? target.provider, allowTools);
      if (!allowList.length) throw new Error('Choose at least one tool to allow.');
    }
    const applyAllow = item => {
      if (!wantsAllow) { delete item.allowTools; delete item.allowed; return; }
      item.allowTools = allowList;
    };

    if (c.stage === 'clarifying' && c.clarify) {
      const clarify = c.clarify;
      if (clarify.awaiting === 'user') {
        clarify.state = 'waiting';
        run.state = 'waiting';
        this.save(run);
        return this.get(id);
      }
      if (provider) {
        clarify.provider = provider;
        clarify.model = model;
        delete clarify.effort;
      }
      clarify.state = 'pending';
      delete clarify.message;
      delete clarify.candidate;
      delete clarify.denials;
      applyAllow(clarify);
    } else if (c.stage === 'drafting' && c.initialDraft) {
      if (provider) {
        c.initialDraft.provider = provider;
        c.initialDraft.model = model;
        delete c.initialDraft.effort;
      }
      c.initialDraft.state = 'pending';
      delete c.initialDraft.message;
      delete c.initialDraft.candidate;
      delete c.initialDraft.denials;
      applyAllow(c.initialDraft);
    } else if (c.stage === 'reviewing') {
      const roundObj = c.rounds.find(r => r.round === c.currentRound);
      for (const rev of roundObj?.reviews ?? []) {
        if (slotId ? rev.slotId === slotId : rev.state !== 'completed') {
          if (provider && (!slotId || rev.slotId === slotId)) {
            rev.provider = provider;
            rev.model = model;
            delete rev.effort;
            rev.label = model ? `${this.#name(provider)} (${model})` : this.#name(provider);
          }
          rev.state = 'pending';
          delete rev.message;
          delete rev.candidate;
          delete rev.denials;
          applyAllow(rev);
        }
      }
    } else if (c.stage === 'revising') {
      const roundObj = c.rounds.find(r => r.round === c.currentRound);
      if (roundObj?.revision) {
        if (provider) {
          roundObj.revision.provider = provider;
          roundObj.revision.model = model;
          delete roundObj.revision.effort;
        }
        roundObj.revision.state = 'pending';
        delete roundObj.revision.message;
        delete roundObj.revision.candidate;
        delete roundObj.revision.denials;
        applyAllow(roundObj.revision);
      }
    }
    run.state = 'queued';
    this.save(run);
    void this.advance(run);
    return this.get(id);
  }

  finalizeConsensus(id) {
    const run = this.get(id);
    if (run.mode !== 'consensus') throw new Error('Only consensus runs can be finalized.');
    if (!['unsettled', 'budget-reached', 'failed', 'cancelled', 'waiting', 'held'].includes(run.state)) {
      throw new Error('Consensus run cannot be finalized in its current state.');
    }
    this.ensureIdle(id);
    const latestPlan = run.consensus.plans.at(-1);
    if (!latestPlan) throw new Error('No plan version exists yet to finalize.');
    run.consensus.stage = 'settled';
    run.consensus.outcome = 'accepted-by-user';
    delete run.consensus.budgetPause;
    run.consensus.settledPlan = latestPlan;
    run.consensus.report = buildSettlementReport(run);
    run.state = 'completed';
    this.save(run);
    return this.get(id);
  }

  async stop(id) {
    const run = this.get(id);
    this.approvals.cancelRun(id);
    if (this.active?.id === id) {
      this.active.controller.abort();
      return;
    }
    if (run.mode === 'implement') {
      const owned = run.state === 'interrupted' ? (await import('./implement-run.js')).implProcessItems(run.implement).filter(item => item.owned && item.process?.identity) : [];
      if (owned.length) {
        await Promise.all(owned.map(async item => {
          const { pid, identity } = item.process;
          if (sameProcess(identity, await processIdentity(pid)) && groupSignal(pid, 'SIGTERM')) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            if (sameProcess(identity, await processIdentity(pid))) groupSignal(pid, 'SIGKILL');
          }
          item.lock = false;
          item.owned = false;
          delete item.process;
        }));
        this.save(run);
        return;
      }
      const locked = (await import('./implement-run.js')).implProcessItems(run.implement).filter(item => item.lock);
      if (run.state === 'interrupted' && locked.length) {
        // "Not mine, clear the lock" for uncertain locks.
        for (const item of locked) { item.lock = false; delete item.process; }
        this.save(run);
        return;
      }
      return this.impl.stop(run);
    }

    if (run.mode === 'consensus' && run.state === 'interrupted') {
      const ownedItems = collectConsensusProcesses(run.consensus).filter(item => item.owned && item.process?.identity);
      if (ownedItems.length > 0) {
        await Promise.all(
          ownedItems.map(async item => {
            const { pid, identity } = item.process;
            if (sameProcess(identity, await processIdentity(pid)) && groupSignal(pid, 'SIGTERM')) {
              await new Promise(resolve => setTimeout(resolve, 1000));
              if (sameProcess(identity, await processIdentity(pid))) groupSignal(pid, 'SIGKILL');
            }
          }),
        );
        await this.reconcile();
        return;
      }
    }

    const step = run.steps?.[run.index];
    if (run.state === 'interrupted' && step?.owned && step.process?.identity) {
      const { pid, identity } = step.process;
      if (sameProcess(identity, await processIdentity(pid)) && groupSignal(pid, 'SIGTERM')) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (sameProcess(identity, await processIdentity(pid))) groupSignal(pid, 'SIGKILL');
      }
      await this.reconcile();
      return;
    }

    if (!['queued', 'waiting', 'held', 'budget-reached'].includes(run.state)) throw new Error('There is no active step to stop.');
    run.state = 'cancelled';
    if (step) step.state = 'cancelled';
    if (run.mode === 'consensus') {
      for (const item of collectConsensusProcesses(run.consensus)) {
        if (['pending', 'waiting', 'held'].includes(item.state)) item.state = 'cancelled';
      }
    }
    this.save(run);
  }

  retry(id, index, provider, model, { allowTools } = {}) {
    const prior = this.get(id);
    if (prior.mode === 'implement') throw new Error('Use resume on implement runs.');
    if (prior.mode === 'consensus') {
      throw new Error('Use consensus resume or +1 round controls on consensus runs.');
    }
    if (!Number.isInteger(index) || index < 0 || index >= prior.steps.length || index > prior.index) {
      throw new Error('Choose a step that has already started.');
    }
    if (['running', 'queued'].includes(prior.state) || prior.steps[prior.index]?.lock) {
      throw new Error('Stop the previous run before retrying.');
    }
    this.#checkStep(provider, model);
    let allowList;
    if (allowTools !== undefined && allowTools !== null) {
      if (prior.state !== 'held' || index !== prior.index) throw new Error('Only a held step can be retried with tools allowed.');
      allowList = validateAllowTools(provider, allowTools);
      if (!allowList.length) throw new Error('Choose at least one tool to allow.');
    }
    this.ensureIdle(id);
    if (['waiting', 'held'].includes(prior.state)) {
      const closed = this.get(id);
      closed.state = closed.steps[closed.index].state = 'cancelled';
      this.save(closed);
    }
    const steps = prior.steps.map((step, position) => {
      if (position < index) return step;
      return {
        role: step.role,
        provider: position === index ? provider : step.provider,
        model: position === index ? model : step.model,
        state: 'pending',
        ...(position === index && allowList ? { allowTools: allowList } : {}),
      };
    });
    const run = { ...prior, id: randomUUID(), retryOf: id, createdAt: timestamps(), state: 'queued', index, steps, calls: [] };
    delete run.callsTruncated;
    delete run.live;
    delete run.pendingApprovals;
    delete run.translations;
    delete run.usageSummary;
    this.#recordLabels(run, steps.map(step => step.provider));
    this.save(run);
    void this.advance(run);
    return this.get(run.id);
  }
}
