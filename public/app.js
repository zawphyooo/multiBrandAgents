import { describeEstimate, estimateCalls } from './estimate.js';
import { createFolderRows, folderName, gitText, folderStatusText, projectsPayload } from './folders.js';
import { applyStaticTranslations, getLanguage, i18nText, initLanguage, onLanguageChange, setLanguage, t, tk, tn, tOr } from './i18n.js';
import { computeLineDiff, renderMarkdownSafe } from './markdown-diff.js';
import { buildOverrides, defaultRunSettings, runSettingsErrors, settingsWithRunValues, classLabel, decisionLabel, toolClasses, toolOverrides } from './run-settings.js';
import { confirmUnverified, createSettingsView, prereqMount } from './settings.js';
import { createFlowView } from './flow-view.js';
import { FLOW_NARROW_PX } from './flow-layout.js';
import { callsByKey, decisionSummary, hashText, modelDisplay, planWarnings, totalInput } from './flow-model.js';
import { buildNodeTelemetry, buildOverviewTelemetry } from './flow-telemetry.js';
import { escapeTarget } from './flow-viewport.js';
import { collectUnresolved } from './unresolved.js';
import { previewModel, previewSig } from './run-preview.js';
import { buildDiffViewer, buildImplementTimeline, buildStartForm, renderImplementDetails } from './impl-view.js';
import { implementBadge } from './impl-model.js';
import { createGitGraphPanel } from './git-graph-view.js';
import { confirmDialog } from './confirm-dialog.js';
import { readCsrf, storeCsrf } from './session.js';

const $ = id => document.getElementById(id);
const builtinNames = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const builtinOrder = ['claude', 'codex', 'agy'];

// Display name for any provider id: run snapshot first, then live capabilities, then built-in names.
function providerName(id) {
  if (typeof id !== 'string') return undefined;
  if (id === 'manual') return t('provider.manual');
  const cap = capabilities.find(c => c.provider === id);
  const base = currentRun?.providerLabels?.[id] ?? cap?.name ?? builtinNames[id];
  if (!base) return undefined;
  const unverified = cap ? cap.unverified : id.startsWith('custom:');
  return unverified ? `${base} · ${t('provider.unverified')}` : base;
}
const names = new Proxy({}, { get: (_, id) => providerName(id) });
const automatedProviders = () => capabilities.filter(c => c.provider !== 'manual').map(c => c.provider);
let appDefaults = { maxRounds: 3, reviewerCount: 3, clarifyDefault: true, toolRestrictions: true };
// Settings -> Limits (the server enforces these; the form only mirrors them for hints and bounds).
let appLimits = { maxRoundsCeiling: 6, totalRoundsCeiling: 10, maxReviewers: 4, clarifyMaxTurns: 5, maxModelCalls: 0 };
const classicRoles = ['Plan', 'Review', 'Revise'];
const roleKeys = { Plan: tk('role.plan'), Review: tk('role.review'), Revise: tk('role.revise') };
// Role names come from the server in English ('Plan', 'Review', 'Revise'); show them translated.
const roleLabel = role => (roleKeys[role] ? t(roleKeys[role]) : String(role ?? ''));
const stateKeys = {
  pending: tk('state.pending'), queued: tk('state.queued'), running: tk('state.running'), completed: tk('state.completed'),
  failed: tk('state.failed'), cancelled: tk('state.cancelled'), interrupted: tk('state.interrupted'), held: tk('state.held'),
  waiting: tk('state.waiting'), unsettled: tk('state.unsettled'), 'budget-reached': tk('state.budgetReached'),
  settled: tk('state.settled'), ready: tk('state.ready'), 'setup-required': tk('state.setupRequired'),
  'unsupported-version': tk('state.unsupportedVersion'), 'unverified-platform': tk('state.unverifiedPlatform'),
  'awaiting-changes': tk('state.awaitingChanges'), 'awaiting-approval': tk('state.awaitingApproval'),
};
let implEnabled = false;
let knownRuns = [];
const implDrafts = new Map();
// Context for the implement-run builders (public/impl-view.js).
function implCtx() {
  return {
    api, t, tn, stateLabel, drafts: implDrafts, providerName: id => providerName(id),
    copyText, show, notice, report, confirm: async (text, opts) => confirmDialog({ body: text, ...opts }),
    refresh: async () => { await refresh(); },
    openDoc: viewId => flowView?.openDoc(viewId),
    renderMarkdown: text => {
      const node = el('div', null, 'md-view');
      node.innerHTML = renderMarkdownSafe(text ?? '');
      return node;
    },
  };
}
// Run/step/provider state words are translated; unknown values fall back to the raw value.
const stateLabel = state => (stateKeys[state] ? t(stateKeys[state]) : String(state ?? '').replaceAll('-', ' '));

let csrf;
let capabilities = [];
let currentId = null;
let currentRun = null;
let activeTab = null;
let userPickedTab = false;
const lastFocus = new Map(); // run id -> last scrolled-to signature (round + decision)
let lastRoundSeen = { id: null, round: null };
let viewModes = {}; // key -> 'rendered' | 'raw'
let selectedPlanVersion = null;
let diffSelection = { left: 0, right: -1 };
let exportContext = null;
let exportOpener = null;
let generation = 0;
let refreshTimer;
let localFolder;
let localFolderMeta;
let folderRequest = 0;
let appSettings; // last settings payload (prefills Run settings)
let runDefaults; // defaultRunSettings(appSettings)
let folderRows;
// Git graph side panels: one beside the run (List and Flow), one in the new-run form for the inspected folders.
const runGraphPanel = createGitGraphPanel(document.getElementById('git-graph-panel'), { api, t });
const formGraphPanel = createGitGraphPanel(document.getElementById('form-git-graph'), { api, t, inline: true });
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
  // Feedback for a failed action must be seen where the user is working: inside the details panel (the modal sheet on phones).
  if (message && flowActive && flowView?.isPanelOpen()) {
    $('notice').hidden = true;
    flowView.panelFeedback(message, 'error');
  } else if (!message && flowActive) flowView?.panelFeedback('', 'error');
}

function report(error) {
  notice(error?.message || String(error));
}

// Set once; restored when the language changes (see refreshLanguageUi).
let connectionKey = 'conn.connecting';
let connectionStale = false;
function setConnection(key) {
  connectionKey = key;
  i18nText($('connection'), key);
  syncStale();
}

// After a disconnect the page keeps its last view but says so; the marker clears only after a refresh succeeds.
function syncStale() {
  $('connection').classList.toggle('is-stale', connectionStale);
  if (connectionStale && connectionKey === 'conn.connected') i18nText($('connection'), 'conn.stale');
  else i18nText($('connection'), connectionKey);
}
function markStale(on) {
  connectionStale = on;
  syncStale();
}

async function api(path, data, method) {
  const verb = method ?? (data === undefined ? 'GET' : 'POST');
  // Every API call, reads included, carries the CSRF token: the session cookie alone is not enough.
  const response = await fetch('/api' + path, verb === 'GET' ? { headers: { 'X-CSRF-Token': csrf || '' } } : {
    method: verb,
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf || '' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(result.error || t('err.requestFailed', { status: response.status }));
    err.status = response.status;
    err.payload = result;
    // A 401 means the session cookie is not this server start's (MBA restarted, or another service holds the port):
    // drop the stored request token so it is never sent again; signing in with the new link stores a fresh one.
    if (response.status === 401 && path !== '/login') {
      storeCsrf(null);
      csrf = null;
    }
    throw err;
  }
  return result;
}

function isReady(provider) {
  if (provider === 'manual') return true;
  return capabilities.find(c => c.provider === provider)?.status === 'ready';
}

function firstReadyAutomated(preferList = builtinOrder) {
  return preferList.find(isReady) || automatedProviders().find(isReady) || 'manual';
}

function providerOptionLabel(cap, { paren = false } = {}) {
  const tags = [];
  if (cap.unverified) tags.push(t('provider.unverified'));
  if (cap.perToken) tags.push(t('provider.perToken'));
  if (cap.kind !== 'manual' && cap.confirmed === false) tags.push(t('provider.needsConfirmation'));
  const ready = cap.provider === 'manual' || cap.status === 'ready';
  const name = cap.provider === 'manual' ? t('provider.manual') : (cap.name ?? providerName(cap.provider) ?? cap.provider);
  const unavailable = ready ? '' : paren ? ` (${t('provider.unavailable')})` : ` · ${t('provider.unavailable')}`;
  return name + (tags.length ? ` · ${tags.join(' · ')}` : '') + unavailable;
}

// Re-label an existing provider <select> in place (keeps the chosen value).
function relabelProviderSelect(select) {
  for (const option of select.options) {
    const cap = capabilities.find(c => c.provider === option.value);
    if (cap) option.textContent = providerOptionLabel(cap);
  }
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
  for (const cap of capabilities) {
    const value = cap.provider;
    if (value === 'manual' && !allowManual) continue;
    const enabled = isReady(value);
    const opt = el('option', providerOptionLabel(cap));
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
  const effortSelect = el('select', null, 'effort-select');
  const customInput = el('input', null, 'model-custom-input');
  customInput.type = 'text';
  const labelStatic = () => {
    modelSelect.setAttribute('aria-label', t('picker.model'));
    effortSelect.setAttribute('aria-label', t('picker.reasoningEffort'));
    customInput.placeholder = t('picker.customPlaceholder');
  };
  labelStatic();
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

    // agy model slugs already include effort (-low/-medium/-high/-xhigh); only show effort picker for agy when CLI Default is used.
    // API providers take no effort; custom CLI agents only when their args use {effort}.
    const supportsEffort =
      currentProv === 'claude' ||
      currentProv === 'codex' ||
      (currentProv === 'agy' && chosenId === '') ||
      (cap?.kind === 'custom' && Boolean(cap.usesEffort));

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
    const effortDefault = cap?.settingsDefaultEffort ?? cap?.defaultEffort;
    const defLabel = effortDefault ? t('picker.effortWith', { effort: effortDefault }) : t('picker.effort');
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
    const cap = capabilities.find(c => c.provider === prov);
    root.hidden = cap?.kind === 'custom' && !cap.usesModel && !cap.usesEffort;
    const models = cap?.models ?? [];
    const prevVal = modelSelect.value;
    modelSelect.replaceChildren();

    const shownDefault = cap?.settingsDefaultModel ?? cap?.defaultModel;
    const defText = cap?.kind === 'api'
      ? (cap.defaultModel ? t('picker.defaultWith', { model: cap.defaultModel }) : t('picker.chooseModel'))
      : shownDefault ? t('picker.cliDefaultWith', { model: shownDefault }) : t('picker.cliDefault');
    const defOpt = el('option', defText);
    defOpt.value = '';
    modelSelect.append(defOpt);

    const mainList = models.filter(m => m.group !== 'more');
    const moreList = models.filter(m => m.group === 'more');

    if (mainList.length > 0 && moreList.length > 0) {
      const grpMain = el('optgroup');
      grpMain.label = t('picker.latest');
      for (const m of mainList) {
        const opt = el('option', formatModelOptionLabel(m));
        opt.value = m.id;
        grpMain.append(opt);
      }
      const grpMore = el('optgroup');
      grpMore.label = t('picker.additional');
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

    const customOpt = el('option', t('picker.customOption'));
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
    // Language switch: re-label options and aria text, keeping the current selections.
    relabel() {
      labelStatic();
      syncProvider(currentProv);
    },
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

// Sidebar prerequisites panel: fetched when opened; opened once by itself on a first run with no usable agent.
let prereqPanel;
let prereqAutoOpened = false;
function mountPrereq() {
  if (prereqPanel && prereqPanel.lang === getLanguage()) return prereqPanel.load();
  prereqPanel = prereqMount(api, { compact: true });
  prereqPanel.lang = getLanguage();
  $('prereq-body').replaceChildren(prereqPanel);
}
$('prereq-details').addEventListener('toggle', () => { if ($('prereq-details').open) mountPrereq(); });

function renderProviderList() {
  const usable = capabilities.some(c => c.provider !== 'manual' && c.status === 'ready');
  $('providers-none').hidden = usable || !capabilities.length;
  if (!usable && capabilities.length && !prereqAutoOpened) {
    prereqAutoOpened = true;
    $('prereq-details').open = true;
  }
  $('providers').replaceChildren(
    ...capabilities
      .filter(c => c.provider !== 'manual')
      .map(({ provider, name, version, status, versionNote, message, models, unverified, perToken }) => {
        const row = el('div', null, 'provider-row');
        const countNote = models?.length ? t('provider.models', { count: models.length }) : '';
        const tip = [message, versionNote, countNote].filter(Boolean).join(' · ') || status;
        row.title = tip;
        const left = el('strong');
        const dot = el('span', null, 'dot ' + (status === 'ready' ? 'ok' : 'warn'));
        left.append(dot, document.createTextNode(name ?? builtinNames[provider] ?? provider));
        if (unverified) left.append(el('span', t('provider.unverified'), 'pill pill-warn badge-inline'));
        if (perToken) left.append(el('span', '$/token', 'pill pill-amber badge-inline'));
        const right = el('span', status === 'ready' ? (version || t('state.ready')) : stateLabel(status));
        row.append(left, right);
        return row;
      }),
  );
}

function renderProviders() {
  renderProviderList();

  // Author card for Consensus mode
  const authorSlot = $('author-card-slot');
  authorSlot.replaceChildren();
  const authorCard = el('div', null, 'selector');
  const authorLabel = i18nText(el('label'), 'author.label');
  const authorSelect = createProviderSelect(firstReadyAutomated(['claude', 'agy', 'codex']), { allowManual: true });
  authorSelect.id = 'consensus-author-provider';
  authorLabel.htmlFor = authorSelect.id;
  authorPicker = createModelEffortPicker(authorSelect.value);
  authorSelect.addEventListener('change', () => authorPicker.syncProvider(authorSelect.value));
  const authorHelp = i18nText(el('p', null, 'help'), 'author.help');
  authorCard.append(authorLabel, authorSelect, authorPicker.root, authorHelp);
  authorSlot.append(authorCard);

  // Reviewer checkboxes for Consensus mode
  const revContainer = $('reviewer-slots');
  revContainer.replaceChildren();
  reviewerPickers = new Map();
  // Settings default reviewer count: pre-check the first N ready built-in CLIs (others stay opt-in).
  const preChecked = new Set(builtinOrder.filter(isReady).slice(0, Math.min(appDefaults.reviewerCount, appLimits.maxReviewers)));
  const reviewerOrder = [...builtinOrder.filter(id => capabilities.some(c => c.provider === id)),
    ...automatedProviders().filter(id => !builtinOrder.includes(id)), 'manual'];
  for (const prov of reviewerOrder) {
    const ready = isReady(prov);
    const box = el('div', null, 'reviewer-slot');
    const lbl = el('label', null, 'slot-check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.dataset.provider = prov;
    cb.disabled = !ready;
    cb.checked = prov !== 'manual' && ready && preChecked.has(prov);
    const capEntry = capabilities.find(c => c.provider === prov);
    const slotText = el('span', reviewerSlotText(prov));
    slotText.dataset.slotProvider = prov;
    lbl.append(cb, slotText);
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
      const lbl = i18nText(el('label'), roleKeys[role]);
      lbl.htmlFor = select.id;
      const picker = createModelEffortPicker(select.value);
      select.addEventListener('change', () => picker.syncProvider(select.value));
      classicPickers.push(picker);
      card.append(lbl, select, picker.root);
      return card;
    }),
  );
}

function reviewerSlotText(prov) {
  const capEntry = capabilities.find(c => c.provider === prov);
  return capEntry ? providerOptionLabel(capEntry, { paren: true }) : names[prov];
}

// Language switch: re-label provider lists/pickers in place so nothing the user chose is reset.
function relabelProviders() {
  renderProviderList();
  const author = $('consensus-author-provider');
  if (author) relabelProviderSelect(author);
  authorPicker?.relabel();
  for (const node of $('reviewer-slots').querySelectorAll('[data-slot-provider]')) {
    node.textContent = reviewerSlotText(node.dataset.slotProvider);
  }
  for (const picker of reviewerPickers.values()) picker.relabel();
  classicPickers.forEach((picker, index) => {
    const select = $('provider-' + index);
    if (select) relabelProviderSelect(select);
    picker.relabel();
  });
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
  $('context-summary').textContent = fields ? t('ctx.summary.filled', { count: fields }) : t('ctx.summary.optional');
}

function updateRefsSummary() {
  const checked = $('reference-files').querySelectorAll('input:checked').length;
  $('refs-summary').textContent = checked
    ? t('refs.summary.selected', { count: checked })
    : t('refs.summary.optional');
}

function applyComposerMode() {
  const strategy = selectedStrategy();
  const existing = isExistingSource();
  const linked = existing && linkSelected();

  $('consensus-config').hidden = strategy !== 'consensus';
  $('run-settings-consensus').hidden = strategy !== 'consensus';
  $('classic-config').hidden = strategy !== 'classic';

  $('workflow-fields').hidden = existing;
  $('clarify-option').hidden = strategy !== 'consensus';
  const showClarifyTurns = strategy === 'consensus' && !existing && $('clarify-first').checked;
  $('clarify-turns').hidden = $('clarify-turns-label').hidden = !showClarifyTurns;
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
      ? (mode === 'review-revise' ? t('start.reviewRevise') : t('start.singleReview'))
      : t('start.pipeline');
  } else {
    $('start-label').textContent = existing
      ? t('start.consensusExisting')
      : t('start.consensusDraft');
  }
  updateContextSummary();
  updateEstimate();
}

// Blank budget field = the settings default; an explicit 0 = no cap for this run.
function runBudgetValue() {
  const raw = $('model-call-budget').value.trim();
  return raw === '' ? appLimits.maxModelCalls : Math.max(0, Math.floor(Number(raw)) || 0);
}

function currentSelection() {
  const strategy = selectedStrategy();
  const existing = isExistingSource();
  const source = existing && linkSelected() ? 'linked' : 'paste';
  if (strategy === 'consensus') {
    return {
      strategy,
      existing,
      source,
      clarify: !existing && $('clarify-first').checked,
      maxRounds: Number($('max-rounds').value) || 3,
      clarifyTurns: Number($('clarify-turns').value) || appLimits.clarifyMaxTurns,
      budget: runBudgetValue(),
      author: { provider: $('consensus-author-provider')?.value },
      reviewers: [...$('reviewer-slots').querySelectorAll('input[type="checkbox"]:checked')]
        .map(cb => ({ provider: cb.dataset.provider })),
    };
  }
  const mode = selectedClassicMode();
  const indexes = mode === 'workflow' ? [0, 1, 2] : mode === 'review-revise' ? [1, 2] : [1];
  return { strategy, existing, source, mode, steps: indexes.map(i => ({ provider: $('provider-' + i)?.value })) };
}

const previewRoleKeys = {
  clarify: tk('preview.role.clarify'), brief: tk('preview.role.brief'), draft: tk('preview.role.draft'), review: tk('preview.role.review'), revise: tk('preview.role.revise'),
};
let lastPreviewSig = '';

function previewWho(entry) {
  if (entry?.manual) return t('preview.who.manual');
  if (entry?.missing) return t('preview.who.missing');
  return entry?.provider ? (names[entry.provider] ?? entry.provider) : '';
}

// The ordered stages of the run, rebuilt only when the effective selection (or the language) changes.
function renderPreview(selection) {
  const model = previewModel(selection);
  const sig = previewSig(model, getLanguage());
  if (sig === lastPreviewSig) return;
  lastPreviewSig = sig;
  const host = $('run-preview');
  const title = el('h3', t('preview.title'));
  title.id = 'run-preview-title';
  const list = el('ol', null, 'preview-list');
  const step = (tag, role, whoEntry, extra) => {
    const item = el(tag, null, 'preview-step');
    item.append(el('span', role, 'preview-role'));
    if (whoEntry) item.append(el('span', previewWho(whoEntry), whoEntry.missing ? 'preview-who preview-missing' : 'preview-who'));
    if (extra) item.append(el('span', extra, 'preview-who'));
    return item;
  };
  for (const item of model.items) {
    if (item.role === 'loop') {
      const loop = el('li', null, 'preview-loop');
      loop.append(el('span', t('preview.loop', { rounds: item.rounds }), 'preview-loop-label'));
      const parallel = el('ul', null, 'preview-parallel');
      parallel.setAttribute('aria-label', t('preview.parallel'));
      for (const reviewer of item.reviewers) {
        const row = el('li');
        row.append(el('span', t('preview.role.review'), 'preview-role'), el('span', previewWho(reviewer.who), reviewer.who.missing ? 'preview-who preview-missing' : 'preview-who'));
        parallel.append(row);
      }
      loop.append(parallel, step('p', t('preview.role.revise'), item.revise.who));
      list.append(loop);
    } else if (item.role === 'input') {
      list.append(step('li', t(item.source === 'linked' ? 'preview.input.linked' : 'preview.input.paste')));
    } else if (item.role === 'draft' && selection.strategy === 'classic') list.append(step('li', t(roleKeys.Plan), item.who));
    else if (item.role === 'review' && selection.strategy === 'classic') list.append(step('li', t(roleKeys.Review), item.who));
    else if (item.role === 'revise' && selection.strategy === 'classic') list.append(step('li', t(roleKeys.Revise), item.who));
    else list.append(step('li', t(previewRoleKeys[item.role]), item.who));
  }
  host.replaceChildren(title, list);
}

// One snapshot per update feeds the estimate, the Participants summary and the preview, so they always agree.
function updateEstimate() {
  const selection = currentSelection();
  const estimate = estimateCalls({
    ...selection,
    perToken: id => Boolean(capabilities.find(c => c.provider === id)?.perToken),
  });
  $('call-estimate').textContent = describeEstimate(estimate, id => names[id] ?? id);
  const summaryParts = selection.strategy === 'consensus'
    ? [tn('report.peers', selection.reviewers?.length ?? 0), `≤${selection.maxRounds ?? 3}R`]
    : [t('tab.steps', { count: selection.steps?.length ?? 0 })];
  $('call-summary').textContent = summaryParts.join(' · ');
  renderPreview(selection);
  return estimate;
}

// Text-only parts of the defaults (hints, placeholders, tooltips): safe to repaint when the language changes.
function applyDefaultLabels() {
  $('max-rounds-range').textContent = `(1–${appLimits.maxRoundsCeiling})`;
  $('clarify-turns-range').textContent = `(1–${appLimits.clarifyMaxTurns})`;
  $('model-call-budget').placeholder = appLimits.maxModelCalls
    ? t('rs.budgetPlaceholder.cap', { count: appLimits.maxModelCalls })
    : t('rs.budgetPlaceholder.none');
  $('reviewer-label').textContent = t('consensus.reviewersLabel', { range: `1–${appLimits.maxReviewers}` });
  if (runDefaults) {
    $('run-ref-files-range').textContent = `(1–${runDefaults.referenceFilesMax})`;
    $('run-ref-kib-range').textContent = `(16–${runDefaults.referenceContextKiB})`;
    $('run-live-label').title = runDefaults.liveRepoAllowed ? t('tip.rs.live') : t('rs.liveOff');
  }
}

function applyDefaults() {
  $('max-rounds').max = String(appLimits.maxRoundsCeiling);
  $('max-rounds').value = String(Math.min(appDefaults.maxRounds, appLimits.maxRoundsCeiling));
  $('clarify-turns').max = String(appLimits.clarifyMaxTurns);
  $('clarify-turns').value = String(appLimits.clarifyMaxTurns);
  $('model-call-budget').value = '';
  $('clarify-first').checked = Boolean(appDefaults.clarifyDefault);
  applyRunSettingsDefaults();
  applyDefaultLabels();
}

// ---- Run settings (quick settings) ----
function applyRunSettingsDefaults() {
  if (!appSettings) return;
  runDefaults = defaultRunSettings(appSettings);
  $('run-timeout').value = runDefaults.timeoutMinutes === '' ? '' : String(runDefaults.timeoutMinutes);
  $('run-ref-files').max = String(runDefaults.referenceFilesMax);
  $('run-ref-files').value = String(runDefaults.referenceFilesMax);
  $('run-ref-kib').max = String(runDefaults.referenceContextKiB);
  $('run-ref-kib').value = String(runDefaults.referenceContextKiB);
  $('run-live').checked = runDefaults.liveRepo;
  $('run-live').disabled = !runDefaults.liveRepoAllowed;
  $('run-allow-tools').value = '';
  $('run-ask-tools').checked = appSettings.providers.claude.toolApproval === 'ask';
  $('run-tool-restrictions').checked = appSettings.defaults.toolRestrictions !== false;
  $('run-tool-restrictions-warn').hidden = $('run-tool-restrictions').checked;
  $('max-rounds').value = String(runDefaults.maxRounds);
  $('clarify-turns').value = String(runDefaults.clarifyTurns);
  $('model-call-budget').value = '';
  applyDefaultLabels();
  setRunSettingsStatus();
}

function setRunSettingsStatus(message = '') {
  $('run-settings-status').textContent = message;
  $('run-settings-status').hidden = !message;
}

function readRunSettings() {
  return {
    maxRounds: $('max-rounds').value,
    clarifyTurns: $('clarify-turns').value,
    maxModelCalls: $('model-call-budget').value.trim(),
    timeoutMinutes: $('run-timeout').value.trim(),
    liveRepo: $('run-live').checked,
    referenceFilesMax: $('run-ref-files').value,
    referenceContextKiB: $('run-ref-kib').value,
  };
}

// Run-settings error keys -> the field that holds the value.
const runSettingFields = {
  maxRounds: 'max-rounds', clarifyTurns: 'clarify-turns', maxModelCalls: 'model-call-budget', timeoutMinutes: 'run-timeout',
  referenceFilesMax: 'run-ref-files', referenceContextKiB: 'run-ref-kib',
};

// An error that knows which control it belongs to; the submit handler shows it next to that control.
function fieldError(message, field) {
  const error = new Error(message);
  error.field = field;
  return error;
}

// Throws the first problem so the user sees it before the server round-trip.
function validatedRunSettings() {
  const values = readRunSettings();
  const isConsensus = selectedStrategy() === 'consensus';
  const errors = runSettingsErrors(values, appSettings);
  if (!isConsensus) {
    delete errors.maxRounds;
    delete errors.clarifyTurns;
    delete errors.maxModelCalls;
  }
  const [firstKey, first] = Object.entries(errors)[0] ?? [];
  if (first) throw fieldError(first, runSettingFields[firstKey]);
  const base = buildOverrides(values, runDefaults);
  let tools;
  try {
    tools = toolOverrides({ allowText: $('run-allow-tools').value, askTools: $('run-ask-tools').checked, toolRestrictions: $('run-tool-restrictions').checked }, appSettings);
  } catch (error) {
    throw fieldError(error.message, 'run-allow-tools');
  }
  return base || tools ? { ...base, ...tools } : undefined;
}

$('run-reset').onclick = () => {
  applyRunSettingsDefaults();
  updateEstimate();
  setRunSettingsStatus(t('rs.status.reset'));
};

$('run-save-default').onclick = async () => {
  const button = $('run-save-default');
  button.disabled = true;
  try {
    const values = readRunSettings();
    const errors = runSettingsErrors(values, appSettings);
    const first = Object.values(errors)[0];
    if (first) throw new Error(first);
    if (!runDefaults.liveRepoAllowed) delete values.liveRepo;
    const fresh = (await api('/settings')).settings;
    const saved = await api('/settings', settingsWithRunValues(fresh, values), 'PUT');
    appSettings = saved.settings;
    appDefaults = saved.settings.defaults;
    appLimits = saved.settings.limits ?? appLimits;
    implEnabled = Boolean(saved.settings.implementation?.enabled);
    runDefaults = defaultRunSettings(appSettings);
    setRunSettingsStatus(t('rs.status.saved'));
  } catch (error) {
    setRunSettingsStatus(t('rs.status.notSaved', { message: error.message }));
  } finally {
    button.disabled = false;
  }
};
for (const id of ['run-timeout', 'run-ref-files', 'run-ref-kib', 'run-live', 'run-allow-tools', 'run-ask-tools', 'run-tool-restrictions']) $(id).onchange = () => setRunSettingsStatus();
$('run-tool-restrictions').addEventListener('change', () => { $('run-tool-restrictions-warn').hidden = $('run-tool-restrictions').checked; });

async function refreshCapabilities({ preserveForm = false } = {}) {
  const [providersList, settings] = await Promise.all([api('/providers'), api('/settings')]);
  capabilities = providersList;
  appSettings = settings.settings;
  appDefaults = settings.settings.defaults;
  appLimits = settings.settings.limits ?? appLimits;
  implEnabled = Boolean(settings.settings.implementation?.enabled);
  if (preserveForm) return;
  renderProviders();
  applyDefaults();
  applyComposerMode();
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || ms < 0) return '';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

function formatTelemetry(telemetry, provider) {
  if (!telemetry) return '';
  const parts = [];
  if (telemetry.model) parts.push(telemetry.model);
  if (typeof telemetry.durationMs === 'number') parts.push(formatDuration(telemetry.durationMs));
  if (telemetry.usage) {
    const u = telemetry.usage;
    const { input, cached } = totalInput(provider, telemetry);
    const fmt = n => (n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n ?? 0));
    let tok = t('telemetry.tokens', { in: fmt(input ?? 0), out: fmt(u.outputTokens) });
    const sub = [];
    if (u.thinkingTokens) sub.push(t('telemetry.thinking', { count: fmt(u.thinkingTokens) }));
    if (cached) sub.push(t('telemetry.cached', { count: fmt(cached) }));
    if (sub.length) tok += ` (${sub.join(', ')})`;
    parts.push(tok);
    if (typeof u.estimatedCostUsd === 'number' && u.estimatedCostUsd > 0) {
      parts.push(t('telemetry.cost', { cost: u.estimatedCostUsd.toFixed(4) }));
    }
  }
  return parts.join(' · ');
}

function runBadgeInfo(run) {
  if (run.mode === 'implement') {
    const [key, cls] = implementBadge(run);
    return [key ? t(key) : stateLabel(run.state).toUpperCase(), cls];
  }
  if (run.mode === 'consensus') {
    const outcome = run.consensus?.outcome ?? run.consensus?.outcome;
    if (run.state === 'completed' && outcome === 'settled') return [t('flow.badge.settled'), 'pill-lime'];
    if (run.state === 'completed') return [t('badge.finalized'), 'pill-lime'];
    if (run.state === 'unsettled') return [t('badge.unsettled'), 'pill-amber'];
    if (run.state === 'budget-reached') return [t('badge.budget'), 'pill-amber'];
    if (run.state === 'running' || run.state === 'queued') return [t('badge.running'), 'pill-live'];
    if (['waiting', 'held'].includes(run.state)) return [stateLabel(run.state).toUpperCase(), 'pill-amber'];
    return [stateLabel(run.state).toUpperCase(), 'pill-warn'];
  }
  if (run.state === 'completed') return [t('badge.completed'), 'pill-lime'];
  if (run.state === 'running' || run.state === 'queued') return [t('badge.running'), 'pill-live'];
  if (['waiting', 'held'].includes(run.state)) return [stateLabel(run.state).toUpperCase(), 'pill-amber'];
  return [stateLabel(run.state).toUpperCase(), 'pill-warn'];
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
    button.textContent = t('common.copied');
    setTimeout(() => { button.textContent = prev; }, 1400);
  } catch {
    notice(t('err.clipboard'));
  }
}

