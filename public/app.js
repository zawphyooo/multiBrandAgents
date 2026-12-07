import { computeLineDiff, renderMarkdownSafe } from './markdown-diff.js';

const $ = id => document.getElementById(id);
const names = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', manual: 'Paste Markdown' };
const automatedProviders = ['claude', 'codex', 'agy'];
const classicRoles = ['Plan', 'Review', 'Revise'];

let csrf;
let capabilities = [];
let currentId = null;
let currentRun = null;
let activeTab = null;
let userPickedTab = false;
let viewModes = {}; // key -> 'rendered' | 'raw'
let selectedPlanVersion = null;
let diffSelection = { left: 0, right: -1 };
let exportContext = null;
let generation = 0;
let refreshTimer;
let localFolder;
let localFolderMeta;
let folderRequest = 0;
let authorPicker = null;
let reviewerPickers = new Map();
let classicPickers = [];

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notice(message = '') {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

function report(error) {
  notice(error?.message || String(error));
}

async function api(path, data) {
  const response = await fetch('/api' + path, data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf || '' },
    body: JSON.stringify(data),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(result.error || `Request failed (${response.status}).`);
    err.status = response.status;
    err.payload = result;
    throw err;
  }
  return result;
}

function isReady(provider) {
  if (provider === 'manual') return true;
  return capabilities.find(c => c.provider === provider)?.status === 'ready';
}

function firstReadyAutomated(preferList = automatedProviders) {
  return preferList.find(isReady) || automatedProviders.find(isReady) || 'manual';
}

const effortNames = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

function createProviderSelect(chosen, { allowManual = true } = {}) {
  const select = el('select');
  for (const [value, label] of Object.entries(names)) {
    if (value === 'manual' && !allowManual) continue;
    const enabled = isReady(value);
    const opt = el('option', label + (enabled ? '' : ' · unavailable'));
    opt.value = value;
    opt.disabled = !enabled;
    select.append(opt);
  }
  select.value = [...select.options].some(o => o.value === chosen && !o.disabled)
    ? chosen
    : ([...select.options].find(o => !o.disabled)?.value ?? '');
  return select;
}

function formatModelOptionLabel(m) {
  if (!m.label || m.label === m.id) return m.id;
  if (m.label.toLowerCase().includes(m.id.toLowerCase())) return m.label;
  return `${m.label} (${m.id})`;
}

function createModelEffortPicker(initialProvider) {
  const root = el('div', null, 'model-picker-wrap');
  const row = el('div', null, 'model-row');
  const modelSelect = el('select', null, 'model-select');
  modelSelect.setAttribute('aria-label', 'Model');
  const effortSelect = el('select', null, 'effort-select');
  effortSelect.setAttribute('aria-label', 'Reasoning effort');
  const customInput = el('input', null, 'model-custom-input');
  customInput.type = 'text';
  customInput.placeholder = 'Enter custom model ID…';
  customInput.maxLength = 120;
  customInput.hidden = true;

  row.append(modelSelect, effortSelect);
  root.append(row, customInput);

  let currentProv = initialProvider;
  let disabled = false;

  function syncEffortOptions() {
    const cap = capabilities.find(c => c.provider === currentProv);
    const models = cap?.models ?? [];
    const chosenId = modelSelect.value;
    const isCustom = chosenId === '__custom__';
    customInput.hidden = !isCustom || currentProv === 'manual';

    // agy model slugs already include effort (-low/-medium/-high/-xhigh); only show effort picker for agy when CLI Default is used
    const supportsEffort =
      currentProv === 'claude' ||
      currentProv === 'codex' ||
      (currentProv === 'agy' && chosenId === '');

    if (!supportsEffort || currentProv === 'manual') {
      effortSelect.hidden = true;
      row.classList.add('no-effort');
      return;
    }

    const modelObj = models.find(m => m.id === chosenId);
    const allowedEfforts = modelObj?.efforts?.length
      ? modelObj.efforts
      : currentProv === 'codex'
        ? ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
        : ['low', 'medium', 'high', 'xhigh', 'max'];

    const prevEffort = effortSelect.value;
    effortSelect.replaceChildren();
    const defLabel = cap?.defaultEffort ? `Effort (${cap.defaultEffort})` : 'Effort';
    const defOpt = el('option', defLabel);
    defOpt.value = '';
    effortSelect.append(defOpt);
    for (const eff of allowedEfforts) {
      const opt = el('option', effortNames[eff] ?? eff);
      opt.value = eff;
      effortSelect.append(opt);
    }
    effortSelect.value = allowedEfforts.includes(prevEffort) ? prevEffort : '';
    effortSelect.hidden = false;
    row.classList.remove('no-effort');
  }

  function syncProvider(prov) {
    currentProv = prov;
    if (prov === 'manual') {
      root.hidden = true;
      return;
    }
    root.hidden = false;
    const cap = capabilities.find(c => c.provider === prov);
    const models = cap?.models ?? [];
    const prevVal = modelSelect.value;
    modelSelect.replaceChildren();

    const defText = cap?.defaultModel ? `CLI Default (${cap.defaultModel})` : 'CLI Default';
    const defOpt = el('option', defText);
    defOpt.value = '';
    modelSelect.append(defOpt);

    const mainList = models.filter(m => m.group !== 'more');
    const moreList = models.filter(m => m.group === 'more');

    if (mainList.length > 0 && moreList.length > 0) {
      const grpMain = el('optgroup');
      grpMain.label = 'Latest Models';
      for (const m of mainList) {
        const opt = el('option', formatModelOptionLabel(m));
        opt.value = m.id;
        grpMain.append(opt);
      }
      const grpMore = el('optgroup');
      grpMore.label = 'Additional Models';
      for (const m of moreList) {
        const opt = el('option', formatModelOptionLabel(m));
        opt.value = m.id;
        grpMore.append(opt);
      }
      modelSelect.append(grpMain, grpMore);
    } else {
      for (const m of models) {
        const opt = el('option', formatModelOptionLabel(m));
        opt.value = m.id;
        modelSelect.append(opt);
      }
    }

    const customOpt = el('option', 'Custom model ID…');
    customOpt.value = '__custom__';
    modelSelect.append(customOpt);

    if ([...modelSelect.options].some(o => o.value === prevVal)) {
      modelSelect.value = prevVal;
    } else {
      modelSelect.value = '';
    }
    syncEffortOptions();
    setDisabled(disabled);
  }

  function setDisabled(flag) {
    disabled = Boolean(flag);
    modelSelect.disabled = disabled;
    effortSelect.disabled = disabled;
    customInput.disabled = disabled;
  }

  modelSelect.addEventListener('change', () => {
    syncEffortOptions();
    if (modelSelect.value === '__custom__') customInput.focus();
  });

  syncProvider(initialProvider);

  return {
    root,
    syncProvider,
    setDisabled,
    getValue() {
      if (currentProv === 'manual') return { model: undefined, effort: undefined };
      const rawModel = modelSelect.value === '__custom__' ? customInput.value.trim() : modelSelect.value;
      const rawEffort = effortSelect.hidden ? '' : effortSelect.value;
      return {
        model: rawModel || undefined,
        effort: rawEffort || undefined,
      };
    },
  };
}

