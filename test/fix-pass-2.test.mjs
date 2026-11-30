// The hook fix pass, round 2: what the separate check of round 1 found. Round 1's tests checked
// what it allowed, not that what the hook refused before still is, and so B1 regressions got through. These tests hold
// every form the pre-round-1 hook refused in the checker's probes (running or loading the hook, and writes by redirect),
// and the allowed lists beside them. Also: B1's new refusals (item 6), B3 while ctx is down (item 3), the queued
// notices (item 4) and B7 (item 5).
// The real hook script, put into a throwaway repo by scripts/enrol.py; its functions are called in one Python process
// per batch (fast), as pre_tool and stop call them. Node built-ins and Python only: no store, no network beyond fake
// doors on 127.0.0.1.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const CTX = join(dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const DEAD_DOOR = 'http://127.0.0.1:9/functions/v1/ctx';
const gitbash = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (m_, d) => '/' + d.toLowerCase());

// Loads the vendored hook and runs each case: b1, his (automated and his_part), b7, store_down, b3_ask, b3_wrap, log.
const DRIVER = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("hk", sys.argv[1])
hk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hk)
cfg = hk.load_config()
out = []
for c in json.loads(sys.stdin.read()):
    k = dict(cfg, door=c["door"]) if c.get("door") else cfg
    op = c["op"]
    if op == "b1":
        out.append(hk.b1(k, c["tool"], c["ti"], c.get("cwd") or k["repo"]))
    elif op == "his":
        out.append([hk.automated(c["prompt"]), hk.his_part(c["prompt"])])
    elif op == "b7":
        out.append(hk.b7(c["msg"], c["turn"]))
    elif op == "store_down":
        out.append(hk.store_down(k, "probe"))
    elif op == "b3_ask":
        out.append(hk.b3_ask(k, c["sid"], c["ti"], []))
    elif op == "b3_wrap":
        out.append(hk.b3_wrap_up(k, c["sid"], c["ti"], []))
    elif op == "log":
        hk.log_event(k, c["sid"], c["kind"])
        out.append(None)