// Everything that is running right now in a run, with a human label, for the working bar.
function runningItems(run) {
  const items = [];
  const label = item => {
    const base = names[item?.provider] ?? item?.label ?? item?.provider ?? t('work.agent');
    return item?.model ? `${base} (${item.model})` : base;
  };
  if (run.mode === 'implement' && run.implement) {
    const impl = run.implement;
    if (run.state === 'running' && impl.stage === 'preparing') items.push({ key: 'prepare', who: t('impl.work.app'), what: t('impl.work.prepare'), startedAt: null });
    for (const round of impl.rounds ?? []) {
      for (const pass of round.passes ?? []) if (pass.state === 'running') items.push({ key: pass.id, who: label(pass), what: t('impl.work.implement', { round: round.round }), startedAt: pass.startedAt });
      for (const gate of round.gates ?? []) if (gate.state === 'running') items.push({ key: `round-${round.round}-gate`, who: t('impl.work.app'), what: t('impl.work.checks', { round: round.round }), startedAt: gate.startedAt });
      for (const batch of round.batches ?? []) for (const review of batch.reviews ?? []) {
        if (review.state === 'running') items.push({ key: `${batch.id}-${review.slotId}`, who: review.label ?? label(review), what: t('impl.work.review', { round: round.round }), startedAt: review.startedAt });
      }
    }
    return items;
  }
  if (run.mode === 'consensus' && run.consensus) {
    const c = run.consensus;
    if (c.clarify?.state === 'running') {
      items.push({ key: 'clarify', who: label(c.clarify), what: t('work.clarify', { turn: (c.clarify.agentTurns ?? 0) + 1 }), startedAt: c.clarify.startedAt });
    }
    if (c.initialDraft?.state === 'running') {
      items.push({ key: 'draft', who: label(c.initialDraft), what: t('work.draft'), startedAt: c.initialDraft.startedAt });
    }
    for (const round of c.rounds ?? []) {
      for (const review of round.reviews ?? []) {
        if (review.state === 'running') {
          items.push({ key: `round-${round.round}-${review.slotId}`, who: review.label ?? label(review), what: t('work.review', { version: round.planVersion, round: round.round }), startedAt: review.startedAt });
        }
      }
      if (round.revision?.state === 'running') {
        items.push({ key: `round-${round.round}-revise`, who: label(round.revision), what: t('work.revise', { round: round.round }), startedAt: round.revision.startedAt });
      }
    }
  } else {
    (run.steps ?? []).forEach((step, index) => {
      if (step.state === 'running') items.push({ key: `step-${index}`, who: label(step), what: t('work.step', { role: step.role ? roleLabel(step.role) : t('work.stepDefault'), n: index + 1 }), startedAt: step.startedAt });
    });
  }
  return items;
}

function clearWorkingBar() {
  const bar = $('working-bar');
  bar.hidden = true;
  bar.replaceChildren();
  bar.dataset.key = '';
}

