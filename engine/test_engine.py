"""Offline regression checks. Operate only on temporary data, never send prompts."""

from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, call, patch

import agents, lifetime, profiles, records, review, store, worker


class EngineTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = store.initdb(self.root)
        self.addCleanup(self.db.close)
        self.cfg = profiles.current(self.db)[1]

    def call(self, op, **args):
        return worker.request({"op": op, **args}, self.db, lambda *a, **kw: None)

    def test_windows_accepts_sleep_request(self):
        with lifetime.awake() as previous:
            self.assertTrue(previous)

    def test_sleep_request_ends_with_work(self):
        self.enterContext(patch.object(worker, "DATA", self.root))
        with self.db:
            self.db.execute("INSERT INTO items VALUES('threads','t','{}')")
        with (
            patch.object(
                lifetime.kernel,
                "SetThreadExecutionState",
                return_value=lifetime.ES_CONTINUOUS,
            ) as state,
            patch.object(worker.workflow, "graph"),
            patch.object(agents, "check", return_value={}),
            patch.object(review, "preview", side_effect=ValueError("bad patch")),
            patch.object(review, "change") as change,
            patch.object(agents, "prepare"),
            patch.object(worker.runtime, "loaded", return_value="model"),
        ):
            self.call("prepare", rev=1)
            self.call("status")
            state.assert_not_called()
            for op, outcome in [
                ("generate", "done"),
                ("compact", "done"),
                ("probe", "done"),
                ("preview", "error"),
                ("test", "stopped"),
                ("test", "done"),
                ("apply", "done"),
            ]:
                with self.subTest(op=op, outcome=outcome):
                    change.return_value = {"tested": outcome != "stopped"}
                    send = Mock()
                    req = {
                        "op": op,
                        "rev": 1,
                        "confirmed": op,
                        "thread": "t",
                        "review": "a" * 32,
                        "path": ".",
                        "patch": "",
                        "provider": "local",
                        "messages": [{"role": "user", "content": "hello"}],
                    }
                    worker.request(req, self.db, send)
                    worker.running.join(5)
                    self.assertEqual(send.call_args.args[0], outcome)
                    self.assertEqual(
                        state.call_args_list, [call(0x80000001), call(0x80000000)]
                    )
                    state.reset_mock()
            with self.assertRaises(RuntimeError), lifetime.awake():
                raise RuntimeError()
            self.assertEqual(state.call_args_list, [call(0x80000001), call(0x80000000)])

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
        other = store.initdb(self.root)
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

    def test_old_profiles_stay_one_shot_and_warm_mode_is_per_provider(self):
        data = self.cfg.model_dump()
        for cli in data["cli"].values():
            del cli["keepWarm"]
        old = profiles.Settings.model_validate(data)
        self.assertFalse(any(cli.keepWarm for cli in old.cli.values()))
        old.localOnly = False
        old.cli["codex"].enabled = old.cli["codex"].keepWarm = True
        with patch.object(agents.sessions, "clear") as clear:
            self.call("settings", rev=1, settings=old.model_dump())
            clear.assert_called_once()
        saved = self.call("init")["settings"]["cli"]
        self.assertTrue(saved["codex"]["keepWarm"])
        self.assertFalse(saved["claude"]["keepWarm"])

    def test_cli_requires_enabled_profile_and_one_prompt(self):
        events = []

        def send(e, **kwargs):
            events.append(e)

        with patch.object(agents, "run_cli") as cli:
            for key in self.cfg.cli:
                req = dict(
                    provider=key, messages=[{"role": "user", "content": "offline test"}]
                )
                worker.generate(req, self.cfg, send)
                cfg = self.cfg.model_copy(deep=True)
                cfg.localOnly = False
                worker.generate(req, cfg, send)
                cfg.cli[key].enabled = True
                worker.generate(dict(req, messages=req["messages"] * 2), cfg, send)
                cfg.localOnly = True
                worker.generate(req, cfg, send)
            cli.assert_not_called()
            self.assertEqual(events, ["phase", "error"] * 4 * len(self.cfg.cli))

    def test_enabled_cli_sends_directly(self):
        for key in self.cfg.cli:
            with self.subTest(provider=key), patch.object(agents, "run_cli") as cli:
                cfg = self.cfg.model_copy(deep=True)
                cfg.localOnly = False
                cfg.cli[key].enabled = True
                req = dict(provider=key, messages=[{"role": "user", "content": "hi"}])
                events = []
                worker.generate(req, cfg, lambda kind, **data: events.append(kind))
                cli.assert_called_once()
                self.assertEqual(cli.call_args.args[:3], (key, cfg.cli[key], "hi"))
                self.assertEqual(events[-1], "done")
                self.assertNotIn("error", events)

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

    def checked_branch(self, key):
        with self.db:
            self.db.execute("INSERT INTO items VALUES('threads','t','{}')")
        run = records.start_run(self.db, "t")
        step = records.start_step(self.db, run, "check", review=key, suite="python")
        result = review.change(key, "test", "python")
        self.assertTrue(result["tested"])
        records.finish_step(self.db, step, "done", tree=result["tree"])
        review.change(key, "approve", db=self.db, version=result["tree"])
        return review.change(key, "apply", db=self.db)["branch"]

    def test_review_long_paths(self):
        repo = self.init_repo()
        review.git(repo, "config", "core.longpaths", "false")
        config = repo / ".git" / "config"
        before = config.read_bytes()
        name = Path(*(["nested-folder"] * 9), "note.txt")
        (repo / name).parent.mkdir(parents=True)
        (repo / name).write_bytes(b"one\n")
        review.git(repo, "add", ".")
        review.git(repo, "commit", "-qm", "nested file")
        data = self.root / ("data" * 25)
        diff = f"--- a/{name.as_posix()}\n+++ b/{name.as_posix()}\n@@ -1 +1 @@\n-one\n+two\n"
        with patch.object(review, "DATA", data):
            key = review.preview(str(repo), self.diff + diff)["id"]
            folder = data / "worktrees" / key
            self.assertGreater(len(str(folder / name)), 260)
            branch = self.checked_branch(key)
            self.assertEqual(
                review.git(repo, "show", f"{branch}:{name.as_posix()}"), "two"
            )
            self.assertIsNone(review.discard(set()))
            self.assertFalse(folder.exists())
            self.assertNotIn(key, review.git(repo, "worktree", "list"))
        self.assertEqual((repo / name).read_bytes(), b"one\n")
        self.assertEqual(config.read_bytes(), before)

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
            branch = self.checked_branch(key)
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
