import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { en, my } from '../public/i18n.js';

const publicDir = new URL('../public/', import.meta.url);
const read = name => readFile(new URL(name, publicDir), 'utf8');

test('visual tokens match the plan: surfaces, lines, text, focus, status', async () => {
  const css = await read('styles.css');
  const root = css.slice(css.indexOf(':root {'), css.indexOf('* { box-sizing'));
  const expected = {
    '--bg': '#111310', '--panel': '#191d17', '--panel-alt': '#21271f', '--soft': '#2b3427', '--line': '#394336', '--line-bright': '#74826e',
    '--ink': '#f1f4ec', '--muted': '#b1bbab', '--focus': '#a9cbff', '--lime': '#ccf279', '--lime-dim': '#2b371d', '--cyan': '#82e3d9',
    '--live-fill': '#173631', '--amber': '#ffd080', '--amber-dim': '#392d19', '--warn': '#ffa893', '--warn-dim': '#39251f', '--on-primary': '#17200f',
  };
  for (const [name, value] of Object.entries(expected)) assert.match(root, new RegExp(`${name}:\\s*${value}\\b`, 'i'), name);
  assert.match(css, /outline: 2px solid var\(--focus\);\s*outline-offset: 2px/);
});

test('contrast: secondary text and the essential boundary meet 4.5:1 and 3:1 on the raised surface', () => {
  const lum = hex => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  assert.ok(ratio('#b1bbab', '#21271f') >= 4.5, 'muted on panel-alt');
  assert.ok(ratio('#74826e', '#21271f') >= 3, 'line-bright on panel-alt');
  assert.ok(ratio('#f1f4ec', '#111310') >= 4.5);
  assert.ok(ratio('#17200f', '#ccf279') >= 4.5, 'primary text');
  assert.ok(ratio('#ffd080', '#392d19') >= 4.5, 'amber on its fill');
  assert.ok(ratio('#ffa893', '#39251f') >= 4.5, 'warn on its fill');
  assert.ok(ratio('#82e3d9', '#173631') >= 4.5, 'cyan on the live fill');
  assert.ok(ratio('#a9cbff', '#111310') >= 3, 'focus ring');
});

