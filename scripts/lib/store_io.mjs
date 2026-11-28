// Reading the whole store out, putting it back, and comparing the two: the backup before build step 5, the
// restore check that proves a backup can be used, and plan B 1.10's `ctx export`.
//
// Nothing here writes to the store it reads. A dump runs in one read-only transaction, so the copy is one
// moment of the store. A restore only ever writes into a fresh local PGlite store made from this repo's
// migrations, never into the store the backup came from.

import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const FORMAT = 'ctx-backup/1';
const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, '..', '..', 'supabase', 'migrations');

// Migrations that run on Supabase only (README): they schedule jobs with Supabase Cron, which PGlite lacks.
const SUPABASE_ONLY = /_ctx_audit_schedule\.sql$/;

// This repo's migrations, in order, as the tests apply them.
export function migrationFiles() {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && !SUPABASE_ONLY.test(f)).sort();
}

export async function freshStore(dataDir) {
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  for (const f of migrationFiles()) await pg.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
  return pg;
}

const versionOf = (name) => name.replace(/\.sql$/, '').split('_')[0];

// Which of this repo's migrations a backup was taken at, and which came after it. A backup of the live store
// lists the migrations that had run there (supabase_migrations.schema_migrations); one without that list (a local
// store) is taken to be at all of them. Throws when the backup names a migration this repo doesn't have, or when
// a migration this repo has falls before the backup's last one without having run there: `supabase db push`
// would refuse that too.
export function migrationsAt(b) {
  const all = migrationFiles();
  if (!Array.isArray(b?.migrations) || !b.migrations.length) return { at: all, later: [] };
  const ran = new Set(b.migrations.map(versionOf));
  const every = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).map(versionOf);
  // A history that shares no version with this repo (a store whose migration files were named otherwise) says
  // nothing about which of them ran: take it to be at all of them, as before, and let the table check decide.
  if (![...ran].some((v) => every.includes(v))) return { at: all, later: [] };
  const unknown = [...ran].filter((v) => !every.includes(v));
  if (unknown.length) throw new Error(`the backup was taken at migration(s) ${unknown.join(', ')}, which this repo doesn't have`);
  const last = [...ran].sort().at(-1);
  const at = all.filter((f) => ran.has(versionOf(f)));
  const later = all.filter((f) => !ran.has(versionOf(f)));
  const gap = later.filter((f) => versionOf(f) < last);
  if (gap.length) throw new Error(`${gap.join(', ')} come(s) before the backup's last migration (${last}) but had not run there`);
  return { at, later };
}

async function storeFrom(files, dataDir) {
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  for (const f of files) await pg.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
  return pg;
}

// A local store as the backup's own store was: made from the migrations it was taken at, its rows restored.
// Then, with { migrate: true }, this repo's later migrations run over it, as `supabase db push` would run them
// over the live store. Returns { pg, later }: the store, and the migrations run after the restore.
export async function storeFromBackup(b, { dataDir, migrate = false } = {}) {
  const { at, later } = migrationsAt(b);
  const pg = await storeFrom(at, dataDir);
  try {
    await restoreInto(pg, b);
    if (migrate) for (const f of later) await pg.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
  } catch (e) {
    await pg.close();
    throw e;
  }
  return { pg, later: migrate ? later : [] };
}

// One way to query, over PGlite or node-postgres. Each returns { query(sql, params) -> rows, close, label }.
export function fromPGlite(pg, label = 'a local PGlite store') {
  return { query: async (sql, params = []) => (await pg.query(sql, params)).rows, close: async () => {}, label, pg };
}

export async function openPGliteDir(dir) {
  if (!existsSync(dir)) throw new Error(`no PGlite store at ${dir}`);
  const pg = new PGlite(dir);
  return { ...fromPGlite(pg, `the PGlite store at ${dir}`), close: () => pg.close() };
}

