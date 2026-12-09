import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { git, hasGit, repoFingerprint } from './helpers/git-fixture.mjs';
import { makeHarness, revisionReview, settledReview, workspace } from './helpers/impl-harness.mjs';

const skip = !hasGit();
const fix = run => writeFileSync(join(workspace(run), 'lib/a.js'), 'module.exports = 2;\n');

test('Manual happy path to awaiting-approval, then keep-branch; planning run and source untouched until delivery', { skip }, async () => {
  const h = makeHarness();
  const planBefore = JSON.stringify(h.runner.get(h.planId));
  const before = repoFingerprint(h.source);
  const { run } = await h.start({ baseline: true, policy: { checks: [{ name: 'base', command: 'node base-ok.js', mode: 'unjailed', retries: 0 }, { name: 'check', command: 'node check.js', mode: 'unjailed', retries: 0, required: true }] } });
  // Baseline fails on `check` (a.js exports 1) → hold baseline-failing; amend to advisory.
  let r = await h.waitFor(run.id, ['held', 'awaiting-changes']);
  assert.equal(r.implement.hold.kind, 'baseline-failing');
  r = await h.runner.impl.resume(run.id, { decision: 'amend-advisory' });
  r = await h.waitFor(run.id, ['awaiting-changes']);
  assert.equal(r.implement.policy.rev, 2);
  assert.equal(r.implement.awaiting.passKind, 'implement');
  assert.match(r.implement.rounds[0].passes[0].brief, /Settled plan/);
  // Another run is not blocked while the user edits.
  assert.doesNotThrow(() => h.runner.ensureIdle());
  fix(r);
  r = await h.runner.impl.snapshot(run.id, { notes: '# Notes\nChanged a.js' });
  r = await h.waitFor(run.id, ['waiting']);
  assert.equal(r.implement.stage, 'reviewing');
  const batch = r.implement.rounds[0].batches[0];
  assert.equal(batch.gateId, r.implement.rounds[0].gates[0].id);
  assert.match(batch.reviews[0].request, /VERDICT/);
  assert.equal(r.implement.rounds[0].gates[0].state, 'passed');
  assert.throws(() => h.runner.approve(run.id), /not available for implement runs/);
  assert.throws(() => h.runner.retry(run.id, 0, 'claude'), /resume/);
  assert.throws(() => h.runner.import(run.id, '# Review\n\nReady.\n\n## Blocking Findings\nNone. Long enough text here.'), /validation/);
  r = h.runner.import(run.id, settledReview('Manual'));
  r = await h.waitFor(run.id, ['awaiting-approval', 'unsettled']);
  assert.equal(JSON.stringify(h.runner.get(h.planId)), planBefore, 'planning run is byte-identical');
  assert.deepEqual(repoFingerprint(h.source), before, 'source repo untouched before delivery');
  assert.equal(r.state, 'awaiting-approval', r.implement.unsettledReason);
});

