// The door: per-agent keys mapped to lane roles, the MCP route for agents, the JSON route for hooks, and
// refusals logged by rule. An MCP client talks to the handler directly, with no network.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { makeHandler, TOOLS, sha256hex } from '../supabase/functions/ctx/door.ts';
import { world, ADMIN } from './helpers.mjs';

const KEYS = { cc: 'ctx_test-claude-code-key-0001', grok: 'ctx_test-grok-key-0002', chat: 'ctx_test-chat-key-0003', old: 'ctx_test-revoked-0004' };
const URL_BASE = 'http://door.test/functions/v1/ctx';

function dbOf(pg) {
  return { transaction: (fn) => pg.transaction((tx) => fn({ query: (s, p) => tx.query(s, p) })) };
}

async function hook(handler, key, body) {
  const res = await handler(new Request(`${URL_BASE}/hook`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
}

async function mcpClient(handler, key, session) {
  const client = new Client({ name: 'test', version: '0' });
  const headers = { authorization: `Bearer ${key}` };
  if (session) headers['x-ctx-session'] = session;
  await client.connect(new StreamableHTTPClientTransport(new URL(`${URL_BASE}/mcp`), {
    fetch: (url, init) => handler(new Request(url, init)),
    requestInit: { headers },
  }));
  return client;
}

const text = (r) => r.content.map((c) => c.text).join('');

describe('The door', () => {
  let w, handler;
  before(async () => {
    w = await world();
    const keys = [];
    for (const [label, key, lane_role, revoked] of [['laptop', KEYS.cc, 'ctx_claude_code'], ['grok', KEYS.grok, 'ctx_grok_bot'],
                                                     ['chat', KEYS.chat, 'ctx_chat'], ['old', KEYS.old, 'ctx_claude_code', true]]) {
      keys.push({ label, hash: await sha256hex(key), lane_role, revoked });
    }
    handler = makeHandler(dbOf(w.pg), keys);
  });

  it('keeps the keys out of the database: no table holds even their hashes', async () => {
    const t = (await w.pg.query("select count(*)::int as n from pg_tables where schemaname = 'ctx' and tablename like '%key%'")).rows[0];
    assert.equal(t.n, 0);
  });

  it('refuses a missing, unknown or revoked key', async () => {
    assert.equal((await handler(new Request(`${URL_BASE}/hook`, { method: 'POST', body: '{}' }))).status, 401);
    assert.equal((await hook(handler, 'ctx_not-a-key', { call: 'whats_waiting', args: {} })).status, 401);
    assert.equal((await hook(handler, KEYS.old, { call: 'whats_waiting', args: {} })).status, 401);
  });

  it('serves plan B\'s fifteen tools plus five (update, add, why_fallback, end_why_fallback, withdraw_import), and nothing that posts, sends or publishes', async () => {
    const client = await mcpClient(handler, KEYS.cc);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['add', 'add_check', 'add_claim', 'add_decision', 'add_note', 'add_rule', 'add_task', 'answer',
      'ask_josh', 'brief_for', 'end_why_fallback', 'link', 'log_turn', 'start_here', 'update', 'what_was_given', 'whats_waiting', 'why_fallback', 'withdraw_import', 'words_about']);
    assert.deepEqual(Object.keys(TOOLS).sort(), names);
    assert.ok(!names.some((n) => /send|post|publish/.test(n)));
    await client.close();
  });

  it('gives the same answer on both routes (the hooks\' JSON route and an agent\'s MCP route)', async () => {
    const client = await mcpClient(handler, KEYS.cc);
    await client.callTool({ name: 'add_task', arguments: { project: 'TS', title: 'Pick the stain', owner: 'josh' } });
    const viaHook = await hook(handler, KEYS.cc, { call: 'whats_waiting', args: { project: 'TS' } });
    const viaMcp = text(await client.callTool({ name: 'whats_waiting', arguments: { project: 'TS' } }));
    assert.equal(viaHook.body.ok, true);
    assert.match(viaHook.body.text, /FOR JOSH TS-T-\d+ \(TS\): Pick the stain/);
    assert.equal(viaHook.body.text, viaMcp);
    await client.close();
  });

  it('takes the session from the header before the arguments, so the hook scripts can pin it', async () => {
    const client = await mcpClient(handler, KEYS.cc, 'S-head');
    await client.callTool({ name: 'log_turn', arguments: { project: 'TS', what_happened: 'Pinned.', session: 'S-arg', subagent: 'checker-1' } });
    const row = (await w.pg.query("select by_session, by_subagent from ctx.turns where what_happened = 'Pinned.'")).rows[0];
    assert.deepEqual(row, { by_session: 'S-head', by_subagent: null });
    await client.close();
  });

  it('lets ask_josh ask a "why" question, as V3 needs for a rule with no known reason', async () => {
    const client = await mcpClient(handler, KEYS.cc, 'S-why');
    const r = await client.callTool({ name: 'ask_josh', arguments: { project: 'TS', type: 'why', question: 'Why keep the old seeds?', deciding_facts: 'Migration found no reason.', why_necessary: 'Which seeds to keep turns on it.' } });
    assert.match(text(r), /^Recorded TS-Q-\d{4} \(question, version 1\)\.$/);
    await client.close();
  });

  it('refuses a bad write with plan B\'s code, and logs the refusal by rule', async () => {
    const client = await mcpClient(handler, KEYS.cc, 'S-door');
    const r = await client.callTool({ name: 'add_rule', arguments: { project: 'TS', text: 'Always ask first.', scope_projects: ['TS'], review_on: '2027-01-01' } });
    assert.equal(r.isError, true);
    assert.match(text(r), /^Refused \(V3\): a session's own rule needs its reason/);
    const logged = (await w.pg.query("select agent, session, tool, check_code from ctx.refusals order by id desc limit 1")).rows[0];
    assert.deepEqual(logged, { agent: 'claude-code', session: 'S-door', tool: 'add_rule', check_code: 'V3' });
    await client.close();
  });

  it('records the writer\'s agent from the key and the session from the call', async () => {
    const client = await mcpClient(handler, KEYS.cc);
    const r = await client.callTool({ name: 'log_turn', arguments: { project: 'TS', what_happened: 'Built the door.', session: 'S-turn', subagent: 'sub-1' } });
    assert.match(text(r), /^Recorded TS-H-\d{4} \(turn, version 1\)\.$/);
    const row = (await w.pg.query("select by_agent, by_session, by_subagent from ctx.turns order by recorded_at desc limit 1")).rows[0];
    assert.deepEqual(row, { by_agent: 'claude-code', by_session: 'S-turn', by_subagent: 'sub-1' });
    await client.close();
  });

  it('lets the hooks capture his words, but not an agent through the MCP route', async () => {
    const client = await mcpClient(handler, KEYS.cc);
    const r = await client.callTool({ name: 'add', arguments: { kind: 'words', fields: { project: 'TS', text: 'Go ahead.', source_kind: 'message' } } });
    assert.match(text(r), /^Refused \(V1\): his messages, survey answers and migrated source lines are captured by scripts/);
    const forged = await client.callTool({ name: 'add', arguments: { kind: 'words', fields: { project: 'TS', text: 'Approve', source_kind: 'source_line', source_ref: 'x.md:1' } } });
    assert.match(text(forged), /^Refused \(V1\)/);
    const h = await hook(handler, KEYS.cc, { call: 'capture', args: { project: 'TS', text: 'Go ahead.', source_kind: 'message' }, session: 'S-hook' });
    assert.equal(h.body.ok, true);
    assert.match(h.body.text, /^Recorded TS-W-\d{4}/);
    const mcpHasCapture = (await client.listTools()).tools.some((t) => t.name === 'capture');
    assert.equal(mcpHasCapture, false);
    await client.close();
  });

  it('keeps each key in its lane: Grok Bot\'s key cannot add a rule; Claude chat\'s key writes nothing', async () => {
    const grok = await mcpClient(handler, KEYS.grok);
    const r = await grok.callTool({ name: 'add_rule', arguments: { project: 'TS', text: 'x', reason: 'y', scope_projects: ['TS'], review_on: '2027-01-01', tags: ['business'] } });
    assert.match(text(r), /^Refused \(V8\)/);
    const t = await grok.callTool({ name: 'add_task', arguments: { project: 'TS', title: 'Price the candles', owner: 'grok-bot', tags: ['business'] } });
    assert.match(text(t), /^Recorded TS-T-/);
    const id = /TS-T-\d{4}/.exec(text(t))[0];
    const served = await grok.callTool({ name: 'add_task', arguments: { project: 'TS', title: 'Price the soaps', owner: 'grok-bot', tags: ['business'], serves: id } });
    assert.match(text(served), new RegExp(`serving ${id}`));
    const chatNote = await mcpClient(handler, KEYS.chat);
    assert.match(text(await chatNote.callTool({ name: 'add_note', arguments: { project: 'TS', text: 'hi' } })), /^Refused \(V8\)/);
    await chatNote.close();
    await grok.close();
  });

  it('opens the hook route to Claude Code\'s key only', async () => {
    assert.equal((await hook(handler, KEYS.grok, { call: 'capture', args: { project: 'TS', text: 'Approve', source_kind: 'message', tags: ['business'] } })).status, 403);
    assert.equal((await hook(handler, KEYS.chat, { call: 'record_delivery', args: { hook: 'D1', project: 'TS', size_chars: 1, given: [], left_out: [] } })).status, 403);
  });

  it('runs start_here and logs what it gave to the session', async () => {
    const h = await hook(handler, KEYS.cc, { call: 'start_here', args: { project: 'TS' }, session: 'S-start' });
    assert.match(h.body.text, /^ctx working set for TS/);
    assert.match(h.body.text, /ctx wins; ask\.$/);
    const given = await hook(handler, KEYS.cc, { call: 'what_was_given', args: { session: 'S-start' }, session: 'S-other' });
    assert.match(given.body.text, /D1 for TS/);
  });

  it('answers B2\'s approval look-up on the hook route only', async () => {
    const h = await hook(handler, KEYS.cc, { call: 'approval_for', args: { project: 'TS', action: 'push main' } });
    assert.deepEqual(JSON.parse(h.body.text), { approved: false, why: 'no answered approval names this exact action' });
    const client = await mcpClient(handler, KEYS.cc);
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes('approval_for'));
    await client.close();
  });
});

describe('The key script', () => {
  it('writes the key to the key folder, prints only its hash, and never the key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-keys-'));
    const out = execFileSync(process.execPath, [new URL('../scripts/make_key.mjs', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), 'laptop', 'ctx_claude_code', dir], { encoding: 'utf8' });
    const key = readFileSync(join(dir, 'laptop.key'), 'utf8');
    assert.match(key, /^ctx_[A-Za-z0-9_-]{43}$/);
    assert.ok(!out.includes(key));
    assert.ok(out.includes(createHash('sha256').update(key).digest('hex')));
    assert.match(out, /keys\.ts/);
    rmSync(dir, { recursive: true, force: true });
  });
});
