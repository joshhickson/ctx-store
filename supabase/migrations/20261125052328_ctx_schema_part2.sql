-- ctx's store, part 2 of 2 (part 1: 20261125052140_ctx_schema_part1.sql). Applied live as its own migration,
-- so it sets the owner role again, as the live one did.
set role ctx_owner;

create function ctx.tg_tasks() returns trigger
language plpgsql as $$
begin
  if btrim(NEW.title) = '' or btrim(NEW.owner) = '' then
    perform ctx.refuse('input', 'a task needs a title and an owner ("josh" when it waits on him)');
  end if;
  return NEW;
end $$;

create function ctx.tg_notes() returns trigger
language plpgsql as $$
declare
  marker text := (ctx.lane()).draft_marker;
begin
  if NEW.note_type = 'draft' and marker is not null and position(marker in NEW.text) = 0 then
    perform ctx.refuse('V8', format('drafts in the %s lane are marked "%s"', (ctx.lane()).agent, marker));
  end if;
  return NEW;
end $$;

create function ctx.tg_terms() returns trigger
language plpgsql as $$
begin
  if btrim(NEW.term) = '' then
    perform ctx.refuse('input', 'no term given');
  end if;
  if NEW.status = 'defined' then
    perform ctx.check_v1(NEW.quote, NEW.quote_word, NEW.quote_cuts, 'his definition');
  end if;
  return NEW;
end $$;

create function ctx.tg_checks() returns trigger
language plpgsql as $$
declare
  w text;
begin
  if not exists (select 1 from ctx.records where id = NEW.target_id) then
    perform ctx.refuse('V4', format('no record %s to check', NEW.target_id));
  end if;
  if btrim(NEW.what_checked) = '' or btrim(NEW.against_what) = '' then
    perform ctx.refuse('V4', 'a check says what was checked (what_checked) and against what (against_what)');
  end if;
  foreach w in array NEW.against_words loop
    if not exists (select 1 from ctx.words_v where id = w) then
      perform ctx.refuse('V4', format('against_words: %s is not a captured message of his', w));
    end if;
  end loop;
  return NEW;
end $$;

create function ctx.tg_links() returns trigger
language plpgsql as $$
begin
  if NEW.from_id = NEW.to_id then
    perform ctx.refuse('input', 'a link joins two different records');
  end if;
  if not (ctx.lane()).admin and not (ctx.lane()).read_all
     and (NEW.link_kind <> 'serves' or (select kind from ctx.records where id = NEW.from_id) <> 'task'
          or not ctx.can_read_record(NEW.from_id) or not ctx.can_read_record(NEW.to_id)) then
    perform ctx.refuse('V8', format('the %s lane links only its own tasks to what they serve', (ctx.lane()).agent));
  end if;
  return NEW;
end $$;

do $$
declare
  k record;
  t text;
begin
  for k in select kind, home from ctx.kinds loop
    execute format('create trigger a_base before insert on ctx.%I for each row execute function ctx.tg_base()', k.home || '_v');
    execute format('create trigger z_no_change before update or delete on ctx.%I for each row execute function ctx.tg_no_change()', k.home || '_v');
    execute format('create trigger z_no_truncate before truncate on ctx.%I for each statement execute function ctx.tg_no_change()', k.home || '_v');
    if k.kind in ('project', 'project_link', 'words', 'rule', 'decision', 'question', 'answer', 'task', 'note', 'term', 'check', 'link') then
      execute format('create trigger b_%s before insert on ctx.%I for each row execute function ctx.%I()', k.kind, k.home || '_v', 'tg_' || k.home);
    end if;
  end loop;
  foreach t in array array['records', 'aliases', 'deliveries', 'refusals', 'audit_runs', 'audit_findings', 'why_fallbacks'] loop
    execute format('create trigger z_no_change before update or delete on ctx.%I for each row execute function ctx.tg_no_change()', t);
    execute format('create trigger z_no_truncate before truncate on ctx.%I for each statement execute function ctx.tg_no_change()', t);
  end loop;
end $$;

-- 6. Writing: the functions behind the door ------------------------------------------------------------------

create function ctx.columns_of(p_table text) returns text[]
language sql stable as $$
  select array_agg(attname::text order by attnum) from pg_attribute
   where attrelid = ('ctx.' || p_table)::regclass and attnum > 0 and not attisdropped
$$;

-- Adds a record of any kind. The store sets its ID, version, time and writer.
create function ctx.add(p_kind text, p_fields jsonb) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  k ctx.kinds;
  tbl text;
  cols text[];
  keys text[];
  bad text;
  list text;
  res record;
