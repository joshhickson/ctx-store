// The generator never writes over an AGENTS.md it didn't write (Duet's review of 2026-11-25, section A item 5;
// a review of the move found a repo with a hand-written AGENTS.md of its own). The hand-written file here is a
// neutral stand-in.
// Node built-ins and Python only: a small fake door over HTTP stands in for the store; no npm packages.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CTX = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';

const VIEW = {
  at: '2026-11-26 00:00',
  projects: [{ id: 'AM', name: 'agents test project' }],
  rules: [{ line: 'RULE AM-R-0001 (his words): A neutral sample rule.', scope_projects: ['AM'] }],
  decisions: [], joins: [],
};

function fakeDoor() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { call } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    calls.push(call);
    const text = call === 'view_data' ? JSON.stringify(VIEW) : call === 'session_map' ? '{}' : 'A neutral working set.';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, text }));
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, calls })));
}

function run(repo, args, input = '') {
  return new Promise((ok, fail) => {
    const p = spawn(PY, ['-X', 'utf8', join(repo, '.claude', 'ctx', 'ctx_hook.py'), ...args], { cwd: repo, env: { ...process.env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => ok({ code, out, err }));
    p.stdin.end(input);
  });
}

const HAND = ['# AGENTS.md', '', 'Instructions for coding agents, written by hand.', '',
  ...Array.from({ length: 100 }, (_, i) => `- Neutral sample routing rule ${i + 1}.`)].join('\r\n') + '\r\n';

describe('AGENTS.md: the generator writes only its own', () => {
  let tmp, door, base, n = 0;
  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'ctx-agents-'));
    door = await fakeDoor();
    base = `http://127.0.0.1:${door.server.address().port}/functions/v1/ctx`;
  });
  after(() => { door?.server.close(); rmSync(tmp, { recursive: true, force: true }); });

  function repoWith(agents) {
    const repo = join(tmp, `repo-${++n}`);
    mkdirSync(repo);
    if (agents !== undefined) writeFileSync(join(repo, 'AGENTS.md'), agents);
    execFileSync('git', ['init', '-q', repo]);
    const out = execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), repo, '--project', 'AM', '--door', base,
      '--spool-dir', join(tmp, 'spool'), '--page', join(tmp, 'no-such-folder', 'josh.html'),
      '--markers-file', join(tmp, 'no-markers.txt')], { encoding: 'utf8' });
    return { repo, enrolOut: out };
  }

  it('with no AGENTS.md, it writes one with ctx\'s stamp', async () => {
    const { repo } = repoWith();
    const r = await run(repo, ['generate']);
    assert.equal(r.code, 0, r.err);
    assert.match(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), /^<!-- ctx: generated from ctx at .* body-sha256: [0-9a-f]{16} -->\n# AGENTS\.md: agents test project \(AM\)/);
  });

  it('a hand-written AGENTS.md is left byte for byte, nothing is asked of the door, and it says so', async () => {
    const { repo, enrolOut } = repoWith(HAND);
    assert.match(enrolOut, /AGENTS\.md wasn't written by ctx, so the hooks will leave it as it is/);
    const before = door.calls.length;
    const r = await run(repo, ['generate']);
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), HAND);
    assert.match(r.out, /AGENTS\.md here wasn't written by ctx .* left it exactly as it is and wrote nothing/);
    assert.equal(door.calls.length, before);
  });

  it('at session start too: the file is left, and the session is told why', async () => {
    const { repo } = repoWith(HAND);
    const r = await run(repo, ['SessionStart'], JSON.stringify({ session_id: 'am-1', cwd: repo, hook_event_name: 'SessionStart', source: 'startup' }));
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), HAND);
    const ctx = JSON.parse(r.out).hookSpecificOutput.additionalContext;
    assert.match(ctx, /A neutral working set\./);
    assert.match(ctx, /AGENTS\.md here wasn't written by ctx/);
    assert.doesNotMatch(ctx, /AGENTS\.md was regenerated/);
  });

  it('a file that merely mentions ctx\'s stamp further down is still not ctx\'s', async () => {
    const text = '# Our agents\n\nctx writes files that begin <!-- ctx: generated from ctx, but this one is ours.\n';
    const { repo } = repoWith(text);
    await run(repo, ['generate']);
    assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8'), text);
  });

  it('ctx\'s own file, out of date or with CRLF line ends from a Windows checkout, is still regenerated', async () => {
    const { repo } = repoWith();
    await run(repo, ['generate']);
    const fresh = readFileSync(join(repo, 'AGENTS.md'), 'utf8');
    writeFileSync(join(repo, 'AGENTS.md'), fresh.replace(/\n/g, '\r\n').replace('A neutral sample rule.', 'An older rule.'));
    const r = await run(repo, ['generate']);
    assert.match(r.out, /AGENTS\.md was regenerated from ctx/);
    assert.equal(readFileSync(join(repo, 'AGENTS.md'), 'utf8').split('\n').slice(1).join('\n'), fresh.split('\n').slice(1).join('\n'));
  });

  it('a folder named AGENTS.md is left alone', async () => {
    const { repo } = repoWith();
    mkdirSync(join(repo, 'AGENTS.md'));
    const r = await run(repo, ['generate']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /wasn't written by ctx/);
    assert.ok(existsSync(join(repo, 'AGENTS.md')));
  });
});
