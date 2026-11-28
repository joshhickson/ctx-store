// The rehearsal of an import (build step 5), run into a local PGlite store, never the live one, with the
// move's own checks (plan B 1.10's order, step 4; and a review of the move):
//
//   1. Import: every planned record goes through the store's own write checks (V1 to V9), as the real move would.
//   2. Quotes: every quote of his that landed is found word for word in its captured source line, and that line
//      is word for word the line in the source file it names.
//   3. Counts: for each old store (graph, ledger, ...), what it declares = what the plan lists, and what landed in
//      the store = what was imported; every old ID resolves to one record, with its store named.
//   4. Contact details (V7): no third party's email address or phone number in the plan, and none in the store.
//   5. Meaning: a tenth of the imported records, picked by a fixed rule, set beside their sources for a fresh
//      subagent to judge; the verdicts come back in a file. Until they do, this check is PENDING.
//
// The import plan is a JSON file (format ctx-import-plan/1). Its shape is checked by planShapeProblems below;
// test/fixtures/step5/plan.json is a small example.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canon } from './store_io.mjs';

export const PLAN_FORMAT = 'ctx-import-plan/1';
export const VERDICTS_FORMAT = 'ctx-meaning-verdicts/1';
const SESSION = 'STEP5-DRY-RUN';

// ---- reading and checking the plan's shape ---------------------------------------------------------------------

export function planHash(plan) {
  return createHash('sha256').update(canon(plan)).digest('hex');
}

// Problems with the plan itself, before anything is imported.
export function planShapeProblems(plan) {
  const p = [];
  if (!plan || plan.format !== PLAN_FORMAT) return [`not a ${PLAN_FORMAT} file`];
  if (!plan.project?.id || !plan.project?.name) p.push('project: needs id and name');
  const sources = plan.sources || [];
  if (!sources.length) p.push('sources: none listed');
  const ids = new Set();
  const stores = new Set();
  for (const s of sources) {
    if (!s.id || !s.store) p.push(`a source needs id and store (the old store's name, used for its old IDs)`);
    if (ids.has(s.id)) p.push(`source ${s.id} is listed twice`);
    if (stores.has(s.store)) p.push(`two sources share the store name ${s.store}; old IDs need their store named (review point 12)`);
    ids.add(s.id);
    stores.add(s.store);
    if (!s.declared || typeof s.declared !== 'object') p.push(`source ${s.id}: declared counts (by old kind) are missing`);
  }
  const keys = new Set();
  const oldIds = new Set();
  for (const [i, it] of (plan.items || []).entries()) {
    const at = `item ${it.key || '#' + i}`;
    if (!it.key) p.push(`item #${i}: needs a key`);
    if (keys.has(it.key)) p.push(`${at}: key used twice`);
    keys.add(it.key);
    if (!ids.has(it.source)) p.push(`${at}: source ${it.source} is not listed`);
    if (!it.old_kind) p.push(`${at}: needs old_kind (its kind in the old store, as the declared counts name it)`);
    if (it.old_id) {
      const k = `${it.source} ${it.old_id}`;
      if (oldIds.has(k)) p.push(`${at}: old ID ${it.old_id} appears twice in ${it.source}`);
      oldIds.add(k);
    }
    if (!['import', 'leave_behind'].includes(it.action)) p.push(`${at}: action is import or leave_behind`);
    if (it.action === 'leave_behind' && !it.why_left) p.push(`${at}: left behind, but says not why (why_left)`);
    if (it.action === 'import') {
      if (!it.kind) p.push(`${at}: needs the kind it becomes in ctx`);
      if (it.kind !== 'words' && (!it.fields || typeof it.fields !== 'object')) p.push(`${at}: needs fields`);
      for (const f of ['id', 'version', 'recorded_at', 'quote_word', 'project']) {
        if (it.fields && f in it.fields) p.push(`${at}: fields.${f} is set by the import or the store, not the plan`);
      }
      if (it.kind === 'words' && !it.his_words) p.push(`${at}: a words record is a captured source line (his_words)`);
      if (it.his_words) {
        const h = it.his_words;
        if (!h.file || !Number.isInteger(h.line) || h.line < 1 || typeof h.line_text !== 'string' || typeof h.quote !== 'string') {
          p.push(`${at}: his_words needs file, line (from 1), line_text and quote`);
        }
      }
    }
  }
  return p;
}

