// Keep-awake for the store while it is on Supabase's Free plan.
//
// Supabase pauses a Free plan project that gets too little user database activity over 7 days. Its docs count
// "API calls to your project" as activity; they say nothing about a pg_cron job inside the database (the daily
// audit), so this doesn't lean on that. A paid plan is never paused, and this script is then not needed.
//
// What it does: one read through the project's API, a GraphQL `{ __typename }` query. The API runs it in
// Postgres as the `anon` role (pg_graphql's resolve function), so it is a real database query, but it reads no
// table, writes nothing and touches nothing in schema `ctx`. It doesn't go through the door, so the store's own
// logs don't grow.
//
// Settings (environment, from repository secrets in the workflow; never committed):
//   CTX_SUPABASE_URL                the project's API address, https://<ref>.supabase.co
//   CTX_SUPABASE_PUBLISHABLE_KEY    the publishable key (sb_publishable_...) or the legacy anon key.
//                                   A secret or service_role key is refused: this read needs no more than anon.
//   CTX_KEEP_AWAKE_DRY_RUN          "1" or "true": print what would be called and make no request.
//
// Exit codes: 0 the store answered (or a dry run), 1 the call failed, 2 a setting is missing or wrong.

import { pathToFileURL } from 'node:url';

export const QUERY = '{ __typename }';
export const PLACEHOLDER = 'pg_graphql extension is not enabled.';

export class SettingError extends Error {}

// A key this read must never carry: a secret key, or a JWT whose role is service_role.
export function keyProblem(key) {
  if (!key) return 'CTX_SUPABASE_PUBLISHABLE_KEY is not set';
  if (/^sb_secret_/.test(key)) return 'that is a secret key; use the publishable key (sb_publishable_...) or the anon key';
  const parts = key.split('.');
  if (parts.length === 3) {
    try {
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (claims.role && claims.role !== 'anon') return `that key's role is ${claims.role}; use the anon key`;
    } catch {
      // Not a JWT after all; the API will say if it isn't a key it knows.
    }
  }
  return null;
}

export function endpoint(rawUrl) {
  if (!rawUrl) throw new SettingError('CTX_SUPABASE_URL is not set');
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new SettingError('CTX_SUPABASE_URL is not a web address');
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) {
    throw new SettingError('CTX_SUPABASE_URL must start with https://');
  }
  if (!local && !u.hostname.endsWith('.supabase.co')) {
    throw new SettingError('CTX_SUPABASE_URL must be the project API address (https://<ref>.supabase.co)');
  }
  return `${u.origin}/graphql/v1`;
}

// One ping. Returns { ok, status, detail }. Never includes the key in what it returns.
export async function ping({ url, key, dryRun = false, fetchFn = globalThis.fetch, timeoutMs = 20000 }) {
  const target = endpoint(url);
  const problem = keyProblem(key);
  if (problem) throw new SettingError(problem);
  if (dryRun) return { ok: true, status: null, detail: `dry run: would POST ${QUERY} to ${target}` };

  const res = await fetchFn(target, {
    method: 'POST',
    headers: { apikey: key, 'content-type': 'application/json' },
    body: JSON.stringify({ query: QUERY }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Left null; reported below.
  }
  if (!res.ok) return { ok: false, status: res.status, detail: `HTTP ${res.status}: ${text.slice(0, 200).replaceAll(key, '***')}` };
  if (body?.data?.__typename === 'Query') return { ok: true, status: res.status, detail: 'the store answered' };
  // With pg_graphql off, Supabase keeps a placeholder function (graphql_public.graphql) that answers with this
  // error. It still runs in Postgres as anon, so it is the same kind of database query and counts the same.
  if (body?.errors?.[0]?.message === PLACEHOLDER) {
    return { ok: true, status: res.status, detail: 'the store answered (pg_graphql placeholder)' };
  }
  return { ok: false, status: res.status, detail: `unexpected answer: ${text.slice(0, 200).replaceAll(key, '***')}` };
}

const truthy = (v) => v === '1' || String(v).toLowerCase() === 'true';

export async function main(env = process.env, log = console.log) {
  const when = new Date().toISOString();
  try {
    const r = await ping({
      url: env.CTX_SUPABASE_URL,
      key: env.CTX_SUPABASE_PUBLISHABLE_KEY,
      dryRun: truthy(env.CTX_KEEP_AWAKE_DRY_RUN),
    });
    log(`${when} keep-awake: ${r.detail}`);
    return r.ok ? 0 : 1;
  } catch (e) {
    if (e instanceof SettingError) {
      log(`${when} keep-awake: setting problem: ${e.message}`);
      return 2;
    }
    log(`${when} keep-awake: call failed: ${e.name}: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
