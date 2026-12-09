#!/usr/bin/env node
// MCP server (stdio, newline-delimited JSON-RPC 2.0) that lets any AI agent ask a running MBA for a settled,
// multi-model-reviewed plan. No dependencies. Register it with, for example:
//   claude mcp add mba -- node /path/to/multiBrandAgents/src/mcp-server.mjs
//   codex: [mcp_servers.mba] command = "node", args = ["/path/to/multiBrandAgents/src/mcp-server.mjs"]
//   agy mcp add mba node /path/to/multiBrandAgents/src/mcp-server.mjs
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { createClient, summarize } from './mba-client.mjs';

const agentSchema = {
  type: 'object',
  properties: {
    provider: { type: 'string', description: 'claude, codex, agy, or a Settings id such as api:openai' },
    model: { type: 'string' },
    effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
  },
  required: ['provider'],
};

export const tools = [
  {
    name: 'plan_start',
    description: 'Start an MBA consensus planning run: one lead author drafts a plan, several other AI models review it in parallel, and the author revises until every reviewer marks it SETTLED (or max rounds). Returns the run id at once; then call plan_result. Only one MBA run can be active at a time.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'What to plan, with goals and constraints.' },
        folder: { type: 'string', description: 'Absolute path of the repository/folder the plan is for (agents read it, read-only).' },
        author: agentSchema,
        reviewers: { type: 'array', items: agentSchema, description: 'Omit to use every ready agent CLI.' },
        maxRounds: { type: 'integer', minimum: 1, maximum: 6 },
        maxModelCalls: { type: 'integer', minimum: 0, description: 'Cap on model calls for the run (0 = no cap).' },
        title: { type: 'string', description: 'Short run name shown in MBA.' },
        existingPlan: { type: 'string', description: 'Markdown of a plan to review and settle instead of drafting a new one.' },
      },
      required: ['task'],
    },
  },
  {
    name: 'plan_result',
    description: 'Wait for an MBA run (up to waitSeconds) and return its status; when it has finished, also return the final settled plan as Markdown. Call again while it is still running.',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string' }, waitSeconds: { type: 'integer', minimum: 0, maximum: 900 } },
      required: ['runId'],
    },
  },
  {
    name: 'plan_accept',
    description: 'Accept the latest plan of a run that ended unsettled (max rounds reached) as final. Only when the user agrees.',
    inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] },
  },
  {
    name: 'mba_agents',
    description: 'List the agents MBA can use right now (provider ids and models).',
    inputSchema: { type: 'object', properties: {} },
  },
];

export function createHandler(client = createClient()) {
  const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) });
  async function callTool(name, args = {}) {
    if (name === 'plan_start') {
      const run = await client.startPlan(args);
      return text(`Started MBA run ${run.id} ("${run.title}"). Call plan_result with runId "${run.id}" to wait for the settled plan (a run usually takes 10–60 minutes).`);
    }
    if (name === 'plan_result') {
      const waitSeconds = Number.isInteger(args.waitSeconds) ? Math.min(Math.max(args.waitSeconds, 0), 900) : 240;
      const run = await client.waitRun(args.runId, { waitSeconds });
      const status = summarize(run, client.origin);
      return text(status.plan && (status.done || run.state === 'unsettled')
        ? `${status.text}\n\n----- FINAL PLAN (Markdown) -----\n\n${status.plan}`
        : status.text);
    }
    if (name === 'plan_accept') {
      const run = await client.finalize(args.runId);
      return text(summarize(run, client.origin).text);
    }
    if (name === 'mba_agents') {
      const list = await client.providers();
      const lines = list.map(item => `${item.provider} — ${item.name}${item.models?.length ? `: ${item.models.slice(0, 12).map(m => m.id).join(', ')}` : ''}`);
      // Agents the platform gate turned off, with the same code and reason the UI and the API show.
      const off = client.denied ? await client.denied().catch(() => []) : [];
      for (const item of off) lines.push(`${item.provider} — off [${item.code}]: ${item.reason}`);
      return text(lines.join('\n') || 'No ready agents.');
    }
    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }

  return async function handle(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = message;
    const reply = result => (id === undefined ? null : { jsonrpc: '2.0', id, result });
    const fail = (code, msg) => (id === undefined ? null : { jsonrpc: '2.0', id, error: { code, message: msg } });
    if (typeof method !== 'string') return fail(-32600, 'Invalid Request');
    if (method === 'initialize') {
      return reply({
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mba', version: '0.1.0' },
        instructions: 'MBA (MultiBrand Agents) settles implementation plans across several AI models. Use plan_start, then plan_result until it returns FINAL PLAN. Then ask the user whether to implement it here or in MBA.',
      });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools });
    if (method === 'tools/call') {
      try {
        return reply(await callTool(params?.name, params?.arguments ?? {}));
      } catch (error) {
        if (error.code === -32602) return fail(-32602, error.message);
        return reply(text(error.message, true));
      }
    }
    if (method.startsWith('notifications/')) return null;
    return fail(-32601, `Method not found: ${method}`);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = createHandler();
  const lines = createInterface({ input: process.stdin });
  lines.on('line', async line => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    try {
      const response = await handle(message);
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    } catch (error) {
      const id = message && typeof message === 'object' && !Array.isArray(message) ? message.id ?? null : null;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: error?.message ?? 'Internal error' } }) + '\n');
    }
  });
}