function renderWorkingBar(run) {
  const bar = $('working-bar');
  const items = runningItems(run);
  const queued = run.state === 'queued';
  if (!items.length && !queued) {
    bar.hidden = true;
    bar.replaceChildren();
    bar.dataset.key = '';
    return;
  }
  const key = items.map(i => i.key + i.startedAt).join('|') + (queued ? '|queued' : '') + '|' + getLanguage();
  bar.hidden = false;
  if (bar.dataset.key === key) return; // keep live text nodes; stream events update them in place
  bar.dataset.key = key;
  bar.replaceChildren();
  if (!items.length) {
    const row = el('div', null, 'working-row');
    row.append(el('span', null, 'spinner'), el('strong', t('work.preparing')));
    bar.append(row);
    return;
  }
  for (const item of items) {
    const row = el('div', null, 'working-row');
    const head = el('div', null, 'working-head');
    const timer = el('span', '', 'working-timer');
    if (item.startedAt) timer.dataset.elapsedSince = item.startedAt;
    // Compact summary only: the streamed text appears once, in the step's own live box below.
    const jump = el('button', t('work.jump'), 'link-btn working-jump');
    jump.type = 'button';
    jump.onclick = () => {
      const liveTab = currentRun?.mode === 'implement' ? 'impl' : currentRun?.mode === 'consensus' ? 'timeline' : 'steps';
      if (activeTab !== liveTab) {
        activeTab = liveTab;
        userPickedTab = true;
        renderRun(currentRun);
      }
      const target = document.querySelector(`[data-stream-text="${CSS.escape(item.key)}"]`);
      if (!target) return;
      target.closest('details')?.setAttribute('open', '');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    head.append(el('span', null, 'spinner'), el('strong', item.who), el('span', item.what, 'working-what'), timer, jump);
    row.append(head);
    bar.append(row);
  }
}

function updateBusyIndicator(list) {
  const busy = (list ?? []).filter(r => ['running', 'queued'].includes(r.state));
  $('busy-indicator').hidden = busy.length === 0;
  if (busy.length) $('busy-text').textContent = tn('busy.runs', busy.length);
}

// Highlights the open objections that kept a consensus run from settling (shown when the run is
// unsettled, or when the user accepted a plan that still had open objections).
function unresolvedData(run) {
  const relevant = run.mode === 'consensus' &&
    (run.state === 'unsettled' || run.consensus?.outcome === 'accepted-by-user');
  return relevant ? collectUnresolved(run) : { reviewers: [] };
}

// The List view's panel above the tabs: caches on dataset.key so open/closed state survives live refreshes.
function renderUnresolved(run) {
  const panel = $('unresolved-panel');
  const data = unresolvedData(run);
  if (!data.reviewers.length) {
    panel.hidden = true;
    panel.replaceChildren();
    delete panel.dataset.key;
    return;
  }
  const key = `${run.id}:${data.round}:${data.total}:${getLanguage()}`;
  if (panel.dataset.key === key && !panel.hidden) return; // keep open/closed state across live refreshes
  panel.dataset.key = key;
  panel.replaceChildren();
  panel.hidden = false;
  renderUnresolvedInto(panel, run, data);
}

// Fills `container` with the open objections (used by the List panel and by the Flow outcome panel).
function renderUnresolvedInto(container, run, data = unresolvedData(run)) {
  if (!data.reviewers.length) return false;
  const panel = container;
  const head = el('div', null, 'unresolved-head');
  const accepted = run.consensus.outcome === 'accepted-by-user';
  head.append(
    el('h2', accepted ? t('unresolved.acceptedTitle') : t('unresolved.title')),
    el('p', t('unresolved.summary', {
      points: tn('unresolved.point', data.total),
      reviewers: tn('unresolved.reviewer', data.reviewers.length),
      round: data.round,
      version: data.planVersion,
    }), 'help'),
  );
  panel.append(head);

  for (const reviewer of data.reviewers) {
    const card = el('article', null, 'unresolved-reviewer');
    const title = el('div', null, 'unresolved-reviewer-head');
    title.append(el('strong', reviewer.label), el('span', t('verdict.needsRevision'), 'pill pill-warn verdict-pill'));
    let burmese;
    if (reviewer.reviewText) {
      // Items are excerpts of the reviewer's review; translating the whole review shows the matching Burmese text.
      burmese = el('div', null, 'unresolved-burmese');
      burmese.hidden = true;
      const paint = (host, value) => {
        const md = el('div', null, 'md-view');
        md.innerHTML = renderMarkdownSafe(value);
        host.append(md);
      };
      const ui = createTranslateUi({
        key: `${run.id}:r${data.round}:${reviewer.slotId}:my`,
        kind: 'review',
        text: reviewer.reviewText,
        onChange: () => showBurmese(),
      });
      const showBurmese = () => {
        ui.fill(burmese, paint, true);
        burmese.hidden = !burmese.childNodes.length;
      };
      title.append(ui.toggle);
      showBurmese();
    }
    card.append(title);
    if (reviewer.summary) card.append(el('p', reviewer.summary, 'help'));
    if (!reviewer.items.length) {
      card.append(el('p', t('unresolved.noItems'), 'help'));
    }
    for (const item of reviewer.items) {
      const row = el('div', null, `unresolved-item sev-${item.severity || 'none'}`);
      const tags = el('div', null, 'unresolved-tags');
      tags.append(el('span', item.kind === 'finding' ? t('unresolved.finding') : t('unresolved.disagreement'), 'pill'));
      if (item.severity) tags.append(el('span', tOr(`sev.${item.severity}`, item.severity).toUpperCase(), `pill sev-pill sev-${item.severity}`));
      row.append(tags);
      const body = el('div', null, 'md-view unresolved-text');
      body.innerHTML = renderMarkdownSafe(item.text);
      row.append(body);
      for (const section of item.sections) {
        const ref = el('details', null, 'unresolved-ref');
        ref.append(el('summary', t('unresolved.ref', { version: data.planVersion, title: section.title })));
        const excerpt = el('div', null, 'md-view');
        excerpt.innerHTML = renderMarkdownSafe(section.excerpt || t('unresolved.emptySection'));
        ref.append(excerpt);
        row.append(ref);
      }
      card.append(row);
    }
    if (burmese) card.append(burmese);
    panel.append(card);
  }
  return true;
}

function openExportBar({ kind, version, index, defaultFile, heading }) {
  exportContext = { kind, version, index };
  exportOpener = document.activeElement;
  // In Flow mode the form lives at the end of the details panel (same node, so ids and handlers move with it).
  if (flowActive && flowView?.isPanelOpen()) flowView.exportHost.append($('export-modal'));
  $('export-heading').textContent = heading || t('export.headingDefault');
  const output = currentRun?.output;
  $('export-root').value = output?.root || currentRun?.project?.root || localFolder || '';
  // The chosen output file name applies to the plan; other artifacts keep their own default name in the same folder.
  const isPlan = /plan/.test(String(kind ?? '')) || (kind === 'step' && !/review/i.test(`${heading ?? ''} ${defaultFile ?? ''}`));
  $('export-file').value = (isPlan && output?.file) || defaultFile || 'settled-plan.md';
  $('export-feedback').hidden = true;
  $('export-modal').hidden = false;
  ($('export-root').value ? $('export-file') : $('export-root')).focus();
}

// ---- On-demand Burmese display (display only: copy, download and save always use the original text) ----
const translationUi = new Map(); // key -> { shown, loading, error, entry }
const translationEntries = new Map(); // source hash -> { text, provider, model }

async function sha256Hex(text) {
  if (!globalThis.crypto?.subtle) throw new Error(t('doc.translateUnavailable'));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// Returns { toggle: element row (button + cost hint), view(): null | translation entry, badge(): element }.
// `onChange` repaints whatever the host shows for this document.
function createTranslateUi({ key, kind, text, onChange }) {
  const state = translationUi.get(key) ?? { shown: false, loading: false, error: '', entry: null };
  translationUi.set(key, state);
  const row = el('span', null, 'translate-ctl');
  const button = el('button', null, 'small-btn');
  button.type = 'button';
  button.title = t('doc.originalOnly');
  const cost = el('span', t('doc.translateCost'), 'state');
  row.append(button, cost);

  const sync = () => {
    button.textContent = state.loading ? t('doc.translating') : state.shown ? t('doc.showOriginal') : t('doc.translate');
    button.disabled = state.loading;
    cost.hidden = state.shown || state.loading || Boolean(state.entry);
  };
  const change = () => { sync(); onChange(); };

  const toggle = async () => {
    if (state.loading) return;
    state.error = '';
    if (state.shown) {
      state.shown = false;
      return change();
    }
    try {
      if (!state.entry) {
        const hash = await sha256Hex(text);
        const known = translationEntries.get(hash);
        if (known) {
          state.entry = known;
        } else {
          const runId = currentRun?.id;
          const info = await api('/translate/preview', { runId, hash, kind });
          if (!info.cached && !(await confirmDialog({ body: t('doc.translateConfirm', { provider: info.providerName || info.provider }) }))) return;
          state.loading = true;
          change();
          const result = await api('/translate', { runId, hash, kind });
          state.entry = { text: result.text, provider: result.provider, model: result.model };
          translationEntries.set(hash, state.entry);
        }
      }
      state.shown = true;
    } catch (error) {
      state.error = t('doc.translateFailed', { message: error.message || String(error) });
    } finally {
      state.loading = false;
      change();
    }
  };
  button.onclick = () => void toggle();
  sync();

  const badge = () => {
    const wrap = el('div', null, 'translation-badge');
    wrap.append(el('span', t('doc.translateBadge', { provider: names[state.entry?.provider] ?? capabilities.find(c => c.provider === state.entry?.provider)?.name ?? state.entry?.provider ?? '' }), 'pill'));
    const back = el('button', t('doc.showOriginal'), 'link-btn');
    back.type = 'button';
    back.onclick = () => void toggle();
    wrap.append(back);
    return wrap;
  };
  // Fills `host` with the translation (badge + paint) or the original, plus a spinner/error line.
  const fill = (host, paint, translatedOnly = false) => {
    host.replaceChildren();
    if (state.loading) {
      const line = el('p', null, 'help translating');
      line.append(el('span', null, 'spinner'), document.createTextNode(' ' + t('doc.translating')));
      host.append(line);
    }
    if (state.error) host.append(el('p', state.error, 'help translate-error'));
    if (state.shown && state.entry) {
      host.append(badge());
      paint(host, state.entry.text);
    } else if (!translatedOnly) {
      paint(host, text);
    }
  };
  return { toggle: row, fill, state };
}

// A Markdown view with its own Burmese toggle (used inside details, review cards and chat turns).
function buildTranslatableMd({ key, kind, text }) {
  const wrap = el('div');
  const body = el('div');
  const paint = (host, value) => {
    const md = el('div', null, 'md-view');
    md.innerHTML = renderMarkdownSafe(value);
    host.append(md);
  };
  const ui = createTranslateUi({ key, kind, text, onChange: () => ui.fill(body, paint) });
  const bar = el('div', null, 'translate-bar');
  bar.append(ui.toggle);
  ui.fill(body, paint);
  wrap.append(bar, body);
  return wrap;
}

function buildDocumentViewer({ key, title, subtitle, text, filename, exportSpec, headerExtra, kind = 'other', translatable = true }) {
  const card = el('section', null, 'doc-card');
  const mode = viewModes[key] ?? 'rendered';

  const toolbar = el('div', null, 'doc-toolbar');
  const left = el('div', null, 'toolbar-group');
  if (title) left.append(el('strong', title));
  if (subtitle) left.append(el('span', subtitle, 'state'));
  if (headerExtra) left.append(headerExtra);

  const right = el('div', null, 'toolbar-group');
  const btnRendered = el('button', t('doc.rendered'), 'seg-btn' + (mode === 'rendered' ? ' active' : ''));
  btnRendered.type = 'button';
  btnRendered.setAttribute('aria-pressed', String(mode === 'rendered'));
  const btnRaw = el('button', t('doc.source'), 'seg-btn' + (mode === 'raw' ? ' active' : ''));
  btnRaw.type = 'button';
  btnRaw.setAttribute('aria-pressed', String(mode === 'raw'));

  const bodyWrap = el('div');
  let currentView = mode;
  const translateUi = translatable ? createTranslateUi({ key: `${key}:my`, kind, text, onChange: () => renderBody(currentView) }) : null;
  const paint = (host, value) => {
    if (currentView === 'raw') {
      host.append(el('pre', value, 'doc'));
    } else {
      const md = el('div', null, 'md-view');
      md.innerHTML = renderMarkdownSafe(value);
      host.append(md);
    }
  };
  const renderBody = currentMode => {
    currentView = currentMode;
    viewModes[key] = currentMode;
    btnRendered.classList.toggle('active', currentMode === 'rendered');
    btnRendered.setAttribute('aria-pressed', String(currentMode === 'rendered'));
    btnRaw.classList.toggle('active', currentMode === 'raw');
    btnRaw.setAttribute('aria-pressed', String(currentMode === 'raw'));
    if (translateUi) translateUi.fill(bodyWrap, paint);
    else {
      bodyWrap.replaceChildren();
      paint(bodyWrap, text);
    }
  };
  btnRendered.onclick = () => renderBody('rendered');
  btnRaw.onclick = () => renderBody('raw');

  const btnCopy = el('button', t('common.copy'), 'small-btn');
  btnCopy.type = 'button';
  btnCopy.title = t('doc.originalOnly');
  btnCopy.onclick = () => void copyText(btnCopy, text);

  const btnDownload = el('button', t('doc.download'), 'small-btn');
  btnDownload.type = 'button';
  btnDownload.title = t('doc.originalOnly');
  btnDownload.onclick = () => downloadFile(text, filename);

  // Reading modes and translation sit together; Copy, Download and Save form their own group beside the document.
  const reading = el('div', null, 'toolbar-group toolbar-reading');
  reading.append(btnRendered, btnRaw);
  if (translateUi) reading.append(translateUi.toggle);
  const files = el('div', null, 'toolbar-group toolbar-files');
  files.append(btnCopy, btnDownload);
  right.append(reading, files);

  if (exportSpec) {
    const btnExport = el('button', t('doc.saveToFolder'), 'small-btn');
    btnExport.type = 'button';
    btnExport.title = t('doc.originalOnly');
    btnExport.onclick = () => openExportBar(exportSpec);
    files.append(btnExport);
  }

  toolbar.append(left, right);
  renderBody(mode);
  card.append(toolbar, bodyWrap);
  return card;
}

function buildLiveStreamBox(streamKey, startedAtIso, liveData) {
  const box = el('div', null, 'live-box');
  const header = el('div', null, 'live-header');
  const act = el('span', liveData?.activity || t('live.starting'));
  act.dataset.streamActivity = streamKey;
  const timer = el('span', '');
  if (startedAtIso) timer.dataset.elapsedSince = startedAtIso;
  header.append(act, timer);

  const pre = el('pre', liveData?.liveText || t('live.waitingTokens'), 'live-stream');
  pre.dataset.streamText = streamKey;
  box.append(header, pre);
  return box;
}

function collectComparableDocs(run) {
  const docs = [];
  if (run.mode === 'consensus' && run.consensus) {
    for (const p of run.consensus.plans ?? []) {
      const tag = run.consensus.settledPlan?.version === p.version
        ? t('diffdoc.final', { version: p.version })
        : p.version === 1
          ? t('diffdoc.initial')
          : t('diffdoc.revised', { version: p.version });
      docs.push({ label: tag, text: p.text });
    }
  } else {
    const srcText = run.source?.text ?? run.source?.snapshotText;
    if (srcText) docs.push({ label: t('diffdoc.source', { name: run.source.name || run.source.file || t('diffdoc.original') }), text: srcText });
    for (const s of run.steps ?? []) {
      if (s.artifact?.text) docs.push({ label: `${roleLabel(s.role)} (${names[s.provider] ?? s.provider})`, text: s.artifact.text });
    }
  }
  return docs;
}

function buildDiffPanel(run) {
  const docs = collectComparableDocs(run);
  const card = el('section', null, 'doc-card');
  if (docs.length < 2) {
    card.append(el('p', t('diff.needTwo'), 'help'));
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
    statsPill.textContent = t('diff.stats', { added: diff.added, removed: diff.removed, unchanged: diff.unchanged });
    statsPill.className = 'pill ' + (diff.added || diff.removed ? 'pill-lime' : '');

    if (diff.added === 0 && diff.removed === 0) {
      tableWrap.replaceChildren(el('p', t('diff.identical'), 'help'));
      return;
    }

    const table = el('table', null, 'diff-table');
    const tbody = el('tbody');
    for (const row of diff.rows) {
      const tr = el('tr');
      if (row.type === 'fold') {
        tr.className = 'diff-fold';
        const td = el('td', `⋯ ${tn('diff.fold', row.count)} ⋯`);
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
  controls.append(el('span', t('diff.compare'), 'state'), selLeft, el('span', '→', 'state'), selRight, statsPill);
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
      el('h2', t('tl.initial', { provider: names[d.provider] ?? d.provider })),
      el('span', stateLabel(d.state), 'pill ' + (d.state === 'completed' ? 'pill-lime' : d.state === 'running' ? 'pill-live' : '')),
    );
    card.append(head);
    if (d.message) card.append(el('p', d.message, 'help'));
    const telem = formatTelemetry(d.telemetry, d.provider);
    if (telem) card.append(el('p', telem, 'telemetry-line'));
    markDecision(card, run, d, 'draft');
    const draftActions = buildItemActions(run, d, { key: 'draft' });
    if (draftActions) card.append(draftActions);
    if (d.state === 'running') {
      card.append(buildLiveStreamBox('draft', d.startedAt, live.draft));
    } else if (d.artifact?.text) {
      const det = el('details');
      det.append(el('summary', t('tl.viewDraft', { hash: d.artifact.hash.slice(0, 8) })));
      det.append(buildTranslatableMd({ key: `${run.id}:draft:my`, kind: 'plan', text: d.artifact.text }));
      card.append(det);
    }
    wrap.append(card);
  } else if (c.plans?.[0]) {
    const p1 = c.plans[0];
    const card = el('article', null, 'round-card');
    const head = el('div', null, 'aside-title');
    head.append(el('h2', t('tl.input', { source: p1.source })), el('span', `sha256:${p1.hash.slice(0, 8)}`, 'pill'));
    card.append(head);
    wrap.append(card);
  }

  // 2. Rounds
  for (const r of c.rounds ?? []) {
    const rCard = el('details', null, 'round-card');
    const active = c.stage !== 'settled' && r.round === c.currentRound;
    const needsYou = (r.reviews ?? []).some(rev => decisionStates.includes(rev.state)) ||
      (r.revision && decisionStates.includes(r.revision.state)) ||
      (run.pendingApprovals ?? []).some(entry => entry.itemKey.startsWith(`round-${r.round}-`));
    keepOpen(rCard, `${run.id}:round:${r.round}`, active || needsYou);
    if (active) rCard.dataset.activeRound = '1';
    const badgeClass = r.state === 'settled' ? 'pill-lime' : r.state === 'running' ? 'pill-live' : r.state === 'unsettled' ? 'pill-amber' : '';
    const sumParts = [t('tl.sum.head', { round: r.round, version: r.planVersion })];
    for (const rev of r.reviews ?? []) {
      sumParts.push(rev.state === 'completed'
        ? (rev.settled ? t('tl.sum.settled', { label: rev.label }) : t('tl.sum.needs', { label: rev.label, count: rev.blockingCount ?? '?' }))
        : t('tl.sum.state', { label: rev.label, state: stateLabel(rev.state) }));
    }
    if (r.revision) {
      sumParts.push(r.revision.state === 'completed'
        ? t('tl.sum.revised', { version: r.revision.targetVersion })
        : t('tl.sum.state', { label: names[r.revision.provider] ?? r.revision.provider, state: stateLabel(r.revision.state) }));
    }
    const rSummary = el('summary', null, 'round-summary');
    rSummary.append(el('span', sumParts.join(' · '), 'round-summary-text'), el('span', stateLabel(r.state), 'pill ' + badgeClass));
    rCard.append(rSummary, el('h2', t('tl.round', { round: r.round, version: r.planVersion }), 'round-heading'));

    const grid = el('div', null, 'round-reviews-grid');
    for (const rev of r.reviews ?? []) {
      const sub = el('div', null, 'review-subcard');
      const top = el('div', null, 'aside-title');
      top.append(el('strong', rev.label));
      if (rev.state === 'completed') {
        top.append(
          el(
            'span',
            rev.settled ? t('flow.badge.settled') : t('flow.badge.needsRevision', { count: rev.blockingCount ?? '?' }),
            'pill verdict-pill ' + (rev.settled ? 'pill-lime' : 'pill-amber'),
          ),
        );
      } else {
        top.append(el('span', stateLabel(rev.state), 'pill ' + (rev.state === 'running' ? 'pill-live' : 'pill-warn')));
      }
      sub.append(top);
      if (rev.summary) sub.append(el('p', rev.summary, 'help'));
      if (rev.message) sub.append(el('p', rev.message, 'help'));
      const telem = formatTelemetry(rev.telemetry, rev.provider);
      if (telem) sub.append(el('p', telem, 'telemetry-line'));

      const streamKey = `round-${r.round}-${rev.slotId}`;
      markDecision(sub, run, rev, streamKey);
      const revActions = buildItemActions(run, rev, { key: streamKey, slotId: rev.slotId });
      if (revActions) sub.append(revActions);
      if (rev.state === 'running') {
        sub.append(buildLiveStreamBox(streamKey, rev.startedAt, live[streamKey]));
      } else if (rev.artifact?.text || rev.candidate) {
        const det = keepOpen(el('details'), `${run.id}:r${r.round}:${rev.slotId}:text`, false);
        det.append(el('summary', rev.candidate ? t('tl.inspectHeld') : t('tl.readReview')));
        const reviewText = rev.artifact?.text ?? rev.candidate;
        det.append(buildTranslatableMd({ key: `${run.id}:r${r.round}:${rev.slotId}:my`, kind: 'review', text: reviewText }));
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
        el('strong', t('tl.consolidate', { version: revStep.targetVersion, provider: names[revStep.provider] ?? revStep.provider })),
        el('span', stateLabel(revStep.state), 'pill ' + (revStep.state === 'completed' ? 'pill-lime' : revStep.state === 'running' ? 'pill-live' : '')),
      );
      revBox.append(top);
      if (revStep.message) revBox.append(el('p', revStep.message, 'help'));
      const telem = formatTelemetry(revStep.telemetry, revStep.provider);
      if (telem) revBox.append(el('p', telem, 'telemetry-line'));

      const streamKey = `round-${r.round}-revise`;
      markDecision(revBox, run, revStep, streamKey);
      const revisionActions = buildItemActions(run, revStep, { key: streamKey });
      if (revisionActions) revBox.append(revisionActions);
      if (revStep.state === 'running') {
        revBox.append(buildLiveStreamBox(streamKey, revStep.startedAt, live[streamKey]));
      } else if (revStep.resolutionNotes) {
        const det = keepOpen(el('details', null), `${run.id}:r${r.round}:notes`, false);
        const noteLines = revStep.resolutionNotes.split('\n');
        const bullets = noteLines.filter(line => /^\s*(?:[-*+]|\d+[.)])\s+/.test(line)).length;
        const noteCount = bullets || revStep.resolutionNotes.split(/\n\s*\n/).filter(part => part.trim()).length;
        det.append(el('summary', tn('tl.resolutionCount', noteCount)));
        det.append(buildTranslatableMd({ key: `${run.id}:r${r.round}:notes:my`, kind: 'notes', text: revStep.resolutionNotes }));
        revBox.append(det);
      }
      rCard.append(revBox);
    }

    wrap.append(rCard);
  }
  // 3. The decision that ends the loop sits right after the last round, not only in the banner at the top.
  const outcomeVariant = run.state === 'unsettled' ? 'unsettled' : run.state === 'budget-reached' ? 'budget' : null;
  if (outcomeVariant) {
    const card = el('article', null, 'round-card outcome-card');
    card.id = 'list-outcome-actions';
    card.append(el('h2', t(outcomeVariant === 'unsettled' ? 'list.outcome.unsettled' : 'list.outcome.budget')));
    buildOutcomeControls(run, { variant: outcomeVariant }, card);
    wrap.append(card);
  }
  return wrap;
}

// Classic runs: "Retry from {role}" is offered on completed steps once nothing is running or locked.
const canRetryFrom = run => !['running', 'queued'].includes(run.state) && !run.steps[run.index]?.lock;

function buildClassicRetryFrom(run, step, index) {
  const retryDet = el('details');
  retryDet.append(el('summary', t('classic.retryFrom', { role: roleLabel(step.role) })));
  const row = el('div', null, 'buttons');
  row.style.marginTop = '0.5rem';
  const sel = createProviderSelect(step.provider);
  sel.style.width = 'auto';
  const btn = el('button', t('classic.startRetry'), 'small-btn');
  btn.type = 'button';
  btn.onclick = () => void mutate('/retry', {
    index,
    provider: sel.value,
    model: sel.value === step.provider ? step.model : undefined,
  }, true);
  row.append(sel, btn);
  retryDet.append(row);
  return retryDet;
}

function buildClassicStepsView(run) {
  const wrap = el('div');
  const live = run.live ?? {};
  const srcText = run.source?.text ?? run.source?.snapshotText;
  if (srcText) {
    wrap.append(
      buildDocumentViewer({
        key: `${run.id}:source`,
        kind: 'source',
        title: t('classic.source', { name: run.source.name || run.source.file || t('classic.input') }),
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
        kind: 'step',
        title: `${roleLabel(step.role)} · ${names[step.provider] ?? step.provider}`,
        subtitle: formatTelemetry(step.telemetry, step.provider) || stateLabel(step.state),
        text: step.artifact.text,
        filename: `${step.role.toLowerCase()}.md`,
        exportSpec: {
          kind: 'step',
          index,
          defaultFile: `${step.role.toLowerCase()}.md`,
          heading: t('classic.saveHeading', { role: roleLabel(step.role) }),
        },
      });
      if (canRetryFrom(run)) card.append(buildClassicRetryFrom(run, step, index));
      wrap.append(card);
    } else {
      const card = el('article', null, 'step-card');
      const top = el('div', null, 'aside-title');
      top.append(
        el('h2', `${roleLabel(step.role)} · ${names[step.provider] ?? step.provider}`),
        el('span', stateLabel(step.state), 'pill ' + (step.state === 'running' ? 'pill-live' : '')),
      );
      card.append(top);
      if (step.message) card.append(el('p', step.message, 'help'));
      const streamKey = `step-${index}`;
      if (index === run.index) {
        markDecision(card, run, step, streamKey);
        const stepActions = buildItemActions(run, step, { key: streamKey, index });
        if (stepActions) card.append(stepActions);
      }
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
  for (const [index, turn] of (clarify.transcript ?? []).entries()) {
    const isUser = turn.role === 'user';
    const msg = el('div', null, 'chat-msg ' + (isUser ? 'user' : 'agent'));
    msg.append(el('span', isUser ? t('clarify.you', { n: ++user }) : t('clarify.agentTurn', { who: names[turn.source] ?? t('role.leadAuthor'), n: ++agent }), 'chat-role'));
    if (isUser) {
      const md = el('div', null, 'md-view');
      md.innerHTML = renderMarkdownSafe(turn.text);
      msg.append(md);
    } else {
      msg.append(buildTranslatableMd({ key: `${currentRun?.id}:clarify:${index}:my`, kind: 'clarify', text: turn.text }));
    }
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
    delete panel.dataset.needsDecision;
    return;
  }
  const sig = [run.id, run.state, clarify.state, clarify.awaiting, clarify.transcript.length, clarify.ready, clarify.limitReached, hashText(clarify.briefDraft), getLanguage(),
    JSON.stringify(run.pendingApprovals ?? []), JSON.stringify(clarify.denials ?? []), JSON.stringify(clarify.approvals ?? [])].join('|');
  if (panel.dataset.sig === sig) return;
  panel.dataset.sig = sig;

  const head = el('div', null, 'aside-title');
  head.append(
    el('h2', t('clarify.title', { turn: clarify.agentTurns, max: clarify.maxTurns })),
    el('span', clarify.ready ? t('state.ready') : stateLabel(clarify.state), 'pill ' + (clarify.ready ? 'pill-lime' : clarify.state === 'running' ? 'pill-live' : '')),
  );
  panel.replaceChildren(head);

  if (clarify.transcript.length) panel.append(buildClarifyTranscript(clarify));

  if (clarify.state === 'running') {
    panel.append(buildLiveStreamBox('clarify', clarify.startedAt, run.live?.clarify));
  } else if (clarify.awaiting === 'agent' && clarify.message) {
    panel.append(el('p', clarify.message, 'help'));
  }
  delete panel.dataset.needsDecision;
  markDecision(panel, run, clarify, 'clarify');
  const clarifyActions = clarify.awaiting === 'agent' ? buildItemActions(run, clarify, { key: 'clarify' }) : null;
  if (clarifyActions) panel.append(clarifyActions);
  scrollClarifyToLatest(panel);
  buildClarifyControls(run, { container: panel });
}

// After a re-render keep the newest content in view: the transcript list scrolls to its last message and the live
// answer (or latest agent turn) comes into view. Does nothing for a container that is detached or hidden; inside the
// Flow drawer it scrolls the drawer, never the page.
function scrollClarifyToLatest(container) {
  requestAnimationFrame(() => {
    if (!container.isConnected || container.closest('[hidden]')) return;
    const turns = container.querySelector('.clarify-turns');
    if (turns) turns.scrollTop = turns.scrollHeight;
    const focus = container.querySelector('.live-box') ?? turns?.lastElementChild;
    if (!focus) return;
    const drawer = container.closest('.flow-panel');
    if (!drawer) {
      focus.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    const over = focus.getBoundingClientRect().bottom - drawer.getBoundingClientRect().bottom;
    if (over > 0) drawer.scrollTop += over + 8;
  });
}

// Drafts the user is typing survive re-renders, language switches and List <-> Flow switches.
const clarifyDrafts = new Map(); // `${runId}:answer` -> text; `${runId}:brief` -> { text, base } (base = hash of the server's briefDraft when editing began)

/**
 * The one owner of the Discuss stage's user controls (answer form, brief editor, Confirm, Skip), used by the List panel and
 * the Flow drawer. Renders no header, transcript, live box, message or item actions (the callers do).
 */
function buildClarifyControls(run, { container }) {
  const c = run.consensus;
  const clarify = c?.clarify;
  if (!clarify) return;
  const waitingForUser = run.state === 'waiting' && clarify.awaiting === 'user' && c.stage === 'clarifying';
  const buttons = el('div', null, 'buttons');
  const skip = el('button', t('clarify.skip'));
  skip.type = 'button';
  skip.onclick = () => {
    clarifyDrafts.delete(`${run.id}:answer`);
    clarifyDrafts.delete(`${run.id}:brief`);
    void mutate('/clarify', { action: 'draft' });
  };

  if (!waitingForUser) {
    if (['failed', 'cancelled', 'interrupted', 'held', 'waiting'].includes(run.state)) buttons.append(skip);
    container.append(buttons);
    return;
  }

  const answerKey = `${run.id}:answer`;
  const briefKey = `${run.id}:brief`;
  const form = el('form', null, 'clarify-form');
  if (!clarify.limitReached && !clarify.ready) {
    const answer = el('textarea');
    answer.rows = 4;
    answer.required = true;
    answer.maxLength = 16000;
    answer.placeholder = t('clarify.answerPlaceholder');
    answer.dataset.inputKey = 'clarify-answer';
    answer.value = clarifyDrafts.get(answerKey) ?? '';
    answer.addEventListener('input', () => clarifyDrafts.set(answerKey, answer.value));
    const send = el('button', t('clarify.send'), 'primary');
    send.type = 'submit';
    buttons.append(send);
    form.append(answer);
    form.onsubmit = async event => {
      event.preventDefault();
      const text = answer.value;
      send.disabled = true;
      // Cleared before the call so the re-render the server's update triggers cannot bring the old text back;
      // put back when the call fails so nothing typed is lost.
      clarifyDrafts.delete(answerKey);
      const ok = await mutate('/clarify', { answer: text });
      if (ok) return;
      clarifyDrafts.set(answerKey, text);
      if (answer.isConnected && !answer.value) answer.value = text;
      send.disabled = false;
    };
  }

  // The brief editor: a draft the user edited stays; a newer server draft is offered, never forced over it.
  const serverBrief = clarify.briefDraft || '';
  const serverBase = hashText(serverBrief);
  const draft = clarifyDrafts.get(briefKey);
  const brief = el('textarea');
  brief.rows = 12;
  brief.value = draft ? draft.text : serverBrief;
  brief.placeholder = t('clarify.briefPlaceholder');
  brief.dataset.inputKey = 'clarify-brief';
  brief.addEventListener('input', () => clarifyDrafts.set(briefKey, { text: brief.value, base: clarifyDrafts.get(briefKey)?.base ?? serverBase }));
  const confirmBtn = el('button', t('clarify.confirm'), clarify.ready || clarify.limitReached ? 'primary' : '');
  confirmBtn.type = 'button';
  confirmBtn.onclick = async () => {
    const text = brief.value;
    if (!text.trim()) return report(new Error(t('err.briefRequired')));
    confirmBtn.disabled = true;
    const ok = await mutate('/clarify', { action: 'draft', brief: text });
    if (ok) clarifyDrafts.delete(briefKey);
    else confirmBtn.disabled = false;
  };
  const showBrief = clarify.ready || clarify.limitReached;
  const briefBox = el('details', null, 'clarify-brief');
  keepOpen(briefBox, `${run.id}:clarify-brief`, showBrief);
  briefBox.append(
    el('summary', clarify.ready
      ? t('clarify.briefReady')
      : clarify.limitReached
        ? t('clarify.briefLimit')
        : t('clarify.briefEdit')),
  );
  if (draft && draft.base !== serverBase) {
    const newer = el('p', t('flow.clarify.newerBrief') + ' ', 'help');
    const useNewer = el('button', t('flow.clarify.useNewer'), 'link-btn');
    useNewer.type = 'button';
    useNewer.onclick = () => {
      brief.value = serverBrief;
      clarifyDrafts.set(briefKey, { text: serverBrief, base: serverBase });
      newer.remove();
    };
    newer.append(useNewer);
    briefBox.append(newer);
  }
  briefBox.append(brief, confirmBtn);
  form.append(buttons, briefBox);
  buttons.append(skip);
  container.append(form);
}


// ---- Decisions inside the item's own card -------------------------------------------------------
const pasteDrafts = new Map(); // `${runId}:${itemKey}` -> { text, open }
const openState = new Map(); // `${runId}:...` -> user's manual open/close choice for <details>
const decisionStates = ['waiting', 'held', 'failed', 'interrupted', 'cancelled'];

// <details> whose open state survives live re-renders: only a deviation from the default is remembered.
function keepOpen(det, key, defaultOpen) {
  const stored = openState.get(key);
  det.open = stored ?? defaultOpen;
  det.dataset.defaultOpen = String(defaultOpen);
  det.addEventListener('toggle', () => {
    if (String(det.open) === det.dataset.defaultOpen) openState.delete(key);
    else openState.set(key, det.open);
  });
  return det;
}

function classBadge(cls) {
  return el('span', classLabel(cls), 'pill ' + (cls === 'write' ? 'pill-warn' : cls === 'network' ? 'pill-amber' : ''));
}

function toolWarnings(classes) {
  const out = [];
  if (classes.includes('write')) out.push(el('p', t('tools.warn.write'), 'help tool-warn'));
  if (classes.includes('network')) out.push(el('p', t('tools.warn.network'), 'help'));
  return out;
}

// Does this run give providers live repo access (so write/exec tools would force a scratch re-run)?
function runUsesLive(run) {
  const projects = run.projects?.length ? run.projects : run.project ? [run.project] : [];
  return run.overrides?.liveRepo !== false && projects.some(project => project.accessMode === 'live-readonly');
}

function buildItemActions(run, item, { key, slotId = '', index } = {}) {
  const box = el('div', null, 'item-actions');
  const classic = index !== undefined;
  const consensus = !classic;
  const isDecision = decisionStates.includes(item.state) && !(item.awaiting === 'user');
  const provider = item.provider;

  // Live approval prompts (Claude "ask me" mode).
  for (const prompt of (run.pendingApprovals ?? []).filter(entry => entry.itemKey === key)) {
    const card = el('div', null, 'approval-card');
    const top = el('div', null, 'aside-title');
    top.append(el('strong', t('approval.title')), classBadge(prompt.class));
    card.append(top, el('p', `${prompt.tool}${prompt.target ? ' · ' + prompt.target : ''}`, 'approval-target'));
    for (const warning of toolWarnings([prompt.class])) card.append(warning);
    card.append(el('p', t('approval.waiting', { who: names[provider] ?? provider }), 'help'));
    const row = el('div', null, 'buttons');
    const decide = decision => async () => {
      try {
        await api(`/approvals/${prompt.id}`, { decision });
      } catch (error) {
        report(error);
      }
      await refresh().catch(report);
    };
    const allow = el('button', t('approval.allow'), 'primary small-btn');
    allow.type = 'button';
    allow.onclick = decide('allow');
    const allowCall = el('button', t('approval.allowCall'), 'small-btn');
    allowCall.type = 'button';
    allowCall.onclick = decide('allow-call');
    const deny = el('button', t('approval.deny'), 'small-btn');
    deny.type = 'button';
    deny.onclick = decide('deny');
    row.append(allow, allowCall, deny);
    card.append(row);
    box.append(card);
  }

  if (item.allowed?.tools?.length) {
    box.append(el('p', t('tools.allowedForCall', { tools: item.allowed.tools.join(', ') }) + (item.allowed.scratch ? ` · ${t('tools.scratchRan')}` : ''), 'help'));
  }
  for (const record of item.approvals ?? []) {
    box.append(el('p', t('approval.asked', { tool: record.tool, target: record.target || '—', decision: decisionLabel(record.decision) }), 'help approval-log'));
  }

  // Completed items can still carry blocked calls (Tool restrictions off: the run continued). Show them as a notice.
  if (!isDecision && item.denials?.length) {
    box.append(el('strong', t('tools.blockedNotice')));
    const list = el('ul', null, 'denials');
    for (const denial of item.denials) {
      list.append(el('li', [denial.tool, denial.target].filter(Boolean).join(' · ') + (denial.reason ? ` — ${denial.reason}` : '')));
    }
    box.append(list);
  }
  if (!isDecision) return box.childNodes.length ? box : null;

  // Blocked tool calls + retry with allowed tools.
  if (item.denials?.length) {
    box.append(el('strong', t('tools.blocked')));
    const list = el('ul', null, 'denials');
    for (const denial of item.denials) {
      const li = el('li');
      li.append(el('strong', denial.tool), ' ');
      if (denial.target) li.append(el('code', denial.target), ' ');
      if (denial.reason) li.append(el('span', `(${denial.reason})`, 'help'), ' ');
      li.append(classBadge(denial.class ?? toolClasses[denial.tool] ?? 'write'));
      list.append(li);
    }
    box.append(list);
    const allowable = [...new Set(item.denials.map(denial => denial.allow).filter(Boolean))];
    if (provider === 'codex') {
      box.append(el('p', t('tools.codexNote'), 'help'));
    } else if (['claude', 'agy'].includes(provider) && item.state === 'held') {
      if (!allowable.length) {
        box.append(el('p', t('tools.noneAllowable'), 'help'));
      } else {
        const det = el('details', null, 'retry-allow');
        det.append(el('summary', t('tools.retryAllow')), el('p', t('tools.pick'), 'help'));
        const checks = allowable.map(tool => {
          const label = el('label', null, 'inline-check');
          const input = document.createElement('input');
          input.type = 'checkbox';
          input.checked = true;
          input.value = tool;
          label.append(input, ' ', el('strong', tool), ' ', classBadge(toolClasses[tool] ?? 'write'));
          det.append(label);
          return input;
        });
        const go = el('button', t('tools.confirmBtn'), 'small-btn');
        go.type = 'button';
        go.onclick = async () => {
          const chosen = checks.filter(input => input.checked).map(input => input.value);
          if (!chosen.length || go.disabled) return;
          const classes = chosen.map(tool => toolClasses[tool] ?? 'write');
          const lines = chosen.map((tool, i) => `• ${tool} (${classLabel(classes[i])})`);
          const extra = [];
          if (classes.includes('write')) extra.push(t('tools.warn.write'));
          if (classes.includes('network')) extra.push(t('tools.warn.network'));
          if (classes.includes('write') && runUsesLive(run)) extra.push(t('tools.scratchNote'));
          go.disabled = true;
          try {
            if (!(await confirmDialog({ body: t('tools.confirmText', { list: lines.join('\n') }) + (extra.length ? '\n\n' + extra.join('\n') : ''), danger: classes.includes('write') }))) return;
            if (classic) await mutate('/retry', { index, provider: item.provider, model: item.model, allowTools: chosen }, true);
            else await mutate('/resume', { slotId: slotId || undefined, allowTools: chosen });
          } finally {
            go.disabled = false;
          }
        };
        det.append(go);
        box.append(det);
      }
    }
  }

  const buttons = el('div', null, 'buttons');
  if (item.state === 'held' && (item.candidate || classic)) {
    const approve = el('button', t('actions.approve'), 'primary');
    approve.type = 'button';
    approve.onclick = () => void mutate('/approve', { slotId: slotId || undefined });
    buttons.append(approve);
  }
  const retryable = ['failed', 'cancelled', 'interrupted'].includes(item.state) && !item.lock;
  if (retryable && (consensus ? ['failed', 'cancelled', 'interrupted'].includes(run.state) : true)) {
    const retry = el('button', t('actions.resume'));
    retry.type = 'button';
    retry.onclick = () => {
      if (classic) void mutate('/retry', { index, provider: item.provider, model: item.model }, true);
      else void mutate('/resume', { slotId: slotId || undefined });
    };
    buttons.append(retry);
  }
  if (buttons.childNodes.length) box.append(buttons);

  // Paste / import Markdown right here.
  if (['waiting', 'held', 'failed'].includes(item.state) && !(consensus && ['cancelled', 'interrupted'].includes(run.state))) {
    const draftKey = `${run.id}:${key}`;
    const saved = pasteDrafts.get(draftKey) ?? { text: '', open: false };
    const det = el('details', null, 'paste-box');
    det.open = saved.open || item.state === 'waiting';
    det.addEventListener('toggle', () => { saved.open = det.open; pasteDrafts.set(draftKey, saved); });
    det.append(el('summary', t('actions.replaceSummary')));
    const form = el('form');
    const area = el('textarea');
    area.rows = 6;
    area.required = true;
    area.placeholder = t('actions.importPlaceholder');
    area.value = saved.text;
    area.setAttribute('aria-label', t('actions.importLabel'));
    area.oninput = () => { saved.text = area.value; pasteDrafts.set(draftKey, saved); };
    const row = el('div', null, 'buttons');
    const picker = el('label', null, 'file-button file-picker');
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.md,.markdown,.txt,text/plain,text/markdown';
    fileInput.onchange = async () => {
      const file = fileInput.files[0];
      if (!file) return;
      if (file.size > 1024 * 1024) return notice(t('err.fileTooLarge'));
      area.value = await file.text();
      area.oninput();
    };
    picker.append(el('span', t('actions.loadMd')), ' ', fileInput);
    const save = el('button', t('actions.saveContinue'), 'primary');
    save.type = 'submit';
    row.append(picker, save);
    form.append(area, row);
    form.onsubmit = async event => {
      event.preventDefault();
      const ok = await mutate('/import', { text: area.value, slotId: slotId || undefined });
      if (ok) pasteDrafts.delete(draftKey);
    };
    det.append(form);
    box.append(det);
  }
  return box;
}

// Marks a card as the place where the user has to decide something.
function markDecision(card, run, item, key) {
  const pending = (run.pendingApprovals ?? []).some(entry => entry.itemKey === key);
  if ((decisionStates.includes(item.state) && item.awaiting !== 'user') || pending) {
    card.dataset.needsDecision = '1';
    card.dataset.itemKey = key;
  }
}

function decisionCount(run) {
  let items = [];
  if (run.mode === 'consensus' && run.consensus) items = findPausedConsensusItems(run);
  else {
    const step = run.steps?.[run.index];
    if (step && decisionStates.includes(run.state)) items = [{ item: step }];
  }
  return items.length + (run.pendingApprovals?.length ?? 0);
}

function renderDecisionNotice(run) {
  const notice = $('decision-notice');
  const count = decisionCount(run);
  const needsRunRetry = run.mode === 'consensus' && ['failed', 'cancelled', 'interrupted'].includes(run.state) &&
    !findPausedConsensusItems(run).length;
  const stateOnly = !count && ['failed', 'cancelled', 'interrupted'].includes(run.state);
  notice.hidden = !count && !needsRunRetry && !stateOnly;
  if (notice.hidden) return;
  const text = count ? tn('decide.items', count) : (run.consensus?.errorMessage || t('decide.runPaused', { state: stateLabel(run.state) }));
  $('decision-text').textContent = text;
  $('decision-go').hidden = !count;
  $('decision-retry').hidden = !needsRunRetry;
  $('decision-retry').onclick = () => void retryRun();
  $('decision-go').onclick = () => void goToDecision();
}

function flash(target) {
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('flash');
  void target.offsetWidth;
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 2200);
}

async function goToDecision() {
  const run = currentRun;
  if (!run) return;
  if (flowActive && flowView?.goToDecision()) return;
  const wantedTab = run.mode === 'consensus' ? 'timeline' : 'steps';
  if (activeTab !== wantedTab) {
    activeTab = wantedTab;
    userPickedTab = true;
    renderRun(run);
  }
  const target = document.querySelector('[data-needs-decision]');
  if (target) flash(target);
}

function findPausedConsensusItems(run) {
  const c = run.consensus;
  if (!c) return [];
  if (c.stage === 'clarifying' && c.clarify && c.clarify.awaiting === 'agent' && ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(c.clarify.state)) {
    return [{ slotId: '', key: 'clarify', label: t('paused.clarify', { provider: names[c.clarify.provider] }), item: c.clarify }];
  }
  if (c.stage === 'drafting' && c.initialDraft && ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(c.initialDraft.state)) {
    return [{ slotId: '', key: 'draft', label: t('paused.draft', { provider: names[c.initialDraft.provider] }), item: c.initialDraft }];
  }
  const roundObj = c.rounds?.find(r => r.round === c.currentRound);
  if (c.stage === 'revising' && roundObj?.revision && ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(roundObj.revision.state)) {
    return [{ slotId: '', key: `round-${roundObj.round}-revise`, label: t('paused.revision', { round: roundObj.round, provider: names[roundObj.revision.provider] }), item: roundObj.revision }];
  }
  if (c.stage === 'reviewing' && roundObj) {
    return roundObj.reviews
      .filter(r => ['waiting', 'held', 'failed', 'interrupted', 'cancelled'].includes(r.state))
      .map(r => ({ slotId: r.slotId, key: `round-${roundObj.round}-${r.slotId}`, label: t('paused.review', { round: roundObj.round, label: r.label }), item: r }));
  }
  return [];
}

// ---- Flow view: details adapter and routing ----------------------------------------------------------
const runViewKey = 'command-center.run-view';
let knownRunIds = new Set();
let flowView = null;
let flowActive = false;
let runView = (() => {
  try {
    // Flow is the default view; List stays one click away and is remembered.
    return localStorage.getItem(runViewKey) === 'list' ? 'list' : 'flow';
  } catch {
    return 'flow';
  }
})();

// Puts the export form back where the List view expects it (and hides it).
function placeExportForm() {
  const modal = $('export-modal');
  const home = $('tab-content').parentElement; // .run-main inside #run-body (beside the git graph panel)
  if (modal.parentElement !== home) home.insertBefore(modal, $('tab-content'));
}

function syncViewToggle() {
  for (const [id, view] of [['view-list', 'list'], ['view-flow', 'flow']]) $(id).setAttribute('aria-pressed', String(runView === view));
}

function setRunView(view, { persist = true } = {}) {
  runView = view;
  if (persist) {
    try {
      localStorage.setItem(runViewKey, view);
    } catch { /* storage unavailable: the choice lasts for this page only */ }
  }
  syncViewToggle();
  if (currentRun) renderRun(currentRun);
}

const fullscreenKey = 'command-center.flow-fullscreen';
let flowFullscreen = (() => {
  try {
    return localStorage.getItem(fullscreenKey) === '1';
  } catch {
    return false;
  }
})();

// One media query owns the wide/narrow decision (FLOW_NARROW_PX mirrors the styles.css breakpoints).
const narrowMq = window.matchMedia(`(max-width: ${FLOW_NARROW_PX}px)`);

// Navigation: a rail above 1024 px, a disclosure row at or below it, and also while Flow needs the room for its drawer.
const compactMq = window.matchMedia('(max-width: 1024px)');
let flowCompact = false;
function syncNavCompact() {
  const compact = compactMq.matches || flowCompact;
  document.body.classList.toggle('nav-compact', compact);
  if (!compact) {
    $('nav').classList.remove('nav-open');
    $('nav-toggle').setAttribute('aria-expanded', 'false');
  }
}
compactMq.addEventListener('change', syncNavCompact);
syncNavCompact();
$('nav-toggle').onclick = () => {
  const open = !$('nav').classList.contains('nav-open');
  $('nav').classList.toggle('nav-open', open);
  $('nav-toggle').setAttribute('aria-expanded', String(open));
};
// Choosing a run or New run closes the disclosure so the workspace is visible again.
$('history').addEventListener('click', event => { if (event.target.closest('.history-item')) { $('nav').classList.remove('nav-open'); $('nav-toggle').setAttribute('aria-expanded', 'false'); } });
$('new-run').addEventListener('click', () => { $('nav').classList.remove('nav-open'); $('nav-toggle').setAttribute('aria-expanded', 'false'); });

// Full screen is a body class (not the browser Fullscreen API); it only applies in Flow mode on wide screens.
function applyFlowFullscreen() {
  const effective = flowFullscreen && flowActive && !narrowMq.matches;
  document.body.classList.toggle('flow-fullscreen', effective);
  flowView?.setFullscreen(effective);
}

function setFlowFullscreen(on) {
  flowFullscreen = on;
  try {
    localStorage.setItem(fullscreenKey, on ? '1' : '0');
  } catch { /* storage unavailable: the choice lasts for this page only */ }
  applyFlowFullscreen();
}

$('flow-exit-fullscreen').onclick = () => setFlowFullscreen(false);
// Full screen is suspended while the screen is narrow and comes back (from the stored preference) when it widens.
narrowMq.addEventListener('change', () => {
  if (!flowActive) return;
  flowView?.setNarrow(narrowMq.matches);
  applyFlowFullscreen();
});
// Title bar: Stop mirrors #stop (same handler, same visibility); List leaves full screen first. Delete is not mirrored on purpose.
$('flow-stop').onclick = () => $('stop').click();
$('flow-list').onclick = () => {
  setFlowFullscreen(false);
  setRunView('list');
};

// The single Escape coordinator: one press closes exactly one surface (see escapeTarget in flow-viewport.js). The sheet's native
// cancel (Escape, Android Back) comes here too, so both paths share the same priorities. Returns true when it acted.
function handleEscape(event, { fromCancel = false } = {}) {
  if (!flowActive) return false;
  const target = event.target?.closest ? event.target : document.activeElement;
  const exportForm = $('export-modal');
  const editable = Boolean(target?.matches?.('input, textarea, select, [contenteditable]'));
  const sheetOpen = Boolean(flowView?.isSheetOpen());
  const action = escapeTarget({
    // The sheet is itself a dialog: only a different open dialog (a confirmation) owns Escape.
    dialogOpen: [...document.querySelectorAll('dialog[open]')].some(dialog => !dialog.classList.contains('flow-sheet')),
    exportOpen: !exportForm.hidden,
    targetInExport: Boolean(target?.closest?.('#export-modal')),
    panelOpen: Boolean(flowView?.isPanelOpen()),
    fullscreen: document.body.classList.contains('flow-fullscreen'),
    targetEditable: editable,
  });
  if (action === 'none') {
    // An editor inside the modal sheet keeps its Escape; the native dismissal is suppressed so the draft is not lost.
    if (sheetOpen && (editable || fromCancel)) event.preventDefault?.();
    return false;
  }
  event.preventDefault?.();
  if (action === 'export') $('export-cancel').click();
  else if (action === 'panel') flowView.closePanel();
  else setFlowFullscreen(false);
  return true;
}
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
  handleEscape(event);
}, true);

function setFlowChrome(on) {
  $('flow-root').hidden = !on;
  document.querySelector('.workspace').classList.toggle('flow-active', on);
  $('detail-tabs').hidden = on;
  $('tab-content').hidden = on;
  applyFlowFullscreen();
  if (on) {
    $('detail-tabs').replaceChildren();
    $('tab-content').replaceChildren();
  }
}

function leaveFlow() {
  if (!flowActive) return;
  flowActive = false;
  flowView?.release();
  placeExportForm();
  $('export-modal').hidden = true;
  setFlowChrome(false);
}

function renderFlow(run) {
  try {
    if (!flowView) {
      flowView = createFlowView({
        root: $('flow-root'),
        renderDetails: renderFlowDetails,
        providerName: id => names[id],
        modelCatalog: id => capabilities.find(c => c.provider === id)?.models ?? [],
        formatDuration,
        stateLabel,
        onFullscreenToggle: () => setFlowFullscreen(!document.body.classList.contains('flow-fullscreen')),
        onCompactChange: on => { flowCompact = on; syncNavCompact(); },
        onEscape: handleEscape,
        onRetryRun: () => retryRun(),
        getContext: () => ({
          totalRoundsCeiling: appLimits.totalRoundsCeiling,
          // The outcome panel's "Implement this plan…" area re-renders when it opens or a linked run changes.
          outcomeExtra: currentRun?.mode === 'consensus'
            ? `${implEnabled}|${implDrafts.get(`entry:${currentRun.id}`) === true}|${knownRuns.filter(e => e.planOf === currentRun.id).map(e => `${e.id}:${e.state}`).join(',')}`
            : '',
        }),
        onPanelChange: ({ open, host }) => {
          const tight = globalThis.matchMedia?.('(max-width: 1360px)').matches;
          runGraphPanel.setAutoCollapsed?.(Boolean(open && tight));
          if (open || !host.contains($('export-modal'))) return;
          $('export-modal').hidden = true;
          placeExportForm();
        },
      });
    }
    if (!flowActive) {
      flowActive = true;
      setFlowChrome(true);
      flowView.setNarrow(narrowMq.matches);
    }
    $('flow-titlebar-title').textContent = run.title;
    $('flow-titlebar-title').dataset.fullTitle = run.title;
    $('flow-titlebar-badge').textContent = $('run-badge').textContent;
    $('flow-titlebar-badge').className = $('run-badge').className;
    applyFlowFullscreen();
    flowView.update(run);
    return true;
  } catch (error) {
    console.error(error);
    flowActive = true; // so leaveFlow() releases whatever was drawn
    leaveFlow();
    runView = 'list';
    syncViewToggle();
    notice(t('flow.err.fallback'));
    return false;
  }
}

function flowStatePill(state) {
  const cls = state === 'completed' ? 'pill-lime' : state === 'running' ? 'pill-live' : ['waiting', 'held'].includes(state) ? 'pill-amber' : ['failed', 'cancelled', 'interrupted'].includes(state) ? 'pill-warn' : '';
  return el('span', stateLabel(state), `pill ${cls}`.trim());
}

function buildClarifyHistory(run, container) {
  const c = run.consensus;
  const clarify = c?.clarify;
  if (!clarify) return;
  if (clarify.skipped) container.append(el('p', t('flow.clarify.skipped'), 'help'));
  if (clarify.transcript?.length) container.append(buildClarifyTranscript(clarify));
  else if (!clarify.skipped) container.append(el('p', t('flow.clarify.empty'), 'help'));
  if (clarify.state === 'running') container.append(buildLiveStreamBox('clarify', clarify.startedAt, run.live?.clarify));
  if (c.brief) {
    container.append(buildDocumentViewer({
      key: `${run.id}:brief`,
      kind: 'brief',
      title: t('brief.title'),
      subtitle: `sha256:${c.brief.hash.slice(0, 10)}`,
      text: c.brief.text,
      filename: 'requirements-brief.md',
    }));
  }
  scrollClarifyToLatest(container);
}

function planViewer(run, plan) {
  const c = run.consensus;
  return buildDocumentViewer({
    key: `${run.id}:plan:${plan.version}`,
    kind: 'plan',
    title: c.settledPlan?.version === plan.version ? t('plan.finalTitle', { version: plan.version }) : t('plan.draftTitle', { version: plan.version }),
    subtitle: `sha256:${plan.hash.slice(0, 10)}`,
    text: plan.text,
    filename: `settled-plan-v${plan.version}.md`,
    exportSpec: { kind: 'plan-version', version: plan.version, defaultFile: 'settled-plan.md', heading: t('plan.saveHeading', { version: plan.version }) },
  });
}

function quickLinks(run, flow) {
  const c = run.consensus;
  const row = el('div', null, 'buttons flow-quick-links');
  const add = (label, view) => {
    const button = el('button', label, 'small-btn');
    button.type = 'button';
    button.onclick = () => flow.openDoc(view);
    row.append(button);
  };
  if (run.mode === 'consensus' && c) {
    if (c.plans?.length) add(t('flow.doc.plan', { version: c.settledPlan?.version ?? c.plans.at(-1).version }), `doc:plan:${c.settledPlan?.version ?? c.plans.at(-1).version}`);
    if (c.brief) add(t('flow.doc.brief'), 'doc:brief');
    add(t('flow.doc.report'), 'doc:report');
  }
  if (collectComparableDocs(run).length >= 2) add(t('flow.doc.diff'), 'doc:diff');
  return row;
}

function renderOverview(run, section, host) {
  if (section === 'header') {
    const [badgeText, badgeClass] = runBadgeInfo(run);
    const row = el('div', null, 'aside-title');
    row.append(el('strong', run.title), el('span', badgeText, `pill ${badgeClass}`));
    host.append(row, el('p', $('run-status').textContent, 'help'));
    return;
  }
  if (section === 'telemetry') {
    const detail = buildOverviewTelemetry({ summary: run.usageSummary, warnings: planWarnings(run), truncated: run.callsTruncated, formatDuration });
    if (detail) host.append(detail);
    return;
  }
  if (section !== 'body') return;
  host.append(el('p', t('run.calls', { used: run.callsUsed ?? 0, budget: run.maxModelCalls ? run.maxModelCalls : t('run.noBudget') }), 'help'));
  if (run.mode === 'consensus' && run.consensus?.errorMessage) host.append(el('p', run.consensus.errorMessage, 'help translate-error'));
  if (!$('linked-folder').hidden) host.append(el('p', $('linked-folder').textContent, 'git-badge flow-folders'));
  host.append(quickLinks(run, flowView));
  host.append(el('p', t('flow.overview.hint'), 'help'));
}

function renderDocView(run, view, section, host) {
  if (section !== 'body') return;
  const c = run.consensus;
  const back = el('button', t('flow.doc.back'), 'link-btn');
  back.type = 'button';
  back.onclick = () => flowView.openOverview();
  host.append(back);
  if (view.startsWith('doc:plan:') && c?.plans?.length) {
    const version = Number(view.slice('doc:plan:'.length));
    const plan = c.plans.find(p => p.version === version) ?? c.plans.at(-1);
    if (c.plans.length > 1) {
      const select = el('select');
      select.setAttribute('aria-label', t('flow.doc.pickVersion'));
      for (const p of c.plans) {
        const option = el('option', `v${p.version}${c.settledPlan?.version === p.version ? ` (${t('plan.settled')})` : ''} · ${p.source}`);
        option.value = String(p.version);
        select.append(option);
      }
      select.value = String(plan.version);
      select.onchange = () => flowView.openDoc(`doc:plan:${select.value}`);
      host.append(select);
    }
    host.append(planViewer(run, plan));
  } else if (view === 'doc:brief' && c?.brief) {
    host.append(buildDocumentViewer({ key: `${run.id}:brief`, kind: 'brief', title: t('brief.title'), subtitle: `sha256:${c.brief.hash.slice(0, 10)}`, text: c.brief.text, filename: 'requirements-brief.md' }));
  } else if (view === 'doc:report' && c) {
    host.append(buildDocumentViewer({
      key: `${run.id}:report`,
      kind: 'report',
      translatable: Boolean(c.report),
      title: t('report.title'),
      subtitle: tn('report.peers', c.reviewers.length),
      text: c.report || t('report.pending'),
      filename: 'consensus-findings-report.md',
      exportSpec: { kind: 'consensus-report', defaultFile: 'consensus-findings-report.md', heading: t('report.saveHeading') },
    }));
  } else if (view === 'doc:diff') {
    host.append(buildDiffPanel(run));
  }
}

function renderTaskBody(run, host) {
  const c = run.consensus;
  const section = (label, value) => {
    if (!value) return;
    host.append(el('h3', label, 'flow-subhead'), el('pre', value, 'doc'));
  };
  section(t('flow.task.prompt'), run.prompt);
  section(t('flow.task.context'), run.context);
  const projects = run.projects?.length ? run.projects : run.project ? [run.project] : [];
  if (projects.length) {
    host.append(el('h3', t('flow.task.folders'), 'flow-subhead'));
    const list = el('ul', null, 'denials');
    for (const project of projects) {
      const access = project.accessMode === 'live-readonly' ? t('folder.liveLabel') : tn('folder.refFiles', project.refs?.length ?? 0);
      list.append(el('li', `${project.root} (${access})`));
    }
    host.append(list);
  }
  const facts = [];
  if (c) {
    facts.push(t('flow.task.author', { name: names[c.author?.provider] ?? c.author?.provider ?? '' }));
    facts.push(t('flow.task.reviewers', { list: (c.reviewers ?? []).map(r => r.label ?? names[r.provider] ?? r.provider).join(', ') }));
    facts.push(t('flow.task.rounds', { max: c.maxRounds ?? '' }));
  }
  facts.push(t('run.calls', { used: run.callsUsed ?? 0, budget: run.maxModelCalls ? run.maxModelCalls : t('run.noBudget') }));
  if (run.toolRestrictions === false) facts.push(t('tr.badge'));
  for (const fact of facts) host.append(el('p', fact, 'help'));
  if (run.retryOf) {
    const row = el('div', null, 'buttons');
    row.append(el('span', t('flow.task.parent'), 'help'));
    const open = el('button', t('flow.task.openParent'), 'small-btn');
    open.type = 'button';
    if (!knownRunIds.has(run.retryOf)) {
      open.disabled = true;
      row.append(open, el('span', t('flow.task.parentDeleted'), 'help'));
    } else {
      open.onclick = async () => {
        try {
          await api('/runs/' + run.retryOf);
          show(run.retryOf);
        } catch (error) {
          notice(t('flow.task.parentFailed', { message: error.message }));
        }
      };
      row.append(open);
    }
    host.append(row);
  }
}

const outcomeSummaryKeys = {
  pending: tk('flow.outcome.summary.pending'),
  settled: tk('flow.outcome.summary.settled'),
  unsettled: tk('flow.outcome.summary.unsettled'),
  budget: tk('flow.outcome.summary.budget'),
  accepted: tk('flow.outcome.summary.accepted'),
  'run-failed': tk('flow.outcome.summary.runFailed'),
};

// Run-level actions shared by the List banners (by id) and the Flow outcome panel (by data-action).
function addRound() {
  return mutate('/resume', { extraRounds: 1 });
}
function acceptFinal() {
  return mutate('/finalize');
}
function continueBudget(extraCalls) {
  return mutate('/resume', { extraCalls: Number(extraCalls) || 0 });
}
function acceptBudget() {
  return mutate('/finalize');
}
function retryRun() {
  return mutate('/resume');
}

const outcomeDrafts = new Map(); // `${runId}:budget-extra` -> the extra-calls text being typed

// A Flow outcome button: no DOM id (the List banners own the ids), disabled while its request is in flight.
function outcomeButton(label, action, handler, { primary = false, disabled = false } = {}) {
  const button = el('button', label, primary ? 'primary' : '');
  button.type = 'button';
  button.dataset.action = action;
  button.disabled = disabled;
  button.onclick = async () => {
    button.disabled = true;
    const ok = await handler();
    if (ok === false) button.disabled = disabled;
  };
  return button;
}

function buildOutcomeControls(run, node, host) {
  const c = run.consensus;
  const box = el('div', null, 'item-actions flow-outcome-actions');
  if (run.mode !== 'consensus' || !c) {
    if (node.variant === 'run-failed') box.append(el('p', t('flow.outcome.stateOnly', { state: stateLabel(run.state) }), 'help'));
  } else if (node.variant === 'unsettled') {
    const atCeiling = (c.maxRounds ?? 0) + 1 > appLimits.totalRoundsCeiling;
    const row = el('div', null, 'buttons');
    row.append(
      outcomeButton(t('unsettled.addRound'), 'add-round', addRound, { primary: true, disabled: atCeiling }),
      outcomeButton(t('unsettled.finalize'), 'accept-final', acceptFinal),
    );
    box.append(row);
    if (atCeiling) box.append(el('p', t('flow.outcome.roundsCeiling'), 'help'));
  } else if (node.variant === 'budget') {
    const draftKey = `${run.id}:budget-extra`;
    const row = el('div', null, 'buttons');
    const input = el('input', null, 'budget-raise-input');
    input.type = 'number';
    input.min = '1';
    input.max = '500';
    input.step = '1';
    input.inputMode = 'numeric';
    input.dataset.inputKey = 'budget-extra';
    input.setAttribute('aria-label', t('budget.raiseBy'));
    input.value = outcomeDrafts.get(draftKey) ?? '10';
    input.addEventListener('input', () => outcomeDrafts.set(draftKey, input.value));
    const hasPlan = Boolean(c.plans?.length);
    row.append(
      el('span', t('budget.raiseBy'), 'help'),
      input,
      outcomeButton(t('budget.continue'), 'budget-continue', () => continueBudget(input.value), { primary: true }),
      outcomeButton(t('unsettled.finalize'), 'budget-accept', acceptBudget, { disabled: !hasPlan }),
    );
    box.append(row);
    if (!hasPlan) box.append(el('p', t('budget.noPlan').trim(), 'help'));
  } else if (node.variant === 'run-failed') {
    const row = el('div', null, 'buttons');
    row.append(outcomeButton(t('actions.resume'), 'retry-run', retryRun, { primary: true }));
    box.append(row);
  }
  if (box.childNodes.length) host.append(box);
}

function renderOutcome(run, node, section, host) {
  const c = run.consensus;
  if (section === 'header') {
    const row = el('div', null, 'aside-title');
    row.append(el('strong', run.mode === 'consensus' ? t(outcomeSummaryKeys[node.variant] ?? outcomeSummaryKeys.pending) : t(node.titleKey)));
    host.append(row);
    return;
  }
  if (section === 'actions') return buildOutcomeControls(run, node, host);
  if (section !== 'body') return;
  if (node.variant === 'run-failed') host.append(el('p', c?.errorMessage || t('decide.runPaused', { state: stateLabel(run.state) }), 'help translate-error'));
  if (node.variant === 'budget') {
    const pause = c?.budgetPause ?? {};
    host.append(el('p', t('budget.title', { used: run.callsUsed ?? 0, max: run.maxModelCalls }), 'help'));
    host.append(el('p', t('budget.desc', { needs: tn('budget.calls', pause.needed ?? 1), extra: c?.plans?.length ? '' : t('budget.noPlan') }), 'help'));
  }
  if (node.variant === 'unsettled') host.append(el('p', t('unsettled.desc'), 'help'));
  if (run.mode === 'consensus' && c) {
    const unresolved = el('section', null, 'unresolved-panel flow-unresolved');
    if (renderUnresolvedInto(unresolved, run)) host.append(unresolved);
  }
  if (c?.settledPlan) host.append(planViewer(run, c.settledPlan));
  if (run.mode === 'consensus' && c?.settledPlan && implEnabled) host.append(buildImplementEntry(run));
  const links = quickLinks(run, flowView);
  if (links.childNodes.length) host.append(links);
}

// "Implement this plan…" on a settled planning run: existing implementations, then the start form on demand.
function buildImplementEntry(run) {
  const box = el('section', null, 'impl-entry');
  const linked = knownRuns.filter(entry => entry.mode === 'implement' && entry.planOf === run.id);
  if (linked.length) {
    box.append(el('h4', t('impl.entry.existing')));
    for (const entry of linked) {
      const b = el('button', `${entry.title} · ${historyMeta(entry)}`, 'link-btn');
      b.type = 'button';
      b.onclick = () => show(entry.id);
      box.append(b);
    }
  }
  const key = `entry:${run.id}`;
  const open = implDrafts.get(key) === true;
  const toggle = el('button', t('impl.entry.button'), open ? '' : 'primary');
  toggle.type = 'button';
  toggle.dataset.action = 'implement-plan';
  toggle.onclick = () => {
    implDrafts.set(key, !open);
    renderRun(currentRun);
  };
  box.append(toggle);
  if (open) box.append(buildStartForm(run, implCtx()));
  return box;
}

// The adapter the flow view calls once per panel section: it reuses the existing builders unchanged.
function renderFlowDetails(view, run, host) {
  if (run.mode === 'implement' && run.implement) return renderImplementDetails(view, run, host, implCtx());
  const { node, section } = view;
  const id = view.id;
  if (id === 'overview') return renderOverview(run, section, host);
  if (id.startsWith('doc:')) return renderDocView(run, id, section, host);
  if (!node) return;
  const c = run.consensus;
  const kind = node.kind;

  if (kind === 'task') {
    if (section === 'header') {
      const row = el('div', null, 'aside-title');
      row.append(el('strong', run.mode === 'consensus' ? t('run.eyebrow.consensus') : $('detail-eyebrow').textContent));
      if (run.toolRestrictions === false) row.append(el('span', t('tr.badge'), 'pill pill-warn'));
      host.append(row);
    } else if (section === 'body') renderTaskBody(run, host);
    return;
  }
  if (kind === 'brief') {
    if (section === 'body' && c?.brief) {
      host.append(buildDocumentViewer({ key: `${run.id}:brief`, kind: 'brief', title: t('brief.title'), subtitle: `sha256:${c.brief.hash.slice(0, 10)}`, text: c.brief.text, filename: 'requirements-brief.md' }));
    }
    return;
  }
  if (kind === 'source') {
    if (section !== 'body') return;
    const src = id === 'input' ? c?.plans?.[0] : run.source;
    const text = id === 'input' ? src?.text : (src?.text ?? src?.snapshotText);
    if (text) {
      host.append(buildDocumentViewer({
        key: `${run.id}:${id === 'input' ? 'input' : 'source'}`,
        kind: 'source',
        title: id === 'input' ? t('tl.input', { source: src.source }) : t('classic.source', { name: src.name || src.file || t('classic.input') }),
        subtitle: `sha256:${String(src.hash ?? '').slice(0, 10)}`,
        text,
        filename: ((id === 'input' ? 'input-plan' : (src.name || 'source.md')).replace(/\.(?:md|markdown|txt)$/i, '')) + '.md',
      }));
    }
    return;
  }
  if (kind === 'outcome') return renderOutcome(run, node, section, host);

  // Items below: clarify, draft, review, revision, classic step.
  const item = flowItemOf(run, node);
  if (!item) return;
  const roundMatch = /^round-(\d+)-(.+)$/.exec(node.id);
  const round = roundMatch ? Number(roundMatch[1]) : null;
  const classicIndex = kind === 'step' ? Number(node.id.slice('step-'.length)) : undefined;

  if (section === 'header') {
    // The model first; execution state and verdict badges below it, each intact on one line.
    const row = el('div', null, 'aside-title');
    row.append(buildModelHeading(item, run.live?.[node.itemKey], node.state === 'running' ? node.itemKey : null));
    host.append(row);
    const badges = el('div', null, 'flow-badges');
    const clarifyReady = kind === 'clarify' && item.ready === true;
    badges.append(clarifyReady ? el('span', t('state.ready'), 'pill pill-lime') : flowStatePill(node.state));
    if (node.badge?.verdict) badges.append(el('span', t(node.badge.key, node.badge.params ?? undefined), `pill verdict-pill ${node.badge.verdict === 'settled' ? 'pill-lime' : 'pill-amber'}`));
    host.append(badges);
    return;
  }
  if (section === 'summary') {
    if (kind === 'clarify') host.append(el('p', t('clarify.title', { turn: item.agentTurns ?? 0, max: item.maxTurns ?? 0 }), 'help'));
    if (item.message) host.append(el('p', item.message, 'help'));
    if (kind === 'review' && item.summary) host.append(el('p', item.summary, 'help'));
    return;
  }
  if (section === 'telemetry') {
    const telem = formatTelemetry(item.telemetry, item.provider);
    if (telem) host.append(el('p', telem, 'telemetry-line'));
    const detail = buildNodeTelemetry({
      tel: node.telemetry,
      attempts: callsByKey(run).get(node.itemKey) ?? [],
      formatDuration,
      outcomeLabel: outcome => (outcome === 'threw' ? t('flow.tel.threw') : stateLabel(outcome)),
    });
    if (detail) host.append(detail);
    return;
  }

  if (section === 'actions') {
    if (kind === 'clarify') {
      const actions = item.awaiting === 'agent' ? buildItemActions(run, item, { key: 'clarify' }) : null;
      if (actions) host.append(actions);
      buildClarifyControls(run, { container: host });
      return;
    }
    if (kind === 'step') {
      if (classicIndex === run.index) {
        const actions = buildItemActions(run, item, { key: node.itemKey, index: classicIndex });
        if (actions) host.append(actions);
      }
      if (item.artifact?.text && canRetryFrom(run)) host.append(buildClassicRetryFrom(run, item, classicIndex));
      return;
    }
    const actions = buildItemActions(run, item, { key: node.itemKey, slotId: kind === 'review' ? item.slotId : '' });
    if (actions) host.append(actions);
    return;
  }

  // body
  if (kind === 'clarify') return buildClarifyHistory(run, host);
  const live = run.live?.[node.itemKey];
  if (item.state === 'running') {
    host.append(buildLiveStreamBox(node.itemKey, item.startedAt, live));
    return;
  }
  if (kind === 'step') {
    if (item.artifact?.text) {
      host.append(buildDocumentViewer({
        key: `${run.id}:step:${classicIndex}`,
        kind: 'step',
        title: `${roleLabel(item.role)} · ${names[item.provider] ?? item.provider}`,
        subtitle: formatTelemetry(item.telemetry, item.provider) || stateLabel(item.state),
        text: item.artifact.text,
        filename: `${String(item.role ?? 'step').toLowerCase()}.md`,
        exportSpec: { kind: 'step', index: classicIndex, defaultFile: `${String(item.role ?? 'step').toLowerCase()}.md`, heading: t('classic.saveHeading', { role: roleLabel(item.role) }) },
      }));
    } else if (item.candidate) host.append(el('pre', item.candidate, 'doc'));
    else host.append(el('p', t('flow.item.noOutput'), 'help'));
    return;
  }
  if (kind === 'plan') {
    if (item.artifact?.text) host.append(planViewer(run, c.plans?.[0] ?? { version: 1, text: item.artifact.text, hash: item.artifact.hash }));
    else if (item.candidate) host.append(buildTranslatableMd({ key: `${run.id}:draft:candidate:my`, kind: 'plan', text: item.candidate }));
    else host.append(el('p', t('flow.item.noOutput'), 'help'));
    return;
  }
  if (kind === 'review') {
    const text = item.artifact?.text ?? item.candidate;
    if (text) {
      if (item.candidate && !item.artifact) host.append(el('p', t('tl.inspectHeld'), 'help'));
      host.append(buildTranslatableMd({ key: `${run.id}:r${round}:${item.slotId}:my`, kind: 'review', text }));
    } else host.append(el('p', t('flow.item.noOutput'), 'help'));
    return;
  }
  if (kind === 'revision') {
    const target = c.plans?.find(p => p.version === item.targetVersion);
    if (target) host.append(planViewer(run, target));
    else if (item.candidate) host.append(buildTranslatableMd({ key: `${run.id}:r${round}:candidate:my`, kind: 'plan', text: item.candidate }));
    if (item.resolutionNotes) {
      host.append(el('h3', t('flow.item.notes'), 'flow-subhead'));
      host.append(buildTranslatableMd({ key: `${run.id}:r${round}:notes:my`, kind: 'notes', text: item.resolutionNotes }));
    }
    if (!target && !item.candidate && !item.resolutionNotes) host.append(el('p', t('flow.item.noOutput'), 'help'));
  }
}

// "Provider · Model" for a node or panel header: the chosen model, else the one the provider served (telemetry, then the
// live stream), else "CLI default". `provider` and `model` are the two display parts; `text` is the full line.
function itemModelParts(item, live) {
  const provider = names[item.provider] ?? item.provider ?? '';
  if (!item.provider || item.provider === 'manual') return { provider, model: '', text: provider, info: null };
  const info = modelDisplay({
    chosen: item.model, served: item.telemetry?.model, live: live?.model, models: capabilities.find(c => c.provider === item.provider)?.models,
  });
  const model = info.label || t('flow.model.cliDefault');
  return { provider, model, text: `${provider} · ${model}`, info };
}

// Details panel header title: provider and model on one line, the full text in the tooltip.
function buildModelHeading(item, live, streamKey) {
  const parts = itemModelParts(item, live);
  const heading = el('strong', parts.provider);
  heading.title = parts.text;
  if (parts.model) {
    const model = el('span', parts.model, 'flow-model');
    if (streamKey && parts.info && parts.info.source !== 'chosen') {
      model.dataset.streamModel = streamKey;
      model.dataset.provider = item.provider;
    }
    heading.append(' · ', model);
  }
  return heading;
}

function flowItemOf(run, node) {
  let value = run;
  for (const part of node.ref?.path ?? []) value = value?.[part];
  return value;
}

// The List view's banners and panels above the tabs. They are rebuilt on every render while the List view is shown.
function renderListContainers(run) {
  // Unsettled max-rounds banner
  $('unsettled-banner').hidden = !(run.mode === 'consensus' && run.state === 'unsettled');
  if (run.mode === 'consensus' && run.state === 'unsettled') {
    const lastRound = run.consensus.rounds.at(-1);
    const holdouts = (lastRound?.reviews ?? []).filter(r => !r.settled).map(r => r.label);
    $('unsettled-title').textContent = t('unsettled.title', { rounds: run.consensus.maxRounds, who: holdouts.join(', ') || t('unsettled.whoFallback') });
  }
  const budgetPaused = run.mode === 'consensus' && run.state === 'budget-reached';
  $('budget-banner').hidden = !budgetPaused;
  if (budgetPaused) {
    const pause = run.consensus.budgetPause ?? {};
    $('budget-title').textContent = t('budget.title', { used: run.callsUsed ?? 0, max: run.maxModelCalls });
    $('budget-desc').textContent = t('budget.desc', {
      needs: tn('budget.calls', pause.needed ?? 1),
      extra: run.consensus.plans?.length ? '' : t('budget.noPlan'),
    });
    $('budget-accept-btn').disabled = !run.consensus.plans?.length;
  }
  // The banners only announce the decision; its buttons live next to the last round (see buildConsensusTimeline).
  for (const id of ['add-round-btn', 'finalize-btn', 'budget-continue-btn', 'budget-accept-btn', 'budget-raise']) $(id).hidden = true;
  for (const label of document.querySelectorAll('#budget-banner label')) label.hidden = true;
  renderUnresolved(run);
  renderWorkingBar(run);
  renderDecisionNotice(run);
  renderClarifyPanel(run);
}

// Flow mode: hide and empty the List containers and clear their render caches so returning to List rebuilds them.
function retireListContainers() {
  for (const id of ['unsettled-banner', 'budget-banner', 'decision-notice']) $(id).hidden = true;
  const clarify = $('clarify-panel');
  clarify.hidden = true;
  clarify.replaceChildren();
  delete clarify.dataset.sig;
  delete clarify.dataset.needsDecision;
  const unresolved = $('unresolved-panel');
  unresolved.hidden = true;
  unresolved.replaceChildren();
  delete unresolved.dataset.key;
  clearWorkingBar();
}

const runModeKeys = {
  implement: tk('flow.meta.mode.implement'),
  consensus: tk('flow.meta.mode.consensus'), workflow: tk('flow.meta.mode.workflow'), review: tk('flow.meta.mode.review'), 'review-revise': tk('flow.meta.mode.reviewRevise'),
};

function renderTabButtons(tabsEl, contentEl, tabDefs, onSelect) {
  tabsEl.replaceChildren(...tabDefs.map(def => {
    const selected = def.id === activeTab;
    const b = el('button', def.label, 'tab-btn');
    b.type = 'button';
    b.id = `detail-tab-${def.id}`;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(selected));
    b.setAttribute('aria-controls', 'tab-content');
    b.tabIndex = selected ? 0 : -1;
    b.onclick = () => onSelect(def.id);
    b.onkeydown = event => {
      const idx = tabDefs.findIndex(item => item.id === def.id);
      let next = -1;
      if (event.key === 'ArrowRight') next = (idx + 1) % tabDefs.length;
      else if (event.key === 'ArrowLeft') next = (idx - 1 + tabDefs.length) % tabDefs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabDefs.length - 1;
      if (next < 0) return;
      event.preventDefault();
      onSelect(tabDefs[next].id);
      document.getElementById(`detail-tab-${tabDefs[next].id}`)?.focus();
    };
    return b;
  }));
  contentEl.setAttribute('aria-labelledby', `detail-tab-${activeTab}`);
}

function renderRun(run) {
  const prevId = currentRun?.id;
  const prevState = currentRun?.state;
  currentRun = run;
  runGraphPanel.showRun(run);

  if (prevId !== run.id) {
    userPickedTab = false;
    selectedPlanVersion = null;
    diffSelection = { left: 0, right: -1 };
    $('export-modal').hidden = true;
    placeExportForm();
    streamBuffer.clear();
    closeRenameForm({ focusBack: false });
    $('run-details').hidden = true;
    $('run-details-toggle').setAttribute('aria-expanded', 'false');
  }

  $('run-title').textContent = run.title;
  $('run-title').title = run.title;
  $('run-full-title').textContent = run.title;
  $('run-full-prompt').textContent = run.prompt || '';
  $('run-full-prompt').hidden = !run.prompt;
  $('run-mode-badge').textContent = t(runModeKeys[run.mode ?? 'workflow'] ?? runModeKeys.workflow);
  $('run-mode-badge').className = 'pill';
  const [badgeText, badgeClass] = runBadgeInfo(run);
  $('run-badge').textContent = badgeText;
  $('run-badge').className = 'pill ' + badgeClass;
  $('run-unrestricted-badge').hidden = run.toolRestrictions !== false;

  if (run.mode === 'implement' && run.implement) {
    const impl = run.implement;
    $('detail-eyebrow').textContent = t('run.eyebrow.implement');
    const callsText = t('run.calls', { used: run.callsUsed ?? 0, budget: run.maxModelCalls ? run.maxModelCalls : t('run.noBudget') });
    $('run-status').textContent = `${t('impl.status', { round: impl.counters?.round ?? 0, max: impl.config?.maxRounds ?? '', stage: t(`impl.stage.${impl.stage}`) })} · ${callsText}${impl.repo?.branch ? ` · ${impl.repo.branch}` : ''}`;
  } else if (run.mode === 'consensus' && run.consensus) {
    const c = run.consensus;
    $('detail-eyebrow').textContent = t('run.eyebrow.consensus');
    const roundSummary = c.currentRound
      ? t('run.roundSummary', { round: c.currentRound, max: c.maxRounds, versions: tn('run.versions', c.plans.length) })
      : c.stage === 'clarifying'
        ? t('run.clarifying', { turn: c.clarify?.agentTurns ?? 0, max: c.clarify?.maxTurns ?? 5 })
        : t('run.drafting');
    const callsText = t('run.calls', { used: run.callsUsed ?? 0, budget: run.maxModelCalls ? run.maxModelCalls : t('run.noBudget') });
    $('run-status').textContent = roundSummary + ' · ' + callsText + (run.workspaceDrift ? ` · ${t('run.drift')}` : '');
  } else {
    $('detail-eyebrow').textContent = run.mode === 'review-revise'
      ? t('run.eyebrow.reviewRevise')
      : run.mode === 'review'
        ? t('run.eyebrow.review')
        : t('run.eyebrow.pipeline');
    $('run-status').textContent = (run.retryOf ? t('run.retryBranch') : '') + (run.workspaceDrift ? ` · ${t('run.driftShort')}` : '');
  }

  const linkedProjects = run.projects?.length ? run.projects : run.project ? [run.project] : [];
  $('linked-folder').hidden = linkedProjects.length === 0;
  if (linkedProjects.length) {
    $('linked-folder').textContent = linkedProjects.map(project => {
      const modeLabel = project.accessMode === 'live-readonly'
        ? t('folder.liveLabel')
        : tn('folder.refFiles', project.refs?.length ?? 0);
      const gitPart = project.git ? ` · git:${project.git.branch}@${project.git.commit}` : '';
      return linkedProjects.length > 1
        ? `${folderName(project.root)}: ${project.root} (${modeLabel}${gitPart})`
        : `${project.root} (${modeLabel}${gitPart})`;
    }).join(' | ');
  }

  const hasOwnedInterrupted = run.mode === 'consensus'
    ? findPausedConsensusItems(run).some(p => p.item.owned)
    : Boolean(run.steps?.[run.index]?.owned);
  const activeRunning = ['running', 'waiting', 'held', 'queued', 'awaiting-changes'].includes(run.state);
  $('stop').hidden = !activeRunning && !hasOwnedInterrupted;
  $('delete-run').hidden = ['running', 'queued'].includes(run.state) || hasOwnedInterrupted;
  $('flow-stop').hidden = $('stop').hidden;

  if (runView === 'flow') {
    // Flow shows all of this inside the map (status row, clarify and outcome panels); the List containers are retired.
    retireListContainers();
    if (renderFlow(run)) return;
  }
  renderListContainers(run);
  leaveFlow();

  // Tabs
  const tabsEl = $('detail-tabs');
  const contentEl = $('tab-content');
  const docs = collectComparableDocs(run);

  if (run.mode === 'implement' && run.implement) {
    const impl = run.implement;
    const tabDefs = [
      { id: 'impl', label: t('impl.tab.progress') },
      ...(impl.rounds?.some(r => r.diff) ? [{ id: 'code-diff', label: t('impl.tab.diff') }] : []),
      { id: 'impl-plan', label: t('impl.tab.plan', { version: impl.plan?.version ?? '' }) },
      ...(impl.report ? [{ id: 'impl-report', label: t('impl.tab.report') }] : []),
    ];
    if (!userPickedTab || !tabDefs.some(d => d.id === activeTab)) activeTab = 'impl';
    renderTabButtons(tabsEl, contentEl, tabDefs, id => { activeTab = id; userPickedTab = true; renderRun(currentRun); });
    const ctx = implCtx();
    // Gate rebuilds on a content signature so unrelated SSE refreshes never wipe merge previews, inputs, or diff fetches.
    const sig = activeTab === 'code-diff'
      ? `diff|${run.id}|${impl.rounds.map(r => r.diff?.patch?.hash ?? '').join(',')}|${getLanguage()}`
      : `impl|${activeTab}|${run.id}|${hashText(JSON.stringify({ state: run.state, impl, callsUsed: run.callsUsed, maxModelCalls: run.maxModelCalls }))}|${getLanguage()}`;
    if (contentEl.dataset.sig !== sig) {
      contentEl.dataset.sig = sig;
      if (activeTab === 'code-diff') contentEl.replaceChildren(buildDiffViewer(run, ctx));
      else if (activeTab === 'impl-plan') contentEl.replaceChildren(buildDocumentViewer({ key: `${run.id}:impl-plan`, kind: 'plan', title: t('plan.finalTitle', { version: impl.plan?.version ?? '' }), subtitle: `sha256:${String(impl.plan?.hash ?? '').slice(0, 10)}`, text: impl.plan?.text ?? '', filename: 'settled-plan.md' }));
      else if (activeTab === 'impl-report') contentEl.replaceChildren(buildDocumentViewer({ key: `${run.id}:impl-report`, kind: 'report', title: t('impl.report'), text: impl.report, filename: 'implementation-report.md', exportSpec: { kind: 'implementation-report', defaultFile: 'implementation-report.md', heading: t('impl.report') } }));
      else contentEl.replaceChildren(buildImplementTimeline(run, ctx));
    }
    return;
  }
  const runSig = hashText(JSON.stringify({ ...run, live: undefined }));
  if (run.mode === 'consensus' && run.consensus) {
    const c = run.consensus;
    const hasPlans = c.plans.length > 0;
    const tabDefs = [
      ...(hasPlans ? [{ id: 'plan', label: c.settledPlan ? t('tab.settledPlan', { version: c.settledPlan.version }) : t('tab.currentPlan', { version: c.plans.at(-1).version }) }] : []),
      ...(c.brief ? [{ id: 'brief', label: t('tab.brief') }] : []),
      { id: 'report', label: t('tab.report') },
      { id: 'timeline', label: t('tab.timeline', { count: c.rounds.length || 0 }) },
      ...(docs.length >= 2 ? [{ id: 'diff', label: t('tab.planDiff') }] : []),
      ...(c.settledPlan && implEnabled ? [{ id: 'implement', label: t('impl.entry.tab') }] : []),
    ];

    const unfinished = !['completed', 'settled'].includes(run.state) && c.stage !== 'settled';
    const roundChanged = lastRoundSeen.id === run.id && lastRoundSeen.round !== c.currentRound;
    if (unfinished && (prevId !== run.id || roundChanged)) {
      // Opening a run, or a new active round: go to the Round Timeline.
      activeTab = 'timeline';
      userPickedTab = false;
    }
    lastRoundSeen = { id: run.id, round: c.currentRound };
    if (!userPickedTab || !tabDefs.some(t => t.id === activeTab)) {
      if (['running', 'queued', 'waiting', 'held', 'failed'].includes(run.state)) {
        activeTab = 'timeline';
      } else if (prevState === 'running' || !activeTab) {
        activeTab = hasPlans ? 'plan' : 'report';
      }
      if (!tabDefs.some(t => t.id === activeTab)) activeTab = tabDefs[0].id;
    }

    renderTabButtons(tabsEl, contentEl, tabDefs, id => { activeTab = id; userPickedTab = true; renderRun(currentRun); });

    const consensusSig = activeTab === 'implement'
      ? `implement|${run.id}|${c.settledPlan?.hash ?? ''}|${implDrafts.get(`entry:${run.id}`) ? 1 : 0}|${implEnabled ? 1 : 0}|${knownRuns.filter(r => r.planOf === run.id).map(r => `${r.id}:${r.state}`).join(',')}|${getLanguage()}`
      : `consensus|${activeTab}|${run.id}|${activeTab === 'plan' ? (selectedPlanVersion ?? '') : ''}|${runSig}|${getLanguage()}`;
    if (contentEl.dataset.sig === consensusSig) {
      scrollToFocus(run);
      return;
    }
    contentEl.dataset.sig = consensusSig;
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
          const opt = el('option', `v${p.version}${c.settledPlan?.version === p.version ? ` (${t('plan.settled')})` : ''} · ${p.source}`);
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
          kind: 'plan',
          title: c.settledPlan?.version === chosenPlan.version
            ? t('plan.finalTitle', { version: chosenPlan.version })
            : t('plan.draftTitle', { version: chosenPlan.version }),
          subtitle: `sha256:${chosenPlan.hash.slice(0, 10)}`,
          text: chosenPlan.text,
          filename: `settled-plan-v${chosenPlan.version}.md`,
          headerExtra: verSelect,
          exportSpec: {
            kind: 'plan-version',
            version: chosenPlan.version,
            defaultFile: 'settled-plan.md',
            heading: t('plan.saveHeading', { version: chosenPlan.version }),
          },
        }),
      );
    } else if (activeTab === 'brief' && c.brief) {
      contentEl.append(
        buildDocumentViewer({
          key: `${run.id}:brief`,
          kind: 'brief',
          title: t('brief.title'),
          subtitle: `sha256:${c.brief.hash.slice(0, 10)}`,
          text: c.brief.text,
          filename: 'requirements-brief.md',
        }),
      );
      if (c.clarify?.transcript?.length) contentEl.append(buildClarifyTranscript(c.clarify, t('clarify.transcript')));
    } else if (activeTab === 'report') {
      contentEl.append(
        buildDocumentViewer({
          key: `${run.id}:report`,
          kind: 'report',
          translatable: Boolean(c.report),
          title: t('report.title'),
          subtitle: tn('report.peers', c.reviewers.length),
          text: c.report || t('report.pending'),
          filename: 'consensus-findings-report.md',
          exportSpec: {
            kind: 'consensus-report',
            defaultFile: 'consensus-findings-report.md',
            heading: t('report.saveHeading'),
          },
        }),
      );
    } else if (activeTab === 'diff') {
      contentEl.append(buildDiffPanel(run));
    } else if (activeTab === 'implement') {
      contentEl.append(buildImplementEntry(run));
    } else {
      contentEl.append(buildConsensusTimeline(run));
    }
  } else {
    const tabDefs = [
      { id: 'steps', label: t('tab.steps', { count: run.steps?.length ?? 0 }) },
      ...(docs.length >= 2 ? [{ id: 'diff', label: t('tab.compareDiff') }] : []),
    ];
    if (!tabDefs.some(t => t.id === activeTab)) activeTab = 'steps';
    renderTabButtons(tabsEl, contentEl, tabDefs, id => { activeTab = id; userPickedTab = true; renderRun(currentRun); });
    const classicSig = `classic|${activeTab}|${run.id}|${runSig}|${getLanguage()}`;
    if (contentEl.dataset.sig !== classicSig) {
      contentEl.dataset.sig = classicSig;
      contentEl.replaceChildren(activeTab === 'diff' ? buildDiffPanel(run) : buildClassicStepsView(run));
    }
  }
  scrollToFocus(run);
}