begin
  select * into k from ctx.kinds where kind = p_kind;
  if not found then
    perform ctx.refuse('input', format('no kind %s; the kinds are: %s', p_kind,
                                       (select string_agg(kind, ', ' order by kind) from ctx.kinds)));
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    perform ctx.refuse('input', 'the fields are a JSON object');
  end if;
  tbl := k.home || '_v';
  cols := ctx.columns_of(tbl);
  select array_agg(key) into keys from jsonb_object_keys(p_fields) key;
  if keys is null then
    perform ctx.refuse('input', 'no fields given');
  end if;
  if 'id' = any (keys) and k.kind <> 'project' then
    perform ctx.refuse('V5', 'the store assigns IDs; leave out "id"');
  end if;
  if 'recorded_at' = any (keys) then
    perform ctx.refuse('V6', 'times come from the store''s clock; leave out "recorded_at"');
  end if;
  select string_agg(x, ', ') into bad from unnest(keys) x
   where x in ('version', 'by_agent', 'by_session', 'by_subagent', 'norm', 'shape');
  if bad is not null then
    perform ctx.refuse('input', format('%s: set by the store', bad));
  end if;
  select string_agg(x, ', ') into bad from unnest(keys) x where not (x = any (cols));
  if bad is not null then
    perform ctx.refuse('input', format('a %s has no field %s; its fields are: %s', k.kind, bad,
      (select string_agg(c, ', ') from unnest(cols) c
        where c not in ('id', 'version', 'recorded_at', 'by_agent', 'by_session', 'by_subagent', 'norm', 'shape'))));
  end if;
  select string_agg(quote_ident(x), ', ') into list from unnest(keys) x;
  execute format('insert into ctx.%I (%s) select %s from jsonb_populate_record(null::ctx.%I, $1) returning id, version',
                 tbl, list, list, tbl)
     into res using p_fields;
  return jsonb_build_object('id', res.id, 'version', res.version, 'kind', k.kind);
end $$;

-- V9. Edits a record: names the version it changes, and writes the next version.
create function ctx.update(p_id text, p_version int, p_changes jsonb) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  k ctx.kinds;
  tbl text;
  cur jsonb;
  cur_v int;
  merged jsonb;
  cols text[];
  bad text;
  list text;
  res record;
begin
  select kd.* into k from ctx.records r join ctx.kinds kd on kd.kind = r.kind where r.id = p_id;
  if not found then
    perform ctx.refuse('input', format('no record %s', p_id));
  end if;
  if not k.editable then
    perform ctx.refuse('V9', format('a %s is written once and never edited (his words, answers, turn logs and checks); add a new one', k.kind));
  end if;
  if p_changes is null or jsonb_typeof(p_changes) <> 'object' or p_changes = '{}'::jsonb then
    perform ctx.refuse('input', 'changes are a JSON object of fields');
  end if;
  tbl := k.home || '_v';
  execute format('select to_jsonb(t) from ctx.%I t where id = $1 order by version desc limit 1', tbl)
     into cur using p_id;
  cur_v := (cur ->> 'version')::int;
  if p_version is null or p_version <> cur_v then
    perform ctx.refuse('V9', format('%s is at version %s, not %s: it changed since it was read. Read it again and name the version you change',
                                    p_id, cur_v, coalesce(p_version::text, 'none')));
  end if;
  select string_agg(x, ', ') into bad from jsonb_object_keys(p_changes) x
   where x in ('id', 'version', 'project', 'recorded_at', 'by_agent', 'by_session', 'by_subagent', 'norm', 'shape');
  if bad is not null then
    perform ctx.refuse('input', format('%s: cannot be changed', bad));
  end if;
  cols := ctx.columns_of(tbl);
  select string_agg(x, ', ') into bad from jsonb_object_keys(p_changes) x where not (x = any (cols));
  if bad is not null then
    perform ctx.refuse('input', format('a %s has no field %s', k.kind, bad));
  end if;
  -- His yes backs the version it was given for, not the next one: a new version carries its own backing.
  -- (A rule's text_is_his anchor and a term's definition are his words themselves, re-checked by V1.)
  merged := cur - 'backing_answer';
  if k.kind <> 'term' then
    merged := merged - 'quote';
    if k.kind <> 'rule' or not coalesce((cur ->> 'text_is_his')::boolean, false) then
      merged := merged - 'quote_word' - 'quote_cuts';
    end if;
  end if;
  merged := merged || p_changes || jsonb_build_object('version', cur_v + 1);
  select string_agg(quote_ident(c), ', ') into list from unnest(cols) c;
  begin
    execute format('insert into ctx.%I (%s) select %s from jsonb_populate_record(null::ctx.%I, $1) returning id, version',
                   tbl, list, list, tbl)
       into res using merged;
  exception when unique_violation then
    perform ctx.refuse('V9', format('%s changed at the same time; read it again and name the version you change', p_id));
  end;
  return jsonb_build_object('id', res.id, 'version', res.version, 'kind', k.kind);
end $$;

-- Records his answer (his pick or his words, from a captured message) and marks the question answered.
create function ctx.answer(p_question text, p_fields jsonb) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  q record;
  res jsonb;
