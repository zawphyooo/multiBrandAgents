// DOM builders for implement runs: start form, action card (snapshot, holds, review paste, delivery), gate panel,
// diff viewer and the round timeline. Model-, repo- and log-produced text is only ever set with textContent.
// ctx: { api(path, data), t, tn, stateLabel, refresh(), copyText(button, text), show(id), drafts: Map, providerName(id) }
import { authFetch, openAuthed } from './session.js';
import { decisionKeys, estimateImplement, fileGroup, gateBadge, holdKeys, LARGE_FILE_LINES, latestOf, parseUnifiedDiff, passKeys, unsettledKeys, warningKeys } from './impl-model.js';

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}

function button(label, onClick, { primary = false, danger = false, action = '' } = {}) {
  const b = el('button', label, [primary ? 'primary' : '', danger ? 'danger' : ''].filter(Boolean).join(' '));
  b.type = 'button';
  if (action) b.dataset.action = action;
  b.onclick = async () => {
    b.disabled = true;
    try { await onClick(); } finally { b.disabled = false; }
  };
  return b;
}

function pre(text, className = 'impl-log') {
  return el('pre', text ?? '', className);
}

function draftInput(ctx, key, { multiline = false, placeholder = '', value = '' } = {}) {
  const input = el(multiline ? 'textarea' : 'input');
  if (!multiline) input.type = 'text';
  if (placeholder) input.placeholder = placeholder;
  input.value = ctx.drafts.get(key) ?? value;
  input.addEventListener('input', () => ctx.drafts.set(key, input.value));
  return input;
}

function copyRow(ctx, label, text) {
  const row = el('div', null, 'impl-copy-row');
  const code = el('code', text, 'impl-code');
  const copy = el('button', ctx.t('impl.copy'), 'icon-btn');
  copy.type = 'button';
  copy.onclick = () => ctx.copyText(copy, text);
  if (label) row.append(el('span', label, 'help'));
  row.append(code, copy);
  return row;
}

async function act(ctx, run, action, payload) {
  try {
    await ctx.api(`/runs/${run.id}/${action}`, payload ?? {});
    ctx.notice?.('');
    await ctx.refresh();
    return true;
  } catch (error) {
    ctx.report(error);
    return false;
  }
}

const blobUrl = (run, ref, download = false) => `/api/runs/${run.id}/blobs/${ref.hash}${download ? '?download=1' : ''}`;
// Blob reads need the CSRF header, so a click fetches the file and opens it through an object URL.
function authedLink(link, url, download) {
  link.href = url;
  link.onclick = event => {
    event.preventDefault();
    void openAuthed(url, { download }).catch(() => {});
  };
  return link;
}

// ---- summaries ----------------------------------------------------------------------------------------------------

export function buildWorkspaceSummary(run, ctx) {
  const impl = run.implement;
  const box = el('section', null, 'impl-card');
  box.append(el('h3', ctx.t('impl.workspace.title')));
  const dl = el('dl', null, 'impl-facts');
  const fact = (key, value) => { if (value === undefined || value === null || value === '') return; dl.append(el('dt', ctx.t(key)), el('dd', value)); };
  fact('impl.fact.repo', impl.target?.toplevel);
  fact('impl.fact.base', `${String(impl.target?.baseSha ?? '').slice(0, 12)} (${impl.target?.baseRef ?? ctx.t('impl.detached')})`);
  fact('impl.fact.branch', impl.repo?.branch);
  fact('impl.fact.implementer', impl.implementer?.provider === 'manual' ? ctx.t('impl.manual') : impl.implementer?.label);
  fact('impl.fact.checksMode', impl.confinement?.checks);
  fact('impl.fact.policyRev', String(impl.policy?.rev ?? ''));
  fact('impl.fact.calls', `${run.callsUsed ?? 0}${run.maxModelCalls ? ` / ${run.maxModelCalls}` : ''}`);
  const auto = impl.config?.autoDeliver ?? 'none';
  fact('impl.auto.label', ctx.t(auto === 'merge' ? 'impl.auto.merge' : auto === 'apply' ? 'impl.auto.apply' : 'impl.auto.none'));
  box.append(dl);
  if (impl.autoDelivery) box.append(autoDeliveryNote(impl, ctx));
  if (impl.repo?.work && impl.repo.state === 'ready') box.append(copyRow(ctx, ctx.t('impl.workspace.path'), impl.target?.prefix ? `${impl.repo.work}/${impl.target.prefix}` : impl.repo.work));
  if (impl.repo?.state === 'removed') box.append(el('p', ctx.t('impl.workspace.removed'), 'help'));
  if (impl.repo?.state === 'missing') box.append(el('p', ctx.t('impl.workspace.missing'), 'help'));
  if (impl.provenance?.unconfined) box.append(el('p', ctx.t('impl.agent.unconfinedNote'), 'help impl-warn'));
  for (const w of impl.warnings ?? []) box.append(el('p', w.message, 'help'));
  const setup = impl.setups?.filter(s => s.state !== 'removed').at(-1);
  if (setup) box.append(buildSetupSteps(setup, run, ctx));
  if (impl.prepare?.baseline) {
    box.append(el('h4', ctx.t('impl.baseline.title')));
    box.append(buildGateResults(impl.prepare.baseline, run, ctx));
  }
  return box;
}

function autoDeliveryNote(impl, ctx) {
  const a = impl.autoDelivery;
  const key = a.status === 'delivered' ? 'impl.auto.delivered' : a.status === 'skipped' ? 'impl.auto.skipped' : 'impl.auto.failed';
  return el('p', ctx.t(key, { reason: a.reason ?? '' }), a.status === 'delivered' ? 'help' : 'help impl-warn');
}

function buildSetupSteps(setup, run, ctx) {
  const wrap = el('div', null, 'impl-setup');
  wrap.append(el('h4', ctx.t('impl.setup.title', { tree: String(setup.tree ?? '').slice(0, 10) })));
  for (const step of setup.steps ?? []) {
    const row = el('div', null, `impl-check st-${step.state}`);
    row.append(el('strong', step.name), el('span', ctx.stateLabel(step.state === 'passed' ? 'completed' : step.state), 'pill'));
    if (step.durationMs !== undefined) row.append(el('span', `${Math.round(step.durationMs / 100) / 10}s`, 'help'));
    if (step.log?.hash) {
      row.append(authedLink(el('a', ctx.t('impl.fullLog')), blobUrl(run, step.log)));
    }
    wrap.append(row);
    if (step.tail && step.state !== 'passed') wrap.append(pre(step.tail));
  }
  if (setup.artifacts?.length) wrap.append(el('p', ctx.t('impl.setup.artifacts', { list: setup.artifacts.join(', ') }), 'help'));
  return wrap;
}

