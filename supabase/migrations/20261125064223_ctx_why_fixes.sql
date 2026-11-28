-- ctx, fix pass (2026-11-24): the findings of step 2's last check.
-- The owner's rule for "why?" questions (the why rule): his words are a record in his store, not copied here.
-- Everything below that says how it is applied is A SESSION'S
-- READING of those words, not his words; the reading is also a proposed decision in the store (CTX), about his rule.
set role ctx_owner;

-- His rule's reason can be his own words (quoted, V1); a session's reason stays labelled as a session's.
-- A rule with no end or review date only on his words that it has none (the option he picked
-- says so). A change to a rule of his can be backed by his words said after the rule (backing_word).
alter table ctx.rules_v add column reason_is_his boolean not null default false;
alter table ctx.rules_v add column reason_word text;
alter table ctx.rules_v add column open_ended_quote text;
alter table ctx.rules_v add column open_ended_word text;
alter table ctx.rules_v add column backing_word text;
-- Reading of the why rule: a "why?" question is asked only when it is necessary for clarification (the owner's own test), and says
-- what can't be followed, kept or clarified without his reason.
alter table ctx.questions_v add column why_necessary text;
create or replace view ctx.rules as select distinct on (id) * from ctx.rules_v order by id, version desc;
create or replace view ctx.questions as select distinct on (id) * from ctx.questions_v order by id, version desc;

-- Reading of the why rule's fallback: it can end, with his yes (a fallback is his rule at work, so he can end it).
alter table ctx.why_fallbacks drop constraint why_fallbacks_pkey;
alter table ctx.why_fallbacks add primary key (project, at);
create table ctx.why_fallback_ends (
  project text not null,
  at timestamptz not null default now(),
  backing_answer text not null,
  by_agent text,
  by_session text,
  primary key (project, at)
);
create trigger z_no_change before update or delete on ctx.why_fallback_ends for each row execute function ctx.tg_no_change();
create trigger z_no_truncate before truncate on ctx.why_fallback_ends for each statement execute function ctx.tg_no_change();

-- The door's keys move out of the database, into the door's own deployed file (keys.ts), so no database user can
-- read even their hashes (Supabase's read-only user reads every table). Revoking a key: remove it there and redeploy.
drop function ctx.door_key(text);
drop table ctx.agent_keys;

-- Whether plan B's way (a "why?" for every choice without a reason) applies: a project that has fallen back, and,
-- once any project has, every rule that covers it or covers every project (reading of the why rule: the fallback reaches
-- his every-project rules).
create function ctx.in_fallback(p_project text, p_scope text[] default null) returns boolean
language sql stable as $$
  select exists (
    select 1 from ctx.why_fallbacks f
     where not exists (select 1 from ctx.why_fallback_ends e where e.project = f.project and e.at > f.at)
       and (f.project = p_project or f.project = any (coalesce(p_scope, '{}')) or 'all' = any (coalesce(p_scope, '{}'))))
$$;

-- V2, as before, plus: a change (p_edit) can be backed by his words said after the record was made and not used by
-- an earlier version of it, as well as by a new answer about it.
create or replace function ctx.check_backing(p_project text, p_kind text, p_id text, p_about text[], p_answer text, p_quote text,
                                  p_word text, p_cuts text[], p_what text, p_edit boolean default false) returns void
language plpgsql stable as $$
declare
  a record;
  home text;
  used boolean;
begin
  if p_answer is not null then
    select x.*, q.qtype, q.approve_option, q.about into a
      from ctx.answers_v x join ctx.questions q on q.id = x.question_id
     where x.id = p_answer;
    if not found then
      perform ctx.refuse('V2', format('%s: %s is not one of his recorded answers', p_what, p_answer));
    end if;
    if a.project <> p_project and not (p_kind in ('project', 'project_link') and a.project = 'CTX') then
      perform ctx.refuse('V2', format('%s: %s answers a question in %s, not in %s', p_what, p_answer, a.project, p_project));
    end if;
    if not (a.about @> p_about) then
      perform ctx.refuse('V2', format('%s: %s answers %s, which is not about %s (its about)', p_what, p_answer, a.question_id,
                                      array_to_string(p_about, ' and ')));
    end if;
    if a.approve_option is null or a.option is distinct from a.approve_option then
      perform ctx.refuse('V2', format('%s: in %s he did not pick the question''s approving option (approve_option)', p_what, p_answer));
    end if;
    if p_quote is null then
      perform ctx.refuse('V2', format('%s: quote what he said in %s (quote), so a reader sees it', p_what, p_answer));
    end if;
    perform ctx.check_v1(p_quote, a.quote_word, p_cuts, p_what);
    if p_edit then
      select k.home into home from ctx.kinds k where k.kind = p_kind;
      execute format('select exists (select 1 from ctx.%I where id = $1 and backing_answer = $2)', home || '_v')
         into used using p_id, p_answer;
      if used then
        perform ctx.refuse('V2', format('%s: %s backed an earlier version of %s; a change needs a new answer', p_what, p_answer, p_id));
      end if;
    end if;
    return;
  end if;
  if p_quote is null then
    perform ctx.refuse('V2', format('%s needs his answer (backing_answer) or his words quoted (quote and quote_word)', p_what));
  end if;
  perform ctx.check_v1(p_quote, p_word, p_cuts, p_what);
  if p_edit then
    if (select w.said_at from ctx.words_v w where w.id = p_word) <= (select r.created_at from ctx.records r where r.id = p_id) then
      perform ctx.refuse('V2', format('%s: a change needs his answer to a question about %s, or his words said after it was made', p_what, p_id));
    end if;
    select k.home into home from ctx.kinds k where k.kind = p_kind;
    execute format('select exists (select 1 from ctx.%I t where t.id = $1 and $2 in (to_jsonb(t) ->> ''quote_word'', to_jsonb(t) ->> ''backing_word''))',
                   home || '_v')
       into used using p_id, p_word;
    if used then
      perform ctx.refuse('V2', format('%s: %s backed an earlier version of %s; a change needs his newer words', p_what, p_word, p_id));
    end if;
  end if;
end $$;

create or replace function ctx.tg_rules() returns trigger
language plpgsql as $$
declare
  p text;
  prev_status text;
begin
  if NEW.text_is_his then
    perform ctx.check_v1(NEW.text, NEW.quote_word, NEW.quote_cuts, 'rule text marked as his');
  end if;
  if NEW.rule_kind = 'reserved' and coalesce(btrim(NEW.action), '') = '' then
    perform ctx.refuse('V3', 'a reserved rule names the action that waits for his approval (action)');
  end if;
  if NEW.reason_is_his then
    perform ctx.check_v1(NEW.reason, NEW.reason_word, null, 'the rule''s reason, marked as his words');
  end if;
  -- V3, with his why rule as a session reads it: a session's own rule always needs its reason, or an open "why"
  -- question (the why rule spares him from explaining, not sessions). A rule in his words with no known reason needs a
  -- "why" question only when its reason is needed for clarification, or when plan B's way applies to it (the
  -- fallback); otherwise it is kept marked "no reason given".
  if coalesce(btrim(NEW.reason), '') = '' then
    if NEW.why_question is null then
      if not NEW.text_is_his then
        perform ctx.refuse('V3', 'a session''s own rule needs its reason, or an open "why" question linked to it (why_question)');
      end if;
      if NEW.reason_needed is null then
        perform ctx.refuse('V3', 'a rule of his with no known reason: say whether its reason is needed for clarification (reason_needed); if it is, link an open "why" question (why_question)');
      end if;
      if NEW.reason_needed then
        perform ctx.refuse('V3', 'its reason is needed for clarification: link an open "why" question to it (why_question)');
      end if;
      if NEW.version = 1 and ctx.in_fallback(NEW.project, NEW.scope_projects) then
        perform ctx.refuse('V3', 'plan B''s way applies here (a project fell back under his why rule, as a session reads it): link an open "why" question (why_question)');
      end if;
    elsif not exists (select 1 from ctx.questions q where q.id = NEW.why_question and q.status = 'open'
                                                       and q.qtype = 'why' and q.project = NEW.project) then
      perform ctx.refuse('V3', format('%s is not an open "why" question in %s', NEW.why_question, NEW.project));
    end if;
  end if;
  if cardinality(NEW.scope_projects) = 0 then
    perform ctx.refuse('V3', 'a rule needs its scope: the projects it covers (scope_projects; "all" for every project), and any paths and agents');
  end if;
  foreach p in array NEW.scope_projects loop
    if p <> 'all' and not exists (select 1 from ctx.records where id = p and kind = 'project') then
      perform ctx.refuse('V3', format('the scope names %s, which is not an enrolled project', p));
    end if;
  end loop;
  if NEW.ends_on is null and NEW.review_on is null then
    if NEW.open_ended_quote is null then
      perform ctx.refuse('V3', 'a rule needs an end date (ends_on) or a review date (review_on), unless his own words say it has none (open_ended_quote, open_ended_word)');
    end if;
    perform ctx.check_v1(NEW.open_ended_quote, NEW.open_ended_word, null, 'his words that the rule has no end date');
  end if;
  if NEW.version > 1 then
    select status into prev_status from ctx.rules_v where id = NEW.id and version = NEW.version - 1;
  end if;
  if prev_status = 'in_force' then
    -- 1.9, point 11: ending or changing a rule in force is his call ("end it, or keep it until when?").
    perform ctx.check_backing(NEW.project, 'rule', NEW.id, array[NEW.id], NEW.backing_answer, NEW.quote,
                              case when NEW.text_is_his then NEW.backing_word else coalesce(NEW.backing_word, NEW.quote_word) end,
                              NEW.quote_cuts, 'changing or ending a rule in force (his yes)', true);
  elsif NEW.status = 'in_force' and not NEW.text_is_his then
    perform ctx.check_backing(NEW.project, 'rule', NEW.id, array[NEW.id], NEW.backing_answer, NEW.quote, NEW.quote_word,
                              NEW.quote_cuts, 'a rule in force that is not his words (his yes)');
  end if;
  return NEW;
end $$;

-- Answers: "no reason given" marks only his picks of an option, and never an answer to a "why" question.
-- A pick can come from a captured survey answer, or from a migrated line of his record whose text is the option.
create or replace function ctx.tg_answers() returns trigger
language plpgsql as $$
declare
  q record;
begin
  select * into q from ctx.questions where id = NEW.question_id;
  if not found then
    perform ctx.refuse('input', format('no question %s', NEW.question_id));
  end if;
  if NEW.project <> q.project then
    perform ctx.refuse('input', format('an answer lives with its question, in %s', q.project));
  end if;
  if q.status not in ('open', 'answered') then
    perform ctx.refuse('input', format('%s is %s', q.id, q.status));
  end if;
  if NEW.option is null and NEW.quote is null then
    perform ctx.refuse('V1', 'an answer is his pick (option) or his words (quote), from a captured message (quote_word)');
  end if;
  if NEW.option is not null then
    if not (NEW.option = any (q.options)) then
      perform ctx.refuse('V1', format('"%s" is not one of %s''s options', NEW.option, q.id));
    end if;
    if not exists (select 1 from ctx.words_v x where x.id = NEW.quote_word and x.source_kind in ('survey_answer', 'source_line')
                                                 and btrim(x.text) = NEW.option) then
      perform ctx.refuse('V1', format('his pick "%s" is a captured survey answer of his whose text is exactly that option (quote_word)', NEW.option));
    end if;
  end if;
  if NEW.quote is not null then
    perform ctx.check_v1(NEW.quote, NEW.quote_word, NEW.quote_cuts, 'his answer');
  end if;
  if NEW.reason is not null then
    perform ctx.check_v1(NEW.reason, NEW.quote_word, null, 'his reason');
  end if;
  NEW.reason_note := case when NEW.reason is null and NEW.option is not null and q.qtype <> 'why'
                          then 'no reason given' end;
  return NEW;
end $$;

-- Questions: as before, plus (reading of the why rule) a "why" question says what is necessary for clarification.
create or replace function ctx.tg_questions() returns trigger
language plpgsql as $$
declare
  prior record;
  chk record;
begin
  NEW.norm := btrim(regexp_replace(lower(NEW.text), '[^[:alnum:]]+', ' ', 'g'));
  NEW.shape := regexp_replace(NEW.norm, '[0-9]+', '#', 'g') || ' | '
    || coalesce((select string_agg(btrim(regexp_replace(lower(o), '[^[:alnum:]]+', ' ', 'g')), ', ' order by 1)
                 from unnest(NEW.options) o), '');
  if NEW.status = 'answered' and not exists (select 1 from ctx.answers_v a where a.question_id = NEW.id) then
    perform ctx.refuse('V2', 'a question is answered only by his recorded answer (answer)');
  end if;
  if NEW.version > 1 then
    -- What he was asked never changes after it is asked (an approval can't move to another action).
    if exists (select 1 from ctx.questions_v p
                where p.id = NEW.id and p.version = NEW.version - 1
                  and (p.text, p.options, p.qtype, p.action, p.approve_option, p.check_id, p.why_for,
                       p.deciding_facts, p.why_his, p.recommended, p.about, p.why_necessary)
                      is distinct from
                      (NEW.text, NEW.options, NEW.qtype, NEW.action, NEW.approve_option, NEW.check_id, NEW.why_for,
                       NEW.deciding_facts, NEW.why_his, NEW.recommended, NEW.about, NEW.why_necessary)) then
      perform ctx.refuse('B3', 'a question is not edited after it is asked; withdraw it and ask a new one, saying what changed');
    end if;
    return NEW;
  end if;

  if NEW.qtype <> 'why' then
    if cardinality(NEW.options) < 2 then
      perform ctx.refuse('input', 'a question for him is multiple choice: give at least two options (he can always write his own)');
    end if;
    if coalesce(btrim(NEW.deciding_facts), '') = '' then
      perform ctx.refuse('input', 'a question for him carries the deciding facts (deciding_facts)');
    end if;
    if coalesce(btrim(NEW.why_his), '') = '' then
      perform ctx.refuse('input', 'a question for him says why it is his to answer (why_his)');
    end if;
    if NEW.recommended is null or not (NEW.recommended = any (NEW.options)) then
      perform ctx.refuse('input', 'a question for him names a recommended option, one of its options (recommended)');
    end if;
  elsif coalesce(btrim(NEW.why_necessary), '') = '' then
    perform ctx.refuse('input', 'a "why" question says what can''t be followed, kept or clarified without his reason (why_necessary): his why rule, as a session reads it, asks "why?" only when necessary');
  end if;
  -- RQ-333: at most three new questions a day per project, unless he asks for more (the project's question_cap).
  if (select count(*) from ctx.questions_v q
       where q.project = NEW.project and q.version = 1
         and (q.recorded_at at time zone 'America/Los_Angeles')::date = (now() at time zone 'America/Los_Angeles')::date)
     >= (select p.question_cap from ctx.projects p where p.id = NEW.project) then
    perform ctx.refuse('cap', format('%s has had its %s new questions for him today (RQ-333); ask tomorrow, or fold this into an open one',
                                     NEW.project, (select p.question_cap from ctx.projects p where p.id = NEW.project)));
  end if;
  if NEW.approve_option is not null and not (NEW.approve_option = any (NEW.options)) then
    perform ctx.refuse('input', 'approve_option is one of the options');
  end if;
  if NEW.why_for is not null and not exists (select 1 from ctx.records where id = NEW.why_for) then
    perform ctx.refuse('input', format('why_for: no record %s', NEW.why_for));
  end if;

  -- B3, the store's part: one queue, never twice.
  select q.id, a.id as answer_id, coalesce(a.option, a.quote) as said into prior
    from ctx.questions q
    join lateral (select * from ctx.answers x where x.question_id = q.id order by x.recorded_at desc, x.id desc limit 1) a on true
   where q.project = NEW.project and q.norm = NEW.norm and q.status = 'answered'
   limit 1;
  if found then
    perform ctx.refuse('B3', format('%s asked this already, and he answered (%s): "%s"', prior.id, prior.answer_id, prior.said));
  end if;
  select q.id into prior from ctx.questions q
   where q.project = NEW.project and q.norm = NEW.norm and q.status = 'open' limit 1;
  if found then
    perform ctx.refuse('B3', format('%s already asks this, and is open', prior.id));
  end if;
  if NEW.qtype <> 'why' and coalesce(btrim(NEW.what_changed), '') = '' then
    select q.id into prior from ctx.questions q
     where q.project = NEW.project and q.shape = NEW.shape and q.status <> 'withdrawn' limit 1;
    if found then
      perform ctx.refuse('B3', format('this has the same shape as %s; say what changed since then (what_changed)', prior.id));
    end if;
  end if;

  -- A2 and B2: an approval names its exact action and its approving option, and carries a check by another
  -- session or subagent that sets the draft against his captured words.
  if NEW.qtype = 'approval' then
    if coalesce(btrim(NEW.action), '') = '' then
      perform ctx.refuse('A2', 'an approval names the exact action it approves (action)');
    end if;
    if NEW.approve_option is null or not (NEW.approve_option = any (NEW.options)) then
      perform ctx.refuse('A2', 'an approval names which of its options approves (approve_option)');
    end if;
    if NEW.check_id is null then
      perform ctx.refuse('A2', 'an approval card carries a check by another session or subagent (check_id)');
    end if;
    select * into chk from ctx.checks_v c where c.id = NEW.check_id;
    if not found then
      perform ctx.refuse('A2', format('%s is not a check record', NEW.check_id));
    end if;
    if not ctx.other_session(chk.by_session, chk.by_subagent, NEW.by_session, NEW.by_subagent) then
      perform ctx.refuse('A2', format('%s was made by the session asking; the check must come from another session or subagent', NEW.check_id));
    end if;
    if cardinality(chk.against_words) = 0 then
      perform ctx.refuse('A2', format('%s does not set the draft against his captured words (against_words)', NEW.check_id));
    end if;
  end if;
  return NEW;
end $$;

-- A rule's line says whose reason it is, and shows a "why" question asked about it.
create or replace function ctx.rule_line(r ctx.rules) returns text
language sql stable as $$
  select format('RULE %s%s: %s | why%s: %s | scope: %s%s%s | %s%s',
    r.id,
    case when r.text_is_his then ' (his words)' else ' (session-written)' end,
    r.text,
    case when nullif(btrim(r.reason), '') is null then ''
         when r.reason_is_his then ' (his words)' else ' (a session''s words)' end,
    coalesce(nullif(btrim(r.reason), ''),
             'not known; ' || coalesce(r.why_question,
                                       (select q.id from ctx.questions q where q.why_for = r.id and q.status = 'open' order by q.id limit 1))
                           || ' asks him',
             'no reason given'),
    array_to_string(r.scope_projects, ', '),
    case when cardinality(r.scope_paths) > 0 then '; paths ' || array_to_string(r.scope_paths, ', ') else '' end,
    case when cardinality(r.scope_agents) > 0 then '; agents ' || array_to_string(r.scope_agents, ', ') else '' end,
    coalesce(nullif(concat_ws('; ', 'ends ' || r.ends_on, 'review ' || r.review_on), ''), 'no end date, by his words'),
    case when r.review_on < (now() at time zone 'America/Los_Angeles')::date
           or r.ends_on < (now() at time zone 'America/Los_Angeles')::date
         then ' | PAST REVIEW: ask him whether to end it or keep it until when' else '' end)
$$;

-- Reading of the why rule's fallback: a project switches to plan B's way when a failure is traced to a rule or decision
-- kept without its reason. The trace is a claim that another session has checked (V4: "checked" or "verified"), so
-- one session's word is not enough. He is told through a task, and the fallback lasts until he ends it.
create or replace function ctx.why_fallback(p_project text, p_evidence text, p_detail text) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  t jsonb;
begin
  if not exists (select 1 from ctx.projects where id = p_project) then
    perform ctx.refuse('input', format('no project %s', p_project));
  end if;
  perform ctx.check_lane('task', p_project, '{}');
  if not ctx.can_read_record(p_evidence)
     or not exists (select 1 from ctx.claims c where c.id = p_evidence and c.status in ('checked', 'verified')) then
    perform ctx.refuse('V4', format('%s is not a claim this key may read that another session has checked: the trace of the failure needs a check by a different session (add_claim, add_check, then update it to "checked")', p_evidence));
  end if;
  if coalesce(btrim(p_detail), '') = '' then
    perform ctx.refuse('input', 'say which rule or decision, kept without its reason, the failure was traced to (detail)');
  end if;
  if ctx.in_fallback(p_project) then
    return jsonb_build_object('project', p_project, 'already', true);
  end if;
  t := ctx.add('task', jsonb_build_object(
    'project', p_project, 'owner', 'josh', 'task_type', 'ask',
    'title', format('%s now asks "why?" for every choice without a reason (plan B''s way), and so do your every-project rules: your why rule, as a session reads it', p_project),
    'detail', format('Traced to a rule or decision kept without its reason: %s (evidence %s). It lasts until you end it.', p_detail, p_evidence)));
  insert into ctx.why_fallbacks (project, evidence_id, detail, by_agent, by_session, told_task)
  values (p_project, p_evidence, p_detail, (ctx.lane()).agent, nullif(current_setting('ctx.session', true), ''), t ->> 'id');
  return jsonb_build_object('project', p_project, 'told', t ->> 'id');
end $$;

-- Ending a fallback is his call: his answer to a question about it ("fallback:<project>"), through its approving option.
create function ctx.end_why_fallback(p_project text, p_answer text, p_quote text) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
begin
  if not ctx.in_fallback(p_project) then
    perform ctx.refuse('input', format('%s has not fallen back', p_project));
  end if;
  perform ctx.check_lane('task', p_project, '{}');
  if p_answer is null then
    perform ctx.refuse('V2', 'ending a fallback needs his answer to a question about it (about "fallback:' || p_project || '")');
  end if;
  perform ctx.check_backing(p_project, 'task', 'fallback:' || p_project, array['fallback:' || p_project], p_answer, p_quote,
                            null, null, 'ending a fallback (his yes)');
  insert into ctx.why_fallback_ends (project, backing_answer, by_agent, by_session)
  values (p_project, p_answer, (ctx.lane()).agent, nullif(current_setting('ctx.session', true), ''));
  return jsonb_build_object('project', p_project, 'ended', true);
end $$;

-- The audit, as before, with Y1 as his why rule changes it (a session's reading): it asks "why?" for a choice of
-- his only where plan B's way applies, and it can trigger the fallback itself: a checked claim tagged
-- "contextual_debt", linked to a rule or answer kept without its reason, falls that record's project back.
create or replace function ctx.audit_run(p_as_of timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = ctx, pg_temp as $$
declare
  run bigint;
  why int := 0;
  fell int := 0;
  it record;
  found_n int;
begin
  perform set_config('ctx.session', 'audit', true);
  perform set_config('ctx.subagent', '', true);
  insert into ctx.audit_runs (as_of) values (p_as_of) returning id into run;

  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'idle_task', t.project, t.id,
         format('%s has not changed for %s days: %s', t.id, extract(day from p_as_of - t.recorded_at)::int, t.title)
    from ctx.tasks t
   where t.status in ('open', 'doing', 'blocked') and t.recorded_at < p_as_of - interval '7 days';

  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'past_review', r.project, r.id,
         format('%s is past its %s (%s); ask him whether to end it or keep it until when',
                r.id, case when r.ends_on < (p_as_of at time zone 'America/Los_Angeles')::date then 'end date' else 'review date' end,
                coalesce(r.ends_on, r.review_on))
    from ctx.rules r
   where r.status = 'in_force'
     and (r.review_on < (p_as_of at time zone 'America/Los_Angeles')::date
          or r.ends_on < (p_as_of at time zone 'America/Los_Angeles')::date);

  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'unchecked_status', x.project, x.id, format('%s says "%s" but has no passing check', x.id, x.status)
    from (select id, project, status from ctx.tasks where status = 'done'
          union all
          select id, project, status from ctx.claims where status in ('checked', 'verified')) x
   where not exists (select 1 from ctx.checks c where c.target_id = x.id and c.verdict = 'pass');

  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'note_rule_words', n.project, n.id,
         format('%s reads like a rule or decision; record it as one if it is: %s', n.id, left(n.text, 160))
    from ctx.notes n
   where n.status = 'active'
     and n.text ~* '\m(always|never|must|don''t|do not|rule|decided|decision|settled)\M';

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

  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'never_delivered', p.project, null,
         format('%s rules in force in %s''s scope were never delivered: %s', count(*), p.project,
                array_to_string((array_agg(r.id order by r.id))[1:10], ', '))
    from (select distinct project from ctx.deliveries where hook = 'D1' and at > p_as_of - interval '7 days') p
    join ctx.rules r on r.status = 'in_force' and r.scope_projects && array[p.project, 'all']
   where not exists (select 1 from ctx.deliveries d where r.id = any (d.given))
   group by p.project;

  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'turn_says_done', t.project, t.id,
         format('%s is still %s, but turn log %s says: %s', t.id, t.status, h.id, left(h.what_happened, 160))
    from ctx.tasks t
    join lateral (select * from ctx.turns h
                   where h.project = t.project and h.recorded_at >= t.recorded_at
                     and h.what_happened ~* ('\m' || ctx.re_escape(t.id) || '\M.{0,60}\m(done|finished|completed|fixed|closed)\M')
                   order by h.recorded_at desc limit 1) h on true
   where t.status in ('open', 'doing', 'blocked');

  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'no_saved_copy', s.project, s.id, format('%s (%s) has no saved copy', s.id, s.path)
    from ctx.sources s where s.status = 'live' and coalesce(btrim(s.saved_copy), '') = '';

  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'refusals', null, null, format('%s writes refused by %s in the last day', count(*), x.check_code)
    from ctx.refusals x where x.at > p_as_of - interval '1 day'
   group by x.check_code;

  -- the why rule's fallback, triggered by the audit: a checked claim of contextual debt linked to a rule or a pick of his
  -- kept without its reason.
  for it in
    select distinct on (o.project) o.project, c.id as claim, o.id as record
      from ctx.claims c
      join ctx.links l on l.status = 'active' and c.id in (l.from_id, l.to_id)
      join ctx.records o on o.id = case when l.from_id = c.id then l.to_id else l.from_id end
     where c.status in ('checked', 'verified') and 'contextual_debt' = any (c.tags)
       and (exists (select 1 from ctx.rules r where r.id = o.id and coalesce(btrim(r.reason), '') = '')
            or exists (select 1 from ctx.answers a where a.id = o.id and a.reason_note = 'no reason given'))
       and not ctx.in_fallback(o.project)
     order by o.project, c.id
  loop
    perform ctx.why_fallback(it.project, it.claim, it.record || ', kept without its reason (found by the audit)');
    fell := fell + 1;
  end loop;

  -- Y1 where plan B's way applies: one "why" question, once, for each pick of his without a reason, and for each
  -- rule kept without one (his every-project rules too, once any project has fallen back).
  for it in
    select a.id, format('Why "%s"? You picked it for %s ("%s") without a reason. One line is enough.',
                        a.option, q.id, left(q.text, 200)) as text, q.project
      from ctx.answers a join ctx.questions q on q.id = a.question_id
     where q.qtype = 'choice' and a.reason_note = 'no reason given' and ctx.in_fallback(q.project)
       and not exists (select 1 from ctx.questions_v y where y.why_for = a.id)
    union all
    select r.id, format('Why does %s hold ("%s")? It has no reason on record. One line is enough.', r.id, left(r.text, 200)), r.project
      from ctx.rules r
     where r.status in ('proposed', 'in_force') and coalesce(btrim(r.reason), '') = '' and r.why_question is null
       and ctx.in_fallback(r.project, r.scope_projects)
       and not exists (select 1 from ctx.questions_v y where y.why_for = r.id)
  loop
    begin
      perform ctx.add('question', jsonb_build_object(
        'project', it.project, 'qtype', 'why', 'why_for', it.id, 'text', it.text,
        'why_necessary', 'Plan B''s way applies here: a project fell back under his why rule (as a session reads it), so every choice without a reason gets one "why" question, once.',
        'deciding_facts', 'Y1, plan B''s way.'));
      why := why + 1;
    exception when sqlstate 'CX001' then
      continue;   -- the project's questions for today are used up (RQ-333): the next run asks
    end;
  end loop;

  select count(*) into found_n from ctx.audit_findings where run_id = run;
  return jsonb_build_object('run', run, 'findings', found_n, 'why_questions', why, 'fell_back', fell);
end $$;

-- V9's edits, as before, plus: a new version doesn't carry over the old backing_word either.
create or replace function ctx.update(p_id text, p_version int, p_changes jsonb) returns jsonb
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
  merged := cur - 'backing_answer' - 'backing_word';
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

revoke all on all functions in schema ctx from public;
revoke all on ctx.why_fallback_ends from public;
grant execute on function ctx.end_why_fallback(text, text, text) to ctx_claude_code, ctx_grok_bot, ctx_chat;
grant execute on function
  ctx.add(text, jsonb), ctx.update(text, int, jsonb), ctx.answer(text, jsonb), ctx.add_alias(text, text, text),
  ctx.record_delivery(text, text, int, text[], text[]), ctx.log_refusal(text, text, text),
  ctx.start_here(text, int), ctx.brief_for(text, int), ctx.words_about(text, text), ctx.whats_waiting(text),
  ctx.what_was_given(text), ctx.approval_for(text, text), ctx.frozen_paths(), ctx.resolve(text, text),
  ctx.reserved_actions(text), ctx.why_fallback(text, text, text)
  to ctx_claude_code, ctx_grok_bot, ctx_chat;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then
    execute 'grant select on ctx.rules, ctx.questions, ctx.why_fallback_ends to supabase_read_only_user';
  end if;
end $$;

reset role;