// When a run is opened, its active round changes or a new decision appears, bring that card into view once.
function scrollToFocus(run) {
  const decision = document.querySelector('#tab-content [data-needs-decision]');
  const sig = `${run.consensus?.currentRound ?? run.index ?? 0}|${decision?.dataset.itemKey ?? ''}|${run.state === 'completed' ? 'done' : ''}`;
  if (lastFocus.get(run.id) === sig) return;
  lastFocus.set(run.id, sig);
  const target = decision ?? document.querySelector('#tab-content [data-active-round]');
  if (!target || run.state === 'completed') return;
  requestAnimationFrame(() => target.scrollIntoView({ behavior: 'smooth', block: 'center' }));
}

const historyRows = new Map(); // run id -> row element (reconciled by id so focus and an open editor survive refreshes)
let historyLoaded = false;
let editingHistoryId = null;

async function renameRun(id, title) {
  const run = await api(`/runs/${id}`, { title }, 'PATCH');
  if (id === currentId) currentRun = run;
  await refresh();
  return run;
}

function historyMeta(entry) {
  if (entry.mode === 'implement') {
    const [key] = implementBadge(entry);
    return `${t('history.implement')} · ${key ? t(key) : stateLabel(entry.state)}${entry.implement?.branch ? ` · ${entry.implement.branch}` : ''}`;
  }
  return entry.mode === 'consensus'
    ? (entry.consensus?.outcome === 'settled'
        ? `${t('verdict.settledLabel')} · R${entry.consensus.round}`
        : t('history.consensus', { state: stateLabel(entry.state) }))
    : stateLabel(entry.state);
}

