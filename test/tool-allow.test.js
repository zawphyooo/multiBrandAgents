import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApprovalBroker, askableFor } from '../src/approvals.js';
import { linkWorkspaces } from '../src/local-files.js';
import {
  allowNameFor,
  classifyTool,
  createStreamState,
  denialMessage,
  invocation,
  parseStreamEvent,
  runProvider,
  validateAllowTools,
} from '../src/providers.js';
import { Runner } from '../src/runner.js';
import { createSecretStore } from '../src/secrets.js';
import { defaultSettings, validateRunOverrides, validateSettings } from '../src/settings.js';
import { startServer } from '../src/server.js';

const flag = (args, name) => args[args.indexOf(name) + 1];
const feed = (provider, events) => events.reduce((state, event) => parseStreamEvent(provider, event, state), createStreamState());

test('claude denial events and result.permission_denials give tool, target and reason', () => {
  const state = feed('claude', [
    { type: 'permission_denied', tool_name: 'WebFetch', tool_input: { url: 'https://example.com/a' }, reason: 'not allowed' },
    { type: 'result', subtype: 'success', permission_denials: [
      { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'rm -rf build' } },
      { tool_name: 'WebFetch', tool_input: { url: 'https://example.com/a' }, reason: 'not allowed' },
    ] },
  ]);
  assert.equal(state.denied, true);
  assert.deepEqual(state.deniedActions.map(d => [d.tool, d.target, d.class]), [
    ['WebFetch', 'https://example.com/a', 'network'],
    ['Bash', 'rm -rf build', 'write'],
  ], 'duplicates are merged');
  assert.equal(state.deniedActions[0].reason, 'not allowed');
  assert.equal(state.deniedActions[1].allow, 'Bash');
});

test('agy tool step errors and result.denied_actions (strings or objects) are captured, capped and truncated', () => {
  const step = (name, params, error) => ({ type: 'step_update', step_update: { step_type: 'tool', tool_name: name, tool_info: { parameters: params, error } } });
  const state = feed('agy', [
    step('read_url', { url: 'https://example.com' }, 'permission denied by policy'),
    step('read_url', { url: 'https://example.com' }, 'permission denied by policy'),
    step('read_file', { path: '/etc/hosts' }, 'file not found'),
    { type: 'result', result: { status: 'SUCCESS', denied_actions: ['write_file(/tmp/x)', { tool_name: 'command', parameters: { CommandLine: 'ls' }, reason: 'x'.repeat(500) }] } },
  ]);
  assert.deepEqual(state.deniedActions.map(d => d.tool), ['read_url', 'write_file', 'command']);
  assert.equal(state.deniedActions[0].reason, 'permission denied by policy');
  assert.equal(state.deniedActions[2].reason.length, 200);
  const many = feed('agy', Array.from({ length: 30 }, (_, i) => step('read_url', { url: `https://e.com/${i}` }, 'denied')));
  assert.equal(many.deniedActions.length, 20);
  assert.match(denialMessage(state.deniedActions), /^Denied: read_url · https:\/\/example\.com \(permission denied by policy\); /);
  assert.match(denialMessage([]), /restricted tool call was denied/);
});

test('classification and allowable names', () => {
  assert.equal(classifyTool('claude', 'Read'), 'read-only');
  assert.equal(classifyTool('claude', 'WebSearch'), 'network');
  assert.equal(classifyTool('agy', 'execute_url'), 'network');
  assert.equal(classifyTool('agy', 'write_file'), 'write');
  assert.equal(classifyTool('agy', 'mystery'), 'write', 'unknown tools are treated as write');
  assert.equal(allowNameFor('agy', 'run_command'), 'command');
  assert.equal(allowNameFor('agy', 'mcp'), undefined);
  assert.equal(allowNameFor('codex', 'command'), undefined);
});

