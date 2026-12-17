"""Tests for attention.py's pure logic: keys, labels, the join, the hook.

Run: python3 test_attention.py   (no cmux, OmniWM or sketchybar needed)
"""

import json
import os
import tempfile
import unittest

os.environ["TRIAGE_STATE_DIR"] = tempfile.mkdtemp(prefix="attention-test-")
os.environ["CMUX_ATTENTION_DIR"] = tempfile.mkdtemp(prefix="attention-test-")

import attention as a  # noqa: E402


def ow_win(oid, wid, title, n, app="cmux"):
    return {"id": oid, "windowId": wid, "title": title, "app": {"name": app},
            "workspace": {"number": n}}


def ow_workspaces():
    return [{"number": n, "rawName": str(n), "displayName": d} for n, d in
            [(1, "💼"), (2, "2 alloc"), (5, "luke pr review"), (6, "F1 dotfiles"), (7, "F2"), (8, "8")]]


def snap(*windows, rooms=None, terminals=()):
    """windows: (window id, selected workspace id, [(workspace id, name, room id)]).
    terminals: (terminal id, workspace id)."""
    rooms = rooms if rooms is not None else {"default": "Default"}
    workspaces, placements, records = [], [], []
    for wid, sel, tabs in windows:
        for ws, name, room in tabs:
            workspaces.append({"id": ws, "name": name, "extra": {"key": "k-" + ws}})
            placements.append({"room_id": room, "workspace": {"workspace_id": ws}})
        records.append({"window_id": wid, "record": {"open": True, "workspace_key": "k-" + sel,
                                                     "workspace_keys": ["k-" + t[0] for t in tabs]}})
    return {
        "workspaces": workspaces,
        "screens": [{"id": "scr-" + ws, "workspace_id": ws} for _, ws in terminals],
        "panes": [{"id": "pane-" + ws, "screen_id": "scr-" + ws} for _, ws in terminals],
        "tabs": [{"id": "tab-" + t, "pane_id": "pane-" + ws} for t, ws in terminals],
        "terminals": [{"id": t, "tab_id": "tab-" + t} for t, _ in terminals],
        "extra": {"state": {"rooms": [{"id": k, "name": v} for k, v in rooms.items()],
                            "workspace_placements": placements, "window_records": records}},
    }


class Keys(unittest.TestCase):
    def test_digits_then_function_keys(self):
        self.assertEqual([a.key_for(n) for n in range(1, 12)],
                         ["1", "2", "3", "4", "5", "F1", "F2", "F3", "F4", "F5",
                          "6"])

    def test_out_of_range_is_none(self):
        for n in (0, 12, None, "6", 6.0, True):
            self.assertIsNone(a.key_for(n))

    def test_location(self):
        self.assertEqual(a.location(6, "dotfiles"), "Caps+F1 dotfiles")
        self.assertEqual(a.location(3, None), "Caps+3")
        self.assertIsNone(a.location(None, "x"))


class Labels(unittest.TestCase):
    def test_key_prefix_is_dropped(self):
        self.assertEqual(a.project_label(6, "F1 dotfiles", "6"), "dotfiles")
        self.assertEqual(a.project_label(2, "2 alloc", "2"), "alloc")
        self.assertEqual(a.project_label(6, "f1 dotfiles", "6"), "dotfiles")

    def test_label_that_is_only_the_key_has_no_project(self):
        self.assertIsNone(a.project_label(7, "F2", "7"))
        self.assertIsNone(a.project_label(8, "8", "8"))
        self.assertIsNone(a.project_label(8, None, "8"))

    def test_hand_label_is_kept_whole(self):
        self.assertEqual(a.project_label(5, "luke pr review", "5"), "luke pr review")
        self.assertEqual(a.project_label(1, "💼", "1"), "💼")
        # Starts with a word that is not this workspace's key.
        self.assertEqual(a.project_label(6, "F2 thing", "6"), "F2 thing")

    def test_newlines_and_length(self):
        self.assertEqual(a.project_label(6, "F1 a\nb\tc\x1b[31m", "6"), "a b c [31m")
        long = a.project_label(5, "x" * 80, "5")
        self.assertEqual(len(long), a.LABEL_CHARS)
        self.assertTrue(long.endswith("…"))


