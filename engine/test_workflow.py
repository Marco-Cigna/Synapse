"""Every provider through the shared graph, with offline doubles in place of models and CLIs."""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import ANY, Mock, patch

import agents, inference, profiles, store, worker, workflow
from cli_sessions import Sessions
from cli_transport import CliProcess
from test_cli import FAKE, NOTICE
from test_context import Model, Server

BROKEN = "import sys; sys.stdin.readline(); sys.exit(3)"
ENGINE = Path(__file__).resolve().parent


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = store.initdb(self.root)
        self.addCleanup(self.db.close)
        self.cfg = profiles.Settings(localOnly=False)
        self.cfg.models["local"] = profiles.Local(
            label="Test", context=1024, output=200
        )
        for cli in self.cfg.cli.values():
            cli.enabled = True
        self.providers = ("local", *self.cfg.cli)
        self.engine = inference.Runtime()
        self.engine.load, self.engine.stop = Mock(), Mock()
        self.engine.call = Server().call
        for key in ("window", "trained", "base", "key"):
            setattr(self.engine, key, getattr(Server, key))
        self.script = FAKE
        self.check = Mock(return_value={"ready": True})
        for target, name, value in (
            (worker, "DATA", self.root),
            (worker, "runtime", self.engine),
            (worker, "stop", threading.Event()),
            (agents, "DATA", self.root),
            (agents, "sessions", Sessions()),
            (agents, "check", self.check),
            (agents, "argv", self.argv),
            (agents, "CliProcess", self.start),
        ):
            self.enterContext(patch.object(target, name, value))
        self.reset()

    def argv(self, name, *_):
        return [sys.executable, "-I", "-u", "-c", self.script, name]

    def start(self, command, *args):
        self.launched.append(command[-1])
        return CliProcess(command, *args)

    def reset(self, reply="local reply"):
        self.launched, self.model = [], Model([reply])
        self.check.reset_mock()
        self.engine.load.reset_mock()
        worker.stop.clear()

    def send(self, provider, on_text=lambda: None, **req):
        events = []

        def send(kind, **data):
            events.append((kind, data))
            if kind == "text":
                on_text()

        req = {"messages": [{"role": "user", "content": "test"}], **req}
        with patch("langchain.chat_models.init_chat_model", self.model):
            worker.generate(dict(req, provider=provider), self.cfg, send)
        return events

    def assert_only(self, provider):
        """One model call or one CLI launch, and nothing at all from the others."""
        local = provider == "local"
        self.assertEqual(self.launched, [] if local else [provider])
        checked = [call.args[0] for call in self.check.call_args_list]
        self.assertEqual(checked, self.launched)
        self.assertEqual(len(self.model.asked), int(local))
        self.assertEqual(self.engine.load.called, local)

    def test_only_the_selected_provider_runs(self):
        for name in self.providers:
            with self.subTest(provider=name):
                self.reset()
                events = self.send(name)
                kind, data = events[-1]
                text = "".join(d["text"] for k, d in events if k == "text").strip()
                self.assertEqual(kind, "done")
                self.assertEqual(text, "local reply" if name == "local" else "response")
                self.assertEqual(data["usage"]["output"], 2)
                self.assertGreater(data["context"]["used"], 0)
                self.assert_only(name)

    def test_stop_reaches_the_window_and_is_counted(self):
        for name in self.providers:
            with self.subTest(provider=name):
                self.reset("one two three")
                events = self.send(name, on_text=worker.stop.set)
                self.assertEqual([k for k, _ in events].count("text"), 1)
                kind, data = events[-1]
                self.assertEqual(kind, "stopped")
                self.assertIn("model", data["usage"])
                self.assert_only(name)
        rows = self.db.execute("SELECT provider,status FROM usage").fetchall()
        self.assertEqual(rows, [(name, "stopped") for name in self.providers])

    def test_local_only_blocks_every_cli(self):
        self.cfg.localOnly = True
        for name in self.cfg.cli:
            with self.subTest(provider=name):
                self.cfg.cli[name].keepWarm = True
                agents.prepare(name, self.cfg, ("project", "thread", 1))
                kind, data = self.send(name)[-1]
                self.assertEqual(
                    (kind, data["message"]), ("error", "Provider not enabled")
                )
        self.assertIsNone(agents.sessions.cached)
        self.assertEqual((self.launched, self.check.call_count), ([], 0))
        self.assertEqual(self.send("local")[-1][0], "done")

    def test_prepare_needs_current_settings_and_no_active_run(self):
        req = dict(op="prepare", provider="codex", project="p", thread="t", share=True)
        with patch.object(agents, "prepare") as prepare:
            self.assertEqual(worker.request(dict(req, rev=2), self.db, None), {})
            with patch.object(worker, "running", Mock()):
                self.assertEqual(worker.request(dict(req, rev=1), self.db, None), {})
            prepare.assert_not_called()
            self.assertEqual(worker.request(dict(req, rev=1), self.db, None), {})
            prepare.assert_called_once_with("codex", ANY, ("p", "t", 1), True)

    def test_failure_never_switches_or_repeats(self):
        self.script = BROKEN
        for name in self.providers:
            with self.subTest(provider=name):
                self.reset()
                if name == "local":
                    self.model.replies = []
                kinds = [kind for kind, _ in self.send(name)]
                self.assertEqual(kinds[-1], "error")
                self.assertEqual(kinds.count("error"), 1)
                self.assertNotIn("text", kinds)
                self.assert_only(name)

    def test_used_up_quota_is_an_error_and_not_a_reply(self):
        reply = '{"text":"response"}'
        self.assertIn(reply, FAKE)
        self.script = FAKE.replace(reply, '{"text":%s}' % json.dumps(NOTICE))
        events = self.send("antigravity")
        kind, data = events[-1]
        self.assertEqual(kind, "error")
        self.assertIn("Resets in 12h3m4s.", data["message"])
        self.assertNotIn("text", [kind for kind, _ in events])
        self.assert_only("antigravity")

    def test_compacting_stays_local(self):
        turns = [
            {"role": role, "content": "word " * 50}
            for role in ("user", "assistant", "user", "assistant")
        ]
        self.reset("the notes")
        events = self.send("local", op="compact", messages=turns)
        self.assertEqual(events[-1][0], "done")
        self.assertNotIn("text", [kind for kind, _ in events])
        self.assertIn("the notes", [d.get("notes") for _, d in events])
        self.reset()
        kind, data = self.send("claude", op="compact")[-1]
        self.assertIn("needs a local model", data["message"])
        self.assertEqual(self.launched, [])

    def test_automatic_notes_reach_the_answer(self):
        roles = ("user", "assistant") * 2 + ("user",)
        turns = [
            {"role": role, "content": f"m{i} " + "word " * size}
            for i, (role, size) in enumerate(zip(roles, (300, 300, 100, 60, 40)))
        ]
        self.reset()
        self.model.replies = ["the notes", "ok"]
        self.assertEqual(self.send("local", messages=turns)[-1][0], "done")
        noted, answered = self.model.asked
        self.assertIn("m0", noted[0]["content"])
        self.assertIn("the notes", answered[0]["content"])
        self.assertEqual(len(answered), 3)
        self.assertIn("m4", answered[-1]["content"])

    def test_state_is_plain_data_with_the_reply(self):
        for name in self.providers:
            with self.subTest(provider=name):
                self.reset()
                state = worker.job_of(
                    {
                        "provider": name,
                        "messages": [{"role": "user", "content": "test"}],
                    }
                )
                run = workflow.Run(
                    self.cfg, self.engine, {}, lambda *_, **__: None, worker.stop
                )
                with patch("langchain.chat_models.init_chat_model", self.model):
                    end = workflow.graph().invoke(state, context=run)
                self.assertEqual(json.loads(json.dumps(end)), end)
                self.assertEqual(end["provider"], name)
                self.assertEqual(
                    [m["role"] for m in end["messages"]], ["user", "assistant"]
                )
                self.assertTrue(end["messages"][1]["content"].strip())