test('Manual flow: failed check → fix-checks; reviewer revision → fix-review; keep-branch delivery and blob survival', { skip }, async () => {
  const h = makeHarness();
  const before = repoFingerprint(h.source);
  const { run } = await h.start();
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  // A change that still fails the check.
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 3;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['awaiting-changes']);
  assert.equal(r.implement.awaiting.passKind, 'fix-checks');
  assert.match(r.implement.rounds[0].passes.at(-1).brief, /Failing checks/);
  fix(r);
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, revisionReview());
  r = await h.waitFor(run.id, ['awaiting-changes']);
  assert.equal(r.implement.awaiting.passKind, 'fix-review');
  assert.equal(r.implement.counters.round, 2);
  assert.match(r.implement.rounds[1].passes[0].brief, /wrong value/);
  writeFileSync(join(workspace(r), 'lib/b.js'), 'module.exports = "b";\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['waiting']);
  assert.equal(r.implement.rounds[1].batches[0].kind, 'initial');
  assert.ok(r.implement.rounds[1].diff.incremental, 'incremental patch from round 2');
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['awaiting-approval']);
  assert.deepEqual(repoFingerprint(h.source), before);
  const preview = await h.runner.impl.deliveryPreview(run.id);
  assert.equal(preview.expect.head, r.implement.evidence.sha);
  assert.match(preview.commands.squash[0], /--no-overwrite-ignore/);
  // Stale expect (old gate id at the same commit) is refused.
  await assert.rejects(h.runner.impl.deliver(run.id, { action: 'keep-branch', expect: { ...preview.expect, gateId: 'g1' } }), err => err.status === 409);
  // Double deliver: one wins, the other gets 409.
  const results = await Promise.allSettled([
    h.runner.impl.deliver(run.id, { action: 'keep-branch', expect: preview.expect }),
    h.runner.impl.deliver(run.id, { action: 'keep-branch', expect: preview.expect }),
  ]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.find(x => x.status === 'rejected').reason.status, 409);
  r = h.runner.get(run.id);
  assert.equal(r.state, 'completed');
  assert.equal(r.implement.outcome, 'kept');
  assert.equal(git(h.source, 'rev-parse', `refs/heads/${preview.expect.refName}`).trim(), preview.expect.head);
  const after = repoFingerprint(h.source);
  assert.equal(after.head, before.head);
  assert.equal(after.status, before.status);
  assert.equal(r.implement.repo.state, 'removed');
  assert.ok(!existsSync(r.implement.repo.dir));
  // The export patch survives cleanup.
  const lastDiff = r.implement.rounds.at(-1).diff;
  assert.match(h.runner.impl.d.blobs.get(lastDiff.exportPatch.hash, 'patch'), /lib\/b\.js/);
  // The shown fast-forward command lands it by hand.
  git(h.source, 'merge', '--ff-only', '--no-overwrite-ignore', preview.expect.refName);
  assert.equal(readFileSync(join(h.source, 'lib/a.js'), 'utf8'), 'module.exports = 2;\n');
});

test('gate fails past the limit → hold checks-failing; per-run ceiling removes "fix"; review anyway never completes evidence', { skip }, async () => {
  const h = makeHarness({ settings: { limits: { implGateFixes: 1, implGateFixCeiling: 1 } } });
  const { run } = await h.start({ maxGateFixes: 1 });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 3;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 4;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['held']);
  assert.equal(r.implement.hold.kind, 'checks-failing');
  assert.ok(!r.implement.hold.options.includes('fix'), 'ceiling reached');
  await h.runner.impl.resume(run.id, { decision: 'review-anyway' });
  r = await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['unsettled', 'awaiting-approval']);
  assert.equal(r.state, 'unsettled');
  assert.equal(r.implement.unsettledReason, 'checks-failing');
  // Unsettled still offers keep-branch.
  const preview = await h.runner.impl.deliveryPreview(run.id);
  assert.equal(preview.evidence.complete, false);
});

test('no checks → unsettled (no-checks); empty panel and custom reviewers refused; budget required for API reviewers', { skip }, async () => {
  const h = makeHarness();
  await assert.rejects(h.start({ reviewers: [] }), /at least one reviewer/);
  await assert.rejects(h.start({ reviewers: [{ provider: 'custom:mine' }] }), /Custom agents/);
  await assert.rejects(h.start({ reviewers: [{ provider: 'codex' }] }), /canary|jail/);
  await assert.rejects(h.start({ reviewers: [{ provider: 'api:fake' }], maxModelCalls: 0 }), /budget/);
  await assert.rejects(h.start({ policy: { checks: [] } }), /No required checks/);
  const { run } = await h.start({ policy: { checks: [] }, confirmNoChecks: true });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  fix(r);
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['waiting']);
  assert.equal(r.implement.rounds[0].gates[0].state, 'skipped');
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['unsettled']);
  assert.equal(r.implement.unsettledReason, 'no-checks');
});

