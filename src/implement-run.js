// Implement runs (plan §4, §7–§12): a separate run linked to a settled planning run (`mode: 'implement'`,
// `planOf`). The Runner keeps one dispatch branch per entry point and delegates here. Milestone scope:
// Manual implementer (plus the interim unconfined lead-author agent when tool restrictions are off), enclosed
// reviews by API providers or manual paste, keep-branch / export-patch / discard deliveries, no in-app merge.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { formatEnclosed } from './consensus.js';
import { ensureSetup, gateOutcome, normalizePolicy, policyHash, prepareAttempt, removeAttempt, runChecks, suggestFromPackageJson } from './checks.js';
import { branchName, createGit, manualLandingCommands, within } from './gitrepo.js';
import { landingProbeFor } from './landing-probe.js';
import { createBlobStore } from './blobs.js';
import {
  buildCodeReviewPrompt, buildFixPrompt, buildImplementPrompt, buildImplementationReport, detectWarnings, disclosureHash,
  estimateImplementCalls, evaluateEvidence, folderCoverage, isHookFile, observedReads, latestCandidate, makeHold, parseCodeReview,
} from './implement.js';
import { groupSignal, processIdentity, sameProcess } from './providers.js';
import { envGet } from './platform.js';
import { enclosedJail, folderReviewJail, implementerJail, jailAvailable, JAIL_REV } from './jail.js';
import { implLimitSpecs, modelPattern, runBudgetHardCap, validEfforts } from './settings.js';

const now = () => new Date().toISOString();
const BUILTIN = new Set(['claude', 'codex', 'agy']);
const MAX_PATCH_BYTES = 8 * 1024 * 1024;
const LIVE_TAIL = 64 * 1024;

export function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

/**
 * The write-profile launch options for a confined implementer. Shared with scripts/provider-spike.mjs so the canary
 * exercises exactly the product's launch path. Codex sandboxes itself (nested Seatbelt is refused), so it is not wrapped.
 */
export function confinedCallOptions({ provider, work, privateGitDir, toplevel, dataDir, mbaPort, readAllow = [], home }) {
  const opts = { profile: 'write', allowEmptyOutput: true, holdOnDenial: false, requireMarkdownHeading: false, workspaceRoot: work };
  if (provider !== 'codex') {
    opts.jail = ({ scratchDir } = {}) => implementerJail({
      cli: provider, workDir: work, gitPointer: join(work, '.git'), scratchDir, dataDir, deny: [privateGitDir, toplevel], mbaPort, readAllow, ...(home ? { home } : {}),
    });
  }
  return opts;
}

/** The folder-review launch options (export readable, nothing else). Shared with scripts/provider-spike.mjs. */
export function folderReviewCallOptions({ provider, exportDir, runDir, privateGitDir, toplevel, dataDir, mbaPort, home }) {
  const deny = [privateGitDir, toplevel, join(runDir, 'work'), join(runDir, 'gate')];
  const opts = { profile: 'folder-review', reviewExport: exportDir };
  // Codex sandboxes itself with a named permission profile (nested Seatbelt is refused), so it is not wrapped.
  if (provider !== 'codex') {
    opts.jail = ({ scratchDir }) => folderReviewJail({ cli: provider, scratchDir, exportDir, dataDir, deny, mbaPort, ...(home ? { home } : {}) });
  }
  return opts;
}

function providerKind(id) {
  if (id === 'manual') return 'manual';
  if (BUILTIN.has(id)) return 'builtin';
  if (typeof id === 'string' && id.startsWith('api:')) return 'api';
  if (typeof id === 'string' && id.startsWith('custom:')) return 'custom';
  return 'unknown';
}

function sectionOf(text, heading) {
  const lines = String(text ?? '').split('\n');
  const start = lines.findIndex(line => new RegExp(`^#{1,6}\\s+${heading}\\b`, 'i').test(line));
  if (start < 0) return '';
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s+\S/.test(line)) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

/** Every item with a recorded process in an implement run (for locks, reconcile and stop). */
export function implProcessItems(impl) {
  if (!impl) return [];
  const items = [];
  for (const setup of impl.setups ?? []) for (const step of setup.steps ?? []) items.push(step);
  for (const step of impl.prepare?.setupBuilding?.steps ?? []) items.push(step);
  for (const step of impl.prepare?.baseline?.results?.flatMap(r => r.attempts ?? []) ?? []) items.push(step);
  for (const round of impl.rounds ?? []) {
    for (const step of round.setupBuilding?.steps ?? []) items.push(step);
    for (const pass of round.passes ?? []) items.push(pass);
    for (const gate of round.gates ?? []) for (const r of gate.results ?? []) for (const a of r.attempts ?? []) items.push(a);
    for (const batch of round.batches ?? []) for (const rev of batch.reviews ?? []) items.push(rev);
  }
  return items;
}

export function implHasLock(run) {
  return implProcessItems(run.implement).some(item => item.lock);
}

export function implPending(impl) {
  return Boolean(impl?.journal) || Boolean(impl?.repo && !['removed', 'missing'].includes(impl.repo.state));
}

export function implBrief(run) {
  const impl = run.implement ?? {};
  return {
    stage: impl.stage,
    round: impl.counters?.round ?? 0,
    maxRounds: impl.config?.maxRounds,
    outcome: impl.outcome,
    branch: impl.repo?.branch,
    pending: implPending(impl),
    hold: impl.hold?.kind,
    awaiting: impl.awaiting?.kind,
  };
}

/** Classifies a process group whose leader is gone (§5.6). */
export function classifyLeaderless({ recordedBoot, boot, leaderStartMs, members = [], runDir }) {
  if (!members.length) return 'gone';
  if (!recordedBoot || recordedBoot !== boot) return 'uncertain';
  const ok = members.every(m => Number.isFinite(m.startMs) && m.startMs >= leaderStartMs && typeof m.cwd === 'string' &&
    (m.cwd === runDir || m.cwd.startsWith(runDir + '/')));
  return ok ? 'owned' : 'uncertain';
}

/**
 * Pure canary eligibility check: requires an exact CLI version match, current JAIL_REV, unconditional read attestation,
 * plus write/noNetwork when requested by the profile.
 */
export function canaryMatches(canaries, cli, profile, version, need = {}) {
  if (!version || typeof version !== 'string') return false;
  return (canaries ?? []).some(c => c.cli === cli && c.profile === profile && c.read === true &&
    c.version === version && (c.jailRev === undefined || c.jailRev === JAIL_REV) &&
    (!need.write || c.write === true) && (!need.noNetwork || c.noNetwork === true));
}

export class ImplementController {
  constructor(runner) {
    this.runner = runner;
    this.deps = null;
    this.mutex = new Set();
  }

  /** deps: { git, blobs, jail, implRoot(), settings(), mbaPort(), recipient(id), pathDirs() } */
  configure(deps = {}) {
    const blobDir = this.runner.artifactsDir;
    // Starting the planning server does not require a supported Git implementation.
    let git = deps.git;
    this.deps = {
      get git() { return git ??= createGit(); },
      blobs: deps.blobs ?? createBlobStore(blobDir),
      jail: deps.jail ?? { available: jailAvailable() },
      implRoot: deps.implRoot ?? (() => join(this.runner.dataDir ?? '/nonexistent', 'impl')),
      settings: deps.settings ?? (() => ({ enabled: false, limits: {}, canaries: [], readAllow: [], baseline: true, branchPrefix: 'mba/', checkNetwork: 'loopback' })),
      mbaPort: deps.mbaPort ?? (() => null),
      recipient: deps.recipient ?? (id => ({ provider: id, kind: providerKind(id) })),
      pathDirs: deps.pathDirs ?? (async () => (envGet(process.env, 'PATH') ?? '').split(delimiter)),
      identify: deps.identify,
      cliVersion: deps.cliVersion ?? (async () => null),
      dataDir: deps.dataDir ?? this.runner.dataDir,
      // §11.2 #8: the lock-first landing must have passed the probe for the installed git (re-run when it changes).
      landingProbe: deps.landingProbe ?? (async gitVersion => landingProbeFor(gitVersion)),
      landingFault: deps.landingFault,
    };
    return this;
  }

  get d() {
    if (!this.deps) this.configure();
    return this.deps;
  }

  limits() {
    const configured = this.d.settings().limits ?? {};
    const out = {};
    for (const [key, spec] of Object.entries(implLimitSpecs)) {
      const v = configured[key];
      out[key] = Number.isInteger(v) && v >= spec.min && v <= spec.max ? v : spec.default;
    }
    return out;
  }

  async withMutex(id, fn) {
    if (this.mutex.has(id)) throw conflict('Another action on this run is in progress.');
    this.mutex.add(id);
    try {
      return await fn();
    } finally {
      this.mutex.delete(id);
    }
  }

  // ---- participants and disclosure (§9.5) ----------------------------------------------------------------------------

  /** A passing canary for this CLI and profile, recorded for the installed version and current JAIL_REV. */
  hasCanary(cli, profile, version, need = {}) {
    return canaryMatches(this.d.settings().canaries, cli, profile, version, need);
  }

  /** Folder access (§9.1): a built-in CLI with a passing folder-review canary for the installed version. */
  folderEligibility(provider, versions = {}) {
    if (!BUILTIN.has(provider)) return { ok: false, reason: 'Folder access is only for built-in CLIs.' };
    if (!this.d.jail.available) return { ok: false, reason: 'The app jail is not available on this machine.' };
    if (!versions[provider]) return { ok: false, reason: 'The CLI version could not be read.' };
    return this.hasCanary(provider, 'folder-review', versions[provider])
      ? { ok: true }
      : { ok: false, reason: 'No passing folder-review canary is recorded for this CLI version. It reviews enclosed only.' };
  }

  /**
   * Confined implementer (§5.3, Phase 6): only a built-in CLI whose `write` canary (R-W and R-R; Codex also R-N,
   * because its shell is always present) is recorded for the installed version. Claude and agy run in the app jail.
   */
  implementerEligibility(provider, versions = {}) {
    if (!BUILTIN.has(provider)) return { ok: false, reason: 'Only a built-in CLI can implement.' };
    if (provider !== 'codex' && !this.d.jail.available) return { ok: false, reason: 'The app jail is not available on this machine.' };
    if (!versions[provider]) return { ok: false, reason: 'The CLI version could not be read.' };
    return this.hasCanary(provider, 'write', versions[provider], { write: true, noNetwork: provider === 'codex' })
      ? { ok: true }
      : { ok: false, reason: 'No passing write-profile canary is recorded for this CLI version (scripts/provider-spike.mjs).' };
  }

  async cliVersions(providers) {
    const out = {};
    for (const p of new Set(providers.filter(id => BUILTIN.has(id)))) out[p] = await this.d.cliVersion(p).catch(() => null);
    return out;
  }

  reviewerEligibility(provider, versions = {}) {
    const kind = providerKind(provider);
    if (kind === 'manual') return { ok: true };
    if (kind === 'api') {
      try { this.runner.hooks.check?.(provider); } catch (error) { return { ok: false, reason: error.message }; }
      return { ok: true };
    }
    if (kind === 'custom') return { ok: false, reason: 'Custom agents take no part in implement runs.' };
    if (kind === 'builtin') {
      if (!this.d.jail.available) return { ok: false, reason: 'The app jail is not available on this machine.' };
      if (!versions[provider]) return { ok: false, reason: 'The CLI version could not be read.' };
      return this.hasCanary(provider, 'diff-review', versions[provider])
        ? { ok: true }
        : { ok: false, reason: 'No passing enclosed-review canary is recorded for this CLI. Use an API provider or a manual paste.' };
    }
    return { ok: false, reason: 'Unknown provider.' };
  }

  fingerprint(provider) {
    return JSON.stringify(this.d.recipient(provider));
  }

  buildDisclosure(implementer, reviewers) {
    const recipients = [];
    if (implementer.provider !== 'manual') {
      recipients.push({ slotId: 'implementer', role: 'implementer', provider: implementer.provider, fingerprint: this.fingerprint(implementer.provider), data: ['plan', 'candidate files', 'test output', 'review findings'] });
    }
    for (const r of reviewers) {
      if (r.provider === 'manual') continue;
      recipients.push({ slotId: r.slotId, role: 'reviewer', provider: r.provider, fingerprint: this.fingerprint(r.provider), data: ['plan', 'diff', 'test output'] });
    }
    return { recipients, hash: disclosureHash(recipients), amendments: [] };
  }

  /** The adapter-side check before every call: fingerprint must equal the confirmed manifest entry. */
  disclosureMismatch(impl, slotId, provider) {
    const entry = impl.disclosure?.recipients?.find(r => r.slotId === slotId);
    const current = this.fingerprint(provider);
    if (!entry) return { slotId, before: null, after: current };
    return entry.fingerprint === current ? null : { slotId, before: entry.fingerprint, after: current };
  }

