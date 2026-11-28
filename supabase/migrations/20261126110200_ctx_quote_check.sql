-- ctx: V1 on every quote, wherever it is written (Claude Duet, 2026-11-26, before build step 5).
--
-- Until now the store checked a quote of his only where it marks text as his or backs a status (check_backing,
-- tg_rules, tg_terms, tg_answers). A quote on a proposed decision, a note, a task, a claim or any other record
-- was stored as given, so a misquote could land and only the step 5 dry run's own check would catch it. Plan B
-- 1.4 says his words are verbatim everywhere (V1), so the store now refuses it itself:
--
--   * a record that carries a quote names where it comes from: his recorded answer (backing_answer), whose
--     captured words then hold it, or else his newer words backing a rule's change (backing_word), or else the
--     captured message or migrated source line (quote_word);
--   * the quote is found word for word (whole words) there, by V1's own rule (check_v1, "..." with its cut text).
--
-- It runs on every home, after the kind's own checks (trigger names run in order: a_base, b_<kind>, c_quote), so
-- the refusals those checks already give keep their wording. Only new rows are checked; rows already in the
-- store are not touched (V9).

set role ctx_owner;

create function ctx.tg_quote() returns trigger
language plpgsql as $$
declare
  k text;
  w text;
  what text;
begin
  if NEW.quote is null then
    return NEW;
  end if;
  select kind into k from ctx.kinds where home || '_v' = TG_TABLE_NAME;
  what := format('the quote on %s', coalesce(NEW.id, 'a new ' || k));
  -- With his answer named, the quote is what he said in that answer (as check_backing reads it); a rule in his
  -- own words keeps its quote_word for its text, so the answer comes first.
  if NEW.backing_answer is not null then
    select a.quote_word into w from ctx.answers_v a where a.id = NEW.backing_answer;
    if w is null then
      perform ctx.refuse('V1', format('%s: %s is not one of his recorded answers', what, NEW.backing_answer));
    end if;
    perform ctx.check_v1(NEW.quote, w, NEW.quote_cuts, what);
  elsif coalesce(to_jsonb(NEW) ->> 'backing_word', NEW.quote_word) is not null then
    -- A rule's change can be backed by his newer words (backing_word, rules only); otherwise quote_word.
    perform ctx.check_v1(NEW.quote, coalesce(to_jsonb(NEW) ->> 'backing_word', NEW.quote_word), NEW.quote_cuts, what);
  else
    perform ctx.refuse('V1', format('%s: name the captured message or migrated source line it quotes (quote_word), or his answer (backing_answer)', what));
  end if;
  return NEW;
end $$;

do $$
declare
  k record;
begin
  for k in select home from ctx.kinds loop
    execute format('create trigger c_quote before insert on ctx.%I for each row execute function ctx.tg_quote()', k.home || '_v');
  end loop;
end $$;

reset role;
