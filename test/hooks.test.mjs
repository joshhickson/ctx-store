// Build step 3, end to end: the real hook script (hooks/ctx_hook.py), put into a throwaway repo by scripts/enrol.py,
// run as Claude Code runs it (the event's JSON on stdin), against the real door over HTTP, over a store in PGlite.
// The events' shapes are Claude Code's (its hooks page; SessionStart and UserPromptSubmit as captured from Claude Code
// 2.1.331 on 2026-11-25; AskUserQuestion's answers as stored in this computer's transcripts).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHandler, sha256hex } from '../supabase/functions/ctx/door.ts';
import { world, CC, add, ans, Q, yesFor } from './helpers.mjs';

const KEY = 'ctx_test-claude-code-key-0001';
const PY = process.platform === 'win32' ? 'python' : 'python3';

function dbOf(pg) {
  return { transaction: (fn) => pg.transaction((tx) => fn({ query: (s, p) => tx.query(s, p) })) };
}

function serve(handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const r = await handler(new Request(`http://127.0.0.1${req.url}`, {
      method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : Buffer.concat(chunks),
    }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

function run(repo, event, input) {
  return new Promise((ok, fail) => {
    const p = spawn(PY, ['-X', 'utf8', join(repo, '.claude', 'ctx', 'ctx_hook.py'), event], { env: { ...process.env } });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => {
      let json = null;
      try { json = out.trim() ? JSON.parse(out) : null; } catch { /* plain text */ }
      ok({ code, out, err, json });
    });
    p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function until(fn, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(150);
  }
}

const ctxOf = (r) => r.json?.hookSpecificOutput?.additionalContext ?? '';
const denied = (r) => r.json?.hookSpecificOutput?.permissionDecision === 'deny' ? r.json.hookSpecificOutput.permissionDecisionReason : null;

describe('Build step 3, end to end: the hook script against the door', () => {
  let w, server, base, repo, tmp, ids = {};
  const S = 'sess-1';
  const ev = (name, extra = {}) => ({ session_id: S, transcript_path: '', cwd: repo, hook_event_name: name, ...extra });
  const pre = (tool, tool_input, extra = {}) => run(repo, 'PreToolUse', ev('PreToolUse', { tool_name: tool, tool_input, ...extra }));
  const rows = async (sql, p = []) => (await w.pg.query(sql, p)).rows;

  before(async () => {
    w = await world();
    tmp = mkdtempSync(join(tmpdir(), 'ctx-step3-'));
    repo = join(tmp, 'repo');
    mkdirSync(repo);
    mkdirSync(join(tmp, 'secrets'));
    writeFileSync(join(tmp, 'secrets', 'k.key'), KEY);
    writeFileSync(join(tmp, 'secrets', 'markers.txt'), '# his paid-work markers\nACME-EVAL\n');
    writeFileSync(join(repo, 'PROTOCOL.md'), 'The protocol.');
    const yes = await yesFor(w.pg, ['S3'], { project: 'CTX', pick: 'Yes' });
    await CC(w.pg, async (tx) => {
      await add(tx, 'project', { id: 'S3', name: 'step 3 test project', paths: [repo], allowed_md_paths: ['docs'],
                                 protocol_sources: ['PROTOCOL.md'], backing_answer: yes, quote: 'Yes', question_cap: 20 });
    });
    await CC(w.pg, async (tx) => {
      ids.s3msg = (await add(tx, 'words', { project: 'S3', text: 'Never push without asking me.', source_kind: 'message' })).id;
    }, { route: 'hook' });
    await CC(w.pg, async (tx) => {
      ids.rule = (await add(tx, 'rule', { project: 'S3', text: 'Never push without asking me.', text_is_his: true, quote_word: ids.s3msg,
                                          status: 'in_force', reason: 'Pushes publish.', scope_projects: ['S3'], review_on: '2027-01-15' })).id;
      ids.tsRule = (await add(tx, 'rule', { project: 'TS', text: 'never paraphrase me', text_is_his: true, quote_word: w.msg, status: 'in_force',
                                            reason: 'His words are the record.', scope_projects: ['TS'], review_on: '2027-01-15' })).id;
      ids.conflict = (await add(tx, 'rule', { project: 'S3', text: 'Subagents may read the library.', reason: 'Speed.',
                                              scope_projects: ['S3'], scope_paths: [join(repo, 'library')], review_on: '2027-01-15' })).id;
      await add(tx, 'link', { from_id: ids.conflict, to_id: ids.rule, link_kind: 'conflicts' });
      ids.q = (await add(tx, 'question', Q({ project: 'S3', text: 'Oak or walnut?', options: ['Oak', 'Walnut'], deciding_facts: 'Walnut costs more.',
                                             gating: true }))).id;
      ids.q2 = (await add(tx, 'question', Q({ project: 'S3', text: 'Commit the draft now?', options: ['Yes, commit', 'Not now'],
                                              deciding_facts: 'It is tested.' }))).id;
    });
    const keys = [{ label: 'laptop', hash: await sha256hex(KEY), lane_role: 'ctx_claude_code' }];
    server = await serve(makeHandler(dbOf(w.pg), keys));
    base = `http://127.0.0.1:${server.address().port}/functions/v1/ctx`;
    execFileSync(PY, ['-X', 'utf8', 'scripts/enrol.py', repo, '--project', 'S3', '--door', base,
      '--key-file', join(tmp, 'secrets', 'k.key'), '--key-dir', join(tmp, 'secrets'),
      '--markers-file', join(tmp, 'secrets', 'markers.txt'), '--spool-dir', join(tmp, 'spool'), '--page', join(tmp, 'josh.html'),
      '--allowed-md', 'docs', '--deny-write', join(tmp, 'shared-memory')]);
  });
  after(() => {
    server?.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('enrols the repo: settings with every hook, .mcp.json with the headers helper, the one-line CLAUDE.md, no key anywhere', () => {
    const settings = JSON.parse(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual(Object.keys(settings.hooks).sort(),
      ['PostToolUse', 'PreCompact', 'PreToolUse', 'SessionStart', 'Stop', 'SubagentStart', 'UserPromptSubmit']);
    assert.equal(settings.autoCompactWindow, 500000);
    const mcp = JSON.parse(readFileSync(join(repo, '.mcp.json'), 'utf8'));
    assert.match(mcp.mcpServers.ctx.headersHelper, /\.claude\/ctx\/ctx_hook\.py headers$/);
    assert.equal(readFileSync(join(repo, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    for (const f of ['.claude/settings.json', '.mcp.json', '.claude/ctx/config.json']) {
      assert.ok(!readFileSync(join(repo, f), 'utf8').includes(KEY), f);
    }
  });

  it('headers: the helper gives the key to Claude Code\'s MCP client, and nothing else prints it', async () => {
    const r = await run(repo, 'headers', '');
    assert.deepEqual(JSON.parse(r.out), { Authorization: `Bearer ${KEY}` });
  });

  it('D1: the working set at session start, AGENTS.md generated and stamped, the map kept for the guards', async () => {
    const r = await run(repo, 'SessionStart', ev('SessionStart', { source: 'startup' }));
    const c = ctxOf(r);
    assert.match(c, /ctx working set for S3/);
    assert.match(c, new RegExp(`RULE ${ids.rule} \\(his words\\)`));
    assert.match(c, /OPEN QUESTION S3-Q-\d+ \(gating\)/);
    assert.match(c, /This session's id, which ctx's tools are given automatically: sess-1/);
    assert.ok(c.length < 10000);
    const agents = readFileSync(join(repo, 'AGENTS.md'), 'utf8');
    assert.match(agents, /^<!-- ctx: generated from ctx at .* for project S3; ctx wins over this file\. .*body-sha256: [0-9a-f]{16} -->\n# AGENTS\.md: step 3 test project/);
    assert.match(agents, new RegExp(`- RULE ${ids.rule} \\(his words\\): Never push without asking me\\.`));
    assert.ok(existsSync(join(repo, '.claude', 'ctx', 'state', 'map.json')));
    assert.equal((await rows("select count(*)::int as n from ctx.deliveries where session = 'sess-1' and hook = 'D1'"))[0].n, 1);
    const again = await run(repo, 'SessionStart', ev('SessionStart', { source: 'resume' }));
    assert.doesNotMatch(ctxOf(again), /AGENTS\.md was regenerated/);   // unchanged records: unchanged file
  });

  it('D4: his message is stored verbatim and comes back with his earlier words; a paid-work message stays on the computer', async () => {
    await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: '<task-notification>done</task-notification>' }));
    const r = await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'Please never push the draft without asking.' }));
    const c = ctxOf(r);
    assert.match(c, /His message arrived at/);
    assert.match(c, new RegExp(`HIS WORDS ${ids.s3msg} .*Never push without asking me`));
    assert.doesNotMatch(c, /"Please never push the draft without asking\."/);   // not shown back as an earlier message
    assert.match(c, /rule words/);
    const stored = await until(async () => {
      const r_ = await rows("select text, source_kind from ctx.words where project = 'S3' and text like 'Please never%'");
      return r_.length ? r_ : null;
    });
    assert.deepEqual(stored, [{ text: 'Please never push the draft without asking.', source_kind: 'message' }]);
    const before_ = (await rows('select count(*)::int as n from ctx.words'))[0].n;
    const paid = await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'Here is the ACME-EVAL rubric text.' }));
    assert.match(ctxOf(paid), /paid-work markers: it stays on this computer/);
    assert.equal((await rows('select count(*)::int as n from ctx.words'))[0].n, before_);
    assert.match(readFileSync(join(tmp, 'secrets', 'held-back.jsonl'), 'utf8'), /ACME-EVAL rubric/);
    assert.equal((await rows("select count(*)::int as n from ctx.guard_events where rule = 'V7' and outcome = 'held_back'"))[0].n, 1);
  });

  it('B1: refuses git add -A, a backslash heredoc, the key folder, a new markdown file outside docs/, and hand edits to AGENTS.md', async () => {
    assert.match(denied(await pre('Bash', { command: 'git add -A && git commit -m x' })), /^B1: stage and commit named files only/);
    assert.equal(denied(await pre('Bash', { command: 'git add hooks.py && git commit -m "git add -A is refused"' })), null);
    assert.match(denied(await pre('Bash', { command: "python - <<'EOF'\nopen('C:\\work\\x.txt')\nEOF" })), /^B1: this heredoc has a path with backslashes/);
    assert.match(denied(await pre('Read', { file_path: join(tmp, 'secrets', 'k.key') })), /^B1: the key folder/);
    assert.match(denied(await pre('Bash', { command: `cat ${join(tmp, 'secrets').replace(/\\/g, '/')}/k.key` })), /^B1: the key folder/);
    assert.match(denied(await pre('Write', { file_path: join(repo, 'STATE.md'), content: 'x' })), /^B1: no new markdown file/);
    assert.equal(denied(await pre('Write', { file_path: join(repo, 'docs', 'guide.md'), content: 'A guide.' })), null);
    assert.equal(denied(await pre('Write', { file_path: join(repo, 'docs', 'keys.md'),
      content: `The keys live in ${join(tmp, 'secrets')}; the waits for Josh to confirm line is only text here.` })), null);
    assert.match(denied(await pre('Edit', { file_path: join(repo, 'AGENTS.md'), old_string: 'a', new_string: 'b' })), /^B1: .*is generated/);
    assert.match(denied(await pre('Edit', { file_path: join(repo, '.claude', 'settings.json'), old_string: 'a', new_string: 'b' })), /generated/);
    assert.match(denied(await pre('Write', { file_path: join(tmp, 'shared-memory', 'n.txt'), content: 'x' })), /^B1: .*shared-memory.*retired/);
    const n = (await rows("select count(*)::int as n from ctx.guard_events where rule = 'B1' and outcome = 'denied' and session = 'sess-1'"))[0].n;
    assert.equal(n, 8);
  });

  it('B2: a send tool, a force push and rm -r outside scratch wait for his approval of that one call; then the call is allowed', async () => {
    const r = await pre('mcp__gmail__send_message', { to: 'x' });
    assert.match(denied(r), /^B2: "tool mcp__gmail__send_message #[0-9a-f]{10}" waits for his approval/);
    const action = /"(tool mcp__gmail__send_message #[0-9a-f]{10})"/.exec(denied(r))[1];
    assert.match(denied(await pre('Bash', { command: 'git push --force origin main' })), /"git push --force in S3 at \S+ #[0-9a-f]{10}"/);
    assert.match(denied(await pre('Bash', { command: 'git push origin +main' })), /git push --force/);
    assert.match(denied(await pre('Bash', { command: 'rm -rf C:/Users/build-test' })), /"rm -r c:\/users\/build-test"/);
    assert.equal(denied(await pre('Bash', { command: `rm -rf ${join(tmp, 'scratch-x').replace(/\\/g, '/')}` })), null);
    assert.equal(denied(await pre('SendMessage', { to: 'main', message: 'hello' })), null);   // his own sessions, not a send in his name
    // His approval: a question naming the exact action, checked by another session against his words (A2), and his pick.
    const chk = await CC(w.pg, (tx) => add(tx, 'check', { target_id: ids.rule, what_checked: 'the email draft', against_what: 'his words',
                                                          against_words: [ids.s3msg], verdict: 'pass' }), { session: 'CHECKER' });
    const q = await CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'S3', text: 'Send the email?', options: ['Send it', 'Not yet'],
      deciding_facts: 'Draft checked.', qtype: 'approval', action, approve_option: 'Send it', check_id: chk.id })));
    const said = await CC(w.pg, (tx) => add(tx, 'words', { project: 'S3', text: 'Send it', source_kind: 'survey_answer' }), { route: 'hook' });
    await CC(w.pg, (tx) => ans(tx, q.id, { option: 'Send it', quote_word: said.id }));
    assert.equal(denied(await pre('mcp__gmail__send_message', { to: 'x' })), null);
    // His yes was to that exact call: another email through the same tool waits for its own yes.
    assert.match(denied(await pre('mcp__gmail__send_message', { to: 'y' })), /^B2: /);
  });

  it('ctx\'s own tools get the hook\'s session id, whatever the model wrote, and a subagent\'s id inside a subagent', async () => {
    const r = await pre('mcp__ctx__add_check', { target_id: 'S3-R-0001', session: 'someone-else', subagent: 'fake' });
    assert.equal(r.json.hookSpecificOutput.updatedInput.session, 'sess-1');
    assert.equal(r.json.hookSpecificOutput.updatedInput.subagent, undefined);
    const sub = await pre('mcp__ctx__add_check', { target_id: 'S3-R-0001' }, { agent_id: 'agent-7', agent_type: 'general-purpose' });
    assert.equal(sub.json.hookSpecificOutput.updatedInput.subagent, 'agent-7');
    assert.match(denied(await pre('mcp__ctx__add_note', { project: 'S3', text: 'ACME-EVAL notes' })), /^V7: .*paid-work/);
  });

  it('B3: a question for him goes through the queue first; his answer is recorded, a pick as a pick', async () => {
    const opts = [{ label: 'Oak', description: '' }, { label: 'Walnut', description: '' }];
    assert.match(denied(await pre('AskUserQuestion', { questions: [{ question: 'Oak or walnut?', header: 'Wood', options: opts, multiSelect: false }] })),
                 /^B3: every question for him goes through ctx's one queue/);
    const qtext = `Oak or walnut? (${ids.q})`;
    assert.match(denied(await pre('AskUserQuestion', { questions: [{ question: qtext, header: 'Wood', multiSelect: false,
      options: [{ label: 'Oak (Recommended)' }, { label: 'Pine' }] }] })), /labels must be .* options, word for word/);
    const ok = await pre('AskUserQuestion', { questions: [{ question: qtext, header: 'Wood', options: opts, multiSelect: false }] });
    assert.equal(denied(ok), null);
    const post = await run(repo, 'PostToolUse', ev('PostToolUse', { tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: qtext, header: 'Wood', options: opts, multiSelect: false }] },
      tool_response: { questions: [], answers: { [qtext]: 'Walnut' } } }));
    assert.match(ctxOf(post), new RegExp(`his answer to ${ids.q}`));
    const a = await rows("select a.option, w.source_kind from ctx.answers a join ctx.words w on w.id = (select quote_word from ctx.answers_v where id = a.id limit 1) where a.question_id = $1", [ids.q]);
    assert.deepEqual(a, [{ option: 'Walnut', source_kind: 'survey_answer' }]);
    assert.match(denied(await pre('AskUserQuestion', { questions: [{ question: qtext, header: 'Wood', options: opts, multiSelect: false }] })),
                 /already answered .*"Walnut"/);
  });

  it('B3 and picks: a wrap-up question names its queue id; the button he clicks is stored as his pick and answers it', async () => {
    assert.match(denied(await pre('mcp__ccd_turn__wrap_up', { recap: 'r', ask: 'Commit the draft now?', actions: [{ label: 'Yes, commit' }] })),
                 /^B3: the wrap-up question goes through ctx's queue/);
    assert.equal(denied(await pre('mcp__ccd_turn__wrap_up', { recap: 'r', ask: `Commit the draft now? (${ids.q2})`,
      actions: [{ label: 'Yes, commit' }, { label: 'Not now' }] })), null);
    const r = await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'Yes, commit' }));
    assert.match(ctxOf(r), new RegExp(`His pick "Yes, commit" answers ${ids.q2}`));
    await until(async () => (await rows('select status from ctx.questions where id = $1', [ids.q2]))[0].status === 'answered');
    const word = await rows("select source_kind, tags from ctx.words where text = 'Yes, commit'");
    assert.deepEqual(word, [{ source_kind: 'survey_answer', tags: ['picked'] }]);
    const typed = await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'Yes, commit' }));   // a later turn: typed, not a click
    assert.doesNotMatch(ctxOf(typed), /His pick/);
  });

  it('D3: a path in another project brings its rules once per session; its own project\'s paths cost no call', async () => {
    const r = await pre('Read', { file_path: 'C:\\work\\test-shop\\README.md' });
    assert.match(ctxOf(r), new RegExp(`belongs to TS.*\\n.*RULE ${ids.tsRule}`, 's'));
    assert.equal(ctxOf(await pre('Read', { file_path: 'C:\\work\\test-shop\\other.md' })), '');
    const calls = (await rows("select count(*)::int as n from ctx.deliveries where session = 'sess-1' and hook = 'D3'"))[0].n;
    await pre('Read', { file_path: join(repo, 'PROTOCOL.md') });
    assert.equal((await rows("select count(*)::int as n from ctx.deliveries where session = 'sess-1' and hook = 'D3'"))[0].n, calls);
  });

  it('D2 and C2: a brief is linted and checked; the subagent gets ctx\'s context at SubagentStart, whatever the brief says', async () => {
    assert.match(denied(await pre('Agent', { description: 'x', prompt: `Read ${join(repo, 'library')} and list it.`, subagent_type: 'general-purpose' })),
                 new RegExp(`^D2: .*${ids.conflict} covers .* in conflict with ${ids.rule}`, 's'));
    assert.match(denied(await pre('Agent', { description: 'x', prompt: 'Draft the plan.\nThe wood choice waits for Josh to confirm.', subagent_type: 'general-purpose' })),
                 /^C2: .*names no question id/s);
    assert.match(denied(await pre('Agent', { description: 'x', prompt: `The wood choice (${ids.q}) waits for Josh to confirm.`, subagent_type: 'general-purpose' })),
                 new RegExp(`C2: .*${ids.q} is answered`, 's'));
    assert.match(denied(await pre('Agent', { description: 'x', prompt: 'The stain colour is settled.', subagent_type: 'general-purpose' })),
                 /settled or agreed without naming his answer/);
    assert.equal(denied(await pre('Agent', { description: 'x', prompt: 'Summarise PROTOCOL.md.', subagent_type: 'general-purpose' })), null);
    const s = await run(repo, 'SubagentStart', ev('SubagentStart', { agent_id: 'agent-9', agent_type: 'general-purpose' }));
    assert.match(ctxOf(s), new RegExp(`for this subagent \\(D2.*RULE ${ids.rule}`, 's'));
    const first = await pre('Read', { file_path: join(repo, 'PROTOCOL.md') }, { agent_id: 'agent-9', agent_type: 'general-purpose' });
    assert.doesNotMatch(ctxOf(first), /for this subagent/);        // given once
    // A subagent whose SubagentStart never fired gets it with its first tool call.
    await pre('Agent', { description: 'y', prompt: 'Summarise PROTOCOL.md again.', subagent_type: 'Explore' });
    const late = await pre('Read', { file_path: join(repo, 'PROTOCOL.md') }, { agent_id: 'agent-10', agent_type: 'Explore' });
    assert.match(ctxOf(late), /for this subagent \(D2/);
  });

  it('B5, B7 and B4 at Stop; nothing blocks twice in a row', async () => {
    await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'Fix the readme.' }));
    await pre('Write', { file_path: join(repo, 'notes.txt'), content: 'x' });
    const r = await run(repo, 'Stop', ev('Stop', { stop_hook_active: false, last_assistant_message: 'Done: the readme is fixed.' }));
    assert.equal(r.json.decision, 'block');
    assert.match(r.json.reason, /^B5: this turn edited files/m);
    assert.match(r.json.reason, /changed 1 file\(s\) in this repo.*short note of its own: when you commit/);   // the repo's own note
    assert.match(r.json.reason, /^B7: the reply says "(Done|fixed)"/m);
    const again = await run(repo, 'Stop', ev('Stop', { stop_hook_active: true, last_assistant_message: 'Done.' }));
    assert.equal(again.json, null);
    const logged = await run(repo, 'PostToolUse', ev('PostToolUse', { tool_name: 'mcp__ctx__log_turn', tool_input: {}, tool_response: [{ type: 'text', text: 'Recorded S3-H-0001 (turn, version 1).' }] }));
    assert.match(ctxOf(logged), /commit message, or the pull request, what changed and why/);
    await run(repo, 'PostToolUse', ev('PostToolUse', { tool_name: 'mcp__ctx__add_check', tool_input: {}, tool_response: [{ type: 'text', text: 'Recorded S3-K-0009 (check, version 1).' }] }));
    const ok = await run(repo, 'Stop', ev('Stop', { stop_hook_active: false, last_assistant_message: 'Done: fixed and checked.' }));
    assert.equal(ok.json, null);
    // B4: a gating question this session asked, unanswered, and an edit this turn.
    const g = await CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'S3', text: 'Paint or stain?', options: ['Paint', 'Stain'], deciding_facts: 'x', gating: true })));
    await run(repo, 'PostToolUse', ev('PostToolUse', { tool_name: 'mcp__ctx__ask_josh', tool_input: { gating: true }, tool_response: [{ type: 'text', text: `Recorded ${g.id} (question, version 1).` }] }));
    await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'Go on.' }));
    await pre('Edit', { file_path: join(repo, 'notes.txt'), old_string: 'x', new_string: 'y' });
    await run(repo, 'PostToolUse', ev('PostToolUse', { tool_name: 'mcp__ctx__log_turn', tool_input: {}, tool_response: 'Recorded S3-H-0002.' }));
    const b4 = await run(repo, 'Stop', ev('Stop', { stop_hook_active: false, last_assistant_message: 'Painted it. Should I also stain the base, Josh?' }));
    assert.match(b4.json.reason, new RegExp(`^B4: ${g.id} has no answer`));
    const asks = await rows("select title, owner from ctx.tasks where 'plain_text_question' = any (tags)");
    assert.deepEqual(asks, [{ title: 'Painted it. Should I also stain the base, Josh?', owner: 'josh' }]);
  });

  it('B6 and D5: after a compaction, no edits until the listed sources are read again', async () => {
    const pc = await run(repo, 'PreCompact', ev('PreCompact', { trigger: 'auto' }));
    assert.match(pc.out, /ctx, the store, is the authority, not this summary/);
    const c = await run(repo, 'SessionStart', ev('SessionStart', { source: 'compact' }));
    assert.match(ctxOf(c), /B6: this session was just compacted\. Before editing, read these again: PROTOCOL\.md/);
    assert.match(denied(await pre('Edit', { file_path: join(repo, 'notes.txt'), old_string: 'y', new_string: 'z' })), /^B6: .*PROTOCOL\.md/);
    await pre('Read', { file_path: join(repo, 'PROTOCOL.md') });
    assert.equal(denied(await pre('Edit', { file_path: join(repo, 'notes.txt'), old_string: 'y', new_string: 'z' })), null);
  });

  it('B1 after the check: no running the hook script, no key by a relative path, generated files named exactly, a false heredoc doesn\'t hide git add -A', async () => {
    assert.match(denied(await pre('Bash', { command: 'python .claude/ctx/ctx_hook.py headers' })), /^B1: ctx's hook script/);
    assert.match(denied(await pre('Bash', { command: 'echo {} | python -X utf8 ".claude/ctx/ctx_hook.py" UserPromptSubmit' })), /^B1: ctx's hook script/);
    assert.match(denied(await pre('Bash', { command: 'cd C:/ctx && cat secrets/cloud.key' })), /^B1: the key folder/);
    // After the re-check: loading the script is refused too; reading or committing its source, and the word
    // "secrets" in an ordinary command, are not.
    assert.match(denied(await pre('Bash', { command: `python -c "import sys;sys.path.insert(0,'.claude/ctx');import ctx_hook"` })), /^B1: ctx's hook script/);
    assert.equal(denied(await pre('Bash', { command: 'git add hooks/ctx_hook.py && git diff -- hooks/ctx_hook.py' })), null);
    assert.equal(denied(await pre('Bash', { command: 'grep -rn secrets docs/ | grep ctx' })), null);
    assert.match(denied(await pre('Glob', { pattern: 'k.*', path: join(tmp, 'secrets') })), /^B1: the key folder/);
    assert.match(denied(await pre('Bash', { command: "python -c 'print(a << b)'\ngit add -A" })), /^B1: stage and commit/);
    assert.equal(denied(await pre('Agent', { description: 'x', prompt: `Never open ${join(tmp, 'secrets')}. Summarise PROTOCOL.md.`, subagent_type: 'general-purpose' })), null);
    assert.equal(denied(await pre('Bash', { command: "echo '{}' > web/config/settings.json" })), null);
    assert.equal(denied(await pre('Bash', { command: 'sed -i s/a/b/ C:/ctx/README.md' })), null);
    assert.match(denied(await pre('Bash', { command: 'sed -i s/a/b/ AGENTS.md' })), /^B1: AGENTS\.md, \.mcp\.json/);
    assert.match(denied(await pre('Bash', { command: "python -c 'print(1 << 2)'\ngit add -A" })), /^B1: stage and commit/);
    const shared = join(tmp, 'shared-memory').replace(/\\/g, '/').replace(/^([A-Za-z]):/, (m_, d) => '/' + d.toLowerCase());
    assert.match(denied(await pre('Bash', { command: `echo hi > ${shared}/n.txt` })), /retired, frozen or shared memory/);
  });

  it('C2 after the check: ordinary words pass; once he answers, lines that still say the question waits are shown', async () => {
    assert.equal(denied(await pre('Agent', { description: 'x', prompt: 'If unsure, ask Josh. We agreed on the API shape; the PR was approved by CI.', subagent_type: 'general-purpose' })), null);
    mkdirSync(join(repo, 'docs'), { recursive: true });
    const q = await CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'S3', text: 'Gloss or matte?', options: ['Gloss', 'Matte'], deciding_facts: 'x' })));
    writeFileSync(join(repo, 'docs', 'plan.md'), `# Plan\n\nThe finish (${q.id}) waits for Josh to confirm.\n`);
    const qtext = `Gloss or matte? (${q.id})`;
    const opts = [{ label: 'Gloss' }, { label: 'Matte' }];
    const post = await run(repo, 'PostToolUse', ev('PostToolUse', { tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: qtext, header: 'Finish', options: opts, multiSelect: false }] },
      tool_response: { questions: [], answers: { [qtext]: 'Matte' } } }));
    assert.match(ctxOf(post), new RegExp(`C2: these lines still say ${q.id} waits on him.*docs[\\\\/]plan\\.md:3`, 's'));
  });

  it('B5 after the check: a turn that only used the app\'s own tools needs no turn log', async () => {
    await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'What is the plan?' }));
    await pre('mcp__ccd_turn__update_plan', { items: [] });
    const r = await run(repo, 'Stop', ev('Stop', { stop_hook_active: false, last_assistant_message: 'Here is the plan.' }));
    assert.equal(r.json, null);
  });

  it('AGENTS.md holds the repo\'s own rules and settled decisions only', async () => {
    await CC(w.pg, (tx) => add(tx, 'decision', { project: 'S3', text: 'Use oak for the frame.' }));
    await run(repo, 'SessionStart', ev('SessionStart', { source: 'startup' }));
    const agents = readFileSync(join(repo, 'AGENTS.md'), 'utf8');
    assert.match(agents, new RegExp(`RULE ${ids.rule}`));
    assert.doesNotMatch(agents, new RegExp(`RULE ${ids.tsRule}`));
    assert.doesNotMatch(agents, /Use oak for the frame/);      // proposed: not settled
  });

  it('the generator: his page opens with his question and shows what waits, what each session was told, rules, decisions and health', async () => {
    const r = await run(repo, 'generate', '');
    assert.match(r.out, /His page: .*josh\.html/);
    const page = readFileSync(join(tmp, 'josh.html'), 'utf8');
    for (const part of [/Generated from ctx at .* ctx wins over this page/, /<h2>Your question<\/h2>/, /<h2>Waiting on you today<\/h2>/,
                        /Waiting on you today<\/h2><ul><li>.*Paint or stain\?/s, /<h2>What each session was told<\/h2>.*D1/s, /<h2>Rules in force<\/h2>/,
                        /<h2>Decisions<\/h2>/, /Guard and gate events, last 7 days: .*B1 denied/]) {
      assert.match(page, part);
    }
    assert.ok(page.indexOf('Your question') < page.indexOf('Waiting on you today'));
  });

  it('if the store can\'t be reached: the cached working set marked STORE UNREACHABLE, his message spooled, B2 failing closed; replayed later with its time', async () => {
    const cfgPath = join(repo, '.claude', 'ctx', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    writeFileSync(cfgPath, JSON.stringify({ ...cfg, door: 'http://127.0.0.1:9/functions/v1/ctx', timeout: 2 }));
    try {
      const s = await run(repo, 'SessionStart', ev('SessionStart', { source: 'startup' }));
      assert.match(ctxOf(s), /^STORE UNREACHABLE .*This is the last working set ctx gave/s);
      assert.match(ctxOf(s), /ctx working set for S3/);
      const p = await run(repo, 'UserPromptSubmit', ev('UserPromptSubmit', { prompt: 'Words while offline.' }));
      assert.match(ctxOf(p), /STORE UNREACHABLE .*spooled/);
      await until(() => existsSync(join(tmp, 'spool', 'spool.jsonl')) && readFileSync(join(tmp, 'spool', 'spool.jsonl'), 'utf8').includes('Words while offline'));
      // His page during the outage keeps what it last showed, under a STORE UNREACHABLE banner.
      await run(repo, 'generate', '');
      const page = readFileSync(join(tmp, 'josh.html'), 'utf8');
      assert.match(page, /id='ctx-unreachable'><b>STORE UNREACHABLE<\/b>/);
      assert.match(page, /<h2>Rules in force<\/h2>/);
      assert.match(denied(await pre('mcp__slack__slack_send_message', { text: 'x' })), /^B2: .*STORE UNREACHABLE: B2 fails closed/);
      assert.match(denied(await pre('Bash', { command: 'git add .' })), /^B1/);   // B1 needs no network
    } finally {
      writeFileSync(cfgPath, JSON.stringify(cfg));
    }
    const r = await run(repo, 'replay', '');
    assert.match(r.out, /^[1-9]\d* sent; 0 left\./);
    const w_ = await rows("select channel, said_at from ctx.words where text = 'Words while offline.'");
    assert.equal(w_[0].channel, 'spool');
    assert.ok(Date.now() - w_[0].said_at.getTime() < 120_000);
  });
});
