import decimal
import io
import json
import sqlite3
import sys
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

from scan import (
    dead_signals,
    epoch_ms,
    forward_refs,
    iso_utc_from_epoch_ms,
    last_part_times,
    last_user,
    main,
    parts_for,
    slice_tail,
    split_batches,
    window_bounds,
    window_hours,
    window_sessions,
)


class WindowSessionsTests(unittest.TestCase):
    def setUp(self):
        self.con = sqlite3.connect(":memory:")
        self.con.row_factory = sqlite3.Row
        self.con.executescript(
            """
            CREATE TABLE session (
                id TEXT PRIMARY KEY,
                title TEXT,
                directory TEXT,
                parent_id TEXT,
                revert TEXT,
                time_created INTEGER,
                time_updated INTEGER
            );
            """
        )

    def tearDown(self):
        self.con.close()

    def add_session(self, session_id, title, directory, created, updated, parent_id=None):
        self.con.execute(
            """
            INSERT INTO session
                (id, title, directory, parent_id, revert, time_created, time_updated)
            VALUES (?, ?, ?, ?, NULL, ?, ?)
            """,
            (session_id, title, directory, parent_id, created, updated),
        )

    def test_time_and_top_level_filters_include_empty_parent_roots(self):
        self.add_session("null-root", "Root", "/repo", 10, 150)
        self.add_session("empty-root", "Empty", "/repo/work", 10, 199, "")
        self.add_session("too-old", "Old", "/repo", 10, 99)
        self.add_session("upper-bound", "New", "/repo", 10, 200)
        self.add_session("child", "Child", "/repo/child", 10, 160, "null-root")
        self.add_session("sibling", "Sibling", "/repo-old", 10, 160)

        rows = window_sessions(self.con, "/repo", 100, 200)

        self.assertEqual({row["id"] for row in rows}, {"null-root", "empty-root"})


