import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkWorkspace, listLocal, readLocal } from '../src/local-files.js';
import { Runner } from '../src/runner.js';

const doc = name => '# ' + name + '\n\nA complete, reviewable document for the workflow.';
const config = providers => ({ prompt: 'Plan the notes tool.', steps: providers.map(provider => ({ provider })) });
async function waitFor(runner, id, state) {
  for (let n = 0; n < 100; n++) {
    const run = runner.get(id);
    if (run.state === state) return run;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Expected ' + state + ', got ' + runner.get(id).state);
}

test('retrying an upstream step creates a separate branch with fresh reviewed inputs', async t => {
  let count = 0;
  const calls = [];
  const runner = new Runner(':memory:', async (provider, options) => {
    calls.push(options.prompt);
    return { state: 'completed', text: doc(provider + ++count) };
  });
  t.after(() => runner.close());
  const first = runner.start(config(['claude', 'codex', 'agy']));
  const original = await waitFor(runner, first.id, 'completed');
  const retry = runner.retry(first.id, 0, 'claude');
  const next = await waitFor(runner, retry.id, 'completed');
  assert.equal(next.retryOf, original.id);
  assert.notEqual(next.steps[0].artifact.hash, original.steps[0].artifact.hash);
  assert.deepEqual(next.steps[2].inputHashes, next.steps.slice(0, 2).map(step => step.artifact.hash));
  assert.ok(calls[5].includes(next.steps[0].artifact.text));
  assert.ok(!calls[5].includes(original.steps[1].artifact.text));
  assert.deepEqual(runner.get(first.id), original);
});

test('failed reviewer halts the workflow and a manual import continues it', async t => {
  const called = [];
  const runner = new Runner(':memory:', async provider => {
    called.push(provider);
    return provider === 'codex' ? { state: 'failed', message: 'Auth required.' } :
      { state: 'completed', text: doc(provider) };
  });
  t.after(() => runner.close());
  const run = runner.start(config(['claude', 'codex', 'agy']));
  await waitFor(runner, run.id, 'failed');
  assert.deepEqual(called, ['claude', 'codex']);
  runner.import(run.id, doc('Manual review'));
  const finished = await waitFor(runner, run.id, 'completed');
  assert.deepEqual(called, ['claude', 'codex', 'agy']);
  assert.equal(finished.steps[1].artifact.source, 'manual');
});

test('stop remains active until the adapter confirms cancellation', async t => {
  const runner = new Runner(':memory:', (_, { signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => setTimeout(() => resolve({ state: 'cancelled' }), 25), { once: true });
  }));
  t.after(() => runner.close());
  const run = runner.start(config(['claude', 'manual', 'manual']));
  await runner.stop(run.id);
  assert.equal(runner.get(run.id).state, 'running');
  assert.throws(() => runner.start(config(['manual', 'manual', 'manual'])), /active workflow/);
  await waitFor(runner, run.id, 'cancelled');
});

test('a failed historical step cannot start while another run is waiting', async t => {
  const runner = new Runner(':memory:', async () => ({ state: 'failed' }));
  t.after(() => runner.close());
  const failed = runner.start(config(['claude', 'manual', 'manual']));
  await waitFor(runner, failed.id, 'failed');
  const waiting = runner.start(config(['manual', 'manual', 'manual']));
  assert.equal(waiting.state, 'waiting');
  assert.throws(() => runner.import(failed.id, doc('Old plan')), /active workflow/);
});