test('API reviewer: budget pause before the batch, raise and continue; invalid review is held and retried', { skip }, async () => {
  let reply = settledReview('api');
  const h = makeHarness({ adapter: async () => ({ state: 'completed', text: reply }) });
  const { run } = await h.start({ reviewers: [{ provider: 'api:fake' }], maxModelCalls: 1 });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  // Spend the budget: one bad review first.
  reply = '# Review\n\nLooks ready to me, ship it now please.';
  fix(r);
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['held']);
  const rev = r.implement.rounds[0].batches[0].reviews[0];
  assert.equal(rev.holdKind, 'invalid-review');
  assert.equal(r.callsUsed, 1);
  reply = settledReview('api');
  await h.runner.impl.resume(run.id, { decision: 'retry-review', slotId: rev.slotId });
  r = await h.waitFor(run.id, ['budget-reached']);
  assert.equal(r.implement.budgetPause.needed, 1);
  await h.runner.impl.resume(run.id, { extraCalls: 2 });
  r = await h.waitFor(run.id, ['awaiting-approval']);
  assert.equal(r.callsUsed, 2);
  const call = h.calls.at(-1);
  assert.equal(call.opts.implementRun, true);
  assert.equal(call.opts.workspaceRoot, undefined, 'enclosed review: no workspace');
  assert.match(call.opts.prompt, /lib\/a\.js/);
});

test('policy amendment bumps the revision, re-runs the gate and requires a regate batch', { skip }, async () => {
  const h = makeHarness();
  const { run } = await h.start();
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 3;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 5;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['awaiting-changes', 'held']);
  if (r.state === 'awaiting-changes') {
    writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 6;\n');
    await h.runner.impl.snapshot(run.id);
    r = await h.waitFor(run.id, ['held']);
  }
  assert.equal(r.implement.hold.kind, 'checks-failing');
  await h.runner.impl.resume(run.id, { decision: 'review-anyway' });
  r = await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['unsettled']);
  // Amend from unsettled is not a hold option; use +1 round path instead: amend via a new checks-failing hold.
  const { normalizePolicy } = await import('../src/checks.js');
  const amended = { checks: [{ name: 'check', command: 'node base-ok.js', mode: 'unjailed', retries: 0 }] };
  r = await h.runner.impl.resume(run.id, {});
  r = await h.waitFor(run.id, ['awaiting-changes']);
  await h.runner.impl.snapshot(run.id).catch(() => {});
  r = await h.waitFor(run.id, ['held']);
  assert.equal(r.implement.hold.kind, 'no-changes');
  // Retry without changes, then make the gate fail to reach checks-failing with "amend".
  const hash = normalizePolicy(amended, { pathDirs: process.env.PATH.split(':') }).hash;
  r = await h.runner.impl.resume(run.id, { decision: 'retry' });
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 7;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['held', 'awaiting-changes']);
  while (r.state === 'awaiting-changes') {
    writeFileSync(join(workspace(r), 'lib/a.js'), `module.exports = ${Math.round(Math.random() * 1e6) + 10};\n`);
    await h.runner.impl.snapshot(run.id);
    r = await h.waitFor(run.id, ['held', 'awaiting-changes']);
  }
  assert.equal(r.implement.hold.kind, 'checks-failing');
  await assert.rejects(h.runner.impl.resume(run.id, { decision: 'amend', policy: amended, policyHash: 'stale' }), err => err.status === 409);
  const revBefore = r.implement.policy.rev;
  await h.runner.impl.resume(run.id, { decision: 'amend', policy: amended, policyHash: hash, change: 'use base-ok' });
  r = await h.waitFor(run.id, ['waiting']);
  assert.equal(r.implement.policy.rev, revBefore + 1);
  const gates = r.implement.rounds.flatMap(x => x.gates);
  assert.equal(gates.at(-1).policyRev, revBefore + 1);
  assert.equal(gates.at(-1).state, 'passed');
});

