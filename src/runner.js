import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildClarifyPrompt,
  buildConsensusReviewPrompt,
  buildConsensusRevisePrompt,
  buildInitialPlanPrompt,
  buildSettlementReport,
  clarifyMaxTurns,
  parseClarifyOutput,
  parseReviewVerdict,
  parseRevisionOutput,
  providerNames,
} from './consensus.js';
import { gitSnapshot, loadContext, readLocal } from './local-files.js';
import {
  buildPrompt,
  groupSignal,
  isMarkdown,
  processIdentity,
  providers,
  runProvider,
  validEfforts,
} from './providers.js';

const roles = ['Plan', 'Review', 'Revise'];
const modeRoles = { workflow: roles, review: ['Review'], 'review-revise': ['Review', 'Revise'] };
const maximumArtifactBytes = 1024 * 1024;
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:/\[\]-]{0,119}$/;
const openStates = new Set(['queued', 'running', 'waiting', 'held']);
const maxClarifyAnswerBytes = 16 * 1024;
const maxClarifyBriefBytes = 64 * 1024;
const maxClarifyTranscriptBytes = 256 * 1024;
const pausedStates = ['waiting', 'held', 'failed', 'cancelled', 'interrupted'];
const timestamps = () => new Date().toISOString();

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function artifact(text, source, artifactsDir) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maximumArtifactBytes) {
    throw new Error('Markdown must contain text and fit within 1 MiB.');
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
  if (!providers.includes(provider)) throw new Error('Unknown provider.');
  if (model != null && (typeof model !== 'string' || !modelPattern.test(model))) {
    throw new Error('Invalid model identifier.');
  }
  if (effort != null && (typeof effort !== 'string' || !validEfforts.includes(effort))) {
    throw new Error('Invalid reasoning effort.');
  }
}

function sourceDocument(text, name, artifactsDir) {
  const { hash } = artifact(text, 'user', artifactsDir);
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
  if (run.mode === 'consensus') {
    return collectConsensusProcesses(run.consensus).some(item => item.lock);
  }
  return Boolean(run.steps?.[run.index]?.lock);
}

