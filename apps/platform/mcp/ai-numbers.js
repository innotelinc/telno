#!/usr/bin/env node
/**
 * Telno AI Numbers — MCP server, on stdio.
 *
 * The AI Numbers plan sells a DID that belongs to an AI agent. This is how the
 * agent uses it: list the numbers assigned to it, read the texts that arrived,
 * send a reply, and delete a text from the console and the carrier.
 *
 * It speaks the Model Context Protocol over stdin/stdout (newline-delimited
 * JSON-RPC) with no dependencies, because it is shipped inside the platform
 * image and has to start on a host with nothing installed but Node.
 *
 * Configuration, both from the environment:
 *
 *   TELNO_BASE_URL   the platform origin (default http://127.0.0.1:8080)
 *   TELNO_AGENT_KEY  the switch's agent key (`X-Telno-Agent-Key`)
 *
 * Register it with an MCP client as:
 *
 *   { "command": "node",
 *     "args": ["/app/mcp/ai-numbers.js"],
 *     "env": { "TELNO_BASE_URL": "https://telno.services",
 *              "TELNO_AGENT_KEY": "…" } }
 */

const BASE = String(process.env.TELNO_BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const KEY = String(process.env.TELNO_AGENT_KEY || '');
const PROTOCOL = '2025-06-18';
const SERVER = { name: 'telno-ai-numbers', version: '1.0.0' };

const TOOLS = [
  {
    name: 'list_ai_numbers',
    description:
      'List the phone numbers assigned to AI agents on this Telno install, with the agent that answers each one and the texts it has carried this month against its allowance.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_ai_texts',
    description:
      'Read the SMS texts on an AI agent number, newest first. Use list_ai_numbers first to get the number.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'string', description: 'The number id or E.164 from list_ai_numbers.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many texts to return (default 50).' },
      },
      required: ['number'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_ai_text',
    description:
      'Send an SMS from the AI agent number. Honors STOP opt-outs; a refused send is never queued.',
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'string', description: 'The number id or E.164 to send from.' },
        to: { type: 'string', description: 'The recipient in E.164, e.g. +16018094203.' },
        body: { type: 'string', description: 'The message body, up to 1600 characters.' },
      },
      required: ['number', 'to', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_ai_text',
    description:
      'Delete a text from the Telno console and from the carrier. The handset keeps its own local copy; the reply names those extensions.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The message id from read_ai_texts.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function platform(path, options = {}) {
  if (!KEY) {
    throw new Error('TELNO_AGENT_KEY is not set; the platform will refuse every AI Numbers call');
  }
  const response = await fetch(`${BASE}/api/public/agent/ai-numbers${path}`, {
    ...options,
    headers: {
      'content-type': 'application/json',
      'x-telno-agent-key': KEY,
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!response.ok) {
    const detail = data?.error?.message || data?.message || text || 'request failed';
    throw new Error(`${response.status} ${detail}`);
  }
  return data;
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'list_ai_numbers':
      return platform('');
    case 'read_ai_texts': {
      const number = String(args.number || '').trim();
      if (!number) throw new Error('number is required');
      const limit = Number.isInteger(args.limit) ? args.limit : 50;
      const query = `?limit=${encodeURIComponent(limit)}`;
      return platform(`/${encodeURIComponent(number)}/messages${query}`);
    }
    case 'send_ai_text': {
      const number = String(args.number || '').trim();
      if (!number) throw new Error('number is required');
      return platform(`/${encodeURIComponent(number)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ to: args.to, body: args.body }),
      });
    }
    case 'delete_ai_text': {
      const id = String(args.id || '').trim();
      if (!id) throw new Error('id is required');
      return platform(`/messages/${encodeURIComponent(id)}`, { method: 'DELETE' });
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handle(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    fail(null, -32700, 'Parse error');
    return;
  }
  const { id = null, method, params = {} } = message;

  // Notifications carry no id and get no answer.
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: SERVER,
      instructions:
        'Telno AI Numbers. Use list_ai_numbers to find the number assigned to you, read_ai_texts to see what arrived, send_ai_text to reply, and delete_ai_text to remove a text from the console and the carrier.',
    });
    return;
  }

  if (method === 'ping') {
    reply(id, {});
    return;
  }

  if (method === 'tools/list') {
    reply(id, { tools: TOOLS });
    return;
  }

  if (method === 'tools/call') {
    try {
      const data = await callTool(params.name, params.arguments || {});
      reply(id, {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
        isError: false,
      });
    } catch (err) {
      reply(id, {
        content: [{ type: 'text', text: `Error: ${err.message}` }],
        isError: true,
      });
    }
    return;
  }

  fail(id, -32601, `Method not found: ${method}`);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf('\n');
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) void handle(line);
    index = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  const rest = buffer.trim();
  if (rest) void handle(rest);
});
