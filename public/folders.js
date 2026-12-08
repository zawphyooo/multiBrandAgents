import { i18nAttr, i18nText, t, tk } from './i18n.js';

// Extra study folders in the run form. The first folder keeps its original controls in index.html;
// every "+ Add another folder" row built here has its own path, Inspect button, files and access mode.
export const maxFolders = 5; // mirrors maxProjectFolders in src/local-files.js (the server enforces it)

export const folderName = root => String(root ?? '').replace(/\/+$/, '').split('/').pop() || String(root ?? '');

// Primary first, then every inspected extra folder. Returns undefined when nothing is linked.
// One folder keeps the legacy `project` field; several use `projects`.
export function projectsPayload(primary, extras) {
  const list = [primary, ...extras].filter(Boolean);
  if (!list.length) return {};
  return list.length === 1 ? { project: list[0] } : { projects: list };
}

// "N project files indexed (listing capped)" and the git line shared by the first folder (app.js) and extra rows.
export const folderStatusText = result =>
  t('folders.indexed', { count: result.files.length }) + (result.truncated ? ` ${t('folders.capped')}` : '');
export const gitText = git =>
  `git:${git.branch}@${git.commit} · ${git.clean ? t('folders.clean') : t('folders.uncommitted', { count: git.dirtyCount })}`;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

let counter = 0;