class Subtitle(unittest.TestCase):
    def test_prepends(self):
        self.assertEqual(a.prefix_subtitle("Waiting", "Caps+F1 dotfiles"), "Caps+F1 dotfiles · Waiting")

    def test_empty_subtitle(self):
        self.assertEqual(a.prefix_subtitle("", "Caps+3"), "Caps+3")
        self.assertEqual(a.prefix_subtitle(None, "Caps+3"), "Caps+3")
        self.assertEqual(a.prefix_subtitle(42, "Caps+3"), "Caps+3")

    def test_idempotent(self):
        once = a.prefix_subtitle("Waiting", "Caps+F1 dotfiles")
        self.assertEqual(a.prefix_subtitle(once, "Caps+2 alloc"), "Caps+2 alloc · Waiting")


class Mapping(unittest.TestCase):
    ROOMS = {"default": "Default", "r1": "Dotfiles", "r2": "Alloc"}

    def test_every_workspace_goes_where_its_window_is(self):
        t = snap(("W1", "t1", [("t1", "dotfiles", "r1"), ("t2", "other tab", "r1")]),
                 ("W2", "t3", [("t3", "alloc", "r2")]), rooms=self.ROOMS)
        ow = [ow_win("ow1", 11, "Dotfiles — dotfiles", 6), ow_win("ow2", 12, "Alloc — alloc", 2)]
        m = a.map_workspaces(t, ow, ow_workspaces(), {})
        self.assertEqual(m["t1"], {"window": "W1", "ow": "ow1", "ws": 6, "key": "F1", "label": "dotfiles"})
        self.assertEqual(m["t2"]["ws"], 6)
        self.assertEqual(m["t3"]["key"], "2")

    def test_title_follows_the_selected_workspace(self):
        t = snap(("W1", "t2", [("t1", "one", "r1"), ("t2", "two", "r1")]), rooms=self.ROOMS)
        self.assertEqual(a.map_workspaces(t, [ow_win("ow1", 11, "Dotfiles — two", 6)], ow_workspaces(), {})["t1"]["ws"], 6)
        self.assertIsNone(a.map_workspaces(t, [ow_win("ow1", 11, "Dotfiles — one", 6)], ow_workspaces(), {})["t1"]["ws"])

    def test_bare_workspace_name_is_tried_too(self):
        t = snap(("W1", "t1", [("t1", "solo", "default")]), rooms={"default": "Default"})
        self.assertEqual(a.map_workspaces(t, [ow_win("ow1", 11, "solo", 8)], ow_workspaces(), {})["t1"]["ws"], 8)

    def test_live_title_wins_over_omniwm_stale_one(self):
        t = snap(("W1", "t1", [("t1", "renamed", "r1")]), rooms=self.ROOMS)
        m = a.map_workspaces(t, [ow_win("ow1", 11, "old name", 6)], ow_workspaces(), {11: "Dotfiles — renamed"})
        self.assertEqual(m["t1"]["ws"], 6)

    def test_ambiguous_title_is_not_guessed(self):
        t = snap(("W1", "t1", [("t1", "same", "r1")]), ("W2", "t2", [("t2", "same", "r1")]), rooms=self.ROOMS)
        ow = [ow_win("ow1", 11, "Dotfiles — same", 6), ow_win("ow2", 12, "Dotfiles — same", 2)]
        m = a.map_workspaces(t, ow, ow_workspaces(), {})
        self.assertIsNone(m["t1"]["ws"])
        self.assertIsNone(m["t2"]["ow"])
        m = a.map_workspaces(t, ow + [ow_win("ow3", 13, "same", 8)], ow_workspaces(), {})
        self.assertIsNone(m["t1"]["ws"], "an ambiguous full title must not fall back to the bare name")

    def test_non_cmux_window_with_same_title_is_ignored(self):
        t = snap(("W1", "t1", [("t1", "dotfiles", "r1")]), rooms=self.ROOMS)
        ow = [ow_win("ow1", 11, "Dotfiles — dotfiles", 6), ow_win("ow9", 19, "Dotfiles — dotfiles", 3, app="Google Chrome")]
        self.assertEqual(a.map_workspaces(t, ow, ow_workspaces(), {})["t1"]["ws"], 6)

    def test_workspace_in_a_closed_window_is_unplaced_not_dropped(self):
        t = snap(("W1", "t1", [("t1", "x", "r1")]), rooms=self.ROOMS)
        t["extra"]["state"]["window_records"][0]["record"]["open"] = False
        self.assertEqual(a.map_workspaces(t, [ow_win("ow1", 11, "Dotfiles — x", 6)], [], {}),
                         {"t1": {"window": None, "ow": None, "ws": None, "key": None, "label": None}})

    def test_garbage_in(self):
        self.assertEqual(a.map_workspaces(None, None, None, None), {})
        bad = {"workspaces": [None, 3, {"id": "x"}], "extra": {"state": {"window_records": [None, {"record": None}, {"window_id": "W"}]}}}
        self.assertEqual(a.map_workspaces(bad, [], [], {}), {"x": {"window": None, "ow": None, "ws": None, "key": None, "label": None}})
        m = a.map_workspaces(snap(("W1", "missing", [("t1", "x", "r1")]), rooms=self.ROOMS), None, None, None)
        self.assertIsNone(m["t1"]["ws"])


