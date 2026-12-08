import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test, { afterEach } from 'node:test';
import { describeEstimate, estimateCalls } from '../public/estimate.js';
import {
  applyStaticTranslations, en, getLanguage, initLanguage, languages, my, onLanguageChange, setLanguage, t, tn, tOr,
} from '../public/i18n.js';
import { runSettingsErrors } from '../public/run-settings.js';
import { limitErrors } from '../public/settings.js';
import { defaultLimits, defaultSettings, runLimitSpecs, validateSettings } from '../src/settings.js';

afterEach(() => setLanguage('en', { cache: false }));

test('t(): {name} interpolation, unknown params stay visible, unknown keys fall back to the key', () => {
  assert.equal(t('folders.max', { max: 5 }), 'At most 5 folders per run.');
  assert.equal(t('unresolved.ref', { version: 2, title: 'Rollback' }), 'Plan v2 → Rollback');
  assert.equal(t('folders.max', {}), 'At most {max} folders per run.');
  assert.equal(t('s.argsHelp').includes('{model}'), true, 'placeholders without params are left alone');
  assert.equal(t('telemetry.cost', { cost: '0.0123' }), '~$0.0123 API-equiv');
  assert.equal(t('no.such.key'), 'no.such.key');
  assert.equal(tOr('no.such.key', 'raw'), 'raw');
  assert.equal(tn('busy.runs', 1), 'Working: 1 run');
  assert.equal(tn('busy.runs', 3), 'Working: 3 runs');
});

test('setLanguage switches output, notifies listeners and ignores unknown languages', () => {
  const seen = [];
  const off = onLanguageChange(language => seen.push(language));
  assert.equal(getLanguage(), 'en');
  setLanguage('my', { cache: false });
  assert.equal(getLanguage(), 'my');
  assert.equal(t('common.cancel'), my['common.cancel']);
  assert.notEqual(t('common.cancel'), en['common.cancel']);
  assert.equal(t('folders.max', { max: 5 }), my['folders.max'].replace('{max}', '5'));
  assert.equal(tn('busy.runs', 2), my['busy.runs.other'].replace('{count}', '2'));
  setLanguage('fr', { cache: false });
  assert.equal(getLanguage(), 'en', 'unknown language falls back to English');
  off();
  setLanguage('my', { cache: false });
  assert.deepEqual(seen, ['my', 'en']);
});

test('missing Burmese keys fall back to English', () => {
  const key = 'common.cancel';
  const saved = my[key];
  delete my[key];
  try {
    setLanguage('my', { cache: false });
    assert.equal(t(key), en[key]);
  } finally {
    my[key] = saved;
  }
});

test('language is cached in localStorage and read back for first paint', () => {
  const store = new Map();
  globalThis.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  try {
    setLanguage('my');
    assert.equal([...store.values()][0], 'my');
    setLanguage('en', { cache: false });
    assert.equal(initLanguage(), 'my');
    store.set([...store.keys()][0], 'zz');
    assert.equal(initLanguage(), 'en');
  } finally {
    delete globalThis.localStorage;
  }
});