begin
  select * into q from ctx.questions where id = p_question;
  if not found then
    perform ctx.refuse('input', format('no question %s', p_question));
  end if;
  res := ctx.add('answer', coalesce(p_fields, '{}'::jsonb) - 'project' || jsonb_build_object('question_id', p_question));
  perform ctx.update(p_question, q.version, '{"status": "answered"}'::jsonb);
  return res || jsonb_build_object('question', p_question);
end $$;

create function ctx.add_alias(p_namespace text, p_alias text, p_record text) returns jsonb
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
  select record_id into prior from ctx.aliases where namespace = p_namespace and alias = p_alias;
  if found then
    perform ctx.refuse('V5', format('%s %s already maps to %s', p_namespace, p_alias, prior));
  end if;
  insert into ctx.aliases (namespace, alias, record_id, by_agent) values (p_namespace, p_alias, p_record, (ctx.lane()).agent);
  return jsonb_build_object('alias', p_namespace || ' ' || p_alias, 'id', p_record);
end $$;

create function ctx.record_delivery(p_hook text, p_project text, p_size int, p_given text[], p_left_out text[])
returns bigint
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  n bigint;
begin
  insert into ctx.deliveries (session, agent, project, hook, size_chars, given, left_out)
  values (nullif(current_setting('ctx.session', true), ''), (ctx.lane()).agent, p_project, p_hook,
          coalesce(p_size, 0), coalesce(p_given, '{}'), coalesce(p_left_out, '{}'))
  returning id into n;
  return n;
end $$;

create function ctx.log_refusal(p_tool text, p_code text, p_detail text) returns void
language plpgsql security definer set search_path = ctx, pg_temp as $$
begin
  insert into ctx.refusals (agent, session, tool, check_code, detail)
  values ((ctx.lane()).agent, nullif(current_setting('ctx.session', true), ''), p_tool, p_code, left(p_detail, 2000));
end $$;

-- The door's key check: the hash of a key, never the key. Only the database's main user can call it.
create function ctx.door_key(p_hash text) returns table (label text, lane_role text, agent text, hook_route boolean)
language sql stable security definer set search_path = ctx, pg_temp as $$
  select k.label, k.lane_role, l.agent, l.hook_route
    from ctx.agent_keys k join ctx.lane_roles l on l.role = k.lane_role
   where k.key_hash = p_hash and k.revoked_at is null
$$;

-- V5: an old ID (an alias such as "ledger D16") or a ctx ID, to the record's ctx ID.
create function ctx.resolve(p_namespace text, p_alias text) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  rid text;
begin
  select a.record_id into rid from ctx.aliases a where a.namespace = p_namespace and a.alias = p_alias;
  if rid is null or not ctx.can_read_record(rid) then
    return null;
  end if;
  return rid;
end $$;

-- the why rule's fallback: a session that traces a failure to a rule or decision kept without its reason (in a
-- contextual debt report, or from an audit finding) switches that project to plan B's way, and he is told.
create function ctx.why_fallback(p_project text, p_evidence text, p_detail text) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  t jsonb;
begin
  if not exists (select 1 from ctx.projects where id = p_project) then
    perform ctx.refuse('input', format('no project %s', p_project));
  end if;
  perform ctx.check_lane('task', p_project, '{}');
  if not ctx.can_read_record(p_evidence) then
    perform ctx.refuse('input', format('%s is not a record this key may read: name the record that traces the failure (a claim, note or check pointing to the report)', p_evidence));
  end if;
  if coalesce(btrim(p_detail), '') = '' then
    perform ctx.refuse('input', 'say which rule or decision, kept without its reason, the failure was traced to (detail)');
  end if;
  if exists (select 1 from ctx.why_fallbacks where project = p_project) then
    return jsonb_build_object('project', p_project, 'already', true);
  end if;
  t := ctx.add('task', jsonb_build_object(
    'project', p_project, 'owner', 'josh', 'task_type', 'ask',
    'title', format('%s now asks "why?" for every choice without a reason (plan B''s way), under your why rule', p_project),
    'detail', format('Traced to a rule or decision kept without its reason: %s (evidence %s).', p_detail, p_evidence)));
  insert into ctx.why_fallbacks (project, evidence_id, detail, by_agent, by_session, told_task)
  values (p_project, p_evidence, p_detail, (ctx.lane()).agent, nullif(current_setting('ctx.session', true), ''), t ->> 'id');
  return jsonb_build_object('project', p_project, 'told', t ->> 'id');
end $$;

-- 7. Reading: the working set, briefs, his words, what waits on him, what each session was given ------------

create function ctx.pacific(t timestamptz) returns text
language sql stable as $$
  select to_char(t at time zone 'America/Los_Angeles', 'YYYY-MM-DD HH24:MI')
$$;

-- Whether this key may read a record (its project, tags, and for rules their scope).
create function ctx.can_read_record(p_id text) returns boolean
language plpgsql stable as $$
declare
  k ctx.kinds;
  j jsonb;