// ---- V7's patterns, mirrored, to find contact details before the store refuses them ---------------------------

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = [/(^|[^0-9])(\+?1[ .-]?)?\(?[2-9][0-9]{2}\)?[ .-]?[2-9][0-9]{2}[ .-][0-9]{4}([^0-9]|$)/,
               /\+[0-9]{1,3}[ .-][0-9]{2,4}[ .-][0-9]{3,4}[ .-][0-9]{3,4}/];

// What contact details a text holds, by kind, never the details themselves. allowed: his own business addresses.
export function contactKinds(text, allowed = new Set()) {
  if (typeof text !== 'string') return [];
  const found = [];
  for (const m of text.match(EMAIL) || []) if (!allowed.has(m.toLowerCase())) { found.push('an email address'); break; }
  if (PHONE.some((re) => re.test(text))) found.push('a phone number');
  return found;
}

function strings(v, path = '', out = []) {
  if (typeof v === 'string') out.push([path, v]);
  else if (Array.isArray(v)) v.forEach((x, i) => strings(x, `${path}[${i}]`, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) strings(x, path ? `${path}.${k}` : k, out);
  return out;
}

// ---- the quote check ------------------------------------------------------------------------------------------

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EDGE_L = '(^|[^\\p{L}\\p{N}])';
const EDGE_R = '($|[^\\p{L}\\p{N}])';

// V1's rule, in JavaScript: the quote is found word for word (whole words) in the line; a "..." stands for the cut
// text listed beside it, one for each.
export function quoteInLine(quote, line, cuts = null) {
  if (typeof quote !== 'string' || !quote.trim()) return false;
  if (new RegExp(EDGE_L + esc(quote) + EDGE_R, 'u').test(line)) return true;
  const parts = quote.split(/\.\.\.|…/);
  const n = parts.length - 1;
  if (!n || !Array.isArray(cuts) || cuts.length !== n || cuts.some((c) => !c || !c.trim())) return false;
  let pat = '';
  parts.forEach((piece, i) => {
    let s = piece;
    if (i > 0) s = s.trimStart();
    if (i < n) s = s.trimEnd();
    pat += esc(s);
    if (i < n) pat += '\\s*' + esc(cuts[i].trim()) + '\\s*';
  });
  return new RegExp(EDGE_L + pat + EDGE_R, 'u').test(line);
}

const fileCache = new Map();
// The line as it stands in the source file (1-based), without its line ending; null when the file isn't there.
export function sourceLine(root, file, line) {
  const full = resolve(root, file);
  if (!fileCache.has(full)) {
    fileCache.set(full, existsSync(full) ? readFileSync(full, 'utf8').replace(/^﻿/, '').split('\n').map((l) => l.replace(/\r$/, '')) : null);
  }
  const lines = fileCache.get(full);
  if (!lines) return null;
  return line >= 1 && line <= lines.length ? lines[line - 1] : undefined;
}

// ---- the import -----------------------------------------------------------------------------------------------

function refuseCode(e) {
  const m = /^([A-Z][A-Z0-9]*|input|cap): /.exec(e.message || '');
  return m ? m[1] : 'error';
}

// run(role, fn, opts) as in test/fixtures/seed_sample.mjs: fn(q) in one transaction as that lane role.
async function one(q, sql, params) {
  return Object.values((await q(sql, params))[0])[0];
}

function resolveRefs(v, landed, missing) {
  if (typeof v === 'string' && v.startsWith('$ref:')) {
    const key = v.slice(5);
    if (landed.has(key)) return landed.get(key);
    missing.push(key);
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => resolveRefs(x, landed, missing));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveRefs(x, landed, missing)]));
  return v;
}

