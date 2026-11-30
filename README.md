# ctx

ctx gives your AI agents one shared memory of what you told them: your rules, your decisions and your own words,
quoted exactly. Every agent reads from it at the start of its work, and the database refuses a write that misquotes
you or claims your approval without it. In Claude Code, hooks also stop a session before it does something you
haven't approved.

**This repository, `ctx-store`, is a public copy** of the author's private ctx repository, without its history:
one commit for each update. The first was the repository as it stood on 2026-11-26 plus one Windows fix; the
second brings it up to 2026-11-30 (see Status for what changed). Its live project's address, private project
names, folder paths and door keys are taken out, and so is one script tied to the author's own tools: the scripts
read the address from a setting, the examples use a made-up project (`TS`, a test shop), and `keys.ts` has no keys.

## Who it's for

One person who works with several AI agents across several projects, and keeps having to repeat themselves: a rule
set last week is gone after a compaction, one agent doesn't know what you told another, and a session reports "done"
or acts on an approval you never gave.

It's built for a technical user who is comfortable running their own Supabase project and editing a config file.
It assumes one owner per store; it isn't a team tool.

## What it works with

| Agent or harness | How it connects | What it can do |
|---|---|---|
| Claude Code (CLI, desktop, cloud sessions) | Hooks in the repository, plus the MCP server | Everything: reads its working set at session start and after compaction, captures your messages verbatim, writes records, and is guarded before risky tools |
| Any MCP client with a key | The MCP server (`/mcp`) | Reads and writes within the lane its key allows. No hooks, so nothing is captured or guarded automatically |
| Claude chat (claude.ai) | Supabase's read-only connector | Reads only |

The lanes are set in the database. Out of the box there are three: Claude Code (reads and writes everything), a
second chat agent limited to one project's business records (built for Grok), and a read-only lane for Claude chat.
Another agent needs its own lane, added in a migration. Only Claude Code has been set up end to end; see Status.

## What you'd use it for

- **Rules that survive compaction.** "Never add tracking to this site" is shown to every new session and after every
  compaction, with your words and the reason you gave.
- **The same record for every agent.** A decision made in a Claude Code session on your laptop is in front of a cloud
  session, or another agent, the next time it starts.
- **Approvals that mean something.** A session can't send, publish, force-push or permanently delete until your answer
  to a question names that exact action.
- **No unchecked claims of "done".** A session that says "fixed" or "tested" with no check recorded is stopped once,
  and a check only counts when another session did it.
- **One queue of questions for you.** Agents ask you through ctx, with the facts and a recommended option; your
  answer is recorded once and not asked again.
- **A record you can audit.** Nothing is overwritten or deleted, every change keeps who made it and when, and a daily
  audit flags drift such as stale tasks or rules no session was shown.

