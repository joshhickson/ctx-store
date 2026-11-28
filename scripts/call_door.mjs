// Calls the live door from this computer with the laptop key: the laptop part of plan B's "check first" calls
// (section 9). The key is read from the key folder and never printed. Writes nothing but the store's own logs
// (one delivery and two refused writes), under the session "step2-check".
//
// Usage: node scripts/call_door.mjs
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = process.env.CTX_URL;   // the door's address, https://<project ref>.supabase.co/functions/v1/ctx
if (!BASE) { console.error('set CTX_URL to the door\'s address (https://<project ref>.supabase.co/functions/v1/ctx)'); process.exit(2); }
const key = readFileSync(process.env.CTX_KEY ?? 'C:\\ctx\\secrets\\laptop.key', 'utf8').trim();
const session = 'step2-check';
const show = (label, value) => console.log(`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);

async function hook(call, args, bearer = key) {
  const res = await fetch(`${BASE}/hook`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', 'x-ctx-session': session },
    body: JSON.stringify({ call, args }),
  });
  return { status: res.status, body: await res.json() };
}

const wrong = await hook('whats_waiting', {}, 'ctx_not-a-real-key');
show('1. a wrong key', `HTTP ${wrong.status} ${JSON.stringify(wrong.body)}`);

const start = await hook('start_here', { project: 'CTX' });
show('2. start_here on the hook route', `HTTP ${start.status}, ok ${start.body.ok}`);
console.log(start.body.text);

const client = new Client({ name: 'step2-check', version: '0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
  requestInit: { headers: { authorization: `Bearer ${key}`, 'x-ctx-session': session } },
}));
const tools = (await client.listTools()).tools.map((t) => t.name).sort();
show('3. MCP tools', `${tools.length}: ${tools.join(', ')}`);

const waitingMcp = (await client.callTool({ name: 'whats_waiting', arguments: { project: 'CTX' } })).content[0].text;
const waitingHook = (await hook('whats_waiting', { project: 'CTX' })).body.text;
show('4. the same answer on both routes', waitingMcp === waitingHook ? `yes: "${waitingMcp}"` : `NO: "${waitingMcp}" / "${waitingHook}"`);

const refused = await client.callTool({
  name: 'add_rule',
  arguments: { project: 'CTX', text: 'A test rule with no reason.', scope_projects: ['CTX'], review_on: '2026-12-31' },
});
show('5. a bad write through MCP', `isError ${refused.isError}: ${refused.content[0].text}`);

const typed = await client.callTool({
  name: 'add', arguments: { kind: 'words', fields: { project: 'CTX', text: 'Approve', source_kind: 'message' } },
});
show('6. his words typed in through MCP', `isError ${typed.isError}: ${typed.content[0].text}`);
await client.close();
