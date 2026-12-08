import assert from 'node:assert/strict';
import test from 'node:test';
import { accessInstruction, buildSettlementReport, fullAccessNote } from '../src/consensus.js';
import { invocation } from '../src/providers.js';
import { Runner } from '../src/runner.js';
import { defaultSettings, validateRunOverrides, validateSettings } from '../src/settings.js';
import { toolOverrides } from '../public/run-settings.js';
import { en, my } from '../public/i18n.js';

const flag = (args, name) => args[args.indexOf(name) + 1];
const dirs = ['/a', '/b'];

test('claude unrestricted: skip-permissions, no tool limits or approval MCP, keeps isolation flags and add-dir', () => {
  const { args } = invocation('claude', 'hi', '/tmp/f', {
    unrestricted: true, liveReadOnly: false, addDirs: dirs, allowTools: ['Read'], askTools: ['WebFetch'], mcpConfigPath: '/tmp/m.json', model: 'opus', effort: 'high',
  });
  assert.ok(args.includes('--dangerously-skip-permissions'));
  for (const gone of ['--restricted', '--tools', '--allowedTools', '--mcp-config', '--permission-prompt-tool', '--permission-prompts']) assert.ok(!args.includes(gone), gone);
  for (const kept of ['-p', '--verbose', '--include-partial-messages', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) assert.ok(args.includes(kept), kept);
  assert.equal(flag(args, '--output-format'), 'stream-json');
  assert.deepEqual(args.filter((_, i) => args[i - 1] === '--add-dir'), dirs);
  assert.equal(flag(args, '--model'), 'opus');
  assert.equal(flag(args, '--effort'), 'high');
  const restricted = invocation('claude', 'hi', '/tmp/f', { liveReadOnly: true }).args;
  assert.ok(restricted.includes('--restricted') && !restricted.includes('--dangerously-skip-permissions'));
});

test('codex unrestricted: danger-full-access (+ add-dir), restricted stays read-only without add-dir', () => {
  const open = invocation('codex', 'hi', '/tmp/f', { unrestricted: true, addDirs: dirs }).args;
  assert.equal(flag(open, '--sandbox'), 'danger-full-access');
  assert.deepEqual(open.filter((_, i) => open[i - 1] === '--add-dir'), dirs);
  for (const kept of ['--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--output-last-message']) assert.ok(open.includes(kept), kept);
  const closed = invocation('codex', 'hi', '/tmp/f', { liveReadOnly: true, addDirs: dirs }).args;
  assert.equal(flag(closed, '--sandbox'), 'read-only');
  assert.ok(!closed.includes('--add-dir'));
});

test('agy unrestricted: no --sandbox, skip-permissions, open settings without deny/allow lists', () => {
  const { args } = invocation('agy', 'hi', '/tmp/f', { unrestricted: true, addDirs: dirs, timeoutMinutes: 7 });
  assert.ok(!args.includes('--sandbox'));
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(args.includes('--disable-slash-commands'));
  assert.equal(flag(args, '--input-format'), 'stream-json');
  assert.equal(flag(args, '--output-format'), 'stream-json');
  assert.equal(flag(args, '--print-timeout'), '7m');
  assert.deepEqual(args.filter((_, i) => args[i - 1] === '--add-dir'), dirs);
  const settings = JSON.parse(flag(args, '--settings'));
  assert.equal(settings.permissions, undefined);
  assert.equal(settings.allowNonWorkspaceAccess, true);
  assert.equal(settings.enableTerminalSandbox, false);
  assert.equal(settings.agentMode, '');
  assert.equal(settings.disableSlashCommands, true);
  const closed = invocation('agy', 'hi', '/tmp/f', { liveReadOnly: true }).args;
  assert.ok(closed.includes('--sandbox') && !closed.includes('--dangerously-skip-permissions'));
  assert.ok(JSON.parse(flag(closed, '--settings')).permissions.deny.length > 0);
});

test('settings: defaults.toolRestrictions defaults to true, validates boolean', () => {
  assert.equal(defaultSettings().defaults.toolRestrictions, true);
  assert.equal(validateSettings(defaultSettings()).defaults.toolRestrictions, true);
  assert.equal(validateSettings({ defaults: { toolRestrictions: false } }).defaults.toolRestrictions, false);
  assert.throws(() => validateSettings({ defaults: { toolRestrictions: 'no' } }), /toolRestrictions/);
});

test('run overrides accept boolean toolRestrictions only; UI sends it only when it differs from Settings', () => {
  assert.deepEqual(validateRunOverrides({ toolRestrictions: false }), { toolRestrictions: false });
  assert.throws(() => validateRunOverrides({ toolRestrictions: 'off' }), /true or false/);
  assert.equal(toolOverrides({ toolRestrictions: true }, defaultSettings()), undefined);
  assert.deepEqual(toolOverrides({ toolRestrictions: false }, defaultSettings()), { toolRestrictions: false });
  const off = { defaults: { toolRestrictions: false } };
  assert.equal(toolOverrides({ toolRestrictions: false }, off), undefined);
  assert.deepEqual(toolOverrides({ toolRestrictions: true }, off), { toolRestrictions: true });
});

test('access instruction wording when unrestricted', () => {
  const single = accessInstruction(true, '/repo', [], true);
  assert.ok(single.includes(fullAccessNote));
  assert.ok(!/READ-ONLY/.test(single));
  assert.match(accessInstruction(true, '/repo', []), /strict READ-ONLY mode/);
  const folders = [{ name: 'a', root: '/a', live: true }, { name: 'b', root: '/b', live: true }];
  assert.ok(accessInstruction(true, '/a', folders, true).includes(fullAccessNote));
  assert.match(accessInstruction(true, '/a', folders), /read-only/);
});

async function settled(runner, id) {
  for (let n = 0; n < 400; n++) {
    const run = runner.get(id);
    if (['completed', 'unsettled', 'failed'].includes(run.state)) return run;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('run did not finish');
}

const doc = '# Doc\n\nA complete, reviewable document for the workflow.';
async function runWith({ settingDefault, overrides }) {
  const calls = [];
  const hooks = { toolRestrictions: () => settingDefault, allowTools: () => ['Read'] };
  const runner = new Runner(':memory:', async (provider, options) => {
    calls.push(options);
    return { state: 'completed', text: doc };
  }, hooks);
  const run = runner.start({ prompt: 'Plan it.', steps: [{ provider: 'claude' }, { provider: 'codex' }, { provider: 'agy' }], overrides });
  const done = await settled(runner, run.id);
  runner.close();
  return { done, calls };
}

test('runner snapshots the setting on the run and passes unrestricted to the adapter', async () => {
  const off = await runWith({ settingDefault: false });
  assert.equal(off.done.toolRestrictions, false);
  assert.ok(off.calls.length === 3 && off.calls.every(call => call.unrestricted === true));
  assert.deepEqual(off.calls[0].allowTools, []);
  assert.equal(off.calls[0].approval, undefined);

  const on = await runWith({ settingDefault: true });
  assert.equal(on.done.toolRestrictions, true);
  assert.ok(!on.calls[0].unrestricted);
  assert.deepEqual(on.calls[0].allowTools, ['Read']);

  const override = await runWith({ settingDefault: true, overrides: { toolRestrictions: false } });
  assert.equal(override.done.toolRestrictions, false);
  assert.equal(override.calls[0].unrestricted, true);
  const back = await runWith({ settingDefault: false, overrides: { toolRestrictions: true } });
  assert.equal(back.done.toolRestrictions, true);
  assert.ok(!back.calls[0].unrestricted);
});

test('settlement report notes when tool restrictions were off', () => {
  const base = {
    title: 'T', providerLabels: {}, callsUsed: 1,
    consensus: { outcome: 'settled', author: { provider: 'claude' }, reviewers: [{ label: 'R1' }], plans: [{ version: 1, hash: 'a'.repeat(64), text: '# P' }], rounds: [] },
  };
  assert.match(buildSettlementReport({ ...base, toolRestrictions: false }), /Tool restrictions\*\*: off/);
  assert.doesNotMatch(buildSettlementReport({ ...base, toolRestrictions: true }), /Tool restrictions/);
});

test('i18n keys exist in en and my', () => {
  for (const key of ['rs.toolRestrictions', 'tr.help', 'tr.warn', 'tr.badge']) {
    assert.ok(en[key], `en ${key}`);
    assert.ok(my[key], `my ${key}`);
  }
  assert.match(en['tr.warn'], /Use only with folders you have backed up \/ under Git\.$/);
});
