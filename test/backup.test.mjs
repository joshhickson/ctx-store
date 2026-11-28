// The backup before build step 5, its restore check, and plan B 1.10's `ctx export`. Sample data only.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  freshStore, dumpStore, fromPGlite, restoreCheck, restoreInto, checkIntegrity, compareBackups, fromSqlDump,
  trackedPathProblem, projectRecords, exportMarkdown, exportJsonl, hashRows, pacificMidnight, fromSnapshot,
} from '../scripts/lib/store_io.mjs';
import { seedSample, pgliteRunner } from './fixtures/seed_sample.mjs';
import { repoFromRemote } from '../scripts/lib/export_targets.mjs';
import { fileURLToPath } from 'node:url';

const clone = (x) => JSON.parse(JSON.stringify(x));
const CLI = fileURLToPath(new URL('../scripts/ctx_backup.mjs', import.meta.url));

describe('The backup before step 5, and its restore check', () => {
  let b;
  let ids;
  before(async () => {
    const pg = await freshStore();
    ids = await seedSample(pgliteRunner(pg));
    b = await dumpStore(fromPGlite(pg));
    await pg.close();
  });

  it('reads every table of schema ctx, with counts and a hash per table', () => {
    assert.equal(b.format, 'ctx-backup/1');
    for (const t of ['records', 'words_v', 'rules_v', 'decisions_v', 'aliases', 'counters', 'deliveries', 'refusals',
                     'guard_events', 'audit_runs', 'kinds', 'lanes']) {
      assert.ok(b.tables[t], `missing ${t}`);
      assert.equal(b.tables[t].count, b.tables[t].rows.length);
      assert.equal(b.tables[t].sha256, hashRows(b.tables[t].rows));
    }
    assert.equal(b.tables.decisions_v.count, 2, 'both versions of the edited decision');
    assert.deepEqual(checkIntegrity(b), []);
  });

  it('restores into a fresh store row for row', async () => {
    const r = await restoreCheck(b);
    assert.equal(r.ok, true, r.problems.join('; '));
  });

  it('the restored store keeps working: its write checks hold, and new IDs follow on from the old ones', async () => {
    const r = await restoreCheck(b, { keep: true });
    const pg = r.store;
    try {
      const run = pgliteRunner(pg);
      const next = await run('ctx_claude_code', async (q) => (await q("select ctx.add('note', $1::jsonb) as r",
        [JSON.stringify({ project: 'SMP', text: 'One more sample note.' })]))[0].r);
      assert.equal(next.id, 'SMP-N-0002');
      await assert.rejects(run('ctx_claude_code', (q) => q("select ctx.update($1, 1, '{\"text\":\"x\"}'::jsonb)", [ids.decision])), /V9/);
      await assert.rejects(pg.query(`delete from ctx.records where id = '${ids.note}'`), /V9/);
    } finally {
      await pg.close();
    }
  });

  it('catches a file that was edited or cut short', async () => {
    const edited = clone(b);
    edited.tables.words_v.rows[0].text = 'Something else.';
    assert.match(checkIntegrity(edited).join(), /words_v: the rows don't match/);
    assert.equal((await restoreCheck(edited)).ok, false);
    const cut = clone(b);
    cut.tables.records.rows.pop();
    assert.match(checkIntegrity(cut).join(), /records: \d+ rows, but the file says/);
  });

  it('refuses a backup whose tables or columns differ from this repo\'s migrations (a store on other migrations)', async () => {
    const other = clone(b);
    other.tables.rules_v.columns = other.tables.rules_v.columns.filter((c) => c.name !== 'review_on');
    const r = await restoreCheck(other);
    assert.equal(r.ok, false);
    assert.equal(r.stage, 'shape');
    assert.match(r.problems.join(), /rules_v: its columns differ/);
    const extra = clone(b);
    extra.tables.something_new = { columns: [], rows: [], count: 0, sha256: hashRows([]) };
    assert.match((await restoreCheck(extra)).problems.join(), /something_new is in the backup but not/);
  });

  it('compares two backups and names what differs', async () => {
    assert.deepEqual(compareBackups(b, clone(b)), []);
    const pg = await freshStore();
    await restoreInto(pg, b);
    await pgliteRunner(pg)('ctx_claude_code', (q) => q("select ctx.add('note', $1::jsonb)", [JSON.stringify({ project: 'SMP', text: 'Later.' })]));
    const later = await dumpStore(fromPGlite(pg));
    await pg.close();
    const d = compareBackups(b, later).join('; ');
    assert.match(d, /notes_v: 1 rows against 2/);
    assert.match(d, /records: \d+ rows against \d+/);
  });

  it('turns a pg_dump data dump (INSERT form) into the same backup, checking every row loaded', async () => {
    // test/fixtures/sample-pg_dump-data.sql: pg_dump 16 --data-only --schema=ctx --column-inserts of the same
    // sample, seeded into a stand-in Postgres 16 (not Supabase).
    const sql = readFileSync(new URL('./fixtures/sample-pg_dump-data.sql', import.meta.url), 'utf8');
    const { backup, problems } = await fromSqlDump(sql);
    assert.deepEqual(problems, []);
    assert.equal(backup.totals.rows, 67);
    assert.equal(backup.tables.words_v.count, 2);
    assert.equal((await restoreCheck(backup)).ok, true);
    await assert.rejects(fromSqlDump(sql.replace(/^INSERT INTO ctx\.kinds/m, 'COPY ctx.kinds FROM stdin;\nINSERT INTO ctx.kinds')), /COPY/);
    await assert.rejects(fromSqlDump('\\connect other\n' + sql), /psql commands/);
    const short = sql.replace(/^INSERT INTO ctx\.notes_v[^\n]*\n/m, '');
    const r = await fromSqlDump(short);
    assert.equal(r.backup.tables.notes_v.count, 0);
  });

  it('turns a snapshot read through the Supabase connector into the same backup', async () => {
    // The connector's snapshot: rows as to_jsonb, no hashes, types or sequence values; timestamps as Postgres
    // prints them.
    const pgText = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?\+00:00$/.test(v) ? v.replace('T', ' ').replace('+00:00', '+00') : v);
    const snap = { taken_at: b.made_at, migrations: [{ version: '1', name: 'sample', statements: [] }], cron_jobs: [], tables: {} };
    for (const [n, t] of Object.entries(b.tables)) snap.tables[n] = t.rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, pgText(v)])));
    const pg = await freshStore();
    snap.functions = (await pg.query("select p.proname as name, pg_get_functiondef(p.oid) as def from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ctx' and p.prokind = 'f'")).rows;
    await pg.close();
    const r = await fromSnapshot(snap);
    assert.deepEqual(r.problems, []);
    assert.match(r.notes.join(), /all \d+ of the live store's match/);
    assert.deepEqual(compareBackups(b, { ...r.backup }), []);
    assert.equal((await restoreCheck(r.backup)).ok, true);
    const lost = clone(snap);
    delete lost.tables.notes_v;
    assert.match((await fromSnapshot(lost)).problems.join(), /notes_v is missing from the snapshot/);
    const changed = clone(snap);
    const f = changed.functions.find((x) => /\bbegin\b/.test(x.def));
    f.def = f.def.replace(/\bbegin\b/, 'begin perform 1;');
    assert.match((await fromSnapshot(changed)).notes.join(), /differ from this repo's migrations/);
  });

  it('never writes a backup or export where git would commit it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-guard-'));
    spawnSync('git', ['init', '-q', dir]);
    writeFileSync(join(dir, '.gitignore'), 'backups/\n');
    assert.match(trackedPathProblem(join(dir, 'b.json')), /git would not ignore it/);
    assert.equal(trackedPathProblem(join(dir, 'backups', 'b.json')), null);
    assert.equal(trackedPathProblem(join(mkdtempSync(join(tmpdir(), 'ctx-plain-')), 'b.json')), null);
    const r = spawnSync(process.execPath, [CLI, 'dump', '--pglite', join(dir, 'nostore'), '--out', join(dir, 'b.json')], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /Refused/);
    assert.equal(existsSync(join(dir, 'b.json')), false);
  });
});