begin
  select kd.* into k from ctx.records r join ctx.kinds kd on kd.kind = r.kind where r.id = p_id;
  if not found then
    return false;
  end if;
  execute format('select to_jsonb(x) from ctx.%I x where id = $1', k.home) into j using p_id;
  return ctx.can_read(j ->> 'project',
                      array(select jsonb_array_elements_text(coalesce(j -> 'tags', '[]'::jsonb))),
                      k.kind,
                      array(select jsonb_array_elements_text(coalesce(j -> 'scope_projects', '[]'::jsonb))));
end $$;

-- One line for any record.
create function ctx.describe(p_id text) returns text
language plpgsql stable as $$
declare
  k ctx.kinds;
  j jsonb;
begin
  select kd.* into k from ctx.records r join ctx.kinds kd on kd.kind = r.kind where r.id = p_id;
  if not found then
    return p_id || ' (no such record)';
  end if;
  execute format('select to_jsonb(x) from ctx.%I x where id = $1', k.home) into j using p_id;
  if k.kind = 'words' then
    return format('%s, his words (%s, %s): "%s"', p_id, j ->> 'source_kind',
                  ctx.pacific((j ->> 'said_at')::timestamptz), j ->> 'text');
  end if;
  return format('%s, %s (%s): %s', p_id, k.kind, j ->> 'status',
                coalesce(j ->> 'text', j ->> 'title', j ->> 'term', j ->> 'what_happened', j ->> 'what_checked',
                         j ->> 'query', j ->> 'path', j ->> 'name', j ->> 'option', j ->> 'quote',
                         (j ->> 'from_id') || ' ' || (j ->> 'link_kind') || ' ' || (j ->> 'to_id'), ''));
end $$;

create function ctx.rule_line(r ctx.rules) returns text
language sql stable as $$
  select format('RULE %s%s: %s | why: %s | scope: %s%s%s | %s%s',
    r.id,
    case when r.text_is_his then ' (his words)' else ' (session-written)' end,
    r.text,
    coalesce(nullif(btrim(r.reason), ''), 'not known; ' || r.why_question || ' asks him', 'no reason given'),
    array_to_string(r.scope_projects, ', '),
    case when cardinality(r.scope_paths) > 0 then '; paths ' || array_to_string(r.scope_paths, ', ') else '' end,
    case when cardinality(r.scope_agents) > 0 then '; agents ' || array_to_string(r.scope_agents, ', ') else '' end,
    concat_ws('; ', 'ends ' || r.ends_on, 'review ' || r.review_on),
    case when r.review_on < (now() at time zone 'America/Los_Angeles')::date
           or r.ends_on < (now() at time zone 'America/Los_Angeles')::date
         then ' | PAST REVIEW: ask him whether to end it or keep it until when' else '' end)
$$;

-- D1's working set (plan B 1.6 and section 4): rules in force for this project and every project, with
-- reason, scope and end; open questions; decisions not settled; deadlines within 48 hours from every
-- session; the last three turn logs; his last words; the projects joined to it, one line each; the audit's
-- findings. A fixed budget; it always ends with what was left out, and with "ctx wins".
create function ctx.start_here(p_project text, p_budget int default 12000) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  sess text := nullif(current_setting('ctx.session', true), '');
  budget int := greatest(coalesce(p_budget, 12000), 1000);
  out text;
  given text[] := '{}';
  left_out text[] := '{}';
  joined text[];
  it record;
  foot text;
