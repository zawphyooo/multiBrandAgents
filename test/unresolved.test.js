import assert from 'node:assert/strict';
import test from 'node:test';
import { collectUnresolved, linkSections, planSections, severityOf, splitItems } from '../public/unresolved.js';

const plan = `# Plan

## 1. Goals
Ship it.

## 6. Workflow execution
Steps run in order.

### 6.2 Retry
Retries branch.

## 8. Permissions
Read-only.
`;

test('splitItems keeps continuation lines with their item and drops "None"', () => {
  assert.deepEqual(splitItems('None — ready to settle.'), []);
  assert.deepEqual(splitItems('None.'), []);
  const items = splitItems('1. [High] §6 retry is unsafe\n   - fix: branch\n2. [Medium] Permissions too broad');
  assert.equal(items.length, 2);
  assert.match(items[0], /fix: branch/);
});

test('severityOf reads bracket tags and "High:" prefixes', () => {
  assert.equal(severityOf('[High] x'), 'high');
  assert.equal(severityOf('Blocker: x'), 'critical');
  assert.equal(severityOf('Medium — y'), 'medium');
  assert.equal(severityOf('plain text'), '');
});

test('linkSections matches § numbers, Section N.M and heading titles', () => {
  const sections = planSections(plan);
  assert.deepEqual(linkSections('see §6', sections).map(s => s.number), ['6']);
  assert.deepEqual(linkSections('Section 6.2 retry', sections).map(s => s.number), ['6.2']);
  assert.deepEqual(linkSections('the Permissions part is vague', sections).map(s => s.number), ['8']);
  assert.match(sections.find(s => s.number === '8').excerpt, /Read-only/);
});

test('collectUnresolved lists only non-settled reviewers of the last round, linked to the reviewed plan', () => {
  const run = {
    consensus: {
      plans: [{ version: 1, text: '# Old' }, { version: 2, text: plan }],
      rounds: [
        { round: 1, planVersion: 1, reviews: [{ state: 'completed', settled: false, label: 'Old', blockingSection: '- [High] old' }] },
        {
          round: 2,
          planVersion: 2,
          reviews: [
            { state: 'completed', settled: true, label: 'Claude', blockingSection: 'None — ready to settle.' },
            {
              state: 'completed',
              settled: false,
              label: 'Codex',
              summary: 'Retry is unsafe.',
              blockingSection: '1. [High] §6.2 retry reuses stale reviews\n2. [Medium] Permissions need a profile',
              disagreementsSection: 'Prefer JSON findings over Markdown.',
            },
          ],
        },
      ],
    },
  };
  const result = collectUnresolved(run);
  assert.equal(result.round, 2);
  assert.equal(result.planVersion, 2);
  assert.equal(result.reviewers.length, 1);
  assert.equal(result.reviewers[0].label, 'Codex');
  assert.equal(result.total, 3);
  const [first, second, third] = result.reviewers[0].items;
  assert.equal(first.severity, 'high');
  assert.equal(first.sections[0].number, '6.2');
  assert.equal(second.sections[0].number, '8');
  assert.equal(third.kind, 'disagreement');
});
