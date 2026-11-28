// Each write check refuses its bad write (plan B 1.10, step 2), and lets the good one through.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { world, CC, GROK, CHAT, ADMIN, add, upd, ans, call, refused, Q, yesFor } from './helpers.mjs';

const rule = (extra = {}) => ({
  project: 'TS', text: 'Commit only the files you changed.', reason: 'Other sessions share the repo.',
  scope_projects: ['TS'], review_on: '2027-01-15', ...extra,
});
const status = async (pg, home, id) => (await pg.query(`select status from ctx.${home} where id = $1`, [id])).rows[0].status;

describe('V1: his words are verbatim', () => {
  let w;
  before(async () => { w = await world(); });

  it('refuses a rule marked as his words that is not in his message', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ text: 'Never paraphrase him.', text_is_his: true, quote_word: w.msg }))),
      'V1', /not found word for word/);
  });
  it('accepts his words quoted exactly, and lets them be in force', async () => {
    const r = await CC(w.pg, (tx) => add(tx, 'rule', rule({ text: 'never paraphrase me', text_is_his: true, quote_word: w.msg, status: 'in_force' })));
    assert.match(r.id, /^TS-R-\d{4}$/);
  });
  it('matches whole words only: a dropped qualifier is not his words', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ text: 'ever paraphrase me', text_is_his: true, quote_word: w.msg }))), 'V1');
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ text: 'need overh', text_is_his: true, quote_word: w.msg }))), 'V1');
  });
  it('refuses a quote with "..." unless the cut text is listed', async () => {
    const d = { project: 'TS', text: 'A renovation, not a shortcut.', status: 'his', quote: "Skip the shortcut ... never paraphrase me", quote_word: w.msg };
    await refused(CC(w.pg, (tx) => add(tx, 'decision', d)), 'V1', /cut text/);
    await refused(CC(w.pg, (tx) => add(tx, 'decision', { ...d, quote_cuts: ['take a detour.'] })), 'V1', /cut text put back/);
    const ok = await CC(w.pg, (tx) => add(tx, 'decision', {
      ...d, quote_cuts: [', do a renovation. Keep every rule with its reason, and'],
    }));
    assert.match(ok.id, /^TS-D-/);
  });
  it('accepts a "..." that is his own, quoted exactly', async () => {
    const said = await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: "I don't know... maybe oak.", source_kind: 'message' }), { route: 'hook' });
    await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Oak, perhaps.', status: 'his', quote: "I don't know... maybe oak.", quote_word: said.id }));
  });
  it('refuses his words written by a session; only scripts on the hook route capture them', async () => {
    for (const source_kind of ['message', 'survey_answer', 'source_line']) {
      await refused(CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Approve', source_kind, source_ref: 'made-up.md:1' })),
        'V1', /captured by scripts/);
    }
    await refused(CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Approve', source_kind: 'instruction_to_agent' })),
      'V1', /captures his words with its hooks/);
    const ok = await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Ship it today.', source_kind: 'message' }), { route: 'hook' });
    assert.match(ok.id, /^TS-W-/);
  });
  it('refuses a migrated source line with no source', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'words', { project: 'CN', text: 'Go, this way', source_kind: 'source_line' }), { route: 'hook' }),
      'V1', /source_ref/);
  });
  it('refuses a pick that is not an option, or not in his captured words', async () => {
    const q = await CC(w.pg, (tx) => add(tx, 'question', Q({
      project: 'TS', text: 'Which base for the print?', options: ['Oak', 'No base'], deciding_facts: 'Both are in stock.',
    })));
    const now = await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Now', source_kind: 'survey_answer' }), { route: 'hook' });
    await refused(CC(w.pg, (tx) => ans(tx, q.id, { option: 'Maple', quote_word: w.msg })), 'V1', /not one of/);
    await refused(CC(w.pg, (tx) => ans(tx, q.id, { option: 'Oak', quote_word: w.msg })), 'V1', /survey answer/);
    const loose = await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Do not pick Oak yet', source_kind: 'survey_answer' }), { route: 'hook' });
    await refused(CC(w.pg, (tx) => ans(tx, q.id, { option: 'Oak', quote_word: loose.id })), 'V1', /exactly that option/);
    await refused(CC(w.pg, (tx) => ans(tx, q.id, { option: 'No base', quote_word: now.id })), 'V1');
  });
  it('refuses a definition of his term that he did not say', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'term', {
      project: 'TS', term: 'renovation', status: 'defined', quote: 'a full rebuild', quote_word: w.msg,
    })), 'V1');
  });
});

