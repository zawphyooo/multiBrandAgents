import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';

const publicDir = new URL('../public/', import.meta.url);

test('flow modules never use innerHTML, inline styles, eval or inline event handlers', async () => {
  const files = (await readdir(publicDir)).filter(name => /^(flow|impl)-.*\.js$/.test(name));
  assert.deepEqual(files.sort(), ['flow-layout.js', 'flow-model.js', 'flow-telemetry.js', 'flow-view.js', 'flow-viewport.js', 'impl-model.js', 'impl-view.js']);
  const forbidden = [
    [/innerHTML/, 'innerHTML'],
    [/insertAdjacentHTML/, 'insertAdjacentHTML'],
    [/outerHTML/, 'outerHTML'],
    [/setAttribute\(\s*['"]style['"]/, "setAttribute('style'"],
    [/\.cssText/, 'cssText'],
    [/\beval\s*\(/, 'eval('],
    [/new\s+Function/, 'new Function'],
    [/document\.write/, 'document.write'],
    [/\bon[a-z]+\s*=\s*['"]/, 'inline on…= handler string'],
    [/<style/i, '<style injection'],
  ];
  for (const file of files) {
    const source = await readFile(new URL(file, publicDir), 'utf8');
    for (const [pattern, label] of forbidden) assert.ok(!pattern.test(source), `${file} uses ${label}`);
  }
});

test('index.html: the export feedback is announced (role=status) and the flow root and toggle exist', async () => {
  const html = await readFile(new URL('index.html', publicDir), 'utf8');
  assert.match(html, /<p id="export-feedback"[^>]*role="status"/);
  assert.match(html, /id="flow-root"/);
  assert.match(html, /id="view-list"[^>]*aria-pressed/);
  assert.match(html, /id="view-flow"[^>]*aria-pressed/);
});

test('flow-view.js loads in node (no DOM access at import time) and exports createFlowView', async () => {
  const mod = await import('../public/flow-view.js');
  assert.equal(typeof mod.createFlowView, 'function');
});

// ---- Phase 2 grep checks -------------------------------------------------------------------------------------------------

import { en, my } from '../public/i18n.js';

test('the temporary Flow fold is gone, the narrow query is shared, and the static view toggle defaults to Flow', async () => {
  for (const name of await readdir(publicDir)) {
    if (!/\.(js|css|html)$/.test(name)) continue;
    const source = await readFile(new URL(name, publicDir), 'utf8');
    assert.ok(!source.includes('unresolved-fold'), `${name} still mentions unresolved-fold`);
  }
  const app = await readFile(new URL('app.js', publicDir), 'utf8');
  const start = app.indexOf('function applyFlowFullscreen()');
  const body = app.slice(start, app.indexOf('\n}\n', start));
  assert.ok(start > 0 && body.length > 40);
  assert.ok(!body.includes('innerWidth'), 'applyFlowFullscreen uses the shared media query, not innerWidth');
  assert.ok(body.includes('narrowMq.matches'));
  assert.ok(!/addEventListener\('resize'/.test(app.slice(app.indexOf('const narrowMq'), app.indexOf('const narrowMq') + 2500)), 'no window.resize listener for full screen');
  const html = await readFile(new URL('index.html', publicDir), 'utf8');
  assert.match(html, /id="view-flow"[^>]*aria-pressed="true"/);
  assert.match(html, /id="view-list"[^>]*aria-pressed="false"/);
  assert.match(html, /id="flow-stop"/);
  assert.match(html, /id="flow-list"/);
});

test('the Flow outcome renderer has no List banner ids (only the List markup owns them)', async () => {
  const app = await readFile(new URL('app.js', publicDir), 'utf8');
  const from = app.indexOf('function buildOutcomeControls');
  const to = app.indexOf('// The adapter the flow view calls once per panel section');
  assert.ok(from > 0 && to > from);
  const renderer = app.slice(from, to);
  for (const id of ['add-round-btn', 'finalize-btn', 'budget-raise', 'budget-continue-btn', 'budget-accept-btn']) {
    // The exact id as a string or selector; the shared CSS class budget-raise-input is allowed.
    assert.ok(!renderer.includes(`'${id}'`) && !renderer.includes(`"${id}"`) && !renderer.includes(`#${id}`), `the Flow outcome renderer mentions ${id}`);
  }
  assert.ok(!/\.id\s*=/.test(renderer), 'no id assignments in the Flow outcome renderer');
  for (const action of ['add-round', 'accept-final', 'budget-continue', 'budget-accept', 'retry-run']) assert.ok(renderer.includes(`'${action}'`), action);
  const html = await readFile(new URL('index.html', publicDir), 'utf8');
  for (const id of ['add-round-btn', 'finalize-btn', 'budget-raise']) assert.equal(html.split(`id="${id}"`).length - 1, 1, `${id} exists once in the List markup`);
});

test('every 760px media query in styles.css is a Flow breakpoint mirrored by FLOW_NARROW_PX', async () => {
  const { FLOW_NARROW_PX } = await import('../public/flow-layout.js');
  const css = await readFile(new URL('styles.css', publicDir), 'utf8');
  const queries = [...css.matchAll(/@media \(max-width:\s*(\d+)px\)/g)].map(match => Number(match[1]));
  assert.ok(queries.includes(FLOW_NARROW_PX));
  for (const block of css.matchAll(/@media \(max-width:\s*760px\)\s*\{/g)) assert.equal(FLOW_NARROW_PX, 760, `query at ${block.index}`);
});

test('i18n: retired Flow hints are gone and the Phase 2 keys exist in English and Burmese', () => {
  for (const key of ['flow.clarify.useControls', 'flow.outcome.actionsAbove']) {
    assert.ok(!Object.hasOwn(en, key) && !Object.hasOwn(my, key), `${key} was removed`);
  }
  const keys = [
    'flow.toolbar.follow', 'flow.toolbar.followHint', 'flow.toolbar.followOffScreen', 'flow.pill.approval', 'flow.pill.paused', 'flow.pill.pausedMore',
    'flow.pill.clarifyUser', 'flow.pill.unsettled', 'flow.pill.budget', 'flow.pill.openOutcome', 'flow.titlebar.listHint', 'flow.clarify.newerBrief',
    'flow.clarify.useNewer', 'flow.announce.completed', 'flow.announce.completedMany', 'flow.announce.needsYou', 'flow.announce.failed',
    'flow.announce.round', 'flow.announce.outcome', 'flow.announce.runFailed', 'flow.outcome.roundsCeiling', 'flow.outcome.stateOnly', 'flow.model.cliDefault',
  ];
  for (const key of keys) {
    assert.ok(Object.hasOwn(en, key), `en ${key}`);
    assert.ok(Object.hasOwn(my, key) && /[က-႟]/.test(my[key]), `my ${key}`);
  }
});

test('flow-view.js regressions found in browser QA: node clicks are not re-read as canvas clicks, and re-layout keeps focus', async () => {
  const source = await readFile(new URL('flow-view.js', publicDir), 'utf8');
  // A node click re-renders the nodes mid-bubble; the canvas handler must skip events the world handler consumed.
  assert.match(source, /handledClicks\s*=\s*new WeakSet\(\)/);
  assert.match(source, /handledClicks\.add\(event\)/);
  assert.match(source, /handledClicks\.has\(event\)/);
  // Re-appending nodes drops keyboard focus, so renderTopology must restore it.
  assert.match(source, /focused\.focus\(\{ preventScroll: true \}\)/);
});