// Enrols the plan's project in the dry-run store, with a stand-in for his yes. These records exist only in the
// throwaway store; the real enrolment waits for his own answer.
export async function enrolStandIn(run, project) {
  const exists = await run(null, async (q) => (await q("select 1 from ctx.records where id = $1 and kind = 'project'", [project.id])).length > 0);
  if (exists) return { already: true };
  const CC = 'ctx_claude_code';
  const opt = 'Yes (dry-run stand-in, not his answer)';
  const question = (await run(CC, (q) => one(q, 'select ctx.add($1, $2::jsonb)', ['question', JSON.stringify({
    project: 'CTX', text: `Dry run only: enrol ${project.id} in this throwaway store?`, options: [opt, 'Not now'],
    deciding_facts: 'A rehearsal in a local store.', why_his: 'It decides his project.', recommended: opt,
    about: [project.id], approve_option: opt, what_changed: 'A dry run.',
  })]), { session: SESSION })).id;
  const pick = (await run(CC, (q) => one(q, 'select ctx.add($1, $2::jsonb)', ['words', JSON.stringify({
    project: 'CTX', text: opt, source_kind: 'survey_answer' })]), { session: SESSION, route: 'hook' })).id;
  const answer = (await run(CC, (q) => one(q, 'select ctx.answer($1, $2::jsonb)', [question, JSON.stringify({ option: opt, quote_word: pick })]),
    { session: SESSION })).id;
  const fields = { id: project.id, name: project.name, backing_answer: answer, quote: opt };
  for (const f of ['paths', 'allowed_md_paths', 'question_cap', 'focus', 'project_kind', 'residence', 'protocol_sources']) {
    if (project[f] !== undefined) fields[f] = project[f];
  }
  await run(CC, (q) => one(q, 'select ctx.add($1, $2::jsonb)', ['project', JSON.stringify(fields)]), { session: SESSION });
  return { already: false, question, answer };
}

// Imports the plan's items. Returns one outcome per item: { key, action, status: landed | refused | left_behind,
// id, code, message }.
export async function runImport(run, plan, { allowedEmails = [], session = SESSION } = {}) {
  const CC = 'ctx_claude_code';
  if (allowedEmails.length) {
    await run(null, async (q) => {
      for (const e of allowedEmails) await q('insert into ctx.v7_allowed_emails (email, note) values ($1, $2) on conflict do nothing', [e, 'dry run']);
    });
  }
  const project = plan.project.id;
  const sourceById = Object.fromEntries(plan.sources.map((s) => [s.id, s]));
  const lines = new Map();     // "file:line" -> { id } or { code, message }
  const landed = new Map();    // item key -> record id
  const outcomes = [];

  async function capture(h, item) {
    const ref = `${h.file}:${h.line}`;
    if (lines.has(ref)) return lines.get(ref);
    const fields = { project, text: h.line_text, source_kind: 'source_line', source_ref: ref };
    if (h.said_at) fields.said_at = h.said_at;
    if (item.kind === 'words' && item.fields) Object.assign(fields, item.fields);
    let r;
    try {
      r = { id: (await run(CC, (q) => one(q, 'select ctx.add($1, $2::jsonb)', ['words', JSON.stringify(fields)]), { session, route: 'hook' })).id };
    } catch (e) {
      r = { code: refuseCode(e), message: e.message, line: true };
    }
    lines.set(ref, r);
    return r;
  }

  for (const it of plan.items) {
    if (it.action === 'leave_behind') { outcomes.push({ key: it.key, action: it.action, status: 'left_behind' }); continue; }
    const out = { key: it.key, action: 'import', kind: it.kind, source: it.source, old_id: it.old_id || null };
    try {
      let lineId = null;
      if (it.his_words) {
        const c = await capture(it.his_words, it);
        if (!c.id) throw Object.assign(new Error(c.message), { ctxCode: c.code, line: true });
        lineId = c.id;
      }
      const missing = [];
      const id = await run(CC, async (q) => {
        let rid;
        if (it.kind === 'words') {
          rid = lineId;
        } else {
          const fields = { ...resolveRefs(it.fields, landed, missing), project };
          if (missing.length) throw new Error(`input: refers to items not imported before it: ${missing.join(', ')}`);
          if (lineId) {
            fields.quote_word = lineId;
            if (fields.quote === undefined && !(it.kind === 'rule' && fields.text_is_his && fields.text === it.his_words.quote)) {
              fields.quote = it.his_words.quote;
            }
            if (it.his_words.quote_cuts && fields.quote_cuts === undefined) fields.quote_cuts = it.his_words.quote_cuts;
          }
          rid = (await one(q, 'select ctx.add($1, $2::jsonb)', [it.kind, JSON.stringify(fields)])).id;
        }
        if (it.old_id) await q('select ctx.add_alias($1, $2, $3)', [sourceById[it.source].store, it.old_id, rid]);
        return rid;
      }, { session });
      landed.set(it.key, id);
      Object.assign(out, { status: 'landed', id });
    } catch (e) {
      Object.assign(out, { status: 'refused', code: e.ctxCode || refuseCode(e), message: e.message, at_line: !!e.line });
    }
    outcomes.push(out);
  }

  // Links between imported items, once every item is in.
  for (const it of plan.items) {
    for (const [i, l] of (it.links || []).entries()) {
      const out = { key: `${it.key} -> ${l.kind} -> ${l.to}`, action: 'import', kind: 'link', source: it.source, link_of: it.key, old_id: null };
      if (!landed.has(it.key) || !landed.has(l.to)) {
        Object.assign(out, { status: 'refused', code: 'input', message: `input: link ${i + 1} of ${it.key}: ${!landed.has(it.key) ? it.key : l.to} did not land` });
      } else {
        try {
          const id = (await run(CC, (q) => one(q, 'select ctx.add($1, $2::jsonb)', ['link', JSON.stringify({
            project, from_id: landed.get(it.key), to_id: landed.get(l.to), link_kind: l.kind })]), { session })).id;
          Object.assign(out, { status: 'landed', id });
        } catch (e) {
          Object.assign(out, { status: 'refused', code: refuseCode(e), message: e.message });
        }
      }
      outcomes.push(out);
    }
  }
  return { outcomes, landed, lines };
}

