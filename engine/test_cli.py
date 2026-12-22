"""Drive the real pipe, streaming parser and ACP handshake with offline doubles."""

import sys
import tempfile
from pathlib import Path
import threading
import unittest
from unittest.mock import patch
import agents
from profiles import CLI, Settings

FAKE = r"""
import sys,json
def response(**data):
 print(json.dumps(data),flush=True)
name=sys.argv[-1]
print("not json",flush=True)
if name=="antigravity":
 for n,method in enumerate(["initialize","session/new","session/prompt"],1):
    req=json.loads(input())
    assert req["id"]==n and req["method"]==method
    if n<3:
        response(id=n,result={"sessionId":"fixture"})
    else:
        assert req["params"]["prompt"][0]["text"]=="test"
        response(id=4,method="session/request_permission")
        assert json.loads(input())["result"]["outcome"]["outcome"]=="cancelled"
        response(method="session/update",params={"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"response"}}})
        response(method="session/update",params={"update":{"sessionUpdate":"usage_update","used":12,"size":1000}})
        response(id=3,result={"stopReason":"end_turn","usage":{"totalTokens":12,"outputTokens":2}})
else:
 assert sys.stdin.read().strip()=="test"
 if name=="codex":
    response(type="item.completed",item={"type":"agent_message","text":"response"})
    response(type="turn.completed",usage={"input_tokens":10,"cached_input_tokens":4,"output_tokens":2})
 else:
    response(type="system",subtype="init",model="main")
    response(type="stream_event",event={"type":"message_start","message":{"usage":{"input_tokens":10}}})
    response(type="stream_event",event={"delta":{"text":"response"}})
    response(type="stream_event",event={"type":"message_delta","usage":{"output_tokens":2}})
    response(type="rate_limit_event",rate_limit_info=["unexpected shape"])
    response(type="result",result="response",modelUsage={"main":{"inputTokens":10,"outputTokens":2,"contextWindow":1000}})
"""


class TransportTests(unittest.TestCase):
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
                self.assertEqual(list(Path(raw).iterdir()), [])