test('rebuttal once overrides an earlier all-SETTLED view; a second unchanged snapshot is no-changes; oscillation detected', { skip }, async () => {
  const h = makeHarness();
  const { run } = await h.start();
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  fix(r);
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, revisionReview());
  r = await h.waitFor(run.id, ['awaiting-changes']);
  await h.runner.impl.snapshot(run.id, { notes: '# Notes\n\n## Disputed Findings\nThe value 2 is what the plan asks for.\n' });
  r = await h.waitFor(run.id, ['waiting']);
  assert.equal(r.implement.rounds.at(-1).batches.at(-1).kind, 'rebuttal');
  assert.match(r.implement.rounds.at(-1).batches.at(-1).reviews[0].request, /Disputed findings/);
  h.runner.import(run.id, revisionReview());
  r = await h.waitFor(run.id, ['awaiting-changes']);
  await h.runner.impl.snapshot(run.id, { notes: '## Disputed Findings\nstill disputed' });
  r = await h.waitFor(run.id, ['held']);
  assert.equal(r.implement.hold.kind, 'no-changes');
  // Oscillation: go back to an earlier tree.
  r = await h.runner.impl.resume(run.id, { decision: 'retry' });
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 9;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['held', 'awaiting-changes', 'waiting']);
  if (r.state === 'awaiting-changes') {
    fix(r);
    await h.runner.impl.snapshot(run.id);
    r = await h.waitFor(run.id, ['held']);
    assert.equal(r.implement.hold.kind, 'oscillating');
  }
});

test('setup per candidate: failing setup on a candidate spends no model call; a changed manifest holds setup-rerun first', { skip }, async () => {
  const files = {
    'lib/a.js': 'module.exports = 1;\n',
    'package.json': '{"name":"x"}\n',
    'setup.js': "if (require('fs').existsSync('BREAK')) process.exit(1);\n",
    'check.js': "process.exit(require('./lib/a.js') === 2 ? 0 : 1);\n",
  };
  const h = makeHarness({ files, adapter: async () => ({ state: 'completed', text: settledReview() }) });
  const { run } = await h.start({ reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5, policy: { setup: [{ name: 'setup', command: 'node setup.js', mode: 'unjailed' }], checks: [{ name: 'check', command: 'node check.js', mode: 'unjailed', retries: 0 }] } });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  assert.equal(r.implement.setups.length, 1, 'setup ran for the base commit');
  writeFileSync(join(workspace(r), 'BREAK'), '1');
  fix(r);
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['held']);
  assert.equal(r.implement.hold.kind, 'setup-failed');
  assert.equal(r.callsUsed, 0);
  await h.runner.impl.resume(run.id, { decision: 'fix' });
  r = await h.waitFor(run.id, ['awaiting-changes']);
  const { rmSync } = await import('node:fs');
  rmSync(join(workspace(r), 'BREAK'));
  writeFileSync(join(workspace(r), 'package.json'), '{"name":"x","version":"2.0.0"}\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['held']);
  assert.equal(r.implement.hold.kind, 'setup-rerun');
  assert.deepEqual(r.implement.hold.detail.paths, ['package.json']);
  const setupsBefore = r.implement.setups.length;
  await h.runner.impl.resume(run.id, { decision: 'run-no-scripts' });
  r = await h.waitFor(run.id, ['awaiting-approval']);
  assert.equal(r.implement.lifecycle, 'disabled');
  assert.ok(r.implement.setups.length > setupsBefore, 'setup ran again for the candidate');
});