describe('V2: status needs backing', () => {
  let w;
  before(async () => { w = await world(); });

  it('refuses a decision marked his with no answer or quote', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'The base is oak.', status: 'his' })), 'V2');
    await refused(CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'The base is oak.', status: 'his', backing_answer: 'TS-A-0999', quote: 'Yes' })),
      'V2', /not one of his recorded answers/);
  });
  it('accepts a decision marked his with his yes to a question about it, quoting what he said', async () => {
    const d = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Keep the trial rules.' }));
    const yes = await yesFor(w.pg, [d.id]);
    await refused(CC(w.pg, (tx) => upd(tx, d.id, 1, { status: 'his', backing_answer: yes })), 'V2', /quote what he said/);
    await refused(CC(w.pg, (tx) => upd(tx, d.id, 1, { status: 'his', backing_answer: yes, quote: 'No' })), 'V1');
    const ok = await CC(w.pg, (tx) => upd(tx, d.id, 1, { status: 'his', backing_answer: yes, quote: 'Yes' }));
    assert.equal(ok.version, 2);
  });
  it('refuses his answer as backing when it is about another record, in another project, or not his yes', async () => {
    const d1 = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Ship the site today.' }));
    const d2 = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Pour the candles.' }));
    const yes1 = await yesFor(w.pg, [d1.id]);
    await refused(CC(w.pg, (tx) => upd(tx, d2.id, 1, { status: 'his', backing_answer: yes1, quote: 'Yes' })), 'V2', /not about/);
    const no2 = await yesFor(w.pg, [d2.id], { pick: 'No' });
    await refused(CC(w.pg, (tx) => upd(tx, d2.id, 1, { status: 'his', backing_answer: no2, quote: 'No' })), 'V2', /approving option/);
    const cd = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'CN', text: 'Ship the site today.' }));
    await refused(CC(w.pg, (tx) => upd(tx, cd.id, 1, { status: 'his', backing_answer: yes1, quote: 'Yes' })), 'V2', /answers a question in TS, not in CN/);
  });
  it('keeps a session\'s own decision "proposed" unless it quotes his delegation and names the item', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Use oak.', status: 'decided' })), 'V2', /delegation_item/);
    await refused(CC(w.pg, (tx) => add(tx, 'decision', {
      project: 'TS', text: 'Use oak.', status: 'decided', delegation_item: 'the base', quote: 'pick whatever you like', quote_word: w.msg,
    })), 'V1');
    const ok = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Use oak.' }));
    assert.equal(await status(w.pg, 'decisions', ok.id), 'proposed');
  });
  it('holds a session-written rule as proposed until his yes', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ status: 'in_force' }))), 'V2', /his yes/);
    const p = await CC(w.pg, (tx) => add(tx, 'rule', rule()));
    const yes = await yesFor(w.pg, [p.id]);
    const r = await CC(w.pg, (tx) => upd(tx, p.id, 1, { status: 'in_force', backing_answer: yes, quote: 'Yes' }));
    assert.equal(r.version, 2);
  });
  it('refuses enrolling a project without his yes', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'project', { id: 'BL', name: 'test-shop-tools' })), 'V2', /his yes/);
  });
  it('refuses marking a question answered without his recorded answer', async () => {
    const q = await CC(w.pg, (tx) => add(tx, 'question', Q({
      project: 'TS', text: 'Pour in soy or beeswax?', options: ['Soy', 'Beeswax'], deciding_facts: 'Beeswax survives a hot car.',
    })));
    await refused(CC(w.pg, (tx) => upd(tx, q.id, 1, { status: 'answered' })), 'V2', /recorded answer/);
  });
  it('makes every new version carry its own backing: his yes covers the version it was given for', async () => {
    const d = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Keep the trial rules.' }));
    const yes = await yesFor(w.pg, [d.id]);
    await CC(w.pg, (tx) => upd(tx, d.id, 1, { status: 'his', backing_answer: yes, quote: 'Yes' }));
    await refused(CC(w.pg, (tx) => upd(tx, d.id, 2, { text: 'Drop the trial rules.' })), 'V2', /his yes/);
    await refused(CC(w.pg, (tx) => upd(tx, d.id, 2, { status: 'superseded' })), 'V2', /his yes/);
    await refused(CC(w.pg, (tx) => upd(tx, d.id, 2, { status: 'superseded', backing_answer: yes, quote: 'Yes' })), 'V2', /earlier version/);
    const again = await yesFor(w.pg, [d.id]);
    const sup = await CC(w.pg, (tx) => upd(tx, d.id, 2, { status: 'superseded', backing_answer: again, quote: 'Yes' }));
    assert.equal(sup.version, 3);
    await refused(CC(w.pg, (tx) => upd(tx, 'TS', 1, { residence: 'local' })), 'V2', /his yes/);
    await refused(CC(w.pg, (tx) => upd(tx, 'TS', 1, { status: 'frozen', backing_answer: w.yes, quote: 'Yes, both' })), 'V2', /earlier version/);
  });
  it('refuses changing or ending a rule in force without his yes to a question about that rule', async () => {
    const r = await CC(w.pg, (tx) => add(tx, 'rule', rule({ text: 'never paraphrase me', text_is_his: true, quote_word: w.msg, status: 'in_force' })));
    await refused(CC(w.pg, (tx) => upd(tx, r.id, 1, { status: 'ended' })), 'V2', /rule in force/);
    await refused(CC(w.pg, (tx) => upd(tx, r.id, 1, { scope_paths: ['C:\\work\\test-shop\\cad'] })), 'V2', /rule in force/);
    const other = await yesFor(w.pg, ['TS-T-0099']);
    await refused(CC(w.pg, (tx) => upd(tx, r.id, 1, { status: 'ended', backing_answer: other, quote: 'Yes' })), 'V2', /not about/);
    const yes = await yesFor(w.pg, [r.id]);
    const ended = await CC(w.pg, (tx) => upd(tx, r.id, 1, { status: 'ended', backing_answer: yes, quote: 'Yes' }));
    assert.equal(ended.version, 2);
  });
});

describe('V3: a rule has a reason, a scope, and an end or review date', () => {
  let w;
  before(async () => { w = await world(); });

  it('refuses a rule with no reason', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ reason: null }))), 'V3', /reason/);
  });
  it('refuses a rule with no scope', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ scope_projects: [] }))), 'V3', /scope/);
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ scope_projects: ['ZZ'] }))), 'V3', /not an enrolled project/);
  });
  it('refuses a rule with no end or review date', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ review_on: null }))), 'V3', /end date|review date/);
  });
  it('accepts a rule with no known reason only with an open "why" question in its project (Y1)', async () => {
    const why = await CC(w.pg, (tx) => add(tx, 'question', {
      project: 'TS', qtype: 'why', text: 'Why keep each commit to one change?', deciding_facts: 'Migration found no reason.',
      why_necessary: 'Whether shared files count turns on it.',
    }));
    const ok = await CC(w.pg, (tx) => add(tx, 'rule', rule({ reason: null, why_question: why.id })));
    assert.match(ok.id, /^TS-R-/);
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ reason: null, why_question: w.tsQ }))), 'V3', /not an open "why" question/);
    const choice = await CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'TS', text: 'Walnut or oak?', options: ['Walnut', 'Oak'], deciding_facts: 'x' })));
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ reason: null, why_question: choice.id }))), 'V3', /"why" question/);
    const cnWhy = await CC(w.pg, (tx) => add(tx, 'question', { project: 'CN', qtype: 'why', text: 'Why the hooks?', deciding_facts: 'x', why_necessary: 'x' }));
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ reason: null, why_question: cnWhy.id }))), 'V3', /in TS/);
  });
  it('refuses a reserved rule that names no action (RQ-191)', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ rule_kind: 'reserved' }))), 'V3', /action/);
    await CC(w.pg, (tx) => add(tx, 'rule', rule({ rule_kind: 'reserved', action: 'add proposed rows to records' })));
    await CC(w.pg, (tx) => add(tx, 'rule', rule({ rule_kind: 'reserved', action: 'push the site to main', text: 'never paraphrase me',
                                                   text_is_his: true, quote_word: w.msg, status: 'in_force' })));
    const held = await CC(w.pg, (tx) => call(tx, 'select ctx.reserved_actions($1)', ['TS']));
    assert.match(held, /^push the site to main \(TS-R-\d{4}\)$/);
  });
});

