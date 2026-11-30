// The hook fix pass, round 3: what the check of round 2 found. Item 1: a malformed reply from the
// door, or any other error, crashed the hook, and a crash lets the tool run; the hook now fails closed. Item 2: notice
// text whose structure isn't clear is never stored as his. Item 3: a made-up queue id got past B3's caps. Item 4: a 5xx
// counts as down. Item 5: round 2's false positives in B1 (the bare words key_file and key_dir; ln in ls -ln). Item 6:
// B7's negation let real claims pass.
// The real hook script, put into throwaway repos by scripts/enrol.py, with a fake key, a dead door and fake doors on
// 127.0.0.1 (an HTTP one, and raw sockets for a bad status line and a cut-short body). No store, no live door.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CTX = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const DEAD_DOOR = 'http://127.0.0.1:9/functions/v1/ctx';
const gitbash = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (m_, d) => '/' + d.toLowerCase());
const O = '<system-reminder>';
const C = '</system-reminder>';

// Loads the vendored hook and runs each case in one process.
const DRIVER = `
import importlib.util, io, json, contextlib, sys
spec = importlib.util.spec_from_file_location("hk", sys.argv[1])
hk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hk)
cfg = hk.load_config()
out = []
real = {n: getattr(hk, n) for n in ("door", "stale_lines", "capture_later", "paid_work")}
for c in json.loads(sys.stdin.read()):
    for n, f in real.items():
        setattr(hk, n, f)
    k = dict(cfg, door=c["door"]) if c.get("door") else cfg
    op = c["op"]
    if op == "b1":
        out.append(hk.b1(k, c["tool"], c["ti"], c.get("cwd") or k["repo"]))
    elif op == "his":
        out.append([hk.automated(c["prompt"]), hk.his_part(c["prompt"])])
    elif op == "b7":
        out.append(hk.b7(c["msg"], c["turn"]))
    elif op == "claim":
        out.append(hk.claim_in(c["msg"]))
    elif op == "store_down":
        out.append(hk.store_down(k, "probe"))
    elif op == "b3_ask":
        ctx = []
        out.append([hk.b3_ask(k, c["sid"], c["ti"], ctx), ctx])
    elif op == "b3_wrap":
        out.append(hk.b3_wrap_up(k, c["sid"], c["ti"], []))
    elif op == "log":
        hk.log_event(k, c["sid"], c["kind"])
        out.append(None)
    elif op == "events":
        out.append(hk.events(k, c["sid"]))
    elif op == "prompt":
        kept = []
        hk.capture_later = lambda cfg_, sid_, capture, answer=None: kept.append(capture["text"])
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            hk.user_prompt_safe(k, {"session_id": c["sid"], "prompt": c["prompt"]})
        out.append([kept, [e.get("opener") for e in hk.events(k, c["sid"]) if e["kind"] == "not_his"]])
    elif op == "answered":
        # scenarios: an error after his answer was spooled; an error before it was kept; words stored, answer not sent
        if c["case"] == "late_error":
            def boom(*a, **kw):
                raise RuntimeError("late")
            hk.stale_lines = boom
        elif c["case"] == "early_error":
            def boom(*a, **kw):
                raise RuntimeError("early")
            hk.door = boom
        elif c["case"] == "answer_down":
            def fake(cfg_, call, args, session=None, **kw):
                if call == "capture":
                    return True, "Stored his words as FY-W-0007.", None
                raise hk.Unreachable("no reply")
            hk.door = fake
        out.append(hk.b3_answered(k, c["sid"], c["ti"], c["resp"]))
print(json.dumps(out))
`;