  // ---- start ---------------------------------------------------------------------------------------------------------

  async prepareStart(planRunId, input = {}) {
    const settings = this.d.settings();
    const planRun = this.runner.get(planRunId);
    if (planRun.mode !== 'consensus' || !planRun.consensus?.settledPlan) throw new Error('Only a planning run with a settled or accepted plan can be implemented.');
    const plan = planRun.consensus.settledPlan;
    const folder = input.folder || planRun.project?.root;
    if (!folder) throw new Error('Choose the target folder (a git repository).');
    const pre = await this.d.git.preflight(folder, { implRoot: this.d.implRoot() });
    const pathDirs = await this.d.pathDirs();
    const limits = this.limits();
    const toolRestrictions = input.toolRestrictions ?? planRun.toolRestrictions ?? true;
    const author = planRun.consensus.author ?? {};
    const versions = await this.cliVersions([author.provider, ...(planRun.consensus.reviewers ?? []).map(r => r.provider), ...(Array.isArray(input.reviewers) ? input.reviewers.map(r => r?.provider) : [])].filter(Boolean));
    const agentEligible = toolRestrictions === false && BUILTIN.has(author.provider);
    const agentReason = !BUILTIN.has(author.provider)
      ? 'The plan\'s lead author is not a built-in CLI.'
      : toolRestrictions !== false
        ? 'The agent implementer runs unconfined inside the workspace copy until confined write profiles exist, so it is offered only when tool restrictions are off for this run.'
        : null;
    let facts = pre.facts;
    let confined = this.implementerEligibility(author.provider, versions);
    // Antigravity is refused while the base contains workspace hooks (§5.5): they cannot be disabled for it.
    if (confined.ok && author.provider === 'agy' && facts && await this.d.git.pathAtCommit(facts, facts.baseSha, (facts.prefix ? `${facts.prefix}/` : '') + '.agents/hooks.json').catch(() => false)) {
      confined = { ok: false, reason: 'The repository contains .agents/hooks.json, which Antigravity would load.' };
    }
    let suggestions = [];
    if (facts) {
      try {
        const pkg = readFileSync(join(facts.toplevel, facts.prefix, 'package.json'), 'utf8');
        suggestions = suggestFromPackageJson(pkg);
      } catch {}
    }
    const out = {
      planRunId, planVersion: plan.version, accepted: planRun.consensus.outcome === 'accepted-by-user',
      target: facts, refusals: pre.refusals, warnings: pre.warnings, suggestions,
      jail: { available: this.d.jail.available },
      implementers: [
        { id: 'manual', label: 'Manual', available: true },
        { id: 'confined', label: `Confined agent (${this.runner.hooks.name?.(author.provider) ?? author.provider ?? '—'})`, provider: author.provider, model: author.model, effort: author.effort, available: confined.ok, reason: confined.reason ?? null },
        { id: 'agent', label: `Lead author agent (${this.runner.hooks.name?.(author.provider) ?? author.provider ?? '—'})`, provider: author.provider, model: author.model, effort: author.effort, available: agentEligible, reason: agentReason, unconfined: true },
      ],
      reviewerChoices: (planRun.consensus.reviewers ?? []).map(r => ({ provider: r.provider, model: r.model, label: r.label, ...this.reviewerEligibility(r.provider, versions), folder: this.folderEligibility(r.provider, versions) })),
      limits,
      toolRestrictions,
    };
    let policy = null;
    let policyError = null;
    if (input.policy) {
      try { policy = normalizePolicy({ checkNetwork: settings.checkNetwork, ...input.policy }, { pathDirs }); } catch (error) { policyError = error.message; }
      if (policy) {
        const needsJail = [...policy.setup, ...policy.checks].some(row => row.mode === 'jail');
        if (needsJail && !this.d.jail.available) policyError = 'The app jail is not available on this machine. Use user-run checks.';
      }
    }
    out.policy = policy;
    out.policyHash = policy?.hash;
    out.policyError = policyError;
    const implementerChoice = ['agent', 'confined'].includes(input.implementer) ? input.implementer : 'manual';
    const implementer = implementerChoice === 'agent'
      ? { provider: author.provider, model: author.model, effort: author.effort, label: `${this.runner.hooks.name?.(author.provider) ?? author.provider} (agent, unconfined)` }
      : implementerChoice === 'confined'
        ? { provider: author.provider, model: author.model, effort: author.effort, confined: true, label: `${this.runner.hooks.name?.(author.provider) ?? author.provider} (confined agent)` }
        : { provider: 'manual', label: 'Manual' };
    const reviewers = (Array.isArray(input.reviewers) ? input.reviewers : []).map((r, i) => ({
      slotId: `r${i + 1}`, provider: r?.provider, model: r?.model || undefined, effort: r?.effort || undefined,
      label: (r?.provider === 'manual' ? 'Manual paste' : this.runner.hooks.name?.(r?.provider) ?? r?.provider) + (r?.model ? ` (${r.model})` : ''),
      access: r?.access === 'folder' ? 'folder' : 'enclosed',
    }));
    out.implementer = implementer;
    out.reviewers = reviewers;
    out.disclosure = this.buildDisclosure(implementer, reviewers);
    const maxRounds = Number.isInteger(input.maxRounds) ? input.maxRounds : Math.min(limits.implMaxRounds, limits.implRoundsCeiling);
    const maxGateFixes = Number.isInteger(input.maxGateFixes) ? input.maxGateFixes : limits.implGateFixes;
    const autoDeliver = ['merge', 'apply'].includes(input.autoDeliver) ? input.autoDeliver : 'none';
    out.config = { maxRounds, maxGateFixes, gateFixCeiling: limits.implGateFixCeiling, baseline: input.baseline ?? settings.baseline !== false, autoDeliver };
    out.estimate = estimateImplementCalls({ implementer: implementer.provider, reviewers, maxRounds, maxGateFixes });
    return { out, planRun, plan, implementerChoice, agentEligible, agentReason, confined, pathDirs, limits, toolRestrictions, versions };
  }

  async preflight(planRunId, input) {
    return (await this.prepareStart(planRunId, input)).out;
  }

  /**
   * "Set up git here" for the plan run's primary folder only (never an arbitrary path): offered when preflight
   * refuses with `not-git` or `no-commits`. Runs `git init -b main` (not-git only) and one initial commit.
   */
  async initRepo(planRunId, folder) {
    const planRun = this.runner.get(planRunId);
    if (planRun.mode !== 'consensus' || !planRun.consensus?.settledPlan) throw new Error('Only a planning run with a settled or accepted plan can be implemented.');
    const primary = planRun.project?.root;
    const real = p => { try { return realpathSync(p); } catch { return null; } };
    if (typeof folder !== 'string' || !primary || !isAbsolute(folder) || !real(folder) || real(folder) !== real(primary)) {
      throw new Error('Git can only be set up in the plan\'s primary project folder.');
    }
    const key = `init:${real(primary)}`;
    return this.withMutex(key, async () => {
      const pre = await this.d.git.preflight(primary, { implRoot: this.d.implRoot() });
      const kind = pre.refusals.find(r => r.id === 'not-git' || r.id === 'no-commits')?.id;
      if (!kind) throw conflict(pre.refusals.length ? pre.refusals[0].message : 'This folder already has a git repository with commits.');
      const res = await this.d.git.initRepo(real(primary), { kind });
      if (!res.ok) throw Object.assign(new Error(res.refusal.message), { payload: { refusal: res.refusal } });
      return { ...res, kind };
    });
  }