export function createFolderRows({ container, addButton, api, notice, report, onChange, primaryCount = () => 1 }) {
  const rows = [];

  function refreshAdd() {
    const full = primaryCount() + rows.length >= maxFolders;
    addButton.disabled = full;
    addButton.title = full ? t('folders.max', { max: maxFolders }) : '';
  }

  function add() {
    if (primaryCount() + rows.length >= maxFolders) return notice(t('folders.max', { max: maxFolders }));
    const id = ++counter;
    const state = { root: undefined, meta: undefined, request: 0 };
    const node = el('div', null, 'extra-folder');
    const title = i18nText(el('strong'), 'folders.another');
    const remove = i18nText(el('button', null, 'small-btn'), 'common.remove');
    remove.type = 'button';
    const head = el('div', null, 'extra-folder-head');
    head.append(title, remove);
    node.append(head);

    const pathId = `extra-path-${id}`;
    const pathLabel = i18nText(el('label'), 'folders.pathLabel');
    pathLabel.htmlFor = pathId;
    const path = el('input');
    path.type = 'text';
    path.id = pathId;
    path.placeholder = '/Users/you/path/to/another/project';
    path.autocomplete = 'off';
    const inspect = i18nText(el('button'), 'folders.inspect');
    inspect.type = 'button';
    const controls = el('div', null, 'buttons folder-controls');
    controls.append(path, inspect);
    const status = el('p', null, 'help');
    status.setAttribute('role', 'status');
    status.hidden = true;
    const warnings = el('p', null, 'warn-box');
    warnings.hidden = true;

    const access = el('fieldset', null, 'mode');
    access.hidden = true;
    access.append(i18nText(el('legend'), 'folders.accessLegend'));
    const options = el('div', null, 'mode-options');
    const modes = [['live-readonly', tk('folders.accessLive')], ['scratch', tk('folders.accessScratch')]];
    for (const [value, labelKey] of modes) {
      const wrap = el('label');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = `extra-access-${id}`;
      radio.value = value;
      radio.checked = value === 'live-readonly';
      wrap.append(radio, ' ', i18nText(el('span'), labelKey));
      options.append(wrap);
    }
    access.append(options);
    const trust = el('label', null, 'inline-check');
    const trustBox = el('input');
    trustBox.type = 'checkbox';
    trust.append(trustBox, ' ', i18nText(el('span'), 'access.trustHooks'));
    trust.hidden = true;

    const files = el('details', null, 'extra-files');
    files.hidden = true;
    const filesSummary = i18nText(el('summary'), 'folders.refsOptional');
    const filter = el('input');
    filter.type = 'text';
    i18nAttr(filter, 'placeholder', 'refs.filterPlaceholder');
    filter.autocomplete = 'off';
    const list = el('div', null, 'extra-file-list');
    files.append(filesSummary, filter, list);

    node.append(pathLabel, controls, status, warnings, access, trust, files);

    const checked = () => [...list.querySelectorAll('input:checked')].map(item => item.value);
    // The summary text depends on the count, so it is repainted (not data-i18n translated) on language change.
    const paintSummary = count => {
      delete filesSummary.dataset.i18n;
      filesSummary.textContent = count ? t('folders.refsSelected', { count }) : t('folders.refsOptional');
    };
    const paintStatus = () => {
      const result = state.meta;
      if (!result) return;
      status.textContent = folderStatusText(result) + (result.git ? ` · ${gitText(result.git)}` : '');
    };
    const updateSummary = () => {
      const count = checked().length;
      paintSummary(count);
      onChange();
    };
    filter.oninput = () => {
      const q = filter.value.trim().toLowerCase();
      for (const label of list.querySelectorAll('label')) {
        label.hidden = Boolean(q && !label.querySelector('input').checked && !label.dataset.path.includes(q));
      }
    };

    function clear() {
      state.request += 1;
      state.root = undefined;
      state.meta = undefined;
      status.hidden = warnings.hidden = access.hidden = trust.hidden = files.hidden = true;
      list.replaceChildren();
      onChange();
    }
    path.oninput = clear;
    path.onkeydown = event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        inspect.click();
      }
    };
    inspect.onclick = async () => {
      const value = path.value.trim();
      if (!value) return notice(t('err.folderPathRequired'));
      const request = ++state.request;
      inspect.disabled = true;
      inspect.textContent = t('folders.inspecting');
      try {
        const result = await api('/local-files', { root: value });
        if (request !== state.request) return;
        if (rows.some(row => row !== entry && row.root() === result.root)) throw new Error(t('err.folderDuplicate'));
        state.root = result.root;
        state.meta = result;
        path.value = result.root;
        delete title.dataset.i18n;
        title.textContent = folderName(result.root);
        status.hidden = false;
        paintStatus();
        const warn = result.customizations?.warnings ?? [];
        warnings.hidden = warn.length === 0;
        warnings.textContent = warn.join(' ');
        trust.hidden = !result.customizations?.agyWorkspaceHooks;
        trustBox.checked = false;
        access.hidden = false;
        files.hidden = result.files.length === 0;
        list.replaceChildren(...result.files.map(file => {
          const label = el('label');
          label.dataset.path = file.toLowerCase();
          const box = el('input');
          box.type = 'checkbox';
          box.value = file;
          box.onchange = updateSummary;
          label.append(box, el('span', file));
          return label;
        }));
        updateSummary();
      } catch (error) {
        if (request === state.request) report(error);
      } finally {
        inspect.disabled = false;
        inspect.textContent = t('folders.inspect');
      }
    };
    remove.onclick = () => {
      state.request += 1;
      rows.splice(rows.indexOf(entry), 1);
      node.remove();
      refreshAdd();
      onChange();
    };

    const entry = {
      node,
      root: () => state.root,
      pathValue: () => path.value.trim(),
      relabel() {
        paintStatus();
        if (state.meta) paintSummary(checked().length);
        else if (!filesSummary.dataset.i18n) paintSummary(0);
      },
      project: () => state.root && {
        root: state.root,
        accessMode: node.querySelector(`input[name="extra-access-${id}"]:checked`)?.value ?? 'live-readonly',
        allowWorkspaceHooks: trustBox.checked,
        files: checked(),
      },
    };
    rows.push(entry);
    container.append(node);
    refreshAdd();
    path.focus();
    onChange();
  }

  addButton.onclick = add;
  return {
    rows,
    refreshAdd,
    // Throws when a row has text but was never inspected, so nothing is silently dropped.
    projects() {
      return rows.map(row => {
        if (!row.root()) {
          if (row.pathValue()) throw new Error(t('err.folderNotInspected'));
          return undefined;
        }
        return row.project();
      }).filter(Boolean);
    },
    inspected: () => rows.filter(row => row.root()),
    // Language switch: re-label every row (static labels follow data-i18n; counts and status are repainted here).
    relabel() {
      refreshAdd();
      for (const row of rows) row.relabel();
    },
    clear() {
      for (const row of [...rows]) row.node.remove();
      rows.length = 0;
      refreshAdd();
      onChange();
    },
  };
}
