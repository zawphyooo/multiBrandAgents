import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { baseEnv, groupSignal, isMarkdown, maxFrame, processIdentity, resolveExecutable } from './providers.js';

const baseTotalOutput = 8 * 1024 * 1024;
const totalOutputLimit = () => Math.max(baseTotalOutput, maxFrame * 2);
const previewLimit = 128 * 1024;

/**
 * Expand the args template. Placeholders {model} and {effort} must each be a whole array element.
 * When a placeholder's value is empty, that element AND the element immediately before it
 * (normally the flag, e.g. "--model") are dropped; if it is the first element only it is dropped.
 */
export function expandArgs(template, { model, effort } = {}) {
  const values = { '{model}': model || '', '{effort}': effort || '' };
  const out = [];
  for (const item of template) {
    if (Object.hasOwn(values, item)) {
      if (values[item]) out.push(values[item]);
      else if (out.length) out.pop();
    } else {
      out.push(item);
    }
  }
  return out;
}

export function buildInput(agent, prompt) {
  return agent.input === 'stdin-json' ? JSON.stringify({ prompt }) + '\n' : prompt;
}

/** Walk a dot path through own properties only; returns a string or undefined. */
export function pickField(object, path) {
  let current = object;
  for (const key of path.split('.')) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return typeof current === 'string' && current.trim() ? current : undefined;
}

/**
 * Run a user-defined CLI agent. Same safety model as built-ins: shell:false, env allowlist (no secrets),
 * own process group with SIGINT -> SIGTERM -> SIGKILL, frame/output limits, and a scratch cwd only.
 * Confirmation of the exact command is enforced by the caller (the registry) before this runs.
 */
export async function runCustomAgent(agent, {
  prompt,
  model,
  effort,
  requireMarkdownHeading = true,
  signal,
  onStart,
  onProgress,
}) {
  const scratchDir = await mkdtemp(join(tmpdir(), 'command-center-custom-'));
  const startedAtMs = Date.now();
  try {
    let binary;
    try {
      binary = await resolveExecutable(agent.executable);
    } catch {
      return { state: 'failed', message: 'Custom agent executable is unavailable.' };
    }
    if (signal.aborted) return { state: 'cancelled' };

    const args = expandArgs(agent.args ?? [], { model, effort });
    const child = spawn(binary, args, { cwd: scratchDir, env: baseEnv, shell: false, detached: true });
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let collected = '';
    let total = 0;
    let events = 0;
    let finalText;
    let failure;
    let stderr = '';
    let lastEmitAt = 0;
    const timers = [];
    let stopping = false;

    const emit = (force = false) => {
      if (!onProgress) return;
      const now = Date.now();
      if (!force && now - lastEmitAt < 180) return;
      lastEmitAt = now;
      onProgress({
        events,
        activity: agent.output === 'jsonl' ? `Receiving events (${events})` : 'Receiving output...',
        liveText: agent.output === 'stdout-text' ? collected.slice(-previewLimit) : (finalText ?? '').slice(-previewLimit),
        model: model || undefined,
      });
    };

    const stop = () => {
      if (stopping || !child.pid) return;
      stopping = true;
      try { groupSignal(child.pid, 'SIGINT'); } catch {}
      timers.push(setTimeout(() => { try { groupSignal(child.pid, 'SIGTERM'); } catch {} }, 2500));
      timers.push(setTimeout(() => { try { groupSignal(child.pid, 'SIGKILL'); } catch {} }, 5000));
    };

    const acceptLine = line => {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      events += 1;
      const picked = event && typeof event === 'object' ? pickField(event, agent.finalField) : undefined;
      if (picked !== undefined) finalText = picked; // the LAST object containing the field wins
      emit(events === 1);
    };

    const closed = new Promise(resolveClose => {
      child.once('error', error => { failure = error.code ?? 'spawn failed'; });
      child.once('close', resolveClose);
    });

    child.stdout.on('data', chunk => {
      if (failure) return;
      total += chunk.length;
      if (total > totalOutputLimit()) {
        failure = 'Custom agent output exceeded its size limit.';
        stop();
        return;
      }
      const piece = decoder.write(chunk);
      if (agent.output === 'stdout-text') {
        collected += piece;
        events += 1;
        emit(events === 1);
        return;
      }
      pending += piece;
      try {
        for (let i = pending.indexOf('\n'); i !== -1; i = pending.indexOf('\n')) {
          if (Buffer.byteLength(pending.slice(0, i)) > maxFrame) throw new Error();
          acceptLine(pending.slice(0, i));
          pending = pending.slice(i + 1);
        }
        if (Buffer.byteLength(pending) > maxFrame) throw new Error();
      } catch {
        failure = 'Malformed or oversized custom agent event.';
        stop();
      }
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 8192) stderr += String(chunk);
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') {
        failure = 'Custom agent stdin failed.';
        stop();
      }
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    timers.push(setTimeout(() => {
      failure = `Step timed out after ${agent.timeoutMinutes} minutes.`;
      stop();
    }, agent.timeoutMinutes * 60_000));

    try {
      if (child.pid) {
        const identity = await processIdentity(child.pid);
        onStart?.({ pid: child.pid, identity, cwd: scratchDir });
        if (!identity && process.platform === 'darwin' && child.exitCode === null && child.signalCode === null) {
          failure = 'Process identity could not be verified.';
          stop();
        }
      }
      if (failure || signal.aborted) child.stdin.end();
      else child.stdin.end(buildInput(agent, prompt));
    } catch {
      failure = 'Could not persist process ownership.';
      stop();
    }

    const code = await closed;
    timers.forEach(clearTimeout);
    signal.removeEventListener('abort', stop);

    if (groupSignal(child.pid, 0)) {
      groupSignal(child.pid, 'SIGKILL');
      return { state: 'interrupted', message: 'A child process survived agent exit. Verify cleanup before retrying.' };
    }
    if (signal.aborted) return { state: 'cancelled' };
    if (failure) return { state: 'failed', message: failure };

    let text;
    if (agent.output === 'jsonl') {
      try {
        acceptLine(pending + decoder.end());
      } catch {
        return { state: 'failed', message: 'Invalid final event.' };
      }
      text = finalText;
    } else {
      text = (collected + decoder.end()).trim();
    }
    emit(true);

    const telemetry = { model: model || undefined, effort: effort || undefined, durationMs: Date.now() - startedAtMs };
    if (code !== 0) {
      const detail = stderr.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(-220);
      return { state: 'failed', telemetry, message: `Custom agent exited with code ${code}${detail ? ` (${detail})` : ''}.` };
    }
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > maxFrame) {
      return { state: 'failed', telemetry, message: `Final output was empty or exceeded its ${Math.round(maxFrame / 1024)} KiB limit (Settings → Limits).` };
    }
    const shapeOk = requireMarkdownHeading ? isMarkdown(text) : text.trim().length > 0;
    if (!shapeOk) {
      return {
        state: 'held',
        text: text.trim(),
        telemetry,
        message: 'Output did not match expected Markdown heading structure. Inspect before continuing.',
      };
    }
    return { state: 'completed', text: text.trim(), telemetry };
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}
