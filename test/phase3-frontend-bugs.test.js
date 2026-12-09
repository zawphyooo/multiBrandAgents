import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { renderMarkdownSafe } from '../public/markdown-diff.js';
import { buildFlowGraph } from '../public/flow-model.js';

test('B1: renderMarkdownSafe never hangs on empty list/heading markers (subprocess timeout guard)', () => {
  const cases = ['- ', '* ', '+ ', '1. ', '23.   ', '# ', '## ', '###   ', 'Para\n- \nNext', 'Para\n## \nEnd'];
  const script = `
    import { renderMarkdownSafe } from './public/markdown-diff.js';
    const cases = ${JSON.stringify(cases)};
    for (const c of cases) {
      const html = renderMarkdownSafe(c);
      if (typeof html !== 'string') throw new Error('bad output');
    }
    console.log('OK');
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 3000,
    encoding: 'utf8',
  });
  assert.equal(out.trim(), 'OK');
});

test('B1: renderMarkdownSafe preserves URLs with &, apostrophe, **, ~~ and blocks unsafe protocols', () => {
  const md = [
    '[a](https://example.com/a?x=1&y=2)',
    "[b](https://example.com/it's-here)",
    '[c](https://example.com/a**b**c/~~d~~)',
    '[**bold** `code`](https://example.com/ok)',
    '[bad](javascript:alert(1))',
    '<script>alert(1)</script>',
  ].join('\n\n');
  const html = renderMarkdownSafe(md);
  assert.ok(html.includes('href="https://example.com/a?x=1&amp;y=2"'), 'single-escaped &');
  assert.ok(!html.includes('&amp;amp;'), 'no double-escaped &');
  assert.ok(html.includes('href="https://example.com/it&#39;s-here"'), 'single-escaped apostrophe');
  assert.ok(!html.includes('&amp;#39;'), 'no double-escaped apostrophe');
  assert.ok(html.includes('href="https://example.com/a**b**c/~~d~~"'), 'emphasis does not corrupt href');
  assert.ok(html.includes('<strong>bold</strong> <code>code</code>'), 'inline formatting inside link label works');
  assert.ok(!html.includes('javascript:'), 'javascript: link blocked');
  assert.ok(!html.includes('<script>'), 'script tag escaped');
});

test('B2: implement Flow nodes expose backend streamKey and match call-ledger telemetry attempts', () => {
  const run = {
    id: 'impl-1',
    mode: 'implement',
    state: 'running',
    planOf: 'plan-1',
    calls: [
      { key: 'p1', promptBytes: 12000, toolCalls: 4 },
      { key: 'b1-r1', promptBytes: 8000, toolCalls: 0 },
    ],
    implement: {
      stage: 'reviewing',
      plan: { version: 1, hash: 'abc', text: '# Plan' },
      config: { maxRounds: 3, maxGateFixes: 2 },
      rounds: [{
        round: 1,
        kind: 'normal',
        passes: [{ id: 'p1', kind: 'implement', provider: 'claude', state: 'completed', telemetry: { v: 2, model: 'claude-sonnet-5-5', durationMs: 4200, usage: { inputTokens: 1000, outputTokens: 200 } } }],
        gates: [{ id: 'g1', state: 'passed', results: [] }],
        batches: [{
          id: 'b1',
          kind: 'initial',
          reviews: [{ slotId: 'r1', provider: 'codex', label: 'Codex', state: 'running', startedAt: new Date().toISOString() }],
        }],
      }],
    },
  };
  const graph = buildFlowGraph(run);
  const implNode = graph.index.get('round-1-impl');
  const revNode = graph.index.get('round-1-r1');
  assert.equal(implNode.streamKey, 'p1');
  assert.equal(implNode.telemetry?.attempts, 1, 'implement pass matches call ledger via pass.id');
  assert.equal(implNode.telemetry?.toolCalls, 4);
  assert.equal(revNode.streamKey, 'b1-r1');
  assert.equal(revNode.telemetry?.attempts, 1, 'implement review matches call ledger via batch.id-slotId');
});

test('B2/B3/B4: app.js and impl-view.js wire List-view sig gating, CSS.escape, preserveForm, and liveStreamBox', async () => {
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(app, /contentEl\.dataset\.sig === consensusSig/, 'consensus tabs gated on signature');
  assert.match(app, /CSS\.escape\(item\.key\)/, 'Jump to live escapes stream key');
  assert.match(app, /refreshCapabilities\(\{ preserveForm: true \}\)/, 'confirmUnverified preserves composer selections');
  const implView = await readFile(new URL('../public/impl-view.js', import.meta.url), 'utf8');
  assert.match(implView, /function liveStreamBox/, 'impl-view renders live stream container');
  assert.match(implView, /let renderSeq = 0/, 'buildDiffViewer guards against stale fetch races');
});