function createHistoryRow(entry) {
  const row = el('div', null, 'history-row');
  const btn = el('button', null, 'history-item');
  btn.type = 'button';
  btn.append(el('span', null, 'history-title'), el('span', null, 'history-meta'));
  btn.onclick = async () => { if (await leaveSettingsIfAllowed()) show(row.dataset.runId); };
  const rename = el('button', '✎', 'icon-btn history-rename');
  rename.type = 'button';
  rename.onclick = () => startHistoryRename(row);
  row.append(btn, rename);
  row.dataset.runId = entry.id;
  return row;
}

function applyHistoryFilter() {
  const query = ($('history-filter')?.value ?? '').trim().toLowerCase();
  for (const row of historyRows.values()) {
    const title = row.querySelector('.history-title')?.textContent?.toLowerCase() ?? '';
    const meta = row.querySelector('.history-meta')?.textContent?.toLowerCase() ?? '';
    row.hidden = Boolean(query && !title.includes(query) && !meta.includes(query));
  }
}
$('history-filter')?.addEventListener('input', applyHistoryFilter);

function updateHistoryRow(row, entry, activeId) {
  row.classList.toggle('history-child', Boolean(entry.planOf || entry.retryOf));
  const btn = row.querySelector('.history-item');
  btn.setAttribute('aria-current', String(entry.id === activeId));
  if (editingHistoryId !== entry.id) {
    const title = btn.querySelector('.history-title');
    if (title.textContent !== entry.title) title.textContent = entry.title;
    title.title = entry.title;
  }
  const meta = btn.querySelector('.history-meta');
  const text = historyMeta(entry);
  if (meta.textContent !== text) meta.textContent = text;
  const rename = row.querySelector('.history-rename');
  rename.title = t('run.rename');
  rename.setAttribute('aria-label', `${t('run.rename')}: ${entry.title}`);
}

