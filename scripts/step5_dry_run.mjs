#!/usr/bin/env node
// Build step 5's rehearsal: a project's import, run into a local PGlite store with the move's own checks.
// Never touches the live store: it starts from a fresh store made from this repo's migrations, or from a backup
// file restored into one (--from-backup), and writes only the reports.
//
//   node scripts/step5_dry_run.mjs --plan PLAN.json --sources DIR --out-dir DIR
//        [--from-backup BACKUP.json] [--verdicts VERDICTS.json] [--deny-terms FILE] [--allowed-emails a@x,b@y]
//        [--keep-store DIR]
//
// --plan        the import list, format ctx-import-plan/1 (example: test/fixtures/step5/plan.json)
// --sources     the folder the plan's source files are named from (the quote check reads each line there)
// --from-backup start from a copy of the live store (a ctx-backup/1 file) instead of an empty one, so the
//               rehearsal meets what is already there: the question cap, the counters, the CTX project
// --verdicts    the meaning check's answers from a fresh subagent (format ctx-meaning-verdicts/1)
// --deny-terms  a local file of terms that must not move (one per line): paid-work markers, a private library's
//               labels. Read here only; the report names item keys, never the terms.
// --keep-store  also keep the rehearsal's store in this folder, to look at by hand
//
// Exit code: 0 PASS, 1 FAIL, 2 usage or refused, 3 NOT READY (the meaning check waits on its verdicts).

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { freshStore, storeFromBackup, dumpStore, fromPGlite, restoreCheck, trackedPathProblem, writeFileAtomic, FORMAT, checkIntegrity } from './lib/store_io.mjs';
import {
  planShapeProblems, planHash, enrolStandIn, runImport, checkImport, checkQuotes, checkCounts, checkContacts,
  checkDenyTerms, meaningSample, meaningSheet, checkMeaning, PLAN_FORMAT,
} from './lib/import_plan.mjs';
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
  console.error('Usage: see the top of scripts/step5_dry_run.mjs');
  process.exit(2);
}

function runner(pg) {
  return (role, fn, { session = 'STEP5-DRY-RUN', route = 'mcp' } = {}) => pg.transaction(async (tx) => {
    if (role) await tx.query(`set local role ${role}`);
    await tx.query("select set_config('ctx.session', $1, true), set_config('ctx.subagent', '', true), set_config('ctx.route', $2, true)", [session, route]);
    return fn(async (sql, params = []) => (await tx.query(sql, params)).rows);
  });
}

export async function dryRun({ plan, sourcesRoot, backup = null, verdicts = null, denyTerms = null, allowedEmails = [], keepStore = null }) {
  const checks = [];
  const shape = planShapeProblems(plan);
  if (shape.length) {
    checks.push({ name: 'The import list itself', status: 'FAIL', lines: shape });
    return { overall: 'FAIL', checks, outcomes: [], sample: null };
  }
  checks.push({ name: 'The import list itself', status: 'PASS', lines: [`${plan.items.length} items from ${plan.sources.length} old stores; plan ${planHash(plan).slice(0, 12)}`] });
  if (backup) {
    const p = checkIntegrity(backup);
    if (p.length) throw new Error('the backup file is not whole: ' + p.join('; '));
  }
  // From a backup: the store as the backup had it, then this repo's later migrations run over it (as the move
  // would find the live store once they are pushed).
  const { pg, later } = backup ? await storeFromBackup(backup, { dataDir: keepStore || undefined, migrate: true })
    : { pg: await freshStore(keepStore || undefined), later: [] };
  if (later.length) checks.push({ name: 'Migrations run after the restore', status: 'NOTE', lines: [`${later.join(', ')}: in this repo but not yet in the store the backup came from`] });
  try {
    const run = runner(pg);
    const enrol = await enrolStandIn(run, plan.project);
    const before = Object.fromEntries((await run(null, (q) => q('select kind, count(*)::int as n from ctx.records where project = $1 group by kind', [plan.project.id]))).map((r) => [r.kind, r.n]));
    const storeAllowed = (await run(null, (q) => q('select lower(email) as e from ctx.v7_allowed_emails'))).map((r) => r.e);
    const allowed = new Set([...allowedEmails.map((e) => e.toLowerCase()), ...storeAllowed]);
    const { outcomes, lines } = await runImport(run, plan, { allowedEmails });
    checks.push(checkImport(outcomes));
    checks.push(await checkQuotes(run, plan.project.id, sourcesRoot));
    checks.push(await checkCounts(run, plan, outcomes, before, lines));
    checks.push(await checkContacts(run, plan, outcomes, allowed));
    checks.push(checkDenyTerms(plan, denyTerms));
    const sample = meaningSample(plan, outcomes);
    sample.sheet = await meaningSheet(run, plan, sample);
    checks.push(checkMeaning(sample, verdicts));
    const after = await dumpStore(fromPGlite(pg));
    const rc = await restoreCheck(after);
    checks.push({ name: 'The store after the import backs up and restores', status: rc.ok ? 'PASS' : 'FAIL',
      lines: rc.ok ? [`${after.totals.rows} rows restore row for row`] : rc.problems });
    if (enrol.already === false) checks.unshift({ name: 'Enrolment', status: 'NOTE', lines: [`${plan.project.id} was enrolled in the throwaway store with a stand-in for his yes; the real enrolment waits for his own answer`] });
    const statuses = checks.map((c) => c.status);
    const overall = statuses.includes('FAIL') ? 'FAIL' : statuses.includes('PENDING') ? 'NOT READY' : 'PASS';
    return { overall, checks, outcomes, sample };
  } finally {
    await pg.close();
  }
}

