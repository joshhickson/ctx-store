-- ctx's store, part 1 of 2. This file and the next were one file (20261124190000_ctx.sql) until 2026-11-26;
-- the live store applied it in two parts, under these versions and names, so the files are named as the live
-- migration history has them (supabase db push compares versions only). The SQL is as the author's store applied it,
-- except the example lane's project code (TS); comments differ. Part 2 starts at ctx.tg_tasks().
--
-- ctx: the store of plan B (the author's design notes, not published; sections 1.3 to 1.5, 1.7, 1.9, 4 and 7),
-- written fresh on the data model of the author's ledger tool (build step 1).
--
-- One home per kind of context. Every change is a new version of the row; nothing is overwritten or deleted.
-- Every write goes through a function (add, update, answer, add_alias) and is checked by triggers, so the checks
-- hold whoever writes (V1 to V9). Each agent's key maps to a role, and the role sets its lane (V8).
-- A daily audit runs inside the database (audit_run; scheduled in the next migration, on Supabase only).
-- The same file runs on Supabase Postgres and in PGlite (local mode, and the tests).
--
-- Refusals raise SQLSTATE CX001 with a message that starts with the check's code from plan B ("V1: ...").

-- 1. Roles -------------------------------------------------------------------------------------------------

do $$
declare
  r text;
begin
  foreach r in array array['ctx_owner', 'ctx_claude_code', 'ctx_grok_bot', 'ctx_chat'] loop
    if not exists (select 1 from pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
  end loop;
end $$;

-- The door connects as the database's main user and switches to the caller's lane role for each call
-- (set local role), so that user must be a member of each lane role. ctx_owner owns everything below.
grant ctx_owner, ctx_claude_code, ctx_grok_bot, ctx_chat to current_user;

create schema ctx authorization ctx_owner;
set role ctx_owner;

-- 2. Kinds, lanes and bookkeeping --------------------------------------------------------------------------

-- One row per kind of record: its ID letter (V5), its home, whether it can be edited, and its statuses
-- (the first is the default).
create table ctx.kinds (
  kind text primary key,
  letter text unique,
  home text not null unique,
  editable boolean not null,
  statuses text[] not null
);

insert into ctx.kinds values
  ('project',      null, 'projects',      true,  '{active,origin,retired,frozen}'),
  ('project_link', 'J',  'project_links', true,  '{proposed,active,retired}'),
  ('words',        'W',  'words',         false, '{captured}'),
  ('rule',         'R',  'rules',         true,  '{proposed,in_force,ended,superseded}'),
  ('decision',     'D',  'decisions',     true,  '{proposed,decided,his,superseded}'),
  ('question',     'Q',  'questions',     true,  '{open,answered,superseded,withdrawn}'),
  ('answer',       'A',  'answers',       false, '{recorded}'),
  ('task',         'T',  'tasks',         true,  '{open,doing,blocked,done,dropped}'),
  ('turn',         'H',  'turns',         false, '{logged}'),
  ('claim',        'C',  'claims',        true,  '{proposed,checked,verified,disputed,retracted}'),
  ('check',        'K',  'checks',        false, '{recorded}'),
  ('note',         'N',  'notes',         true,  '{active,retired}'),
  ('term',         'G',  'terms',         true,  '{undefined,defined,retired}'),
  ('idea',         'I',  'ideas',         true,  '{open,used,dropped}'),
  ('search',       'S',  'searches',      true,  '{recorded,retired}'),
  ('source',       'F',  'sources',       true,  '{live,frozen,retired}'),
  ('link',         'L',  'links',         true,  '{active,retired}');

-- V8. Each lane role: the agent it stands for, and what it may read. "admin" is the database's main user
-- (migrations and the audit job): no lane limits, but every other check still applies.
create table ctx.lane_roles (
  role text primary key,
  agent text not null,
  admin boolean not null default false,
  read_all boolean not null default false,
  read_projects text[] not null default '{}',
  read_tag text,
  draft_marker text,
  hook_route boolean not null default false,    -- its hook scripts capture his words (Claude Code only)
  relays_words boolean not null default false   -- it records his instructions to it (Grok Bot, 1.7)
);

insert into ctx.lane_roles values
  ('postgres',        'admin',       true,  true,  '{}',   null,       null,              true,  false),
  ('ctx_claude_code', 'claude-code', false, true,  '{}',   null,       null,              true,  false),
  -- Plan B 1.7: a second chat agent (built for Grok) reads one project's business records and every-project
  -- rules, and writes business tasks, drafts marked "brief, not copy", notes, questions for the owner, and the
  -- owner's instructions to it verbatim. TS is an example project: set your own here. No key exists until you make one.
  ('ctx_grok_bot',    'grok-bot',    false, false, '{TS}', 'business', 'brief, not copy', false, true),
  -- Plan B 1.7: Claude chat reads; it writes nothing in the trial.
  ('ctx_chat',        'claude-chat', false, true,  '{}',   null,       null,              false, false);

-- What each lane may write: project ('*' for any), kind ('*' for any), and a tag the record must carry.
create table ctx.lanes (
  role text not null references ctx.lane_roles,
  project text not null,
  kind text not null,
  required_tag text,
  primary key (role, project, kind)
);

insert into ctx.lanes values
  ('ctx_claude_code', '*',  '*',        null),
  ('ctx_grok_bot',    'TS', 'task',     'business'),
  ('ctx_grok_bot',    'TS', 'note',     'business'),
  ('ctx_grok_bot',    'TS', 'question', 'business'),
  ('ctx_grok_bot',    'TS', 'words',    'business'),
  ('ctx_grok_bot',    'TS', 'link',     'business');   -- a task's "serves" (1.3)

-- Every record's ID, kind and home project, so links can point at any record.
create table ctx.records (
  id text primary key,
  kind text not null references ctx.kinds,
  project text not null,
  created_at timestamptz not null default now()
);

-- V5: the store's counters, one per project and kind.
create table ctx.counters (
  project text not null,
  letter text not null,
  last int not null,
  primary key (project, letter)
);

-- V5: old IDs kept as aliases ("ledger D16" maps to TS-D-0040).
create table ctx.aliases (
  namespace text not null,
  alias text not null,
  record_id text not null references ctx.records,
  recorded_at timestamptz not null default now(),
  by_agent text,
  primary key (namespace, alias)
);

-- V7: his own business addresses, the only email addresses allowed in ctx.
create table ctx.v7_allowed_emails (
  email text primary key,
  note text
);

-- The door's keys: a hash of each key, never the key. A key is revoked one at a time.
create table ctx.agent_keys (
  label text primary key,
  key_hash text not null unique,
  lane_role text not null references ctx.lane_roles,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
alter table ctx.agent_keys enable row level security;

-- What each agent was given: each injection, its size, and what was left out (plan B 1.3).
create table ctx.deliveries (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  session text,
  agent text,
  project text,
  hook text not null,
  size_chars int not null,
  given text[] not null default '{}',
  left_out text[] not null default '{}'
);

-- Refused writes, logged by rule (plan B section 7).
create table ctx.refusals (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  agent text,
  session text,
  tool text,
  check_code text,
  detail text
);

create table ctx.audit_runs (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  as_of timestamptz not null
);

create table ctx.audit_findings (
  id bigint generated always as identity primary key,
  run_id bigint not null references ctx.audit_runs,
  code text not null,
  project text,
  record_id text,
  detail text not null
);

-- The owner's rule for "why?" questions (the why rule, 2026-11-24): his words are a record in his store, not copied here.
-- A project listed here has switched
-- to plan B's way (Y1: a "why?" for every choice without a reason), because a failure was traced to a rule or
-- decision kept without its reason. The rule itself is also a record in force in the store (CTX).
create table ctx.why_fallbacks (
  project text primary key,
  at timestamptz not null default now(),
  evidence_id text not null,
  detail text not null,
  by_agent text,
  by_session text,
  told_task text
);

-- 3. The homes -----------------------------------------------------------------------------------------------
-- Each home is a table of versions (<home>_v) and a view of the current version (<home>).

-- Columns every record has. (Copied into each table; this table stays empty.)
create table ctx._base (
  id text not null,
  version int not null default 1,
  project text not null,
  status text not null,
  tags text[] not null default '{}',
  backing_answer text,      -- V2: his answer that backs this record
  quote text,               -- V1: his words, quoted exactly
  quote_word text,          -- V1: the captured message or migrated source line the quote comes from
  quote_cuts text[],        -- V1: the text each "..." in the quote stands for
  recorded_at timestamptz not null default now(),   -- V6: the store's clock
  by_agent text not null default '',
  by_session text,
  by_subagent text
);

create table ctx.projects_v (
  like ctx._base including defaults,
  name text not null,
  project_kind text not null default 'project'
    check (project_kind in ('project', 'tool', 'output', 'workspace', 'origin', 'data_source')),
  paths text[] not null default '{}',
  aliases text[] not null default '{}',
  residence text not null default 'cloud' check (residence in ('cloud', 'local')),
  allowed_md_paths text[] not null default '{}',
  protocol_sources text[] not null default '{}',
  -- RQ-333: "At most three new questions a day per project unless he asks for more."
  question_cap int not null default 3 check (question_cap > 0),
  -- Reserved steps (8.6) are rules of the kind "reserved" (3.1, RQ-191), so they have one home: rules.
  focus text,
  original_question text,          -- his rule R4: every page for him opens with his original question
  original_question_word text,
  became text,
  primary key (id, version)
);

create table ctx.project_links_v (
  like ctx._base including defaults,
  from_project text not null,
  to_project text not null,
  -- the seven kinds of join (plan B section 4)
  join_kind text not null check (join_kind in ('began_as', 'absorbed_into', 'child_of', 'output_of',
                                               'uses_output_of', 'data_source_of', 'in_workspace')),
  primary key (id, version)
);

create table ctx.words_v (
  like ctx._base including defaults,
  text text not null,
  source_kind text not null default 'message'
    check (source_kind in ('message', 'survey_answer', 'source_line', 'instruction_to_agent')),
  source_ref text,                 -- the transcript, or the file and line it was migrated from
  said_at timestamptz,
  channel text,
  primary key (id, version)
);

create table ctx.rules_v (
  like ctx._base including defaults,
  text text not null,
  text_is_his boolean not null default false,
  rule_kind text not null default 'rule' check (rule_kind in ('rule', 'reserved')),
  action text,                     -- a reserved rule: the action B2 denies until he approves it (RQ-191)
  reason text,
  why_question text,               -- V3 and Y1: the open "why" question, when the reason isn't known
  reason_needed boolean,           -- the why rule: with no reason, can it be followed and kept correctly without one?
  scope_projects text[] not null default '{}',
  scope_paths text[] not null default '{}',
  scope_agents text[] not null default '{}',
  ends_on date,
  review_on date,
  imported_from text,
  primary key (id, version)
);

create table ctx.decisions_v (
  like ctx._base including defaults,
  text text not null,
  delegation_item text,            -- V2: the item his delegation was given for
  primary key (id, version)
);

create table ctx.questions_v (
  like ctx._base including defaults,
  text text not null,
  options text[] not null default '{}',
  deciding_facts text,
  why_his text,                    -- 5.2: "the reason it is his"
  recommended text,                -- RQ-333: "a recommended option"
  qtype text not null default 'choice' check (qtype in ('choice', 'rule', 'approval', 'fact', 'why')),
  gating boolean not null default false,
  action text,                     -- B2: the exact action an approval question approves
  approve_option text,             -- B2: the option that approves it
  check_id text,                   -- A2: the check by another session that the approval card carries
  why_for text,                    -- Y1: the record this "why" question is about
  about text[] not null default '{}',  -- V2: the records (or project codes) his answer may back
  what_changed text,               -- B3: what changed since a question of the same shape
  norm text,                       -- set by the store
  shape text,                      -- set by the store
  primary key (id, version)
);

create table ctx.answers_v (
  like ctx._base including defaults,
  question_id text not null,
  option text,
  reason text,
  reason_note text,                -- the why rule: "no reason given", set by the store
  primary key (id, version)
);

create table ctx.tasks_v (
  like ctx._base including defaults,
  title text not null,
  detail text,
  owner text not null,             -- 'josh' when it waits on him
  due timestamptz,
  task_type text not null default 'task' check (task_type in ('task', 'ask', 'deadline')),
  primary key (id, version)
);

create table ctx.turns_v (
  like ctx._base including defaults,
  what_happened text not null,
  next text,
  why text,
  waiting_on_josh text[] not null default '{}',
  told_josh text[] not null default '{}',        -- RQ-005: what the session told him
  repos_touched text[] not null default '{}',
  primary key (id, version)
);

create table ctx.claims_v (
  like ctx._base including defaults,
  text text not null,
  source text,
  primary key (id, version)
);

create table ctx.checks_v (
  like ctx._base including defaults,
  target_id text not null,
  what_checked text not null,
  against_what text not null,
  against_words text[] not null default '{}',
  verdict text not null check (verdict in ('pass', 'fail')),
  primary key (id, version)
);

create table ctx.notes_v (
  like ctx._base including defaults,
  text text not null,
  note_type text not null default 'note' check (note_type in ('note', 'draft', 'market_watch')),
  primary key (id, version)
);

create table ctx.terms_v (
  like ctx._base including defaults,
  term text not null,
  other_names text[] not null default '{}',   -- T1: the other names he uses for the same thing
  primary key (id, version)
);

create table ctx.ideas_v (
  like ctx._base including defaults,
  text text not null,
  primary key (id, version)
);

create table ctx.searches_v (
  like ctx._base including defaults,
  query text not null,
  where_searched text,
  found text,
  verdict text,
  primary key (id, version)
);

create table ctx.sources_v (
  like ctx._base including defaults,
  path text not null,
  saved_copy text,
  sha256 text,
  pointer text,
  primary key (id, version)
);

create table ctx.links_v (
  like ctx._base including defaults,
  from_id text not null references ctx.records,
  to_id text not null references ctx.records,
  link_kind text not null check (link_kind in ('serves', 'depends_on', 'supersedes', 'conflicts', 'about',
                                               'evidence', 'resolves', 'applies_to')),
  primary key (id, version)
);

create index words_v_fts on ctx.words_v using gin (to_tsvector('english', text));
create index checks_v_target on ctx.checks_v (target_id);
create index answers_v_question on ctx.answers_v (question_id);
create index links_v_from on ctx.links_v (from_id);
create index links_v_to on ctx.links_v (to_id);
create index questions_v_norm on ctx.questions_v (project, norm);
create index questions_v_shape on ctx.questions_v (project, shape);

-- The current version of each record, one view per home.
do $$
declare
  k record;
  q text := '';
begin
  for k in select home from ctx.kinds order by kind loop
    execute format('create view ctx.%I as select distinct on (id) * from ctx.%I order by id, version desc',
                   k.home, k.home || '_v');
    q := q || case when q = '' then '' else ' union all ' end
           || format('select id, quote_word from ctx.%I where quote_word is not null', k.home || '_v');
  end loop;
  -- Every record that quotes a message of his (for the audit).
  execute 'create view ctx.quote_uses as ' || q;
end $$;

-- The one project made here, so the first enrolment question has a home. Every other project needs his yes (V2).
insert into ctx.projects_v (id, project, status, name, project_kind, focus, by_agent)
values ('CTX', 'CTX', 'active', 'ctx, the store itself', 'tool',
        'Questions about enrolling projects, and about ctx itself.', 'admin');
insert into ctx.records (id, kind, project) values ('CTX', 'project', 'CTX');

-- 4. The checks ----------------------------------------------------------------------------------------------

create function ctx.refuse(p_code text, p_msg text) returns void
language plpgsql as $$
begin
  raise exception using errcode = 'CX001', message = p_code || ': ' || p_msg;
end $$;

-- The role a write comes from: the lane role the door switched to, or the user who connected.
create function ctx.caller() returns text
language sql stable as $$
  select case when coalesce(current_setting('role', true), 'none') in ('none', '') then session_user::text
              else current_setting('role', true) end
$$;

create function ctx.lane() returns ctx.lane_roles
language plpgsql stable as $$
declare
  l ctx.lane_roles;
begin
  select * into l from ctx.lane_roles where role = ctx.caller();
  if not found then
    perform ctx.refuse('V8', format('role %s has no lane in ctx', ctx.caller()));
  end if;
  return l;
end $$;

create function ctx.can_read(p_project text, p_tags text[], p_kind text default null, p_scope text[] default null)
returns boolean
language plpgsql stable as $$
declare
  l ctx.lane_roles := ctx.lane();
begin
  if l.admin or l.read_all then return true; end if;
  if p_kind = 'rule' and 'all' = any (coalesce(p_scope, '{}')) then return true; end if;
  return p_project = any (l.read_projects) and (l.read_tag is null or l.read_tag = any (coalesce(p_tags, '{}')));
end $$;

create function ctx.can_read_project(p_project text) returns boolean
language plpgsql stable as $$
declare
  l ctx.lane_roles := ctx.lane();
begin
  return l.admin or l.read_all or p_project = any (l.read_projects);
end $$;

create function ctx.re_escape(s text) returns text
language sql immutable as $$
  select regexp_replace(s, '([.^$*+?()\[\]{}|\\-])', '\\\1', 'g')
$$;

-- V1. His words are verbatim: the quote is found exactly in a captured message of his or a migrated source
-- line, as whole words (so "ever" is not found in "never"). A quote with "..." is refused unless the cut text
-- is listed beside it, and the quote with the cut text put back must be found too. A "..." that is his own
-- (the quote is found exactly as it is) needs no cut text.
create function ctx.check_v1(p_quote text, p_word text, p_cuts text[], p_what text) returns void
language plpgsql stable as $$
declare
  src text;
  parts text[];
  n int;
  pat text := '';
  piece text;
  edge_l text := '(^|[^[:alnum:]])';
  edge_r text := '($|[^[:alnum:]])';
begin
  if p_quote is null or btrim(p_quote) = '' then
    perform ctx.refuse('V1', p_what || ' is marked as his words, but gives no quote');
  end if;
  if p_word is null then
    perform ctx.refuse('V1', p_what || ': name the captured message or migrated source line it quotes (quote_word)');
  end if;
  select w.text into src from ctx.words_v w where w.id = p_word;
  if src is null then
    perform ctx.refuse('V1', format('%s: %s is not a captured message of his or a migrated source line', p_what, p_word));
  end if;
  if src ~ (edge_l || ctx.re_escape(p_quote) || edge_r) then
    return;
  end if;
  parts := regexp_split_to_array(p_quote, '\.\.\.|…');
  n := cardinality(parts) - 1;
  if n = 0 then
    perform ctx.refuse('V1', format('%s: the quote is not found word for word (whole words) in %s', p_what, p_word));
  end if;
  if p_cuts is null or cardinality(p_cuts) <> n
     or exists (select 1 from unnest(p_cuts) c where c is null or btrim(c) = '') then
    perform ctx.refuse('V1', format('%s: a quote with "..." needs the cut text listed beside it, one for each "..." (quote_cuts)', p_what));
  end if;
  for i in 1 .. n + 1 loop
    piece := parts[i];
    if i > 1 then piece := ltrim(piece); end if;
    if i <= n then piece := rtrim(piece); end if;
    pat := pat || ctx.re_escape(piece);
    if i <= n then
      pat := pat || '\s*' || ctx.re_escape(btrim(p_cuts[i])) || '\s*';
    end if;
  end loop;
  if src !~ (edge_l || pat || edge_r) then
    perform ctx.refuse('V1', format('%s: with its cut text put back, the quote is not found word for word in %s', p_what, p_word));
  end if;
end $$;

-- V2. Status needs backing: his recorded answer, or his words quoted (V1). An answer backs a record only when its
-- question is about that record (about), in the record's project (or CTX, for enrolling and joining projects),
-- and he picked the question's approving option; the record quotes what he said, so a reader sees it. A change
-- to something that already had his yes needs a new answer about it, not one used before (p_edit).
create function ctx.check_backing(p_project text, p_kind text, p_id text, p_about text[], p_answer text, p_quote text,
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
  if p_edit then
    perform ctx.refuse('V2', format('%s: a change needs his answer to a question about %s (backing_answer)', p_what, p_id));
  end if;
  if p_quote is null then
    perform ctx.refuse('V2', format('%s needs his answer (backing_answer) or his words quoted (quote and quote_word)', p_what));
  end if;
  perform ctx.check_v1(p_quote, p_word, p_cuts, p_what);
end $$;

-- V7. Privacy filters: keys and tokens; email addresses (except his own business addresses) and phone
-- numbers; images and binary data. (Paid-work markers come from a local list he keeps, so they are checked
-- on his computer before anything is sent: build step 3.)
create function ctx.check_privacy(p_row jsonb) returns void
language plpgsql stable as $$
declare
  f record;
  s text;
  m text[];
begin
  for f in select key, value from jsonb_each(p_row) loop
    s := case jsonb_typeof(f.value) when 'string' then f.value #>> '{}' when 'array' then f.value::text end;
    continue when s is null;
    if s ~ '(^|[^A-Za-z0-9_-])(ctx_[A-Za-z0-9_-]{40,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{20,}|sb_secret_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xai-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})'
       or s ~ '-----BEGIN [A-Z ]*PRIVATE KEY-----' then
      perform ctx.refuse('V7', format('%s looks like it holds a key or token; keys stay on his computer', f.key));
    end if;
    -- "password: ..." and the like, when the value looks like a secret (letters and digits, no spaces).
    for m in select regexp_matches(s, '(api[_-]?key|secret|token|password|passwd)\s*[:=]\s*([^\s"'',;]{8,})', 'gi') loop
      if m[2] ~ '[A-Za-z]' and m[2] ~ '[0-9]' then
        perform ctx.refuse('V7', format('%s looks like it holds a password or token; keys stay on his computer', f.key));
      end if;
    end loop;
    for m in select regexp_matches(s, '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', 'g') loop
      if not exists (select 1 from ctx.v7_allowed_emails a where lower(a.email) = lower(m[1])) then
        perform ctx.refuse('V7', format('%s holds an email address; contact details stay out of ctx', f.key));
      end if;
    end loop;
    if s ~ '(^|[^0-9])(\+?1[ .-]?)?\(?[2-9][0-9]{2}\)?[ .-]?[2-9][0-9]{2}[ .-][0-9]{4}([^0-9]|$)'
       or s ~ '\+[0-9]{1,3}[ .-][0-9]{2,4}[ .-][0-9]{3,4}[ .-][0-9]{3,4}' then
      perform ctx.refuse('V7', format('%s holds a phone number; contact details stay out of ctx', f.key));
    end if;
    if s ~* 'data:[a-z]+/[a-z0-9.+-]+;base64,' or s ~ '[A-Za-z0-9+/]{200,}' then
      perform ctx.refuse('V7', format('%s holds image or binary data; only labels and counts go in ctx', f.key));
    end if;
  end loop;
end $$;

-- V6. A clock time written in a record's text that is later than now is refused. It reads dates written as
-- 2026-11-30 09:00 (or with "T", "at" or a comma between, and AM/PM), and as Nov 30, 2026 9:00 PM. Times
-- without a zone are read as US Pacific, his zone. His own words are not checked here (V1 checks them).
create function ctx.clock_time(p_date date, p_h text, p_mi text, p_s text, p_ampm text, p_zone text) returns timestamptz
language plpgsql stable as $$
declare
  h int := p_h::int;
  local timestamp;
  zone text := upper(coalesce(p_zone, ''));
begin
  if upper(coalesce(p_ampm, '')) = 'PM' and h < 12 then h := h + 12; end if;
  if upper(coalesce(p_ampm, '')) = 'AM' and h = 12 then h := 0; end if;
  local := p_date + make_time(h, p_mi::int, coalesce(p_s, '0')::int);
  if zone in ('', 'PST', 'PDT') then return local at time zone 'America/Los_Angeles'; end if;
  if zone in ('Z', 'UTC', 'GMT') then return local at time zone 'UTC'; end if;
  return (local::text || zone)::timestamptz;
end $$;

create function ctx.check_clock(p_row jsonb, p_skip text[]) returns void
language plpgsql stable as $$
declare
  f record;
  s text;
  m text[];
  ts timestamptz;
  zone_re text := '(?:\s*(Z|UTC|GMT|PST|PDT|[+-][0-9]{2}:?[0-9]{2}))?';
begin
  for f in select key, value from jsonb_each(p_row) where not (key = any (p_skip)) loop
    s := case jsonb_typeof(f.value) when 'string' then f.value #>> '{}' when 'array' then f.value::text end;
    continue when s is null;
    for m in
      select array[x.d, x.h, x.mi, x.sec, x.ampm, x.zone]
        from (select r[1] as d, r[2] as h, r[3] as mi, r[4] as sec, r[5] as ampm, r[6] as zone
                from regexp_matches(s, '([0-9]{4}-[0-9]{2}-[0-9]{2})(?:[ T]|,? at |, )([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?(?:\s*([AaPp][Mm]))?' || zone_re, 'g') r
              union all
              select r[3] || '-' || r[1] || '-' || r[2], r[4], r[5], null, r[6], r[7]
                from regexp_matches(s, '([0-9]{1,2})/([0-9]{1,2})/([0-9]{4}),?(?: at)? ([0-9]{1,2}):([0-9]{2})(?:\s*([AaPp][Mm]))?' || zone_re, 'g') r
              union all
              select r[1] || ' ' || r[2] || ' ' || r[3], r[4], r[5], null, r[6], r[7]
                from regexp_matches(s, '((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*)\.? ([0-9]{1,2}),? ([0-9]{4}),?(?: at)? ([0-9]{1,2}):([0-9]{2})(?:\s*([AaPp][Mm]))?' || zone_re, 'g') r) x
    loop
      begin
        ts := ctx.clock_time(m[1]::date, m[2], m[3], m[4], m[5], m[6]);
      exception when others then
        continue;   -- not a real date or time
      end;
      if ts > clock_timestamp() then
        perform ctx.refuse('V6', format('%s gives a clock time later than now (%s %s:%s); times come from the store''s clock. A future time belongs in a date field (due, ends_on, review_on)',
                                        f.key, m[1], m[2], m[3]));
      end if;
    end loop;
  end loop;
end $$;

-- V8. Lanes: each agent's key can write only some kinds, in some projects.
create function ctx.check_lane(p_kind text, p_project text, p_tags text[]) returns void
language plpgsql stable as $$
declare
  l ctx.lane_roles := ctx.lane();
  need text;
begin
  if l.admin then return; end if;
  if exists (select 1 from ctx.lanes x
             where x.role = l.role
               and (x.project = '*' or x.project = p_project)
               and (x.kind = '*' or x.kind = p_kind)
               and (x.required_tag is null or x.required_tag = any (coalesce(p_tags, '{}')))) then
    return;
  end if;
  select x.required_tag into need from ctx.lanes x
   where x.role = l.role and (x.project = '*' or x.project = p_project) and (x.kind = '*' or x.kind = p_kind)
   limit 1;
  perform ctx.refuse('V8', format('the %s lane cannot write a %s in project %s%s', l.agent, p_kind, p_project,
                                  coalesce(' without the tag "' || need || '"', '')));
end $$;

-- V4 and A2: a check counts only from a different, named session, or from a named subagent other than the
-- writer. Session ids are what the caller says; the store can't see sessions itself.
create function ctx.other_session(c_session text, c_subagent text, w_session text, w_subagent text) returns boolean
language sql immutable as $$
  select c_session is not null and w_session is not null
     and (c_session <> w_session or (c_subagent is not null and c_subagent is distinct from w_subagent))
$$;

-- 5. Triggers ------------------------------------------------------------------------------------------------

-- Runs first on every insert into a home: the store's clock and IDs (V6, V5), versions (V9), lanes (V8),
-- privacy (V7), future clock times (V6), and checks for "done" (V4).
create function ctx.tg_base() returns trigger
language plpgsql as $$
declare
  k ctx.kinds;
  r jsonb;
  cur int;
  cur_project text;
  prev_status text;
  n int;
  skip text[] := array['recorded_at', 'said_at', 'due', 'ends_on', 'review_on', 'quote', 'quote_cuts'];
begin
  select * into k from ctx.kinds where home || '_v' = TG_TABLE_NAME;
  NEW.recorded_at := now();
  NEW.by_agent := (ctx.lane()).agent;
  NEW.by_session := nullif(current_setting('ctx.session', true), '');
  NEW.by_subagent := nullif(current_setting('ctx.subagent', true), '');
  NEW.tags := coalesce(NEW.tags, '{}');
  NEW.version := coalesce(NEW.version, 1);
  r := to_jsonb(NEW);

  if NEW.project is null then
    NEW.project := case k.kind
      when 'project' then NEW.id
      when 'link' then (select project from ctx.records where id = r ->> 'from_id')
      when 'check' then (select project from ctx.records where id = r ->> 'target_id')
      when 'answer' then (select project from ctx.records where id = r ->> 'question_id')
    end;
  end if;
  if NEW.project is null then
    perform ctx.refuse('input', format('a %s needs its home project (project)', k.kind));
  end if;
  if k.kind <> 'project' and not exists (select 1 from ctx.records where id = NEW.project and kind = 'project') then
    perform ctx.refuse('input', format('project %s is not enrolled in ctx', NEW.project));
  end if;
  NEW.status := coalesce(NEW.status, k.statuses[1]);
  if not (NEW.status = any (k.statuses)) then
    perform ctx.refuse('input', format('a %s''s status is one of: %s', k.kind, array_to_string(k.statuses, ', ')));
  end if;
  if k.kind = 'turn' and NEW.by_session is null then
    perform ctx.refuse('input', 'a turn log needs the session id (session)');
  end if;

  if NEW.version = 1 then
    if k.kind = 'project' then
      if NEW.id is null or NEW.id !~ '^[A-Z][A-Z0-9]{1,5}$' then
        perform ctx.refuse('input', 'a project''s id is its short code: 2 to 6 capital letters or digits, starting with a letter');
      end if;
      if exists (select 1 from ctx.records where id = NEW.id) then
        perform ctx.refuse('V5', format('%s is already taken', NEW.id));
      end if;
      NEW.project := NEW.id;
    else
      if NEW.id is not null then
        perform ctx.refuse('V5', 'the store assigns IDs; leave out "id"');
      end if;
      insert into ctx.counters as c (project, letter, last) values (NEW.project, k.letter, 1)
        on conflict (project, letter) do update set last = c.last + 1
        returning last into n;
      NEW.id := NEW.project || '-' || k.letter || '-' || lpad(n::text, 4, '0');
    end if;
    insert into ctx.records (id, kind, project) values (NEW.id, k.kind, NEW.project);
  else
    if not k.editable then
      perform ctx.refuse('V9', format('a %s is written once and never edited; add a new one', k.kind));
    end if;
    execute format('select max(version) from ctx.%I where id = $1', TG_TABLE_NAME) into cur using NEW.id;
    if cur is null then
      perform ctx.refuse('V9', format('%s does not exist; a new record leaves out "id" and "version"', NEW.id));
    end if;
    if NEW.version <> cur + 1 then
      perform ctx.refuse('V9', format('%s is at version %s; an edit must name the version it changes', NEW.id, cur));
    end if;
    select project into cur_project from ctx.records where id = NEW.id;
    if NEW.project <> cur_project then
      perform ctx.refuse('V9', format('%s lives in %s; a record keeps its home project', NEW.id, cur_project));
    end if;
  end if;

  perform ctx.check_lane(k.kind, NEW.project, NEW.tags);

  r := to_jsonb(NEW);
  perform ctx.check_privacy(r);

  if k.kind = 'words' then skip := skip || array['text']; end if;
  if k.kind = 'answer' then skip := skip || array['option', 'reason']; end if;
  if k.kind = 'rule' and (r ->> 'text_is_his')::boolean then skip := skip || array['text']; end if;
  perform ctx.check_clock(r, skip);

  prev_status := null;
  if NEW.version > 1 then
    execute format('select status from ctx.%I where id = $1 and version = $2', TG_TABLE_NAME)
       into prev_status using NEW.id, NEW.version - 1;
  end if;
  if NEW.status in ('done', 'fixed', 'checked', 'verified') and prev_status is distinct from NEW.status then
    if NEW.by_session is null then
      perform ctx.refuse('V4', format('"%s" is written by a named session (session)', NEW.status));
    end if;
    if not exists (
         select 1 from ctx.checks_v c
          where c.target_id = NEW.id and c.verdict = 'pass' and ctx.other_session(c.by_session, c.by_subagent, NEW.by_session, NEW.by_subagent)) then
      perform ctx.refuse('V4', format('"%s" needs a passing check of %s by a different session or subagent, saying what was checked and against what (add_check)', NEW.status, NEW.id));
    end if;
  end if;
  return NEW;
end $$;

-- V9: nothing is overwritten or hard-deleted.
create function ctx.tg_no_change() returns trigger
language plpgsql as $$
begin
  perform ctx.refuse('V9', format('%s is never overwritten or deleted: edit with update (a new version), retire with a status', TG_TABLE_NAME));
  return null;
end $$;

create function ctx.tg_projects() returns trigger
language plpgsql as $$
begin
  perform ctx.check_backing(NEW.project, 'project', NEW.id, array[NEW.id], NEW.backing_answer, NEW.quote, NEW.quote_word,
                            NEW.quote_cuts, 'enrolling or changing a project (his yes)', NEW.version > 1);
  if NEW.original_question is not null then
    perform ctx.check_v1(NEW.original_question, NEW.original_question_word, null, 'his original question');
  end if;
  return NEW;
end $$;

create function ctx.tg_project_links() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from ctx.records where id = NEW.from_project and kind = 'project')
     or not exists (select 1 from ctx.records where id = NEW.to_project and kind = 'project') then
    perform ctx.refuse('input', 'a join links two enrolled projects');
  end if;
  if NEW.status <> 'proposed' then
    perform ctx.check_backing(NEW.project, 'project_link', NEW.id, array[NEW.from_project, NEW.to_project], NEW.backing_answer,
                              NEW.quote, NEW.quote_word, NEW.quote_cuts, 'joining projects (his yes)',
                              exists (select 1 from ctx.project_links_v p where p.id = NEW.id and p.status <> 'proposed'));
  end if;
  return NEW;
end $$;

create function ctx.tg_words() returns trigger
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
  else
    NEW.said_at := now();
  end if;
  return NEW;
end $$;

create function ctx.tg_rules() returns trigger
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
  -- V3, as his why rule changes it: a rule with no known reason needs an open "why" question only when it can't
  -- be followed or kept correctly without its reason, or when its project has switched to plan B's way.
  -- Otherwise it is kept marked "no reason given".
  if coalesce(btrim(NEW.reason), '') = '' then
    if NEW.why_question is null then
      if NEW.reason_needed is null then
        perform ctx.refuse('V3', 'a rule needs its reason; if it is not known, say whether the rule can be followed and kept correctly without it (reason_needed), and if it can''t, link an open "why" question (why_question)');
      end if;
      if NEW.reason_needed then
        perform ctx.refuse('V3', 'its reason is needed to keep it: link an open "why" question to it (why_question)');
      end if;
      if NEW.version = 1 and exists (select 1 from ctx.why_fallbacks f where f.project = NEW.project) then
        perform ctx.refuse('V3', format('%s asks "why?" for every choice without a reason (his why rule, fallen back to plan B''s way): link an open "why" question (why_question)', NEW.project));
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
    perform ctx.refuse('V3', 'a rule needs an end date (ends_on) or a review date (review_on)');
  end if;
  if NEW.version > 1 then
    select status into prev_status from ctx.rules_v where id = NEW.id and version = NEW.version - 1;
  end if;
  if prev_status = 'in_force' then
    -- 1.9, point 11: ending or changing a rule in force is his call ("end it, or keep it until when?").
    perform ctx.check_backing(NEW.project, 'rule', NEW.id, array[NEW.id], NEW.backing_answer, NEW.quote, NEW.quote_word,
                              NEW.quote_cuts, 'changing or ending a rule in force (his yes)', true);
  elsif NEW.status = 'in_force' and not NEW.text_is_his then
    perform ctx.check_backing(NEW.project, 'rule', NEW.id, array[NEW.id], NEW.backing_answer, NEW.quote, NEW.quote_word,
                              NEW.quote_cuts, 'a rule in force that is not his words (his yes)');
  end if;
  return NEW;
end $$;

create function ctx.tg_decisions() returns trigger
language plpgsql as $$
declare
  prev_status text;
begin
  if NEW.version > 1 then
    select status into prev_status from ctx.decisions_v where id = NEW.id and version = NEW.version - 1;
  end if;
  if prev_status in ('his', 'decided') then
    perform ctx.check_backing(NEW.project, 'decision', NEW.id, array[NEW.id], NEW.backing_answer, NEW.quote, NEW.quote_word,
                              NEW.quote_cuts, 'changing or superseding a decision of his (his yes)', true);
  elsif NEW.status = 'his' then
    perform ctx.check_backing(NEW.project, 'decision', NEW.id, array[NEW.id], NEW.backing_answer, NEW.quote, NEW.quote_word,
                              NEW.quote_cuts, 'a decision marked his');
  elsif NEW.status = 'decided' then
    if coalesce(btrim(NEW.delegation_item), '') = '' then
      perform ctx.refuse('V2', 'a decision a session makes stays "proposed" unless it quotes his delegation (quote, quote_word) and names the item it was given for (delegation_item)');
    end if;
    perform ctx.check_v1(NEW.quote, NEW.quote_word, NEW.quote_cuts, 'his delegation');
  end if;
  return NEW;
end $$;

create function ctx.tg_questions() returns trigger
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
                       p.deciding_facts, p.why_his, p.recommended, p.about)
                      is distinct from
                      (NEW.text, NEW.options, NEW.qtype, NEW.action, NEW.approve_option, NEW.check_id, NEW.why_for,
                       NEW.deciding_facts, NEW.why_his, NEW.recommended, NEW.about)) then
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

create function ctx.tg_answers() returns trigger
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
    if not exists (select 1 from ctx.words_v x where x.id = NEW.quote_word and x.source_kind = 'survey_answer'
                                                 and btrim(x.text) = NEW.option) then
      perform ctx.refuse('V1', format('his pick "%s" is a captured survey answer of his whose text is exactly that option (quote_word)', NEW.option));
    end if;
  end if;
  if NEW.quote is not null then
    perform ctx.check_v1(NEW.quote, NEW.quote_word, NEW.quote_cuts, 'his answer');
  end if;
  if NEW.reason is not null then
    perform ctx.check_v1(NEW.reason, NEW.quote_word, null, 'his reason');
    NEW.reason_note := null;
  else
    NEW.reason_note := 'no reason given';
  end if;
  return NEW;
end $$;

reset role;