class Terminals(unittest.TestCase):
    def test_terminal_to_workspace(self):
        t = snap(("W1", "A", [("A", "a", "default")]), terminals=[("term1", "A"), ("term2", "A")])
        self.assertEqual(a.terminal_workspaces(t), {"term1": "A", "term2": "A"})
        self.assertEqual(a.terminal_workspaces(None), {})
        self.assertEqual(a.terminal_workspaces({"terminals": [None, {"id": "t", "tab_id": "nope"}]}), {})


class Waiting(unittest.TestCase):
    def test_blocked_agents_on_live_workspaces(self):
        agents = [{"workspace_id": "A", "state": "blocked"}, {"workspace_id": "B", "state": "working"},
                  {"workspace_id": "C", "state": "idle", "status": "blocked"},
                  {"workspace_id": "D", "state": "idle"},
                  {"workspace_id": "gone", "state": "blocked"}, None, {"state": "blocked"}]
        self.assertEqual(a.waiting_workspaces(agents, {"A", "B", "C", "D"}), {"A", "C"})

    def test_malformed(self):
        for agents in (None, {}, "x", [3]):
            self.assertEqual(a.waiting_workspaces(agents, {"A"}), set())


class Unread(unittest.TestCase):
    def test_only_unread_on_live_workspaces(self):
        notes = [{"terminal_id": "tA", "unread": True}, {"terminal_id": "tB", "unread": False},
                 {"terminal_id": "tD", "unread": False},
                 {"terminal_id": "tGone", "unread": True}, None, {"unread": True},
                 {"workspace_id": "B", "unread": True}]
        terms = {"tA": "A", "tB": "B", "tD": "D", "tGone": "gone"}
        self.assertEqual(a.unread_workspaces(notes, terms, {"A", "B", "D"}), {"A", "B"})
        self.assertEqual(a.unread_workspaces(None, terms, {"A"}), set())