// The live store, by a connection string kept in an environment variable (so it stays out of the command line,
// the shell's history and any log). Uses the `pg` package (npm install first).
export async function openUrlFromEnv(envName, { appName = 'ctx-backup (read only)' } = {}) {
  const url = process.env[envName];
  if (!url) throw new Error(`the environment variable ${envName} is empty; set it to the store's connection string`);
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    throw new Error('reading a Postgres store by its address needs the `pg` package: run npm install. Nothing was read.');
  }
  const client = new pg.Client({ connectionString: url, application_name: appName });
  await client.connect();
  const host = (() => { try { return new URL(url).hostname; } catch { return 'the address in ' + envName; } })();
  return { query: async (sql, params = []) => (await client.query(sql, params)).rows, close: () => client.end(),
           label: `the Postgres store at ${host} (address from ${envName})` };
}

// Canonical text for a value: keys sorted, so the same row always hashes the same, whatever wrote it.
export function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

export function hashRows(rows) {
  const h = createHash('sha256');
  for (const r of rows) h.update(canon(r) + '\n');
  return h.digest('hex');
}

function sortRows(rows) {
  return rows.map((r) => [canon(r), r]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map((x) => x[1]);
}

const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`unexpected table or column name: ${s}`);
  return s;
};

// Reads every table of schema ctx in one read-only transaction (one moment of the store), as the owner role, so
// row-level security can't hide rows. Returns the backup object. Writes nothing to the store.
export async function dumpStore(src, { now = new Date() } = {}) {
  await src.query('begin isolation level repeatable read read only');
  try {
    await src.query("set local timezone = 'UTC'");
    try {
      await src.query('set local role ctx_owner');
    } catch (e) {
      throw new Error(`could not read as the store's owner role (ctx_owner): ${e.message}`);
    }
    const [{ server_version: serverVersion }] = await src.query('show server_version');
    const tables = await src.query(
      `select c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as force_rls
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'ctx' and c.relkind = 'r' order by c.relname`);
    if (!tables.length) throw new Error('no tables in schema ctx: is this the ctx store?');
    const out = {};
    let total = 0;
    for (const t of tables) {
      const name = ident(t.name);
      const columns = await src.query(
        `select attname as name, format_type(atttypid, atttypmod) as type, attidentity as identity
           from pg_attribute where attrelid = ('ctx.' || $1)::regclass and attnum > 0 and not attisdropped
          order by attnum`, [name]);
      const rows = sortRows((await src.query(`select to_jsonb(t) as r from ctx.${name} t`)).map((x) => x.r));
      out[name] = {
        columns: columns.map((c) => ({ name: c.name, type: c.type, identity: c.identity || '' })),
        rls: !!t.rls, force_rls: !!t.force_rls, count: rows.length, sha256: hashRows(rows), rows,
      };
      total += rows.length;
    }
    const sequences = {};
    for (const s of await src.query(
      "select sequencename as name, last_value from pg_sequences where schemaname = 'ctx' order by 1")) {
      sequences[s.name] = s.last_value == null ? null : Number(s.last_value);
    }
    let migrations = null;
    const [{ reg }] = await src.query("select to_regclass('supabase_migrations.schema_migrations')::text as reg");
    if (reg) {
      // The owner role may not read Supabase's own table; read it as the user that connected.
      await src.query('reset role');
      try {
        migrations = (await src.query('select version, name from supabase_migrations.schema_migrations order by version'))
          .map((m) => `${m.version}${m.name ? '_' + m.name : ''}`);
      } catch {
        migrations = null;
      }
    }
    await src.query('commit');
    return {
      format: FORMAT,
      made_at: now.toISOString(),
      source: src.label,
      server_version: serverVersion,
      migrations,
      totals: { tables: tables.length, rows: total },
      sequences,
      tables: out,
    };
  } catch (e) {
    await src.query('rollback').catch(() => {});
    throw e;
  }
}