describe('V4: "done" needs a check from a different session or subagent', () => {
  let w, task;
  before(async () => {
    w = await world();
    task = await CC(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Export the base STL', owner: 'S1' }));
  });

  it('refuses "done" with no check', async () => {
    await refused(CC(w.pg, (tx) => upd(tx, task.id, 1, { status: 'done' })), 'V4');
  });
  it('refuses a check that does not say what was checked and against what', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'check', { target_id: task.id, what_checked: ' ', against_what: 'the plan', verdict: 'pass' }), { session: 'S2' }),
      'V4', /what was checked/);
  });
  it('refuses "done" on the same session\'s own check, or on a failing check', async () => {
    await CC(w.pg, (tx) => add(tx, 'check', { target_id: task.id, what_checked: 'the STL', against_what: 'the plan', verdict: 'pass' }));
    await CC(w.pg, (tx) => add(tx, 'check', { target_id: task.id, what_checked: 'the STL', against_what: 'the plan', verdict: 'fail' }), { session: 'S2' });
    await refused(CC(w.pg, (tx) => upd(tx, task.id, 1, { status: 'done' })), 'V4');
  });
  it('refuses "done" from a writer that names no session, and a check that names none', async () => {
    await refused(CC(w.pg, (tx) => upd(tx, task.id, 1, { status: 'done' }), { session: '' }), 'V4', /named session/);
    const t3 = await CC(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Sand the base', owner: 'S1' }));
    await CC(w.pg, (tx) => add(tx, 'check', { target_id: t3.id, what_checked: 'the base', against_what: 'the plan', verdict: 'pass' }), { session: '' });
    await refused(CC(w.pg, (tx) => upd(tx, t3.id, 1, { status: 'done' })), 'V4', /different session/);
  });
  it('accepts "done" with a passing check from a subagent', async () => {
    const t2 = await CC(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Pour the base', owner: 'S1' }));
    await CC(w.pg, (tx) => add(tx, 'check', { target_id: t2.id, what_checked: 'the pour', against_what: 'mould limits', verdict: 'pass' }), { subagent: 'checker-1' });
    const r = await CC(w.pg, (tx) => upd(tx, t2.id, 1, { status: 'done' }));
    assert.equal(r.version, 2);
  });
  it('accepts "done" with a passing check from another session', async () => {
    await CC(w.pg, (tx) => add(tx, 'check', { target_id: task.id, what_checked: 'the STL', against_what: 'the plan', verdict: 'pass' }), { session: 'S2' });
    const r = await CC(w.pg, (tx) => upd(tx, task.id, 1, { status: 'done' }));
    assert.equal(r.version, 2);
    const later = await CC(w.pg, (tx) => upd(tx, task.id, 2, { detail: 'Exported at 0.1 mm.' }), { session: 'S2' });
    assert.equal(later.version, 3);
  });
});

describe('V5: the store assigns IDs', () => {
  let w;
  before(async () => { w = await world(); });

  it('refuses an ID chosen by the writer', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', { ...rule(), id: 'TS-R-0001' })), 'V5');
  });
  it('numbers each project and kind on its own', async () => {
    const a = await CC(w.pg, (tx) => add(tx, 'idea', { project: 'TS', text: 'A wall map' }));
    const b = await CC(w.pg, (tx) => add(tx, 'idea', { project: 'CN', text: 'A weekly digest' }));
    const c = await CC(w.pg, (tx) => add(tx, 'idea', { project: 'TS', text: 'A candle' }));
    assert.deepEqual([a.id, b.id, c.id], ['TS-I-0001', 'CN-I-0001', 'TS-I-0002']);
  });
  it('keeps old IDs as aliases, finds them, and refuses a clash', async () => {
    const d = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Make the base in walnut.' }));
    const e = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Use the 0.4 mm nozzle.' }));
    await CC(w.pg, (tx) => call(tx, 'select ctx.add_alias($1, $2, $3)', ['ledger', 'D16', d.id]));
    await CC(w.pg, (tx) => call(tx, 'select ctx.add_alias($1, $2, $3)', ['graph', 'D16', e.id]));
    await refused(CC(w.pg, (tx) => call(tx, 'select ctx.add_alias($1, $2, $3)', ['ledger', 'D16', e.id])), 'V5', /already maps/);
    assert.equal(await CC(w.pg, (tx) => call(tx, 'select ctx.resolve($1, $2)', ['graph', 'D16'])), e.id);
  });
  it('refuses a project code already taken', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'project', { id: 'TS', name: 'again', backing_answer: w.yes, quote: 'Yes, both' })), 'V5');
  });
});

describe('V6: the store\'s clock', () => {
  let w;
  before(async () => { w = await world(); });

  it('refuses a time set by the writer', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'idea', { project: 'TS', text: 'x', recorded_at: '2026-01-01T00:00:00Z' })), 'V6');
  });
  it('stamps each record with the server\'s time', async () => {
    const before = Date.now();
    const r = await CC(w.pg, (tx) => add(tx, 'idea', { project: 'TS', text: 'A gift box' }));
    const at = (await w.pg.query('select recorded_at from ctx.ideas where id = $1', [r.id])).rows[0].recorded_at;
    assert.ok(Math.abs(at.getTime() - before) < 60_000);
  });
  it('refuses a clock time in a record\'s text that is later than now, however it is written', async () => {
    for (const t of ['at 2099-01-01 10:00.', 'Checked 2099-03-04T08:00Z.', 'on 2099-11-30 at 9:00 PM', 'by Nov 30, 2099 9:00 PM', 'November 3, 2099, at 07:15', 'on 11/30/2099 09:00']) {
      await refused(CC(w.pg, (tx) => add(tx, 'turn', { project: 'TS', what_happened: `Printed the base ${t}` })), 'V6', undefined);
    }
  });
  it('accepts past clock times, and future dates in date fields', async () => {
    await CC(w.pg, (tx) => add(tx, 'turn', { project: 'TS', what_happened: 'Printed the base at 2026-11-01 10:00, and on Nov 2, 2026 at 9:00 AM.' }));
    await CC(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Spring catalogue', owner: 'josh', due: '2099-01-01T10:00:00-08:00' }));
  });
  it('leaves his own words alone, but refuses a migrated line dated in the future', async () => {
    await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Meet me 2099-01-01 10:00.', source_kind: 'message' }), { route: 'hook' });
    await refused(CC(w.pg, (tx) => add(tx, 'words', {
      project: 'CN', text: 'Go, this way', source_kind: 'source_line', source_ref: 'notes.md:41', said_at: '2099-01-01T00:00:00Z',
    }), { route: 'hook' }), 'V6');
  });
});