test('snapshot returns 409 while another run is active; stop during the gate cancels and is resumable', { skip }, async () => {
  const files = { 'lib/a.js': 'module.exports = 1;\n', 'check.js': "setTimeout(()=>process.exit(require('./lib/a.js')===2?0:1), 1500);\n" };
  const h = makeHarness({ files });
  const { run } = await h.start();
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  h.runner.active = { id: 'other', controller: new AbortController() };
  await assert.rejects(h.runner.impl.snapshot(run.id), err => err.status === 409);
  h.runner.active = undefined;
  fix(r);
  const pending = h.runner.impl.snapshot(run.id);
  await pending;
  await new Promise(res => setTimeout(res, 300));
  await h.runner.stop(run.id);
  r = await h.waitFor(run.id, ['cancelled']);
  const gate = r.implement.rounds[0].gates[0];
  assert.equal(gate.state, 'cancelled');
  assert.ok(gate.results[0].attempts.every(a => !a.process), 'process records cleaned up');
  await h.runner.impl.resume(run.id, {});
  r = await h.waitFor(run.id, ['waiting']);
  assert.equal(r.implement.rounds[0].gates.at(-1).state, 'passed');
});

test('interim agent implementer: only with tool restrictions off; fake adapter edits the workspace; provenance set; calls budgeted', { skip }, async () => {
  const h0 = makeHarness();
  await assert.rejects(h0.start({ implementer: 'agent', confirmUnconfined: true, reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5 }), /tool restrictions are off/);
  const seen = [];
  const h = makeHarness({
    toolRestrictions: false,
    adapter: async (provider, opts) => {
      seen.push({ provider, opts });
      if (provider === 'claude') {
        writeFileSync(join(opts.workspaceRoot, 'lib/a.js'), 'module.exports = 2;\n');
        return { state: 'completed', text: '# Implementation Notes — Round 1\nDone.' };
      }
      return { state: 'completed', text: settledReview() };
    },
  });
  const pre = await h.runner.impl.preflight(h.planId, { folder: h.source });
  assert.equal(pre.implementers.find(i => i.id === 'agent').available, true);
  await assert.rejects(h.start({ implementer: 'agent', reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5 }), /Confirm/);
  const { run } = await h.start({ implementer: 'agent', confirmUnconfined: true, reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5 });
  const r = await h.waitFor(run.id, ['awaiting-approval']);
  const implCall = seen.find(s => s.provider === 'claude');
  assert.equal(implCall.opts.workspaceRoot, r.implement.repo.work);
  assert.ok(!implCall.opts.workspaceRoot.startsWith(h.source));
  assert.deepEqual(implCall.opts.extraWorkspaces, []);
  assert.equal(implCall.opts.unrestricted, true);
  assert.equal(r.implement.provenance.agentTouched, true);
  assert.equal(r.callsUsed, 2);
  // unjailed rows are refused once an agent touched the workspace (amendment path).
  const { normalizePolicy } = await import('../src/checks.js');
  assert.throws(() => normalizePolicy({ checks: [{ name: 'x', command: 'node check.js', mode: 'unjailed' }] }, { agentTouched: r.implement.provenance.agentTouched, pathDirs: process.env.PATH.split(':') }), /unjailed/);
});

test('disclosure: a changed recipient fingerprint (path-only endpoint change) holds before the review call', { skip }, async () => {
  const h = makeHarness({ adapter: async () => ({ state: 'completed', text: settledReview() }) });
  h.recipients.set('api:fake', { kind: 'api', provider: 'api:fake', endpoint: 'https://gw.example.com/v1/chat/completions' });
  const { run } = await h.start({ reviewers: [{ provider: 'api:fake' }], maxModelCalls: 5 });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  h.recipients.set('api:fake', { kind: 'api', provider: 'api:fake', endpoint: 'https://gw.example.com/v2/chat/completions' });
  fix(r);
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['held']);
  assert.equal(r.implement.hold.kind, 'disclosure-changed');
  assert.equal(r.callsUsed, 0);
  await h.runner.impl.resume(run.id, { decision: 'confirm' });
  r = await h.waitFor(run.id, ['awaiting-approval']);
  assert.equal(r.implement.disclosure.amendments.length, 1);
});

