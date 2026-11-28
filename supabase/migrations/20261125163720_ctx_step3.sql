-- ctx, build step 3 (plan B 1.10: "Build the Claude Code hooks and the generator, with a test project").
-- What the hook scripts and the generator need from the store, as step 2 handed them over
-- (the author's build notes, not published, "Handed to step 3"):
--   the look-ups for D2 (a brief's paths and terms), D3 (a path's project, rules and artifact status), D4 (his
--   earlier words, his terms, and changes since a session last synced) and B6 (a task's listed sources);
--   the generator's data (his page, AGENTS.md); C2's look-up (which ids are answered);
--   picks shown as picks, not as his words; a spooled message keeping the time he sent it;
--   guard and gate events (B1 to B8) logged by rule (plan B 5.3 "guard denials by rule", 8.2).
-- Nothing here deletes or rewrites a row. Every function reads through the caller's lane (can_read).
set role ctx_owner;

-- 1. Guard and gate events ------------------------------------------------------------------------------------

-- Each denial or block by a hook (B1 to B7), each would-block of B8 in observe mode, and each D2 denial of a brief,
-- by rule, so his page and the trial can count them (plan B 5.3, 8.2).
create table ctx.guard_events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  agent text,
  session text,
  project text,
  rule text not null check (rule ~ '^(B[1-8]|D[1-5]|C2|V7)$'),
  outcome text not null check (outcome in ('denied', 'blocked', 'would_block', 'held_back')),
  tool text,
  detail text
);
create trigger z_no_change before update or delete on ctx.guard_events for each row execute function ctx.tg_no_change();
create trigger z_no_truncate before truncate on ctx.guard_events for each statement execute function ctx.tg_no_change();

create function ctx.log_guard(p_project text, p_rule text, p_outcome text, p_tool text, p_detail text) returns bigint
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  n bigint;
begin
  if not (ctx.lane()).hook_route then
    perform ctx.refuse('V8', format('the %s lane has no hook route', (ctx.lane()).agent));
  end if;
  insert into ctx.guard_events (agent, session, project, rule, outcome, tool, detail)
  values ((ctx.lane()).agent, nullif(current_setting('ctx.session', true), ''), p_project, p_rule, p_outcome,
          left(p_tool, 200), left(p_detail, 2000))
  returning id into n;
  return n;
end $$;

-- 2. Picks shown as picks ----------------------------------------------------------------------------------------

-- A words record is his PICK, not his words, when its text is an option a session wrote and he picked: a survey
-- answer, a capture tagged "picked" (a migrated pick, or a button reply), or one that a note tagged "pick_label"
-- is about (for picks stored before this existed, such as CTX-W-0003: his words can't be edited, V9).
create function ctx.is_pick(p_id text, p_source_kind text, p_tags text[]) returns boolean
language sql stable as $$
  select p_source_kind = 'survey_answer' or 'picked' = any (coalesce(p_tags, '{}'))
      or exists (select 1 from ctx.links l join ctx.notes n on n.id = l.from_id
                  where l.to_id = p_id and l.link_kind = 'about' and l.status = 'active'
                    and n.status = 'active' and 'pick_label' = any (n.tags))
$$;

create function ctx.words_line(p_id text, p_said_at timestamptz, p_text text, p_source_kind text, p_tags text[])
returns text
language sql stable as $$
  select case when ctx.is_pick(p_id, p_source_kind, p_tags)
              then format('HIS PICK %s (%s): "%s" (the text of an option a session wrote; he picked it)',
                          p_id, ctx.pacific(p_said_at), p_text)
              else format('HIS WORDS %s (%s): "%s"', p_id, ctx.pacific(p_said_at), p_text) end
$$;

create or replace function ctx.describe(p_id text) returns text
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
    return format('%s, %s (%s, %s): "%s"', p_id,
                  case when ctx.is_pick(p_id, j ->> 'source_kind', array(select jsonb_array_elements_text(j -> 'tags')))
                       then 'his pick of an option a session wrote' else 'his words' end,
                  j ->> 'source_kind', ctx.pacific((j ->> 'said_at')::timestamptz), j ->> 'text');
  end if;
  return format('%s, %s (%s): %s', p_id, k.kind, j ->> 'status',
                coalesce(j ->> 'text', j ->> 'title', j ->> 'term', j ->> 'what_happened', j ->> 'what_checked',
                         j ->> 'query', j ->> 'path', j ->> 'name', j ->> 'option', j ->> 'quote',
                         (j ->> 'from_id') || ' ' || (j ->> 'link_kind') || ' ' || (j ->> 'to_id'), ''));
end $$;

create or replace function ctx.words_about(p_terms text, p_project text default null) returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  out text := '';
  it record;
begin
  for it in
    select w.id, w.said_at, w.text, w.source_kind, w.tags
      from ctx.words w
     where to_tsvector('english', w.text) @@ websearch_to_tsquery('english', p_terms)
       and (p_project is null or w.project = p_project) and ctx.can_read(w.project, w.tags)
     order by ts_rank(to_tsvector('english', w.text), websearch_to_tsquery('english', p_terms)) desc, w.said_at desc
     limit 8
  loop
    out := out || ctx.words_line(it.id, it.said_at, it.text, it.source_kind, it.tags) || chr(10);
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

-- D1's working set, as in the first migration, with his picks shown as picks.
create or replace function ctx.start_here(p_project text, p_budget int default 12000) returns text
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
             ctx.words_line(w.id, w.said_at, w.text, w.source_kind, w.tags)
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

-- 3. The spool: a message captured while the store was unreachable keeps the time he sent it -------------------

create or replace function ctx.tg_words() returns trigger
language plpgsql as $$
begin
  if btrim(NEW.text) = '' then
    perform ctx.refuse('input', 'no words given');
  end if;
  -- What counts as his words: captured by a script (Claude Code's hooks, or the migration script, on the hook
  -- route), or relayed by an agent he instructs directly (Grok Bot, 1.7). Never typed in by a model.
  if not (ctx.lane()).admin then
    if coalesce(current_setting('ctx.route', true), '') = 'hook' and not (ctx.lane()).hook_route then
      perform ctx.refuse('V8', format('the %s lane has no hook route', (ctx.lane()).agent));
    end if;
    if NEW.source_kind in ('message', 'survey_answer', 'source_line')
       and coalesce(current_setting('ctx.route', true), '') <> 'hook' then
      perform ctx.refuse('V1', 'his messages, survey answers and migrated source lines are captured by scripts on the hook route, not written by a session');
    end if;
    if NEW.source_kind = 'instruction_to_agent' and not (ctx.lane()).relays_words then
      perform ctx.refuse('V1', format('the %s lane captures his words with its hooks, not as instructions it relays', (ctx.lane()).agent));
    end if;
  end if;
  if NEW.source_kind = 'source_line' then
    if coalesce(btrim(NEW.source_ref), '') = '' then
      perform ctx.refuse('V1', 'a migrated source line names its source (source_ref: the file and line)');
    end if;
    if NEW.said_at > now() then
      perform ctx.refuse('V6', 'said_at is later than now');
    end if;
  elsif NEW.channel = 'spool' and NEW.said_at is not null
        and coalesce(current_setting('ctx.route', true), '') = 'hook' then
    -- Spooled by a hook while the store was unreachable (plan B 1.6), replayed later: it keeps the hook's time,
    -- which can't be later than now or more than 30 days old (V6).
    if NEW.said_at > now() then
      perform ctx.refuse('V6', 'said_at is later than now');
    end if;
    if NEW.said_at < now() - interval '30 days' then
      perform ctx.refuse('V6', 'a spooled message older than 30 days is not replayed; it stays in the spool for him');
    end if;
  else
    NEW.said_at := now();
  end if;
  return NEW;
end $$;

-- 4. Paths: which project a path belongs to, and what covers it ------------------------------------------------

create function ctx.norm_path(p text) returns text
language sql immutable as $$
  select lower(regexp_replace(rtrim(replace(coalesce(p, ''), '\', '/'), '/'), '/+', '/', 'g'))
$$;

-- Whether path p is the path q or inside it.
create function ctx.path_in(p text, q text) returns boolean
language sql immutable as $$
  select ctx.norm_path(q) <> '' and (ctx.norm_path(p) = ctx.norm_path(q)
         or left(ctx.norm_path(p), length(ctx.norm_path(q)) + 1) = ctx.norm_path(q) || '/')
$$;

-- The project a path belongs to: the readable project with the longest matching path.
create function ctx.path_project(p_path text) returns text
language sql stable as $$
  select p.id from ctx.projects p, unnest(p.paths) pp
   where ctx.path_in(p_path, pp) and ctx.can_read_project(p.id)
   order by length(ctx.norm_path(pp)) desc, p.id limit 1
$$;

-- Why a rule can't be briefed as it stands (D2): it is in conflict with another record, or a question about it
-- is open. Null when neither.
create function ctx.rule_trouble(p_rule text) returns text
language sql stable as $$
  select coalesce(
    (select format('%s is in conflict with %s', p_rule,
                   case when l.from_id = p_rule then l.to_id else l.from_id end)
       from ctx.links l
      where l.status = 'active' and l.link_kind = 'conflicts' and p_rule in (l.from_id, l.to_id) limit 1),
    (select format('%s has an open question, %s', p_rule, q.id)
       from ctx.questions q
      where q.status = 'open'
        and (p_rule = any (q.about) or q.why_for = p_rule
             or q.id = (select r.why_question from ctx.rules r where r.id = p_rule)
             or exists (select 1 from ctx.links l where l.status = 'active' and l.link_kind = 'about'
                                                    and (l.from_id, l.to_id) in ((q.id, p_rule), (p_rule, q.id))))
      order by q.id limit 1))
$$;

-- What a hook needs on the session's computer to decide without the network (B1, D3, B6, D4's terms), fetched at
-- every session start and kept by the hook: the project, every project's paths, registered artifacts and sources,
-- rules with paths, his terms, reserved actions and frozen paths.
create function ctx.session_map(p_project text) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
begin
  if not exists (select 1 from ctx.projects where id = p_project) or not ctx.can_read_project(p_project) then
    perform ctx.refuse('input', format('no project %s that this key may read', p_project));
  end if;
  return jsonb_build_object(
    'at', ctx.pacific(now()),
    'project', (select jsonb_build_object('id', p.id, 'name', p.name, 'kind', p.project_kind, 'status', p.status,
                                          'paths', p.paths, 'residence', p.residence, 'allowed_md_paths', p.allowed_md_paths,
                                          'protocol_sources', p.protocol_sources)
                  from ctx.projects p where p.id = p_project),
    'projects', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'kind', p.project_kind,
                                                              'status', p.status, 'paths', p.paths, 'residence', p.residence)
                                           order by p.id)
                            from ctx.projects p where ctx.can_read_project(p.id)), '[]'),
    'sources', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'project', s.project, 'path', s.path,
                                                             'status', s.status, 'pointer', s.pointer) order by s.id)
                           from ctx.sources s where ctx.can_read(s.project, s.tags)), '[]'),
    'rule_paths', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'project', r.project, 'paths', r.scope_paths)
                                             order by r.id)
                              from ctx.rules r
                             where r.status in ('in_force', 'proposed') and cardinality(r.scope_paths) > 0
                               and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)), '[]'),
    'terms', coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'term', g.term, 'other_names', g.other_names,
                                                           'status', g.status) order by g.id)
                         from ctx.terms g where g.status <> 'retired' and ctx.can_read(g.project, g.tags)), '[]'),
    'reserved', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'action', r.action) order by r.id)
                            from ctx.rules r
                           where r.status = 'in_force' and r.rule_kind = 'reserved'
                             and r.scope_projects && array[p_project, 'all']
                             and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)), '[]'),
    'frozen', coalesce((select jsonb_agg(jsonb_build_object('path', s.path, 'status', s.status, 'pointer', s.pointer)
                                         order by s.path)
                          from ctx.sources s where s.status in ('frozen', 'retired') and ctx.can_read(s.project, s.tags)), '[]'));