// Checks a backup against itself: each table's rows still hash to what was written, and the counts add up.
// Catches a file cut short or edited by hand. Returns a list of problems (empty when whole).
export function checkIntegrity(b) {
  const problems = [];
  if (!b || b.format !== FORMAT) return [`not a ${FORMAT} file`];
  let total = 0;
  for (const [name, t] of Object.entries(b.tables || {})) {
    if (!Array.isArray(t.rows)) { problems.push(`${name}: no rows list`); continue; }
    if (t.rows.length !== t.count) problems.push(`${name}: ${t.rows.length} rows, but the file says ${t.count}`);
    if (hashRows(t.rows) !== t.sha256) problems.push(`${name}: the rows don't match their recorded hash (changed or cut short)`);
    total += t.rows.length;
  }
  if (b.totals && total !== b.totals.rows) problems.push(`${total} rows in all, but the file says ${b.totals.rows}`);
  return problems;
}

async function columnsOf(pg, table) {
  return (await pg.query(
    `select attname as name, format_type(atttypid, atttypmod) as type, attidentity as identity
       from pg_attribute where attrelid = ('ctx.' || $1)::regclass and attnum > 0 and not attisdropped
      order by attnum`, [table])).rows.map((c) => ({ name: c.name, type: c.type, identity: c.identity || '' }));
}

async function tablesOf(pg) {
  return (await pg.query(`select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
                           where n.nspname = 'ctx' and c.relkind = 'r' order by 1`)).rows.map((r) => r.name);
}

// The fresh store and the backup must have the same tables and columns, or a restore would drop or invent data.
export async function compareShape(pg, b) {
  const problems = [];
  const have = await tablesOf(pg);
  const want = Object.keys(b.tables);
  for (const t of want) if (!have.includes(t)) problems.push(`table ${t} is in the backup but not in this repo's migrations`);
  for (const t of have) if (!want.includes(t)) problems.push(`table ${t} is in this repo's migrations but not in the backup`);
  for (const t of want.filter((x) => have.includes(x))) {
    const a = canon(await columnsOf(pg, t));
    const c = canon(b.tables[t].columns);
    if (a !== c) problems.push(`table ${t}: its columns differ between the backup and this repo's migrations`);
  }
  return problems;
}

// Puts a backup's rows into a PGlite store made from this repo's migrations, exactly as they were: the tables are
// emptied first (the migrations' own rows are in the backup too), and the write checks are off while loading,
// since these rows passed them when first written. Only for a fresh local store; never call it on a live one.
export async function restoreInto(pg, b, { batch = 500 } = {}) {
  if (!(pg instanceof PGlite)) throw new Error('restoreInto writes only into a local PGlite store');
  const shape = await compareShape(pg, b);
  if (shape.length) throw new Error('the backup does not fit this repo\'s migrations: ' + shape.join('; '));
  const names = Object.keys(b.tables).map(ident);
  await pg.transaction(async (tx) => {
    await tx.query('set local session_replication_role = replica');
    await tx.query("set local timezone = 'UTC'");
    await tx.query(`truncate ${names.map((n) => 'ctx.' + n).join(', ')} restart identity cascade`);
    for (const n of names) {
      const t = b.tables[n];
      const override = t.columns.some((c) => c.identity === 'a') ? ' overriding system value' : '';
      for (let i = 0; i < t.rows.length; i += batch) {
        const chunk = t.rows.slice(i, i + batch);
        await tx.query(`insert into ctx.${n}${override} select * from jsonb_populate_recordset(null::ctx.${n}, $1::jsonb)`,
                       [JSON.stringify(chunk)]);
      }
    }
    for (const [s, v] of Object.entries(b.sequences || {})) {
      if (v != null) await tx.query('select setval($1::regclass, $2, true)', [`ctx.${ident(s)}`, v]);
    }
  });
}

// Compares two backups table by table. Returns a list of differences (empty when the same).
export function compareBackups(a, b) {
  const problems = [];
  const names = new Set([...Object.keys(a.tables), ...Object.keys(b.tables)]);
  for (const n of [...names].sort()) {
    const x = a.tables[n];
    const y = b.tables[n];
    if (!x || !y) { problems.push(`${n}: in only one of the two`); continue; }
    if (canon(x.columns) !== canon(y.columns)) problems.push(`${n}: columns differ`);
    if (x.count !== y.count) problems.push(`${n}: ${x.count} rows against ${y.count}`);
    else if (x.sha256 !== y.sha256) {
      const ys = new Set(y.rows.map(canon));
      const missing = x.rows.filter((r) => !ys.has(canon(r))).length;
      problems.push(`${n}: same count, but ${missing} row(s) differ`);
    }
  }
  for (const s of new Set([...Object.keys(a.sequences || {}), ...Object.keys(b.sequences || {})])) {
    if ((a.sequences || {})[s] !== (b.sequences || {})[s]) problems.push(`sequence ${s}: ${a.sequences?.[s]} against ${b.sequences?.[s]}`);
  }
  return problems;
}