begin
  if not exists (select 1 from ctx.projects where id = p_project) or not ctx.can_read_project(p_project) then
    perform ctx.refuse('input', format('no project %s that this key may read', p_project));
  end if;
  select coalesce(array_agg(case when pl.from_project = p_project then pl.to_project else pl.from_project end), '{}')
    into joined
    from ctx.project_links pl
   where pl.status = 'active' and p_project in (pl.from_project, pl.to_project);

  out := format('ctx working set for %s, at %s US Pacific (the store''s clock). Records are ids; ask ctx for any of them.',
                p_project, ctx.pacific(now()));
  for it in
    with items as (
      select 1 as prio, row_number() over (order by (p_project = any (r.scope_projects)) desc, r.id) as ord,
             r.id, ctx.rule_line(r) as line
        from ctx.rules r
       where r.status = 'in_force'
         and (r.scope_projects && array[p_project, 'all']
              or exists (select 1 from ctx.links l where l.status = 'active' and l.link_kind = 'applies_to'
                                                     and l.from_id = r.id and l.to_id = p_project))
         and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)
      union all
      select 2, row_number() over (order by q.gating desc, q.id), q.id,
             format('OPEN QUESTION %s%s: %s Options: %s', q.id, case when q.gating then ' (gating)' else '' end,
                    q.text, array_to_string(q.options, ' / '))
        from ctx.questions q
       where q.status = 'open' and q.project = p_project and ctx.can_read(q.project, q.tags)
      union all
      select 3, row_number() over (order by d.id), d.id,
             format('NOT SETTLED %s (proposed by %s): %s', d.id, d.by_agent, d.text)
        from ctx.decisions d
       where d.status = 'proposed' and d.project = p_project and ctx.can_read(d.project, d.tags)
      union all
      select 4, row_number() over (order by t.due), t.id,
             format('DUE %s %s: %s (owner %s, %s)', ctx.pacific(t.due), t.id, t.title, t.owner, t.status)
        from ctx.tasks t
       where t.status in ('open', 'doing', 'blocked') and t.due <= now() + interval '48 hours'
         and (t.project = p_project or t.project = any (joined)) and ctx.can_read(t.project, t.tags)
      union all
      select 5, row_number() over (order by h.recorded_at desc), h.id,
             format('TURN %s (session %s, %s): %s Next: %s', h.id, h.by_session, ctx.pacific(h.recorded_at),
                    h.what_happened, coalesce(h.next, '-'))
        from (select * from ctx.turns h
               where h.project = p_project and ctx.can_read(h.project, h.tags)
                 and (sess is null or h.by_session = sess
                      or not exists (select 1 from ctx.turns s where s.project = p_project and s.by_session = sess))
               order by h.recorded_at desc limit 3) h
      union all
      select 6, row_number() over (order by w.said_at desc), w.id,
             format('HIS WORDS %s (%s): "%s"', w.id, ctx.pacific(w.said_at), w.text)
        from (select * from ctx.words w
               where w.project = p_project and ctx.can_read(w.project, w.tags)
               order by w.said_at desc limit 2) w
      union all
      select 7, row_number() over (order by p.id), p.id,
             format('JOINED %s (%s): %s; %s; paths %s', p.id,
                    (select pl.join_kind from ctx.project_links pl
                      where pl.status = 'active' and p.id in (pl.from_project, pl.to_project)
                        and p_project in (pl.from_project, pl.to_project) limit 1),
                    p.name, p.status, array_to_string(p.paths, ', '))
        from ctx.projects p where p.id = any (joined) and ctx.can_read_project(p.id)
      union all
      select 8, row_number() over (order by f.id), coalesce(f.record_id, 'audit-' || f.id),
             format('AUDIT %s: %s', f.code, f.detail)
        from ctx.audit_findings f
       where f.project = p_project and f.run_id = (select max(id) from ctx.audit_runs)
         and (f.record_id is null or ctx.can_read_project(p_project) and (ctx.lane()).read_all)
    )
    select * from items order by prio, ord
  loop
    if length(out) + length(it.line) + 1 <= budget - 300 then
      out := out || chr(10) || it.line;
      given := given || it.id;
    else
      left_out := left_out || it.id;
    end if;
  end loop;

  foot := case when cardinality(left_out) = 0 then 'Nothing in scope was left out.'
               else format('%s more items in scope were left out: ask ctx (whats_waiting, words_about, brief_for).',
                           cardinality(left_out)) end
          || ' If a summary, seed or file disagrees with this, ctx wins; ask.';
  out := out || chr(10) || foot;
  perform ctx.record_delivery('D1', p_project, length(out), given, left_out);
  return out;
end $$;

-- C1's brief for one task: the task, the records linked to it (his words quoted whole), the project's rules in
-- force, its open questions, and the checks on the task.
create function ctx.brief_for(p_task text, p_budget int default 6000) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  t record;
  budget int := greatest(coalesce(p_budget, 6000), 1500);
  out text;
  given text[] := '{}';
  left_out text[] := '{}';
  it record;
begin
  select * into t from ctx.tasks where id = p_task;
  if not found or not ctx.can_read(t.project, t.tags) then
    perform ctx.refuse('input', format('no task %s that this key may read', p_task));
  end if;
  out := format('Brief for %s, from ctx at %s US Pacific. TASK %s (%s, owner %s%s): %s%s', p_task, ctx.pacific(now()),
                t.id, t.status, t.owner, coalesce(', due ' || ctx.pacific(t.due), ''), t.title,
                coalesce(chr(10) || t.detail, ''));
  given := given || t.id;
  for it in
    with items as (
      select 1 as prio, row_number() over (order by l.id) as ord, o.id,
             format('LINKED (%s): %s', l.link_kind, ctx.describe(o.id)) as line
        from ctx.links l
        join ctx.records o on o.id = case when l.from_id = p_task then l.to_id else l.from_id end
       where l.status = 'active' and p_task in (l.from_id, l.to_id) and ctx.can_read_record(o.id)
      union all
      select 2, row_number() over (order by r.id), r.id, ctx.rule_line(r)
        from ctx.rules r
       where r.status = 'in_force' and r.scope_projects && array[t.project, 'all']
         and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)
      union all
      select 3, row_number() over (order by q.id), q.id,
             format('OPEN QUESTION %s: %s Options: %s', q.id, q.text, array_to_string(q.options, ' / '))
        from ctx.questions q
       where q.status = 'open' and q.project = t.project and ctx.can_read(q.project, q.tags)
      union all
      select 4, row_number() over (order by c.id), c.id,
             format('CHECK %s (%s, by session %s): %s, against %s', c.id, c.verdict, c.by_session, c.what_checked, c.against_what)
        from ctx.checks c where c.target_id = p_task and ctx.can_read_record(c.id)
    )
    select * from items order by prio, ord
  loop
    if length(out) + length(it.line) + 1 <= budget - 200 then
      out := out || chr(10) || it.line;
      given := given || it.id;
    else
      left_out := left_out || it.id;
    end if;
  end loop;
  out := out || chr(10) || case when cardinality(left_out) = 0 then 'Nothing linked was left out.'
                                else format('%s more items were left out: ask ctx.', cardinality(left_out)) end
             || ' If a summary, seed or file disagrees with this, ctx wins; ask.';
  perform ctx.record_delivery('C1', t.project, length(out), given, left_out);
  return out;
