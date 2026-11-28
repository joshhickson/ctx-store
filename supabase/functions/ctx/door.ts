// The one door (plan B 1.5): a remote MCP server for every agent, and a small JSON route for the hook scripts.
// Both routes call the same database functions, under the caller's lane role (V8), so every route gives the
// same answer. It checks a per-agent bearer key itself and maps it to that role.
//
// Only web-standard APIs, so the same file runs on Supabase Edge Functions (Deno, through index.ts) and in
// Node (the tests). There is no tool that posts, sends or publishes.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { DoorKey } from './keys.ts';

export interface Tx {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
export interface Db {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}
export interface Caller {
  label: string;
  lane_role: string;
  agent: string;
  hook_route: boolean;
}
export interface CallContext {
  session?: string;
  subagent?: string;
  route: 'mcp' | 'hook';
}
export interface Result {
  ok: boolean;
  code?: string;
  text: string;
}

type Args = Record<string, unknown>;
interface ToolDef {
  description: string;
  shape: Record<string, z.ZodType>;
  run: (tx: Tx, a: Args) => Promise<string>;
}

export async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// The key check: a hash of the presented key, matched against the door's own list (keys.ts), never the database.
// Revoked keys fail. The lane role's agent and hook route come from the store's lane table.
export async function authenticate(db: Db, keys: DoorKey[], header: string | null): Promise<Caller | null> {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!m) return null;
  const hash = await sha256hex(m[1]);
  const key = keys.find((k) => !k.revoked && k.hash === hash);
  if (!key) return null;
  const rows = await db.transaction(async (tx) =>
    (await tx.query('select agent, hook_route from ctx.lane_roles where role = $1', [key.lane_role])).rows);
  return rows.length ? { label: key.label, lane_role: key.lane_role, ...(rows[0] as { agent: string; hook_route: boolean }) } : null;
}

const ROLE = /^ctx_[a-z_]+$/;

// Every call runs in one transaction, switched to the key's lane role, with the session named.
async function asCaller<T>(db: Db, caller: Caller, cx: CallContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!ROLE.test(caller.lane_role)) throw new Error('the key maps to no lane role');
  return db.transaction(async (tx) => {
    await tx.query(`set local role ${caller.lane_role}`);
    await tx.query(
      "select set_config('ctx.session', $1, true), set_config('ctx.subagent', $2, true), set_config('ctx.route', $3, true)",
      [cx.session ?? '', cx.subagent ?? '', cx.route],
    );
    return fn(tx);
  });
}

async function one(tx: Tx, sql: string, params: unknown[]): Promise<unknown> {
  const r = await tx.query(sql, params);
  return r.rows.length ? Object.values(r.rows[0])[0] : null;
}

function clean(a: Args): Args {
  return Object.fromEntries(
    Object.entries(a).filter(([k, v]) => v !== undefined && k !== 'session' && k !== 'subagent'),
  );
}

async function addRecord(tx: Tx, kind: string, fields: Args): Promise<string> {
  const r = (await one(tx, 'select ctx.add($1, $2::text::jsonb)', [kind, JSON.stringify(fields)])) as Record<string, unknown>;
  return `Recorded ${r.id} (${r.kind}, version ${r.version}).`;
}

const s = z.string();
const opt = (t: z.ZodType) => t.optional();
const strs = z.array(z.string());
const backing = {
  backing_answer: opt(s.describe('V2: the id of his answer that backs this')),
  quote: opt(s.describe('V1: his words, quoted exactly')),
  quote_word: opt(s.describe('V1: the id of the captured message or migrated source line the quote comes from')),
  quote_cuts: opt(strs.describe('V1: the text each "..." in the quote stands for')),
};
const tags = { tags: opt(strs.describe('labels; Grok Bot\'s lane needs "business"')) };

