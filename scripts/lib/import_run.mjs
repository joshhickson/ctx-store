// Build step 5's real run: a project's import into a store, all or nothing.
//
// The dry run (step5_dry_run.mjs) imports each record in a transaction of its own and carries on past a refusal,
// because it runs into a throwaway store and its job is to list every problem. The real run must not leave half a
// project behind, so here the whole import, and the move's own checks over what landed, run in ONE transaction:
//
//   * begin_import opens the batch (20261126120000_ctx_import_batches.sql); every record added after it joins it;
//   * each write runs under a savepoint, so a refusal is reported (like the dry run) without ending the run;
//   * at the end it commits only if nothing was refused and every check passed. Otherwise it rolls back, and the
//     store is as it was: no records, no aliases, no counters moved, no batch. A dropped connection rolls back too
//     (Postgres keeps nothing of a transaction that never committed).
//
// It runs only on a plan whose dry run passed (report.json: PASS, same plan hash), into a project that is enrolled
// for real (no stand-in), and refuses a plan already imported there (withdraw that batch first).

import { planShapeProblems, planHash, runImport, checkImport, checkQuotes, checkCounts, checkContacts } from './import_plan.mjs';

const CC = 'ctx_claude_code';
const ROLES = new Set([null, 'ctx_claude_code', 'ctx_grok_bot', 'ctx_chat']);

// run(role, fn, { session, route }) as the dry run has it, but every call is a savepoint inside the caller's one
// transaction, not a transaction of its own. fn(q): q(sql, params) -> rows.
export function txRunner(db) {
  let n = 0;
  const state = { broken: null };
  const run = async (role, fn, { session = 'STEP5-IMPORT', route = 'mcp' } = {}) => {
    if (state.broken) throw state.broken;
    if (!ROLES.has(role)) throw new Error(`unknown role ${role}`);
    const sp = `ctx_step_${++n}`;
    await db.query(`savepoint ${sp}`);
    try {
      await db.query(role ? `set local role ${role}` : 'set local role none');
      await db.query("select set_config('ctx.session', $1, true), set_config('ctx.subagent', '', true), set_config('ctx.route', $2, true)", [session, route]);
      const out = await fn((sql, params = []) => db.query(sql, params));
      await db.query(`release savepoint ${sp}`);
      return out;
    } catch (e) {
      try {
        await db.query(`rollback to savepoint ${sp}`);
      } catch (e2) {
        // The transaction can't go on (the connection dropped, or the server ended it): nothing of it is kept.
        state.broken = Object.assign(new Error(`the store stopped answering: ${e2.message}`), { fatal: true });
        throw state.broken;
      }
      throw e;
    }
  };
  return { run, state };
}

const result = (name, status, lines = []) => ({ name, status, lines });

// The dry run's report.json must be a PASS for this very plan.
export function dryRunProblem(plan, report) {
  if (!report) return 'no dry-run report given (--dry-run-report report.json)';
  if (report.plan_sha256 !== planHash(plan)) return 'the dry-run report is for another version of the plan; run the dry run on this one';
  if (report.overall !== 'PASS') return `the dry run of this plan did not pass (${report.overall}); the real run waits for a PASS`;
  return null;
}

