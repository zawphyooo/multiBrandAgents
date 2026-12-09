// Runner harness for implement-run tests: :memory: runner, temp implRoot, unjailed checks, fake adapter.
import { join } from 'node:path';
import { Runner } from '../../src/runner.js';
import { createBlobStore } from '../../src/blobs.js';
import { makeRepo, tempDir, write } from './git-fixture.mjs';

export const pathDirs = async () => (process.env.PATH ?? '').split(':');

export const settledReview = (label = 'R') =>
  `# Code Review — Round 1 (${label})\nVERDICT: SETTLED\nBLOCKING_FINDINGS: 0\nSUMMARY: Looks right.\n\n## Blocking Findings\nNone.\n`;
export const revisionReview = (label = 'R') =>
  `# Code Review — Round 1 (${label})\nVERDICT: NEEDS_REVISION\nBLOCKING_FINDINGS: 1\nSUMMARY: One bug.\n\n## Blocking Findings\n- [High] lib/a.js:1 wrong value; breaks callers; return 2.\n`;

export function planRunFixture(runner, { root, toolRestrictions = true, author = { provider: 'claude', label: 'Claude' } } = {}) {
  const id = '99999999-0000-4000-8000-000000000001';
  const plan = { version: 2, text: '# Plan\n\nChange lib/a.js to export 2.\n', hash: 'h'.repeat(64), source: 'claude' };
  runner.save({
    id, title: 'Export two', createdAt: new Date().toISOString(), state: 'completed', mode: 'consensus', prompt: 'Make a.js export 2',
    context: '', project: { root }, projects: [{ root }], steps: [], index: 0, calls: [], toolRestrictions,
    consensus: { stage: 'settled', outcome: 'settled', author, reviewers: [{ provider: 'api:fake', label: 'Fake API', slotId: 's1' }], plans: [plan], settledPlan: plan, rounds: [] },
  });
  return id;
}

/**
 * makeHarness({ files, adapter, settings }) → { runner, source, planId, implRoot, recipients, start(input), waitFor(id, states) }.
 * `recipients` is a mutable map provider → fingerprint object (for disclosure tests).
 */
export function makeHarness({ files, adapter, settings = {}, toolRestrictions = true, author, jail = false, cliVersion, landingProbe = async () => ({ go: true }), git, landingFault } = {}) {
  const source = makeRepo(files ?? {
    'lib/a.js': 'module.exports = 1;\n',
    'check.js': "process.exit(require('./lib/a.js') === 2 ? 0 : 1);\n",
    'base-ok.js': 'process.exit(0);\n',
  });
  const implRoot = tempDir('mba-implroot-');
  const calls = [];
  const fallback = async provider => ({ state: 'completed', text: settledReview(provider) });
  const recipients = new Map();
  const runner = new Runner(':memory:', async (provider, opts) => {
    calls.push({ provider, opts });
    return (adapter ?? fallback)(provider, opts);
  }, { name: id => ({ claude: 'Claude', 'api:fake': 'Fake API', manual: 'Manual' }[id] ?? id) });
  const implSettings = { enabled: true, root: implRoot, branchPrefix: 'mba/', checkNetwork: 'loopback', baseline: true, readAllow: [], canaries: [], limits: {}, ...settings };
  runner.configureImplement({
    implRoot: () => implRoot, settings: () => implSettings, blobs: createBlobStore(null), jail: { available: jail }, cliVersion, landingProbe, git, landingFault,
    pathDirs, recipient: id => recipients.get(id) ?? { provider: id, endpoint: 'https://api.example.com/v1/chat/completions' },
  });
  const planId = planRunFixture(runner, { root: source, toolRestrictions, author });
  async function waitFor(id, states, { timeout = 15000 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      const run = runner.get(id);
      if (states.includes(run.state) && runner.active?.id !== id) return run;
      if (Date.now() > end) throw new Error(`timeout waiting for ${states} (state ${run.state}, stage ${run.implement?.stage}, hold ${run.implement?.hold?.kind}, err ${run.implement?.errorMessage})`);
      await new Promise(r => setTimeout(r, 15));
    }
  }
  async function start(input = {}) {
    const draft = {
      planRunId: planId,
      folder: source,
      implementer: 'manual',
      reviewers: [{ provider: 'manual' }],
      policy: { checks: [{ name: 'check', command: 'node check.js', mode: 'unjailed', retries: 0 }] },
      baseline: false,
      ...input,
    };
    const pre = await runner.impl.preflight(planId, draft);
    const run = await runner.impl.start(planId, { ...draft, policyHash: pre.policyHash, disclosureHash: pre.disclosure.hash, ...(input.override ?? {}) });
    return { run, pre };
  }
  return { runner, source, planId, implRoot, recipients, calls, start, waitFor, settings: implSettings, write: (rel, content) => null };
}

export function workspace(run) {
  return run.implement.repo.work;
}

export { write, join };