class ForwardReferenceTests(unittest.TestCase):
    def setUp(self):
        self.con = sqlite3.connect(":memory:")
        self.con.row_factory = sqlite3.Row
        self.con.executescript(
            """
            CREATE TABLE session (
                id TEXT PRIMARY KEY,
                title TEXT,
                directory TEXT,
                parent_id TEXT,
                revert TEXT,
                time_created INTEGER,
                time_updated INTEGER
            );
            CREATE TABLE message (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                data TEXT NOT NULL
            );
            CREATE TABLE part (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                data TEXT NOT NULL
            );
            """
        )

    def tearDown(self):
        self.con.close()

    def add_session(self, session_id, title, created, updated, parent_id=None):
        self.con.execute(
            """
            INSERT INTO session
                (id, title, directory, parent_id, revert, time_created, time_updated)
            VALUES (?, ?, '/repo', ?, NULL, ?, ?)
            """,
            (session_id, title, parent_id, created, updated),
        )

    def add_text(self, session_id, part_id, text, created):
        message_id = f"message-{part_id}"
        self.con.execute(
            "INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)",
            (message_id, session_id, json.dumps({"role": "assistant"})),
        )
        self.con.execute(
            "INSERT INTO part (id, session_id, message_id, time_created, data) VALUES (?, ?, ?, ?, ?)",
            (part_id, session_id, message_id, created, json.dumps({"type": "text", "text": text})),
        )

    def add_other_part(self, session_id, part_id, ptype, created):
        message_id = f"message-{part_id}"
        self.con.execute(
            "INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)",
            (message_id, session_id, json.dumps({"role": "assistant"})),
        )
        self.con.execute(
            "INSERT INTO part (id, session_id, message_id, time_created, data) VALUES (?, ?, ?, ?, ?)",
            (part_id, session_id, message_id, created, json.dumps({"type": ptype})),
        )

    def test_references_are_later_literal_top_level_and_unique_by_chat(self):
        target_title = "A_% 'title"
        self.add_session("target_id", target_title, 100, 250)
        self.add_session("by-id", "By ID", 151, 160)
        self.add_session("by-title", "By title", 152, 161)
        self.add_session("both", "Both", 153, 162)
        self.add_session("lookalike", "Lookalike", 154, 163)
        self.add_session("prefix-lookalike", "Prefix lookalike", 155, 164)
        self.add_session("title-prefix", "Title prefix", 156, 165)
        self.add_session("late-match", "Late match", 157, 166)
        self.add_session("preexisting", "Preexisting", 140, 170)
        self.add_session("child", "Child", 155, 164, "target_id")
        for index in range(10):
            self.add_session(f"extra-{index}", f"Extra {index}", 160 + index, 180 + index)

        self.add_text("target_id", "self", "target_id", 140)
        self.add_other_part("target_id", "last-image", "image", 151)
        self.add_text("by-id", "id", "Continues target_id.", 152)
        self.add_text("by-title", "title", f"Continues {target_title}.", 153)
        self.add_text("both", "both-id", "Continues target_id.", 154)
        self.add_text("both", "both-title", f"Continues {target_title}.", 155)
        self.add_text("lookalike", "near-title", "Mentions Axxz 'title only.", 156)
        self.add_text("prefix-lookalike", "near-id", "Continues target_id_suffix, not the target session.", 157)
        self.add_text("title-prefix", "near-title-prefix", "Continues A_% 'titleholder, not that exact title.", 158)
        self.add_text("late-match", "late-id", ("context " * 100) + "Continues target_id.", 159)
        self.add_text("preexisting", "before-update", "Mentions target_id before the candidate ended.", 149)
        self.add_text("child", "child-ref", "Mentions target_id in a child chat.", 165)
        self.add_text("by-id", "before-last-part", "Mentions target_id before its last transcript part.", 150)
        for index in range(10):
            self.add_text(f"extra-{index}", f"extra-part-{index}", "Continues target_id.", 161 + index)

        rows = window_sessions(self.con, "/repo", 100, 300)
        ids = [row["id"] for row in rows]
        index = {row["id"]: dict(row) for row in rows}
        refs = forward_refs(self.con, ids, index, last_part_times(self.con, ids))["target_id"]

        expected = {"by-id", "by-title", "both", "late-match", *(f"extra-{i}" for i in range(10))}
        self.assertEqual({ref["by"] for ref in refs}, expected)
        self.assertEqual(len(refs), len(expected))
        self.assertEqual(next(ref["kind"] for ref in refs if ref["by"] == "both"), "session-id")
        late_ref = next(ref for ref in refs if ref["by"] == "late-match")
        self.assertIn("Continues target_id.", late_ref["snippet"])
        self.assertLessEqual(len(late_ref["snippet"]), 220)

    def test_reference_cutoff_falls_back_to_session_update_without_parts(self):
        self.add_session("target_id", "Target title", 100, 250)
        self.add_session("before-update", "Before", 140, 180)
        self.add_session("after-update", "After", 151, 190)
        self.add_session("same-millisecond", "Same millisecond", 250, 260)
        self.add_text("before-update", "early-ref", "Continues target_id.", 249)
        self.add_text("after-update", "late-ref", "Continues target_id.", 251)
        self.add_text("same-millisecond", "tied-ref", "Continues target_id.", 250)

        rows = window_sessions(self.con, "/repo", 100, 300)
        ids = [row["id"] for row in rows]
        index = {row["id"]: dict(row) for row in rows}
        last_times = last_part_times(self.con, ids)

        self.assertNotIn("target_id", last_times)
        refs = forward_refs(self.con, ids, index, last_times)["target_id"]
        self.assertEqual({ref["by"] for ref in refs}, {"after-update"})

    def test_short_titles_are_not_used_as_ambiguous_reference_needles(self):
        self.add_session("target_id", "Bug fix", 100, 250)
        self.add_session("later-chat", "Later", 251, 300)
        self.add_text("later-chat", "short-title", "We continued the bug fix.", 260)

        rows = window_sessions(self.con, "/repo", 100, 400)
        ids = [row["id"] for row in rows]
        index = {row["id"]: dict(row) for row in rows}
        refs = forward_refs(self.con, ids, index, last_part_times(self.con, ids))["target_id"]

        self.assertEqual(refs, [])

    def test_exact_generated_session_titles_are_not_reference_needles(self):
        titles = [
            "New session - 2026-12-03T12:06:30.601Z",
            "New session - 2026-12-03T12:06:30+01:00",
        ]
        for index, title in enumerate(titles):
            target_id = f"target-{index}"
            later_id = f"later-{index}"
            self.add_session(target_id, title, 100 + index, 250 + index)
            self.add_session(later_id, f"Later {index}", 260 + index, 300 + index)
            self.add_text(later_id, f"generated-title-{index}", f"Continues {title}.", 270 + index)

        rows = window_sessions(self.con, "/repo", 100, 400)
        ids = [row["id"] for row in rows]
        index = {row["id"]: dict(row) for row in rows}
        last_times = last_part_times(self.con, ids)
        refs = forward_refs(self.con, ids, index, last_times)

        self.assertEqual(refs["target-0"], [])
        self.assertEqual(refs["target-1"], [])

    def test_non_generated_or_invalid_timestamp_titles_remain_reference_needles(self):
        titles = [
            "New session - 2026-12-03T12:06:30.601Z follow-up",
            "New session - 2026-99-99T12:06:30Z",
            "new session - 2026-12-03T12:06:30Z",
        ]
        for index, title in enumerate(titles):
            target_id = f"target-{index}"
            later_id = f"later-{index}"
            self.add_session(target_id, title, 100 + index, 250 + index)
            self.add_session(later_id, f"Later {index}", 260 + index, 300 + index)
            self.add_text(later_id, f"custom-title-{index}", f"Continues {title}.", 270 + index)

        rows = window_sessions(self.con, "/repo", 100, 400)
        ids = [row["id"] for row in rows]
        index = {row["id"]: dict(row) for row in rows}
        last_times = last_part_times(self.con, ids)
        refs = forward_refs(self.con, ids, index, last_times)

        self.assertEqual({edge["by"] for edge in refs["target-0"]}, {"later-0"})
        self.assertEqual({edge["by"] for edge in refs["target-1"]}, {"later-1"})

    def test_hyphenated_session_id_does_not_match_a_longer_hyphenated_token(self):
        self.add_session("abc-def", "Target", 100, 250)
        self.add_session("exact", "Exact reference", 140, 180)
        self.add_session("longer", "Longer token", 150, 190)
        self.add_text("exact", "exact-ref", "Continues abc-def.", 251)
        self.add_text("longer", "longer-ref", "Continues abc-def-ghi.", 252)

        rows = window_sessions(self.con, "/repo", 100, 300)
        ids = [row["id"] for row in rows]
        index = {row["id"]: dict(row) for row in rows}
        refs = forward_refs(self.con, ids, index, last_part_times(self.con, ids))["abc-def"]
        self.assertEqual({ref["by"] for ref in refs}, {"exact"})

    def test_last_part_times_uses_the_latest_part_and_omits_sessions_without_parts(self):
        self.add_session("with-parts", "Has parts", 100, 250)
        self.add_session("without-parts", "No parts", 110, 260)
        self.add_other_part("with-parts", "early", "text", 120)
        self.add_other_part("with-parts", "late", "step-finish", 220)

        self.assertEqual(last_part_times(self.con, ["with-parts", "without-parts"]), {"with-parts": 220})


