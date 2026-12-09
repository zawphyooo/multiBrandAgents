import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRedactor } from '../src/checks.js';
import { ApprovalBroker } from '../src/approvals.js';
import { createHandler } from '../src/mcp-server.mjs';
import { createSecretStore } from '../src/secrets.js';

test('A6: createRedactor suppresses long unbroken tokens past 8 KiB without leaking secret continuation or OOMing', () => {
  const r = createRedactor({ holdBack: 64, maxPending: 512 });
  const secretTail = 'SUPER_SECRET_CONTINUATION_TAIL_99999';
  const out1 = r.push('sk-' + 'A'.repeat(600));
  const out2 = r.push('B'.repeat(400) + secretTail);
  const out3 = r.push(' after-space ');
  const out4 = r.flush();
  const combined = out1 + out2 + out3 + out4;
  assert.ok(combined.includes('[REDACTED-OVERFLOW]'), 'emits overflow marker');
  assert.ok(!combined.includes(secretTail), 'does not leak secret continuation');
  assert.ok(combined.includes('after-space'), 'resumes normal output after whitespace');

  // Flushing while still suppressing emits nothing further
  const r2 = createRedactor({ holdBack: 64, maxPending: 256 });
  const a = r2.push('Bearer_' + 'X'.repeat(300));
  const b = r2.push('STILL_SECRET_ON_EOF');
  const c = r2.flush();
  assert.ok(a.includes('[REDACTED-OVERFLOW]'));
  assert.equal(b, '');
  assert.equal(c, '');
});

test('A6: ApprovalBroker rejects non-string token coercion and caps pending queue at 32', async () => {
  const broker = new ApprovalBroker();
  const { token, release } = broker.register({ runId: 'r1', itemKey: 'k1', timeoutMs: 5000, live: true });
  try {
    assert.throws(() => broker.request([token], { tool: 'Read' }), err => err.status === 401);
    const pending = [];
    for (let i = 0; i < 32; i++) pending.push(broker.request(token, { tool: 'Read', input: { i } }));
    const overflow = await broker.request(token, { tool: 'Read', input: { i: 33 } });
    assert.equal(overflow.behavior, 'deny');
    assert.match(overflow.message, /Too many/);
    release();
    await Promise.all(pending);
    assert.equal(broker.pending.size, 0);
  } finally {
    release();
  }
});

test('A6: mcp-server handle() safely rejects primitive/array/non-string-method JSON-RPC messages', async () => {
  const handle = createHandler({ origin: 'http://127.0.0.1:4310' });
  assert.equal((await handle(null)).error.code, -32600);
  assert.equal((await handle(42)).error.code, -32600);
  assert.equal((await handle([])).error.code, -32600);
  assert.equal((await handle({ id: 1, method: 123 })).error.code, -32600);
});

test('A6: secret store fallback rotation supersedes stale Keychain value', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mba-sec-rot-'));
  try {
    const kv = new Map([['key-abc', 'old-keychain-secret']]);
    let failSet = true;
    const fakeKeychain = {
      name: 'keychain',
      async set(ref, val) { if (failSet) throw new Error('locked'); kv.set(ref, val); },
      async get(ref) { return kv.get(ref) ?? null; },
      async delete(ref) { if (failSet) throw new Error('locked'); kv.delete(ref); },
      async list() { return [...kv.keys()]; },
    };
    const store = createSecretStore({ dataDir: dir, backend: fakeKeychain });
    // Rotation fails on locked Keychain -> falls back to file
    await store.set('key-abc', 'new-rotated-secret');
    // Keychain unlocks later -> get() must return the newer fallback value, NOT the stale Keychain secret
    failSet = false;
    assert.equal(await store.get('key-abc'), 'new-rotated-secret');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