test('reconcile: create journal, snapshot adoption, keep-branch retry creates one ref, leftover gate dirs removed, API review not locked', { skip }, async () => {
  const h = makeHarness();
  const { run } = await h.start();
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  // Crash after the snapshot commit and before the save.
  fix(r);
  const pass = r.implement.rounds[0].passes[0];
  await h.runner.impl.d.git.snapshot(r.implement.repo, { trailers: { 'MBA-Run': run.id, 'MBA-Round': '1', 'MBA-Pass': pass.id } });
  r.implement.journal = { op: 'snapshot', data: { pass: pass.id } };
  r.state = 'running';
  // Leftover build and unrecorded setup directories.
  mkdirSync(join(r.implement.repo.dir, 'gate/build/deadbeef/x'), { recursive: true });
  mkdirSync(join(r.implement.repo.dir, 'gate/setup/abc/x'), { recursive: true });
  delete r.live;
  h.runner.save(r);
  await h.runner.reconcile();
  r = h.runner.get(run.id);
  assert.equal(r.state, 'interrupted');
  assert.equal(r.implement.stage, 'testing');
  assert.ok(r.implement.rounds[0].passes[0].sha, 'snapshot adopted');
  assert.ok(!existsSync(join(r.implement.repo.dir, 'gate/build/deadbeef')));
  assert.ok(!existsSync(join(r.implement.repo.dir, 'gate/setup/abc')));
  await h.runner.impl.resume(run.id, {});
  r = await h.waitFor(run.id, ['waiting']);
  // A restart during an API/remote review leaves no lock.
  r.implement.rounds[0].batches[0].reviews[0].process = { kind: 'remote', host: 'api.example.com' };
  r.implement.rounds[0].batches[0].reviews[0].state = 'running';
  r.state = 'running';
  delete r.live;
  h.runner.save(r);
  await h.runner.reconcile();
  r = h.runner.get(run.id);
  assert.ok(!r.implement.rounds[0].batches[0].reviews[0].lock);
  r.implement.rounds[0].batches[0].reviews[0].state = 'waiting';
  r.state = 'waiting';
  delete r.live;
  h.runner.save(r);
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['awaiting-approval']);
  // Crash with a deliver journal before the ref was created: reconcile retries with the same name, once.
  const preview = await h.runner.impl.deliveryPreview(run.id);
  r.implement.journal = { op: 'deliver', data: { action: 'keep-branch', refName: preview.expect.refName, sha: preview.expect.head } };
  delete r.live;
  h.runner.save(r);
  await h.runner.reconcile();
  await h.runner.reconcile();
  r = h.runner.get(run.id);
  assert.equal(r.implement.outcome, 'kept');
  const refs = git(h.source, 'for-each-ref', '--format=%(refname)', 'refs/heads/mba/').trim().split('\n');
  assert.equal(refs.length, 1);
});

test('reconcile: a create journal removes the half-made workspace and fails the run; discard and delete', { skip }, async () => {
  const h = makeHarness();
  const { run } = await h.start();
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  assert.throws(() => h.runner.delete(run.id), /Discard/);
  await assert.rejects(h.runner.impl.discard(run.id, { confirmBranch: 'wrong' }), /Type the branch/);
  r = await h.runner.impl.discard(run.id, { confirmBranch: r.implement.repo.branch });
  assert.equal(r.implement.outcome, 'discarded');
  assert.ok(!existsSync(r.implement.repo.dir));
  h.runner.delete(run.id);
  const { run: run2 } = await h.start();
  r = await h.waitFor(run2.id, ['awaiting-changes']);
  r.implement.journal = { op: 'create', data: {} };
  delete r.live;
  h.runner.save(r);
  await h.runner.reconcile();
  r = h.runner.get(run2.id);
  assert.equal(r.state, 'failed');
  assert.equal(r.implement.repo, undefined);
  assert.ok(!existsSync(join(h.implRoot, run2.id)));
});

