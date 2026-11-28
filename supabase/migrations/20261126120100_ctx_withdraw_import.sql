-- ctx: withdraw a whole import batch with one call, deleting nothing (Claude Duet, 2026-11-26, before build step 5).
--
-- If step 5's import of a project turns out wrong after it committed, ctx.withdraw_import(batch, why) takes the
-- whole batch out of play in one transaction, and V9 still holds: no row is changed or deleted.
--
--   * Every record of the batch that can be edited gets a new version with its "out of play" status, tagged
--     withdrawn_import: a rule or decision is superseded, a question withdrawn, a task dropped, a claim retracted,
--     a note, term, search, source or link retired, an idea dropped. Earlier versions stay as they were.
--     A question he has answered since the import is left as it is (his answer is his).
--   * Records that are written once (his captured source lines, answers, checks, turn logs) can't take a new
--     version, so the current-version views (ctx.words, ctx.answers, ctx.checks, ctx.turns) leave them out; the
--     rows stay in their homes (words_v, ...).
--   * ctx.import_withdrawals keeps who withdrew the batch, from which session, when and why; ctx.withdrawn_records
--     lists every record of a withdrawn batch with the same.
--   * The old IDs (aliases) of withdrawn records no longer resolve, and the same old IDs can be given to the
--     records of a new import of the project (the aliases' key now includes the record).
--   * A plan whose import was withdrawn can be imported again (as a new batch, with new IDs: counters only go up).
--
-- Only the admin user (the person, at the database) withdraws an import. The new versions skip the "his yes"
-- checks (V2) on rules, decisions and joins, and only inside a withdrawal begun in the same transaction: the
-- records being taken out came in by the import, not by his yes, and the withdrawal itself is the person's act.

set role ctx_owner;

create table ctx.import_withdrawals (
  batch text primary key references ctx.import_batches,
  at timestamptz not null default now(),
  by_agent text not null,
  by_session text,
  why text not null check (btrim(why) <> ''),
  txid bigint not null default txid_current()
);
create trigger z_no_change before update or delete on ctx.import_withdrawals for each row execute function ctx.tg_no_change();
create trigger z_no_truncate before truncate on ctx.import_withdrawals for each statement execute function ctx.tg_no_change();

create view ctx.withdrawn_records as
  select br.record_id as id, r.kind, r.project, br.batch, w.at, w.by_agent, w.by_session, w.why
    from ctx.import_batch_records br
    join ctx.import_withdrawals w on w.batch = br.batch
    join ctx.records r on r.id = br.record_id;

-- Whether a record is being withdrawn in this very transaction.
create function ctx.withdrawing(p_id text) returns boolean
language sql stable security definer set search_path = ctx, pg_temp as $$
  select exists (select 1 from ctx.import_batch_records br join ctx.import_withdrawals w on w.batch = br.batch
                  where br.record_id = p_id and w.txid = txid_current())
$$;

-- A plan counts as imported only while its batch stands.
create or replace function ctx.import_landed(p_project text, p_plan_sha256 text) returns text
language sql stable security definer set search_path = ctx, pg_temp as $$
  select b.id from ctx.import_batches b
   where b.project = p_project and b.plan_sha256 = p_plan_sha256
     and not exists (select 1 from ctx.import_withdrawals w where w.batch = b.id)
   order by b.started_at desc limit 1
$$;

-- The "his yes" checks on a rule, a decision and a join don't apply to the version a withdrawal writes.
drop trigger b_rule on ctx.rules_v;
create trigger b_rule before insert on ctx.rules_v for each row when (not ctx.withdrawing(NEW.id)) execute function ctx.tg_rules();
drop trigger b_decision on ctx.decisions_v;
create trigger b_decision before insert on ctx.decisions_v for each row when (not ctx.withdrawing(NEW.id)) execute function ctx.tg_decisions();
drop trigger b_project_link on ctx.project_links_v;
create trigger b_project_link before insert on ctx.project_links_v for each row when (not ctx.withdrawing(NEW.id)) execute function ctx.tg_project_links();

-- Written-once records of a withdrawn batch leave the current-version views.
create or replace view ctx.words as select distinct on (id) * from ctx.words_v v
  where not exists (select 1 from ctx.withdrawn_records w where w.id = v.id) order by id, version desc;
create or replace view ctx.answers as select distinct on (id) * from ctx.answers_v v
  where not exists (select 1 from ctx.withdrawn_records w where w.id = v.id) order by id, version desc;
create or replace view ctx.checks as select distinct on (id) * from ctx.checks_v v
  where not exists (select 1 from ctx.withdrawn_records w where w.id = v.id) order by id, version desc;
create or replace view ctx.turns as select distinct on (id) * from ctx.turns_v v
  where not exists (select 1 from ctx.withdrawn_records w where w.id = v.id) order by id, version desc;

-- Old IDs: one live mapping per old ID; a withdrawn record's mapping stays on record but no longer counts.
alter table ctx.aliases drop constraint aliases_pkey;
alter table ctx.aliases add primary key (namespace, alias, record_id);

create or replace function ctx.add_alias(p_namespace text, p_alias text, p_record text) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  rec record;
  prior text;
begin
  select * into rec from ctx.records where id = p_record;
  if not found then
    perform ctx.refuse('input', format('no record %s', p_record));
  end if;
  perform ctx.check_lane(rec.kind, rec.project, '{}');
  select a.record_id into prior from ctx.aliases a
   where a.namespace = p_namespace and a.alias = p_alias
     and not exists (select 1 from ctx.withdrawn_records w where w.id = a.record_id)
   limit 1;
  if found then
    perform ctx.refuse('V5', format('%s %s already maps to %s', p_namespace, p_alias, prior));
  end if;
  if exists (select 1 from ctx.aliases a where a.namespace = p_namespace and a.alias = p_alias and a.record_id = p_record) then
    perform ctx.refuse('V5', format('%s %s already maps to %s', p_namespace, p_alias, p_record));
  end if;
  insert into ctx.aliases (namespace, alias, record_id, by_agent) values (p_namespace, p_alias, p_record, (ctx.lane()).agent);
  return jsonb_build_object('alias', p_namespace || ' ' || p_alias, 'id', p_record);
end $$;

create or replace function ctx.resolve(p_namespace text, p_alias text) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  rid text;
begin
  select a.record_id into rid from ctx.aliases a
   where a.namespace = p_namespace and a.alias = p_alias
     and not exists (select 1 from ctx.withdrawn_records w where w.id = a.record_id)
   order by a.recorded_at desc limit 1;
  if rid is null or not ctx.can_read_record(rid) then
    return null;
  end if;
  return rid;
end $$;

-- The withdrawal.
create function ctx.withdraw_import(p_batch text, p_why text) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  l ctx.lane_roles := ctx.lane();
  b ctx.import_batches;
  r record;
  cur jsonb;
  st text;
  out_status text;
  changed int := 0;
  already int := 0;
  kept_answered text[] := '{}';
  hidden int := 0;
  edited_since text[] := '{}';
  pointing text[] := '{}';
begin
  if not l.admin then
    perform ctx.refuse('V8', format('the %s lane does not withdraw an import; the person does, as the admin user', l.agent));
  end if;
  select * into b from ctx.import_batches where id = p_batch;
  if not found then
    perform ctx.refuse('input', format('no import batch %s', p_batch));
  end if;
  if exists (select 1 from ctx.import_withdrawals where batch = p_batch) then
    perform ctx.refuse('V9', format('%s was already withdrawn', p_batch));
  end if;
  if coalesce(btrim(p_why), '') = '' then
    perform ctx.refuse('input', 'say why the import is withdrawn (why)');
  end if;
  insert into ctx.import_withdrawals (batch, by_agent, by_session, why)
  values (p_batch, l.agent, nullif(current_setting('ctx.session', true), ''), btrim(p_why));

  for r in select br.record_id as id, k.kind, k.home, k.editable
             from ctx.import_batch_records br join ctx.records rr on rr.id = br.record_id join ctx.kinds k on k.kind = rr.kind
            where br.batch = p_batch order by br.record_id loop
    if not r.editable then
      hidden := hidden + 1;
      continue;
    end if;
    execute format('select to_jsonb(t) from ctx.%I t where id = $1 order by version desc limit 1', r.home || '_v') into cur using r.id;
    if (cur ->> 'version')::int > 1 then
      -- Changed after the import, which writes each record's version 1.
      edited_since := edited_since || r.id;
    end if;
    st := cur ->> 'status';
    out_status := case r.kind
      when 'rule' then 'superseded' when 'decision' then 'superseded' when 'question' then 'withdrawn'
      when 'task' then 'dropped' when 'claim' then 'retracted' when 'idea' then 'dropped'
      when 'project' then null else 'retired' end;
    if out_status is null then
      continue;
    end if;
    if r.kind = 'question' and st = 'answered' then
      kept_answered := kept_answered || r.id;
      continue;
    end if;
    if st = out_status or (r.kind, st) in (('rule', 'ended'), ('question', 'superseded'), ('task', 'done'), ('idea', 'used')) then
      already := already + 1;
      continue;
    end if;
    perform ctx.update(r.id, (cur ->> 'version')::int, jsonb_build_object('status', out_status,
      'tags', to_jsonb(array(select distinct t from unnest(coalesce(array(select jsonb_array_elements_text(cur -> 'tags')), '{}') || array['withdrawn_import']) t order by 1))));
    changed := changed + 1;
  end loop;

  -- Records outside the batch that point at it (quote it, or link to or from it): left as they are, listed.
  select coalesce(array_agg(distinct x.id order by x.id), '{}') into pointing from (
    select q.id from ctx.quote_uses q join ctx.import_batch_records br on br.record_id = q.quote_word
     where br.batch = p_batch and q.id not in (select record_id from ctx.import_batch_records where batch = p_batch)
    union
    select k.id from ctx.links k join ctx.import_batch_records br on br.record_id in (k.from_id, k.to_id)
     where br.batch = p_batch and k.status = 'active' and k.id not in (select record_id from ctx.import_batch_records where batch = p_batch)
  ) x;

  return jsonb_build_object('batch', p_batch, 'project', b.project, 'withdrawn', changed, 'already_out', already,
    'hidden_written_once', hidden, 'answered_questions_kept', to_jsonb(kept_answered),
    'edited_since_import', to_jsonb(edited_since), 'pointing_in_from_outside', to_jsonb(pointing));
end $$;

revoke all on ctx.import_withdrawals, ctx.withdrawn_records from public;
revoke all on function ctx.withdraw_import(text, text), ctx.withdrawing(text), ctx.import_landed(text, text),
  ctx.add_alias(text, text, text), ctx.resolve(text, text) from public;
grant execute on function ctx.withdraw_import(text, text) to ctx_claude_code, ctx_grok_bot, ctx_chat;
grant execute on function ctx.add_alias(text, text, text), ctx.resolve(text, text) to ctx_claude_code, ctx_grok_bot, ctx_chat;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then
    execute 'grant select on ctx.import_withdrawals, ctx.withdrawn_records to supabase_read_only_user';
  end if;
end $$;

reset role;
