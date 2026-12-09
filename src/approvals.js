import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { classifyTool } from './providers.js';

// Live "ask me" approvals for Claude Code's --permission-prompt-tool. One broker per server.
// A call registers a random per-call token; the approval MCP script presents only that token.

export const askableTools = {
  // Always offered (read-only) plus network tools; write/exec tools are offered only in scratch mode.
  base: ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'],
  scratchOnly: ['Bash', 'Edit', 'Write'],
};

export function askableFor({ live }) {
  return live ? [...askableTools.base] : [...askableTools.base, ...askableTools.scratchOnly];
}

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
};

const clip = (value, max = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function summarizeInput(input) {
  if (!input || typeof input !== 'object') return '';
  return clip(input.command ?? input.url ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.prompt ?? JSON.stringify(input));
}

export class ApprovalBroker extends EventEmitter {
  constructor() {
    super();
    this.calls = new Map(); // token -> call context
    this.pending = new Map(); // id -> prompt
  }

  /** Registers one provider call. Returns {token, release}. `live` forbids write/exec tools outright. */
  register({ runId, itemKey, timeoutMs, live, onDecision }) {
    const token = randomBytes(24).toString('hex');
    this.calls.set(token, { runId, itemKey, timeoutMs, live: Boolean(live), onDecision, rest: new Set(), cancelled: false });
    const release = () => {
      this.calls.delete(token);
      for (const prompt of [...this.pending.values()]) {
        if (prompt.token === token) this.#settle(prompt, { behavior: 'deny', message: 'The call ended.' }, 'denied');
      }
    };
    return { token, release };
  }

  list(runId) {
    return [...this.pending.values()]
      .filter(prompt => !runId || prompt.runId === runId)
      .map(({ id, runId: run, itemKey, tool, target, class: cls, live, createdAt, expiresAt }) => ({
        id, runId: run, itemKey, tool, target, class: cls, live, createdAt, expiresAt,
      }));
  }

  /** Called by the MCP callback route. Resolves to a Claude permission-prompt decision. */
  request(token, { tool, input, toolUseId } = {}) {
    let call;
    let matchedToken;
    if (typeof token === 'string') {
      for (const [known, value] of this.calls) if (safeEqual(known, token)) { call = value; matchedToken = known; }
    }
    if (!call) {
      const error = new Error('Invalid approval token.');
      error.status = 401;
      throw error;
    }
    if (this.pending.size >= 32) {
      return Promise.resolve({ behavior: 'deny', message: 'Too many pending approval requests.' });
    }
    const name = clip(tool, 80) || 'tool';
    const cls = classifyTool('claude', name);
    const target = summarizeInput(input);
    if (call.cancelled) return Promise.resolve({ behavior: 'deny', message: 'The run was stopped.' });
    if (cls === 'write' && call.live) {
      this.#record(call, name, target, 'denied', 'not offered with live repository access');
      return Promise.resolve({ behavior: 'deny', message: `${name} is never allowed with live repository access.` });
    }
    if (call.rest.has(name)) {
      this.#record(call, name, target, 'allowed-for-call');
      return Promise.resolve({ behavior: 'allow', updatedInput: input ?? {} });
    }
    return new Promise(resolve => {
      const id = randomUUID();
      const createdAt = Date.now();
      const prompt = {
        id, token: matchedToken, runId: call.runId, itemKey: call.itemKey, tool: name, target, class: cls, live: call.live,
        input: input ?? {}, toolUseId, createdAt, expiresAt: createdAt + call.timeoutMs, resolve, call,
      };
      prompt.timer = setTimeout(
        () => this.#settle(prompt, { behavior: 'deny', message: 'No answer from the user' }, 'timeout'),
        call.timeoutMs,
      );
      this.pending.set(id, prompt);
      this.emit('change', call.runId);
    });
  }

  /** decision: 'allow' | 'deny' | 'allow-call' (allow this tool for the rest of this call). */
  decide(id, decision) {
    const prompt = this.pending.get(id);
    if (!prompt) throw new Error('This approval request is no longer pending.');
    if (!['allow', 'deny', 'allow-call'].includes(decision)) throw new Error('Decision must be allow, deny or allow-call.');
    if (decision === 'deny') {
      this.#settle(prompt, { behavior: 'deny', message: 'The user denied this tool call.' }, 'denied');
      return;
    }
    if (decision === 'allow-call') prompt.call.rest.add(prompt.tool);
    this.#settle(prompt, { behavior: 'allow', updatedInput: prompt.input }, decision === 'allow-call' ? 'allowed-for-call' : 'allowed');
  }

  /** Stop/cancel: every pending prompt for the run is denied and later requests from its calls too. */
  cancelRun(runId) {
    for (const call of this.calls.values()) if (call.runId === runId) call.cancelled = true;
    for (const prompt of [...this.pending.values()]) {
      if (prompt.runId === runId) this.#settle(prompt, { behavior: 'deny', message: 'The run was stopped.' }, 'denied');
    }
  }

  #record(call, tool, target, decision, note) {
    call.onDecision?.({ tool, target, decision, ...(note ? { note } : {}), at: new Date().toISOString() });
  }

  #settle(prompt, result, decision) {
    if (!this.pending.delete(prompt.id)) return;
    clearTimeout(prompt.timer);
    this.#record(prompt.call, prompt.tool, prompt.target, decision);
    prompt.resolve(result);
    this.emit('change', prompt.runId);
  }
}