ctx grew out of [ledger](https://github.com/joshhickson/ledger), which does the first of these for one repository
with a file in git and no server. Use ledger if you work with Claude Code alone, in one repository at a time. Use ctx
when several agents or projects need the same record and you want it enforced.

## How this was made

AI coding agents (Claude Code) designed and wrote all of the code, tests and documentation in this repository, under
the direction of Joshua Hickson.

## Status, read this first

- **Tests:** 278 tests in `test/` (one runs only on Linux or macOS), run in PGlite (Postgres in WebAssembly). None of them touches a hosted database.
- **Running live:** on one Supabase project, for one owner, since 25 November 2026: the store, the MCP server and the
  daily audit.
- **Tried in real Claude Code sessions** (28 and 29 November 2026, in a test repository, on Windows): the working
  set at session start, the owner's message captured, the guards before tools and at the end of a turn, and the MCP
  tools (a read, and a turn log written through them). What those sessions found was fixed in three rounds, each
  checked by a separate session; what is still open is under Known limits.
- **Changed since the first copy:** the hooks' fixes from those sessions (the MCP sign-in on Windows, the guards'
  reading of commands, questions while the store is down, failing closed on an unexpected error, and messages that
  aren't the owner's: the app's queued notices, and the brief another session starts a session with); two store
  changes (the audit's `unsourced_request` finding, and the send time kept for an instruction an agent relays); and
  their tests. Two changes you'll notice in use: the check on new markdown files now applies outside the repository
  too (everywhere except scratch and Claude's own folders), and a turn that changed files in the repository asks
  for a line on what changed and why in the commit message or pull request.
- **Not tried yet:** a repository in daily use with the hooks, and any agent other than Claude Code through the door.
- **Day-to-day use:** not with the hooks yet. A two-week trial is planned; the store and the hook script already
  record what it will count (`trial_*` in the migrations, `ctx_hook.py trial`).

## Known limits

- **One owner.** The store and the hooks assume a single person whose words count. The MCP server's tool
  descriptions name that person, and so does the code: the tool `ask_josh`, the field `waiting_on_josh`, the
  owner `josh`, the page `josh.html`, and the audit's citation patterns ("Josh's request", "per Josh" and the like,
  in `20261130074905_ctx_unsourced_requests.sql`) with their finding text. Rename them for another owner.
- **No setup command.** Setting up a new store and its first project takes the manual steps under Setup, and a new
  project needs the owner's recorded yes before the store accepts it. Nobody but the author has done it.
- **Supabase for the hosted store.** The SQL also runs in PGlite, but the MCP server is a Supabase Edge Function and
  the daily audit uses Supabase Cron.
- **The guard before tools is a list of text patterns.** It catches a session's mistakes, not a session set on
  getting round it. The checks found writes it misses (commands not on its list, such as `perl -pi`, `node -e` or
  `curl -o`, and new markdown files made with `touch`, `cp` or `mv`), and read-only commands it still refuses (a
  write word and a generated file's name in one command, such as `grep -n 'tee' AGENTS.md`).
- **Claims of "done":** a reply that names files needs a read of one of them; a reply that names none is cleared by
  any read or command. Synonyms and some negations are missed.
- **The audit's citation check is English text patterns.** A record citing the owner in other words is missed, and
  so is a citation added later by an edit.
- **Windows first.** It was built on Windows. The hook script and the tests run on Linux too, but the defaults in
  `scripts/enrol.py` and `scripts/make_key.mjs` are Windows paths under `C:\ctx`, so pass every path explicitly.
- **Your project's address:** `scripts/enrol.py` writes the door's address into the enrolled repository's
  `.claude/ctx/config.json` and `.mcp.json`, which are committed. In a public repository that publishes your
  project ref; every call still needs a key.
- **Privacy:** the store keeps the owner's words verbatim, and so do its backups and exports. Keep them out of
  public repositories; the backup and export scripts refuse a folder git would commit and a repository not shown
  private.

## How it works

```
Claude Code  --hooks (ctx_hook.py)--> /hook ┐
other agents --MCP-------------------> /mcp ┴--> the door (Edge Function) --lane role--> the store (schema ctx)
                                                                                        + daily audit
```

**The store** (`supabase/migrations/`) is schema `ctx` in Postgres. It has one home per kind of record: projects,
the owner's captured words, rules, decisions, questions, answers, tasks, turns, claims, checks, notes, terms, ideas,
searches, sources and links. Every change is a new version of a row; nothing is overwritten or deleted. Every write
goes through a function and is checked by triggers:

| Check | What it refuses |
|---|---|
| V1 | A quote of the owner that isn't found word for word in what they said |
| V2 | A status (in force, decided, done) with no answer or words of the owner's to back it |
| V3 | A rule without its reason, when the reason is needed to keep it and no open "why" question is linked |
| V4 | A check by the same session that wrote what it checks |
| V5 | A record without its ID in the project's sequence (old IDs are kept as aliases) |
| V6 | A clock time written in a record that is later than now |
| V7 | Keys, tokens, other people's email addresses and phone numbers, and listed private terms |
| V8 | A write outside the agent's lane (which kinds, which projects) |
| V9 | Overwriting or deleting anything |

A daily audit (`audit_run`) looks for drift: tasks idle for a week, rules past their review date, "done" with no
passing check, notes that hold rules or decisions, the owner's decisions that nothing recorded, rules that never
reached a session, the day's refused writes, and the day's records that cite the owner ("at his request", "he
asked") with no pointer to his stored words. The next session in that project is shown what it found.

An agent the owner instructs directly, such as a chat agent, stores his message whole as an `instruction_to_agent`
record, with the time he sent it (not later than now, and within the last 30 days).

**The door** (`supabase/functions/ctx/`) is one Edge Function with two routes over the same functions: `/mcp`, an
MCP server for any agent, and `/hook`, a JSON route for the hook script only. It checks the caller's key against the
SHA-256 hashes in `keys.ts`, then switches to that key's lane role for the call. Keys never enter the database.

**The hooks** (`hooks/ctx_hook.py`, one standard-library Python file) are copied into each enrolled repository. On
session start and after compaction they give the session its working set from the store. On each of the owner's
messages they capture it verbatim and add what the owner said earlier on the same subject. Before a tool runs they
guard sends, deletes, force pushes and edits to generated files, and before a subagent starts they check its brief.
Text that only looks like the owner's (the app's queued notices, another session's message, the brief a session was
started with) is not stored as his, and text they aren't sure of is never stored as his. When the store can't be
reached, they keep a local spool and replay it later. An unexpected error before a tool runs refuses the call
instead of letting it through; the owner's message is kept in the spool. The same file generates each repository's
`AGENTS.md` and an HTML page of the record for the owner.

## Setup

Needs a Supabase project, the Supabase CLI, Node 24 and Python 3.10 or later.

1. Apply the store and deploy the door:

   ```bash
   supabase link --project-ref <your project ref>
   supabase db push
   supabase functions deploy ctx
   ```

2. Make a key for each agent. The key is written to a file and never printed; the script prints the line to add to
   `supabase/functions/ctx/keys.ts`. Add it, then deploy the door again. This copy ships with no keys, so the door
   refuses every call until you add one.

   ```bash
   node scripts/make_key.mjs laptop ctx_claude_code /path/to/secrets
   ```

3. Enrol a repository, passing every path (the defaults are Windows paths under `C:\ctx`; `--door` can come from
   the `CTX_URL` environment variable instead):

   ```bash
   python -X utf8 scripts/enrol.py /path/to/repo --project CODE \
     --door https://<your project ref>.supabase.co/functions/v1/ctx \
     --key-file /path/to/secrets/laptop.key --key-dir /path/to/secrets \
     --markers-file /path/to/secrets/paid-work-markers.txt --spool-dir /path/to/spool --page /path/to/page.html
   ```

   This writes the hooks into `.claude/settings.json`, the door into `.mcp.json` and the hook script into
   `.claude/ctx/`, and puts the line `@AGENTS.md` first in the repository's `CLAUDE.md` (`--keep-claude-md` leaves
   that file as it is; `--drop-mcp NAME` removes another server from `.mcp.json`). `.mcp.json`'s key helper is
   written so that it runs both in `sh` and in Windows' `cmd.exe`, where Claude Code runs it on Windows. It refuses a
   repository that already has hooks. The project code must already exist in the store.

Before `supabase db push` on a store that already exists, run `supabase migration list` and
`supabase db push --dry-run`: the migration files carry the versions the live store applied, and only newer files
should be listed.

## What's here

| Path | What it is |
|---|---|
| `supabase/migrations/` | The store: schema, write checks, lane roles, reads, the audit and its schedule, and later changes (quote checks, import batches, undoing an import, the audit's citation check, relayed send times) |
| `supabase/functions/ctx/` | The door: `door.ts` (both routes), `keys.ts` (key hashes), `index.ts` (entry point) |
| `hooks/ctx_hook.py` | The Claude Code hooks, the `AGENTS.md` and page generator, the spool replay and the trial counts |
| `scripts/enrol.py`, `scripts/make_key.mjs` | Enrol a repository; make a key |
| `scripts/call_door.mjs` | Check a live door from the command line: a wrong key, both routes, refusals by rule. It reads the door's address from `CTX_URL` and the key file's path from `CTX_KEY` (default `C:\ctx\secrets\laptop.key`) |
| `scripts/ctx_backup.mjs`, `scripts/lib/store_io.mjs` | Back up every table of the store to one JSON file, check that it restores row for row, and export a project's record to a private repository or a folder outside git |
| `scripts/step5_dry_run.mjs`, `scripts/step5_import.mjs`, `scripts/ctx_undo_import.mjs` | Import records from older stores: a dry run in PGlite, the real run in one transaction, and withdrawing a whole import without deleting anything. Each script's opening comment says how to run it |
| `scripts/keep_awake.mjs`, `docs/keep-awake.md` | Keeps a Free plan Supabase project from pausing (off by default) |
| `.github/workflows/` | A hand-run backup of the store (it needs the repository variable `CTX_PROJECT_REF` and the secret `CTX_DB_PASSWORD`, and is skipped in a public repository, since its artifact is a full dump), and the keep-awake schedule (off unless the variable `CTX_KEEP_AWAKE` is `on`) |
| `export-targets.json` | Where each project's export may be written (example entries: replace them) |
| `test/` | The tests (Node's test runner and PGlite) |

## Tests

```bash
npm install
npm test
```

The tests import the door's TypeScript directly, which needs a Node that strips types (Node 24). Each group makes a
fresh store in PGlite.

## Notes for whoever extends it

- Every new function in schema `ctx` needs `revoke all ... from public` and an explicit grant, as at the end of the
  first migration.
- The database's main user (`postgres`) has no lane limits. The checks are triggers, so they apply to it too, but it
  could turn them off. Anything that connects as that user with write access (an MCP server for the database outside
  read-only mode, the SQL editor) is a way around the lanes.
- The owner's words count only when the hook route captures them. That route is open to Claude Code's keys only.
  Session ids are what the caller says; a session id in the `x-ctx-session` header wins over one in a tool's
  arguments, so the hook script can pin it.
- A new migration takes a version later than the newest one applied.
- The comments cite the author's design notes ("plan B" and its section numbers), requirement numbers (`RQ-...`)
  and reports (`R-00..`), and his build work: "the fix pass" with its rounds and items, "the preparation pass", "a
  review of the move", and "the owner's choice" or "his answer" with a date. Those notes are private and not part
  of this copy. The check codes are explained here
  (V1 to V9) and at the top of `hooks/ctx_hook.py` (D1 to D5, B1 to B7, and C2, the lint on briefs).
- `TS` (a test shop) is a made-up example project. The first migration seeds the second chat agent's lane for it;
  set your own projects and lanes.

## Licence

Apache License 2.0: see `LICENSE` and `NOTICE`.