class PipeTests(unittest.TestCase):
    def test_worker_answers_before_langgraph_loads(self):
        code = "import sys; sys.path.insert(0, sys.argv[1]); import worker; print('langgraph' in sys.modules)"
        loaded = subprocess.run(
            [sys.executable, "-I", "-c", code, str(ENGINE)],
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(loaded.stdout.strip(), "False", loaded.stderr)

    def test_requests_over_the_real_pipe(self):
        hi = [{"role": "user", "content": "hi"}]
        with tempfile.TemporaryDirectory() as raw:
            config = Path(raw) / "synapse.json"
            config.write_text(json.dumps({"data": str(Path(raw) / "data")}))
            process = subprocess.Popen(
                [sys.executable, "-I", "-u", "-X", "utf8", str(ENGINE / "worker.py")],
                env={**os.environ, "SYNAPSE_CONFIG": str(config)},
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                text=True,
            )
            watchdog = threading.Timer(60, process.kill)
            watchdog.start()
            self.addCleanup(watchdog.cancel)

            def ask(op, **req):
                process.stdin.write(json.dumps({"id": op, "op": op, **req}) + "\n")
                process.stdin.flush()
                for line in process.stdout:
                    event = json.loads(line)
                    if event["kind"] not in ("phase", "text", "context"):
                        return event["id"], event["kind"], event["data"]

            with process:
                self.assertEqual(ask("init")[:2], ("init", "done"))
                codex = {"provider": "codex", "rev": 1}
                self.assertEqual(ask("prepare", **codex), ("prepare", "done", {}))
                name, kind, data = ask("generate", messages=hi, **codex)
                self.assertEqual((name, kind), ("generate", "error"))
                self.assertEqual(data["message"], "Provider not enabled")
                process.stdin.close()
                self.assertEqual(process.wait(20), 0)


if __name__ == "__main__":
    unittest.main()
