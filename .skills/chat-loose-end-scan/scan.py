#!/usr/bin/env python3
"""
scan.py — collect loose-end candidates from recent top-level Kilo chats.

The session database is opened with mode=ro and PRAGMA query_only; the script
never mutates it. It writes files only when you pass --out, --batches together
with --batch-dir, or a file path to --emit-markdown; --emit-markdown - prints
the skeleton to stdout. Output paths can name tracked, ignored, or external
files, so the caller must enforce the skill's authorization and no-write rules.

Pass A material (tail text + dead-chat signals) and Pass B edges (forward
references) come from here. Pass C — is the issue closed on current main — is
judgment and belongs to you or to a subagent, not to this script.

Usage:
  scan.py --hours 4                      # default window: now -> 4h back
  scan.py --hours 6 --root /Users/x/ph
  scan.py --hours 4 --batches 6 --batch-dir /tmp/loose/b   # fan-out files
  scan.py --hours 4 --out /tmp/loose/bundle.json
  scan.py --hours 4 --emit-markdown -     # findings skeleton on stdout
"""

import argparse
import datetime as dt
import decimal
import json
import os
import re
import sqlite3
import subprocess
import sys

# Abort / exhaustion phrasing. These are WEAK signals on their own: a chat can
# legitimately discuss the words. They only matter next to a dead-chat signal.
MARKERS = [
    "insufficient",
    "rate limit",
    "context length",
    "out of credit",
    "quota",
    "exceeded",
    "aborted",
    "aborting",
    "connection lost",
    "network error",
    "timed out",
    "timeout",
    "usage limit",
]

TERMINAL = tuple(".!?:`)]}\"'’”")
GENERATED_SESSION_TITLE = re.compile(
    r"New session - (?P<timestamp>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}"
    r"(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))",
)
UTC_EPOCH = dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)


def usable_title(title):
    """Whether a title is distinctive enough to use as a continuation needle."""
    if not title or len(title) < 8:
        return False
    match = GENERATED_SESSION_TITLE.fullmatch(title)
    if not match:
        return True
    timestamp = match.group("timestamp")
    if timestamp[-1:].lower() == "z":
        timestamp = timestamp[:-1] + "+00:00"
    try:
        dt.datetime.fromisoformat(timestamp)
    except ValueError:
        # A user-created title that only resembles a generated timestamp is
        # still eligible; exclude only syntactically valid generated titles.
        return True
    return False


def epoch_ms(iso_utc):
    value = iso_utc.replace("Z", "+00:00")
    fractional_seconds = re.fullmatch(
        r"(?P<prefix>.*\d{2}:\d{2}:\d{2})[.,](?P<fraction>\d+)(?P<offset>[+-]\d{2}(?::?\d{2})?(?::?\d{2}(?:[.,]\d+)?)?)",
        value,
    )
    if fractional_seconds:
        fraction = fractional_seconds.group("fraction")[:6].ljust(6, "0")
        value = (
            fractional_seconds.group("prefix")
            + "."
            + fraction
            + fractional_seconds.group("offset")
        )
    parsed = dt.datetime.fromisoformat(value)
    if parsed.utcoffset() != dt.timedelta(0):
        raise ValueError("--start must specify UTC (Z or a zero UTC offset)")
    delta = parsed - UTC_EPOCH
    total_microseconds = ((delta.days * 86_400 + delta.seconds) * 1_000_000) + delta.microseconds
    milliseconds = abs(total_microseconds) // 1_000
    return milliseconds if total_microseconds >= 0 else -milliseconds


def iso_utc_from_epoch_ms(value):
    return (UTC_EPOCH + dt.timedelta(milliseconds=value)).isoformat(timespec="seconds").replace("+00:00", "Z")


def git_head(cwd):
    try:
        return subprocess.run(
            ["git", "-C", cwd, "rev-parse", "--short=12", "HEAD"],
            capture_output=True, text=True, timeout=10,
        ).stdout.strip() or None
    except Exception:
        return None


def connect(db_path):
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only=ON")
    return con


