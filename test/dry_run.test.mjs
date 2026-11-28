// Build step 5's dry run: the import into a local store, with the move's own checks. Sample data only: the plan
// and source files in test/fixtures/step5 are neutral made-up text.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { dryRun } from '../scripts/step5_dry_run.mjs';
import { quoteInLine, contactKinds, planHash } from '../scripts/lib/import_plan.mjs';
import { freshStore, dumpStore, fromPGlite } from '../scripts/lib/store_io.mjs';
import { seedSample, pgliteRunner } from './fixtures/seed_sample.mjs';
import { fileURLToPath } from 'node:url';

const FIX = fileURLToPath(new URL('./fixtures/step5/', import.meta.url));
const SOURCES = join(FIX, 'sources');
const CLI = fileURLToPath(new URL('../scripts/step5_dry_run.mjs', import.meta.url));
const plan = () => JSON.parse(readFileSync(join(FIX, 'plan.json'), 'utf8'));
const check = (res, name) => res.checks.find((c) => c.name.startsWith(name));
const item = (p, key) => p.items.find((i) => i.key === key);

describe('Step 5 dry run', () => {
  it('runs the sample import with every check passing but the meaning check, which waits on its verdicts', async () => {
    const res = await dryRun({ plan: plan(), sourcesRoot: SOURCES });
    assert.equal(res.overall, 'NOT READY');
    for (const n of ['The import list', 'Import through', 'Quotes', 'Counts', 'Third parties', 'The store after']) {
      assert.equal(check(res, n).status, 'PASS', `${n}: ${check(res, n).lines.join(' | ')}`);
    }
    assert.equal(check(res, 'Meaning').status, 'PENDING');
    assert.equal(check(res, 'Listed private terms').status, 'SKIPPED');
    assert.match(check(res, 'Counts').lines.join(), /D33 \(sample-graph, sample-ledger\)/);
    assert.match(check(res, 'Enrolment').lines[0], /stand-in for his yes/);
    assert.equal(res.sample.size, 1);
    assert.match(res.sample.sheet, /ctx-meaning-verdicts\/1/);
  });

  it('the meaning check passes only on a fresh checker\'s verdicts for this very plan', async () => {
    const p = plan();
    const first = await dryRun({ plan: p, sourcesRoot: SOURCES });
    const keys = first.sample.items.map((o) => o.key);
    const verdicts = (v, extra = {}) => ({ format: 'ctx-meaning-verdicts/1', plan_sha256: planHash(p), checked_by: 'a fresh subagent',
      verdicts: Object.fromEntries(keys.map((k) => [k, { verdict: v, note: 'sample' }])), ...extra });
    assert.equal((await dryRun({ plan: p, sourcesRoot: SOURCES, verdicts: verdicts('pass') })).overall, 'PASS');
    assert.equal((await dryRun({ plan: p, sourcesRoot: SOURCES, verdicts: verdicts('fail') })).overall, 'FAIL');
    const stale = await dryRun({ plan: p, sourcesRoot: SOURCES, verdicts: verdicts('pass', { plan_sha256: 'x' }) });
    assert.match(check(stale, 'Meaning').lines.join(), /another version of the plan/);
    const self = await dryRun({ plan: p, sourcesRoot: SOURCES, verdicts: verdicts('pass', { checked_by: 'STEP5-DRY-RUN' }) });
    assert.equal(check(self, 'Meaning').status, 'FAIL');
  });

  it('the quote check fails when a captured line is not the line in its source file', async () => {
    const p = plan();
    item(p, 'graph-N5').his_words.line_text = 'Keep the compost bins away from the shed door, mostly.';
    item(p, 'graph-N5').his_words.quote = 'Keep the compost bins away from the shed door';
    const res = await dryRun({ plan: p, sourcesRoot: SOURCES });
    assert.equal(check(res, 'Quotes').status, 'FAIL');
    assert.match(check(res, 'Quotes').lines.join(), /not word for word line 4 of notes\.md/);
    const none = await dryRun({ plan: plan(), sourcesRoot: null });
    assert.equal(check(none, 'Quotes').status, 'FAIL');
  });

  it('a quote not in its line fails the run: the store refuses it on any record (V1)', async () => {
    const p = plan();
    item(p, 'graph-R2').fields.text = 'Never move the seed trays.';
    const res = await dryRun({ plan: p, sourcesRoot: SOURCES });
    assert.equal(res.overall, 'FAIL');
    assert.equal(res.outcomes.find((o) => o.key === 'graph-R2').code, 'V1');
    assert.match(check(res, 'Import through').lines.join(), /V1 1/);
    // A proposed decision's quote is checked by the store too (20261126110200_ctx_quote_check.sql), so the
    // misquote is refused on write, before the dry run's own quote check would have caught it.
    const q = plan();
    item(q, 'graph-D33').his_words.quote = 'Use the south bed for the trial rows';
    const res2 = await dryRun({ plan: q, sourcesRoot: SOURCES });
    assert.equal(res2.overall, 'FAIL');
    assert.equal(res2.outcomes.find((o) => o.key === 'graph-D33').code, 'V1');
    assert.equal(check(res2, 'Import through').status, 'FAIL');
  });

  it('counts must reconcile: declared against listed against landed', async () => {
    const p = plan();
    p.sources[1].declared.task = 2;
    const res = await dryRun({ plan: p, sourcesRoot: SOURCES });
    assert.equal(check(res, 'Counts').status, 'FAIL');
    assert.match(check(res, 'Counts').lines[0], /sample-ledger: declares 2 task, the plan lists 1/);
  });

  it('a third party\'s email address or phone number fails the run, and the report never prints it', async () => {
    assert.deepEqual(contactKinds('Call 415-555-0142 or write to grower@example.com'), ['an email address', 'a phone number']);
    assert.deepEqual(contactKinds('his@example.com', new Set(['his@example.com'])), []);
    const p = plan();
    item(p, 'ledger-D33').fields.text = 'Order the drip lines; the shop is at 415-555-0142, ask grower@example.com.';
    const res = await dryRun({ plan: p, sourcesRoot: SOURCES });
    assert.equal(check(res, 'Third parties').status, 'FAIL');
    assert.equal(res.outcomes.find((o) => o.key === 'ledger-D33').code, 'V7');
    const printed = JSON.stringify(res.checks);
    assert.ok(!printed.includes('555-0142') && !printed.includes('grower@'), 'the details are not printed');
    const left = plan();
    item(left, 'ledger-E4').fields = { text: 'write to grower@example.com' };
    assert.equal(check(await dryRun({ plan: left, sourcesRoot: SOURCES }), 'Third parties').status, 'PASS', 'left behind, so it does not move');
  });

  it('listed private terms fail the run by item, without printing the terms', async () => {
    const res = await dryRun({ plan: plan(), sourcesRoot: SOURCES, denyTerms: ['drip lines'] });
    assert.equal(check(res, 'Listed private terms').status, 'FAIL');
    assert.match(check(res, 'Listed private terms').lines.join(), /ledger-D33: holds 1 listed term/);
    assert.ok(!JSON.stringify(check(res, 'Listed private terms')).includes('drip lines'));
  });

  it('meets the question cap: a fourth new question for the project in a day is refused (review point 9)', async () => {
    const p = plan();
    for (let i = 1; i <= 4; i++) {
      p.items.push({ key: `graph-Q${i}`, source: 'graph', old_id: `Q${i}`, old_kind: 'question', action: 'import', kind: 'question',
        fields: { text: `Sample question ${i}: which bed for row ${i}?`, options: ['North', 'South'], deciding_facts: 'A sample.',
                  why_his: 'It decides his garden.', recommended: 'North', about: ['SGD'], ...(i > 1 ? { what_changed: `Row ${i} is new.` } : {}) } });
    }
    p.sources[0].declared.question = 4;
    const res = await dryRun({ plan: p, sourcesRoot: SOURCES });
    const refused = res.outcomes.filter((o) => o.code === 'cap');
    assert.equal(refused.length, 1);
    assert.equal(check(res, 'Import through').status, 'FAIL');
  });

  it('can start from a backup of the store, and counts only what the import added', async () => {
    const pg = await freshStore();
    await seedSample(pgliteRunner(pg));
    const backup = await dumpStore(fromPGlite(pg));
    await pg.close();
    const res = await dryRun({ plan: plan(), sourcesRoot: SOURCES, backup });
    assert.equal(check(res, 'Counts').status, 'PASS', check(res, 'Counts').lines.join(' | '));
    assert.equal(check(res, 'The store after').status, 'PASS');
  });

  it('refuses a plan that is not whole before importing anything', async () => {
    const p = plan();
    delete item(p, 'ledger-E4').why_left;
    item(p, 'graph-N5').fields.id = 'SGD-N-0009';
    const res = await dryRun({ plan: p, sourcesRoot: SOURCES });
    assert.equal(res.overall, 'FAIL');
    assert.match(check(res, 'The import list').lines.join(), /says not why/);
    assert.match(check(res, 'The import list').lines.join(), /fields\.id is set by the import or the store/);
    assert.equal(res.outcomes.length, 0);
  });

  it('quoteInLine follows V1: whole words, and "..." only with the cut text listed', () => {
    const line = 'Never move the seed trays while the sprouts are under a week old.';
    assert.equal(quoteInLine('move the seed trays', line), true);
    assert.equal(quoteInLine('ove the seed', line), false);
    assert.equal(quoteInLine('Never move ... under a week old', line, ['the seed trays while the sprouts are']), true);
    assert.equal(quoteInLine('Never move ... under a week old', line), false);
  });

  it('the command writes its reports outside git, and its exit code says NOT READY', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-dry-'));
    const r = spawnSync(process.execPath, [CLI, '--plan', join(FIX, 'plan.json'), '--sources', SOURCES, '--out-dir', join(dir, 'out')], { encoding: 'utf8' });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stdout, /Step 5 dry run of SGD: NOT READY/);
    for (const f of ['report.md', 'report.json', 'meaning-sample.md']) assert.ok(existsSync(join(dir, 'out', f)));
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    spawnSync('git', ['init', '-q', repo]);
    const refused = spawnSync(process.execPath, [CLI, '--plan', join(FIX, 'plan.json'), '--sources', SOURCES, '--out-dir', repo], { encoding: 'utf8' });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /Refused/);
  });
});
