import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import agents
import codex_stream
from cli_sessions import Sessions
from profiles import CLI, Settings
from test_cli import FAKE

CODEX = r"""
import json,sys
def send(**event):
    print(json.dumps(event),flush=True)
def result(**value):
    send(id=req["id"],result=value)
def notify(method,**data):
    send(method=method,params=dict(threadId=tid,turnId="active",**data))
count=0
for line in sys.stdin:
    req=json.loads(line)
    method=req["method"]
    params=req.get("params")
    if method=="initialize":
        result()
    elif method=="initialized":
        continue
    elif method=="config/read":
        result(config={"mcp_servers":{"demo":{}}})
    elif method=="thread/start":
        count+=1
        tid=str(count)
        assert params["ephemeral"] and params["approvalPolicy"]=="never"
        assert params["config"]["mcp_servers"]["demo"]["enabled"] is False
        assert params["sandbox"]=="read-only"
        result(thread=dict(id=tid,ephemeral=True),sandbox=dict(type="readOnly"),
            approvalPolicy="never",modelProvider="openai",model="demo")
    elif method=="turn/start":
        assert params["threadId"]==tid
        text=params["input"][0]["text"]
        result(turn=dict(id="active"))
        send(method="item/agentMessage/delta",params=dict(threadId="other",turnId="active",delta="stale"))
        send(method="item/agentMessage/delta",params=dict(threadId=tid,turnId="old",delta="stale"))
        send(method="item/commandExecution/requestApproval",id=500,params={})
        assert json.loads(input())["error"]["code"]==-32601
        if text=="crash":
            sys.exit(1)
        if text!="whole":
            notify("item/agentMessage/delta",itemId="i",delta="one")
            notify("item/agentMessage/delta",itemId="i",delta="two")
        notify("item/completed",item=dict(id="i",type="agentMessage",text="onetwo"))
        for n in [1,2]:
            notify("thread/tokenUsage/updated",tokenUsage=dict(total=dict(inputTokens=5,outputTokens=n),
                last=dict(totalTokens=5+n),modelContextWindow=100))
        notify("turn/completed",turn=dict(id="active",status="completed"))
    elif method=="thread/unsubscribe":
        result()
    else:
        raise AssertionError(method)
"""

CLAUDE = r"""
import json,sys
for n,line in enumerate(sys.stdin,1):
    prompt=json.loads(line)["message"]["content"]
    print(json.dumps(dict(type="stream_event",event=dict(delta=dict(text=f"{n}-{prompt}")))),flush=True)
    print(json.dumps(dict(type="result",result="duplicate",total_cost_usd=0.25*n,
        modelUsage={"demo":dict(inputTokens=10*n,cacheReadInputTokens=n,outputTokens=2*n)})),flush=True)
"""


class SessionTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.sessions = Sessions()
        self.addCleanup(self.sessions.clear)
        self.enterContext(patch.object(agents, "DATA", self.root))
        self.enterContext(patch.object(agents, "sessions", self.sessions))
        self.check = self.enterContext(
            patch.object(agents, "check", return_value={"ready": True})
        )
        self.enterContext(patch.object(agents, "binary", return_value="fixture"))
        self.enterContext(
            patch.object(
                codex_stream,
                "command",
                return_value=[sys.executable, "-I", "-u", "-c", CODEX],
            )
        )
        self.enterContext(
            patch.object(
                agents,
                "argv",
                side_effect=lambda name, *_: [
                    sys.executable,
                    "-I",
                    "-u",
                    "-c",
                    CLAUDE if name == "claude" else FAKE,
                    name,
                ],
            )
        )
        self.scope = ("project", "conversation", 1)

    def prepare(self, name="codex", continuing=False, wait=True):
        cfg = Settings(localOnly=False)
        cfg.cli[name] = CLI(enabled=True, keepWarm=True)
        agents.prepare(name, cfg, self.scope, continuing)
        slot = self.sessions.cached
        if wait:
            slot.worker.join(10)
        return slot

    def turn(self, name="codex", prompt="test", current=None, on_text=None, stop=None):
        stats, parts, stop = {}, [], stop or threading.Event()

        def send(kind, **data):
            parts.append(data["text"])
            if on_text:
                on_text(stop)

        agents.run_cli(
            name,
            CLI(enabled=True, keepWarm=True),
            prompt,
            Settings(firstToken=10),
            stats,
            send,
            stop,
            scope=self.scope,
            current=current,
        )
        return parts, stats

    def test_codex_streams_only_current_turn_and_counts_latest_snapshot(self):
        parts, stats = self.turn()
        self.assertEqual(parts, ["one", "two"])
        self.assertEqual(stats["context"], {"used": 7, "window": 100})
        self.assertEqual(
            (stats["model"], stats["input"], stats["output"]), ("demo", 5, 2)
        )
        parts, stats = self.turn(prompt="whole")
        self.assertEqual(parts, ["onetwo"])
        self.assertIn("reusedMs", stats["cliTiming"])
        self.assertEqual(len(self.sessions.cached.process.sessions), 2)

    def test_claude_reuses_only_matching_explicit_history(self):
        self.assertEqual(self.turn("claude", "hi")[0], ["1-hi"])
        prefix = "Earlier in this conversation:\n\nUser: hi\n\nAssistant: 1-hi"
        parts, stats = self.turn(
            "claude", prefix + "\n\nCurrent message:\n\nnext", "next"
        )
        self.assertEqual(parts, ["2-next"])
        self.assertEqual(
            (stats["input"], stats["cached"], stats["output"], stats["cost"]),
            (11, 1, 2, 0.25),
        )
        mismatch = prefix + "\n\nCurrent message:\n\nother"
        self.assertEqual(self.turn("claude", mismatch, "other")[0], ["1-" + mismatch])
        self.assertEqual(self.turn("claude", "private")[0], ["1-private"])

    def test_project_conversation_revision_and_provider_isolate_processes(self):
        self.turn()
        for scope in [
            ("other", "conversation", 1),
            ("other", "next", 1),
            ("other", "next", 2),
        ]:
            self.scope = scope
            previous = self.sessions.cached.process.process
            self.assertIn("launchedMs", self.turn()[1]["cliTiming"])
            self.assertIsNotNone(previous.poll())
        self.assertIn("launchedMs", self.turn("antigravity")[1]["cliTiming"])
        self.assertIn("reusedMs", self.turn("antigravity")[1]["cliTiming"])
        self.assertIn("launchedMs", self.turn("claude")[1]["cliTiming"])

    def test_crash_during_turn_does_not_replay(self):
        with self.assertRaisesRegex(ValueError, "stopped"):
            self.turn(prompt="crash")
        self.assertIsNone(self.sessions.cached)
        self.assertIn("launchedMs", self.turn()[1]["cliTiming"])

    def test_idle_or_dead_process_is_replaced(self):
        self.turn()
        previous = self.sessions.cached.process.process
        self.sessions.clear(expired_only=True)
        self.assertIsNone(previous.poll())
        self.sessions.cached.expires = 0
        self.sessions.clear(expired_only=True)
        self.assertIsNotNone(previous.poll())
        self.assertEqual(list(self.root.iterdir()), [])
        self.turn()
        previous = self.sessions.cached.process.process
        previous.kill()
        previous.wait(3)
        self.assertIn("launchedMs", self.turn()[1]["cliTiming"])

    def test_cancellation_and_settings_changes_discard_process(self):
        self.turn()
        self.assertEqual(self.turn(on_text=lambda stop: stop.set())[0], ["one"])
        self.assertIsNone(self.sessions.cached)
        self.turn(on_text=lambda stop: self.sessions.clear())
        self.assertIsNone(self.sessions.cached)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_prepared_cli_only_has_the_message_left_to_send(self):
        for name in ("codex", "claude", "antigravity"):
            with self.subTest(provider=name):
                self.check.reset_mock()
                process = self.prepare(name).process
                self.check.assert_called_once_with(name, include_version=False)
                parts, stats = self.turn(name)
                self.assertTrue(parts)
                self.assertEqual(
                    list(stats["cliTiming"]),
                    ["preparedMs", "sentMs", "firstEventMs", "firstTextMs"],
                )
                self.assertIs(self.sessions.cached.process, process)
                self.check.assert_called_once()
                timing = self.turn(name)[1]["cliTiming"]
                self.assertEqual(self.check.call_count, 2)
                self.assertNotIn("preparedMs", timing)

    def test_each_prepared_message_still_gets_its_own_session(self):
        for name in ("codex", "antigravity"):
            with self.subTest(provider=name):
                self.sessions.clear()
                opened = []
                for _ in range(2):
                    slot = self.prepare(name)
                    folder, session = slot.next
                    self.assertEqual(list(Path(folder).iterdir()), [])
                    opened.append(str(session))
                    self.turn(name)
                    self.assertFalse(Path(folder).exists())
                    self.assertIsNone(slot.next)
                self.assertEqual(len(set(opened)), 2)
                self.assertEqual(len(slot.process.sessions), 2)

    def test_preparing_claude_never_carries_context_over(self):
        self.turn("claude", "private")
        used = self.sessions.cached.process.process
        self.prepare("claude")
        self.assertIsNotNone(used.poll())
        self.assertEqual(self.turn("claude", "next")[0], ["1-next"])
        self.prepare("claude", continuing=True)
        history = "Earlier in this conversation:\n\nUser: next\n\nAssistant: 1-next"
        prompt = history + "\n\nCurrent message:\n\nthird"
        self.assertEqual(self.turn("claude", prompt, "third")[0], ["2-third"])

    def test_history_added_after_preparing_is_sent_in_full(self):
        self.turn("claude", "hi")
        self.prepare("claude")
        history = "Earlier in this conversation:\n\nUser: hi\n\nAssistant: 1-hi"
        prompt = history + "\n\nCurrent message:\n\nnext"
        self.prepare("claude", continuing=True)
        self.assertEqual(self.turn("claude", prompt, "next")[0], ["1-" + prompt])

    def test_sending_early_waits_for_the_same_process(self):
        gate = threading.Event()
        self.check.side_effect = lambda *_, **__: gate.wait(5) and {"ready": True}
        slot = self.prepare(wait=False)
        threading.Timer(0.2, gate.set).start()
        timing = self.turn()[1]["cliTiming"]
        self.assertGreaterEqual(timing["preparedMs"], 100)
        self.assertIs(self.sessions.cached, slot)
        self.check.assert_called_once()

    def test_stopping_early_does_not_start_the_work_again(self):
        gate, stop = threading.Event(), threading.Event()
        self.check.side_effect = lambda *_, **__: gate.wait(5) and {"ready": True}
        slot = self.prepare(wait=False)
        threading.Timer(0.1, stop.set).start()
        threading.Timer(0.3, gate.set).start()
        self.assertEqual(self.turn(stop=stop)[0], [])
        self.check.assert_called_once()
        self.assertIsNone(slot.process)
        self.assertIsNone(self.sessions.cached)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_typing_again_does_not_repeat_the_work(self):
        slot = self.prepare()
        self.assertIs(self.prepare(), slot)
        self.check.assert_called_once()
        slot.ready_at -= 10000
        session = slot.next
        self.prepare()
        self.assertEqual(self.check.call_count, 2)
        self.assertIs(slot.next, session)

    def test_failed_preparation_is_reported_by_the_message(self):
        self.check.return_value = {"ready": False}
        slot = self.prepare()
        self.assertTrue(slot.failed)
        with self.assertRaisesRegex(ValueError, "Sign-in required"):
            self.turn()
        self.assertIsNone(self.sessions.cached)
        self.check.return_value = {"ready": True}
        self.assertIn("launchedMs", self.turn()[1]["cliTiming"])

    def test_discarded_preparation_leaves_nothing_behind(self):
        slot = self.prepare()
        process = slot.process.process
        self.sessions.clear()
        self.assertIsNotNone(process.poll())
        self.assertEqual(list(self.root.iterdir()), [])
        gate = threading.Event()
        self.check.side_effect = lambda *_, **__: gate.wait(5) and {"ready": True}
        slot = self.prepare(wait=False)
        threading.Timer(0.2, gate.set).start()
        self.sessions.clear()
        slot.worker.join(10)
        self.assertIsNone(slot.process)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_one_shot_and_disabled_clis_are_never_prepared(self):
        cfg = Settings(localOnly=False)
        for cli, scope in (
            (CLI(enabled=True), self.scope),
            (CLI(keepWarm=True), self.scope),
            (CLI(enabled=True, keepWarm=True), None),
        ):
            cfg.cli["codex"] = cli
            agents.prepare("codex", cfg, scope)
        agents.prepare("local", cfg, self.scope)
        self.assertIsNone(self.sessions.cached)
        self.check.assert_not_called()