class DeadSignalsTests(unittest.TestCase):
    def test_recent_incomplete_text_is_within_the_running_grace_window(self):
        now_ms = 1_000_000
        parts = [{
            "ptype": "text",
            "role": "assistant",
            "text": "Still working",
            "tstatus": None,
            "terr": None,
        }]

        strong, _weak, facts = dead_signals(parts, None, now_ms - 60_000, now_ms, 180_000)

        self.assertTrue(facts["live"])
        self.assertEqual(strong, [])

    def test_live_chats_do_not_receive_other_strong_dead_signals(self):
        now_ms = 1_000_000
        live_user_request = [{
            "ptype": "text",
            "role": "user",
            "text": "Please check this.",
            "tstatus": None,
            "terr": None,
        }]
        live_tool_error = [
            {"ptype": "text", "role": "assistant", "text": "Working", "tstatus": None, "terr": None},
            {"ptype": "tool", "role": "assistant", "text": "", "tstatus": "error", "terr": "transient"},
        ]
        live_compaction = [{"ptype": "compaction", "role": "assistant", "text": "", "tstatus": None, "terr": None}]

        for parts in (live_user_request, live_tool_error, live_compaction):
            strong, _weak, facts = dead_signals(parts, None, now_ms - 60_000, now_ms, 180_000)
            self.assertTrue(facts["live"])
            self.assertEqual(strong, [])

    def test_compaction_signal_clears_after_assistant_reply_but_keeps_an_unanswered_user_request(self):
        now_ms = 1_000_000
        compacted_then_replied = [
            {"ptype": "compaction", "role": "assistant", "text": "", "tstatus": None, "terr": None},
            {"ptype": "text", "role": "assistant", "text": "Finished the requested review.", "tstatus": None, "terr": None},
        ]
        compacted_and_stopped = [compacted_then_replied[0]]
        compacted_then_user = [
            compacted_then_replied[0],
            {"ptype": "text", "role": "user", "text": "Please finish the audit.", "tstatus": None, "terr": None},
        ]
        replied_then_user = [
            *compacted_then_replied,
            {"ptype": "text", "role": "user", "text": "Please check the follow-up too.", "tstatus": None, "terr": None},
        ]
        compacted_twice_then_stopped = [
            *compacted_then_replied,
            {"ptype": "compaction", "role": "assistant", "text": "", "tstatus": None, "terr": None},
        ]

        replied_signals, _replied_weak, _replied_facts = dead_signals(
            compacted_then_replied, None, 0, now_ms, 100
        )
        stopped_signals, _stopped_weak, _stopped_facts = dead_signals(
            compacted_and_stopped, None, 0, now_ms, 100
        )
        user_signals, _user_weak, _user_facts = dead_signals(compacted_then_user, None, 0, now_ms, 100)
        replied_user_signals, _replied_user_weak, _replied_user_facts = dead_signals(
            replied_then_user, None, 0, now_ms, 100
        )
        compacted_twice_signals, _twice_weak, _twice_facts = dead_signals(
            compacted_twice_then_stopped, None, 0, now_ms, 100
        )

        self.assertNotIn("compacted-then-stopped", replied_signals)
        self.assertIn("compacted-then-stopped", stopped_signals)
        self.assertIn("compacted-then-stopped", user_signals)
        self.assertNotIn("compacted-then-stopped", replied_user_signals)
        self.assertIn("last-part-user-unanswered", replied_user_signals)
        self.assertIn("compacted-then-stopped", compacted_twice_signals)
        self.assertEqual(last_user(compacted_then_user), "Please finish the audit.")