export const TOOLS: Record<string, ToolDef> = {
  start_here: {
    description: 'The working set for a project: rules in force with reason, scope and end; open questions; decisions not settled; deadlines within 48 hours; recent turn logs; his last words; joined projects. Call it first.',
    shape: { project: s, budget: opt(z.number().int().describe('characters; about 12,000 by default')) },
    run: async (tx, a) => (await one(tx, 'select ctx.start_here($1, $2)', [a.project, a.budget ?? null])) as string,
  },
  brief_for: {
    description: 'A generated brief for one task: the task, the records linked to it (his words quoted whole), the rules in force, open questions and checks.',
    shape: { task: s, budget: opt(z.number().int()) },
    run: async (tx, a) => (await one(tx, 'select ctx.brief_for($1, $2)', [a.task, a.budget ?? null])) as string,
  },
  log_turn: {
    description: 'Log a working turn: what happened, what is next, why, and what waits on Josh. No rules here: record a rule with add_rule.',
    shape: {
      project: s, what_happened: s, next: opt(s), why: opt(s),
      waiting_on_josh: opt(strs), told_josh: opt(strs.describe('what you told him')), repos_touched: opt(strs), ...tags,
    },
    run: (tx, a) => addRecord(tx, 'turn', clean(a)),
  },
  ask_josh: {
    description: 'Put a question to Josh in the one queue: multiple choice, with the deciding facts, why it is his, and a recommended option. A project may set a cap on new questions a day (off unless set). A question he already answered is refused with his answer; one of the same shape needs what_changed. An approval names its exact action, its approving option, and a check by another session (check_id).',
    shape: {
      project: s, question: s, deciding_facts: s,
      type: z.enum(['choice', 'rule', 'approval', 'fact', 'why']),
      options: opt(strs.describe('at least two, except for a "why" question')),
      why_his: opt(s.describe('why it is his to answer; needed except for a "why" question')),
      recommended: opt(s.describe('one of the options; needed except for a "why" question')),
      about: opt(strs.describe('the records (or project codes) his yes would back')),
      approve_option: opt(s.describe('the option that means yes; his answer backs a record only through it')),
      gating: opt(z.boolean()), action: opt(s), check_id: opt(s), what_changed: opt(s),
      why_for: opt(s.describe('for a "why" question: the record it asks about')),
      why_necessary: opt(s.describe('for a "why" question: what can\'t be followed, kept or clarified without his reason (his why rule, as a session reads it)')),
      ...tags,
    },
    run: (tx, a) => {
      const { question, type, ...rest } = clean(a);
      return addRecord(tx, 'question', { ...rest, text: question, qtype: type });
    },
  },
  answer: {
    description: 'Record his answer: his pick (option) or his words (quote), from a captured message of his (quote_word). The question becomes answered.',
    shape: {
      question_id: s, option: opt(s), quote: opt(s), quote_word: s, quote_cuts: opt(strs),
      reason: opt(s.describe('his reason, in his words from the same message')),
    },
    run: async (tx, a) => {
      const { question_id, ...rest } = clean(a);
      const r = (await one(tx, 'select ctx.answer($1, $2::text::jsonb)', [question_id, JSON.stringify(rest)])) as Record<string, unknown>;
      return `Recorded ${r.id}, his answer to ${r.question}.`;
    },
  },
  add_rule: {
    description: 'Add a rule, with its reason, scope and end or review date (V3). A rule that is not his words stays "proposed" until his yes.',
    shape: {
      project: s, text: s, text_is_his: opt(z.boolean()), reason: opt(s),
      rule_kind: opt(z.enum(['rule', 'reserved'])), action: opt(s.describe('a reserved rule: the action that waits for his approval')),
      why_question: opt(s.describe('an open "why" question, when the reason is not known and is needed')),
      reason_needed: opt(z.boolean().describe('a rule of his with no reason: is its reason needed for clarification? (his why rule, as a session reads it)')),
      reason_is_his: opt(z.boolean()), reason_word: opt(s.describe('the id of his words the reason quotes')),
      open_ended_quote: opt(s.describe('his words that the rule has no end date')), open_ended_word: opt(s),
      backing_word: opt(s.describe('a change to a rule of his: the id of his words, said after it, that back the change')),
      scope_projects: strs.describe('project codes, or "all"'), scope_paths: opt(strs), scope_agents: opt(strs),
      ends_on: opt(s.describe('YYYY-MM-DD')), review_on: opt(s.describe('YYYY-MM-DD')),
      status: opt(z.enum(['proposed', 'in_force'])), imported_from: opt(s), ...backing, ...tags,
    },
    run: (tx, a) => addRecord(tx, 'rule', clean(a)),
  },
  add_decision: {
    description: 'Add a decision. "his" needs his answer or quote; a session\'s own decision stays "proposed" unless it quotes his delegation and names the item (delegation_item).',
    shape: {
      project: s, text: s, status: opt(z.enum(['proposed', 'decided', 'his'])), delegation_item: opt(s),
      ...backing, ...tags,
    },
    run: (tx, a) => addRecord(tx, 'decision', clean(a)),
  },
  add_task: {
    description: 'Add a task, ask or deadline. Owner "josh" when it waits on him. "done" comes later, through update, with a check by another session.',
    shape: {
      project: s, title: s, owner: s, detail: opt(s), due: opt(s.describe('ISO time')),
      task_type: opt(z.enum(['task', 'ask', 'deadline'])), serves: opt(s.describe('the id of the record it serves')), ...tags,
    },
    run: async (tx, a) => {
      const { serves, ...rest } = clean(a);
      const r = (await one(tx, 'select ctx.add($1, $2::text::jsonb)', ['task', JSON.stringify(rest)])) as Record<string, unknown>;
      if (serves) {
        await one(tx, 'select ctx.add($1, $2::text::jsonb)', ['link', JSON.stringify({ from_id: r.id, to_id: serves, link_kind: 'serves', tags: rest.tags ?? [] })]);
      }
      return `Recorded ${r.id} (task, version ${r.version})${serves ? `, serving ${serves}` : ''}.`;
    },
  },
  add_note: {
    description: 'Add a note, a draft, or a market-watch note. Not for rules or decisions.',
    shape: { project: s, text: s, note_type: opt(z.enum(['note', 'draft', 'market_watch'])), ...tags },
    run: (tx, a) => addRecord(tx, 'note', clean(a)),
  },
  add_check: {
    description: 'Record a check of a record by this session or subagent: what was checked, against what, and the verdict. "done", "checked" and "verified" need one from a different session or subagent (V4).',
    shape: {
      target_id: s, what_checked: s, against_what: s,
      against_words: opt(strs.describe('ids of his captured words the work was set against')),
      verdict: z.enum(['pass', 'fail']),
    },
    run: (tx, a) => addRecord(tx, 'check', clean(a)),
  },
  add_claim: {
    description: 'Add a claim, with its source. "checked" and "verified" come later, with a check.',
    shape: { project: s, text: s, source: opt(s), ...tags },
    run: (tx, a) => addRecord(tx, 'claim', clean(a)),
  },
  link: {
    description: 'Link two records.',
    shape: {
      from_id: s, to_id: s,
      kind: z.enum(['serves', 'depends_on', 'supersedes', 'conflicts', 'about', 'evidence', 'resolves', 'applies_to']),
    },
    run: (tx, a) => addRecord(tx, 'link', { from_id: a.from_id, to_id: a.to_id, link_kind: a.kind }),
  },
  words_about: {
    description: 'His earlier words that match, and his definitions of the terms.',
    shape: { terms: s, project: opt(s) },
    run: async (tx, a) => (await one(tx, 'select ctx.words_about($1, $2)', [a.terms, a.project ?? null])) as string,
  },
  whats_waiting: {
    description: 'What waits on Josh: his tasks, deadlines first; open questions; each session\'s latest "waiting on Josh".',
    shape: { project: opt(s) },
    run: async (tx, a) => (await one(tx, 'select ctx.whats_waiting($1)', [a.project ?? null])) as string,
  },
  what_was_given: {
    description: 'What a session was given: each delivery, its size, and what was left out.',
    shape: { session: s },
    run: async (tx, a) => (await one(tx, 'select ctx.what_was_given($1)', [a.for_session])) as string,
  },
  why_fallback: {
    description: 'His rule the why rule: when a failure is traced to a rule or decision kept without its reason (a contextual debt report, or an audit finding), switch that project to plan B\'s way: a "why?" for every choice without a reason. He is told through a task.',
    shape: {
      project: s, evidence_id: s.describe('the record that traces the failure: a claim, note or check pointing to the report'),
      detail: s.describe('which rule or decision, kept without its reason, the failure was traced to'),
    },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.why_fallback($1, $2, $3)', [a.project, a.evidence_id, a.detail])),
  },
  end_why_fallback: {
    description: 'End a project\'s fallback to plan B\'s way, with his answer to a question about "fallback:<project>" (his approving option), quoting what he said.',
    shape: { project: s, backing_answer: s, quote: s },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.end_why_fallback($1, $2, $3)', [a.project, a.backing_answer, a.quote])),
  },
  update: {
    description: 'Edit a record: name the version you read (V9). The store writes the next version; nothing is overwritten. Retire with a status, never delete. His words, answers, turn logs and checks are never edited.',
    shape: { id: s, version: z.number().int(), changes: z.record(z.string(), z.unknown()) },
    run: async (tx, a) => {
      const r = (await one(tx, 'select ctx.update($1, $2, $3::text::jsonb)', [a.id, a.version, JSON.stringify(a.changes)])) as Record<string, unknown>;
      return `Recorded ${r.id}, version ${r.version}.`;
    },
  },
  withdraw_import: {
    description: 'Take back an import you ran, if it went wrong: the whole batch comes out of play in one go and nothing is deleted (each record gets an out-of-play version; who, when and why are kept). Only a batch your own lane ran, and only while nobody else has changed, answered or built on it since; otherwise the person withdraws it.',
    shape: { batch: s.describe('the import batch, such as TS-IMPORT-1'), why: s.describe('why it comes out') },
    run: async (tx, a) => {
      const r = (await one(tx, 'select ctx.withdraw_import($1, $2)', [a.batch, a.why])) as Record<string, unknown>;
      const list = (k: string) => ((r[k] as string[]) ?? []).join(', ');
      return [`Withdrew ${r.batch} (${r.project}): ${r.withdrawn} records now out of play, ${r.already_out} already were, `
        + `${r.hidden_written_once} written-once records left out of the current views.`,
        list('answered_questions_kept') && `Left as they are, answered by him: ${list('answered_questions_kept')}.`,
        list('edited_since_import') && `Changed since the import, withdrawn anyway: ${list('edited_since_import')}.`,
        list('pointing_in_from_outside') && `Records outside the batch that quote or link to it, left as they are: ${list('pointing_in_from_outside')}.`,
      ].filter(Boolean).join('\n');
    },
  },
  add: {
    description: 'Add a record of a kind with no tool of its own: words (only his instructions to an agent that relays them), term, idea, search, source, project, project_link, or alias ({namespace, alias, record_id}).',
    shape: {
      kind: z.enum(['words', 'term', 'idea', 'search', 'source', 'project', 'project_link', 'alias']),
      fields: z.record(z.string(), z.unknown()),
    },
    run: async (tx, a) => {
      const f = a.fields as Args;
      if (a.kind === 'alias') {
        const r = (await one(tx, 'select ctx.add_alias($1, $2, $3)', [f.namespace, f.alias, f.record_id])) as Record<string, unknown>;
        return `Recorded alias ${r.alias} for ${r.id}.`;
      }
      return addRecord(tx, a.kind as string, f);
    },
  },
};