describe('V7: privacy filters', () => {
  let w;
  before(async () => { w = await world(); });
  const note = (text) => (tx) => add(tx, 'note', { project: 'TS', text });

  it('refuses keys and tokens', async () => {
    await refused(CC(w.pg, note('Use sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv for it')), 'V7', /key/);
    await refused(CC(w.pg, note('password = hunter2hunter2')), 'V7');
    await refused(CC(w.pg, note('ctx_' + 'A'.repeat(43))), 'V7');
  });
  it('refuses email addresses and phone numbers, except his allowed business addresses', async () => {
    await refused(CC(w.pg, note('Write to buyer@example.com')), 'V7', /email/);
    await refused(CC(w.pg, note('Call (916) 555-0142 after lunch')), 'V7', /phone/);
    await refused(CC(w.pg, note('Call +44 20 7946 0958')), 'V7', /phone/);
    await ADMIN(w.pg, (tx) => tx.query("insert into ctx.v7_allowed_emails values ('shop@example.com', 'test')"));
    await CC(w.pg, note('Orders go to shop@example.com'));
  });
  it('refuses images and binary data', async () => {
    await refused(CC(w.pg, note('data:image/png;base64,iVBORw0KGgo=')), 'V7', /image/);
    await refused(CC(w.pg, note('A'.repeat(250))), 'V7');
  });
  it('refuses his own message when it holds a contact', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'email jo@example.org', source_kind: 'message' }), { route: 'hook' }), 'V7');
  });
  it('lets dates, times, commits, IDs, prices, branch names and counts through', async () => {
    await CC(w.pg, note('At 2026-11-24 19:21, commit 1a2b3c4 closed TS-D-0012 for $12 a month; 1,500,000 tokens; v2.1.277.'));
    await CC(w.pg, note('Branch task-export-the-base-files; budget per token: 1,500,000; password: see the key folder.'));
  });
});

describe('V8: lanes', () => {
  let w;
  before(async () => { w = await world(); });

  it('refuses Grok Bot a rule, a decision, or anything outside Test Shop', async () => {
    await refused(GROK(w.pg, (tx) => add(tx, 'rule', { ...rule(), tags: ['business'] })), 'V8');
    await refused(GROK(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'x', tags: ['business'] })), 'V8');
    await refused(GROK(w.pg, (tx) => add(tx, 'task', { project: 'CN', title: 'x', owner: 'grok', tags: ['business'] })), 'V8');
  });
  it('refuses Grok Bot a task without the business tag, and accepts a business task', async () => {
    await refused(GROK(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Price the candles', owner: 'grok' })), 'V8', /business/);
    const t = await GROK(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Price the candles', owner: 'grok', tags: ['business'] }));
    assert.match(t.id, /^TS-T-/);
  });
  it('lets Grok Bot relay his instructions to it, but not capture his messages on the hook route', async () => {
    await GROK(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Watch the market listings.', source_kind: 'instruction_to_agent', tags: ['business'] }));
    await refused(GROK(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Approve', source_kind: 'message', tags: ['business'] }), { route: 'hook' }),
      'V8', /no hook route/);
  });
  it('lets Grok Bot link only its own tasks to what they serve', async () => {
    const r = await CC(w.pg, (tx) => add(tx, 'rule', rule({ text: 'never paraphrase me', text_is_his: true, quote_word: w.msg, status: 'in_force', scope_projects: ['all'] })));
    const t = await GROK(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Book the market stand', owner: 'grok', tags: ['business'] }));
    const t2 = await GROK(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Write the price cards', owner: 'grok', tags: ['business'] }));
    await refused(GROK(w.pg, (tx) => add(tx, 'link', { from_id: r.id, to_id: 'CN', link_kind: 'applies_to', tags: ['business'] })), 'V8');
    await refused(GROK(w.pg, (tx) => add(tx, 'link', { from_id: t2.id, to_id: t.id, link_kind: 'supersedes', tags: ['business'] })), 'V8', /serve/);
    await GROK(w.pg, (tx) => add(tx, 'link', { from_id: t2.id, to_id: t.id, link_kind: 'serves', tags: ['business'] }));
  });
  it('refuses a Grok Bot draft not marked "brief, not copy"', async () => {
    await refused(GROK(w.pg, (tx) => add(tx, 'note', { project: 'TS', note_type: 'draft', text: 'Market flyer text', tags: ['business'] })), 'V8', /brief, not copy/);
    await GROK(w.pg, (tx) => add(tx, 'note', { project: 'TS', note_type: 'draft', text: 'Market flyer (brief, not copy)', tags: ['business'] }));
  });
  it('refuses Claude chat any write', async () => {
    await refused(CHAT(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'hello' })), 'V8');
  });
  it('lets no lane write a table directly, or call the key check or the audit', async () => {
    await assert.rejects(CC(w.pg, (tx) => tx.query("insert into ctx.ideas_v (id, project, status, text) values ('TS-I-9999', 'TS', 'open', 'x')")), /permission denied/);
    await assert.rejects(GROK(w.pg, (tx) => tx.query('select ctx.audit_run()')), /permission denied/);
  });
  it('shows Grok Bot only Test Shop\'s business records and every-project rules', async () => {
    await CC(w.pg, (tx) => add(tx, 'rule', rule({ text: 'never paraphrase me', text_is_his: true, quote_word: w.msg, status: 'in_force', scope_projects: ['all'] })));
    await CC(w.pg, (tx) => add(tx, 'rule', rule({ text: 'Keep every rule with its reason', text_is_his: true, quote_word: w.msg, status: 'in_force' })));
    const set = await GROK(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['TS']));
    assert.match(set, /never paraphrase me/);
    assert.doesNotMatch(set, /Keep every rule with its reason/);
    assert.doesNotMatch(set, /shortcut/);
    await refused(GROK(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['CN'])), 'input');
  });
  it('keeps records outside Grok Bot\'s lane out of its briefs', async () => {
    const t = await GROK(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'List the market stands', owner: 'grok', tags: ['business'] }));
    const cnNote = await CC(w.pg, (tx) => add(tx, 'note', { project: 'CN', text: 'A note about the research folder.' }));
    await CC(w.pg, async (tx) => {
      await add(tx, 'link', { from_id: t.id, to_id: w.msg, link_kind: 'evidence' });
      await add(tx, 'link', { from_id: t.id, to_id: cnNote.id, link_kind: 'about' });
    });
    const brief = await GROK(w.pg, (tx) => call(tx, 'select ctx.brief_for($1)', [t.id]));
    assert.match(brief, /List the market stands/);
    assert.doesNotMatch(brief, /shortcut|research folder/);
    const full = await CC(w.pg, (tx) => call(tx, 'select ctx.brief_for($1)', [t.id]));
    assert.match(full, /shortcut/);
    assert.match(full, /research folder/);
  });
});