// Inline rename inside the history item: Enter/Save commits, Esc/Cancel/blur-outside cancels.
function startHistoryRename(row) {
  const id = row.dataset.runId;
  if (editingHistoryId) return;
  editingHistoryId = id;
  const btn = row.querySelector('.history-item');
  const renameBtn = row.querySelector('.history-rename');
  const original = btn.querySelector('.history-title').textContent;
  const input = el('input', null, 'history-rename-input');
  input.type = 'text';
  input.maxLength = 120;
  input.value = original;
  input.setAttribute('aria-label', t('run.renameLabel'));
  const saveBtn = el('button', t('common.save'), 'small-btn primary');
  saveBtn.type = 'button';
  const cancelBtn = el('button', t('common.cancel'), 'small-btn');
  cancelBtn.type = 'button';
  const actions = el('div', null, 'history-rename-actions');
  actions.append(saveBtn, cancelBtn);
  const error = el('p', null, 'field-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  row.classList.add('is-editing');
  row.replaceChildren(input, actions, error);
  input.focus();
  input.select();
  let saving = false;
  const finish = (focusBack = true) => {
    if (editingHistoryId !== id) return;
    editingHistoryId = null;
    row.classList.remove('is-editing');
    row.replaceChildren(btn, renameBtn);
    void refresh().catch(report);
    if (focusBack) renameBtn.focus();
  };
  const commit = async () => {
    if (saving) return;
    const value = input.value.trim();
    if (!value || value === original) {
      finish();
      return;
    }
    saving = true;
    input.disabled = saveBtn.disabled = cancelBtn.disabled = true;
    try {
      await renameRun(id, value);
      finish();
    } catch (failure) {
      saving = false;
      input.disabled = saveBtn.disabled = cancelBtn.disabled = false;
      error.textContent = failure.message;
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
    }
  };
  saveBtn.onclick = () => void commit();
  cancelBtn.onclick = () => finish(true);
  row.addEventListener('focusout', event => {
    if (saving) return;
    if (event.relatedTarget && row.contains(event.relatedTarget)) return;
    finish(false);
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void commit();
    }
  });
}