class PartsForTests(unittest.TestCase):
    def test_includes_unfinished_step_start_parts(self):
        con = sqlite3.connect(":memory:")
        con.row_factory = sqlite3.Row
        con.executescript(
            """
            CREATE TABLE message (id TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE part (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                data TEXT NOT NULL
            );
            """
        )
        con.execute("INSERT INTO message VALUES (?, ?)", ("m1", json.dumps({"role": "assistant"})))
        con.execute(
            "INSERT INTO part VALUES (?, ?, ?, ?, ?)",
            ("p1", "s1", "m1", 10, json.dumps({"type": "step-start"})),
        )

        parts = parts_for(con, ["s1"])
        strong, _weak, _facts = dead_signals(parts, False, 0, 1000, 100)

        self.assertEqual([part["ptype"] for part in parts], ["step-start"])
        self.assertIn("last-part-step-start-never-finished", strong)


class BundleHelpersTests(unittest.TestCase):
    def test_window_hours_uses_the_effective_start_and_end(self):
        self.assertEqual(window_hours(0, 7_200_000), 2)

    def test_utc_epoch_conversion_supports_the_full_python_date_range(self):
        earliest = "0001-01-01T00:00:00Z"
        self.assertEqual(epoch_ms(earliest), -62_135_596_800_000)
        self.assertEqual(iso_utc_from_epoch_ms(epoch_ms(earliest)), earliest)
        self.assertEqual(epoch_ms("1970-01-01T00:00:00.1Z"), 100)
        self.assertEqual(epoch_ms("1970-01-01T00:00:00.12Z"), 120)
        self.assertEqual(epoch_ms("1970-01-01T00:00:00.1234Z"), 123)
        self.assertEqual(epoch_ms("1970-01-01T00:00:00.12345Z"), 123)
        self.assertEqual(epoch_ms("1970-01-01T00:00:00.123456789Z"), 123)
        self.assertEqual(epoch_ms("1969-12-31T23:59:59.999Z"), -1)
        self.assertEqual(epoch_ms("1969-12-31T23:59:59.999999Z"), 0)
        self.assertEqual(iso_utc_from_epoch_ms(-1), "1969-12-31T23:59:59Z")

    def test_fractional_hour_conversion_does_not_lose_milliseconds_to_float_rounding(self):
        self.assertEqual(window_bounds(1_000_000, decimal.Decimal("2.3"), None), (-7_280_000, 1_000_000))
        self.assertEqual(window_bounds(1_000_000, 1 / 3, None), (-199_999, 1_000_000))

    def test_window_bounds_rejects_future_start_and_negative_hours(self):
        with self.assertRaisesRegex(ValueError, "--start must not be after now"):
            window_bounds(1_000, 4, "1970-01-01T00:00:02Z")
        with self.assertRaisesRegex(ValueError, "--hours must be a finite non-negative number"):
            window_bounds(1_000, -1, None)
        with self.assertRaisesRegex(ValueError, "--hours must be a finite non-negative number"):
            window_bounds(1_000, float("inf"), None)
        with self.assertRaisesRegex(ValueError, "--hours exceeds the supported date range"):
            window_bounds(1_000, 1e300, None)
        with self.assertRaisesRegex(ValueError, "--hours exceeds the supported date range"):
            window_bounds(1_000, 1e308, None)
        with self.assertRaisesRegex(ValueError, "--start must specify UTC"):
            window_bounds(1_000, 0, "0001-01-01T00:00:00+14:00")

    def test_explicit_start_overrides_duration_and_malformed_start_is_rejected(self):
        self.assertEqual(window_bounds(1_000_000, 48, "1970-01-01T00:00:00Z"), (0, 1_000_000))
        with self.assertRaises(ValueError):
            window_bounds(1_000, 4, "not-an-iso-timestamp")

    def test_cli_reports_invalid_start_and_duration_without_tracebacks(self):
        cases = [
            (["--start", "not-an-iso-timestamp"], "error:"),
            (["--start", "2024-01-01T00:00:00"], "--start must specify UTC"),
            (["--start", "2024-01-01T00:00:00+05:30"], "--start must specify UTC"),
            (["--hours", "not-a-number"], "--hours must be a finite non-negative number"),
            (["--hours", "1e300"], "--hours exceeds the supported date range"),
        ]
        for args, expected in cases:
            stderr = io.StringIO()
            with patch.object(sys, "argv", ["scan.py", *args]), redirect_stderr(stderr):
                with self.assertRaises(SystemExit) as result:
                    main()
            self.assertEqual(result.exception.code, 2)
            self.assertIn(expected, stderr.getvalue())
            self.assertNotIn("Traceback", stderr.getvalue())

    def test_slice_tail_keeps_last_assistant_parts_and_marks_truncation(self):
        parts = [
            {"role": "assistant", "ptype": "text", "text": "older reply"},
            {"role": "user", "ptype": "text", "text": "question"},
            {"role": "assistant", "ptype": "text", "text": "a long final reply"},
        ]

        tail = slice_tail(parts, n_messages=1, cap=5)

        self.assertTrue(tail.startswith("...[HEAD TRUNCATED]...\n"))
        self.assertTrue(tail.endswith("reply"))
        self.assertNotIn("older reply", tail)

    def test_last_user_returns_latest_user_text_and_empty_fallback(self):
        parts = [
            {"role": "user", "ptype": "text", "text": "first"},
            {"role": "assistant", "ptype": "text", "text": "reply"},
            {"role": "user", "ptype": "text", "text": "latest"},
        ]

        self.assertEqual(last_user(parts), "latest")
        self.assertEqual(last_user([]), "")

    def test_split_batches_preserves_every_session(self):
        sessions = [
            {"id": "a", "tail": "short"},
            {"id": "b", "tail": "a much longer transcript"},
            {"id": "c", "tail": "medium"},
        ]

        batches = split_batches(sessions, 2)

        self.assertEqual(len(batches), 2)
        self.assertEqual({s["id"] for batch in batches for s in batch}, {"a", "b", "c"})

    def test_split_batches_omits_empty_buckets_and_accepts_empty_input(self):
        self.assertEqual(split_batches([], 2), [])
        self.assertEqual(split_batches([{"id": "a", "tail": ""}], 3), [[{"id": "a", "tail": ""}]])
        with self.assertRaisesRegex(ValueError, "batch count must be positive"):
            split_batches([], 0)


if __name__ == "__main__":
    unittest.main()