function renderProviders() {
  $('providers').replaceChildren(
    ...capabilities
      .filter(c => c.provider !== 'manual')
      .map(({ provider, version, status, versionNote, message, models }) => {
        const row = el('div', null, 'provider-row');
        const countNote = models?.length ? `${models.length} models` : '';
        const tip = [message, versionNote, countNote].filter(Boolean).join(' · ') || status;
        row.title = tip;
        const left = el('strong');
        const dot = el('span', null, 'dot ' + (status === 'ready' ? 'ok' : 'warn'));
        left.append(dot, document.createTextNode(names[provider]));
        const right = el('span', status === 'ready' ? (version || 'ready') : status.replaceAll('-', ' '));
        row.append(left, right);
        return row;
      }),
  );

  // Author card for Consensus mode
  const authorSlot = $('author-card-slot');
  authorSlot.replaceChildren();
  const authorCard = el('div', null, 'selector');
  const authorLabel = el('label', 'Lead Author & Consolidator');
  const authorSelect = createProviderSelect(firstReadyAutomated(['claude', 'agy', 'codex']), { allowManual: true });
  authorSelect.id = 'consensus-author-provider';
  authorLabel.htmlFor = authorSelect.id;
  authorPicker = createModelEffortPicker(authorSelect.value);
  authorSelect.addEventListener('change', () => authorPicker.syncProvider(authorSelect.value));
  const authorHelp = el('p', 'Drafts Plan v1 (when starting from task) and arbitrates findings into Revised Plans.', 'help');
  authorCard.append(authorLabel, authorSelect, authorPicker.root, authorHelp);
  authorSlot.append(authorCard);

  // Reviewer checkboxes for Consensus mode
  const revContainer = $('reviewer-slots');
  revContainer.replaceChildren();
  reviewerPickers = new Map();
  const readyAuto = automatedProviders.filter(isReady);
  for (const prov of ['claude', 'codex', 'agy', 'manual']) {
    const ready = isReady(prov);
    const box = el('div', null, 'reviewer-slot');
    const lbl = el('label', null, 'slot-check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.dataset.provider = prov;
    cb.disabled = !ready;
    cb.checked = prov !== 'manual' && ready && (readyAuto.length <= 2 || prov !== authorSelect.value || readyAuto.length === 3);
    lbl.append(cb, el('span', names[prov] + (ready ? '' : ' (unavailable)')));
    box.append(lbl);

    if (prov !== 'manual') {
      const picker = createModelEffortPicker(prov);
      picker.setDisabled(!cb.checked);
      reviewerPickers.set(prov, picker);
      cb.addEventListener('change', () => {
        picker.setDisabled(!cb.checked);
        box.classList.toggle('checked', cb.checked);
      });
      box.append(picker.root);
    } else {
      cb.addEventListener('change', () => box.classList.toggle('checked', cb.checked));
    }
    box.classList.toggle('checked', cb.checked);
    revContainer.append(box);
  }

  // Classic 3-step selectors
  classicPickers = [];
  $('selectors').replaceChildren(
    ...classicRoles.map((role, index) => {
      const card = el('div', null, 'selector');
      const select = createProviderSelect(['claude', 'codex', 'claude'][index], { allowManual: true });
      select.id = 'provider-' + index;
      const lbl = el('label', role);
      lbl.htmlFor = select.id;
      const picker = createModelEffortPicker(select.value);
      select.addEventListener('change', () => picker.syncProvider(select.value));
      classicPickers.push(picker);
      card.append(lbl, select, picker.root);
      return card;
    }),
  );
}

function selectedStrategy() {
  return document.querySelector('input[name="workflow-strategy"]:checked')?.value ?? 'consensus';
}

function isExistingSource() {
  return (document.querySelector('input[name="plan-source"]:checked')?.value ?? 'generate') === 'existing';
}

function linkSelected() {
  return document.querySelector('input[name="document-source"]:checked')?.value === 'local';
}

function selectedClassicMode() {
  if (!isExistingSource()) return 'workflow';
  return $('revise-after-review').checked ? 'review-revise' : 'review';
}

function updateContextSummary() {
  const fields = Number(Boolean($('context').value.trim())) +
    Number(isExistingSource() && Boolean($('instructions').value.trim()));
  $('context-summary').textContent = 'Focus instructions & project constraints' +
    (fields ? ` · ${fields} filled` : ' (optional)');
}

function updateRefsSummary() {
  const checked = $('reference-files').querySelectorAll('input:checked').length;
  $('refs-summary').textContent = checked
    ? `Pinned reference files · ${checked} selected`
    : 'Pinned reference files (optional priority context)';
}

function applyComposerMode() {
  const strategy = selectedStrategy();
  const existing = isExistingSource();
  const linked = existing && linkSelected();

  $('consensus-config').hidden = strategy !== 'consensus';
  $('classic-config').hidden = strategy !== 'classic';

  $('workflow-fields').hidden = existing;
  $('clarify-option').hidden = strategy !== 'consensus';
  $('review-fields').hidden = !existing;
  $('review-instructions-fields').hidden = !existing;
  $('pasted-source').hidden = linked;
  $('request').required = !existing;
  $('source').required = existing && !linked;

  $('local-source-fields').hidden = !linked || !localFolder;
  const linkedFile = linked && localFolder ? $('local-source').value : '';
  $('linked-source-summary').hidden = !linkedFile;
  $('linked-source-path').textContent = linkedFile ? `${localFolder}/${linkedFile}` : '';
  if (linked) $('local-folder').open = true;
  $('local-source').required = Boolean(linked && localFolder);

  if (strategy === 'classic') {
    const mode = selectedClassicMode();
    $('revise-option').hidden = !existing;
    const planCard = $('provider-0')?.closest('.selector');
    const reviseCard = $('provider-2')?.closest('.selector');
    if (planCard) planCard.hidden = existing;
    if (reviseCard) reviseCard.hidden = mode === 'review';
    $('selectors').classList.toggle('single', mode === 'review');
    $('selectors').classList.toggle('pair', mode === 'review-revise');
    $('start-label').textContent = existing
      ? (mode === 'review-revise' ? 'Review & revise plan' : 'Run single review')
      : 'Run 3-step pipeline';
  } else {
    $('start-label').textContent = existing
      ? 'Review & settle existing plan across models'
      : 'Draft, peer-review & settle plan across models';
  }
  updateContextSummary();
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || ms < 0) return '';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

function formatTelemetry(telemetry) {
  if (!telemetry) return '';
  const parts = [];
  if (telemetry.model) parts.push(telemetry.model);
  if (typeof telemetry.durationMs === 'number') parts.push(formatDuration(telemetry.durationMs));
  if (telemetry.usage) {
    const u = telemetry.usage;
    const fmt = n => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n ?? 0));
    let tok = `${fmt(u.inputTokens)} in · ${fmt(u.outputTokens)} out`;
    const sub = [];
    if (u.thinkingTokens) sub.push(`${fmt(u.thinkingTokens)} thinking`);
    if (u.cacheReadTokens) sub.push(`${fmt(u.cacheReadTokens)} cached`);
    if (sub.length) tok += ` (${sub.join(', ')})`;
    parts.push(tok);
    if (typeof u.estimatedCostUsd === 'number' && u.estimatedCostUsd > 0) {
      parts.push(`~$${u.estimatedCostUsd.toFixed(4)} API-equiv`);
    }
  }
  return parts.join(' · ');
}

