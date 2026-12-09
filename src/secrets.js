import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, refPattern } from './settings.js';
import { createDpapiStore } from './secrets-dpapi.js';

export const KEYCHAIN_SERVICE = 'multi-brand-agents';
export const SECURITY_BINARY = '/usr/bin/security';
export const maxSecretBytes = 8 * 1024;

export function assertRef(ref) {
  if (typeof ref !== 'string' || !refPattern.test(ref)) throw new Error('Invalid secret reference.');
}

export function assertValue(value) {
  if (typeof value !== 'string' || !value) throw new Error('Secret value is required.');
  if (Buffer.byteLength(value) > maxSecretBytes) throw new Error('Secret value must be at most 8 KiB.');
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('Secret value must not contain control characters or line breaks.');
}

export function newRef() {
  return 'key-' + randomUUID().replaceAll('-', '').slice(0, 16);
}

export function last4Of(value) {
  return value.length >= 8 ? value.slice(-4) : '••••';
}

/** Quote one argument for the `security -i` command parser: wrap in double quotes, escape \ and ". */
export function quoteForSecurity(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** Default process runner: execFile with optional stdin. Never logs or echoes input. */
export function defaultRun(binary, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { timeout: 15_000, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error('Keychain command failed.');
        failure.code = typeof error.code === 'number' ? error.code : 'EXEC';
        reject(failure);
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

/**
 * macOS Keychain via /usr/bin/security. The secret travels on stdin of `security -i`, never in argv.
 * Keychain cannot cheaply list items by service, so refs (not values) are indexed in `indexFile`.
 */
export function createKeychainBackend({ run = defaultRun, indexFile, binary = SECURITY_BINARY } = {}) {
  let chain = Promise.resolve();
  const lock = fn => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
  const readIndex = async () => {
    if (!indexFile) return [];
    try {
      const parsed = JSON.parse(await readFile(indexFile, 'utf8'));
      return Array.isArray(parsed) ? parsed.filter(ref => refPattern.test(ref)) : [];
    } catch {
      return [];
    }
  };
  const writeIndex = refs => indexFile ? atomicWrite(indexFile, JSON.stringify([...new Set(refs)])) : undefined;

  return {
    name: 'keychain',
    async set(ref, value) {
      assertRef(ref);
      assertValue(value);
      const line = `add-generic-password -U -s ${quoteForSecurity(KEYCHAIN_SERVICE)} -a ${quoteForSecurity(ref)} -w ${quoteForSecurity(value)}\n`;
      await run(binary, ['-i'], { input: line });
      await lock(async () => writeIndex([...(await readIndex()), ref]));
    },
    async get(ref) {
      assertRef(ref);
      try {
        const { stdout } = await run(binary, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', ref, '-w']);
        return stdout.replace(/\r?\n$/, '');
      } catch (error) {
        if (error.code === 44) return null; // errSecItemNotFound
        throw error;
      }
    },
    async delete(ref) {
      assertRef(ref);
      try {
        await run(binary, ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', ref]);
      } catch (error) {
        if (error.code !== 44) throw error;
      }
      await lock(async () => writeIndex((await readIndex()).filter(item => item !== ref)));
    },
    async list() {
      return readIndex();
    },
  };
}

/** Plain-file fallback: <dataDir>/secrets.json, mode 0600. Weaker than the Keychain; the UI warns. */
export function createFileBackend(file) {
  let chain = Promise.resolve();
  const lock = fn => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
  const read = async () => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw new Error('Fallback secrets file is unreadable.');
    }
  };
  const write = async data => {
    await mkdir(join(file, '..'), { recursive: true, mode: 0o700 });
    await atomicWrite(file, JSON.stringify(data));
  };
  return {
    name: 'file',
    file,
    set: (ref, value) => lock(async () => {
      assertRef(ref);
      assertValue(value);
      const data = await read();
      data[ref] = value;
      await write(data);
    }),
    get: ref => lock(async () => {
      assertRef(ref);
      const data = await read();
      return Object.hasOwn(data, ref) && typeof data[ref] === 'string' ? data[ref] : null;
    }),
    delete: ref => lock(async () => {
      assertRef(ref);
      const data = await read();
      if (Object.hasOwn(data, ref)) {
        delete data[ref];
        await write(data);
      }
    }),
    list: () => lock(async () => Object.keys(await read())),
  };
}

/**
 * Composite store: Keychain first on macOS, file fallback when the Keychain is unavailable or fails.
 * Error messages are generic on purpose so a secret can never leak through them.
 */
export function createSecretStore({ dataDir, backend, fallback, platform = process.platform, run, dpapi } = {}) {
  // Native Windows: DPAPI only, no plaintext fallback; an old <dataDir>/secrets.json is imported then deleted.
  if (platform === 'win32' && backend === undefined && fallback === undefined) {
    return createDpapiStore({ plaintextFile: join(dataDir, 'secrets.json'), ...(run ? { run } : {}), ...dpapi });
  }
  const primary = backend === null
    ? null
    : backend ?? (platform === 'darwin' ? createKeychainBackend({ run, indexFile: join(dataDir, 'keychain-index.json') }) : null);
  const file = fallback ?? createFileBackend(join(dataDir, 'secrets.json'));
  let keychainFailed = false;

  return {
    async set(ref, value) {
      assertRef(ref);
      assertValue(value);
      if (primary) {
        try {
          await primary.set(ref, value);
          await file.delete(ref).catch(() => {});
          return { backend: primary.name };
        } catch {
          keychainFailed = true;
          // Avoid leaving a stale rotated-out secret in Keychain that could later shadow the fallback file.
          await primary.delete(ref).catch(() => {});
        }
      }
      try {
        await file.set(ref, value);
      } catch {
        throw new Error('Could not store the secret.');
      }
      return { backend: file.name };
    },
    async get(ref) {
      assertRef(ref);
      // If a fallback file entry exists (only happens when Keychain failed on set), prefer it over a potentially stale Keychain item.
      const fallbackVal = await file.get(ref).catch(() => null);
      if (fallbackVal) return fallbackVal;
      if (primary) {
        try {
          const value = await primary.get(ref);
          if (value) return value;
        } catch {
          keychainFailed = true;
        }
      }
      return null;
    },
    async delete(ref) {
      assertRef(ref);
      if (primary) await primary.delete(ref).catch(() => {});
      await file.delete(ref).catch(() => {});
    },
    async list() {
      const refs = new Set(await file.list().catch(() => []));
      if (primary) for (const ref of await primary.list().catch(() => [])) refs.add(ref);
      return [...refs];
    },
    async status() {
      const fileRefs = await file.list().catch(() => []);
      const fallbackInUse = !primary || keychainFailed || fileRefs.length > 0;
      return {
        backend: primary && !keychainFailed ? primary.name : 'file',
        fallbackInUse,
        message: fallbackInUse
          ? `Secrets are stored in a plain file (${file.file ?? 'secrets.json'}, mode 0600) because the macOS Keychain is not in use. This is weaker protection than the Keychain.`
          : undefined,
      };
    },
  };
}