class Summary(unittest.TestCase):
    def mapping(self):
        return {"A": {"ow": "owA", "ws": 6}, "B": {"ow": "owB", "ws": 2},
                "C": {"ow": None, "ws": None}, "D": {"ow": "owA", "ws": 6}}

    def test_waiting_beats_unread(self):
        s = a.summarize(self.mapping(), need={"A"}, unread={"A", "B"})
        self.assertEqual((s["need"]["count"], s["need"]["keys"]), (1, "F1"))
        self.assertEqual((s["done"]["count"], s["done"]["keys"]), (1, "2"))
        self.assertEqual(s["windows"], {"owA": "need", "owB": "unread"})

    def test_window_with_one_waiting_tab_is_waiting(self):
        s = a.summarize(self.mapping(), need={"A"}, unread={"D"})
        self.assertEqual(s["windows"], {"owA": "need"})

    def test_unplaced_session_shows_question_mark(self):
        s = a.summarize(self.mapping(), need={"B", "C"}, unread=set())
        self.assertEqual(s["need"]["keys"], "2 ?")

    def test_keys_capped(self):
        self.assertEqual(a.format_keys([9, 1, 6, 3, 3]), "1 3 F1+")
        self.assertEqual(a.format_keys([]), "")
        self.assertEqual(a.format_keys([], unplaced=True), "?")

    def test_state_is_json(self):
        json.dumps(a.summarize(self.mapping(), {"A"}, {"B"}))


class Hook(unittest.TestCase):
    def policy(self, ws="A", subtitle="Completed in dotfiles"):
        return json.dumps({"notification": {"workspaceId": ws, "surfaceId": "s", "title": "Claude Code",
                                            "subtitle": subtitle, "body": "b"},
                           "effects": {"desktop": True, "sound": True}, "agent": {"kind": "claude"}})

    def state(self):
        return {"workspaces": {"A": {"ow": "owA", "ws": 6, "label": "dotfiles"},
                               "U": {"ow": None, "ws": None, "label": None}}}

    def test_prefixes_cached_location(self):
        out = json.loads(a.rewrite(self.policy(), self.state(), None, None))
        self.assertEqual(out["notification"]["subtitle"], "Caps+F1 dotfiles · Completed in dotfiles")
        self.assertEqual(out["effects"], {"desktop": True, "sound": True})

    def test_live_omniwm_position_wins(self):
        # The window was moved to 2 since the daemon last looked.
        ow = [{"id": "owA", "workspace": {"number": 2}}]
        out = json.loads(a.rewrite(self.policy(), self.state(), ow, ow_workspaces()))
        self.assertEqual(out["notification"]["subtitle"], "Caps+2 alloc · Completed in dotfiles")

    def test_unknown_or_unplaced_workspace_is_unchanged(self):
        for ws in ("nope", "U", None):
            raw = self.policy(ws=ws)
            self.assertIs(a.rewrite(raw, self.state(), None, None), raw)

    def test_unicode_and_newlines_survive(self):
        raw = self.policy(subtitle='"quoted"\nline two ✳ 日本')
        out = json.loads(a.rewrite(raw, self.state(), None, None))
        self.assertEqual(out["notification"]["subtitle"], 'Caps+F1 dotfiles · "quoted"\nline two ✳ 日本')

    def test_output_is_ascii_even_with_lone_surrogate(self):
        raw = '{"notification": {"workspaceId": "A", "subtitle": "s", "body": "cut \\ud83d here"}}'
        out = a.rewrite(raw, self.state(), None, None)
        out.encode("ascii")  # would raise if a surrogate leaked through unescaped
        self.assertEqual(json.loads(out)["notification"]["body"], "cut \ud83d here")

    def test_hook_process_passes_bad_bytes_through(self):
        import subprocess
        import sys
        for data in (b'{"notification": {"subtitle": "\xff"}}', b"", b"not json"):
            out = subprocess.run([sys.executable, a.__file__, "hook"], input=data,
                                 capture_output=True, timeout=10)
            self.assertEqual((out.returncode, out.stdout), (0, data))

    def test_odd_shapes_are_unchanged(self):
        for raw in ("[]", "{}", '{"notification": 3}', "null"):
            self.assertEqual(a.rewrite(raw, self.state(), None, None), raw)
        with self.assertRaises(ValueError):
            a.rewrite("not json", self.state(), None, None)