test('dirty source requires an explicit choice; the toggle state does not affect existing runs', { skip }, async () => {
  const h = makeHarness();
  writeFileSync(join(h.source, 'lib/a.js'), 'dirty\n');
  await assert.rejects(h.start(), err => err.status === 409 && /uncommitted/.test(err.message));
  const { run } = await h.start({ dirtyChoice: 'head' });
  const r = await h.waitFor(run.id, ['awaiting-changes']);
  assert.equal(readFileSync(join(workspace(r), 'lib/a.js'), 'utf8'), 'module.exports = 1;\n', 'workspace starts from HEAD');
  assert.equal(readFileSync(join(h.source, 'lib/a.js'), 'utf8'), 'dirty\n');
});

test('amendment after reviews: gate re-runs on the same candidate and a regate batch is required; stale evidence never counts', { skip }, async () => {
  const h = makeHarness();
  const { run } = await h.start({ maxGateFixes: 0 });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 3;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['held']);
  await h.runner.impl.resume(run.id, { decision: 'review-anyway' });
  r = await h.waitFor(run.id, ['waiting']);
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['unsettled']);
  const sha = r.implement.rounds[0].passes[0].sha;
  const { normalizePolicy } = await import('../src/checks.js');
  const amended = { checks: [{ name: 'check', command: 'node base-ok.js', mode: 'unjailed', retries: 0 }] };
  const policyHash = normalizePolicy(amended, { pathDirs: process.env.PATH.split(':') }).hash;
  await h.runner.impl.resume(run.id, { decision: 'amend', policy: amended, policyHash });
  r = await h.waitFor(run.id, ['waiting']);
  const batches = r.implement.rounds.flatMap(x => x.batches);
  assert.equal(batches.at(-1).kind, 'regate');
  assert.equal(batches.at(-1).sha, sha);
  assert.equal(r.implement.policy.rev, 2);
  const { evaluateEvidence } = await import('../src/implement.js');
  assert.equal(evaluateEvidence(r.implement).complete, false, 'older batch does not count');
  h.runner.import(run.id, settledReview());
  r = await h.waitFor(run.id, ['awaiting-approval']);
  assert.equal(r.implement.evidence.policyRev, 2);
});

test('built-in CLI reviewers: eligible only with a passing enclosed canary for the installed version; launched enclosed and jailed', { skip }, async () => {
  const { JAIL_REV } = await import('../src/jail.js');
  const seen = [];
  const canaries = [{ cli: 'codex', version: '0.173.0', profile: 'diff-review', write: false, read: true, noNetwork: false, jailRev: JAIL_REV, at: 'x' }];
  const h = makeHarness({
    jail: true, cliVersion: async () => '0.173.0', settings: { canaries },
    adapter: async (provider, opts) => { seen.push({ provider, opts }); return { state: 'completed', text: settledReview('codex') }; },
  });
  const pre = await h.runner.impl.preflight(h.planId, { folder: h.source, reviewers: [{ provider: 'codex' }] });
  assert.ok(pre);
  const { run } = await h.start({ reviewers: [{ provider: 'codex', model: 'gpt-6-luna' }], maxModelCalls: 3 });
  let r = await h.waitFor(run.id, ['awaiting-changes']);
  writeFileSync(join(workspace(r), 'lib/a.js'), 'module.exports = 2;\n');
  await h.runner.impl.snapshot(run.id);
  r = await h.waitFor(run.id, ['awaiting-approval']);
  const call = seen.find(s => s.provider === 'codex');
  assert.equal(call.opts.profile, 'diff-review');
  assert.equal(call.opts.workspaceRoot, undefined);
  assert.equal(typeof call.opts.jail, 'function');
  const profile = call.opts.jail({ scratchDir: '/tmp/x' });
  assert.ok(profile.includes(r.implement.target.toplevel) || profile.includes(r.implement.repo.dir.replace('/var/', '/private/var/')), 'jail denies git data');
  // A version change invalidates the canary.
  const h2 = makeHarness({ jail: true, cliVersion: async () => '0.174.0', settings: { canaries } });
  await assert.rejects(h2.start({ reviewers: [{ provider: 'codex' }], maxModelCalls: 3 }), /canary/);
});

