import json
import sqlite3
import unittest

from scan import dead_signals, forward_refs, last_part_times, parts_for, window_sessions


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
        self.add_session("target-id", target_title, 100, 250)
        self.add_session("by-id", "By ID", 151, 160)
        self.add_session("by-title", "By title", 152, 161)
        self.add_session("both", "Both", 153, 162)
        self.add_session("lookalike", "Lookalike", 154, 163)
        self.add_session("preexisting", "Preexisting", 140, 170)
        self.add_session("child", "Child", 155, 164, "target-id")
        for index in range(10):
            self.add_session(f"extra-{index}", f"Extra {index}", 160 + index, 180 + index)

        self.add_text("target-id", "self", "target-id", 140)
        self.add_other_part("target-id", "last-image", "image", 151)
        self.add_text("by-id", "id", "Continues target-id.", 152)
        self.add_text("by-title", "title", f"Continues {target_title}.", 153)
        self.add_text("both", "both-id", "Continues target-id.", 154)
        self.add_text("both", "both-title", f"Continues {target_title}.", 155)
        self.add_text("lookalike", "near-title", "Mentions Axxz 'title only.", 156)
        self.add_text("preexisting", "before-update", "Mentions target-id before the candidate ended.", 149)
        self.add_text("child", "child-ref", "Mentions target-id in a child chat.", 165)
        self.add_text("by-id", "before-last-part", "Mentions target-id before its last transcript part.", 150)
        for index in range(10):
            self.add_text(f"extra-{index}", f"extra-part-{index}", "Continues target-id.", 161 + index)

        rows = window_sessions(self.con, "/repo", 100, 300)
        ids = [row["id"] for row in rows]
        index = {row["id"]: dict(row) for row in rows}
        refs = forward_refs(self.con, ids, index, last_part_times(self.con, ids))["target-id"]

        expected = {"by-id", "by-title", "both", *(f"extra-{i}" for i in range(10))}
        self.assertEqual({ref["by"] for ref in refs}, expected)
        self.assertEqual(len(refs), len(expected))
        self.assertEqual(next(ref["kind"] for ref in refs if ref["by"] == "both"), "session-id")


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


if __name__ == "__main__":
    unittest.main()
