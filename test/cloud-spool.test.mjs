// The spool in a cloud session (Duet's review of 2026-11-25, section A item 3). config.json is committed with the
// laptop's paths, so on Linux the hook reads spool_dir "C:\ctx\spool". Before the fix, Linux took that for a relative
// name and the hook made a folder by that literal name in the working tree, outside every .gitignore.
// Node built-ins and Python only: no store, no network (the door's address refuses connections), no npm packages.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CTX = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const DEAD_DOOR = 'http://127.0.0.1:9/functions/v1/ctx';   // nothing listens: every call fails at once
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(150);
  }
}

function hook(repo, event, input) {
  return new Promise((ok, fail) => {
    // cwd is the repo, as in a Claude Code session, so a relative spool path would land in the working tree.
    const p = spawn(PY, ['-X', 'utf8', join(repo, '.claude', 'ctx', 'ctx_hook.py'), event], { cwd: repo, env: { ...process.env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => ok({ code, out, err }));
    p.stdin.end(JSON.stringify(input));
  });
}

function enrol(repo, extra = []) {
  execFileSync('git', ['init', '-q', repo]);
  execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), repo, '--project', 'SP', '--door', DEAD_DOOR,
    '--page', join(repo, '..', 'page', 'josh.html'), ...extra]);
}

const untracked = (repo) => execFileSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
const spooled = (dir) => existsSync(join(dir, 'spool.jsonl')) && readFileSync(join(dir, 'spool.jsonl'), 'utf8');

describe('The spool where the configured path is unusable here', () => {
  let tmp;
  before(() => { tmp = mkdtempSync(join(tmpdir(), 'ctx-spool-')); });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('on Linux or macOS, a Windows spool path (enrol.py\'s default) falls back to .claude/ctx/spool, never a folder named C:\\ctx\\spool',
    { skip: process.platform === 'win32' && 'on Windows C:\\ctx\\spool is a real path' }, async () => {
      const repo = join(tmp, 'linux');
      enrol(repo);   // enrol.py's defaults: spool_dir C:\ctx\spool, key and markers on C:
      assert.equal(JSON.parse(readFileSync(join(repo, '.claude', 'ctx', 'config.json'), 'utf8')).spool_dir, 'C:\\ctx\\spool');
      const r = await hook(repo, 'UserPromptSubmit', { session_id: 's1', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'A neutral sample message.' });
      assert.equal(r.code, 0, r.err);
      const fallback = join(repo, '.claude', 'ctx', 'spool');
      await until(() => spooled(fallback));
      assert.match(spooled(fallback), /A neutral sample message\./);
      assert.deepEqual(readdirSync(repo).filter((n) => n.includes('\\') || n.includes(':')), []);   // no C:\ctx\spool folder
      assert.doesNotMatch(untracked(repo), /spool/);
    });

  it('a relative spool path, or one whose parent folder doesn\'t exist, falls back too', async () => {
    for (const [name, spool] of [['relative', 'spool'], ['no-parent', join(tmp, 'missing', 'deeper', 'spool')]]) {
      const repo = join(tmp, name);
      enrol(repo, ['--spool-dir', spool]);
      await hook(repo, 'UserPromptSubmit', { session_id: 's1', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'Another neutral sample.' });
      await until(() => spooled(join(repo, '.claude', 'ctx', 'spool')));
      assert.equal(existsSync(join(repo, 'spool')), false, name);
      assert.equal(existsSync(join(tmp, 'missing')), false, name);
      assert.doesNotMatch(untracked(repo), /spool/, name);
    }
  });

  it('the spool is ignored by git on its own, even if the enrolment\'s .claude/ctx/.gitignore is gone', async () => {
    const repo = join(tmp, 'no-ignore');
    enrol(repo, ['--spool-dir', 'spool']);
    rmSync(join(repo, '.claude', 'ctx', '.gitignore'));
    await hook(repo, 'UserPromptSubmit', { session_id: 's1', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'A third neutral sample.' });
    await until(() => spooled(join(repo, '.claude', 'ctx', 'spool')));
    assert.doesNotMatch(untracked(repo), /spool/);
  });

  it('a usable absolute spool path is still used as configured', async () => {
    const repo = join(tmp, 'usable');
    const spool = join(tmp, 'usable-spool');
    mkdirSync(repo);
    enrol(repo, ['--spool-dir', spool]);
    await hook(repo, 'UserPromptSubmit', { session_id: 's1', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'A fourth neutral sample.' });
    await until(() => spooled(spool));
    assert.equal(existsSync(join(repo, '.claude', 'ctx', 'spool', 'spool.jsonl')), false);
  });
});
