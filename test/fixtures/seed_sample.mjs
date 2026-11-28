// A small store of made-up records, for the backup and export tests. Neutral sample text only: none of it is
// his words. Works over PGlite (the tests) or a node-postgres client (a stand-in Postgres, by hand).
//
// runner(role, fn, opts): runs fn(q) in one transaction as that lane role (null: the main user), where
// q(sql, params) returns rows.

export function pgliteRunner(pg) {
  return (role, fn, { session = 'SEED', route = 'mcp' } = {}) => pg.transaction(async (tx) => {
    if (role) await tx.query(`set local role ${role}`);
    await tx.query("select set_config('ctx.session', $1, true), set_config('ctx.subagent', '', true), set_config('ctx.route', $2, true)", [session, route]);
    return fn(async (sql, params = []) => (await tx.query(sql, params)).rows);
  });
}

export function clientRunner(client) {
  return async (role, fn, { session = 'SEED', route = 'mcp' } = {}) => {
    await client.query('begin');
    try {
      if (role) await client.query(`set local role ${role}`);
      await client.query("select set_config('ctx.session', $1, true), set_config('ctx.subagent', '', true), set_config('ctx.route', $2, true)", [session, route]);
      const r = await fn(async (sql, params = []) => (await client.query(sql, params)).rows);
      await client.query('commit');
      return r;
    } catch (e) {
      await client.query('rollback');
      throw e;
    }
  };
}

const one = async (q, sql, params) => Object.values((await q(sql, params))[0])[0];
const add = (q, kind, f) => one(q, 'select ctx.add($1, $2::jsonb)', [kind, JSON.stringify(f)]);
const upd = (q, id, v, f) => one(q, 'select ctx.update($1, $2, $3::jsonb)', [id, v, JSON.stringify(f)]);
const ans = (q, id, f) => one(q, 'select ctx.answer($1, $2::jsonb)', [id, JSON.stringify(f)]);

// Returns the ids made, for the tests to look at.
export async function seedSample(run) {
  const CC = 'ctx_claude_code';
  const ids = {};
  ids.enrolQ = (await run(CC, (q) => add(q, 'question', {
    project: 'CTX', text: 'Enrol the sample project (SMP) in ctx?', options: ['Yes', 'Not now'], deciding_facts: 'A sample.',
    why_his: 'It decides his project.', recommended: 'Yes', about: ['SMP'], approve_option: 'Yes',
  }))).id;
  ids.pick = (await run(CC, (q) => add(q, 'words', { project: 'CTX', text: 'Yes', source_kind: 'survey_answer' }), { route: 'hook' })).id;
  ids.yes = (await run(CC, (q) => ans(q, ids.enrolQ, { option: 'Yes', quote_word: ids.pick }))).id;
  await run(CC, (q) => add(q, 'project', { id: 'SMP', name: 'Sample project', backing_answer: ids.yes, quote: 'Yes' }));
  ids.line = (await run(CC, (q) => add(q, 'words', {
    project: 'SMP', text: 'Water the seedlings before noon, and keep the trays out of direct sun.',
    source_kind: 'source_line', source_ref: 'sample/rules.md:3', said_at: '2026-10-02T17:00:00Z',
  }), { route: 'hook' })).id;
  await run(CC, async (q) => {
    ids.rule = (await add(q, 'rule', {
      project: 'SMP', text: 'Water the seedlings before noon', text_is_his: true, quote_word: ids.line,
      reason: 'Sample reason.', scope_projects: ['SMP'], review_on: '2027-01-15', status: 'proposed',
    })).id;
    ids.decision = (await add(q, 'decision', { project: 'SMP', text: 'Use the north bed for the trial rows.' })).id;
    ids.task = (await add(q, 'task', { project: 'SMP', title: 'Label the trays', owner: 'claude-code', due: '2026-12-01T18:00:00Z' })).id;
    ids.note = (await add(q, 'note', { project: 'SMP', text: 'Trays 4 and 5 drain slowly.' })).id;
  });
  await run(CC, async (q) => {
    await upd(q, ids.decision, 1, { text: 'Use the north bed for the trial rows, and the south bed for the controls.' });
    await q('select ctx.add_alias($1, $2, $3)', ['sample-ledger', 'D7', ids.decision]);
    await q('select ctx.add_alias($1, $2, $3)', ['sample-graph', 'D7', ids.note]);
    ids.link = (await add(q, 'link', { from_id: ids.task, to_id: ids.decision, link_kind: 'serves' })).id;
    await q('select ctx.record_delivery($1, $2, $3, $4, $5)', ['D1', 'SMP', 1200, ['rules'], ['older notes']]);
    await q('select ctx.log_refusal($1, $2, $3)', ['add', 'V3', 'a sample refusal']);
  });
  await run(CC, (q) => q('select ctx.log_guard($1, $2, $3, $4, $5)', ['SMP', 'B1', 'denied', 'Write', 'a sample guard event']), { route: 'hook' });
  await run(null, (q) => q('select ctx.audit_run()'));
  return ids;
}
