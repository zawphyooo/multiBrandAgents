// Prerequisites panel (first run / Providers area and Settings): per provider installed? signed in? what to do;
// platform prerequisites and the capability matrix denials. Data comes from GET /api/prerequisites.
import { t } from './i18n.js';

const names = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity (agy)' };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

function link(url, label) {
  const a = el('a', label);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function state(text, ok) {
  return el('span', text, `cap-state ${ok === true ? 'ok' : 'warn'}`);
}

/** One line of the "what to do" list: text, then optional code and link. */
function step(text, code, url, urlLabel) {
  const li = el('li', text);
  if (code) li.append(' ', el('code', code));
  if (url) li.append(' ', link(url, urlLabel ?? t('prereq.download')));
  return li;
}

function yesNoUnknown(value) {
  if (value === true) return t('prereq.yes');
  if (value === false) return t('prereq.no');
  return t('prereq.unknown');
}

export function providerSummary(row) {
  if (!row.capability.allowed) return { text: t('prereq.state.off'), ok: false };
  if (!row.installed) return { text: t('prereq.state.notInstalled'), ok: false };
  if (row.status !== 'ready') return { text: t('prereq.state.needsFix'), ok: false };
  if (row.auth.signedIn === false) return { text: t('prereq.state.signIn'), ok: false };
  if (row.auth.signedIn === 'unknown') return { text: t('prereq.state.signInUnknown'), ok: 'unknown' };
  return { text: t('prereq.state.ready'), ok: true };
}

function providerCard(row) {
  const card = el('article', null, 'prereq-card');
  card.dataset.provider = row.provider;
  const head = el('h4', `${names[row.provider] ?? row.provider} `);
  const summary = providerSummary(row);
  head.append(state(summary.text, summary.ok));
  card.append(head);

  const facts = el('dl', null, 'prereq-facts');
  const fact = (label, value, extra) => {
    facts.append(el('dt', label));
    const dd = el('dd', value);
    if (extra) dd.append(' ', extra);
    facts.append(dd);
  };
  fact(t('prereq.installed'), row.installed ? t('prereq.yes') : t('prereq.no'),
    row.installed ? el('code', [row.path, row.version].filter(Boolean).join(' · ')) : null);
  if (row.authMode === 'apiKey') {
    const how = row.auth.method === 'env' ? t('prereq.auth.env', { name: row.auth.envName }) : t('prereq.auth.stored');
    fact(t('prereq.apiKey'), row.auth.signedIn ? t('prereq.keySet') : t('prereq.keyNotSet'), el('span', how, 'help'));
  } else {
    fact(t('prereq.signedIn'), yesNoUnknown(row.auth.signedIn), row.auth.method && row.auth.method !== 'login' ? el('span', row.auth.method, 'help') : null);
  }
  fact(t('prereq.platform'), row.capability.allowed ? t(row.capability.verified ? 's.platform.on' : 's.platform.onUnverified') : t('s.platform.off'),
    row.capability.allowed ? null : el('span', row.capability.reason, 'help'));
  if (row.message && row.status !== 'ready' && row.capability.allowed) fact(t('prereq.status'), row.message);
  card.append(facts);

  const todo = el('ul', null, 'prereq-todo');
  if (!row.installed) {
    const install = row.install;
    if (install.command) todo.append(step(t('prereq.do.install', { shell: install.shell }), install.command, install.url, t('prereq.docs')));
    else todo.append(step(t('prereq.do.download'), null, install.url));
    if (install.alternative) todo.append(step(t('prereq.do.installAlt'), install.alternative));
    if (install.note) todo.append(step(t(install.note)));
  }
  if (row.authMode !== 'apiKey' && row.auth.signedIn !== true) {
    if (row.signInHelp.kind === 'app') todo.append(step(t('prereq.do.signInApp')));
    else if (row.provider === 'claude') todo.append(step(t('prereq.do.signInClaude'), row.signInHelp.command));
    else todo.append(step(t('prereq.do.signInCli'), row.signInHelp.command));
    if (row.signInHelp.note) todo.append(step(t(row.signInHelp.note)));
  }
  if (row.authMode === 'apiKey' && !row.auth.signedIn) {
    todo.append(step(row.auth.method === 'env' ? t('prereq.do.setEnv', { name: row.auth.envName }) : t('prereq.do.storeKey')));
  }
  if (row.apiKeyAlternative && row.authMode !== 'apiKey') todo.append(step(t('prereq.do.apiKeyInstead', { name: row.envDefault })));
  if (!row.apiKeyAlternative) todo.append(step(t('prereq.do.loginOnly')));
  if (todo.childNodes.length) {
    card.append(el('p', t('prereq.whatToDo'), 'prereq-label'), todo);
  }
  return card;
}

function systemRow(item) {
  const row = el('li', null, 'prereq-system');
  row.dataset.prereq = item.id;
  row.append(state(item.ok ? t('prereq.ok') : t('prereq.missing'), item.ok), ' ', el('strong', t(`prereq.sys.${item.id}`)));
  const detail = [item.path, item.version].filter(Boolean).join(' · ');
  if (detail) row.append(' ', el('code', detail));
  if (item.min) row.append(' ', el('span', t('prereq.min', { min: item.min }), 'help'));
  if (!item.ok) {
    if (item.id === 'csc') row.append(el('p', t('prereq.cscHelp', { path: item.expected }), 'help'));
    if (item.command) row.append(' ', el('code', item.command));
    if (item.url) row.append(' ', link(item.url, t('prereq.download')));
  }
  return row;
}

/** The whole panel. `compact` drops the section help (sidebar). */
export function renderPrerequisites(info, { compact = false } = {}) {
  const root = el('div', null, 'prereq-panel');
  root.append(el('p', t('prereq.webSignIn'), 'help prereq-note'));

  root.append(el('h3', t('prereq.providers')));
  for (const row of info.providers) root.append(providerCard(row));

  root.append(el('h3', t('prereq.system', { platform: info.label })));
  const system = el('ul', null, 'prereq-list');
  for (const item of info.system) system.append(systemRow(item));
  root.append(system);

  if (info.apiProviders.length) {
    root.append(el('h3', t('prereq.apiProviders')));
    const list = el('ul', null, 'prereq-list');
    for (const api of info.apiProviders) {
      const li = el('li');
      li.append(state(api.keySet ? t('prereq.keySet') : t('prereq.keyNotSet'), api.keySet), ' ', el('strong', api.name), ' ',
        el('span', api.source === 'env' ? t('prereq.auth.env', { name: api.envName }) : t('prereq.auth.stored'), 'help'));
      if (!api.capability.allowed) li.append(el('p', api.capability.reason, 'help'));
      list.append(li);
    }
    root.append(list);
  } else if (!compact) {
    root.append(el('p', t('prereq.noApiProviders'), 'help'));
  }

  if (info.denials.length) {
    root.append(el('h3', t('prereq.denials')));
    const list = el('ul', null, 'prereq-list');
    for (const denial of info.denials) {
      const li = el('li');
      li.append(el('strong', t(`s.platform.cap.${denial.id}`)), ' ', el('code', denial.code, 'cap-code'));
      li.append(el('p', denial.reason, 'help'));
      list.append(li);
    }
    root.append(list);
  }
  return root;
}