function renderHistoryStatus(kind, message) {
  const container = $('history');
  for (const node of container.querySelectorAll('.history-empty')) node.remove();
  const note = el('p', message, 'history-empty');
  note.dataset.kind = kind;
  if (kind === 'error') {
    note.setAttribute('role', 'alert');
    const retry = el('button', t('common.retry'), 'small-btn');
    retry.type = 'button';
    retry.onclick = () => void refresh().catch(report);
    note.append(' ', retry);
  } else note.setAttribute('role', 'status');
  container.append(note);
}

function reconcileHistory(history, activeId) {
  const container = $('history');
  const filterInput = $('history-filter');
  if (filterInput) filterInput.hidden = history.length < 4;
  for (const node of container.querySelectorAll('.history-empty')) node.remove();
  const seen = new Set();
  let previous = null;
  for (const entry of history) {
    let row = historyRows.get(entry.id);
    if (!row) {
      row = createHistoryRow(entry);
      historyRows.set(entry.id, row);
    }
    if (editingHistoryId !== entry.id) updateHistoryRow(row, entry, activeId);
    const expected = previous ? previous.nextSibling : container.firstChild;
    if (expected !== row) container.insertBefore(row, expected);
    previous = row;
    seen.add(entry.id);
  }
  for (const [id, row] of historyRows) {
    if (seen.has(id)) continue;
    row.remove();
    historyRows.delete(id);
    if (editingHistoryId === id) editingHistoryId = null;
  }
  if (!history.length) renderHistoryStatus('empty', t('history.empty'));
  applyHistoryFilter();
}

// Returns true when the data was applied (a newer refresh or a view change makes an older one a no-op).
async function refresh() {
  const id = currentId;
  const next = ++generation;
  let history;
  let run = null;
  try {
    [history, run] = await Promise.all([api('/runs'), id ? api('/runs/' + id).catch(error => { if (error.status === 404) return 'gone'; throw error; }) : null]);
  } catch (error) {
    if (next === generation && !historyLoaded) renderHistoryStatus('error', t('history.loadFailed'));
    throw error;
  }
  if (next !== generation || currentId !== id) return false;
  historyLoaded = true;
  updateBusyIndicator(history);
  knownRunIds = new Set(history.map(entry => entry.id));
  knownRuns = history;
  reconcileHistory(history, id);
  if (run === 'gone') {
    // The run was deleted elsewhere: history is already reconciled; go to the composer with a message.
    show(null);
    notice(t('run.gone'));
    return true;
  }
  if (run) renderRun(run);
  return true;
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    void refresh().then(applied => { if (applied && connectionStale && connectionKey === 'conn.connected') markStale(false); }).catch(report);
  }, 140);
}

function show(id) {
  $('settings-view').hidden = true;
  currentId = id;
  if (!id) {
    currentRun = null;
    leaveFlow(); // New Run, the brand link and Delete must not leave .flow-active or full screen behind
  }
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

async function leaveSettingsIfAllowed() {
  if ($('settings-view').hidden || !settingsView.isDirty()) return true;
  return confirmDialog({ body: t('s.unsavedLeave'), danger: true });
}

// Event Listeners
$('brand-home').onclick = async event => {
  event.preventDefault();
  if (await leaveSettingsIfAllowed()) show(null);
};
$('new-run').onclick = async () => {
  if (await leaveSettingsIfAllowed()) show(null);
};
$('refresh-providers').onclick = async () => {
  try {
    await refreshCapabilities();
    if ($('prereq-details').open) mountPrereq();
  } catch (error) {
    report(error);
  }
};

// ---- Interface language (English / Burmese) ----
let uiReady = false;

let languageChosenThisPage = false;

async function changeLanguage(lang, { persist = true } = {}) {
  languageChosenThisPage = true;
  setLanguage(lang); // repaints through refreshLanguageUi and caches the choice for first paint
  if (!persist) return;
  try {
    // Fold only this one value into the saved settings (unsaved edits in the Settings page are untouched).
    const fresh = (await api('/settings')).settings;
    if (fresh.defaults.uiLanguage === lang) return;
    fresh.defaults.uiLanguage = lang;
    const saved = await api('/settings', fresh, 'PUT');
    appSettings = saved.settings;
    appDefaults = saved.settings.defaults;
    implEnabled = Boolean(saved.settings.implementation?.enabled);
  } catch (error) {
    report(error);
  }
}

function refreshLanguageUi() {
  applyStaticTranslations(document);
  for (const button of document.querySelectorAll('.lang-btn')) {
    button.setAttribute('aria-pressed', String(button.dataset.lang === getLanguage()));
  }
  if (!uiReady) return;
  // Typed clarify answers and briefs live in clarifyDrafts, so the re-render below restores them.
  relabelProviders();
  applyDefaultLabels();
  applyComposerMode(); // start button, estimate and summaries
  updateRefsSummary();
  updateFolderSummary();
  paintFolderMeta();
  folderRows.relabel();
  runGraphPanel.repaint();
  formGraphPanel.repaint();
  if (!$('settings-view').hidden) settingsView.render();
  $('working-bar').dataset.key = '';
  $('unresolved-panel').dataset.key = '';
  delete $('clarify-panel').dataset.sig;
  void refresh().catch(report);
}
onLanguageChange(refreshLanguageUi);
for (const button of document.querySelectorAll('.lang-btn')) {
  button.onclick = () => void changeLanguage(button.dataset.lang);
}

const settingsView = createSettingsView({
  api,
  root: $('settings-view'),
  notice,
  getCapabilities: () => capabilities,
  onChange: () => refreshCapabilities().catch(report),
  onLanguage: lang => changeLanguage(lang),
});
$('open-settings').onclick = async () => {
  currentId = null;
  currentRun = null;
  for (const item of document.querySelectorAll('#history .history-item[aria-current]')) item.removeAttribute('aria-current');
  leaveFlow();
  $('composer').hidden = true;
  $('detail').hidden = true;
  $('settings-view').hidden = false;
  notice();
  try {
    await settingsView.load();
  } catch (error) {
    report(error);
  }
};
$('clarify-first').addEventListener('change', () => applyComposerMode());
$('create').addEventListener('input', () => updateEstimate());
$('create').addEventListener('change', () => updateEstimate());

$('stop').onclick = () => void mutate('/stop');
$('add-round-btn').onclick = () => void addRound();
for (const button of document.querySelectorAll('.jump-outcome')) {
  button.onclick = () => {
    if (currentRun?.mode === 'consensus' && activeTab !== 'timeline') {
      activeTab = 'timeline';
      userPickedTab = true;
      renderRun(currentRun);
    }
    document.getElementById('list-outcome-actions')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
}
$('finalize-btn').onclick = () => void acceptFinal();
$('budget-accept-btn').onclick = () => void acceptBudget();
$('budget-continue-btn').onclick = () => void continueBudget($('budget-raise').value);
$('delete-run').onclick = async () => {
  if (!currentId || !(await confirmDialog({ body: t('confirm.deleteRun'), danger: true }))) return;
  const deletingId = currentId;
  try {
    await api(`/runs/${deletingId}/delete`, {});
    show(null);
  } catch (error) {
    report(error);
  }
};

// Run details disclosure: the full title, the task and the linked folders (touch and keyboard reachable).
$('run-details-toggle').onclick = () => {
  const open = $('run-details').hidden;
  $('run-details').hidden = !open;
  $('run-details-toggle').setAttribute('aria-expanded', String(open));
};
// The full-screen title bar shows one line; activating it expands the whole title in place.
$('flow-titlebar-title').onclick = () => {
  const expanded = $('flow-titlebar-title').getAttribute('aria-expanded') !== 'true';
  $('flow-titlebar-title').setAttribute('aria-expanded', String(expanded));
};

// Rename: pencil next to the title opens an inline field; Enter saves, Esc cancels and returns focus to the pencil.
function closeRenameForm({ focusBack = true } = {}) {
  $('rename-form').hidden = true;
  $('rename-feedback').hidden = true;
  $('rename-input').removeAttribute('aria-invalid');
  $('rename-run').hidden = false;
  if (focusBack) $('rename-run').focus();
}
$('rename-run').onclick = () => {
  if (!currentRun) return;
  $('rename-input').value = currentRun.title;
  $('rename-form').hidden = false;
  $('rename-run').hidden = true;
  $('rename-input').focus();
  $('rename-input').select();
};
$('rename-cancel').onclick = () => closeRenameForm();
$('rename-input').onkeydown = event => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  closeRenameForm();
};
$('rename-form').onsubmit = async event => {
  event.preventDefault();
  const id = currentId;
  const value = $('rename-input').value.trim();
  if (!value || value === currentRun?.title) {
    closeRenameForm();
    return;
  }
  $('rename-input').disabled = true;
  try {
    await renameRun(id, value);
    $('rename-input').disabled = false;
    closeRenameForm();
  } catch (error) {
    $('rename-input').disabled = false;
    $('rename-feedback').textContent = error.message;
    $('rename-feedback').hidden = false;
    $('rename-input').setAttribute('aria-invalid', 'true');
    $('rename-input').setAttribute('aria-describedby', 'rename-feedback');
    $('rename-input').focus();
  }
};

$('view-list').onclick = () => setRunView('list');
$('view-flow').onclick = () => setRunView('flow');
syncViewToggle();

$('export-cancel').onclick = () => {
  $('export-modal').hidden = true;
  if (!flowActive) return;
  placeExportForm();
  if (exportOpener?.isConnected) exportOpener.focus();
};
$('output-subfolder').onclick = async () => {
  if (!localFolder) { notice(t('output.needFolder')); return; }
  const name = await confirmDialog({ promptLabel: t('output.subfolderPrompt'), promptDefault: 'new-project-plan' });
  if (!name || !name.trim()) return;
  const clean = name.trim().replace(/^\/+|\/+$/g, '');
  if (clean.split('/').some(part => !part || part === '..')) { notice(t('output.badSubfolder')); return; }
  $('output-root').value = `${localFolder.replace(/\/+$/, '')}/${clean}`;
  if (!$('output-file').value.trim()) $('output-file').value = 'plan.md';
};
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
      if (err.status === 409 && err.payload?.missingRoot) {
        if (!(await confirmDialog({ body: t('confirm.createFolder', { message: err.message }) }))) return;
        payload.createRoot = true;
        try {
          saved = await api(`/runs/${currentId}/export`, payload);
        } catch (retryErr) {
          if (!(retryErr.status === 409 && retryErr.payload?.exists)) throw retryErr;
          if (!(await confirmDialog({ body: t('confirm.overwrite', { message: retryErr.message }), danger: true }))) return;
          saved = await api(`/runs/${currentId}/export`, { ...payload, overwrite: true });
        }
      } else if (err.status === 409 && err.payload?.exists) {
        if (!(await confirmDialog({ body: t('confirm.overwrite', { message: err.message }), danger: true }))) return;
        saved = await api(`/runs/${currentId}/export`, { ...payload, overwrite: true });
      } else {
        throw err;
      }
    }
    $('export-feedback').textContent = t('export.saved', { path: saved.path, bytes: saved.bytes });
    $('export-feedback').hidden = false;
  } catch (err) {
    $('export-feedback').textContent = err.message;
    $('export-feedback').hidden = false;
  }
};