// Calls the hook scripts make, on the JSON route only.
export const HOOK_CALLS: Record<string, ToolDef> = {
  capture: {
    description: 'D4 and B3: store his message or survey answer verbatim. The migration script: a source line of his, with its file and line.',
    shape: {
      project: s, text: s, source_kind: z.enum(['message', 'survey_answer', 'source_line']), source_ref: opt(s),
      said_at: opt(s), channel: opt(s), ...tags,
    },
    run: (tx, a) => addRecord(tx, 'words', clean(a)),
  },
  record_delivery: {
    description: 'D1 to D4: what was injected, its size, and what was left out.',
    shape: { hook: s, project: s, size_chars: z.number().int(), given: strs, left_out: strs },
    run: async (tx, a) =>
      `Recorded delivery ${await one(tx, 'select ctx.record_delivery($1, $2, $3, $4, $5)',
        [a.hook, a.project, a.size_chars, a.given, a.left_out])}.`,
  },
  approval_for: {
    description: 'B2: is this exact action approved by his answer?',
    shape: { project: s, action: s },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.approval_for($1, $2)', [a.project, a.action])),
  },
  resolve: {
    description: 'V5: the ctx id for an old id, such as namespace "ledger", alias "D16".',
    shape: { namespace: s, alias: s },
    run: async (tx, a) => String((await one(tx, 'select ctx.resolve($1, $2)', [a.namespace, a.alias])) ?? 'no such alias'),
  },
  reserved_actions: {
    description: 'B2: the actions a project\'s reserved rules hold for his approval.',
    shape: { project: s },
    run: async (tx, a) => (await one(tx, 'select ctx.reserved_actions($1)', [a.project])) as string,
  },
  frozen_paths: {
    description: 'B1: paths that are frozen or retired.',
    shape: {},
    run: async (tx) => (await one(tx, 'select ctx.frozen_paths()', [])) as string,
  },
  // Build step 3: the look-ups the hook scripts and the generator need (JSON text back).
  session_map: {
    description: 'At session start: what the hooks keep on the computer (B1, D3, B6, terms): projects and their paths, artifacts, rules with paths, terms, reserved actions, frozen paths.',
    shape: { project: s },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.session_map($1)', [a.project])),
  },
  path_context: {
    description: 'D3: for paths a session touches, another project\'s rules and open questions, a private source, an artifact\'s status, the rules covering the path.',
    shape: { project: s, paths: strs, hook: opt(z.enum(['D2', 'D3'])) },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.path_context($1, $2, $3)', [a.project, a.paths, a.hook ?? 'D3'])),
  },
  brief_context: {
    description: 'D2: what a subagent gets whatever its brief says, and the brief\'s denials.',
    shape: { project: s, text: s, paths: strs, budget: opt(z.number().int()) },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.brief_context($1, $2, $3, $4)', [a.project, a.text, a.paths, a.budget ?? null])),
  },
  prompt_context: {
    description: 'D4: what comes with his message: his earlier words, his terms, changes since this session last synced.',
    shape: { project: s, text: s, exclude: opt(s), budget: opt(z.number().int()) },
    run: async (tx, a) => (await one(tx, 'select ctx.prompt_context($1, $2, $3, $4)', [a.project, a.text, a.exclude ?? null, a.budget ?? null])) as string,
  },
  sources_for: {
    description: 'B6: what a session reads again after a compaction before it edits.',
    shape: { project: s },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.sources_for($1)', [a.project])),
  },
  id_states: {
    description: 'C2 and B3: the state of each id named (a question answered? with what?).',
    shape: { ids: strs },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.id_states($1)', [a.ids])),
  },
  view_data: {
    description: 'The generator\'s data: his page (no project) or one repo\'s AGENTS.md (a project).',
    shape: { project: opt(s) },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.view_data($1)', [a.project ?? null])),
  },
  log_guard: {
    description: 'A hook\'s denial or block, by rule (B1 to B8, D2, C2, V7).',
    shape: {
      project: opt(s), rule: s, outcome: z.enum(['denied', 'blocked', 'would_block', 'held_back']),
      tool: opt(s), detail: opt(s),
    },
    run: async (tx, a) => `Logged guard event ${await one(tx, 'select ctx.log_guard($1, $2, $3, $4, $5)',
      [a.project ?? null, a.rule, a.outcome, a.tool ?? null, a.detail ?? null])}.`,
  },
  // The trial's measures (plan B 8.1, 8.2).
  log_session_mark: {
    description: 'D1: how a session started (startup, resume, clear or compact), so the trial can tell which working set followed a compaction.',
    shape: { project: s, kind: z.enum(['startup', 'resume', 'clear', 'compact']), at: opt(s) },
    run: async (tx, a) => `Logged session mark ${await one(tx, 'select ctx.log_session_mark($1, $2, $3)',
      [a.project, a.kind, a.at ?? null])}.`,
  },
  trial_measures: {
    description: 'The trial\'s counts from the store for a window: guard events and refusals by week, each compaction\'s delivery and the guard events after it, the audit.',
    shape: { project: opt(s), from: s, to: opt(s) },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.trial_measures($1, $2, coalesce($3::timestamptz, now()))',
      [a.project ?? null, a.from, a.to ?? null])),
  },
  fidelity_sample: {
    description: 'The weekly fidelity sample: records made in a window, at random, with the records they name, for a fresh checker.',
    shape: { project: opt(s), from: s, to: opt(s), n: opt(z.number().int()), seed: opt(z.number()) },
    run: async (tx, a) => JSON.stringify(await one(tx, 'select ctx.fidelity_sample($1, $2, coalesce($3::timestamptz, now()), $4, $5)',
      [a.project ?? null, a.from, a.to ?? null, a.n ?? null, a.seed ?? null])),
  },
};

