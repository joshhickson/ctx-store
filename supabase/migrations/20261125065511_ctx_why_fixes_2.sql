-- ctx, fix pass, second part: what the fresh check found in the first. Readings of his words are a session's.
-- Only a rule in his own words can go without an end date, on his words, and those words cover one rule (the option he
-- picked names one rule). A fallback called directly meets the same conditions the audit applies (a checked claim of
-- contextual debt, linked to a rule or pick of his kept without its reason). Ending one needs a new yes of his.
set role ctx_owner;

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
    if not NEW.text_is_his then
      perform ctx.refuse('V3', 'only a rule in his own words can go without an end date, on his words that it has none');
    end if;
    if exists (select 1 from ctx.rules_v r where r.open_ended_word = NEW.open_ended_word and r.id <> NEW.id) then
      perform ctx.refuse('V3', format('%s already lets another rule go without an end date; his words cover the rule they were said about', NEW.open_ended_word));
    end if;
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
  if not exists (select 1 from ctx.claims c where c.id = p_evidence and 'contextual_debt' = any (c.tags))
     or not exists (select 1 from ctx.links l
                      join ctx.records o on o.id = case when l.from_id = p_evidence then l.to_id else l.from_id end
                     where l.status = 'active' and p_evidence in (l.from_id, l.to_id) and o.project = p_project
                       and (exists (select 1 from ctx.rules r where r.id = o.id and coalesce(btrim(r.reason), '') = '')
                            or exists (select 1 from ctx.answers a where a.id = o.id and a.reason_note = 'no reason given'))) then
    perform ctx.refuse('V4', format('%s must be tagged contextual_debt and linked to a rule or pick of his in %s kept without its reason', p_evidence, p_project));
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

create or replace function ctx.end_why_fallback(p_project text, p_answer text, p_quote text) returns jsonb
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
  if (select x.recorded_at from ctx.answers_v x where x.id = p_answer)
       <= (select max(f.at) from ctx.why_fallbacks f where f.project = p_project)
     or exists (select 1 from ctx.why_fallback_ends e where e.backing_answer = p_answer) then
    perform ctx.refuse('V2', 'ending a fallback needs a new yes of his, given after it began and not used before');
  end if;
  insert into ctx.why_fallback_ends (project, backing_answer, by_agent, by_session)
  values (p_project, p_answer, (ctx.lane()).agent, nullif(current_setting('ctx.session', true), ''));
  return jsonb_build_object('project', p_project, 'ended', true);
end $$;

revoke all on all functions in schema ctx from public;
grant execute on function ctx.why_fallback(text, text, text), ctx.end_why_fallback(text, text, text)
  to ctx_claude_code, ctx_grok_bot, ctx_chat;

reset role;
