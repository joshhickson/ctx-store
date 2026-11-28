# ctx

ctx gives your AI agents one shared memory of what you told them: your rules, your decisions and your own words,
quoted exactly. Every agent reads from it at the start of its work, and the database refuses a write that misquotes
you or claims your approval without it. In Claude Code, hooks also stop a session before it does something you
haven't approved.

**This repository, `ctx-store`, is a public copy** of the author's private ctx repository, as it stood on
2026-11-26 plus one Windows fix, with no history. Its live project's address, private project names, folder paths
and door keys are taken out: the scripts read the address from a setting, the examples use a made-up project (`TS`,
a test shop), and `keys.ts` has no keys.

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

- **Tests:** 219 tests in `test/` (one runs only on Linux or macOS), run in PGlite (Postgres in WebAssembly). None of them touches a hosted database.
- **Running live:** on one Supabase project, for one owner, since 25 November 2026: the store, the MCP server and the
  daily audit.
- **Not tried yet:** a real Claude Code session with the hooks (only the tests have run them, the way Claude Code
  runs them), a successful write through MCP from a real agent, and any agent other than Claude Code.
- **Day-to-day use:** none yet. A two-week trial is planned; the store and the hook script already record what it
  will count (`trial_*` in the migrations, `ctx_hook.py trial`).

## Known limits

- **One owner.** The store and the hooks assume a single person whose words count. The MCP server's tool
  descriptions name that person, and so does the code: the tool `ask_josh`, the field `waiting_on_josh`, the
  owner `josh` and the page `josh.html`. Rename them for another owner.
- **No setup command.** Setting up a new store and its first project takes the manual steps under Setup, and a new
  project needs the owner's recorded yes before the store accepts it. Nobody but the author has done it.
- **Supabase for the hosted store.** The SQL also runs in PGlite, but the MCP server is a Supabase Edge Function and
  the daily audit uses Supabase Cron.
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
reached a session, and the day's refused writes. The next session in that project is shown what it found.

**The door** (`supabase/functions/ctx/`) is one Edge Function with two routes over the same functions: `/mcp`, an
MCP server for any agent, and `/hook`, a JSON route for the hook script only. It checks the caller's key against the
SHA-256 hashes in `keys.ts`, then switches to that key's lane role for the call. Keys never enter the database.

**The hooks** (`hooks/ctx_hook.py`, one standard-library Python file) are copied into each enrolled repository. On
session start and after compaction they give the session its working set from the store. On each of the owner's
messages they capture it verbatim and add what the owner said earlier on the same subject. Before a tool runs they
guard sends, deletes, force pushes and edits to generated files, and before a subagent starts they check its brief.
When the store can't be reached, they keep a local spool and replay it later. The same file generates each
repository's `AGENTS.md` and an HTML page of the record for the owner.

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
   `.claude/ctx/`. It refuses a repository that already has hooks. The project code must already exist in the store.

Before `supabase db push` on a store that already exists, run `supabase migration list` and
`supabase db push --dry-run`: the migration files carry the versions the live store applied, and only newer files
should be listed.

## What's here

| Path | What it is |
|---|---|
| `supabase/migrations/` | The store: schema, write checks, lane roles, reads, the audit and its schedule, and later changes (quote checks, import batches, undoing an import) |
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
  and reports (`R-00..`). Those notes are private and not part of this copy. The check codes are explained here
  (V1 to V9) and at the top of `hooks/ctx_hook.py` (D1 to D5, B1 to B7, and C2, the lint on briefs).
- `TS` (a test shop) is a made-up example project. The first migration seeds the second chat agent's lane for it;
  set your own projects and lanes.

## Licence

Apache License 2.0: see `LICENSE` and `NOTICE`.
