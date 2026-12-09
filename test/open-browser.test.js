import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { browserCommand, openBrowser, wantsBrowser } from '../src/open-browser.js';

const url = 'http://127.0.0.1:4399/#ticket=AbC_-123';

test('browserCommand picks the platform opener and accepts only launch URLs', () => {
  assert.deepEqual(browserCommand(url, 'darwin'), { command: 'open', args: [url], verbatim: false });
  assert.deepEqual(browserCommand(url, 'win32'), { command: 'cmd.exe', args: ['/d', '/s', '/c', `start "" "${url}"`], verbatim: true });
  assert.equal(browserCommand(url, 'linux').command, 'xdg-open');
  assert.equal(browserCommand(url, 'aix'), null);
  for (const bad of ['http://example.com/#ticket=a', 'http://127.0.0.1:4310/#ticket=a&calc', 'http://127.0.0.1:4310/#ticket="x"', '', null]) {
    assert.equal(browserCommand(bad, 'win32'), null, String(bad));
  }
});

test('wantsBrowser is opt-in and MBA_NO_BROWSER wins', () => {
  assert.equal(wantsBrowser({}), false);
  assert.equal(wantsBrowser({ MBA_OPEN_BROWSER: '1' }), true);
  assert.equal(wantsBrowser({ MBA_OPEN_BROWSER: '1', MBA_NO_BROWSER: '1' }), false);
});

test('openBrowser spawns without a shell and survives a failing opener', () => {
  const calls = [];
  const fake = (command, args, options) => {
    calls.push({ command, args, options });
    return { on() {}, unref() {} };
  };
  assert.equal(openBrowser(url, { platform: 'darwin', run: fake, log() {} }), true);
  assert.equal(calls[0].command, 'open');
  assert.equal(calls[0].options.shell, false);
  const lines = [];
  assert.equal(openBrowser(url, { platform: 'darwin', run: () => { throw new Error('ENOENT'); }, log: l => lines.push(l) }), false);
  assert.equal(lines.length, 1);
});

test('launchers opt in to the browser and keep MBA_NO_BROWSER as the opt-out', async () => {
  const sh = await readFile(new URL('../start.sh', import.meta.url), 'utf8');
  const cmd = await readFile(new URL('../start.cmd', import.meta.url), 'utf8');
  for (const text of [sh, cmd]) {
    assert.match(text, /MBA_NO_BROWSER/);
    assert.match(text, /MBA_OPEN_BROWSER=1/);
    assert.doesNotMatch(text, /ticket/i);
  }
  assert.match(cmd, /\r\n/);
});