test('invocation: allowTools per provider; mcp is never removed; codex unchanged; write tools refused with live access', () => {
  const claude = invocation('claude', 'p', '/f', { allowTools: ['WebFetch', 'Read'] }).args;
  assert.equal(flag(claude, '--tools'), 'WebFetch,Read');
  assert.equal(flag(claude, '--allowedTools'), 'WebFetch,Read');
  assert.equal(flag(claude, '--permission-prompts'), 'none');
  assert.ok(claude.includes('--restricted') && claude.includes('--strict-mcp-config'));
  const live = invocation('claude', 'p', '/f', { liveReadOnly: true, allowTools: ['WebSearch'] }).args;
  assert.equal(flag(live, '--tools'), 'Read,Glob,Grep,Bash,WebSearch');
  assert.equal(flag(invocation('claude', 'p', '/f').args, '--tools'), '');
  assert.ok(!invocation('claude', 'p', '/f').args.includes('--allowedTools'));
  assert.throws(() => invocation('claude', 'p', '/f', { liveReadOnly: true, allowTools: ['Bash'] }), /scratch mode/);

  const deny = args => JSON.parse(flag(args, '--settings')).permissions.deny;
  assert.deepEqual(deny(invocation('agy', 'p', '/f').args), ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)']);
  const agy = deny(invocation('agy', 'p', '/f', { allowTools: ['read_url', 'command', 'mcp'] }).args);
  assert.deepEqual(agy, ['read_file(*)', 'write_file(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)']);
  assert.throws(() => invocation('agy', 'p', '/f', { liveReadOnly: true, allowTools: ['write_file'] }), /scratch mode/);
  assert.deepEqual(invocation('codex', 'p', '/f', { allowTools: ['Bash'] }).args, invocation('codex', 'p', '/f').args);
});