// ---- the checks -----------------------------------------------------------------------------------------------

const result = (name, status, lines = [], extra = {}) => ({ name, status, lines, ...extra });

export function checkImport(outcomes) {
  const refused = outcomes.filter((o) => o.status === 'refused');
  const landedN = outcomes.filter((o) => o.status === 'landed').length;
  const lines = [`${landedN} landed, ${refused.length} refused by the store's checks, ${outcomes.filter((o) => o.status === 'left_behind').length} left behind as planned`];
  const byCode = {};
  for (const o of refused) byCode[o.code] = (byCode[o.code] || 0) + 1;
  if (refused.length) lines.push('refused, by check: ' + Object.entries(byCode).map(([c, n]) => `${c} ${n}`).join(', '));
  for (const o of refused.slice(0, 40)) lines.push(`${o.key}: ${o.message}`);
  if (refused.length > 40) lines.push(`... and ${refused.length - 40} more (report.json)`);
  return result('Import through the store\'s checks', refused.length ? 'FAIL' : 'PASS', lines);
}

// Quotes, from what landed: each record's quote is in its captured line, and that line is the file's line.
export async function checkQuotes(run, project, sourcesRoot) {
  const rows = await run(null, async (q) => q(`
    select r.id, r.kind, x.rec ->> 'quote' as quote, x.rec ->> 'quote_word' as quote_word,
           x.rec -> 'quote_cuts' as cuts, (x.rec ->> 'text_is_his')::boolean as text_is_his, x.rec ->> 'text' as text,
           w.text as line_text, w.source_kind, w.source_ref
      from ctx.records r
      cross join lateral (select to_jsonb(v) as rec from ctx.rules v where v.id = r.id
                          union all select to_jsonb(v) from ctx.decisions v where v.id = r.id
                          union all select to_jsonb(v) from ctx.questions v where v.id = r.id
                          union all select to_jsonb(v) from ctx.tasks v where v.id = r.id
                          union all select to_jsonb(v) from ctx.claims v where v.id = r.id
                          union all select to_jsonb(v) from ctx.notes v where v.id = r.id
                          union all select to_jsonb(v) from ctx.terms v where v.id = r.id
                          union all select to_jsonb(v) from ctx.ideas v where v.id = r.id
                          union all select to_jsonb(v) from ctx.searches v where v.id = r.id
                          union all select to_jsonb(v) from ctx.sources v where v.id = r.id
                          union all select to_jsonb(v) from ctx.answers v where v.id = r.id) x
      left join ctx.words w on w.id = x.rec ->> 'quote_word'
     where r.project = $1 and x.rec ->> 'quote_word' is not null
       and not exists (select 1 from ctx.withdrawn_records wr where wr.id = r.id)`, [project]));
  const lineRows = await run(null, (q) => q(`select id, text, source_ref from ctx.words where project = $1 and source_kind = 'source_line'`, [project]));
  const bad = [];
  let quotes = 0;
  let lineOk = 0;
  for (const w of lineRows) {
    const m = /^(.*):(\d+)$/.exec(w.source_ref || '');
    if (!m) { bad.push(`${w.id}: its source_ref "${w.source_ref}" doesn't name a file and line`); continue; }
    if (!sourcesRoot) { bad.push(`${w.id}: not checked against ${w.source_ref}: no --sources folder given`); continue; }
    const actual = sourceLine(sourcesRoot, m[1], Number(m[2]));
    if (actual === null) bad.push(`${w.id}: not checked: ${m[1]} is not in the sources folder`);
    else if (actual === undefined) bad.push(`${w.id}: ${m[1]} has no line ${m[2]}`);
    else if (actual !== w.text) bad.push(`${w.id}: the stored line is not word for word line ${m[2]} of ${m[1]}`);
    else lineOk += 1;
  }
  for (const r of rows) {
    const quote = r.quote ?? (r.text_is_his ? r.text : null);
    if (r.kind === 'rule' && r.text_is_his) {
      quotes += 1;
      if (!quoteInLine(r.text, r.line_text || '', r.cuts)) bad.push(`${r.id}: its text, marked as his, is not word for word in ${r.quote_word}`);
    }
    if (r.quote != null) {
      quotes += 1;
      if (r.source_kind && r.source_kind !== 'source_line') continue;   // backed by an answer captured live, not a migrated line
      if (!quoteInLine(quote, r.line_text || '', r.cuts)) bad.push(`${r.id}: its quote is not word for word in ${r.quote_word}`);
    }
  }
  const lines = [`${quotes} quotes of his checked against their captured lines; ${lineOk} of ${lineRows.length} captured lines match their source files word for word`];
  return result('Quotes word for word', bad.length ? 'FAIL' : 'PASS', lines.concat(bad.slice(0, 40), bad.length > 40 ? [`... and ${bad.length - 40} more`] : []));
}

