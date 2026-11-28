-- ctx: an agent can withdraw an import it ran itself (Claude Duet, 2026-11-26, after 20261126120100).
--
-- The owner asked (2026-11-26) that an agent be able to undo what it did itself. Until now only the admin user (the person) could withdraw an import batch. From here:
--
--   * The admin user still withdraws any batch, as before.
--   * A lane withdraws a batch only when that lane ran it: ctx.lane().agent, read from the role the door set for
--     the caller's key (or the role the import script set), must equal import_batches.by_agent, which
--     begin_import kept from the same lane when the batch was opened. Claude Code withdraws a claude-code batch;
--     grok-bot and claude-chat open no batches, so they withdraw none.
--   * Even its own batch only while nobody else has touched it since: no later version of a record in it written
--     by another agent or the person, none carrying his answer or his words as backing (his yes), no answer of
--     his to a question in it, and no record outside it, written by anyone else, that quotes or links to it.
--     Any of those and the agent is refused; the person withdraws it.
--
-- The withdrawal works as before otherwise: nothing deleted, who, when and why kept, and the "his yes" checks
-- skipped only for the versions the withdrawal itself writes, now also when the agent withdraws its own batch.
--
-- The door gets a withdraw_import tool for this (supabase/functions/ctx/door.ts); it reaches the live store only
-- once the door is deployed again.

set role ctx_owner;

-- What of a batch someone other than p_agent has changed, answered or built on since it was imported.
create function ctx.import_touched_by_others(p_batch text, p_agent text) returns text[]
language plpgsql stable security definer set search_path = ctx, pg_temp as $$
declare
  r record;
  hit boolean;
  out text[] := '{}';
begin
  -- Later versions of its records by anyone else, or carrying his yes.
  for r in select br.record_id as id, k.home
             from ctx.import_batch_records br join ctx.records rr on rr.id = br.record_id join ctx.kinds k on k.kind = rr.kind
            where br.batch = p_batch and k.editable order by br.record_id loop
    execute format('select exists (select 1 from ctx.%I t where t.id = $1 and t.version > 1
                      and (t.by_agent is distinct from $2 or t.backing_answer is not null
                           or nullif(to_jsonb(t) ->> ''backing_word'', '''') is not null))', r.home || '_v')
      into hit using r.id, p_agent;
    if hit then
      out := out || r.id;
    end if;
  end loop;
  -- His answers to its questions (an answer that came in with the batch doesn't count).
  out := out || array(select distinct a.question_id from ctx.answers_v a join ctx.import_batch_records br on br.record_id = a.question_id
                       where br.batch = p_batch
                         and a.id not in (select record_id from ctx.import_batch_records where batch = p_batch)
                       order by 1);
  -- Records outside it that quote it or link to it, any version written by anyone else.
  for r in select distinct x.id, k.home from (
             select q.id from ctx.quote_uses q join ctx.import_batch_records br on br.record_id = q.quote_word where br.batch = p_batch
             union
             select l.id from ctx.links_v l join ctx.import_batch_records br on br.record_id in (l.from_id, l.to_id) where br.batch = p_batch
           ) x
           join ctx.records rr on rr.id = x.id join ctx.kinds k on k.kind = rr.kind
           where x.id not in (select record_id from ctx.import_batch_records where batch = p_batch) order by x.id loop
    execute format('select exists (select 1 from ctx.%I t where t.id = $1 and t.by_agent is distinct from $2)', r.home || '_v')
      into hit using r.id, p_agent;
    if hit then
      out := out || r.id;
    end if;
  end loop;
  return array(select distinct u from unnest(out) u order by 1);
end $$;

create or replace function ctx.withdraw_import(p_batch text, p_why text) returns jsonb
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
  touched text[];
begin
  select * into b from ctx.import_batches where id = p_batch;
  if not found then
    perform ctx.refuse('input', format('no import batch %s', p_batch));
  end if;
  if not l.admin then
    -- An agent withdraws only a batch its own lane opened (begin_import kept the lane's agent in by_agent).
    if b.by_agent is distinct from l.agent then
      perform ctx.refuse('V8', format('the %s lane withdraws only an import it ran; %s was run by %s. The person withdraws any import, as the admin user',
        l.agent, p_batch, b.by_agent));
    end if;
    -- And only while nobody else has changed it or built on it since.
    touched := ctx.import_touched_by_others(p_batch, l.agent);
    if cardinality(touched) > 0 then
      perform ctx.refuse('V8', format('since %s, someone other than %s changed, answered or built on %s. The person withdraws it, as the admin user',
        p_batch, l.agent, array_to_string(touched, ', ')));
    end if;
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

revoke all on function ctx.import_touched_by_others(text, text) from public;

reset role;