def window_sessions(con, root, lo, hi):
    """Top-level sessions touched inside the window; exclude subagent chatter."""
    return con.execute(
        """
        SELECT id, title, directory, parent_id, revert, time_created, time_updated,
               datetime(time_updated/1000,'unixepoch') AS updated
        FROM session
        WHERE (parent_id IS NULL OR parent_id = '')
          AND (directory = :root OR directory LIKE :rootlike)
          AND time_updated >= :lo AND time_updated < :hi
        ORDER BY time_updated DESC
        """,
        {
            "root": root.rstrip("/"),
            "rootlike": root.rstrip("/") + "/%",
            "lo": lo,
            "hi": hi,
        },
    ).fetchall()


def parts_for(con, ids):
    """One query for the whole set. Do NOT scan `part` unbounded — an
    instr() over every part in the database takes minutes. Filtering by
    session_id first is what makes this ~0.04s for a 4h window."""
    if not ids:
        return []
    ph = ",".join("?" * len(ids))
    return con.execute(
        f"""
        SELECT p.session_id, p.time_created,
               json_extract(m.data,'$.role')            AS role,
               json_extract(p.data,'$.type')            AS ptype,
               json_extract(p.data,'$.state.status')    AS tstatus,
               json_extract(p.data,'$.state.error')     AS terr,
               trim(coalesce(json_extract(p.data,'$.text'),'')) AS text
        FROM part p JOIN message m ON m.id = p.message_id
        WHERE p.session_id IN ({ph}) AND json_valid(p.data)
           AND json_extract(p.data,'$.type') IN ('text','tool','step-start','step-finish','compaction')
        ORDER BY p.session_id, p.time_created, p.id
        """,
        ids,
    ).fetchall()


def last_part_times(con, ids):
    """Return the last transcript-part timestamp for each session in the scan."""
    if not ids:
        return {}
    ph = ",".join("?" * len(ids))
    rows = con.execute(
        f"""
        SELECT session_id, MAX(time_created) AS last_part_time
        FROM part
        WHERE session_id IN ({ph})
        GROUP BY session_id
        """,
        ids,
    ).fetchall()
    return {row["session_id"]: row["last_part_time"] for row in rows}


def forward_refs(con, ids, index, last_activity_by_id=None):
    """Pass B edges from later top-level chats naming a prior session id or title."""
    edges = {sid: [] for sid in ids}
    if not ids:
        return edges
    last_activity_by_id = last_activity_by_id or {}
    ph = ",".join("?" * len(ids))
    for meta in index.values():
        nid, ntitle = meta["id"], meta["title"]
        after_ms = last_activity_by_id.get(nid)
        if after_ms is None:
            after_ms = meta["time_updated"]
        needles = [(nid, "session-id")]
        if usable_title(ntitle):
            needles.append((ntitle, "exact-title"))
        for needle, kind in needles:
            # Iterate the cursor instead of fetchall() so we do not retain all full
            # matching transcript bodies at once. Exact matching may still materialize
            # one unusually large part, whose memory and scan time remain proportional
            # to that part's full text.
            rows = con.execute(
                f"""
                SELECT DISTINCT p.session_id AS src,
                       json_extract(p.data,'$.text') AS reftext
                FROM part p JOIN message m ON m.id = p.message_id
                WHERE p.session_id IN ({ph}) AND json_valid(p.data)
                  AND json_extract(p.data,'$.type') = 'text'
                  AND p.session_id <> ?
                  AND instr(json_extract(p.data,'$.text'), ?) > 0
                  -- Transcript timestamps have millisecond precision. A same-ms tie
                  -- cannot prove that the reference came after the target finished.
                  AND p.time_created > ?
                """,
                ids + [nid, needle, after_ms],
            )
            for r in rows:
                reftext = r["reftext"] or ""
                if kind == "session-id":
                    # Session IDs are opaque tokens. Do not treat a longer ID or
                    # identifier with this ID as a prefix as a continuation edge.
                    match = re.search(
                        rf"(?<![A-Za-z0-9_-]){re.escape(needle)}(?![A-Za-z0-9_-])",
                        reftext,
                    )
                    if not match:
                        continue
                else:
                    # A title is a phrase, not an arbitrary substring of a longer
                    # word (for example, My task must not match My tasking).
                    match = re.search(rf"(?<!\w){re.escape(needle)}(?!\w)", reftext)
                    if not match:
                        continue
                start = max(0, match.start() - 80)
                snippet = reftext[start:match.end() + 140]
                edges[nid].append({
                    "by": r["src"],
                    "kind": kind,
                    "needle": needle,
                    "snippet": snippet.replace("\n", " ")[:220],
                })
    for sid in edges:
        seen, uniq = set(), []
        for e in edges[sid]:
            k = e["by"]
            if k not in seen:
                seen.add(k)
                uniq.append(e)
        edges[sid] = uniq
    return edges


