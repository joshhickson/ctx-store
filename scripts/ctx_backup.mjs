#!/usr/bin/env node
// The store's backup, its restore check, and plan B 1.10's `ctx export`. Reads only; writes files only where told,
// never into a folder git would commit, and never into the store it reads.
//
//   node scripts/ctx_backup.mjs dump   (--url-env NAME | --pglite DIR) --out FILE [--no-check]
//   node scripts/ctx_backup.mjs check  FILE
//   node scripts/ctx_backup.mjs from-sql DUMP.sql --out FILE
//   node scripts/ctx_backup.mjs from-snapshot SNAPSHOT.json --out FILE
//   node scripts/ctx_backup.mjs export (--from FILE | --url-env NAME | --pglite DIR) --project CODE
//                                      [--since YYYY-MM-DD] (--out-dir DIR | --to-repos [--targets FILE])
//
// dump      Reads every table of schema ctx in one read-only transaction and writes a backup file (JSON), then
//           runs the restore check on it unless --no-check. --url-env names an environment variable that holds
//           the store's connection string (needs the `pg` package).
// check     The restore check: the file is whole, it loads into a fresh local store made from this repo's
//           migrations, and a fresh dump of that store matches the file row for row.
// from-sql  Turns a plain-SQL data dump of schema ctx (pg_dump or `supabase db dump`, --data-only, INSERT form)
//           into a backup file, checking that every row in the dump loaded; then runs the restore check.
// from-snapshot  Turns a snapshot read through the Supabase connector (see fromSnapshot in lib/store_io.mjs)
//           into a backup file: loads it into a fresh local store, checks every row came back the same, compares
//           the live store's functions with this repo's, then runs the restore check.
// export    Plan B 1.10: every record of one project (made since a date, or all), each with every version, its
//           old IDs and links, into a dated .md and .jsonl. --to-repos writes them into each of the project's repos
//           listed in export-targets.json, each only when that target is shown private (the owner's choice, 2026-11-26:
//           exports go into private repos, paired with a public repo where needed); if any target fails, nothing is
//           written. --out-dir writes to a folder outside git and refuses one inside a repo. Nothing is committed.
//
// Exit code: 0 when every check passes, 1 when one fails, 2 for a usage error.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTargets, resolveTargets } from './lib/export_targets.mjs';
import {
  openUrlFromEnv, openPGliteDir, dumpStore, restoreCheck, fromSqlDump, trackedPathProblem, writeFileAtomic,
  projectRecords, exportMarkdown, exportJsonl, checkIntegrity, fromSnapshot, FORMAT,
} from './lib/store_io.mjs';

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['no-check', 'to-repos'].includes(k)) out[k] = true;
      else out[k] = argv[++i];
    } else out._.push(a);
  }
  return out;
}

function usage(msg) {
  console.error(msg);
  console.error('Usage: see the top of scripts/ctx_backup.mjs');
  process.exit(2);
}

const say = (s = '') => console.log(s);

async function openSource(a) {
  if (a['url-env'] && a.pglite) usage('give --url-env or --pglite, not both');
  if (a['url-env']) return openUrlFromEnv(a['url-env']);
  if (a.pglite) return openPGliteDir(a.pglite);
  usage('say where to read: --url-env NAME (the live store) or --pglite DIR (a local store)');
}

function summary(b) {
  say(`  from: ${b.source}`);
  say(`  made: ${b.made_at} (UTC); Postgres ${b.server_version}`);
  say(`  ${b.totals.tables} tables, ${b.totals.rows} rows; records: ${b.tables.records?.count ?? 0}; his words (versions): ${b.tables.words_v?.count ?? 0}`);
  if (b.migrations) say(`  migrations the store lists: ${b.migrations.length} (newest ${b.migrations[b.migrations.length - 1] || 'none'})`);
  const rls = Object.entries(b.tables).filter(([, t]) => t.force_rls).map(([n]) => n);
  if (rls.length) say(`  WARNING: forced row-level security on ${rls.join(', ')}: rows the owner can't see would be missing`);
}

async function runCheck(b, label) {
  say(`Restore check of ${label}:`);
  const r = await restoreCheck(b);
  if (r.ok) {
    say(`  PASS: whole, and it restores into a fresh store made from this repo's migrations with every one of its ${b.totals.rows} rows the same.`);
  } else {
    say(`  FAIL (${r.stage}):`);
    for (const p of r.problems) say(`  - ${p}`);
  }
  return r.ok;
}