end $$;

-- D3 (and D2's paths): for each path, the project it belongs to when that is not the session's project, with that
-- project's rules in force and open questions; a private data source; a registered artifact with its status and the
-- records linked to it; the rules whose paths cover it. "deny" lists rules covering a path that are in conflict or
-- have an open question (D2 denies such a brief). Records a delivery under p_hook when it gives anything.
create function ctx.path_context(p_project text, p_paths text[], p_hook text default 'D3') returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  lines text[] := '{}';
  given text[] := '{}';
  deny text[] := '{}';
  p text;
  owner text;
  op record;
  it record;
  rr ctx.rules;
  t text;
begin
  if p_hook not in ('D2', 'D3') then
    perform ctx.refuse('input', 'p_hook is D2 or D3');
  end if;
  foreach p in array coalesce(p_paths, '{}') loop
    owner := ctx.path_project(p);
    if owner is not null and owner <> p_project and not (owner = any (given)) then
      select * into op from ctx.projects where id = owner;
      lines := lines || format('PATH %s belongs to %s (%s, kind %s, %s)%s', p, op.id, op.name, op.project_kind, op.status,
                               coalesce('; joined to ' || p_project || ' as ' ||
                                        (select pl.join_kind from ctx.project_links pl where pl.status = 'active'
                                            and owner in (pl.from_project, pl.to_project)
                                            and p_project in (pl.from_project, pl.to_project) limit 1), ''));
      given := given || owner;
      if op.project_kind = 'data_source' or op.residence = 'local' then
        lines := lines || format('PRIVATE SOURCE %s: its material stays on his computer; ctx holds at most labels and counts', owner);
      end if;
      for rr in
        select r.* from ctx.rules r
         where r.status = 'in_force' and owner = any (r.scope_projects)
           and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)
         order by r.id
      loop
        lines := lines || ctx.rule_line(rr);
        given := given || rr.id;
      end loop;
      for it in
        select q.id, q.text, q.gating from ctx.questions q
         where q.status = 'open' and q.project = owner and ctx.can_read(q.project, q.tags)
         order by q.gating desc, q.id limit 5
      loop
        lines := lines || format('OPEN QUESTION %s (%s)%s: %s', it.id, owner, case when it.gating then ', gating' else '' end, it.text);
        given := given || it.id;
      end loop;
    end if;
    for it in
      select s.* from ctx.sources s
       where ctx.path_in(p, s.path) and ctx.can_read(s.project, s.tags) and not (s.id = any (given))
    loop
      lines := lines || format('ARTIFACT %s (%s, project %s): %s%s%s', it.id, it.status, it.project, it.path,
                               coalesce(' -> ' || it.pointer, ''),
                               coalesce('; ' || (select string_agg(ctx.describe(case when l.from_id = it.id then l.to_id else l.from_id end), '; ')
                                                   from ctx.links l where l.status = 'active' and it.id in (l.from_id, l.to_id)
                                                     and ctx.can_read_record(case when l.from_id = it.id then l.to_id else l.from_id end)), ''));
      given := given || it.id;
    end loop;
    for rr in
      select r.* from ctx.rules r
       where r.status in ('in_force', 'proposed') and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)
         and exists (select 1 from unnest(r.scope_paths) sp where ctx.path_in(p, sp))
       order by r.id
    loop
      if not (rr.id = any (given)) then
        lines := lines || (ctx.rule_line(rr) || case when rr.status = 'proposed' then ' | PROPOSED, not in force' else '' end);
        given := given || rr.id;
      end if;
      t := ctx.rule_trouble(rr.id);
      if t is not null then
        deny := deny || format('%s covers %s, and %s: brief the stricter rule, or wait for his answer', rr.id, p, t);
      end if;
    end loop;
  end loop;
  if cardinality(lines) > 0 then
    perform ctx.record_delivery(p_hook, p_project, length(array_to_string(lines, chr(10))), given, '{}');
  end if;
  return jsonb_build_object('text', array_to_string(lines, chr(10)), 'given', to_jsonb(given), 'deny', to_jsonb(deny));