def dead_signals(parts, revert, updated_ms, now_ms, grace_ms):
    """Strong signals mean the transcript itself stops mid-action. Weak signals
    are phrasing that only corroborates. Return (strong, weak, facts).

    A chat that is STILL RUNNING also ends on a running tool part, so a session
    updated inside the grace window is reported as active and never as dead.
    Without this the scan always flags the session doing the scan."""
    strong, weak, facts = [], [], {}
    live = (now_ms - updated_ms) <= grace_ms
    facts["live"] = live
    if not parts:
        return ([] if live else ["no-parts-at-all"]), ([] if live else ["just-started"]), facts

    last = parts[-1]
    facts["last_part"] = {"type": last["ptype"], "role": last["role"], "status": last["tstatus"]}

    if live:
        pass  # an in-flight chat is not a loose end
    elif last["ptype"] == "tool" and last["tstatus"] in ("running", "pending"):
        strong.append(f"last-part-tool-{last['tstatus']}")
    elif last["ptype"] == "step-start":
        strong.append("last-part-step-start-never-finished")
    elif last["role"] == "user" and last["ptype"] == "text" and last["text"]:
        strong.append("last-part-user-unanswered")

    asst_text = [p for p in parts if p["role"] == "assistant" and p["ptype"] == "text" and p["text"]]
    facts["assistant_text_parts"] = len(asst_text)
    facts["parts"] = len(parts)
    if not live and not asst_text:
        strong.append("no-assistant-text")

    tool_errors = [p for p in parts if p["ptype"] == "tool" and p["tstatus"] == "error"]
    facts["tool_errors"] = len(tool_errors)
    tail_tools = [p for p in parts[-6:] if p["ptype"] == "tool"]
    if not live and tool_errors and tail_tools and tail_tools[-1]["tstatus"] == "error":
        strong.append("dies-on-tool-error")
    facts["last_tool_error"] = (tool_errors[-1]["terr"] or "")[:200] if tool_errors else None

    last_compaction = max(
        (i for i, p in enumerate(parts) if p["ptype"] == "compaction"),
        default=None,
    )
    last_assistant_text = max(
        (
            i for i, p in enumerate(parts)
            if p["role"] == "assistant" and p["ptype"] == "text" and p["text"]
        ),
        default=None,
    )
    if not live and last_compaction is not None and (
        last_assistant_text is None or last_assistant_text < last_compaction
    ):
        strong.append("compacted-then-stopped")

    if revert:
        weak.append("session-revert-recorded")

    if asst_text:
        final = asst_text[-1]["text"]
        facts["final_text_chars"] = len(final)
        if len(final) < 400 and final[-1:] not in TERMINAL:
            weak.append("final-text-short-unterminated")
        low = final.lower()
        hits = sorted({m for m in MARKERS if m in low})
        if hits:
            weak.append("markers:" + ",".join(hits[:4]))

    return strong, weak, facts


def slice_tail(parts, n_messages=3, cap=9000):
    asst = [p for p in parts if p["role"] == "assistant" and p["ptype"] == "text" and p["text"]]
    tail = "\n\n---\n\n".join(p["text"] for p in asst[-n_messages:])
    if len(tail) > cap:
        tail = "...[HEAD TRUNCATED]...\n" + tail[-cap:]
    return tail