// Counts: declared = planned for each store and old kind; landed in the plan = new records in the store; every
// old ID resolves to one record with its store named.
export async function checkCounts(run, plan, outcomes, before, lines = new Map()) {
  const bad = [];
  const out = [];
  for (const s of plan.sources) {
    const planned = {};
    for (const it of plan.items.filter((i) => i.source === s.id)) planned[it.old_kind] = (planned[it.old_kind] || 0) + 1;
    const kinds = new Set([...Object.keys(s.declared), ...Object.keys(planned)]);
    const parts = [];
    for (const k of [...kinds].sort()) {
      const d = s.declared[k] ?? 0;
      const p = planned[k] ?? 0;
      parts.push(`${k} ${p}/${d}`);
      if (d !== p) bad.push(`${s.store}: declares ${d} ${k}, the plan lists ${p}`);
    }
    const its = outcomes.filter((o) => o.source === s.id && !o.link_of);
    const n = (st) => its.filter((o) => o.status === st).length;
    const leftBehind = plan.items.filter((i) => i.source === s.id && i.action === 'leave_behind').length;
    out.push(`${s.store} (${s.declared_by || 'declared count'}): listed/declared ${parts.join(', ')}; ${n('landed')} landed, ${leftBehind} left behind, ${n('refused')} refused`);
  }
  const project = plan.project.id;
  const now = await run(null, (q) => q('select kind, count(*)::int as n from ctx.records where project = $1 group by kind', [project]));
  const after = Object.fromEntries(now.map((r) => [r.kind, r.n]));
  const landedByKind = {};
  for (const o of outcomes.filter((x) => x.status === 'landed' && x.kind !== 'words')) landedByKind[o.kind] = (landedByKind[o.kind] || 0) + 1;
  // Each source line of his is captured once, as a words record, however many records quote it.
  const captured = [...lines.values()].filter((l) => l.id).length;
  if (captured) landedByKind.words = captured;
  for (const k of new Set([...Object.keys(after), ...Object.keys(landedByKind)])) {
    if (k === 'project') continue;
    const grew = (after[k] || 0) - (before[k] || 0);
    if (grew !== (landedByKind[k] || 0)) bad.push(`${project} ${k}: the store gained ${grew}, the import landed ${landedByKind[k] || 0}`);
  }
  out.push('new records in the store, by kind (his source lines counted once each as words): ' + Object.entries(landedByKind).sort().map(([k, n]) => `${k} ${n}`).join(', '));
  const stores = plan.sources.map((s) => s.store);
  const aliases = await run(null, (q) => q('select a.namespace, a.alias, a.record_id, r.project from ctx.aliases a join ctx.records r on r.id = a.record_id where a.namespace = any($1) and r.project = $2 and not exists (select 1 from ctx.withdrawn_records w where w.id = a.record_id)', [stores, project]));
  const wantAliases = outcomes.filter((o) => o.status === 'landed' && o.old_id);
  for (const o of wantAliases) {
    const store = plan.sources.find((s) => s.id === o.source).store;
    const hits = aliases.filter((a) => a.namespace === store && a.alias === o.old_id);
    if (hits.length !== 1 || hits[0].record_id !== o.id) bad.push(`${store} ${o.old_id}: resolves to ${hits.map((h) => h.record_id).join(', ') || 'nothing'}, not ${o.id}`);
  }
  if (aliases.length !== wantAliases.length) bad.push(`${aliases.length} old IDs in the store for these stores, ${wantAliases.length} expected`);
  const shared = {};
  for (const a of aliases) (shared[a.alias] ||= new Set()).add(a.namespace);
  const both = Object.entries(shared).filter(([, s]) => s.size > 1).map(([a, s]) => `${a} (${[...s].sort().join(', ')})`);
  out.push(`${aliases.length} old IDs kept, each with its store named${both.length ? `; the same old ID in two stores, kept apart: ${both.join('; ')}` : ''}`);
  return result('Counts reconciled', bad.length ? 'FAIL' : 'PASS', bad.concat(out));
}

