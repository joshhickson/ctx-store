// V1 on every quote, wherever it is written (migration 20261126110200_ctx_quote_check.sql). Before it, a quote on
// a proposed decision, a note or a task was stored as given; only the step 5 dry run caught a misquote.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { world, CC, ADMIN, add, upd, refused } from './helpers.mjs';

describe('V1 on every quote: the store refuses a misquote on any record', () => {
  let w;
  before(async () => { w = await world(); });

  it('refuses a proposed decision whose quote is not in the line it names', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'decision', {
      project: 'TS', text: 'Renovate the store.', quote: 'do a shortcut', quote_word: w.msg,
    })), 'V1', /quote on TS-D-\d+: the quote is not found word for word/);
  });

  it('refuses a misquote on a note, a task and a claim, and from every lane, the main user included', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'He wants it rebuilt.', quote: 'rebuild it all', quote_word: w.msg })), 'V1');
    await refused(CC(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Rebuild', owner: 'claude', quote: 'renovation now', quote_word: w.msg })), 'V1');
    await refused(CC(w.pg, (tx) => add(tx, 'claim', { project: 'TS', text: 'He said so.', quote: 'paraphrase me freely', quote_word: w.msg })), 'V1');
    await refused(ADMIN(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'x', quote: 'take a detour', quote_word: w.msg })), 'V1');
  });

  it('refuses whole-word misses, as V1 does ("ever" is not in "never")', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'x', quote: 'ever paraphrase me', quote_word: w.msg })), 'V1');
  });

  it('refuses a quote that names no source', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'x', quote: 'never paraphrase me' })), 'V1', /quote_word/);
  });

  it('refuses a quote_word that is not one of his captured words', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'x', quote: 'never paraphrase me', quote_word: 'TS-W-0999' })), 'V1', /not a captured message/);
  });

  it('checks a quote backed by his answer against what that answer holds', async () => {
    await refused(CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'x', quote: 'No', backing_answer: w.tsYes })), 'V1');
    await refused(CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'x', quote: 'Yes', backing_answer: 'TS-A-0999' })), 'V1', /not one of his recorded answers/);
    const ok = await CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'He said yes.', quote: 'Yes', backing_answer: w.tsYes }));
    assert.match(ok.id, /^TS-N-/);
  });

  it('accepts a quote found word for word, and a "..." with its cut text listed', async () => {
    const d = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Renovate.', quote: 'do a renovation', quote_word: w.msg }));
    assert.match(d.id, /^TS-D-/);
    await refused(CC(w.pg, (tx) => add(tx, 'note', { project: 'TS', text: 'x', quote: "Skip the shortcut ... never paraphrase me", quote_word: w.msg })), 'V1', /cut text/);
    const n = await CC(w.pg, (tx) => add(tx, 'note', {
      project: 'TS', text: 'x', quote: "Skip the shortcut ... never paraphrase me", quote_word: w.msg,
      quote_cuts: [', do a renovation. Keep every rule with its reason, and'],
    }));
    assert.match(n.id, /^TS-N-/);
  });

  it('checks a quote put on by an edit, and keeps the kinds\' own refusals and their wording', async () => {
    const d = await CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'Oak.' }));
    await refused(CC(w.pg, (tx) => upd(tx, d.id, 1, { quote: 'I need oak', quote_word: w.msg })), 'V1');
    const ok = await CC(w.pg, (tx) => upd(tx, d.id, 1, { quote: 'do a renovation', quote_word: w.msg }));
    assert.equal(ok.version, 2);
    // check_backing still answers first for a status that needs his yes (V2), as before.
    await refused(CC(w.pg, (tx) => add(tx, 'decision', { project: 'TS', text: 'x', status: 'his', backing_answer: 'TS-A-0999', quote: 'Yes' })), 'V2');
  });

  it('leaves records without a quote alone', async () => {
    const t = await CC(w.pg, (tx) => add(tx, 'task', { project: 'TS', title: 'Sand the base', owner: 'claude' }));
    assert.match(t.id, /^TS-T-/);
  });
});