const CODE = /^(V[1-9]|A2|B3|cap|input): ([\s\S]*)$/;

// Runs one tool for one caller. A refusal comes back with plan B's code for the check, and is logged.
export async function callTool(db: Db, caller: Caller, name: string, args: unknown, cx: CallContext): Promise<Result> {
  const def = TOOLS[name] ?? (cx.route === 'hook' ? HOOK_CALLS[name] : undefined);
  if (!def) return { ok: false, code: 'input', text: `No tool ${name} on the ${cx.route} route.` };
  const parsed = z.object(def.shape).safeParse(args ?? {});
  if (!parsed.success) {
    return { ok: false, code: 'input', text: `Bad arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` };
  }
  const a = parsed.data as Args;
  // what_was_given names a session to read; the caller's own session is named separately.
  if (name === 'what_was_given') a.for_session = (args as Args).session;
  try {
    const text = await asCaller(db, caller, cx, (tx) => def.run(tx, a));
    return { ok: true, text };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    const m = CODE.exec(msg);
    const code = m ? m[1] : 'error';
    const text = m ? `Refused (${code}): ${m[2]}` : `ctx error: ${msg}`;
    try {
      await asCaller(db, caller, cx, (tx) => tx.query('select ctx.log_refusal($1, $2, $3)', [name, code, msg]));
    } catch { /* the refusal stands even if it can't be logged */ }
    return { ok: false, code, text };
  }
}

