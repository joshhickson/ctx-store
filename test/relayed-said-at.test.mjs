// The owner's rule for relayed instructions (2026-11-29): a relayed instruction keeps the time he sent it
// (migration 20261130074922_ctx_relayed_said_at.sql).
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { world, CC, GROK, add, refused } from './helpers.mjs';

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const saidAt = async (pg, id) => (await pg.query('select said_at from ctx.words where id = $1', [id])).rows[0].said_at;
const relay = (extra) => ({ project: 'TS', text: 'Add the scent list from the supplier.', source_kind: 'instruction_to_agent', channel: 'grok-bot', tags: ['business'], ...extra });

describe('A relayed instruction keeps the time he sent it', () => {
  let w;
  before(async () => { w = await world(); });

  it('keeps a said_at from earlier today', async () => {
    const sent = ago(2 * 3600e3);
    const r = await GROK(w.pg, (tx) => add(tx, 'words', relay({ said_at: sent })));
    assert.equal((await saidAt(w.pg, r.id)).toISOString(), sent);
  });

  it('uses the time of storing when no said_at is given', async () => {
    const r = await GROK(w.pg, (tx) => add(tx, 'words', relay({})));
    assert.ok(Date.now() - (await saidAt(w.pg, r.id)).getTime() < 60e3);
  });

  it('refuses a said_at later than now, or more than 30 days old (V6)', async () => {
    await refused(GROK(w.pg, (tx) => add(tx, 'words', relay({ said_at: ago(-3600e3) }))), 'V6', /later than now/);
    await refused(GROK(w.pg, (tx) => add(tx, 'words', relay({ said_at: ago(40 * 86400e3) }))), 'V6', /30 days/);
  });

  it('still gives a hook-captured message the time of storing, as before', async () => {
    const r = await CC(w.pg, (tx) => add(tx, 'words', { project: 'TS', text: 'Yes, go on.', source_kind: 'message', said_at: ago(2 * 3600e3) }), { route: 'hook' });
    assert.ok(Date.now() - (await saidAt(w.pg, r.id)).getTime() < 60e3);
  });
});