end $$;

-- 5. D2: a subagent's brief ------------------------------------------------------------------------------------

-- What a subagent gets, whatever its brief says (plan B 1.6 D2): the rules in force for the project and every
-- project; rules, open questions and projects for the paths the brief names (and denials, as path_context); the
-- project's open questions; his terms named in the brief; his words that match those terms. Budget in characters
-- (about 1,500 tokens by default, plan B section 6). Records a D2 delivery with what was left out.
create function ctx.brief_context(p_project text, p_text text, p_paths text[], p_budget int default 6000) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  budget int := greatest(coalesce(p_budget, 6000), 1500);
  pc jsonb;
  out text;
  given text[] := '{}';
  left_out text[] := '{}';
  it record;
  terms text := '';
begin
  if not exists (select 1 from ctx.projects where id = p_project) or not ctx.can_read_project(p_project) then
    perform ctx.refuse('input', format('no project %s that this key may read', p_project));
  end if;
  pc := ctx.path_context(p_project, p_paths, 'D2');
  out := format('ctx, for this subagent (D2, from ctx at %s US Pacific; whatever the brief says, these hold; ctx wins):',
                ctx.pacific(now()));
  if pc ->> 'text' <> '' then
    out := out || chr(10) || (pc ->> 'text');
    given := given || array(select jsonb_array_elements_text(pc -> 'given'));
  end if;
  for it in
    with items as (
      select 1 as prio, row_number() over (order by (p_project = any (r.scope_projects)) desc, r.id) as ord, r.id,
             ctx.rule_line(r) as line
        from ctx.rules r
       where r.status = 'in_force' and r.scope_projects && array[p_project, 'all']
         and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)
      union all
      select 2, row_number() over (order by q.gating desc, q.id), q.id,
             format('OPEN QUESTION %s%s: %s', q.id, case when q.gating then ' (gating)' else '' end, q.text)
        from ctx.questions q where q.status = 'open' and q.project = p_project and ctx.can_read(q.project, q.tags)
      union all
      select 3, row_number() over (order by g.id), g.id,
             format('TERM "%s" (%s): %s%s', g.term, g.id,
                    case when g.status = 'defined' then 'his definition: "' || g.quote || '"' else 'he has not defined it; don''t guess what he means' end,
                    case when cardinality(g.other_names) > 0 then '; his other names for it: ' || array_to_string(g.other_names, ', ') else '' end)
        from ctx.terms g
       where g.status <> 'retired' and ctx.can_read(g.project, g.tags)
         and (lower(p_text) ~ ('\m' || ctx.re_escape(lower(g.term)) || '\M')
              or exists (select 1 from unnest(g.other_names) o where lower(p_text) ~ ('\m' || ctx.re_escape(lower(o)) || '\M')))
      union all
      select 4, row_number() over (order by p.id), p.id,
             format('PROJECT %s named in the brief: %s (%s); its rules come to a session that touches its paths', p.id, p.name, p.status)
        from ctx.projects p
       where p.id <> p_project and ctx.can_read_project(p.id)
         and (p_text ~ ('\m' || p.id || '\M') or position(lower(p.name) in lower(p_text)) > 0)
    )
    select * from items where not (id = any (given)) order by prio, ord
  loop
    if length(out) + length(it.line) + 1 <= budget - 300 then
      out := out || chr(10) || it.line;
      given := given || it.id;
      if it.prio = 3 then terms := terms || ' ' || it.id; end if;
    else
      left_out := left_out || it.id;
    end if;
  end loop;
  -- His words for the terms the brief names, verbatim (up to three).
  for it in
    select w.id, w.said_at, w.text, w.source_kind, w.tags from ctx.words w, ctx.terms g
     where g.id = any (string_to_array(btrim(terms), ' ')) and w.project = g.project and ctx.can_read(w.project, w.tags)
       and to_tsvector('english', w.text) @@ plainto_tsquery('english', g.term)
     order by w.said_at desc limit 3
  loop
    if length(out) + 400 <= budget - 300 then
      out := out || chr(10) || ctx.words_line(it.id, it.said_at, it.text, it.source_kind, it.tags);
      given := given || it.id;
    else
      left_out := left_out || it.id;
    end if;
  end loop;
  out := out || chr(10) || case when cardinality(left_out) = 0 then 'Nothing in scope was left out.'
                                else format('%s more items were left out: ask ctx.', cardinality(left_out)) end;
  perform ctx.record_delivery('D2', p_project, length(out), given, left_out);
  return jsonb_build_object('text', out, 'given', to_jsonb(given), 'deny', pc -> 'deny');
