"""ctx's Claude Code hooks and generator (round 2's plan B, sections 1.6 and 5.3; build step 3).

Vendored into each enrolled repo as .claude/ctx/ctx_hook.py, with .claude/ctx/config.json beside it (written by
scripts/enrol.py). Standard library only, so it runs on the laptop, the desktop and in cloud sessions.

    python -X utf8 .claude/ctx/ctx_hook.py <Event>     a Claude Code hook; the event's JSON arrives on stdin
    python -X utf8 .claude/ctx/ctx_hook.py headers     .mcp.json's headersHelper: the key, read from the key file
    python -X utf8 .claude/ctx/ctx_hook.py generate    the generator: this repo's AGENTS.md, and his page
    python -X utf8 .claude/ctx/ctx_hook.py lint FILE   C2, the lint on hand-written briefs
    python -X utf8 .claude/ctx/ctx_hook.py replay      replay the spool
    python -X utf8 .claude/ctx/ctx_hook.py trial       the trial's counts; trial sample OUT

What each part is, with plan B's codes:
    D1  SessionStart: ctx's working set (start_here), or the last cached one marked STORE UNREACHABLE.
    D2  PreToolUse on Agent: reads the brief; lints it (C2); denies it when a path it names has a rule in conflict
        or with an open question; keeps what the subagent must get, which SubagentStart (or, if that never fires,
        the subagent's first tool call) injects, whatever the brief says.
    D3  PreToolUse on Read, Edit, Write: another project's rules, a private source, an artifact's status, once per
        session.
    D4  UserPromptSubmit: his message stored verbatim (after the paid-work check, V7), then his earlier words, his
        terms and other sessions' changes since this session last synced.
    D5  PreCompact: what the summary must keep, and that ctx, not the summary, is the authority.
    B1  PreToolUse guards, no network: git add -A and commit -a; heredocs with backslash paths; writes into retired
        or shared-memory folders and frozen paths; new .md files outside the project's allowed list; hand edits to
        generated files, .claude/settings.local.json and python shims; running or loading the hook script; any use
        of the key folder or the key file (a command naming either path). Redirects are read outside quotes; when that
        reading is unsure (a comment, an open quote, $, a backtick, a cd, a shell or eval), the strict check applies:
        a write and a protected path named anywhere. B1 catches mistakes, not a determined session.
    B2  PreToolUse: send, post and publish tools, permanent deletes, force pushes, the site's main, new paid services
        and reserved steps are denied until his answer to an approval question names that exact action. A push to
        the site's main that changes no published path (config's published_paths, and .github/) is not gated (C1).
    B3  AskUserQuestion and the desktop app's wrap-up question go through ctx's queue; answers are recorded, picks
        as picks. With ctx up, a queue id must be an open question there. While ctx is down (no HTTP reply, a
        timeout or a 5xx), a question goes through, with a queue id or without, and is spooled as an ask: two a turn,
        six a session, and never one this session already asked. A refusing reply (4xx) is not down: B3 refuses.
    B4  Stop: a gating question of this session still open, and this turn edited files: blocked.
    B5  Stop: a working turn with no log_turn: blocked once.
    B6  PreToolUse after a compaction: no edits until the listed sources are read again.
    B7  Stop: "checked", "verified", "tested", "fixed" or "done", not negated, with no check record: blocked once,
        unless a file the reply names by path was read, or, when it names none, anything was read or run (a known
        gap). Git Bash and Windows spellings of a path match; web addresses are no paths.
    B4, B5 and B7 each block at most once per stop chain (from a Stop with stop_hook_active false to the Stop that
    lets Claude stop), so a later rule can still block after an earlier one did, and the chain always ends.
    The key never enters a session: only the headers helper and these scripts read it, and B1 refuses any tool that
    names the key folder. If the store can't be reached, captures and guard events go to a local spool and are
    replayed later; B1 to B7 keep working, except B2's approval look-up, which then denies.
    A malformed reply from the door counts as no reply. A hook error fails closed: PreToolUse then denies the tool
    call, saying so, and his message or answer is kept on this computer (round 3 of the fix pass).
"""
import contextlib
import fnmatch
import hashlib
import html
import io
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUTPUT_CAP = 9500          # Claude Code cuts hook output at about 10,000 characters
D1_BUDGET = 8000           # start_here's budget, in characters, inside that cap
QID = re.compile(r"\b[A-Z][A-Z0-9]{1,5}-Q-\d{4}\b")
AID = re.compile(r"\b[A-Z][A-Z0-9]{1,5}-[AW]-\d{4}\b")
ANY_ID = re.compile(r"\b[A-Z][A-Z0-9]{1,5}-[A-Z]-\d{4}\b")
STAMP_MARK = "<!-- ctx: generated from ctx"


class Unreachable(Exception):
    """The door couldn't be used. http: the status it answered with, or None when nothing answered (no connection,
    or a timeout)."""
    def __init__(self, message="", http=None):
        super().__init__(message)
        self.http = http


# ---------------------------------------------------------------------------------------------- set-up and state

def load_config():
    cfg = json.loads((HERE / "config.json").read_text(encoding="utf-8"))
    cfg.setdefault("repo", str(HERE.parent.parent))
    return cfg


def now_local():
    return datetime.now().astimezone()


def clock():
    t = now_local()
    return t.strftime("%Y-%m-%d %H:%M:%S ") + (t.tzname() or "local")


def norm(p):
    return re.sub(r"/+", "/", str(p or "").replace("\\", "/")).rstrip("/").lower()


def inside(path, folder):
    p, f = norm(path), norm(folder)
    return bool(f) and (p == f or p.startswith(f + "/"))


def state_dir(cfg, session):
    d = Path(cfg["repo"]) / ".claude" / "ctx" / "state" / re.sub(r"[^\w.-]", "_", session or "no-session")
    d.mkdir(parents=True, exist_ok=True)
    return d


def shared_dir(cfg):
    d = Path(cfg["repo"]) / ".claude" / "ctx" / "state"
    d.mkdir(parents=True, exist_ok=True)
    return d