test('the composer has one sticky Start action associated with the workflow form', async () => {
  const html = await read('index.html');
  const css = await read('styles.css');
  assert.equal([...html.matchAll(/id="start"/g)].length, 1, 'one Start button');
  const footer = html.slice(html.indexOf('class="create-footer"'));
  const preview = footer.indexOf('id="run-preview"');
  const estimate = footer.indexOf('id="call-estimate"');
  const start = footer.indexOf('id="start"');
  assert.ok(preview > 0 && preview < estimate && estimate < start, 'preview, then estimate, then Start');
  assert.ok(!/create-side[^{]*\{[^}]*position:\s*sticky/.test(css), 'the composer column is not sticky');
  assert.match(css, /\.composer-actions\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0/s);
  assert.match(html, /<button id="start"[^>]*form="create"/);
  assert.match(css, /\.create-footer\s*\{[^}]*grid-column|\.create-footer \{ grid-column: 1 \/ -1; \}/s);
  assert.ok(html.includes('id="call-summary"'), 'a call summary beside the participants');
  assert.match(css, /\.model-row\s*\{\s*display:\s*flex;\s*flex-wrap:\s*wrap/, 'the effort field wraps instead of clipping');
});

test('shell: wrapping header, bounded desktop shell, navigation disclosure, document scroll on narrow screens', async () => {
  const css = await read('styles.css');
  assert.match(css, /header\s*\{[^}]*flex-wrap:\s*wrap[^}]*min-height:\s*58px/s);
  assert.ok(!/header\s*\{[^}]*[^-]height:\s*58px/s.test(css), 'no fixed header height');
  assert.match(css, /@media \(min-width: 761px\)\s*\{[^}]*body\s*\{[^}]*height:\s*100vh/s);
  assert.match(css, /body\.nav-compact aside\.nav-open \.nav-body/);
  const narrow = css.slice(css.lastIndexOf('/* ---------- Shell ---------- */'));
  assert.match(narrow, /@media \(max-width: 760px\)\s*\{[^}]*body\s*\{[^}]*height:\s*auto/s);
  const html = await read('index.html');
  assert.match(html, /id="nav-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="nav-body"/);
  assert.match(html, /id="run-details-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="run-details"/);
});

test('run headers: the title is one visual line and its full value stays reachable', async () => {
  const css = await read('styles.css');
  const html = await read('index.html');
  assert.match(css, /\.run-title\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/s);
  const titlebar = css.match(/\.flow-titlebar-title\s*\{[^}]*\}/s)[0];
  assert.ok(titlebar.includes('white-space: nowrap') && titlebar.includes('text-overflow: ellipsis'));
  assert.match(html, /<button id="flow-titlebar-title"[^>]*aria-expanded="false"/);
  assert.match(html, /id="run-full-title"/);
  assert.match(html, /id="rename-run"/);
  assert.match(html, /id="rename-input"[^>]*maxlength="120"/);
});

test('verdict pills stay intact, badges never read as raw enum literals, and Myanmar pills are sentence case', async () => {
  const css = await read('styles.css');
  assert.match(css, /\.pill, \.verdict-pill, \.flow-verdict\s*\{[^}]*white-space:\s*nowrap[^}]*flex-shrink:\s*0/s);
  assert.match(css, /\.unresolved-reviewer-head\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(css, /:lang\(my\) \.pill[^{]*\{[^}]*text-transform:\s*none/s);
  const app = await read('app.js');
  assert.ok(!/'NEEDS_REVISION'|'SETTLED ✓'|`NEEDS REVISION/.test(app), 'verdicts are localized');
  for (const key of ['tl.sum.settled', 'tl.sum.needs']) assert.ok(!/NEEDS_REVISION|SETTLED/.test(en[key]) && !/NEEDS_REVISION|SETTLED/.test(my[key]), key);
});

test('flow styles: card slots, simplified far cards, reduced motion, sheet and drawer rules', async () => {
  const css = await read('styles.css');
  assert.match(css, /--flow-node-w:\s*256px/);
  assert.match(css, /--flow-node-h:\s*144px/);
  assert.match(css, /:lang\(my\) \.flow-root\s*\{[^}]*--flow-slot-title:\s*56px[^}]*--flow-slot-line:\s*24px/s);
  assert.match(css, /\.flow--far \.flow-slot-sub[^{]*\{\s*display:\s*none/);
  assert.match(css, /prefers-reduced-motion: reduce\)\s*\{[^}]*\.flow-edge\.edge-active[^}]*animation:\s*none/s);
  assert.match(css, /\.flow-sheet\s*\{[^}]*dvh/s);
  assert.match(css, /safe-area-inset-bottom/);
  assert.match(css, /\.flow-panel \.doc[^{]*\{[^}]*max-height:\s*none/s, 'no nested vertical scroll in the drawer');
  assert.match(css, /\.flow-canvas\s*\{[^}]*touch-action:\s*none/s);
});

test('Settings: one Save in an opaque action row, section links, grouped cards and Save settings and test labels', async () => {
  const css = await read('styles.css');
  const source = await read('settings.js');
  assert.match(css, /\.settings-actions\s*\{[^}]*position:\s*sticky[^}]*background:\s*var\(--bg\)/s);
  assert.match(css, /max-height: 520px/, 'the sticky row is released on short viewports');
  assert.equal(en['s.saveAndTest'], 'Save settings and test');
  assert.equal([...source.matchAll(/t\('s\.saveAndTest'\)/g)].length, 3, 'CLI, custom agent and API actions');
  assert.ok(!/t\('s\.testCli'\)|t\('s\.testVersion'\)|t\('s\.testConnection'\)/.test(source));
  assert.equal([...source.matchAll(/saveThenTest\(/g)].length >= 4, true);
  assert.match(source, /<fieldset|el\('fieldset'/);
  for (const key of ['s.state.dirty', 's.state.saving', 's.state.saved', 's.state.failed', 's.testSaveFailed']) assert.ok(en[key] && my[key], key);
});

test('no public module writes inline styles, event-handler attributes or eval (CSP: style-src and script-src self)', async () => {
  for (const file of (await readdir(publicDir)).filter(name => name.endsWith('.js'))) {
    const source = await read(file);
    for (const [pattern, label] of [[/setAttribute\(\s*['"]style['"]/, "setAttribute('style'"], [/\.cssText/, 'cssText'], [/\beval\s*\(/, 'eval('], [/new\s+Function/, 'new Function'], [/<style/i, '<style']]) {
      assert.ok(!pattern.test(source), `${file} uses ${label}`);
    }
  }
  const html = await read('index.html');
  assert.ok(!/\sstyle="/.test(html) && !/\son[a-z]+="/.test(html) && !/<style/i.test(html));
});

test('every new string has English and Burmese entries with matching placeholders', () => {
  for (const key of Object.keys(en).filter(name => /^(preview|flow\.meta|flow\.zoom|flow\.rounds|s\.state|s\.group|verdict|nav\.toggle|history\.(empty|loading|loadFailed)|conn\.stale|run\.(rename|details|gone)|providers\.none)/.test(name))) {
    assert.ok(Object.hasOwn(my, key), `${key} has a Burmese entry`);
    const holes = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort().join();
    assert.equal(holes(my[key]), holes(en[key]), `${key} placeholders`);
  }
});