export function buildGateResults(gate, run, ctx) {
  const wrap = el('div', null, 'impl-gate');
  const badge = gateBadge(gate);
  const head = el('div', null, 'impl-gate-head');
  head.append(el('strong', ctx.t('impl.gate.title', { id: gate.id })), el('span', badge ? ctx.t(badge.key, badge.params ?? undefined) : ctx.stateLabel(gate.state), 'pill'));
  if (gate.policyRev) head.append(el('span', ctx.t('impl.gate.rev', { rev: gate.policyRev }), 'help'));
  wrap.append(head);
  if (gate.skippedArtifacts?.length) wrap.append(el('p', ctx.t('impl.gate.skipped', { list: gate.skippedArtifacts.join(', ') }), 'help'));
  for (const result of gate.results ?? []) {
    const row = el('div', null, `impl-check st-${result.state}`);
    row.append(el('strong', result.name), el('span', ctx.stateLabel(result.state === 'passed' ? 'completed' : result.state === 'pending-user' ? 'waiting' : result.state), 'pill'));
    row.append(el('span', `${result.mode}${result.required === false ? ` · ${ctx.t('impl.advisory')}` : ''}${result.flaky ? ` · ${ctx.t('impl.flaky')}` : ''}${result.attested ? ` · ${ctx.t('impl.attested')}` : ''}`, 'help'));
    const last = result.attempts?.at(-1);
    if (last) {
      row.append(el('span', ctx.t('impl.gate.attempt', { n: result.attempts.length, exit: last.exitCode ?? '—', ms: last.durationMs ?? 0 }), 'help'));
      if (last.failure) row.append(el('span', ctx.t(last.failure === 'modified-tracked' ? 'impl.fail.modifiedTracked' : 'impl.fail.artifactOverlap'), 'pill pill-warn'));
      if (last.log?.hash) {
        row.append(authedLink(el('a', ctx.t('impl.fullLog')), blobUrl(run, last.log)));
      }
    }
    wrap.append(row);
    if (last?.modifiedTracked?.length) wrap.append(el('p', ctx.t('impl.gate.modified', { list: last.modifiedTracked.join(', ') }), 'help'));
    if (last?.newFiles?.length) wrap.append(el('p', ctx.t('impl.gate.newFiles', { list: last.newFiles.join(', ') }), 'help'));
    if (last?.tail && result.state !== 'passed') wrap.append(pre(last.tail));
  }
  return wrap;
}

function liveStreamBox(run, streamKey, ctx) {
  const wrap = el('div', null, 'live-box');
  const live = run?.live?.[streamKey];
  const actEl = el('div', live?.activity || ctx.t('live.starting'), 'help');
  actEl.dataset.streamActivity = streamKey;
  const streamPre = el('pre', live?.liveText || '', 'live-stream');
  streamPre.dataset.streamText = streamKey;
  wrap.append(actEl, streamPre);
  return wrap;
}

function mdBlock(text, ctx) {
  if (typeof ctx.renderMarkdown === 'function') return ctx.renderMarkdown(text ?? '');
  return pre(text ?? '', 'impl-md');
}

function buildReviewItem(review, ctx, { run, batch } = {}) {
  const card = el('div', null, `impl-review st-${review.state}`);
  const head = el('div', null, 'impl-gate-head');
  head.append(el('strong', review.label), el('span', review.verdict ?? ctx.stateLabel(review.state), `pill ${review.settled ? 'pill-lime' : review.verdict ? 'pill-amber' : ''}`));
  if (review.coverage?.level && review.coverage.level !== 'full') head.append(el('span', ctx.t('impl.coverage', { level: review.coverage.level }), 'pill'));
  card.append(head);
  if (review.state === 'running' && run && batch) card.append(liveStreamBox(run, `${batch.id}-${review.slotId}`, ctx));
  if (review.summary) card.append(el('p', review.summary));
  if (review.blockingSection && !review.settled) card.append(mdBlock(review.blockingSection, ctx));
  if (review.message) card.append(el('p', review.message, 'help impl-warn'));
  if (review.coverage?.omitted?.length) card.append(el('p', ctx.t('impl.unreviewed', { list: review.coverage.omitted.join(', ') }), 'help'));
  return card;
}

// ---- action card ------------------------------------------------------------------------------------------------