def last_user(parts):
    u = [p for p in parts if p["role"] == "user" and p["ptype"] == "text" and p["text"]]
    return u[-1]["text"][:700] if u else ""


def split_batches(sessions, n):
    if n <= 0:
        raise ValueError("batch count must be positive")
    if not sessions:
        return []
    n = min(n, len(sessions))
    buckets = [[] for _ in range(n)]
    sizes = [0] * n
    for s in sorted(sessions, key=lambda x: -len(x["tail"])):
        i = sizes.index(min(sizes))
        buckets[i].append(s)
        sizes[i] += len(s["tail"]) + 1200
    return buckets


def window_hours(lo, hi):
    return (hi - lo) / 3_600_000


def parse_hours(value):
    try:
        return decimal.Decimal(value)
    except (decimal.InvalidOperation, TypeError, ValueError) as error:
        raise argparse.ArgumentTypeError("--hours must be a finite non-negative number") from error


EARLIEST_SUPPORTED_EPOCH_MS = -62_135_596_800_000  # 0001-01-01T00:00:00Z


def window_bounds(now_ms, hours, start):
    try:
        hour_count = decimal.Decimal(str(hours))
    except (decimal.InvalidOperation, TypeError, ValueError):
        raise ValueError("--hours must be a finite non-negative number")
    if not hour_count.is_finite() or hour_count < 0:
        raise ValueError("--hours must be a finite non-negative number")
    hi = now_ms
    lo = epoch_ms(start) if start else None
    if lo is None:
        max_duration_ms = hi - EARLIEST_SUPPORTED_EPOCH_MS
        if hour_count.adjusted() > 7:
            raise ValueError("--hours exceeds the supported date range")
        if hour_count.adjusted() < -100:
            duration_ms = 0
        else:
            numerator, denominator = hour_count.as_integer_ratio()
            duration_numerator = numerator * 3_600_000
            if duration_numerator > max_duration_ms * denominator:
                raise ValueError("--hours exceeds the supported date range")
            duration_ms = duration_numerator // denominator
        lo = hi - duration_ms
    elif lo < EARLIEST_SUPPORTED_EPOCH_MS:
        raise ValueError("--start is before the supported date range")
    if lo < EARLIEST_SUPPORTED_EPOCH_MS:
        raise ValueError("--hours exceeds the supported date range")
    if lo > hi:
        raise ValueError("--start must not be after now")
    return lo, hi