// Contact details: none in the plan (where V7 would refuse them) and none in the store afterwards.
export async function checkContacts(run, plan, outcomes, allowed) {
  const bad = [];
  for (const it of plan.items) {
    for (const [path, s] of strings({ fields: it.fields, his_words: it.his_words })) {
      const k = contactKinds(s, allowed);
      if (k.length) bad.push(`${it.key}: ${path} holds ${k.join(' and ')}${it.action === 'leave_behind' ? ' (left behind, so it would not move)' : ''}`);
    }
  }
  const planBad = bad.filter((b) => !b.endsWith('(left behind, so it would not move)'));
  const v7 = outcomes.filter((o) => o.code === 'V7');
  const all = await run(null, (q) => q("select table_name from information_schema.tables where table_schema = 'ctx' and table_type = 'BASE TABLE'"));
  const leaked = [];
  for (const { table_name: t } of all) {
    const rows = await run(null, (q) => q(`select to_jsonb(x)::text as r from ctx.${t} x`));
    for (const r of rows) {
      const k = contactKinds(r.r, allowed);
      // The CTX project's own sample phrasing can't hold contact details; any hit is real.
      if (k.length) { leaked.push(`${t}: a row holds ${k.join(' and ')}`); break; }
    }
  }
  const lines = [`${planBad.length} planned item field(s) with a third party's contact details; ${v7.length} item(s) refused by V7; ${leaked.length} table(s) holding any after the import`];
  const status = planBad.length || v7.length || leaked.length ? 'FAIL' : 'PASS';
  if (status === 'FAIL') lines.push('Leave these lines out of the import list (decision B5 in the review is his): the details themselves are not printed.');
  return result('Third parties\' contact details kept out (V7)', status, lines.concat(bad.slice(0, 40), leaked));
}

// Terms he keeps out of the store (a local list: paid-work markers, a private library's labels). The
// file never leaves his computer; this prints item keys, never the terms.
export function checkDenyTerms(plan, terms) {
  if (!terms) return result('Listed private terms kept out', 'SKIPPED', ['no --deny-terms file given: the paid-work markers and the private labels were not checked']);
  const low = terms.map((t) => t.toLowerCase()).filter(Boolean);
  const hits = [];
  for (const it of plan.items.filter((i) => i.action === 'import')) {
    const text = strings({ fields: it.fields, his_words: it.his_words }).map(([, s]) => s.toLowerCase()).join('\n');
    const n = low.filter((t) => text.includes(t)).length;
    if (n) hits.push(`${it.key}: holds ${n} listed term(s)`);
  }
  return result('Listed private terms kept out', hits.length ? 'FAIL' : 'PASS', [`${low.length} terms checked against ${plan.items.filter((i) => i.action === 'import').length} items`].concat(hits));
}