async function main() {
  const a = args(process.argv.slice(2));
  const cmd = a._[0];
  if (cmd === 'dump') {
    if (!a.out) usage('dump needs --out FILE');
    const bad = trackedPathProblem(a.out);
    if (bad) usage(`Refused: ${bad}. Nothing was read.`);
    const src = await openSource(a);
    let b;
    try {
      b = await dumpStore(src);
    } finally {
      await src.close();
    }
    const text = JSON.stringify(b);
    writeFileAtomic(a.out, text);
    say(`Backup written: ${resolve(a.out)} (${(text.length / 1024).toFixed(0)} KB)`);
    summary(b);
    if (a['no-check']) { say('Restore check skipped (--no-check). Run: node scripts/ctx_backup.mjs check ' + a.out); return 0; }
    return (await runCheck(b, a.out)) ? 0 : 1;
  }
  if (cmd === 'check') {
    const file = a._[1];
    if (!file) usage('check needs the backup file');
    let b;
    try { b = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { say(`FAIL: ${file} is not readable JSON (${e.message})`); return 1; }
    if (b.format !== FORMAT) { say(`FAIL: ${file} is not a ${FORMAT} file`); return 1; }
    summary(b);
    return (await runCheck(b, file)) ? 0 : 1;
  }
  if (cmd === 'from-sql') {
    const file = a._[1];
    if (!file || !a.out) usage('from-sql needs the dump file and --out FILE');
    const bad = trackedPathProblem(a.out);
    if (bad) usage(`Refused: ${bad}.`);
    const { backup, problems } = await fromSqlDump(readFileSync(file, 'utf8'));
    backup.source = `the SQL data dump ${resolve(file)}`;
    writeFileAtomic(a.out, JSON.stringify(backup));
    say(`Backup written from the SQL dump: ${resolve(a.out)}`);
    summary(backup);
    if (problems.length) {
      say('  FAIL: the dump did not load whole:');
      for (const p of problems) say(`  - ${p}`);
      return 1;
    }
    say(`  Every INSERT in the dump loaded (${backup.totals.rows} rows).`);
    return (await runCheck(backup, a.out)) ? 0 : 1;
  }
  if (cmd === 'from-snapshot') {
    const file = a._[1];
    if (!file || !a.out) usage('from-snapshot needs the snapshot file and --out FILE');
    const bad = trackedPathProblem(a.out);
    if (bad) usage(`Refused: ${bad}.`);
    const { backup, problems, notes } = await fromSnapshot(JSON.parse(readFileSync(file, 'utf8')));
    if (!backup) { say('FAIL: the snapshot does not fit this repo:'); problems.forEach((p) => say('  - ' + p)); return 1; }
    writeFileAtomic(a.out, JSON.stringify(backup));
    say(`Backup written from the snapshot: ${resolve(a.out)}`);
    summary(backup);
    say(`  sequences set from ${backup.sequences_from}`);
    for (const n of notes) say(`  ${n}`);
    if (problems.length) { say('  FAIL: the snapshot did not load the same:'); problems.forEach((p) => say('  - ' + p)); return 1; }
    say(`  Every row of the snapshot came back the same (${backup.totals.rows} rows).`);
    return (await runCheck(backup, a.out)) ? 0 : 1;
  }
  if (cmd === 'export') {
    if (!a.project || (!a['out-dir'] && !a['to-repos'])) usage('export needs --project CODE and --out-dir DIR or --to-repos');
    if (a['out-dir'] && a['to-repos']) usage('give --out-dir or --to-repos, not both');
    if (a.since && !/^\d{4}-\d{2}-\d{2}$/.test(a.since)) usage('--since is a date, YYYY-MM-DD (US Pacific)');
    let dirs;
    if (a['to-repos']) {
      const file = a.targets || join(dirname(fileURLToPath(import.meta.url)), '..', 'export-targets.json');
      const res = await resolveTargets(readTargets(file), a.project);
      const bad = res.filter((r) => !r.ok);
      if (bad.length) {
        say(`FAIL: not written anywhere, because ${bad.length} of ${res.length} targets can't take it:`);
        for (const r of bad) say(`  - ${r.repo}: ${r.reason}`);
        return 1;
      }
      dirs = res.map((r) => ({ dir: r.dir, note: `${r.target} (${r.private_by})` }));
    } else {
      const bad = trackedPathProblem(join(a['out-dir'], '.ctx-export-probe'));
      if (bad) usage(`Refused: ${bad}. An export goes into a git repo only through --to-repos, which checks that the repo is private.`);
      dirs = [{ dir: a['out-dir'], note: null }];
    }
    let b;
    if (a.from) {
      b = JSON.parse(readFileSync(a.from, 'utf8'));
      const p = checkIntegrity(b);
      if (p.length) { say('FAIL: the backup file is not whole:'); p.forEach((x) => say('  - ' + x)); return 1; }
    } else {
      const src = await openSource(a);
      try { b = await dumpStore(src); } finally { await src.close(); }
    }
    if (!(b.tables.projects_v?.rows || []).some((p) => p.id === a.project)) {
      say(`FAIL: no project ${a.project} in ${b.source}`);
      return 1;
    }
    const res = projectRecords(b, a.project, a.since || null);
    const day = b.made_at.slice(0, 10);
    const name = `ctx-export-${a.project}-${day}${a.since ? '-since-' + a.since : ''}`;
    const md = exportMarkdown(b, a.project, a.since, res);
    const jsonl = exportJsonl(res.records);
    say(`Exported ${res.records.length} records of ${a.project}${a.since ? ' made since ' + a.since : ''}:`);
    for (const [k, n] of Object.entries(res.counts).sort()) say(`  ${k}: ${n}`);
    for (const d of dirs) {
      writeFileAtomic(join(d.dir, name + '.md'), md);
      writeFileAtomic(join(d.dir, name + '.jsonl'), jsonl);
      say(`  ${resolve(d.dir, name + '.md')}${d.note ? ', into ' + d.note : ''}`);
      say(`  ${resolve(d.dir, name + '.jsonl')}`);
    }
    if (a['to-repos']) say('  Nothing was committed or pushed: commit them in each repo.');
    return 0;
  }
  usage(cmd ? `unknown command ${cmd}` : 'give a command: dump, check, from-sql or export');
}

main().then((code) => process.exit(code ?? 0), (e) => { console.error('FAIL: ' + e.message); process.exit(1); });