  async start(planRunId, input = {}) {
    const { out, planRun, plan, implementerChoice, agentEligible, agentReason, confined, limits, toolRestrictions, versions } = await this.prepareStart(planRunId, input);
    if (out.refusals.length) throw new Error(out.refusals[0].message);
    if (!out.target) throw new Error('The target folder could not be checked.');
    if (out.target.dirty > 0 && input.dirtyChoice !== 'head') {
      throw conflict(`The repository has ${out.target.dirty} uncommitted change(s). Commit first, or start from HEAD and ignore them.`);
    }
    if (implementerChoice === 'agent' && !agentEligible) throw new Error(agentReason);
    if (implementerChoice === 'agent' && input.confirmUnconfined !== true) throw new Error('Confirm that the agent runs unconfined inside the workspace copy.');
    if (implementerChoice === 'confined' && !confined.ok) throw new Error(confined.reason);
    if (!out.policy) throw new Error(out.policyError ?? 'Enter the setup commands and checks.');
    if (out.policyError) throw new Error(out.policyError);
    if (input.policyHash !== out.policyHash) throw conflict('The test policy changed since it was shown. Review it again.');
    if (!out.reviewers.length) throw new Error('Choose at least one reviewer.');
    const maxReviewers = this.runner.hooks.limits?.().maxReviewers ?? 8;
    if (out.reviewers.length > maxReviewers) throw new Error(`Choose at most ${maxReviewers} reviewers.`);
    for (const r of out.reviewers) {
      if (r.model !== undefined && (typeof r.model !== 'string' || !modelPattern.test(r.model))) {
        throw new Error('Invalid reviewer model identifier.');
      }
      if (r.effort !== undefined && (typeof r.effort !== 'string' || !validEfforts.includes(r.effort))) {
        throw new Error('Invalid reviewer reasoning effort.');
      }
      const elig = this.reviewerEligibility(r.provider, versions);
      if (!elig.ok) throw new Error(`${r.label}: ${elig.reason}`);
      if (r.access === 'folder') {
        const folder = this.folderEligibility(r.provider, versions);
        if (!folder.ok) throw new Error(`${r.label}: ${folder.reason}`);
      }
      this.runner.hooks.check?.(r.provider);
    }
    if (input.disclosureHash !== out.disclosure.hash) throw conflict('The disclosure manifest changed since it was shown. Review it again.');
    if (!out.policy.checks.some(row => row.required) && input.confirmNoChecks !== true) {
      throw new Error('No required checks are configured. Confirm that the run can only end unsettled (branch or patch delivery).');
    }
    const automated = implementerChoice !== 'manual' || out.reviewers.some(r => r.provider !== 'manual');
    const budget = input.maxModelCalls;
    if (automated && (!Number.isInteger(budget) || budget < 1 || budget > 500)) throw new Error('A model call budget from 1 to 500 is required.');
    const { maxRounds, maxGateFixes } = out.config;
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > limits.implRoundsCeiling) throw new Error(`Rounds must be 1–${limits.implRoundsCeiling}.`);
    if (!Number.isInteger(maxGateFixes) || maxGateFixes < 0 || maxGateFixes > 5) throw new Error('Gate-fix passes per round must be 0–5.');
    this.runner.ensureIdle();
    const id = randomUUID();
    const settings = this.d.settings();
    const run = {
      id,
      title: `Implement: ${planRun.title ?? 'plan'}`.slice(0, 200),
      createdAt: now(),
      state: 'queued',
      mode: 'implement',
      planOf: planRun.id,
      prompt: planRun.prompt,
      context: planRun.context,
      project: planRun.project,
      projects: planRun.projects,
      steps: [],
      index: 0,
      calls: [],
      callsUsed: 0,
      maxModelCalls: automated ? budget : 0,
      toolRestrictions,
      providerLabels: Object.fromEntries([out.implementer, ...out.reviewers].filter(p => p.provider !== 'manual').map(p => [p.provider, this.runner.hooks.name?.(p.provider) ?? p.provider])),
      implement: {
        plan: { version: plan.version, text: plan.text, hash: plan.hash, source: `run:${planRun.id}` },
        brief: planRun.consensus.brief?.text ? { text: planRun.consensus.brief.text, hash: planRun.consensus.brief.hash } : undefined,
        implementer: out.implementer,
        reviewers: out.reviewers,
        config: { ...out.config, authorTimeoutMinutes: limits.implAuthorTimeoutMinutes, reviewInputKiB: limits.reviewInputKiB, promptLogKiB: limits.promptLogKiB, diffMaxFiles: limits.diffMaxFiles, checkOutputKiB: limits.checkOutputKiB },
        policy: { ...out.policy, rev: 1, amendments: [] },
        disclosure: out.disclosure,
        target: { ...out.target, baseMode: 'head', dirtyAtStart: out.target.dirty },
        repo: undefined,
        branchPrefix: settings.branchPrefix ?? 'mba/',
        provenance: { agentTouched: false, unconfined: false },
        confinement: { checks: out.policy.checks.some(r => r.mode === 'jail') ? 'jail' : out.policy.checks.some(r => r.mode === 'unjailed') ? 'unjailed-manual' : 'user-run', implementer: implementerChoice === 'agent' ? 'unconfined' : implementerChoice === 'confined' ? 'confined' : 'manual' },
        stage: 'preparing',
        counters: { round: 0, gateFixesThisRound: 0, gateFixesTotal: 0, gateRuns: 0, rebuttalsUsed: 0, extensions: [] },
        prepare: { state: 'pending' },
        setups: [],
        rounds: [],
        warnings: out.warnings,
      },
    };
    this.runner.save(run);
    void this.runner.advance(run);
    return this.runner.get(id);
  }

  // ---- context helpers -------------------------------------------------------------------------------------------------

  async ctx(run, signal) {
    const impl = run.implement;
    const settings = this.d.settings();
    return {
      git: this.d.git, runDir: impl.repo.dir, runId: run.id, repo: impl.repo, target: impl.target, policy: impl.policy,
      jail: this.d.jail, pathDirs: await this.d.pathDirs(), blobs: this.d.blobs, dataDir: this.d.dataDir, mbaPort: this.d.mbaPort(),
      readAllow: settings.readAllow ?? [], logBytes: (impl.config.checkOutputKiB ?? 1024) * 1024, identify: this.d.identify,
      onOutput: (key, chunk) => this.stream(run, key, chunk), signal,
    };
  }

  stream(run, key, chunk) {
    const map = this.runner.liveStreams.get(run.id);
    const prev = map?.get(key)?.liveText ?? '';
    let liveText = prev + chunk;
    if (liveText.length > LIVE_TAIL) liveText = liveText.slice(-LIVE_TAIL);
    this.runner.implSetStream(run.id, key, { liveText });
  }

  currentRound(impl) {
    return impl.rounds.at(-1);
  }

  candidatePass(impl) {
    for (const round of [...impl.rounds].reverse()) {
      const pass = [...round.passes].reverse().find(p => p.sha);
      if (pass) return { round, pass };
    }
    return null;
  }

  hold(run, kind, detail, opts) {
    run.implement.hold = makeHold(kind, detail, opts);
    run.state = 'held';
    this.runner.save(run);
  }

  setUnsettled(run, reason) {
    const impl = run.implement;
    impl.stage = 'unsettled';
    impl.unsettledReason = reason;
    impl.outcome = 'unsettled';
    delete impl.hold;
    delete impl.awaiting;
    impl.report = buildImplementationReport(run);
    run.state = 'unsettled';
    this.runner.save(run);
  }

  // ---- the state machine (§4.3) --------------------------------------------------------------------------------------

  async advance(run) {
    if (run.state !== 'queued') return;
    const controller = new AbortController();
    this.runner.active = { id: run.id, controller };
    try {
      let guard = 0;
      while (run.state === 'queued' && !controller.signal.aborted && guard++ < 50) {
        const impl = run.implement;
        run.state = 'running';
        this.runner.save(run);
        if (impl.stage === 'preparing') await this.prepare(run, controller.signal);
        else if (impl.stage === 'testing') await this.test(run, controller.signal);
        else if (impl.stage === 'reviewing') await this.review(run, controller.signal);
        else if (impl.stage === 'implementing' || impl.stage === 'fixing') await this.agentPass(run, controller.signal);
        else { run.state = 'failed'; impl.errorMessage = `Unexpected stage ${impl.stage}.`; this.runner.save(run); }
        if (controller.signal.aborted && (run.state === 'running' || run.state === 'queued')) {
          run.state = 'cancelled';
          this.runner.save(run);
        }
      }
      if (controller.signal.aborted && run.state === 'queued') {
        run.state = 'cancelled';
        this.runner.save(run);
      }
      // Auto-deliver (start-form choice): only on reaching awaiting-approval, never from unsettled.
      if (run.state === 'awaiting-approval' && !controller.signal.aborted) {
        await this.maybeAutoDeliver(run.id);
        Object.assign(run, this.runner.get(run.id));
      }
    } catch (error) {
      run.state = controller.signal.aborted ? 'cancelled' : 'failed';
      run.implement.errorMessage = error.message;
      this.runner.save(run);
    } finally {
      this.runner.implClearStream(run.id);
      this.runner.active = undefined;
    }
  }

  async prepare(run, signal) {
    const impl = run.implement;
    if (!impl.repo) {
      impl.journal = { op: 'create', data: {}, at: now() };
      this.runner.save(run);
      const runDir = join(this.d.implRoot(), run.id);
      impl.repo = await this.d.git.createPrivateRepo({ runDir, runId: run.id, facts: impl.target, branch: branchName(run.implement.plan?.title ?? run.title.replace(/^Implement:\s*/, ''), run.id, impl.branchPrefix) });
      impl.baseTree = await this.d.git.treeOf(impl.repo.gitDir, impl.target.baseSha);
      delete impl.journal;
      impl.prepare = { state: 'running' };
      this.runner.save(run);
    }
    const ctx = await this.ctx(run, signal);
    let setup = null;
    if (impl.policy.setup.length) {
      try {
        const res = await ensureSetup(ctx, { sha: impl.target.baseSha, tree: impl.baseTree, existing: impl.setups, signal, lifecycle: impl.lifecycle, onStep: rec => { impl.prepare.setupBuilding = rec; this.runner.save(run); } });
        setup = res.setup;
        if (!res.reused) impl.setups.push(setup);
        delete impl.prepare.setupBuilding;
        impl.prepare.setupKey = setup.key;
        impl.setupRef = { sha: impl.target.baseSha };
      } catch (error) {
        delete impl.prepare.setupBuilding;
        if (error.cancelled || signal.aborted) { run.state = 'cancelled'; this.runner.save(run); return; }
        impl.prepare.setupFailure = { message: error.message, steps: error.record?.steps ?? [] };
        this.hold(run, 'setup-failed', { stage: 'base', message: error.message, steps: error.record?.steps ?? [] }, { remove: ['fix'] });
        return;
      }
    } else {
      impl.setupRef = { sha: impl.target.baseSha };
    }
    const baselineRows = impl.policy.checks.filter(row => row.mode !== 'user-run');
    if (impl.config.baseline && baselineRows.length && !impl.prepare.baselineDone) {
      const gate = { id: 'baseline', sha: impl.target.baseSha, tree: impl.baseTree, policyRev: impl.policy.rev, state: 'running', startedAt: now(), results: [], skippedArtifacts: [] };
      impl.prepare.baseline = gate;
      this.runner.save(run);
      const res = await runChecks({ ...ctx, policy: { ...impl.policy, checks: baselineRows } }, { gate, sha: impl.target.baseSha, setup, signal, onUpdate: () => this.runner.save(run) });
      if (res.cancelled || signal.aborted) { gate.state = 'cancelled'; run.state = 'cancelled'; this.runner.save(run); return; }
      gate.state = gateOutcome(gate, { ...impl.policy, checks: baselineRows });
      if (gate.state === 'failed') {
        const failing = gate.results.filter(r => r.state === 'failed' && r.required).map(r => r.name);
        this.hold(run, 'baseline-failing', { failing });
        return;
      }
      impl.prepare.baselineDone = true;
    }
    impl.prepare.state = 'done';
    this.newRound(run, 'normal');
    this.beginPass(run, 'implement');
  }

  /** Rounds that count against maxRounds: integration rounds do not (§11.4). */
  normalRounds(impl) {
    return impl.counters.round - (impl.counters.integrationRounds ?? 0);
  }

  newRound(run, kind) {
    const impl = run.implement;
    impl.counters.round += 1;
    impl.counters.gateFixesThisRound = 0;
    impl.rounds.push({ round: impl.counters.round, kind, state: 'running', passes: [], gates: [], batches: [] });
  }

  /** Starts a pass. Manual: waits in awaiting-changes. Agent: stays queued; the loop runs agentPass. */
  beginPass(run, kind, extra = {}) {
    const impl = run.implement;
    const round = this.currentRound(impl);
    const manual = impl.implementer.provider === 'manual';
    const pass = {
      id: `p${round.round}-${round.passes.length + 1}`, kind, manual, provider: impl.implementer.provider, model: impl.implementer.model,
      state: manual ? 'waiting' : 'pending', startedAt: now(), ...extra,
    };
    pass.brief = this.passBrief(run, kind, extra);
    round.passes.push(pass);
    impl.stage = kind === 'implement' ? 'implementing' : 'fixing';
    delete impl.hold;
    if (manual) {
      impl.awaiting = { kind: 'changes', passKind: kind, since: now() };
      run.state = 'awaiting-changes';
    } else {
      delete impl.awaiting;
      run.state = 'queued';
    }
    this.runner.save(run);
  }

  /** What the implementer is asked to do (shown to the user for Manual passes, sent to the agent otherwise). */
  passBrief(run, kind, extra = {}) {
    const impl = run.implement;
    const round = impl.counters.round;
    if (kind === 'implement') return buildImplementPrompt({ round, planText: impl.plan.text, taskPrompt: run.prompt, checks: impl.policy.checks });
    const cand = this.candidatePass(impl);
    const gate = cand ? impl.rounds.flatMap(r => r.gates).filter(g => g.sha === cand.pass.sha).at(-1) : null;
    const failingChecks = (gate?.results ?? []).filter(r => r.state === 'failed').map(r => ({ name: r.name, ...(r.attempts.at(-1) ?? {}) }));
    const batch = impl.rounds.flatMap(r => r.batches).at(-1);
    const reviews = kind === 'fix-review' ? (batch?.reviews ?? []).filter(r => r.state === 'completed' && !r.settled) : [];
    const lastDiff = impl.rounds.map(r => r.diff).filter(Boolean).at(-1);
    const diffStat = lastDiff ? lastDiff.files.map(f => `${f.status} ${f.path} +${f.added} -${f.removed}`).join('\n') : '';
    return buildFixPrompt({ round, kind, failingChecks: kind === 'fix-checks' ? failingChecks : [], reviews, instruction: extra.instruction, diffStat, setupLog: extra.setupLog, conflicts: extra.conflicts });
  }

  async agentPass(run, signal) {
    const impl = run.implement;
    const round = this.currentRound(impl);
    const pass = round.passes.at(-1);
    if (!pass || pass.manual || !['pending', 'retry'].includes(pass.state)) {
      run.state = 'failed';
      impl.errorMessage = 'No implementer pass is pending.';
      this.runner.save(run);
      return;
    }
    const mismatch = this.disclosureMismatch(impl, 'implementer', pass.provider);
    if (mismatch) { this.hold(run, 'disclosure-changed', mismatch); return; }
    // §5.5: hook files changed since the base raise a hold before the agent can load them.
    const touched = (await this.d.git.workspaceChangesSince(impl.repo, impl.target.baseSha)).filter(isHookFile);
    const hooks = touched.length ? await this.d.git.differsFromCommit(impl.repo, impl.target.baseSha, touched) : [];
    if (hooks.length) { this.hold(run, 'hooks-changed', { paths: hooks }); return; }
    const confined = impl.implementer.confined === true;
    if (confined) {
      // Re-checked before every call: a CLI update invalidates its canary until the spike is run again.
      const versions = await this.cliVersions([pass.provider]);
      const elig = this.implementerEligibility(pass.provider, versions);
      if (!elig.ok) { this.hold(run, 'pass-failed', { pass: pass.id, message: elig.reason }, { remove: ['retry'] }); return; }
    }
    if (this.runner.implPauseForBudget(run, 1)) return;
    // Provenance is saved before the first automated pass starts, and never cleared.
    impl.provenance.agentTouched = true;
    if (!confined) impl.provenance.unconfined = true;
    impl.provenance.since ??= now();
    pass.state = 'running';
    pass.startedAt = now();
    this.runner.save(run);
    const streamKey = `${pass.id}`;
    const cwd = impl.target.prefix ? join(impl.repo.work, impl.target.prefix) : impl.repo.work;
    const prompt = pass.brief + '\n\nWhen you are done, reply with "# Implementation Notes — Round ' + round.round +
      '": changes made, deviations from the plan with reasons, how to verify, known gaps. You may add a "## Disputed Findings" section.';
    let result;
    try {
      const common = {
        prompt, model: pass.model, effort: impl.implementer.effort, workspaceRoot: cwd, implementWorkspace: true, implementRun: true,
        extraWorkspaces: [], allowWorkspaceHooks: false, requireMarkdownHeading: false, timeoutMinutes: impl.config.authorTimeoutMinutes, signal,
      };
      const mode = confined ? this.confinedCall(run, pass.provider) : { liveReadOnly: true, unrestricted: true };
      result = await this.runner.implInvoke(run, pass, { key: streamKey, stage: 'implement', round: round.round }, {
        ...common, ...mode,
        onStart: info => { pass.process = info; this.runner.save(run); },
        onProgress: progress => this.runner.implSetStream(run.id, streamKey, typeof progress === 'number' ? { events: progress } : progress),
      });
    } catch (error) {
      result = { state: 'failed', message: error.message };
    }
    this.runner.implClearStream(run.id, streamKey);
    if (result.state === 'interrupted') {
      if (pass.process) pass.lock = true;
    } else {
      delete pass.process;
    }
    if (result.telemetry) pass.telemetry = result.telemetry;
    if (result.denials?.length) pass.denials = result.denials;
    if (Array.isArray(result.toolEvents)) pass.toolCalls = result.toolEvents.length;
    if (signal.aborted || result.state === 'cancelled') {
      pass.state = 'cancelled';
      run.state = 'cancelled';
      this.runner.save(run);
      return;
    }
    const emptyOk = result.state === 'failed' && /empty/i.test(result.message ?? '');
    if (result.state === 'completed' || result.state === 'held' || emptyOk) {
      pass.state = 'completed';
      await this.doSnapshot(run, pass, result.text ?? '');
      return;
    }
    pass.state = result.state === 'interrupted' ? 'interrupted' : 'failed';
    pass.message = result.message;
    this.hold(run, 'pass-failed', { pass: pass.id, message: result.message });
  }

  /** Options for a confined implementer call (§5.3 write profile; Claude and agy inside implementerJail). */
  confinedCall(run, provider) {
    const impl = run.implement;
    return confinedCallOptions({
      provider, work: impl.repo.work, privateGitDir: impl.repo.gitDir, toplevel: impl.target.toplevel, dataDir: this.d.dataDir,
      mbaPort: this.d.mbaPort() ?? undefined, readAllow: this.d.settings().readAllow ?? [],
    });
  }

  // ---- snapshot (§7.5) -----------------------------------------------------------------------------------------------

  /** POST /snapshot: Manual "Snapshot and test". */
  async snapshot(id, { notes } = {}) {
    return this.withMutex(id, async () => {
      const run = this.runner.get(id);
      if (run.mode !== 'implement') throw new Error('Only implement runs can be snapshotted.');
      if (run.state !== 'awaiting-changes') throw conflict('This run is not waiting for your changes.');
      try { this.runner.ensureIdle(id); } catch (error) { throw conflict(error.message); }
      const pass = this.currentRound(run.implement).passes.at(-1);
      if (typeof notes === 'string' && Buffer.byteLength(notes) > 64 * 1024) throw new Error('Notes must fit within 64 KiB.');
      pass.state = 'completed';
      delete run.implement.awaiting;
      run.state = 'running';
      this.runner.save(run);
      await this.doSnapshot(run, pass, typeof notes === 'string' ? notes : '');
      if (run.state === 'queued') void this.runner.advance(run);
      return this.runner.get(id);
    });
  }

  async doSnapshot(run, pass, notes) {
    const impl = run.implement;
    impl.journal = { op: 'snapshot', data: { pass: pass.id }, at: now() };
    this.runner.save(run);
    const res = await this.d.git.snapshot(impl.repo, {
      message: `${run.title}\n\nRound ${impl.counters.round}, pass ${pass.kind}`,
      authorName: `${pass.manual ? 'Manual' : impl.implementer.label} (via MBA)`,
      trailers: { 'MBA-Run': run.id, 'MBA-Round': String(impl.counters.round), 'MBA-Pass': pass.id },
    });
    delete impl.journal;
    if (notes) {
      pass.notes = { text: notes.slice(0, 64 * 1024) };
      const disputed = sectionOf(notes, 'Disputed Findings');
      if (disputed) pass.disputed = disputed;
    }
    if (res.tooLarge) {
      pass.state = 'completed';
      this.hold(run, 'snapshot-too-large', { bytes: res.bytes });
      return;
    }
    pass.warnings = res.warnings;
    // Stop rules on the tree id.
    const earlier = impl.rounds.flatMap(r => r.passes).filter(p => p !== pass && p.tree);
    const previous = earlier.at(-1);
    const resolving = pass.kind === 'resolve-conflicts' && res.committed;
    if (res.tree === impl.baseTree && !resolving) { this.hold(run, 'no-changes', { reason: 'base' }); return; }
    if (previous && res.tree === previous.tree && !resolving) {
      // An agent that changes nothing but explains why answers the findings: treat its notes as the dispute (once).
      if (pass.kind === 'fix-review' && !pass.disputed && !pass.manual && pass.notes?.text) pass.disputed = pass.notes.text.slice(0, 16 * 1024);
      if (pass.kind === 'fix-review' && pass.disputed && impl.counters.rebuttalsUsed < 1) {
        impl.counters.rebuttalsUsed += 1;
        pass.sha = previous.sha;
        pass.tree = previous.tree;
        pass.rebuttal = true;
        impl.nextBatchKind = 'rebuttal';
        impl.stage = 'reviewing';
        run.state = 'queued';
        this.runner.save(run);
        return;
      }
      this.hold(run, 'no-changes', { reason: 'previous' });
      return;
    }
    if (earlier.some(p => p.tree === res.tree) && !resolving) { this.hold(run, 'oscillating', {}); return; }
    pass.sha = res.sha;
    pass.tree = res.tree;
    pass.committed = res.committed;
    if (pass.kind === 'resolve-conflicts' && impl.pendingBase) {
      this.advanceBase(impl, impl.pendingBase.sha);
      impl.baseTree = await this.d.git.treeOf(impl.repo.gitDir, impl.target.baseSha);
      impl.nextBatchKind = 'integration';
    }
    // Dependency change: hold before setup runs on the candidate (§8.2).
    if (impl.policy.setup.length) {
      const changed = await this.setupInputsChanged(impl, res.sha);
      if (changed.length) {
        this.hold(run, 'setup-rerun', { paths: changed });
        return;
      }
    }
    impl.stage = 'testing';
    run.state = 'queued';
    this.runner.save(run);
  }

  async setupInputsChanged(impl, sha) {
    const ref = impl.setupRef?.sha ?? impl.target.baseSha;
    if (ref === sha) return [];
    const changed = await this.d.git.changedPaths(impl.repo.gitDir, ref, sha);
    const inputs = impl.policy.setupInputs.map(p => (impl.target.prefix ? `${impl.target.prefix}/${p}` : p));
    return changed.filter(p => inputs.includes(p) || inputs.some(i => p.endsWith('/' + i) && !impl.target.prefix));
  }

  // ---- gate (§8) -----------------------------------------------------------------------------------------------------

  async test(run, signal) {
    const impl = run.implement;
    const cand = this.candidatePass(impl);
    const round = this.currentRound(impl);
    const ctx = await this.ctx(run, signal);
    let gate = round.gates.find(g => g.sha === cand.pass.sha && g.policyRev === impl.policy.rev && ['running', 'pending-user'].includes(g.state));
    let setup = null;
    if (impl.policy.setup.length) {
      try {
        const res = await ensureSetup(ctx, { sha: cand.pass.sha, tree: cand.pass.tree, existing: impl.setups, signal, lifecycle: impl.lifecycle, onStep: rec => { round.setupBuilding = rec; this.runner.save(run); } });
        setup = res.setup;
        if (!res.reused) impl.setups.push(setup);
        delete round.setupBuilding;
        impl.setupRef = { sha: cand.pass.sha };
      } catch (error) {
        delete round.setupBuilding;
        if (error.cancelled || signal.aborted) { run.state = 'cancelled'; this.runner.save(run); return; }
        if (error.record) impl.setups.push({ ...error.record, state: 'failed' });
        const remove = impl.counters.gateFixesTotal >= impl.config.gateFixCeiling ? ['fix'] : [];
        this.hold(run, 'setup-failed', { stage: 'candidate', message: error.message, steps: error.record?.steps ?? [] }, { remove });
        return;
      }
    }
    if (!gate) {
      gate = {
        id: `g${impl.counters.gateRuns + 1}`, pass: cand.pass.id, sha: cand.pass.sha, tree: cand.pass.tree, policyRev: impl.policy.rev,
        setupKey: setup?.key, state: 'running', startedAt: now(), results: [], skippedArtifacts: [],
      };
      impl.counters.gateRuns += 1;
      round.gates.push(gate);
      this.runner.save(run);
    }
    gate.state = 'running';
    const started = Date.now();
    const res = await runChecks(ctx, { gate, sha: cand.pass.sha, setup, signal, onUpdate: () => this.runner.save(run) });
    gate.durationMs = (gate.durationMs ?? 0) + Date.now() - started;
    if (res.cancelled || signal.aborted) { gate.state = 'cancelled'; run.state = 'cancelled'; this.runner.save(run); return; }
    const outcome = gateOutcome(gate, impl.policy);
    if (outcome === 'pending-user') {
      gate.state = 'pending-user';
      const row = gate.results.find(r => r.state === 'pending-user');
      const policyRow = impl.policy.checks.find(c => c.name === row.name);
      const attempt = await prepareAttempt(ctx, { sha: cand.pass.sha, setup });
      gate.userAttempt = { id: attempt.id, dir: attempt.dir, checkout: attempt.checkout, check: row.name };
      this.hold(run, 'user-check', {
        check: row.name, command: policyRow.command, path: impl.target.prefix ? join(attempt.checkout, impl.target.prefix) : attempt.checkout,
        agentWritten: impl.provenance.agentTouched, overlap: attempt.overlap,
      });
      return;
    }
    gate.state = outcome;
    this.runner.save(run);
    if (outcome === 'passed' || outcome === 'skipped') {
      impl.stage = 'reviewing';
      run.state = 'queued';
      this.runner.save(run);
      return;
    }
    this.afterGateFailure(run);
  }

  afterGateFailure(run) {
    const impl = run.implement;
    const c = impl.counters;
    if (c.gateFixesThisRound < impl.config.maxGateFixes && c.gateFixesTotal < impl.config.gateFixCeiling) {
      c.gateFixesThisRound += 1;
      c.gateFixesTotal += 1;
      this.beginPass(run, 'fix-checks');
      return;
    }
    const remove = c.gateFixesTotal >= impl.config.gateFixCeiling ? ['fix'] : [];
    this.hold(run, 'checks-failing', { gate: impl.rounds.flatMap(r => r.gates).at(-1)?.id }, { remove });
  }

  // ---- review (§9) ---------------------------------------------------------------------------------------------------

  async review(run, signal) {
    const impl = run.implement;
    const cand = this.candidatePass(impl);
    const round = this.currentRound(impl);
    const gate = impl.rounds.flatMap(r => r.gates).filter(g => g.sha === cand.pass.sha).at(-1);
    let batch = round.batches.find(b => b.state === 'running' || b.state === 'waiting');
    if (!batch) {
      const diff = await this.d.git.diff(impl.repo.gitDir, impl.target.baseSha, cand.pass.sha);
      if (diff.files.length > impl.config.diffMaxFiles || Buffer.byteLength(diff.patch) > MAX_PATCH_BYTES) {
        this.hold(run, 'diff-too-large', { files: diff.files.length, bytes: Buffer.byteLength(diff.patch) });
        return;
      }
      const lastReviewed = impl.rounds.flatMap(r => r.batches).at(-1);
      let incremental;
      if (lastReviewed && lastReviewed.sha !== cand.pass.sha) {
        const inc = await this.d.git.diff(impl.repo.gitDir, lastReviewed.sha, cand.pass.sha);
        incremental = { from: lastReviewed.sha, patch: this.d.blobs.put(inc.patch, 'patch'), text: inc.patch };
      }
      const warnings = detectWarnings({
        files: diff.files, patch: diff.patch, notes: cand.pass.notes?.text ?? '', policy: impl.policy, prefix: impl.target.prefix,
        snapshotWarnings: impl.rounds.flatMap(r => r.passes).flatMap(p => p.warnings ?? []),
      });
      if (incremental) delete incremental.text;
      round.diff = {
        base: impl.target.baseSha, head: cand.pass.sha, files: diff.files, stats: diff.stats,
        patch: this.d.blobs.put(diff.patch, 'patch'), exportPatch: this.d.blobs.put(diff.exportPatch, 'patch'), incremental, warnings,
      };
      const kind = impl.nextBatchKind ?? 'initial';
      delete impl.nextBatchKind;
      batch = {
        id: `b${impl.rounds.flatMap(r => r.batches).length + 1}`, kind, sha: cand.pass.sha, tree: cand.pass.tree, gateId: gate?.id ?? null,
        gateState: gate?.state ?? 'missing', policyRev: impl.policy.rev, reviewerSet: impl.reviewers.map(r => r.slotId), state: 'running', createdAt: now(),
        reviews: impl.reviewers.map(r => ({ slotId: r.slotId, provider: r.provider, model: r.model, effort: r.effort, label: r.label, access: r.access ?? 'enclosed', state: 'pending' })),
      };
      round.batches.push(batch);
      this.runner.save(run);
    }
    for (const rev of batch.reviews) {
      if (rev.state === 'pending' && rev.provider === 'manual') {
        rev.state = 'waiting';
        rev.request = this.reviewRequest(run, batch, rev).prompt;
      }
    }
    const toRun = batch.reviews.filter(r => r.state === 'pending');
    for (const rev of toRun) {
      const mismatch = this.disclosureMismatch(impl, rev.slotId, rev.provider);
      if (mismatch) { this.hold(run, 'disclosure-changed', mismatch); return; }
    }
    if (toRun.length) {
      if (this.runner.implPauseForBudget(run, toRun.length)) return;
      for (const rev of toRun) { rev.state = 'running'; rev.startedAt = now(); }
      this.runner.save(run);
      await Promise.all(toRun.map(rev => this.runReviewer(run, batch, rev, signal)));
    }
    if (signal.aborted) {
      for (const rev of batch.reviews) if (['pending', 'running'].includes(rev.state)) rev.state = 'cancelled';
      run.state = 'cancelled';
      this.runner.save(run);
      return;
    }
    this.afterReviews(run);
  }

  reviewRequest(run, batch, rev, exportDir) {
    const impl = run.implement;
    const round = this.currentRound(impl);
    const cand = this.candidatePass(impl);
    const gate = impl.rounds.flatMap(r => r.gates).find(g => g.id === batch.gateId);
    const patchText = this.d.blobs.get(round.diff.patch.hash, 'patch') ?? '';
    const incText = round.diff.incremental ? this.d.blobs.get(round.diff.incremental.patch.hash, 'patch') : null;
    const previous = impl.rounds.flatMap(r => r.batches).filter(b => b !== batch && b.state === 'completed');
    const last = impl.policy.amendments?.at(-1);
    return buildCodeReviewPrompt({
      round: round.round, reviewerLabel: rev.label, planText: impl.plan.text, briefText: impl.brief?.text, taskPrompt: run.prompt, context: run.context,
      diff: { files: round.diff.files, stats: round.diff.stats, patch: patchText }, incremental: incText ? { from: round.diff.incremental.from, patch: incText } : null,
      gate, gateState: gate?.state, notes: cand.pass.notes?.text, disputed: cand.pass.disputed, previousBatches: previous, warnings: round.diff.warnings,
      amendment: batch.kind === 'regate' && last ? `Revision ${last.rev}: ${last.change}` : undefined,
      budgetBytes: (impl.config.reviewInputKiB ?? 512) * 1024, promptLogKiB: impl.config.promptLogKiB ?? 32, batchKind: batch.kind, exportDir,
    });
  }

  async runReviewer(run, batch, rev, signal) {
    const streamKey = `${batch.id}-${rev.slotId}`;
    try {
      const impl = run.implement;
      let exportDir = null;
      if (rev.access === 'folder') {
        // Folder access only while the folder-review canary is recorded for the installed version (§9.1).
        const elig = this.folderEligibility(rev.provider, await this.cliVersions([rev.provider]));
        if (!elig.ok) throw new Error(elig.reason);
        exportDir = join(impl.repo.dir, 'review', String(batch.sha).slice(0, 12));
        await this.d.git.exportTree(impl.repo.gitDir, batch.sha, exportDir);
        rev.exportDir = exportDir;
      } else if (BUILTIN.has(rev.provider)) {
        // Re-verify enclosed-review canary against the installed CLI version before every invocation.
        const elig = this.reviewerEligibility(rev.provider, await this.cliVersions([rev.provider]));
        if (!elig.ok) throw new Error(elig.reason);
      }
      const req = this.reviewRequest(run, batch, rev, exportDir ?? undefined);
      rev.coverage = req.coverage;
      const jailOpts = !BUILTIN.has(rev.provider) ? {} : exportDir
        ? folderReviewCallOptions({ provider: rev.provider, exportDir, runDir: impl.repo.dir, privateGitDir: impl.repo.gitDir, toplevel: impl.target.toplevel, dataDir: this.d.dataDir, mbaPort: this.d.mbaPort() ?? undefined })
        : { profile: 'diff-review', jail: ({ scratchDir }) => enclosedJail({ cli: rev.provider, scratchDir, dataDir: this.d.dataDir, deny: [impl.repo.dir, impl.target.toplevel], mbaPort: this.d.mbaPort() ?? undefined }) };
      const result = await this.runner.implInvoke(run, rev, { key: streamKey, stage: 'code-review', round: this.currentRound(run.implement).round, slotId: rev.slotId }, {
        prompt: req.prompt, model: rev.model, effort: rev.effort, liveReadOnly: false, implementRun: true, profile: 'diff-review', signal,
        ...jailOpts,
        onStart: info => { rev.process = info; this.runner.save(run); },
        onProgress: progress => this.runner.implSetStream(run.id, streamKey, typeof progress === 'number' ? { events: progress } : progress),
      });
      this.runner.implClearStream(run.id, streamKey);
      if (result.state === 'interrupted') {
        if (rev.process) rev.lock = true;
      } else {
        delete rev.process;
      }
      if (result.telemetry) rev.telemetry = result.telemetry;
      if (exportDir) rev.coverage = folderCoverage(rev.coverage, observedReads(result.toolEvents, exportDir));
      if (result.state === 'completed' || result.state === 'held') {
        this.applyReview(run, rev, result.text, rev.provider);
      } else {
        rev.state = result.state === 'cancelled' ? 'cancelled' : result.state === 'interrupted' ? 'interrupted' : 'failed';
        rev.message = result.message;
      }
    } catch (error) {
      this.runner.implClearStream(run.id, streamKey);
      rev.state = 'failed';
      rev.message = error.message || 'Reviewer failed unexpectedly.';
      delete rev.process;
    }
    this.runner.save(run);
  }

  applyReview(run, rev, text, source) {
    const parsed = parseCodeReview(text, { omittedFiles: (rev.coverage?.omitted ?? []) });
    if (!parsed.ok) {
      rev.state = 'held';
      rev.holdKind = 'invalid-review';
      rev.message = parsed.error;
      rev.candidate = text;
      return false;
    }
    if (rev.artifact) (rev.superseded ??= []).push({ artifact: rev.artifact, verdict: rev.verdict });
    const art = this.runner.implArtifact(text, source);
    Object.assign(rev, {
      state: 'completed', artifact: art, verdict: parsed.verdict, settled: parsed.settled, blockingCount: parsed.blockingCount, summary: parsed.summary,
      blockingSection: parsed.blockingSection, disagreementsSection: parsed.disagreementsSection, suggestionsSection: parsed.suggestionsSection,
    });
    rev.coverage ??= { level: 'full', omitted: [], inputBytes: 0 };
    delete rev.candidate;
    delete rev.message;
    delete rev.holdKind;
    delete rev.request;
    return true;
  }

  afterReviews(run) {
    const impl = run.implement;
    const round = this.currentRound(impl);
    const batch = round.batches.at(-1);
    const open = batch.reviews.filter(r => r.state !== 'completed');
    if (open.length) {
      batch.state = 'waiting';
      run.state = open.every(r => r.state === 'waiting') ? 'waiting' : 'held';
      this.runner.save(run);
      return;
    }
    batch.state = 'completed';
    round.state = 'reviewed';
    const ev = evaluateEvidence(impl);
    if (ev.complete) {
      impl.stage = 'awaiting-approval';
      impl.evidence = ev.evidence;
      impl.outcome = 'awaiting-approval';
      impl.report = buildImplementationReport(run);
      run.state = 'awaiting-approval';
      this.runner.save(run);
      return;
    }
    const blocking = batch.reviews.some(r => !r.settled);
    if (blocking && this.normalRounds(impl) < impl.config.maxRounds) {
      this.newRound(run, 'normal');
      this.beginPass(run, 'fix-review');
      return;
    }
    const reason = blocking ? 'blocking-findings' : ev.reason === 'no-checks' ? 'no-checks' : ev.reason === 'checks-failing' ? 'checks-failing' : 'incomplete-evidence';
    this.setUnsettled(run, reason);
  }

  // ---- manual review paste (import) ----------------------------------------------------------------------------------

  import(id, text, { slotId } = {}) {
    if (this.mutex.has(id)) throw conflict('Another action on this run is in progress.');
    const run = this.runner.get(id);
    if (!['waiting', 'held'].includes(run.state)) throw new Error('This run has no review waiting for a paste.');
    this.runner.ensureIdle(id);
    const batch = this.currentRound(run.implement)?.batches.at(-1);
    if (!batch || batch.state === 'completed') throw new Error('Markdown import is only accepted for review slots; pasted text cannot change files.');
    const rev = batch.reviews.find(r => (slotId ? r.slotId === slotId : true) && ['waiting', 'held', 'failed'].includes(r.state));
    if (!rev) throw new Error('No matching review slot is waiting.');
    const parsed = parseCodeReview(text, { omittedFiles: rev.coverage?.omitted ?? [] });
    if (!parsed.ok) throw new Error(`The review did not pass validation: ${parsed.error}`);
    this.applyReview(run, rev, text, 'manual');
    run.state = 'queued';
    run.implement.stage = 'reviewing';
    this.runner.save(run);
    void this.runner.advance(run);
    return this.runner.get(id);
  }

  // ---- resume: hold decisions, +1 round, budget, retry (§10.3) -----------------------------------------------------

  async resume(id, input = {}) {
    return this.withMutex(id, async () => {
      const run = this.runner.get(id);
      if (run.mode !== 'implement') throw new Error('Not an implement run.');
      if (['running', 'queued'].includes(run.state) || implHasLock(run)) throw conflict('Stop the active step first.');
      const impl = run.implement;
      const startsWork = () => { try { this.runner.ensureIdle(id); } catch (error) { throw conflict(error.message); } };
      // Budget pause.
      if (run.state === 'budget-reached') {
        const add = input.extraCalls;
        if (!Number.isInteger(add) || add < 1 || add > 500) throw new Error('Raise the budget by 1 to 500 calls.');
        const nextBudget = (run.maxModelCalls ?? 0) + add;
        if (nextBudget > runBudgetHardCap) throw new Error(`Total model call budget cannot exceed ${runBudgetHardCap}.`);
        startsWork();
        run.maxModelCalls = nextBudget;
        impl.counters.extensions.push({ at: now(), kind: 'calls', add });
        delete impl.budgetPause;
        delete impl.outcome;
        run.state = 'queued';
        return this.requeue(run);
      }
      // Hold decisions.
      if (run.state === 'held' && impl.hold) {
        const decision = input.decision;
        if (!impl.hold.options.includes(decision)) throw new Error('Choose one of the offered options.');
        return this.decide(run, impl.hold.kind, decision, input, startsWork);
      }
      // A held/failed review item (invalid-review): retry that reviewer.
      if (['held', 'waiting'].includes(run.state) && input.decision === 'retry-review') {
        const batch = this.currentRound(impl).batches.at(-1);
        const rev = batch?.reviews.find(r => r.slotId === input.slotId && ['held', 'failed', 'interrupted', 'cancelled'].includes(r.state));
        if (!rev || rev.provider === 'manual') throw new Error('Choose an automated reviewer to retry.');
        startsWork();
        if (rev.candidate) (rev.superseded ??= []).push({ invalid: true, message: rev.message });
        rev.state = 'pending';
        delete rev.candidate;
        delete rev.message;
        delete rev.holdKind;
        impl.stage = 'reviewing';
        run.state = 'queued';
        return this.requeue(run);
      }
      // Policy amendment after the loop ended: re-gate the same candidate (no model call), then a regate batch.
      if ((run.state === 'awaiting-approval' || run.state === 'unsettled') && input.decision === 'amend') {
        startsWork();
        await this.amendPolicy(run, input);
        delete impl.unsettledReason;
        delete impl.evidence;
        impl.outcome = undefined;
        impl.stage = 'testing';
        run.state = 'queued';
        return this.requeue(run);
      }
      // Update onto latest (§11.4): the target branch moved since the base.
      if ((run.state === 'awaiting-approval' || run.state === 'unsettled') && input.decision === 'update-onto-latest') {
        startsWork();
        return this.updateOntoLatest(run, input);
      }
      // +1 round.
      if (run.state === 'awaiting-approval' || run.state === 'unsettled') {
        const add = 1;
        if (run.state === 'awaiting-approval' && !(typeof input.instruction === 'string' && input.instruction.trim())) {
          throw new Error('Write an instruction for the extra round.');
        }
        const ceiling = this.limits().implRoundsCeiling;
        if (this.normalRounds(impl) + add > ceiling) throw new Error(`The rounds ceiling (${ceiling}) is reached.`);
        startsWork();
        impl.config.maxRounds = Math.max(impl.config.maxRounds, this.normalRounds(impl) + add);
        impl.counters.extensions.push({ at: now(), kind: 'round' });
        delete impl.unsettledReason;
        delete impl.evidence;
        impl.outcome = undefined;
        this.newRound(run, 'normal');
        if (run.state === 'awaiting-approval' || input.instruction) this.beginPass(run, 'fix-user', { instruction: String(input.instruction ?? '').trim().slice(0, 16 * 1024) });
        else this.beginPass(run, 'fix-review');
        return this.after(run);
      }
      // Retry after cancel / interrupt / failure.
      if (['cancelled', 'interrupted', 'failed'].includes(run.state)) {
        if (impl.journal?.op === 'deliver') throw new Error('Finish the interrupted delivery from the delivery panel.');
        startsWork();
        if (!impl.repo) { impl.stage = 'preparing'; run.state = 'queued'; return this.requeue(run); }
        const round = this.currentRound(impl);
        const pass = round?.passes.at(-1);
        if ((impl.stage === 'implementing' || impl.stage === 'fixing') && pass && !pass.sha) {
          if (pass.manual) { pass.state = 'waiting'; impl.awaiting = { kind: 'changes', passKind: pass.kind, since: now() }; run.state = 'awaiting-changes'; this.runner.save(run); return this.runner.get(id); }
          pass.state = 'retry';
          run.state = 'queued';
          return this.requeue(run);
        }
        if (impl.stage === 'testing') {
          for (const g of round.gates) if (['running', 'cancelled', 'interrupted'].includes(g.state)) g.state = 'interrupted';
        }
        if (impl.stage === 'reviewing') {
          const batch = round.batches.at(-1);
          for (const r of batch?.reviews ?? []) if (['running', 'cancelled', 'interrupted', 'failed'].includes(r.state)) r.state = 'pending';
        }
        run.state = 'queued';
        return this.requeue(run);
      }
      throw new Error('Nothing to resume in the current state.');
    });
  }

  requeue(run) {
    this.runner.save(run);
    void this.runner.advance(run);
    return this.runner.get(run.id);
  }

  after(run) {
    if (run.state === 'queued') void this.runner.advance(run);
    return this.runner.get(run.id);
  }

  /**
   * Clean case: merge the moved target into the run's branch in the private repo and open an integration round
   * (setup + gate, then an `integration` batch on the incremental patch; no implementer call). Conflict case (Phase 7):
   * the conflicted merge is left in the workspace for a `resolve-conflicts` pass. The user's repo is never written.
   */
  async updateOntoLatest(run, input = {}) {
    const impl = run.implement;
    const head = await this.d.git.targetHeadOf(impl.target, impl.target.baseRef);
    if (!head) throw new Error('The target branch no longer exists in your repository.');
    if (head === impl.target.baseSha) throw new Error('The target branch has not moved.');
    if (input.expectHead && input.expectHead !== head) throw conflict('The target branch moved again since it was shown.');
    const cand = this.candidatePass(impl);
    if (!cand) throw new Error('There is no snapshot to update.');
    const res = await this.d.git.integrate(impl.repo, { target: head, message: `MBA: update onto ${impl.target.baseRef.replace(/^refs\/heads\//, '')} ${head.slice(0, 12)}` });
    delete impl.unsettledReason;
    delete impl.evidence;
    impl.outcome = undefined;
    impl.counters.integrationRounds = (impl.counters.integrationRounds ?? 0) + 1;
    impl.target.previousBases = [...(impl.target.previousBases ?? []), { sha: impl.target.baseSha, at: now() }];
    if (res.conflict) {
      const merge = await this.d.git.startConflictMerge(impl.repo, { target: head });
      this.newRound(run, 'integration');
      impl.pendingBase = { sha: head };
      this.beginPass(run, 'resolve-conflicts', { conflicts: merge.unmerged.length ? merge.unmerged : res.paths, target: head });
      return this.after(run);
    }
    this.advanceBase(impl, head);
    impl.baseTree = await this.d.git.treeOf(impl.repo.gitDir, head);
    this.newRound(run, 'integration');
    const round = this.currentRound(impl);
    round.passes.push({ id: `p${round.round}-1`, kind: 'integrate', manual: false, provider: 'app', state: 'completed', startedAt: now(), sha: res.sha, tree: res.tree, target: head });
    impl.nextBatchKind = 'integration';
    impl.stage = 'testing';
    run.state = 'queued';
    return this.requeue(run);
  }

  advanceBase(impl, head) {
    impl.target.baseSha = head;
    delete impl.pendingBase;
  }

  async amendPolicy(run, input) {
    const impl = run.implement;
    if (!input.policy) throw new Error('Send the amended policy.');
    const next = normalizePolicy(input.policy, { pathDirs: await this.d.pathDirs(), agentTouched: impl.provenance.agentTouched });
    if (input.policyHash !== next.hash) {
      throw Object.assign(conflict('Review the normalised policy and confirm the amendment again.'), { payload: { policyHash: next.hash, policy: next } });
    }
    const rev = impl.policy.rev + 1;
    const amendments = [...(impl.policy.amendments ?? []), { rev, at: now(), change: input.change ? String(input.change).slice(0, 500) : 'policy amended' }];
    impl.policy = { ...next, rev, amendments };
    const cand = this.candidatePass(impl);
    const reviewed = cand && impl.rounds.flatMap(r => r.batches).some(b => b.sha === cand.pass.sha);
    if (reviewed) impl.nextBatchKind = 'regate';
  }

  async decide(run, kind, decision, input, startsWork) {
    const impl = run.implement;
    const done = () => this.after(run);
    if (decision === 'discard') {
      delete impl.hold;
      run.state = 'unsettled';
      this.runner.save(run);
      return this.discardNow(run, { confirmBranch: input.confirmBranch });
    }
    if (decision === 'end-unsettled') {
      this.setUnsettled(run, kind === 'checks-failing' ? 'checks-failing' : 'incomplete-evidence');
      return this.runner.get(run.id);
    }
    if (decision === 'cancel') {
      if (kind === 'integrity' || kind === 'landing-integrity') {
        delete impl.journal;
        delete impl.hold;
        run.state = impl.evidence ? 'awaiting-approval' : 'unsettled';
        this.runner.save(run);
        return this.runner.get(run.id);
      }
      delete impl.hold;
      run.state = 'cancelled';
      this.runner.save(run);
      return this.runner.get(run.id);
    }
    startsWork();
    switch (kind) {
      case 'setup-failed':
        if (decision === 'retry' || decision === 'retry-no-scripts') {
          if (decision === 'retry-no-scripts') impl.lifecycle = 'disabled';
          impl.stage = impl.hold.detail?.stage === 'base' ? 'preparing' : 'testing';
          delete impl.hold;
          run.state = 'queued';
          return this.requeue(run);
        }
        if (decision === 'fix') {
          impl.counters.gateFixesTotal += 1;
          impl.counters.gateFixesThisRound += 1;
          impl.counters.extensions.push({ at: now(), kind: 'gate-fix' });
          const setupLog = (impl.hold.detail.steps ?? []).map(s => `${s.name}: ${s.state}\n${s.tail ?? ''}`).join('\n');
          this.beginPass(run, 'fix-checks', { setupLog });
          return done();
        }
        break;
      case 'setup-rerun':
        impl.lifecycle = decision === 'run-no-scripts' ? 'disabled' : 'full';
        impl.setupRef = { sha: this.candidatePass(impl).pass.sha };
        delete impl.hold;
        impl.stage = 'testing';
        run.state = 'queued';
        return this.requeue(run);
      case 'baseline-failing': {
        const names = impl.hold.detail.failing ?? [];
        const rev = impl.policy.rev + 1;
        const checks = impl.policy.checks.map(row => (names.includes(row.name) ? { ...row, required: false } : row));
        const next = { ...impl.policy, checks };
        impl.policy = { ...next, hash: policyHash(next), rev, amendments: [...(impl.policy.amendments ?? []), { rev, at: now(), change: `advisory: ${names.join(', ')}` }] };
        delete impl.hold;
        impl.stage = 'preparing';
        run.state = 'queued';
        return this.requeue(run);
      }
      case 'user-check': {
        const gate = impl.rounds.flatMap(r => r.gates).filter(g => g.state === 'pending-user').at(-1);
        const result = gate.results.find(r => r.state === 'pending-user');
        result.state = decision === 'record-pass' ? 'passed' : 'failed';
        result.attested = 'user';
        result.attempts.push({ n: result.attempts.length + 1, state: result.state, attested: 'user', exitCode: decision === 'record-pass' ? 0 : 1, tail: typeof input.log === 'string' ? input.log.slice(-16 * 1024) : '' });
        if (gate.userAttempt) {
          const ctx = await this.ctx(run);
          await removeAttempt(ctx, { dir: gate.userAttempt.dir, checkout: gate.userAttempt.checkout }).catch(() => {});
          delete gate.userAttempt;
        }
        gate.state = 'running';
        delete impl.hold;
        impl.stage = 'testing';
        run.state = 'queued';
        return this.requeue(run);
      }
      case 'no-changes':
      case 'oscillating':
      case 'snapshot-too-large':
      case 'diff-too-large': {
        const prev = this.currentRound(impl).passes.at(-1);
        this.beginPass(run, prev?.kind ?? 'implement', prev?.instruction ? { instruction: prev.instruction } : {});
        return done();
      }
      case 'checks-failing':
        if (decision === 'fix') {
          impl.counters.gateFixesTotal += 1;
          impl.counters.extensions.push({ at: now(), kind: 'gate-fix' });
          this.beginPass(run, 'fix-checks');
          return done();
        }
        if (decision === 'rerun' || decision === 'amend') {
          if (decision === 'amend') await this.amendPolicy(run, input);
          delete impl.hold;
          impl.stage = 'testing';
          run.state = 'queued';
          return this.requeue(run);
        }
        if (decision === 'review-anyway') {
          delete impl.hold;
          impl.stage = 'reviewing';
          run.state = 'queued';
          return this.requeue(run);
        }
        break;
      case 'disclosure-changed': {
        const { slotId, after } = impl.hold.detail;
        const entry = impl.disclosure.recipients.find(r => r.slotId === slotId);
        if (entry) entry.fingerprint = after;
        impl.disclosure.amendments.push({ at: now(), recipient: { slotId, fingerprint: after } });
        delete impl.hold;
        run.state = 'queued';
        return this.requeue(run);
      }
      case 'pass-failed':
        if (decision === 'switch-manual') {
          impl.implementer = { provider: 'manual', label: 'Manual' };
          const prev = this.currentRound(impl).passes.at(-1);
          this.beginPass(run, prev?.kind ?? 'implement', prev?.instruction ? { instruction: prev.instruction } : {});
          return done();
        }
        if (decision === 'retry') {
          const prev = this.currentRound(impl).passes.at(-1);
          prev.state = 'retry';
          delete impl.hold;
          run.state = 'queued';
          return this.requeue(run);
        }
        break;
      case 'delivery-interrupted':
      case 'landing-integrity': {
        if (impl.journal?.data?.action !== 'merge') break;
        if (decision === 'finish' || decision === 'rollback') {
          try {
            await this.d.git.recoverLanding(impl.target, impl.journal.data, decision);
          } catch (error) {
            if (!error.integrity) throw error;
          }
        }
        delete impl.hold;
        await this.classifyMerge(run);
        return this.runner.get(run.id);
      }
      case 'hooks-changed':
        if (decision === 'restore') {
          await this.d.git.restorePaths(impl.repo, impl.target.baseSha, impl.hold.detail.paths ?? []);
          const prev = this.currentRound(impl).passes.at(-1);
          if (prev && !prev.sha) prev.state = 'retry';
          delete impl.hold;
          run.state = 'queued';
          return this.requeue(run);
        }
        if (decision === 'switch-manual') {
          impl.implementer = { provider: 'manual', label: 'Manual' };
          const prev = this.currentRound(impl).passes.at(-1);
          this.beginPass(run, prev?.kind ?? 'implement', prev?.instruction ? { instruction: prev.instruction } : {});
          return done();
        }
        break;
      case 'integrity':
        if (decision === 'new-name') {
          delete impl.journal;
          delete impl.hold;
          run.state = impl.evidence ? 'awaiting-approval' : 'unsettled';
          this.runner.save(run);
          return this.runner.get(run.id);
        }
        break;
      default:
        break;
    }
    throw new Error('That decision is not supported here.');
  }

  // ---- delivery (§11) ------------------------------------------------------------------------------------------------

  async deliveryPreview(id) {
    const run = this.runner.get(id);
    if (run.mode !== 'implement') throw new Error('Not an implement run.');
    const impl = run.implement;
    if (!['awaiting-approval', 'unsettled'].includes(run.state)) throw new Error('Delivery is offered when the run awaits approval or ended unsettled.');
    const cand = this.candidatePass(impl);
    if (!cand) throw new Error('There is no snapshot to deliver.');
    const refName = await this.d.git.pickRefName(impl.target, impl.repo.branch);
    const ev = evaluateEvidence(impl);
    const lastDiff = impl.rounds.map(r => r.diff).filter(Boolean).at(-1);
    const currentHead = impl.target.baseRef ? await this.d.git.targetHeadOf(impl.target, impl.target.baseRef).catch(() => null) : null;
    const moved = Boolean(currentHead && currentHead !== impl.target.baseSha);
    const targetMoved = moved && impl.repo?.state === 'ready'
      ? { head: currentHead, commits: await this.d.git.newUpstreamCommits(impl.repo.gitDir, impl.target.baseSha, currentHead).catch(() => []) }
      : moved ? { head: currentHead, commits: [] } : null;
    return {
      targetMoved,
      merge: await this.mergeOffer(run, { cand, ev, moved, currentHead }),
      expect: { head: cand.pass.sha, tree: cand.pass.tree, policyRev: impl.policy.rev, gateId: ev.evidence?.gateId ?? null, batchId: ev.evidence?.batchId ?? null, refName, targetRef: impl.target.baseRef, targetHead: impl.target.baseSha },
      evidence: ev,
      commands: manualLandingCommands(refName),
      warnings: lastDiff?.warnings ?? [],
      exportPatch: lastDiff?.exportPatch ?? null,
      target: { toplevel: impl.target.toplevel, baseRef: impl.target.baseRef, baseSha: impl.target.baseSha },
    };
  }

  async deliver(id, input = {}) {
    return this.withMutex(id, async () => {
      const run = this.runner.get(id);
      if (run.mode !== 'implement') throw new Error('Not an implement run.');
      const impl = run.implement;
      if (!['keep-branch', 'merge', 'apply'].includes(input.action)) throw new Error('Choose merge, keep-branch or apply. Export the patch from the delivery panel.');
      if (!['awaiting-approval', 'unsettled'].includes(run.state)) throw conflict('This run is not ready for delivery.');
      if (input.action === 'merge') return this.deliverMerge(run, input);
      if (input.action === 'apply') return this.deliverApply(run, input);
      const cand = this.candidatePass(impl);
      const expect = input.expect ?? {};
      const ev = evaluateEvidence(impl);
      if (!cand || expect.head !== cand.pass.sha || expect.policyRev !== impl.policy.rev) throw conflict('The candidate changed since it was shown.');
      if (run.state === 'awaiting-approval' && (expect.gateId !== ev.evidence?.gateId || expect.batchId !== ev.evidence?.batchId)) {
        throw conflict('The evidence changed since it was shown.');
      }
      if (typeof expect.refName !== 'string' || !expect.refName) throw new Error('The branch name is required.');
      impl.journal = { op: 'deliver', data: { action: 'keep-branch', refName: expect.refName, sha: cand.pass.sha }, at: now() };
      this.runner.save(run);
      try {
        await this.d.git.keepBranch({ privateGitDir: impl.repo.gitDir, facts: impl.target, refName: expect.refName, sha: cand.pass.sha, baseSha: impl.target.baseSha });
      } catch (error) {
        if (error.integrity) {
          this.hold(run, 'integrity', { refName: expect.refName, message: error.message });
          return this.runner.get(id);
        }
        throw error;
      }
      this.recordKept(run, expect.refName, cand.pass.sha, ev);
      await this.cleanup(run);
      return this.runner.get(id);
    });
  }

  // ---- auto-deliver ------------------------------------------------------------------------------------------------

  /**
   * When the run reaches awaiting-approval with complete evidence and the start form chose "merge automatically
   * (squash)" or "apply as uncommitted changes automatically", performs that delivery through deliver() with the same
   * preconditions as the manual one. Any required acknowledgement or failed precondition means no delivery: the run
   * stays in awaiting-approval and `impl.autoDelivery` records why. Tried once per evidence (gate + batch). Never throws.
   */
  async maybeAutoDeliver(id) {
    let run = this.runner.get(id);
    const mode = run.implement?.config?.autoDeliver;
    if (!['merge', 'apply'].includes(mode) || run.state !== 'awaiting-approval') return;
    const ev0 = evaluateEvidence(run.implement);
    const key = `${ev0.evidence?.gateId ?? ''}:${ev0.evidence?.batchId ?? ''}`;
    if (run.implement.autoDelivery?.key === key) return;
    const note = (status, reason, extra = {}) => {
      const fresh = this.runner.get(id);
      fresh.implement.autoDelivery = { mode, key, status, at: now(), ...(reason ? { reason } : {}), ...extra };
      if (status === 'delivered' && fresh.implement.approval) fresh.implement.approval.auto = true;
      fresh.implement.report = buildImplementationReport(fresh);
      this.runner.save(fresh);
    };
    try {
      if (!ev0.complete) return note('skipped', 'The evidence is not complete.');
      for (let i = 0; this.mutex.has(id) && i < 200; i++) await new Promise(r => setTimeout(r, 50));
      const preview = await this.deliveryPreview(id);
      run = this.runner.get(id);
      const ev = evaluateEvidence(run.implement);
      const acknowledge = mode === 'merge' && preview.merge?.available ? preview.merge.acknowledge ?? [] : this.mergeAcknowledgements(run.implement, ev);
      if (mode === 'merge' && !preview.merge?.available) {
        const refusals = preview.merge?.refusals ?? [];
        return note('skipped', refusals.map(r => r.message).join(' ') || 'Merge is not possible now.', { refusals: refusals.map(r => r.id) });
      }
      if (acknowledge.length) return note('skipped', `These warnings need your acknowledgement: ${acknowledge.join(', ')}.`, { acknowledge });
      const input = mode === 'merge'
        ? { action: 'merge', expect: preview.expect, style: 'squash', acknowledge: [] }
        : { action: 'apply', expect: preview.expect };
      const after = await this.deliver(id, input);
      if (after.state === 'completed') return note('delivered', null, { outcome: after.implement.outcome });
      return note('failed', `The delivery did not finish (run is ${after.state}${after.implement.hold ? `, hold ${after.implement.hold.kind}` : ''}).`);
    } catch (error) {
      try { note('failed', error.message); } catch {}
    }
  }

  // ---- in-app merge (§11.2, §11.3; Phase 5) -----------------------------------------------------------------------

  /** Warnings that must be acknowledged before a merge (§11.3): flaky, attested/unjailed checks, partial coverage, diff warnings. */
  mergeAcknowledgements(impl, ev) {
    const ids = new Set();
    const gate = impl.rounds.flatMap(r => r.gates).find(g => g.id === ev.evidence?.gateId);
    for (const r of gate?.results ?? []) {
      if (r.flaky) ids.add('flaky-check');
      if (r.attested) ids.add('user-attested-check');
      if (r.mode === 'unjailed') ids.add('unjailed-check');
    }
    const batch = impl.rounds.flatMap(r => r.batches).find(b => b.id === ev.evidence?.batchId);
    if ((batch?.reviews ?? []).some(r => r.coverage?.level === 'partial')) ids.add('partial-coverage');
    const lastDiff = impl.rounds.map(r => r.diff).filter(Boolean).at(-1);
    for (const w of lastDiff?.warnings ?? []) ids.add(w.id);
    return [...ids];
  }

  /** A run in another mode that reads a folder inside this repository live blocks the merge (§11.2 #7). */
  liveReaderRefusals(run) {
    const active = this.runner.active?.id && this.runner.active.id !== run.id ? this.runner.get(this.runner.active.id) : null;
    const top = run.implement.target.toplevel;
    const reads = (active?.projects ?? (active?.project ? [active.project] : [])).some(p => p?.root && p.accessMode === 'live-readonly' && within(top, p.root));
    return reads ? [{ id: 'live-reader', message: 'Another run is reading this repository live. Wait for it to finish.' }] : [];
  }

  /** Read-only §11.2 preflight for the delivery panel. */
  async mergeOffer(run, { cand, ev, moved }) {
    const impl = run.implement;
    if (run.state !== 'awaiting-approval' || !ev.complete) return { available: false, refusals: [{ id: 'evidence', message: 'Merge needs complete evidence (passing gate and settled reviews).' }] };
    if (!impl.target.baseRef) return { available: false, refusals: [{ id: 'detached', message: 'The run started from a detached HEAD.' }] };
    if (moved) return { available: false, refusals: [{ id: 'target-moved', message: 'The target branch moved. Update onto latest first.' }] };
    if (impl.repo?.state !== 'ready') return { available: false, refusals: [{ id: 'workspace', message: 'The workspace is not available.' }] };
    const refusals = [];
    if ((await this.d.git.workspaceStatus(impl.repo)).some(x => x.kind !== 'ignored')) refusals.push({ id: 'workspace-dirty', message: 'The workspace has changes after the reviewed commit.' });
    const gitVersion = (await this.d.git.version()).text;
    const probe = await this.d.landingProbe(gitVersion);
    if (!probe?.go) refusals.push({ id: 'probe', message: `The landing probe did not pass for ${gitVersion}. Use Keep as branch.` });
    const manifest = await this.d.git.landingManifest(impl.repo.gitDir, impl.target.baseSha, cand.pass.sha);
    const pre = await this.d.git.mergePreflight(impl.target, { manifest, privateGitDir: impl.repo.gitDir, resultCommit: cand.pass.sha, expectRef: impl.target.baseRef, expectHead: impl.target.baseSha });
    refusals.push(...pre.refusals, ...this.liveReaderRefusals(run));
    return {
      available: !refusals.length, refusals, targetRef: impl.target.baseRef, targetHead: impl.target.baseSha, styles: ['squash', 'keep-history'],
      message: `${impl.plan?.title ?? run.title.replace(/^Implement:\s*/, '')}`.slice(0, 200), identity: pre.identity, acknowledge: this.mergeAcknowledgements(impl, ev),
      paths: manifest.length,
    };
  }

  async deliverMerge(run, input) {
    const impl = run.implement;
    const id = run.id;
    if (run.state !== 'awaiting-approval') throw conflict('Merge is offered only when the evidence is complete.');
    const cand = this.candidatePass(impl);
    const ev = evaluateEvidence(impl);
    const expect = input.expect ?? {};
    if (!ev.complete || !cand || expect.head !== cand.pass.sha || expect.tree !== cand.pass.tree || expect.policyRev !== impl.policy.rev ||
        expect.gateId !== ev.evidence.gateId || expect.batchId !== ev.evidence.batchId || expect.targetRef !== impl.target.baseRef || expect.targetHead !== impl.target.baseSha) {
      throw conflict('The candidate, evidence or target changed since it was shown.');
    }
    const offer = await this.mergeOffer(run, { cand, ev, moved: false });
    if (!offer.available) throw Object.assign(conflict(offer.refusals[0]?.message ?? 'Merge is not possible now.'), { payload: { refusals: offer.refusals } });
    const ack = new Set(Array.isArray(input.acknowledge) ? input.acknowledge : []);
    const missing = offer.acknowledge.filter(w => !ack.has(w));
    if (missing.length) throw Object.assign(new Error(`Acknowledge these warnings first: ${missing.join(', ')}.`), { payload: { acknowledge: missing } });
    const style = input.style === 'keep-history' ? 'keep-history' : 'squash';
    const message = typeof input.message === 'string' && input.message.trim() ? input.message.trim().slice(0, 4000) : offer.message;
    const resultCommit = await this.d.git.buildResultCommit(impl.repo.gitDir, { tree: cand.pass.tree, targetHead: expect.targetHead, head: cand.pass.sha, style, message, identity: offer.identity });
    const manifest = await this.d.git.landingManifest(impl.repo.gitDir, expect.targetHead, resultCommit);
    let res;
    try {
      res = await this.d.git.land({
        privateGitDir: impl.repo.gitDir, facts: impl.target, targetRef: expect.targetRef, targetHead: expect.targetHead, resultCommit, manifest,
        journal: data => { impl.journal = { op: 'deliver', data: { action: 'merge', ...data, style, evidence: ev.evidence, acknowledged: [...ack] }, at: now() }; this.runner.save(run); },
        recheck: () => this.liveReaderRefusals(run), fault: this.d.landingFault,
      });
    } catch (error) {
      if (error.crash) throw error; // tests: emulated server death, left for reconcile
      await this.classifyMerge(run);
      return this.runner.get(id);
    }
    if (res.refused) {
      delete impl.journal;
      this.runner.save(run);
      throw Object.assign(conflict(res.refused[0].message), { payload: { refusals: res.refused } });
    }
    this.recordMerged(run, impl.journal.data);
    await this.cleanup(run);
    return this.runner.get(id);
  }

  recordMerged(run, data) {
    const impl = run.implement;
    impl.approval = {
      at: now(), action: 'merge', style: data.style, evidence: data.evidence ?? null, resultCommit: data.resultCommit, previous: data.targetHead,
      targetRef: data.targetRef, acknowledged: data.acknowledged ?? [],
    };
    impl.landing = { merged: true, previous: data.targetHead, undo: `git reset --keep ${data.targetHead}` };
    delete impl.journal;
    delete impl.hold;
    impl.stage = 'delivered';
    impl.outcome = 'merged';
    impl.report = buildImplementationReport(run);
    run.state = 'completed';
    this.runner.save(run);
  }

  /** §12.3: classify an interrupted merge and act only on the two rows that need no change; otherwise hold. */
  async classifyMerge(run) {
    const impl = run.implement;
    const data = impl.journal.data;
    const c = await this.d.git.classifyLanding(impl.target, data);
    if (c.row === 'landed') {
      await this.d.git.settleLanding(impl.target, data);
      this.recordMerged(run, data);
      await this.cleanup(run);
      return c;
    }
    if (c.row === 'nothing') {
      await this.d.git.settleLanding(impl.target, data);
      delete impl.journal;
      delete impl.hold;
      run.state = evaluateEvidence(impl).complete ? 'awaiting-approval' : 'unsettled';
      this.runner.save(run);
      return c;
    }
    if (c.row === 'integrity') this.hold(run, 'landing-integrity', { observed: c.observed, paths: c.observed.refLocks });
    else this.hold(run, 'delivery-interrupted', { row: c.row, observed: c.observed });
    return c;
  }

  // ---- apply as uncommitted changes (§11.1 C; Phase 7) --------------------------------------------------------------

  async deliverApply(run, input) {
    const impl = run.implement;
    const cand = this.candidatePass(impl);
    const expect = input.expect ?? {};
    if (!cand || expect.head !== cand.pass.sha || expect.policyRev !== impl.policy.rev) throw conflict('The candidate changed since it was shown.');
    const lastDiff = impl.rounds.map(r => r.diff).filter(Boolean).at(-1);
    const patch = lastDiff?.exportPatch ? this.d.blobs.get(lastDiff.exportPatch.hash, 'patch') : null;
    if (!patch || lastDiff.head !== cand.pass.sha) throw new Error('The stored patch does not match the candidate.');
    const res = await this.d.git.applyPatch(impl.target, patch);
    if (!res.ok) throw Object.assign(conflict(`The patch does not apply to your working tree: ${res.message}`), { payload: { message: res.message } });
    const ev = evaluateEvidence(impl);
    impl.approval = { at: now(), action: 'apply', evidence: ev.evidence ?? null, resultCommit: cand.pass.sha, targetRef: impl.target.baseRef, unsettledReason: impl.unsettledReason };
    impl.landing = { applied: true };
    impl.stage = 'delivered';
    impl.outcome = 'applied';
    delete impl.hold;
    impl.report = buildImplementationReport(run);
    run.state = 'completed';
    this.runner.save(run);
    await this.cleanup(run);
    return this.runner.get(run.id);
  }

  recordKept(run, refName, sha, ev = evaluateEvidence(run.implement)) {
    const impl = run.implement;
    impl.approval = { at: now(), action: 'keep-branch', evidence: ev.evidence ?? null, refName, resultCommit: sha, targetRef: impl.target.baseRef, unsettledReason: impl.unsettledReason };
    impl.landing = { refName, commands: manualLandingCommands(refName) };
    delete impl.journal;
    impl.stage = 'delivered';
    impl.outcome = 'kept';
    delete impl.hold;
    impl.report = buildImplementationReport(run);
    run.state = 'completed';
    this.runner.save(run);
  }

  async cleanup(run) {
    const impl = run.implement;
    if (!impl.repo || impl.repo.state === 'removed') return;
    impl.journal = { op: 'cleanup', data: {}, at: now() };
    impl.repo.state = 'removing';
    this.runner.save(run);
    try {
      this.d.git.removeRunDir(this.d.implRoot(), impl.repo.dir, run.id);
    } catch (error) {
      if (!/marker|outside/.test(error.message)) throw error;
    }
    impl.repo.state = 'removed';
    delete impl.journal;
    this.runner.save(run);
  }

  async discard(id, input = {}) {
    return this.withMutex(id, async () => {
      const run = this.runner.get(id);
      if (run.mode !== 'implement') throw new Error('Not an implement run.');
      if (['running', 'queued'].includes(run.state) || implHasLock(run)) throw conflict('Stop the active step first.');
      return this.discardNow(run, input);
    });
  }

  async discardNow(run, { confirmBranch } = {}) {
    const impl = run.implement;
    if (impl.repo && confirmBranch !== impl.repo.branch) throw new Error(`Type the branch name (${impl.repo.branch}) to confirm.`);
    if (impl.stage === 'delivered') throw new Error('This run was already delivered.');
    await this.cleanup(run);
    impl.stage = 'discarded';
    impl.outcome = 'discarded';
    delete impl.hold;
    delete impl.awaiting;
    impl.report = buildImplementationReport(run);
    run.state = 'completed';
    this.runner.save(run);
    return this.runner.get(run.id);
  }

  async stop(run) {
    // Not running: cancel a waiting state.
    if (!['queued', 'waiting', 'held', 'awaiting-changes', 'budget-reached'].includes(run.state)) throw new Error('There is no active step to stop.');
    run.state = 'cancelled';
    delete run.implement.awaiting;
    this.runner.save(run);
  }

  // ---- crash recovery (§12) ------------------------------------------------------------------------------------------

  async reconcile(run) {
    const impl = run.implement;
    if (!impl) return;
    const save = () => this.runner.save(run);
    const implRoot = this.d.implRoot();
    // Journals.
    if (impl.journal?.op === 'create') {
      if (impl.repo?.dir || existsSync(join(implRoot, run.id))) {
        try { this.d.git.removeRunDir(implRoot, join(implRoot, run.id), run.id); } catch {}
      }
      delete impl.repo;
      delete impl.journal;
      run.state = 'failed';
      impl.errorMessage = 'The server stopped while the workspace was being created. Retry to start again.';
      save();
      return;
    }
    if (impl.journal?.op === 'cleanup' || impl.repo?.state === 'removing') {
      try { this.d.git.removeRunDir(implRoot, impl.repo.dir, run.id); } catch {}
      impl.repo.state = 'removed';
      delete impl.journal;
      save();
    }
    if (impl.repo && impl.repo.state === 'ready' && !existsSync(impl.repo.dir)) {
      impl.repo.state = 'missing';
      save();
    }
    if (impl.journal?.op === 'deliver' && impl.journal.data?.action === 'merge') {
      try { await this.classifyMerge(run); } catch (error) { impl.errorMessage = error.message; this.hold(run, 'landing-integrity', { message: error.message }); }
      return;
    }
    if (impl.journal?.op === 'deliver') {
      const { refName, sha } = impl.journal.data;
      const state = await this.d.git.keepBranchState(impl.target, refName, sha).catch(() => 'unknown');
      if (state === 'delivered') {
        this.recordKept(run, refName, sha);
        await this.cleanup(run);
        return;
      }
      if (state === 'conflict') { this.hold(run, 'integrity', { refName, message: `Branch ${refName} exists with another commit.` }); return; }
      // Absent: retry with the same name.
      try {
        await this.d.git.keepBranch({ privateGitDir: impl.repo.gitDir, facts: impl.target, refName, sha, baseSha: impl.target.baseSha });
        this.recordKept(run, refName, sha);
        await this.cleanup(run);
      } catch (error) {
        impl.errorMessage = error.message;
        run.state = 'interrupted';
        save();
      }
      return;
    }
    if (impl.journal?.op === 'snapshot') {
      const passId = impl.journal.data.pass;
      const pass = impl.rounds.flatMap(r => r.passes).find(p => p.id === passId);
      try {
        const head = await this.d.git.branchHead(impl.repo);
        const trailers = await this.d.git.commitTrailers(impl.repo.gitDir, head);
        if (pass && trailers['MBA-Run'] === run.id && trailers['MBA-Pass'] === passId) {
          pass.sha = head;
          pass.tree = await this.d.git.treeOf(impl.repo.gitDir, head);
          pass.state = 'completed';
          impl.stage = 'testing';
        } else if (pass) {
          pass.state = 'interrupted';
        }
      } catch {}
      delete impl.journal;
      run.state = 'interrupted';
      save();
    }
    const wasActive = ['running', 'queued'].includes(run.state);
    const hasLocked = implHasLock(run);
    if (!wasActive && !hasLocked) {
      this.cleanLeftovers(run);
      return;
    }
    // Processes: check running/queued runs AND any run (held, waiting, failed, interrupted) carrying a process lock.
    let changed = false;
    for (const item of implProcessItems(impl)) {
      if (!item.process && !item.lock && item.state !== 'running') continue;
      if (item.process?.kind === 'remote') {
        delete item.process;
        item.lock = false;
        item.owned = false;
        if (wasActive || item.state === 'running') item.state = 'interrupted';
        changed = true;
        continue;
      }
      const pid = item.process?.pid;
      if (!item.process?.identity) {
        // A gate attempt without a saved identity never ran (launch stub); discard it.
        delete item.process;
        item.lock = false;
        item.owned = false;
        if (wasActive || item.state === 'running') item.state = 'interrupted';
        changed = true;
        continue;
      }
      const live = Boolean(pid && groupSignal(pid, 0));
      const identity = live ? await processIdentity(pid) : null;
      const owned = sameProcess(item.process.identity, identity);
      item.lock = live;
      item.owned = owned;
      if (live && !identity) item.uncertain = true;
      else delete item.uncertain;
      if (!live) delete item.process;
      if (wasActive || item.state === 'running') item.state = 'interrupted';
      changed = true;
    }
    if (wasActive) {
      for (const round of impl.rounds) for (const gate of round.gates) if (gate.state === 'running') gate.state = 'interrupted';
      if (impl.setups) impl.setups = impl.setups.filter(s => s.state === 'ready' || s.state === 'removed' || s.state === 'failed');
      run.state = 'interrupted';
      changed = true;
    }
    if (changed) save();
    this.cleanLeftovers(run);
  }

  cleanLeftovers(run) {
    const impl = run.implement;
    if (!impl.repo || impl.repo.state !== 'ready' || !existsSync(impl.repo.dir)) return;
    const gateDir = join(impl.repo.dir, 'gate');
    const ready = new Set((impl.setups ?? []).filter(s => s.state === 'ready').map(s => s.key));
    const pendingUser = new Set(impl.rounds.flatMap(r => r.gates).map(g => g.userAttempt?.id).filter(Boolean));
    // Never remove gate/{attempt,build,setup} dirs while any process using them is still locked or uncertain.
    const setupLocked = [impl.prepare?.setupBuilding, ...(impl.rounds ?? []).map(r => r.setupBuilding), ...(impl.setups ?? [])]
      .some(s => (s?.steps ?? []).some(st => st.lock || st.uncertain));
    const checkLocked = [
      ...(impl.prepare?.baseline?.results?.flatMap(r => r.attempts ?? []) ?? []),
      ...(impl.rounds ?? []).flatMap(r => (r.gates ?? []).flatMap(g => (g.results ?? []).flatMap(res => res.attempts ?? []))),
    ].some(a => a.lock || a.uncertain);
    let removed = false;
    for (const sub of ['attempt', 'build', 'setup']) {
      if (sub === 'attempt' && checkLocked) continue;
      if ((sub === 'build' || sub === 'setup') && setupLocked) continue;
      let names = [];
      try { names = readdirSync(join(gateDir, sub)); } catch { continue; }
      for (const name of names) {
        if (sub === 'setup' && ready.has(name)) continue;
        if (sub === 'attempt' && pendingUser.has(name)) continue;
        try { this.d.git.removeInside(impl.repo.dir, run.id, join(gateDir, sub, name)); removed = true; } catch {}
      }
    }
    if (removed) void this.d.git.prune(impl.repo.gitDir).catch(() => {});
  }

  // ---- storage management (Phase 7, §12.1 "orphans are listed in Settings → Storage, never auto-deleted") --------------

  /** Folders under the implementation root, each classified as in use by a run or orphaned. */
  storage() {
    const root = this.d.implRoot();
    const entries = [];
    let names = [];
    try { names = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch {}
    for (const name of names.sort()) {
      const path = join(root, name);
      let marker = '';
      try { marker = readFileSync(join(path, '.mba-run'), 'utf8').trim(); } catch {}
      let run = null;
      try { run = marker ? this.runner.get(marker) : null; } catch {}
      const inUse = Boolean(run?.implement?.repo && run.implement.repo.dir === path && !['removed', 'missing'].includes(run.implement.repo.state));
      entries.push({ name, path, runId: marker || null, state: inUse ? 'in-use' : marker ? 'orphan' : 'unknown', title: run?.title ?? null });
    }
    return { root, entries };
  }

  /** Removes one orphaned folder (marker-checked). Folders in use or without a marker are refused. */
  removeOrphan(name) {
    const entry = this.storage().entries.find(e => e.name === name);
    if (!entry) throw new Error('No such folder under the implementation root.');
    if (entry.state === 'in-use') throw conflict('This folder belongs to a run. Discard that run instead.');
    if (entry.state !== 'orphan') throw new Error('This folder has no run marker; remove it yourself if you are sure.');
    this.d.git.removeRunDir(this.d.implRoot(), entry.path, entry.runId);
    return this.storage();
  }

  delete(run) {
    const impl = run.implement;
    if (implPending(impl)) throw new Error('Discard this implementation (removing its workspace) before deleting the run.');
  }
}

export { formatEnclosed };
