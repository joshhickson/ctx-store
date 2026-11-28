-- ctx, build step 3, a fix the step 3 check found (2026-11-25): a note tagged "pick_label" marks as his pick only a
-- migrated source line (such as CTX-W-0003, a pick of his stored before picks could be marked), never a message of
-- his that the hooks captured, so no session can make his typed words read as a session's option.
set role ctx_owner;

create or replace function ctx.is_pick(p_id text, p_source_kind text, p_tags text[]) returns boolean
language sql stable as $$
  select p_source_kind = 'survey_answer' or 'picked' = any (coalesce(p_tags, '{}'))
      or (p_source_kind = 'source_line'
          and exists (select 1 from ctx.links l join ctx.notes n on n.id = l.from_id
                       where l.to_id = p_id and l.link_kind = 'about' and l.status = 'active'
                         and n.status = 'active' and 'pick_label' = any (n.tags)))
$$;
revoke all on function ctx.is_pick(text, text, text[]) from public;

reset role;