end $$;

-- His earlier words that match (Postgres full-text search), and glossary entries for the terms (T1).
create function ctx.words_about(p_terms text, p_project text default null) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  out text := '';
  it record;
begin
  for it in
    select w.id, w.said_at, w.text
      from ctx.words w
     where to_tsvector('english', w.text) @@ websearch_to_tsquery('english', p_terms)
       and (p_project is null or w.project = p_project) and ctx.can_read(w.project, w.tags)
     order by ts_rank(to_tsvector('english', w.text), websearch_to_tsquery('english', p_terms)) desc, w.said_at desc
     limit 8
  loop
    out := out || format('HIS WORDS %s (%s): "%s"', it.id, ctx.pacific(it.said_at), it.text) || chr(10);
  end loop;
  for it in
    select g.id, g.term, g.quote, g.other_names, g.status
      from ctx.terms g
     where g.status <> 'retired' and (p_project is null or g.project = p_project) and ctx.can_read(g.project, g.tags)
       and (position(lower(g.term) in lower(p_terms)) > 0
            or exists (select 1 from unnest(g.other_names) o where position(lower(o) in lower(p_terms)) > 0))
  loop
    out := out || format('TERM %s "%s": %s%s', it.id, it.term,
                         case when it.status = 'defined' then 'his definition: "' || it.quote || '"'
                              else 'not defined by him yet' end,
                         case when cardinality(it.other_names) > 0
                              then '; his other names for it: ' || array_to_string(it.other_names, ', ') else '' end)
                  || chr(10);
  end loop;
  return coalesce(nullif(out, ''), 'Nothing of his matches "' || p_terms || '".');
end $$;

-- What waits on him: his tasks (deadlines first), open questions, and each session's latest "waiting on Josh".
create function ctx.whats_waiting(p_project text default null) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  out text := '';
  it record;
begin
  for it in
    select t.id, t.title, t.due, t.project from ctx.tasks t
     where t.owner = 'josh' and t.status in ('open', 'doing', 'blocked')
       and (p_project is null or t.project = p_project) and ctx.can_read(t.project, t.tags)
     order by t.due nulls last, t.id
  loop
    out := out || format('FOR JOSH %s (%s)%s: %s', it.id, it.project, coalesce(', due ' || ctx.pacific(it.due), ''), it.title) || chr(10);
  end loop;
  for it in
    select q.id, q.text, q.project, q.gating from ctx.questions q
     where q.status = 'open' and (p_project is null or q.project = p_project) and ctx.can_read(q.project, q.tags)
     order by q.gating desc, q.id
  loop
    out := out || format('QUESTION %s (%s)%s: %s', it.id, it.project, case when it.gating then ', gating' else '' end, it.text) || chr(10);
  end loop;
  for it in
    select distinct on (h.by_session) h.id, h.by_session, h.project, h.waiting_on_josh, h.recorded_at
      from ctx.turns h
     where cardinality(h.waiting_on_josh) > 0 and h.recorded_at > now() - interval '7 days'
       and (p_project is null or h.project = p_project) and ctx.can_read(h.project, h.tags)
     order by h.by_session, h.recorded_at desc
  loop
    out := out || format('SESSION %s (%s, %s, %s): waiting on Josh: %s', it.by_session, it.project, it.id,
                         ctx.pacific(it.recorded_at), array_to_string(it.waiting_on_josh, '; ')) || chr(10);
  end loop;
  return coalesce(nullif(out, ''), 'Nothing is waiting on him.');
end $$;

create function ctx.what_was_given(p_session text) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  out text := '';
  it record;
begin
  for it in
    select d.* from ctx.deliveries d
     where d.session = p_session and ctx.can_read_project(d.project) and (ctx.lane()).read_all
     order by d.at desc, d.id desc limit 20
  loop
    out := out || format('%s %s for %s: %s characters; gave %s records%s; left out %s%s', ctx.pacific(it.at), it.hook,
                         it.project, it.size_chars, cardinality(it.given),
                         case when cardinality(it.given) > 0 then ' (' || array_to_string(it.given[1:12], ', ') || ')' else '' end,
                         cardinality(it.left_out),
                         case when cardinality(it.left_out) > 0 then ' (' || array_to_string(it.left_out[1:12], ', ') || ')' else '' end)
           || chr(10);
  end loop;
  return coalesce(nullif(out, ''), 'Nothing recorded as given to session ' || p_session || '.');
