"""Offline regression checks. Operate only on temporary data, never send prompts."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import agents, profiles, review, worker


class EngineTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = profiles.initdb(self.root)
        self.addCleanup(self.db.close)
        self.cfg = profiles.current(self.db)[1]

    def call(self, op, **args):
        return worker.request({"op": op, **args}, self.db, lambda *a, **kw: None)

    def test_config(self):
        data = self.cfg.model_dump()
        data["models"]["local"]["threads"] = 6
        self.assertEqual(self.call("settings", rev=1, settings=data)["rev"], 2)
        self.assertEqual(
            self.call("previous")["settings"]["models"]["local"]["threads"], 0
        )
        with self.assertRaises(ValueError):
            self.call("settings", rev=1, settings=data)
        # A reply limit as large as the window leaves no room for the request.
        data["models"]["local"]["output"] = data["models"]["local"]["context"]
        with self.assertRaisesRegex(ValueError, "Leave room"):
            self.call("settings", rev=2, settings=data)
        self.assertEqual(self.call("init")["rev"], 2)

    def test_history(self):
        obj = {
            "current": "t2",
            "threads": [
                {"id": "t1", "title": "Day 1"},
                {"id": "t2", "title": "Test \u2764"},
            ],
        }
        obj.update(tasks=[], projects=[], paused=False)
        order = {**obj, "threads": ["t1", "t2"]}
        self.call("save", order=order, changed=obj)
        count = self.db.total_changes
        self.call("save", order=order, changed=obj)
        self.assertEqual(self.db.total_changes, count)
        order["current"] = "t1"
        obj["current"] = "t1"
        self.call(
            "save", order=order, changed={"threads": [], "tasks": [], "projects": []}
        )
        self.assertEqual(self.db.total_changes, count + 1)
        other = profiles.initdb(self.root)
        self.addCleanup(other.close)
        self.assertEqual(worker.request({"op": "init"}, other, None)["workspace"], obj)

    def test_validation(self):
        data = self.cfg.model_dump()
        data["cli"]["codex"]["enabled"] = True
        with self.assertRaises(ValueError):
            profiles.Settings.model_validate(data)
        with self.assertRaises(ValueError):
            self.call("generate", rev=22)
        with self.assertRaises(ValueError):
            self.call("apply", review="x")
        with self.assertRaises(ValueError):
            self.call("test", review="x")

    def test_portable_defaults(self):
        # Nothing in a fresh install may point at one particular PC.
        text = self.cfg.model_dump_json()
        self.assertNotIn(":\\\\", text)
        self.assertEqual(self.cfg.models["local"].path, "")
        self.assertEqual(profiles.Local(label="Big", threads=64).threads, 64)

    def test_no_implicit_cloud(self):
        events = []

        def send(e, **kwargs):
            events.append(e)

        with patch.object(agents, "run_cli") as cli:
            for key in self.cfg.cli:
                req = dict(
                    provider=key, messages=[{"role": "user", "content": "offline test"}]
                )
                worker.generate(dict(req, consent=key), self.cfg, send)
                cfg = self.cfg.model_copy(deep=True)
                cfg.localOnly = False
                cfg.cli[key].enabled = True
                worker.generate(req, cfg, send)
                worker.generate(
                    dict(req, consent=key, messages=req["messages"] * 2), cfg, send
                )
            cli.assert_not_called()
            self.assertEqual(events, ["phase", "error"] * 9)

    def test_protocols(self):
        self.assertEqual(
            agents.read_event(
                "codex",
                {
                    "type": "item.completed",
                    "item": {"type": "agent_message", "text": "ok"},
                },
                False,
            ),
            "ok",
        )
        self.assertEqual(
            agents.read_event(
                "claude",
                {"type": "stream_event", "event": {"delta": {"text": "ok"}}},
                False,
            ),
            "ok",
        )
        self.assertEqual(
            agents.read_event("claude", {"type": "result", "result": "ok"}, True), ""
        )
        self.assertEqual(
            agents.read_event(
                "antigravity",
                {
                    "params": {
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"text": "ok"},
                        }
                    }
                },
                False,
            ),
            "ok",
        )
        with self.assertRaises(ValueError):
            agents.read_event("codex", {"type": "turn.failed"}, False)
        with patch.object(agents, "binary", return_value="test"):
            self.assertIn("read-only", agents.argv("codex", "X", ""))
            self.assertIn("--restricted", agents.argv("claude", "X", ""))
            self.assertIn("--sandbox", agents.argv("antigravity", "X", ""))

    def init_repo(self):
        root = self.root / "repo with spaces"
        root.mkdir()
        review.git(root, "init", "-q")
        review.git(root, "config", "user.name", "Tester")
        review.git(root, "config", "user.email", "tester@example.invalid")
        review.git(root, "config", "core.autocrlf", "false")
        (root / "example.py").write_bytes(b"value = 0\n")
        (root / "test_example.py").write_bytes(
            b"import unittest, example\nclass TestCase(unittest.TestCase):\n def test_value(self): self.assertEqual(example.value, 2)\n"
        )
        review.git(root, "add", ".")
        review.git(root, "commit", "-qm", "fixture")
        return root

    diff = "--- a/example.py\n+++ b/example.py\n@@ -1 +1 @@\n-value = 0\n+value = 2\n"

    def test_review(self):
        repo = self.init_repo()
        self.assertIn("value = 0", review.get_files(str(repo), ["example.py"]))
        with self.assertRaises(ValueError):
            review.get_files(str(repo), ["../synapse.sqlite"])
        with patch.object(review, "DATA", self.root):
            rec = review.preview(str(repo), self.diff)
            key = rec["id"]
            with self.assertRaises(ValueError):
                review.change(key, "apply")
            self.assertTrue(review.change(key, "test", "python")["tested"])
            branch = review.change(key, "apply")["branch"]
            self.assertEqual(
                review.git(repo, "show", branch + ":example.py"), "value = 2"
            )
            self.assertEqual(review.git(repo, "show", "HEAD:example.py"), "value = 0")
            self.assertEqual(review.git(repo, "status", "--porcelain"), "")
            with self.assertRaises(ValueError):
                review.change(key, "apply")

    def test_failed_and_modified(self):
        repo = self.init_repo()
        with patch.object(review, "DATA", self.root):
            key = review.preview(
                str(repo), self.diff.replace("value = 2", "value = 1")
            )["id"]
            with self.assertRaises(ValueError):
                review.change(key, "test", "python")
            with self.assertRaises(ValueError):
                review.change(key, "apply")
            (self.root / "worktrees" / key / "example.py").write_bytes(b"value = 2\n")
            with self.assertRaises(ValueError):
                review.change(key, "test", "python")


if __name__ == "__main__":
    unittest.main()