describe('V9: versions; nothing overwritten or deleted', () => {
  let w, idea;
  before(async () => {
    w = await world();
    idea = await CC(w.pg, (tx) => add(tx, 'idea', { project: 'TS', text: 'A wall map' }));
  });

  it('refuses an edit that does not name the current version', async () => {
    await CC(w.pg, (tx) => upd(tx, idea.id, 1, { text: 'A wall map, framed' }));
    await refused(CC(w.pg, (tx) => upd(tx, idea.id, 1, { text: 'A wall map, unframed' })), 'V9', /at version 2/);
    await refused(CC(w.pg, (tx) => upd(tx, idea.id, null, { text: 'x' })), 'V9');
  });
  it('keeps every version, and shows the latest', async () => {
    const all = (await w.pg.query('select version, text from ctx.ideas_v where id = $1 order by version', [idea.id])).rows;
    assert.deepEqual(all.map((r) => r.text), ['A wall map', 'A wall map, framed']);
    assert.equal((await w.pg.query('select text from ctx.ideas where id = $1', [idea.id])).rows[0].text, 'A wall map, framed');
  });
  it('refuses overwriting or deleting, even for the database\'s main user', async () => {
    await refused(ADMIN(w.pg, (tx) => tx.query("update ctx.ideas_v set text = 'x'")), 'V9');
    await refused(ADMIN(w.pg, (tx) => tx.query('delete from ctx.ideas_v')), 'V9');
    await refused(ADMIN(w.pg, (tx) => tx.query('truncate ctx.ideas_v')), 'V9');
  });
  it('refuses editing his words, answers, turn logs and checks', async () => {
    await refused(CC(w.pg, (tx) => upd(tx, w.msg, 1, { text: 'something else' })), 'V9');
    await refused(CC(w.pg, (tx) => upd(tx, w.tsYes, 1, { option: 'No' })), 'V9');
  });
  it('refuses moving a record to another project', async () => {
    await refused(CC(w.pg, (tx) => upd(tx, idea.id, 2, { project: 'CN' })), 'input');
  });
});