end $$;

-- B2's look-up: the latest answer to an approval question naming exactly this action.
create function ctx.approval_for(p_project text, p_action text) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  it record;
begin
  select q.id as question, q.approve_option, a.id as answer, a.option into it
    from ctx.questions q
    join lateral (select * from ctx.answers x where x.question_id = q.id order by x.recorded_at desc, x.id desc limit 1) a on true
   where q.project = p_project and q.qtype = 'approval' and q.action = p_action and ctx.can_read(q.project, q.tags)
   order by a.recorded_at desc, a.id desc
   limit 1;
  if not found then
    return jsonb_build_object('approved', false, 'why', 'no answered approval names this exact action');
  end if;
  return jsonb_build_object('approved', it.option is not distinct from it.approve_option,
                            'question', it.question, 'answer', it.answer, 'picked', it.option);
end $$;

-- B2's look-up: the actions a project's reserved rules hold for his approval (RQ-191).
create function ctx.reserved_actions(p_project text) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
begin
  return coalesce((select string_agg(format('%s (%s)', r.action, r.id), chr(10) order by r.id)
                     from ctx.rules r
                    where r.status = 'in_force' and r.rule_kind = 'reserved' and r.scope_projects && array[p_project, 'all']
                      and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)), '');
end $$;

-- B1's look-up: paths that are frozen or retired (1.9, point 9: freezing is a status in ctx).
create function ctx.frozen_paths() returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
begin
  return coalesce((select string_agg(format('%s %s%s', s.status, s.path, coalesce(' -> ' || s.pointer, '')), chr(10) order by s.path)
                     from ctx.sources s
                    where s.status in ('frozen', 'retired') and ctx.can_read(s.project, s.tags)), '');
end $$;

-- 8. The daily audit (plan B 1.1, 1.4 Y1, 1.9, section 7) -------------------------------------------------------

