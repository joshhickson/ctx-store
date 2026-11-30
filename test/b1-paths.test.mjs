// B1's markdown guard: where sessions may write new .md files (the preparation pass, item 3; a review of the move;
// the owner's choice, which keeps C:\work's shared files as they are). A new .md file is checked against the project's allowed list
// everywhere except scratch and Claude's own folders; an allowed entry with a * is a pattern. Updating an existing file
// is never refused by this guard; the no-write list holds everywhere. Node built-ins and Python only: no store, no
// network (the door's address refuses connections). The hook gets its own temp folder, so the test's other folders
// count as ordinary places.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CTX = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const DEAD_DOOR = 'http://127.0.0.1:9/functions/v1/ctx';

let fakeTemp;
function hook(repo, event, input) {
  return new Promise((ok, fail) => {
    const env = { ...process.env, TMP: fakeTemp, TEMP: fakeTemp, TMPDIR: fakeTemp };
    const p = spawn(PY, ['-X', 'utf8', join(repo, '.claude', 'ctx', 'ctx_hook.py'), event], { cwd: repo, env });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => ok({ code, out, err }));
    p.stdin.end(JSON.stringify(input));
  });
}
const denied = (r) => {
  const o = r.out.trim() ? JSON.parse(r.out.trim().split('\n').pop()) : {};
  return o.hookSpecificOutput?.permissionDecision === 'deny' ? o.hookSpecificOutput.permissionDecisionReason : null;
};

describe('B1: where sessions may write new markdown files', () => {
  let tmp, repo, shared, frozenDir;
  const pre = (tool, tool_input) => hook(repo, 'PreToolUse', { session_id: 'b1-paths', cwd: repo, hook_event_name: 'PreToolUse',
                                                                 tool_name: tool, tool_input });
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ctx-b1-paths-'));
    repo = join(tmp, 'repo');
    shared = join(tmp, 'work');          // stands in for C:\work, whose shared files stay as they are
    frozenDir = join(tmp, 'frozenDir');         // stands in for a no-write folder
    fakeTemp = join(tmp, 'temp');       // the hook's temp folder: scratch
    mkdirSync(shared);
    mkdirSync(fakeTemp);
    writeFileSync(join(shared, 'SHARED.md'), '# Shared file\n');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), repo, '--project', 'BP', '--door', DEAD_DOOR,
      '--spool-dir', join(tmp, 'spool'), '--page', join(tmp, 'josh.html'), '--markers-file', join(tmp, 'no-markers.txt'),
      '--allowed-md', 'docs', 'design/research*', 'business', '--deny-write', frozenDir]);
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('refuses a new state file at the repo root, outside the allowed folders, and through ..', async () => {
    assert.match(denied(await pre('Write', { file_path: join(repo, 'STATE.md'), content: 'x' })), /^B1: no new markdown file/);
    assert.match(denied(await pre('Write', { file_path: join(repo, 'design', 'sessions', 'log.md'), content: 'x' })),
      /^B1: no new markdown file/);
    assert.match(denied(await pre('Write', { file_path: join(repo, 'docs', '..', 'STATE2.md'), content: 'x' })),
      /^B1: no new markdown file/);
  });

  it('allows a folder, and a pattern that covers dated folders', async () => {
    assert.equal(denied(await pre('Write', { file_path: join(repo, 'docs', 'guide.md'), content: 'x' })), null);
    assert.equal(denied(await pre('Write', { file_path: join(repo, 'business', 'pricing.md'), content: 'x' })), null);
    assert.equal(denied(await pre('Write', { file_path: join(repo, 'design', 'research', 'a.md'), content: 'x' })), null);
    assert.equal(denied(await pre('Write', { file_path: join(repo, 'design', 'research-2026-01-05', 'b.md'),
      content: 'x' })), null);
    assert.equal(denied(await pre('Write', { file_path: join(repo, 'design', 'research', 'sub', 'c.md'), content: 'x' })), null);
  });

  it('never refuses an update to a shared file outside the repo, but refuses a new state file there', async () => {
    assert.equal(denied(await pre('Edit', { file_path: join(shared, 'SHARED.md'), old_string: 'Shared', new_string: 'The shared' })), null);
    assert.match(denied(await pre('Write', { file_path: join(shared, 'NEW-STATE.md'), content: 'x' })), /^B1: no new markdown file/);
  });

  it('leaves new notes in scratch and in Claude\'s own folders alone', async () => {
    assert.equal(denied(await pre('Write', { file_path: join(fakeTemp, 'scratch-note.md'), content: 'x' })), null);
    assert.equal(denied(await pre('Write', { file_path: join(homedir(), '.claude', 'plans', 'ctx-test-plan.md'), content: 'x' })), null);
  });

  it('still refuses the no-write list everywhere', async () => {
    assert.match(denied(await pre('Write', { file_path: join(frozenDir, 'n.md'), content: 'x' })), /^B1: .*retired, frozen or shared memory/);
  });
});