describe('The one queue (B3, RQ-333) and approvals (A2, B2)', () => {
  let w, plan;
  before(async () => {
    w = await world();
    plan = await CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', note_type: 'draft', text: 'Next-session prompt for the design session.' }));
  });

  it('refuses a question he already answered, with his answer', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'question', Q({
      project: 'CTX', text: 'Enrol Test Shop (TS) and NOTES (CN) in ctx?', options: ['Yes', 'No'], deciding_facts: 'x',
    }))), 'B3', /Yes, both/);
  });
  it('refuses a question of the same shape unless it says what changed', async () => {
    const q = Q({ project: 'TS', text: 'Run review round 3?', options: ['Yes', 'No'], deciding_facts: 'Round 2 found 4 points.' });
    await CC(w.pg, (tx) => add(tx, 'question', q));
    await refused(CC(w.pg, (tx) => add(tx, 'question', q)), 'B3', /already asks/);
    await refused(CC(w.pg, (tx) => add(tx, 'question', { ...q, text: 'Run review round 4?' })), 'B3', /what_changed/);
    await CC(w.pg, (tx) => add(tx, 'question', { ...q, text: 'Run review round 4?', what_changed: 'Round 3 found 0 points.' }));
  });
  it('refuses a question without the reason it is his, or without a recommended option', async () => {
    const q = { project: 'TS', text: 'Matte or gloss?', options: ['Matte', 'Gloss'], deciding_facts: 'Gloss shows prints.' };
    await refused(CC(w.pg, (tx) => add(tx, 'question', { ...q, recommended: 'Matte' })), 'input', /why_his/);
    await refused(CC(w.pg, (tx) => add(tx, 'question', { ...q, why_his: 'His brand.' })), 'input', /recommended/);
    await refused(CC(w.pg, (tx) => add(tx, 'question', { ...q, why_his: 'His brand.', recommended: 'Satin' })), 'input', /recommended/);
  });
  it('takes at most three new questions a day in a project, unless he asked for more', async () => {
    for (const n of [1, 2, 3]) {
      await CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'CN', text: `Question ${'abc'[n - 1]} for the folder?`, options: ['Yes', 'No'], deciding_facts: 'x' })));
    }
    await refused(CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'CN', text: 'A fourth question today?', options: ['Yes', 'No'], deciding_facts: 'x' }))),
      'cap', /3 new questions/);
  });
  it('takes any number of questions a day where the cap is off (null), and turns the cap back on with a number', async () => {
    // The owner's choice (2026-11-26): keep the cap, but off unless a project sets a number.
    const ask = (letter) => CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'OFF', text: `Off question ${letter}?`, options: ['Yes', 'No'], deciding_facts: 'x' })));
    const cap = async () => (await w.pg.query("select question_cap from ctx.projects where id = 'OFF'")).rows[0].question_cap;
    const enrol = await yesFor(w.pg, ['OFF'], { project: 'CTX', pick: 'Yes' });
    await CC(w.pg, (tx) => add(tx, 'project', { id: 'OFF', name: 'Cap off', backing_answer: enrol, quote: 'Yes' }));
    assert.equal(await cap(), null);                                     // a new project starts with the cap off
    for (const n of 'abcde') await ask(n);                               // five, and the next yes makes six
    const on = await yesFor(w.pg, ['OFF'], { project: 'OFF', pick: 'Yes' });
    await CC(w.pg, (tx) => upd(tx, 'OFF', 1, { question_cap: 8, backing_answer: on, quote: 'Yes' }));
    assert.equal(await cap(), 8);
    await ask('g');                                                      // seven
    const off = await yesFor(w.pg, ['OFF'], { project: 'OFF', pick: 'Yes' });   // eight: at the cap
    await refused(ask('h'), 'cap', /8 new questions/);
    await CC(w.pg, (tx) => upd(tx, 'OFF', 2, { question_cap: null, backing_answer: off, quote: 'Yes' }));
    assert.equal(await cap(), null);
    await ask('h');                                                      // off again: taken
    const zero = await yesFor(w.pg, ['OFF'], { project: 'OFF', pick: 'Yes' });
    await assert.rejects(CC(w.pg, (tx) => upd(tx, 'OFF', 3, { question_cap: 0, backing_answer: zero, quote: 'Yes' })), /question_cap/);
  });
  it('refuses editing a question after it is asked', async () => {
    const q = await CC(w.pg, (tx) => add(tx, 'question', Q({ project: 'TS', text: 'Paint the edges?', options: ['Yes', 'No'], deciding_facts: 'x' })));
    await refused(CC(w.pg, (tx) => upd(tx, q.id, 1, { text: 'Paint everything?' })), 'B3', /not edited/);
    await CC(w.pg, (tx) => upd(tx, q.id, 1, { status: 'withdrawn' }));
  });
  it('refuses an approval with no check, a check by the asking session, or a check not set against his words; then approves only that exact action', async () => {
    const action = 'start the design session with TS-N-0001';
    const appr = (check_id) => Q({
      project: 'TS', qtype: 'approval', text: 'Send the next-session prompt?', options: ['Approve', 'Not yet'],
      deciding_facts: 'The draft is TS-N-0001.', action, approve_option: 'Approve', check_id,
    });
    await refused(CC(w.pg, (tx) => add(tx, 'question', appr(null))), 'A2', /check_id/);
    const own = await CC(w.pg, (tx) => add(tx, 'check', { target_id: plan.id, what_checked: 'the draft', against_what: 'his words', against_words: [w.msg], verdict: 'pass' }));
    await refused(CC(w.pg, (tx) => add(tx, 'question', appr(own.id))), 'A2', /another session/);
    const bare = await CC(w.pg, (tx) => add(tx, 'check', { target_id: plan.id, what_checked: 'the draft', against_what: 'the plan', verdict: 'pass' }), { session: 'S9' });
    await refused(CC(w.pg, (tx) => add(tx, 'question', appr(bare.id))), 'A2', /against_words/);
    const good = await CC(w.pg, (tx) => add(tx, 'check', { target_id: plan.id, what_checked: 'the draft', against_what: 'his 19:51 words', against_words: [w.msg], verdict: 'fail' }), { session: 'S9' });
    const q = await CC(w.pg, (tx) => add(tx, 'question', appr(good.id)));
    assert.equal((await CC(w.pg, (tx) => call(tx, 'select ctx.approval_for($1, $2)', ['TS', action]))).approved, false);
    const pick = await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Approve', source_kind: 'survey_answer' }), { route: 'hook' });
    await CC(w.pg, (tx) => ans(tx, q.id, { option: 'Approve', quote_word: pick.id }));
    assert.equal((await CC(w.pg, (tx) => call(tx, 'select ctx.approval_for($1, $2)', ['TS', action]))).approved, true);
    assert.equal((await CC(w.pg, (tx) => call(tx, 'select ctx.approval_for($1, $2)', ['TS', action + ' now']))).approved, false);
    const cur = (await w.pg.query('select version from ctx.questions where id = $1', [q.id])).rows[0].version;
    await refused(CC(w.pg, (tx) => upd(tx, q.id, cur, { action: 'git push --force origin main' })), 'B3', /not edited/);
    assert.equal((await CC(w.pg, (tx) => call(tx, 'select ctx.approval_for($1, $2)', ['TS', 'git push --force origin main']))).approved, false);
  });
});

describe('The daily audit, and Y1', () => {
  let w, res;
  before(async () => {
    w = await world();
    await CC(w.pg, async (tx) => {
      const t = await add(tx, 'task', { project: 'TS', title: 'Order walnut', owner: 'josh' });
      await add(tx, 'note', { project: 'TS', text: 'We decided to always print at 0.2 mm.' });
      await add(tx, 'rule', rule({ text: 'Keep every rule with its reason', text_is_his: true, quote_word: w.msg, status: 'in_force', review_on: '2026-11-30' }));
      await add(tx, 'source', { project: 'TS', path: 'C:\\Downloads\\review.pdf' });
      await add(tx, 'turn', { project: 'TS', what_happened: `Ordered the walnut: ${t.id} is done.` });
    });
    await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: "Let's go with walnut for the base.", source_kind: 'message' }), { route: 'hook' });
    await CC(w.pg, (tx) => call(tx, 'select ctx.log_refusal($1, $2, $3)', ['add_rule', 'V3', 'V3: test']));
    res = await ADMIN(w.pg, (tx) => call(tx, "select ctx.audit_run(now() + interval '8 days')"));
  });

  it('flags idle tasks, rules past review, notes with rule words, unlinked decisions of his, sources with no copy, turn logs that contradict a status, and refusals', async () => {
    const codes = (await w.pg.query('select code, record_id from ctx.audit_findings where run_id = $1', [res.run])).rows;
    const has = (code) => codes.some((c) => c.code === code);
    for (const code of ['idle_task', 'past_review', 'note_rule_words', 'unlinked_words', 'no_saved_copy', 'turn_says_done']) {
      assert.ok(has(code), `no ${code} finding in ${JSON.stringify(codes)}`);
    }
    assert.ok(!codes.some((c) => c.code === 'unlinked_words' && c.record_id === w.msg), 'a quoted message is linked, not flagged');
    const now = await ADMIN(w.pg, (tx) => call(tx, 'select ctx.audit_run()'));
    const counted = (await w.pg.query("select detail from ctx.audit_findings where run_id = $1 and code = 'refusals'", [now.run])).rows;
    assert.match(counted[0].detail, /1 writes refused by V3 in the last day/);
  });
  it('asks no "why" for his picks without a reason (his why rule), and keeps them marked "no reason given"', async () => {
    assert.equal(res.why_questions, 0);
    const notes = (await w.pg.query('select reason_note from ctx.answers where id = $1', [w.tsYes])).rows[0];
    assert.equal(notes.reason_note, 'no reason given');
  });
  it('hands the findings to the next session in that project', async () => {
    await ADMIN(w.pg, (tx) => call(tx, "select ctx.audit_run(now() + interval '8 days')"));
    const set = await CC(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['TS']), { session: 'S7' });
    assert.match(set, /AUDIT unlinked_words/);
  });
});