// The meaning check's sample: a tenth of the landed records (at least one), picked by a fixed rule from the plan's
// own hash, so the same plan always gives the same sample and nobody picks which records are checked.
export function meaningSample(plan, outcomes) {
  const h = planHash(plan);
  const landed = outcomes.filter((o) => o.status === 'landed' && !o.link_of);
  const n = landed.length ? Math.ceil(landed.length / 10) : 0;
  const ranked = landed.map((o) => [createHash('sha256').update(h + '\n' + o.key).digest('hex'), o]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { plan_sha256: h, size: n, of: landed.length, items: ranked.slice(0, n).map((x) => x[1]) };
}

export async function meaningSheet(run, plan, sample) {
  const byKey = Object.fromEntries(plan.items.map((i) => [i.key, i]));
  const L = [];
  L.push('# Meaning check: a tenth of the dry run\'s records, beside their sources');
  L.push('');
  L.push(`Plan ${sample.plan_sha256}. ${sample.size} of ${sample.of} imported records, picked by a fixed rule from the plan's hash.`);
  L.push('For a fresh subagent that has not seen the import: for each record, does what the store holds mean what the');
  L.push('source says? Same status, same scope, nothing added or dropped, his words kept as his and nobody else\'s');
  L.push('marked as his. Answer in a JSON file:');
  L.push('');
  L.push('```json');
  L.push(JSON.stringify({ format: VERDICTS_FORMAT, plan_sha256: sample.plan_sha256, checked_by: 'who checked (a session or subagent id)',
    verdicts: Object.fromEntries(sample.items.slice(0, 1).map((o) => [o.key, { verdict: 'pass or fail', note: 'why, in a line' }])) }, null, 2));
  L.push('```');
  for (const o of sample.items) {
    const it = byKey[o.key];
    const rec = await run(null, async (q) => (await q(`select to_jsonb(v) as r from ctx.${tableFor(o.kind)} v where v.id = $1 order by version desc limit 1`, [o.id]))[0]?.r);
    const shown = Object.fromEntries(Object.entries(rec || {}).filter(([k, v]) => v !== null && !['recorded_at', 'by_agent', 'by_session', 'by_subagent', 'norm', 'shape', 'version', 'tags'].includes(k) && !(Array.isArray(v) && !v.length)));
    L.push('', `## ${o.key} → ${o.id} (${o.kind})`, '');
    L.push(`From ${it.source}${it.old_id ? `, old ID ${it.old_id}` : ''}.`);
    if (it.his_words) L.push(`Source line ${it.his_words.file}:${it.his_words.line}: ${JSON.stringify(it.his_words.line_text)}`);
    if (it.source_text) L.push(`The entry in the old store: ${JSON.stringify(it.source_text)}`);
    L.push('In the store:');
    L.push('```json', JSON.stringify(shown, null, 2), '```');
  }
  L.push('');
  return L.join('\n');
}

function tableFor(kind) {
  return { project: 'projects', project_link: 'project_links', words: 'words', rule: 'rules', decision: 'decisions', question: 'questions',
           answer: 'answers', task: 'tasks', turn: 'turns', claim: 'claims', check: 'checks', note: 'notes', term: 'terms',
           idea: 'ideas', search: 'searches', source: 'sources', link: 'links' }[kind];
}

export function checkMeaning(sample, verdicts) {
  const name = 'Meaning of a tenth of the records';
  if (!sample.size) return result(name, 'PASS', ['no records landed, so none to check']);
  if (!verdicts) {
    return result(name, 'PENDING', [`${sample.size} of ${sample.of} records picked; give meaning-sample.md to a fresh subagent and run again with --verdicts FILE`]);
  }
  const bad = [];
  if (verdicts.format !== VERDICTS_FORMAT) bad.push(`the verdicts file is not ${VERDICTS_FORMAT}`);
  if (verdicts.plan_sha256 !== sample.plan_sha256) bad.push('the verdicts are for another version of the plan; check the new sample');
  if (!verdicts.checked_by || verdicts.checked_by === SESSION) bad.push('the verdicts must name who checked, and it must not be this run');
  const v = verdicts.verdicts || {};
  let pass = 0;
  for (const o of sample.items) {
    const x = v[o.key];
    if (!x) bad.push(`${o.key}: no verdict`);
    else if (x.verdict === 'pass') pass += 1;
    else if (x.verdict === 'fail') bad.push(`${o.key}: judged not to mean what its source says${x.note ? ': ' + x.note : ''}`);
    else bad.push(`${o.key}: verdict "${x.verdict}" is neither pass nor fail`);
  }
  return result(name, bad.length ? 'FAIL' : 'PASS', [`${pass} of ${sample.size} judged right by ${verdicts.checked_by || 'nobody named'}`].concat(bad));
}