end $$;

-- 6. D4: his message -----------------------------------------------------------------------------------------------

-- What comes with his message (plan B 1.6 D4, about 800 tokens): his earlier messages that match (full-text search,
-- any word), his terms named in it (an undefined judgment word is flagged), records other sessions changed in this
-- project since this session last synced (RQ-165), and a reminder when it has rule words (1.9, point 7).
create function ctx.prompt_context(p_project text, p_text text, p_exclude text default null, p_budget int default 3200)
returns text
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  sess text := nullif(current_setting('ctx.session', true), '');
  budget int := greatest(coalesce(p_budget, 3200), 800);
  q tsquery;
  since timestamptz;
  out text := '';
  given text[] := '{}';
  left_out text[] := '{}';
  it record;
begin
  if not exists (select 1 from ctx.projects where id = p_project) or not ctx.can_read_project(p_project) then
    perform ctx.refuse('input', format('no project %s that this key may read', p_project));
  end if;
  select to_tsquery('english', string_agg(quote_literal(lexeme), ' | ')) into q
    from unnest(to_tsvector('english', coalesce(p_text, '')));
  if sess is not null then
    select max(d.at) into since from ctx.deliveries d where d.session = sess;
  end if;
  for it in
    with items as (
      select 1 as prio, row_number() over (order by g.status, g.id) as ord, g.id,
             case when g.status = 'defined'
                  then format('TERM "%s" (%s): his definition: "%s"%s', g.term, g.id, g.quote,
                              case when cardinality(g.other_names) > 0 then '; he also calls it ' || array_to_string(g.other_names, ', ') else '' end)
                  else format('UNDEFINED "%s" (%s): one of his judgment words, with no definition from him. Ask what he means by it before acting on it', g.term, g.id) end as line
        from ctx.terms g
       where g.status <> 'retired' and ctx.can_read(g.project, g.tags)
         and (lower(p_text) ~ ('\m' || ctx.re_escape(lower(g.term)) || '\M')
              or exists (select 1 from unnest(g.other_names) o where lower(p_text) ~ ('\m' || ctx.re_escape(lower(o)) || '\M')))
      union all
      select 2, row_number() over (order by ts_rank(to_tsvector('english', w.text), q) desc, w.said_at desc), w.id,
             ctx.words_line(w.id, w.said_at, w.text, w.source_kind, w.tags)
        from ctx.words w
       where q is not null and w.id is distinct from p_exclude and w.project = p_project
         and w.source_kind <> 'survey_answer' and ctx.can_read(w.project, w.tags)
         and to_tsvector('english', w.text) @@ q
      union all
      select 3, row_number() over (order by c.at desc), c.id, c.line
        from (select r.id, r.recorded_at as at,
                     format('CHANGED %s (version %s, %s, by %s%s): %s', r.id, r.version, ctx.pacific(r.recorded_at),
                            r.by_agent, coalesce(' session ' || r.by_session, ''), ctx.describe(r.id)) as line
                from (select id, version, recorded_at, by_agent, by_session, project from ctx.rules_v
                       where scope_projects && array[p_project, 'all']
                      union all select id, version, recorded_at, by_agent, by_session, project from ctx.decisions_v where project = p_project
                      union all select id, version, recorded_at, by_agent, by_session, project from ctx.questions_v where project = p_project
                      union all select id, version, recorded_at, by_agent, by_session, project from ctx.answers_v where project = p_project
                      union all select id, version, recorded_at, by_agent, by_session, project from ctx.tasks_v where project = p_project
                      union all select id, version, recorded_at, by_agent, by_session, project from ctx.turns_v where project = p_project
                      union all select id, version, recorded_at, by_agent, by_session, project from ctx.claims_v where project = p_project) r
               where since is not null and r.recorded_at > since and r.by_session is distinct from sess
                 and ctx.can_read_record(r.id)) c
    )
    select * from items order by prio, ord
  loop
    continue when it.prio = 2 and it.ord > 3;   -- at most three of his earlier messages
    if length(out) + length(it.line) + 1 <= budget - 300 then
      out := out || it.line || chr(10);
      given := given || it.id;
    else
      left_out := left_out || it.id;
    end if;
  end loop;
  if p_text ~* '\m(always|never|don''t|do not|from now on)\M' then
    out := out || format('His message has rule words ("always", "never", "don''t"): if it states a rule, record it with add_rule, his words as its text (text_is_his, quote_word %s), with its reason, scope and end (V3).',
                         coalesce(p_exclude, 'the id of his captured message')) || chr(10);
  end if;
  if cardinality(left_out) > 0 then
    out := out || format('%s more items were left out: ask ctx.', cardinality(left_out)) || chr(10);
  end if;
  perform ctx.record_delivery('D4', p_project, length(out), given, left_out);
  if out = '' then
    return '';
  end if;
  return format('ctx, with his message (D4, from ctx at %s US Pacific):', ctx.pacific(now())) || chr(10) || rtrim(out, chr(10));