function runBadgeInfo(run) {
  if (run.mode === 'consensus') {
    const outcome = run.consensus?.outcome ?? run.consensus?.outcome;
    if (run.state === 'completed' && outcome === 'settled') return ['SETTLED ✓', 'pill-lime'];
    if (run.state === 'completed') return ['FINALIZED ✓', 'pill-lime'];
    if (run.state === 'unsettled') return ['UNSETTLED · MAX ROUNDS', 'pill-amber'];
    if (run.state === 'running' || run.state === 'queued') return ['RUNNING ●', 'pill-live'];
    if (['waiting', 'held'].includes(run.state)) return [run.state.toUpperCase(), 'pill-amber'];
    return [run.state.toUpperCase(), 'pill-warn'];
  }
  if (run.state === 'completed') return ['COMPLETED ✓', 'pill-lime'];
  if (run.state === 'running' || run.state === 'queued') return ['RUNNING ●', 'pill-live'];
  if (['waiting', 'held'].includes(run.state)) return [run.state.toUpperCase(), 'pill-amber'];
  return [run.state.toUpperCase(), 'pill-warn'];
}

function downloadFile(text, filename) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
  const link = el('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyText(button, text) {
  const prev = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied ✓';
    setTimeout(() => { button.textContent = prev; }, 1400);
  } catch {
    notice('Clipboard access was blocked by the browser.');
  }
}

function openExportBar({ kind, version, index, defaultFile, heading }) {
  exportContext = { kind, version, index };
  $('export-heading').textContent = heading || 'Save Markdown to project folder';
  $('export-root').value = currentRun?.project?.root || localFolder || '';
  $('export-file').value = defaultFile || 'settled-plan.md';
  $('export-feedback').hidden = true;
  $('export-modal').hidden = false;
  ($('export-root').value ? $('export-file') : $('export-root')).focus();
}

function buildDocumentViewer({ key, title, subtitle, text, filename, exportSpec, headerExtra }) {
  const card = el('section', null, 'doc-card');
  const mode = viewModes[key] ?? 'rendered';

  const toolbar = el('div', null, 'doc-toolbar');
  const left = el('div', null, 'toolbar-group');
  if (title) left.append(el('strong', title));
  if (subtitle) left.append(el('span', subtitle, 'state'));
  if (headerExtra) left.append(headerExtra);

  const right = el('div', null, 'toolbar-group');
  const btnRendered = el('button', 'Rendered', 'seg-btn' + (mode === 'rendered' ? ' active' : ''));
  btnRendered.type = 'button';
  const btnRaw = el('button', 'Markdown Source', 'seg-btn' + (mode === 'raw' ? ' active' : ''));
  btnRaw.type = 'button';

  const bodyWrap = el('div');
  const renderBody = currentMode => {
    viewModes[key] = currentMode;
    btnRendered.classList.toggle('active', currentMode === 'rendered');
    btnRaw.classList.toggle('active', currentMode === 'raw');
    bodyWrap.replaceChildren();
    if (currentMode === 'raw') {
      bodyWrap.append(el('pre', text, 'doc'));
    } else {
      const md = el('div', null, 'md-view');
      md.innerHTML = renderMarkdownSafe(text);
      bodyWrap.append(md);
    }
  };
  btnRendered.onclick = () => renderBody('rendered');
  btnRaw.onclick = () => renderBody('raw');

  const btnCopy = el('button', 'Copy', 'small-btn');
  btnCopy.type = 'button';
  btnCopy.onclick = () => void copyText(btnCopy, text);

  const btnDownload = el('button', 'Download .md', 'small-btn');
  btnDownload.type = 'button';
  btnDownload.onclick = () => downloadFile(text, filename);

  right.append(btnRendered, btnRaw, btnCopy, btnDownload);

  if (exportSpec) {
    const btnExport = el('button', 'Save to folder…', 'small-btn');
    btnExport.type = 'button';
    btnExport.onclick = () => openExportBar(exportSpec);
    right.append(btnExport);
  }

  toolbar.append(left, right);
  renderBody(mode);
  card.append(toolbar, bodyWrap);
  return card;
}

function buildLiveStreamBox(streamKey, startedAtIso, liveData) {
  const box = el('div', null, 'live-box');
  const header = el('div', null, 'live-header');
  const act = el('span', liveData?.activity || 'Starting provider…');
  act.dataset.streamActivity = streamKey;
  const timer = el('span', '');
  if (startedAtIso) timer.dataset.elapsedSince = startedAtIso;
  header.append(act, timer);

  const pre = el('pre', liveData?.liveText || 'Waiting for first tokens…', 'live-stream');
  pre.dataset.streamText = streamKey;
  box.append(header, pre);
  return box;
}

function collectComparableDocs(run) {
  const docs = [];
  if (run.mode === 'consensus' && run.consensus) {
    for (const p of run.consensus.plans ?? []) {
      const tag = run.consensus.settledPlan?.version === p.version
        ? `Plan v${p.version} (Final Settled)`
        : p.version === 1
          ? `Plan v1 (Initial)`
          : `Plan v${p.version} (Revised)`;
      docs.push({ label: tag, text: p.text });
    }
  } else {
    const srcText = run.source?.text ?? run.source?.snapshotText;
    if (srcText) docs.push({ label: `Source (${run.source.name || run.source.file || 'original'})`, text: srcText });
    for (const s of run.steps ?? []) {
      if (s.artifact?.text) docs.push({ label: `${s.role} (${names[s.provider] ?? s.provider})`, text: s.artifact.text });
    }
  }
  return docs;
}

function buildDiffPanel(run) {
  const docs = collectComparableDocs(run);
  const card = el('section', null, 'doc-card');
  if (docs.length < 2) {
    card.append(el('p', 'At least two document versions are required to compare a diff.', 'help'));
    return card;
  }
  const leftIdx = Math.min(Math.max(0, diffSelection.left), docs.length - 1);
  const rightIdx = diffSelection.right < 0 || diffSelection.right >= docs.length ? docs.length - 1 : diffSelection.right;

  const controls = el('div', null, 'diff-controls');
  const selLeft = el('select');
  const selRight = el('select');
  docs.forEach((d, idx) => {
    const o1 = el('option', d.label);
    o1.value = String(idx);
    selLeft.append(o1);
    const o2 = el('option', d.label);
    o2.value = String(idx);
    selRight.append(o2);
  });
  selLeft.value = String(leftIdx);
  selRight.value = String(rightIdx);

  const statsPill = el('span', '', 'pill');
  const tableWrap = el('div', null, 'md-table-wrap');

  const renderDiffTable = () => {
    const aIdx = Number(selLeft.value);
    const bIdx = Number(selRight.value);
    diffSelection = { left: aIdx, right: bIdx };
    const diff = computeLineDiff(docs[aIdx].text, docs[bIdx].text, { contextLines: 3 });
    statsPill.textContent = `+${diff.added} added · -${diff.removed} removed · ${diff.unchanged} unchanged`;
    statsPill.className = 'pill ' + (diff.added || diff.removed ? 'pill-lime' : '');

    if (diff.added === 0 && diff.removed === 0) {
      tableWrap.replaceChildren(el('p', 'These two versions are byte-for-byte identical.', 'help'));
      return;
    }

    const table = el('table', null, 'diff-table');
    const tbody = el('tbody');
    for (const row of diff.rows) {
      const tr = el('tr');
      if (row.type === 'fold') {
        tr.className = 'diff-fold';
        const td = el('td', `⋯ ${row.count} unchanged line${row.count === 1 ? '' : 's'} ⋯`);
        td.colSpan = 4;
        tr.append(td);
      } else {
        if (row.type === 'add') tr.className = 'diff-add';
        else if (row.type === 'del') tr.className = 'diff-del';
        tr.append(
          el('td', row.oldLine ?? '', 'diff-ln'),
          el('td', row.newLine ?? '', 'diff-ln'),
          el('td', row.type === 'add' ? '+' : row.type === 'del' ? '−' : ' ', 'diff-sign'),
          el('td', row.text),
        );
      }
      tbody.append(tr);
    }
    table.append(tbody);
    tableWrap.replaceChildren(table);
  };

  selLeft.onchange = renderDiffTable;
  selRight.onchange = renderDiffTable;
  controls.append(el('span', 'Compare:', 'state'), selLeft, el('span', '→', 'state'), selRight, statsPill);
  renderDiffTable();
  card.append(controls, tableWrap);
  return card;
}

