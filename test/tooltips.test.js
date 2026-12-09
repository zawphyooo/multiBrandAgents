import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { en, my } from '../public/i18n.js';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const settingsJs = readFileSync(new URL('../public/settings.js', import.meta.url), 'utf8');

test('tooltips: every tip key used in the page and Settings exists in both languages', () => {
  const used = new Set([
    ...[...html.matchAll(/data-i18n-title="(tip\.[^"]+)"/g)].map(m => m[1]),
    ...[...settingsJs.matchAll(/'(tip\.[a-zA-Z.]+)'/g)].map(m => m[1]),
  ]);
  assert.ok(used.size >= 15, `expected many tips, found ${used.size}`);
  for (const key of used) {
    assert.ok(en[key], `en missing ${key}`);
    assert.ok(my[key], `my missing ${key}`);
  }
});

test('tooltips: every label-derived tip points at a real label key, and limit tips cover every limit', () => {
  for (const key of Object.keys(en).filter(k => k.startsWith('tip.s.') || k.startsWith('tip.rs.'))) {
    const label = key.slice(4);
    const explicit = settingsJs.includes(`'${key}'`) || html.includes(`"${key}"`);
    assert.ok(en[label] || explicit, `${key} has no label ${label} and is not used explicitly`);
  }
  for (const limit of ['maxRoundsCeiling', 'totalRoundsCeiling', 'maxReviewers', 'clarifyMaxTurns', 'maxModelCalls',
    'referenceFilesMax', 'referenceContextKiB', 'contextKiB', 'artifactMaxKiB', 'planTargetKiB']) {
    assert.ok(en[`tip.limit.${limit}`] && my[`tip.limit.${limit}`], limit);
  }
});

test('tooltips: label lookup works in both languages', async () => {
  const { setLanguage, t } = await import('../public/i18n.js');
  const { tipKeyFor } = await import('../public/settings.js');
  for (const language of ['en', 'my']) {
    setLanguage(language, { cache: false });
    assert.equal(tipKeyFor(t('s.cliPath')), 'tip.s.cliPath', language);
    assert.equal(tipKeyFor(t('rs.toolRestrictions')), 'tip.rs.toolRestrictions', language);
    assert.equal(tipKeyFor('no such label'), null);
  }
  setLanguage('en', { cache: false });
});
