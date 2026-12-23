"""Drive the real pipe, streaming parser and ACP handshake with offline doubles."""

import sys
import tempfile
from pathlib import Path
import threading
import unittest
from unittest.mock import Mock, patch
import agents
import worker
from profiles import CLI, Settings

FAKE = r"""
import sys,json
def response(**data):
 print(json.dumps(data),flush=True)
name=sys.argv[-1]
print("not json",flush=True)
if name=="antigravity":
 def update(sid,**data):
    response(method="session/update",params={"sessionId":sid,"update":data})
 init=json.loads(input())
 assert init["id"]==1 and init["method"]=="initialize"
 response(id=1,result={"protocolVersion":1})
 previous=None
 for i in range(2,1000,2):
    req=json.loads(input())
    assert req["id"]==i and req["method"]=="session/new"
    session=str(i)
    response(id=i,result={"sessionId":session})
    req=json.loads(input())
    assert req["id"]==i+1 and req["method"]=="session/prompt"
    assert req["params"]["sessionId"]==session
    assert req["params"]["prompt"]==[{"type":"text","text":"test"}]
    response(id=4,method="session/request_permission")
    assert json.loads(input())["result"]["outcome"]["outcome"]=="cancelled"
    if previous:
        update(previous,sessionUpdate="agent_message_chunk",content={"text":"stale"})
        update(previous,sessionUpdate="usage_update",used=999,size=1000)
        response(id=i-1,result={"usage":{"totalTokens":777}})
    update(session,sessionUpdate="agent_message_chunk",content={"text":"response"})
    update(session,sessionUpdate="usage_update",used=12,size=1000)
    response(id=i+1,result={"stopReason":"end_turn","usage":{"totalTokens":12,"outputTokens":2}})
    previous=session
else:
 assert sys.stdin.read().strip()=="test"
 if name=="codex":
    response(type="item.completed",item={"type":"agent_message","text":"response"})
    response(type="turn.completed",usage=["unexpected shape"])
    response(type="turn.completed",usage={"input_tokens":10,"cached_input_tokens":4,"output_tokens":2})
 else:
    response(type="system",subtype="init",model="main")
    response(type="stream_event",event={"type":"message_start","message":{"usage":{"input_tokens":10}}})
    response(type="stream_event",event={"delta":{"text":"response"}})
    response(type="stream_event",event={"type":"message_delta","usage":{"output_tokens":2}})
    response(type="result",result="response",modelUsage={"main":{"inputTokens":10,"outputTokens":2,"contextWindow":1000}})
"""

NOTICE = "\n\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 12h3m4s.\n"