function buildConsensusTimeline(run) {
  const wrap = el('div');
  const c = run.consensus;
  const live = run.live ?? {};

  // 1. Initial Plan v1 or Draft card
  if (c.initialDraft) {
    const d = c.initialDraft;
    const card = el('article', null, 'round-card');
    const head = el('div', null, 'aside-title');
    head.append(
      el('h2', `Step 0 · Initial Plan v1 (${names[d.provider] ?? d.provider})`),
      el('span', d.state, 'pill ' + (d.state === 'completed' ? 'pill-lime' : d.state === 'running' ? 'pill-live' : '')),
    );
    card.append(head);
    if (d.message) card.append(el('p', d.message, 'help'));
    const telem = formatTelemetry(d.telemetry);
    if (telem) card.append(el('p', telem, 'telemetry-line'));
    if (d.state === 'running') {
      card.append(buildLiveStreamBox('draft', d.startedAt, live.draft));
    } else if (d.artifact?.text) {
      const det = el('details');
      det.append(el('summary', `View Draft Plan v1 (sha256:${d.artifact.hash.slice(0, 8)})`));
      const md = el('div', null, 'md-view');
      md.innerHTML = renderMarkdownSafe(d.artifact.text);
      det.append(md);
      card.append(det);
    }
    wrap.append(card);
  } else if (c.plans?.[0]) {
    const p1 = c.plans[0];
    const card = el('article', null, 'round-card');
    const head = el('div', null, 'aside-title');
    head.append(el('h2', `Input · Existing Plan v1 (${p1.source})`), el('span', `sha256:${p1.hash.slice(0, 8)}`, 'pill'));
    card.append(head);
    wrap.append(card);
  }

  // 2. Rounds
  for (const r of c.rounds ?? []) {
    const rCard = el('article', null, 'round-card');
    const rHead = el('div', null, 'aside-title');
    const badgeClass = r.state === 'settled' ? 'pill-lime' : r.state === 'running' ? 'pill-live' : r.state === 'unsettled' ? 'pill-amber' : '';
    rHead.append(
      el('h2', `Round ${r.round} · Peer Reviews of Plan v${r.planVersion}`),
      el('span', r.state.replaceAll('-', ' '), 'pill ' + badgeClass),
    );
    rCard.append(rHead);

    const grid = el('div', null, 'round-reviews-grid');
    for (const rev of r.reviews ?? []) {
      const sub = el('div', null, 'review-subcard');
      const top = el('div', null, 'aside-title');
      top.append(el('strong', rev.label));
      if (rev.state === 'completed') {
        top.append(
          el(
            'span',
            rev.settled ? 'SETTLED ✓' : `NEEDS REVISION (${rev.blockingCount ?? '?'})`,
            'pill ' + (rev.settled ? 'pill-lime' : 'pill-amber'),
          ),
        );
      } else {
        top.append(el('span', rev.state, 'pill ' + (rev.state === 'running' ? 'pill-live' : 'pill-warn')));
      }
      sub.append(top);
      if (rev.summary) sub.append(el('p', rev.summary, 'help'));
      if (rev.message) sub.append(el('p', rev.message, 'help'));
      const telem = formatTelemetry(rev.telemetry);
      if (telem) sub.append(el('p', telem, 'telemetry-line'));

      const streamKey = `round-${r.round}-${rev.slotId}`;
      if (rev.state === 'running') {
        sub.append(buildLiveStreamBox(streamKey, rev.startedAt, live[streamKey]));
      } else if (rev.artifact?.text || rev.candidate) {
        const det = el('details');
        det.append(el('summary', rev.candidate ? 'Inspect held output' : 'Read full review'));
        const md = el('div', null, 'md-view');
        md.innerHTML = renderMarkdownSafe(rev.artifact?.text ?? rev.candidate);
        det.append(md);
        sub.append(det);
      }
      grid.append(sub);
    }
    rCard.append(grid);

    // Revision inside this round
    if (r.revision) {
      const revStep = r.revision;
      const revBox = el('div', null, 'review-subcard');
      revBox.style.marginTop = '0.85rem';
      const top = el('div', null, 'aside-title');
      top.append(
        el('strong', `Consolidation & Disagreement Arbitration → Plan v${revStep.targetVersion} (${names[revStep.provider] ?? revStep.provider})`),
        el('span', revStep.state, 'pill ' + (revStep.state === 'completed' ? 'pill-lime' : revStep.state === 'running' ? 'pill-live' : '')),
      );
      revBox.append(top);
      if (revStep.message) revBox.append(el('p', revStep.message, 'help'));
      const telem = formatTelemetry(revStep.telemetry);
      if (telem) revBox.append(el('p', telem, 'telemetry-line'));

      const streamKey = `round-${r.round}-revise`;
      if (revStep.state === 'running') {
        revBox.append(buildLiveStreamBox(streamKey, revStep.startedAt, live[streamKey]));
      } else if (revStep.resolutionNotes) {
        const det = el('details', null);
        det.open = r.round === c.currentRound - 1;
        det.append(el('summary', `Resolution Notes for Plan v${revStep.targetVersion}`));
        const md = el('div', null, 'md-view');
        md.innerHTML = renderMarkdownSafe(revStep.resolutionNotes);
        det.append(md);
        revBox.append(det);
      }
      rCard.append(revBox);
    }

    wrap.append(rCard);
  }
  return wrap;
}

