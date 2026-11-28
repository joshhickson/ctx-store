#!/usr/bin/env node
// Withdraws one import batch as a whole, deleting nothing (20261126120100_ctx_withdraw_import.sql).
//
//   node scripts/ctx_undo_import.mjs --list (--store-dir DIR | --url-env ENV_NAME)
//   node scripts/ctx_undo_import.mjs --batch TS-IMPORT-1 --why "why it comes out" (--store-dir DIR | --url-env ENV_NAME)
//        [--session ID]
//
// --list      the import batches in the store: project, when, how many records, and whether withdrawn
// --batch     the batch to withdraw (step5_import.mjs printed it)
// --why       why it is withdrawn; kept with the withdrawal, with who did it and when
// --store-dir a local PGlite store (a rehearsal, or a test)
// --url-env   the name of an environment variable holding the store's connection string. It must connect as the
//             admin user: the person withdraws any import this way. Uses the `pg` package (npm install first).
//             (A session takes back an import its own lane ran with the door's withdraw_import tool instead.)
//
// Every record of the batch reads as withdrawn, superseded, dropped, retracted or retired from then on (a new
// version; the earlier ones stay), its old IDs stop resolving, and the same plan can be imported again.
// Exit code: 0 withdrawn (or listed), 1 refused, 2 usage.

import { resolve } from 'node:path';
import { openPGliteDir, openUrlFromEnv } from './lib/store_io.mjs';
import { fileURLToPath } from 'node:url';

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) return { bad: argv[i] };
    if (argv[i] === '--list') { out.list = true; continue; }
    out[argv[i].slice(2)] = argv[++i];
  }
  return out;
}

function usage(msg) {
  console.error(msg);
  console.error('Usage: see the top of scripts/ctx_undo_import.mjs');
  process.exit(2);
}

export async function listBatches(db) {
  return db.query(`select b.id, b.project, b.started_at, b.by_agent, b.note,
                          (select count(*)::int from ctx.import_batch_records r where r.batch = b.id) as records,
                          w.at as withdrawn_at, w.why
                     from ctx.import_batches b left join ctx.import_withdrawals w on w.batch = b.id
                    order by b.started_at`);
}

// One transaction, as the admin user (role none: the user that connected).
export async function withdrawBatch(db, batch, why, { session = 'CTX-UNDO-IMPORT' } = {}) {
  await db.query('begin');
  try {
    await db.query("select set_config('ctx.session', $1, true), set_config('ctx.subagent', '', true), set_config('ctx.route', 'mcp', true)", [session]);
    const [{ r }] = await db.query('select ctx.withdraw_import($1, $2) as r', [batch, why]);
    await db.query('commit');
    return r;
  } catch (e) {
    await db.query('rollback').catch(() => {});
    throw e;
  }
}

async function main() {
  const a = args(process.argv.slice(2));
  if (a.bad) usage(`unexpected ${a.bad}`);
  if (!!a['store-dir'] === !!a['url-env']) usage('give one store: --store-dir DIR or --url-env ENV_NAME');
  if (!a.list && (!a.batch || !a.why)) usage('give --batch ID and --why TEXT, or --list');
  const db = a['store-dir'] ? await openPGliteDir(a['store-dir']) : await openUrlFromEnv(a['url-env'], { appName: 'ctx undo import' });
  try {
    if (a.list) {
      const rows = await listBatches(db);
      if (!rows.length) console.log('No import batches in this store.');
      for (const b of rows) {
        console.log(`${b.id}  ${b.project}  ${new Date(b.started_at).toISOString()}  ${b.records} records  by ${b.by_agent}`
          + (b.withdrawn_at ? `  WITHDRAWN ${new Date(b.withdrawn_at).toISOString()}: ${b.why}` : ''));
      }
      return 0;
    }
    let r;
    try {
      r = await withdrawBatch(db, a.batch, a.why, { session: a.session || 'CTX-UNDO-IMPORT' });
    } catch (e) {
      console.log(`Refused: ${e.message}. Nothing changed.`);
      return 1;
    }
    console.log(`Withdrew ${r.batch} (${r.project}): ${r.withdrawn} records now out of play, ${r.already_out} already were, `
      + `${r.hidden_written_once} written-once records (source lines, answers, checks) left out of the current views.`);
    if (r.answered_questions_kept.length) console.log(`  Left as they are, answered by him since the import: ${r.answered_questions_kept.join(', ')}`);
    if (r.edited_since_import.length) console.log(`  Changed since the import, withdrawn anyway: ${r.edited_since_import.join(', ')}`);
    if (r.pointing_in_from_outside.length) console.log(`  Records outside the batch that quote or link to it, left as they are: ${r.pointing_in_from_outside.join(', ')}`);
    return 0;
  } finally {
    await db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error('FAIL: ' + e.message); process.exit(2); });
}
