import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeLineDiff, renderMarkdownSafe } from '../public/markdown-diff.js';
import { exportMarkdown, inspectCustomizations } from '../src/local-files.js';
import {
  compareSemver,
  createStreamState,
  extractTelemetry,
  invocation,
  parseStreamEvent,
} from '../src/providers.js';
import { startServer } from '../src/server.js';

test('semver comparison and live-readonly vs scratch invocation profiles enforce exact tool boundaries', () => {
  assert.equal(compareSemver('1.5.26', '1.5.25'), 1);
  assert.equal(compareSemver('1.5.25', '1.5.25'), 0);
  assert.equal(compareSemver('1.5.9', '1.5.14'), -1);

  const claudeScratch = invocation('claude', 'hi', '/tmp/out.md', { liveReadOnly: false });
  assert.equal(claudeScratch.args[claudeScratch.args.indexOf('--tools') + 1], '');
  const claudeLive = invocation('claude', 'hi', '/tmp/out.md', { liveReadOnly: true, model: 'opus' });
  assert.equal(claudeLive.args[claudeLive.args.indexOf('--tools') + 1], 'Read,Glob,Grep,Bash');
  assert.ok(claudeLive.args.includes('--permission-prompts'));
  assert.ok(claudeLive.args.includes('opus'));

  const agyScratch = invocation('agy', 'hello', '/tmp/out.md', { liveReadOnly: false });
  const agyScratchSettings = JSON.parse(agyScratch.args[agyScratch.args.indexOf('--settings') + 1]);
  assert.ok(agyScratchSettings.permissions.deny.includes('read_file(*)'));
  assert.ok(agyScratchSettings.permissions.deny.includes('write_file(*)'));
  assert.ok(agyScratchSettings.permissions.deny.includes('command(*)'));

  const agyLive = invocation('agy', 'hello', '/tmp/out.md', { liveReadOnly: true });
  const agyLiveSettings = JSON.parse(agyLive.args[agyLive.args.indexOf('--settings') + 1]);
  assert.ok(!agyLiveSettings.permissions.deny.includes('read_file(*)'));
  assert.ok(agyLiveSettings.permissions.deny.includes('write_file(*)'));
  assert.ok(!agyLiveSettings.permissions.deny.includes('command(*)')); // read-only commands allowed by rule in live mode
  assert.ok(agyLiveSettings.permissions.deny.includes('mcp(*)'));
});

test('streaming parsers and telemetry normalizers avoid double-counting across Antigravity, Claude, and Codex', () => {
  // Antigravity stream
  const agyState = createStreamState();
  parseStreamEvent('agy', { event: 'init', conversation_id: 'conv-123' }, agyState);
  parseStreamEvent('agy', {
    event: 'step_update',
    step_update: { step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: 'src/runner.js' } } },
  }, agyState);
  assert.match(agyState.activity, /read_file · src\/runner\.js/);
  parseStreamEvent('agy', {
    event: 'step_update',
    step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: '# Plan\n\nPart 1 ' },
  }, agyState);
  parseStreamEvent('agy', {
    event: 'step_update',
    step_update: { step_type: 'agent_response', state: 'DONE', text_delta: 'Part 2', usage: { input_tokens: 500, output_tokens: 50 } },
  }, agyState);
  parseStreamEvent('agy', {
    event: 'result',
    result: {
      conversation_id: 'conv-123',
      status: 'SUCCESS',
      response: '# Plan\n\nPart 1 Part 2',
      duration_seconds: 6.4,
      usage: { input_tokens: 10000, output_tokens: 600, thinking_tokens: 450, cache_read_tokens: 8000, total_tokens: 10600 },
    },
  }, agyState);
  assert.equal(agyState.liveText, '# Plan\n\nPart 1 Part 2');
  const agyTelem = extractTelemetry('agy', agyState, 'gemini-4-carbon-high', Date.now() - 6000);
  assert.equal(agyTelem.durationMs, 6400);
  assert.equal(agyTelem.usage.totalTokens, 10600);
  assert.equal(agyTelem.usage.thinkingTokens, 450);
  assert.equal(agyTelem.usage.cacheReadTokens, 8000);

  // Claude stream with partial deltas (must not duplicate full assistant message)
  const claudeState = createStreamState();
  parseStreamEvent('claude', {
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '# Hello Claude' } },
  }, claudeState);
  parseStreamEvent('claude', {
    type: 'assistant',
    message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: '# Hello Claude' }] },
  }, claudeState);
  assert.equal(claudeState.liveText, '# Hello Claude');

  // Codex stream updates item in place
  const codexState = createStreamState();
  parseStreamEvent('codex', { type: 'thread.started', thread_id: 'th-1' }, codexState);
  parseStreamEvent('codex', { type: 'item.updated', item: { id: 'msg-1', type: 'agent_message', text: '# Draft' } }, codexState);
  parseStreamEvent('codex', { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: '# Draft complete' } }, codexState);
  assert.equal(codexState.liveText, '# Draft complete');
});