export class Runner extends EventEmitter {
  constructor(file, adapter = runProvider) {
    super();
    this.adapter = adapter;
    this.liveStreams = new Map();
    this.artifactsDir = file && file !== ':memory:' ? join(dirname(file), 'artifacts') : null;
    if (this.artifactsDir) mkdirSync(this.artifactsDir, { recursive: true, mode: 0o700 });

    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, created TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS run_summaries (id TEXT PRIMARY KEY, created TEXT NOT NULL, summary TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, owner INTEGER NOT NULL);
    `);
    this.saveRow = this.db.prepare('INSERT INTO runs VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
    this.saveSummary = this.db.prepare('INSERT INTO run_summaries VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET summary=excluded.summary');
    this.deleteRow = this.db.prepare('DELETE FROM runs WHERE id=?');
    this.deleteSummary = this.db.prepare('DELETE FROM run_summaries WHERE id=?');
    this.lookup = this.db.prepare('SELECT data FROM runs WHERE id=?');
    this.summaryRows = this.db.prepare('SELECT summary FROM run_summaries ORDER BY created DESC, rowid DESC');
    this.rows = this.db.prepare('SELECT id, created, data FROM runs ORDER BY created DESC, rowid DESC');

    this.#backfillSummaries();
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
        if (active) throw new Error('Another Command Center already owns this data directory.');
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
    const payload = JSON.stringify(run);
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
    const map = this.liveStreams.get(runId);
    if (!map) return;
    if (targetKey) map.delete(targetKey);
    else map.clear();
    if (map.size === 0) this.liveStreams.delete(runId);
  }

  delete(id) {
    const run = this.get(id);
    if (this.active?.id === id || ['running', 'queued'].includes(run.state) || hasAnyLock(run)) {
      throw new Error('Stop the active run before deleting it.');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.deleteRow.run(id);
      this.deleteSummary.run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.#clearLiveStream(id);
    this.emit('update', id);
    return { deleted: id };
  }

  async reconcile() {
    for (const entry of this.list().filter(item => ['running', 'queued', 'interrupted'].includes(item.state))) {
      const run = this.get(entry.id);
      if (run.mode === 'consensus') {
        const targets = collectConsensusProcesses(run.consensus).filter(
          item => item.state === 'running' || item.lock || item.process,
        );
        if (entry.state === 'interrupted' && !targets.some(t => t.lock)) continue;
        for (const item of targets) {
          const pid = item.process?.pid;
          const live = Boolean(pid && groupSignal(pid, 0));
          const identity = live ? await processIdentity(pid) : null;
          const owned = Boolean(identity && identity === item.process?.identity);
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
        const owned = Boolean(identity && identity === step.process?.identity);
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

  start(input, { project, localSource } = {}) {
    if (!input || typeof input !== 'object') throw new Error('Run input is required.');
    const mode = input.mode ?? 'workflow';
    if (mode === 'consensus') return this.#startConsensus(input, { project, localSource });

    if (!Object.hasOwn(modeRoles, mode)) throw new Error('Unknown run mode.');
    const existingDocument = mode !== 'workflow';
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const context = input.context ?? '';
    if (existingDocument ? Buffer.byteLength(prompt) > 32_768 : !prompt || Buffer.byteLength(prompt) > 32_768) {
      throw new Error(existingDocument ? 'Review instructions must fit within 32 KiB.' : 'Enter a request up to 32 KiB.');
    }
    if (typeof context !== 'string' || Buffer.byteLength(context) > 256 * 1024) {
      throw new Error('Project context must fit within 256 KiB.');
    }
    const stepRoles = modeRoles[mode];
    if (!Array.isArray(input.steps) || input.steps.length !== stepRoles.length) {
      throw new Error(existingDocument ? 'Choose one provider for each selected step.' : 'Choose three workflow steps.');
    }
    const steps = input.steps.map((choice, index) => {
      const { provider, model, effort } = choice ?? {};
      checkStep(provider, model, effort);
      return { role: stepRoles[index], provider, model, ...(effort ? { effort } : {}), state: 'pending' };
    });
    const source = existingDocument
      ? sourceDocument(localSource?.text ?? input.source, localSource?.name ?? input.sourceName, this.artifactsDir)
      : undefined;
    this.ensureIdle();

    let run;
    if (existingDocument) {
      const heading = source.text.match(/^#{1,6}\s+(.+)$/m)?.[1].trim();
      const label = heading || source.name || source.text.trim().split('\n')[0];
      run = {
        id: randomUUID(),
        title: ('Review: ' + label).slice(0, 100),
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
        title: prompt.split('\n')[0].slice(0, 100),
        prompt,
        context,
        createdAt: timestamps(),
        index: 0,
        state: 'queued',
        steps,
      };
    }
    if (project) run.project = project;
    this.save(run);
    void this.advance(run);
    return this.get(run.id);
  }

  #startConsensus(input, { project, localSource } = {}) {
    const hasExisting = Boolean(localSource || (typeof input.source === 'string' && input.source.trim()));
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const context = input.context ?? '';
    if (hasExisting ? Buffer.byteLength(prompt) > 32_768 : !prompt || Buffer.byteLength(prompt) > 32_768) {
      throw new Error(hasExisting ? 'Review instructions must fit within 32 KiB.' : 'Enter a task up to 32 KiB.');
    }
    if (typeof context !== 'string' || Buffer.byteLength(context) > 256 * 1024) {
      throw new Error('Project context must fit within 256 KiB.');
    }
    const authorChoice = input.author ?? {};
    checkStep(authorChoice.provider, authorChoice.model, authorChoice.effort);
    if (!Array.isArray(input.reviewers) || input.reviewers.length < 1 || input.reviewers.length > 4) {
      throw new Error('Select between 1 and 4 peer reviewers for the consensus loop.');
    }
    const maxRounds = Number.isInteger(input.maxRounds) ? input.maxRounds : 3;
    if (maxRounds < 1 || maxRounds > 6) throw new Error('Max settlement rounds must be between 1 and 6.');

    const labelCounts = new Map();
    const reviewers = input.reviewers.map((rev, idx) => {
      checkStep(rev?.provider, rev?.model, rev?.effort);
      const baseName = providerNames[rev.provider] ?? rev.provider;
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
      ? sourceDocument(localSource?.text ?? input.source, localSource?.name ?? input.sourceName, this.artifactsDir)
      : undefined;

    this.ensureIdle();

    const now = timestamps();
    const author = {
      provider: authorChoice.provider,
      model: authorChoice.model,
      ...(authorChoice.effort ? { effort: authorChoice.effort } : {}),
      label: providerNames[authorChoice.provider] ?? authorChoice.provider,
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
          maxTurns: clarifyMaxTurns,
          agentTurns: 0,
          ready: false,
          limitReached: false,
          briefDraft: '',
          transcript: [],
        };
      }
    }

    const titleBase = source
      ? (source.text.match(/^#{1,6}\s+(.+)$/m)?.[1].trim() || source.name || source.text.trim().split('\n')[0])
      : prompt.split('\n')[0];

    const run = {
      id: randomUUID(),
      title: (`Consensus: ${titleBase}`).slice(0, 100),
      prompt,
      context,
      mode: 'consensus',
      ...(source
        ? {
            source: localSource
              ? { file: localSource.file, name: source.name, hash: source.hash, snapshotText: source.text }
              : source,
          }
        : {}),
      ...(project ? { project } : {}),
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
      throw new Error('Finish or stop the active workflow first.');
    }
  }

  finishStep(run, text, source, telemetry) {
    const step = run.steps[run.index];
    step.artifact = artifact(text, source, this.artifactsDir);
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
    const localContext = run.project ? await loadContext(run.project) : [];
    const liveReadOnly = Boolean(run.project?.root && run.project.accessMode === 'live-readonly');
    let workspaceDrift = false;
    if (liveReadOnly && run.project.git) {
      const latestGit = await gitSnapshot(run.project.root);
      if (latestGit && (latestGit.commit !== run.project.git.commit || latestGit.statusHash !== run.project.git.statusHash)) {
        workspaceDrift = true;
      }
    }
    return {
      sourceText,
      localContext,
      liveReadOnly,
      workspaceRoot: run.project?.root,
      allowWorkspaceHooks: Boolean(run.project?.allowWorkspaceHooks),
      workspaceDrift,
    };
  }

  async advance(run) {
    if (run.mode === 'consensus') return this.#advanceConsensus(run);
    if (run.state !== 'queued') return;
    const step = run.steps[run.index];
    step.inputHashes = [
      ...(run.source ? [run.source.hash] : []),
      ...run.steps.slice(0, run.index).map(previous => previous.artifact.hash),
      ...(run.project?.refs ?? []).map(ref => ref.hash),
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
        workspaceDrift: false,
      };
      if (run.source?.file || run.project) {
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
      const result = await this.adapter(step.provider, {
        prompt: buildPrompt(run, run.index, {
          sourceText: ws.sourceText,
          localContext: ws.localContext,
          liveReadOnly: ws.liveReadOnly,
        }),
        model: step.model,
        effort: step.effort,
        workspaceRoot: ws.workspaceRoot,
        liveReadOnly: ws.liveReadOnly,
        allowWorkspaceHooks: ws.allowWorkspaceHooks,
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
        this.finishStep(run, result.text, step.provider, result.telemetry);
      } else {
        run.state = step.state = result.state;
        step.message = result.message;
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
          workspaceDrift: false,
        };
        if (run.source?.file || run.project) {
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
          clarify.state = 'running';
          clarify.startedAt = timestamps();
          run.state = 'running';
          this.save(run);
          const streamKey = 'clarify';

          const result = await this.adapter(clarify.provider, {
            prompt: buildClarifyPrompt({
              prompt: run.prompt,
              context: run.context,
              localContext: ws.localContext,
              transcript: clarify.transcript,
              turn: clarify.agentTurns + 1,
              maxTurns: clarify.maxTurns,
              liveReadOnly: ws.liveReadOnly,
              workspaceRoot: ws.workspaceRoot,
            }),
            model: clarify.model,
            effort: clarify.effort,
            workspaceRoot: ws.workspaceRoot,
            liveReadOnly: ws.liveReadOnly,
            allowWorkspaceHooks: ws.allowWorkspaceHooks,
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
            this.#applyClarifyTurn(run, result.text, clarify.provider, result.telemetry);
            return;
          }

          clarify.state = result.state;
          clarify.message = result.message;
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
          draft.state = 'running';
          draft.startedAt = timestamps();
          run.state = 'running';
          this.save(run);
          const streamKey = 'draft';

          const result = await this.adapter(draft.provider, {
            prompt: buildInitialPlanPrompt({
              prompt: run.prompt,
              context: run.context,
              brief: c.brief?.text,
              localContext: ws.localContext,
              liveReadOnly: ws.liveReadOnly,
              workspaceRoot: ws.workspaceRoot,
            }),
            model: draft.model,
            effort: draft.effort,
            workspaceRoot: ws.workspaceRoot,
            liveReadOnly: ws.liveReadOnly,
            allowWorkspaceHooks: ws.allowWorkspaceHooks,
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
            const art = artifact(result.text, draft.provider, this.artifactsDir);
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
                  const result = await this.adapter(rev.provider, {
                    prompt: buildConsensusReviewPrompt({
                      taskPrompt: run.prompt,
                      context: run.context,
                      round: roundObj.round,
                      maxRounds: c.maxRounds,
                      reviewerLabel: rev.label,
                      currentPlan,
                      previousRounds: priorRounds,
                      brief: c.brief?.text,
                      localContext: ws.localContext,
                      liveReadOnly: ws.liveReadOnly,
                      workspaceRoot: ws.workspaceRoot,
                    }),
                    model: rev.model,
                    effort: rev.effort,
                    workspaceRoot: ws.workspaceRoot,
                    liveReadOnly: ws.liveReadOnly,
                    allowWorkspaceHooks: ws.allowWorkspaceHooks,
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
                  this.#clearLiveStream(run.id, streamKey);

                  if (result.state === 'completed') {
                    this.#applyCompletedConsensusReview(rev, result.text, rev.provider, result.telemetry);
                  } else {
                    rev.state = result.state;
                    rev.message = result.message;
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

          revStep.state = 'running';
          revStep.startedAt = timestamps();
          run.state = 'running';
          this.save(run);
          const streamKey = `round-${roundObj.round}-revise`;

          const result = await this.adapter(revStep.provider, {
            prompt: buildConsensusRevisePrompt({
              taskPrompt: run.prompt,
              context: run.context,
              round: roundObj.round,
              currentPlan,
              reviews: roundObj.reviews,
              brief: c.brief?.text,
              localContext: ws.localContext,
              liveReadOnly: ws.liveReadOnly,
              workspaceRoot: ws.workspaceRoot,
            }),
            model: revStep.model,
            effort: revStep.effort,
            workspaceRoot: ws.workspaceRoot,
            liveReadOnly: ws.liveReadOnly,
            allowWorkspaceHooks: ws.allowWorkspaceHooks,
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
            const parsed = parseRevisionOutput(result.text);
            if (!isMarkdown(parsed.planText)) {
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
    const art = artifact(text, source, this.artifactsDir);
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
        briefArt = artifact(input.brief, 'user', this.artifactsDir);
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
    const art = artifact(text, source, this.artifactsDir);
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
    const art = artifact(planText, source, this.artifactsDir);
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
        const art = artifact(text, 'manual', this.artifactsDir);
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
        const art = artifact(target.item.candidate, acceptedSource, this.artifactsDir);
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

  resumeConsensus(id, { slotId, provider, model, extraRounds } = {}) {
    const run = this.get(id);
    if (run.mode !== 'consensus') throw new Error('This action is only available for consensus runs.');
    if (['running', 'queued'].includes(run.state) || hasAnyLock(run)) {
      throw new Error('Stop the active run first.');
    }
    this.ensureIdle(id);
    const c = run.consensus;

    // Case 1: Unsettled at maxRounds -> add extra rounds and start revision -> next verification round
    if (run.state === 'unsettled' && c.stage === 'unsettled') {
      const add = Number.isInteger(extraRounds) && extraRounds >= 1 && extraRounds <= 3 ? extraRounds : 1;
      if (c.maxRounds + add > 10) throw new Error('Maximum total rounds limit (10) reached.');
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
      checkStep(roundObj.revision.provider, roundObj.revision.model);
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
    if (provider) checkStep(provider, model);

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
    } else if (c.stage === 'drafting' && c.initialDraft) {
      if (provider) {
        c.initialDraft.provider = provider;
        c.initialDraft.model = model;
      }
      c.initialDraft.state = 'pending';
      delete c.initialDraft.message;
      delete c.initialDraft.candidate;
    } else if (c.stage === 'reviewing') {
      const roundObj = c.rounds.find(r => r.round === c.currentRound);
      for (const rev of roundObj?.reviews ?? []) {
        if (slotId ? rev.slotId === slotId : rev.state !== 'completed') {
          if (provider && (!slotId || rev.slotId === slotId)) {
            rev.provider = provider;
            rev.model = model;
            rev.label = model ? `${providerNames[provider] ?? provider} (${model})` : (providerNames[provider] ?? provider);
          }
          rev.state = 'pending';
          delete rev.message;
          delete rev.candidate;
        }
      }
    } else if (c.stage === 'revising') {
      const roundObj = c.rounds.find(r => r.round === c.currentRound);
      if (roundObj?.revision) {
        if (provider) {
          roundObj.revision.provider = provider;
          roundObj.revision.model = model;
        }
        roundObj.revision.state = 'pending';
        delete roundObj.revision.message;
        delete roundObj.revision.candidate;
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
    if (!['unsettled', 'failed', 'cancelled', 'waiting', 'held'].includes(run.state)) {
      throw new Error('Consensus run cannot be finalized in its current state.');
    }
    this.ensureIdle(id);
    const latestPlan = run.consensus.plans.at(-1);
    if (!latestPlan) throw new Error('No plan version exists yet to finalize.');
    run.consensus.stage = 'settled';
    run.consensus.outcome = 'accepted-by-user';
    run.consensus.settledPlan = latestPlan;
    run.consensus.report = buildSettlementReport(run);
    run.state = 'completed';
    this.save(run);
    return this.get(id);
  }

  async stop(id) {
    const run = this.get(id);
    if (run.state === 'running' && this.active?.id === id) {
      this.active.controller.abort();
      return;
    }

    if (run.mode === 'consensus' && run.state === 'interrupted') {
      const ownedItems = collectConsensusProcesses(run.consensus).filter(item => item.owned && item.process?.identity);
      if (ownedItems.length > 0) {
        await Promise.all(
          ownedItems.map(async item => {
            const { pid, identity } = item.process;
            if ((await processIdentity(pid)) === identity && groupSignal(pid, 'SIGTERM')) {
              await new Promise(resolve => setTimeout(resolve, 1000));
              if ((await processIdentity(pid)) === identity) groupSignal(pid, 'SIGKILL');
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
      if ((await processIdentity(pid)) === identity && groupSignal(pid, 'SIGTERM')) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if ((await processIdentity(pid)) === identity) groupSignal(pid, 'SIGKILL');
      }
      await this.reconcile();
      return;
    }

    if (!['queued', 'waiting', 'held'].includes(run.state)) throw new Error('There is no active step to stop.');
    run.state = 'cancelled';
    if (step) step.state = 'cancelled';
    if (run.mode === 'consensus') {
      for (const item of collectConsensusProcesses(run.consensus)) {
        if (['pending', 'waiting', 'held'].includes(item.state)) item.state = 'cancelled';
      }
    }
    this.save(run);
  }

  retry(id, index, provider, model) {
    const prior = this.get(id);
    if (prior.mode === 'consensus') {
      throw new Error('Use consensus resume or +1 round controls on consensus runs.');
    }
    if (!Number.isInteger(index) || index < 0 || index >= prior.steps.length || index > prior.index) {
      throw new Error('Choose a step that has already started.');
    }
    if (['running', 'queued'].includes(prior.state) || prior.steps[prior.index]?.lock) {
      throw new Error('Stop the previous run before retrying.');
    }
    checkStep(provider, model);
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
      };
    });
    const run = { ...prior, id: randomUUID(), retryOf: id, createdAt: timestamps(), state: 'queued', index, steps };
    delete run.live;
    this.save(run);
    void this.advance(run);
    return this.get(run.id);
  }
}
