import test from 'node:test';
import assert from 'node:assert/strict';
import { signInState } from '../src/prerequisites.js';

const fakeExec = result => async (command, args) => {
  if (result instanceof Error) throw result;
  return { stdout: result, stderr: '', args };
};

test('agy sign-in: `agy usage` quota table means signed in; a login prompt means signed out; else unknown', async () => {
  const bin = '/usr/local/bin/agy';
  let seen;
  const exec = async (command, args) => { seen = args; return { stdout: 'Gemini Models\tWeekly Limit Remaining\t29%\n', stderr: '' }; };
  assert.deepEqual(await signInState('agy', bin, { platform: 'darwin', exec }), { signedIn: true });
  assert.deepEqual(seen, ['usage'], 'only the free quota command runs');
  assert.deepEqual(await signInState('agy', bin, { platform: 'darwin', exec: fakeExec('Please sign in to Antigravity first.') }), { signedIn: false });
  assert.deepEqual(await signInState('agy', bin, { platform: 'darwin', exec: fakeExec('something else') }), { signedIn: 'unknown' });
  const failed = Object.assign(new Error('exit 1'), { stdout: '', stderr: 'Error: not signed in' });
  assert.deepEqual(await signInState('agy', bin, { platform: 'darwin', exec: fakeExec(failed) }), { signedIn: false });
  assert.deepEqual(await signInState('agy', null, { platform: 'darwin', exec: fakeExec('') }), { signedIn: 'unknown' });
});
