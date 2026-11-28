-- ctx: what the trial needs to measure what plan B section 8 says it measures.
--
-- 1. Session marks: which D1 delivery followed a compaction (plan B 8.2 "compaction survival"). Until now only the
--    hook's local events.jsonl knew, and a cloud session's local files go with its VM.
-- 2. trial_measures(): the store's side of the comparison row, by week, for a window: guard and gate events by
--    rule (8.2), refusals by check, each compaction's share of rules, open questions and 48-hour deadlines that
--    reached the session, and the guard events in the 30 minutes after it, and the audit (day 7's checkpoint).
-- 3. fidelity_sample(): the weekly sample of records for a fresh subagent to check (8.2 "store fidelity").
-- Nothing here deletes or rewrites a row. The reads are for lanes that read everything (Claude Code's).
set role ctx_owner;

-- 1. Session marks -----------------------------------------------------------------------------------------------

create table ctx.session_marks (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  logged_at timestamptz not null default now(),
  agent text,
  session text,
  project text,
  kind text not null check (kind in ('startup', 'resume', 'clear', 'compact'))
);
create index session_marks_session on ctx.session_marks (session, at);
create trigger z_no_change before update or delete on ctx.session_marks for each row execute function ctx.tg_no_change();
create trigger z_no_truncate before truncate on ctx.session_marks for each statement execute function ctx.tg_no_change();

-- p_at is when the session started, as the hook saw it: a mark spooled while the store was unreachable keeps its
-- time. A time in the future or more than 30 days old is not trusted, and the store's clock is used.
create function ctx.log_session_mark(p_project text, p_kind text, p_at timestamptz default null) returns bigint
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  n bigint;
  t timestamptz := p_at;
begin
  if not (ctx.lane()).hook_route then
    perform ctx.refuse('V8', format('the %s lane has no hook route', (ctx.lane()).agent));
  end if;
  if t is null or t > now() + interval '5 minutes' or t < now() - interval '30 days' then
    t := now();
  end if;
  insert into ctx.session_marks (at, agent, session, project, kind)
  values (t, (ctx.lane()).agent, nullif(current_setting('ctx.session', true), ''), p_project,
          case when p_kind in ('startup', 'resume', 'clear', 'compact') then p_kind else 'startup' end)
  returning id into n;
  return n;
end $$;

-- 2. The trial's counts --------------------------------------------------------------------------------------------

create function ctx.trial_week(t timestamptz) returns date
language sql immutable as $$
  select date_trunc('week', t at time zone 'America/Los_Angeles')::date   -- the Monday, US Pacific
$$;

-- Which of start_here's items an id is: R a rule, Q an open question, T a deadline within 48 hours.
create function ctx.id_letter(p_id text) returns text
language sql immutable as $$
  select (regexp_match(p_id, '^[A-Z][A-Z0-9]{1,5}-([A-Z])-\d{4}$'))[1]
$$;

create function ctx.trial_measures(p_project text, p_from timestamptz, p_to timestamptz default now()) returns jsonb
language plpgsql stable security definer set search_path = ctx, pg_temp as $$
declare
  comp jsonb;
begin
  if not ((ctx.lane()).admin or (ctx.lane()).read_all) then
    perform ctx.refuse('V8', format('the %s lane does not read the trial''s counts', (ctx.lane()).agent));
  end if;

  -- Each compaction: the first D1 delivery to the same session within 15 minutes after it, and what it carried.
  select coalesce(jsonb_agg(c order by c ->> 'at'), '[]') into comp
    from (select jsonb_build_object(
                   'at', ctx.pacific(m.at), 'session', m.session, 'project', m.project,
                   'delivered', d.id is not null,
                   'rules', jsonb_build_object('given', coalesce(d.r_given, 0), 'in_scope', coalesce(d.r_all, 0)),
                   'open_questions', jsonb_build_object('given', coalesce(d.q_given, 0), 'in_scope', coalesce(d.q_all, 0)),
                   'deadlines_48h', jsonb_build_object('given', coalesce(d.t_given, 0), 'in_scope', coalesce(d.t_all, 0)),
                   'guards_30_min', coalesce((select jsonb_object_agg(g.rule || ' ' || g.outcome, g.n)
                                                from (select rule, outcome, count(*) as n from ctx.guard_events e
                                                       where e.session = m.session and e.at >= m.at
                                                         and e.at < m.at + interval '30 minutes'
                                                       group by rule, outcome) g), '{}')) as c
            from ctx.session_marks m
            left join lateral (
              select dd.id,
                     (select count(*) from unnest(dd.given) x where ctx.id_letter(x) = 'R') as r_given,
                     (select count(*) from unnest(dd.given || dd.left_out) x where ctx.id_letter(x) = 'R') as r_all,
                     (select count(*) from unnest(dd.given) x where ctx.id_letter(x) = 'Q') as q_given,
                     (select count(*) from unnest(dd.given || dd.left_out) x where ctx.id_letter(x) = 'Q') as q_all,
                     (select count(*) from unnest(dd.given) x where ctx.id_letter(x) = 'T') as t_given,
                     (select count(*) from unnest(dd.given || dd.left_out) x where ctx.id_letter(x) = 'T') as t_all
                from ctx.deliveries dd
               where dd.hook = 'D1' and dd.session = m.session and dd.at >= m.at - interval '1 minute'
                 and dd.at < m.at + interval '15 minutes'
               order by dd.at limit 1) d on true
           where m.kind = 'compact' and m.at >= p_from and m.at < p_to
             and (p_project is null or m.project = p_project)) x;

  return jsonb_build_object(
    'project', p_project, 'from', ctx.pacific(p_from), 'to', ctx.pacific(p_to),
    'sessions', jsonb_build_object(
      'by_kind', coalesce((select jsonb_object_agg(kind, n) from (
                   select kind, count(*) as n from ctx.session_marks
                    where at >= p_from and at < p_to and (p_project is null or project = p_project) group by kind) k), '{}'),
      'distinct', (select count(distinct session) from ctx.session_marks
                    where at >= p_from and at < p_to and (p_project is null or project = p_project))),
    'guards_by_week', coalesce((select jsonb_agg(jsonb_build_object('week', wk, 'rule', rule, 'outcome', outcome, 'n', n)
                                                 order by wk, rule, outcome)
                                  from (select ctx.trial_week(at) as wk, rule, outcome, count(*) as n
                                          from ctx.guard_events
                                         where at >= p_from and at < p_to and (p_project is null or project = p_project)
                                         group by 1, 2, 3) g), '[]'),
    -- Refusals carry no project: these are every project's.
    'refusals_by_week', coalesce((select jsonb_agg(jsonb_build_object('week', wk, 'code', check_code, 'n', n)
                                                   order by wk, check_code)
                                    from (select ctx.trial_week(at) as wk, check_code, count(*) as n
                                            from ctx.refusals where at >= p_from and at < p_to group by 1, 2) r), '[]'),
    'compactions', comp,
    'compaction_summary', jsonb_build_object(
      'count', jsonb_array_length(comp),
      'delivered', (select count(*) from jsonb_array_elements(comp) e where (e ->> 'delivered')::boolean),
      'rules', jsonb_build_object('given', (select coalesce(sum((e -> 'rules' ->> 'given')::int), 0) from jsonb_array_elements(comp) e),
                                  'in_scope', (select coalesce(sum((e -> 'rules' ->> 'in_scope')::int), 0) from jsonb_array_elements(comp) e)),
      'open_questions', jsonb_build_object('given', (select coalesce(sum((e -> 'open_questions' ->> 'given')::int), 0) from jsonb_array_elements(comp) e),
                                           'in_scope', (select coalesce(sum((e -> 'open_questions' ->> 'in_scope')::int), 0) from jsonb_array_elements(comp) e)),
      'deadlines_48h', jsonb_build_object('given', (select coalesce(sum((e -> 'deadlines_48h' ->> 'given')::int), 0) from jsonb_array_elements(comp) e),
                                          'in_scope', (select coalesce(sum((e -> 'deadlines_48h' ->> 'in_scope')::int), 0) from jsonb_array_elements(comp) e)),
      'guards_30_min', (select coalesce(sum(v::int), 0) from jsonb_array_elements(comp) e, jsonb_each_text(e -> 'guards_30_min') kv(k, v))),
    -- Day 7: "Is the audit clean?" A run is clean for this project when it found nothing about it.
    'audit', jsonb_build_object(
      'runs', (select count(*) from ctx.audit_runs where at >= p_from and at < p_to),
      'clean_runs', (select count(*) from ctx.audit_runs a where a.at >= p_from and a.at < p_to
                       and not exists (select 1 from ctx.audit_findings f where f.run_id = a.id
                                         and (p_project is null or f.project is null or f.project = p_project))),
      'last_at', (select ctx.pacific(max(at)) from ctx.audit_runs where at < p_to),
      'last_findings', (select count(*) from ctx.audit_findings f
                         where f.run_id = (select max(id) from ctx.audit_runs where at < p_to)
                           and (p_project is null or f.project is null or f.project = p_project))));
end $$;

-- 3. The weekly fidelity sample ------------------------------------------------------------------------------------

-- p_n records made in the window (links left out: a link's check is its two ends), at random, each as stored now,
-- with every record it names described, so the checker can hold quote, scope and status against their sources.
-- p_seed (between -1 and 1) repeats a draw.
create function ctx.fidelity_sample(p_project text, p_from timestamptz, p_to timestamptz default now(),
                                    p_n int default 20, p_seed double precision default null) returns jsonb
language plpgsql volatile security definer set search_path = ctx, pg_temp as $$
declare
  out jsonb := '[]';
  r record;
  j jsonb;
  refs jsonb;
begin
  if not ((ctx.lane()).admin or (ctx.lane()).read_all) then
    perform ctx.refuse('V8', format('the %s lane does not draw the fidelity sample', (ctx.lane()).agent));
  end if;
  if p_seed is not null then
    perform setseed(greatest(-1, least(1, p_seed)));
  end if;
  -- The records are read in a fixed order before random() is drawn, so the same seed draws the same records.
  for r in
    select s.id, s.kind, s.home from (
      select rec.id, rec.kind, k.home, random() as pick
        from (select * from ctx.records order by id) rec join ctx.kinds k on k.kind = rec.kind
       where rec.kind <> 'link' and rec.created_at >= p_from and rec.created_at < p_to
         and (p_project is null or rec.project = p_project)) s
     order by s.pick limit greatest(coalesce(p_n, 20), 1)
  loop
    execute format('select to_jsonb(x) from ctx.%I x where id = $1', r.home) into j using r.id;
    select coalesce(jsonb_object_agg(m, ctx.describe(m)), '{}') into refs
      from (select distinct (regexp_matches(j::text, '\m[A-Z][A-Z0-9]{1,5}-[A-Z]-\d{4}\M', 'g'))[1] as m) ids
     where m <> r.id;
    out := out || jsonb_build_array(jsonb_build_object('id', r.id, 'kind', r.kind, 'record', j, 'refs', refs));
  end loop;
  return out;
end $$;

-- 4. Who may call what ---------------------------------------------------------------------------------------------

revoke all on function ctx.log_session_mark(text, text, timestamptz), ctx.trial_week(timestamptz), ctx.id_letter(text),
  ctx.trial_measures(text, timestamptz, timestamptz),
  ctx.fidelity_sample(text, timestamptz, timestamptz, int, double precision) from public;
revoke all on ctx.session_marks from public;
grant execute on function ctx.log_session_mark(text, text, timestamptz), ctx.trial_measures(text, timestamptz, timestamptz),
  ctx.fidelity_sample(text, timestamptz, timestamptz, int, double precision)
  to ctx_claude_code;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then
    execute 'grant select on ctx.session_marks to supabase_read_only_user';
  end if;
end $$;

reset role;