class Jump(unittest.TestCase):
    NOTES = [
        {"terminal_id": "tA", "unread": True, "created_at_ms": "1000"},
        {"terminal_id": "tA2", "unread": True, "created_at_ms": "2000"},
        {"terminal_id": "tA", "unread": False, "created_at_ms": "3000"},
        {"terminal_id": "tB", "unread": True, "created_at_ms": "4000"},
    ]
    TERMS = {"tA": "A", "tA2": "A2", "tB": "B"}

    def test_newest_unread(self):
        self.assertEqual(a.pick_notification(self.NOTES, self.TERMS, {"A", "A2"}), "A2")
        self.assertEqual(a.pick_notification(self.NOTES, self.TERMS), "B")
        self.assertIsNone(a.pick_notification(self.NOTES, self.TERMS, {"C"}))
        self.assertIsNone(a.pick_notification(None, self.TERMS))

    def test_waiting_without_unread_goes_to_its_window(self):
        state = {"workspaces": {"A": {"window": "W1", "ws": 8}, "B": {"window": "W2", "ws": 3},
                                "C": {"window": None, "ws": 1}},
                 "need": {"workspaces": ["A", "B", "C", "gone"]}}
        self.assertEqual(a.pick_waiting(state), ("W2", "B"))
        self.assertIsNone(a.pick_waiting({"need": {"workspaces": []}}))
        self.assertIsNone(a.pick_waiting(None))
        self.assertIsNone(a.pick_waiting({"need": [], "workspaces": []}))

    def test_jump_order(self):
        state = {"workspaces": {"A": {"window": "W1", "ws": 8}, "Z": {"window": "W9", "ws": 2}},
                 "need": {"workspaces": ["A", "Z"]}}
        self.assertEqual(a.jump_target(state, self.NOTES, self.TERMS), "A")
        state["need"]["workspaces"] = ["Z"]
        self.assertEqual(a.jump_target(state, self.NOTES, self.TERMS), "Z")
        self.assertEqual(a.jump_target({}, self.NOTES, self.TERMS), "B")
        self.assertIsNone(a.jump_target(None, [], {}))


class Debounce(unittest.TestCase):
    def test_trailing_edge(self):
        d = a.Debounce(0)
        d.done(0)
        d.event(10.0)
        d.event(10.2)
        self.assertFalse(d.due(10.5))
        self.assertTrue(d.due(10.2 + a.QUIET))

    def test_busy_stream_still_refreshes(self):
        d = a.Debounce(0)
        d.done(0)
        t = 10.0
        while t < 10.0 + a.MAX_WAIT:
            d.event(t)
            t += 0.1
        self.assertTrue(d.due(10.0 + a.MAX_WAIT))

    def test_safety(self):
        d = a.Debounce(0)
        self.assertTrue(d.due(0))
        d.done(0)
        self.assertFalse(d.due(a.SAFETY - 1))
        self.assertTrue(d.due(a.SAFETY))


class Events(unittest.TestCase):
    def test_counts_relevant_and_keeps_partial_line(self):
        ev = lambda name, typ="event": json.dumps({"type": typ, "name": name}).encode()  # noqa: E731
        chunk = b"\n".join([ev("notification.created"), ev("agent.state.changed"), ev("agent.x", "heartbeat"),
                            ev("notification.y", "ack"), ev("window.keyed"), b"{broken", b'{"type": "event", "name": "notif'])
        hits, rest = a.events_in(b"", chunk)
        self.assertEqual(hits, 2)
        hits, rest = a.events_in(rest, b'ication.read"}\n')
        self.assertEqual((hits, rest), (1, b""))

    def test_runaway_line_is_dropped(self):
        _, rest = a.events_in(b"", b"x" * ((1 << 20) + 1))
        self.assertEqual(rest, b"")


if __name__ == "__main__":
    unittest.main()
