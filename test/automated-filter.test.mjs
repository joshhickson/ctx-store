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
  'a desktop-app scheduled task firing': '<scheduled-task name="daily-check" file="C:\\Users\\someone\\.claude\\scheduled-tasks\\daily-check\\SKILL.md">\nThis is an automated run of a scheduled task. The user is not present to answer questions.\n\nCheck the build.\n</scheduled-task>',
  'text marked as written by others': '<artifact-content-authored-by-others/>\nThe summarized conversation said the build finished.',
  // The desktop app's first message in a session another session started is the starter's brief
  'a brief from the session that started this one': 'Background (from the session that started this one):\nThe store is a checked Postgres store.\n\nTest one thing and report.',
  'the same brief, after a queued notice': '<system-reminder>\nA note about another session.\n</system-reminder>\nBackground (from the session that started this one):\nCheck the build.',
};
// A message with a paste is his whole message, stored as it came, paste included (plan B 1.6; his answer): the
// desktop app's real form, whose closing tag carries the id too.
const HIS = {
  'a plain message': 'A neutral sample of his own message.',
  'his message that mentions another session': 'What did another Claude session send you earlier?',
  'his message that quotes a relayed message later on': 'Read this and say whether it is right.\nAnother Claude session sent a message: the build finished.',
  'his message that quotes a session brief later on': 'Why does a session start with this line?\nBackground (from the session that started this one): the build.',
  'his message that mentions a scheduled task': 'Did the <scheduled-task> run this morning?',
  'a paste and nothing else': '<pasted_content id="a1b2">\nA neutral sample he pasted.\n</pasted_content id="a1b2">',
  'his words around a paste': 'A neutral sample before a paste.\n<pasted_content id="c3d4">\nThe pasted sample.\n</pasted_content id="c3d4">\nAnd after it.',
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

  it('nothing that isn\'t his reached the spool, and his messages are stored whole', async () => {
    await sleep(500);   // let any stray background capture finish
    const texts = spooled().trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).args.text);
    assert.equal(texts.length, Object.keys(HIS).length);
    for (const prompt of Object.values(NOT_HIS)) assert.ok(!texts.includes(prompt), prompt.slice(0, 40));
    for (const prompt of Object.values(HIS)) assert.ok(texts.includes(prompt), `stored whole: ${prompt.slice(0, 40)}`);
  });
});