end $$;

-- 7. B6 and C2 ---------------------------------------------------------------------------------------------------

-- B6: what a session must read again after a compaction before it edits: the project's protocol sources, and the
-- sources listed for the tasks this session's latest turn log names (at most three per task; plan B 1.6).
create function ctx.sources_for(p_project text) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  sess text := nullif(current_setting('ctx.session', true), '');
  h record;
begin
  if not exists (select 1 from ctx.projects where id = p_project) or not ctx.can_read_project(p_project) then
    perform ctx.refuse('input', format('no project %s that this key may read', p_project));
  end if;
  select * into h from ctx.turns t where t.project = p_project and t.by_session = sess order by t.recorded_at desc limit 1;
  return jsonb_build_object(
    'protocol', (select to_jsonb(p.protocol_sources) from ctx.projects p where p.id = p_project),
    'tasks', coalesce((
      select jsonb_agg(jsonb_build_object('task', x.task, 'paths', x.paths) order by x.task)
        from (select t.id as task,
                     (array_agg(s.path order by s.id))[1:3] as paths
                from ctx.tasks t
                join ctx.links l on l.status = 'active' and l.link_kind in ('depends_on', 'evidence')
                                and t.id in (l.from_id, l.to_id)
                join ctx.sources s on s.id = case when l.from_id = t.id then l.to_id else l.from_id end
               where h.id is not null and t.project = p_project
                 and (h.what_happened || ' ' || coalesce(h.next, '')) ~ ('\m' || ctx.re_escape(t.id) || '\M')
                 and ctx.can_read(t.project, t.tags) and ctx.can_read(s.project, s.tags)
               group by t.id) x), '[]'),
    'turn', h.id);