function buildClassicStepsView(run) {
  const wrap = el('div');
  const live = run.live ?? {};
  const srcText = run.source?.text ?? run.source?.snapshotText;
  if (srcText) {
    wrap.append(
      buildDocumentViewer({
        key: `${run.id}:source`,
        title: `Source Document · ${run.source.name || run.source.file || 'input'}`,
        subtitle: `sha256:${run.source.hash.slice(0, 10)}`,
        text: srcText,
        filename: (run.source.name || 'source.md').replace(/\.(?:md|markdown|txt)$/i, '') + '.md',
      }),
    );
  }

  for (const [index, step] of (run.steps ?? []).entries()) {
    if (step.artifact?.text) {
      const card = buildDocumentViewer({
        key: `${run.id}:step:${index}`,
        title: `${step.role} · ${names[step.provider] ?? step.provider}`,
        subtitle: formatTelemetry(step.telemetry) || step.state,
        text: step.artifact.text,
        filename: `${step.role.toLowerCase()}.md`,
        exportSpec: {
          kind: 'step',
          index,
          defaultFile: `${step.role.toLowerCase()}.md`,
          heading: `Save ${step.role} Markdown to project folder`,
        },
      });
      if (!['running', 'queued'].includes(run.state) && !run.steps[run.index]?.lock) {
        const retryDet = el('details');
        retryDet.append(el('summary', `Retry branch from ${step.role}`));
        const row = el('div', null, 'buttons');
        row.style.marginTop = '0.5rem';
        const sel = createProviderSelect(step.provider);
        sel.style.width = 'auto';
        const btn = el('button', 'Start retry branch', 'small-btn');
        btn.type = 'button';
        btn.onclick = () => void mutate('/retry', {
          index,
          provider: sel.value,
          model: sel.value === step.provider ? step.model : undefined,
        }, true);
        row.append(sel, btn);
        retryDet.append(row);
        card.append(retryDet);
      }
      wrap.append(card);
    } else {
      const card = el('article', null, 'step-card');
      const top = el('div', null, 'aside-title');
      top.append(
        el('h2', `${step.role} · ${names[step.provider] ?? step.provider}`),
        el('span', step.state, 'pill ' + (step.state === 'running' ? 'pill-live' : '')),
      );
      card.append(top);
      if (step.message) card.append(el('p', step.message, 'help'));
      const streamKey = `step-${index}`;
      if (step.state === 'running') {
        card.append(buildLiveStreamBox(streamKey, step.startedAt, live[streamKey]));
      } else if (step.candidate) {
        card.append(el('pre', step.candidate, 'doc'));
      }
      wrap.append(card);
    }
  }
  return wrap;
}

function buildClarifyTranscript(clarify, summaryText) {
  const wrap = el('div', null, 'clarify-turns');
  let agent = 0;
  let user = 0;
  for (const turn of clarify.transcript ?? []) {
    const isUser = turn.role === 'user';
    const msg = el('div', null, 'chat-msg ' + (isUser ? 'user' : 'agent'));
    msg.append(el('span', isUser ? `You · answer ${++user}` : `${names[turn.source] ?? 'Lead Author'} · turn ${++agent}`, 'chat-role'));
    const md = el('div', null, 'md-view');
    md.innerHTML = renderMarkdownSafe(turn.text);
    msg.append(md);
    wrap.append(msg);
  }
  if (!summaryText) return wrap;
  const det = el('details', null, 'round-card');
  det.append(el('summary', summaryText), wrap);
  return det;
}

function renderClarifyPanel(run) {
  const panel = $('clarify-panel');
  const c = run.consensus;
  const clarify = run.mode === 'consensus' && c?.stage === 'clarifying' ? c.clarify : null;
  panel.hidden = !clarify;
  if (!clarify) {
    delete panel.dataset.sig;
    return;
  }
  const sig = [run.id, run.state, clarify.state, clarify.awaiting, clarify.transcript.length].join('|');
  if (panel.dataset.sig === sig) return;
  panel.dataset.sig = sig;

  const head = el('div', null, 'aside-title');
  head.append(
    el('h2', `Discuss requirements · agent turn ${clarify.agentTurns} of ${clarify.maxTurns}`),
    el('span', clarify.ready ? 'ready' : clarify.state, 'pill ' + (clarify.ready ? 'pill-lime' : clarify.state === 'running' ? 'pill-live' : '')),
  );
  panel.replaceChildren(head);

  if (clarify.transcript.length) panel.append(buildClarifyTranscript(clarify));

  const waitingForUser = run.state === 'waiting' && clarify.awaiting === 'user';
  if (clarify.state === 'running') {
    panel.append(buildLiveStreamBox('clarify', clarify.startedAt, run.live?.clarify));
  } else if (clarify.awaiting === 'agent' && clarify.message) {
    panel.append(el('p', clarify.message, 'help'));
  }

  const buttons = el('div', null, 'buttons');
  const skip = el('button', 'Skip & draft plan now');
  skip.type = 'button';
  skip.onclick = () => void mutate('/clarify', { action: 'draft' });

  if (waitingForUser) {
    const form = el('form', null, 'clarify-form');
    if (!clarify.limitReached && !clarify.ready) {
      const answer = el('textarea');
      answer.rows = 4;
      answer.required = true;
      answer.maxLength = 16000;
      answer.placeholder = 'Answer the questions above (free text; you can pick suggested options or add your own)…';
      const send = el('button', 'Send answer', 'primary');
      send.type = 'submit';
      buttons.append(send);
      form.append(answer);
      form.onsubmit = async event => {
        event.preventDefault();
        send.disabled = true;
        const ok = await mutate('/clarify', { answer: answer.value });
        if (!ok) send.disabled = false;
      };
    }
    const brief = el('textarea');
    brief.rows = 12;
    brief.value = clarify.briefDraft || '';
    brief.placeholder = 'Requirements brief (Markdown). Edit before confirming…';
    const confirmBtn = el('button', 'Confirm brief & draft plan', clarify.ready || clarify.limitReached ? 'primary' : '');
    confirmBtn.type = 'button';
    confirmBtn.onclick = async () => {
      if (!brief.value.trim()) return report(new Error('Enter a requirements brief, or skip.'));
      confirmBtn.disabled = true;
      const ok = await mutate('/clarify', { action: 'draft', brief: brief.value });
      if (!ok) confirmBtn.disabled = false;
    };
    const showBrief = clarify.ready || clarify.limitReached;
    const briefBox = el('details', null, 'clarify-brief');
    briefBox.open = showBrief;
    briefBox.append(
      el('summary', clarify.ready
        ? 'The agent has enough information: review and confirm the brief'
        : clarify.limitReached
          ? 'Discussion limit reached: confirm the brief'
          : 'Requirements brief (edit, then confirm early if you like)'),
      brief,
      confirmBtn,
    );
    form.append(buttons, briefBox);
    buttons.append(skip);
    panel.append(form);
  } else {
    if (['failed', 'cancelled', 'interrupted', 'held', 'waiting'].includes(run.state)) buttons.append(skip);
    panel.append(buttons);
  }
}

function findPausedConsensusItems(run) {
  const c = run.consensus;
  if (!c) return [];
  if (c.stage === 'clarifying' && c.clarify && c.clarify.awaiting === 'agent' && ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(c.clarify.state)) {
    return [{ slotId: '', label: `Requirements discussion (${names[c.clarify.provider]})`, item: c.clarify }];
  }
  if (c.stage === 'drafting' && c.initialDraft && ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(c.initialDraft.state)) {
    return [{ slotId: '', label: `Initial Plan Draft (${names[c.initialDraft.provider]})`, item: c.initialDraft }];
  }
  const roundObj = c.rounds?.find(r => r.round === c.currentRound);
  if (c.stage === 'revising' && roundObj?.revision && ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(roundObj.revision.state)) {
    return [{ slotId: '', label: `Round ${roundObj.round} Revision (${names[roundObj.revision.provider]})`, item: roundObj.revision }];
  }
  if (c.stage === 'reviewing' && roundObj) {
    return roundObj.reviews
      .filter(r => ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(r.state))
      .map(r => ({ slotId: r.slotId, label: `Round ${roundObj.round} · ${r.label}`, item: r }));
  }
  return [];
}

