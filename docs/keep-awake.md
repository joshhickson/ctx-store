# Keep-awake for the store (Free plan only)

## Why

Supabase pauses a Free plan project that gets too little user database activity over 7 days. It emails the
owner about a week before, and again once it has paused. A paused project keeps its data and can be resumed from
the dashboard for 90 days. Its docs count dashboard visits and "API calls to your project" as activity, and say a
few requests a day is usually enough, without a guarantee
(https://supabase.com/docs/guides/platform/free-project-pausing, and the FAQ at
https://supabase.com/kb/faqs/platform/free-project-pausing, updated 2026-10-27).

They say nothing about a pg_cron job inside the database, so the daily audit (`ctx-daily-audit`) isn't counted on
here. It runs as the database's main user, not as a request through the API, which is what the docs name.

**A paid plan makes all of this unnecessary:** Supabase never pauses a project on a paid plan. If the
organization moves to one, leave this off, or switch it off (below).

## What it does

`scripts/keep_awake.mjs` makes one GraphQL `{ __typename }` request to the project's API with the publishable
(anon) key. The API runs it in Postgres as `anon`, so it is a database query, but it reads no table, writes
nothing, and doesn't touch schema `ctx` or go through the door (the store's logs don't grow). It refuses a secret
or service_role key. `.github/workflows/ctx-keep-awake.yml` runs it every 6 hours.

If pg_graphql is off for the project, Supabase answers with a
placeholder function, `graphql_public.graphql`, that returns "pg_graphql extension is not enabled." That function
still runs in Postgres as `anon`, so the script counts it as the store answering. Any other answer fails, and the
Actions run shows red.

## Switching it on

1. Scheduled workflows only run from the default branch, so the workflow must be on `main`.
2. In the repo on GitHub: Settings, Secrets and variables, Actions.
   - Secret `CTX_SUPABASE_URL`: the project's API address, `https://<ref>.supabase.co`.
   - Secret `CTX_SUPABASE_PUBLISHABLE_KEY`: the publishable key (`sb_publishable_...`) or the legacy anon key,
     from the dashboard's API keys page. Never the secret or service_role key.
3. Actions tab, "ctx keep-awake", "Run workflow" with "Dry run" ticked: checks both settings, makes no request.
4. Run it again with "Dry run" unticked: one real read. It should end with "the store answered".
5. Variables tab: add the repository variable `CTX_KEEP_AWAKE` with the value `on`. Scheduled runs start from
   then on.

## Switching it off

Delete the variable `CTX_KEEP_AWAKE`, or set it to anything but `on`. Scheduled runs then skip. Remove the two
secrets too if it won't be used again.

## Cost

About 4 runs a day of well under a minute each, roughly 120 GitHub Actions minutes a month (free for a public repo;
counted against the allowance in a private one). Each run is one small API request to Supabase.

## Tests

`node --test test/keep_awake.test.mjs` (also part of `npm test`). They run the script against a local stand-in
for the API; none touches Supabase.