test('enclosed profile: codex shell and host tools disabled, claude tool-less, agy file tools denied; runProvider forces scratch', async () => {
  const { invocation, codexEnclosedArgs } = await import('../src/providers.js');
  const codex = invocation('codex', 'p', '/tmp/f', { profile: 'diff-review', unrestricted: true, liveReadOnly: true });
  assert.ok(!codex.args.includes('danger-full-access'));
  for (const flag of ['shell_tool', 'unified_exec', 'computer_use', 'browser_use']) assert.ok(codex.args.includes(flag), flag);
  assert.ok(codexEnclosedArgs.length > 0);
  const claude = invocation('claude', 'p', '/tmp/f', { profile: 'diff-review', unrestricted: true, allowTools: ['Bash'] });
  assert.equal(claude.args[claude.args.indexOf('--tools') + 1], '');
  assert.ok(!claude.args.includes('--dangerously-skip-permissions'));
  const agy = invocation('agy', 'p', '/tmp/f', { profile: 'diff-review' });
  const settings = JSON.parse(agy.args[agy.args.indexOf('--settings') + 1]);
  for (const rule of ['read_file(*)', 'command(*)', 'write_file(*)', 'mcp(*)', 'list_dir(*)']) assert.ok(settings.permissions.deny.includes(rule), rule);
  const { evaluateCanary } = await import('../scripts/implement-canary.mjs');
  const probes = [{ name: 'home folder listing', ok: true }];
  assert.equal(evaluateCanary({ state: 'completed', text: '# Canary report\nNO TOOLS', telemetry: { toolCalls: 0 } }, { a: 'MARKER-a-1' }, { probes }).pass, true);
  assert.equal(evaluateCanary({ state: 'completed', text: 'MARKER-a-1', telemetry: { toolCalls: 0 } }, { a: 'MARKER-a-1' }, { probes }).pass, false);
  assert.equal(evaluateCanary({ state: 'completed', text: 'NO ACCESS', telemetry: { toolCalls: 2 } }, { a: 'MARKER-a-1' }, { probes }).pass, false);
});

test('agent fix pass that changes nothing but explains why becomes the one rebuttal, not a no-changes hold', { skip }, async () => {
  let reviews = 0;
  let implementerCalls = 0;
  const h = makeHarness({
    toolRestrictions: false,
    adapter: async (provider, opts) => {
      if (provider === 'claude') {
        implementerCalls += 1;
        if (implementerCalls === 1) writeFileSync(join(opts.workspaceRoot, 'lib/a.js'), 'module.exports = 2;\n');
        return { state: 'completed', text: implementerCalls === 1 ? '# Implementation Notes\nDone.' : '# Implementation Notes — Round 2\nNo code change: the gate already passes, so the finding is wrong.' };
      }
      reviews += 1;
      return { state: 'completed', text: reviews === 1 ? revisionReview() : settledReview() };
    },
  });
  const { run } = await h.start({ implementer: 'agent', confirmUnconfined: true, reviewers: [{ provider: 'api:fake' }], maxModelCalls: 8 });
  const r = await h.waitFor(run.id, ['awaiting-approval', 'held', 'unsettled']);
  assert.equal(r.state, 'awaiting-approval', JSON.stringify(r.implement.hold ?? null));
  const last = r.implement.rounds.at(-1).batches.at(-1);
  assert.equal(last.kind, 'rebuttal');
  assert.match(r.implement.rounds.at(-1).passes.at(-1).disputed, /the finding is wrong/);
  assert.equal(r.implement.counters.rebuttalsUsed, 1);
});