end $$;

-- C2 and B3: the state of each id named (a question answered? with what?), for the lint on hand-written briefs and
-- the question gate. Ids this key may not read come back as missing.
create function ctx.id_states(p_ids text[]) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  out jsonb := '{}';
  i text;
  k ctx.kinds;
  j jsonb;
  a record;
begin
  foreach i in array coalesce(p_ids, '{}') loop
    select kd.* into k from ctx.records r join ctx.kinds kd on kd.kind = r.kind where r.id = i;
    if not found or not ctx.can_read_record(i) then
      out := out || jsonb_build_object(i, jsonb_build_object('missing', true));
      continue;
    end if;
    execute format('select to_jsonb(x) from ctx.%I x where id = $1', k.home) into j using i;
    j := jsonb_build_object('kind', k.kind, 'status', j ->> 'status', 'project', j ->> 'project',
                            'text', left(coalesce(j ->> 'text', j ->> 'title', j ->> 'option', j ->> 'quote', ''), 300),
                            'options', j -> 'options', 'gating', j -> 'gating', 'qtype', j -> 'qtype');
    if k.kind = 'question' then
      select x.id, coalesce(x.option, x.quote) as said into a from ctx.answers x
       where x.question_id = i order by x.recorded_at desc, x.id desc limit 1;
      if found then
        j := j || jsonb_build_object('answer', a.id, 'said', a.said);
      end if;
    end if;
    out := out || jsonb_build_object(i, j);
  end loop;
  return out;
