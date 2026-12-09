// Settings view + the confirmation dialog for unverified providers. DOM only; all validation is server-side.
import { en, getLanguage, my, t, tk } from './i18n.js';
import { classLabel, toolClasses, toolOptions } from './run-settings.js';
import { confirmDialog } from './confirm-dialog.js';
import { renderPrerequisites } from './prereq-view.js';

const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const builtinMeta = {
  claude: { name: 'Claude Code', key: 'ANTHROPIC_API_KEY', url: 'ANTHROPIC_BASE_URL' },
  codex: { name: 'Codex', key: 'OPENAI_API_KEY', url: 'OPENAI_BASE_URL', bestEffortUrl: true },
  agy: { name: 'Antigravity (agy)', apiKey: false },
};

/** Capability matrix table (plan §1): one row per feature with its state and, when off, the server's reason. */
export function platformMatrix(info) {
  const table = el('table', null, 'platform-matrix');
  const head = el('tr');
  head.append(el('th', t('s.platform.capability')), el('th', t('s.platform.state')));
  const thead = el('thead');
  thead.append(head);
  const tbody = el('tbody');
  for (const cap of info.capabilities) {
    const row = el('tr', null, cap.allowed ? 'cap-on' : 'cap-off');
    row.dataset.capability = cap.id;
    const cell = el('td');
    const label = cap.allowed ? t(cap.verified ? 's.platform.on' : 's.platform.onUnverified') : t('s.platform.off');
    cell.append(el('span', label, 'cap-state ' + (cap.allowed ? 'ok' : 'warn')));
    if (!cap.allowed) {
      cell.append(el('code', cap.code, 'cap-code'));
      cell.append(el('p', cap.reason, 'help'));
      if (cap.unlockedBy) cell.append(el('p', t('s.platform.unlock', { step: cap.unlockedBy }), 'help'));
    }
    row.append(el('td', t(`s.platform.cap.${cap.id}`)), cell);
    tbody.append(row);
  }
  table.append(thead, tbody);
  return table;
}

const envNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** A container that fetches GET /api/prerequisites and renders the panel, with a re-check button. */
export function prereqMount(api, { compact = false } = {}) {
  const box = el('div', null, 'prereq-mount');
  const status = el('p', t('prereq.loading'), 'help');
  status.setAttribute('role', 'status');
  const recheck = el('button', t('prereq.recheck'), 'small-btn');
  recheck.type = 'button';
  const body = el('div');
  const load = async () => {
    recheck.disabled = true;
    status.textContent = t('prereq.loading');
    status.hidden = false;
    try {
      const info = await api('/prerequisites');
      body.replaceChildren(renderPrerequisites(info, { compact }));
      status.hidden = true;
    } catch (error) {
      status.textContent = t('prereq.failed', { error: error.message });
    } finally {
      recheck.disabled = false;
    }
  };
  recheck.onclick = load;
  box.append(status, body, recheck);
  box.load = load;
  load();
  return box;
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

function quoteArg(arg) {
  return /^[A-Za-z0-9_\/.:=@%+{}-]+$/.test(arg) ? arg : "'" + arg.replace(/'/g, "'\\''") + "'";
}

// Pure check mirroring src/settings.js (the server stays authoritative). Returns { key: message } for invalid fields.
export function limitErrors(limits, bounds, settingsDefaults = {}) {
  const errors = {};
  for (const [key, spec] of Object.entries(bounds)) {
    const value = limits[key];
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
      errors[key] = t('s.err.whole', { min: spec.min, max: spec.max });
    }
  }
  if (!errors.totalRoundsCeiling && !errors.maxRoundsCeiling && limits.totalRoundsCeiling < limits.maxRoundsCeiling) {
    errors.totalRoundsCeiling = t('s.err.totalRounds', { max: limits.maxRoundsCeiling });
  }
  if (!errors.maxRoundsCeiling && settingsDefaults.maxRounds > limits.maxRoundsCeiling) {
    errors.maxRoundsCeiling = t('s.err.belowRounds', { value: settingsDefaults.maxRounds });
  }
  if (!errors.maxReviewers && settingsDefaults.reviewerCount > limits.maxReviewers) {
    errors.maxReviewers = t('s.err.belowReviewers', { value: settingsDefaults.reviewerCount });
  }
  return errors;
}

export const commandText = command => command.map(quoteArg).join(' ');

const builtinNames = [['claude', 'Claude'], ['codex', 'Codex'], ['agy', 'Antigravity']];

// Hover help: the label's own key + "tip." (found from the shown text), or an explicit tip key for labels with values.
export function tipKeyFor(text) {
  const dict = getLanguage() === 'my' ? my : en;
  for (const [key, value] of Object.entries(dict)) {
    if (value === text && !key.startsWith('tip.') && Object.hasOwn(dict, `tip.${key}`)) return `tip.${key}`;
  }
  return null;
}

function withTip(node, tipKey) {
  if (!tipKey) return node;
  node.title = t(tipKey);
  node.classList.add('has-tip');
  return node;
}

function field(label, input, help, tipKey) {
  const wrap = el('label', null, 'field');
  wrap.append(el('span', label, 'field-label'), input);
  if (help) wrap.append(el('span', help, 'help'));
  return withTip(wrap, tipKey ?? tipKeyFor(label));
}

function textInput(value, onInput, { placeholder, type = 'text', max } = {}) {
  const input = el('input');
  input.type = type;
  input.value = value ?? '';
  if (placeholder) input.placeholder = placeholder;
  if (max) input.maxLength = max;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.oninput = () => onInput(input.value);
  return input;
}

function numberInput(value, onInput, min, max) {
  const input = textInput(String(value), () => {}, { type: 'number' });
  input.min = String(min);
  input.max = String(max);
  input.oninput = () => onInput(input.value === '' ? undefined : Number(input.value));
  return input;
}

function checkbox(label, checked, onChange, tipKey) {
  const wrap = el('label', null, 'inline-check');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = Boolean(checked);
  box.onchange = () => onChange(box.checked);
  wrap.append(box, document.createTextNode(' ' + label));
  return withTip(wrap, tipKey ?? tipKeyFor(label));
}

function selectInput(options, value, onChange) {
  const select = el('select');
  for (const [optionValue, label] of options) {
    const option = el('option', label);
    option.value = optionValue;
    select.append(option);
  }
  select.value = value;
  select.onchange = () => onChange(select.value);
  return select;
}

const lines = text => text.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line.length > 0);

