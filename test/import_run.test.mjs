// Build step 5's real run: the import is one transaction, kept whole or not at all. Sample data only (the plan and
// sources in test/fixtures/step5 are neutral made-up text).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { freshStore, fromPGlite, dumpStore, compareBackups } from '../scripts/lib/store_io.mjs';
import { enrolStandIn, planHash } from '../scripts/lib/import_plan.mjs';
import { realImport } from '../scripts/lib/import_run.mjs';
import { pgliteRunner } from './fixtures/seed_sample.mjs';
import { fileURLToPath } from 'node:url';

const FIX = fileURLToPath(new URL('./fixtures/step5/', import.meta.url));
const SOURCES = join(FIX, 'sources');
const CLI = fileURLToPath(new URL('../scripts/step5_import.mjs', import.meta.url));
const plan = () => JSON.parse(readFileSync(join(FIX, 'plan.json'), 'utf8'));
const item = (p, key) => p.items.find((i) => i.key === key);
const passed = (p) => ({ overall: 'PASS', plan_sha256: planHash(p) });
const check = (res, name) => res.checks.find((c) => c.name.startsWith(name));

// A store with the sample project enrolled (with the dry run's stand-in for his yes: a test store only).
async function enrolledStore(dir) {
  const pg = await freshStore(dir);
  await enrolStandIn(pgliteRunner(pg), plan().project);
  return pg;
}

// The whole store, as a backup reads it, for a before-and-after comparison.
const snapshot = async (pg) => dumpStore(fromPGlite(pg));
const same = (a, b) => compareBackups(a, b);

