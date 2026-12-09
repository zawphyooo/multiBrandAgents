// Plan §2 Windows secrets: DPAPI (CurrentUser) through powershell.exe, a current-user-only ACL, no plaintext
// fallback, and a verified migration of an old plaintext secrets.json. PowerShell and icacls are faked on every
// host; the last test uses the real DPAPI on Windows only, inside a scratch folder it removes.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSecretStore } from '../src/secrets.js';
import {
  DPAPI_FILE, createDpapiStore, decodeCommand, defaultDpapiDir, icaclsPath, powershellArgs, powershellPath, scripts,
} from '../src/secrets-dpapi.js';

const env = { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\Example User\\AppData\\Local' };
const SID = 'S-1-5-21-1111-2222-3333-1001';

// Fake "DPAPI": a reversible transform tagged with the user, so ciphertext never equals the plaintext.
const seal = b64 => 'SEALED:' + Buffer.from(b64, 'base64').reverse().toString('base64');
const open = sealed => {
  if (!sealed.startsWith('SEALED:')) throw new Error('bad blob');
  return Buffer.from(sealed.slice(7), 'base64').reverse().toString('base64');
};

function fakeRun({ failProbe = false, failIcacls = false, corruptUnprotect = false } = {}) {
  const calls = [];
  const run = async (binary, args, { input } = {}) => {
    calls.push({ binary, args, input });
    if (binary === powershellPath(env)) {
      const script = decodeCommand(args[args.indexOf('-EncodedCommand') + 1]);
      const op = script.match(/^# mba:(\w+)/)?.[1];
      if (op === 'probe') {
        if (failProbe) throw Object.assign(new Error('Windows secret-store command failed.'), { code: 1 });
        return { stdout: SID + '\r\n' };
      }
      if (op === 'protect') return { stdout: seal(input) };
      if (op === 'unprotect') return { stdout: corruptUnprotect ? Buffer.from('other').toString('base64') : open(input) };
      throw new Error('unknown script');
    }
    if (binary === icaclsPath(env)) {
      if (failIcacls) throw Object.assign(new Error('failed'), { code: 5 });
      return { stdout: 'processed 1 files' };
    }
    throw new Error(`unexpected binary ${binary}`);
  };
  return { run, calls };
}

const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'MBA dpapi '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('paths: system binaries are absolute under SystemRoot; the store lives in %LOCALAPPDATA%\\MBA', () => {
  assert.equal(powershellPath(env), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(icaclsPath({ windir: 'D:\\Win' }), 'D:\\Win\\System32\\icacls.exe');
  assert.equal(defaultDpapiDir(env), 'C:\\Users\\Example User\\AppData\\Local\\MBA');
  assert.equal(defaultDpapiDir({ localappdata: 'C:\\L' }), 'C:\\L\\MBA', 'case-insensitive key');
  assert.equal(defaultDpapiDir({}), null);
  const args = powershellArgs(scripts.protect);
  assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-NoLogo']);
  assert.match(decodeCommand(args.at(-1)), /ProtectedData\]::Protect\(\$bytes, \$entropy, \$scope\)/);
  for (const script of Object.values(scripts)) assert.match(script, /DataProtectionScope\]::CurrentUser/);
});

test('set/get/delete round trip: secrets go over stdin only, never argv, and are not stored in plaintext', async t => {
  const dir = scratch(t);
  const { run, calls } = fakeRun();
  const store = createDpapiStore({ dir, env, run });
  const secret = 'sk-test-ABCDEFGHIJKLMNOP1234';
  assert.deepEqual(await store.set('key-0123456789abcdef', secret), { backend: 'dpapi' });
  assert.equal(await store.get('key-0123456789abcdef'), secret);
  assert.deepEqual(await store.list(), ['key-0123456789abcdef']);
  const onDisk = readFileSync(join(dir, DPAPI_FILE), 'utf8');
  assert.doesNotMatch(onDisk, /ABCDEFGHIJ/);
  assert.equal(JSON.parse(onDisk).scope, 'CurrentUser');
  for (const call of calls) {
    assert.ok(!call.args.join(' ').includes(secret), 'secret never in argv');
    assert.ok(!call.args.join(' ').includes(Buffer.from(secret).toString('base64')), 'encoded secret never in argv');
  }
  // ACL: inheritance removed, full control granted to the current user's SID only.
  const acl = calls.find(call => call.binary === icaclsPath(env));
  assert.deepEqual(acl.args, [dir, '/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`]);
  await store.delete('key-0123456789abcdef');
  assert.equal(await store.get('key-0123456789abcdef'), null);
  const status = await store.status();
  assert.deepEqual({ backend: status.backend, fallbackInUse: status.fallbackInUse, unavailable: status.unavailable }, { backend: 'dpapi', fallbackInUse: false, unavailable: false });
});

test('fails closed with a reason when DPAPI or the ACL is unavailable; nothing is written in plaintext', async t => {
  for (const [options, pattern] of [[{ failProbe: true }, /DPAPI is unavailable/], [{ failIcacls: true }, /icacls failed/]]) {
    const dir = scratch(t);
    const { run } = fakeRun(options);
    const store = createDpapiStore({ dir, env, run });
    await assert.rejects(store.set('key-0123456789abcdef', 'value-123456'), new RegExp(`Secret storage is unavailable: .*${pattern.source}`));
    await assert.rejects(store.get('key-0123456789abcdef'), /unavailable/);
    assert.deepEqual(await store.list(), []);
    const status = await store.status();
    assert.equal(status.unavailable, true);
    assert.match(status.message, pattern);
    assert.equal(existsSync(join(dir, DPAPI_FILE)), false);
  }
  const noDir = createDpapiStore({ dir: null, env: {}, run: fakeRun().run });
  assert.match((await noDir.status()).message, /LOCALAPPDATA is not set/);
});

test('migration: an old plaintext secrets.json is imported, read back, then deleted', async t => {
  const dir = scratch(t);
  const plaintextFile = join(dir, 'secrets.json');
  writeFileSync(plaintextFile, JSON.stringify({ 'key-aaaaaaaaaaaaaaaa': 'first-secret-1', 'key-bbbbbbbbbbbbbbbb': 'second-secret-2', 'bad ref': 'x' }));
  const { run } = fakeRun();
  const store = createDpapiStore({ dir: join(dir, 'MBA'), plaintextFile, env, run });
  const state = await store.init();
  assert.deepEqual(state, { ready: true, migrated: 2 });
  assert.equal(existsSync(plaintextFile), false, 'plaintext removed');
  assert.equal(await store.get('key-aaaaaaaaaaaaaaaa'), 'first-secret-1');
  assert.equal(await store.get('key-bbbbbbbbbbbbbbbb'), 'second-secret-2');
  assert.deepEqual((await store.list()).sort(), ['key-aaaaaaaaaaaaaaaa', 'key-bbbbbbbbbbbbbbbb']);
});

test('migration that cannot be verified leaves the plaintext file and keeps secrets closed', async t => {
  const dir = scratch(t);
  const plaintextFile = join(dir, 'secrets.json');
  writeFileSync(plaintextFile, JSON.stringify({ 'key-aaaaaaaaaaaaaaaa': 'first-secret-1' }));
  const { run } = fakeRun({ corruptUnprotect: true });
  const store = createDpapiStore({ dir: join(dir, 'MBA'), plaintextFile, env, run });
  const status = await store.status();
  assert.equal(status.unavailable, true);
  assert.match(status.message, /could not be verified; it was left in place/);
  assert.equal(existsSync(plaintextFile), true);
  await assert.rejects(store.get('key-aaaaaaaaaaaaaaaa'), /unavailable/);
});

test('createSecretStore picks DPAPI on win32 (no file fallback) and leaves macOS on Keychain + file', async t => {
  const dataDir = scratch(t);
  const { run } = fakeRun();
  const win = createSecretStore({ dataDir, platform: 'win32', run, dpapi: { dir: join(dataDir, 'MBA'), env } });
  assert.equal(win.name, 'dpapi');
  assert.equal((await win.status()).backend, 'dpapi');
  const mac = createSecretStore({ dataDir, platform: 'darwin', run: async () => ({ stdout: '' }) });
  assert.equal((await mac.status()).backend, 'keychain');
});

test('real DPAPI round trip, ACL and migration (Windows only, scratch folder)', { skip: process.platform !== 'win32' && 'needs Windows DPAPI' }, async t => {
  const local = process.env.LOCALAPPDATA;
  assert.ok(local, 'LOCALAPPDATA is set');
  const dir = join(local, `MBA-test-${process.pid}-${Date.now()}`);
  const dataDir = mkdtempSync(join(tmpdir(), 'MBA dpapi real '));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });
  const plaintextFile = join(dataDir, 'secrets.json');
  writeFileSync(plaintextFile, JSON.stringify({ 'key-cccccccccccccccc': 'migrated-secret-3' }));
  const store = createDpapiStore({ dir, plaintextFile });
  const state = await store.init();
  assert.equal(state.ready, true, state.reason);
  assert.equal(state.migrated, 1);
  assert.equal(existsSync(plaintextFile), false);
  assert.equal(await store.get('key-cccccccccccccccc'), 'migrated-secret-3');
  await store.set('key-dddddddddddddddd', 'sk-real-dpapi-ÄÖ-1234');
  assert.equal(await store.get('key-dddddddddddddddd'), 'sk-real-dpapi-ÄÖ-1234');
  assert.doesNotMatch(readFileSync(join(dir, DPAPI_FILE), 'utf8'), /sk-real/);
  // The folder ACL names only the current user (no inherited Users/Administrators entries).
  const { execFileSync } = await import('node:child_process');
  const acl = execFileSync(icaclsPath(process.env), [dir], { encoding: 'utf8' });
  const sid = execFileSync(powershellPath(process.env), ['-NoProfile', '-NonInteractive', '-Command', '[System.Security.Principal.WindowsIdentity]::GetCurrent().Name'], { encoding: 'utf8' }).trim();
  assert.ok(acl.includes(sid), acl);
  assert.doesNotMatch(acl, /BUILTIN\\Users|Everyone|\(I\)/, acl);
});