// The restore check: the file is whole, it loads into a fresh store made from this repo's migrations, and a
// fresh dump of that store matches the file row for row. Returns { ok, problems, store } (store: the restored
// PGlite, for a caller that wants to keep using it; closed unless keep is true).
export async function restoreCheck(b, { dataDir, keep = false } = {}) {
  const problems = checkIntegrity(b);
  if (problems.length) return { ok: false, problems, stage: 'integrity' };
  let files;
  try {
    files = migrationsAt(b).at;
  } catch (e) {
    return { ok: false, problems: [e.message], stage: 'shape' };
  }
  const pg = await storeFrom(files, dataDir);
  try {
    const shape = await compareShape(pg, b);
    if (shape.length) return { ok: false, problems: shape, stage: 'shape' };
    await restoreInto(pg, b);
    const again = await dumpStore(fromPGlite(pg));
    const diff = compareBackups(b, again);
    return { ok: diff.length === 0, problems: diff, stage: 'compare', store: keep ? pg : undefined };
  } finally {
    if (!keep) await pg.close();
  }
}

// Loads a plain-SQL data dump of schema ctx (pg_dump or `supabase db dump`, both with --data-only and INSERT
// statements, not COPY) into a fresh local store, and reads it back as a backup object. Counts the INSERT
// statements per table in the file against the rows that loaded, so a dump that didn't load whole is caught.
export async function fromSqlDump(sqlText, { now = new Date() } = {}) {
  // psql's own commands (newer pg_dump writes \\restrict and \\unrestrict lines) aren't SQL; only those two are
  // expected, and anything else that psql alone would run is refused rather than skipped.
  const meta = [...sqlText.matchAll(/^\\(\S+).*$/gm)].map((m) => m[1]);
  const odd = meta.filter((c) => !['restrict', 'unrestrict'].includes(c));
  if (odd.length) throw new Error(`this dump has psql commands this check doesn't run: \\${[...new Set(odd)].join(', \\')}`);
  sqlText = sqlText.replace(/^\\(restrict|unrestrict)\b.*$/gm, '');
  if (/^COPY\s/m.test(sqlText)) {
    throw new Error('this dump uses COPY statements; make it with INSERT statements (pg_dump --column-inserts, or `supabase db dump` without --use-copy)');
  }
  const expected = {};
  for (const m of sqlText.matchAll(/^INSERT INTO (?:"?ctx"?)\."?([a-z_][a-z0-9_]*)"?/gm)) expected[m[1]] = (expected[m[1]] || 0) + 1;
  // Multi-row INSERTs (pg_dump --rows-per-insert) would undercount; refuse them rather than guess.
  if (/^INSERT INTO [^\n]*\),\s*\n?\s*\(/m.test(sqlText)) {
    throw new Error('this dump puts several rows in one INSERT; make it with one row per INSERT (the default)');
  }
  const pg = await freshStore();
  try {
    const tables = await tablesOf(pg);
    await pg.transaction(async (tx) => {
      await tx.query('set local session_replication_role = replica');
      await tx.query(`truncate ${tables.map((n) => 'ctx.' + ident(n)).join(', ')} restart identity cascade`);
    });
    // pg_dump sets search_path to '' and its own options; run the file as it is, with the checks off.
    await pg.exec('set session_replication_role = replica;\n' + sqlText + '\nreset session_replication_role;');
    const b = await dumpStore(fromPGlite(pg, 'a SQL data dump, loaded into a local PGlite store'), { now });
    const problems = [];
    for (const [t, n] of Object.entries(expected)) {
      const got = b.tables[t]?.count ?? 0;
      if (got !== n) problems.push(`${t}: ${n} INSERT statements in the file, ${got} rows loaded`);
    }
    // Tables the dump has no rows for are empty in the store, as the truncate left them.
    for (const [t, x] of Object.entries(b.tables)) {
      if (x.count && !expected[t]) problems.push(`${t}: ${x.count} rows loaded, but the file has no INSERT for it`);
    }
    return { backup: b, problems };
  } finally {
    await pg.close();
  }
}