function renderRun(run) {
  const prevId = currentRun?.id;
  const prevState = currentRun?.state;
  currentRun = run;

  if (prevId !== run.id) {
    userPickedTab = false;
    selectedPlanVersion = null;
    diffSelection = { left: 0, right: -1 };
    $('export-modal').hidden = true;
  }

  $('run-title').textContent = run.title;
  const [badgeText, badgeClass] = runBadgeInfo(run);
  $('run-badge').textContent = badgeText;
  $('run-badge').className = 'pill ' + badgeClass;

  if (run.mode === 'consensus' && run.consensus) {
    const c = run.consensus;
    $('detail-eyebrow').textContent = 'Multi-Model Consensus Loop';
    const roundSummary = c.currentRound
      ? `Round ${c.currentRound} of ${c.maxRounds} · ${c.plans.length} plan version(s)`
      : c.stage === 'clarifying'
        ? `Requirements discussion · agent turn ${c.clarify?.agentTurns ?? 0} of ${c.clarify?.maxTurns ?? 5}`
        : 'Drafting initial Plan v1';
    $('run-status').textContent = roundSummary + (run.workspaceDrift ? ' · workspace changed during run' : '');
  } else {
    $('detail-eyebrow').textContent = run.mode === 'review-revise'
      ? 'Review & Revise Pipeline'
      : run.mode === 'review'
        ? 'Single Review'
        : '3-Step Pipeline';
    $('run-status').textContent = (run.retryOf ? 'Retry branch' : '') + (run.workspaceDrift ? ' · workspace changed' : '');
  }

  $('linked-folder').hidden = !run.project;
  if (run.project) {
    const modeLabel = run.project.accessMode === 'live-readonly'
      ? 'Live Read-Only Repo'
      : `${run.project.refs?.length ?? 0} ref file(s)`;
    const gitPart = run.project.git ? ` · git:${run.project.git.branch}@${run.project.git.commit}` : '';
    $('linked-folder').textContent = `${run.project.root} (${modeLabel}${gitPart})`;
  }

  const hasOwnedInterrupted = run.mode === 'consensus'
    ? findPausedConsensusItems(run).some(p => p.item.owned)
    : Boolean(run.steps?.[run.index]?.owned);
  const activeRunning = ['running', 'waiting', 'held', 'queued'].includes(run.state);
  $('stop').hidden = !activeRunning && !hasOwnedInterrupted;
  $('delete-run').hidden = ['running', 'queued'].includes(run.state) || hasOwnedInterrupted;

  // Unsettled max-rounds banner
  $('unsettled-banner').hidden = !(run.mode === 'consensus' && run.state === 'unsettled');
  if (run.mode === 'consensus' && run.state === 'unsettled') {
    const lastRound = run.consensus.rounds.at(-1);
    const holdouts = (lastRound?.reviews ?? []).filter(r => !r.settled).map(r => r.label);
    $('unsettled-title').textContent = `Completed ${run.consensus.maxRounds} rounds — ${holdouts.join(', ') || 'reviewers'} still requested revisions`;
  }

  // Paused / waiting / held / failed action panel
  const showActions = ['waiting', 'held', 'failed', 'cancelled', 'interrupted'].includes(run.state) &&
    !(run.consensus?.stage === 'clarifying' && run.consensus.clarify?.awaiting === 'user' && run.state === 'waiting');
  $('actions').hidden = !showActions;
  if (showActions) {
    if (run.mode === 'consensus') {
      const paused = findPausedConsensusItems(run);
      const target = paused[0];
      $('import-slot-id').value = target?.slotId ?? '';
      $('action-title').textContent = target ? target.label : `Consensus paused (${run.state})`;
      $('step-message').textContent = target?.item?.message || run.consensus.errorMessage || '';
      $('step-message').hidden = !$('step-message').textContent;
      $('approve').hidden = target?.item?.state !== 'held';
      $('resume-step').hidden = !['failed', 'cancelled', 'interrupted'].includes(run.state) || Boolean(target?.item?.lock);
      $('replace-output').hidden = ['cancelled', 'interrupted'].includes(run.state);
    } else {
      const activeStep = run.steps?.[run.index];
      $('import-slot-id').value = '';
      $('action-title').textContent = activeStep ? `${activeStep.role} (${run.state})` : run.state;
      $('step-message').textContent = activeStep?.message || '';
      $('step-message').hidden = !$('step-message').textContent;
      $('approve').hidden = run.state !== 'held';
      $('resume-step').hidden = true;
      $('replace-output').hidden = !['waiting', 'held', 'failed'].includes(run.state);
    }
  }

  renderClarifyPanel(run);

  // Tabs
  const tabsEl = $('detail-tabs');
  const contentEl = $('tab-content');
  const docs = collectComparableDocs(run);

  if (run.mode === 'consensus' && run.consensus) {
    const c = run.consensus;
    const hasPlans = c.plans.length > 0;
    const tabDefs = [
      ...(hasPlans ? [{ id: 'plan', label: c.settledPlan ? `Settled Plan (v${c.settledPlan.version}) ✓` : `Current Plan (v${c.plans.at(-1).version})` }] : []),
      ...(c.brief ? [{ id: 'brief', label: 'Requirements Brief' }] : []),
      { id: 'report', label: 'Findings & Settlement Report' },
      { id: 'timeline', label: `Round Timeline (${c.rounds.length || 0})` },
      ...(docs.length >= 2 ? [{ id: 'diff', label: 'Plan Diff' }] : []),
    ];

    if (!userPickedTab || !tabDefs.some(t => t.id === activeTab)) {
      if (['running', 'queued', 'waiting', 'held', 'failed'].includes(run.state)) {
        activeTab = 'timeline';
      } else if (prevState === 'running' || !activeTab) {
        activeTab = hasPlans ? 'plan' : 'report';
      }
      if (!tabDefs.some(t => t.id === activeTab)) activeTab = tabDefs[0].id;
    }

    tabsEl.replaceChildren(
      ...tabDefs.map(t => {
        const b = el('button', t.label, 'tab-btn');
        b.type = 'button';
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(t.id === activeTab));
        b.onclick = () => {
          activeTab = t.id;
          userPickedTab = true;
          renderRun(currentRun);
        };
        return b;
      }),
    );

    contentEl.replaceChildren();
    if (activeTab === 'plan' && hasPlans) {
      const targetVer = selectedPlanVersion && c.plans.some(p => p.version === selectedPlanVersion)
        ? selectedPlanVersion
        : (c.settledPlan?.version ?? c.plans.at(-1).version);
      const chosenPlan = c.plans.find(p => p.version === targetVer) ?? c.plans.at(-1);

      let verSelect = null;
      if (c.plans.length > 1) {
        verSelect = el('select');
        verSelect.style.width = 'auto';
        verSelect.style.padding = '0.25rem 0.55rem';
        for (const p of c.plans) {
          const opt = el('option', `v${p.version}${c.settledPlan?.version === p.version ? ' (Settled)' : ''} · ${p.source}`);
          opt.value = String(p.version);
          verSelect.append(opt);
        }
        verSelect.value = String(chosenPlan.version);
        verSelect.onchange = () => {
          selectedPlanVersion = Number(verSelect.value);
          renderRun(currentRun);
        };
      }

      contentEl.append(
        buildDocumentViewer({
          key: `${run.id}:plan:${chosenPlan.version}`,
          title: c.settledPlan?.version === chosenPlan.version
            ? `Final Settled Plan (v${chosenPlan.version})`
            : `Plan Draft v${chosenPlan.version}`,
          subtitle: `sha256:${chosenPlan.hash.slice(0, 10)}`,
          text: chosenPlan.text,
          filename: `settled-plan-v${chosenPlan.version}.md`,
          headerExtra: verSelect,
          exportSpec: {
            kind: 'plan-version',
            version: chosenPlan.version,
            defaultFile: 'settled-plan.md',
            heading: `Save Plan v${chosenPlan.version} to project folder`,
          },
        }),
      );
    } else if (activeTab === 'brief' && c.brief) {
      contentEl.append(
        buildDocumentViewer({
          key: `${run.id}:brief`,
          title: 'Confirmed Requirements Brief',
          subtitle: `sha256:${c.brief.hash.slice(0, 10)}`,
          text: c.brief.text,
          filename: 'requirements-brief.md',
        }),
      );
      if (c.clarify?.transcript?.length) contentEl.append(buildClarifyTranscript(c.clarify, 'Clarification transcript'));
    } else if (activeTab === 'report') {
      contentEl.append(
        buildDocumentViewer({
          key: `${run.id}:report`,
          title: 'Consolidated Peer Findings & Settlement Report',
          subtitle: `${c.reviewers.length} peer model(s)`,
          text: c.report || '# Report pending\n\nWaiting for first review round to complete.',
          filename: 'consensus-findings-report.md',
          exportSpec: {
            kind: 'consensus-report',
            defaultFile: 'consensus-findings-report.md',
            heading: 'Save Consensus Findings Report to project folder',
          },
        }),
      );
    } else if (activeTab === 'diff') {
      contentEl.append(buildDiffPanel(run));
    } else {
      contentEl.append(buildConsensusTimeline(run));
    }
  } else {
    const tabDefs = [
      { id: 'steps', label: `Workflow Steps (${run.steps?.length ?? 0})` },
      ...(docs.length >= 2 ? [{ id: 'diff', label: 'Compare Diff' }] : []),
    ];
    if (!tabDefs.some(t => t.id === activeTab)) activeTab = 'steps';
    tabsEl.replaceChildren(
      ...tabDefs.map(t => {
        const b = el('button', t.label, 'tab-btn');
        b.type = 'button';
        b.setAttribute('aria-selected', String(t.id === activeTab));
        b.onclick = () => {
          activeTab = t.id;
          userPickedTab = true;
          renderRun(currentRun);
        };
        return b;
      }),
    );
    contentEl.replaceChildren(activeTab === 'diff' ? buildDiffPanel(run) : buildClassicStepsView(run));
  }
}

