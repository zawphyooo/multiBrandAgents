// Windows secret store (plans/native-windows-support-plan.md §2): DPAPI, CurrentUser scope, through
// `powershell.exe -NoProfile -NonInteractive` and [System.Security.Cryptography.ProtectedData]. Deviation from the
// plan (owner decision): no native module; PowerShell ships with every supported Windows. Secret bytes travel on
// stdin and stdout only, never in argv. Ciphertext lives under %LOCALAPPDATA%\MBA, whose ACL is reset to the current
// user only with icacls. There is no plaintext fallback: when DPAPI or the ACL is unavailable every secret operation
// fails closed with a reason. An existing plaintext secrets.json is imported, read back, and only then deleted.
import { execFile } from 'node:child_process';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { envGet } from './platform.js';
import { assertRef, assertValue } from './secrets.js';
import { atomicWrite, refPattern } from './settings.js';

export const DPAPI_FILE = 'secrets.dpapi.json';
const ENTROPY = 'multi-brand-agents/dpapi/v1';

/** Absolute system binaries (never resolved through PATH). */
export function systemBinary(env, ...parts) {
  const root = envGet(env, 'SystemRoot', 'win32') || envGet(env, 'windir', 'win32') || 'C:\\Windows';
  return win32.join(root, 'System32', ...parts);
}
export const powershellPath = env => systemBinary(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const icaclsPath = env => systemBinary(env, 'icacls.exe');

/** Default store folder: %LOCALAPPDATA%\MBA. Null when LOCALAPPDATA is missing or not absolute. */
export function defaultDpapiDir(env = process.env) {
  const local = envGet(env, 'LOCALAPPDATA', 'win32');
  return local && win32.isAbsolute(local) ? win32.join(local, 'MBA') : null;
}

// Each script reads one base64 line from stdin and writes one base64 line to stdout. The first comment line names
// the operation (tests use it to fake PowerShell). Scripts are constant: no value is ever interpolated into them.
const prelude = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$entropy = [System.Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
$in = [Console]::In.ReadToEnd().Trim()
$bytes = [Convert]::FromBase64String($in)
`;
export const scripts = {
  protect: `# mba:protect\n${prelude}$out = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
[Console]::Out.Write([Convert]::ToBase64String($out))`,
  unprotect: `# mba:unprotect\n${prelude}$out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope)
[Console]::Out.Write([Convert]::ToBase64String($out))`,
  // Round trip plus the current user's SID (for the icacls grant).
  probe: `# mba:probe\n${prelude}$sealed = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
$open = [System.Security.Cryptography.ProtectedData]::Unprotect($sealed, $entropy, $scope)
if ([Convert]::ToBase64String($open) -ne $in) { throw 'round trip mismatch' }
[Console]::Out.Write([System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value)`,
};

/** `-EncodedCommand` text (UTF-16LE base64): avoids every Windows command-line quoting rule. */
export const encodeCommand = script => Buffer.from(script, 'utf16le').toString('base64');
export const decodeCommand = encoded => Buffer.from(encoded, 'base64').toString('utf16le');

export function powershellArgs(script) {
  return ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeCommand(script)];
}

/** execFile with shell:false and optional stdin. Errors are generic: stderr may echo input. */
export function defaultRun(binary, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { timeout: 30_000, maxBuffer: 256 * 1024, windowsHide: true, shell: false }, (error, stdout) => {
      if (error) {
        const failure = new Error('Windows secret-store command failed.');
        failure.code = typeof error.code === 'number' ? error.code : 'EXEC';
        reject(failure);
      } else {
        resolve({ stdout: String(stdout) });
      }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

const b64 = value => Buffer.from(value, 'utf8').toString('base64');
const unb64 = value => Buffer.from(value, 'base64').toString('utf8');
const sidPattern = /^S-1-[0-9-]+$/;

/**
 * createDpapiStore({ dir, plaintextFile, env, run }): the Windows store. Same interface as createSecretStore's
 * result plus init(). `run(binary, args, { input })` is injectable so tests fake powershell.exe and icacls.exe.
 */
export function createDpapiStore({ dir = defaultDpapiDir(), plaintextFile, env = process.env, run = defaultRun } = {}) {
  const file = dir ? join(dir, DPAPI_FILE) : null;
  const powershell = powershellPath(env);
  let state; // Promise<{ ready: boolean, reason?: string, migrated?: number }>
  let chain = Promise.resolve();
  const lock = fn => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };

  const ps = async (name, input) => (await run(powershell, powershellArgs(scripts[name]), { input })).stdout.trim();
  const protect = async value => ps('protect', b64(value));
  const unprotect = async sealed => unb64(await ps('unprotect', sealed));

  const readItems = async () => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'));
      const items = parsed?.items;
      return items && typeof items === 'object' && !Array.isArray(items) ? items : {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw new Error('The Windows secrets file is unreadable.');
    }
  };
  const writeItems = items => atomicWrite(file, JSON.stringify({ version: 1, scope: 'CurrentUser', items }));

  async function migrate() {
    if (!plaintextFile) return 0;
    let plain;
    try {
      plain = JSON.parse(await readFile(plaintextFile, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw new Error('The old plaintext secrets file could not be read; it was left in place.');
    }
    const entries = plain && typeof plain === 'object' && !Array.isArray(plain)
      ? Object.entries(plain).filter(([ref, value]) => refPattern.test(ref) && typeof value === 'string' && value)
      : [];
    const items = await readItems();
    for (const [ref, value] of entries) items[ref] = await protect(value);
    await writeItems(items);
    // Read every imported secret back through DPAPI before the plaintext copy is removed.
    const stored = await readItems();
    for (const [ref, value] of entries) {
      if (!stored[ref] || (await unprotect(stored[ref])) !== value) {
        throw new Error('Importing the old plaintext secrets file could not be verified; it was left in place.');
      }
    }
    await unlink(plaintextFile);
    return entries.length;
  }

  function init() {
    state ??= (async () => {
      if (!file) return { ready: false, reason: 'LOCALAPPDATA is not set, so there is no protected folder for secrets.' };
      try {
        await mkdir(dir, { recursive: true });
      } catch {
        return { ready: false, reason: `Could not create ${dir}.` };
      }
      let sid;
      try {
        sid = await ps('probe', b64('mba-dpapi-probe'));
      } catch {
        return { ready: false, reason: 'Windows DPAPI is unavailable (PowerShell ProtectedData failed). Secrets stay locked; there is no plaintext fallback.' };
      }
      if (!sidPattern.test(sid)) return { ready: false, reason: 'Could not identify the current Windows user for the secrets folder ACL.' };
      try {
        // Drop inherited entries and grant full control to the current user's SID only (folders and files below).
        await run(icaclsPath(env), [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], {});
      } catch {
        return { ready: false, reason: `Could not restrict ${dir} to the current user (icacls failed). Secrets stay locked.` };
      }
      try {
        const migrated = await lock(migrate);
        return { ready: true, migrated };
      } catch (error) {
        return { ready: false, reason: error.message };
      }
    })();
    return state;
  }

  const ready = async () => {
    const current = await init();
    if (!current.ready) throw new Error(`Secret storage is unavailable: ${current.reason}`);
  };

  return {
    name: 'dpapi',
    dir,
    file,
    init,
    async set(ref, value) {
      assertRef(ref);
      assertValue(value);
      await ready();
      const sealed = await protect(value).catch(() => { throw new Error('Could not store the secret.'); });
      await lock(async () => {
        const items = await readItems();
        items[ref] = sealed;
        await writeItems(items);
      });
      return { backend: 'dpapi' };
    },
    async get(ref) {
      assertRef(ref);
      await ready();
      const items = await lock(readItems);
      if (!Object.hasOwn(items, ref) || typeof items[ref] !== 'string') return null;
      return unprotect(items[ref]).catch(() => { throw new Error('Could not read the secret.'); });
    },
    async delete(ref) {
      assertRef(ref);
      await ready();
      await lock(async () => {
        const items = await readItems();
        if (Object.hasOwn(items, ref)) {
          delete items[ref];
          await writeItems(items);
        }
      });
    },
    async list() {
      const current = await init();
      if (!current.ready) return [];
      return Object.keys(await lock(readItems)).filter(ref => refPattern.test(ref));
    },
    async status() {
      const current = await init();
      return {
        backend: 'dpapi',
        fallbackInUse: false,
        unavailable: !current.ready,
        location: dir ?? undefined,
        message: current.ready ? undefined : current.reason,
      };
    },
  };
}