/** Shown before a custom agent / API provider is used for the first time (or after its command/host changes). */
export async function confirmUnverified(api, items) {
  const payload = await api('/settings');
  const dialog = el('dialog', null, 'confirm-dialog');
  const body = el('div', null, 'confirm-body');
  body.append(el('h2', t('s.confirm.title')));
  const required = [];
  for (const item of items) {
    const card = el('div', null, 'confirm-card');
    if (item.kind === 'custom') {
      const id = item.provider.slice('custom:'.length);
      const hash = payload.derived.customAgents[id]?.commandHash;
      card.append(
        el('strong', `${item.name} `),
        el('span', t('provider.unverified'), 'pill pill-warn'),
        el('p', t('s.confirm.customWarn'), 'help'),
        el('pre', commandText(item.command), 'doc'),
      );
      required.push({ kind: 'custom', id, hash });
    } else {
      const id = item.provider.slice('api:'.length);
      const host = payload.derived.apiProviders[id]?.host;
      card.append(
        el('strong', `${item.name} `),
        ...(item.unverified ? [el('span', t('provider.unverified'), 'pill pill-warn')] : []),
        el('p', t('s.confirm.apiWarn', { host }), 'warn-box'),
      );
      required.push({ kind: 'api', id, host });
    }
    body.append(card);
  }
  const buttons = el('div', null, 'buttons');
  const confirmButton = el('button', t('s.confirm.continue'), 'primary');
  const cancelButton = el('button', t('common.cancel'));
  confirmButton.type = cancelButton.type = 'button';
  buttons.append(confirmButton, cancelButton);
  body.append(buttons);
  dialog.append(body);
  document.body.append(dialog);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    cancelButton.onclick = () => done(false);
    dialog.oncancel = () => done(false);
    confirmButton.onclick = async () => {
      confirmButton.disabled = true;
      try {
        for (const entry of required) await api('/settings/confirm', entry);
        done(true);
      } catch (error) {
        settled = true;
        dialog.close();
        dialog.remove();
        reject(error);
      }
    };
    dialog.showModal();
  });
}