function buildServer(db: Db, caller: Caller, headerSession?: string, headerSubagent?: string): McpServer {
  const server = new McpServer({ name: 'ctx', version: '0.1.0' });
  for (const [name, def] of Object.entries(TOOLS)) {
    const shape = name === 'what_was_given'
      ? def.shape
      : { ...def.shape, session: opt(s.describe('your session id')), subagent: opt(s.describe('your subagent id, if you are one')) };
    server.registerTool(name, { description: def.description, inputSchema: shape }, async (args: Args) => {
      // A session named in the header (set by the hook scripts' helper) wins over one named in the arguments.
      const session = name === 'what_was_given' ? headerSession : (headerSession ?? (args.session as string));
      // With the session pinned by the header, the subagent comes only from the header too.
      const subagent = headerSession ? headerSubagent : (args.subagent as string);
      const r = await callTool(db, caller, name, args, { session, subagent, route: 'mcp' });
      return { content: [{ type: 'text' as const, text: r.text }], isError: !r.ok };
    });
  }
  return server;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// The HTTP handler: <function url>/mcp for agents, <function url>/hook for the hook scripts.
export function makeHandler(db: Db, keys: DoorKey[]): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const caller = await authenticate(db, keys, req.headers.get('authorization'));
    if (!caller) return json({ error: 'unknown or revoked key' }, 401);
    const path = new URL(req.url).pathname.replace(/\/+$/, '');
    const headerSession = req.headers.get('x-ctx-session') ?? undefined;
    const headerSubagent = req.headers.get('x-ctx-subagent') ?? undefined;
    if (path.endsWith('/hook')) {
      if (!caller.hook_route) return json({ error: `the ${caller.agent} key has no hook route` }, 403);
      if (req.method !== 'POST') return json({ error: 'POST a JSON body: {call, args, session, subagent}' }, 405);
      let body: Args;
      try {
        body = await req.json();
      } catch {
        return json({ error: 'the body is not JSON' }, 400);
      }
      const r = await callTool(db, caller, String(body.call), body.args ?? {}, {
        session: headerSession ?? (body.session as string),
        subagent: headerSession ? headerSubagent : (body.subagent as string), route: 'hook',
      });
      return json(r);
    }
    if (path.endsWith('/mcp')) {
      const server = buildServer(db, caller, headerSession, headerSubagent);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      return transport.handleRequest(req);
    }
    return json({ error: 'use /mcp (agents) or /hook (hook scripts)' }, 404);
  };
}