class TransportTests(unittest.TestCase):
    def test_only_the_notice_itself_counts_as_used_up(self):
        def read(*parts, seen=None):
            chunk = lambda text: {
                "sessionUpdate": "agent_message_chunk",
                "content": {"text": text},
            }
            events = [{"params": {"update": chunk(x)}} for x in parts]
            events.insert(1, {"params": {"update": {"sessionUpdate": "plan"}}})
            events.append({"result": {"stopReason": "end_turn"}})
            stream = agents.without_notice(iter(events))
            text = [agents.read_event("antigravity", x, False) for x in stream]
            return [x for x in text if x]

        for parts in ([NOTICE], ["\n", NOTICE[1:20], NOTICE[20:]], list(NOTICE)):
            with self.assertRaisesRegex(ValueError, "^Antigravity: .* 12h3m4s. Open"):
                read(*parts)
        for parts in (
            ["Done.", NOTICE],
            ["\u26a0 Check the ", "quota reached by each user."],
            ["\u26a0 " + "Careful. " * 20, "Individual quota reached."],
            ["The log says: ", "Individual quota reached."],
            ["\n"],
        ):
            self.assertEqual(read(*parts), parts)

    def test_a_reply_that_antigravity_cut_off_is_not_complete(self):
        def read(reason):
            stats, end = {}, {"result": {"stopReason": reason}}
            agents.read_usage("antigravity", end, stats)
            return agents.read_event("antigravity", end, True), stats

        self.assertEqual(read("end_turn"), ("", {}))
        self.assertEqual(read("max_tokens"), ("", {"truncated": True}))
        for reason in ("refusal", "max_turn_requests", "cancelled"):
            with self.assertRaisesRegex(ValueError, "^Antigravity "):
                read(reason)

    def test_warm_acp_isolates_turns_and_discards_interrupted_process(self):
        command = [sys.executable, "-I", "-u", "-c", FAKE, "antigravity"]
        cancel = threading.Event()
        with tempfile.TemporaryDirectory() as root:
            with agents.CliProcess(command, root, agents.cleanenv(), 10) as process:

                def turn(stop=False):
                    stats, text = {}, []

                    with tempfile.TemporaryDirectory(dir=root) as folder:
                        session = process.acp_open(folder, cancel)
                        for event in process.acp_turn(session, "test", cancel):
                            agents.read_usage("antigravity", event, stats)
                            part = agents.read_event("antigravity", event, bool(text))
                            if part:
                                text.append(part)
                                if stop:
                                    cancel.set()
                    self.assertEqual(text, ["response"])
                    return stats

                for _ in range(2):
                    stats = turn()
                    self.assertEqual(stats["input"], 10)
                    self.assertEqual(stats["used"], 12)
                self.assertEqual(len(process.sessions), 2)
                turn(stop=True)
                cancel.clear()
                with self.assertRaisesRegex(ValueError, "interrupted"):
                    turn()
            self.assertIsNotNone(process.process.poll())
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_acp_rejects_recycled_session_id_before_sending_again(self):
        fake = FAKE.replace("session=str(i)", "session='repeated'")
        command = [sys.executable, "-I", "-u", "-c", fake, "antigravity"]
        with (
            tempfile.TemporaryDirectory() as root,
            agents.CliProcess(command, root, agents.cleanenv(), 10) as process,
        ):
            cancel = threading.Event()
            list(process.acp_turn(process.acp_open(root, cancel), "test", cancel))
            with self.assertRaisesRegex(ValueError, "fresh session"):
                process.acp_open(root, cancel)

    def test_acp_timeout_reaps_child(self):
        command = [sys.executable, "-I", "-c", "import time; time.sleep(30)"]
        with tempfile.TemporaryDirectory() as root:
            with agents.CliProcess(command, root, agents.cleanenv(), 0.05) as process:
                with self.assertRaises(TimeoutError):
                    process.acp_open(root, threading.Event())
            self.assertIsNotNone(process.process.poll())

    def test_version_only_probed_in_settings(self):
        with (
            tempfile.TemporaryDirectory() as raw,
            patch.object(agents, "DATA", Path(raw)),
            patch.object(agents, "binary", return_value="codex.exe"),
            patch.object(agents.subprocess, "run") as probe,
        ):
            probe.return_value = Mock(returncode=0, stdout=b"v1", stderr=b"")
            self.assertEqual(agents.check("codex")["version"], "v1")
            self.assertEqual(probe.call_count, 2)
            probe.reset_mock()
            probe.return_value.returncode = 1
            self.assertFalse(agents.check("codex", include_version=False)["ready"])
            probe.assert_called_once()
            self.assertEqual(probe.call_args.args[0], ["codex.exe", "login", "status"])

    def test_failed_sign_in_reports_only_the_check(self):
        cfg = Settings(localOnly=False)
        cfg.cli["codex"].enabled = True
        req = dict(provider="codex", messages=[{"role": "user", "content": "test"}])
        send = Mock()
        with (
            patch.object(agents, "check", return_value={"ready": False}) as check,
            patch.object(agents.subprocess, "Popen") as launch,
            patch.object(worker, "stop", threading.Event()),
        ):
            worker.generate(req, cfg, send)
            check.assert_called_once_with("codex", include_version=False)
            launch.assert_not_called()
            self.assertEqual(send.call_args.args[0], "error")
            self.assertEqual(set(send.call_args.kwargs["cliTiming"]), {"signInMs"})

    def test_cancel_before_sign_in_starts_no_process(self):
        stop = threading.Event()
        stop.set()
        with patch.object(agents, "check") as check:
            agents.run_cli("claude", CLI(), "test", Settings(), {}, Mock(), stop)
            check.assert_not_called()

    def test_offline_transport(self):
        with (
            tempfile.TemporaryDirectory() as raw,
            patch.object(agents, "DATA", Path(raw)),
            patch.object(agents, "check", return_value={"ready": True}),
        ):
            for name in Settings().cli:
                events, stats = [], {}

                def send(kind, **data):
                    events.append((kind, data["text"]))

                with (
                    self.subTest(name=name),
                    patch.object(
                        agents,
                        "argv",
                        return_value=[sys.executable, "-I", "-u", "-c", FAKE, name],
                    ),
                ):
                    agents.run_cli(
                        name,
                        CLI(enabled=True, window=1000),
                        "test",
                        Settings(firstToken=10),
                        stats,
                        send,
                        threading.Event(),
                    )
                    self.assertEqual(events, [("text", "response")])
                    self.assertEqual((stats["input"], stats["output"]), (10, 2))
                    self.assertEqual(stats["context"], {"used": 12, "window": 1000})
                    timing = stats["cliTiming"]
                    self.assertEqual(
                        list(timing),
                        [
                            "signInMs",
                            "launchedMs",
                            "sentMs",
                            "firstEventMs",
                            "firstTextMs",
                        ],
                    )
                    self.assertEqual(list(timing.values()), sorted(timing.values()))
                self.assertEqual(list(Path(raw).iterdir()), [])