export function reportMarkdown(plan, res, { startedFrom }) {
  const L = [`# Step 5 dry run: ${plan.project.id} (${plan.project.name})`, '', `**${res.overall}**`, '',
    `Run ${new Date().toISOString()} into a local store (${startedFrom}); the live store was not touched.`, ''];
  for (const c of res.checks) {
    L.push(`## ${c.status}: ${c.name}`, '');
    for (const l of c.lines) L.push(`- ${l}`);
    L.push('');
  }
  return L.join('\n');
}

async function main() {
  const a = args(process.argv.slice(2));
  if (a.bad) usage(`unexpected ${a.bad}`);
  if (!a.plan || !a['out-dir']) usage('give --plan PLAN.json and --out-dir DIR');
  const bad = trackedPathProblem(join(a['out-dir'], 'report.md'));
  if (bad) usage(`Refused: ${bad}. The reports hold his words.`);
  if (!a.sources) console.log('No --sources folder: the quote check cannot read the source files, so it will FAIL.');
  const plan = JSON.parse(readFileSync(a.plan, 'utf8'));
  if (plan.format !== PLAN_FORMAT) usage(`${a.plan} is not a ${PLAN_FORMAT} file`);
  let backup = null;
  if (a['from-backup']) {
    backup = JSON.parse(readFileSync(a['from-backup'], 'utf8'));
    if (backup.format !== FORMAT) usage(`${a['from-backup']} is not a ${FORMAT} file`);
  }
  const verdicts = a.verdicts ? JSON.parse(readFileSync(a.verdicts, 'utf8')) : null;
  const denyTerms = a['deny-terms'] ? readFileSync(a['deny-terms'], 'utf8').split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#')) : null;
  const allowedEmails = a['allowed-emails'] ? a['allowed-emails'].split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (a['keep-store'] && existsSync(a['keep-store'])) usage(`--keep-store ${a['keep-store']} already exists; give a new folder`);
  const res = await dryRun({ plan, sourcesRoot: a.sources ? resolve(a.sources) : null, backup, verdicts, denyTerms, allowedEmails, keepStore: a['keep-store'] || null });
  const startedFrom = backup ? `restored from ${resolve(a['from-backup'])}` : 'a fresh store made from this repo\'s migrations';
  const md = reportMarkdown(plan, res, { startedFrom });
  writeFileAtomic(join(a['out-dir'], 'report.md'), md);
  writeFileAtomic(join(a['out-dir'], 'report.json'), JSON.stringify({ overall: res.overall, plan_sha256: planHash(plan), checks: res.checks, outcomes: res.outcomes }, null, 2));
  if (res.sample?.sheet) writeFileAtomic(join(a['out-dir'], 'meaning-sample.md'), res.sample.sheet);
  console.log(`Step 5 dry run of ${plan.project.id}: ${res.overall}`);
  for (const c of res.checks) console.log(`  ${c.status.padEnd(8)} ${c.name}: ${c.lines[0] || ''}`);
  console.log(`Reports in ${resolve(a['out-dir'])} (report.md, report.json${res.sample?.sheet ? ', meaning-sample.md' : ''}).`);
  return res.overall === 'PASS' ? 0 : res.overall === 'NOT READY' ? 3 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => { console.error('FAIL: ' + e.message); process.exit(1); });
}