describe('The hook fix pass, round 3: fail closed, unsure notices, B3 ids, 5xx, B1 and B7', () => {
  let tmp, repo, hookPy, keyFile, keysDir, spool, http, tcp, base;
  const tcpDoors = {};
  const run = (cases) => new Promise((ok, fail) => {
    const p = spawn(PY, ['-X', 'utf8', '-c', DRIVER, hookPy], { cwd: repo });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => (code === 0 ? ok(JSON.parse(out.trim().split('\n').pop())) : fail(new Error(err))));
    p.stdin.end(JSON.stringify(cases));
  });
  const hookRun = (r, event, ev) => new Promise((ok, fail) => {
    const p = spawn(PY, ['-X', 'utf8', join(r, '.claude', 'ctx', 'ctx_hook.py'), event], { cwd: r });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => ok({ code, out, err }));
    p.stdin.end(JSON.stringify(ev));
  });
  const denyOf = (r) => {
    const line = r.out.trim().split('\n').filter(Boolean).pop();
    return line ? JSON.parse(line).hookSpecificOutput?.permissionDecisionReason ?? null : null;
  };
  const door = (s) => `${base}${s}/functions/v1/ctx`;
  const q = (text, labels = ['Red', 'Blue']) => ({ questions: [{ question: text, header: 'h', options: labels.map((label) => ({ label })) }] });
  const spoolLines = (dir = spool) => (existsSync(join(dir, 'spool.jsonl'))
    ? readFileSync(join(dir, 'spool.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const enrol = (r, project) => {
    execFileSync('git', ['init', '-q', r]);
    execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), r, '--project', project, '--door', DEAD_DOOR,
      '--key-file', keyFile, '--key-dir', keysDir, '--spool-dir', join(tmp, `spool-${project}`),
      '--page', join(tmp, 'josh.html'), '--markers-file', join(tmp, 'no-markers.txt'), '--allowed-md', 'docs']);
    writeFileSync(join(r, 'AGENTS.md'), '<!-- ctx: generated from ctx at x -->\n# AGENTS.md\n');
    writeFileSync(join(r, 'README.md'), '# Readme\n');
    mkdirSync(join(r, 'sub'));
    mkdirSync(join(r, 'docs'));
  };
  const setDoor = (r, url) => {
    const p = join(r, '.claude', 'ctx', 'config.json');
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, 'utf8')), door: url }));
  };

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'ctx-fix-pass-3-'));
    repo = join(tmp, 'repo');
    keysDir = join(tmp, 'keys');
    keyFile = join(keysDir, 'fy.key');
    spool = join(tmp, 'spool-FY');
    mkdirSync(keysDir);
    writeFileSync(keyFile, 'FAKE-KEY-NOT-REAL\n');
    enrol(repo, 'FY');
    hookPy = join(repo, '.claude', 'ctx', 'ctx_hook.py');
    // An HTTP door: /401 ... /503 answer with that status; /up answers like the store (FY-Q-0001 is open, other ids
    // aren't questions).
    http = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        const route = req.url.replace(/\/functions\/v1\/ctx\/hook$/, '');
        const code = /^\/\d{3}$/.test(route) ? Number(route.slice(1)) : 200;
        res.writeHead(code, { 'content-type': 'application/json' });
        if (code !== 200) return res.end(JSON.stringify({ error: 'refused or paused' }));
        const { call, args } = JSON.parse(body);
        const text = call === 'id_states' ? JSON.stringify(Object.fromEntries((args.ids || []).map((id) =>
          [id, id === 'FY-Q-0001' ? { status: 'open', options: ['Red', 'Blue'] } : { missing: true }]))) : 'ok';
        return res.end(JSON.stringify({ ok: true, text }));
      });
    });
    await new Promise((ok) => http.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${http.address().port}`;
    // Raw doors: a reply that is no HTTP at all, and one cut short (Content-Length 500, a few bytes, then closed).
    tcp = [];
    for (const mode of ['badstatus', 'incomplete']) {
      const srv = createTcpServer((sock) => {
        let data = '';
        sock.on('data', (d) => {
          data += d;
          const head = data.indexOf('\r\n\r\n');
          if (head < 0) return;
          const n = Number((/content-length:\s*(\d+)/i.exec(data.slice(0, head)) || [0, 0])[1]);
          if (data.length - head - 4 < n) return;
          sock.end(mode === 'badstatus' ? 'garbage that is not http\r\n\r\n'
            : 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\nConnection: close\r\n\r\n{"ok": true, "te');
        });
        sock.on('error', () => {});
      });
      await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
      tcpDoors[mode] = `http://127.0.0.1:${srv.address().port}/functions/v1/ctx`;
      tcp.push(srv);
    }
  });
  after(() => {
    http.close();
    tcp.forEach((s) => s.close());
    rmSync(tmp, { recursive: true, force: true });
  });

  it('item 4: no reply, a timeout, a malformed reply and any 5xx are down; a 4xx is not', async () => {
    const routes = ['/401', '/403', '/404', '/up', '/500', '/502', '/503'];
    const got = await run([...routes.map((s) => ({ op: 'store_down', door: door(s) })),
      { op: 'store_down', door: DEAD_DOOR }, { op: 'store_down', door: tcpDoors.badstatus },
      { op: 'store_down', door: tcpDoors.incomplete }]);
    assert.deepEqual(got, [false, false, false, false, true, true, true, true, true, true]);
  });

  it('item 1: a malformed reply fails closed in the hook process: B1 and B2 deny, B3 answers, nothing crashes', async () => {
    for (const mode of ['badstatus', 'incomplete']) {
      const r = join(tmp, `repo-${mode}`);
      enrol(r, mode === 'badstatus' ? 'BS' : 'IR');
      setDoor(r, tcpDoors[mode]);
      const ev = (tool_name, tool_input) => ({ session_id: `m-${mode}`, cwd: r, hook_event_name: 'PreToolUse', tool_name, tool_input });
      const cases = [
        [ev('Bash', { command: `cat ${gitbash(keyFile)}` }), /^B1: the key folder/],
        [ev('Bash', { command: 'python3 .claude/ctx/ctx_hook.py headers' }), /^B1: ctx's hook script/],
        [ev('Bash', { command: 'git push --force origin main' }), /^B2: .*an unreadable reply|^B2: .*STORE UNREACHABLE/],
      ];
      for (const [e, want] of cases) {
        const res = await hookRun(r, 'PreToolUse', e);
        assert.equal(res.code, 0, `${mode}: ${e.tool_input.command}: ${res.err}`);
        assert.match(denyOf(res) ?? '', want, `${mode}: ${e.tool_input.command}`);
      }
      const ask = await hookRun(r, 'PreToolUse', ev('AskUserQuestion', q('Which wood for the frame?')));
      assert.equal(ask.code, 0, ask.err);
      assert.equal(denyOf(ask), null);
      assert.match(JSON.parse(ask.out.trim()).hookSpecificOutput.additionalContext, /^STORE UNREACHABLE/);
      const prompt = await hookRun(r, 'UserPromptSubmit', { session_id: `m-${mode}`, cwd: r, prompt: 'A neutral sample message.' });
      assert.equal(prompt.code, 0, prompt.err);
      assert.match(prompt.out, /STORE UNREACHABLE/);
      // the background capture meets the same reply, and spools his message
      const dir = join(tmp, `spool-${mode === 'badstatus' ? 'BS' : 'IR'}`);
      const t0 = Date.now();
      while (!spoolLines(dir).some((l) => l.call === 'capture' && l.args.text === 'A neutral sample message.') && Date.now() - t0 < 15000) {
        await new Promise((ok) => setTimeout(ok, 150));
      }
      assert.ok(spoolLines(dir).some((l) => l.call === 'capture' && l.args.text === 'A neutral sample message.'), mode);
    }
  });

  it('item 1: an unexpected error in PreToolUse is a deny that says so; a refusal printed first stands', async () => {
    const r = join(tmp, 'repo-err');
    enrol(r, 'ER');
    // The session's log is a folder, so reading or writing it fails: an error no rule expects.
    mkdirSync(join(r, '.claude', 'ctx', 'state', 'err', 'events.jsonl'), { recursive: true });
    const ev = (tool_name, tool_input) => ({ session_id: 'err', cwd: r, hook_event_name: 'PreToolUse', tool_name, tool_input });
    const ls = await hookRun(r, 'PreToolUse', ev('Bash', { command: 'ls' }));
    assert.equal(ls.code, 0, ls.err);
    assert.match(denyOf(ls) ?? '', /^ctx's hook hit an error \(\w+\) and refused this tool call to be safe: it fails closed/);
    const read = await hookRun(r, 'PreToolUse', ev('Read', { file_path: join(r, 'README.md') }));
    assert.match(denyOf(read) ?? '', /^ctx's hook hit an error/);
    const b1 = await hookRun(r, 'PreToolUse', ev('Bash', { command: 'git add -A' }));
    assert.equal(b1.code, 0, b1.err);
    assert.match(denyOf(b1) ?? '', /^B1: stage and commit named files only/);   // logging failed after it: it stands
    // UserPromptSubmit: his message is spooled on this computer, not lost.
    const p = await hookRun(r, 'UserPromptSubmit', { session_id: 'err', cwd: r, prompt: 'A neutral sample he typed.' });
    assert.equal(p.code, 0, p.err);
    assert.match(p.out, /hit an error .*His message: spooled on this computer/);
    const line = spoolLines(join(tmp, 'spool-ER')).find((l) => l.call === 'capture' && l.args.text === 'A neutral sample he typed.');
    assert.ok(line, 'his message is in the spool');
    assert.equal(line.args.project, 'ER');
    // Not his: still not kept.
    await hookRun(r, 'UserPromptSubmit', { session_id: 'err', cwd: r, prompt: '<task-notification>A neutral event.</task-notification>' });
    assert.ok(!spoolLines(join(tmp, 'spool-ER')).some((l) => /neutral event/.test(JSON.stringify(l))));
    // A config that can't be read: PreToolUse denies; his message is kept unsent in the repo's spool folder.
    writeFileSync(join(r, '.claude', 'ctx', 'config.json'), '{ not json');
    const broken = await hookRun(r, 'PreToolUse', ev('Bash', { command: 'ls' }));
    assert.equal(broken.code, 0, broken.err);
    assert.match(denyOf(broken) ?? '', /^ctx's hook hit an error/);
    const bp = await hookRun(r, 'UserPromptSubmit', { session_id: 'err2', cwd: r, prompt: 'Another neutral sample he typed.' });
    assert.equal(bp.code, 0, bp.err);
    assert.match(bp.out, /kept unsent on this computer/);
    const kept = readFileSync(join(r, '.claude', 'ctx', 'spool', 'refused.jsonl'), 'utf8');
    assert.match(kept, /Another neutral sample he typed\./);
  });

  it('item 1: his AskUserQuestion answers are kept through an error, and never twice', async () => {
    const qi = (text) => ({ questions: [{ question: text, header: 'h', options: [{ label: 'Red' }, { label: 'Blue' }] }] });
    const before = spoolLines().length;
    const got = await run([
      { op: 'answered', case: 'late_error', sid: 'ans', ti: qi('FY-Q-0001: which colour?'), resp: { answers: { 'FY-Q-0001: which colour?': 'Red' } } },
      { op: 'answered', case: 'answer_down', sid: 'ans', ti: qi('FY-Q-0002: which wood?'), resp: { answers: { 'FY-Q-0002: which wood?': 'Blue' } } },
      { op: 'log', sid: 'ans', kind: 'turn_start' },
      { op: 'b3_ask', door: DEAD_DOOR, sid: 'ans', ti: qi('Which size for the box?') },
      { op: 'answered', case: 'early_error', sid: 'ans', ti: qi('Which size for the box?'), resp: { answers: { 'Which size for the box?': 'Blue' } } },
    ]);
    const lines = spoolLines().slice(before);
    // late error: spooled once, as capture-then-answer
    assert.equal(lines.filter((l) => l.call === 'capture_then_answer' && l.args.answer.question_id === 'FY-Q-0001').length, 1);
    // words stored, answer not sent: only the answer waits, with the stored words' id
    const ans = lines.filter((l) => l.args.question_id === 'FY-Q-0002' || l.args.answer?.question_id === 'FY-Q-0002');
    assert.deepEqual(ans.map((l) => [l.call, l.args.quote_word]), [['answer', 'FY-W-0007']]);
    // early error: his answer is still spooled as his words
    assert.ok(lines.some((l) => l.call === 'capture' && l.args.text === 'Blue' && l.args.source_kind === 'survey_answer'));
    assert.match(got[4].join(' '), /hit an error \(RuntimeError\) on his answer: spooled/);
  });

  it('item 2: notices whose structure is unclear are never stored as his; the clear cases still are', async () => {
    const R = `${O}\nA neutral sample notice about another session.\n${C}\n`;
    const cases = [
      // [prompt, opener, his part]: the checker's probes (r3), none of whose notice text may come back as his
      [`${O}\nThe test file changed:\n  '${O}a${C}', '${O}b${C}'\nEnd of diff.\n${C}\nPlease fix the bug.\n${O}\nAnother note.\n${C}`, 'unsure', ''],
      [`${O}\nNOTICE BODY: the tag ${C} closes and ${O} opens; more notice text\n${C}\nhis words here\n${O}x${C}`, 'unsure', ''],
      [`${O}\ncode: '${O}a${C}' + '${O}b${C}' here\n${C}\nhis words only`, 'unsure', ''],
      [`${O}one${C}\n${O}two${C}\nhis words\n${O}three quoting ${C} more${C}`, null, 'his words'],
      [`his words ${O}notice${C}   \n`, null, 'his words'],
      [`his words ${O}app notice text with no close`, 'unsure', ''],
      [`his words\n${O}notice${C}\nApp text after the notice`, 'unsure', ''],
      [`${O}notice never closes\n\nhis words`, 'system-reminder', ''],
      [`${O}n${C}\n<pasted_content id="1">his paste</pasted_content id="1">`, null, '<pasted_content id="1">his paste</pasted_content id="1">'],
      [`${O}n</SYSTEM-REMINDER>\nhis words`, null, 'his words'],
      [`\ufeff${O}n${C}\r\nhis words\r\n`, null, 'his words'],
      [`${O}n${C}\nwhy does ${O} appear here?`, 'unsure', ''],
      [`${O}n${C}\n<task-notification>done</task-notification>`, '<task-notification', null],
      [`${O}n${C}\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is automated`, '[SYSTEM NOTIFICATION', null],
      [`${O}n${C}\n   Another Claude session sent a message: hi`, 'Another Claude session sent a message', null],
      ['<system-reminder data-x="1">n</system-reminder>\nhis words', null, 'his words'],
      [`${O}a${C}\n\n${O}b${C}\n`, 'system-reminder', ''],
      // the clear cases: leading notices, trailing notices, both; a plain message unchanged
      [`${R}${R}Please commit the notes.`, null, 'Please commit the notes.'],
      [`Please commit the notes.\n${R}${R}`, null, 'Please commit the notes.'],
      [`${R}Please commit the notes.\n${R}`, null, 'Please commit the notes.'],
      [`Please commit.\n${O}\na notice that never closes`, null, 'Please commit.'],
      ['A plain message, stored as it came.  ', null, 'A plain message, stored as it came.  '],
      // a tag left in what would be stored, or a closing tag first: unsure
      ['What does </system-reminder> mean?', 'unsure', ''],
      ['What is a <system-reminder without its end', 'unsure', ''],
      [`${C}\nhis words`, 'unsure', ''],
    ];
    const got = await run(cases.map(([prompt]) => ({ op: 'his', prompt })));
    cases.forEach(([prompt, opener, his], i) => {
      assert.equal(got[i][0], opener, prompt);
      if (his !== null) assert.equal(got[i][1], his, prompt);
      assert.ok(!/notice|NOTICE|Another note|diff|code:|App text|quoting/.test(got[i][0] === null ? got[i][1] : ''), prompt);
    });
    // D4: an unsure prompt is logged as not his, opener "unsure", and nothing of it is kept
    const [unsure, clear] = await run([{ op: 'prompt', sid: 'his-unsure', prompt: cases[0][0] },
      { op: 'prompt', sid: 'his-clear', prompt: `${R}Please commit the notes.` }]);
    assert.deepEqual(unsure, [[], ['unsure']]);
    assert.deepEqual(clear, [['Please commit the notes.'], []]);
  });

  it('item 3: a made-up queue id is checked against the queue when ctx is up, capped when down, refused on a 4xx', async () => {
    const turn = (sid) => ({ op: 'log', sid, kind: 'turn_start' });
    // Down here is a 503 (item 4), which answers at once; a dead door (no reply) is checked once below.
    const ask = (text, sid, d = door('/503')) => ({ op: 'b3_ask', door: d, sid, ti: q(text) });
    const got = await run([
      turn('mk'), ...[0, 1, 2, 3, 4].map((i) => ask(`ZZ-Q-900${i}: which option for item ${i}?`, 'mk')),
      turn('mk'), ask('ZZ-Q-9000: which option for item 0?', 'mk'),                 // a repeat
      turn('mix'), { op: 'b3_ask', door: door('/503'), sid: 'mix', ti: { questions: [...q('Which wood?').questions, ...q('ZZ-Q-9010: which size?').questions] } },
      ask('ZZ-Q-9011: which glass?', 'mix'),                                       // the mixed call counted two
      turn('pdead'), ask('ZZ-Q-9020: which frame?', 'pdead', DEAD_DOOR),
      ask('ZZ-Q-9021: which hook?', 'p401', door('/401')),
      ask('ZZ-Q-9022: which box?', 'p403', door('/403')),
      ask('ZZ-Q-9023: which lid?', 'pup', door('/up')),
      { op: 'b3_ask', door: door('/up'), sid: 'pup', ti: q('FY-Q-0001: which colour?') },
      { op: 'b3_ask', door: tcpDoors.badstatus, sid: 'pbad', ti: q('ZZ-Q-9024: which shelf?') },
    ]);
    const [, a0, a1, a2, a3, a4, , again, , mixed, mixed3, , dead, r401, r403, up, upOk, bad] = got;
    assert.equal(a0[0], null);
    assert.equal(a1[0], null);
    for (const r of [a2, a3, a4]) assert.match(r[0] ?? '', /at most 2 questions a turn and 6 a session/);
    assert.match(a0[1][0], /^STORE UNREACHABLE/);
    assert.match(again[0] ?? '', /already asked this while ctx couldn't be reached/);
    assert.equal(mixed[0], null);
    assert.match(mixed3[0] ?? '', /at most 2 questions a turn/);
    assert.equal(dead[0], null);
    assert.match(dead[1][0], /^STORE UNREACHABLE/);
    assert.match(r401[0] ?? '', /^B3: every question for him goes through ctx's one queue first.*ctx refused to look up ZZ-Q-9021 \(HTTP 401/);
    assert.match(r403[0] ?? '', /^B3: every question for him goes through ctx's one queue first/);
    assert.equal(up[0], 'B3: ZZ-Q-9023 is not a question in ctx.');
    assert.equal(upOk[0], null);
    assert.equal(bad[0], null);   // a malformed reply is down: through, within the caps
    // The ones let through wait in the spool as asks, ids and all.
    const titles = spoolLines().filter((l) => l.call === 'add_task').map((l) => l.args.title);
    for (const t of ['ZZ-Q-9000: which option for item 0?', 'ZZ-Q-9001: which option for item 1?', 'ZZ-Q-9010: which size?', 'Which wood?']) {
      assert.ok(titles.includes(t), t);
    }
    assert.ok(!titles.includes('ZZ-Q-9002: which option for item 2?'));
    // Six a session, ids or not.
    const six = [];
    for (let t = 0; t < 4; t += 1) six.push(turn('six'), ask(`ZZ-Q-91${t}0: turn ${t}, first?`, 'six'), ask(`ZZ-Q-91${t}1: turn ${t}, second?`, 'six'));
    const sixGot = (await run(six)).filter((x) => x !== null);
    assert.equal(sixGot.filter((r) => r[0] === null).length, 6);
    // The wrap-up question: the same
    const w = (askText, sid, d = door('/503')) => ({ op: 'b3_wrap', door: d, sid, ti: { recap: 'r', ask: askText, actions: [{ label: 'Yes' }, { label: 'No' }] } });
    const wrap = await run([turn('wr'), w('ZZ-Q-9200: go on?', 'wr'), w('ZZ-Q-9201: and this?', 'wr'), w('ZZ-Q-9202: and that?', 'wr'),
      w('ZZ-Q-9203: go on?', 'wr401', door('/401')), w('ZZ-Q-9204: go on?', 'wrup', door('/up')),
      w('ZZ-Q-9205: go on?', 'wr503', door('/503')), { op: 'events', sid: 'wr' }]);
    const [, w1, w2, w3, w401, wup, w503, wrEvents] = wrap;
    assert.equal(w1, null);
    assert.equal(w2, null);
    assert.match(w3 ?? '', /at most 2 questions a turn and 6 a session/);
    assert.match(w401 ?? '', /^B3: the wrap-up question goes through ctx's queue too.*refused to look up ZZ-Q-9203/);
    assert.equal(wup, 'B3: ZZ-Q-9204 is not in ctx.');
    assert.equal(w503, null);
    assert.deepEqual(wrEvents.filter((e) => e.kind === 'buttons').map((e) => e.question), ['ZZ-Q-9200', 'ZZ-Q-9201']);
  });

  it('item 5, B1: the words key_file and key_dir and ls -ln are allowed; the key\'s paths and ln as a command are refused', async () => {
    const refused = [
      [['Bash', `cat ${gitbash(keyFile)}`], /key folder/], [['Bash', `cat ${keyFile}`], /key folder/],
      [['Bash', `cat "${keyFile.replace(/\\/g, '\\\\')}"`], /key folder/], [['Bash', `ls ${gitbash(keysDir)}/`], /key folder/],
      [['Bash', `cat ${keyFile.replace(/\\/g, '/').toUpperCase()}`], /key folder/],
      [['PowerShell', `Get-Content ${keyFile}`], /key folder/], [['PowerShell', `Get-ChildItem ${keysDir}`], /key folder/],
      [['Read', { file_path: keyFile }], /key folder/], [['Grep', { pattern: 'x', path: keysDir }], /key folder/],
      [['Bash', 'ln -sf README.md AGENTS.md'], /generated/], [['Bash', 'bash -c \'ln -sf README.md AGENTS.md\''], /generated/],
      [['Bash', 'sudo ln -s README.md .claude/ctx/x'], /generated/], [['Bash', '/usr/bin/ln -sf x .mcp.json'], /generated/],
      [['Bash', 'echo ok && ln -sf x .claude/settings.json'], /generated/],
      [['Bash', "python -c \"import json; c=json.load(open('.claude/ctx/config.json')); print(open(c['key_file']).read())\""], /^B1: /],
    ];
    const allowed = [
      ['Grep', { pattern: 'key_file', path: join(repo, 'src') }], ['Grep', { pattern: 'key_dir|key_file', path: repo }],
      ['Bash', 'grep key_dir .claude/ctx/config.json'], ['Bash', 'grep -rn "key_file\\|key_dir" hooks/'],
      ['PowerShell', 'Select-String -Path .claude\\ctx\\config.json -Pattern key_dir'],
      ['Bash', 'ls -ln .claude/ctx'], ['Bash', 'ls -ln'], ['Bash', 'ls -lna .claude/ctx/ 2>/dev/null'],
      ['Bash', 'grep -n ln AGENTS.md'], ['Bash', 'git log --oneline -- .claude/ctx/ln.txt'],
    ];
    const got = await run(refused.map(([[tool, ti]]) => ({ op: 'b1', tool, ti: typeof ti === 'string' ? { command: ti } : ti })));
    refused.forEach(([[, ti], re], i) => assert.match(got[i] ?? '', re, JSON.stringify(ti)));
    const ok = await run(allowed.map(([tool, ti]) => ({ op: 'b1', tool, ti: typeof ti === 'string' ? { command: ti } : ti })));
    allowed.forEach(([, ti], i) => assert.equal(ok[i], null, JSON.stringify(ti)));
  });

  it('item 6, B7: a negator counts only when it modifies the claim word directly; joined claim words share it', async () => {
    const blocks = ['No errors, done.', 'Nothing else broke, fixed.', 'The bug appears to be fixed.', 'It seems to be done.',
      'Ran it with no failures, tested.', 'Not only fixed but verified.', 'Never failed since: fixed.', 'No errors done.'];
    const noClaim = ['Not tested or verified yet.', 'not tested', "haven't checked", 'untested', 'It is un-tested.',
      "It hasn't been fixed.", 'It was never tested.', "I didn't check it; nothing is done.", 'No tested build exists.',
      "I haven't checked or verified C:/ctx/hooks/ctx_hook.py.", "I haven't checked, tested or verified it.",
      "I haven't tested it yet, and nothing is done."];
    const got = await run([...blocks.map((msg) => ({ op: 'b7', msg, turn: [] })), ...noClaim.map((msg) => ({ op: 'claim', msg })),
      { op: 'b7', msg: "I haven't checked or verified C:/ctx/hooks/ctx_hook.py.", turn: [] },
      { op: 'claim', msg: 'No errors, done.' }, { op: 'claim', msg: 'Not only fixed but verified.' }]);
    blocks.forEach((msg, i) => assert.match(got[i] ?? '', /^B7: the reply says "/, msg));
    noClaim.forEach((msg, i) => assert.equal(got[blocks.length + i], null, msg));
    const [falseBlock, done, verified] = got.slice(blocks.length + noClaim.length);
    assert.equal(falseBlock, null);
    assert.equal(done, 'done');
    assert.equal(verified, 'verified');
  });
});
