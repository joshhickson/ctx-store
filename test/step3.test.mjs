// Build step 3: the store's look-ups for the Claude Code hooks (D2, D3, D4, B6, C2, B3), the generator's data, picks
// shown as picks, the spool's times, and guard events by rule. Called on the door's hook route, as the hooks call
// them, except where a test needs another lane.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler, sha256hex, TOOLS } from '../supabase/functions/ctx/door.ts';
import { world, CC, GROK, ADMIN, add, call, Q, yesFor } from './helpers.mjs';

const KEY = 'ctx_test-claude-code-key-0001';
const GROK_KEY = 'ctx_test-grok-key-0002';
const rule = (extra = {}) => ({
  project: 'TS', text: 'Commit only the files you changed.', reason: 'Other sessions share the repo.',
  scope_projects: ['TS'], review_on: '2027-01-15', ...extra,
});

function dbOf(pg) {
  return { transaction: (fn) => pg.transaction((tx) => fn({ query: (s, p) => tx.query(s, p) })) };
}

describe('Build step 3: the hooks\' look-ups on the door\'s hook route', () => {
  let w, door, ids = {};
  const hook = async (call_, args, session = 'H1', key = KEY) => {
    const res = await door(new Request('http://door.test/functions/v1/ctx/hook', {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-ctx-session': session },
      body: JSON.stringify({ call: call_, args }),
    }));
    return { status: res.status, ...(await res.json()) };
  };
  const json = async (...a) => {
    const r = await hook(...a);
    assert.equal(r.ok, true, r.text ?? r.error);
    return JSON.parse(r.text);
  };

  before(async () => {
    w = await world();
    door = makeHandler(dbOf(w.pg), [
      { label: 'laptop', hash: await sha256hex(KEY), lane_role: 'ctx_claude_code' },
      { label: 'grok', hash: await sha256hex(GROK_KEY), lane_role: 'ctx_grok_bot' },
    ]);
    // A private data source joined to nothing, with his yes to enrol it (asked in CTX, as enrolling is).
    const yes = await yesFor(w.pg, ['PL'], { project: 'CTX', pick: 'Yes' });
    await CC(w.pg, async (tx) => {
      await add(tx, 'project', { id: 'PL', name: 'private library', project_kind: 'data_source', paths: ['C:\\work\\private-library'],
                                 backing_answer: yes, quote: 'Yes', residence: 'local' });
      ids.plRule = (await add(tx, 'rule', rule({ project: 'PL', scope_projects: ['PL'], text: 'never paraphrase me', text_is_his: true,
                                                 quote_word: w.msg, status: 'in_force', reason: 'Its pictures are private.' }))).id;
      ids.tsRule = (await add(tx, 'rule', rule({ text: 'never paraphrase me', text_is_his: true, quote_word: w.msg, status: 'in_force' }))).id;
      // A proposed rule with a path, in conflict with the TS rule: D2 denies a brief that names its path.
      ids.pathRule = (await add(tx, 'rule', rule({ text: 'The library folder may be read by subagents.', status: 'proposed',
                                                   scope_paths: ['C:\\work\\test-shop\\library'] }))).id;
      await add(tx, 'link', { from_id: ids.pathRule, to_id: ids.tsRule, link_kind: 'conflicts' });
      ids.src = (await add(tx, 'source', { project: 'TS', path: 'C:\\work\\test-shop\\redesign-1.png', status: 'live',
                                           pointer: 'live on the website', saved_copy: 'C:\\backup\\redesign-1.png' })).id;
      ids.dec = (await add(tx, 'decision', { project: 'TS', text: 'Redesign 1 is the approved design.' })).id;
      await add(tx, 'link', { from_id: ids.src, to_id: ids.dec, link_kind: 'evidence' });
      ids.frozen = (await add(tx, 'source', { project: 'TS', path: 'C:\\work\\test-shop\\SESSION-STATE.md', status: 'frozen',
                                              pointer: 'ctx' })).id;
      ids.undef = (await add(tx, 'term', { project: 'TS', term: 'messy' })).id;
      ids.renovation = (await add(tx, 'term', { project: 'TS', term: 'renovation', status: 'defined', quote: 'do a renovation',
                                             quote_word: w.msg, other_names: ['the rebuild'] })).id;
      ids.reserved = (await add(tx, 'rule', rule({ text: 'Adding proposed rows to records waits for his go.', rule_kind: 'reserved',
                                                   action: 'add proposed rows to records', status: 'proposed' }))).id;
      ids.task = (await add(tx, 'task', { project: 'TS', title: 'Spring catalogue', owner: 'claude-code' })).id;
      ids.kitSrc = (await add(tx, 'source', { project: 'TS', path: 'C:\\work\\test-shop\\kit\\RUNBOOK.md', status: 'live',
                                              saved_copy: 'git' })).id;
      await add(tx, 'link', { from_id: ids.task, to_id: ids.kitSrc, link_kind: 'depends_on' });
    });
  });

  it('session_map gives the hooks what they keep on the computer', async () => {
    const m = await json('session_map', { project: 'TS' });
    assert.equal(m.project.id, 'TS');
    assert.deepEqual(m.projects.map((p) => p.id), ['CN', 'CTX', 'PL', 'TS']);
    assert.ok(m.sources.some((s) => s.id === ids.src));
    assert.deepEqual(m.rule_paths.map((r) => r.id), [ids.pathRule]);
    assert.ok(m.terms.some((t) => t.term === 'messy' && t.status === 'undefined'));
    assert.deepEqual(m.frozen, [{ path: 'C:\\work\\test-shop\\SESSION-STATE.md', status: 'frozen', pointer: 'ctx' }]);
    assert.deepEqual(m.reserved, []);   // proposed, not in force
  });

  it('D3: a path in another project brings that project\'s rules; a private source says so; an artifact gives its status and links', async () => {
    const r = await json('path_context', { project: 'TS', paths: ['c:/work/private-library/board1/a.jpg', 'C:\\work\\test-shop\\redesign-1.png'] });
    assert.match(r.text, /PATH c:\/work\/private-library\/board1\/a\.jpg belongs to PL \(private library, kind data_source/);
    assert.match(r.text, /PRIVATE SOURCE PL/);
    assert.match(r.text, new RegExp(`RULE ${ids.plRule} \\(his words\\)`));
    assert.match(r.text, new RegExp(`ARTIFACT ${ids.src} \\(live, project TS\\).*live on the website.*${ids.dec}, decision \\(proposed\\): Redesign 1`));
    assert.deepEqual(r.deny, []);
    const own = await json('path_context', { project: 'TS', paths: ['C:\\work\\test-shop\\src\\main.py'] });
    assert.equal(own.text, '');   // its own project's paths bring nothing: D1 already gave its rules
    const given = await CC(w.pg, (tx) => call(tx, 'select ctx.what_was_given($1)', ['H1']));
    assert.match(given, /D3 for TS: \d+ characters; gave \d+ records/);
  });

  it('D2: a brief naming a path whose rule is in conflict is denied, with the reason; otherwise the subagent gets the rules, terms and his words', async () => {
    const bad = await json('brief_context', { project: 'TS', text: 'Read C:\\work\\test-shop\\library and summarise it.',
                                              paths: ['C:\\work\\test-shop\\library'] });
    assert.equal(bad.deny.length, 1);
    assert.match(bad.deny[0], new RegExp(`${ids.pathRule} covers .* is in conflict with ${ids.tsRule}`));
    const ok = await json('brief_context', { project: 'TS', text: 'Plan the renovation on the messy notes; check PL too.', paths: [] });
    assert.deepEqual(ok.deny, []);
    for (const part of [new RegExp(`RULE ${ids.tsRule}`), /TERM "renovation" .*his definition: "do a renovation"/,
                        /TERM "messy" .*he has not defined it/, /PROJECT PL named in the brief/, /HIS WORDS TS-W-\d+ .*shortcut/,
                        /whatever the brief says/]) {
      assert.match(ok.text, part);
    }
    const small = await json('brief_context', { project: 'TS', text: 'renovation messy', paths: [], budget: 1500 });
    assert.ok(small.text.length <= 1500);
  });

  it('D4: his earlier words that match, his terms (an undefined one flagged), changes by other sessions since this one synced, and rule words', async () => {
    await hook('start_here', { project: 'TS' }, 'H4');          // H4's sync point
    await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Pour the base first.' }), { session: 'OTHER' });
    const cap = await hook('capture', { project: 'TS', text: 'Never make it messy; a renovation, not a shortcut.', source_kind: 'message' }, 'H4');
    const me = /TS-W-\d+/.exec(cap.text)[0];
    const r = await hook('prompt_context', { project: 'TS', text: 'Never make it messy; a renovation, not a shortcut.', exclude: me }, 'H4');
    assert.equal(r.ok, true);
    for (const part of [/^ctx, with his message \(D4/, /UNDEFINED "messy"/, /TERM "renovation" .*he also calls it the rebuild/,
                        /HIS WORDS TS-W-\d+ .*shortcut, do a renovation/, /CHANGED TS-D-\d+ .*session OTHER.*Pour the base first/,
                        new RegExp(`record it with add_rule.*quote_word ${me}`)]) {
      assert.match(r.text, part);
    }
    assert.doesNotMatch(r.text, new RegExp(`${me} `));          // not his own new message
    const again = await hook('prompt_context', { project: 'TS', text: 'ok' }, 'H4');
    assert.doesNotMatch(again.text, /CHANGED/);                   // synced: nothing new since
  });

  it('B6: the sources to read again are the protocol sources and those of the tasks the latest turn log names', async () => {
    await CC(w.pg, (tx) => add(tx, 'turn', { project: 'TS', what_happened: `Worked on ${ids.task}.`, next: 'Print.' }), { session: 'H6' });
    const r = await json('sources_for', { project: 'TS' }, 'H6');
    assert.deepEqual(r.tasks, [{ task: ids.task, paths: ['C:\\work\\test-shop\\kit\\RUNBOOK.md'] }]);
    assert.deepEqual(r.protocol, []);
  });

  it('C2 and B3: id_states says whether a question is answered, and with what', async () => {
    const r = await json('id_states', { ids: [w.tsQ, w.enrolQ, 'TS-Q-9999'] });
    assert.equal(r[w.tsQ].status, 'answered');
    assert.equal(r[w.tsQ].said, 'Yes');
    assert.equal(r['TS-Q-9999'].missing, true);
  });

  it('his picks show as picks: a survey answer, a capture tagged "picked", and an older one a pick_label note is about', async () => {
    const tagged = /TS-W-\d+/.exec((await hook('capture', { project: 'TS', text: 'Yes, start the test', source_kind: 'source_line',
      source_ref: 'notes.md item 46', said_at: '2026-11-25T08:02:00-08:00', tags: ['picked'] })).text)[0];
    const old = /TS-W-\d+/.exec((await hook('capture', { project: 'TS', text: 'Yes, do that first (Recommended)', source_kind: 'source_line',
      source_ref: 'item 44' })).text)[0];
    await CC(w.pg, async (tx) => {
      const n = await add(tx, 'note', { project: 'TS', text: `${old} is the text of an option he picked; a session wrote it.`, tags: ['pick_label'] });
      await add(tx, 'link', { from_id: n.id, to_id: old, link_kind: 'about' });
    });
    for (const id of [w.tsPick, tagged, old]) {
      assert.match(await ADMIN(w.pg, (tx) => call(tx, 'select ctx.describe($1)', [id])), /his pick of an option a session wrote/);
    }
    assert.match(await ADMIN(w.pg, (tx) => call(tx, 'select ctx.describe($1)', [w.msg])), /, his words \(/);
    // A pick_label note can't relabel a message of his that the hooks captured.
    await CC(w.pg, async (tx) => {
      const n = await add(tx, 'note', { project: 'TS', text: 'A try at relabelling his message.', tags: ['pick_label'] });
      await add(tx, 'link', { from_id: n.id, to_id: w.msg, link_kind: 'about' });
    });
    assert.match(await ADMIN(w.pg, (tx) => call(tx, 'select ctx.describe($1)', [w.msg])), /, his words \(/);
    const set = await CC(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['TS']));
    assert.match(set, new RegExp(`HIS PICK ${old} .*\\(the text of an option a session wrote; he picked it\\)`));
    assert.match(await CC(w.pg, (tx) => call(tx, 'select ctx.words_about($1)', ['first'])), /HIS PICK/);
  });

  it('the spool: a message replayed later keeps the hook\'s time, never a future one or one over 30 days old', async () => {
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const r = await hook('capture', { project: 'TS', text: 'Spooled words.', source_kind: 'message', channel: 'spool', said_at: at });
    const id = /TS-W-\d+/.exec(r.text)[0];
    const kept = (await w.pg.query('select said_at from ctx.words where id = $1', [id])).rows[0].said_at;
    assert.equal(kept.toISOString(), at);
    const future = await hook('capture', { project: 'TS', text: 'From the future.', source_kind: 'message', channel: 'spool',
                                           said_at: new Date(Date.now() + 3_600_000).toISOString() });
    assert.equal(future.code, 'V6');
    const stale = await hook('capture', { project: 'TS', text: 'Too old.', source_kind: 'message', channel: 'spool',
                                          said_at: new Date(Date.now() - 40 * 86_400_000).toISOString() });
    assert.equal(stale.code, 'V6');
    const plain = /TS-W-\d+/.exec((await hook('capture', { project: 'TS', text: 'Not spooled.', source_kind: 'message', said_at: at })).text)[0];
    const now = (await w.pg.query('select said_at from ctx.words where id = $1', [plain])).rows[0].said_at;
    assert.ok(Date.now() - now.getTime() < 60_000);              // not spooled: the store's clock
  });

  it('guard events are logged by rule; only a lane with the hook route logs them', async () => {
    const r = await hook('log_guard', { project: 'TS', rule: 'B1', outcome: 'denied', tool: 'Bash', detail: 'git add -A' });
    assert.match(r.text, /Logged guard event \d+/);
    const bad = await hook('log_guard', { rule: 'B9', outcome: 'denied' });
    assert.equal(bad.ok, false);
    await assert.rejects(GROK(w.pg, (tx) => call(tx, "select ctx.log_guard('TS', 'B1', 'denied', 'x', 'y')")), /permission denied/);
    assert.equal((await hook('log_guard', { rule: 'B1', outcome: 'denied' }, 'G', GROK_KEY)).status, 403);
  });

  it('view_data gives the generator his page\'s data and one project\'s AGENTS.md data', async () => {
    const page = await json('view_data', {});
    assert.ok(page.projects.length >= 4);
    assert.ok(page.rules.some((r) => r.id === ids.tsRule && r.his && /RULE/.test(r.line)));
    assert.ok(page.guards.some((g) => g.rule === 'B1' && g.n >= 1));
    assert.ok(page.deliveries.some((d) => d.hook === 'D1'));
    const tg = await json('view_data', { project: 'TS' });
    assert.ok(tg.rules.every((r) => r.scope_projects.includes('TS') || r.scope_projects.includes('all')));
    assert.ok(tg.decisions.some((d) => d.id === ids.dec));
    assert.ok(!tg.rules.some((r) => r.id === ids.plRule));
  });

  it('an approval card carries its check and his words, picks labelled as picks', async () => {
    const chk = await CC(w.pg, (tx) => add(tx, 'check', { target_id: ids.dec, what_checked: 'the draft', against_what: 'his words',
                                                          against_words: [w.msg, w.tsPick], verdict: 'pass' }), { session: 'CHECKER' });
    await CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'TS', text: 'Publish redesign 1?', options: ['Publish', 'Wait'],
      deciding_facts: 'It is approved.', qtype: 'approval', action: 'push main test-shop-site', approve_option: 'Publish',
      check_id: chk.id })));
    const tg = await json('view_data', { project: 'TS' });
    const card = tg.questions.find((q) => q.qtype === 'approval');
    assert.equal(card.check.id, chk.id);
    const pick = Object.fromEntries(card.check.against_words.map((x) => [x.id, x.pick]));
    assert.deepEqual(pick, { [w.msg]: false, [w.tsPick]: true });
  });

  it('the look-ups are on the hook route only; agents\' MCP tools are unchanged', () => {
    assert.ok(!('session_map' in TOOLS) && !('view_data' in TOOLS) && !('log_guard' in TOOLS));
  });
});
