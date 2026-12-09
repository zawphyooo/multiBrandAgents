// Content-addressed store for implement-run patches and logs: <dataDir>/artifacts/<hash>.patch|.log, written
// temp-then-rename. A :memory: runner (no artifacts dir) keeps blobs in a map.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const blobKinds = ['patch', 'log'];
export const blobHashPattern = /^[a-f\d]{64}$/;

export function createBlobStore(dir) {
  const memory = new Map();
  const pathOf = (hash, kind) => join(dir, `${hash}.${kind}`);
  return {
    put(text, kind) {
      if (!blobKinds.includes(kind)) throw new Error('Unknown blob kind.');
      const value = String(text ?? '');
      const hash = createHash('sha256').update(value).digest('hex');
      const bytes = Buffer.byteLength(value);
      if (!dir) {
        memory.set(`${hash}.${kind}`, value);
        return { hash, bytes };
      }
      const final = pathOf(hash, kind);
      try {
        if (statSync(final).isFile()) return { hash, bytes };
      } catch {}
      const tmp = join(dir, `.tmp-${hash.slice(0, 12)}-${randomUUID()}`);
      try {
        writeFileSync(tmp, value, { mode: 0o600 });
        renameSync(tmp, final);
      } catch (error) {
        try { rmSync(tmp, { force: true }); } catch {}
        throw error;
      }
      return { hash, bytes };
    },
    get(hash, kind) {
      if (!blobHashPattern.test(String(hash)) || !blobKinds.includes(kind)) return null;
      if (!dir) return memory.get(`${hash}.${kind}`) ?? null;
      try {
        return readFileSync(pathOf(hash, kind), 'utf8');
      } catch {
        return null;
      }
    },
  };
}

/** Every blob reference ({ hash, kind }) held by an implement run; the blob route serves only these. */
export function runBlobRefs(run) {
  const refs = new Map();
  const add = (ref, kind) => { if (ref?.hash && blobHashPattern.test(ref.hash)) refs.set(ref.hash, kind); };
  const impl = run?.implement;
  if (!impl) return refs;
  for (const setup of [...(impl.setups ?? []), impl.prepare?.setup].filter(Boolean)) {
    for (const step of setup.steps ?? []) add(step.log, 'log');
  }
  for (const gate of impl.prepare?.baseline ? [impl.prepare.baseline] : []) {
    for (const r of gate.results ?? []) for (const a of r.attempts ?? []) add(a.log, 'log');
  }
  for (const round of impl.rounds ?? []) {
    for (const gate of round.gates ?? []) {
      for (const step of gate.setupSteps ?? []) add(step.log, 'log');
      for (const r of gate.results ?? []) for (const a of r.attempts ?? []) add(a.log, 'log');
    }
    for (const d of round.diffs ?? (round.diff ? [round.diff] : [])) {
      add(d.patch, 'patch');
      add(d.exportPatch, 'patch');
      add(d.incremental?.patch, 'patch');
    }
  }
  return refs;
}