create function ctx.audit_run(p_as_of timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  run bigint;
  why int := 0;
  it record;
  found_n int;
begin
  perform set_config('ctx.session', 'audit', true);
  perform set_config('ctx.subagent', '', true);
  insert into ctx.audit_runs (as_of) values (p_as_of) returning id into run;

  -- Tasks idle for 7 days.
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'idle_task', t.project, t.id,
         format('%s has not changed for %s days: %s', t.id, extract(day from p_as_of - t.recorded_at)::int, t.title)
    from ctx.tasks t
   where t.status in ('open', 'doing', 'blocked') and t.recorded_at < p_as_of - interval '7 days';

  -- Rules in force past their review or end date (his point 11).
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'past_review', r.project, r.id,
         format('%s is past its %s (%s); ask him whether to end it or keep it until when',
                r.id, case when r.ends_on < (p_as_of at time zone 'America/Los_Angeles')::date then 'end date' else 'review date' end,
                coalesce(r.ends_on, r.review_on))
    from ctx.rules r
   where r.status = 'in_force'
     and (r.review_on < (p_as_of at time zone 'America/Los_Angeles')::date
          or r.ends_on < (p_as_of at time zone 'America/Los_Angeles')::date);

  -- "Done", "checked" or "verified" with no passing check from another session (V4 should make this impossible).
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'unchecked_status', x.project, x.id, format('%s says "%s" but has no passing check', x.id, x.status)
    from (select id, project, status from ctx.tasks where status = 'done'
          union all
          select id, project, status from ctx.claims where status in ('checked', 'verified')) x
   where not exists (select 1 from ctx.checks c where c.target_id = x.id and c.verdict = 'pass');

  -- Notes holding rule or decision words (sessions routing around the checks, section 7).
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'note_rule_words', n.project, n.id,
         format('%s reads like a rule or decision; record it as one if it is: %s', n.id, left(n.text, 160))
    from ctx.notes n
   where n.status = 'active'
     and n.text ~* '\m(always|never|must|don''t|do not|rule|decided|decision|settled)\M';

  -- His messages with decision words that no decision, answer or link uses after a day (his point 8). They
  -- go to the next session in that project (start_here shows the latest run's findings).
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'unlinked_words', w.project, w.id,
         format('%s (%s) reads like a decision of his, and no record uses it: "%s"', w.id, ctx.pacific(w.said_at), left(w.text, 200))
    from ctx.words w
   where w.source_kind in ('message', 'survey_answer')
     and w.said_at < p_as_of - interval '1 day'
     and w.text ~* '\m(decide|decided|go with|go ahead|let''s|approve|approved|pick|choose|settled|always|never|don''t)\M'
     and not exists (select 1 from ctx.quote_uses u where u.quote_word = w.id)
     and not exists (select 1 from ctx.links l where w.id in (l.from_id, l.to_id))
     and not exists (select 1 from ctx.checks c where w.id = any (c.against_words));

  -- Rules in scope never delivered, for projects that had a session start in the last 7 days (section 7).
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'never_delivered', p.project, null,
         format('%s rules in force in %s''s scope were never delivered: %s', count(*), p.project,
                array_to_string((array_agg(r.id order by r.id))[1:10], ', '))
    from (select distinct project from ctx.deliveries where hook = 'D1' and at > p_as_of - interval '7 days') p
    join ctx.rules r on r.status = 'in_force' and r.scope_projects && array[p.project, 'all']
   where not exists (select 1 from ctx.deliveries d where r.id = any (d.given))
   group by p.project;

  -- Statuses that contradict the latest turn log (section 7): a task still open after a later turn log of
  -- its project names it as done.
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'turn_says_done', t.project, t.id,
         format('%s is still %s, but turn log %s says: %s', t.id, t.status, h.id, left(h.what_happened, 160))
    from ctx.tasks t
    join lateral (select * from ctx.turns h
                   where h.project = t.project and h.recorded_at >= t.recorded_at
                     and h.what_happened ~* ('\m' || ctx.re_escape(t.id) || '\M.{0,60}\m(done|finished|completed|fixed|closed)\M')
                   order by h.recorded_at desc limit 1) h on true
   where t.status in ('open', 'doing', 'blocked');

  -- Sources registered with no saved copy (his point 10).
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'no_saved_copy', s.project, s.id, format('%s (%s) has no saved copy', s.id, s.path)
    from ctx.sources s where s.status = 'live' and coalesce(btrim(s.saved_copy), '') = '';

  -- Refused writes in the last day, by check (section 7).
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'refusals', null, null, format('%s writes refused by %s in the last day', count(*), x.check_code)
    from ctx.refusals x where x.at > p_as_of - interval '1 day'
   group by x.check_code;

  -- Y1, as his why rule changes it: only in a project that has switched to plan B's way, one "why" question,
  -- once, for each pick of his without a reason, and for each rule kept without one. Elsewhere they stay marked
  -- "no reason given", and a rule whose reason is needed already has its "why" question (V3).
  for it in
    select a.id, format('Why "%s"? You picked it for %s ("%s") without a reason. One line is enough.',
                        a.option, q.id, left(q.text, 200)) as text, q.project
      from ctx.answers a join ctx.questions q on q.id = a.question_id
     where q.qtype = 'choice' and a.option is not null and coalesce(btrim(a.reason), '') = ''
       and exists (select 1 from ctx.why_fallbacks f where f.project = q.project)
       and not exists (select 1 from ctx.questions_v y where y.why_for = a.id)
    union all
    select r.id, format('Why does %s hold ("%s")? It has no reason on record. One line is enough.', r.id, left(r.text, 200)), r.project
      from ctx.rules r
     where r.status in ('proposed', 'in_force') and coalesce(btrim(r.reason), '') = '' and r.why_question is null
       and exists (select 1 from ctx.why_fallbacks f where f.project = r.project)
       and not exists (select 1 from ctx.questions_v y where y.why_for = r.id)
  loop
    begin
      perform ctx.add('question', jsonb_build_object(
        'project', it.project, 'qtype', 'why', 'why_for', it.id, 'text', it.text,
        'deciding_facts', 'Y1, plan B''s way: this project fell back to it under his why rule, so a choice with no reason gets one "why" question, once.'));
      why := why + 1;
    exception when sqlstate 'CX001' then
      continue;   -- the project's questions for today are used up (RQ-333): the next run asks
    end;
  end loop;

  select count(*) into found_n from ctx.audit_findings where run_id = run;
  return jsonb_build_object('run', run, 'findings', found_n, 'why_questions', why);
end $$;

-- 9. Who may call what ---------------------------------------------------------------------------------------

revoke all on all tables in schema ctx from public;
revoke all on all functions in schema ctx from public;
grant usage on schema ctx to ctx_claude_code, ctx_grok_bot, ctx_chat;
grant execute on function
  ctx.add(text, jsonb), ctx.update(text, int, jsonb), ctx.answer(text, jsonb), ctx.add_alias(text, text, text),
  ctx.record_delivery(text, text, int, text[], text[]), ctx.log_refusal(text, text, text),
  ctx.start_here(text, int), ctx.brief_for(text, int), ctx.words_about(text, text), ctx.whats_waiting(text),
  ctx.what_was_given(text), ctx.approval_for(text, text), ctx.frozen_paths(), ctx.resolve(text, text), ctx.reserved_actions(text), ctx.why_fallback(text, text, text)
  to ctx_claude_code, ctx_grok_bot, ctx_chat;

-- Claude chat reads the same views through Supabase's read-only connector (plan B 1.1, 1.7).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then
    execute 'grant usage on schema ctx to supabase_read_only_user';
    execute (select 'grant select on ' || string_agg('ctx.' || quote_ident(home), ', ')
                    || ', ctx.deliveries, ctx.audit_findings, ctx.why_fallbacks to supabase_read_only_user' from ctx.kinds);
  end if;
end $$;

reset role;
