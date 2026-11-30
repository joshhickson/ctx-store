-- The audit's unsourced_request finding (the author's design notes, not published; 2026-11-29):
-- the daily audit also lists records written in the last day that cite a request or the words of his, with no
-- pointer to his stored words. It refuses nothing; it makes a miss visible, so his message can be stored while the
-- agent's chat still holds it.
--
-- A record "cites him" when its text says it is at his request or word, or reports what he said, asked, picked or
-- chose ("at Josh's request", "Josh, 2026-11-29: ...", "Josh asked", "per Josh", 'Josh: "...', "he picked"),
-- with a straight or a curly apostrophe. Some wordings don't count, because a read-only dry run on 2026-11-29 and a
-- separate check found them mostly in plans and rules, not citations: "Josh's words" ("Not Josh's words" marks a
-- record as not his), "Josh's yes", "Josh's answer" and "Josh's pick" ("needs Josh's yes"), "Josh wants" and
-- "Josh told". Only records made in the last day count (ctx.records.created_at): an edit to an older record, such
-- as a new tag, doesn't bring it back. A record
-- "points to his stored words" when: it carries a quote or a backing answer; it is linked to a words record; its
-- text names a words id (TS-W-0012) or an entry of the owner's own agreements file (his words verbatim, kept
-- outside the store) by its G-id (G-90); or it is tagged with the file it was copied from (src:...). The audit's own records are left out.
-- Known limits: the patterns are English text patterns, so a citation worded otherwise is missed, and so is a
-- citation added by an edit to an older record. A G-id or words id named for another reason lets a record through.
-- A general statement ("agents cannot claim Josh said ...") or a negation ("not at Josh's request") is flagged. A
-- record that points to another record holding his words, rather than to a words id, is flagged too: the rule asks
-- for the words id. Each finding counts against the trial's "is the audit clean?" measure (ctx_trial_measures),
-- as every finding does.
--
-- The function is ctx.audit_run as 20261125064223_ctx_why_fixes.sql left it, with one block added before the why rule's
-- fallback (marked "unsourced_request").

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

  -- unsourced_request: a note, task or decision written in the last day that cites him, with no
  -- pointer to his stored words. See this migration's header for what counts.
  insert into ctx.audit_findings (run_id, code, project, record_id, detail)
  select run, 'unsourced_request', x.project, x.id,
         format('%s (%s, by %s) cites Josh with no pointer to his stored words; store his message whole and name its id: %s',
                x.id, ctx.pacific(x.recorded_at), coalesce(nullif(x.by_session, ''), x.by_agent), left(x.body, 160))
    from (select n.id, n.project, n.recorded_at, n.by_agent, n.by_session, n.tags, n.quote_word, n.backing_answer,
                 n.text as body
            from ctx.notes n
          union all
          select t.id, t.project, t.recorded_at, t.by_agent, t.by_session, t.tags, t.quote_word, t.backing_answer,
                 t.title || ' | ' || coalesce(t.detail, '')
            from ctx.tasks t
          union all
          select d.id, d.project, d.recorded_at, d.by_agent, d.by_session, d.tags, d.quote_word, d.backing_answer,
                 d.text
            from ctx.decisions d) x
    join ctx.records r on r.id = x.id
   where r.created_at > p_as_of - interval '1 day' and r.created_at <= p_as_of
     and coalesce(x.by_session, '') <> 'audit'
     and x.body ~* ('\m(at (Josh[''’]s|his) (request|word|ask)\M'
                    || '|Josh[''’]s (request|ask)\M'
                    || '|Josh,? (20[0-9]{2}-)?[0-9]{2}-[0-9]{2}'
                    || '|Josh (said|asked|typed|picked|chose|approved|answered|requested)\M'
                    || '|per Josh\M'
                    || '|Josh: ?["“]'
                    || '|he (said|asked|typed|picked|chose|answered)\M)')
     and x.quote_word is null and x.backing_answer is null
     and not exists (select 1 from unnest(coalesce(x.tags, '{}'::text[])) g where g like 'src:%')
     and x.body !~ '\m[A-Z0-9]+-W-[0-9]{4}\M'
     and x.body !~ '\mG-[0-9]{1,3}\M'
     and not exists (select 1 from ctx.links l join ctx.words w on w.id in (l.from_id, l.to_id)
                      where l.status = 'active' and x.id in (l.from_id, l.to_id));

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