end $$;

-- 8. The generator's data: his page (all projects) and each repo's AGENTS.md (one project) -------------------------

create function ctx.view_data(p_project text default null) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  projs text[];
begin
  if p_project is not null and (not exists (select 1 from ctx.projects where id = p_project) or not ctx.can_read_project(p_project)) then
    perform ctx.refuse('input', format('no project %s that this key may read', p_project));
  end if;
  select coalesce(array_agg(p.id), '{}') into projs from ctx.projects p
   where ctx.can_read_project(p.id) and (p_project is null or p.id = p_project);
  return jsonb_build_object(
    'at', ctx.pacific(now()),
    'project', p_project,
    'projects', coalesce((select jsonb_agg(jsonb_build_object(
        'id', p.id, 'name', p.name, 'kind', p.project_kind, 'status', p.status, 'paths', p.paths, 'focus', p.focus,
        'original_question', p.original_question,
        'original_question_at', (select ctx.pacific(w.said_at) from ctx.words w where w.id = p.original_question_word))
        order by p.id) from ctx.projects p where p.id = any (projs)), '[]'),
    'joins', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'from', l.from_project, 'to', l.to_project,
                                                           'kind', l.join_kind) order by l.id)
                         from ctx.project_links l
                        where l.status = 'active' and (l.from_project = any (projs) or l.to_project = any (projs))), '[]'),
    'rules', coalesce((select jsonb_agg(jsonb_build_object(
        'id', r.id, 'project', r.project, 'text', r.text, 'his', r.text_is_his, 'reason', r.reason,
        'reason_is_his', r.reason_is_his, 'why_question', r.why_question, 'kind', r.rule_kind, 'action', r.action,
        'scope_projects', r.scope_projects, 'scope_paths', r.scope_paths, 'scope_agents', r.scope_agents,
        'ends_on', r.ends_on, 'review_on', r.review_on,
        'past_review', coalesce(r.review_on < (now() at time zone 'America/Los_Angeles')::date
                                or r.ends_on < (now() at time zone 'America/Los_Angeles')::date, false),
        'line', ctx.rule_line(r)) order by r.id)
        from ctx.rules r
       where r.status = 'in_force' and ctx.can_read(r.project, r.tags, 'rule', r.scope_projects)
         and (p_project is null or r.scope_projects && array[p_project, 'all']
              or exists (select 1 from ctx.links l where l.status = 'active' and l.link_kind = 'applies_to'
                                                     and l.from_id = r.id and l.to_id = p_project))), '[]'),
    'decisions', coalesce((select jsonb_agg(jsonb_build_object(
        'id', d.id, 'project', d.project, 'status', d.status, 'text', d.text, 'by_agent', d.by_agent,
        'by_session', d.by_session, 'backing_answer', d.backing_answer, 'quote', d.quote,
        'applies', d.project <> coalesce(p_project, d.project)) order by d.id)
        from ctx.decisions d
       where d.status <> 'superseded' and ctx.can_read(d.project, d.tags)
         and (d.project = any (projs)
              or exists (select 1 from ctx.links l where l.status = 'active' and l.link_kind = 'applies_to'
                                                     and l.from_id = d.id and l.to_id = any (projs)))), '[]'),
    'questions', coalesce((select jsonb_agg(jsonb_build_object(
        'id', q.id, 'project', q.project, 'text', q.text, 'options', q.options, 'recommended', q.recommended,
        'why_his', q.why_his, 'deciding_facts', q.deciding_facts, 'qtype', q.qtype, 'gating', q.gating,
        'action', q.action, 'approve_option', q.approve_option,
        'check', (select jsonb_build_object('id', c.id, 'by_session', c.by_session, 'what_checked', c.what_checked,
                                            'against_what', c.against_what, 'verdict', c.verdict,
                                            'against_words', coalesce((select jsonb_agg(jsonb_build_object(
                                                'id', w.id, 'text', w.text, 'at', ctx.pacific(w.said_at),
                                                'pick', ctx.is_pick(w.id, w.source_kind, w.tags)) order by w.said_at)
                                              from ctx.words w where w.id = any (c.against_words)), '[]'))
                    from ctx.checks c where c.id = q.check_id))
        order by q.gating desc, q.id)
        from ctx.questions q where q.status = 'open' and q.project = any (projs) and ctx.can_read(q.project, q.tags)), '[]'),
    'tasks', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'project', t.project, 'title', t.title,
                                                           'due', ctx.pacific(t.due), 'status', t.status, 'type', t.task_type)
                                        order by t.due nulls last, t.id)
                         from ctx.tasks t where t.owner = 'josh' and t.status in ('open', 'doing', 'blocked')
                          and t.project = any (projs) and ctx.can_read(t.project, t.tags)), '[]'),
    'turns', coalesce((select jsonb_agg(jsonb_build_object('id', h.id, 'project', h.project, 'session', h.by_session,
                                                           'at', ctx.pacific(h.recorded_at), 'what_happened', h.what_happened,
                                                           'next', h.next, 'waiting_on_josh', h.waiting_on_josh)
                                        order by h.recorded_at desc)
                         from (select h.*, row_number() over (partition by h.by_session order by h.recorded_at desc) as n
                                 from ctx.turns h
                                where h.project = any (projs) and h.recorded_at > now() - interval '7 days'
                                  and ctx.can_read(h.project, h.tags)) h
                        where h.n <= 3), '[]'),
    'deliveries', coalesce((select jsonb_agg(jsonb_build_object('at', ctx.pacific(d.at), 'session', d.session,
                                                                'agent', d.agent, 'project', d.project, 'hook', d.hook,
                                                                'size', d.size_chars, 'given', cardinality(d.given),
                                                                'left_out', d.left_out[1:12], 'left_n', cardinality(d.left_out))
                                             order by d.at desc)
                              from (select * from ctx.deliveries d where d.project = any (projs) and (ctx.lane()).read_all
                                     order by d.at desc limit 40) d), '[]'),
    'audit', coalesce((select jsonb_agg(jsonb_build_object('code', f.code, 'project', f.project, 'record', f.record_id,
                                                           'detail', f.detail) order by f.id)
                         from ctx.audit_findings f
                        where f.run_id = (select max(id) from ctx.audit_runs)
                          and (f.project is null or f.project = any (projs)) and (ctx.lane()).read_all), '[]'),
    'audit_at', (select ctx.pacific(max(at)) from ctx.audit_runs),
    'guards', coalesce((select jsonb_agg(jsonb_build_object('rule', g.rule, 'outcome', g.outcome, 'n', g.n) order by g.rule, g.outcome)
                          from (select rule, outcome, count(*) as n from ctx.guard_events
                                 where at > now() - interval '7 days' and (project is null or project = any (projs))
                                   and (ctx.lane()).read_all
                                 group by rule, outcome) g), '[]'),
    'refusals', coalesce((select jsonb_agg(jsonb_build_object('code', x.check_code, 'n', x.n) order by x.check_code)
                            from (select check_code, count(*) as n from ctx.refusals
                                   where at > now() - interval '7 days' and (ctx.lane()).read_all group by check_code) x), '[]'));