describe('His rule for "why?" questions (the why rule), as a session reads it, with plan B\'s way as the fallback', () => {
  let w;
  before(async () => { w = await world(); });
  const his = (extra = {}) => rule({ text: 'never paraphrase me', text_is_his: true, quote_word: w.msg, status: 'in_force', reason: null, ...extra });

  it('still makes a session give its own rule a reason; the why rule spares him, not sessions', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ reason: null, reason_needed: false }))), 'V3', /session's own rule needs its reason/);
  });
  it('keeps a rule of his with no reason, marked "no reason given", unless its reason is needed for clarification', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'rule', his())), 'V3', /needed for clarification/);
    await refused(CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: true }))), 'V3', /why/);
    const ok = await CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: false, scope_projects: ['all'] })));
    const set = await CC(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['TS']));
    assert.match(set, new RegExp(`RULE ${ok.id} \\(his words\\): never paraphrase me \\| why: no reason given`));
    assert.equal((await ADMIN(w.pg, (tx) => call(tx, 'select ctx.audit_run()'))).why_questions, 0);
    w.allRule = ok.id;
  });
  it('asks a "why" question only with what is necessary for clarification, and marks only his picks "no reason given"', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'question', { project: 'TS', qtype: 'why', text: 'Why oak?', deciding_facts: 'x' })), 'input', /why_necessary/);
    const why = await CC(w.pg, (tx) => add(tx, 'question', { project: 'TS', qtype: 'why', text: 'Why oak?', deciding_facts: 'x', why_necessary: 'The walnut order depends on it.' }));
    const said = await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'It matches the frame.', source_kind: 'message' }), { route: 'hook' });
    const a = await CC(w.pg, (tx) => ans(tx, why.id, { quote: 'It matches the frame.', quote_word: said.id }));
    assert.equal((await w.pg.query('select reason_note from ctx.answers where id = $1', [a.id])).rows[0].reason_note, null);
    assert.equal((await w.pg.query('select reason_note from ctx.answers where id = $1', [w.tsYes])).rows[0].reason_note, 'no reason given');
  });
  it('needs a claim another session checked to fall back; one session\'s word is not enough', async () => {
    const claim = await CC(w.pg, (tx) => add(tx, 'claim', { project: 'TS', text: 'Report R-0099 traces a wrong print to a pick kept without its reason.', tags: ['contextual_debt'] }));
    await refused(CC(w.pg, (tx) => call(tx, 'select ctx.why_fallback($1, $2, $3)', ['TS', claim.id, 'x'])), 'V4', /checked/);
    await refused(GROK(w.pg, (tx) => call(tx, 'select ctx.why_fallback($1, $2, $3)', ['TS', claim.id, 'x'])), 'V8');
    w.claim = claim.id;
    const kettle = await CC(w.pg, (tx) => add(tx, 'claim', { project: 'TS', text: 'The kettle was slow today.' }));
    await CC(w.pg, (tx) => add(tx, 'check', { target_id: kettle.id, what_checked: 'the kettle', against_what: 'a timer', verdict: 'pass' }), { session: 'S2' });
    await CC(w.pg, (tx) => upd(tx, kettle.id, 1, { status: 'checked' }));
    await refused(CC(w.pg, (tx) => call(tx, 'select ctx.why_fallback($1, $2, $3)', ['TS', kettle.id, 'x'])), 'V4', /contextual_debt/);
    w.earlyYes = await yesFor(w.pg, ['fallback:TS']);
  });
  it('lets the audit fall a project back from a checked claim linked to a choice kept without its reason, reaching his every-project rules, and tells him', async () => {
    await CC(w.pg, (tx) => add(tx, 'link', { from_id: w.claim, to_id: w.tsYes, link_kind: 'about' }));
    await CC(w.pg, (tx) => add(tx, 'check', { target_id: w.claim, what_checked: 'the report', against_what: 'the transcript', verdict: 'pass' }), { session: 'S2' });
    await CC(w.pg, (tx) => upd(tx, w.claim, 1, { status: 'checked' }));
    const run = await ADMIN(w.pg, (tx) => call(tx, 'select ctx.audit_run()'));
    assert.equal(run.fell_back, 1);
    assert.equal(run.why_questions, 3, 'his two TS picks without a reason, and his every-project rule');
    const whys = (await w.pg.query("select why_for from ctx.questions where qtype = 'why' and why_for is not null order by why_for")).rows.map((r) => r.why_for);
    assert.deepEqual(whys.sort(), [w.allRule, w.tsYes, w.earlyYes].sort());
    const set = await CC(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['TS']));
    assert.match(set, new RegExp(`RULE ${w.allRule} \\(his words\\): never paraphrase me \\| why: not known; TS-Q-\\d{4} asks him`));
    const waiting = await CC(w.pg, (tx) => call(tx, 'select ctx.whats_waiting($1)', ['TS']));
    assert.match(waiting, /TS now asks "why\?" for every choice without a reason \(plan B's way\), and so do your every-project rules: your why rule, as a session reads it/);
    await refused(CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: false, scope_projects: ['CN', 'all'] }))), 'V3', /plan B's way applies/);
    assert.equal((await ADMIN(w.pg, (tx) => call(tx, 'select ctx.audit_run()'))).why_questions, 0);
  });
  it('lasts until he ends it, with his yes to a question about it', async () => {
    const no = await yesFor(w.pg, ['fallback:CN']);
    await refused(CC(w.pg, (tx) => call(tx, 'select ctx.end_why_fallback($1, $2, $3)', ['TS', no, 'Yes'])), 'V2', /not about/);
    await refused(CC(w.pg, (tx) => call(tx, 'select ctx.end_why_fallback($1, $2, $3)', ['TS', w.earlyYes, 'Yes'])), 'V2', /new yes/);
    const yes = await yesFor(w.pg, ['fallback:TS']);
    await CC(w.pg, (tx) => call(tx, 'select ctx.end_why_fallback($1, $2, $3)', ['TS', yes, 'Yes']));
    assert.equal(await ADMIN(w.pg, (tx) => call(tx, 'select ctx.in_fallback($1)', ['TS'])), false);
    await CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: false, text: 'Keep every rule with its reason' })));
  });
  it('gives his own rule no end date only on his words that it has none, and labels whose reason it is', async () => {
    const g44 = await CC(w.pg, (tx) => add(tx, 'words', {
      project: 'TS', text: 'A short pass in this session. It has no end date until you set one.', source_kind: 'source_line',
      source_ref: 'notes.md item 44', said_at: new Date(Date.now() - 1000).toISOString(),
    }), { route: 'hook' });
    await refused(CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: false, review_on: null, text: 'do a renovation' }))), 'V3', /end date/);
    const r = await CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: false, review_on: null, text: 'do a renovation',
      open_ended_quote: 'It has no end date until you set one.', open_ended_word: g44.id,
      reason: 'Skip the shortcut', reason_is_his: true, reason_word: w.msg })));
    const set = await CC(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['TS']));
    assert.match(set, new RegExp(`RULE ${r.id} \\(his words\\): do a renovation \\| why \\(his words\\): Skip the shortcut \\| scope: TS \\| no end date, by his words`));
    await refused(CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: false, text: 'do a renovation', reason: 'a detour', reason_is_his: true, reason_word: w.msg }))), 'V1');
    const open = { review_on: null, open_ended_quote: 'It has no end date until you set one.', open_ended_word: g44.id };
    await refused(CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: false, text: 'never paraphrase me', ...open }))), 'V3', /already lets another rule/);
    await refused(CC(w.pg, (tx) => add(tx, 'rule', rule({ ...open }))), 'V3', /only a rule in his own words/);
  });
  it('lets his newer words back a change to his rule, but not his older ones', async () => {
    const r = await CC(w.pg, (tx) => add(tx, 'rule', his({ reason_needed: false, text: 'Keep every rule' })));
    await refused(CC(w.pg, (tx) => upd(tx, r.id, 1, { review_on: '2027-06-01', quote: 'never paraphrase me', backing_word: w.msg })), 'V2', /said after/);
    const now = await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Review it in June.', source_kind: 'message' }), { route: 'hook' });
    const ok = await CC(w.pg, (tx) => upd(tx, r.id, 1, { review_on: '2027-06-01', quote: 'Review it in June.', backing_word: now.id }));
    assert.equal(ok.version, 2);
    await refused(CC(w.pg, (tx) => upd(tx, r.id, 2, { review_on: '2027-07-01', quote: 'Review it in June.', backing_word: now.id })), 'V2', /earlier version/);
  });
});