// The fix pass of 2026-11-28, item 7: the desktop app can put its queued notices, whole
// <system-reminder> blocks about other sessions, ahead of his own message or button pick. The hook takes them off the
// front and judges what is left: only that remainder is his, and is stored; nothing left, or another opener, is not his.
describe('D4 and the app\'s queued notices ahead of his message', () => {
  let tmp, repo, spool;
  const REMINDER = '<system-reminder>\nA neutral sample notice about another session: it finished its task.\n</system-reminder>';
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ctx-reminders-'));
    repo = join(tmp, 'repo');
    spool = join(tmp, 'spool');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), repo, '--project', 'AR', '--door', DEAD_DOOR,
      '--spool-dir', spool, '--page', join(tmp, 'josh.html'), '--markers-file', join(tmp, 'no-markers.txt')]);
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));
  const events = (sid) => {
    const p = join(repo, '.claude', 'ctx', 'state', sid, 'events.jsonl');
    return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  const spooledLines = () => (existsSync(join(spool, 'spool.jsonl'))
    ? readFileSync(join(spool, 'spool.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const send = (sid, prompt) => hook(repo, 'UserPromptSubmit', { session_id: sid, cwd: repo, hook_event_name: 'UserPromptSubmit', prompt });
  const notHis = async (sid, prompt) => {
    const r = await send(sid, prompt);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), '', 'no "His message arrived" context');
    assert.ok(events(sid).some((e) => e.kind === 'not_his'), 'recorded as not his');
  };

  it('a reminder and then plain text: his, and only the text after the reminder is stored', async () => {
    const r = await send('rem-plain', `${REMINDER}\nA neutral sample of his message after a notice.`);
    assert.match(r.out, /His message arrived/);
    const line = await until(() => spooledLines().find((l) => (l.args.text || '').includes('after a notice')));
    assert.equal(line.args.text, 'A neutral sample of his message after a notice.');
    assert.ok(!JSON.stringify(spooledLines()).includes('system-reminder'), 'no reminder reaches the spool');
  });

  it('two reminders ahead of his button pick: stored as his pick, the label alone', async () => {
    // The wrap-up question is let through while ctx is down (B3), so its buttons are kept for his click.
    await hook(repo, 'PreToolUse', { session_id: 'rem-pick', cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'mcp__ccd_turn__wrap_up',
      tool_input: { recap: 'r', ask: 'Start the build now?', actions: [{ label: 'Yes, start' }, { label: 'Not now' }] } });
    const r = await send('rem-pick', `${REMINDER}\n\n${REMINDER}\nYes, start`);
    assert.match(r.out, /His message arrived/);
    const line = await until(() => spooledLines().find((l) => l.call === 'capture' && l.args.text === 'Yes, start'));
    assert.equal(line.args.source_kind, 'survey_answer');
    assert.deepEqual(line.args.tags, ['picked']);
  });

  it('a reminder and then a side-sessions event: not his', () => notHis('rem-side',
    `${REMINDER}\n<side-sessions-event>A neutral sample event.</side-sessions-event>`));
  it('a reminder alone: not his', () => notHis('rem-alone', `${REMINDER}\n\n`));
  it('a cross-session message: not his', () => notHis('rem-cross',
    '<cross-session-message from="build" session="s1">A neutral sample relayed note.</cross-session-message>'));
  it('a reminder that never closes: not his', () => notHis('rem-open', '<system-reminder>\nA neutral sample with no end.'));

  it('plain text: his, stored as it came', async () => {
    const r = await send('rem-none', 'A neutral sample of his plain message.');
    assert.match(r.out, /His message arrived/);
    const line = await until(() => spooledLines().find((l) => l.args.text === 'A neutral sample of his plain message.'));
    assert.ok(line);
  });

  // Round 2 of the fix pass (item 4): a notice that quotes the closing tag, and notices after his
  // text. The cut fails toward losing a little of his text, never toward storing the app's text as his.
  it('a reminder whose body quotes the closing tag, then his text: only his text is stored', async () => {
    const quoting = '<system-reminder>\nA neutral sample: a file changed, and its code says\n  # </system-reminder> blocks '
      + 'are cut\nMore of the notice.\n</system-reminder>\nA neutral sample after a quoting notice.';
    assert.match((await send('rem-quote', quoting)).out, /His message arrived/);
    const line = await until(() => spooledLines().find((l) => (l.args.text || '').includes('after a quoting notice')));
    assert.equal(line.args.text, 'A neutral sample after a quoting notice.');
  });

  it('his text, then reminders after it: only his text is stored', async () => {
    assert.match((await send('rem-trail', `A neutral sample before the notices.\n${REMINDER}\n${REMINDER}`)).out, /His message arrived/);
    const line = await until(() => spooledLines().find((l) => (l.args.text || '').includes('before the notices')));
    assert.equal(line.args.text, 'A neutral sample before the notices.');
  });

  it('nothing but his remainders reached the spool', async () => {
    await sleep(500);
    const texts = spooledLines().filter((l) => l.call === 'capture').map((l) => l.args.text);
    assert.deepEqual(texts.sort(), ['A neutral sample after a quoting notice.', 'A neutral sample before the notices.',
      'A neutral sample of his message after a notice.', 'A neutral sample of his plain message.', 'Yes, start']);
    assert.ok(!texts.some((t) => /notice about another session|More of the notice|blocks are cut/.test(t)));
  });
});