// A backup holds his words and everything else in the store, so it must never land in a folder git would commit.
// Refuses a path inside a git work tree unless git ignores it. Returns null when fine, or the reason it isn't.
export function trackedPathProblem(path) {
  const full = resolve(path);
  let d = dirname(full);
  let root = null;
  for (;;) {
    if (existsSync(join(d, '.git'))) { root = d; break; }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  if (!root) return null;
  const r = spawnSync('git', ['-C', root, '-c', 'safe.directory=*', 'check-ignore', '-q', full], { encoding: 'utf8' });
  if (r.status === 0) return null;
  return `${full} is inside the git repo at ${root} and git would not ignore it; put it in a folder git ignores (such as this repo's backups/ or exports/)`;
}

export function writeFileAtomic(path, text) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const tmp = path + '.tmp';
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

// ---- plan B 1.10's `ctx export` ---------------------------------------------------------------------------

const MAIN_FIELD = ['text', 'title', 'what_happened', 'query', 'term', 'path', 'name', 'option'];

function homeTables(b) {
  const kinds = b.tables.kinds?.rows || [];
  return Object.fromEntries(kinds.map((k) => [k.kind, k.home + '_v']));
}

// Midnight at the start of a day in US Pacific time (his time zone), as a Date.
export function pacificMidnight(day) {
  const noon = new Date(`${day}T12:00:00Z`);
  const off = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', timeZoneName: 'shortOffset' })
    .formatToParts(noon).find((p) => p.type === 'timeZoneName').value;   // "GMT-8" or "GMT-7"
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(off);
  const sign = m[1];
  const hh = m[2].padStart(2, '0');
  return new Date(`${day}T00:00:00${sign}${hh}:${m[3] || '00'}`);
}

// Every record of one project created at or after `since` (all of them when since is null), each with all its
// versions, its old IDs and its links. Returns { records, counts }.
export function projectRecords(b, project, since = null) {
  const homes = homeTables(b);
  const from = since ? pacificMidnight(since) : null;
  const recs = (b.tables.records?.rows || [])
    .filter((r) => r.project === project && (!from || new Date(r.created_at) >= from))
    .sort((x, y) => (x.created_at < y.created_at ? -1 : x.created_at > y.created_at ? 1 : x.id < y.id ? -1 : 1));
  const byHome = {};
  for (const [kind, home] of Object.entries(homes)) {
    byHome[kind] = new Map();
    for (const row of b.tables[home]?.rows || []) {
      if (!byHome[kind].has(row.id)) byHome[kind].set(row.id, []);
      byHome[kind].get(row.id).push(row);
    }
  }
  const aliases = b.tables.aliases?.rows || [];
  const links = (b.tables.links_v?.rows || []);
  const counts = {};
  const records = recs.map((r) => {
    const versions = (byHome[r.kind]?.get(r.id) || []).sort((x, y) => x.version - y.version);
    counts[r.kind] = (counts[r.kind] || 0) + 1;
    return {
      id: r.id, kind: r.kind, project: r.project, created_at: r.created_at,
      aliases: aliases.filter((a) => a.record_id === r.id).map((a) => `${a.namespace} ${a.alias}`).sort(),
      links: links.filter((l) => l.from_id === r.id || l.to_id === r.id).map((l) => `${l.from_id} ${l.link_kind} ${l.to_id} (${l.id} v${l.version})`),
      versions,
    };
  });
  return { records, counts };
}

export function exportMarkdown(b, project, since, { records, counts }) {
  const L = [];
  L.push(`# ctx export: ${project}${since ? `, records made since ${since}` : ', every record'}`);
  L.push('');
  L.push(`Made ${b.made_at} from ${b.source} by scripts/ctx_backup.mjs (plan B 1.10). Every version of each record is`);
  L.push('in the .jsonl file beside this one; this page shows the latest version of each.');
  L.push('');
  L.push('| Kind | Records |');
  L.push('|---|---|');
  for (const [k, n] of Object.entries(counts).sort()) L.push(`| ${k} | ${n} |`);
  L.push(`| all | ${records.length} |`);
  let kind = null;
  for (const r of [...records].sort((x, y) => (x.kind + x.id < y.kind + y.id ? -1 : 1))) {
    if (r.kind !== kind) { kind = r.kind; L.push('', `## ${kind}`, ''); }
    const cur = r.versions[r.versions.length - 1] || {};
    const main = r.kind === 'link' ? `${cur.from_id} ${cur.link_kind} ${cur.to_id}`
      : MAIN_FIELD.map((f) => cur[f]).find((v) => typeof v === 'string' && v.trim());
    const bits = [`**${r.id}**`, cur.status ? `(${cur.status}` + (r.versions.length > 1 ? `, version ${cur.version}` : '') + ')' : ''];
    L.push(`- ${bits.filter(Boolean).join(' ')}${main ? ': ' + main.replace(/\s+/g, ' ') : ''}`);
    if (r.kind === 'rule' && cur.text_is_his) L.push(`  - the rule's text is his words, from ${cur.quote_word}`);
    if (cur.quote) {
      const from = [cur.quote_word && `from ${cur.quote_word}`, cur.backing_answer && `his answer ${cur.backing_answer}`].filter(Boolean);
      L.push(`  - quote${from.length ? ' (' + from.join(', ') + ')' : ''}: "${cur.quote.replace(/\s+/g, ' ')}"`);
    }
    if (r.aliases.length) L.push(`  - old IDs: ${r.aliases.join(', ')}`);
  }
  L.push('');
  return L.join('\n');
}

export function exportJsonl(records) {
  return records.map((r) => canon(r)).join('\n') + (records.length ? '\n' : '');
}

// ---- a snapshot read through the Supabase connector ------------------------------------------------------------
//
// A snapshot is what a Claude session can read from the live store with the Supabase connector's read-only SQL,
// with no database password and nothing installed: { taken_at, tables: { name: [rows as to_jsonb] }, migrations:
// [{ version, name, statements }], functions: [{ name, def }], cron_jobs }. It carries no hashes, column types or
// sequence values. fromSnapshot loads it into a fresh local store made from this repo's migrations, checks every
// row came back the same, and reads that store out as a ctx-backup/1 file (with hashes from then on).

const isTs = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s);
const asTime = (s) => new Date(s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')).getTime();
function sameValue(a, c) {
  if (a === c) return true;
  if (a == null || c == null) return a == c;
  if (isTs(a) && isTs(c)) return asTime(a) === asTime(c);
  if (typeof a === 'object' || typeof c === 'object') {
    const p = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
    return canon(p(a)) === canon(p(c));
  }
  return String(a) === String(c);
}
const squash = (s) => String(s).replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

export async function fromSnapshot(snap) {
  if (!snap || typeof snap.tables !== 'object' || Array.isArray(snap.tables)) throw new Error('not a snapshot: no tables');
  const problems = [];
  const notes = [];
  // The store as the live one was when the snapshot was taken: this repo's migrations that had run there.
  const at = migrationsAt({ migrations: Array.isArray(snap.migrations) ? snap.migrations.map((m) => `${m.version}${m.name ? '_' + m.name : ''}`) : null }).at;
  const pg = await storeFrom(at);
  try {
    const shape = await dumpStore(fromPGlite(pg));
    const here = Object.keys(shape.tables);
    for (const t of Object.keys(snap.tables)) if (!here.includes(t)) problems.push(`table ${t} is in the snapshot but not in this repo's migrations`);
    for (const t of here) if (!Array.isArray(snap.tables[t])) problems.push(`table ${t} is missing from the snapshot`);
    if (problems.length) return { backup: null, problems, notes };
    const b = { ...shape, tables: {}, sequences: {} };
    for (const t of here) {
      const cols = shape.tables[t].columns.map((c) => c.name);
      const rows = snap.tables[t];
      for (const r of rows) {
        const odd = Object.keys(r).filter((k) => !cols.includes(k)).concat(cols.filter((k) => !(k in r)));
        if (odd.length) { problems.push(`table ${t}: its rows' columns differ from this repo's migrations (${odd.join(', ')})`); break; }
      }
      b.tables[t] = { ...shape.tables[t], rows, count: rows.length };
    }
    if (problems.length) return { backup: null, problems, notes };
    // The snapshot has no sequence values: each identity column's sequence goes on from its table's highest id.
    const seqs = await pg.query(`select s.relname as seq, t.relname as tab, a.attname as col
      from pg_depend d join pg_class s on s.oid = d.objid and s.relkind = 'S'
      join pg_class t on t.oid = d.refobjid join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
      join pg_namespace n on n.oid = t.relnamespace where n.nspname = 'ctx' order by 1`);
    for (const s of seqs.rows) {
      const ids = b.tables[s.tab].rows.map((r) => Number(r[s.col]));
      b.sequences[s.seq] = ids.length ? Math.max(...ids) : null;
    }
    await restoreInto(pg, b);
    const back = await dumpStore(fromPGlite(pg));
    for (const t of here) {
      const want = b.tables[t].rows;
      const got = back.tables[t].rows.slice();
      if (want.length !== got.length) { problems.push(`table ${t}: ${want.length} rows in the snapshot, ${got.length} after loading`); continue; }
      let missing = 0;
      for (const r of want) {
        const i = got.findIndex((g) => Object.keys(r).every((k) => sameValue(r[k], g[k])));
        if (i < 0) missing += 1; else got.splice(i, 1);
      }
      if (missing) problems.push(`table ${t}: ${missing} row(s) did not come back the same after loading`);
    }
    if (Array.isArray(snap.functions)) {
      const fns = (await pg.query(`select p.proname as name, pg_get_functiondef(p.oid) as def from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'ctx' and p.prokind in ('f', 'p')`)).rows;
      const mine = new Map();
      for (const f of fns) (mine.get(f.name) || mine.set(f.name, new Set()).get(f.name)).add(squash(f.def));
      const differ = snap.functions.filter((f) => !mine.get(f.name)?.has(squash(f.def))).map((f) => f.name);
      const extra = [...mine.keys()].filter((n) => !snap.functions.some((f) => f.name === n));
      notes.push(differ.length || extra.length
        ? `functions: ${differ.length} of the live store's ${snap.functions.length} differ from this repo's migrations (${differ.join(', ')})`
          + (extra.length ? `; only in this repo: ${extra.join(', ')}` : '') + '. A restore from this repo would bring back the repo\'s versions.'
        : `functions: all ${snap.functions.length} of the live store's match this repo's migrations`);
    } else notes.push('functions: the snapshot has none, so the live store\'s code was not compared with this repo');
    if (!snap.taken_at) notes.push('the snapshot does not say when it was taken');
    const backup = {
      ...back,
      made_at: snap.taken_at ? new Date(snap.taken_at).toISOString() : back.made_at,
      source: `a Supabase connector snapshot${snap.taken_at ? ' taken at ' + snap.taken_at : ''}`,
      server_version: 'not in the snapshot',
      migrations: Array.isArray(snap.migrations) ? snap.migrations.map((m) => `${m.version}${m.name ? '_' + m.name : ''}`) : null,
      sequences_from: 'the highest id in each table (the snapshot has no sequence values)',
      cron_jobs: Array.isArray(snap.cron_jobs) ? snap.cron_jobs.map((j) => ({ jobname: j.jobname, schedule: j.schedule, command: j.command, active: j.active })) : null,
    };
    return { backup, problems, notes };
  } finally {
    await pg.close();
  }
}
