// The trial's measures (plan B 8.1, 8.2): session marks, the store's counts for a window and the
// weekly fidelity sample, on the door's hook route as the hook script calls them.
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler, sha256hex, TOOLS } from '../supabase/functions/ctx/door.ts';
import { world, CC, CHAT, ADMIN, add, call, Q } from './helpers.mjs';

const KEY = 'ctx_test-claude-code-key-0001';
const GROK_KEY = 'ctx_test-grok-key-0002';

function dbOf(pg) {
  return { transaction: (fn) => pg.transaction((tx) => fn({ query: (s, p) => tx.query(s, p) })) };
}

describe('The trial\'s measures', () => {
  let w, door;
  const hook = async (call_, args, session = 'T1', key = KEY) => {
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
    await CC(w.pg, async (tx) => {
      await add(tx, 'task', { project: 'TS', title: 'Spring catalogue', owner: 'claude-code', due: new Date(Date.now() + 3600e3).toISOString() });
      await add(tx, 'question', Q({ project: 'TS', text: 'Send the market list today?', options: ['Yes', 'No'], deciding_facts: 'x' }));
    });
  });

  it('a compaction is marked, its working set is counted, and the guard events in the 30 minutes after it', async () => {
    const at = new Date(Date.now() - 60e3).toISOString();
    assert.equal((await hook('log_session_mark', { project: 'TS', kind: 'compact', at })).ok, true);
    assert.equal((await hook('start_here', { project: 'TS', budget: 8000 })).ok, true);
    assert.equal((await hook('log_guard', { project: 'TS', rule: 'B6', outcome: 'denied', tool: 'Edit' })).ok, true);
    const m = await json('trial_measures', { project: 'TS', from: new Date(Date.now() - 3600e3).toISOString() });
    assert.equal(m.compaction_summary.count, 1);
    assert.equal(m.compaction_summary.delivered, 1);
    assert.deepEqual(m.compactions[0].open_questions, { given: 1, in_scope: 1 });   // world()'s own TS question is answered
    assert.deepEqual(m.compactions[0].deadlines_48h, { given: 1, in_scope: 1 });
    assert.deepEqual(m.compactions[0].guards_30_min, { 'B6 denied': 1 });
    assert.ok(m.guards_by_week.some((g) => g.rule === 'B6' && g.n === 1));
    assert.equal(m.sessions.by_kind.compact, 1);
  });

  it('a mark spooled while the store was down keeps its time; a time in the future is not trusted', async () => {
    const then = new Date(Date.now() - 2 * 3600e3);
    await hook('log_session_mark', { project: 'TS', kind: 'startup', at: then.toISOString() }, 'T2');
    await hook('log_session_mark', { project: 'TS', kind: 'resume', at: new Date(Date.now() + 86400e3).toISOString() }, 'T2');
    const rows = await ADMIN(w.pg, (tx) => tx.query("select kind, at from ctx.session_marks where session = 'T2' order by id"));
    assert.equal(Math.abs(new Date(rows.rows[0].at) - then) < 1000, true);
    assert.ok(new Date(rows.rows[1].at) < new Date(Date.now() + 60e3));
  });

  it('the fidelity sample draws records with the records they name, and repeats a draw with the same seed', async () => {
    const from = new Date(Date.now() - 86400e3).toISOString();
    const a = await json('fidelity_sample', { project: 'TS', from, n: 3, seed: 0.42 });
    const b = await json('fidelity_sample', { project: 'TS', from, n: 3, seed: 0.42 });
    assert.equal(a.length, 3);
    assert.deepEqual(a.map((x) => x.id), b.map((x) => x.id));
    assert.ok(a.every((x) => x.kind !== 'link' && x.record.id === x.id));
  });

  it('only Claude Code\'s lane may call them; they are on the hook route only', async () => {
    assert.equal((await hook('trial_measures', { from: '2026-11-01' }, 'G', GROK_KEY)).status, 403);
    await assert.rejects(CHAT(w.pg, (tx) => call(tx, "select ctx.trial_measures('TS', now() - interval '1 day')")), /permission denied/);
    assert.ok(!('trial_measures' in TOOLS) && !('fidelity_sample' in TOOLS) && !('log_session_mark' in TOOLS));
  });
});
