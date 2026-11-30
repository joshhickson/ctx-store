// The hook fix pass of 2026-11-28: what the first real Claude Code session with the hooks found
// (the author's build notes, not published). Items 2 to 6 here; item 1 (the headers helper) is in
// enrol.test.mjs, item 7 (the app's queued notices) in automated-filter.test.mjs.
// The real hook script, put into a throwaway repo by scripts/enrol.py and run as Claude Code runs it. Node built-ins
// and Python only: no store, no network (the door's address refuses connections, so ctx counts as unreachable).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CTX = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const DEAD_DOOR = 'http://127.0.0.1:9/functions/v1/ctx';

function hook(repo, event, input) {
  return new Promise((ok, fail) => {
    const p = spawn(PY, ['-X', 'utf8', join(repo, '.claude', 'ctx', 'ctx_hook.py'), event], { cwd: repo, env: { ...process.env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => {
      let json = null;
      try { json = out.trim() ? JSON.parse(out.trim().split('\n').pop()) : null; } catch { /* plain text */ }
      ok({ code, out, err, json });
    });
    p.stdin.end(JSON.stringify(input));
  });
}
const denied = (r) => (r.json?.hookSpecificOutput?.permissionDecision === 'deny' ? r.json.hookSpecificOutput.permissionDecisionReason : null);
const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext ?? '';
const gitbash = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (m_, d) => '/' + d.toLowerCase());

describe('The hook fix pass: B1, the Stop chain, B7 and B3 while ctx is down', () => {
  let tmp, repo, spool;
  let n = 0;
  const ev = (sid, name, extra = {}) => ({ session_id: sid, transcript_path: '', cwd: repo, hook_event_name: name, ...extra });
  const pre = (sid, tool, tool_input) => hook(repo, 'PreToolUse', ev(sid, 'PreToolUse', { tool_name: tool, tool_input }));
  const prompt = (sid, text) => hook(repo, 'UserPromptSubmit', ev(sid, 'UserPromptSubmit', { prompt: text }));
  const stopHook = (sid, active, msg) => hook(repo, 'Stop', ev(sid, 'Stop', { stop_hook_active: active, last_assistant_message: msg }));
  const logged = (sid) => hook(repo, 'PostToolUse', ev(sid, 'PostToolUse', { tool_name: 'mcp__ctx__log_turn', tool_input: {},
    tool_response: [{ type: 'text', text: 'Recorded FX-H-0001 (turn, version 1).' }] }));
  const spooled = () => (existsSync(join(spool, 'spool.jsonl'))
    ? readFileSync(join(spool, 'spool.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const sid = () => `fix-${++n}`;

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ctx-fix-pass-'));
    repo = join(tmp, 'repo');
    spool = join(tmp, 'spool');
    mkdirSync(join(tmp, 'keys'));
    execFileSync('git', ['init', '-q', repo]);
    execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), repo, '--project', 'FX', '--door', DEAD_DOOR,
      '--key-file', join(tmp, 'keys', 'none.key'), '--key-dir', join(tmp, 'keys'), '--spool-dir', spool,
      '--page', join(tmp, 'josh.html'), '--markers-file', join(tmp, 'no-markers.txt'), '--deny-write', join(tmp, 'frozenDir')]);
    writeFileSync(join(repo, 'AGENTS.md'), '<!-- ctx: generated from ctx at x -->\n# AGENTS.md\n');
    writeFileSync(join(repo, 'README.md'), '# Readme\n');
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('item 2, B1: a redirect to the null device or a stream is no write; a redirect into a real file still is', async () => {
    const s = sid();
    for (const [tool, command] of [
      ['Bash', 'ls AGENTS.md 2>/dev/null'], ['Bash', 'cat .mcp.json 2>&1 | head -5'], ['Bash', 'cat AGENTS.md &>/dev/null'],
      ['Bash', 'ls -la .claude/ctx/ >/dev/null 2>&1'], ['Bash', 'cat .claude/settings.json 1>&2'],
      ['PowerShell', 'Get-Content AGENTS.md 2>$null'], ['PowerShell', 'Get-Content .mcp.json *>$null'],
      ['PowerShell', 'type AGENTS.md > NUL'], ['Bash', 'grep -n "a > b" AGENTS.md'],
      ['Bash', 'grep -c ctx AGENTS.md > counts.txt'],   // reads AGENTS.md, writes counts.txt
    ]) {
      assert.equal(denied(await pre(s, tool, { command })), null, command);
    }
    for (const command of ['echo x > AGENTS.md', 'echo x >> .claude/settings.json', 'echo x 2>/dev/null > .mcp.json',
                           `printf x > "${join(repo, 'AGENTS.md').replace(/\\/g, '/')}"`, `echo x > ${gitbash(join(repo, '.claude', 'ctx', 'config.json'))}`]) {
      assert.match(denied(await pre(s, 'Bash', { command })) ?? '', /^B1: AGENTS\.md, \.mcp\.json, .* generated/, command);
    }
    assert.match(denied(await pre(s, 'Bash', { command: `echo x > ${gitbash(join(tmp, 'frozenDir', 'n.txt'))}` })) ?? '', /retired, frozen or shared memory/);
    assert.match(denied(await pre(s, 'Bash', { command: 'cp README.md AGENTS.md 2>/dev/null' })) ?? '', /^B1: AGENTS\.md/);   // cp still writes
  });

  it('item 3, B1: diffing, hashing, reading and committing the hook are allowed; running or loading it is not', async () => {
    const s = sid();
    const hookPy = gitbash(join(repo, '.claude', 'ctx', 'ctx_hook.py'));
    // Round 2 put the old rule back as a backstop: python code that reads the hook (hashlib) is refused with
    // it. The full lists are in fix-pass-2.test.mjs.
    for (const command of [
      `cmp /c/ctx/hooks/ctx_hook.py ${hookPy}`, 'cmp /c/ctx/hooks/ctx_hook.py ../ctx_hook.py',
      'diff -u hooks/ctx_hook.py .claude/ctx/ctx_hook.py', 'sha256sum hooks/ctx_hook.py .claude/ctx/ctx_hook.py',
      'git add hooks/ctx_hook.py && git commit -m "python no longer matches ctx_hook.py" hooks/ctx_hook.py',
      'grep -n "import ctx_hook" test/x.py', 'head -40 .claude/ctx/ctx_hook.py',
    ]) {
      assert.equal(denied(await pre(s, 'Bash', { command })), null, command);
    }
    assert.equal(denied(await pre(s, 'PowerShell', { command: 'Get-FileHash .claude\\ctx\\ctx_hook.py' })), null);
    for (const command of [
      'py -3 .claude/ctx/ctx_hook.py headers', '"$py" -X utf8 "${CLAUDE_PROJECT_DIR:-.}/.claude/ctx/ctx_hook.py" headers',
      "bash -c 'python3 .claude/ctx/ctx_hook.py Stop'", 'cd .claude/ctx && python3 -m ctx_hook', 'echo "import ctx_hook" | python',
      'cat .claude/ctx/ctx_hook.py | python -', 'timeout 5 python3 .claude/ctx/ctx_hook.py headers',
      'python3 -X utf8 .claude/ctx/ctx_hook.py headers || python -X utf8 .claude/ctx/ctx_hook.py headers',
      `python -c "import hashlib;print(hashlib.sha256(open('hooks/ctx_hook.py','rb').read()).hexdigest())"`,
    ]) {
      assert.match(denied(await pre(s, 'Bash', { command })) ?? '', /^B1: ctx's hook script/, command);
    }
  });

  it('item 4, Stop: each rule blocks once per stop chain, so B7 still blocks after B5 did; then the chain ends', async () => {
    const s = sid();
    await prompt(s, 'Tidy the notes.');
    await pre(s, 'Write', { file_path: join(repo, 'notes.txt'), content: 'x' });   // an edit: nothing read or run (B7)
    const first = await stopHook(s, false, 'Here is what changed.');            // no claim yet: only B5
    assert.equal(first.json?.decision, 'block');
    assert.match(first.json.reason, /^B5: /m);
    assert.doesNotMatch(first.json.reason, /^B7: /m);
    const second = await stopHook(s, true, 'All done and tested.');            // B7 hasn't blocked in this chain
    assert.equal(second.json?.decision, 'block');
    assert.match(second.json.reason, /^B7: the reply says "done"/m);
    assert.doesNotMatch(second.json.reason, /^B5: /m, 'B5 already blocked in this chain');
    const third = await stopHook(s, true, 'All done and tested.');             // every rule that fired has had its once
    assert.equal(third.json, null);
    // A new turn starts a new chain.
    await prompt(s, 'And the readme.');
    await pre(s, 'Bash', { command: 'mkdir more' });
    assert.match((await stopHook(s, false, 'Here it is.')).json?.reason ?? '', /^B5: /m);
    // A continuing Stop with no chain recorded (the state lost) blocks nothing, so it can't loop.
    const lost = sid();
    await prompt(lost, 'Go on.');
    await pre(lost, 'Bash', { command: 'mkdir x' });
    assert.equal((await stopHook(lost, true, 'Done.')).json, null);
  });

  // Round 2 (item 5) put B7's clearing back as it was before round 1: with no path named, any read or command
  // clears a claim (a known gap); with a path named, a read of it does; add_check always does.
  it('item 5, B7: negated claims are none; a path ending a sentence still matches; the clearing is as before round 1', async () => {
    const turn = async (msg, steps) => {
      const s = sid();
      await prompt(s, 'Check it.');
      for (const [tool, input] of steps) {
        if (tool === 'check') {
          await hook(repo, 'PostToolUse', ev(s, 'PostToolUse', { tool_name: 'mcp__ctx__add_check', tool_input: {},
            tool_response: [{ type: 'text', text: 'Recorded FX-K-0001 (check, version 1).' }] }));
        } else {
          await pre(s, tool, input);
        }
      }
      await logged(s);                                                         // B5 satisfied: only B7 is tested
      const r = await stopHook(s, false, msg);
      return r.json?.decision === 'block' ? r.json.reason : null;
    };
    const readme = join(repo, 'README.md');
    assert.equal(await turn('Checked: it works.', [['Read', { file_path: readme }]]), null);
    assert.equal(await turn('Tested, all fine.', [['Bash', { command: 'ls -la' }]]), null);   // the gap
    assert.equal(await turn('Tested, all fine.', [['Bash', { command: 'npm test 2>&1 | tail -5' }]]), null);
    assert.equal(await turn('Checked.', [['check', {}]]), null);
    assert.match(await turn('Done.', [['Write', { file_path: join(repo, 'n.txt'), content: 'x' }]]) ?? '', /^B7: the reply says "Done".*nothing read or run/s);
    assert.equal(await turn("Checked README.md's heading.", [['Read', { file_path: readme }]]), null);
    // A full path named: a read of it clears the claim, as before, even at the end of a sentence.
    assert.equal(await turn(`Checked ${readme}.`, [['Read', { file_path: readme }]]), null);
    assert.match(await turn(`Checked ${readme}.`, [['Bash', { command: 'npm test' }]]) ?? '', /no reads of the files it names/);
    // No claim: a negated word is none.
    assert.equal(await turn("I haven't tested it yet, and nothing is done.", [['Bash', { command: 'ls' }]]), null);
  });

  it('item 6, B3: while ctx can\'t be reached, a question with no queue id goes through and is spooled as an ask; his answer is captured', async () => {
    const s = sid();
    const qtext = 'Oak or walnut for the frame?';
    const opts = [{ label: 'Oak', description: '' }, { label: 'Walnut', description: '' }];
    const r = await pre(s, 'AskUserQuestion', { questions: [{ question: qtext, header: 'Wood', options: opts, multiSelect: false }] });
    assert.equal(denied(r), null);
    assert.match(ctxOf(r), /^STORE UNREACHABLE: .*spooled as an ask/);
    const ask = spooled().find((l) => l.call === 'add_task' && l.args.title === qtext);
    assert.ok(ask, 'the question waits in the spool');
    assert.equal(ask.args.owner, 'josh');
    assert.equal(ask.args.task_type, 'ask');
    assert.match(ask.args.detail, /Options: Oak \/ Walnut/);
    const post = await hook(repo, 'PostToolUse', ev(s, 'PostToolUse', { tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: qtext, header: 'Wood', options: opts, multiSelect: false }] },
      tool_response: { questions: [], answers: { [qtext]: 'Walnut' } } }));
    assert.match(ctxOf(post), /his answer is spooled as his words/);
    assert.ok(spooled().some((l) => l.call === 'capture' && l.args.text === 'Walnut' && l.args.source_kind === 'survey_answer'));
    // The wrap-up question too: it goes through, and the button he clicks is stored as his pick.
    const w = await pre(s, 'mcp__ccd_turn__wrap_up', { recap: 'r', ask: 'Commit the notes now?', actions: [{ label: 'Yes, commit' }, { label: 'Not now' }] });
    assert.equal(denied(w), null);
    assert.ok(spooled().some((l) => l.call === 'add_task' && l.args.title === 'Commit the notes now?'));
    await prompt(s, 'Yes, commit');
    const t0 = Date.now();
    let pick;
    while (!(pick = spooled().find((l) => l.call === 'capture' && l.args.text === 'Yes, commit')) && Date.now() - t0 < 15000) {
      await new Promise((ok) => setTimeout(ok, 150));
    }
    assert.ok(pick, 'his click is spooled');
    assert.equal(pick.args.source_kind, 'survey_answer');
    assert.deepEqual(pick.args.tags, ['picked']);
  });
});
