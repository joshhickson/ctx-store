-- ctx: an import is one batch, kept whole or not at all (Claude Duet, 2026-11-26, before build step 5).
--
-- Step 5 moves a project's old stores into ctx. Before this, the dry run imported each record in a transaction of
-- its own and carried on past a refusal, and there was no real-run importer, so a run that failed partway would
-- have left part of a project in the store. The real run (scripts/step5_import.mjs) now does the whole import,
-- and the move's own checks, in ONE transaction, and commits only if every record landed and every check passed;
-- a refusal, a failed check or a dropped connection keeps nothing.
--
-- What this adds to the store, so that a run can be named, counted and later withdrawn as one thing
-- (scripts/ctx_undo_import.mjs, the next migration):
--
--   * ctx.import_batches: one row per import run that committed: its project, the plan's hash, who ran it, when.
--   * ctx.import_batch_records: every record the run added (its records rows), so the batch is exactly what landed.
--   * ctx.begin_import(project, plan_sha256, note): opens a batch inside the caller's transaction. Every record
--     added in the same transaction after it is recorded in the batch. If the transaction rolls back, the batch
--     row rolls back with it, so a batch row exists only for a run that committed.
--
-- Both tables are written once and never changed (V9). Nothing already in the store is touched.

set role ctx_owner;

create table ctx.import_batches (
  id text primary key,
  project text not null references ctx.records,
  plan_sha256 text not null check (plan_sha256 ~ '^[0-9a-f]{64}$'),
  started_at timestamptz not null default now(),
  by_agent text not null,
  by_session text,
  note text,
  txid bigint not null default txid_current()
);

create table ctx.import_batch_records (
  batch text not null references ctx.import_batches,
  record_id text not null references ctx.records,
  primary key (batch, record_id)
);
create index import_batch_records_record on ctx.import_batch_records (record_id);

create trigger z_no_change before update or delete on ctx.import_batches for each row execute function ctx.tg_no_change();
create trigger z_no_truncate before truncate on ctx.import_batches for each statement execute function ctx.tg_no_change();
create trigger z_no_change before update or delete on ctx.import_batch_records for each row execute function ctx.tg_no_change();
create trigger z_no_truncate before truncate on ctx.import_batch_records for each statement execute function ctx.tg_no_change();

-- Whether this plan's import already landed in the project (and stands). The undo migration redefines it to
-- leave out batches that were withdrawn.
create function ctx.import_landed(p_project text, p_plan_sha256 text) returns text
language sql stable security definer set search_path = ctx, pg_temp as $$
  select b.id from ctx.import_batches b
   where b.project = p_project and b.plan_sha256 = p_plan_sha256
   order by b.started_at desc limit 1
$$;

-- Opens an import batch in the caller's transaction. Only the admin user (migrations, the person) and the
-- Claude Code lane import; the batch records the lane and session that ran it.
create function ctx.begin_import(p_project text, p_plan_sha256 text, p_note text default null) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  l ctx.lane_roles := ctx.lane();
  bid text;
  prior text;
  n int;
begin
  if not l.admin and l.role <> 'ctx_claude_code' then
    perform ctx.refuse('V8', format('the %s lane does not import', l.agent));
  end if;
  if nullif(current_setting('ctx.import_batch', true), '') is not null then
    perform ctx.refuse('input', format('an import (%s) is already open in this transaction', current_setting('ctx.import_batch', true)));
  end if;
  if not exists (select 1 from ctx.records where id = p_project and kind = 'project') then
    perform ctx.refuse('input', format('project %s is not enrolled in ctx', p_project));
  end if;
  if coalesce(p_plan_sha256, '') !~ '^[0-9a-f]{64}$' then
    perform ctx.refuse('input', 'name the import plan by its sha256 (64 hex digits)');
  end if;
  prior := ctx.import_landed(p_project, p_plan_sha256);
  if prior is not null then
    perform ctx.refuse('V5', format('this plan was already imported into %s as %s; withdraw that batch first to import it again', p_project, prior));
  end if;
  select count(*) + 1 into n from ctx.import_batches where project = p_project;
  bid := p_project || '-IMPORT-' || n;
  insert into ctx.import_batches (id, project, plan_sha256, by_agent, by_session, note)
  values (bid, p_project, p_plan_sha256, l.agent, nullif(current_setting('ctx.session', true), ''), nullif(btrim(p_note), ''));
  perform set_config('ctx.import_batch', bid, true);
  return jsonb_build_object('batch', bid, 'project', p_project);
end $$;

-- Every record added while a batch is open joins it. The batch must have been opened in this same transaction,
-- so a session can't add records to someone else's batch by setting ctx.import_batch itself.
create function ctx.tg_import_record() returns trigger
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  b text := nullif(current_setting('ctx.import_batch', true), '');
begin
  if b is null then
    return null;
  end if;
  if not exists (select 1 from ctx.import_batches where id = b and txid = txid_current()) then
    perform ctx.refuse('input', format('import batch %s was not opened in this transaction (begin_import)', b));
  end if;
  insert into ctx.import_batch_records (batch, record_id) values (b, NEW.id);
  return null;
end $$;

create trigger import_batch after insert on ctx.records for each row execute function ctx.tg_import_record();

revoke all on ctx.import_batches, ctx.import_batch_records from public;
revoke all on function ctx.begin_import(text, text, text), ctx.import_landed(text, text), ctx.tg_import_record() from public;
grant execute on function ctx.begin_import(text, text, text) to ctx_claude_code;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then
    execute 'grant select on ctx.import_batches, ctx.import_batch_records to supabase_read_only_user';
  end if;
end $$;

reset role;
