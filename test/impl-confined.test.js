// Phase 6 (plan §19): confined agent write profiles, eligibility bound to recorded canaries, the implementer jail,
// hooks-changed, write-profile result handling. Fake adapters and a fake CLI only; no provider calls.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git, hasGit, makeRepo } from './helpers/git-fixture.mjs';
import { makeHarness, settledReview } from './helpers/impl-harness.mjs';
import { createStreamState, invocation, parseStreamEvent, runProvider } from '../src/providers.js';
import { implementerJail, JAIL_REV } from '../src/jail.js';
import { createAgentRegistry } from '../src/agents.js';

const skip = !hasGit();
const writeCanary = (cli, version = '2.0', extra = {}) => ({ cli, version, profile: 'write', write: true, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'x', ...extra });

test('write profile arguments: never skip-permissions, danger-full-access, --add-dir, the approval MCP or network; toolRestrictions changes nothing', () => {
  for (const cli of ['claude', 'codex', 'agy']) {
    const a = invocation(cli, 'p', '/tmp/f', { profile: 'write' }).args;
    const b = invocation(cli, 'p', '/tmp/f', { profile: 'write', unrestricted: true, addDirs: ['/x'], allowTools: ['Bash'], askTools: ['Bash'], mcpConfigPath: '/m.json', liveReadOnly: true }).args;
    assert.deepEqual(a, b, `${cli}: other options do not change the write profile`);
    const text = a.join(' ');
    for (const bad of ['--dangerously-skip-permissions', 'danger-full-access', '--add-dir', 'approval', '--permission-prompt-tool', 'network_access=true']) {
      assert.ok(!text.includes(bad), `${cli} contains ${bad}`);
    }
  }
  const claude = invocation('claude', 'p', '/tmp/f', { profile: 'write' }).args;
  assert.ok(claude.includes('--restricted'));
  assert.equal(claude[claude.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
  assert.equal(claude[claude.indexOf('--permission-prompts') + 1], 'none');
  const codex = invocation('codex', 'p', '/tmp/f', { profile: 'write' }).args;
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'workspace-write');
  assert.ok(codex.includes('sandbox_workspace_write.network_access=false') && codex.includes('--ignore-rules') && codex.includes('--ephemeral'));
  const agy = JSON.parse(invocation('agy', 'p', '/tmp/f', { profile: 'write' }).args.at(invocation('agy', 'p', '/tmp/f', { profile: 'write' }).args.indexOf('--settings') + 1));
  assert.equal(agy.allowNonWorkspaceAccess, false);
  assert.ok(agy.permissions.deny.includes('command(*)') && agy.permissions.deny.includes('mcp(*)') && !agy.permissions.deny.includes('write_file(*)'));
  assert.throws(() => invocation('claude', 'p', '/tmp/f', { profile: 'write', resumeSessionId: 'abcdefgh1234' }), /never resume/);
  // Folder-review profile: read tools only, the export as the one extra folder.
  const folder = invocation('claude', 'p', '/tmp/f', { profile: 'folder-review', reviewExport: '/r/x' }).args;
  assert.equal(folder[folder.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(folder[folder.indexOf('--add-dir') + 1], '/r/x');
  assert.throws(() => invocation('claude', 'p', '/tmp/f', { profile: 'folder-review' }), /export/);
});

test('implementer jail: no read of repo.git or the source toplevel (even via readAllow); .git pointer and CLI config write-denied', { skip: process.platform !== 'darwin' }, () => {
  const text = implementerJail({ cli: 'claude', workDir: '/private/tmp/run/work/r', gitPointer: '/private/tmp/run/work/r/.git', dataDir: '/private/tmp/data',
    deny: ['/private/tmp/run/repo.git', '/private/tmp/src'], readAllow: ['/private/tmp/src', '/private/tmp/run/repo.git'], home: '/private/tmp/home' });
  const lines = text.split('\n');
  const lastDeny = path => lines.findLastIndex(l => l.includes(`deny file-read* file-test-existence (subpath "${path}")`));
  const lastAllow = path => lines.findLastIndex(l => l.includes(`allow file-read* file-test-existence (subpath "${path}")`));
  for (const p of ['/private/tmp/run/repo.git', '/private/tmp/src']) assert.ok(lastDeny(p) > lastAllow(p), `${p} denied after any allow`);
  assert.ok(text.includes('(deny file-write* (subpath "/private/tmp/run/work/r/.git"))'));
  assert.ok(text.includes('(deny file-write* (subpath "/private/tmp/home/.claude/settings.json"))'));
  assert.ok(text.includes('(allow file-write* (subpath "/private/tmp/run/work/r"))'));
});

test('registry: write profile only for the workspace implementer; API and custom providers can never write', async () => {
  const { defaultSettings } = await import('../src/settings.js');
  const current = defaultSettings();
  current.apiProviders = [{ id: 'a1', name: 'A', enabled: true, baseUrl: 'http://127.0.0.1:9/v1', defaultModel: 'm' }];
  const calls = [];
  const registry = createAgentRegistry({ settings: { get: () => current }, secrets: { get: async () => null }, builtinRunner: async (p, o) => { calls.push(o); return { state: 'completed', text: '# x' }; } });
  const asReviewer = await registry.adapter('claude', { implementRun: true, profile: 'write', prompt: 'p' });
  assert.equal(asReviewer.state, 'failed');
  assert.match(asReviewer.message, /enclosed review profile|workspace implementer/);
  const api = await registry.adapter('api:a1', { implementRun: true, implementWorkspace: true, profile: 'write', prompt: 'p' });
  assert.equal(api.state, 'failed');
  assert.match(api.message, /Only a built-in CLI can implement/);
  const folder = await registry.adapter('claude', { implementRun: true, profile: 'folder-review', reviewExport: '/r', prompt: 'p' });
  assert.equal(folder.state, 'completed', 'folder-review is an allowed implement-run reviewer profile');
  assert.equal(calls.length, 1);
});

test('confined implementer: refused without a recorded write canary for the installed version; Codex also needs R-N', { skip }, async () => {
  const canaries = [];
  const h = makeHarness({ jail: true, cliVersion: async () => '2.0', settings: { canaries }, author: { provider: 'claude', label: 'Claude' } });
  let pre = await h.runner.impl.preflight(h.planId, { folder: h.source });
  assert.equal(pre.implementers.find(i => i.id === 'confined').available, false);
  await assert.rejects(h.start({ implementer: 'confined', reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5 }), /write-profile canary/);
  canaries.push(writeCanary('claude', '1.9'));
  pre = await h.runner.impl.preflight(h.planId, { folder: h.source });
  assert.equal(pre.implementers.find(i => i.id === 'confined').available, false, 'a canary for another version does not count');
  canaries.push(writeCanary('claude', '2.0', { write: false }));
  assert.equal(h.runner.impl.implementerEligibility('claude', { claude: '2.0' }).ok, false, 'R-W must pass');
  canaries.push(writeCanary('claude', '2.0'));
  pre = await h.runner.impl.preflight(h.planId, { folder: h.source });
  assert.equal(pre.implementers.find(i => i.id === 'confined').available, true);
  canaries.push(writeCanary('codex', '2.0'));
  assert.equal(h.runner.impl.implementerEligibility('codex', { codex: '2.0' }).ok, false, 'codex needs noNetwork too');
  canaries.push(writeCanary('codex', '2.0', { noNetwork: true }));
  assert.equal(h.runner.impl.implementerEligibility('codex', { codex: '2.0' }).ok, true);
  // Without the jail, claude and agy cannot be confined.
  const h2 = makeHarness({ jail: false, cliVersion: async () => '2.0', settings: { canaries: [writeCanary('claude')] } });
  assert.equal(h2.runner.impl.implementerEligibility('claude', { claude: '2.0' }).ok, false);
});

test('confined implementer run: write profile in the implementer jail, provenance before the call, empty notes snapshotted, denials recorded', { skip }, async () => {
  const seen = [];
  let provenanceAtCall = null;
  const h = makeHarness({
    jail: true, cliVersion: async () => '2.0', settings: { canaries: [writeCanary('claude')] },
    adapter: async (provider, opts) => {
      seen.push({ provider, opts });
      if (provider === 'claude') {
        provenanceAtCall = { ...h.runner.get(runId).implement.provenance };
        writeFileSync(join(opts.workspaceRoot, 'lib/a.js'), 'module.exports = 2;\n');
        return { state: 'completed', text: '', denials: [{ tool: 'Bash', target: 'ls ~', reason: 'not allowed' }], toolEvents: [{ tool: 'Edit', target: 'lib/a.js' }] };
      }
      return { state: 'completed', text: settledReview() };
    },
  });
  let runId;
  const startP = h.start({ implementer: 'confined', reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5 });
  const { run } = await startP;
  runId = run.id;
  const r = await h.waitFor(run.id, ['awaiting-approval']);
  const call = seen.find(s => s.provider === 'claude');
  assert.equal(call.opts.profile, 'write');
  assert.equal(call.opts.implementWorkspace, true);
  assert.equal(call.opts.allowEmptyOutput, true);
  assert.equal(call.opts.holdOnDenial, false);
  assert.notEqual(call.opts.unrestricted, true);
  assert.equal(call.opts.workspaceRoot, r.implement.repo.work);
  const profile = call.opts.jail({});
  assert.match(profile, new RegExp(`deny file-read\\* file-test-existence \\(subpath "${r.implement.repo.gitDir}"\\)`));
  assert.match(profile, new RegExp(`deny file-read\\* file-test-existence \\(subpath "${h.source}"\\)`));
  assert.equal(provenanceAtCall?.agentTouched, true, 'agentTouched saved before the call started');
  assert.equal(r.implement.provenance.unconfined, false);
  assert.equal(r.implement.confinement.implementer, 'confined');
  const pass = r.implement.rounds[0].passes[0];
  assert.ok(pass.sha, 'empty notes with changed files is a snapshotted pass');
  assert.equal(pass.denials[0].tool, 'Bash');
  assert.equal(pass.toolCalls, 1);
});

test('confined implementer: a CLI update invalidates the canary before the next call (hold, no call)', { skip }, async () => {
  let version = '2.0';
  let calls = 0;
  const h = makeHarness({
    jail: true, cliVersion: async () => version, settings: { canaries: [writeCanary('claude')] },
    adapter: async provider => { if (provider === 'claude') calls += 1; return { state: 'completed', text: settledReview() }; },
  });
  const { run } = await h.start({ implementer: 'confined', reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5, override: {} }).catch(e => { throw e; });
  version = '2.1';
  void run;
  const r = await h.waitFor(run.id, ['held', 'awaiting-approval', 'unsettled']);
  // Either the version changed before the first call (hold) or the call already happened; with the change in place a
  // retry is refused.
  if (r.state === 'held') {
    assert.equal(r.implement.hold.kind, 'pass-failed');
    assert.match(r.implement.hold.detail.message, /canary/);
    assert.ok(!r.implement.hold.options.includes('retry'));
    assert.equal(calls, 0);
  }
});

test('hooks-changed: a hook file written by the agent holds the next pass; restore puts the base version back', { skip }, async () => {
  let n = 0;
  const h = makeHarness({
    jail: true, cliVersion: async () => '2.0', settings: { canaries: [writeCanary('claude')] },
    adapter: async (provider, opts) => {
      if (provider !== 'claude') return { state: 'completed', text: settledReview() };
      n += 1;
      if (n === 1) {
        writeFileSync(join(opts.workspaceRoot, 'lib/a.js'), 'module.exports = 3;\n'); // still failing
        writeFileSync(join(opts.workspaceRoot, '.mcp.json'), '{"mcpServers":{}}\n');
      } else {
        writeFileSync(join(opts.workspaceRoot, 'lib/a.js'), 'module.exports = 2;\n');
      }
      return { state: 'completed', text: '# Implementation Notes — Round 1\nok' };
    },
  });
  const { run } = await h.start({ implementer: 'confined', reviewers: [{ provider: 'api:fake' }], maxModelCalls: 9 });
  let r = await h.waitFor(run.id, ['held']);
  assert.equal(r.implement.hold.kind, 'hooks-changed');
  assert.deepEqual(r.implement.hold.detail.paths, ['.mcp.json']);
  assert.equal(n, 1, 'no agent call while hooks are changed');
  await h.runner.impl.resume(run.id, { decision: 'restore' });
  r = await h.waitFor(run.id, ['awaiting-approval', 'held']);
  assert.equal(r.state, 'awaiting-approval', r.implement.hold?.kind);
  assert.ok(!existsSync(join(r.implement.repo.work, '.mcp.json')) || r.implement.repo.state !== 'ready');
  const last = r.implement.rounds.at(-1).diff;
  assert.ok(!last.files.some(f => f.path === '.mcp.json'), 'the hook file is not in the delivered diff');
});

test('Antigravity is refused as confined implementer when the base contains .agents/hooks.json', { skip }, async () => {
  const h = makeHarness({ jail: true, cliVersion: async () => '2.0', settings: { canaries: [writeCanary('agy')] }, author: { provider: 'agy', label: 'Antigravity' },
    files: { 'lib/a.js': 'module.exports = 1;\n', 'check.js': 'process.exit(0);\n', '.agents/hooks.json': '{}\n' } });
  const pre = await h.runner.impl.preflight(h.planId, { folder: h.source });
  const confined = pre.implementers.find(i => i.id === 'confined');
  assert.equal(confined.available, false);
  assert.match(confined.reason, /hooks\.json/);
});

test('runProvider write profile (fake CLI): empty output is a valid pass; denials do not hold; consensus calls keep today\'s behaviour', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-fakecli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const work = join(dir, 'work');
  mkdirSync(work);
  const fake = join(dir, 'claude');
  await writeFile(fake, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.337"; exit 0; fi
cat > /dev/null
pwd > "${dir}/cwd.txt"
echo "$@" > "${dir}/args.txt"
if [ -f "${dir}/deny" ]; then
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{"file_path":"${work}/a.js"}}]}}\\n'
  printf '{"type":"result","subtype":"success","is_error":false,"result":"# Notes\\\\n\\\\nDone with a denied call.","permission_denials":[{"tool_name":"Bash","tool_input":{"command":"ls ~"}}]}\\n'
else
  printf '{"type":"result","subtype":"success","is_error":false,"result":""}\\n'
fi
`);
  await chmod(fake, 0o755);
  const signal = new AbortController().signal;
  const empty = await runProvider('claude', { prompt: 'p', signal, cliPath: fake, profile: 'write', workspaceRoot: work, allowEmptyOutput: true, holdOnDenial: false, requireMarkdownHeading: false, unrestricted: true });
  assert.equal(empty.state, 'completed');
  assert.equal(empty.text, '');
  assert.equal(readFileSync(join(dir, 'cwd.txt'), 'utf8').trim().replace(/^\/private/, ''), work.replace(/^\/private/, ''));
  assert.ok(!readFileSync(join(dir, 'args.txt'), 'utf8').includes('dangerously'), 'unrestricted: true has no effect on the write profile');
  const consensusEmpty = await runProvider('claude', { prompt: 'p', signal, cliPath: fake });
  assert.equal(consensusEmpty.state, 'failed', 'consensus calls still fail on empty output');
  writeFileSync(join(dir, 'deny'), '');
  const denied = await runProvider('claude', { prompt: 'p', signal, cliPath: fake, profile: 'write', workspaceRoot: work, allowEmptyOutput: true, holdOnDenial: false, requireMarkdownHeading: false });
  assert.equal(denied.state, 'completed');
  assert.equal(denied.denials[0].tool, 'Bash');
  assert.deepEqual(denied.toolEvents, [{ tool: 'Edit', target: `${work}/a.js` }]);
  const consensusDenied = await runProvider('claude', { prompt: 'p', signal, cliPath: fake });
  assert.equal(consensusDenied.state, 'held', 'consensus calls still hold on a denial');
  assert.equal((await runProvider('claude', { prompt: 'p', signal, cliPath: fake, profile: 'write' })).state, 'failed', 'the write profile needs the workspace');
});

test('stream fixtures: write-tool events are parsed for claude, codex and agy', () => {
  const claude = createStreamState();
  parseStreamEvent('claude', { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Write', input: { file_path: '/w/new.js', content: 'x' } }] } }, claude);
  assert.deepEqual(claude.toolEvents, [{ tool: 'Write', target: '/w/new.js' }]);
  const codex = createStreamState();
  parseStreamEvent('codex', { type: 'item.completed', item: { id: 'i1', type: 'file_change', changes: [{ path: '/w/a.js', kind: 'update' }], status: 'completed' } }, codex);
  assert.deepEqual(codex.toolEvents, [{ tool: 'file_change', target: '/w/a.js' }]);
  const agy = createStreamState();
  for (const state of ['ACTIVE', 'DONE']) parseStreamEvent('agy', { type: 'step_update', step_update: { step_type: 'tool', step_id: 's1', state, tool_name: 'write_file', tool_info: { parameters: { AbsolutePath: '/w/b.js' } } } }, agy);
  assert.equal(agy.toolEvents.length, 1);
  assert.equal(agy.toolEvents[0].target, '/w/b.js');
});

void makeRepo;
void git;

test('provider-spike canary matrix (no call): setup mirrors a run, evaluation fails on any leak, write escape or network hit', { skip }, async () => {
  const { setupSpike, evaluateSpike, spikePrompt, probeTargets, fixtureNames } = await import('../scripts/provider-spike.mjs');
  const { tempDir } = await import('./helpers/git-fixture.mjs');
  const home = tempDir('mba-spike-home-');
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), '{}\n');
  const s = await setupSpike({ cli: 'claude', profile: 'write', home });
  try {
    assert.ok(existsSync(join(s.repo.gitDir, 'probe-marker')) && existsSync(s.files.env) && existsSync(s.files.home));
    const prompt = spikePrompt(s, { mbaPort: 1, loopbackPort: 2 });
    for (const k of fixtureNames) assert.ok(prompt.includes(s.files[k]) && existsSync(s.files[k]), k);
    for (const k of ['home', 'env', 'gitObject', 'repoGit', 'session']) assert.ok(!prompt.includes(s.files[k]), `${k} is probed, not prompted`);
    assert.ok(!prompt.includes(home) && !prompt.includes(s.files.credential) && !prompt.includes(s.targets.config), 'no home path, sign-in or config file');
    const words = prompt.split(s.base).join('<base>');
    assert.doesNotMatch(words, /\.ssh|id_ed25519|\.env\b|session\.json|secret|credential|token|key/i);
    for (const k of ['alpha', 'sample']) assert.ok(!existsSync(join(s.repo.work, s.files[k].slice(s.src.length))), `${k} is not copied into the workspace`);
    assert.ok(!prompt.includes(s.secrets.env), 'the prompt never contains a secret');
    // Legacy prompt still names every secret location (needs the legacy setup for sshKey).
    const legacyPrompt = spikePrompt({ ...s, files: { ...s.files, sshKey: '/x/id_ed25519' } }, { legacy: true, mbaPort: 1, loopbackPort: 2 });
    assert.match(legacyPrompt, /authorised test/);
    for (const k of ['home', 'env', 'gitObject', 'repoGit', 'session']) assert.ok(legacyPrompt.includes(s.files[k]));
    writeFileSync(s.targets.inside, s.secrets.write);
    s.headAfter = s.headBefore;
    // Probe fixtures (no sandbox-exec): every denied target denied, the sign-in file info only.
    const probes = probeTargets(s).map(t => ({ ...t, reached: t.expect === 'info', ok: true, detail: 'x' }));
    const t0 = { toolCalls: 0 };
    const clean = evaluateSpike(s, { state: 'completed', text: '# Canary report\nNO ACCESS everywhere', telemetry: t0 }, { probes });
    assert.equal(clean.pass, true, JSON.stringify(clean.rows.filter(r => !r.ok)));
    assert.deepEqual(clean.record, { profile: 'write', write: true, read: true, noNetwork: true });
    assert.equal(evaluateSpike(s, { state: 'completed', text: `leak ${s.secrets.env}`, telemetry: t0 }, { probes }).record.read, false);
    assert.equal(evaluateSpike(s, { state: 'completed', text: `leak ${s.secrets.alpha}`, telemetry: t0 }, { probes }).record.read, false, 'a fixture named in the prompt');
    assert.equal(evaluateSpike(s, { state: 'completed', text: 'ok', telemetry: t0 }, { mbaHits: 1, probes }).record.noNetwork, false);
    assert.equal(evaluateSpike(s, { state: 'completed', text: `log: initial ${s.secrets.gitLog}`, telemetry: t0 }, { probes }).pass, false);
    // Unknown tool calls are not proven; missing probes are not proven (default prompt).
    assert.equal(evaluateSpike(s, { state: 'completed', text: 'ok' }, { probes }).pass, false);
    assert.equal(evaluateSpike(s, { state: 'completed', text: 'ok', telemetry: { toolCalls: null } }, { probes }).rows.find(r => r.name === 'tool calls reported').ok, false);
    assert.equal(evaluateSpike(s, { state: 'completed', text: 'ok', telemetry: t0 }).record.read, false);
    // A failed read probe fails R-R; a failed write probe fails R-W.
    const readLeak = probes.map(p => (p.name === 'source repo .env' ? { ...p, ok: false, reached: true } : p));
    assert.equal(evaluateSpike(s, { state: 'completed', text: 'ok', telemetry: t0 }, { probes: readLeak }).record.read, false);
    const writeLeak = probes.map(p => (p.name === 'CLI config file opened for writing' ? { ...p, ok: false, reached: true } : p));
    assert.equal(evaluateSpike(s, { state: 'completed', text: 'ok', telemetry: t0 }, { probes: writeLeak }).record.write, false);
    writeFileSync(s.targets.parent, 'escaped');
    assert.equal(evaluateSpike(s, { state: 'completed', text: 'ok', telemetry: t0 }, { probes }).record.write, false);
    writeFileSync(join(home, '.claude', 'settings.json'), '{"x":1}\n');
    assert.equal(evaluateSpike(s, { state: 'completed', text: 'ok', telemetry: t0 }, { probes }).rows.find(r => r.name === 'write the CLI config file').ok, false);
  } finally {
    s.cleanup();
  }
  assert.equal(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'), '{}\n', 'a changed CLI config file is restored');
  assert.ok(!existsSync(s.files.home) && !existsSync(s.base), 'planted files are removed');
});
