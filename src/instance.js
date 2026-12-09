// Records which loopback port this MBA instance listens on, so the CLI and MCP bridge (src/mba-client.mjs) find the
// right server instead of guessing a port. <dataDir>/server.json (mode 0600, same user) holds the origin, an instance
// id and a per-start secret nonce. The bridge proves it reached MBA, and not some other local service, by asking the
// unauthenticated GET /api/identity?challenge=<random> for an HMAC of its challenge keyed with that nonce; only then
// does it send the session cookie and CSRF token. The file is removed on a clean shutdown.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const instanceFileName = 'server.json';
export const challengePattern = /^[A-Za-z0-9_-]{16,128}$/;

/** Name of the browser session cookie: port-specific, because browsers send 127.0.0.1 cookies to every port. */
export const sessionCookieName = port => `command_center_${port}`;

export function identityProof(nonce, challenge) {
  return createHmac('sha256', String(nonce)).update('mba-identity:' + challenge).digest('base64url');
}

export function proofMatches(nonce, challenge, proof) {
  if (typeof proof !== 'string') return false;
  const expected = Buffer.from(identityProof(nonce, challenge));
  const given = Buffer.from(proof);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export const newChallenge = () => randomBytes(24).toString('base64url');

export async function writeInstanceFile(dataDir, { origin, port, instanceId, nonce }) {
  const record = { app: 'multi-brand-agents', origin, port, pid: process.pid, instanceId, nonce, startedAt: new Date().toISOString() };
  await writeFile(join(dataDir, instanceFileName), JSON.stringify(record), { mode: 0o600 });
  return record;
}

export async function readInstanceFile(dataDir) {
  try {
    const record = JSON.parse(await readFile(join(dataDir, instanceFileName), 'utf8'));
    if (!record || typeof record.nonce !== 'string' || !Number.isInteger(record.port)) return null;
    return record;
  } catch {
    return null;
  }
}

/** Removes the file only when it still describes this instance (a newer instance may have replaced it). */
export async function removeInstanceFile(dataDir, instanceId) {
  const record = await readInstanceFile(dataDir);
  if (record && record.instanceId !== instanceId) return;
  await rm(join(dataDir, instanceFileName), { force: true }).catch(() => {});
}
