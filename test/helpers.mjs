// Shared set-up for the tests: a fresh store in PGlite, and calls made the way the door makes them.
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

// Every migration in the folder, in order, except the one that runs on Supabase only (it schedules a job with
// Supabase Cron, which PGlite lacks). Read from the folder, so a new migration is tested without editing this list.
const DIR = new URL('../supabase/migrations/', import.meta.url);
const SQL = readdirSync(DIR).filter((f) => f.endsWith('.sql') && !/_ctx_audit_schedule\.sql$/.test(f)).sort()
  .map((f) => readFileSync(new URL(f, DIR), 'utf8')).join(String.fromCharCode(10));

export async function freshDb() {
  const pg = new PGlite();
  await pg.exec(SQL);
  return pg;
}

// Runs fn in one transaction as a lane role, with the session named, as the door does.
// role null: the database's main user (migrations, the audit job).
export function as(pg, role, fn, { session = 'S1', subagent = '', route = 'mcp' } = {}) {
  return pg.transaction(async (tx) => {
    if (role) await tx.query(`set local role ${role}`);
    await tx.query(
      "select set_config('ctx.session', $1, true), set_config('ctx.subagent', $2, true), set_config('ctx.route', $3, true)",
      [session, subagent, route],
    );
    return fn(tx);
  });
}

export const CC = (pg, fn, opts) => as(pg, 'ctx_claude_code', fn, opts);
export const GROK = (pg, fn, opts) => as(pg, 'ctx_grok_bot', fn, opts);
export const CHAT = (pg, fn, opts) => as(pg, 'ctx_chat', fn, opts);
export const ADMIN = (pg, fn, opts) => as(pg, null, fn, opts);

const val = (r) => Object.values(r.rows[0])[0];
export const add = async (tx, kind, fields) => val(await tx.query('select ctx.add($1, $2::jsonb)', [kind, JSON.stringify(fields)]));
export const upd = async (tx, id, v, ch) => val(await tx.query('select ctx.update($1, $2, $3::jsonb)', [id, v, JSON.stringify(ch)]));
export const ans = async (tx, q, f) => val(await tx.query('select ctx.answer($1, $2::jsonb)', [q, JSON.stringify(f)]));
export const call = async (tx, sql, params = []) => val(await tx.query(sql, params));

// A question for him, with what every question carries (5.2, RQ-333): why it is his, and a recommended option.
export const Q = (f) => ({ why_his: 'It decides his project.', recommended: f.options?.[0], ...f });

// His answer to a question about these records: he picks `pick` ("Yes" approves). Returns the answer's id.
let asked = 0;
export async function yesFor(pg, ids, { project = 'TS', pick = 'Yes' } = {}) {
  asked += 1;
  const q = await CC(pg, (tx) => add(tx, 'question', Q({
    project, text: `Agree to ${ids.join(' and ')} (ask ${asked})?`, options: ['Yes', 'No'], deciding_facts: 'x',
    about: ids, approve_option: 'Yes', what_changed: 'Another record to agree to.',
  })));
  const said = await CC(pg, (tx) => add(tx, 'words', { project, text: pick, source_kind: 'survey_answer' }), { route: 'hook' });
  return (await CC(pg, (tx) => ans(tx, q.id, { option: pick, quote_word: said.id }))).id;
}

// Expects a refusal by the check with this code ("V1", "A2", ...).
export async function refused(promise, code, pattern) {
  await assert.rejects(promise, (e) => {
    assert.match(e.message, new RegExp(`^${code}: `), `expected a ${code} refusal, got: ${e.message}`);
    if (pattern) assert.match(e.message, pattern);
    return true;
  });
}

// A store to test in: his words captured by the hooks, his yes to enrol TS and CN, both enrolled, and his
// "Yes" to a Test Shop question (w.tsYes), to back Test Shop records.
export async function world() {
  const pg = await freshDb();
  const w = { pg };
  await CC(pg, async (tx) => {
    w.enrolQ = (await add(tx, 'question', Q({
      project: 'CTX', text: 'Enrol Test Shop (TS) and NOTES (CN) in ctx?', options: ['Yes, both', 'Not now'],
      deciding_facts: 'The trial covers both.', qtype: 'choice', about: ['TS', 'CN'], approve_option: 'Yes, both',
    }))).id;
  });
  await CC(pg, async (tx) => {
    w.pick = (await add(tx, 'words', { project: 'CTX', text: 'Yes, both', source_kind: 'survey_answer' })).id;
  }, { route: 'hook' });
  await CC(pg, async (tx) => {
    w.yes = (await ans(tx, w.enrolQ, { option: 'Yes, both', quote_word: w.pick })).id;
    // TS takes more than three questions a day in these tests, as if he had asked for more (RQ-333).
    await add(tx, 'project', {
      id: 'TS', name: 'Test Shop', backing_answer: w.yes, quote: 'Yes, both', paths: ['C:\\work\\test-shop'], question_cap: 20,
    });
    // CN keeps plan B's cap of three, set by hand, so the cap's own tests have a project where it is on.
    await add(tx, 'project', { id: 'CN', name: 'NOTES', backing_answer: w.yes, quote: 'Yes, both', question_cap: 3 });
    w.tsQ = (await add(tx, 'question', Q({
      project: 'TS', text: 'Keep the trial rules for Test Shop?', options: ['Yes', 'No'], deciding_facts: 'They are listed in TS.',
    }))).id;
  });
  await CC(pg, async (tx) => {
    w.tsPick = (await add(tx, 'words', { project: 'TS', text: 'Yes', source_kind: 'survey_answer' })).id;
    w.msg = (await add(tx, 'words', {
      project: 'TS', text: "Skip the shortcut, do a renovation. Keep every rule with its reason, and never paraphrase me.",
      source_kind: 'message',
    })).id;
  }, { route: 'hook' });
  await CC(pg, async (tx) => { w.tsYes = (await ans(tx, w.tsQ, { option: 'Yes', quote_word: w.tsPick })).id; });
  return w;
}
