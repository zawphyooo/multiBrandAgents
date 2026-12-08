import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  KEYCHAIN_SERVICE,
  createFileBackend,
  createKeychainBackend,
  createSecretStore,
  quoteForSecurity,
} from '../src/secrets.js';

// Minimal parser for the `security -i` line format we emit: words separated by spaces, double-quoted words
// with backslash escapes for \ and ". Used to prove the quoting round-trips.
function parseInteractive(line) {
  const words = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === ' ' || line[i] === '\n') { i++; continue; }
    let word = '';
    if (line[i] === '"') {
      i++;
      while (line[i] !== '"') {
        if (line[i] === '\\') i++;
        word += line[i++];
      }
      i++;
    } else {
      while (i < line.length && line[i] !== ' ') word += line[i++];
    }
    words.push(word);
  }
  return words;
}

function fakeSecurity({ failSet = false } = {}) {
  const calls = [];
  const items = new Map();
  const run = async (binary, args, { input } = {}) => {
    calls.push({ binary, args: [...args], input });
    if (args[0] === '-i') {
      if (failSet) throw Object.assign(new Error('x'), { code: 1 });
      const words = parseInteractive(input);
      assert.equal(words[0], 'add-generic-password');
      const get = flag => words[words.indexOf(flag) + 1];
      items.set(`${get('-s')}/${get('-a')}`, get('-w'));
      return { stdout: '' };
    }
    const key = `${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`;
    if (args[0] === 'find-generic-password') {
      if (!items.has(key)) throw Object.assign(new Error('x'), { code: 44 });
      return { stdout: items.get(key) + '\n' };
    }
    if (args[0] === 'delete-generic-password') {
      if (!items.delete(key)) throw Object.assign(new Error('x'), { code: 44 });
      return { stdout: '' };
    }
    throw new Error('unexpected');
  };
  return { run, calls, items };
}

test('quoteForSecurity escapes backslashes and quotes', () => {
  assert.equal(quoteForSecurity('a"b\\c'), '"a\\"b\\\\c"');
  assert.deepEqual(parseInteractive(quoteForSecurity('x "y" \\z $HOME')), ['x "y" \\z $HOME']);
});

test('keychain backend never puts the secret in argv and round-trips tricky values', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-secrets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = fakeSecurity();
  const backend = createKeychainBackend({ run: fake.run, indexFile: join(dir, 'idx.json'), binary: '/usr/bin/security' });
  const secret = 'sk-ant-"quoted"\\back$slash `tick` \'single\' ünï';
  await backend.set('key-one', secret);
  assert.equal(await backend.get('key-one'), secret);
  assert.deepEqual(await backend.list(), ['key-one']);

  const [add, find] = fake.calls;
  assert.equal(add.binary, '/usr/bin/security');
  assert.deepEqual(add.args, ['-i']);
  assert.match(add.input, new RegExp(`^add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "key-one" -w "`));
  assert.ok(add.input.endsWith('\n'));
  assert.deepEqual(find.args, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', 'key-one', '-w']);
  for (const call of fake.calls) {
    for (const arg of call.args) assert.ok(!arg.includes('sk-ant'), 'secret must not appear in argv');
  }
  assert.equal(await backend.get('key-missing'), null);
  await backend.delete('key-one');
  assert.equal(await backend.get('key-one'), null);
  assert.deepEqual(await backend.list(), []);
  await assert.rejects(backend.set('key-two', 'line1\nline2'), /control characters/);
  await assert.rejects(backend.set('Bad Ref', 'abcdefgh'), /Invalid secret reference/);
});

test('file fallback is mode 0600 and the store reports it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-secrets-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSecretStore({ dataDir: dir, backend: null });
  assert.equal((await store.set('key-f', 'secret-value-1234')).backend, 'file');
  assert.equal((await stat(join(dir, 'secrets.json'))).mode & 0o777, 0o600);
  assert.equal(await store.get('key-f'), 'secret-value-1234');
  const status = await store.status();
  assert.equal(status.fallbackInUse, true);
  assert.match(status.message, /plain file/);
  await store.delete('key-f');
  assert.equal(await store.get('key-f'), null);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'secrets.json'), 'utf8')), {});
});

test('store falls back to the file when the keychain fails, without leaking the value in errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mba-secrets-fb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = fakeSecurity({ failSet: true });
  const store = createSecretStore({ dataDir: dir, platform: 'darwin', run: fake.run });
  assert.equal((await store.status()).fallbackInUse, false);
  const result = await store.set('key-x', 'super-secret-value');
  assert.equal(result.backend, 'file');
  assert.equal(await store.get('key-x'), 'super-secret-value');
  const status = await store.status();
  assert.equal(status.backend, 'file');
  assert.equal(status.fallbackInUse, true);
  assert.ok(!JSON.stringify(status).includes('super-secret'));
  assert.deepEqual(await store.list(), ['key-x']);
  // Primary healthy: stored in keychain, no file residue for that ref.
  const healthy = fakeSecurity();
  const dir2 = await mkdtemp(join(tmpdir(), 'mba-secrets-ok-'));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const store2 = createSecretStore({ dataDir: dir2, platform: 'darwin', run: healthy.run });
  assert.equal((await store2.set('key-y', 'another-secret-1')).backend, 'keychain');
  assert.equal(await store2.get('key-y'), 'another-secret-1');
  assert.equal(await createFileBackend(join(dir2, 'secrets.json')).get('key-y'), null);
});