MARKDOWN_SKELETON = """# Chat loose ends — {start} to {end}

Window {hours}h back from {now}. Top-level chats under `{root}`.
main at `{head}` when this scan ran. Generated by
`.skills/chat-loose-end-scan/scan.py`; Pass C judgement is not machine-made.

Read the rest of this file as prose with one loose end per `##` block. A block is
a thread that started, named something concrete, and has no closing move — either
because the chat died, or because a reviewer reported a finding nobody answered.

Each block carries: the chat it came from and whether that chat died, the verbatim
claim, whether a LATER chat picked the thread up by naming this chat (that is the
continuation case, and it usually means the issue got handled), and what current
main actually shows. The last line is the verdict: OPEN, CLOSED-BY-MAIN,
CLOSED-BY-LATER-CHAT, or UNVERIFIED. UNVERIFIED means nobody read the code; do not
let it read like OPEN without saying so.

Order the blocks worst-first: silent data loss and wrong pixels before a missing
test before a doc line.
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default=os.path.expanduser("~/.local/share/kilo/kilo.db"))
    ap.add_argument("--root", default=os.getcwd())
    ap.add_argument("--hours", type=parse_hours, default=decimal.Decimal("4"))
    ap.add_argument("--now-grace", type=int, default=180,
                    help="seconds; a chat updated this recently is live, not dead")
    ap.add_argument("--start", help="ISO-8601 UTC, overrides --hours")
    ap.add_argument("--out")
    ap.add_argument("--batches", type=int, default=0)
    ap.add_argument("--batch-dir")
    ap.add_argument("--emit-markdown", metavar="PATH", help="'-' for stdout")
    args = ap.parse_args()
    if args.batches < 0:
        ap.error("--batches must be non-negative")

    now = dt.datetime.now(dt.timezone.utc)
    now_ms = epoch_ms(now.isoformat())
    try:
        lo, hi = window_bounds(now_ms, args.hours, args.start)
    except ValueError as error:
        ap.error(str(error))

    con = connect(args.db)
    rows = window_sessions(con, args.root, lo, hi)
    ids = [r["id"] for r in rows]
    parts = parts_for(con, ids)
    by = {}
    for p in parts:
        by.setdefault(p["session_id"], []).append(p)
    index = {r["id"]: dict(r) for r in rows}
    edges = forward_refs(con, ids, index, last_part_times(con, ids))

    sessions = []
    for r in rows:
        ps = by.get(r["id"], [])
        strong, weak, facts = dead_signals(
            ps, r["revert"], r["time_updated"], now_ms, args.now_grace * 1000
        )
        sessions.append({
            "id": r["id"],
            "title": r["title"],
            "directory": r["directory"],
            "created": r["time_created"],
            "updated": r["updated"],
            "updated_iso": r["updated"],
            "revert": r["revert"],
            "facts": facts,
            "dead_signals_strong": strong,
            "dead_signals_weak": weak,
            "referenced_by": edges.get(r["id"], []),
            "last_user": last_user(ps),
            "tail": slice_tail(ps),
        })

    bundle = {
        "schema_version": 2,
        "window": {
            "start_iso": iso_utc_from_epoch_ms(lo),
            "end_iso": iso_utc_from_epoch_ms(hi),
            "hours": window_hours(lo, hi),
        },
        "root": args.root,
        "head": git_head(args.root),
        "db": args.db,
        "sessions": sessions,
    }

    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, "w") as fh:
            json.dump(bundle, fh, indent=1)
        print(f"wrote {args.out}", file=sys.stderr)

    if args.batches and args.batch_dir:
        os.makedirs(args.batch_dir, exist_ok=True)
        for i, chunk in enumerate(split_batches(sessions, args.batches)):
            path = os.path.join(args.batch_dir, f"b{i:02d}.json")
            with open(path, "w") as fh:
                json.dump(chunk, fh, indent=1)
            print(f"wrote {path} ({len(chunk)} sessions, "
                  f"{sum(len(c['tail']) for c in chunk)} chars)", file=sys.stderr)

    if args.emit_markdown:
        w = bundle["window"]
        doc = MARKDOWN_SKELETON.format(
            start=w["start_iso"], end=w["end_iso"], hours=w["hours"],
            now=w["end_iso"], root=args.root, head=bundle["head"] or "unknown",
        )
        ranked = sorted(
            sessions,
            key=lambda s: (-len(s["dead_signals_strong"]),
                           -len(s["referenced_by"]),
                           -(s["facts"].get("tool_errors") or 0),
                           s["updated"]),
        )
        doc += "\n## Candidates, unjudged\n\n"
        for s in ranked:
            tag = "DEAD" if s["dead_signals_strong"] else "live"
            doc += (f"- `{s['id']}` [{tag}] {s['title']!r} — "
                    f"{s['facts'].get('tool_errors', 0)} tool errors, "
                    f"{len(s['referenced_by'])} forward ref(s), "
                    f"updated {s['updated_iso']}\n")
        if args.emit_markdown == "-":
            print(doc)
        else:
            os.makedirs(os.path.dirname(args.emit_markdown) or ".", exist_ok=True)
            with open(args.emit_markdown, "w") as fh:
                fh.write(doc)
            print(f"wrote {args.emit_markdown}", file=sys.stderr)

    strong_n = sum(1 for s in sessions if s["dead_signals_strong"])
    print(f"window {bundle['window']['start_iso']} -> {bundle['window']['end_iso']}: "
          f"{len(sessions)} top-level chats, {strong_n} with a strong dead-chat signal, "
          f"{sum(len(s['referenced_by']) for s in sessions)} forward-reference edges",
          file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