test('validateAllowTools rejects unknown names and codex; settings and run overrides validate', () => {
  assert.deepEqual(validateAllowTools('claude', ['Read', 'Read', 'Bash']), ['Read', 'Bash']);
  assert.throws(() => validateAllowTools('claude', ['read_file']), /not a tool that can be allowed/);
  assert.throws(() => validateAllowTools('agy', ['mcp']), /not a tool/);
  assert.throws(() => validateAllowTools('codex', ['Bash']), /can't allow individual tools/);
  assert.throws(() => validateAllowTools('api:x', ['Read']), /no tools/);
  const settings = defaultSettings();
  assert.deepEqual(settings.providers.claude.allowTools, []);
  assert.equal(settings.providers.claude.toolApproval, 'block');
  const ok = validateSettings({ ...settings, providers: { claude: { allowTools: ['WebFetch'], toolApproval: 'ask' }, agy: { allowTools: ['read_url'] } } });
  assert.deepEqual(ok.providers.claude.allowTools, ['WebFetch']);
  assert.equal(ok.providers.claude.toolApproval, 'ask');
  assert.throws(() => validateSettings({ providers: { claude: { allowTools: ['bogus'] } } }), /allowTools/);
  assert.throws(() => validateSettings({ providers: { codex: { allowTools: ['Bash'] } } }), /allowTools/);
  assert.throws(() => validateSettings({ providers: { agy: { toolApproval: 'ask' } } }), /Claude Code only/);
  assert.throws(() => validateSettings({ providers: { claude: { toolApproval: 'maybe' } } }), /toolApproval/);
  assert.deepEqual(validateRunOverrides({ allowTools: ['Read', 'read_url'], askTools: true }), { allowTools: ['Read', 'read_url'], askTools: true });
  assert.throws(() => validateRunOverrides({ allowTools: ['nope'] }), /not a known tool/);
});

async function fakeClaude(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'mba-fakeclaude-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'claude');
  await writeFile(file, `#!/usr/bin/env node\nconst args = process.argv.slice(2);\nif (args[0] === '--version') { console.log('2.1.337'); process.exit(0); }\nprocess.stdin.resume();\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}
const reportJs = `const out = text => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text }));`;

test('runProvider (fake claude CLI): denials make a held result that carries them', async t => {
  const cli = await fakeClaude(t, `${reportJs}
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, permission_denials: [{ tool_name: 'WebFetch', tool_input: { url: 'https://example.com/spec' } }], result: '# Review\\n\\nA reasonably long body so that it counts as markdown.' }));
});`);
  const result = await runProvider('claude', { prompt: 'p', signal: new AbortController().signal, cliPath: cli });
  assert.equal(result.state, 'held');
  assert.equal(result.denials[0].tool, 'WebFetch');
  assert.equal(result.denials[0].class, 'network');
  assert.match(result.message, /^Denied: WebFetch · https:\/\/example\.com\/spec/);
});

test('runProvider forces scratch mode when write/exec tools are allowed or askable', async t => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'mba-repo-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const cli = await fakeClaude(t, `${reportJs}
process.stdin.on('end', () => out('# Report\\n\\ncwd=' + process.cwd() + ' tools=' + args[args.indexOf('--tools') + 1] + ' padded to be long enough'));`);
  const run = options => runProvider('claude', { prompt: 'p', signal: new AbortController().signal, cliPath: cli, liveReadOnly: true, workspaceRoot: repo, ...options });
  const live = await run({ allowTools: ['WebFetch'] });
  assert.ok(live.text.includes(`cwd=${repo}`), 'network tools keep live access');
  const scratch = await run({ allowTools: ['Bash'] });
  assert.ok(!scratch.text.includes(repo), 'write tools run in scratch');
  assert.match(scratch.text, /tools=Bash /);
  const asked = await run({ approval: { token: 'x', url: 'http://127.0.0.1:1/', askTools: ['Edit'] } });
  assert.ok(!asked.text.includes(repo), 'askable write tools run in scratch');
});

test('runner: held denials are stored; retry with allowTools re-runs only that slot, forced to scratch, and records it', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'mba-allow-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  await mkdir(root);
  await writeFile(join(root, 'README.md'), '# Repo');
  const projects = await linkWorkspaces([{ root, accessMode: 'live-readonly', files: [] }]);
  const calls = [];
  const denial = { tool: 'WebFetch', target: 'https://example.com', reason: 'denied', class: 'network', allow: 'WebFetch' };
  const runner = new Runner(':memory:', async (provider, options) => {
    calls.push({ provider, allowTools: options.allowTools, live: options.liveReadOnly });
    if (/drafting Implementation Plan v1/.test(options.prompt)) return { state: 'completed', text: '# Plan v1\n\nA concrete plan with enough text.' };
    if (provider === 'codex' && !options.allowTools?.length && calls.filter(c => c.provider === 'codex').length === 1) {
      return { state: 'held', text: '# Review\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: ok', message: 'Denied: WebFetch', denials: [denial] };
    }
    if (provider === 'agy' && !options.allowTools?.length) {
      return { state: 'held', text: '# Review\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: ok', message: 'Denied: command', denials: [{ tool: 'command', target: 'ls', reason: 'denied', class: 'write', allow: 'command' }] };
    }
    return { state: 'completed', text: '# Peer Review\n\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Fine.\n\n## Blocking Findings\nNone.' };
  });
  t.after(() => runner.close());
  const run = runner.start({ mode: 'consensus', prompt: 'x', author: { provider: 'claude' }, reviewers: [{ provider: 'codex' }, { provider: 'agy' }], maxRounds: 1 }, { project: projects[0], projects });
  let held;
  for (let i = 0; i < 300 && !held; i++) {
    await new Promise(r => setTimeout(r, 10));
    const current = runner.get(run.id);
    if (current.state === 'held') held = current;
  }
  assert.ok(held, 'run holds');
  const [codex, agy] = held.consensus.rounds[0].reviews;
  assert.deepEqual(codex.denials, [denial]);
  assert.equal(agy.denials[0].tool, 'command');

  assert.throws(() => runner.resumeConsensus(run.id, { allowTools: ['WebFetch'] }), /Choose which reviewer/);
  assert.throws(() => runner.resumeConsensus(run.id, { slotId: codex.slotId, allowTools: ['Bash'] }), /not a tool that can be allowed for codex|can't allow individual tools/);
  assert.throws(() => runner.resumeConsensus(run.id, { slotId: agy.slotId, allowTools: ['Bash'] }), /not a tool that can be allowed for agy/);

  const before = calls.length;
  runner.resumeConsensus(run.id, { slotId: agy.slotId, allowTools: ['command'] });
  for (let i = 0; i < 300 && runner.get(run.id).state === 'running'; i++) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 50));
  const rerun = calls.slice(before);
  assert.equal(rerun.length, 1, 'only that slot re-runs');
  assert.deepEqual(rerun[0], { provider: 'agy', allowTools: ['command'], live: false });
  const after = runner.get(run.id).consensus.rounds[0].reviews;
  assert.deepEqual(after[1].allowed, { tools: ['command'], scratch: true });
  assert.deepEqual(after[1].allowTools, ['command']);
  assert.equal(after[1].denials, undefined);
  assert.equal(after[0].state, 'held', 'the other held reviewer is untouched');
  assert.deepEqual(after[0].denials, [denial]);
});

test('classic retry with allowTools applies only to the retried held step', async t => {
  const calls = [];
  const runner = new Runner(':memory:', async (provider, options) => {
    calls.push(options.allowTools);
    if (!options.allowTools?.length) return { state: 'held', text: '# Plan\n\nBody body body body body body body body.', message: 'Denied: Bash', denials: [{ tool: 'Bash', target: 'ls', reason: '', class: 'write', allow: 'Bash' }] };
    return { state: 'completed', text: '# Plan\n\nBody body body body body body body body.' };
  });
  t.after(() => runner.close());
  const run = runner.start({ mode: 'review', source: '# Doc\n\nSome document to review that is long enough.', steps: [{ provider: 'claude' }] });
  for (let i = 0; i < 300 && runner.get(run.id).state !== 'held'; i++) await new Promise(r => setTimeout(r, 10));
  const held = runner.get(run.id);
  assert.equal(held.steps[0].denials[0].tool, 'Bash');
  assert.throws(() => runner.retry(run.id, 0, 'claude', undefined, { allowTools: ['bogus'] }), /not a tool/);
  const next = runner.retry(run.id, 0, 'claude', undefined, { allowTools: ['Bash'] });
  assert.deepEqual(next.steps[0].allowTools, ['Bash']);
  for (let i = 0; i < 300 && runner.get(next.id).state === 'queued'; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(calls.at(-1), ['Bash']);
});

// ---- live approval (Claude only) ----

test('broker: allow, deny, allow-for-call, timeout, cancel, bad token, and live-mode write refusal', async () => {
  const broker = new ApprovalBroker();
  const records = [];
  const { token, release } = broker.register({ runId: 'r1', itemKey: 'draft', timeoutMs: 40, live: false, onDecision: r => records.push(r) });
  await assert.rejects(async () => broker.request('wrong', { tool: 'WebFetch', input: {} }), /Invalid approval token/);

  let pending = broker.request(token, { tool: 'WebFetch', input: { url: 'https://example.com' } });
  const [prompt] = broker.list('r1');
  assert.equal(prompt.class, 'network');
  assert.equal(prompt.target, 'https://example.com');
  assert.ok(!('input' in prompt) && !('token' in prompt));
  broker.decide(prompt.id, 'allow');
  assert.deepEqual(await pending, { behavior: 'allow', updatedInput: { url: 'https://example.com' } });

  pending = broker.request(token, { tool: 'Bash', input: { command: 'ls' } });
  broker.decide(broker.list()[0].id, 'deny');
  assert.equal((await pending).behavior, 'deny');

  pending = broker.request(token, { tool: 'WebSearch', input: { query: 'q' } });
  broker.decide(broker.list()[0].id, 'allow-call');
  await pending;
  assert.equal((await broker.request(token, { tool: 'WebSearch', input: { query: 'again' } })).behavior, 'allow', 'no second prompt');
  assert.equal(broker.list().length, 0);

  const timedOut = await broker.request(token, { tool: 'Edit', input: { file_path: 'a' } });
  assert.deepEqual(timedOut, { behavior: 'deny', message: 'No answer from the user' });
  assert.deepEqual(records.map(r => r.decision), ['allowed', 'denied', 'allowed-for-call', 'allowed-for-call', 'timeout']);

  const long = broker.register({ runId: 'r2', itemKey: 'k', timeoutMs: 60_000, live: false });
  const waiting = broker.request(long.token, { tool: 'Write', input: {} });
  broker.cancelRun('r2');
  assert.equal((await waiting).behavior, 'deny');
  assert.equal((await broker.request(long.token, { tool: 'Read', input: {} })).behavior, 'deny', 'cancelled run keeps denying');

  const liveCall = broker.register({ runId: 'r3', itemKey: 'k', timeoutMs: 60_000, live: true });
  assert.equal((await broker.request(liveCall.token, { tool: 'Bash', input: { command: 'rm x' } })).behavior, 'deny');
  assert.equal(broker.list().length, 0, 'write tools in live mode are denied without even asking');
  release();
  await assert.rejects(async () => broker.request(token, { tool: 'Read', input: {} }), /Invalid approval token/);

  assert.ok(!askableFor({ live: true }).some(n => ['Bash', 'Edit', 'Write'].includes(n)));
  assert.ok(['Bash', 'Edit', 'Write', 'WebFetch', 'Read'].every(n => askableFor({ live: false }).includes(n)));
  assert.throws(() => invocation('claude', 'p', '/f', { liveReadOnly: true, askTools: ['Bash'], mcpConfigPath: '/m.json' }), /scratch mode/);
  const ask = invocation('claude', 'p', '/f', { liveReadOnly: true, askTools: askableFor({ live: true }), mcpConfigPath: '/m.json' }).args;
  assert.equal(flag(ask, '--permission-prompts'), 'host');
  assert.equal(flag(ask, '--permission-prompt-tool'), 'mcp__approval__approve');
  assert.equal(flag(ask, '--mcp-config'), '/m.json');
  assert.ok(ask.includes('--strict-mcp-config') && ask.includes('--restricted'));
  assert.equal(flag(ask, '--tools'), 'Read,Glob,Grep,Bash,WebFetch,WebSearch');
  assert.ok(!ask.includes('--allowedTools'), 'askable tools are never pre-allowed');
});

test('approval MCP script speaks initialize / tools/list / tools/call over stdio', async t => {
  const calls = [];
  const { createServer } = await import('node:http');
  const stub = createServer((request, response) => {
    let data = '';
    request.on('data', chunk => { data += chunk; });
    request.on('end', () => {
      calls.push(JSON.parse(data));
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ behavior: 'allow', updatedInput: { url: 'u' } }));
    });
  });
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
  t.after(() => stub.close());
  const script = fileURLToPath(new URL('../src/approval-mcp.mjs', import.meta.url));
  const child = spawn(process.execPath, [script], {
    env: { CC_APPROVAL_URL: `http://127.0.0.1:${stub.address().port}/x`, CC_APPROVAL_TOKEN: 'tok', CC_APPROVAL_TIMEOUT_MS: '2000' },
  });
  t.after(() => child.kill());
  const lines = [];
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
      lines.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  const reply = async id => {
    for (let i = 0; i < 200 && !lines.some(l => l.id === id); i++) await new Promise(r => setTimeout(r, 10));
    return lines.find(l => l.id === id);
  };
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  assert.equal((await reply(1)).result.protocolVersion, '2025-03-26');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  assert.equal((await reply(2)).result.tools[0].name, 'approve');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'WebFetch', input: { url: 'u' }, tool_use_id: 'x' } } }) + '\n');
  const result = (await reply(3)).result;
  assert.deepEqual(JSON.parse(result.content[0].text), { behavior: 'allow', updatedInput: { url: 'u' } });
  assert.deepEqual(calls[0], { token: 'tok', tool: 'WebFetch', input: { url: 'u' }, toolUseId: 'x' });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'nope' }) + '\n');
  assert.equal((await reply(4)).error.code, -32601);
});

