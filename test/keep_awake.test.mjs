// The keep-awake script (scripts/keep_awake.mjs), against a local stand-in for the project's API. No test
// touches Supabase.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ping, main, keyProblem, endpoint, SettingError, QUERY } from '../scripts/keep_awake.mjs';

const KEY = 'sb_publishable_test-key-0001';
const SCRIPT = fileURLToPath(new URL('../scripts/keep_awake.mjs', import.meta.url));
const jwt = (claims) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');

// A stand-in for /graphql/v1 that records each request. `reply` decides the answer.
let seen = [];
let reply = () => ({ status: 200, body: { data: { __typename: 'Query' } } });
let server;
let base;

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
      const r = reply(req);
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function fresh(r) {
  seen = [];
  reply = r ?? (() => ({ status: 200, body: { data: { __typename: 'Query' } } }));
}

describe('keep-awake ping', () => {
  it('makes one GraphQL read with the key in the apikey header only', async () => {
    fresh();
    const r = await ping({ url: base, key: KEY });
    assert.equal(r.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, '/graphql/v1');
    assert.equal(seen[0].headers.apikey, KEY);
    assert.equal(seen[0].headers.authorization, undefined);
    assert.deepEqual(JSON.parse(seen[0].body), { query: QUERY });
  });

  it('reads nothing but __typename (no table, no mutation)', () => {
    assert.equal(QUERY, '{ __typename }');
    assert.doesNotMatch(QUERY, /mutation|ctx/i);
  });

  it('a dry run makes no request', async () => {
    fresh();
    const r = await ping({ url: base, key: KEY, dryRun: true });
    assert.equal(r.ok, true);
    assert.match(r.detail, /^dry run: would POST/);
    assert.equal(seen.length, 0);
  });

  it('an HTTP error fails, without the key in what it reports', async () => {
    fresh(() => ({ status: 401, body: `bad key ${KEY}` }));
    const r = await ping({ url: base, key: KEY });
    assert.equal(r.ok, false);
    assert.equal(r.status, 401);
    assert.doesNotMatch(r.detail, new RegExp(KEY));
  });

  it('a 200 that is not the expected answer fails (pg_graphql off, or another service)', async () => {
    fresh(() => ({ status: 200, body: { errors: [{ message: 'nope' }] } }));
    assert.equal((await ping({ url: base, key: KEY })).ok, false);
    fresh(() => ({ status: 200, body: '<html>paused</html>' }));
    assert.equal((await ping({ url: base, key: KEY })).ok, false);
  });

  it('counts the pg_graphql placeholder answer (pg_graphql off) as the store answering', async () => {
    fresh(() => ({ status: 200, body: { errors: [{ message: 'pg_graphql extension is not enabled.' }] } }));
    const r = await ping({ url: base, key: KEY });
    assert.equal(r.ok, true);
    assert.match(r.detail, /placeholder/);
  });

  it('refuses a secret or service_role key before any request', async () => {
    fresh();
    await assert.rejects(ping({ url: base, key: 'sb_secret_abc' }), SettingError);
    await assert.rejects(ping({ url: base, key: jwt({ role: 'service_role' }) }), SettingError);
    assert.equal(seen.length, 0);
    assert.equal(keyProblem(jwt({ role: 'anon' })), null);
    assert.equal(keyProblem(KEY), null);
    assert.match(keyProblem(''), /not set/);
  });

  it('takes only an https Supabase API address (http only for a local stand-in)', () => {
    assert.equal(endpoint('https://abcdefgh.supabase.co'), 'https://abcdefgh.supabase.co/graphql/v1');
    assert.equal(endpoint('https://abcdefgh.supabase.co/'), 'https://abcdefgh.supabase.co/graphql/v1');
    assert.throws(() => endpoint('http://abcdefgh.supabase.co'), SettingError);
    assert.throws(() => endpoint('https://example.com'), SettingError);
    assert.throws(() => endpoint('not a url'), SettingError);
    assert.throws(() => endpoint(undefined), SettingError);
  });
});

describe('keep-awake main', () => {
  const quiet = () => { const lines = []; return { lines, log: (l) => lines.push(l) }; };

  it('exits 0 when the store answers, 1 when it does not, 2 on a missing setting', async () => {
    fresh();
    let q = quiet();
    assert.equal(await main({ CTX_SUPABASE_URL: base, CTX_SUPABASE_PUBLISHABLE_KEY: KEY }, q.log), 0);
    fresh(() => ({ status: 503, body: 'down' }));
    q = quiet();
    assert.equal(await main({ CTX_SUPABASE_URL: base, CTX_SUPABASE_PUBLISHABLE_KEY: KEY }, q.log), 1);
    q = quiet();
    assert.equal(await main({ CTX_SUPABASE_PUBLISHABLE_KEY: KEY }, q.log), 2);
    assert.match(q.lines[0], /CTX_SUPABASE_URL is not set/);
    q = quiet();
    assert.equal(await main({ CTX_SUPABASE_URL: base }, q.log), 2);
  });

  it('exits 1 when nothing answers at all', async () => {
    const q = quiet();
    assert.equal(await main({ CTX_SUPABASE_URL: 'http://127.0.0.1:1', CTX_SUPABASE_PUBLISHABLE_KEY: KEY }, q.log), 1);
    assert.match(q.lines[0], /call failed/);
  });

  it('runs from the command line in dry-run mode with no request and no key in the output', () => {
    fresh();
    const out = spawnSync(process.execPath, [SCRIPT], {
      env: { PATH: process.env.PATH, CTX_SUPABASE_URL: base, CTX_SUPABASE_PUBLISHABLE_KEY: KEY, CTX_KEEP_AWAKE_DRY_RUN: 'true' },
      encoding: 'utf8',
    });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /dry run/);
    assert.doesNotMatch(out.stdout + out.stderr, new RegExp(KEY));
    assert.equal(seen.length, 0);
  });

  it('runs from the command line for real against the stand-in', async () => {
    fresh();
    const child = spawn(process.execPath, [SCRIPT], {
      env: { PATH: process.env.PATH, CTX_SUPABASE_URL: base, CTX_SUPABASE_PUBLISHABLE_KEY: KEY },
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const code = await new Promise((ok) => child.on('close', ok));
    assert.equal(code, 0, out);
    assert.match(out, /the store answered/);
    assert.doesNotMatch(out, new RegExp(KEY));
    assert.equal(seen.length, 1);
  });
});