async function refresh() {
  const id = currentId;
  const next = ++generation;
  const [history, run] = await Promise.all([api('/runs'), id ? api('/runs/' + id) : null]);
  if (next !== generation || currentId !== id) return;

  $('history').replaceChildren(
    ...history.map(entry => {
      const btn = el('button', null, 'history-item');
      btn.type = 'button';
      btn.setAttribute('aria-current', String(entry.id === id));
      btn.append(el('span', entry.title, 'history-title'));
      const meta = el('span', null, 'history-meta');
      const stateLabel = entry.mode === 'consensus'
        ? (entry.consensus?.outcome === 'settled'
            ? `SETTLED · R${entry.consensus.round}`
            : `Consensus · ${entry.state}`)
        : entry.state;
      meta.textContent = stateLabel;
      btn.append(meta);
      btn.onclick = () => show(entry.id);
      return btn;
    }),
  );

  if (run) renderRun(run);
}

function show(id) {
  if (currentId !== id) {
    $('import-text').value = '';
    $('file').value = '';
  }
  currentId = id;
  if (!id) currentRun = null;
  $('composer').hidden = Boolean(id);
  $('detail').hidden = !id;
  notice();
  void refresh().catch(report);
}

async function mutate(action, payload = {}, switchToReturnedRun = false) {
  notice();
  try {
    const result = await api(`/runs/${currentId}${action}`, payload);
    if (switchToReturnedRun && result?.id) show(result.id);
    else await refresh();
    return true;
  } catch (error) {
    report(error);
    return false;
  }
}

// Event Listeners
$('brand-home').onclick = event => {
  event.preventDefault();
  show(null);
};
$('new-run').onclick = () => show(null);
$('refresh-providers').onclick = async () => {
  try {
    capabilities = await api('/providers');
    renderProviders();
    applyComposerMode();
  } catch (error) {
    report(error);
  }
};

$('stop').onclick = () => void mutate('/stop');
$('approve').onclick = () => void mutate('/approve', { slotId: $('import-slot-id').value || undefined });
$('resume-step').onclick = () => void mutate('/resume', { slotId: $('import-slot-id').value || undefined });
$('add-round-btn').onclick = () => void mutate('/resume', { extraRounds: 1 });
$('finalize-btn').onclick = () => void mutate('/finalize');
$('delete-run').onclick = async () => {
  if (!currentId || !confirm('Delete this run from local history?')) return;
  const deletingId = currentId;
  try {
    await api(`/runs/${deletingId}/delete`, {});
    show(null);
  } catch (error) {
    report(error);
  }
};

$('file').onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  if (file.size > 1024 * 1024) return notice('Choose a Markdown file up to 1 MiB.');
  $('import-text').value = await file.text();
};

$('import-form').onsubmit = async event => {
  event.preventDefault();
  const ok = await mutate('/import', {
    text: $('import-text').value,
    slotId: $('import-slot-id').value || undefined,
  });
  if (ok) {
    $('import-text').value = '';
    $('file').value = '';
  }
};

$('export-cancel').onclick = () => { $('export-modal').hidden = true; };
$('export-form').onsubmit = async event => {
  event.preventDefault();
  if (!exportContext || !currentId) return;
  const payload = {
    ...exportContext,
    root: $('export-root').value.trim(),
    file: $('export-file').value.trim(),
    overwrite: false,
  };
  try {
    let saved;
    try {
      saved = await api(`/runs/${currentId}/export`, payload);
    } catch (err) {
      if (err.status === 409 && err.payload?.exists) {
        if (!confirm(`${err.message} Overwrite it?`)) return;
        saved = await api(`/runs/${currentId}/export`, { ...payload, overwrite: true });
      } else {
        throw err;
      }
    }
    $('export-feedback').textContent = `Saved to ${saved.path} (${saved.bytes} bytes) ✓`;
    $('export-feedback').hidden = false;
  } catch (err) {
    $('export-feedback').textContent = err.message;
    $('export-feedback').hidden = false;
  }
};

function clearInspectedFolder() {
  folderRequest += 1;
  localFolder = undefined;
  localFolderMeta = undefined;
  $('folder-meta').hidden = true;
  $('workspace-access-box').hidden = true;
  $('folder-files').hidden = true;
  $('clear-folder').hidden = true;
  $('reference-files').replaceChildren();
  applyComposerMode();
}

$('folder-path').oninput = clearInspectedFolder;
$('clear-folder').onclick = () => {
  $('folder-path').value = '';
  clearInspectedFolder();
};

