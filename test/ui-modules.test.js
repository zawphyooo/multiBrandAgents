import assert from 'node:assert/strict';
import test from 'node:test';
import { describeEstimate, estimateCalls } from '../public/estimate.js';
import { renderMarkdownSafe } from '../public/markdown-diff.js';
import { clarifyMaxTurns } from '../src/consensus.js';

test('estimate: consensus = clarify turns + draft + rounds x (reviewers + revision)', () => {
  assert.equal(clarifyMaxTurns, 5, 'estimate.js mirrors the server constant');
  const base = { strategy: 'consensus', maxRounds: 3, author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }, { provider: 'agy' }] };
  assert.equal(estimateCalls({ ...base }).calls, 1 + 3 * (2 + 1));
  assert.equal(estimateCalls({ ...base, clarify: true }).calls, 5 + 1 + 3 * 3);
  assert.equal(estimateCalls({ ...base, existing: true, clarify: true }).calls, 3 * 3, 'existing plan: no draft, no clarify');
  assert.equal(estimateCalls({ ...base, reviewers: [{ provider: 'manual' }, { provider: 'codex' }] }).calls, 1 + 3 * 2, 'manual reviewers make no call');
  assert.equal(estimateCalls({ ...base, author: { provider: 'manual' }, clarify: true }).calls, 3 * 2);
  assert.equal(estimateCalls({ ...base, maxRounds: 6 }).calls, 1 + 6 * 3);
});

test('estimate: single-pass counts steps and flags per-token providers', () => {
  const perToken = id => id === 'api:gw' || id === 'claude';
  const result = estimateCalls({ strategy: 'classic', steps: [{ provider: 'claude' }, { provider: 'manual' }, { provider: 'api:gw' }], perToken });
  assert.equal(result.calls, 2);
  assert.deepEqual(result.billedProviders, ['claude', 'api:gw']);
  assert.equal(result.perToken, true);
  assert.equal(describeEstimate(result, id => id.toUpperCase()), 'Up to 2 model calls. Billed per token: CLAUDE, API:GW.');
  const free = estimateCalls({ strategy: 'classic', steps: [{ provider: 'codex' }], perToken });
  assert.equal(describeEstimate(free), 'Up to 1 model call.');
  const consensus = estimateCalls({ strategy: 'consensus', maxRounds: 2, author: { provider: 'codex' }, reviewers: [{ provider: 'api:gw' }], perToken });
  assert.equal(consensus.perToken, true);
  assert.deepEqual(consensus.billedProviders, ['api:gw']);
});

test('nested lists render with mixed ordered/unordered nesting and stay sanitized', () => {
  const html = renderMarkdownSafe('1. Q?\n   - option A\n   - option B\n2. Next question\n   1. sub one\n   2. sub two');
  assert.equal(
    html,
    '<ol><li>Q?<ul><li>option A</li><li>option B</li></ul></li><li>Next question<ol><li>sub one</li><li>sub two</li></ol></li></ol>',
  );
  const deep = renderMarkdownSafe('- a\n  - b\n    - c\n- d');
  assert.equal(deep, '<ul><li>a<ul><li>b<ul><li>c</li></ul></li></ul></li><li>d</li></ul>');
  // Marker change at the same level starts a new list; dedent returns to the parent level.
  assert.equal(renderMarkdownSafe('- x\n1. y'), '<ul><li>x</li></ul>\n<ol><li>y</li></ol>');
  assert.equal(renderMarkdownSafe('1. a\n   - b\n2. c'), '<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>');
  assert.match(renderMarkdownSafe('- [x] done\n  - [ ] sub'), /<span class="md-check checked">.*<ul><li><span class="md-check">/);
  const evil = renderMarkdownSafe('1. <img src=x onerror=alert(1)>\n   - [click](javascript:alert(1)) <script>x</script>');
  assert.ok(!/<img|<script|href="javascript/i.test(evil));
  assert.match(evil, /&lt;img/);
  const tabs = renderMarkdownSafe('- a\n\t- b');
  assert.equal(tabs, '<ul><li>a<ul><li>b</li></ul></li></ul>');
  const many = '- 0\n' + Array.from({ length: 12 }, (_, i) => ' '.repeat((i + 1) * 2) + '- ' + (i + 1)).join('\n');
  assert.ok(renderMarkdownSafe(many).includes('<li>12</li>'), 'very deep nesting degrades instead of failing');
});
