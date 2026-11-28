--
-- PostgreSQL database dump
--

\restrict AT0hUT530pbbPoExbNe9UU4d7PdSVYuFLtmm2yboUwtSV2906NeTIs1Y142w41q

-- Dumped from database version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Data for Name: _base; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: kinds; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('project', NULL, 'projects', true, '{active,origin,retired,frozen}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('project_link', 'J', 'project_links', true, '{proposed,active,retired}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('words', 'W', 'words', false, '{captured}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('rule', 'R', 'rules', true, '{proposed,in_force,ended,superseded}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('decision', 'D', 'decisions', true, '{proposed,decided,his,superseded}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('question', 'Q', 'questions', true, '{open,answered,superseded,withdrawn}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('answer', 'A', 'answers', false, '{recorded}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('task', 'T', 'tasks', true, '{open,doing,blocked,done,dropped}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('turn', 'H', 'turns', false, '{logged}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('claim', 'C', 'claims', true, '{proposed,checked,verified,disputed,retracted}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('check', 'K', 'checks', false, '{recorded}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('note', 'N', 'notes', true, '{active,retired}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('term', 'G', 'terms', true, '{undefined,defined,retired}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('idea', 'I', 'ideas', true, '{open,used,dropped}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('search', 'S', 'searches', true, '{recorded,retired}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('source', 'F', 'sources', true, '{live,frozen,retired}');
INSERT INTO ctx.kinds (kind, letter, home, editable, statuses) VALUES ('link', 'L', 'links', true, '{active,retired}');


--
-- Data for Name: records; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('CTX', 'project', 'CTX', '2026-11-26 08:34:13.835077+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('CTX-Q-0001', 'question', 'CTX', '2026-11-26 08:36:00.859255+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('CTX-W-0001', 'words', 'CTX', '2026-11-26 08:36:00.881256+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('CTX-A-0001', 'answer', 'CTX', '2026-11-26 08:36:00.888869+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('SMP', 'project', 'SMP', '2026-11-26 08:36:00.897116+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('SMP-W-0001', 'words', 'SMP', '2026-11-26 08:36:00.901578+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('SMP-R-0001', 'rule', 'SMP', '2026-11-26 08:36:00.904171+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('SMP-D-0001', 'decision', 'SMP', '2026-11-26 08:36:00.904171+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('SMP-T-0001', 'task', 'SMP', '2026-11-26 08:36:00.904171+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('SMP-N-0001', 'note', 'SMP', '2026-11-26 08:36:00.904171+00');
INSERT INTO ctx.records (id, kind, project, created_at) VALUES ('SMP-L-0001', 'link', 'SMP', '2026-11-26 08:36:00.91669+00');


--
-- Data for Name: aliases; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.aliases (namespace, alias, record_id, recorded_at, by_agent) VALUES ('sample-ledger', 'D7', 'SMP-D-0001', '2026-11-26 08:36:00.91669+00', 'claude-code');
INSERT INTO ctx.aliases (namespace, alias, record_id, recorded_at, by_agent) VALUES ('sample-graph', 'D7', 'SMP-N-0001', '2026-11-26 08:36:00.91669+00', 'claude-code');


--
-- Data for Name: answers_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.answers_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, question_id, option, reason, reason_note) VALUES ('CTX-A-0001', 1, 'CTX', 'recorded', '{}', NULL, NULL, 'CTX-W-0001', NULL, '2026-11-26 08:36:00.888869+00', 'claude-code', 'SEED', NULL, 'CTX-Q-0001', 'Yes', NULL, 'no reason given');


--
-- Data for Name: audit_runs; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.audit_runs (id, at, as_of) OVERRIDING SYSTEM VALUE VALUES (1, '2026-11-26 08:36:00.928792+00', '2026-11-26 08:36:00.928792+00');


--
-- Data for Name: audit_findings; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.audit_findings (id, run_id, code, project, record_id, detail) OVERRIDING SYSTEM VALUE VALUES (1, 1, 'refusals', NULL, NULL, '1 writes refused by V3 in the last day');


--
-- Data for Name: checks_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: claims_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: counters; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.counters (project, letter, last) VALUES ('CTX', 'Q', 1);
INSERT INTO ctx.counters (project, letter, last) VALUES ('CTX', 'W', 1);
INSERT INTO ctx.counters (project, letter, last) VALUES ('CTX', 'A', 1);
INSERT INTO ctx.counters (project, letter, last) VALUES ('SMP', 'W', 1);
INSERT INTO ctx.counters (project, letter, last) VALUES ('SMP', 'R', 1);
INSERT INTO ctx.counters (project, letter, last) VALUES ('SMP', 'D', 1);
INSERT INTO ctx.counters (project, letter, last) VALUES ('SMP', 'T', 1);
INSERT INTO ctx.counters (project, letter, last) VALUES ('SMP', 'N', 1);
INSERT INTO ctx.counters (project, letter, last) VALUES ('SMP', 'L', 1);


--
-- Data for Name: decisions_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.decisions_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, text, delegation_item) VALUES ('SMP-D-0001', 1, 'SMP', 'proposed', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.904171+00', 'claude-code', 'SEED', NULL, 'Use the north bed for the trial rows.', NULL);
INSERT INTO ctx.decisions_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, text, delegation_item) VALUES ('SMP-D-0001', 2, 'SMP', 'proposed', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.91669+00', 'claude-code', 'SEED', NULL, 'Use the north bed for the trial rows, and the south bed for the controls.', NULL);


--
-- Data for Name: deliveries; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.deliveries (id, at, session, agent, project, hook, size_chars, given, left_out) OVERRIDING SYSTEM VALUE VALUES (1, '2026-11-26 08:36:00.91669+00', 'SEED', 'claude-code', 'SMP', 'D1', 1200, '{rules}', '{"older notes"}');


--
-- Data for Name: guard_events; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.guard_events (id, at, agent, session, project, rule, outcome, tool, detail) OVERRIDING SYSTEM VALUE VALUES (1, '2026-11-26 08:36:00.926629+00', 'claude-code', 'SEED', 'SMP', 'B1', 'denied', 'Write', 'a sample guard event');


--
-- Data for Name: ideas_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: lane_roles; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.lane_roles (role, agent, admin, read_all, read_projects, read_tag, draft_marker, hook_route, relays_words) VALUES ('postgres', 'admin', true, true, '{}', NULL, NULL, true, false);
INSERT INTO ctx.lane_roles (role, agent, admin, read_all, read_projects, read_tag, draft_marker, hook_route, relays_words) VALUES ('ctx_claude_code', 'claude-code', false, true, '{}', NULL, NULL, true, false);
INSERT INTO ctx.lane_roles (role, agent, admin, read_all, read_projects, read_tag, draft_marker, hook_route, relays_words) VALUES ('ctx_grok_bot', 'grok-bot', false, false, '{TS}', 'business', 'brief, not copy', false, true);
INSERT INTO ctx.lane_roles (role, agent, admin, read_all, read_projects, read_tag, draft_marker, hook_route, relays_words) VALUES ('ctx_chat', 'claude-chat', false, true, '{}', NULL, NULL, false, false);


--
-- Data for Name: lanes; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.lanes (role, project, kind, required_tag) VALUES ('ctx_claude_code', '*', '*', NULL);
INSERT INTO ctx.lanes (role, project, kind, required_tag) VALUES ('ctx_grok_bot', 'TS', 'task', 'business');
INSERT INTO ctx.lanes (role, project, kind, required_tag) VALUES ('ctx_grok_bot', 'TS', 'note', 'business');
INSERT INTO ctx.lanes (role, project, kind, required_tag) VALUES ('ctx_grok_bot', 'TS', 'question', 'business');
INSERT INTO ctx.lanes (role, project, kind, required_tag) VALUES ('ctx_grok_bot', 'TS', 'words', 'business');
INSERT INTO ctx.lanes (role, project, kind, required_tag) VALUES ('ctx_grok_bot', 'TS', 'link', 'business');


--
-- Data for Name: links_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.links_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, from_id, to_id, link_kind) VALUES ('SMP-L-0001', 1, 'SMP', 'active', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.91669+00', 'claude-code', 'SEED', NULL, 'SMP-T-0001', 'SMP-D-0001', 'serves');


--
-- Data for Name: notes_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.notes_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, text, note_type) VALUES ('SMP-N-0001', 1, 'SMP', 'active', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.904171+00', 'claude-code', 'SEED', NULL, 'Trays 4 and 5 drain slowly.', 'note');


--
-- Data for Name: project_links_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: projects_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.projects_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, name, project_kind, paths, aliases, residence, allowed_md_paths, protocol_sources, question_cap, focus, original_question, original_question_word, became) VALUES ('CTX', 1, 'CTX', 'active', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:34:13.834404+00', 'admin', NULL, NULL, 'ctx, the store itself', 'tool', '{}', '{}', 'cloud', '{}', '{}', 3, 'Questions about enrolling projects, and about ctx itself.', NULL, NULL, NULL);
INSERT INTO ctx.projects_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, name, project_kind, paths, aliases, residence, allowed_md_paths, protocol_sources, question_cap, focus, original_question, original_question_word, became) VALUES ('SMP', 1, 'SMP', 'active', '{}', 'CTX-A-0001', 'Yes', NULL, NULL, '2026-11-26 08:36:00.897116+00', 'claude-code', 'SEED', NULL, 'Sample project', 'project', '{}', '{}', 'cloud', '{}', '{}', 3, NULL, NULL, NULL, NULL);


--
-- Data for Name: questions_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.questions_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, text, options, deciding_facts, why_his, recommended, qtype, gating, action, approve_option, check_id, why_for, about, what_changed, norm, shape, why_necessary) VALUES ('CTX-Q-0001', 1, 'CTX', 'open', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.859255+00', 'claude-code', 'SEED', NULL, 'Enrol the sample project (SMP) in ctx?', '{Yes,"Not now"}', 'A sample.', 'It decides his project.', 'Yes', 'choice', false, NULL, 'Yes', NULL, NULL, '{SMP}', NULL, 'enrol the sample project smp in ctx', 'enrol the sample project smp in ctx | yes, not now', NULL);
INSERT INTO ctx.questions_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, text, options, deciding_facts, why_his, recommended, qtype, gating, action, approve_option, check_id, why_for, about, what_changed, norm, shape, why_necessary) VALUES ('CTX-Q-0001', 2, 'CTX', 'answered', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.888869+00', 'claude-code', 'SEED', NULL, 'Enrol the sample project (SMP) in ctx?', '{Yes,"Not now"}', 'A sample.', 'It decides his project.', 'Yes', 'choice', false, NULL, 'Yes', NULL, NULL, '{SMP}', NULL, 'enrol the sample project smp in ctx', 'enrol the sample project smp in ctx | yes, not now', NULL);


--
-- Data for Name: refusals; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.refusals (id, at, agent, session, tool, check_code, detail) OVERRIDING SYSTEM VALUE VALUES (1, '2026-11-26 08:36:00.91669+00', 'claude-code', 'SEED', 'add', 'V3', 'a sample refusal');


--
-- Data for Name: rules_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.rules_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, text, text_is_his, rule_kind, action, reason, why_question, reason_needed, scope_projects, scope_paths, scope_agents, ends_on, review_on, imported_from, reason_is_his, reason_word, open_ended_quote, open_ended_word, backing_word) VALUES ('SMP-R-0001', 1, 'SMP', 'proposed', '{}', NULL, NULL, 'SMP-W-0001', NULL, '2026-11-26 08:36:00.904171+00', 'claude-code', 'SEED', NULL, 'Water the seedlings before noon', true, 'rule', NULL, 'Sample reason.', NULL, NULL, '{SMP}', '{}', '{}', NULL, '2027-01-15', NULL, false, NULL, NULL, NULL, NULL);


--
-- Data for Name: searches_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: sources_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: tasks_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.tasks_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, title, detail, owner, due, task_type) VALUES ('SMP-T-0001', 1, 'SMP', 'open', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.904171+00', 'claude-code', 'SEED', NULL, 'Label the trays', NULL, 'claude-code', '2026-12-01 18:00:00+00', 'task');


--
-- Data for Name: terms_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: turns_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: v7_allowed_emails; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: why_fallback_ends; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: why_fallbacks; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--



--
-- Data for Name: words_v; Type: TABLE DATA; Schema: ctx; Owner: ctx_owner
--

INSERT INTO ctx.words_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, text, source_kind, source_ref, said_at, channel) VALUES ('CTX-W-0001', 1, 'CTX', 'captured', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.881256+00', 'claude-code', 'SEED', NULL, 'Yes', 'survey_answer', NULL, '2026-11-26 08:36:00.881256+00', NULL);
INSERT INTO ctx.words_v (id, version, project, status, tags, backing_answer, quote, quote_word, quote_cuts, recorded_at, by_agent, by_session, by_subagent, text, source_kind, source_ref, said_at, channel) VALUES ('SMP-W-0001', 1, 'SMP', 'captured', '{}', NULL, NULL, NULL, NULL, '2026-11-26 08:36:00.901578+00', 'claude-code', 'SEED', NULL, 'Water the seedlings before noon, and keep the trays out of direct sun.', 'source_line', 'sample/rules.md:3', '2026-10-02 17:00:00+00', NULL);


--
-- Name: audit_findings_id_seq; Type: SEQUENCE SET; Schema: ctx; Owner: ctx_owner
--

SELECT pg_catalog.setval('ctx.audit_findings_id_seq', 1, true);


--
-- Name: audit_runs_id_seq; Type: SEQUENCE SET; Schema: ctx; Owner: ctx_owner
--

SELECT pg_catalog.setval('ctx.audit_runs_id_seq', 1, true);


--
-- Name: deliveries_id_seq; Type: SEQUENCE SET; Schema: ctx; Owner: ctx_owner
--

SELECT pg_catalog.setval('ctx.deliveries_id_seq', 1, true);


--
-- Name: guard_events_id_seq; Type: SEQUENCE SET; Schema: ctx; Owner: ctx_owner
--

SELECT pg_catalog.setval('ctx.guard_events_id_seq', 1, true);


--
-- Name: refusals_id_seq; Type: SEQUENCE SET; Schema: ctx; Owner: ctx_owner
--

SELECT pg_catalog.setval('ctx.refusals_id_seq', 1, true);


--
-- PostgreSQL database dump complete
--

\unrestrict AT0hUT530pbbPoExbNe9UU4d7PdSVYuFLtmm2yboUwtSV2906NeTIs1Y142w41q