export function createSettingsView({ api, root, onChange, notice, onLanguage, getCapabilities = () => [] }) {
  let state;
  let busy = false;
  // Save feedback lives in the action row: clean | dirty | saving | saved | failed (the language is saved on its own, so it is ignored here).
  let baseline = '';
  let saveState = { kind: 'clean', message: '' };
  const snapshotOf = s => JSON.stringify({ ...s, defaults: { ...s.defaults, uiLanguage: undefined } });
  const snapshot = () => snapshotOf(state.settings);
  const setSaveState = (kind, message = '') => {
    saveState = { kind, message };
    paintSaveState();
  };
  function paintSaveState() {
    const node = root.querySelector('[data-save-state]');
    if (!node) return;
    const text = {
      clean: '', dirty: t('s.state.dirty'), saving: t('s.state.saving'), saved: t('s.state.saved'), failed: t('s.state.failed', { message: saveState.message }),
    }[saveState.kind];
    node.textContent = text;
    node.className = `settings-state state-${saveState.kind}`;
    const button = root.querySelector('[data-save-button]');
    if (button) button.disabled = saveState.kind === 'saving';
  }
  const syncDirty = () => {
    if (!state || saveState.kind === 'saving') return;
    const dirty = snapshot() !== baseline;
    if (dirty && saveState.kind !== 'dirty') setSaveState('dirty');
    else if (!dirty && saveState.kind === 'dirty') setSaveState('clean');
  };
  root.addEventListener('input', syncDirty);
  root.addEventListener('change', syncDirty);

  // Re-renders replace the whole view; the focused control (by stable label/position) and scroll survive them.
  let rowObserver = null;
  const controlsOf = () => [...root.querySelectorAll('input, select, textarea, button, summary')];
  const controlKey = node => {
    const section = node.closest('.settings-section')?.id ?? '';
    const card = node.closest('.settings-card')?.querySelector('h3')?.textContent?.trim() ?? '';
    const label = node.closest('label')?.querySelector('.field-label')?.textContent?.trim() || node.getAttribute('aria-label') || node.textContent?.trim() || '';
    return label ? `${section}|${card}|${node.tagName}|${label}` : '';
  };
  function captureControl() {
    const active = document.activeElement;
    const scroll = root.parentElement?.scrollTop ?? 0;
    if (!active || !root.contains(active)) return { index: -1, key: '', start: null, end: null, scroll };
    const index = controlsOf().indexOf(active);
    return { index, key: controlKey(active), start: active.selectionStart ?? null, end: active.selectionEnd ?? null, scroll };
  }
  function restoreControl(saved) {
    if (!saved) return;
    if (root.parentElement && typeof saved.scroll === 'number') root.parentElement.scrollTop = saved.scroll;
    if (saved.index < 0 && !saved.key) return;
    const all = controlsOf();
    const target = (saved.key ? all.find(c => controlKey(c) === saved.key) : null) ?? all[saved.index];
    if (!target) return;
    target.focus({ preventScroll: true });
    if (saved.start !== null) {
      try { target.setSelectionRange(saved.start, saved.end); } catch { /* not a text control */ }
    }
  }

  // Test results are kept by key so they survive the re-render that save() triggers.
  const statusMemo = new Map();
  const paintStatus = (node, entry) => {
    node.textContent = entry?.message ?? '';
    node.className = 'help status-line' + (entry ? (entry.pending ? ' status-pending' : entry.ok ? ' status-ok' : ' status-bad') : '');
  };
  const statusSpan = key => {
    const node = el('span', '', 'help status-line');
    node.dataset.statusKey = key;
    node.setAttribute('role', 'status');
    paintStatus(node, statusMemo.get(key));
    return node;
  };
  const setStatus = (key, message, ok = true, pending = false) => {
    const entry = { message, ok, pending };
    statusMemo.set(key, entry);
    for (const node of root.querySelectorAll('[data-status-key]')) {
      if (node.dataset.statusKey === key) paintStatus(node, entry);
    }
  };
  // Runs a Test button action with immediate feedback and an inline error instead of a silent failure.
  const testAction = (key, pendingText, fn) => async () => {
    if (busy) { setStatus(key, t('s.busy'), false); return; }
    busy = true;
    setStatus(key, pendingText, true, true);
    try {
      await fn();
    } catch (error) {
      setStatus(key, error.message || t('s.testFailed'), false);
    } finally {
      busy = false;
    }
  };

  async function load() {
    state = await api('/settings');
    baseline = snapshot();
    saveState = { kind: 'clean', message: '' };
    render();
  }

  // Persists the edits. Used by Save and by the "Save settings and test" actions, which report a save failure separately from a test result.
  async function save() {
    setSaveState('saving');
    try {
      state = await api('/settings', state.settings, 'PUT');
      baseline = snapshot();
      saveState = { kind: 'saved', message: '' };
    } catch (error) {
      setSaveState('failed', error.message);
      throw error;
    }
    render();
    await onChange?.();
  }

  // The first half of a test button: save, reporting "settings saved" or "settings not saved" in that provider's own status line.
  async function saveThenTest(key) {
    try {
      await save();
    } catch (error) {
      const saveError = new Error(t('s.testSaveFailed', { message: error.message }));
      saveError.saveFailed = true;
      throw saveError;
    }
    setStatus(key, t('s.testSavedTesting'), true, true);
  }

  const guarded = fn => async () => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } catch (error) {
      notice(error.message);
    } finally {
      busy = false;
    }
  };

  function secretChooser(currentRef, onPick, { allowNone = true } = {}) {
    const options = [...(allowNone ? [['', t('s.none')]] : [])];
    for (const secret of state.secrets) options.push([secret.ref, `${secret.ref} · …${secret.last4}`]);
    return selectInput(options, currentRef ?? '', value => onPick(value || null));
  }

  function keyEditor(currentRef, onPick, bind) {
    const wrap = el('div', null, 'key-editor');
    wrap.append(field(t('s.storedKey'), secretChooser(currentRef, onPick)));
    const input = textInput('', () => {}, { type: 'password', placeholder: t('s.newKeyPlaceholder') });
    input.autocomplete = 'new-password';
    const button = el('button', t('s.storeKey'), 'small-btn');
    button.type = 'button';
    button.onclick = guarded(async () => {
      if (!input.value) return;
      const payload = { value: input.value };
      if (bind) payload.bind = bind;
      const result = await api('/settings/secrets', payload);
      input.value = '';
      const refreshed = await api('/settings');
      state.secrets = refreshed.secrets;
      state.secretStore = refreshed.secretStore;
      onPick(result.ref);
      if (bind) {
        const serverSnap = snapshotOf(refreshed.settings);
        if (snapshot() === serverSnap) {
          baseline = serverSnap;
          if (saveState.kind === 'dirty') saveState = { kind: 'clean', message: '' };
        }
      }
      render();
    });
    const row = el('div', null, 'buttons');
    row.append(input, button);
    wrap.append(row);
    return wrap;
  }

  /**
   * Key source: a stored secret (existing editor) or an environment variable of the MBA server, by name only. The
   * value is never sent to the browser; state.envKeys says only whether each known name is set.
   */
  function keySourceEditor(entry, defaultName, storedEditor) {
    const wrap = el('div', null, 'key-source');
    const source = entry.apiKeySource ?? 'stored';
    wrap.append(field(t('s.keySource'), selectInput(
      [['stored', t('s.keySource.stored')], ['env', t('s.keySource.env')]], source,
      value => {
        entry.apiKeySource = value;
        if (value === 'env' && !entry.apiKeyEnv) entry.apiKeyEnv = defaultName ?? '';
        render();
      },
    )));
    if (source !== 'env') {
      wrap.append(storedEditor);
      return wrap;
    }
    const status = el('span', null, 'help');
    status.dataset.envStatus = '1';
    const paint = () => {
      const name = (entry.apiKeyEnv || '').trim();
      const known = state.envKeys ?? {};
      if (!envNamePattern.test(name)) {
        status.textContent = t('s.keyEnvInvalid');
        status.className = 'field-error';
      } else if (!Object.hasOwn(known, name)) {
        status.textContent = t('s.keyEnvUnsaved');
        status.className = 'help';
      } else {
        status.textContent = known[name] ? t('s.keyEnvSet') : t('s.keyEnvNotSet');
        status.className = `cap-state ${known[name] ? 'ok' : 'warn'}`;
      }
    };
    const input = textInput(entry.apiKeyEnv ?? '', v => { entry.apiKeyEnv = v.trim(); paint(); }, { placeholder: defaultName ?? '', max: 64 });
    input.autocomplete = 'off';
    input.spellcheck = false;
    paint();
    const wrapField = field(t('s.keyEnvName'), input, t('s.keyEnvHelp'));
    wrapField.append(status);
    wrap.append(wrapField);
    return wrap;
  }

  function defaultModelInput(name, config) {
    const models = getCapabilities().find(c => c.provider === name)?.models ?? [];
    if (!models.length) {
      return textInput(config.defaultModel, v => { config.defaultModel = v; }, { placeholder: t('s.cliDefault') });
    }
    const ids = new Set(models.map(m => m.id));
    const isCustom = Boolean(config.defaultModel) && !ids.has(config.defaultModel);
    const wrap = el('div', null, 'model-default-picker');
    const customInput = textInput(isCustom ? config.defaultModel : '', v => { config.defaultModel = v.trim(); }, { placeholder: t('picker.customPlaceholder'), max: 120 });
    customInput.className = 'model-custom-input';
    customInput.hidden = !isCustom;
    const options = [
      ['', t('s.cliDefault')],
      ...models.map(m => [m.id, m.label || m.id]),
      ['__custom__', t('picker.customOption')],
    ];
    const select = selectInput(options, isCustom ? '__custom__' : (config.defaultModel ?? ''), val => {
      if (val === '__custom__') {
        customInput.hidden = false;
        config.defaultModel = customInput.value.trim();
        customInput.focus();
      } else {
        customInput.hidden = true;
        config.defaultModel = val;
      }
    });
    wrap.append(select, customInput);
    return wrap;
  }

  function builtinCard(name) {
    const meta = builtinMeta[name];
    const config = state.settings.providers[name];
    const card = el('article', null, 'settings-card');
    const head = el('div', null, 'aside-title');
    head.append(el('h3', meta.name), checkbox(t('s.enabled'), config.enabled, value => { config.enabled = value; }));
    const grid = el('div', null, 'settings-grid');
    grid.append(
      field(t('s.cliPath'), textInput(config.cliPath, v => { config.cliPath = v; }, { placeholder: t('s.cliPathPlaceholder', { env: `COMMAND_CENTER_${name.toUpperCase()}_PATH` }) }), t('s.cliPathHelp')),
      field(t('s.defaultModel'), defaultModelInput(name, config)),
      field(t('s.defaultEffort'), selectInput([['', t('s.cliDefault')], ...efforts.map(e => [e, e])], config.defaultEffort, v => { config.defaultEffort = v; })),
      field(t('s.timeout'), numberInput(config.timeoutMinutes, v => { config.timeoutMinutes = v; }, 1, 60)),
    );
    const live = checkbox(t('rs.live'), config.allowLiveRepo, v => { config.allowLiveRepo = v; });
    const test = el('button', t('s.saveAndTest'), 'small-btn');
    test.type = 'button';
    const statusKey = `cli:${name}`;
    const result = statusSpan(statusKey);
    test.onclick = testAction(statusKey, t('s.savingThenTesting'), async () => {
      await saveThenTest(statusKey);
      const out = await api('/settings/test-cli', { provider: name });
      setStatus(statusKey, out.status === 'ready' ? `${out.path} · v${out.version}` : `${out.status}: ${out.message ?? ''}`, out.status === 'ready');
    });
    card.append(head, el('h4', t('s.group.config'), 'settings-group-title'), grid, live, el('div', null, 'buttons'));
    card.lastChild.append(test, result);
    card.append(el('h4', t('s.group.access'), 'settings-group-title'));
    if (toolOptions[name]) {
      // The read-only / network / write classification stays in each label; the group is one fieldset.
      const tools = el('fieldset', null, 'auth-box tool-permissions');
      tools.append(withTip(el('legend', t('s.allowTools')), 'tip.s.allowTools'));
      const list = el('div', null, 'tool-list');
      for (const tool of toolOptions[name]) {
        const on = config.allowTools.includes(tool);
        const cls = toolClasses[tool] ?? 'write';
        const pillClass = cls === 'write' ? 'pill pill-warn' : cls === 'network' ? 'pill pill-amber' : 'pill';
        const row = checkbox(tool, on, v => {
          config.allowTools = v ? [...config.allowTools, tool] : config.allowTools.filter(item => item !== tool);
        });
        row.append(' ', el('span', classLabel(cls), pillClass));
        list.append(row);
      }
      tools.append(list);
      tools.append(el('p', t('s.allowToolsHelp'), 'help'));
      if (name === 'claude') {
        tools.append(field(t('s.toolApproval'), selectInput(
          [['block', t('s.toolApproval.block')], ['ask', t('s.toolApproval.ask')]], config.toolApproval,
          v => { config.toolApproval = v; },
        )));
      }
      tools.append(el('p', t('approval.note'), 'help'));
      card.append(tools);
    } else {
      card.append(el('p', t('s.codexTools'), 'help'));
    }

    card.append(el('h4', t('s.group.auth'), 'settings-group-title'));
    if (meta.apiKey !== false) {
      const auth = el('div', null, 'auth-box');
      auth.append(field(t('s.auth'), selectInput(
        [['login', t('s.authLogin')], ['apiKey', t('s.authKey')]], config.authMode,
        value => { config.authMode = value; render(); },
      )));
      if (config.authMode === 'apiKey') {
        auth.append(
          keySourceEditor(config, state.envDefaults?.builtin?.[name],
            keyEditor(config.apiKeyRef, ref => { config.apiKeyRef = ref; }, { kind: 'builtin', provider: name })),
          field(
            meta.bestEffortUrl ? t('s.baseUrlBestEffort') : t('s.baseUrlOptional'),
            textInput(config.baseUrl, v => { config.baseUrl = v; }, { placeholder: t('s.vendorDefault') }),
          ),
          el('p', t('s.keyPassed', { env: `${meta.key}${config.baseUrl ? ` (+ ${meta.url})` : ''}` }), 'help'),
        );
      }
      card.append(auth);
    } else {
      card.append(el('p', t('s.loginOnly'), 'help'));
    }
    return card;
  }

  function uniqueId(base, list) {
    let n = list.length + 1;
    let id;
    do id = `${base}-${n++}`; while (list.some(item => item.id === id));
    return id;
  }

  function customCard(agent, index) {
    const derived = state.derived.customAgents[agent.id];
    const card = el('article', null, 'settings-card');
    const head = el('div', null, 'aside-title');
    const title = el('h3', `${agent.name || t('s.customDefaultName')} `);
    title.append(el('span', t('provider.unverified'), 'pill pill-warn'));
    head.append(title, checkbox(t('s.enabled'), agent.enabled, v => { agent.enabled = v; }));
    const grid = el('div', null, 'settings-grid');
    grid.append(
      field(t('s.displayName'), textInput(agent.name, v => { agent.name = v; }, { max: 80 })),
      field(t('s.executable', { id: agent.id }), textInput(agent.executable, v => { agent.executable = v; }, { placeholder: '/usr/local/bin/my-agent' }), undefined, 'tip.s.executable'),
      field(t('s.versionArgs'), Object.assign(el('textarea'), { rows: 2, value: agent.versionArgs.join('\n'), oninput() { agent.versionArgs = lines(this.value); } })),
      field(
        t('s.args'),
        Object.assign(el('textarea'), { rows: 4, value: agent.args.join('\n'), oninput() { agent.args = lines(this.value); } }),
        t('s.argsHelp'),
      ),
      field(t('s.promptInput'), selectInput([['stdin-text', t('s.stdinText')], ['stdin-json', t('s.stdinJson')]], agent.input, v => { agent.input = v; })),
      field(t('s.output'), selectInput([['stdout-text', t('s.stdoutText')], ['jsonl', t('s.jsonl')]], agent.output, v => { agent.output = v; render(); })),
      ...(agent.output === 'jsonl'
        ? [field(t('s.finalField'), textInput(agent.finalField, v => { agent.finalField = v; }, { placeholder: 'result.response' }), t('s.finalFieldHelp'))]
        : []),
      field(t('s.timeout'), numberInput(agent.timeoutMinutes, v => { agent.timeoutMinutes = v; }, 1, 60)),
    );
    card.append(head, grid);

    const test = el('button', t('s.saveAndTest'), 'small-btn');
    const remove = el('button', t('common.remove'), 'small-btn ghost-danger');
    test.type = remove.type = 'button';
    const statusKey = `custom:${agent.id}`;
    const result = statusSpan(statusKey);
    test.onclick = testAction(statusKey, t('s.savingThenTesting'), async () => {
      await saveThenTest(statusKey);
      const out = await api('/settings/test-cli', { customId: agent.id });
      if (out.needsConfirmation) return setStatus(statusKey, t('s.testNeedsCommandConfirm'), false);
      setStatus(statusKey, out.status === 'ready' ? `${out.path} · ${out.version}` : `${out.status}: ${out.message ?? ''}`, out.status === 'ready');
    });
    remove.onclick = () => { state.settings.customAgents.splice(index, 1); render(); };
    const row = el('div', null, 'buttons');
    row.append(test, remove, result);
    card.append(row);

    const confirmBox = el('div', null, 'confirm-card');
    if (derived) {
      confirmBox.append(
        el('strong', t('s.resolvedCommand')),
        el('pre', commandText(derived.command), 'doc'),
        el('p', t('s.customRunsIn'), 'help'),
      );
      if (derived.confirmed) confirmBox.append(el('span', t('s.commandConfirmed'), 'pill pill-lime'));
      else {
        const confirmButton = el('button', t('s.confirmCommand'), 'primary small-btn');
        confirmButton.type = 'button';
        confirmButton.onclick = guarded(async () => {
          await save();
          const fresh = state.derived.customAgents[agent.id];
          state = await api('/settings/confirm', { kind: 'custom', id: agent.id, hash: fresh.commandHash });
          render();
          await onChange?.();
        });
        confirmBox.append(el('span', t('s.notConfirmed'), 'pill pill-amber'), confirmButton);
      }
    } else {
      confirmBox.append(el('p', t('s.saveToSeeCommand'), 'help'));
    }
    card.append(confirmBox);
    return card;
  }

  function apiCard(entry, index) {
    const derived = state.derived.apiProviders[entry.id];
    const preset = state.presets[entry.preset];
    const card = el('article', null, 'settings-card');
    const head = el('div', null, 'aside-title');
    const title = el('h3', `${entry.name || t('s.apiDefaultName')} `);
    if (preset?.custom) title.append(el('span', t('provider.unverified'), 'pill pill-warn'));
    head.append(title, checkbox(t('s.enabled'), entry.enabled, v => { entry.enabled = v; }));
    const datalist = el('datalist');
    datalist.id = `models-${entry.id}`;
    for (const model of entry.models) datalist.append(Object.assign(el('option'), { value: model }));
    const modelInput = textInput(entry.defaultModel, v => { entry.defaultModel = v; }, { placeholder: t('s.modelPlaceholder') });
    modelInput.setAttribute('list', datalist.id);
    const grid = el('div', null, 'settings-grid');
    grid.append(
      field(t('s.displayName'), textInput(entry.name, v => { entry.name = v; }, { max: 80 })),
      field(t('s.preset', { id: entry.id }), el('span', t('s.presetValue', { label: preset?.label ?? entry.preset, format: entry.format }), 'static-value'), undefined, 'tip.s.preset'),
      field(t('s.baseUrl'), textInput(entry.baseUrl, v => { entry.baseUrl = v; }, { placeholder: 'https://…' }), t('s.baseUrlHelp')),
      field(t('s.defaultModel'), modelInput),
      field(t('s.maxOutput'), numberInput(entry.maxOutputTokens, v => { entry.maxOutputTokens = v; }, 256, 200000)),
      field(t('s.timeout'), numberInput(entry.timeoutMinutes, v => { entry.timeoutMinutes = v; }, 1, 60)),
    );
    card.append(head, grid, datalist);
    card.append(keySourceEditor(entry, state.envDefaults?.presets?.[entry.preset], keyEditor(entry.apiKey?.ref ?? null, ref => {
      entry.apiKey = ref ? { ref, last4: state.secrets.find(s => s.ref === ref)?.last4 ?? '' } : null;
    }, derived ? { kind: 'api', id: entry.id } : undefined)));

    const test = el('button', t('s.saveAndTest'), 'small-btn');
    const remove = el('button', t('common.remove'), 'small-btn ghost-danger');
    test.type = remove.type = 'button';
    const statusKey = `api:${entry.id}`;
    const result = statusSpan(statusKey);
    test.onclick = testAction(statusKey, t('s.savingThenTesting'), async () => {
      await saveThenTest(statusKey);
      const out = await api('/settings/test-api', { apiProviderId: entry.id });
      if (out.needsConfirmation) return setStatus(statusKey, t('s.testNeedsHostConfirm', { host: out.host }), false);
      if (out.ok) {
        setStatus(statusKey, t('s.connected', { count: out.models.length }), true);
        state = await api('/settings');
        render();
        await onChange?.();
      } else setStatus(statusKey, out.error, false);
    });
    remove.onclick = () => { state.settings.apiProviders.splice(index, 1); render(); };
    const row = el('div', null, 'buttons');
    row.append(test, remove, result);
    card.append(row);

    const confirmBox = el('div', null, 'confirm-card');
    if (derived) {
      if (derived.confirmed) confirmBox.append(el('span', t('s.mayBeSent', { host: derived.host }), 'pill pill-lime'));
      else {
        const confirmButton = el('button', t('s.allowSending', { host: derived.host }), 'primary small-btn');
        confirmButton.type = 'button';
        confirmButton.onclick = guarded(async () => {
          await save();
          const fresh = state.derived.apiProviders[entry.id];
          state = await api('/settings/confirm', { kind: 'api', id: entry.id, host: fresh.host });
          render();
          await onChange?.();
        });
        confirmBox.append(el('p', t('s.sendWarn', { host: derived.host }), 'warn-box'), confirmButton);
      }
    } else {
      confirmBox.append(el('p', t('s.saveToConfirmHost'), 'help'));
    }
    card.append(confirmBox);
    return card;
  }

  let prereqNode;
  function render() {
    const saved = captureControl();
    renderInto();
    restoreControl(saved);
    paintSaveState();
  }

  function renderInto() {
    const { settings } = state;
    root.replaceChildren();
    // One Save action in an opaque, reserved row at the top; the unsaved/saving/saved/failed state is announced beside it.
    const top = el('div', null, 'settings-actions');
    const heading = el('h1', t('nav.settings'));
    const saveButton = el('button', t('s.save'), 'primary');
    saveButton.type = 'button';
    saveButton.dataset.saveButton = '1';
    saveButton.onclick = async () => {
      if (busy) return;
      busy = true;
      try {
        await save();
      } catch { /* shown in the action row */ } finally {
        busy = false;
      }
    };
    const stateNode = el('span', null, 'settings-state');
    stateNode.dataset.saveState = '1';
    stateNode.setAttribute('role', 'status');
    stateNode.setAttribute('aria-live', 'polite');
    const nav = el('nav', null, 'settings-nav');
    nav.setAttribute('aria-label', t('s.sections'));
    top.append(heading, stateNode, saveButton, nav);
    root.append(top);
    // Keyboard and section-link scrolling stop below the action row (its height varies with the width and the language).
    const scroller = root.parentElement;
    const syncRowHeight = () => {
      const sticky = getComputedStyle(top).position === 'sticky';
      const height = sticky ? Math.ceil(top.getBoundingClientRect().height) : 0;
      root.style.setProperty('--settings-row-h', `${height}px`);
      scroller?.style.setProperty('--settings-row-h', `${height}px`);
    };
    rowObserver?.disconnect();
    rowObserver = null;
    if (typeof globalThis.ResizeObserver === 'function') {
      rowObserver = new globalThis.ResizeObserver(syncRowHeight);
      rowObserver.observe(top);
    }
    requestAnimationFrame(syncRowHeight);
    if (state.warning) root.append(el('p', state.warning, 'warn-box'));
    if (state.secretStore?.fallbackInUse || state.secretStore?.unavailable) root.append(el('p', state.secretStore.message, 'warn-box'));

    const section = (title, help, id) => {
      const node = el('section', null, 'settings-section');
      node.id = `settings-${id}`;
      node.append(el('h2', title));
      if (help) node.append(el('p', help, 'help'));
      root.append(node);
      const link = el('a', title, 'settings-nav-link');
      link.href = `#${node.id}`;
      link.onclick = event => {
        event.preventDefault();
        node.scrollIntoView({ block: 'start', behavior: globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        node.querySelector('h2').tabIndex = -1;
        node.querySelector('h2').focus({ preventScroll: true });
      };
      nav.append(link);
      return node;
    };

    const builtin = section(t('s.builtin.title'), t('s.builtin.help'), 'builtin');
    for (const name of ['claude', 'codex', 'agy']) builtin.append(builtinCard(name));

    const custom = section(t('s.custom.title'), t('s.custom.help'), 'custom');
    settings.customAgents.forEach((agent, index) => custom.append(customCard(agent, index)));
    const addCustom = el('button', t('s.custom.add'), 'small-btn');
    addCustom.type = 'button';
    addCustom.onclick = () => {
      settings.customAgents.push({
        id: uniqueId('agent', settings.customAgents), name: 'My agent', executable: '', versionArgs: ['--version'],
        args: ['--model', '{model}'], input: 'stdin-text', output: 'stdout-text', finalField: '',
        timeoutMinutes: 15, enabled: true, confirmedCommandHash: null,
      });
      render();
    };
    custom.append(addCustom);

    const apis = section(t('s.api.title'), t('s.api.help'), 'api');
    settings.apiProviders.forEach((entry, index) => apis.append(apiCard(entry, index)));
    const presetSelect = selectInput(Object.entries(state.presets).map(([id, p]) => [id, p.label]), 'openai', () => {});
    const addApi = el('button', t('s.api.add'), 'small-btn');
    addApi.type = 'button';
    addApi.onclick = () => {
      const presetId = presetSelect.value;
      const preset = state.presets[presetId];
      settings.apiProviders.push({
        id: uniqueId(presetId.replace(/[^a-z0-9]/g, ''), settings.apiProviders), name: preset.label, preset: presetId,
        format: preset.format, baseUrl: preset.baseUrl, apiKey: null, apiKeySource: 'stored', apiKeyEnv: '', models: [], defaultModel: '',
        maxOutputTokens: 8192, timeoutMinutes: 15, enabled: true, confirmedHost: null,
      });
      render();
    };
    const addRow = el('div', null, 'buttons');
    addRow.append(presetSelect, addApi);
    apis.append(addRow);

    const keys = section(t('s.keys.title'), t('s.keys.help', { where: { keychain: t('s.keys.keychain'), dpapi: t('s.keys.dpapi') }[state.secretStore?.backend] ?? t('s.keys.file') }), 'keys');
    if (!state.secrets.length) keys.append(el('p', t('s.keys.none'), 'help'));
    for (const secret of state.secrets) {
      const row = el('div', null, 'buttons');
      const del = el('button', t('s.delete'), 'small-btn ghost-danger');
      del.type = 'button';
      del.onclick = guarded(async () => {
        if (!(await confirmDialog({ body: t('s.keys.confirmDelete', { ref: secret.ref }), danger: true }))) return;
        await api(`/settings/secrets/${encodeURIComponent(secret.ref)}`, undefined, 'DELETE');
        await load();
        await onChange?.();
      });
      row.append(el('code', `${secret.ref} · …${secret.last4}`), del);
      keys.append(row);
    }

    // Prerequisites panel: loaded on its own (it runs local version and sign-in checks), so Settings paints at once.
    const prereqSection = section(t('prereq.title'), t('prereq.help'), 'prerequisites');
    // One panel per Settings view (re-renders reuse it, so local checks are not re-run on every edit), rebuilt on a
    // language change.
    if (!prereqNode || prereqNode.lang !== getLanguage()) {
      prereqNode = prereqMount(api);
      prereqNode.lang = getLanguage();
    }
    prereqSection.append(prereqNode);

    if (state.platform?.capabilities?.length) {
      const platformSection = section(t('s.platform.title'), t('s.platform.help', { platform: state.platform.label }), 'platform');
      platformSection.append(platformMatrix(state.platform));
    }

    const limitsSection = section(t('s.limits.title'), t('s.limits.help'), 'limits');
    const bounds = state.limitBounds;
    const limitsGrid = el('div', null, 'settings-grid');
    const limitHelp = {
      maxRoundsCeiling: tk('s.limit.help.maxRoundsCeiling'),
      totalRoundsCeiling: tk('s.limit.help.totalRoundsCeiling'),
      maxReviewers: tk('s.limit.help.maxReviewers'),
      clarifyMaxTurns: tk('s.limit.help.clarifyMaxTurns'),
      maxModelCalls: tk('s.limit.help.maxModelCalls'),
      referenceFilesMax: tk('s.limit.help.referenceFilesMax'),
      referenceContextKiB: tk('s.limit.help.referenceContextKiB'),
      contextKiB: tk('s.limit.help.contextKiB'),
      artifactMaxKiB: tk('s.limit.help.artifactMaxKiB'),
      planTargetKiB: tk('s.limit.help.planTargetKiB'),
    };
    const limitLabel = {
      maxRoundsCeiling: tk('s.limit.label.maxRoundsCeiling'),
      totalRoundsCeiling: tk('s.limit.label.totalRoundsCeiling'),
      maxReviewers: tk('s.limit.label.maxReviewers'),
      clarifyMaxTurns: tk('s.limit.label.clarifyMaxTurns'),
      maxModelCalls: tk('s.limit.label.maxModelCalls'),
      referenceFilesMax: tk('s.limit.label.referenceFilesMax'),
      referenceContextKiB: tk('s.limit.label.referenceContextKiB'),
      contextKiB: tk('s.limit.label.contextKiB'),
      artifactMaxKiB: tk('s.limit.label.artifactMaxKiB'),
      planTargetKiB: tk('s.limit.label.planTargetKiB'),
    };
    const refreshLimitErrors = () => {
      const errors = limitErrors(settings.limits, bounds, settings.defaults);
      for (const key of Object.keys(bounds)) setStatus(`limit:${key}`, errors[key] ?? '', !errors[key]);
    };
    for (const [key, spec] of Object.entries(bounds)) {
      const input = numberInput(settings.limits[key], v => { settings.limits[key] = v; refreshLimitErrors(); }, spec.min, spec.max);
      const wrap = field(t('s.limit.field', { label: limitLabel[key] ? t(limitLabel[key]) : spec.label, min: spec.min, max: spec.max, default: spec.default }), input, limitHelp[key] ? t(limitHelp[key]) : undefined, limitLabel[key] ? `tip.limit.${key}` : undefined);
      wrap.append(statusSpan(`limit:${key}`));
      limitsGrid.append(wrap);
    }
    limitsSection.append(limitsGrid);
    refreshLimitErrors();

    const defaults = section(t('s.defaults.title'), t('s.defaults.help'), 'defaults');
    defaults.append(el('p', t('s.defaults.note'), 'help settings-note'));
    const grid = el('div', null, 'settings-grid');
    grid.append(
      field(t('s.defaults.maxRounds', { max: settings.limits.maxRoundsCeiling }), numberInput(settings.defaults.maxRounds, v => { settings.defaults.maxRounds = v; refreshLimitErrors(); }, 1, settings.limits.maxRoundsCeiling), t('s.defaults.maxRoundsHelp'), 'tip.s.defaults.maxRounds'),
      field(t('s.defaults.reviewers', { max: settings.limits.maxReviewers }), numberInput(settings.defaults.reviewerCount, v => { settings.defaults.reviewerCount = v; refreshLimitErrors(); }, 1, settings.limits.maxReviewers), t('s.defaults.reviewersHelp'), 'tip.s.defaults.reviewers'),
      field(t('s.defaults.language'), selectInput([['en', 'English'], ['my', 'မြန်မာ (Burmese)']], settings.defaults.uiLanguage ?? getLanguage(), v => {
        settings.defaults.uiLanguage = v;
        void onLanguage?.(v);
      }), t('s.defaults.languageHelp')),
    );
    const enabledProviders = [
      ...builtinNames.filter(([id]) => settings.providers[id]?.enabled).map(([id, name]) => [id, name]),
      ...settings.customAgents.filter(a => a.enabled).map(a => [`custom:${a.id}`, a.name]),
      ...settings.apiProviders.filter(a => a.enabled).map(a => [`api:${a.id}`, a.name]),
    ];
    grid.append(
      field(t('s.defaults.translationProvider'), selectInput(
        [['', t('s.defaults.translationLead')], ...enabledProviders],
        enabledProviders.some(([id]) => id === settings.defaults.translationProvider) ? settings.defaults.translationProvider : '',
        v => { settings.defaults.translationProvider = v; },
      ), t('s.defaults.translationProviderHelp')),
      field(t('s.defaults.translationModel'), textInput(settings.defaults.translationModel ?? '', v => { settings.defaults.translationModel = v.trim(); }, { max: 120 }), t('s.defaults.translationModelHelp')),
    );
    const restrictionWarn = el('p', t('tr.warn'), 'help tool-warn');
    restrictionWarn.hidden = settings.defaults.toolRestrictions !== false;
    defaults.append(
      grid,
      checkbox(t('s.defaults.clarify'), settings.defaults.clarifyDefault, v => { settings.defaults.clarifyDefault = v; }),
      checkbox(t('rs.toolRestrictions'), settings.defaults.toolRestrictions !== false, v => {
        settings.defaults.toolRestrictions = v;
        restrictionWarn.hidden = v;
      }),
      el('p', t('tr.help'), 'help'),
      restrictionWarn,
    );

    // Implementation (plan §18): the toggle is always shown; everything else only while the feature is on.
    const implSection = section(t('s.impl.title'), t('s.impl.help'), 'implementation');
    const impl = settings.implementation ?? (settings.implementation = { enabled: false, root: '', branchPrefix: 'mba/', checkNetwork: 'loopback', baseline: true, readAllow: [], canaries: [], limits: {} });
    const implBody = el('div');
    implSection.append(checkbox(t('s.impl.enabled'), impl.enabled, v => { impl.enabled = v; implBody.hidden = !v; }), implBody);
    implBody.hidden = !impl.enabled;
    const implGrid = el('div', null, 'settings-grid');
    implGrid.append(
      field(t('s.impl.root'), textInput(impl.root ?? '', v => { impl.root = v.trim(); }, { placeholder: '~/.multi-brand-agents/impl' }), t('s.impl.rootHelp')),
      field(t('s.impl.branchPrefix'), textInput(impl.branchPrefix ?? 'mba/', v => { impl.branchPrefix = v.trim(); }, { max: 40 })),
      field(t('s.impl.checkNetwork'), selectInput([['loopback', t('impl.net.loopback')], ['none', t('impl.net.none')], ['full', t('impl.net.full')]], impl.checkNetwork ?? 'loopback', v => { impl.checkNetwork = v; }), t('s.impl.checkNetworkHelp')),
    );
    const implBounds = state.implLimitBounds ?? {};
    impl.limits ??= {};
    for (const [key, spec] of Object.entries(implBounds)) {
      implGrid.append(field(t('s.limit.field', { label: t(`s.impl.limit.${key}`), min: spec.min, max: spec.max, default: spec.default }),
        numberInput(impl.limits[key] ?? spec.default, v => { impl.limits[key] = v; }, spec.min, spec.max)));
    }
    implBody.append(
      implGrid,
      checkbox(t('s.impl.baseline'), impl.baseline !== false, v => { impl.baseline = v; }),
      el('p', t('s.impl.note'), 'help settings-note'),
      el('p', t('s.impl.canaries', { count: (impl.canaries ?? []).length }), 'help'),
      storageBlock(),
    );
  }

  // Storage (Phase 7): folders under the implementation root; orphans are listed and removed only on request.
  function storageBlock() {
    const box = el('div', null, 'impl-storage');
    const list = el('div');
    const paint = data => {
      list.replaceChildren();
      const orphans = data.entries.filter(e => e.state !== 'in-use');
      list.append(el('p', t('s.impl.storage.summary', { total: data.entries.length, orphans: orphans.length, root: data.root }), 'help'));
      for (const entry of orphans) {
        const row = el('div', null, 'buttons');
        row.append(el('span', `${entry.name} · ${t(entry.state === 'orphan' ? 's.impl.storage.orphan' : 's.impl.storage.unknown')}`, 'help'));
        if (entry.state === 'orphan') {
          const remove = el('button', t('s.impl.storage.remove'), 'small-btn');
          remove.type = 'button';
          remove.onclick = guarded(async () => {
            if (!(await confirmDialog({ body: t('s.impl.storage.confirm', { path: entry.path }), danger: true }))) return;
            paint(await api('/implement/storage/remove', { name: entry.name }));
          });
          row.append(remove);
        }
        list.append(row);
      }
    };
    const check = el('button', t('s.impl.storage.check'), 'small-btn');
    check.type = 'button';
    check.onclick = guarded(async () => paint(await api('/implement/storage')));
    box.append(el('h4', t('s.impl.storage.title')), check, list);
    return box;
  }

  return { load, render: () => state && render(), isDirty: () => saveState.kind === 'dirty' };
}