$('browse-folder').onclick = async () => {
  const pathVal = $('folder-path').value.trim();
  if (!pathVal) return notice('Enter an absolute local folder path first.');
  const reqId = ++folderRequest;
  notice();
  try {
    const result = await api('/local-files', { root: pathVal });
    if (reqId !== folderRequest) return;
    localFolder = result.root;
    localFolderMeta = result;
    $('folder-path').value = result.root;
    $('clear-folder').hidden = false;

    $('folder-meta').hidden = false;
    $('folder-status').textContent = `${result.files.length} project files indexed${result.truncated ? ' (listing capped)' : ''}`;
    if (result.git) {
      $('folder-git').hidden = false;
      $('folder-git').textContent = `git:${result.git.branch}@${result.git.commit} · ${result.git.clean ? 'clean' : `${result.git.dirtyCount} uncommitted`}`;
    } else {
      $('folder-git').hidden = true;
    }

    const warnings = result.customizations?.warnings ?? [];
    $('folder-warnings').hidden = warnings.length === 0;
    $('folder-warnings').textContent = warnings.join(' ');
    $('trust-hooks-wrap').hidden = !result.customizations?.agyWorkspaceHooks;
    $('trust-workspace-hooks').checked = false;

    $('workspace-access-box').hidden = false;
    $('folder-files').hidden = result.files.length === 0;

    const refs = result.files.map(file => {
      const lbl = el('label');
      lbl.dataset.path = file.toLowerCase();
      const cb = el('input');
      cb.type = 'checkbox';
      cb.value = file;
      cb.onchange = updateRefsSummary;
      lbl.append(cb, el('span', file));
      return lbl;
    });
    $('reference-files').replaceChildren(...refs);
    updateRefsSummary();

    const placeholder = el('option', 'Choose a Markdown file…');
    placeholder.value = '';
    const mdOptions = result.files
      .filter(f => /\.(?:md|markdown|txt)$/i.test(f))
      .map(f => {
        const o = el('option', f);
        o.value = f;
        return o;
      });
    $('local-source').replaceChildren(placeholder, ...mdOptions);
    applyComposerMode();
  } catch (error) {
    if (reqId === folderRequest) report(error);
  }
};

$('filter-files').oninput = () => {
  const q = $('filter-files').value.trim().toLowerCase();
  for (const lbl of $('reference-files').querySelectorAll('label')) {
    const checked = lbl.querySelector('input')?.checked;
    lbl.hidden = Boolean(q && !checked && !lbl.dataset.path.includes(q));
  }
};

$('local-source').onchange = applyComposerMode;
$('unlink-source').onclick = () => {
  $('local-source').value = '';
  document.querySelector('input[name="document-source"][value="paste"]').checked = true;
  applyComposerMode();
};
$('context').oninput = updateContextSummary;
$('instructions').oninput = updateContextSummary;

for (const input of document.querySelectorAll(
  'input[name="workflow-strategy"], input[name="plan-source"], input[name="document-source"], #revise-after-review',
)) {
  input.onchange = applyComposerMode;
}

$('folder-path').onkeydown = event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    $('browse-folder').click();
  }
};

$('create').onsubmit = async event => {
  event.preventDefault();
  $('start').disabled = true;
  notice();
  try {
    const strategy = selectedStrategy();
    const existing = isExistingSource();
    const useLink = existing && linkSelected();

    const accessMode = document.querySelector('input[name="workspace-access"]:checked')?.value ?? 'live-readonly';
    const project = localFolder
      ? {
          root: localFolder,
          accessMode,
          allowWorkspaceHooks: $('trust-workspace-hooks').checked,
          files: [...$('reference-files').querySelectorAll('input:checked')].map(i => i.value),
        }
      : undefined;

    if (useLink && !project) throw new Error('Enter a folder path and click Inspect folder first.');
    const localSource = useLink ? $('local-source').value : undefined;
    if (useLink && !localSource) throw new Error('Choose a Markdown file from the inspected folder.');

    let payload;
    if (strategy === 'consensus') {
      const authorProv = $('consensus-author-provider').value;
      if (!authorProv) throw new Error('Select a Lead Author provider.');
      const authorChoice = authorPicker ? authorPicker.getValue() : {};
      const checkedBoxes = [...$('reviewer-slots').querySelectorAll('input[type="checkbox"]:checked')];
      if (!checkedBoxes.length) throw new Error('Select at least one Peer Reviewer model.');
      const reviewers = checkedBoxes.map(cb => {
        const provider = cb.dataset.provider;
        const choice = reviewerPickers.get(provider)?.getValue() ?? {};
        return { provider, ...choice };
      });
      payload = {
        mode: 'consensus',
        project,
        localSource,
        source: existing && !localSource ? $('source').value : undefined,
        prompt: existing ? $('instructions').value : $('request').value,
        context: $('context').value,
        author: { provider: authorProv, ...authorChoice },
        reviewers,
        maxRounds: Number($('max-rounds').value) || 3,
        ...(!existing && $('clarify-first').checked ? { clarify: true } : {}),
      };
    } else {
      const classicStep = idx => {
        const provider = $('provider-' + idx).value;
        if (!provider) throw new Error('Select a ready provider for each step.');
        const choice = classicPickers[idx]?.getValue() ?? {};
        return { provider, ...choice };
      };
      const mode = selectedClassicMode();
      payload = existing
        ? {
            mode,
            project,
            localSource,
            source: localSource ? undefined : $('source').value,
            prompt: $('instructions').value,
            context: $('context').value,
            steps: mode === 'review-revise' ? [classicStep(1), classicStep(2)] : [classicStep(1)],
          }
        : {
            mode: 'workflow',
            project,
            prompt: $('request').value,
            context: $('context').value,
            steps: classicRoles.map((_, i) => classicStep(i)),
          };
    }

    const run = await api('/runs', payload);
    show(run.id);
  } catch (error) {
    report(error);
  } finally {
    $('start').disabled = false;
  }
};

// Live elapsed-time ticker
setInterval(() => {
  for (const node of document.querySelectorAll('[data-elapsed-since]')) {
    const started = Date.parse(node.dataset.elapsedSince);
    if (!Number.isNaN(started)) {
      node.textContent = formatDuration(Math.max(0, Date.now() - started));
    }
  }
}, 1000);

async function init() {
  const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket');
  if (ticket) {
    history.replaceState(null, '', '/');
    ({ csrf } = await api('/login', { ticket }));
  } else {
    ({ csrf } = await api('/session'));
  }
  capabilities = await api('/providers');
  renderProviders();
  applyComposerMode();
  await refresh();
  $('start').disabled = false;

  const stream = new EventSource('/api/events');
  stream.onopen = () => { $('connection').textContent = 'Connected · 127.0.0.1'; };
  stream.onerror = () => { $('connection').textContent = 'Reconnecting…'; };
  stream.onmessage = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refresh().catch(report), 140);
  };
  stream.addEventListener('stream', event => {
    try {
      const data = JSON.parse(event.data);
      if (!currentRun || data.id !== currentRun.id) return;
      currentRun.live = currentRun.live || {};
      currentRun.live[data.target] = data.stream;
      const actEl = document.querySelector(`[data-stream-activity="${data.target}"]`);
      if (actEl && data.stream.activity) actEl.textContent = data.stream.activity;
      const txtEl = document.querySelector(`[data-stream-text="${data.target}"]`);
      if (txtEl && data.stream.liveText) {
        const nearBottom = txtEl.scrollHeight - txtEl.scrollTop - txtEl.clientHeight < 48;
        txtEl.textContent = data.stream.liveText;
        if (nearBottom) txtEl.scrollTop = txtEl.scrollHeight;
      }
    } catch {}
  });
}

void init().catch(report);