test('every Burmese key exists in English, uses the same {placeholders}, and is real Burmese text', () => {
  const placeholders = text => [...String(text).matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
  for (const [key, value] of Object.entries(my)) {
    assert.ok(Object.hasOwn(en, key), `my has "${key}" but en does not`);
    assert.deepEqual(placeholders(value), placeholders(en[key]), `${key}: placeholders differ between en and my`);
    assert.equal(typeof value, 'string');
  }
  for (const key of Object.keys(en)) assert.ok(Object.hasOwn(my, key), `en key "${key}" has no Burmese translation yet`);
  // Unicode Burmese block, not Zawgyi look-alikes in the Latin range; the dictionary must contain a lot of it.
  const burmese = Object.values(my).filter(value => /[က-႟]/.test(value)).length;
  assert.ok(burmese > Object.keys(my).length * 0.8, 'most entries are in Burmese script');
  assert.ok(!Object.values(my).some(value => /[-]/.test(value)), 'no private-use (Zawgyi-style) code points');
});

const publicDir = new URL('../public/', import.meta.url);

async function usedKeys() {
  const used = new Map(); // key -> where
  const note = (key, where) => used.set(key, where);
  for (const file of (await readdir(publicDir)).filter(name => name.endsWith('.js') && name !== 'i18n.js')) {
    const source = await readFile(new URL(file, publicDir), 'utf8');
    for (const [, key] of source.matchAll(/\b(?:t|tk|tOr|setConnection)\('([^']+)'/g)) note(key, file);
    for (const [, key] of source.matchAll(/\b(?:i18nText)\([^;]*?,\s*'([a-z]\w*(?:\.\w+)+)'\)/g)) note(key, file);
    for (const [, key] of source.matchAll(/\bi18nAttr\([^;]*?,\s*'[\w-]+',\s*'([a-z]\w*(?:\.\w+)+)'\)/g)) note(key, file);
    for (const [, key] of source.matchAll(/\btn\('([^']+)'/g)) {
      note(`${key}.one`, file);
      note(`${key}.other`, file);
    }
  }
  const html = await readFile(new URL('index.html', publicDir), 'utf8');
  for (const [, key] of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) note(key, 'index.html');
  return used;
}

test('every t()/tn()/tk() key used in public/*.js and every data-i18n key in index.html exists in English', async () => {
  const used = await usedKeys();
  assert.ok(used.size > 200, 'the scan found the UI strings');
  for (const [key, where] of used) assert.ok(Object.hasOwn(en, key), `"${key}" (used in ${where}) is missing from the English dictionary`);
  // Keys resolved at run time (state words, severities) are checked explicitly.
  for (const key of ['state.running', 'state.failed', 'state.waiting', 'state.held', 'sev.critical', 'sev.high', 'sev.medium', 'sev.low', 'conn.connected', 'conn.reconnecting', 'conn.notConnected', 'app.title']) {
    assert.ok(Object.hasOwn(en, key), key);
  }
  // Limits labels/help come from the server in English; each has a dictionary entry.
  for (const key of Object.keys(runLimitSpecs)) {
    assert.ok(Object.hasOwn(en, `s.limit.label.${key}`), `label for limit ${key}`);
    assert.ok(Object.hasOwn(en, `s.limit.help.${key}`), `help for limit ${key}`);
  }
});

test('English strings keep their original wording (existing helpers and tests still read the same)', () => {
  assert.equal(describeEstimate(estimateCalls({ strategy: 'classic', steps: [{ provider: 'codex' }] })), 'Up to 1 model call.');
  assert.equal(describeEstimate({ calls: 5, budget: 20, billedProviders: [], perToken: false }), 'Up to 5 model calls (budget 20).');
  assert.equal(
    describeEstimate({ calls: 2, budget: 0, billedProviders: ['a', 'b'], perToken: true }, id => id.toUpperCase()),
    'Up to 2 model calls. Billed per token: A, B.',
  );
  assert.match(limitErrors({ ...defaultLimits(), maxReviewers: 99 }, runLimitSpecs, {}).maxReviewers, /1 to 8/);
  const errors = runSettingsErrors({ maxRounds: '9' }, validateSettings({}));
  assert.match(errors.maxRounds, /^Max rounds: whole number from 1 to 6\.$/);
});

test('helpers that build UI text re-translate when the language changes', () => {
  setLanguage('my', { cache: false });
  assert.equal(describeEstimate({ calls: 3, budget: 0, billedProviders: [], perToken: false }), my['estimate.sentence'].replace('{text}', my['estimate.calls.other'].replace('{count}', '3')));
  assert.match(runSettingsErrors({ maxRounds: '9' }, validateSettings({})).maxRounds, /^Round အများဆုံး:/);
  assert.match(limitErrors({ ...defaultLimits(), maxReviewers: 99 }, runLimitSpecs, {}).maxReviewers, /1 မှ 8/);
});

test('applyStaticTranslations translates text, placeholder, title and aria-label from data-i18n attributes', () => {
  const makeNode = (attrs, selfMatch) => {
    const node = {
      attrs: { ...attrs },
      dataset: { i18n: attrs['data-i18n'] },
      textContent: '',
      getAttribute(name) { return this.attrs[name]; },
      setAttribute(name, value) { this.attrs[name] = value; },
      matches: () => false,
    };
    return node;
  };
  const text = makeNode({ 'data-i18n': 'common.cancel' });
  const field = makeNode({ 'data-i18n-placeholder': 'refs.filterPlaceholder', 'data-i18n-title': 'providers.recheck', 'data-i18n-aria-label': 'refs.ariaLabel' });
  const root = {
    matches: () => false,
    querySelectorAll(selector) {
      if (selector === '[data-i18n]') return [text];
      const attr = /\[(.+)\]/.exec(selector)[1];
      return [field].filter(node => attr in node.attrs);
    },
  };
  applyStaticTranslations(root);
  assert.equal(text.textContent, en['common.cancel']);
  assert.equal(field.attrs.placeholder, en['refs.filterPlaceholder']);
  setLanguage('my', { cache: false });
  applyStaticTranslations(root);
  assert.equal(text.textContent, my['common.cancel']);
  assert.equal(field.attrs.placeholder, my['refs.filterPlaceholder']);
  assert.equal(field.attrs.title, my['providers.recheck']);
  assert.equal(field.attrs['aria-label'], my['refs.ariaLabel']);
});

test('index.html: language switch, lang attribute, no inline script/style, only data-i18n keys that exist', async () => {
  const html = await readFile(new URL('index.html', publicDir), 'utf8');
  assert.match(html, /<html lang="en">/);
  assert.match(html, /data-lang="en"/);
  assert.match(html, /data-lang="my"/);
  assert.ok(!/<style[\s>]/i.test(html) && !/\sstyle="/i.test(html), 'CSP: no inline styles');
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'CSP: no inline scripts');
  const css = await readFile(new URL('styles.css', publicDir), 'utf8');
  assert.match(css, /:lang\(my\)[^{]*\{[^}]*Noto Sans Myanmar/s);
});

test('settings schema: defaults.uiLanguage accepts en/my, defaults to en, rejects anything else', () => {
  assert.deepEqual(languages, ['en', 'my']);
  assert.equal(defaultSettings().defaults.uiLanguage, 'en');
  assert.equal(validateSettings({}).defaults.uiLanguage, 'en');
  assert.equal(validateSettings({ defaults: { maxRounds: 2 } }).defaults.uiLanguage, 'en', 'settings saved before this option still load');
  assert.equal(validateSettings({ defaults: { uiLanguage: 'my' } }).defaults.uiLanguage, 'my');
  assert.equal(validateSettings({ defaults: { uiLanguage: 'en' } }).defaults.uiLanguage, 'en');
  for (const bad of ['fr', 'MY', '', 1, true, {}, []]) {
    assert.throws(() => validateSettings({ defaults: { uiLanguage: bad } }), /defaults\.uiLanguage/, `rejects ${JSON.stringify(bad)}`);
  }
});
