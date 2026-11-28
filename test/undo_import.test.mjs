// Withdrawing an import batch as one, deleting nothing (20261126120100_ctx_withdraw_import.sql and
// scripts/ctx_undo_import.mjs). Sample data only (test/fixtures/step5).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { freshStore, fromPGlite } from '../scripts/lib/store_io.mjs';
import { enrolStandIn, planHash } from '../scripts/lib/import_plan.mjs';
import { realImport } from '../scripts/lib/import_run.mjs';
import { withdrawBatch } from '../scripts/ctx_undo_import.mjs';
import { pgliteRunner } from './fixtures/seed_sample.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { makeHandler, sha256hex } from '../supabase/functions/ctx/door.ts';
import { fileURLToPath } from 'node:url';

const FIX = fileURLToPath(new URL('./fixtures/step5/', import.meta.url));
const SOURCES = join(FIX, 'sources');
const CLI = fileURLToPath(new URL('../scripts/ctx_undo_import.mjs', import.meta.url));
const plan = () => JSON.parse(readFileSync(join(FIX, 'plan.json'), 'utf8'));
const passed = (p) => ({ overall: 'PASS', plan_sha256: planHash(p) });
const rows = async (pg, sql, params) => (await pg.query(sql, params)).rows;

async function imported(dir) {
  const pg = await freshStore(dir);
  await enrolStandIn(pgliteRunner(pg), plan().project);
  const p = plan();
  const res = await realImport({ db: fromPGlite(pg), plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
  assert.equal(res.overall, 'COMMITTED');
  return { pg, res, landed: Object.fromEntries(res.outcomes.filter((o) => o.status === 'landed').map((o) => [o.key, o.id])) };
}

describe('Withdrawing an import batch', () => {
  it('takes every record of the batch out of play with one call, saying who, when and why, and deletes nothing', async () => {
    const { pg, landed } = await imported();
    const versionsBefore = (await rows(pg, 'select count(*)::int as n from ctx.decisions_v'))[0].n;
    const r = await withdrawBatch(fromPGlite(pg), 'SGD-IMPORT-1', 'Sample: the plan mapped the ledger wrongly.', { session: 'S-UNDO' });
    assert.equal(r.batch, 'SGD-IMPORT-1');
    assert.ok(r.withdrawn >= 5, JSON.stringify(r));
    assert.ok(r.hidden_written_once >= 3, 'the captured source lines');
    const status = async (home, id) => (await rows(pg, `select status, tags, version, by_agent from ctx.${home} where id = $1`, [id]))[0];
    assert.equal((await status('decisions', landed['graph-D33'])).status, 'superseded');
    assert.equal((await status('decisions', landed['ledger-D33'])).status, 'superseded');
    assert.equal((await status('rules', landed['graph-R2'])).status, 'superseded');
    assert.equal((await status('notes', landed['graph-N5'])).status, 'retired');
    const t = await status('tasks', landed['ledger-T12']);
    assert.equal(t.status, 'dropped');
    assert.equal(t.version, 2);
    assert.equal(t.by_agent, 'admin');
    assert.ok(t.tags.includes('withdrawn_import'));
    // Earlier versions stay; nothing deleted.
    assert.equal((await rows(pg, 'select count(*)::int as n from ctx.decisions_v'))[0].n, versionsBefore + 2);
    assert.equal((await rows(pg, 'select status from ctx.tasks_v where id = $1 and version = 1', [landed['ledger-T12']]))[0].status, 'open');
    // Written-once records leave the current views but stay in their homes.
    assert.equal((await rows(pg, 'select count(*)::int as n from ctx.words where id = $1', [landed['graph-W1']]))[0].n, 0);
    assert.equal((await rows(pg, 'select count(*)::int as n from ctx.words_v where id = $1', [landed['graph-W1']]))[0].n, 1);
    // Who, when, why.
    const w = await rows(pg, 'select * from ctx.withdrawn_records where batch = $1', ['SGD-IMPORT-1']);
    assert.equal(w.length, (await rows(pg, 'select count(*)::int as n from ctx.import_batch_records'))[0].n);
    assert.ok(w.every((x) => x.why === 'Sample: the plan mapped the ledger wrongly.' && x.by_agent === 'admin' && x.by_session === 'S-UNDO'));
    // Old IDs no longer resolve.
    assert.equal((await rows(pg, "select ctx.resolve('sample-graph', 'D33') as id"))[0].id, null);
    await pg.close();
  });

  it('refuses: twice, without a reason, an unknown batch, and from a lane that didn\'t run it', async () => {
    const { pg } = await imported();
    const db = fromPGlite(pg);
    await assert.rejects(withdrawBatch(db, 'SGD-IMPORT-1', '  '), /say why/);
    await assert.rejects(withdrawBatch(db, 'SGD-IMPORT-9', 'x'), /no import batch SGD-IMPORT-9/);
    const run = pgliteRunner(pg);
    await assert.rejects(run('ctx_grok_bot', (q) => q("select ctx.withdraw_import('SGD-IMPORT-1', 'x')")), /V8: the grok-bot lane withdraws only an import it ran; SGD-IMPORT-1 was run by claude-code/);
    await withdrawBatch(db, 'SGD-IMPORT-1', 'Sample reason.');
    await assert.rejects(withdrawBatch(db, 'SGD-IMPORT-1', 'Again.'), /V9: SGD-IMPORT-1 was already withdrawn/);
    await assert.rejects(run(null, (q) => q('delete from ctx.import_withdrawals')), /V9/);
    await pg.close();
  });

  it('the "his yes" checks are skipped only inside a withdrawal: a decision of his still needs his yes to change otherwise', async () => {
    const { pg, landed } = await imported();
    const run = pgliteRunner(pg);
    // A decision outside the batch, marked his on his quoted words (the sample's captured line).
    const line = landed['graph-W1'];
    const text = (await rows(pg, 'select text from ctx.words_v where id = $1', [line]))[0].text;
    const quote = text.split(/\s+/).slice(0, 3).join(' ');
    const d = (await run('ctx_claude_code', (q) => q('select ctx.add($1, $2::jsonb) as r', ['decision', JSON.stringify({ project: 'SGD', text: 'Sample decision of his.', status: 'his', quote, quote_word: line })])))[0].r.id;
    await assert.rejects(run('ctx_claude_code', (q) => q("select ctx.update($1, 1, '{\"status\": \"superseded\"}'::jsonb)", [d])), /V2/);
    await withdrawBatch(fromPGlite(pg), 'SGD-IMPORT-1', 'Sample reason.');
    await assert.rejects(run(null, (q) => q("select ctx.update($1, 1, '{\"status\": \"superseded\"}'::jsonb)", [d])), /V2/);
    await pg.close();
  });

  it('reports what it left: answered questions, records changed since, and records outside that point in', async () => {
    const { pg, landed } = await imported();
    const run = pgliteRunner(pg);
    await run('ctx_claude_code', (q) => q("select ctx.update($1, 1, '{\"title\": \"Sharpen the pruning shears first\"}'::jsonb)", [landed['ledger-T12']]));
    const n = (await run('ctx_claude_code', (q) => q('select ctx.add($1, $2::jsonb) as r', ['note', JSON.stringify({ project: 'SGD', text: 'A note added later.' })])))[0].r.id;
    await run('ctx_claude_code', (q) => q('select ctx.add($1, $2::jsonb)', ['link', JSON.stringify({ project: 'SGD', from_id: n, to_id: landed['graph-D33'], link_kind: 'about' })]));
    const r = await withdrawBatch(fromPGlite(pg), 'SGD-IMPORT-1', 'Sample reason.');
    assert.deepEqual(r.edited_since_import, [landed['ledger-T12']]);
    assert.equal(r.pointing_in_from_outside.length, 1);
    assert.equal((await rows(pg, 'select status from ctx.notes where id = $1', [n]))[0].status, 'active', 'left as it is');
    await pg.close();
  });

  it('the same plan can then be imported again, as a new batch whose old IDs resolve to the new records', async () => {
    const { pg, landed } = await imported();
    await withdrawBatch(fromPGlite(pg), 'SGD-IMPORT-1', 'Sample reason.');
    const p = plan();
    const again = await realImport({ db: fromPGlite(pg), plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
    assert.equal(again.overall, 'COMMITTED', JSON.stringify(again.checks));
    assert.equal(again.batch, 'SGD-IMPORT-2');
    const d33 = again.outcomes.find((o) => o.key === 'graph-D33').id;
    assert.notEqual(d33, landed['graph-D33'], 'new IDs: counters only go up');
    assert.equal((await rows(pg, "select ctx.resolve('sample-graph', 'D33') as id"))[0].id, d33);
    const second = await realImport({ db: fromPGlite(pg), plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
    assert.equal(second.overall, 'REFUSED', 'while SGD-IMPORT-2 stands');
    await pg.close();
  });

  it('the command line lists the batches and withdraws one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-undo-'));
    const storeDir = join(dir, 'store');
    const { pg } = await imported(storeDir);
    await pg.close();
    const cli = (...a) => spawnSync(process.execPath, [CLI, ...a, '--store-dir', storeDir], { encoding: 'utf8' });
    const list = cli('--list');
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /SGD-IMPORT-1 {2}SGD .* records {2}by claude-code/);
    const w = cli('--batch', 'SGD-IMPORT-1', '--why', 'Sample reason.');
    assert.equal(w.status, 0, w.stdout + w.stderr);
    assert.match(w.stdout, /Withdrew SGD-IMPORT-1 \(SGD\): \d+ records now out of play/);
    assert.match(cli('--list').stdout, /WITHDRAWN .*: Sample reason\./);
    const again = cli('--batch', 'SGD-IMPORT-1', '--why', 'Again.');
    assert.equal(again.status, 1);
    assert.match(again.stdout, /Refused: V9/);
  });
});

// The owner asked (2026-11-26) that an agent be able to undo what it did itself (20261126120200_ctx_withdraw_own_import.sql)
describe('An agent withdrawing an import it ran itself', () => {
  const asCC = (pg, sql, params) => pgliteRunner(pg)('ctx_claude_code', (q) => q(sql, params), { session: 'S-CC-UNDO' });
  const withdrawAsCC = async (pg, batch = 'SGD-IMPORT-1') => (await asCC(pg, 'select ctx.withdraw_import($1, $2) as r', [batch, 'I mapped the ledger wrongly.']))[0].r;
  const refusedCC = (pg, pattern, batch) => assert.rejects(withdrawAsCC(pg, batch), pattern);

  it('Claude Code withdraws its own batch: the same withdrawal, kept as its own', async () => {
    const { pg, landed } = await imported();
    const r = await withdrawAsCC(pg);
    assert.ok(r.withdrawn >= 5, JSON.stringify(r));
    const w = (await rows(pg, 'select * from ctx.import_withdrawals'))[0];
    assert.deepEqual([w.by_agent, w.by_session], ['claude-code', 'S-CC-UNDO']);
    // His decision, imported on his quoted words, is superseded by the withdrawal's own version (V2 skipped there only).
    const d = (await rows(pg, 'select status, by_agent, version from ctx.decisions where id = $1', [landed['graph-D33']]))[0];
    assert.deepEqual(d, { status: 'superseded', by_agent: 'claude-code', version: 2 });
    assert.equal((await rows(pg, "select ctx.resolve('sample-graph', 'D33') as id"))[0].id, null);
    await pg.close();
  });

  it('a change of its own since the import doesn\'t stop it; the withdrawal says so', async () => {
    const { pg, landed } = await imported();
    await asCC(pg, "select ctx.update($1, 1, '{\"title\": \"Sharpen the pruning shears first\"}'::jsonb)", [landed['ledger-T12']]);
    const n = (await asCC(pg, 'select ctx.add($1, $2::jsonb) as r', ['note', JSON.stringify({ project: 'SGD', text: 'A note of its own.' })]))[0].r.id;
    await asCC(pg, 'select ctx.add($1, $2::jsonb)', ['link', JSON.stringify({ project: 'SGD', from_id: n, to_id: landed['graph-D33'], link_kind: 'about' })]);
    const r = await withdrawAsCC(pg);
    assert.deepEqual(r.edited_since_import, [landed['ledger-T12']]);
    assert.equal(r.pointing_in_from_outside.length, 1);
    await pg.close();
  });

  it('refuses an import another lane ran, and every lane but its own', async () => {
    const { pg } = await imported();
    const run = pgliteRunner(pg);
    // A batch the admin user (the person) opened.
    await run(null, async (q) => {
      await q('select ctx.begin_import($1, $2)', ['SGD', 'c'.repeat(64)]);
      await q('select ctx.add($1, $2::jsonb)', ['note', JSON.stringify({ project: 'SGD', text: 'Brought in by the person.' })]);
    });
    await refusedCC(pg, /V8: the claude-code lane withdraws only an import it ran; SGD-IMPORT-2 was run by admin/, 'SGD-IMPORT-2');
    for (const role of ['ctx_grok_bot', 'ctx_chat']) {
      await assert.rejects(run(role, (q) => q("select ctx.withdraw_import('SGD-IMPORT-1', 'x')")), /V8: the (grok-bot|claude-chat) lane withdraws only an import it ran/);
    }
    assert.equal((await rows(pg, 'select count(*)::int as n from ctx.import_withdrawals'))[0].n, 0);
    // The person still withdraws either.
    await withdrawBatch(fromPGlite(pg), 'SGD-IMPORT-2', 'Sample reason.');
    await withdrawBatch(fromPGlite(pg), 'SGD-IMPORT-1', 'Sample reason.');
    await pg.close();
  });

  it('refuses its own batch once the person changed a record in it, or a record of someone else\'s points into it', async () => {
    {
      const { pg, landed } = await imported();
      await pgliteRunner(pg)(null, (q) => q("select ctx.update($1, 1, '{\"title\": \"His own wording\"}'::jsonb)", [landed['ledger-T12']]));
      await refusedCC(pg, new RegExp(`V8: since SGD-IMPORT-1, someone other than claude-code changed, answered or built on ${landed['ledger-T12']}\\. The person withdraws it`));
      await withdrawBatch(fromPGlite(pg), 'SGD-IMPORT-1', 'Sample reason.');
      await pg.close();
    }
    {
      const { pg, landed } = await imported();
      const run = pgliteRunner(pg);
      const n = (await run(null, (q) => q('select ctx.add($1, $2::jsonb) as r', ['note', JSON.stringify({ project: 'SGD', text: 'The person\'s note.' })])))[0].r.id;
      const l = (await run(null, (q) => q('select ctx.add($1, $2::jsonb) as r', ['link', JSON.stringify({ project: 'SGD', from_id: n, to_id: landed['graph-D33'], link_kind: 'about' })])))[0].r.id;
      await refusedCC(pg, new RegExp(`built on ${l}\\.`));
      await pg.close();
    }
  });

  it('refuses its own batch once he has answered a question in it', async () => {
    const pg = await freshStore();
    const run = pgliteRunner(pg);
    await enrolStandIn(run, plan().project);
    const qid = await run('ctx_claude_code', async (q) => {
      await q('select ctx.begin_import($1, $2)', ['SGD', 'b'.repeat(64)]);
      return (await q('select ctx.add($1, $2::jsonb) as r', ['question', JSON.stringify({ project: 'SGD', text: 'Sample: keep the north bed?',
        options: ['Yes', 'No'], deciding_facts: 'x', why_his: 'It decides his project.', recommended: 'Yes' })]))[0].r.id;
    });
    const said = (await run('ctx_claude_code', (q) => q('select ctx.add($1, $2::jsonb) as r', ['words', JSON.stringify({ project: 'SGD', text: 'Yes', source_kind: 'survey_answer' })]), { route: 'hook' }))[0].r.id;
    // His answer, relayed by Claude Code itself, still counts as his.
    await run('ctx_claude_code', (q) => q('select ctx.answer($1, $2::jsonb)', [qid, JSON.stringify({ option: 'Yes', quote_word: said })]));
    await refusedCC(pg, new RegExp(`answered or built on ${qid}\\.`));
    await pg.close();
  });

  it('through the door: Claude Code\'s key withdraws its own batch with the withdraw_import tool; Grok\'s key is refused', async () => {
    const { pg } = await imported();
    const KEYS = { cc: 'ctx_test-claude-code-key-0001', grok: 'ctx_test-grok-key-0002' };
    const handler = makeHandler({ transaction: (fn) => pg.transaction((tx) => fn({ query: (s, p) => tx.query(s, p) })) },
      [{ label: 'laptop', hash: await sha256hex(KEYS.cc), lane_role: 'ctx_claude_code' }, { label: 'grok', hash: await sha256hex(KEYS.grok), lane_role: 'ctx_grok_bot' }]);
    const client = async (key) => {
      const c = new Client({ name: 'test', version: '0' });
      await c.connect(new StreamableHTTPClientTransport(new URL('http://door.test/functions/v1/ctx/mcp'), {
        fetch: (url, init) => handler(new Request(url, init)), requestInit: { headers: { authorization: `Bearer ${key}`, 'x-ctx-session': 'S-DOOR' } },
      }));
      return c;
    };
    const text = (r) => r.content.map((c) => c.text).join('');
    const grok = await client(KEYS.grok);
    const no = await grok.callTool({ name: 'withdraw_import', arguments: { batch: 'SGD-IMPORT-1', why: 'x' } });
    assert.equal(no.isError, true);
    assert.match(text(no), /Refused \(V8\): the grok-bot lane withdraws only an import it ran/);
    await grok.close();
    const cc = await client(KEYS.cc);
    const yes = await cc.callTool({ name: 'withdraw_import', arguments: { batch: 'SGD-IMPORT-1', why: 'I mapped the ledger wrongly.' } });
    assert.ok(!yes.isError, text(yes));
    assert.match(text(yes), /^Withdrew SGD-IMPORT-1 \(SGD\): \d+ records now out of play/);
    await cc.close();
    assert.deepEqual((await rows(pg, 'select by_agent, by_session from ctx.import_withdrawals'))[0], { by_agent: 'claude-code', by_session: 'S-DOOR' });
    await pg.close();
  });
});
