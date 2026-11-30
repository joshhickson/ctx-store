-- The owner's rule for relayed instructions (2026-11-29): an agent he instructs directly stores his message whole as an
-- `instruction_to_agent` words record, with said_at when he sent it. Until now the store replaced every said_at with
-- the time of storing (except migrated source lines and spooled hook messages), so a relayed message stored later
-- lost the time he sent it. Four relayed messages stored on 2026-11-29 show the time they were stored, not sent.
--
-- Now a relayed instruction keeps the said_at it is given, which can't be later than now or more than 30 days old
-- (V6, as for spooled messages). With no said_at, it is the time of storing, as before.
--
-- The function is ctx.tg_words as 20261125163720_ctx_step3.sql left it, with one branch added (marked).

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
  -- Added (the owner's rule for relayed instructions): a relayed instruction keeps the time he sent it.
  elsif NEW.source_kind = 'instruction_to_agent' and NEW.said_at is not null then
    if NEW.said_at > now() then
      perform ctx.refuse('V6', 'said_at is later than now');
    end if;
    if NEW.said_at < now() - interval '30 days' then
      perform ctx.refuse('V6', 'a relayed message more than 30 days old keeps no said_at here; give the time it was sent in source_ref');
    end if;
  else
    NEW.said_at := now();
  end if;
  return NEW;
end $$;