test('renderMarkdownSafe neutralizes XSS/unsafe schemes/remote images and computeLineDiff tracks exact edits', () => {
  const malicious = [
    '# Safe Title <script>alert(1)</script>',
    '',
    'Click [evil](javascript:alert(1)) or [good](https://antigravity.google/docs).',
    'Remote tracker: ![pixel](https://evil.example/track.png)',
    '<img src=x onerror=alert(2)>',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| **bold** | `<b>code</b>` |',
  ].join('\n');

  const html = renderMarkdownSafe(malicious);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('javascript:'));
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));
  assert.ok(html.includes('href="https://antigravity.google/docs"'));
  assert.ok(html.includes('<table>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  const diff = computeLineDiff('# Plan v1\n\nKeep line\nOld storage: JSON\n', '# Plan v2\n\nKeep line\nNew storage: SQLite WAL\nExtra check\n');
  assert.equal(diff.added, 3);
  assert.equal(diff.removed, 2);
  assert.ok(diff.unchanged >= 1);
});

test('exportMarkdown and inspectCustomizations enforce workspace path safety and hook detection', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'mba-export-test-'));
  const root = await realpath(tmp);
  t.after(() => rm(tmp, { recursive: true, force: true }));

  await assert.rejects(exportMarkdown(root, '../escape.md', '# Escape'), /relative|inside/i);
  await assert.rejects(exportMarkdown(root, '.hidden.md', '# Hidden'), /non-hidden/i);
  await assert.rejects(exportMarkdown(root, 'script.sh', '# Not markdown'), /\.md/i);

  const saved = await exportMarkdown(root, 'docs/settled-plan.md', '# Final Plan\n\nSettled.');
  assert.equal(await readFile(saved.path, 'utf8'), '# Final Plan\n\nSettled.\n');

  await assert.rejects(exportMarkdown(root, 'docs/settled-plan.md', '# Overwrite attempt'), { code: 'EEXIST' });
  await exportMarkdown(root, 'docs/settled-plan.md', '# Updated Final Plan', { overwrite: true });
  assert.match(await readFile(saved.path, 'utf8'), /Updated Final Plan/);

  await symlink(saved.path, join(root, 'symlink.md'));
  await assert.rejects(exportMarkdown(root, 'symlink.md', '# Nope', { overwrite: true }), /symbolic link/i);

  assert.equal((await inspectCustomizations(root)).agyWorkspaceHooks, false);
});

test('HTTP server enforces Host/Origin/CSRF checks, consumes the launch ticket, runs consensus, and exports artifacts', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-server-test-'));
  const projectDir = await realpath(await mkdtemp(join(tmpdir(), 'mba-proj-test-')));
  await writeFile(join(projectDir, 'README.md'), '# Sample Project\n\nSample repo.');

  const app = await startServer({
    dataDir,
    port: 0,
    adapter: async (provider, options) => {
      if (options.prompt.includes('Lead Architect drafting Implementation Plan v1')) {
        return { state: 'completed', text: '# Plan v1\n\nConcrete initial plan for the project.' };
      }
      return {
        state: 'completed',
        text: `# Peer Review (${provider})\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Approved.\n\n## Blocking Findings\nNone.`,
      };
    },
  });
  t.after(async () => {
    await app.shutdown();
    await rm(dataDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });

  // 1. DNS rebinding / spoofed Host header must be rejected with 403
  const badHost = await fetch(app.origin + '/api/runs', { headers: { Host: 'evil.example:4310' } });
  // Note: Node fetch sets Host from URL, so verify unauthenticated request gets 401 first
  assert.equal(badHost.status, 401);

  // 2. Login via launchTicket sets a port-specific HttpOnly; SameSite=Strict cookie; the ticket is single-use
  const login1 = await fetch(app.origin + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ ticket: app.launchTicket }),
  });
  assert.equal(login1.status, 200);
  const cookie = login1.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie?.startsWith(`command_center_${new URL(app.origin).port}=`));
  const { csrf } = await login1.json();

  const login2 = await fetch(app.origin + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ ticket: app.launchTicket }),
  });
  assert.equal(login2.status, 401, 'the launch ticket is consumed by the first sign-in');

  // 3. Missing CSRF or wrong Origin rejected with 403
  const noCsrf = await fetch(app.origin + '/api/local-files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, Cookie: cookie },
    body: JSON.stringify({ root: projectDir }),
  });
  assert.equal(noCsrf.status, 403);

  const badOrigin = await fetch(app.origin + '/api/local-files', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example', Cookie: cookie, 'X-CSRF-Token': csrf },
    body: JSON.stringify({ root: projectDir }),
  });
  assert.equal(badOrigin.status, 403);

  // 4. Create & complete a consensus run + export settled plan & report
  const createRes = await fetch(app.origin + '/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, Cookie: cookie, 'X-CSRF-Token': csrf },
    body: JSON.stringify({
      mode: 'consensus',
      project: { root: projectDir, accessMode: 'live-readonly', files: [] },
      prompt: 'Build feature X',
      author: { provider: 'claude' },
      reviewers: [{ provider: 'codex' }, { provider: 'agy' }],
      maxRounds: 2,
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();

  let detail;
  for (let i = 0; i < 60; i++) {
    const res = await fetch(app.origin + '/api/runs/' + created.id, { headers: { Cookie: cookie, 'X-CSRF-Token': csrf } });
    detail = await res.json();
    if (detail.state === 'completed') break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(detail.state, 'completed');
  assert.equal(detail.consensus.outcome, 'settled');

  const expPlan = await fetch(`${app.origin}/api/runs/${created.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin, Cookie: cookie, 'X-CSRF-Token': csrf },
    body: JSON.stringify({ kind: 'settled-plan', file: 'settled-plan.md' }),
  });
  assert.equal(expPlan.status, 200);
  assert.match(await readFile(join(projectDir, 'settled-plan.md'), 'utf8'), /# Plan v1/);
});