test('Review only sends the immutable source to one reviewer and preserves it on retry', async t => {
  const calls = [];
  const runner = new Runner(':memory:', async (provider, options) => {
    calls.push({ provider, prompt: options.prompt, model: options.model });
    return { state: 'completed', text: doc('Independent review') };
  });
  t.after(() => runner.close());
  const source = '# Existing plan\n\nKeep the original whitespace.  \n';
  const run = runner.start({ mode: 'review', source, sourceName: 'plan.md', prompt: 'Check migration risks.',
    steps: [{ provider: 'claude', model: 'claude-opus-5-5' }] });
  const first = await waitFor(runner, run.id, 'completed');
  assert.equal(first.steps.length, 1);
  assert.equal(first.steps[0].role, 'Review');
  assert.equal(first.source.text, source);
  assert.deepEqual(first.steps[0].inputHashes, [first.source.hash]);
  assert.match(calls[0].prompt, /independently review/i);
  assert.ok(calls[0].prompt.includes(source));
  assert.equal(calls[0].model, 'claude-opus-5-5');

  const branch = runner.retry(run.id, 0, 'agy');
  const second = await waitFor(runner, branch.id, 'completed');
  assert.deepEqual(second.source, first.source);
  assert.deepEqual(second.steps[0].inputHashes, [first.source.hash]);
  assert.deepEqual(calls.map(call => call.provider), ['claude', 'agy']);
  assert.equal(second.steps.length, 1);
});

test('Review only requires a source and can accept a manually authored review', async t => {
  const runner = new Runner(':memory:', async () => assert.fail('Manual must not start a provider.'));
  t.after(() => runner.close());
  const config = { mode: 'review', steps: [{ provider: 'manual' }] };
  assert.throws(() => runner.start(config), /Markdown/);
  const run = runner.start({ ...config, source: '# Existing plan' });
  assert.equal(run.state, 'waiting');
  const finished = runner.import(run.id, doc('Manual review'));
  assert.equal(finished.state, 'completed');
  assert.equal(finished.steps[0].artifact.source, 'manual');
});

test('linked Review and Revise use local paths, carry references, and reject changed inputs', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'agent-local-test-'));
  const root = await realpath(temp);
  const prompts = [];
  const runner = new Runner(':memory:', async (_, options) => {
    prompts.push(options.prompt);
    return { state: 'completed', text: doc('Result ' + prompts.length) };
  });
  t.after(async () => { runner.close(); await rm(temp, { recursive: true, force: true }); });
  await writeFile(join(root, 'plan.md'), '# Original plan\r\n\r\nRead it in place.\r\n');
  await writeFile(join(root, 'requirements.md'), '# Local requirements\n\nUse an offline index.\n');
  await writeFile(join(root, '.private.md'), 'Should not be listed');
  await symlink(join(root, 'plan.md'), join(root, 'link.md'), 'file');
  assert.deepEqual((await listLocal(root)).files, ['plan.md', 'requirements.md']);
  await assert.rejects(readLocal(root, '../plan.md'));
  await assert.rejects(readLocal(root, 'link.md'), /Symbolic links/);

  const project = await linkWorkspace({ root, files: ['requirements.md'] });
  const localSource = await readLocal(root, 'plan.md');
  const run = runner.start({ mode: 'review-revise', steps: [{ provider: 'codex' }, { provider: 'claude' }] },
    { project, localSource });
  const completed = await waitFor(runner, run.id, 'completed');
  assert.deepEqual(completed.steps.map(step => step.role), ['Review', 'Revise']);
  assert.equal(completed.source.file, 'plan.md');
  assert.equal(completed.source.text, undefined);
  for (const prompt of prompts) {
    assert.ok(prompt.includes(localSource.text));
    assert.match(prompt, /Use an offline index/);
  }
  assert.ok(prompts[1].includes(completed.steps[0].artifact.text));
  assert.deepEqual(completed.steps[1].inputHashes,
    [localSource.hash, completed.steps[0].artifact.hash, project.refs[0].hash]);

  await writeFile(join(root, 'plan.md'), '# Plan was edited');
  const retry = runner.retry(run.id, 1, 'claude');
  const failed = await waitFor(runner, retry.id, 'failed');
  assert.match(failed.steps[1].message, /linked source changed/i);
  assert.equal(prompts.length, 2);
});