describe('Step 5 real run: all or nothing', () => {
  it('commits the sample import as one batch holding every record that landed', async () => {
    const pg = await enrolledStore();
    const p = plan();
    const res = await realImport({ db: fromPGlite(pg), plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
    assert.equal(res.overall, 'COMMITTED', JSON.stringify(res.checks));
    assert.equal(res.batch, 'SGD-IMPORT-1');
    const landed = res.outcomes.filter((o) => o.status === 'landed');
    assert.ok(landed.length >= 6);
    const rows = (await pg.query('select record_id from ctx.import_batch_records where batch = $1', [res.batch])).rows.map((r) => r.record_id);
    for (const o of landed) assert.ok(rows.includes(o.id), `${o.key} is in the batch`);
    const b = (await pg.query('select * from ctx.import_batches')).rows[0];
    assert.equal(b.plan_sha256, planHash(p));
    assert.equal(b.by_agent, 'claude-code');
    assert.equal(b.by_session, 'STEP5-IMPORT');
    assert.equal((await pg.query("select ctx.resolve('sample-graph', 'D33') as id")).rows[0].id, landed.find((o) => o.key === 'graph-D33').id);
    assert.equal(check(res, 'The batch holds exactly').status, 'PASS');
    await pg.close();
  });

  it('a refusal partway keeps nothing: no records, aliases, counters or batch', async () => {
    const pg = await enrolledStore();
    const before = await snapshot(pg);
    const p = plan();
    item(p, 'graph-N5').his_words.quote = 'Keep the compost bins by the barn';   // not in its line: V1, after earlier items landed
    const res = await realImport({ db: fromPGlite(pg), plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
    assert.equal(res.overall, 'ROLLED BACK');
    assert.ok(res.outcomes.some((o) => o.status === 'landed'), 'items before it had landed inside the transaction');
    assert.equal(res.outcomes.find((o) => o.key === 'graph-N5').code, 'V1');
    assert.deepEqual(same(before, await snapshot(pg)), []);
    await pg.close();
  });

  it('a failed check with no refusal keeps nothing either', async () => {
    const pg = await enrolledStore();
    const before = await snapshot(pg);
    const p = plan();
    p.sources[1].declared.task = 2;
    const res = await realImport({ db: fromPGlite(pg), plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
    assert.equal(res.overall, 'ROLLED BACK');
    assert.equal(check(res, 'Import through').status, 'PASS');
    assert.equal(check(res, 'Counts').status, 'FAIL');
    assert.deepEqual(same(before, await snapshot(pg)), []);
    await pg.close();
  });

  it('a connection that drops partway keeps nothing (simulated: the server ends the transaction)', async () => {
    const pg = await enrolledStore();
    const before = await snapshot(pg);
    const p = plan();
    let adds = 0;
    let dead = false;
    const db = { query: async (sql, params) => {
      if (dead) throw new Error('Connection terminated unexpectedly');
      if (/ctx\.add\(/.test(sql) && ++adds === 4) {
        await pg.query('rollback');   // what the server does with an open transaction when its connection drops
        dead = true;
        throw new Error('Connection terminated unexpectedly');
      }
      return (await pg.query(sql, params)).rows;
    } };
    const res = await realImport({ db, plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
    assert.equal(res.overall, 'ROLLED BACK');
    assert.match(check(res, 'The run stopped').lines[0], /stopped answering/);
    assert.deepEqual(same(before, await snapshot(pg)), []);
    await pg.close();
  });

  it('refuses before writing anything: no passing dry run of this plan, a project not enrolled, a plan already imported', async () => {
    const pg = await enrolledStore();
    const p = plan();
    const db = fromPGlite(pg);
    const before = await snapshot(pg);
    assert.match(check(await realImport({ db, plan: p, sourcesRoot: SOURCES, dryRunReport: null }), 'Before').lines[0], /no dry-run report/);
    assert.match(check(await realImport({ db, plan: p, sourcesRoot: SOURCES, dryRunReport: { overall: 'NOT READY', plan_sha256: planHash(p) } }), 'Before').lines[0], /did not pass/);
    assert.match(check(await realImport({ db, plan: p, sourcesRoot: SOURCES, dryRunReport: { overall: 'PASS', plan_sha256: 'x' } }), 'Before').lines[0], /another version of the plan/);
    const other = plan();
    other.project = { id: 'OTH', name: 'Not enrolled' };
    const r = await realImport({ db, plan: other, sourcesRoot: SOURCES, dryRunReport: passed(other) });
    assert.equal(r.overall, 'REFUSED');
    assert.match(check(r, 'Before').lines[0], /OTH is not enrolled/);
    assert.deepEqual(same(before, await snapshot(pg)), []);

    assert.equal((await realImport({ db, plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) })).overall, 'COMMITTED');
    const after = await snapshot(pg);
    const again = await realImport({ db, plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
    assert.equal(again.overall, 'REFUSED');
    assert.match(check(again, 'Before').lines[0], /V5: this plan was already imported into SGD as SGD-IMPORT-1/);
    assert.deepEqual(same(after, await snapshot(pg)), []);
    await pg.close();
  });

  it('only a batch opened in the same transaction takes records; only Claude Code or the admin opens one', async () => {
    const pg = await enrolledStore();
    const p = plan();
    await realImport({ db: fromPGlite(pg), plan: p, sourcesRoot: SOURCES, dryRunReport: passed(p) });
    const run = pgliteRunner(pg);
    await assert.rejects(run('ctx_claude_code', async (q) => {
      await q("select set_config('ctx.import_batch', 'SGD-IMPORT-1', true)");
      return q('select ctx.add($1, $2::jsonb)', ['note', JSON.stringify({ project: 'SGD', text: 'Slipped into an old batch.' })]);
    }), /import batch SGD-IMPORT-1 was not opened in this transaction/);
    await assert.rejects(run('ctx_grok_bot', (q) => q('select ctx.begin_import($1, $2)', ['SGD', 'a'.repeat(64)])), /permission denied/);
    await assert.rejects(run('ctx_claude_code', (q) => q('update ctx.import_batches set note = $1', ['x'])), /permission denied/);
    await assert.rejects(run(null, (q) => q('delete from ctx.import_batch_records')), /V9/);
    // A record added outside an import joins no batch.
    await run('ctx_claude_code', (q) => q('select ctx.add($1, $2::jsonb)', ['note', JSON.stringify({ project: 'SGD', text: 'Outside any import.' })]));
    const n = (await pg.query("select count(*)::int as n from ctx.import_batch_records b join ctx.notes x on x.id = b.record_id where x.text = 'Outside any import.'")).rows[0].n;
    assert.equal(n, 0);
    await pg.close();
  });

  it('the command line: commits once into a local store, then refuses the same plan', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-import-'));
    const storeDir = join(dir, 'store');
    const pg = await enrolledStore(storeDir);
    await pg.close();
    const p = plan();
    const planFile = join(dir, 'plan.json');
    const reportFile = join(dir, 'dry-run-report.json');
    writeFileSync(planFile, JSON.stringify(p));
    writeFileSync(reportFile, JSON.stringify(passed(p)));
    const cli = (out) => spawnSync(process.execPath, [CLI, '--plan', planFile, '--sources', SOURCES, '--dry-run-report', reportFile,
      '--out-dir', join(dir, out), '--store-dir', storeDir], { encoding: 'utf8' });
    const first = cli('out1');
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.stdout, /COMMITTED \(batch SGD-IMPORT-1\)/);
    assert.equal(JSON.parse(readFileSync(join(dir, 'out1', 'report.json'), 'utf8')).batch, 'SGD-IMPORT-1');
    const second = cli('out2');
    assert.equal(second.status, 2, second.stdout + second.stderr);
    assert.match(second.stdout, /REFUSED/);
    const check2 = new PGlite(storeDir);
    assert.equal((await check2.query('select count(*)::int as n from ctx.import_batches')).rows[0].n, 1);
    await check2.close();
  });
});

describe('A backup taken before this repo\'s newer migrations', () => {
  it('restores into the store as it was, then the newer migrations run over it (the dry run says which)', async () => {
    const { migrationFiles, storeFromBackup, migrationsAt } = await import('../scripts/lib/store_io.mjs');
    const { dryRun } = await import('../scripts/step5_dry_run.mjs');
    const dir = new URL('../supabase/migrations/', import.meta.url);
    const old = migrationFiles().filter((f) => f < '20261126');
    const pg = new PGlite();
    for (const f of old) await pg.exec(readFileSync(new URL(f, dir), 'utf8'));
    const b = { ...(await snapshot(pg)), migrations: old.map((f) => f.replace(/\.sql$/, '')) };
    await pg.close();
    assert.ok(!('import_batches' in b.tables));
    assert.deepEqual(migrationsAt(b).later, migrationFiles().filter((f) => f >= '20261126'));
    const { pg: restored, later } = await storeFromBackup(b, { migrate: true });
    assert.ok(later.includes('20261126120000_ctx_import_batches.sql'));
    assert.equal((await restored.query("select to_regclass('ctx.import_batches')::text as t")).rows[0].t, 'ctx.import_batches');
    await restored.close();
    const res = await dryRun({ plan: plan(), sourcesRoot: SOURCES, backup: b });
    assert.match(check(res, 'Migrations run after').lines[0], /20261126120000_ctx_import_batches\.sql/);
    assert.equal(check(res, 'Import through').status, 'PASS');
    assert.throws(() => migrationsAt({ migrations: [...b.migrations, '20990101000000_unknown'] }), /this repo doesn't have/);
  });
});