export function buildActionCard(run, ctx) {
  const impl = run.implement;
  const card = el('section', null, 'impl-card impl-action');
  const { pass, batch } = latestOf(impl);
  if (run.state === 'awaiting-changes' && pass) {
    card.append(el('h3', ctx.t(pass.kind === 'implement' ? 'impl.action.implement' : 'impl.action.fix')));
    card.append(el('p', ctx.t('impl.action.editHelp'), 'help'));
    if (impl.repo?.work) card.append(copyRow(ctx, ctx.t('impl.workspace.path'), impl.target?.prefix ? `${impl.repo.work}/${impl.target.prefix}` : impl.repo.work));
    const details = el('details', null, 'impl-brief');
    details.open = pass.kind !== 'implement';
    details.append(el('summary', ctx.t('impl.action.whatToDo')), pre(pass.brief, 'impl-md'));
    card.append(details);
    card.append(el('label', ctx.t('impl.action.notes'), 'help'));
    const notes = draftInput(ctx, `${run.id}:notes:${pass.id}`, { multiline: true, placeholder: ctx.t('impl.action.notesPlaceholder') });
    card.append(notes);
    card.append(button(ctx.t('impl.action.snapshot'), () => act(ctx, run, 'snapshot', { notes: notes.value }), { primary: true, action: 'snapshot' }));
    return card;
  }
  if (run.state === 'held' && impl.hold) return buildHoldCard(run, ctx, card);
  if (['waiting', 'held'].includes(run.state) && batch) {
    card.append(el('h3', ctx.t('impl.action.reviews')));
    for (const review of batch.reviews.filter(r => r.state !== 'completed')) {
      const box = el('div', null, 'impl-review');
      box.append(el('strong', review.label));
      if (review.message) box.append(el('p', review.message, 'help impl-warn'));
      if (review.provider === 'manual' || review.holdKind === 'invalid-review') {
        if (review.request) {
          const d = el('details');
          d.append(el('summary', ctx.t('impl.review.request')));
          const copy = el('button', ctx.t('impl.review.copyRequest'), 'icon-btn');
          copy.type = 'button';
          copy.onclick = () => ctx.copyText(copy, review.request);
          d.append(copy, el('span', ctx.t('impl.review.requestBytes', { bytes: review.request.length }), 'help'));
          d.append(pre(review.request.slice(0, 20000), 'impl-md'));
          box.append(d);
        }
        const paste = draftInput(ctx, `${run.id}:paste:${batch.id}:${review.slotId}`, { multiline: true, placeholder: ctx.t('impl.review.pastePlaceholder') });
        box.append(paste, button(ctx.t('impl.review.import'), () => act(ctx, run, 'import', { text: paste.value, slotId: review.slotId }), { primary: true }));
      }
      if (review.provider !== 'manual' && ['held', 'failed', 'interrupted', 'cancelled'].includes(review.state)) {
        box.append(button(ctx.t('impl.review.retry'), () => act(ctx, run, 'resume', { decision: 'retry-review', slotId: review.slotId })));
      }
      card.append(box);
    }
    return card;
  }
  if (run.state === 'awaiting-approval' || run.state === 'unsettled') return buildDeliveryCard(run, ctx, card);
  if (run.state === 'budget-reached') {
    card.append(el('h3', ctx.t('budget.title', { used: run.callsUsed ?? 0, max: run.maxModelCalls })));
    const input = draftInput(ctx, `${run.id}:extra`, { value: '5' });
    input.type = 'number';
    card.append(input, button(ctx.t('budget.continue'), () => act(ctx, run, 'resume', { extraCalls: Number(input.value) }), { primary: true }));
    return card;
  }
  if (['failed', 'cancelled', 'interrupted'].includes(run.state)) {
    card.append(el('h3', ctx.t('decide.runPaused', { state: ctx.stateLabel(run.state) })));
    if (impl.errorMessage) card.append(el('p', impl.errorMessage, 'help impl-warn'));
    card.append(button(ctx.t('actions.resume'), () => act(ctx, run, 'resume', {}), { primary: true, action: 'resume' }));
    if (impl.repo && impl.repo.state !== 'removed') card.append(buildDiscard(run, ctx));
    return card;
  }
  if (run.state === 'completed' && impl.outcome === 'kept') {
    card.append(el('h3', ctx.t('impl.kept.title', { branch: impl.approval?.refName ?? '' })));
    card.append(el('p', ctx.t('impl.kept.help'), 'help'));
    for (const line of impl.landing?.commands?.squash ?? []) card.append(copyRow(ctx, ctx.t('impl.kept.squash'), line));
    for (const line of impl.landing?.commands?.fastForward ?? []) card.append(copyRow(ctx, ctx.t('impl.kept.ff'), line));
    card.append(el('p', ctx.t('impl.kept.ignoredNote'), 'help'));
    const diff = latestOf(impl).diff;
    if (diff?.exportPatch) card.append(patchLink(run, diff, ctx));
    return card;
  }
  if (run.state === 'completed' && impl.outcome === 'merged') {
    card.append(el('h3', ctx.t('impl.merged.title', { branch: String(impl.approval?.targetRef ?? '').replace(/^refs\/heads\//, '') })));
    card.append(el('p', ctx.t('impl.merged.help', { previous: String(impl.landing?.previous ?? '').slice(0, 12) }), 'help'));
    if (impl.landing?.undo) card.append(copyRow(ctx, ctx.t('impl.merged.undo'), impl.landing.undo));
    return card;
  }
  if (run.state === 'completed' && impl.outcome === 'applied') {
    card.append(el('h3', ctx.t('impl.applied.title')), el('p', ctx.t('impl.applied.help'), 'help'));
    return card;
  }
  if (run.state === 'completed' && impl.outcome === 'discarded') {
    const diff = latestOf(impl).diff;
    card.append(el('p', ctx.t(diff?.exportPatch ? 'impl.discarded' : 'impl.discardedNoPatch'), 'help'));
    if (diff?.exportPatch) card.append(patchLink(run, diff, ctx));
    return card;
  }
  card.append(el('p', ctx.t('impl.action.working', { stage: impl.stage }), 'help'));
  return card;
}

function patchLink(run, diff, ctx) {
  const a = el('a', ctx.t('impl.delivery.patch'), 'button-link');
  return authedLink(a, blobUrl(run, diff.exportPatch, true), `${impl8(run)}.patch`);
}

const impl8 = run => `mba-${String(run.id).slice(0, 8)}`;

function buildHoldCard(run, ctx, card) {
  const impl = run.implement;
  const hold = impl.hold;
  card.append(el('h3', ctx.t(holdKeys[hold.kind] ?? 'impl.hold.generic')));
  const d = hold.detail ?? {};
  if (d.message) card.append(el('p', d.message, 'help impl-warn'));
  if (d.failing?.length) card.append(el('p', ctx.t('impl.hold.failingList', { list: d.failing.join(', ') }), 'help'));
  if (d.paths?.length) card.append(el('p', ctx.t('impl.hold.paths', { list: d.paths.join(', ') }), 'help'));
  for (const step of d.steps ?? []) if (step.tail) card.append(el('strong', step.name), pre(step.tail));
  if (hold.kind === 'user-check') {
    card.append(el('p', ctx.t(d.agentWritten ? 'impl.userCheck.agentWritten' : 'impl.userCheck.help'), 'help'));
    card.append(copyRow(ctx, ctx.t('impl.userCheck.dir'), d.path), copyRow(ctx, ctx.t('impl.userCheck.command'), d.command));
    card.append(el('p', ctx.t('impl.userCheck.embedded'), 'help'));
  }
  if (hold.kind === 'delivery-interrupted') card.append(el('p', ctx.t('impl.landing.interruptedHelp', { row: d.row ?? '' }), 'help'));
  if (hold.kind === 'landing-integrity') card.append(el('p', ctx.t('impl.landing.integrityHelp'), 'help'));
  if (hold.kind === 'disclosure-changed') {
    card.append(el('p', ctx.t('impl.disclosure.before'), 'help'), pre(d.before ?? '—'), el('p', ctx.t('impl.disclosure.after'), 'help'), pre(d.after ?? ''));
  }
  const log = hold.kind === 'user-check' ? draftInput(ctx, `${run.id}:userlog`, { multiline: true, placeholder: ctx.t('impl.userCheck.log') }) : null;
  if (log) card.append(log);
  let policyBox = null;
  if (hold.options.includes('amend')) {
    policyBox = buildPolicyEditor(ctx, `${run.id}:amend`, impl.policy);
    const det = el('details', null, 'impl-brief');
    det.append(el('summary', ctx.t('impl.amend.title')), policyBox.node);
    card.append(det);
  }
  const branchConfirm = hold.options.includes('discard') ? draftInput(ctx, `${run.id}:confirmBranch`, { placeholder: impl.repo?.branch ?? '' }) : null;
  const row = el('div', null, 'buttons');
  for (const option of hold.options) {
    row.append(button(ctx.t(decisionKeys[option] ?? option), async () => {
      const payload = { decision: option };
      if (log) payload.log = log.value;
      if (option === 'discard') payload.confirmBranch = branchConfirm?.value;
      if (option === 'amend') {
        payload.policy = policyBox.read();
        payload.policyHash = ctx.drafts.get(`${run.id}:amendHash`);
        try {
          await ctx.api(`/runs/${run.id}/resume`, payload);
          await ctx.refresh();
        } catch (error) {
          if (error.status === 409 && error.payload?.policyHash) {
            ctx.drafts.set(`${run.id}:amendHash`, error.payload.policyHash);
            ctx.report(new Error(ctx.t('impl.amend.confirmAgain')));
          } else ctx.report(error);
        }
        return;
      }
      await act(ctx, run, 'resume', payload);
    }, { primary: option === hold.options[0], danger: option === 'discard', action: `decision-${option}` }));
  }
  card.append(row);
  if (branchConfirm) card.append(el('label', ctx.t('impl.discard.confirm', { branch: impl.repo?.branch ?? '' }), 'help'), branchConfirm);
  return card;
}

function buildDiscard(run, ctx) {
  const box = el('details', null, 'impl-discard');
  box.append(el('summary', ctx.t('impl.discard.title')));
  const input = draftInput(ctx, `${run.id}:confirmBranch`, { placeholder: run.implement.repo?.branch ?? '' });
  box.append(el('p', ctx.t('impl.discard.confirm', { branch: run.implement.repo?.branch ?? '' }), 'help'), input,
    button(ctx.t('impl.discard.button'), () => act(ctx, run, 'discard', { confirmBranch: input.value }), { danger: true, action: 'discard' }));
  return box;
}

function buildDeliveryCard(run, ctx, card) {
  const impl = run.implement;
  card.append(el('h3', ctx.t(run.state === 'awaiting-approval' ? 'impl.delivery.ready' : 'impl.delivery.unsettled')));
  if (impl.unsettledReason) card.append(el('p', ctx.t(unsettledKeys[impl.unsettledReason] ?? 'impl.unsettled.incomplete'), 'help impl-warn'));
  if (run.state === 'awaiting-approval' && impl.autoDelivery && impl.autoDelivery.status !== 'delivered') card.append(autoDeliveryNote(impl, ctx));
  const { diff, gate, batch } = latestOf(impl);
  const matrix = el('dl', null, 'impl-facts');
  const fact = (k, v) => matrix.append(el('dt', ctx.t(k)), el('dd', v ?? '—'));
  fact('impl.delivery.head', String(diff?.head ?? '').slice(0, 12));
  fact('impl.delivery.gate', gate ? `${gate.id} · ${ctx.stateLabel(gate.state === 'passed' ? 'completed' : gate.state)} · rev ${gate.policyRev}` : '—');
  fact('impl.delivery.batch', batch ? `${batch.id} · ${batch.kind} · ${batch.reviews.map(r => r.verdict ?? r.state).join(', ')}` : '—');
  fact('impl.delivery.stat', diff ? ctx.t('impl.diff.stat', { files: diff.stats?.files ?? 0, added: diff.stats?.added ?? 0, removed: diff.stats?.removed ?? 0 }) : '—');
  card.append(matrix);
  for (const w of diff?.warnings ?? []) card.append(el('p', `${ctx.t(warningKeys[w.id] ?? w.id)}: ${w.paths.join(', ')}`, 'help impl-warn'));
  card.append(el('p', ctx.t('impl.delivery.keepHelp'), 'help'));
  card.append(el('p', ctx.t('impl.delivery.hooksNote'), 'help'));
  const row = el('div', null, 'buttons');
  row.append(button(ctx.t('impl.delivery.keep'), async () => {
    try {
      const preview = await ctx.api(`/runs/${run.id}/delivery-preview`, {});
      if (!(await ctx.confirm(ctx.t('impl.delivery.confirmKeep', { branch: preview.expect.refName, repo: preview.target.toplevel })))) return;
      await ctx.api(`/runs/${run.id}/deliver`, { action: 'keep-branch', expect: preview.expect });
      await ctx.refresh();
    } catch (error) {
      ctx.report(error);
    }
  }, { primary: true, action: 'keep-branch' }));
  if (diff?.exportPatch) row.append(patchLink(run, diff, ctx));
  card.append(row);
  card.append(buildMergeSection(run, ctx));
  const more = el('details', null, 'impl-brief');
  more.append(el('summary', ctx.t('impl.extraRound.title')));
  const instruction = draftInput(ctx, `${run.id}:instruction`, { multiline: true, placeholder: ctx.t('impl.extraRound.placeholder') });
  more.append(instruction, button(ctx.t('unsettled.addRound'), () => act(ctx, run, 'resume', { instruction: instruction.value })));
  card.append(more);
  card.append(buildDiscard(run, ctx));
  return card;
}

/**
 * Delivery options that need the server's read-only preview (§11.2, §11.4): update onto latest when the target moved,
 * in-app merge with its refusals and acknowledgements, and apply as uncommitted changes.
 */
function buildMergeSection(run, ctx) {
  const box = el('div', null, 'impl-merge');
  const host = el('div');
  const load = button(ctx.t('impl.merge.check'), async () => {
    let preview;
    try {
      preview = await ctx.api(`/runs/${run.id}/delivery-preview`, {});
    } catch (error) {
      ctx.report(error);
      return;
    }
    host.replaceChildren(...renderMergePreview(run, ctx, preview));
  }, { action: 'merge-check' });
  box.append(load, host);
  return box;
}

function renderMergePreview(run, ctx, preview) {
  const out = [];
  const branch = String(preview.target?.baseRef ?? '').replace(/^refs\/heads\//, '');
  if (preview.targetMoved) {
    out.push(el('p', ctx.t('impl.update.moved', { branch, count: preview.targetMoved.commits?.length ?? 0 }), 'help impl-warn'));
    for (const c of preview.targetMoved.commits ?? []) out.push(el('p', `${c.sha.slice(0, 10)} ${c.subject}`, 'help impl-code'));
    out.push(el('p', ctx.t('impl.update.help'), 'help'));
    out.push(button(ctx.t('impl.update.button'), () => act(ctx, run, 'resume', { decision: 'update-onto-latest', expectHead: preview.targetMoved.head }), { primary: true, action: 'update-onto-latest' }));
  }
  const merge = preview.merge ?? {};
  if (merge.available) {
    out.push(el('h4', ctx.t('impl.merge.title', { branch })));
    const style = el('select');
    for (const s of merge.styles ?? ['squash']) {
      const o = el('option', ctx.t(s === 'squash' ? 'impl.merge.squash' : 'impl.merge.keepHistory'));
      o.value = s;
      style.append(o);
    }
    const message = draftInput(ctx, `${run.id}:mergeMessage`, { value: merge.message ?? '' });
    out.push(style, message);
    const acks = [];
    for (const id of merge.acknowledge ?? []) {
      const wrap = el('label', null, 'impl-inline');
      const b = el('input');
      b.type = 'checkbox';
      b.value = id;
      acks.push(b);
      wrap.append(b, el('span', ctx.t('impl.merge.ack', { warning: ctx.t(warningKeys[id] ?? id) })));
      out.push(wrap);
    }
    out.push(el('p', ctx.t('impl.merge.note'), 'help'));
    out.push(button(ctx.t('impl.merge.button', { branch }), async () => {
      if (!(await ctx.confirm(ctx.t('impl.merge.confirm', { branch, repo: preview.target.toplevel })))) return;
      try {
        await ctx.api(`/runs/${run.id}/deliver`, { action: 'merge', expect: preview.expect, style: style.value, message: message.value, acknowledge: acks.filter(b => b.checked).map(b => b.value) });
        await ctx.refresh();
      } catch (error) {
        ctx.report(error);
      }
    }, { primary: true, action: 'merge' }));
  } else {
    out.push(el('p', ctx.t('impl.merge.unavailable'), 'help'));
    for (const r of merge.refusals ?? []) out.push(el('p', `${r.message}${r.paths?.length ? ` (${r.paths.slice(0, 10).join(', ')})` : ''}`, 'help impl-warn'));
  }
  out.push(button(ctx.t('impl.apply.button'), async () => {
    if (!(await ctx.confirm(ctx.t('impl.apply.confirm', { repo: preview.target.toplevel })))) return;
    try {
      await ctx.api(`/runs/${run.id}/deliver`, { action: 'apply', expect: preview.expect });
      await ctx.refresh();
    } catch (error) {
      ctx.report(error);
    }
  }, { action: 'apply' }));
  return out;
}

// ---- policy editor (start form and amendments) -----------------------------------------------------------------

/** Two line-based lists: "name: command" per line. Returns { node, read() } producing a policy draft. */
export function buildPolicyEditor(ctx, key, initial = {}) {
  const node = el('div', null, 'impl-policy');
  const toLines = rows => (rows ?? []).map(r => `${r.name}: ${r.command}`).join('\n');
  node.append(el('label', ctx.t('impl.policy.setup'), 'help'));
  const setup = draftInput(ctx, `${key}:setup`, { multiline: true, value: toLines(initial.setup), placeholder: 'install: npm ci' });
  node.append(setup);
  node.append(el('label', ctx.t('impl.policy.checks'), 'help'));
  const checks = draftInput(ctx, `${key}:checks`, { multiline: true, value: toLines(initial.checks), placeholder: 'test: npm test' });
  node.append(checks);
  const modeRow = el('div', null, 'impl-row');
  const mode = el('select');
  for (const m of ['jail', 'user-run', 'unjailed']) {
    const o = el('option', ctx.t(`impl.mode.${m === 'user-run' ? 'userRun' : m}`));
    o.value = m;
    mode.append(o);
  }
  mode.value = ctx.drafts.get(`${key}:mode`) ?? initial.checks?.[0]?.mode ?? 'jail';
  mode.onchange = () => ctx.drafts.set(`${key}:mode`, mode.value);
  const net = el('select');
  for (const n of ['loopback', 'none', 'full']) {
    const o = el('option', ctx.t(`impl.net.${n}`));
    o.value = n;
    net.append(o);
  }
  net.value = ctx.drafts.get(`${key}:net`) ?? initial.checkNetwork ?? 'loopback';
  net.onchange = () => ctx.drafts.set(`${key}:net`, net.value);
  const ps = el('input');
  ps.type = 'checkbox';
  ps.checked = ctx.drafts.get(`${key}:ps`) ?? Boolean(initial.checks?.some(r => r.allowPs));
  ps.onchange = () => ctx.drafts.set(`${key}:ps`, ps.checked);
  const psLabel = el('label', null, 'impl-inline');
  psLabel.append(ps, el('span', ctx.t('impl.policy.allowPs')));
  modeRow.append(el('span', ctx.t('impl.policy.mode'), 'help'), mode, el('span', ctx.t('impl.policy.network'), 'help'), net, psLabel);
  node.append(modeRow);
  node.append(el('p', ctx.t('impl.policy.limits'), 'help'));
  const parse = (text, kind) => text.split('\n').map(l => l.trim()).filter(Boolean).map((line, i) => {
    const m = /^([^:]{1,80}):\s+(.+)$/.exec(line);
    const row = { name: m ? m[1].trim() : `${kind} ${i + 1}`, command: m ? m[2] : line };
    if (kind === 'check') { row.mode = mode.value; row.retries = 1; }
    else row.mode = mode.value === 'unjailed' ? 'unjailed' : 'jail';
    if (ps.checked) row.allowPs = true;
    return row;
  });
  return { node, checksInput: checks, read: () => ({ setup: parse(setup.value, 'setup'), checks: parse(checks.value, 'check'), checkNetwork: net.value }) };
}

// ---- start form (§16.1) -----------------------------------------------------------------------------------------

export function buildStartForm(planRun, ctx) {
  const key = `start:${planRun.id}`;
  const card = el('section', null, 'impl-card impl-start');
  card.append(el('h3', ctx.t('impl.start.title')));
  if (planRun.consensus?.outcome === 'accepted-by-user') card.append(el('p', ctx.t('impl.start.acceptedCaution'), 'help impl-warn'));
  card.append(el('label', ctx.t('impl.start.folder'), 'help'));
  const folder = draftInput(ctx, `${key}:folder`, { value: planRun.project?.root ?? '' });
  card.append(folder);
  const implRow = el('div', null, 'impl-row');
  const implSel = el('select');
  implSel.onchange = () => ctx.drafts.set(`${key}:impl`, implSel.value);
  implRow.append(el('span', ctx.t('impl.start.implementer'), 'help'), implSel);
  card.append(implRow);
  const implNote = el('p', '', 'help');
  card.append(implNote);
  const reviewersBox = el('div', null, 'impl-reviewers');
  card.append(el('label', ctx.t('impl.start.reviewers'), 'help'), reviewersBox);
  const policy = buildPolicyEditor(ctx, `${key}:policy`, {});
  card.append(policy.node);
  const numbers = el('div', null, 'impl-row');
  const num = (label, k, value, min, max) => {
    const input = draftInput(ctx, `${key}:${k}`, { value: String(value) });
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    numbers.append(el('span', ctx.t(label), 'help'), input);
    return input;
  };
  const rounds = num('impl.start.rounds', 'rounds', 3, 1, 10);
  const fixes = num('impl.start.gateFixes', 'fixes', 2, 0, 5);
  const budget = num('impl.start.budget', 'budget', 10, 0, 500);
  card.append(numbers);
  const checkbox = (label, k, initial = false) => {
    const wrap = el('label', null, 'impl-inline');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = ctx.drafts.get(`${key}:${k}`) ?? initial;
    box.onchange = () => ctx.drafts.set(`${key}:${k}`, box.checked);
    wrap.append(box, el('span', ctx.t(label)));
    card.append(wrap);
    return box;
  };
  const baseline = checkbox('impl.start.baseline', 'baseline', true);
  const fromHead = checkbox('impl.start.fromHead', 'head', false);
  const noChecks = checkbox('impl.start.confirmNoChecks', 'nochecks', false);
  const unconfined = checkbox('impl.start.confirmUnconfined', 'unconfined', false);
  const autoRow = el('div', null, 'impl-row');
  const autoSel = el('select');
  autoSel.dataset.role = 'auto-deliver';
  for (const [value, label] of [['none', 'impl.auto.none'], ['merge', 'impl.auto.merge'], ['apply', 'impl.auto.apply']]) {
    const o = el('option', ctx.t(label));
    o.value = value;
    autoSel.append(o);
  }
  autoSel.value = ctx.drafts.get(`${key}:auto`) ?? 'none';
  autoSel.onchange = () => ctx.drafts.set(`${key}:auto`, autoSel.value);
  autoRow.append(el('span', ctx.t('impl.auto.label'), 'help'), autoSel);
  card.append(autoRow, el('p', ctx.t('impl.auto.help'), 'help'));
  const result = el('div', null, 'impl-preflight');
  card.append(result);
  let last = null;
  const draft = () => {
    const reviewers = [...reviewersBox.querySelectorAll('input[data-role=reviewer]')].filter(b => b.checked).map(b => ({
      provider: b.value, model: b.dataset.model || undefined, access: ctx.drafts.get(`${key}:folder:${b.value}:${b.dataset.model ?? ''}`) ? 'folder' : undefined,
    }));
    return {
      planRunId: planRun.id, folder: folder.value.trim(), implementer: implSel.value || 'manual', reviewers, policy: policy.read(),
      maxRounds: Number(rounds.value), maxGateFixes: Number(fixes.value), baseline: baseline.checked, autoDeliver: autoSel.value,
    };
  };
  const paint = preflight => {
    last = preflight;
    const implChoice = ctx.drafts.get(`${key}:impl`) ?? 'manual';
    implSel.replaceChildren();
    for (const option of preflight.implementers) {
      const o = el('option', option.id === 'manual' ? ctx.t('impl.manual') : `${ctx.t(option.id === 'confined' ? 'impl.confined' : 'impl.agent')} (${ctx.providerName(option.provider) ?? option.provider ?? ''})`);
      o.value = option.id;
      o.disabled = !option.available;
      implSel.append(o);
    }
    implSel.value = preflight.implementers.find(i => i.id === implChoice && i.available) ? implChoice : 'manual';
    const agent = preflight.implementers.find(i => i.id === 'agent');
    const confinedOpt = preflight.implementers.find(i => i.id === 'confined');
    implNote.textContent = implSel.value === 'confined' ? ctx.t('impl.confined.note')
      : agent?.available ? ctx.t('impl.agent.unconfinedNote')
        : ctx.t('impl.agent.unavailable', { reason: confinedOpt?.available ? '' : (confinedOpt?.reason ?? agent?.reason ?? '') });
    reviewersBox.replaceChildren();
    const seen = new Set();
    for (const choice of [...preflight.reviewerChoices, { provider: 'manual', ok: true }]) {
      const revId = choice.provider + (choice.model ?? '');
      if (seen.has(revId)) continue;
      seen.add(revId);
      const revDraftKey = `${key}:rev:${choice.provider}:${choice.model ?? ''}`;
      const rowWrap = el('div', null, 'impl-inline');
      const revLabel = el('label', null, 'impl-inline');
      const box = el('input');
      box.type = 'checkbox';
      box.value = choice.provider;
      box.dataset.role = 'reviewer';
      if (choice.model) box.dataset.model = choice.model;
      box.disabled = !choice.ok;
      const savedChecked = ctx.drafts.get(revDraftKey);
      box.checked = choice.ok && (savedChecked !== undefined ? Boolean(savedChecked) : (choice.provider !== 'manual' || !preflight.reviewerChoices.some(c => c.ok)));
      box.onchange = () => ctx.drafts.set(revDraftKey, box.checked);
      revLabel.append(box, el('span', choice.provider === 'manual' ? ctx.t('impl.manualPaste') : (choice.label ?? ctx.providerName(choice.provider))));
      rowWrap.append(revLabel);
      if (!choice.ok) rowWrap.append(el('span', choice.reason, 'help'));
      // Folder access (read-only export) only for a CLI with a passing folder-review canary (§9.1).
      if (choice.ok && choice.folder) {
        const folderKey = `${key}:folder:${choice.provider}:${choice.model ?? ''}`;
        const folderLabel = el('label', null, 'impl-inline');
        const fbox = el('input');
        fbox.type = 'checkbox';
        fbox.disabled = !choice.folder.ok;
        fbox.checked = Boolean(choice.folder.ok && ctx.drafts.get(folderKey));
        fbox.onchange = () => ctx.drafts.set(folderKey, fbox.checked);
        folderLabel.append(fbox, el('span', ctx.t('impl.start.folderAccess'), 'help'));
        rowWrap.append(folderLabel);
        if (!choice.folder.ok) rowWrap.append(el('span', choice.folder.reason, 'help'));
      }
      reviewersBox.append(rowWrap);
    }
    result.replaceChildren();
    for (const r of preflight.refusals ?? []) result.append(el('p', r.message, 'help impl-warn'));
    // "Set up git here": only for the plan's primary folder, when it has no repository or no commits yet.
    const initable = (preflight.refusals ?? []).find(r => r.id === 'not-git' || r.id === 'no-commits');
    const primary = planRun.project?.root;
    if (initable && primary && (folder.value.trim() || primary) === primary) {
      result.append(el('p', ctx.t(initable.id === 'not-git' ? 'impl.init.helpNotGit' : 'impl.init.helpNoCommits'), 'help'));
      result.append(button(ctx.t('impl.init.button'), async () => {
        if (!(await ctx.confirm(ctx.t(initable.id === 'not-git' ? 'impl.init.confirmNotGit' : 'impl.init.confirmNoCommits', { folder: primary })))) return;
        try {
          const res = await ctx.api('/implement/init-repo', { planRunId: planRun.id, folder: primary });
          ctx.notice?.(ctx.t(res.identity?.fallback ? 'impl.init.doneFallback' : 'impl.init.done', { files: res.files, sha: String(res.commit ?? '').slice(0, 10) }));
        } catch (error) {
          ctx.report(error);
        }
        await check();
      }, { primary: true, action: 'impl-init-repo' }));
    }
    if (preflight.target) {
      const dl = el('dl', null, 'impl-facts');
      dl.append(el('dt', ctx.t('impl.fact.repo')), el('dd', preflight.target.toplevel), el('dt', ctx.t('impl.fact.base')), el('dd', `${preflight.target.baseSha.slice(0, 12)} (${preflight.target.baseRef ?? ctx.t('impl.detached')})`),
        el('dt', ctx.t('impl.start.dirty')), el('dd', String(preflight.target.dirty)));
      result.append(dl);
    }
    for (const w of preflight.warnings ?? []) result.append(el('p', w.message, 'help'));
    if (preflight.suggestions?.length) {
      const suggWrap = el('div', null, 'impl-suggestions');
      suggWrap.append(el('span', ctx.t('impl.start.addSuggestion'), 'help'));
      const chips = el('div', null, 'prompt-chips');
      for (const s of preflight.suggestions) {
        const line = `${s.name}: ${s.command}`;
        const chip = el('button', `+ ${line}`, 'small-btn prompt-chip');
        chip.type = 'button';
        chip.onclick = () => {
          const ta = policy.checksInput;
          const existing = ta.value.split('\n').map(l => l.trim()).filter(Boolean);
          if (!existing.includes(line)) {
            ta.value = [...existing, line].join('\n');
            ctx.drafts.set(`${key}:policy:checks`, ta.value);
          }
          ta.focus();
        };
        chips.append(chip);
      }
      suggWrap.append(chips);
      result.append(suggWrap);
    }
    if (!preflight.jail?.available) result.append(el('p', ctx.t('impl.start.noJail'), 'help impl-warn'));
    if (preflight.policyError) result.append(el('p', preflight.policyError, 'help impl-warn'));
    if (preflight.disclosure) {
      const det = el('details', null, 'impl-brief');
      det.open = true;
      det.append(el('summary', ctx.t('impl.start.disclosure')));
      if (!preflight.disclosure.recipients.length) det.append(el('p', ctx.t('impl.start.noRecipients'), 'help'));
      for (const r of preflight.disclosure.recipients) det.append(el('p', `${r.role} · ${r.provider} · ${r.data.join(', ')}`), pre(r.fingerprint, 'impl-code'));
      result.append(det);
    }
    if (preflight.estimate) result.append(el('p', ctx.t('impl.start.estimate', { expected: preflight.estimate.expected, upper: preflight.estimate.upper }), 'help'));
  };
  const check = async () => {
    try {
      paint(await ctx.api('/implement/preflight', draft()));
      return true;
    } catch (error) {
      ctx.report(error);
      return false;
    }
  };
  const row = el('div', null, 'buttons');
  row.append(button(ctx.t('impl.start.check'), check, { action: 'impl-check' }));
  row.append(button(ctx.t('impl.start.go'), async () => {
    if (!(await check())) return;
    if (!last?.policyHash) return;
    const body = {
      ...draft(), policyHash: last.policyHash, disclosureHash: last.disclosure.hash, maxModelCalls: Number(budget.value),
      dirtyChoice: fromHead.checked ? 'head' : undefined, confirmNoChecks: noChecks.checked, confirmUnconfined: unconfined.checked,
    };
    try {
      const created = await ctx.api(`/runs/${planRun.id}/implement`, body);
      ctx.show(created.id);
    } catch (error) {
      ctx.report(error);
    }
  }, { primary: true, action: 'impl-start' }));
  card.append(row);
  void check();
  return card;
}

// ---- diff viewer (doc:code-diff) ----------------------------------------------------------------------------------

export function buildDiffViewer(run, ctx) {
  const impl = run.implement;
  const card = el('section', null, 'impl-card impl-diff');
  const rounds = (impl.rounds ?? []).filter(r => r.diff);
  if (!rounds.length) {
    card.append(el('p', ctx.t('impl.diff.none'), 'help'));
    return card;
  }
  const controls = el('div', null, 'diff-controls');
  const roundSel = el('select');
  for (const r of rounds) {
    const o = el('option', ctx.t('impl.diff.round', { round: r.round }));
    o.value = String(r.round);
    roundSel.append(o);
  }
  roundSel.value = ctx.drafts.get(`${run.id}:diffRound`) ?? String(rounds.at(-1).round);
  const modeSel = el('select');
  for (const m of ['cumulative', 'incremental']) {
    const o = el('option', ctx.t(`impl.diff.${m}`));
    o.value = m;
    modeSel.append(o);
  }
  modeSel.value = ctx.drafts.get(`${run.id}:diffMode`) ?? 'cumulative';
  const stat = el('span', '', 'pill');
  controls.append(roundSel, modeSel, stat);
  const body = el('div', null, 'impl-diff-body');
  card.append(controls, body);
  let renderSeq = 0;
  let activeFetch = null;
  const render = async () => {
    const seq = ++renderSeq;
    activeFetch?.abort();
    activeFetch = new AbortController();
    ctx.drafts.set(`${run.id}:diffRound`, roundSel.value);
    ctx.drafts.set(`${run.id}:diffMode`, modeSel.value);
    const round = rounds.find(r => String(r.round) === roundSel.value) ?? rounds.at(-1);
    const ref = modeSel.value === 'incremental' && round.diff.incremental ? round.diff.incremental.patch : round.diff.patch;
    stat.textContent = ctx.t('impl.diff.stat', { files: round.diff.stats?.files ?? 0, added: round.diff.stats?.added ?? 0, removed: round.diff.stats?.removed ?? 0 });
    body.replaceChildren(el('p', ctx.t('impl.diff.loading'), 'help'));
    let text;
    try {
      const response = await authFetch(blobUrl(run, ref), { signal: activeFetch.signal });
      if (!response.ok) throw new Error(String(response.status));
      text = await response.text();
    } catch (error) {
      if (error?.name === 'AbortError' || seq !== renderSeq) return;
      body.replaceChildren(el('p', ctx.t('impl.diff.loadFailed'), 'help impl-warn'));
      return;
    }
    if (seq !== renderSeq) return;
    body.replaceChildren(renderParsedDiff(parseUnifiedDiff(text), round.diff.warnings ?? [], ctx));
  };
  roundSel.onchange = render;
  modeSel.onchange = render;
  void render();
  return card;
}

export function renderParsedDiff(files, warnings, ctx) {
  const wrap = el('div');
  const warnBy = new Map();
  for (const w of warnings) for (const p of w.paths ?? []) warnBy.set(p, [...(warnBy.get(p) ?? []), w.id]);
  const list = el('ul', null, 'impl-file-list');
  for (const f of files) {
    const li = el('li');
    li.append(el('span', f.status, `impl-status st-${f.status}`), el('span', f.oldPath && f.status === 'R' ? `${f.oldPath} → ${f.path}` : f.path), el('span', `+${f.added} −${f.removed}`, 'help'), el('span', ctx.t(`impl.group.${fileGroup(f.path)}`), 'pill'));
    for (const id of warnBy.get(f.path) ?? []) li.append(el('span', ctx.t(warningKeys[id] ?? id), 'pill pill-amber'));
    list.append(li);
  }
  wrap.append(list);
  for (const f of files) {
    const det = el('details', null, 'impl-file');
    const lines = f.hunks.reduce((n, h) => n + h.lines.length, 0);
    det.open = lines <= LARGE_FILE_LINES;
    det.append(el('summary', `${f.path}${f.oldMode && f.newMode && f.oldMode !== f.newMode ? ` (${f.oldMode} → ${f.newMode})` : ''}`));
    if (f.binary) det.append(el('p', ctx.t('impl.diff.binary'), 'help'));
    const table = el('table', null, 'diff-table');
    const tbody = el('tbody');
    for (const hunk of f.hunks) {
      const hr = el('tr', null, 'diff-fold');
      const td = el('td', hunk.header);
      td.colSpan = 4;
      hr.append(td);
      tbody.append(hr);
      for (const line of hunk.lines) {
        const tr = el('tr', null, line.type === 'add' ? 'diff-add' : line.type === 'del' ? 'diff-del' : '');
        tr.append(el('td', line.oldNo ?? '', 'diff-ln'), el('td', line.newNo ?? '', 'diff-ln'), el('td', line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ', 'diff-sign'), el('td', line.text));
        tbody.append(tr);
      }
    }
    if (tbody.childNodes.length) {
      table.append(tbody);
      det.append(table);
    }
    wrap.append(det);
  }
  return wrap;
}

// ---- timeline (List view) -----------------------------------------------------------------------------------------

export function buildImplementTimeline(run, ctx) {
  const impl = run.implement;
  const wrap = el('div', null, 'impl-timeline');
  wrap.append(buildActionCard(run, ctx));
  wrap.append(buildWorkspaceSummary(run, ctx));
  for (const round of [...(impl.rounds ?? [])].reverse()) {
    const card = el('section', null, 'impl-card');
    card.append(el('h3', ctx.t('flow.group.implRound', { round: round.round, kind: round.kind ?? 'normal' })));
    for (const pass of round.passes ?? []) {
      const row = el('div', null, `impl-check st-${pass.state}`);
      row.append(el('strong', ctx.t(passKeys[pass.kind] ?? 'impl.pass.fixUser')),
        el('span', ctx.stateLabel(pass.state), 'pill'), el('span', pass.manual ? ctx.t('impl.manual') : (ctx.providerName(pass.provider) ?? pass.provider), 'help'));
      if (pass.sha) row.append(el('code', pass.sha.slice(0, 12), 'impl-code'));
      card.append(row);
      if (pass.state === 'running') card.append(liveStreamBox(run, pass.id, ctx));
      if (pass.notes?.text) {
        const d = el('details');
        d.append(el('summary', ctx.t('impl.pass.notes')), mdBlock(pass.notes.text, ctx));
        card.append(d);
      }
      for (const w of pass.warnings ?? []) card.append(el('p', `${ctx.t(warningKeys[w.id] ?? w.id)}: ${(w.paths ?? []).join(', ')}`, 'help'));
      if (pass.message) card.append(el('p', pass.message, 'help impl-warn'));
    }
    for (const gate of round.gates ?? []) card.append(buildGateResults(gate, run, ctx));
    for (const batch of round.batches ?? []) {
      card.append(el('h4', ctx.t('impl.batch.title', { id: batch.id, kind: batch.kind })));
      for (const review of batch.reviews ?? []) card.append(buildReviewItem(review, ctx, { run, batch }));
    }
    wrap.append(card);
  }
  return wrap;
}

/** Flow details adapter for implement runs: one builder per node kind and section. */
export function renderImplementDetails(view, run, host, ctx) {
  const { node, section } = view;
  const impl = run.implement;
  const id = view.id;
  if (id === 'doc:code-diff') {
    if (section === 'body') host.append(buildDiffViewer(run, ctx));
    return;
  }
  if (id === 'overview' || !node) {
    if (section === 'body') host.append(buildWorkspaceSummary(run, ctx));
    if (section === 'actions') host.append(buildActionCard(run, ctx));
    return;
  }
  if (section === 'header') {
    host.append(el('strong', ctx.t(node.titleKey, node.titleParams ?? undefined)));
    return;
  }
  const kind = node.kind;
  const roundNo = Number(/^round-(\d+)-/.exec(node.id)?.[1] ?? 0);
  const round = impl.rounds?.find(r => r.round === roundNo);
  if (section === 'actions') {
    if (node.needsDecision || kind === 'outcome') host.append(buildActionCard(run, ctx));
    return;
  }
  if (section !== 'body') return;
  if (kind === 'task') {
    host.append(el('p', run.prompt ?? ''), el('p', ctx.t('impl.planOf'), 'help'));
    const link = button(ctx.t('impl.openPlanRun'), () => ctx.show(run.planOf));
    host.append(link);
  } else if (kind === 'plan') {
    host.append(mdBlock(impl.plan?.text ?? '', ctx));
  } else if (kind === 'prepare') {
    host.append(buildWorkspaceSummary(run, ctx));
  } else if (kind === 'implement' && round) {
    for (const pass of round.passes ?? []) {
      host.append(el('h4', `${ctx.t(passKeys[pass.kind] ?? 'impl.pass.fixUser')} · ${ctx.stateLabel(pass.state)}${pass.sha ? ` · ${pass.sha.slice(0, 12)}` : ''}`));
      if (pass.state === 'running') host.append(liveStreamBox(run, pass.id, ctx));
      if (pass.notes?.text) host.append(mdBlock(pass.notes.text, ctx));
      if (pass.message) host.append(el('p', pass.message, 'help impl-warn'));
      for (const w of pass.warnings ?? []) host.append(el('p', `${ctx.t(warningKeys[w.id] ?? w.id)}: ${(w.paths ?? []).join(', ')}`, 'help'));
    }
    if (round.diff) host.append(button(ctx.t('impl.diff.open'), () => ctx.openDoc?.('doc:code-diff')));
  } else if (kind === 'test' && round) {
    const setup = impl.setups?.find(s => s.key === round.gates?.at(-1)?.setupKey);
    if (setup) host.append(buildSetupSteps(setup, run, ctx));
    for (const gate of [...(round.gates ?? [])].reverse()) host.append(buildGateResults(gate, run, ctx));
    if (!round.gates?.length) host.append(el('p', ctx.t('impl.gate.none'), 'help'));
  } else if (kind === 'review' && round) {
    const slot = node.id.slice(`round-${roundNo}-`.length);
    for (const batch of [...(round.batches ?? [])].reverse()) {
      const review = batch.reviews.find(r => r.slotId === slot);
      if (!review) continue;
      host.append(el('h4', ctx.t('impl.batch.title', { id: batch.id, kind: batch.kind })), buildReviewItem(review, ctx, { run, batch }));
      if (review.artifact?.text) {
        const d = el('details');
        d.append(el('summary', ctx.t('impl.review.full')), mdBlock(review.artifact.text, ctx));
        host.append(d);
      }
    }
  } else if (kind === 'outcome') {
    if (impl.report) {
      const d = el('details');
      d.append(el('summary', ctx.t('impl.report')), mdBlock(impl.report, ctx));
      host.append(d);
    }
  }
}

export { estimateImplement };
