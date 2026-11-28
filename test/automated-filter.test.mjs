// D4 stores only his words (two reviews of 2026-11-25). UserPromptSubmit
// also fires for other sessions' messages, so the hook must recognise them by their opening and store nothing.
// The shapes, and where each was seen, are listed above AUTOMATED in hooks/ctx_hook.py. The texts here are neutral
// samples in those shapes, not anyone's real messages.
// Node built-ins and Python only: no store, no network (the door's address refuses connections), no npm packages.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CTX = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const DEAD_DOOR = 'http://127.0.0.1:9/functions/v1/ctx';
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
    const p = spawn(PY, ['-X', 'utf8', join(repo, '.claude', 'ctx', 'ctx_hook.py'), event], { cwd: repo, env: { ...process.env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => ok({ code, out, err }));
    p.stdin.end(JSON.stringify(input));
  });
}

const NOT_HIS = {
  'another Claude Code session (as a receiving session\'s transcript shows it)': 'Another Claude session sent a message: the build finished, and main is safe to rebase.',
  'the same, with the tag on the next line': 'Another Claude session sent a message:\n<cross-session-message from="build">The build finished.</cross-session-message>',
  'Claude Duet\'s relay lead line': 'A message from this project’s coordinator session — a Claude session working for the members of this project.\n\n<coordinator-relay>\n<note>Start the fix.</note>\n</coordinator-relay>',
  'the same, with a straight apostrophe': "A message from this project's coordinator session: start the fix.",
  'a bare coordinator-relay block': '<coordinator-relay>\n<note>Start the fix.</note>\n</coordinator-relay>',
  'a cross-session tag after a byte-order mark and blank lines': '﻿\n\n<cross-session-message from="build">Done.</cross-session-message>',
};
const HIS = {
  'a plain message': 'A neutral sample of his own message.',
  'his message that mentions another session': 'What did another Claude session send you earlier?',
  'his message that quotes a relayed message later on': 'Read this and say whether it is right.\nAnother Claude session sent a message: the build finished.',
};

describe('D4 stores his words, not other sessions\' messages', () => {
  let tmp, repo, spool;
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ctx-filter-'));
    repo = join(tmp, 'repo');
    spool = join(tmp, 'spool');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), repo, '--project', 'AF', '--door', DEAD_DOOR,
      '--spool-dir', spool, '--page', join(tmp, 'josh.html'), '--markers-file', join(tmp, 'no-markers.txt')]);
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  const events = (sid) => {
    const p = join(repo, '.claude', 'ctx', 'state', sid, 'events.jsonl');
    return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  const spooled = () => (existsSync(join(spool, 'spool.jsonl')) ? readFileSync(join(spool, 'spool.jsonl'), 'utf8') : '');

  for (const [i, [name, prompt]] of Object.entries(NOT_HIS).entries()) {
    it(`not stored: ${name}`, async () => {
      const sid = `not-his-${i}`;
      const r = await hook(repo, 'UserPromptSubmit', { session_id: sid, cwd: repo, hook_event_name: 'UserPromptSubmit', prompt });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out.trim(), '', 'no "His message arrived" context for a message that isn\'t his');
      const ev = events(sid);
      assert.ok(ev.some((e) => e.kind === 'not_his'), 'recorded locally as not his, by opener');
      assert.ok(!JSON.stringify(ev.filter((e) => e.kind === 'not_his')).includes('build'), 'the opener only, never the text');
    });
  }

  for (const [i, [name, prompt]] of Object.entries(HIS).entries()) {
    it(`stored as his: ${name}`, async () => {
      const sid = `his-${i}`;
      const r = await hook(repo, 'UserPromptSubmit', { session_id: sid, cwd: repo, hook_event_name: 'UserPromptSubmit', prompt });
      assert.match(r.out, /His message arrived/);
      await until(() => spooled().includes(JSON.stringify(prompt).slice(1, 30)));
    });
  }

  it('nothing that isn\'t his reached the spool', async () => {
    await sleep(500);   // let any stray background capture finish
    const texts = spooled().trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).args.text);
    assert.equal(texts.length, Object.keys(HIS).length);
    for (const prompt of Object.values(NOT_HIS)) assert.ok(!texts.includes(prompt), prompt.slice(0, 40));
  });
});