describe('Reading: the working set, briefs, his words, what waits, what was given', () => {
  let w, task;
  before(async () => {
    w = await world();
    await CC(w.pg, async (tx) => {
      await add(tx, 'rule', rule({ text: 'Keep every rule with its reason', text_is_his: true, quote_word: w.msg, status: 'in_force' }));
      await add(tx, 'question', Q({ project: 'TS', text: 'Oak or walnut?', options: ['Oak', 'Walnut'], deciding_facts: 'Walnut costs $40 more.', gating: true }));
      await add(tx, 'decision', { project: 'TS', text: 'Use the 0.4 mm nozzle.' });
      task = await add(tx, 'task', { project: 'TS', title: 'Spring catalogue', owner: 'josh', due: new Date(Date.now() + 86_400_000).toISOString() });
      await add(tx, 'link', { from_id: task.id, to_id: w.msg, link_kind: 'evidence' });
      await add(tx, 'turn', { project: 'TS', what_happened: 'Poured the base.', next: 'Pack it.', waiting_on_josh: ['Oak or walnut'], told_josh: ['The pour takes 9 hours.'] });
      await add(tx, 'term', { project: 'TS', term: 'renovation', status: 'defined', quote: 'do a renovation', quote_word: w.msg, other_names: ['the rebuild'] });
      for (const n of [1, 2, 3, 4]) {
        await add(tx, 'rule', rule({ text: 'never paraphrase me', text_is_his: true, quote_word: w.msg, status: 'in_force', scope_projects: ['all'], reason: `Reason ${n}.` }));
      }
    });
  });

  it('start_here gives the working set, says what was left out, says ctx wins, and logs the delivery', async () => {
    const set = await CC(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['TS']));
    for (const part of [/RULE TS-R-0001 \(his words\): Keep every rule/, /scope: TS/,
                        /review 2027-01-15/, /why \(a session's words\): Other sessions/, /OPEN QUESTION TS-Q-\d+ \(gating\)/, /NOT SETTLED TS-D-/, /DUE .* Spring catalogue/,
                        /TURN TS-H-/, /HIS WORDS TS-W-/, /Nothing in scope was left out/, /ctx wins; ask\.$/]) {
      assert.match(set, part);
    }
    const small = await CC(w.pg, (tx) => call(tx, 'select ctx.start_here($1, $2)', ['TS', 1000]), { session: 'S2' });
    assert.ok(small.length <= 1000);
    assert.match(small, /more items in scope were left out/);
    const given = await CC(w.pg, (tx) => call(tx, 'select ctx.what_was_given($1)', ['S2']));
    assert.match(given, /D1 for TS: \d+ characters; gave \d+ records.*left out [1-9]/);
  });
  it('brief_for quotes his linked words whole', async () => {
    const b = await CC(w.pg, (tx) => call(tx, 'select ctx.brief_for($1)', [task.id]));
    assert.match(b, /LINKED \(evidence\): TS-W-\d+, his words .*"Skip the shortcut, do a renovation\./);
  });
  it('words_about finds his words and his definitions', async () => {
    const r = await CC(w.pg, (tx) => call(tx, 'select ctx.words_about($1)', ['renovation']));
    assert.match(r, /HIS WORDS .*shortcut/);
    assert.match(r, /TERM TS-G-0001 "renovation": his definition: "do a renovation"; his other names for it: the rebuild/);
  });
  it('whats_waiting lists his tasks, open questions and sessions\' "waiting on Josh"', async () => {
    const r = await CC(w.pg, (tx) => call(tx, 'select ctx.whats_waiting($1)', ['TS']));
    assert.match(r, /FOR JOSH TS-T-\d+ \(TS\), due .*: Spring catalogue/);
    assert.match(r, /QUESTION TS-Q-\d+ \(TS\), gating: Oak or walnut\?/);
    assert.match(r, /SESSION S1 .*waiting on Josh: Oak or walnut/);
  });
});