async function boot(t, cliPath) {
  const saved = {};
  for (const name of ['CLAUDE', 'CODEX', 'AGY']) {
    saved[name] = process.env[`COMMAND_CENTER_${name}_PATH`];
    process.env[`COMMAND_CENTER_${name}_PATH`] = `/nonexistent/${name.toLowerCase()}`;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[`COMMAND_CENTER_${name}_PATH`];
      else process.env[`COMMAND_CENTER_${name}_PATH`] = value;
    }
  });
  const dataDir = await mkdtemp(join(tmpdir(), 'mba-approve-srv-'));
  const app = await startServer({ dataDir, port: 0, secretStore: createSecretStore({ dataDir, backend: null }) });
  t.after(async () => {
    await app.shutdown();
    await rm(dataDir, { recursive: true, force: true });
  });
  const login = await fetch(app.origin + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: app.origin },
    body: JSON.stringify({ ticket: app.launchTicket }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { csrf } = await login.json();
  const call = (method, path, body) => fetch(app.origin + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: app.origin, Cookie: cookie, 'X-CSRF-Token': csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const save = await call('PUT', '/api/settings', { providers: { claude: { cliPath, toolApproval: 'ask' } } });
  assert.equal(save.status, 200, await save.clone().text());
  const get = async path => (await call('GET', path)).json();
  return { app, call, get, cookie, csrf };
}

// Fake `claude`: finds --mcp-config, starts the approval MCP server it names, asks for one tool call, reports the decision.
const askingClaude = `${reportJs}
const { spawn } = require('node:child_process');
const cfg = JSON.parse(require('node:fs').readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.approval;
process.stdin.on('end', () => {
  const child = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env } });
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let i = buffer.indexOf('\\n'); i !== -1; i = buffer.indexOf('\\n')) {
      const message = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (message.id === 2) {
        const decision = JSON.parse(message.result.content[0].text);
        out('# Fake answer\\n\\ndecision=' + decision.behavior + ' message=' + (decision.message ?? '') + ' tools=' + args[args.indexOf('--tools') + 1] + ' allowed=' + args.includes('--allowedTools') + ' prompts=' + args[args.indexOf('--permission-prompts') + 1]);
        child.kill();
        process.exit(0);
      }
    }
  });
  const send = m => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
  send({ id: 1, method: 'initialize', params: {} });
  send({ id: 2, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'WebFetch', input: { url: 'https://example.com/doc' }, tool_use_id: 'tu1' } } });
});`;

const startAsk = (call, extra = {}) => call('POST', '/api/runs', {
  mode: 'consensus', prompt: 'Plan something', author: { provider: 'claude' }, reviewers: [{ provider: 'manual' }], maxRounds: 1, clarify: false, ...extra,
});

async function waitFor(fn) {
  for (let i = 0; i < 400; i++) {
    const value = await fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.fail('condition not met');
}

test('e2e ask mode: live prompt, Allow once reaches the provider, decision recorded on the item', async t => {
  const cli = await fakeClaude(t, askingClaude);
  const { call, get } = await boot(t, cli);
  const started = await (await startAsk(call)).json();
  const pending = await waitFor(async () => (await get('/api/runs/' + started.id)).pendingApprovals?.[0]);
  assert.equal(pending.tool, 'WebFetch');
  assert.equal(pending.class, 'network');
  assert.equal(pending.target, 'https://example.com/doc');
  assert.ok(!JSON.stringify(pending).includes('token'));
  assert.equal((await call('POST', `/api/approvals/${pending.id}`, { decision: 'allow' })).status, 200);
  const run = await waitFor(async () => {
    const current = await get('/api/runs/' + started.id);
    return current.consensus.initialDraft.artifact && current;
  });
  const draft = run.consensus.initialDraft;
  assert.match(draft.artifact.text, /decision=allow/);
  assert.match(draft.artifact.text, /tools=Read,Glob,Grep,WebFetch,WebSearch,Bash,Edit,Write allowed=false prompts=host/);
  assert.equal(draft.approvals[0].decision, 'allowed');
  assert.equal(draft.approvals[0].tool, 'WebFetch');
  assert.equal(run.pendingApprovals, undefined);
});

test('e2e ask mode: Deny reaches the provider; Stop auto-denies a pending prompt', async t => {
  const cli = await fakeClaude(t, askingClaude);
  const { call, get } = await boot(t, cli);
  const first = await (await startAsk(call)).json();
  const pending = await waitFor(async () => (await get('/api/runs/' + first.id)).pendingApprovals?.[0]);
  await call('POST', `/api/approvals/${pending.id}`, { decision: 'deny' });
  const denied = await waitFor(async () => (await get('/api/runs/' + first.id)).consensus.initialDraft.artifact && get('/api/runs/' + first.id));
  assert.match(denied.consensus.initialDraft.artifact.text, /decision=deny message=The user denied/);
  assert.equal(denied.consensus.initialDraft.approvals[0].decision, 'denied');

  await call('POST', `/api/runs/${first.id}/stop`, {});
  const second = await (await startAsk(call)).json();
  assert.ok(second.id, JSON.stringify(second));
  await waitFor(async () => (await get('/api/runs/' + second.id)).pendingApprovals?.[0]);
  await call('POST', `/api/runs/${second.id}/stop`, {});
  const stopped = await waitFor(async () => {
    const run = await get('/api/runs/' + second.id);
    return run.state === 'cancelled' && run;
  });
  assert.equal(stopped.pendingApprovals, undefined);
  assert.equal(stopped.consensus.initialDraft.approvals?.[0]?.decision, 'denied');
});

test('approval callback route: per-call token only, never browser origin or session cookie', async t => {
  const cli = await fakeClaude(t, askingClaude);
  const { app, call, get, cookie, csrf } = await boot(t, cli);
  const url = app.origin + '/api/approvals/request';
  const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await post({ tool: 'Read', input: {} })).status, 401, 'no token');
  assert.equal((await post({ token: 'guess', tool: 'Read', input: {} })).status, 401, 'wrong token');
  assert.equal((await post({ token: 'x' }, { Origin: app.origin })).status, 403, 'browser origin refused');
  assert.equal((await post({ token: 'x' }, { Cookie: cookie, 'X-CSRF-Token': csrf })).status, 403, 'session cookie refused');
  // The decision route is the opposite: it needs the full browser auth.
  const run = await (await startAsk(call)).json();
  const pending = await waitFor(async () => (await get('/api/runs/' + run.id)).pendingApprovals?.[0]);
  const bare = await fetch(`${app.origin}/api/approvals/${pending.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"decision":"allow"}' });
  assert.ok([401, 403].includes(bare.status));
  await call('POST', `/api/runs/${run.id}/stop`, {});
});

test('live read-only runs allow read-only commands (agy allow rules + default mode, claude Bash with built-in read-only set)', async () => {
  const { invocation, readOnlyCommands } = await import('../src/providers.js');
  const agyLive = invocation('agy', 'p', '/tmp/f.md', { liveReadOnly: true });
  const settings = JSON.parse(agyLive.args[agyLive.args.indexOf('--settings') + 1]);
  assert.ok(!settings.permissions.deny.includes('command(*)'));
  assert.ok(settings.permissions.deny.includes('write_file(*)'));
  assert.ok(settings.permissions.deny.includes('mcp(*)'));
  assert.ok(settings.permissions.allow.includes('command(git status)'));
  assert.equal(settings.permissions.allow.length, readOnlyCommands.length);
  assert.equal(settings.agentMode, 'accept-edits');

  const agyScratch = invocation('agy', 'p', '/tmp/f.md', { liveReadOnly: false });
  const scratch = JSON.parse(agyScratch.args[agyScratch.args.indexOf('--settings') + 1]);
  assert.ok(scratch.permissions.deny.includes('command(*)'));
  assert.equal(scratch.permissions.allow, undefined);

  const claudeScratch = invocation('claude', 'p', '/tmp/f.md', { liveReadOnly: false });
  assert.equal(claudeScratch.args[claudeScratch.args.indexOf('--tools') + 1], '');
});
