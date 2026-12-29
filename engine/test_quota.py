"""Read each CLI's own report of its plan limits, with offline doubles."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import agents
import codex_stream
import quota

SIGNED_IN = {
    "codex": b"Logged in using ChatGPT",
    "claude": b'{"loggedIn":true,"apiProvider":"firstParty","authMethod":"claude.ai"}',
    "antigravity": b"",
}
API_BILLING = {
    "codex": b"Logged in using an API key",
    "claude": b'{"loggedIn":true,"apiProvider":"firstParty","authMethod":"console"}',
}
# Anything but the handshake and the one request ends it, so a thread or a prompt would fail.
CODEX = r"""
import json,sys
print("not json",flush=True)
for method in ("initialize","initialized","account/rateLimits/read"):
    req=json.loads(input())
    assert req["method"]==method and ("params" in req)==(method=="initialize")
    if "id" in req:
        result={} if method=="initialize" else json.loads(sys.argv[1])
        print(json.dumps(dict(method="account/updated",params={})),flush=True)
        print(json.dumps(dict(id=req["id"],result=result)),flush=True)
"""


def window(percent, minutes, resets=None):
    return dict(usedPercent=percent, windowDurationMins=minutes, resetsAt=resets)


def claude(limits):
    report = {"session": {}, "rate_limits": {"limits": limits}}
    events = (
        {"type": "system", "subtype": "init"},
        {"type": "assistant", "message": {"content": []}, "usage_report": report},
        {"type": "result", "result": "Current session: 40% used"},
    )
    return "\n".join(map(json.dumps, events)).encode()


def antigravity(*groups):
    return json.dumps({"command": {"data": {"groups": groups}}}).encode()


class QuotaTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(agents, "DATA", self.root))
        self.enterContext(patch.object(agents, "binary", side_effect=str))
        self.launch = self.enterContext(patch.object(codex_stream, "command"))
        self.enterContext(patch.object(agents.subprocess, "run", self.run_command))
        self.commands, self.account = [], None

    def run_command(self, command, cwd=None, **_):
        if command[0] == "taskkill":
            return None
        self.assertEqual((Path(cwd).parent, os.listdir(cwd)), (self.root, []))
        self.commands.append(command)
        name = command[0]
        checking = len(self.commands) == 1
        return Mock(
            returncode=0 if self.account or not checking else 1,
            stdout=(self.account or {}).get(name, b"") if checking else self.report,
            stderr=b"",
        )

    def ask(self, name, report=None, account=SIGNED_IN):
        self.commands.clear()
        self.report, self.account = report, account
        self.launch.reset_mock()
        self.launch.return_value = [sys.executable, "-I", "-u", "-c", CODEX]
        self.launch.return_value.append(json.dumps(report) if name == "codex" else "")
        return quota.read(name)

    def test_codex_windows_are_named_after_their_length(self):
        main = dict(
            primary=window(12, 300, 1800000000), secondary=window(95, 10080, 1800500000)
        )
        other = dict(limitName="Spark", primary=window(0, 43200), secondary=None)
        self.assertEqual(
            self.ask(
                "codex",
                dict(rateLimits=main, rateLimitsByLimitId=dict(codex=main, x=other)),
            ),
            [
                ("5-hour limit", "allowed", 0.12, 1800000000),
                ("Weekly limit", "allowed_warning", 0.95, 1800500000),
                ("Spark 30-day limit", "allowed", 0, None),
            ],
        )
        self.assertEqual(self.commands, [["codex", "login", "status"]])
        self.assertEqual(
            self.ask("codex", dict(rateLimits=dict(primary=window(100, None)))),
            [("Plan limit", "rejected", 1, None)],
        )

    def test_claude_answers_its_own_usage_command(self):
        def limit(group, percent, resets=None, **more):
            return dict(group=group, percent=percent, resets_at=resets, **more)

        opus = dict(model=dict(display_name="Opus"), surface=None)
        self.assertEqual(
            self.ask(
                "claude",
                claude(
                    [
                        limit("session", 40, "2027-01-15T08:00:00+00:00", scope=None),
                        limit("weekly", 80, "2027-01-21T02:53:20Z"),
                        limit("weekly", 104, scope=opus),
                    ]
                ),
            ),
            [
                ("5-hour limit", "allowed", 0.4, 1800000000),
                ("Weekly limit", "allowed_warning", 0.8, 1800500000),
                ("Opus weekly limit", "rejected", 1, None),
            ],
        )
        sign_in, usage = self.commands
        self.assertEqual(sign_in[1:], ["auth", "status", "--json"])
        # Outside restricted mode somebody's own "usage" command would run, as a prompt.
        self.assertIn("--restricted", usage)
        # With commands disabled, /usage would not be available.
        self.assertNotIn("--disable-slash-commands", usage)
        self.assertEqual(usage[-3:], ["--model", "none", "/usage"])
        for option in ("-p", "--strict-mcp-config", "--no-session-persistence"):
            self.assertIn(option, usage)
        self.assertEqual(usage[usage.index("--tools") + 1], "")

    def test_antigravity_reports_groups_of_models(self):
        gemini = dict(
            name="Gemini Models",
            buckets=[
                dict(
                    window="weekly",
                    remaining_fraction=0,
                    reset_time="2027-01-15T08:00:00Z",
                ),
                dict(window="5h", disabled=True, remaining_fraction=0.5),
            ],
        )
        others = dict(
            name="Claude and GPT models",
            buckets=[
                dict(window="weekly", remaining_fraction=0.125, reset_time="soon"),
                dict(window="5h", remaining_fraction=1.0000001),
                dict(window="daily", remaining="12 requests"),
            ],
        )
        self.assertEqual(
            self.ask("antigravity", antigravity(gemini, others)),
            [
                ("Gemini weekly limit", "rejected", 1, 1800000000),
                ("Claude and GPT weekly limit", "allowed_warning", 0.875, None),
                ("Claude and GPT 5-hour limit", "allowed", 0, None),
            ],
        )
        self.assertEqual(
            [x[1:] for x in self.commands], [["login", "--status"], ["usage", "--json"]]
        )

    def test_signed_out_and_api_accounts_are_never_asked(self):
        for name in quota.READERS:
            with self.subTest(name=name):
                with self.assertRaisesRegex(ValueError, "needs a sign-in"):
                    self.ask(name, account=None)
                self.assertEqual(len(self.commands), 1)
                self.launch.assert_not_called()
        for name in API_BILLING:
            with self.subTest(name=name):
                self.assertEqual(self.ask(name, account=API_BILLING), [])
                self.assertEqual(len(self.commands), 1)
                self.launch.assert_not_called()

    def test_a_cloud_sign_in_is_refused_and_says_why(self):
        cloud = dict(loggedIn=True, authMethod="third_party", apiProvider="bedrock")
        self.account = dict(claude=json.dumps(cloud).encode())
        found = agents.check("claude", include_version=False)
        self.assertFalse(found["ready"])
        self.assertIn("cloud provider", found["status"])

    def test_a_plan_without_limits_is_not_an_error(self):
        empty = dict(rateLimits=dict(primary=None, secondary=None))
        for name, report in (
            ("codex", empty),
            ("claude", claude([])),
            ("antigravity", antigravity()),
        ):
            with self.subTest(name=name):
                self.assertEqual(self.ask(name, report), [])

    def test_unusable_reports_are_errors(self):
        for name, reports in (
            ("codex", ({}, [], dict(rateLimits=dict(primary=window("9", 300))))),
            ("claude", (b"", b"Unknown command", claude(None), claude([5]))),
            (
                "antigravity",
                (
                    b"",
                    b"Unknown command",
                    b"[]",
                    b'{"command":null}',
                    antigravity(dict(name="Gemini", buckets=[5])),
                    antigravity(dict(name="Gemini", buckets=[dict(window="5h")])),
                ),
            ),
        ):
            for report in reports:
                with self.subTest(name=name, report=report):
                    with self.assertRaisesRegex(ValueError, "could not be refreshed"):
                        self.ask(name, report)


if __name__ == "__main__":
    unittest.main()