// Text the app put in a box from folder suggestions; anything else in the box is the user's and is never replaced silently.
const autoFilled = { request: '', context: '' };

function fillBox(id, text) {
  const box = $(id);
  const current = box.value.trim();
  if (current && current !== autoFilled[id]) return false;
  box.value = text;
  autoFilled[id] = text.trim();
  box.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
}

function applyPromptSuggestions(prompts) {
  const wrap = $('prompt-suggestions');
  const chips = $('prompt-chips');
  chips.replaceChildren();
  if (!prompts?.suggestions?.length) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const filledTask = fillBox('request', prompts.suggestions[0].task);
  const filledContext = prompts.context ? fillBox('context', prompts.context) : false;
  if (filledContext) $('context').closest('details')?.setAttribute('open', '');
  prompts.suggestions.forEach((suggestion, index) => {
    const chip = el('button', suggestion.label, 'small-btn prompt-chip');
    chip.type = 'button';
    chip.title = suggestion.task;
    if (index === 0 && filledTask) chip.classList.add('active');
    chip.setAttribute('aria-pressed', String(index === 0 && filledTask));
    chip.onclick = async () => {
      const current = $('request').value.trim();
      if (current && current !== autoFilled.request && !(await confirmDialog({ body: t('suggest.replaceConfirm') }))) return;
      autoFilled.request = '';
      fillBox('request', suggestion.task);
      for (const other of chips.children) {
        const isThis = other === chip;
        other.classList.toggle('active', isThis);
        other.setAttribute('aria-pressed', String(isThis));
      }
      $('request').focus();
    };
    chips.append(chip);
  });
  if (filledTask || filledContext) {
    notice(t('suggest.filled', { what: [filledTask && t('suggest.task'), filledContext && t('suggest.notes')].filter(Boolean).join(t('suggest.join')) }));
  }
}

function paintFolderMeta() {
  const result = localFolderMeta;
  if (!result) return;
  $('folder-status').textContent = folderStatusText(result);
  $('folder-git').hidden = !result.git;
  if (result.git) $('folder-git').textContent = gitText(result.git);
}

function clearInspectedFolder() {
  folderRequest += 1;
  localFolder = undefined;
  localFolderMeta = undefined;
  $('prompt-suggestions').hidden = true;
  $('folder-meta').hidden = true;
  $('workspace-access-box').hidden = true;
  $('folder-files').hidden = true;
  $('clear-folder').hidden = true;
  $('reference-files').replaceChildren();
  applyComposerMode();
  updateFolderSummary();
}

folderRows = createFolderRows({
  container: $('extra-folders'),
  addButton: $('add-folder'),
  api,
  notice,
  report,
  onChange: () => updateFolderSummary(),
});

function updateFolderSummary() {
  const count = (localFolder ? 1 : 0) + folderRows.inspected().length;
  formGraphPanel.showFolders([localFolder, ...folderRows.inspected().map(row => row.root())]);
  $('folder-summary').textContent = count > 1 ? t('folders.summary.linked', { count }) : t('folders.summary.optional');
}

$('folder-path').oninput = clearInspectedFolder;
$('clear-folder').onclick = () => {
  $('folder-path').value = '';
  clearInspectedFolder();
};

$('browse-folder').onclick = async () => {
  const pathVal = $('folder-path').value.trim();
  if (!pathVal) return notice(t('err.folderPathRequired'));
  const reqId = ++folderRequest;
  notice();
  const button = $('browse-folder');
  const startedAt = Date.now();
  button.disabled = true;
  button.classList.add('is-busy');
  button.textContent = t('folders.inspecting');
  $('folder-status').textContent = t('folders.reading');
  $('folder-status').setAttribute('role', 'status');
  $('folder-meta').hidden = false;
  const ticker = setInterval(() => {
    $('folder-status').textContent = t('folders.readingSeconds', { seconds: Math.round((Date.now() - startedAt) / 1000) });
  }, 1000);
  try {
    const result = await api('/local-files', { root: pathVal }).finally(() => {
      clearInterval(ticker);
      button.disabled = false;
      button.classList.remove('is-busy');
      button.textContent = t('folders.inspect');
    });
    if (reqId !== folderRequest) return;
    localFolder = result.root;
    localFolderMeta = result;
    $('folder-path').value = result.root;
    $('clear-folder').hidden = false;

    $('folder-meta').hidden = false;
    paintFolderMeta();
    updateFolderSummary();

    const warnings = result.customizations?.warnings ?? [];
    $('folder-warnings').hidden = warnings.length === 0;
    $('folder-warnings').textContent = warnings.join(' ');
    $('trust-hooks-wrap').hidden = !result.customizations?.agyWorkspaceHooks;
    $('trust-workspace-hooks').checked = false;

    $('workspace-access-box').hidden = false;
    $('folder-files').hidden = result.files.length === 0;
    applyPromptSuggestions(result.prompts);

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

    const placeholder = el('option', t('localsrc.choose'));
    placeholder.dataset.i18n = 'localsrc.choose';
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
    updateFolderSummary();
    $('folder-path').removeAttribute('aria-invalid');
    $('folder-path').removeAttribute('aria-describedby');
  } catch (error) {
    if (reqId !== folderRequest) return;
    // The failure belongs to the folder control: shown beside it, described by it, and the typed path is kept.
    $('folder-status').textContent = error.message;
    $('folder-status').setAttribute('role', 'alert');
    $('folder-meta').hidden = false;
    $('folder-path').setAttribute('aria-invalid', 'true');
    $('folder-path').setAttribute('aria-describedby', 'folder-status');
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

// Submit feedback lives next to Start; the failing control is marked invalid, described by it, and focused (its disclosure is opened first).
function clearStartFeedback() {
  $('start-feedback').hidden = true;
  $('start-feedback').textContent = '';
  for (const node of $('create').querySelectorAll('[aria-invalid="true"]')) {
    node.removeAttribute('aria-invalid');
    node.removeAttribute('aria-describedby');
  }
}

function showStartError(error) {
  const feedback = $('start-feedback');
  feedback.textContent = error?.message || String(error);
  feedback.hidden = false;
  const target = typeof error?.field === 'string' ? $(error.field) : error?.field;
  if (!target) return;
  for (let parent = target.closest('details'); parent; parent = parent.parentElement?.closest('details')) parent.open = true;
  target.setAttribute('aria-invalid', 'true');
  target.setAttribute('aria-describedby', 'start-feedback');
  target.focus({ preventScroll: false });
}

// Native validation can flag a control inside a closed disclosure: open it so the browser can show and focus the control.
$('create').addEventListener('invalid', event => {
  for (let parent = event.target.closest?.('details'); parent; parent = parent.parentElement?.closest('details')) parent.open = true;
}, true);

let submitting = false;
$('create').onsubmit = async event => {
  event.preventDefault();
  if (submitting) return; // one submission path: a repeat while the request or a confirmation is open does nothing
  submitting = true;
  $('start').disabled = true;
  notice();
  clearStartFeedback();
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
    const projectFields = projectsPayload(project, folderRows.projects());
    const overrides = validatedRunSettings();

    if (useLink && !project) throw fieldError(t('err.inspectFirst'), 'folder-path');
    const localSource = useLink ? $('local-source').value : undefined;
    if (useLink && !localSource) throw fieldError(t('err.chooseMarkdown'), 'local-source');

    let payload;
    if (strategy === 'consensus') {
      const authorProv = $('consensus-author-provider').value;
      if (!authorProv) throw fieldError(t('err.selectAuthor'), 'consensus-author-provider');
      const authorChoice = authorPicker ? authorPicker.getValue() : {};
      const checkedBoxes = [...$('reviewer-slots').querySelectorAll('input[type="checkbox"]:checked')];
      if (!checkedBoxes.length) throw fieldError(t('err.selectReviewer'), $('reviewer-slots').querySelector('input[type="checkbox"]:not(:disabled)'));
      const reviewers = checkedBoxes.map(cb => {
        const provider = cb.dataset.provider;
        const choice = reviewerPickers.get(provider)?.getValue() ?? {};
        return { provider, ...choice };
      });
      payload = {
        mode: 'consensus',
        ...projectFields,
        localSource,
        source: existing && !localSource ? $('source').value : undefined,
        prompt: existing ? $('instructions').value : $('request').value,
        context: $('context').value,
        author: { provider: authorProv, ...authorChoice },
        reviewers,
        maxRounds: Number($('max-rounds').value) || 3,
        ...(!existing && $('clarify-first').checked ? { clarify: true, clarifyTurns: Number($('clarify-turns').value) || appLimits.clarifyMaxTurns } : {}),
        ...($('model-call-budget').value.trim() !== '' ? { maxModelCalls: runBudgetValue() } : {}),
      };
    } else {
      const classicStep = idx => {
        const provider = $('provider-' + idx).value;
        if (!provider) throw fieldError(t('err.selectStepProvider'), 'provider-' + idx);
        const choice = classicPickers[idx]?.getValue() ?? {};
        return { provider, ...choice };
      };
      const mode = selectedClassicMode();
      payload = existing
        ? {
            mode,
            ...projectFields,
            localSource,
            source: localSource ? undefined : $('source').value,
            prompt: $('instructions').value,
            context: $('context').value,
            steps: mode === 'review-revise' ? [classicStep(1), classicStep(2)] : [classicStep(1)],
          }
        : {
            mode: 'workflow',
            ...projectFields,
            prompt: $('request').value,
            context: $('context').value,
            steps: classicRoles.map((_, i) => classicStep(i)),
          };
    }

    if (overrides) payload.overrides = overrides;
    const outputRoot = $('output-root').value.trim();
    if (outputRoot) payload.output = { root: outputRoot, file: $('output-file').value.trim() || 'plan.md' };

    // Unverified custom agents / API providers must be confirmed (exact command or destination host) before first use.
    const chosen = strategy === 'consensus' ? [payload.author, ...payload.reviewers] : payload.steps;
    const chosenIds = new Set(chosen.map(item => item.provider));
    const unconfirmed = capabilities.filter(c => chosenIds.has(c.provider) && ['custom', 'api'].includes(c.kind) && c.confirmed === false);
    if (unconfirmed.length) {
      if (!(await confirmUnverified(api, unconfirmed))) return;
      await refreshCapabilities({ preserveForm: true });
    }
    const estimate = updateEstimate();
    if (estimate.perToken && !(await confirmDialog({ body: t('confirm.startRun', { estimate: describeEstimate(estimate, id => names[id] ?? id) }) }))) return;

    const run = await api('/runs', payload);
    show(run.id);
  } catch (error) {
    showStartError(error);
  } finally {
    submitting = false;
    $('start').disabled = false;
  }
};

// ---- Live stream patching (shared by the List and Flow views) ----
const streamBuffer = new Map(); // `${runId}|${target}` -> { runId, target, stream }
let streamFrame = 0;

function flushStreams() {
  streamFrame = 0;
  const pending = [...streamBuffer.values()];
  streamBuffer.clear();
  for (const { runId, target, stream } of pending) {
    if (runId !== currentRun?.id) continue;
    const escaped = CSS.escape(target);
    if (stream.activity) {
      for (const actEl of document.querySelectorAll(`[data-stream-activity="${escaped}"]`)) actEl.textContent = stream.activity;
    }
    if (stream.model) {
      // Nodes that were not given a model show the one the provider reports serving.
      for (const modelEl of document.querySelectorAll(`[data-stream-model="${escaped}"]`)) {
        const catalog = capabilities.find(c => c.provider === modelEl.dataset.provider)?.models;
        const label = modelDisplay({ live: stream.model, models: catalog }).label || t('flow.model.cliDefault');
        if (modelEl.textContent !== label) modelEl.textContent = label;
      }
    }
    if (!stream.liveText) continue;
    for (const txtEl of document.querySelectorAll(`[data-stream-text="${escaped}"]`)) {
      const nearBottom = txtEl.scrollHeight - txtEl.scrollTop - txtEl.clientHeight < 48;
      txtEl.textContent = stream.liveText;
      if (nearBottom) txtEl.scrollTop = txtEl.scrollHeight;
    }
  }
}

// Live elapsed-time ticker
setInterval(() => {
  for (const node of document.querySelectorAll('[data-elapsed-since]')) {
    const started = Date.parse(node.dataset.elapsedSince);
    if (!Number.isNaN(started)) {
      node.textContent = formatDuration(Math.max(0, Date.now() - started));
    }
  }
}, 1000);

initLanguage(); // cached choice (localStorage) applies before the settings load
applyStaticTranslations(document);
for (const button of document.querySelectorAll('.lang-btn')) {
  button.setAttribute('aria-pressed', String(button.dataset.lang === getLanguage()));
}

async function init() {
  const previewShortcut = document.querySelector('.preview-shortcut');
  new IntersectionObserver(([end]) => {
    previewShortcut.hidden = end.isIntersecting;
  }).observe($('composer-end'));

  window.__commandCenterBooted = true;
  const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket');
  if (ticket) {
    history.replaceState(null, '', '/');
    try {
      ({ csrf } = await api('/login', { ticket }));
    } catch (error) {
      // A used or expired link: show the server's own message (it says how to get a new link).
      if (error?.status === 401) error.signInLink = true;
      throw error;
    }
    storeCsrf(csrf);
  } else {
    csrf = readCsrf();
    if (!csrf) throw Object.assign(new Error(t('err.notSignedIn')), { status: 401 });
    try {
      await api('/session');
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        storeCsrf(null);
        error.status = 401;
      }
      throw error;
    }
  }
  const [providersList, settings] = await Promise.all([api('/providers'), api('/settings')]);
  capabilities = providersList;
  appSettings = settings.settings;
  appDefaults = settings.settings.defaults;
  appLimits = settings.settings.limits ?? appLimits;
  implEnabled = Boolean(settings.settings.implementation?.enabled);
  // Saved settings are the source of truth for the language; the cache only covers the first paint.
  // A switch the user pressed while the page was still loading wins over the value fetched above.
  if (!languageChosenThisPage && appDefaults.uiLanguage && appDefaults.uiLanguage !== getLanguage()) setLanguage(appDefaults.uiLanguage);
  renderProviders();
  applyDefaults();
  applyComposerMode();
  updateRefsSummary();
  updateFolderSummary();
  renderHistoryStatus('loading', t('history.loading'));
  await refresh();
  uiReady = true;
  $('start').disabled = false;

  connectStream();
}

// The event stream: EventSource cannot send the CSRF header, so each connection uses a fresh single-use stream token
// from an authenticated POST. Reconnects are driven here (not by EventSource) so each one gets a new token.
let reconnectTimer = null;
let retryTimer = null;
let missedWhileDown = false;
function connectStream() {
  clearTimeout(retryTimer);
  retryTimer = null;
  const retry = () => {
    missedWhileDown = true;
    // Only show "Reconnecting" if the stream is not back within 3 s.
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        markStale(true);
        setConnection('conn.reconnecting');
      }, 3000);
    }
    if (!retryTimer) retryTimer = setTimeout(connectStream, 1500);
  };
  api('/events/token', {}).then(({ token }) => {
    const stream = new EventSource('/api/events?token=' + encodeURIComponent(token));
    // A reconnect shares the 140 ms refresh debounce with ordinary update events; the stale marker clears after the data does.
    stream.onopen = () => {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      setConnection('conn.connected');
      if (connectionStale || missedWhileDown) scheduleRefresh();
      missedWhileDown = false;
    };
    stream.onerror = () => {
      stream.close();
      retry();
    };
    stream.onmessage = () => scheduleRefresh();
    stream.addEventListener('stream', event => {
      try {
        const data = JSON.parse(event.data);
        if (!currentRun || data.id !== currentRun.id) return;
        currentRun.live = currentRun.live || {};
        currentRun.live[data.target] = data.stream;
        // DOM writes are coalesced per (run, target) into one animation frame.
        streamBuffer.set(`${data.id}|${data.target}`, { runId: data.id, target: data.target, stream: data.stream });
        if (!streamFrame) streamFrame = requestAnimationFrame(flushStreams);
      } catch {}
    });
  }, retry);
}

void init().catch(error => {
  setConnection('conn.notConnected');
  if (error?.status === 401 && !error.signInLink) {
    report(new Error(t('err.notSignedIn')));
    return;
  }
  report(error);
});
