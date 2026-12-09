#!/usr/bin/env node
// Minimal stdio MCP server (JSON-RPC 2.0, newline-delimited) exposing one tool, `approve`, used as
// Claude Code's --permission-prompt-tool. It asks the command center on 127.0.0.1 and relays the decision.
// Env: CC_APPROVAL_URL, CC_APPROVAL_TOKEN, CC_APPROVAL_TIMEOUT_MS.
import { createInterface } from 'node:readline';

const url = process.env.CC_APPROVAL_URL;
const token = process.env.CC_APPROVAL_TOKEN;
const timeoutMs = Number(process.env.CC_APPROVAL_TIMEOUT_MS) || 900_000;

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const text = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

async function approve(args = {}) {
  const input = args.input && typeof args.input === 'object' ? args.input : {};
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, tool: args.tool_name, input, toolUseId: args.tool_use_id }),
      signal: AbortSignal.timeout(timeoutMs + 10_000),
    });
    const decision = await response.json();
    if (decision?.behavior === 'allow') return text({ behavior: 'allow', updatedInput: decision.updatedInput ?? input });
    return text({ behavior: 'deny', message: String(decision?.message ?? 'Denied.') });
  } catch {
    return text({ behavior: 'deny', message: 'No answer from the user' });
  }
}

const tool = {
  name: 'approve',
  description: 'Ask the user whether a tool call may proceed.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string' },
      input: { type: 'object' },
      tool_use_id: { type: 'string' },
    },
    required: ['tool_name', 'input'],
  },
};

async function handle(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;
  if (typeof method !== 'string') {
    if (isRequest) send({ id, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  if (method === 'initialize') {
    return send({ id, result: {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'approval', version: '1.0.0' },
    } });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools: [tool] } });
  if (method === 'tools/call') {
    if (params?.name !== 'approve') return send({ id, error: { code: -32602, message: 'Unknown tool.' } });
    return send({ id, result: await approve(params.arguments) });
  }
  if (isRequest) send({ id, error: { code: -32601, message: 'Method not found.' } });
}

const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  void handle(message).catch(() => {});
});
lines.on('close', () => process.exit(0));