describe('ctx export (plan B 1.10)', () => {
  let b;
  before(async () => {
    const pg = await freshStore();
    await seedSample(pgliteRunner(pg));
    b = await dumpStore(fromPGlite(pg));
    await pg.close();
  });

  it('gives every record of the project with every version, its old IDs and links', () => {
    const res = projectRecords(b, 'SMP');
    assert.deepEqual(res.counts, { project: 1, words: 1, rule: 1, decision: 1, task: 1, note: 1, link: 1 });
    const d = res.records.find((r) => r.kind === 'decision');
    assert.equal(d.versions.length, 2);
    assert.deepEqual(d.aliases, ['sample-ledger D7']);
    assert.equal(d.links.length, 1);
    assert.ok(!res.records.some((r) => r.project !== 'SMP'));
    const md = exportMarkdown(b, 'SMP', null, res);
    assert.match(md, /SMP-D-0001\*\* \(proposed, version 2\): Use the north bed/);
    assert.match(md, /SMP-T-0001 serves SMP-D-0001/);
    assert.equal(exportJsonl(res.records).trim().split('\n').length, 7);
  });

  it('--since keeps only records made on or after that day, US Pacific', () => {
    assert.equal(pacificMidnight('2026-11-26').toISOString(), '2026-11-26T08:00:00.000Z');
    assert.equal(pacificMidnight('2026-07-01').toISOString(), '2026-07-01T07:00:00.000Z');
    const made = new Date(b.tables.records.rows[0].created_at);
    const dayAfter = new Date(made.getTime() + 2 * 86400000).toISOString().slice(0, 10);
    assert.equal(projectRecords(b, 'SMP', dayAfter).records.length, 0);
    assert.equal(projectRecords(b, 'SMP', '2020-01-01').records.length, 7);
  });

  it('the command writes a dated .md and .jsonl outside git, and sends a repo folder to --to-repos', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-export-'));
    const file = join(dir, 'backup.json');
    writeFileSync(file, JSON.stringify(b));
    const out = join(dir, 'out');
    const r = spawnSync(process.execPath, [CLI, 'export', '--from', file, '--project', 'SMP', '--out-dir', out], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Exported 7 records of SMP/);
    const day = b.made_at.slice(0, 10);
    assert.ok(existsSync(join(out, `ctx-export-SMP-${day}.md`)));
    assert.ok(existsSync(join(out, `ctx-export-SMP-${day}.jsonl`)));
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    spawnSync('git', ['init', '-q', repo]);
    const refused = spawnSync(process.execPath, [CLI, 'export', '--from', file, '--project', 'SMP', '--out-dir', repo], { encoding: 'utf8' });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /only through --to-repos, which checks that the repo is private/);
  });

  it('--to-repos writes into each private target, a public repo\'s paired private repo, and nowhere if any target fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-targets-'));
    const file = join(dir, 'backup.json');
    writeFileSync(file, JSON.stringify(b));
    const clone = (name, remote) => {
      const p = join(dir, 'dev', name);
      mkdirSync(p, { recursive: true });
      spawnSync('git', ['init', '-q', p]);
      spawnSync('git', ['-C', p, 'remote', 'add', 'origin', remote]);
      return p;
    };
    clone('garden', 'https://github.com/sample/garden.git');
    clone('shed', 'git@github.com:sample/shed.git');
    const pair = clone('shed-private', 'https://github.com/sample/shed-private');
    clone('fence', 'https://github.com/sample/fence.git');
    const vis = join(dir, 'visibility.json');
    writeFileSync(vis, JSON.stringify({ 'sample/garden': 'private', 'sample/shed': 'public', 'sample/shed-private': 'private', 'sample/fence': 'public' }));
    const targets = (entries) => {
      const t = join(dir, `targets-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(t, JSON.stringify({ format: 'ctx-export-targets/1', root: join(dir, 'dev'), subdir: 'ctx-exports', projects: { SMP: entries } }));
      return t;
    };
    const env = { ...process.env, CTX_EXPORT_VISIBILITY_FILE: vis };
    const run = (t) => spawnSync(process.execPath, [CLI, 'export', '--from', file, '--project', 'SMP', '--to-repos', '--targets', t], { encoding: 'utf8', env });
    const day = b.made_at.slice(0, 10);
    const good = run(targets([{ repo: 'sample/garden' }, { repo: 'sample/shed', export_repo: 'sample/shed-private' }]));
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.ok(existsSync(join(dir, 'dev', 'garden', 'ctx-exports', `ctx-export-SMP-${day}.md`)));
    assert.ok(existsSync(join(pair, 'ctx-exports', `ctx-export-SMP-${day}.jsonl`)));
    assert.ok(!existsSync(join(dir, 'dev', 'shed', 'ctx-exports')), 'nothing in the public repo');
    assert.match(good.stdout, /Nothing was committed or pushed/);
    const pub = run(targets([{ repo: 'sample/garden', path: join(dir, 'dev', 'garden-two') }, { repo: 'sample/fence' }]));
    assert.equal(pub.status, 1);
    assert.match(pub.stdout, /sample\/fence is public: it needs a paired private repo/);
    assert.match(pub.stdout, /no local folder for sample\/garden/);
    const toPublic = run(targets([{ repo: 'sample/garden', export_repo: 'sample/fence' }]));
    assert.match(toPublic.stdout, /an export never goes into a public repo/);
    const wrongClone = run(targets([{ repo: 'sample/garden', path: join(dir, 'dev', 'fence') }]));
    assert.match(wrongClone.stdout, /is not a clone of sample\/garden/);
    const unknown = run(targets([{ repo: 'sample/unknown', path: join(dir, 'dev', 'garden') }]));
    assert.match(unknown.stdout, /couldn't tell whether sample\/unknown is private/);
  });

  it('reads the repo from a GitHub remote in https or ssh form', () => {
    assert.equal(repoFromRemote('https://github.com/sample/garden.git'), 'sample/garden');
    assert.equal(repoFromRemote('git@github.com:sample/shed-private'), 'sample/shed-private');
    assert.equal(repoFromRemote('https://gitlab.com/sample/garden.git'), null);
  });
});