def log_event(cfg, session, kind, **data):
    """The session's own log of what happened, append-only (parallel hooks append; nothing rewrites it)."""
    with open(state_dir(cfg, session) / "events.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps({"t": time.time(), "kind": kind, **data}) + "\n")


def events(cfg, session):
    p = state_dir(cfg, session) / "events.jsonl"
    out = []
    if p.exists():
        for line in p.read_text(encoding="utf-8").splitlines():
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
    return out


def since_last(evs, kind):
    """The events after the last one of this kind (all of them if there is none)."""
    idx = max((i for i, e in enumerate(evs) if e["kind"] == kind), default=-1)
    return evs[idx + 1:]


def session_map(cfg):
    try:
        return json.loads((shared_dir(cfg) / "map.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


# ------------------------------------------------------------------------------------------------- the door

def key_text(cfg):
    kf = cfg.get("key_file")
    if kf and os.path.exists(kf):
        return Path(kf).read_text(encoding="utf-8").strip()
    return None   # in a cloud session the agent proxy adds the key (plan B 1.7): none on the VM


def door(cfg, call, args, session=None, subagent=None, timeout=None):
    """One call on the door's hook route. Returns (ok, text, code). Raises Unreachable, and nothing else: a malformed
    reply (http.client's IncompleteRead or BadStatusLine, any HTTPException) or any other error is Unreachable too,
    with no HTTP status, so the guards fail closed instead of the hook crashing (round 3 of the fix pass,
    item 1: a crash exits 1, and Claude Code then runs the tool)."""
    t0 = time.time()
    try:
        headers = {"content-type": "application/json"}
        key = key_text(cfg)
        if key:
            headers["authorization"] = f"Bearer {key}"
        if session:
            headers["x-ctx-session"] = session
        if subagent:
            headers["x-ctx-subagent"] = subagent
        req = urllib.request.Request(cfg["door"].rstrip("/") + "/hook", method="POST", headers=headers,
                                     data=json.dumps({"call": call, "args": args}).encode("utf-8"))
        with urllib.request.urlopen(req, timeout=timeout or cfg.get("timeout", 8)) as res:
            body = json.loads(res.read().decode("utf-8"))
        if not isinstance(body, dict):
            raise ValueError("the reply is not a JSON object")
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read().decode("utf-8"))
        except Exception:
            body = {}
        body = body if isinstance(body, dict) else {}
        note_call(cfg, call, "refused" if e.code < 500 else "down", t0, f"HTTP {e.code}")
        raise Unreachable(f"HTTP {e.code} {body.get('error', '')}".strip(), http=e.code)
    except (urllib.error.URLError, OSError, ValueError) as e:
        note_call(cfg, call, "down", t0, type(e).__name__)
        raise Unreachable(str(e), http=200 if isinstance(e, ValueError) else None)   # ValueError: a reply, unreadable
    except Exception as e:   # IncompleteRead, BadStatusLine, any other HTTPException or error: no usable reply
        note_call(cfg, call, "down", t0, type(e).__name__)
        raise Unreachable(f"{type(e).__name__}: {e}"[:200])
    note_call(cfg, call, "answered", t0)
    text = body.get("text")
    text = text if isinstance(text, str) else "" if text is None else json.dumps(text)
    return bool(body.get("ok")), text, body.get("code")


def note_call(cfg, call, outcome, t0, error=None):
    """The trial's reachability count (plan B 8.1, day 7: "Is the store reachable 99% of the time?"): one line per
    door call, on this computer, in the git-ignored state folder. answered: the door replied; refused: it replied
    with a 4xx (a key or route problem, so the store was up but this caller couldn't use it); down: no reply, a
    timeout or a 5xx (a paused or sleeping project answers this way). Never raises: a full disk mustn't stop a hook."""
    try:
        line = {"t": round(t0, 3), "call": call, "outcome": outcome, "ms": int((time.time() - t0) * 1000)}
        if error:
            line["error"] = error
        with open(shared_dir(cfg) / "door-calls.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(line) + "\n")
    except Exception:
        pass


def door_json(cfg, call, args, session=None, **kw):
    ok, text, code = door(cfg, call, args, session, **kw)
    if not ok:
        raise RuntimeError(text)
    return json.loads(text)


# ----------------------------------------------------------------------------------------- spool (plan B 1.6)

def usable_dir(path):
    """True when path is an absolute path on this computer's OS whose parent folder exists. config.json is committed
    with the laptop's paths (enrol.py), so a cloud session on Linux reads Windows paths such as C:\\ctx\\spool: Linux
    takes that for a relative name, and a folder by that literal name would be made in the working tree."""
    if not path:
        return False
    p = path.rstrip("\\/")
    if os.name != "nt" and ("\\" in p or re.match(r"^[A-Za-z]:", p)):
        return False   # a Windows path, on Linux or macOS
    if not os.path.isabs(p):
        return False   # relative: it would land wherever the hook happens to run
    parent = os.path.dirname(p)
    return bool(parent) and parent != p and os.path.isdir(parent)


def spool_dir(cfg):
    """The configured spool, if it is usable here; otherwise the repo's .claude/ctx/spool. Either way the folder
    carries its own .gitignore, so the spool (which can hold his words) is never picked up by git, even where the
    enrolment's .claude/ctx/.gitignore is missing."""
    d = cfg.get("spool_dir")
    if not usable_dir(d):
        d = str(Path(cfg["repo"]) / ".claude" / "ctx" / "spool")
    os.makedirs(d, exist_ok=True)
    ignore = os.path.join(d, ".gitignore")
    if not os.path.exists(ignore):
        try:
            with open(ignore, "w", encoding="utf-8", newline="\n") as f:
                f.write("# ctx's spool: captured messages waiting for the store. Never committed.\n*\n")
        except OSError:
            pass
    return d


def spool(cfg, call, args, session):
    with open(os.path.join(spool_dir(cfg), "spool.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps({"call": call, "args": args, "session": session,
                            "at": datetime.now(timezone.utc).isoformat()}) + "\n")


def spool_count(cfg):
    p = os.path.join(spool_dir(cfg), "spool.jsonl")
    if not os.path.exists(p):
        return 0
    return sum(1 for line in open(p, encoding="utf-8") if line.strip())


def replay(cfg, limit_seconds=4.0):
    """Sends what was spooled, oldest first; stops at the first failure to reach the store. A write the store refuses
    is kept in a separate file for him, not dropped. "capture_then_answer" stores his words, then records them as his
    answer to the question they answer; if the words are stored but the answer can't be sent, only the answer is kept
    for the next replay, so nothing is stored twice."""
    p = os.path.join(spool_dir(cfg), "spool.jsonl")
    if not os.path.exists(p):
        return 0
    lines = [l for l in open(p, encoding="utf-8").read().splitlines() if l.strip()]
    sent, start, keep = 0, time.time(), []

    def refused(line, text):
        with open(os.path.join(spool_dir(cfg), "refused.jsonl"), "a", encoding="utf-8") as f:
            f.write(json.dumps({"line": line, "refused": text}) + "\n")

    for i, line in enumerate(lines):
        if time.time() - start > limit_seconds:
            keep.extend(lines[i:])
            break
        try:
            item = json.loads(line)
            sid = item.get("session")
            if item["call"] == "capture_then_answer":
                ok, text, _ = door(cfg, "capture", item["args"]["capture"], sid, timeout=4)
                m = ANY_ID.search(text) if ok else None
                if not m:
                    refused(line, text if not ok else "stored, but no id came back: the answer was not recorded")
                    continue
                answer = {**item["args"]["answer"], "quote_word": m.group(0)}
                try:
                    ok, text, _ = door(cfg, "answer", answer, sid, timeout=4)
                except Unreachable:
                    keep.append(json.dumps({**item, "call": "answer", "args": answer}))
                    keep.extend(lines[i + 1:])
                    break
            else:
                ok, text, _ = door(cfg, item["call"], item["args"], sid, timeout=4)
        except Unreachable:
            keep.extend(lines[i:])
            break
        except (ValueError, KeyError, TypeError):
            ok, text = False, "unreadable spool line"
        if ok:
            sent += 1
        else:
            refused(line, text)
    tmp = p + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("".join(l + "\n" for l in keep))
    os.replace(tmp, p)
    return sent


def guard_event(cfg, session, rule, outcome, tool, detail):
    """Logs a denial or block by rule (plan B 5.3 and 8.2), spooled if the store can't be reached. A detail holding
    a paid-work marker is not sent (V7). Never raises: it runs after the refusal is printed, and a refusal never
    waits on logging (round 3 of the fix pass, item 1)."""
    try:
        detail = (detail or "")[:500]
        try:
            if paid_work(cfg, detail):
                detail = "(withheld: it holds a paid-work marker)"
        except Exception:
            detail = "(withheld: the paid-work markers could not be read)"
        args = {"project": cfg["project"], "rule": rule, "outcome": outcome, "tool": tool, "detail": detail}
        try:
            log_event(cfg, session, "guard", rule=rule, outcome=outcome)
        except Exception:
            pass
        try:
            door(cfg, "log_guard", args, session, timeout=3)
        except Unreachable:
            spool(cfg, "log_guard", args, session)
    except Exception:
        pass


# ------------------------------------------------------------------------------- V7's paid-work markers (local)

def markers(cfg):
    f = cfg.get("markers_file")
    if not f or not os.path.exists(f):
        return []
    return [l.strip().lower() for l in Path(f).read_text(encoding="utf-8").splitlines()
            if l.strip() and not l.strip().startswith("#")]


def paid_work(cfg, text):
    """True when the text holds one of his paid-work markers (plan B 1.4 V7: "a local list he keeps")."""
    low = (text or "").lower()
    return any(m in low for m in markers(cfg))


def hold_back(cfg, session, text):
    """A message with a paid-work marker stays in a local file beside his list (V7, plan B 1.4; the mechanism of
    plan B 5.2 question 6's option A)."""
    folder = os.path.dirname(cfg["markers_file"])
    with open(os.path.join(folder, "held-back.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps({"at": clock(), "project": cfg["project"], "session": session, "text": text}) + "\n")


# ------------------------------------------------------------------------------------------------ output

def emit(event, context=None, **extra):
    out = dict(extra)
    if context:
        out["hookSpecificOutput"] = {"hookEventName": event, "additionalContext": context[:OUTPUT_CAP]}
    if out:
        print(json.dumps(out))


def deny(reason, context=None):
    out = {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}
    print(json.dumps({"hookSpecificOutput": out}))


def pre_output(context=None, updated=None, allow=False):
    if not context and updated is None:
        return
    out = {"hookEventName": "PreToolUse"}
    if allow:
        out["permissionDecision"] = "allow"   # only ctx's own tools: the door, whose every write ctx checks
    if context:
        out["additionalContext"] = context[:OUTPUT_CAP]
    if updated is not None:
        out["updatedInput"] = updated
    print(json.dumps({"hookSpecificOutput": out}))


# Openers of messages that arrive as prompts but aren't his. UserPromptSubmit also fires for a message another session
# sends, a scheduled task firing and a background subagent's report (Claude Code's hooks page, read 2026-11-26).
# Plain-text openers, with where each was seen:
#   "Another Claude session sent a message"  another Claude Code session's message, as the receiving session's
#       transcript shows it
#   "Background (from the session that started this one):"  the desktop app's first message in a session another
#       session started (start_session): the starter's brief, not his (seen 2026-11-29)
#   "A message from this project's coordinator session"  Claude Duet relaying its coordinator's note to one of its
#       own sessions, followed by <coordinator-relay> (seen in a Duet session, 2026-11-26)
# Tags, besides the app's own events above:
#   <scheduled-task name="..." file="...">  a desktop-app scheduled task firing; the prompt is the task's file, written
#       by a session, not typed by him (a daily scheduled task's transcripts, 2026-11-22 to 11-27, whose
#       entries carry origin "task-notification" and turnOrigin "scheduled")
#   <artifact-content-authored-by-others  the app's marker on text other people or agents wrote (seen leading
#       compaction summaries in this computer's transcripts, 2026-11-24 and 11-25)
AUTOMATED = re.compile(r"^[\s﻿]*(<(task-notification|cross-session-message|side-sessions-event|system-reminder|"
                       r"ci-monitor-event|command-name|command-message|local-command|bash-input|bash-stdout|"
                       r"user-prompt-submit-hook|coordinator-relay|scheduled-task|"
                       r"artifact-content-authored-by-others)\b|\[SYSTEM NOTIFICATION|"
                       r"Another Claude session sent a message\b|"
                       r"Background \(from the session that started this one\):|"
                       r"A message from this project['’]s coordinator session\b)")


# The app's queued notices: whole <system-reminder>...</system-reminder> blocks put ahead of the message that arrives
# with them, about other sessions (seen twice on 2026-11-28 ahead of his own typed message or button pick, which a
# hook then read as not his: the fix pass's item 7).
# Round 2 (item 4): a notice's body can quote the closing tag (a reminder showing this file's own
# code did), which ended the match early and stored the rest of the notice as his words. The cut now fails toward
# losing a little of his text, never toward storing the app's text as his.
# Round 3 (item 2): a leading notice whose body quotes both tags could still leave notice text in
# what was stored as his. Now the prompt is read as a run of tags with text between them, and his part must be the one
# stretch of text outside every notice; when that isn't clear, nothing of the prompt is stored as his.
REMINDER_TAG = re.compile(r"<(/?)system-reminder\b[^>]*>", re.I)
ANY_REMINDER = re.compile(r"</?system-reminder", re.I)


def _trim(s):
    return s.strip().strip("﻿").strip()


def split_his(prompt):
    """The prompt read for the app's notices around his words: (his part, how). how is "plain" (no notice: the prompt
    unchanged), "cut" (his part, notices taken off), "none" (notices and nothing else) or "unsure" (his part "").
    The text between tags is his only where it is outside every notice: after the start or a closing tag, and before
    an opening tag or the end. Text after an opening tag, or before a closing tag, is a notice's body, even when the
    body quotes a tag. His part is clear when exactly one stretch of text is outside, and:
    - no closing tag comes first (a close with no notice open is no structure ctx knows);
    - a notice that never closes, after his part, opens at the start of a line (as the app puts them);
    - his part holds no <system-reminder or </system-reminder at all.
    Anything else is unsure: losing his text in a rare case is acceptable, storing the app's text as his is not."""
    text = prompt or ""
    tags = list(REMINDER_TAG.finditer(text))
    if not tags:
        return ("", "unsure") if ANY_REMINDER.search(text) else (text, "plain")
    if tags[0].group(1):
        return "", "unsure"
    kinds = ["start"] + ["close" if t.group(1) else "open" for t in tags] + ["end"]
    edges = [0] + [x for t in tags for x in (t.start(), t.end())] + [len(text)]
    outside = []
    for k in range(len(tags) + 1):
        gap = text[edges[2 * k]:edges[2 * k + 1]]
        if _trim(gap) and kinds[k] in ("start", "close") and kinds[k + 1] in ("open", "end"):
            outside.append((k, gap))
    if not outside:
        return "", "none"
    if len(outside) > 1:
        return "", "unsure"
    k, gap = outside[0]
    last = tags[-1]
    if not last.group(1) and k < len(tags) and not re.search(r"(^|\n)[ \t﻿]*$", text[:last.start()]):
        return "", "unsure"   # a notice that never closes, opening mid-line after his text
    his = _trim(gap)
    if ANY_REMINDER.search(his):
        return "", "unsure"
    return his, "cut"


def his_part(prompt):
    """The prompt without the app's notices around it, which are not his words (split_his): "" when there is nothing
    of his, or when what is his isn't clear. A prompt without notices comes back unchanged. What is left is judged by
    automated() and, when it is his, is the only part stored as his words."""
    return split_his(prompt)[0]


def automated(prompt):
    """Messages that arrive as prompts but aren't his: task notifications, other sessions' messages (Claude Code's
    and Claude Duet's), app events. Only the opening counts, after the app's queued notices are taken off (his_part):
    a message of his that quotes one of these later on is still his, and notices alone are not his. Returns the
    opener that matched, or None; "unsure" when what is his among the notices isn't clear (split_his)."""
    rest, how = split_his(prompt)
    if how == "unsure":
        return "unsure"
    if not rest.strip():
        return "system-reminder" if (prompt or "").strip() else "empty"
    m = AUTOMATED.match(rest)
    if m:
        return m.group(1)[:60]
    if "SYSTEM NOTIFICATION - NOT USER INPUT" in rest[:300]:
        return "SYSTEM NOTIFICATION - NOT USER INPUT"
    return None

# Text he pastes arrives inside <pasted_content id="...">...</pasted_content id="..."> (the desktop app). It stays part
# of his message and is stored with it, as plan B 1.6 says: he pastes his own words between windows too (his answer,
# 2026-11-27). So no opener above may match <pasted_content.

# ------------------------------------------------------------------------------------------- D1: SessionStart

def working_set_cache(cfg):
    return shared_dir(cfg) / f"working-set-{cfg['project']}.txt"


def session_start(cfg, ev):
    sid = ev.get("session_id")
    source = ev.get("source", "startup")
    log_event(cfg, sid, "start", source=source)
    t0 = time.time()

    def left():   # the hook's timeout is 60 s (enrol.py); the working set must be out well before that
        return 25 - (time.time() - t0)

    parts, notes = [], []
    reachable = True
    try:
        ok, text, _ = door(cfg, "start_here", {"project": cfg["project"], "budget": D1_BUDGET}, sid, timeout=8)
        if not ok:
            raise RuntimeError(text)
        working_set_cache(cfg).write_text(json.dumps({"at": clock(), "text": text}), encoding="utf-8")
        parts.append(text)
    except (Unreachable, RuntimeError) as e:
        reachable = False
        try:
            cached = json.loads(working_set_cache(cfg).read_text(encoding="utf-8"))
            parts.append(f"STORE UNREACHABLE ({e}) at {clock()}. This is the last working set ctx gave, from "
                         f"{cached['at']}: it may be stale. His messages and guard events are spooled locally and "
                         "sent when ctx is back. B2 denies gated actions until then.\n" + cached["text"])
        except (OSError, ValueError, KeyError):
            parts.append(f"STORE UNREACHABLE ({e}) at {clock()}, and there is no cached working set. Don't rely on "
                         "any summary, seed or file for rules or decisions until ctx answers; ask.")
    # How this session started, so the trial can tell which working set followed a compaction (plan B 8.2). Its own
    # time goes with it, so a mark spooled while the store was down still lines up with the delivery and the guards.
    mark = {"project": cfg["project"], "at": datetime.now(timezone.utc).isoformat(),
            "kind": source if source in ("startup", "resume", "clear", "compact") else "startup"}
    if reachable and left() > 12:
        try:
            door(cfg, "log_session_mark", mark, sid, timeout=3)
        except Unreachable:
            spool(cfg, "log_session_mark", mark, sid)
    else:
        spool(cfg, "log_session_mark", mark, sid)
    if reachable:
        sent = replay(cfg, limit_seconds=min(4.0, max(0.0, left() - 15)))
        if sent:
            notes.append(f"{sent} spooled records were sent to ctx.")
        if left() > 10:
            try:
                m = door_json(cfg, "session_map", {"project": cfg["project"]}, sid, timeout=min(8, left() - 2))
                (shared_dir(cfg) / "map.json").write_text(json.dumps(m), encoding="utf-8")
            except (Unreachable, RuntimeError, ValueError) as e:
                notes.append(f"ctx's map for the guards could not be refreshed ({e}); the last one is used.")
    if source == "compact":
        log_event(cfg, sid, "compact")
        need = list((session_map(cfg).get("project") or {}).get("protocol_sources") or [])   # without the network
        if reachable and left() > 5:
            try:
                s = door_json(cfg, "sources_for", {"project": cfg["project"]}, sid, timeout=min(6, left() - 2))
                need = list(s.get("protocol") or []) + [p for t in s.get("tasks") or [] for p in t.get("paths") or []]
            except (Unreachable, RuntimeError, ValueError):
                pass
        log_event(cfg, sid, "b6_sources", paths=need)
        if need:
            notes.append("B6: this session was just compacted. Before editing, read these again: "
                         + "; ".join(need) + ".")
    if reachable and left() > 6:
        try:
            changed = generate_agents(cfg, sid, timeout=min(8, left() - 2))
            if changed:
                notes.append(changed)
        except (Unreachable, RuntimeError, ValueError, OSError) as e:
            notes.append(f"AGENTS.md could not be regenerated ({e}).")
    refresh_page_later(cfg)
    notes.append(f"Clock time: {clock()}. This session's id, which ctx's tools are given automatically: {sid}. "
                 "Hooks in force here: D1 to D5, B1 to B7 (plan B 1.6).")
    emit("SessionStart", "\n".join(parts + notes))


# ----------------------------------------------------------------------------------------- D4: his message

def capture_later(cfg, sid, capture, answer=None):
    """D4: his words go to ctx in the background ("async", plan B 1.6), and are spooled if ctx can't be reached;
    a pick that answers a question is recorded as that answer once its words are stored."""
    job = state_dir(cfg, sid) / f"capture-{time.time_ns()}.json"
    job.write_text(json.dumps({"session": sid, "capture": capture, "answer": answer,
                               "at": datetime.now(timezone.utc).isoformat()}), encoding="utf-8")
    try:
        flags = 0x00000008 | 0x00000200 if os.name == "nt" else 0
        subprocess.Popen([sys.executable, "-X", "utf8", str(Path(__file__)), "capture-worker", str(job)],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=flags, close_fds=True)
    except OSError:
        capture_worker(cfg, str(job))


def capture_worker(cfg, job_path):
    job = json.loads(Path(job_path).read_text(encoding="utf-8"))
    sid, capture, answer = job["session"], job["capture"], job.get("answer")
    late = {**capture, "channel": "spool", "said_at": job["at"]}
    stored = False
    try:
        ok, text, _ = door(cfg, "capture", capture, sid, timeout=10)
        m = ANY_ID.search(text) if ok else None
        if not ok or not m:
            with open(os.path.join(spool_dir(cfg), "refused.jsonl"), "a", encoding="utf-8") as f:
                f.write(json.dumps({"capture": capture, "refused": text if not ok else "stored; no id came back"}) + "\n")
            stored = ok
            return
        stored = True
        log_event(cfg, sid, "captured", word=m.group(0))
        if answer:
            try:
                door(cfg, "answer", {**answer, "quote_word": m.group(0)}, sid, timeout=10)
            except Unreachable:
                spool(cfg, "answer", {**answer, "quote_word": m.group(0)}, sid)     # his words are already stored
    except Unreachable:
        if not stored:
            spool(cfg, "capture_then_answer" if answer else "capture",
                  {"capture": late, "answer": answer} if answer else late, sid)
    except Exception:   # anything else: his words are kept in the spool, never lost
        if not stored:
            spool(cfg, "capture_then_answer" if answer else "capture",
                  {"capture": late, "answer": answer} if answer else late, sid)
    finally:
        try:
            os.remove(job_path)
        except OSError:
            pass


STALE_SKIP = {".git", "node_modules", ".venv", "venv", "env", "dist", "build", "state", "spool", "__pycache__",
              "secrets", ".claude", ".next", "target", "vendor"}


def stale_lines(cfg, qid, limit=12, seconds=2.0):
    """C2's second half (plan B section 2, R-0010 PF-1): once his answer to a question is recorded, every line in
    this repo's text documents that still says that question waits on him is shown, so it can be updated. No network;
    documents only (.md, .txt), no more than two seconds."""
    out, t0 = [], time.time()
    for root, dirs, files in os.walk(cfg["repo"]):
        dirs[:] = [d for d in dirs if d not in STALE_SKIP]
        for f in files:
            if time.time() - t0 > seconds or len(out) >= limit:
                return out
            if not f.lower().endswith((".md", ".txt")):
                continue
            p = os.path.join(root, f)
            try:
                if os.path.getsize(p) > 1_000_000:
                    continue
                for n, line in enumerate(open(p, encoding="utf-8", errors="replace"), 1):
                    if qid in line and WAITS.search(line):
                        out.append(f"{os.path.relpath(p, cfg['repo'])}:{n}: {line.strip()[:140]}")
            except OSError:
                continue
    return out


def user_prompt(cfg, ev, done=None):
    """D4. done, when given, is marked "kept" once his message is handed to the capture or held back, so that
    user_prompt_safe never keeps it twice."""
    done = {} if done is None else done
    sid = ev.get("session_id")
    prompt = ev.get("prompt") or ""
    buttons = [e for e in since_last(events(cfg, sid), "turn_start") if e["kind"] == "buttons"]
    log_event(cfg, sid, "turn_start")
    opener = automated(prompt)
    if opener:
        done["kept"] = "not his"
        # which opener, never the text: for the real-session check. "unsure": notices whose structure isn't clear, so
        # nothing of it is stored as his (round 3 of the fix pass, item 2).
        log_event(cfg, sid, "not_his", opener=opener)
        return
    if his_part(prompt) != prompt:
        log_event(cfg, sid, "reminders_cut")            # the app's notices ahead of his words: not stored as his
        prompt = his_part(prompt)
    lines = [f"His message arrived at {clock()} (from the clock)."]
    if paid_work(cfg, prompt):
        hold_back(cfg, sid, prompt)
        done["kept"] = "held back"
        guard_event(cfg, sid, "V7", "held_back", "UserPromptSubmit", "a message with a paid-work marker stayed local")
        lines.append("This message holds one of his paid-work markers: it stays on this computer and is not sent to "
                     "ctx (V7). Don't copy it into ctx records.")
        emit("UserPromptSubmit", "\n".join(lines))
        return
    # A reply button of the desktop app's wrap-up question sends the button's label: his pick, not his words (B3).
    pick = buttons[-1] if buttons and prompt.strip() in buttons[-1].get("labels", []) else None
    args = {"project": cfg["project"], "text": prompt, "source_kind": "survey_answer" if pick else "message",
            "channel": "claude-code button" if pick else "claude-code"}
    if pick:
        args["tags"] = ["picked"]
    answer = {"question_id": pick["question"], "option": prompt.strip()} if pick and pick.get("question") else None
    capture_later(cfg, sid, args, answer)
    done["kept"] = "captured"
    if answer:
        lines.append(f"His pick \"{prompt.strip()}\" answers {pick['question']}; ctx records it as his answer.")
        stale = stale_lines(cfg, pick["question"])
        if stale:
            lines.append(f"C2: these lines still say {pick['question']} waits on him; update them:\n" + "\n".join(stale))
    try:
        ok, text, _ = door(cfg, "prompt_context", {"project": cfg["project"], "text": prompt}, sid, timeout=6)
        if ok and text:
            # his new message is being stored at the same moment: don't show it back to him as an earlier one
            lines.append(re.sub(r'HIS (WORDS|PICK) \S+ \([^)]*\): "' + re.escape(prompt) + r'"[^\n]*\n?', "", text))
    except Unreachable as e:
        lines.append(f"STORE UNREACHABLE ({e}): his message is spooled on this computer and will be stored later.")
    emit("UserPromptSubmit", "\n".join(lines))


# Round 3 of the fix pass (item 1): a hook that crashes exits 1, and Claude Code then goes on as if
# the hook weren't there. So UserPromptSubmit never loses his message to a crash, his AskUserQuestion answers are kept
# the same way, and PreToolUse refuses (pre_tool_safe).

def keep_unsent(cfg, sid, capture, why):
    """Keeps his words on this computer, never sent: the spool's refused.jsonl, where replay keeps what it can't send,
    for him to look at."""
    with open(os.path.join(spool_dir(cfg), "refused.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps({"capture": capture, "session": sid, "refused": why}) + "\n")


def keep_words(cfg, sid, text, channel, source_kind="message"):
    """His words, after a hook error: spooled as a capture (plan B 1.6's spool; replay stores them), held back when
    they hold a paid-work marker (V7), and kept unsent when the markers can't be read. Returns where they went."""
    capture = {"project": cfg.get("project"), "text": text, "source_kind": source_kind, "channel": channel,
               "said_at": datetime.now(timezone.utc).isoformat()}
    try:
        held = paid_work(cfg, text) if cfg.get("project") else None
    except Exception:
        held = None
    if held is False:
        spool(cfg, "capture", {**capture, "channel": "spool"}, sid)
        return "spooled on this computer, and stored when the hook next reaches ctx"
    if held:
        try:
            hold_back(cfg, sid, text)
            return "held back on this computer: it holds a paid-work marker (V7)"
        except Exception:
            pass
    keep_unsent(cfg, sid, capture, "a hook error, and the paid-work markers or the config could not be read: not "
                                   "sent, so that paid work can't reach ctx (V7)")
    return "kept unsent on this computer, in the spool's refused.jsonl, for Josh to look at"


def user_prompt_safe(cfg, ev, error=None):
    """D4, never losing his message: when user_prompt (or loading the config, error) fails before his message was
    handed to the capture, what is his of it is kept (keep_words). What isn't his is still not kept."""
    done = {}
    if error is None:
        try:
            return user_prompt(cfg, ev, done)
        except Exception as e:
            error = e
    sid, prompt = ev.get("session_id"), ev.get("prompt") or ""
    where = "already handed to the capture"
    try:
        if not done.get("kept"):
            if automated(prompt):
                return
            text = his_part(prompt)
            where = keep_words(cfg, sid, text, "claude-code") if text.strip() else "empty"
        try:
            log_event(cfg, sid, "hook_error", hook="UserPromptSubmit", error=type(error).__name__)
        except Exception:
            pass
    except Exception as e:
        where = f"not kept: {type(e).__name__}"
    emit("UserPromptSubmit", f"ctx's UserPromptSubmit hook hit an error ({type(error).__name__}). His message: {where}.")


# ----------------------------------------------------------------------------------- B1: guards, no network

HEREDOC = re.compile(r"<<-?\s*(['\"]?)([A-Za-z_]\w*)\1")   # a delimiter is a word, so 1 << 2 is no heredoc
GIT_GLOBAL_WITH_VALUE = {"-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"}
COMMIT_WITH_VALUE = {"-m", "--message", "-F", "--file", "--author", "--date", "-C", "-c", "--reuse-message",
                     "--reedit-message", "--fixup", "--squash", "--trailer", "-t", "--template", "--cleanup"}
SEPARATORS = {";", "&&", "||", "|", "&", "(", ")", "\n"}
# Commands that write files, besides redirects (redirect_targets reads those, with their targets). ln counts only as
# a command word (runs_ln, write_ops: round 3 of the fix pass, item 5).
WRITE_OPS = re.compile(r"(\btee\b|\bcp\b|\bmv\b|\brm\b|\bsed\s+-i|\bSet-Content\b|\bAdd-Content\b|\bOut-File\b|"
                       r"\bNew-Item\b|\bCopy-Item\b|\bMove-Item\b|\bRemove-Item\b|\bmkdir\b|\btouch\b|"
                       r"\bmklink\b)", re.I)
# Where a redirect writes nothing: the null device (sh, PowerShell, cmd.exe) and the terminal's own streams.
NULL_TARGETS = {"/dev/null", "$null", "nul", "nul:", "\\\\.\\nul", "/dev/stdout", "/dev/stderr", "/dev/tty"}
# The same, read off the raw text (for the strict check, which doesn't trust the quote reading): what is left of the
# command once these are taken out has a ">" only if some redirect may write a file.
NULL_OR_DUP = re.compile(r"(\d*|&|\*)>>?\|?\s*(&\s*(\d+|-)|/dev/(null|stdout|stderr|tty)|\$null|nul:?)"
                         r"(?![^\s;&|()<>])", re.I)
# When the quote reading of redirects is unsure (round 2 of the fix pass, item 2), B1 falls back
# to the strict check of before: a write and a generated or frozen path named anywhere in the command. Unsure: command
# substitution, process substitution or a backtick anywhere (bash's `...`, PowerShell's escape); a cd first (the
# targets are then relative to another folder); a shell, eval or a program that runs its argument as code.
UNSURE_TEXT = re.compile(r"\$\(|`|[<>]\(|<#")
CD_WORDS = {"cd", "pushd", "chdir", "set-location", "push-location", "sl"}
EVALUATORS = {"eval", "iex", "invoke-expression", "source", "awk", "gawk", "mawk", "perl", "start-process", "ssh", "su",
              "wsl"}


def writes_by_redirect(text):
    """Whether the raw text has a redirect that may write a file: any ">" left once stream duplications and the null
    device are taken out (quotes not trusted)."""
    return ">" in NULL_OR_DUP.sub(" ", text)


def read_redirects(text):
    """The files a command's output redirects write to, and whether the reading is unsure: (targets, unsure). Unsure:
    the quote scan ends inside an open quote, a # comment appears (its apostrophes would be read as quotes), or a
    target holds $, a backtick or ( or is empty (it is computed, not written out)."""
    out, unsure, i, n, quote = [], False, 0, len(text), None
    while i < n:
        c = text[i]
        if quote:
            if c == quote:
                quote = None
            elif c == "\\" and quote == '"':
                i += 1
            i += 1
            continue
        if c in "'\"":
            quote = c
        elif c == "#" and (i == 0 or text[i - 1] in " \t\n;&|("):
            unsure = True                            # a comment: what follows on its line is no command
        elif c == "\\" and i + 1 < n and text[i + 1] in " '\"<>|&;":
            i += 1                                   # an escaped character, not an operator
        elif c == ">":
            j = i + 1
            if j < n and text[j] == ">":
                j += 1
            if j < n and text[j] == "|":
                j += 1
            dup = re.match(r"&\s*(\d+|-)(?![^\s;&|()<>])", text[j:])
            if dup:                                  # 2>&1, >&2, >&-: a stream, not a file
                i = j + dup.end()
                continue
            if j < n and text[j] == "&":             # >&file is bash's &>file
                j += 1
            while j < n and text[j] in " \t":
                j += 1
            target, k = [], j
            while k < n and text[k] not in " \t\n;&|()<>":
                if text[k] in "'\"":
                    end = text.find(text[k], k + 1)
                    unsure = unsure or end < 0
                    end = n if end < 0 else end
                    target.append(text[k + 1:end])
                    k = end + 1
                else:
                    target.append(text[k])
                    k += 1
            t = "".join(target)
            if t.lower() in NULL_TARGETS:
                pass
            elif not t or re.search(r"[$`(]", t) or (k < n and text[k] == "("):
                unsure = True
                if t:
                    out.append(t)
            else:
                out.append(t)
            i = max(k, i + 1)
            continue
        i += 1
    return out, unsure or quote is not None


def redirect_targets(text):
    """The files a command's output redirects write to (>, >>, >|, N>, &>, *>), read outside quotes. Duplicating a
    stream (2>&1, >&2, 1>&-) writes no file, and a redirect to the null device writes nothing: neither is returned.
    The fix pass of 2026-11-28 (item 2): any ">" used to count as a write, so a read-only ls or cat
    with 2>/dev/null was refused as a hand edit of a generated file. When the reading is unsure, B1 doesn't rely on
    it (read_redirects, unsure_redirects)."""
    return read_redirects(text)[0]


def unsure_redirects(command, text):
    """Whether B1 should not trust the redirect reading of this command (text: the command without heredoc bodies)."""
    if read_redirects(text)[1] or UNSURE_TEXT.search(text):
        return True
    for tokens in commands_of(command):
        w = command_word(tokens)
        if w is None:
            continue
        word = re.sub(r"\.exe$", "", re.split(r"[/\\]", tokens[w])[-1].lower())
        if word in CD_WORDS or word in EVALUATORS or SHELL_EXE.search(tokens[w]) or \
                (word == "find" and any(t in FIND_EXEC for t in tokens)) or \
                (word == "git" and any(t.startswith("alias.") and "!" in t for t in tokens)):
            return True
    return False


def cd_dirs(cfg, command, cwd):
    """The folders a command moves into with cd, pushd or Set-Location (each from the one before), besides cwd: a
    redirect after a cd writes relative to its folder."""
    out, here = [cwd or cfg["repo"]], cwd or cfg["repo"]
    for tokens in commands_of(command):
        w = command_word(tokens)
        if w is None or re.sub(r"\.exe$", "", tokens[w].lower()) not in CD_WORDS:
            continue
        args = [a for a in tokens[w + 1:] if not re.match(r"^(-|/d$)", a, re.I)]
        if args and not re.search(r"[$`]", args[0]):
            here = target_path(cfg, args[0], here)
            out.append(here)
    return out


def target_path(cfg, target, cwd):
    """A redirect's target as a full path: Git Bash's /d/x is D:/x, ~ is home, and a relative one is in cwd."""
    t = os.path.expanduser(target)
    m = re.match(r"^/([A-Za-z])(/.*)?$", t)
    if m and os.name == "nt":
        t = m.group(1) + ":" + (m.group(2) or "/")
    if os.path.isabs(t) or re.match(r"^[A-Za-z]:", t):
        return os.path.normpath(t)
    return os.path.normpath(os.path.join(cwd or cfg["repo"], t))


# Running or loading the hook script (item 3 of the fix pass): python as the command word with the script, its
# folder or its module as what it runs; python code (-c, or a heredoc on stdin) that imports, execs or spawns it; the
# hook's own command line ("$py" ... ctx_hook.py); the script run directly; and the same inside sh -c or cmd /c. Any
# other tool that only names the file (cat, cmp, diff, sha256sum, git add, grep) reads it, and that is allowed.
PY_EXE = re.compile(r"(^|[/\\])(python(\d+(\.\d+)*)?w?|py|pypy3?)(\.exe)?$", re.I)
SHELL_EXE = re.compile(r"(^|[/\\])(ba|z|da|k)?sh(\.exe)?$|(^|[/\\])(cmd|powershell|pwsh)(\.exe)?$", re.I)
WRAPPERS = {"env", "sudo", "time", "nohup", "exec", "command", "builtin", "nice", "timeout", "&", ".", "call", "start",
            "uv", "uvx", "run", "pipenv", "poetry", "xargs"}
PY_VALUE_OPTS = {"-X", "-W", "-Q", "--check-hash-based-pycs"}
HOOK_NAME = re.compile(r"ctx_hook|\.claude[/\\]+ctx\b", re.I)
HOOK_LOAD = re.compile(r"(\bimport\s+([\w.]+\s*,\s*)*ctx_hook|\bfrom\s+ctx_hook\b|__import__|import_module|\bexec\s*\(|"
                       r"\beval\s*\(|\bcompile\s*\(|\brunpy\b|spec_from_file_location|\bsubprocess\b|"
                       r"\bos\.(system|spawn|exec|popen)|\bPopen\b|execfile|SourceFileLoader)")
# The backstop (round 2 of the fix pass, item 1): the rule from before round 1, read off the raw
# text, so python is caught however it is wrapped (env -u, nice -n, sudo -u, sh -ec, cmd //c, powershell "...", $(...),
# a git alias, Start-Process, conda run). (?<![\w.]) keeps the ".py" ending of ctx_hook.py from counting as python, so
# cat, cmp, diff, sha256sum and grep on the hook stay allowed; reading the hook from python code is refused with it. A
# git commit message is taken out first. Like all of B1, it catches mistakes, not a determined session.
PY_WORD = re.compile(r"(?<![\w.])py(thon[0-9.]*w?)?(\.exe)?\b", re.I)
PY_THEN_HOOK = re.compile(PY_WORD.pattern + r"[^|;&\n]*(ctx_hook|\.claude[/\\]+ctx\b)", re.I)
IMPORT_HOOK = re.compile(r"\bimport\s+([\w.]+\s*,\s*)*ctx_hook\b|\bfrom\s+ctx_hook\s+import\b")
FIND_EXEC = {"-exec", "-execdir", "-ok", "-okdir"}


def without_commit_messages(command):
    """The command with its git commit messages (-m, --message) taken out, so a message that mentions python and
    ctx_hook.py is no python command. A message with $ or a backtick in it stays (it may run something)."""
    for tokens in commands_of(command):
        args = git_args(tokens)
        if not args or args[0] != "commit":
            continue
        for i, a in enumerate(args):
            msg = (args[i + 1] if a in ("-m", "--message") and i + 1 < len(args) else
                   a[10:] if a.startswith("--message=") else a[2:] if a.startswith("-m") and len(a) > 2 else None)
            if msg and not re.search(r"[$`]", msg):
                command = command.replace(msg, "", 1)
    return command


def hook_backstop(command):
    """B1's backstop on running or loading the hook: a python word with the hook's name later on the same command, or
    code that imports ctx_hook where python runs or a file is written."""
    bare = without_commit_messages(command)
    return bool(PY_THEN_HOOK.search(bare) or (IMPORT_HOOK.search(bare) and (
        PY_WORD.search(bare) or write_ops(bare) or writes_by_redirect(bare))))


def command_word(tokens):
    """The index of the word a simple command runs, past VAR=value, wrappers (env, sudo, timeout 5, &, uv run) and
    their options."""
    i = 0
    while i < len(tokens):
        t = tokens[i]
        if re.match(r"^[A-Za-z_]\w*=", t) or t.lower() in WRAPPERS or (i and (t.startswith("-") or t.isdigit())
                                                                         and tokens[i - 1].lower() in WRAPPERS):
            i += 1
            continue
        return i
    return None


def python_runs_hook(args, heredocs, piped):
    """Whether python with these arguments runs or loads the hook: its script or module names it, its -c code names
    it, a heredoc on stdin names and loads it, or what is piped into its stdin names it (cat ctx_hook.py | python)."""
    i = 0
    while i < len(args):
        a = args[i]
        if a == "-c":   # code that names the hook: refused, as the backstop refuses (e=exec; e(open(...)) loads it)
            return bool(HOOK_NAME.search(args[i + 1] if i + 1 < len(args) else ""))
        if a.startswith("-c") and len(a) > 2:
            return bool(HOOK_NAME.search(a[2:]))
        if a == "-m":
            return bool(HOOK_NAME.search(args[i + 1] if i + 1 < len(args) else ""))
        if a in PY_VALUE_OPTS:
            i += 2
            continue
        if a == "<":
            return bool(HOOK_NAME.search(args[i + 1] if i + 1 < len(args) else ""))
        if a.startswith("-") and a != "-":
            i += 1
            continue
        if a == "-":
            break                                    # the script is stdin
        return bool(HOOK_NAME.search(a))             # the script python runs
    code = "\n".join(heredocs)
    return bool(HOOK_NAME.search(code) and HOOK_LOAD.search(code)) or bool(HOOK_NAME.search(piped))


def runs_hook(command, depth=0):
    """True when this shell command runs or loads ctx's hook script (B1): the backstop (hook_backstop), or the reading
    of each simple command below."""
    if depth == 0 and hook_backstop(command):
        return True
    heredocs, piped = heredoc_bodies(command), "\n".join(strip_heredocs(command))
    for tokens in commands_of(command):
        w = command_word(tokens)
        if w is None:
            continue
        word, args = tokens[w], tokens[w + 1:]
        if PY_EXE.search(word):
            if python_runs_hook(args, heredocs, piped if "|" in piped or "<" in args else ""):
                return True
        elif word.startswith(("$", "%")) or HOOK_NAME.search(word):
            # "$py" ... ctx_hook.py (the hooks' own command line), or the script run directly
            if HOOK_NAME.search(" ".join([word] + args)):
                return True
        elif SHELL_EXE.search(word) and depth < 2:
            for k, a in enumerate(args):
                if a.lower() in ("-c", "/c", "/k", "-command") and k + 1 < len(args):
                    if runs_hook(" ".join(args[k + 1:]), depth + 1):
                        return True
                    break
        elif re.sub(r"\.exe$", "", re.split(r"[/\\]", word)[-1].lower()) == "find":
            # find ... -name ctx_hook.py -exec python {} ...: the file find finds is what python runs
            if HOOK_NAME.search(" ".join(args)) and any(
                    a in FIND_EXEC and k + 1 < len(args) and (PY_EXE.search(args[k + 1]) or SHELL_EXE.search(args[k + 1]))
                    for k, a in enumerate(args)):
                return True
    return False


def heredoc_starts(command):
    """Heredocs whose closing line is there: (start line index, end line index). A "<<" with no closing line (a
    bit-shift, say) is not a heredoc, so it hides nothing."""
    lines, out, i = command.splitlines(), [], 0
    while i < len(lines):
        m = HEREDOC.search(lines[i])
        if m:
            end = next((j for j in range(i + 1, len(lines)) if lines[j].strip() == m.group(2)), None)
            if end is not None:
                out.append((i, end))
                i = end + 1
                continue
        i += 1
    return out


def strip_heredocs(command):
    """Drop heredoc bodies: their text is data, not commands."""
    lines = command.splitlines()
    drop = {k for s, e in heredoc_starts(command) for k in range(s + 1, e + 1)}
    return [l for k, l in enumerate(lines) if k not in drop]


def heredoc_bodies(command):
    lines = command.splitlines()
    return ["\n".join(lines[s + 1:e]) for s, e in heredoc_starts(command)]


def simple_commands(lines):
    lexer = shlex.shlex(" ; ".join(lines), posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    cmd = []
    for tok in lexer:
        if tok in SEPARATORS:
            if cmd:
                yield cmd
            cmd = []
        else:
            cmd.append(tok)
    if cmd:
        yield cmd


def commands_of(command):
    lines = strip_heredocs(command)
    try:
        return list(simple_commands(lines))
    except ValueError:
        return [line.split() for line in lines]


def git_args(tokens):
    while tokens and re.match(r"^\w+=", tokens[0]):
        tokens = tokens[1:]
    if not tokens or not re.search(r"(^|[/\\])git(\.exe)?$", tokens[0], re.I):
        return None
    args = tokens[1:]
    while args and args[0].startswith("-"):
        args = args[2:] if args[0] in GIT_GLOBAL_WITH_VALUE else args[1:]
    return args


def commits_all(args):
    skip = False
    for a in args[1:]:
        if skip:
            skip = False
            continue
        if a in COMMIT_WITH_VALUE:
            skip = True
        elif a == "--all" or (a.startswith("-") and not a.startswith("--") and "a" in a[1:] and a[1:].isalpha()):
            return True
    return False


def tool_paths(tool, ti, cwd):
    """The paths a tool call reads or writes, absolute."""
    out = []
    for k in ("file_path", "notebook_path", "path"):
        v = ti.get(k)
        if isinstance(v, str) and v:
            # normpath, so docs/../STATE.md is checked as STATE.md
            out.append(os.path.normpath(v if os.path.isabs(v) or re.match(r"^[A-Za-z]:", v) else os.path.join(cwd or "", v)))
    return out


def generated_files(cfg):
    repo = Path(cfg["repo"])
    return [str(repo / "AGENTS.md"), str(repo / ".mcp.json"), str(repo / ".claude" / "settings.json"),
            str(repo / ".claude" / "ctx")]


def is_generated(cfg, path):
    if any(inside(path, g) for g in generated_files(cfg)):
        return True
    try:
        with open(path, encoding="utf-8") as f:
            return f.readline().startswith(STAMP_MARK)
    except (OSError, UnicodeDecodeError):
        return False


def claude_folders():
    """Claude's own folders on this computer: ~/.claude (plans, scheduled tasks) and the desktop app's data folder
    (the notes sessions leave each other). New markdown there is no project's record."""
    out = [str(Path.home() / ".claude")]
    if os.environ.get("APPDATA"):
        out.append(os.path.join(os.environ["APPDATA"], "Claude"))
    return out


def md_allowed(cfg, path, allowed):
    """An allowed entry is a folder (repo-relative or absolute) or, with a *, a pattern matched against the
    repo-relative path, where * also crosses folders: "design/research*" allows research/ and the dated
    research-2026-01-05/ folders."""
    rel = norm(os.path.relpath(path, cfg["repo"])) if inside(path, cfg["repo"]) else None
    for a in allowed:
        if "*" in a:
            pat = norm(a).rstrip("/")
            target = norm(path) if os.path.isabs(a) or re.match(r"^[A-Za-z]:", a) else rel
            if target and (fnmatch.fnmatchcase(target, pat) or fnmatch.fnmatchcase(target, pat + "/*")):
                return True
        elif inside(path, a if os.path.isabs(a) or re.match(r"^[A-Za-z]:", a) else os.path.join(cfg["repo"], a)):
            return True
    return False


def gitbash(p):
    """C:/ctx/secrets as Git Bash writes it: /c/ctx/secrets."""
    return re.sub(r"^([a-z]):", lambda m_: "/" + m_.group(1), norm(p))


# Files a session never writes (round 2 of the fix pass, item 6). .claude/settings.local.json can
# set disableAllHooks. A python or py shim (python3.cmd, py.exe, python3.py...) in the repo would be run by cmd.exe in
# place of Python for the MCP headers helper, which runs in the repo's folder and prints the key.
LOCAL_SETTINGS = re.compile(r"\.claude[/\\]+settings\.local\.json\b", re.I)
SHIM = re.compile(r"(^|[\s/\\'\"=])((python[\w.-]*|py)\.(cmd|bat|exe|com|ps1|vbs|vbe|js|jse|wsf|wsh|msc)|"
                  r"(python(\d+(\.\d+)*)?w?|py)\.pyw?)(?![\w.-])", re.I)


def guarded_name(text):
    """B1's reason when the text names .claude/settings.local.json or a python shim, or None."""
    if LOCAL_SETTINGS.search(text or ""):
        return ("B1: .claude/settings.local.json is never written from a session: it can turn ctx's hooks off "
                "(disableAllHooks). Josh changes it himself.")
    if SHIM.search(text or ""):
        return ("B1: no python or py shim (python3.cmd, py.exe, python.ps1...) is made in this repo: cmd.exe would run "
                "it in place of Python for the MCP headers helper, which reads the key.")
    return None


def key_path_named(cfg, command):
    """Whether a shell command names the configured key file's path or the key folder's path, as a path: backslashes
    or slashes (doubled or not), any case, and Git Bash's /d/ form."""
    flat = norm(command)
    return any(sp and sp in flat for p in (cfg.get("key_file"), cfg.get("key_dir")) if p
               for sp in (norm(p), gitbash(p)))


def runs_ln(command, depth=0):
    """Whether ln is the command word of a simple command (also inside sh -c or cmd /c). Round 3 of the fix pass
    (item 5): the word ln anywhere used to count as a write, so ls -ln .claude/ctx was refused."""
    for tokens in commands_of(command):
        w = command_word(tokens)
        if w is None:
            continue
        word = re.sub(r"\.exe$", "", re.split(r"[/\\]", tokens[w].lstrip("`"))[-1].lower())
        if word == "ln":
            return True
        if SHELL_EXE.search(tokens[w]) and depth < 2:
            args = tokens[w + 1:]
            for k, a in enumerate(args):
                if a.lower() in ("-c", "/c", "/k", "-command") and k + 1 < len(args):
                    if runs_ln(" ".join(args[k + 1:]), depth + 1):
                        return True
                    break
    return False


def write_ops(command):
    """Whether a command runs one that writes files (WRITE_OPS, or ln as the command word)."""
    return bool(WRITE_OPS.search(command)) or runs_ln(command)


def b1(cfg, tool, ti, cwd):
    """The reason B1 refuses this tool call, or None."""
    # What the call reads, runs or writes to: not the text it writes or a brief it hands on (a file or a brief may
    # mention the key folder; a subagent's own tool calls are guarded too).
    blob = json.dumps({k: v for k, v in ti.items() if k not in ("content", "new_string", "old_string", "edits",
                                                                "new_source", "description", "prompt", "message")},
                      ensure_ascii=False)
    flat = norm(blob.replace("\\\\", "\\"))
    key_dir = cfg.get("key_dir")
    spellings = [norm(key_dir), gitbash(key_dir)] if key_dir else []
    if cfg.get("key_file"):
        spellings.append(os.path.basename(norm(cfg["key_file"])))
    # Text patterns, so they catch mistakes, not a determined session (which can build a name B1 never sees): the key
    # folder and file as config.json names them. Round 3 of the fix pass (item 5) dropped round 2's
    # refusal of the bare words key_file and key_dir, which refused a grep for them; a Bash or PowerShell command that
    # names the key file's path or the key folder's path is refused (key_path_named).
    command = ti.get("command", "") if tool in ("Bash", "PowerShell") else ""
    if command and key_path_named(cfg, command):
        return ("B1: the key folder is never read or touched from a session (plan B 1.6; RQ-326). The hooks and the "
                "MCP helper read the key themselves.")
    # The paths a file tool resolves to (a relative path or a Glob pattern, against its folder or the session's).
    resolved = list(tool_paths(tool, ti, cwd))
    if tool == "Glob" and ti.get("pattern"):
        resolved.append(os.path.join(ti.get("path") or cwd or "", ti["pattern"]))
    key_parent = norm(os.path.dirname(key_dir.rstrip("\\/"))) if key_dir else ""
    secrets_path = command and re.search(r"(^|[\s/\\'\"])secrets[/\\]", command, re.I)
    if any(sp and sp in flat for sp in spellings) or any(key_dir and inside(r, key_dir) for r in resolved) or \
            (secrets_path and (re.search(r"\.key\b|ctx[/\\]+secrets", command, re.I) or
                               (key_parent and norm(cwd) == key_parent))):
        return ("B1: the key folder is never read or touched from a session (plan B 1.6; RQ-326). The hooks and the "
                "MCP helper read the key themselves.")
    # Running or loading the hook script from a session (it reads the key, and it is what stores his words).
    # Reading, diffing, hashing or committing its source is allowed (runs_hook; the ".py" ending of its name is no
    # python command).
    if command and (runs_hook(command) or script_runs_hook(cfg, command, cwd)):
        return ("B1: ctx's hook script is run by Claude Code's hooks, never from a session: it reads the key, and it "
                "is what stores his words. AGENTS.md and his page are regenerated by the hooks at session start.")
    m = session_map(cfg)
    frozen = [f["path"] for f in m.get("frozen", [])]
    no_write = list(cfg.get("deny_write_paths", [])) + frozen
    if command:
        for tokens in commands_of(command):
            args = git_args(tokens)
            if args and ((args[0] == "commit" and commits_all(args)) or
                         (args[0] == "add" and any(a in ("-A", "--all", "-u", "--update", ".") for a in args[1:]))):
                return ("B1: stage and commit named files only (no git add -A, -u or ., no commit -a): other sessions "
                        "may have work in progress here (R-0011).")
        for body in heredoc_bodies(command):
            if re.search(r"[A-Za-z]:\\", body):
                return ("B1: this heredoc has a path with backslashes, which the shell mangles (a trap broken at least "
                        "five times). Write the path with forward slashes, or write the file with the Write tool.")
        generated_msg = ("B1: AGENTS.md, .mcp.json, .claude/settings.json and .claude/ctx/ are generated (from ctx, or "
                         "by the enrolment kit) and never edited by hand; change the record in ctx, and the hooks "
                         "regenerate them.")
        text = "\n".join(strip_heredocs(command))
        unsure = unsure_redirects(command, text)
        # A heredoc fed to a shell or eval is commands, not data: the strict check reads it too.
        strict_text = command if unsure and heredoc_bodies(command) else text
        writes = write_ops(command) or (unsure and writes_by_redirect(strict_text))
        if writes and guarded_name(strict_text):
            return guarded_name(strict_text)
        if writes:
            # A command that writes files (cp, mv, tee, sed -i, Set-Content...), or a redirect B1 can't read for sure
            # (round 2 of the fix pass, item 2): every path it names is checked, as before round 1.
            flat_cmd = norm(command if write_ops(command) else strict_text)
            for p in no_write:
                if norm(p) in flat_cmd or gitbash(p) in flat_cmd:
                    return f"B1: {p} is retired, frozen or shared memory: nothing is written into it (RQ-039, RQ-079)."
            gen = ["AGENTS.md", ".mcp.json", ".claude/settings.json", ".claude/ctx/"]
            full = [f for g in gen for f in (norm(os.path.join(cfg["repo"], g)), gitbash(os.path.join(cfg["repo"], g)))]
            here = norm(cwd) == norm(cfg["repo"]) or (unsure and inside(cwd or cfg["repo"], cfg["repo"]))
            relative = here and re.search(r"(^|[\s\"'=]|\$\{?(pwd|claude_project_dir)\b[^}/\s]*\}?/|\$\(pwd\)/)(\./)?"
                                          r"(AGENTS\.md|\.mcp\.json|\.claude/settings\.json|\.claude/ctx(/|\b))",
                                          flat_cmd, re.I)
            if any(f in flat_cmd for f in full) or relative:
                return generated_msg
        # A redirect writes only into its target: 2>/dev/null, 2>&1 and > $null write nothing (the fix pass, item 2). After a
        # cd, a relative target is checked in each folder the command moves into.
        dirs = cd_dirs(cfg, command, cwd)
        for t in redirect_targets(text):
            for path in {target_path(cfg, t, d) for d in dirs}:
                for p in no_write:
                    if inside(path, p):
                        return f"B1: {p} is retired, frozen or shared memory: nothing is written into it (RQ-039, RQ-079)."
                if is_generated(cfg, path):
                    return generated_msg
                if inside(path, cfg["repo"]) and guarded_name(norm(path)):
                    return guarded_name(norm(path))
        # A new markdown file made by a redirect or tee: refused only when every folder it may land in refuses it.
        for t in redirect_targets(text) + write_targets(command):
            refusals = [new_md_refusal(cfg, m, target_path(cfg, t, d)) for d in dirs]
            if all(refusals):
                return refusals[0]
        return None
    if tool in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
        for p in tool_paths(tool, ti, cwd):
            for f in no_write:
                if inside(p, f):
                    return f"B1: {f} is retired, frozen or shared memory: nothing is written into it (RQ-039, RQ-079)."
            if is_generated(cfg, p):
                return (f"B1: {p} is generated (from ctx, or by the enrolment kit, plan B 8.6) and never edited by hand "
                        "(plan B 1.3 rule 4). Change the record in ctx; the hooks regenerate the file.")
            if inside(p, cfg["repo"]) and guarded_name(norm(p)):
                return guarded_name(norm(p))
            new_text = "\n".join([ti.get("content") or "", ti.get("new_string") or "", ti.get("new_source") or ""] +
                                 [e.get("new_string") or "" for e in ti.get("edits") or [] if isinstance(e, dict)])
            if code_runs_hook(new_text, p if tool != "NotebookEdit" else p + ".py"):
                return ("B1: this script would run or load ctx's hook script, which is run by Claude Code's hooks, never "
                        "from a session: it reads the key, and it is what stores his words.")
            if tool == "Write" and new_md_refusal(cfg, m, p):
                return new_md_refusal(cfg, m, p)
    return None


def new_md_refusal(cfg, m, p):
    """B1's reason when p would be a new markdown file outside the project's allowed paths, or None. New markdown files
    are checked everywhere (plan B 1.6, 1.9 row 2), except in scratch and Claude's own folders (plans, the app's notes
    between sessions), which are no project's records. Updating an existing file, such as C:\\work's shared ones (kept
    as they are), is never refused here."""
    if p.lower().endswith(".md") and not os.path.exists(p) and \
            (inside(p, cfg["repo"]) or not any(inside(p, s) for s in scratch_paths(cfg) + claude_folders())):
        allowed = (m.get("project") or {}).get("allowed_md_paths") or cfg.get("allowed_md_paths", [])
        if not md_allowed(cfg, p, allowed):
            return ("B1: no new markdown file outside this project's allowed paths ("
                    + (", ".join(allowed) or "none") + "). State, rules, decisions and logs are records in "
                    "ctx (plan B 1.8, rule 2; RQ-073).")
    return None


# Scripts (round 2 of the fix pass): a script written to run the hook, or a script file a command
# runs, is read as its commands are.
SCRIPT_EXT = re.compile(r"\.(sh|bash|zsh|ksh|ps1|psm1|cmd|bat|py|pyw)$", re.I)


def code_runs_hook(text, path=""):
    """Whether a script's text (shell or python, by its path's ending or a #! line) runs or loads the hook."""
    if not text or not HOOK_NAME.search(text) or not (SCRIPT_EXT.search(path or "") or text.startswith("#!")):
        return False
    return runs_hook(text) or bool(HOOK_LOAD.search(text))


def script_runs_hook(cfg, command, cwd):
    """Whether a command runs a script file (bash x.sh, python x.py, ./x.sh, cmd /c x.bat, source x.sh) whose text
    runs or loads the hook. The file is read as it is now, before the command runs."""
    dirs = cd_dirs(cfg, command, cwd)
    for tokens in commands_of(command):
        w = command_word(tokens)
        if w is None:
            continue
        word, args = tokens[w], tokens[w + 1:]
        cands = [word] if SCRIPT_EXT.search(word) or word.startswith(("./", ".\\")) else []
        if PY_EXE.search(word) or SHELL_EXE.search(word) or word.lower() == "source":
            plain = [a for a in args if not re.match(r"^(-|/[A-Za-z]$)", a)]
            cands += plain[:1] + [a for a in plain if SCRIPT_EXT.search(a)]
        for c in cands:
            if re.search(r"[$`]", c):
                continue
            for d in dirs:
                path = target_path(cfg, c, d)
                try:
                    if os.path.isfile(path) and os.path.getsize(path) < 500_000:
                        with open(path, encoding="utf-8", errors="replace") as f:
                            if code_runs_hook(f.read(), path if SCRIPT_EXT.search(path) else path + ".sh"):
                                return True
                except OSError:
                    pass
    return False


def write_targets(command):
    """Files a command names as what tee, Tee-Object, Out-File, Set-Content or Add-Content writes (for the new markdown
    check; the generated and frozen checks read every path a writing command names)."""
    out = []
    for tokens in commands_of(command):
        w = command_word(tokens)
        if w is None:
            continue
        word, args = re.split(r"[/\\]", tokens[w])[-1].lower(), tokens[w + 1:]
        if word in ("tee", "tee.exe"):
            out += [a for a in args if not a.startswith("-")]
        elif word in ("tee-object", "out-file", "set-content", "add-content"):
            named = [args[k + 1] for k, a in enumerate(args[:-1]) if a.lower() in ("-filepath", "-path", "-literalpath")]
            plain = [a for k, a in enumerate(args) if not a.startswith("-") and
                     (k == 0 or not args[k - 1].startswith("-"))]
            out += named or plain[:1]
    return out


# ------------------------------------------------------------------------- B2: denied until his approval

PAID = re.compile(r"(confirm_cost|create_project|create_branch|(^|_)rent($|_)|subscri|purchase|(^|_)buy($|_)|checkout|"
                  r"upgrade_plan)", re.I)
SENDS = re.compile(r"(^|_)(send|post|publish|forward|reply)(_|$)", re.I)
DELETES = re.compile(r"(^|_)(delete|purge|destroy|empty_trash|permanently_delete)(_|$)", re.I)
INTERNAL = re.compile(r"^(SendMessage|SendUserFile|mcp__ccd_[a-z_]+__\w+|mcp__ctx__\w+)$")


def scratch_paths(cfg):
    return list(cfg.get("scratch_paths", [])) + [tempfile.gettempdir(),
                                                  str(Path(cfg["repo"]) / ".claude" / "ctx" / "state")]


def short_hash(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:10]


def git_out(cwd, *args):
    try:
        return subprocess.run(["git", "-c", "safe.directory=*", *args], cwd=cwd, capture_output=True, text=True,
                              timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def publishes(cfg, where, push_args, srcs):
    """Whether a push to an output project's main could change what is published (the owner's choice,
    2026-11-26: a push that changes nothing on the live pages needs no yes). False only when the repo's
    config lists its published paths, the pushed commits are known, and every file they change against the remote's
    main lies outside those paths and outside .github/ (the workflow decides what is published). Anything unknown
    counts as publishing: B2 fails closed."""
    published = [p.strip("/").replace("\\", "/") for p in cfg.get("published_paths") or [] if p.strip("/")]
    if not published or len(srcs) != 1:
        return True
    remote = next((a for a in push_args[1:] if not a.startswith("-")), "origin")
    base = ""
    for name in ("main", "master"):
        base = git_out(where, "rev-parse", "--verify", "--quiet", f"refs/remotes/{remote}/{name}")
        if base:
            break
    tip = git_out(where, "rev-parse", "--verify", "--quiet", srcs[0] + "^{commit}")
    if not base or not tip:
        return True
    try:
        r = subprocess.run(["git", "-c", "safe.directory=*", "diff", "--no-renames", "--name-only", "-z", base, tip],
                           cwd=where, capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return True
    if r.returncode != 0:
        return True
    changed = [f for f in r.stdout.split("\0") if f]
    gated = published + [".github"]
    return any(f == g or f.startswith(g + "/") for f in changed for g in gated)


def b2_action(cfg, tool, ti, cwd):
    """The exact action this call takes that waits for his approval, or None. "Exact" (plan B 1.6 B2: "an approval
    record from his answer names that exact action"): a tool call is named with a hash of its input, so a yes to one
    email is not a yes to the next; a push to the site's main names the commit it pushes."""
    m = session_map(cfg)
    project = cfg["project"]
    where = cwd or cfg["repo"]
    if tool.startswith("mcp__") and not INTERNAL.match(tool):
        name = tool.split("__")[-1]
        if SENDS.search(name) or DELETES.search(name) or PAID.search(name):
            return f"tool {tool} #{short_hash(json.dumps(ti, sort_keys=True, ensure_ascii=False))}"
    command = ti.get("command", "") if tool in ("Bash", "PowerShell") else ""
    for tokens in commands_of(command) if command else []:
        args = git_args(tokens)
        if args and args[0] == "push":
            rest = args[1:]
            head = git_out(where, "rev-parse", "--short", "HEAD") or "unknown"
            if any(a in ("-f", "--force", "--force-with-lease", "--mirror", "--delete", "-d") or
                   a.startswith("--force") or (a.startswith("+") and len(a) > 1) or a.startswith(":") for a in rest):
                return f"git push --force in {project} at {head} #{short_hash(command)}"
            if (m.get("project") or {}).get("kind") == "output":
                refs = [a for a in rest if not a.startswith("-")][1:]
                branch = git_out(where, "rev-parse", "--abbrev-ref", "HEAD")
                to = [r.split(":")[-1] for r in refs] or [branch or "main"]      # unknown branch: fail closed
                to = [branch or "main" if t == "HEAD" else t for t in to]
                if any(re.sub(r"^refs/heads/", "", t) in ("main", "master") for t in to):
                    srcs = [r.split(":")[0] or "HEAD" for r in refs] or ["HEAD"]
                    if not publishes(cfg, where, args, srcs):
                        continue
                    return f"git push to main in {project} at {head}"
        if args and args[0] == "branch" and (any(re.fullmatch(r"-[a-zA-Z]*D[a-zA-Z]*", a) for a in args[1:]) or
                                             ("--delete" in args and "--force" in args)):
            return f"git branch -D in {project} #{short_hash(command)}"
        exe = os.path.basename(tokens[0]).lower() if tokens else ""
        recursive = (exe in ("rm", "rm.exe") and any(re.fullmatch(r"-[a-zA-Z]*[rR][a-zA-Z]*|--recursive", t)
                                                     for t in tokens[1:])) or \
                    (exe in ("remove-item", "ri", "del", "rmdir", "rd") and
                     any(t.lower() in ("-recurse", "-r", "/s") for t in tokens[1:]))
        if recursive:
            targets = [t for t in tokens[1:] if not t.startswith("-") and not t.startswith("/")
                       or re.match(r"^/[a-z]/", t)]
            full = [t if os.path.isabs(t) or re.match(r"^[A-Za-z]:", t) else os.path.join(where, t) for t in targets]
            scratch = scratch_paths(cfg)
            if not full or not all(any(inside(t, s) or norm(t).startswith(gitbash(s) + "/") for s in scratch)
                                   for t in full):
                return "rm -r " + " ".join(sorted(norm(t) for t in full))
    for r in m.get("reserved", []):
        a = r.get("action") or ""
        if command and a.startswith("command:") and re.search(a[len("command:"):].strip(), command):
            return f"reserved {r['id']} #{short_hash(command)}"
        if a.startswith("tool:") and re.search(a[len("tool:"):].strip(), tool):
            return f"reserved {r['id']} #{short_hash(tool + json.dumps(ti, sort_keys=True, ensure_ascii=False))}"
    return None


# ------------------------------------------------------------------------------- C2: lint on hand-written briefs

WAITS = re.compile(r"(for (Josh|him) to (confirm|decide|answer|pick|say)|wait(s|ing)? (on|for) (Josh|him|his)\b|"
                   r"pending (his|Josh)|until (Josh|he) (answers|says|confirms|decides)|"
                   r"needs? (Josh's|his) (yes|answer|ok|word|go))", re.I)
SETTLES = re.compile(r"\b(settled|(agreed|approved|confirmed|decided) by (Josh|him)|his (decision|answer|yes)|"
                     r"he (said yes|picked|chose|approved|agreed|decided))\b", re.I)


def lint(cfg, text, session=None, states=None):
    """C2 (plan B section 2, R-0010 PF-1, R-0012 PF-3): a line saying something waits on him names its question id,
    and is stale once that question is answered; a line saying something is settled names his answer or his words
    (an -A- or -W- id). Returns a list of problems, each 'line N: ...'."""
    problems, rows, in_code = [], [], False
    for n, line in enumerate((text or "").splitlines(), 1):
        if line.strip().startswith("```"):
            in_code = not in_code
            continue
        if not in_code:
            rows.append((n, line))
    ids = sorted({q for _, line in rows for q in QID.findall(line)})
    if states is None and ids:
        try:
            states = door_json(cfg, "id_states", {"ids": ids}, session, timeout=6)
        except (Unreachable, RuntimeError, ValueError):
            states = {}
    states = states or {}
    for n, line in rows:
        qs = QID.findall(line)
        if WAITS.search(line):
            if not qs:
                problems.append(f"line {n}: says something waits on him but names no question id from ctx's queue "
                                f"(ask_josh gives one): {line.strip()[:160]}")
            for q in qs:
                st = states.get(q) or {}
                if st.get("status") == "answered":
                    problems.append(f"line {n}: {q} is answered ({st.get('answer')}: \"{st.get('said')}\"); this "
                                    f"line still says it waits: {line.strip()[:160]}")
                elif st.get("missing"):
                    problems.append(f"line {n}: {q} is not a question in ctx: {line.strip()[:160]}")
        if SETTLES.search(line) and not AID.search(line):
            problems.append(f"line {n}: says it is settled or agreed without naming his answer or his words (an -A- or "
                            f"-W- id from ctx): {line.strip()[:160]}")
    return problems


# -------------------------------------------------------------------------------------------- B3: the queue

def strip_rec(label):
    return re.sub(r"\s*\(Recommended\)\s*$", "", label or "").strip()


def is_down(e):
    """Whether this Unreachable means the store is down: no HTTP reply (no connection, a timeout, a malformed reply),
    or a 5xx (a paused or sleeping project answers this way), as note_call counts it and plan B section 7 says ("the
    store is down, or a free project pauses"). A 4xx refuses: the store is up, and this caller can't use it."""
    return e.http is None or e.http >= 500


def store_down(cfg, sid):
    """True when the store is down (is_down). A reply that refuses (401, 403, 404) is not down: B3 refuses as before,
    so a bad key or a wrong door can't open the way to unqueued questions (round 2 of the fix pass,
    item 3). Round 3 (item 4): a 5xx counts as down."""
    try:
        door(cfg, "id_states", {"ids": []}, sid, timeout=4)
        return False
    except Unreachable as e:
        return is_down(e)


# Questions let through unqueued are capped as B4 caps plain-text ones (RQ-333): two a turn, six a session.
UNQUEUED_TURN, UNQUEUED_SESSION = 2, 6


def unqueued_refusal(cfg, sid, texts):
    """Why B3 refuses these id-less questions while the store is down, or None: one this session already asked (its
    own log), or more than the caps allow."""
    evs = events(cfg, sid)
    key = lambda t: re.sub(r"\s+", " ", t or "").strip().casefold()
    asked = [key(t) for e in evs if e["kind"] == "b3_unqueued" for t in e.get("questions") or []]
    this_turn = [key(t) for e in since_last(evs, "turn_start") if e["kind"] == "b3_unqueued"
                 for t in e.get("questions") or []]
    again = [t for t in texts if key(t) in asked]
    if again:
        return ("B3: this session already asked this while ctx couldn't be reached, and it waits as an ask on his list: "
                + "; ".join(t[:80] for t in again) + ". Don't ask it again; when ctx is back, put it in the queue "
                "(mcp__ctx__ask_josh).")
    if len(this_turn) + len(texts) > UNQUEUED_TURN or len(asked) + len(texts) > UNQUEUED_SESSION:
        return (f"B3: while ctx can't be reached, at most {UNQUEUED_TURN} questions a turn and {UNQUEUED_SESSION} a "
                "session go through without a queue id (as B4 caps plain-text ones, RQ-333). Hold the rest until ctx "
                "is back, and ask them through mcp__ctx__ask_josh.")
    return None


def unqueued(cfg, sid, asks):
    """B3 while the store can't be reached (item 6 of the fix pass). Plan B 1.6 says only that B1 to B7 keep
    working locally and that captures are spooled; it has no rule for a question that can't get a queue id. So the
    question goes through, and is spooled as an ask on his list, as B4 does with a plain-text question; his answer is
    captured as his words when it comes. asks: (question text, option labels)."""
    for text, labels in asks:
        if paid_work(cfg, text + " " + " ".join(labels)):
            continue                                       # paid work stays off ctx (V7)
        args = {"project": cfg["project"], "title": text[:300], "owner": "josh", "task_type": "ask",
                "detail": "Asked while ctx couldn't be reached (B3), so it isn't in the question queue yet. Options: "
                          + (" / ".join(labels) or "none"), "tags": ["asked_while_unreachable"]}
        spool(cfg, "add_task", args, sid)
    log_event(cfg, sid, "b3_unqueued", questions=[t for t, _ in asks])


UNQUEUED_NOTE = ("STORE UNREACHABLE: ctx can't be reached, so this question has no queue id. B3 let it through (plan "
                 "B 1.6: the guards keep working locally); it is spooled as an ask on his list, and his answer is "
                 "captured as his words. When ctx is back, put it in the queue with mcp__ctx__ask_josh and record his "
                 "answer there.")


def b3_ask(cfg, sid, ti, context=None):
    """AskUserQuestion: each question names an open ctx question whose options are its labels. Returns a reason to
    deny, or None. If ctx is down, the questions go through (B3 keeps working locally, plan B 1.6) and are spooled as
    asks (unqueued), within the caps and never twice (unqueued_refusal). Round 3 of the fix pass (item
    3): that holds for a question with a queue id too, since a made-up id got past the caps; with ctx up, the id
    must be a question in the queue; and when ctx refuses the look-up, B3 refuses as for a question with no id."""
    qs = ti.get("questions") or []
    ids = [QID.search((q.get("question") or "") + " " + (q.get("header") or "")) for q in qs]
    missing = [q.get("question", "")[:80] for q, i in zip(qs, ids) if not i]

    def let_through():
        asks = [(q.get("question") or "", [o.get("label") or "" for o in q.get("options") or []]) for q in qs]
        refusal = unqueued_refusal(cfg, sid, [t for t, _ in asks])
        if refusal:
            return refusal
        unqueued(cfg, sid, asks)
        if context is not None:
            context.append(UNQUEUED_NOTE)
        return None

    no_id = ("B3: every question for him goes through ctx's one queue first. Ask it with mcp__ctx__ask_josh (options, "
             "deciding facts, why it is his, a recommended option), then ask it here naming its id in the question, "
             "with its options as the labels. ")
    if missing:
        if store_down(cfg, sid):
            return let_through()
        return no_id + "No id in: " + "; ".join(missing)
    try:
        states = door_json(cfg, "id_states", {"ids": [i.group(0) for i in ids]}, sid, timeout=6)
        if not isinstance(states, dict):
            raise ValueError("id_states is not an object")
    except Unreachable as e:
        if is_down(e):
            return let_through()
        return no_id + f"ctx refused to look up {', '.join(i.group(0) for i in ids)} ({e}), so the ids can't be checked."
    except (RuntimeError, ValueError) as e:
        return no_id + f"ctx's look-up of {', '.join(i.group(0) for i in ids)} failed ({str(e)[:120]}), so the ids " \
                       "can't be checked."
    for q, i in zip(qs, ids):
        st = states.get(i.group(0)) or {}
        if st.get("missing"):
            return f"B3: {i.group(0)} is not a question in ctx."
        if st.get("status") == "answered":
            return f"B3: {i.group(0)} is already answered ({st.get('answer')}): \"{st.get('said')}\". Don't ask again."
        if st.get("status") != "open":
            return f"B3: {i.group(0)} is {st.get('status')}."
        labels = [o.get("label") for o in q.get("options") or []]
        bad = [l for l in labels if l not in (st.get("options") or [])]
        if bad:
            return (f"B3: the labels must be {i.group(0)}'s options, word for word ("
                    + " / ".join(st.get("options") or []) + "); not: " + ", ".join(bad))
    return None


def b3_answered(cfg, sid, ti, resp):
    """PostToolUse on AskUserQuestion: his answers are captured (a pick as a pick) and recorded against the question;
    lines in this repo that still say the question waits are shown (C2)."""
    answers = (resp or {}).get("answers") or {}
    notes = []
    try:
        let_through = {t for e in events(cfg, sid) if e["kind"] == "b3_unqueued" for t in e.get("questions") or []}
    except Exception:
        let_through = None   # the log can't be read: every answer is kept rather than lost
    for q in ti.get("questions") or []:
        done = {}
        try:
            notes.extend(b3_answer_one(cfg, sid, q, answers, let_through, done))
        except Exception as e:
            # Round 3 of the fix pass (item 1): his answer is never lost to a hook error. Unless
            # it was already stored or spooled, it is kept as his words (keep_words).
            if done.get("text") is not None and not done.get("kept"):
                try:
                    where = keep_words(cfg, sid, done["text"], "claude-code AskUserQuestion", done.get("kind", "message"))
                except Exception as e2:
                    where = f"not kept: {type(e2).__name__}"
                notes.append(f"ctx's hook hit an error ({type(e).__name__}) on his answer: {where}.")
    return notes


def b3_answer_one(cfg, sid, q, answers, let_through, done):
    """One answer of b3_answered. done: the answer's text and kind once known, and "kept" once it is stored, spooled
    or held back, so that an error after that doesn't keep it twice."""
    notes = []
    m = QID.search((q.get("question") or "") + " " + (q.get("header") or ""))
    said = answers.get(q.get("question"))
    if said is None or (not m and let_through is not None and q.get("question") not in let_through):
        return notes
    labels = [o.get("label") for o in q.get("options") or []]
    picks = [str(p) for p in (said if isinstance(said, list) else [said])]
    is_pick = all(p in labels for p in picks)
    text = ", ".join(picks)
    done.update(text=text, kind="survey_answer" if is_pick else "message")
    if paid_work(cfg, text):
        hold_back(cfg, sid, text)
        done["kept"] = True
        return notes
    args = {"project": cfg["project"], "text": text, "source_kind": "survey_answer" if is_pick else "message",
            "channel": "claude-code AskUserQuestion"}
    if not m:   # asked while ctx couldn't be reached (unqueued): his answer is kept as his words
        try:
            ok, out, _ = door(cfg, "capture", args, sid, timeout=6)
            done["kept"] = True
            notes.append(f"His answer is stored as his words ({out}). " if ok else f"ctx refused his answer: {out}. ")
        except Unreachable:
            spool(cfg, "capture", {**args, "channel": "spool", "said_at": datetime.now(timezone.utc).isoformat()}, sid)
            done["kept"] = True
            notes.append("STORE UNREACHABLE: his answer is spooled as his words, and stored when ctx is back. ")
        notes[-1] += ("The question isn't in ctx's queue: put it there with mcp__ctx__ask_josh, and record this "
                      "answer against it, when ctx is back.")
        return notes
    ans = {"question_id": m.group(0)}
    if is_pick and len(picks) == 1:
        ans["option"] = picks[0]
    else:
        ans["quote"] = text
    word = None
    try:
        ok, out, _ = door(cfg, "capture", args, sid, timeout=6)
        word = ANY_ID.search(out).group(0) if ok and ANY_ID.search(out) else None
        if ok:
            done["kept"] = True
        if not word:
            notes.append(f"ctx refused his answer to {m.group(0)}: {out}")
            return notes
        ok, out, _ = door(cfg, "answer", {**ans, "quote_word": word}, sid, timeout=6)
        notes.append(out if ok else f"ctx refused to record his answer to {m.group(0)}: {out}")
    except Unreachable as e:
        if word:   # his words are stored: only the answer waits (replay's "answer", as capture_worker does)
            spool(cfg, "answer", {**ans, "quote_word": word}, sid)
        else:
            spool(cfg, "capture_then_answer", {"capture": {**args, "channel": "spool",
                                                           "said_at": datetime.now(timezone.utc).isoformat()},
                                               "answer": ans}, sid)
        done["kept"] = True
        notes.append(f"STORE UNREACHABLE ({e}): his answer to {m.group(0)} is spooled, and is recorded as his "
                     "answer when ctx is back.")
    stale = stale_lines(cfg, m.group(0))
    if stale:
        notes.append(f"C2: these lines still say {m.group(0)} waits on him; update them:\n" + "\n".join(stale))
    return notes


def b3_wrap_up(cfg, sid, ti, context=None):
    """The desktop app's wrap-up tool: an ask goes through the queue like any question; its reply buttons are kept, so
    that the label he clicks is stored as his pick (D4)."""
    ask = ti.get("ask")
    if not ask:
        return None
    m = QID.search(ask)
    labels = [a.get("label") for a in ti.get("actions") or [] if not a.get("action") and a.get("label")]

    def let_through():
        # Round 3 (item 3): with or without an id, within the caps, never twice, spooled as an ask
        refusal = unqueued_refusal(cfg, sid, [ask])
        if refusal:
            return refusal
        unqueued(cfg, sid, [(ask, labels)])
        # the label he clicks is stored as his pick (and, once ctx is back, as his answer to the id, if it is one)
        log_event(cfg, sid, "buttons", question=m.group(0) if m else None, labels=labels)
        if context is not None:
            context.append(UNQUEUED_NOTE)
        return None

    no_id = ("B3: the wrap-up question goes through ctx's queue too. Ask it with mcp__ctx__ask_josh, then name its id "
             "in the ask, with its options as the reply buttons.")
    if not m:
        if store_down(cfg, sid):
            return let_through()
        return no_id
    try:
        st = door_json(cfg, "id_states", {"ids": [m.group(0)]}, sid, timeout=6)
        if not isinstance(st, dict):
            raise ValueError("id_states is not an object")
        st = st.get(m.group(0)) or {}
    except Unreachable as e:
        if is_down(e):
            return let_through()
        return no_id + f" ctx refused to look up {m.group(0)} ({e}), so the id can't be checked."
    except (RuntimeError, ValueError) as e:
        return no_id + f" ctx's look-up of {m.group(0)} failed ({str(e)[:120]}), so the id can't be checked."
    if not isinstance(st, dict):
        st = {}
    if st.get("status") != "open":
        return f"B3: {m.group(0)} is {st.get('status') or 'not in ctx'}" + (
            f" ({st.get('answer')}: \"{st.get('said')}\")" if st.get("answer") else "") + "."
    bad = [l for l in labels if l not in (st.get("options") or [])]
    if bad:
        return (f"B3: the reply buttons must be {m.group(0)}'s options, word for word ("
                + " / ".join(st.get("options") or []) + "); not: " + ", ".join(bad))
    log_event(cfg, sid, "buttons", question=m.group(0), labels=labels)
    return None


# ------------------------------------------------------------------------------------------ PreToolUse (all)

def pre_tool(cfg, ev):
    sid = ev.get("session_id")
    tool = ev.get("tool_name") or ""
    ti = ev.get("tool_input") or {}
    cwd = ev.get("cwd") or cfg["repo"]
    agent = ev.get("agent_id")
    context = []

    reason = b1(cfg, tool, ti, cwd)
    if reason:
        deny(reason)
        return guard_event(cfg, sid, "B1", "denied", tool, reason)   # logged after the refusal

    # A subagent whose SubagentStart never fired gets its D2 context with its first tool call.
    if agent:
        context.extend(subagent_context(cfg, sid, agent, ev.get("agent_type"), via="first tool call"))

    if tool.startswith("mcp__ctx__"):
        if paid_work(cfg, json.dumps(ti, ensure_ascii=False)):
            deny("V7: this holds one of his paid-work markers; paid work stays off ctx (plan B 1.4, RQ-281).")
            return guard_event(cfg, sid, "V7", "denied", tool, "paid-work marker in a ctx call")   # logged after the refusal
        if tool == "mcp__ctx__what_was_given":
            return pre_output("\n".join(context) or None)        # its "session" names the session to read
        updated = dict(ti)
        updated["session"] = sid                                   # pinned: the session is the hook's, not a claim
        if agent:
            updated["subagent"] = agent
        else:
            updated.pop("subagent", None)
        return pre_output("\n".join(context) or None, updated, allow=True)

    action = b2_action(cfg, tool, ti, cwd)
    if action:
        try:
            ok, text, _ = door(cfg, "approval_for", {"project": cfg["project"], "action": action}, sid, timeout=6)
            approved = ok and json.loads(text).get("approved") is True
        except Unreachable:
            approved, text = False, '{"why": "STORE UNREACHABLE: B2 fails closed"}'
        except Exception:   # a reply B2 can't read (not JSON, not an object): it fails closed too
            approved, text = False, '{"why": "an unreadable reply from ctx: B2 fails closed"}'
        if not approved:
            reason = (f"B2: \"{action}\" waits for his approval (plan B 1.6). Ask with mcp__ctx__ask_josh: type "
                      f"\"approval\", action exactly \"{action}\", an approving option, and a check by another session "
                      "or subagent that set the draft against his words (A2). Once he picks the approving option, this "
                      "exact action is allowed. ctx: " + text[:200])
            deny(reason)
            return guard_event(cfg, sid, "B2", "denied", tool, action)   # logged after the refusal

    if tool == "AskUserQuestion":
        reason = b3_ask(cfg, sid, ti, context)
        if reason:
            deny(reason)
            return guard_event(cfg, sid, "B3", "denied", tool, reason)   # logged after the refusal
    if tool == "mcp__ccd_turn__wrap_up":
        reason = b3_wrap_up(cfg, sid, ti, context)
        if reason:
            deny(reason)
            return guard_event(cfg, sid, "B3", "denied", tool, reason)   # logged after the refusal

    # C2 on briefs written for another agent or session (a file can be linted with `ctx_hook.py lint`).
    brief = None
    if tool in ("Agent", "Task"):
        brief = (ti.get("prompt") or "") + "\n" + (ti.get("description") or "")
    elif tool in ("SendMessage", "mcp__ccd_session__start_session", "mcp__ccd_session_mgmt__send_message"):
        brief = ti.get("message") or ti.get("prompt") or ""
    if brief:
        problems = lint(cfg, brief, sid)
        if problems:
            reason = "C2: fix these lines first (plan B section 2, R-0010, R-0012):\n" + "\n".join(problems[:8])
            deny(reason)
            return guard_event(cfg, sid, "C2", "denied", tool, "; ".join(problems[:3]))   # logged after the refusal

    if tool in ("Agent", "Task"):
        reason = d2(cfg, sid, ti)
        if reason:
            deny(reason)
            return guard_event(cfg, sid, "D2", "denied", tool, reason)   # logged after the refusal

    paths = tool_paths(tool, ti, cwd)
    if tool in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
        reason = b6(cfg, sid, paths)
        if reason:
            deny(reason)
            return guard_event(cfg, sid, "B6", "denied", tool, reason)   # logged after the refusal
        log_event(cfg, sid, "edit", paths=paths, agent=agent)
    elif tool == "Read":
        log_event(cfg, sid, "read", paths=paths, agent=agent)
    elif tool in ("Bash", "PowerShell"):
        log_event(cfg, sid, "command", agent=agent)
    elif tool.startswith("mcp__") and not tool.startswith("mcp__ctx__"):
        log_event(cfg, sid, "tool", name=tool, agent=agent)

    if tool in ("Read", "Edit", "Write", "MultiEdit", "NotebookEdit"):
        context.extend(d3(cfg, sid, paths))
    pre_output("\n".join(c for c in context if c) or None)


HOOK_ERROR = ("ctx's hook hit an error ({err}) and refused this tool call to be safe: it fails closed (round 3 of the "
              "fix pass, item 1). Try the call again; if it keeps failing, tell Josh that ctx's hook "
              "needs a look.")


def printed_deny(text):
    """Whether this hook output holds a PreToolUse deny."""
    for line in (text or "").splitlines():
        try:
            if json.loads(line)["hookSpecificOutput"]["permissionDecision"] == "deny":
                return True
        except (ValueError, KeyError, TypeError):
            continue
    return False


def pre_tool_safe(cfg, ev, error=None):
    """PreToolUse, failing closed (round 3 of the fix pass, item 1): any unexpected error in
    pre_tool (or in loading the config, error) becomes a deny that says so. A refusal printed before the error stands.
    The door's errors are already Unreachable, which B1 to B7 handle locally (plan B 1.6); this is the backstop."""
    out = io.StringIO()
    if error is None:
        try:
            with contextlib.redirect_stdout(out):
                pre_tool(cfg, ev)
            sys.stdout.write(out.getvalue())
            return
        except Exception as e:
            error = e
    if printed_deny(out.getvalue()):
        sys.stdout.write(out.getvalue())
        return
    deny(HOOK_ERROR.format(err=type(error).__name__))
    try:
        log_event(cfg, ev.get("session_id"), "hook_error", hook="PreToolUse", tool=ev.get("tool_name"),
                  error=type(error).__name__)
    except Exception:
        pass


# ------------------------------------------------------------------------------------------------ D3 and B6

def d3(cfg, sid, paths):
    """Another project's rules, a private source, an artifact's status: once per session, for paths that hit
    something ctx knows (from the map kept at session start), so most reads cost no call."""
    m = session_map(cfg)
    own = cfg["project"]
    seen = {e.get("key") for e in since_last(events(cfg, sid), "compact") if e["kind"] == "d3"}   # again after a compaction
    ask = []
    for p in paths:
        keys = []
        owner = max(((pr["id"], pp) for pr in m.get("projects", []) for pp in pr.get("paths") or [] if inside(p, pp)),
                    key=lambda x: len(norm(x[1])), default=None)
        if owner and owner[0] != own:
            keys.append("project:" + owner[0])
        keys += ["source:" + s["id"] for s in m.get("sources", []) if inside(p, s["path"])]
        keys += ["rule:" + r["id"] for r in m.get("rule_paths", []) if any(inside(p, sp) for sp in r.get("paths") or [])]
        new = [k for k in keys if k not in seen]
        if new and not paid_work(cfg, p):          # a path naming paid work is not sent (V7)
            ask.append(p)
            for k in new:
                seen.add(k)
                log_event(cfg, sid, "d3", key=k)
    if not ask:
        return []
    try:
        r = door_json(cfg, "path_context", {"project": own, "paths": ask, "hook": "D3"}, sid, timeout=6)
        return [f"ctx, for {', '.join(ask)} (D3):\n{r['text']}"] if r.get("text") else []
    except (Unreachable, RuntimeError, ValueError) as e:
        return [f"ctx could not be asked about {', '.join(ask)} ({e}); these paths have rules or records in ctx."]


def b6(cfg, sid, paths):
    evs = events(cfg, sid)
    if not any(e["kind"] == "compact" for e in evs):
        return None
    after = since_last(evs, "compact")
    need = next((e.get("paths") for e in reversed(after) if e["kind"] == "b6_sources"), None) or []
    if not need:
        return None
    read = {norm(p) for e in after if e["kind"] == "read" for p in e.get("paths") or []}
    full = [n if os.path.isabs(n) or re.match(r"^[A-Za-z]:", n) else os.path.join(cfg["repo"], n) for n in need]
    unread = [n for n, f in zip(need, full) if norm(f) not in read]
    if not unread or all(any(norm(p) == norm(f) for f in full) for p in paths):
        return None
    return ("B6: this session was compacted. Before editing, read these again (the listed sources of the project and "
            "its current task): " + "; ".join(unread))


# ------------------------------------------------------------------------------------------------------- D2

PATHLIKE = re.compile(r"(?:[A-Za-z]:[\\/][^\s\"'`<>|*?,;)]+|(?<![\w.])/(?:[\w.-]+/)+[\w.-]+)")


def d2(cfg, sid, ti):
    prompt = ti.get("prompt") or ""
    if paid_work(cfg, prompt):
        return None   # nothing of a paid-work brief goes to ctx; B1 to B7 still apply to the subagent
    paths = sorted(set(m.rstrip(".") for m in PATHLIKE.findall(prompt)))
    try:
        r = door_json(cfg, "brief_context", {"project": cfg["project"], "text": prompt, "paths": paths}, sid, timeout=8)
    except (Unreachable, RuntimeError, ValueError) as e:
        log_event(cfg, sid, "d2_pending", agent_type=ti.get("subagent_type") or "general-purpose",
                  text=f"STORE UNREACHABLE ({e}): this subagent gets no ctx context; the brief is all it has. Ask ctx "
                       "before relying on any rule or decision in it.")
        return None
    if r.get("deny"):
        return ("D2: this brief gives access to a path whose rule is in conflict or has an open question:\n"
                + "\n".join(r["deny"]))
    log_event(cfg, sid, "d2_pending", agent_type=ti.get("subagent_type") or "general-purpose", text=r.get("text", ""))
    return None


def subagent_context(cfg, sid, agent_id, agent_type, via):
    """Pops the oldest D2 context waiting for a subagent of this type, once per subagent."""
    evs = events(cfg, sid)
    if any(e["kind"] == "d2_given" and e.get("agent") == agent_id for e in evs):
        return []
    pending = [e for e in evs if e["kind"] == "d2_pending"]
    used = sum(1 for e in evs if e["kind"] == "d2_given")
    if used >= len(pending):
        return []
    match = next((e for e in pending[used:] if e.get("agent_type") in (agent_type, None)), pending[used])
    log_event(cfg, sid, "d2_given", agent=agent_id, via=via)
    return [match.get("text", "")]


def subagent_start(cfg, ev):
    sid = ev.get("session_id")
    ctx_text = subagent_context(cfg, sid, ev.get("agent_id"), ev.get("agent_type"), via="SubagentStart")
    emit("SubagentStart", "\n".join(ctx_text) or None)


# -------------------------------------------------------------------------------------------- PostToolUse

def post_tool(cfg, ev):
    sid = ev.get("session_id")
    tool = ev.get("tool_name") or ""
    ti = ev.get("tool_input") or {}
    resp = ev.get("tool_response")
    if tool == "AskUserQuestion":
        notes = b3_answered(cfg, sid, ti, resp if isinstance(resp, dict) else {})
        emit("PostToolUse", "\n".join(notes) or None)
        return
    if tool.startswith("mcp__ctx__"):
        text = json.dumps(resp, ensure_ascii=False) if not isinstance(resp, str) else resp
        failed = "Refused (" in text or "ctx error" in text or (isinstance(resp, dict) and resp.get("isError"))
        if failed:
            return
        name = tool[len("mcp__ctx__"):]
        if name == "log_turn":
            log_event(cfg, sid, "log_turn")
            changed = repo_edits(cfg, since_last(events(cfg, sid), "turn_start"))
            if changed:
                emit("PostToolUse", REPO_NOTE.format(n=len(changed)))
        elif name == "add_check":
            log_event(cfg, sid, "check")
        elif name == "ask_josh":
            m = QID.search(text)
            if m:
                log_event(cfg, sid, "asked", question=m.group(0), gating=bool(ti.get("gating")))
        elif name == "answer" and QID.search(str(ti.get("question_id") or "")):
            q = ti["question_id"]
            stale = stale_lines(cfg, q)
            if stale:
                emit("PostToolUse", f"C2: these lines still say {q} waits on him; update them:\n" + "\n".join(stale))


# ------------------------------------------------------------------------------------------------------ Stop

CLAIMS = re.compile(r"\b(checked|verified|tested|fixed|done)\b", re.I)
# Round 3 of the fix pass (item 6): a claim word is negated only when a negator modifies it
# directly, within the two words before it and in the same clause: not, never, nothing, nor, neither, a n't word
# (haven't, hasn't, wasn't, didn't...), un- ("un-tested"; "untested" is no claim word at all), or "no" right before it.
# So "not tested", "haven't checked" and "nothing is done" are no claims, while "No errors, done.", "The bug appears
# to be fixed." and "Ran it with no failures, tested." are. A claim word joined to a negated one ("haven't checked or
# verified", "not tested, verified or fixed") is negated with it.
NEGATORS = re.compile(r"^(not|never|nothing|nor|neither|\w+n['’]t)$", re.I)
CLAUSE_BREAK = re.compile(r"[,;:()\[\]—–]|\s-\s")
JOINED = re.compile(r"\b(checked|verified|tested|fixed|done)\s*(,\s*(and|or|nor)?|\b(and|or|nor))\s*$", re.I)
# A web address names no file: its path part is not read as one.
URL = re.compile(r"\b[A-Za-z][A-Za-z0-9+.-]*://\S+")


def same_path(p):
    """A path as B7 compares it: slashes, case and a sentence's closing full stop don't count, and Git Bash's /d/x is
    D:\\x (round 2 of the fix pass, item 5)."""
    return re.sub(r"^/([a-z])(/|$)", r"\1:/", norm((p or "").rstrip(".:")))


def negated(before):
    """Whether a negator directly modifies the claim word that follows this text (its sentence up to the word)."""
    clause = CLAUSE_BREAK.split(before)[-1]
    if re.search(r"\bun-\s*$", clause, re.I):
        return True
    words = re.findall(r"[\w'’]+", clause)
    return bool(words) and (words[-1].lower() == "no" or any(NEGATORS.match(w) for w in words[-2:]))


def claim_in(msg):
    """The first claim word in the reply that isn't negated, or None."""
    msg = msg or ""
    status = {}   # where each claim word ends: whether it is negated
    for m in CLAIMS.finditer(msg):
        before = msg[max(0, m.start() - 60):m.start()]
        before = re.split(r"[.!?\n]", before)[-1]
        neg = negated(before)
        joined = JOINED.search(before)
        if not neg and joined:
            neg = status.get(m.start() - len(before) + joined.end(1), False)
        status[m.end()] = neg
        if not neg:
            return m.group(0)
    return None


def b7(msg, turn):
    """B7, the claim gate (plan B 1.6: a claim "and the turn has neither a check record nor reads of the files named").
    The reason to block, or None. A check record (add_check) always clears it. When the reply names files by path, a
    read of one of them clears it. When it names none, any read or command clears it.
    Round 2 of the fix pass (item 5) put these words and this clearing back as they were before
    round 1, which had blocked ordinary replies; from round 1 it keeps only that a negated claim is none and that a
    path ending a sentence loses its full stop. Paths are compared as same_path reads them, and web addresses are no
    paths."""
    word = claim_in(msg)
    if not word or any(e["kind"] == "check" for e in turn):
        return None
    reads = {same_path(p) for e in turn if e["kind"] == "read" for p in e.get("paths") or []}
    named = {same_path(p) for p in PATHLIKE.findall(URL.sub(" ", msg))}
    if named:
        if named & reads:
            return None
        what = "no reads of the files it names"
    else:
        # A known gap: a reply that names no path is cleared by any read or command, so a claim with
        # nothing checked passes if the turn ran ls. Round 1's check-like test blocked ordinary replies instead.
        if reads or any(e["kind"] == "command" for e in turn):
            return None
        what = "nothing read or run"
    return (f"B7: the reply says \"{word}\", but this turn has no check record and {what}. Say what you checked, and "
            "against what (or record it with mcp__ctx__add_check).")

# The owner's answer on session logs (2026-11-25): the turn log goes to the store, plus a short note
# in the repo for changes made there, in its commit or pull request.
REPO_NOTE = ("This turn changed {n} file(s) in this repo. Besides the turn log in ctx, the repo gets a short note of "
             "its own: when you commit these changes, say in the commit message, or the pull request, what "
             "changed and why, in a line or two.")


def repo_edits(cfg, turn):
    """The files this turn edited inside the repo (not the hooks' own state)."""
    state = str(Path(cfg["repo"]) / ".claude" / "ctx")
    return sorted({norm(p) for e in turn if e["kind"] == "edit" for p in e.get("paths") or []
                   if inside(p, cfg["repo"]) and not inside(p, state)})


def last_assistant(ev):
    if ev.get("last_assistant_message"):
        return ev["last_assistant_message"]
    p = ev.get("transcript_path")
    if not p or not os.path.exists(p):
        return ""
    with open(p, "rb") as f:
        f.seek(0, 2)
        f.seek(max(0, f.tell() - 400_000))
        tail = f.read().decode("utf-8", "replace").splitlines()
    for line in reversed(tail):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if d.get("type") == "assistant":
            parts = [b.get("text", "") for b in (d.get("message") or {}).get("content") or [] if b.get("type") == "text"]
            if parts:
                return "\n".join(parts)
        if d.get("type") == "user" and isinstance((d.get("message") or {}).get("content"), str):
            break
    return ""


STOP_RULES = ("B5", "B4", "B7")


def stop(cfg, ev):
    sid = ev.get("session_id")
    evs = events(cfg, sid)
    turn = since_last(evs, "turn_start")
    reasons = []
    edits = [e for e in turn if e["kind"] == "edit"]
    worked = edits or any(e["kind"] == "command" for e in turn)        # plan B5: "any edit, write or command"
    msg = last_assistant(ev)
    # Each rule blocks at most once per stop chain (item 4 of the fix pass). A chain starts at a Stop with
    # stop_hook_active false; the Stops that follow a block have it true. One block used to end every check for the
    # chain, so B7 never saw the reply written after B5's block. Once each rule has blocked once, the chain ends: no
    # endless loop. A continuing Stop with no chain recorded (the state was lost) blocks nothing.
    if not ev.get("stop_hook_active"):
        log_event(cfg, sid, "stop_chain")
        blocked = set()
    elif any(e["kind"] == "stop_chain" for e in turn):
        blocked = {r for e in since_last(evs, "stop_chain") if e["kind"] == "stop_block" for r in e.get("rules") or []}
    else:
        blocked = set(STOP_RULES)
    # B5: a working turn calls log_turn (his every-project rule on logging turns, RQ-283). Blocks once.
    if "B5" not in blocked and worked and not any(e["kind"] == "log_turn" for e in turn):
        changed = repo_edits(cfg, turn)
        reasons.append(("B5", "B5: this turn edited files or ran commands. Log it with mcp__ctx__log_turn (what "
                              "happened, what's next, why, what waits on Josh) before you stop (RQ-283)."
                              + (" " + REPO_NOTE.format(n=len(changed)) if changed else "")))
    # B4: a gating question of this session, still open, and this turn edited work files.
    gating = sorted({e["question"] for e in evs if e["kind"] == "asked" and e.get("gating")})
    if "B4" not in blocked and gating and edits:
        try:
            st = door_json(cfg, "id_states", {"ids": gating}, sid, timeout=6)
            open_q = [q for q in gating if (st.get(q) or {}).get("status") == "open"]
        except (Unreachable, RuntimeError, ValueError):
            open_q = gating
        if open_q:
            reasons.append(("B4", f"B4: {', '.join(open_q)} has no answer, and this turn edited work files. Ask "
                                  "again, or record his answer with his words; don't build on it unanswered."))
    # B7: a claim of checking with nothing checked.
    if "B7" not in blocked:
        r7 = b7(msg, turn)
        if r7:
            reasons.append(("B7", r7))
    if reasons:
        log_event(cfg, sid, "stop_block", rules=[rule for rule, _ in reasons])
    # B4's second half: a plain-text question to him becomes an open ask in ctx, so it isn't lost. Capped, so his
    # page isn't flooded (RQ-333): two a turn, six a session.
    asked = [e.get("text") for e in evs if e["kind"] == "plain_question"]
    added = 0
    for line in (msg or "").splitlines():
        s = line.strip().strip("*_ ")
        if not (s.endswith("?") and re.search(r"\b(you|your|Josh)\b", s, re.I) and s not in asked and len(s) > 12):
            continue
        if added >= 2 or len(asked) >= 6 or paid_work(cfg, s):
            break
        args = {"project": cfg["project"], "title": s[:300], "owner": "josh", "task_type": "ask",
                "detail": "Asked in plain text in a reply (B4); not yet in the question queue.",
                "tags": ["plain_text_question"]}
        try:
            door(cfg, "add_task", args, sid, timeout=4)
        except Unreachable:
            spool(cfg, "add_task", args, sid)
        log_event(cfg, sid, "plain_question", text=s)
        asked.append(s)
        added += 1
    refresh_page_later(cfg)
    if reasons:
        print(json.dumps({"decision": "block", "reason": "\n".join(r for _, r in reasons)}))   # before any logging
        for rule, r in reasons:
            guard_event(cfg, sid, rule, "blocked", "Stop", r)


# -------------------------------------------------------------------------------------------------- D5

def pre_compact(cfg, ev):
    print("Instructions for this summary (ctx's PreCompact hook, D5):\n"
          "1. Keep every rule with its condition and scope, word for word, with its ctx id.\n"
          "2. Keep every deadline, and every open question's id, with what it waits on.\n"
          "3. Keep his last words verbatim, with their ctx ids (-W-).\n"
          "4. Say that ctx, the store, is the authority, not this summary: after the compaction the session reads ctx's "
          "working set and the task's sources again before acting.")
    log_event(cfg, ev.get("session_id"), "precompact")


# ------------------------------------------------------------------------------------------------ the generator

RULES_1_8 = [
    "A record goes in ctx, through the door. A file that is the work goes in its repo. Private material stays on his "
    "computer. Everything else is generated.",
    "Markdown is for the work's long documents and generated views only. No new markdown file for state, rules, "
    "decisions or logs.",
    "His words are quoted, never paraphrased as his. A session's reading is labelled as one.",
    "Nothing is \"settled\" without his answer. Nothing is \"done\" without someone else's check.",
    "Every rule carries its reason, scope and end.",
    "A question for him goes to the queue, once, multiple choice, with the deciding facts.",
]


def agents_body(cfg, d):
    """The repo's front door (plan B 1.3: "Repo AGENTS.md for rules about code"; 1.7: Cursor gets "repo-level rules in
    AGENTS.md"; section 4: a cross-project decision appears in both repos' AGENTS.md). Rules scoped to this project
    by name (every-project rules come in each brief and working set), and decisions that are settled. Read by Cursor
    and Grok Bot from GitHub, so nothing here is private material (V7 keeps it out of ctx too)."""
    p = (d.get("projects") or [{}])[0]
    lines = [f"# AGENTS.md: {p.get('name', cfg['project'])} ({cfg['project']})", "",
             "This file is generated from ctx, the store of record for this project's context. If it and ctx disagree, "
             "ctx wins. Never edit it by hand: change the record in ctx, and the hooks regenerate it.", "",
             "## What goes where", ""]
    lines += [f"{i}. {r}" for i, r in enumerate(RULES_1_8, 1)]
    lines += ["", "## How to reach ctx", "",
              "- Claude Code: the `ctx` MCP server in `.mcp.json`, and the hooks in `.claude/settings.json`. Call "
              "`start_here` first.",
              "- Other agents (Cursor, Grok Bot): work from the brief you were handed (ctx's `brief_for`), which carries "
              "the every-project rules. Don't write state, rules, decisions or logs into this repo's files.", ""]
    rules = [r for r in d.get("rules") or [] if cfg["project"] in (r.get("scope_projects") or [])]
    lines += [f"## Rules for this repo ({len(rules)})", ""]
    lines += [f"- {r['line']}" for r in rules] or ["- None recorded yet."]
    decs = [x for x in d.get("decisions") or [] if x["status"] in ("his", "decided")]
    lines += ["", f"## Settled decisions ({len(decs)})", ""]
    for x in decs:
        who = {"his": "his", "decided": "decided under his delegation"}[x["status"]]
        back = f" Backed by {x['backing_answer']}." if x.get("backing_answer") else ""
        where = f" (from {x['project']})" if x.get("applies") else ""
        lines.append(f"- {x['id']} ({who}){where}: {x['text']}{back}")
    if not decs:
        lines.append("- None recorded yet.")
    joins = d.get("joins") or []
    if joins:
        lines += ["", "## Projects joined to this one", ""]
        lines += [f"- {j['from']} {j['kind']} {j['to']} ({j['id']})" for j in joins]
    return "\n".join(lines) + "\n"


def stamp(project, at, body):
    h = hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]
    return (f"{STAMP_MARK} at {at} US Pacific for project {project}; ctx wins over this file. Never edit by hand (B1 "
            f"refuses it); the hooks regenerate it. body-sha256: {h} -->\n")


FOREIGN_AGENTS = ("AGENTS.md here wasn't written by ctx (it has no ctx stamp), so the hooks left it exactly as it is "
                  "and wrote nothing. ctx's rules for this repo still reach sessions through start_here and briefs. "
                  "Whether ctx takes this file over, and what happens to what it says, is his call: ask him before "
                  "replacing it.")


def agents_is_ctx(path):
    """True when there is no AGENTS.md, or the one there starts with ctx's stamp. Anything else (a hand-written file,
    a folder, an unreadable file) is not ctx's to write over."""
    if not os.path.lexists(path):
        return True
    if not os.path.isfile(path) or os.path.islink(path):
        return False
    try:
        with open(path, "rb") as f:
            return f.read(len(STAMP_MARK)) == STAMP_MARK.encode("utf-8")
    except OSError:
        return False


def generate_agents(cfg, sid=None, timeout=10):
    """Writes AGENTS.md when ctx's records changed or ctx's file was edited by hand. Never writes over an AGENTS.md
    that ctx didn't write (a repo may have one of its own): then it writes nothing and returns FOREIGN_AGENTS.
    Returns a note, or None."""
    path = Path(cfg["repo"]) / "AGENTS.md"
    if not agents_is_ctx(path):
        return FOREIGN_AGENTS
    d = door_json(cfg, "view_data", {"project": cfg["project"]}, sid, timeout=timeout)
    body = agents_body(cfg, d)
    if not agents_is_ctx(path):   # written by someone else while the door answered
        return FOREIGN_AGENTS
    old = path.read_text(encoding="utf-8") if path.exists() else ""
    old_stamp, _, old_body = old.partition("\n")
    h = re.search(r"body-sha256: (\w+)", old_stamp)
    if old_body == body and h and h.group(1) == hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]:
        return None
    hand = bool(h) and h.group(1) != hashlib.sha256(old_body.encode("utf-8")).hexdigest()[:16]
    path.write_text(stamp(cfg["project"], d["at"], body) + body, encoding="utf-8", newline="\n")
    return ("AGENTS.md was regenerated from ctx by the hooks" + (" (it had been edited by hand; the edit is in git's "
            "history)" if hand else "") + ". It is a generated file: commit it on its own, by name "
            "(git add AGENTS.md), saying it was regenerated.")


def esc(s):
    return html.escape(str(s if s is not None else ""))


def page_html(cfg, d, reachable=True, error=None):
    at = d.get("at", clock())
    rows = []
    add = rows.append
    add("<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,"
        "initial-scale=1'><title>ctx: what is waiting on you</title><style>"
        ":root{--bg:#fff;--fg:#1d1d1f;--muted:#666;--line:#ddd;--warn:#b3261e;--ok:#1b6e3a;--card:#f6f6f7}"
        "@media (prefers-color-scheme:dark){:root{--bg:#161618;--fg:#ececf0;--muted:#a0a0a8;--line:#333;--warn:#ff8a80;"
        "--ok:#7fd69a;--card:#202024}}body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;"
        "max-width:60rem;margin:0 auto;padding:1rem}h1{font-size:1.4rem}h2{font-size:1.1rem;border-bottom:1px solid "
        "var(--line);padding-bottom:.2rem;margin-top:1.6rem}li{margin:.25rem 0}.muted{color:var(--muted)}.warn{color:"
        "var(--warn)}.ok{color:var(--ok)}.card{background:var(--card);border-radius:8px;padding:.6rem .9rem;margin:"
        ".6rem 0}code{font-size:.9em}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--line);"
        "padding:.25rem .4rem;text-align:left;vertical-align:top;font-size:.9em}</style></head><body>")
    add(f"<p class='muted'>Generated from ctx at {esc(at)} US Pacific. ctx wins over this page; it is rebuilt by the "
        "hooks and never edited by hand.</p>")
    add("<h1>What is waiting on you</h1>")
    # R4: his original question and its answer first.
    qs = [p for p in d.get("projects") or [] if p.get("original_question")]
    add("<h2>Your question</h2>")
    if qs:
        for p in qs:
            add(f"<div class='card'><b>{esc(p['id'])}</b>: \"{esc(p['original_question'])}\" <span class='muted'>(your "
                f"words, {esc(p.get('original_question_at'))})</span><br>Where its answer stands: {esc(p.get('focus') or 'not recorded')} "
                "<span class='muted'>(written by a session)</span></div>")
    else:
        add("<p class='muted'>No project in ctx has your original question recorded yet.</p>")
    add("<h2>Catch-up</h2><ul>")
    turns = (d.get("turns") or [])[:5]
    for t in turns:
        add(f"<li><b>{esc(t['project'])}</b>, session {esc(t['session'])}, {esc(t['at'])}: {esc(t['what_happened'])}"
            + (f" <span class='muted'>Next: {esc(t['next'])}</span>" if t.get("next") else "") + "</li>")
    if not turns:
        add("<li class='muted'>No turn logs in the last 7 days.</li>")
    add("</ul><p class='muted'>These are the sessions' own turn-log lines, not a new summary.</p>")
    add("<h2>Waiting on you today</h2><ul>")
    waiting = 0
    for t in d.get("tasks") or []:
        waiting += 1
        add(f"<li>{esc(t['id'])} ({esc(t['project'])}){', due ' + esc(t['due']) if t.get('due') else ''}: {esc(t['title'])}</li>")
    for q in d.get("questions") or []:
        if q.get("qtype") == "approval":
            continue
        waiting += 1
        add(f"<li>{esc(q['id'])} ({esc(q['project'])}){', <b>gating</b>' if q.get('gating') else ''}: {esc(q['text'])} "
            f"<span class='muted'>Options: {esc(' / '.join(q.get('options') or []))}; recommended: "
            f"{esc(q.get('recommended'))}</span></li>")
    for t in d.get("turns") or []:
        for w in t.get("waiting_on_josh") or []:
            waiting += 1
            add(f"<li>{esc(w)} <span class='muted'>(session {esc(t['session'])}, {esc(t['at'])})</span></li>")
    if not waiting:
        add("<li class='muted'>Nothing.</li>")
    add("</ul>")
    approvals = [q for q in d.get("questions") or [] if q.get("qtype") == "approval"]
    if approvals:
        add("<h2>Approval cards</h2>")
        for q in approvals:
            c = q.get("check") or {}
            add(f"<div class='card'><b>{esc(q['id'])}</b> ({esc(q['project'])}): {esc(q['text'])}<br>Action: "
                f"<code>{esc(q.get('action'))}</code>; approving option: \"{esc(q.get('approve_option'))}\"<ul>")
            n = 0
            for w in c.get("against_words") or []:
                if n >= 8:
                    break
                kind = "your pick of an option a session wrote" if w.get("pick") else "your words"
                add(f"<li>{kind}, {esc(w.get('at'))}: \"{esc(w.get('text'))}\"</li>")
                n += 1
            add(f"<li class='muted'>Checked by session {esc(c.get('by_session'))}: {esc(c.get('what_checked'))}, against "
                f"{esc(c.get('against_what'))} ({esc(c.get('verdict'))})</li>")
            # Plan B 5.1: "his words against the draft, plus the open questions"; R-0004: every proposed record.
            for o in [x for x in d.get("questions") or [] if x["project"] == q["project"] and x["id"] != q["id"]]:
                if n >= 9:
                    break
                add(f"<li>Still open: {esc(o['id'])}{' (gating)' if o.get('gating') else ''}: {esc(o['text'])}</li>")
                n += 1
            for x in [x for x in d.get("decisions") or [] if x["project"] == q["project"] and x["status"] == "proposed"]:
                if n >= 10:
                    add("<li class='muted'>More open questions and proposed records: see below and ask ctx.</li>")
                    break
                add(f"<li>Proposed, not settled: {esc(x['id'])}: {esc(x['text'])}</li>")
                n += 1
            add("</ul></div>")
    add("<h2>What each session was told</h2><table><tr><th>When</th><th>Session</th><th>Hook</th><th>Project</th>"
        "<th>Size</th><th>Given</th><th>Left out</th></tr>")
    for x in (d.get("deliveries") or [])[:25]:
        add(f"<tr><td>{esc(x['at'])}</td><td>{esc(x['session'])}</td><td>{esc(x['hook'])}</td><td>{esc(x['project'])}</td>"
            f"<td>{esc(x['size'])}</td><td>{esc(x['given'])}</td><td>{esc(x['left_n'])}"
            + (f" ({esc(', '.join(x['left_out']))})" if x.get("left_out") else "") + "</td></tr>")
    add("</table>")
    add("<h2>Rules in force</h2><ul>")
    for r in d.get("rules") or []:
        cls = " class='warn'" if r.get("past_review") else ""
        add(f"<li{cls}>{esc(r['line'])}</li>")
    add("</ul>")
    add("<h2>Decisions</h2><ul>")
    for x in d.get("decisions") or []:
        add(f"<li>{esc(x['id'])} <b>{esc(x['status'])}</b>, made by {esc(x['by_agent'])}"
            f"{' session ' + esc(x['by_session']) if x.get('by_session') else ''}: {esc(x['text'])}</li>")
    add("</ul>")
    add("<h2>Health</h2><ul>")
    add(f"<li class='{'ok' if reachable else 'warn'}'>Store {'reachable' if reachable else 'UNREACHABLE: ' + esc(error)}</li>")
    add(f"<li>Spool backlog on this computer: {spool_count(cfg)}</li>")
    add(f"<li>Audit ({esc(d.get('audit_at') or 'never run')}): {len(d.get('audit') or [])} findings</li>")
    for f in (d.get("audit") or [])[:10]:
        add(f"<li class='muted'>{esc(f['code'])}: {esc(f['detail'])}</li>")
    g = ", ".join(f"{x['rule']} {x['outcome']} {x['n']}" for x in d.get("guards") or []) or "none"
    add(f"<li>Guard and gate events, last 7 days: {esc(g)}</li>")
    r = ", ".join(f"{x['code']} {x['n']}" for x in d.get("refusals") or []) or "none"
    add(f"<li>Writes refused by ctx's checks, last 7 days: {esc(r)}</li></ul></body></html>")
    return "".join(rows)


def generate_page(cfg):
    page = cfg.get("page")
    if not page or not os.path.isdir(os.path.dirname(page)):
        return None
    try:
        d = door_json(cfg, "view_data", {}, None, timeout=15)
        text = page_html(cfg, d)
    except (Unreachable, RuntimeError, ValueError) as e:
        # A dead store must not look like an empty one (plan B section 7): keep the last page, under a banner.
        old = Path(page).read_text(encoding="utf-8") if os.path.exists(page) else ""
        banner = (f"<p class='warn' id='ctx-unreachable'><b>STORE UNREACHABLE</b> at {esc(clock())} ({esc(e)}). "
                  "Everything below is from the last time ctx answered, and may be stale.</p>")
        if "<body>" in old:
            old = re.sub(r"<p class='warn' id='ctx-unreachable'>.*?</p>", "", old, flags=re.S)
            text = old.replace("<body>", "<body>" + banner, 1)
        else:
            text = ("<!doctype html><html lang='en'><head><meta charset='utf-8'><title>ctx: what is waiting on you"
                    "</title></head><body>" + banner + "<p>There is no earlier page on this computer. Nothing here "
                    "means nothing is waiting: ask a session to check ctx when it is back.</p></body></html>")
    tmp = page + ".tmp"
    Path(tmp).write_text(text, encoding="utf-8")
    os.replace(tmp, page)
    return page


def refresh_page_later(cfg):
    """His page is rebuilt in the background, so no hook waits for it."""
    if not cfg.get("page"):
        return
    try:
        flags = 0x00000008 | 0x00000200 if os.name == "nt" else 0   # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        subprocess.Popen([sys.executable, "-X", "utf8", str(Path(__file__)), "generate", "--page-only"],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=flags, close_fds=True)
    except OSError:
        pass


# ----------------------------------------------------------------------------------------------------- main

# ------------------------------------------------------------------------------------------- the trial's counts

def reachability(cfg, since=None, until=None):
    """Door calls by local day, from note_call's log: calls, answered, refused, down, and the share the store
    replied to. This counts calls, not hours: a day with no sessions has no calls, so a sleeping store goes unseen
    until someone works."""
    p = shared_dir(cfg) / "door-calls.jsonl"
    days, worst, run, run_start = {}, None, 0, None
    if p.exists():
        for line in p.read_text(encoding="utf-8").splitlines():
            try:
                c = json.loads(line)
                day = datetime.fromtimestamp(c["t"]).astimezone().strftime("%Y-%m-%d")
            except (ValueError, KeyError, TypeError, OSError):
                continue
            if (since and day < since) or (until and day > until):
                continue
            d = days.setdefault(day, {"calls": 0, "answered": 0, "refused": 0, "down": 0})
            d["calls"] += 1
            d[c.get("outcome") if c.get("outcome") in ("answered", "refused", "down") else "down"] += 1
            if c.get("outcome") == "down":
                run, run_start = run + 1, run_start or c["t"]
                if not worst or run > worst["calls"]:
                    worst = {"calls": run, "from": run_start, "to": c["t"]}
            else:
                run, run_start = 0, None
    total = {k: sum(d[k] for d in days.values()) for k in ("calls", "answered", "refused", "down")}
    for d in list(days.values()) + [total]:
        d["replied_pct"] = round(100 * (d["answered"] + d["refused"]) / d["calls"], 1) if d["calls"] else None
    if worst:
        worst = {"calls": worst["calls"], "from": datetime.fromtimestamp(worst["from"]).astimezone().strftime("%Y-%m-%d %H:%M"),
                 "to": datetime.fromtimestamp(worst["to"]).astimezone().strftime("%Y-%m-%d %H:%M")}
    return {"days": days, "total": total, "longest_down_run": worst, "spool_backlog": spool_count(cfg)}


def trial(cfg, argv):
    """trial [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]: this computer's reachability count, and the store's
    counts for this project (ctx.trial_measures). trial sample OUT [--since ...] [--n 20] [--seed X]: the week's
    fidelity sample, written to OUT for a fresh checker."""
    opts, rest, i = {}, [], 0
    while i < len(argv):
        if argv[i].startswith("--") and argv[i] != "--json":
            opts[argv[i][2:]] = argv[i + 1] if i + 1 < len(argv) else ""
            i += 2
        else:
            rest.append(argv[i])
            i += 1
    since, until = opts.get("since"), opts.get("until")
    start = (since or "2026-01-01") + "T00:00:00" + now_local().strftime("%z")
    end = (until + "T23:59:59" + now_local().strftime("%z")) if until else None
    if rest[:1] == ["sample"]:
        if len(rest) < 2:
            print("trial sample OUT: name the file to write")
            return 2
        args = {"project": cfg["project"], "from": start, "n": int(opts.get("n", 20))}
        if end:
            args["to"] = end
        if "seed" in opts:
            args["seed"] = float(opts["seed"])
        sample = door_json(cfg, "fidelity_sample", args, None, timeout=30)
        Path(rest[1]).write_text(json.dumps(sample, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"{len(sample)} records written to {rest[1]}.")
        return 0
    out = {"reachability": reachability(cfg, since, until)}
    try:
        args = {"project": cfg["project"], "from": start}
        if end:
            args["to"] = end
        out["store"] = door_json(cfg, "trial_measures", args, None, timeout=30)
    except (Unreachable, RuntimeError, ValueError) as e:
        out["store"] = {"error": str(e)}
    if "--json" in argv:
        print(json.dumps(out, ensure_ascii=False, indent=1))
        return 0
    r = out["reachability"]
    print("day          calls answered refused down  replied%")
    for day, d in sorted(r["days"].items()):
        print(f"{day}  {d['calls']:5d} {d['answered']:8d} {d['refused']:7d} {d['down']:4d}  {d['replied_pct']}")
    t = r["total"]
    print(f"all          {t['calls']:5d} {t['answered']:8d} {t['refused']:7d} {t['down']:4d}  {t['replied_pct']}")
    if r["longest_down_run"]:
        w = r["longest_down_run"]
        print(f"longest run of calls with no reply: {w['calls']}, {w['from']} to {w['to']}")
    print(f"spool backlog: {r['spool_backlog']}")
    s = out["store"]
    if "error" in s:
        print(f"store's counts: not read ({s['error']})")
        return 0
    cs = s["compaction_summary"]
    share = lambda x: f"{x['given']}/{x['in_scope']}" if x["in_scope"] else "none in scope"
    print(f"sessions: {s['sessions']['distinct']} ({s['sessions']['by_kind']})")
    print("guard events by week: " + (", ".join(f"{g['week']} {g['rule']} {g['outcome']} {g['n']}" for g in s["guards_by_week"]) or "none"))
    print(f"compactions: {cs['count']}, working set delivered after {cs['delivered']}; rules {share(cs['rules'])}, open "
          f"questions {share(cs['open_questions'])}, 48-hour deadlines {share(cs['deadlines_48h'])}; guard events in the "
          f"30 minutes after: {cs['guards_30_min']}")
    a = s["audit"]
    print(f"audit: {a['clean_runs']} of {a['runs']} runs clean; last {a['last_at']}, {a['last_findings']} findings")
    return 0


EVENTS = {"SessionStart": session_start, "UserPromptSubmit": user_prompt, "PreToolUse": pre_tool,
          "PostToolUse": post_tool, "SubagentStart": subagent_start, "Stop": stop, "PreCompact": pre_compact}


def run_event(cmd):
    """A Claude Code hook event. PreToolUse and UserPromptSubmit go through their safe entries, with loading the config
    inside the guard too (round 3 of the fix pass, item 1)."""
    try:
        ev = json.loads(sys.stdin.read() or "{}")
    except ValueError:
        ev = {}
    ev = ev if isinstance(ev, dict) else {}
    try:
        cfg = load_config()
    except Exception as e:
        bare = {"repo": str(HERE.parent.parent)}   # no config: the repo's own spool and state folders
        if cmd == "PreToolUse":
            pre_tool_safe(bare, ev, error=e)
            return 0
        if cmd == "UserPromptSubmit":
            user_prompt_safe(bare, ev, error=e)
            return 0
        raise
    if cmd == "PreToolUse":
        pre_tool_safe(cfg, ev)
    elif cmd == "UserPromptSubmit":
        user_prompt_safe(cfg, ev)
    else:
        EVENTS[cmd](cfg, ev)
    return 0


def main(argv):
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd in EVENTS:
        return run_event(cmd)
    cfg = load_config()
    if cmd == "headers":
        key = key_text(cfg)
        print(json.dumps({"Authorization": f"Bearer {key}"} if key else {}))
        return 0
    if cmd == "generate":
        if "--page-only" not in argv:
            print(generate_agents(cfg) or "AGENTS.md is current.")
        print(f"His page: {generate_page(cfg) or 'not on this computer'}")
        return 0
    if cmd == "lint":
        bad = 0
        for f in argv[2:]:
            for p in lint(cfg, Path(f).read_text(encoding="utf-8")):
                print(f"{f}: {p}")
                bad += 1
        return 1 if bad else 0
    if cmd == "capture-worker":
        capture_worker(cfg, argv[2])
        return 0
    if cmd == "replay":
        print(f"{replay(cfg, limit_seconds=60)} sent; {spool_count(cfg)} left.")
        return 0
    if cmd == "trial":
        return trial(cfg, argv[2:])
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
