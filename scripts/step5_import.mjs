#!/usr/bin/env node
// Build step 5's real run: one project's import into a store, all or nothing (scripts/lib/import_run.mjs).
//
//   node scripts/step5_import.mjs --plan PLAN.json --sources DIR --dry-run-report DRYRUN/report.json --out-dir DIR
//        (--store-dir PGLITE_DIR | --url-env ENV_NAME) [--session ID] [--note TEXT]
//
// --dry-run-report  the dry run's report.json for this very plan; the run refuses unless it says PASS
// --store-dir       a local PGlite store (a rehearsal, or a test)
// --url-env         the name of an environment variable holding the store's connection string (the live store).
//                   Uses the `pg` package (npm install first).
// --session         the session id the records carry (default STEP5-IMPORT)
// --note            a line kept with the batch (why this run)
//
// Take a backup first (scripts/ctx_backup.mjs). Exit code: 0 COMMITTED, 1 ROLLED BACK, 2 usage or REFUSED.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openPGliteDir, openUrlFromEnv, trackedPathProblem, writeFileAtomic } from './lib/store_io.mjs';
import { PLAN_FORMAT, planHash } from './lib/import_plan.mjs';
import { realImport, importReportMarkdown } from './lib/import_run.mjs';
import { fileURLToPath } from 'node:url';

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) return { bad: argv[i] };
    out[argv[i].slice(2)] = argv[++i];
  }
  return out;
}

function usage(msg) {
  console.error(msg);
  console.error('Usage: see the top of scripts/step5_import.mjs');
  process.exit(2);
}

async function main() {
  const a = args(process.argv.slice(2));
  if (a.bad) usage(`unexpected ${a.bad}`);
  if (!a.plan || !a['out-dir'] || !a['dry-run-report']) usage('give --plan PLAN.json, --dry-run-report report.json and --out-dir DIR');
  if (!a.sources) usage('give --sources DIR: the quote check reads each source line there');
  if (!!a['store-dir'] === !!a['url-env']) usage('give one store: --store-dir DIR or --url-env ENV_NAME');
  const bad = trackedPathProblem(join(a['out-dir'], 'report.md'));
  if (bad) usage(`Refused: ${bad}. The reports hold his words.`);
  const plan = JSON.parse(readFileSync(a.plan, 'utf8'));
  if (plan.format !== PLAN_FORMAT) usage(`${a.plan} is not a ${PLAN_FORMAT} file`);
  const dryRunReport = JSON.parse(readFileSync(a['dry-run-report'], 'utf8'));
  const db = a['store-dir'] ? await openPGliteDir(a['store-dir']) : await openUrlFromEnv(a['url-env'], { appName: 'ctx step 5 import' });
  let res;
  try {
    res = await realImport({ db, plan, sourcesRoot: resolve(a.sources), dryRunReport, session: a.session || 'STEP5-IMPORT', note: a.note || null });
  } finally {
    await db.close();
  }
  writeFileAtomic(join(a['out-dir'], 'report.md'), importReportMarkdown(plan, res, { store: db.label }));
  writeFileAtomic(join(a['out-dir'], 'report.json'), JSON.stringify({ overall: res.overall, batch: res.batch, plan_sha256: planHash(plan), checks: res.checks, outcomes: res.outcomes }, null, 2));
  console.log(`Step 5 import of ${plan.project.id}: ${res.overall}${res.batch ? ` (batch ${res.batch})` : ''}`);
  for (const c of res.checks) console.log(`  ${c.status.padEnd(8)} ${c.name}: ${c.lines[0] || ''}`);
  if (res.overall !== 'COMMITTED') console.log('  Nothing was kept.');
  return res.overall === 'COMMITTED' ? 0 : res.overall === 'ROLLED BACK' ? 1 : 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error('FAIL: ' + e.message); process.exit(1); });
}
