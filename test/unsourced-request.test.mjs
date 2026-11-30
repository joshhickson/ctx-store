// The audit's unsourced_request finding: the daily audit lists records from the last day that cite Josh with no
// pointer to his stored words (migration 20261130074905_ctx_unsourced_requests.sql).
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { world, CC, ADMIN, add, call } from './helpers.mjs';

const mk = async (tx, kind, f) => (await add(tx, kind, f)).id;
const found = async (pg, run) =>
  (await pg.query("select record_id, detail from ctx.audit_findings where run_id = $1 and code = 'unsourced_request'", [run])).rows;

describe('The audit lists records that cite him with no stored words (unsourced_request)', () => {
  let w, ids, run;
  before(async () => {
    w = await world();
    ids = {};
    await CC(w.pg, async (tx) => {
      // Cite him, with nothing to point to his words: each is flagged.
      ids.request = await mk(tx, 'note', { project: 'TS', text: 'Restock the tea lights before the weekend. Opened 2026-11-29 at Josh\'s request.' });
      ids.dated = await mk(tx, 'task', {
        project: 'TS', title: 'Restock the shelves', owner: 'josh',
        detail: 'Josh, 2026-11-29: a second market stand may pay for itself.',
      });
      ids.picked = await mk(tx, 'note', { project: 'TS', text: 'Answered on 11-28: he picked the oak lid.' });
      ids.decision = await mk(tx, 'decision', { project: 'TS', text: 'Josh chose walnut for the base.' });
      ids.curly = await mk(tx, 'note', { project: 'TS', text: 'Opened at Josh’s request, with a curly apostrophe.' });
      ids.colon = await mk(tx, 'note', { project: 'TS', text: 'From the chat. Josh: "Keep the base simple."' });
      const other = await mk(tx, 'note', { project: 'TS', text: 'A note that is not his words.' });
      ids.notWords = await mk(tx, 'note', { project: 'TS', text: 'Josh asked for the bigger candle tin.' });
      await add(tx, 'link', { project: 'TS', from_id: ids.notWords, to_id: other, link_kind: 'about' });
      // Cite him, and point to his words: none is flagged.
      ids.wordsId = await mk(tx, 'note', { project: 'TS', text: `Filed at Josh's request. Source: ${w.msg}.` });
      ids.agreements = await mk(tx, 'note', { project: 'TS', text: 'Closed at his word (agreements file, G-90, item 5).' });
      ids.src = await mk(tx, 'note', {
        project: 'TS', text: 'Josh, 2026-11-16 (verbatim, in the source file): price the gift boxes by weight.',
        tags: ['src:test-shop@abc1234/PLAN.md#L10'],
      });
      ids.quoted = await mk(tx, 'note', {
        project: 'TS', text: 'Josh said to keep every rule with its reason.', quote: 'Keep every rule with its reason', quote_word: w.msg,
      });
      ids.linked = await mk(tx, 'note', { project: 'TS', text: 'Josh asked for a scent list from the supplier.' });
      await add(tx, 'link', { project: 'TS', from_id: ids.linked, to_id: w.msg, link_kind: 'about' });
      ids.bareG = await mk(tx, 'task', { project: 'TS', title: 'Fix the records', owner: 'josh', detail: 'He picked Pour twice (G-12).' });
      // Doesn't cite him: not flagged.
      ids.plain = await mk(tx, 'note', { project: 'TS', text: 'Ordered the walnut for the base.' });
      ids.notHis = await mk(tx, 'note', { project: 'TS', text: 'Report from a helper session. Not Josh\'s words, not a decision.' });
      ids.about = await mk(tx, 'task', { project: 'TS', title: 'Relabel the 12 notes marked as Josh\'s words', owner: 'josh' });
      ids.needsYes = await mk(tx, 'note', { project: 'TS', text: 'Nothing goes out to anyone without Josh\'s yes.' });
    });
    run = (await ADMIN(w.pg, (tx) => call(tx, 'select ctx.audit_run()'))).run;
  });

  it('flags notes, a task and a decision that cite him with nothing pointing to his words, a link to a record that is not his words included', async () => {
    const got = (await found(w.pg, run)).map((f) => f.record_id);
    for (const k of ['request', 'dated', 'picked', 'decision', 'curly', 'colon', 'notWords']) {
      assert.ok(got.includes(ids[k]), `${k} (${ids[k]}) not flagged in ${JSON.stringify(got)}`);
    }
  });

  it('lets through a record that names a words id or an agreements-file entry, is copied from a file, quotes him, or is linked to his words', async () => {
    const got = (await found(w.pg, run)).map((f) => f.record_id);
    for (const k of ['wordsId', 'agreements', 'bareG', 'src', 'quoted', 'linked', 'plain', 'notHis', 'about', 'needsYes']) {
      assert.ok(!got.includes(ids[k]), `${k} (${ids[k]}) was flagged`);
    }
  });

  it('says who wrote it and what to do', async () => {
    const f = (await found(w.pg, run)).find((x) => x.record_id === ids.request);
    assert.match(f.detail, /by S1/);
    assert.match(f.detail, /store his message whole and name its id/);
  });

  it('looks only at the last day', async () => {
    const later = (await ADMIN(w.pg, (tx) => call(tx, "select ctx.audit_run(now() + interval '2 days')"))).run;
    assert.equal((await found(w.pg, later)).length, 0);
  });

  it('hands the findings to the next session in that project', async () => {
    await ADMIN(w.pg, (tx) => call(tx, 'select ctx.audit_run()'));
    const set = await CC(w.pg, (tx) => call(tx, 'select ctx.start_here($1)', ['TS']), { session: 'S7' });
    assert.match(set, /AUDIT unsourced_request/);
  });
});
