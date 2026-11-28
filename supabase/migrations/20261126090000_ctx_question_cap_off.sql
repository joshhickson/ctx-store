-- The question cap kept, but off unless a project sets a number (the owner's choice, 2026-11-26).
--
-- question_cap on ctx.projects: null means off (no daily limit); a number above 0 is the most new questions a day for
-- that project, as before (RQ-333, plan B's three). New projects start with it off. This migration doesn't change any
-- existing project: a project stored with 3 keeps 3 until a new version of its row sets question_cap to null.
--
-- Only the cap's block of ctx.tg_questions changes; the rest is copied from 20261125064223_ctx_why_fixes.sql.

alter table ctx.projects_v alter column question_cap drop not null;
alter table ctx.projects_v alter column question_cap set default null;

-- Questions: as in 20261125064223, except the cap, which is skipped when the project's question_cap is null.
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
  -- RQ-333: at most question_cap new questions a day per project; a null cap is off (the owner's choice, 2026-11-26).
  if (select p.question_cap from ctx.projects p where p.id = NEW.project) is not null
     and (select count(*) from ctx.questions_v q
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