// The real run. db: { query(sql, params) -> rows } on ONE connection (a PGlite store, or a pg client).
// Returns { overall: 'COMMITTED' | 'ROLLED BACK' | 'REFUSED', batch, checks, outcomes }.
export async function realImport({ db, plan, sourcesRoot, dryRunReport, session = 'STEP5-IMPORT', note = null }) {
  const checks = [];
  const refused = (why) => ({ overall: 'REFUSED', batch: null, checks: [...checks, result('Before the import', 'FAIL', [why])], outcomes: [] });
  const shape = planShapeProblems(plan);
  if (shape.length) return refused('the import list itself: ' + shape.join('; '));
  const dr = dryRunProblem(plan, dryRunReport);
  if (dr) return refused(dr);
  const hash = planHash(plan);
  const project = plan.project.id;

  await db.query('begin');
  let done = false;
  const rollback = async (overall, extra) => {
    if (!done) { done = true; await db.query('rollback').catch(() => {}); }
    return { overall, ...extra };
  };
  try {
    const { run, state } = txRunner(db);
    const enrolled = await run(null, async (q) => (await q("select 1 from ctx.records where id = $1 and kind = 'project'", [project])).length > 0);
    if (!enrolled) return await rollback('REFUSED', { batch: null, outcomes: [], checks: [result('Before the import', 'FAIL', [`${project} is not enrolled in this store; the real enrolment waits for his own answer`])] });

    let batch;
    try {
      batch = (await run(CC, async (q) => (await q('select ctx.begin_import($1, $2, $3) as b', [project, hash, note]))[0].b, { session })).batch;
    } catch (e) {
      if (e.fatal) throw e;
      return await rollback('REFUSED', { batch: null, outcomes: [], checks: [result('Before the import', 'FAIL', [e.message])] });
    }
    checks.push(result('The batch', 'PASS', [`${batch}: plan ${hash.slice(0, 12)}, one transaction`]));

    const before = Object.fromEntries((await run(null, (q) => q('select kind, count(*)::int as n from ctx.records where project = $1 group by kind', [project]))).map((r) => [r.kind, r.n]));
    const allowed = new Set((await run(null, (q) => q('select lower(email) as e from ctx.v7_allowed_emails'))).map((r) => r.e));
    const { outcomes, lines } = await runImport(run, plan, { session });
    if (state.broken) throw state.broken;

    checks.push(checkImport(outcomes));
    checks.push(await checkQuotes(run, project, sourcesRoot));
    checks.push(await checkCounts(run, plan, outcomes, before, lines));
    checks.push(await checkContacts(run, plan, outcomes, allowed));

    // The batch is exactly what landed: every record the run added, and nothing else.
    const added = new Set([...outcomes.filter((o) => o.status === 'landed').map((o) => o.id),
                           ...[...lines.values()].filter((l) => l.id).map((l) => l.id)]);
    const inBatch = new Set((await run(null, (q) => q('select record_id from ctx.import_batch_records where batch = $1', [batch]))).map((r) => r.record_id));
    const missing = [...added].filter((id) => !inBatch.has(id));
    const extra = [...inBatch].filter((id) => !added.has(id));
    checks.push(result('The batch holds exactly what landed', missing.length || extra.length ? 'FAIL' : 'PASS',
      missing.length || extra.length ? [...missing.map((id) => `${id} landed but is not in the batch`), ...extra.map((id) => `${id} is in the batch but the run did not add it`)]
        : [`${inBatch.size} records`]));

    if (checks.some((c) => c.status === 'FAIL' || c.status === 'PENDING')) {
      return await rollback('ROLLED BACK', { batch, checks, outcomes, note: 'nothing was kept: the store is as it was before the run' });
    }
    await db.query('commit');
    done = true;
    return { overall: 'COMMITTED', batch, checks, outcomes };
  } catch (e) {
    checks.push(result('The run stopped', 'FAIL', [e.message]));
    return await rollback('ROLLED BACK', { batch: null, checks, outcomes: [], note: 'nothing was kept: the transaction never committed' });
  }
}

export function importReportMarkdown(plan, res, { store }) {
  const L = [`# Step 5 import: ${plan.project.id} (${plan.project.name})`, '', `**${res.overall}**${res.batch ? ` (batch ${res.batch})` : ''}`, '',
    `Run ${new Date().toISOString()} into ${store}, as one transaction.`, ''];
  if (res.overall === 'COMMITTED') L.push(`Every record landed and every check passed, so it was committed. To withdraw it as one: \`node scripts/ctx_undo_import.mjs --batch ${res.batch} --why "..."\`.`, '');
  else if (res.overall === 'ROLLED BACK') L.push('Nothing was kept: the store is as it was before the run.', '');
  else L.push('Nothing was written.', '');
  for (const c of res.checks) {
    L.push(`## ${c.status}: ${c.name}`, '');
    for (const l of c.lines) L.push(`- ${l}`);
    L.push('');
  }
  return L.join('\n');
}