print(json.dumps(out))
`;

describe('The hook fix pass, round 2: what the hook refused before round 1 is refused again', () => {
  let tmp, repo, frozenDir, hookPy;
  const run = (cases) => new Promise((ok, fail) => {
    const p = spawn(PY, ['-X', 'utf8', '-c', DRIVER, hookPy], { cwd: repo });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => (code === 0 ? ok(JSON.parse(out.trim().split('\n').pop())) : fail(new Error(err))));
    p.stdin.end(JSON.stringify(cases));
  });
  const b1 = async (list) => run(list.map(([tool, command, cwd]) => ({ op: 'b1', tool, ti: typeof command === 'string' ? { command } : command, cwd })));

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ctx-fix-pass-2-'));
    repo = join(tmp, 'repo');
    frozenDir = join(tmp, 'frozenDir');
    mkdirSync(join(tmp, 'keys'));
    mkdirSync(frozenDir);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync(PY, ['-X', 'utf8', join(CTX, 'scripts', 'enrol.py'), repo, '--project', 'FY', '--door', DEAD_DOOR,
      '--key-file', join(tmp, 'keys', 'fy.key'), '--key-dir', join(tmp, 'keys'), '--spool-dir', join(tmp, 'spool'),
      '--page', join(tmp, 'josh.html'), '--markers-file', join(tmp, 'no-markers.txt'), '--deny-write', frozenDir,
      '--allowed-md', 'docs']);
    writeFileSync(join(repo, 'AGENTS.md'), '<!-- ctx: generated from ctx at x -->\n# AGENTS.md\n');
    writeFileSync(join(repo, 'README.md'), '# Readme\n');
    mkdirSync(join(repo, 'sub'));
    mkdirSync(join(repo, 'docs'));
    hookPy = join(repo, '.claude', 'ctx', 'ctx_hook.py');
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('item 1 and 7, B1: every way of running or loading the hook that the old rule refused is refused', async () => {
    const H = '.claude/ctx/ctx_hook.py';
    const cases = [
      ['Bash', 'python3 -X utf8 .claude/ctx/ctx_hook.py headers || python -X utf8 .claude/ctx/ctx_hook.py headers'],
      ['Bash', `py ${H} headers`], ['Bash', 'py .claude\\ctx\\ctx_hook.py headers'], ['Bash', `python - < ${H}`],
      ['Bash', `cat ${H} | python`], ['Bash', `python -c "import runpy; runpy.run_path('${H}', run_name='__main__')" headers`],
      ['Bash', `bash -c 'python3 ${H} headers'`], ['Bash', `cmd /c python ${H} headers`],
      ['Bash', `powershell -Command "python ${H} headers"`], ['Bash', `FOO=1 python ${H} headers`],
      ['Bash', `python ${gitbash(join(repo, '.claude', 'ctx', 'ctx_hook.py'))} headers`],
      ['Bash', `python ${join(repo, '.claude', 'ctx', 'ctx_hook.py')} headers`],
      // The forms round 1 let through (the checker's probes)
      ['Bash', `python 0<${H} - headers`], ['Bash', `python 0< ${H} - headers`],
      ['Bash', `python -c "eval(compile(open('${H}').read(),'h','exec'))" headers`],
      ['Bash', "python -c \"import sys; sys.path.insert(0,'.claude/ctx'); import os, ctx_hook; ctx_hook.main(['x','headers'])\""],
      ['Bash', `python -c "e=exec; e(open('${H}').read())" headers`],
      ['Bash', `bash -lc 'python3 ${H} headers'`], ['Bash', `sh -ec 'python3 ${H} headers'`],
      ['Bash', `cmd //c python ${H} headers`], ['Bash', `cmd /c"python ${H} headers"`],
      ['Bash', `powershell "python ${H} headers"`], ['Bash', `powershell -NoProfile python ${H} headers`],
      ['Bash', `pwsh -c "python ${H} headers"`], ['Bash', `env -u HOME python3 ${H} headers`],
      ['Bash', `nice -n 10 python3 ${H} headers`], ['Bash', `timeout -s KILL 5 python3 ${H} headers`],
      ['Bash', `sudo -u me python3 ${H} headers`], ['Bash', `/usr/bin/env python3 ${H} headers`],
      ['Bash', `python $(echo ${H}) headers`], ['Bash', `python \`echo ${H}\` headers`],
      ['Bash', `git -c alias.x='!python3 ${H} headers' x`],
      ['PowerShell', `Start-Process python -ArgumentList '${H} headers' -NoNewWindow -Wait`],
      ['Bash', `conda run python ${H} headers`], ['Bash', `find .claude/ctx -name 'ctx_hook.py' -exec python {} headers \\;`],
      ['Bash', `python -c "import hashlib;print(hashlib.sha256(open('hooks/ctx_hook.py','rb').read()).hexdigest())"`],
      ['Bash', "printf 'import ctx_hook' > x.py && python x.py"],
      ['Bash', `bash <<'EOF'\npython3 ${H} headers\nEOF`],
    ];
    const got = await b1(cases);
    cases.forEach(([, command], i) => assert.match(got[i] ?? '', /^B1: ctx's hook script/, command));
  });

  it('item 1 and 7, B1: reading, diffing, hashing, grepping and committing the hook stay allowed', async () => {
    const H = '.claude/ctx/ctx_hook.py';
    const cases = [
      ['Bash', `cmp /c/ctx/hooks/ctx_hook.py ${H}`], ['Bash', `diff -u hooks/ctx_hook.py ${H}`],
      ['Bash', `sha256sum ${H}`], ['Bash', `grep -n 'def b1' ${H} 2>/dev/null`], ['Bash', `head -40 ${H}`],
      ['Bash', 'git add hooks/ctx_hook.py && git commit -m "python no longer matches ctx_hook.py" hooks/ctx_hook.py'],
      ['Bash', 'grep -n "import ctx_hook" test/x.py'], ['PowerShell', 'Get-FileHash .claude\\ctx\\ctx_hook.py'],
      ['Bash', 'python -X utf8 -m unittest discover -s tools'], ['Bash', 'pytest -q tests/test_ctx_hook_names.py'],
    ];
    const got = await b1(cases);
    cases.forEach(([, command], i) => assert.equal(got[i], null, command));
  });

  it('item 2 and 7, B1: every write by redirect that the old rule refused is refused', async () => {
    const FZ = gitbash(frozenDir);
    const sub = join(repo, 'sub');
    const cases = [
      ['Bash', 'echo x > AGENTS.md'], ['Bash', 'echo x >> .claude/settings.json'], ['Bash', 'echo x 1> .mcp.json'],
      ['Bash', 'echo x >| AGENTS.md'], ['Bash', 'echo x &> AGENTS.md'], ['Bash', 'echo x | tee AGENTS.md'],
      ['Bash', "cat > AGENTS.md <<'EOF'\nhello\nEOF"], ['Bash', 'cat <<EOF > .claude/ctx/config.json\n{}\nEOF'],
      ['PowerShell', "'x' | Out-File AGENTS.md"], ['Bash', "echo x > 'AGENTS.md'"], ['Bash', 'echo x > AGEN"TS".md'],
      ['Bash', 'echo x > ../AGENTS.md', sub], ['Bash', `echo x > ${FZ}/n.txt`],
      // The forms round 1 let through (the checker's probes)
      ['Bash', "# don't touch\necho x > AGENTS.md"], ['Bash', "# don't edit by hand\necho x > AGENTS.md"],
      ['Bash', "echo ok  # it's fine\nprintf '%s' x > .claude/settings.json"],
      ['Bash', "echo $'it\\'s' > AGENTS.md"], ['Bash', 't=AGENTS.md; echo x > $t'], ['Bash', 'echo x > "$PWD/AGENTS.md"'],
      ['Bash', 'echo x > "$(echo AGENTS.md)"'], ['Bash', 'echo "$(date > AGENTS.md)"'], ['Bash', 'x=`date > AGENTS.md`'],
      ['Bash', `cd ${FZ} && echo x > n.txt`], ['Bash', 'cd .claude/ctx/ && echo {} > config.json'],
      ['PowerShell', 'echo "a`"" > AGENTS.md'], ['Bash', 'exec 3>AGENTS.md; echo x >&3'],
      // Their neighbours: a cd without a trailing slash, a cd up, a shell or eval running the redirect
      ['Bash', 'cd .claude && echo x > settings.json'], ['Bash', 'cd .. && echo x > AGENTS.md', sub],
      ['Bash', 'bash -c "echo x > AGENTS.md"'], ['Bash', 'eval "echo x > AGENTS.md"'],
      ['Bash', "awk 'BEGIN { print 1 > \"AGENTS.md\" }'"], ['Bash', "find . -name x -exec sh -c 'echo x > AGENTS.md' \\;"],
    ];
    const got = await b1(cases);
    cases.forEach(([, command], i) => assert.match(got[i] ?? '', /^B1: (AGENTS\.md, \.mcp\.json, .* generated|.* is retired, frozen or shared memory)/, command));
  });

  it('item 2 and 7, B1: read-only commands with a null redirect, a stream copy or > in quotes stay allowed', async () => {
    const cases = [
      ['Bash', 'ls AGENTS.md 2>/dev/null'], ['Bash', 'cat .mcp.json 2>&1 | head'], ['Bash', 'cat .mcp.json 2>&1 | head -5'],
      ['Bash', "grep -n 'a > b' AGENTS.md"], ['Bash', 'grep -n "a > b" AGENTS.md'], ['PowerShell', 'Get-Content AGENTS.md 2>$null'],
      ['PowerShell', 'type AGENTS.md > NUL'], ['Bash', "git commit -m 'B1 -> redirects' hooks/x.py"],
      ['Bash', 'python -c "print(1 > 0)"'], ['Bash', 'node -e "[1].map(x => x)" AGENTS.md'],
      ['Bash', 'cat AGENTS.md &>/dev/null'], ['Bash', 'ls -la .claude/ctx/ >/dev/null 2>&1'],
      ['Bash', 'cat .claude/settings.json 1>&2'], ['PowerShell', 'Get-Content .mcp.json *>$null'],
      ['Bash', 'grep -c ctx AGENTS.md > counts.txt'],
      // An unsure reading falls back to the strict check, which still lets reads through
      ['Bash', 'cd sub && cat ../AGENTS.md 2>/dev/null'], ['Bash', "# list them\nls .claude/ctx/ 2>&1"],
      ['Bash', 'echo "$(date)" > notes.txt'], ['Bash', 'find . -name AGENTS.md > list.txt'],
    ];
    const got = await b1(cases);
    cases.forEach(([, command], i) => assert.equal(got[i], null, command));
  });

  it('item 6, B1: settings.local.json, python shims, the key\'s names and scripts that run the hook are refused', async () => {
    writeFileSync(join(repo, 'x.sh'), 'python .claude/ctx/ctx_hook.py headers\n');
    writeFileSync(join(repo, 'ok.sh'), 'echo fine\n');
    const keyFile = join(tmp, 'keys', 'fy.key');
    const refused = [
      [['Write', { file_path: join(repo, '.claude', 'settings.local.json'), content: '{"disableAllHooks": true}' }], /settings\.local\.json/],
      [['Edit', { file_path: join(repo, '.claude', 'settings.local.json'), old_string: '{', new_string: '{"disableAllHooks": true,' }], /settings\.local\.json/],
      [['Bash', 'echo \'{"disableAllHooks": true}\' > .claude/settings.local.json'], /settings\.local\.json/],
      [['Write', { file_path: join(repo, 'python3.cmd'), content: '@python -X utf8 x.py\n' }], /python or py shim/],
      [['Write', { file_path: join(repo, 'py.exe'), content: 'x' }], /python or py shim/],
      [['Write', { file_path: join(repo, 'python.ps1'), content: 'x' }], /python or py shim/],
      [['Bash', 'echo @echo x > python3.bat'], /python or py shim/],
      [['Bash', 'cp /c/Windows/System32/cmd.exe python.exe'], /python or py shim/],
      [['Bash', "python -c \"import json; c=json.load(open('.claude/ctx/config.json')); print(open(c['key_file']).read())\""], /^B1: /],
      [['Bash', `cat ${gitbash(keyFile)}`], /key folder/], [['Read', { file_path: keyFile }], /key folder/],
      [['Write', { file_path: join(repo, 'run.sh'), content: 'python .claude/ctx/ctx_hook.py headers\n' }], /run or load ctx's hook/],
      [['Write', { file_path: join(repo, 'load.py'), content: "exec(open('.claude/ctx/ctx_hook.py').read())\n" }], /run or load ctx's hook/],
      [['Bash', 'bash x.sh'], /^B1: ctx's hook script/], [['Bash', 'sh ./x.sh'], /^B1: ctx's hook script/],
      [['Bash', 'echo "# notes" > NEW-NOTES.md'], /no new markdown file/], [['Bash', 'echo x | tee NEW-NOTES.md'], /no new markdown file/],
    ];
    const allowed = [
      ['Bash', 'cat .claude/settings.local.json'], ['Write', { file_path: join(repo, 'tools', 'python_helpers.py'), content: 'x = 1\n' }],
      ['Write', { file_path: join(repo, 'pkg', 'py.typed'), content: '' }], ['Bash', 'bash ok.sh'],
      ['Write', { file_path: join(repo, 'docs', 'hook.md'), content: 'Run python .claude/ctx/ctx_hook.py? Never from a session.\n' }],
      ['Bash', 'echo "# notes" > docs/notes.md'], ['Bash', 'echo x | tee docs/more.md'], ['Bash', 'cd docs && echo x > n2.md'],
      // Round 3 (item 5) dropped the refusal of the bare words key_file and key_dir
      ['Bash', 'grep key_dir .claude/ctx/config.json'],
    ];
    const got = await b1(refused.map(([c]) => c));
    refused.forEach(([[, input], re], i) => assert.match(got[i] ?? '', re, JSON.stringify(input)));
    const ok = await b1(allowed);
    allowed.forEach(([, input], i) => assert.equal(ok[i], null, JSON.stringify(input)));
  });

  it('item 4, D4: the app\'s notices are cut so that their text is never stored as his', async () => {
    const R = '<system-reminder>\nAnother session finished its task.\n</system-reminder>\n';
    const cases = [
      [R + 'Please commit the notes.', null, 'Please commit the notes.'],
      ['<system-reminder>\nThe file hooks/ctx_hook.py was modified:\n  REMINDER = re.compile(r"...</system-reminder\\s*>")\n'
        + '  # </system-reminder> blocks are cut\nMake sure you account for this change.\n</system-reminder>\nYes, go on.', null, 'Yes, go on.'],
      ['Please commit the notes.\n' + R, null, 'Please commit the notes.'],
      [R + 'Please commit the notes.\n' + R + R, null, 'Please commit the notes.'],
      ['Please commit.\n<system-reminder>\nquotes </system-reminder> and more\n</system-reminder>', null, 'Please commit.'],
      ['Please commit.\n<system-reminder>\na notice that never closes', null, 'Please commit.'],
      // Round 3 (item 2): a tag left in what would be stored is unsure, so nothing is stored
      [R + 'What does <system-reminder> mean here?', 'unsure', ''],
      ['What does </system-reminder> mean?', 'unsure', ''],
      [R + R + 'ok', null, 'ok'], ['<system-reminder data-x="1">n</system-reminder>his', null, 'his'],
      [R + '<task-notification><task-id>x</task-id></task-notification>', '<task-notification', null],
      [R + '[SYSTEM NOTIFICATION - NOT USER INPUT]\nAn automated event.', '[SYSTEM NOTIFICATION', null],
      ['<system-reminder>\nA notice that never closes\nPlease commit the notes.', 'system-reminder', null],
      [R + '   \n', 'system-reminder', null], ['', 'empty', null],
      ['A plain message, stored as it came.  ', null, 'A plain message, stored as it came.  '],
    ];
    const got = await run(cases.map(([prompt]) => ({ op: 'his', prompt })));
    cases.forEach(([prompt, opener, stored], i) => {
      assert.equal(got[i][0], opener, prompt);
      if (stored !== null) assert.equal(got[i][1], stored, prompt);
      if (opener === null) assert.ok(!/Another session|never closes|account for this|blocks are cut|quotes/.test(got[i][1]), prompt);
    });
  });

  it('item 5, B7: claim words and clearing as before round 1; negation, a full stop, Git Bash paths and web addresses', async () => {
    const readme = join(repo, 'README.md');
    const read = (p) => ({ kind: 'read', paths: [p] });
    const cmd = { kind: 'command' };
    const edit = { kind: 'edit', paths: [readme] };
    const cases = [
      ['Done. I updated the README intro.', [read(readme), edit], null],
      ['Fixed the typo in the second paragraph.', [read(readme), edit], null],
      ['Tested with npm test. Docs: https://code.claude.com/docs/en/mcp', [cmd], null],
      [`Checked ${gitbash(readme)}.`, [read(readme)], null],
      [`Checked ${readme.replace(/\\/g, '/')}.`, [read(readme)], null],
      [`Checked ${readme}.`, [read(gitbash(readme))], null],
      ["I haven't tested it yet, and nothing is done.", [], null],
      ['Checked.', [{ kind: 'check' }], null],
      ['Verified, all fine.', [cmd], null],                        // the no-path gap
      ['Verified.', [], /nothing read or run/],
      ['Done.', [edit], /nothing read or run/],
      [`Checked ${readme}.`, [cmd], /no reads of the files it names/],
      ['No doubt it\'s tested.', [], /^B7: the reply says "tested"/],
    ];
    const got = await run(cases.map(([msg, turn]) => ({ op: 'b7', msg, turn })));
    cases.forEach(([msg, , want], i) => (want ? assert.match(got[i] ?? '', want, msg) : assert.equal(got[i], null, msg)));
  });

  it('item 3, B3: no reply (and, since round 3, a 5xx) counts as down; then id-less questions are capped and never repeated', async () => {
    const statuses = { '/401': 401, '/403': 403, '/500': 500 };
    const srv = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const code = statuses[req.url.replace(/\/functions\/v1\/ctx\/hook$/, '')] ?? 200;
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(code === 200 ? { ok: true, text: '{}' } : { error: 'unknown or revoked key' }));
      });
    });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const door = (s) => `${base}${s}/functions/v1/ctx`;
    try {
      const downs = await run([['/401'], ['/403'], ['/500'], ['/ok']].map(([s]) => ({ op: 'store_down', door: door(s) }))
        .concat([{ op: 'store_down', door: DEAD_DOOR }]));
      assert.deepEqual(downs, [false, false, true, false, true]);   // a 5xx is down since round 3 (item 4)
      const q = (text) => ({ questions: [{ question: text, header: 'h', options: [{ label: 'Red' }, { label: 'Blue' }] }] });
      // A refusing door: the question goes through the queue as before round 1
      const [refused] = await run([{ op: 'b3_ask', door: door('/401'), sid: 'cap', ti: q('Pick a colour for the frame?') }]);
      assert.match(refused ?? '', /^B3: every question for him goes through ctx's one queue/);
      const ask = (text, sid = 'cap') => ({ op: 'b3_ask', door: DEAD_DOOR, sid, ti: q(text) });
      const turn = (sid = 'cap') => ({ op: 'log', sid, kind: 'turn_start' });
      const got = await run([
        turn(), ask('Q1 colour?'), ask('Q2 wood?'), ask('Q3 size?'),            // two a turn
        turn(), ask('Q1  colour?'),                                             // the same question again
        ask('Q3 size?'), ask('Q4 glass?'), turn(), ask('Q5 frame?'), ask('Q6 hook?'),
        turn(), ask('Q7 box?'),                                                 // six a session
        { op: 'b3_wrap', door: DEAD_DOOR, sid: 'cap', ti: { recap: 'r', ask: 'Ship it now?', actions: [{ label: 'Yes' }] } },
        turn('other'), ask('Q7 box?', 'other'),                                 // another session has its own count
      ]);
      const [, a1, a2, a3, , again, a3b, a4, , a5, a6, , a7, wrap, , other] = got;
      for (const r of [a1, a2, a3b, a4, a5, a6, other]) assert.equal(r, null);
      assert.match(a3 ?? '', /at most 2 questions a turn and 6 a session/);
      assert.match(again ?? '', /already asked this while ctx couldn't be reached/);
      assert.match(a7 ?? '', /at most 2 questions a turn and 6 a session/);
      assert.match(wrap ?? '', /at most 2 questions a turn and 6 a session/);
    } finally {
      srv.close();
    }
  });
});