end $$;

-- 9. Who may call what ---------------------------------------------------------------------------------------------

revoke all on all functions in schema ctx from public;
revoke all on ctx.guard_events from public;
-- The hook route's look-ups: Claude Code's lane only (the hooks are Claude Code's).
grant execute on function
  ctx.session_map(text), ctx.path_context(text, text[], text), ctx.brief_context(text, text, text[], int),
  ctx.prompt_context(text, text, text, int), ctx.sources_for(text), ctx.id_states(text[]), ctx.view_data(text),
  ctx.log_guard(text, text, text, text, text)
  to ctx_claude_code;
-- As before (the revoke above covers every function in the schema).
grant execute on function
  ctx.add(text, jsonb), ctx.update(text, int, jsonb), ctx.answer(text, jsonb), ctx.add_alias(text, text, text),
  ctx.record_delivery(text, text, int, text[], text[]), ctx.log_refusal(text, text, text),
  ctx.start_here(text, int), ctx.brief_for(text, int), ctx.words_about(text, text), ctx.whats_waiting(text),
  ctx.what_was_given(text), ctx.approval_for(text, text), ctx.frozen_paths(), ctx.resolve(text, text),
  ctx.reserved_actions(text), ctx.why_fallback(text, text, text), ctx.end_why_fallback(text, text, text)
  to ctx_claude_code, ctx_grok_bot, ctx_chat;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then
    execute 'grant select on ctx.guard_events to supabase_read_only_user';
  end if;
end $$;

reset role;
