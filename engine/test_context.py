"""Window fitting, compaction and the usage ledger, against a fake model server."""

import queue
import sqlite3
import tempfile
import threading
import types
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import agents, context, inference, profiles, quota, store, usage, worker, workflow


def words(n, name="word"):
    return " ".join([name] * n)


class Server:
    """Counts one token per word, plus four per message for the chat template."""

    window, trained, base, key = 1000, 8000, "http://test", "key"

    def call(self, endpoint, body):
        if endpoint == "/tokenize":
            return {"tokens": body["content"].split()}
        parts = [f"<{x['role']}> {x['content']} a b c" for x in body["messages"]]
        return {"prompt": " ".join(parts)}


class Model:
    """Stands in for the chat model and records what it was asked."""

    def __init__(self, replies):
        self.replies, self.asked = list(replies), []

    def __call__(self, *args, **options):
        self.options = options
        return self

    def stream(self, messages):
        self.asked.append(messages)
        reply = self.replies.pop(0)
        for text in reply.split(" "):
            yield types.SimpleNamespace(
                content=text + " ", usage_metadata=None, response_metadata={}
            )
        yield types.SimpleNamespace(
            content="",
            usage_metadata={
                "input_tokens": 100,
                "output_tokens": len(reply.split()),
                "input_token_details": {"cache_read": 60},
            },
            response_metadata={"finish_reason": "stop"},
        )


class ContextTests(unittest.TestCase):
    def run_turn(self, msgs, replies, notes="", manual=False, think=False, **settings):
        cfg = profiles.Settings(**settings)
        m = profiles.Local(label="Test", context=1024, output=200)
        self.events, self.stats, self.model = [], {}, Model(replies)
        self.cancel = threading.Event()
        job = dict(messages=msgs, notes=notes, manual=manual, think=think, focus="")
        turn = context.Turn(
            Server(),
            m,
            cfg,
            job,
            self.stats,
            lambda kind, **data: self.events.append((kind, data)),
            self.cancel,
        )
        with patch("langchain.chat_models.init_chat_model", self.model):
            state = turn.fit({"messages": msgs, "notes": notes})
            if not manual:
                turn.answer(state)
        self.event = next(d for k, d in self.events if k == "context")
        return state

    def chat(self, *sizes):
        """Alternating turns that end with an unanswered message."""
        roles = ("user", "assistant")
        return [
            dict(role=roles[i % 2], content=f"m{i} " + words(n - 1))
            for i, n in enumerate(sizes)
        ]

    def test_exact_count(self):
        msgs = self.chat(10)
        self.run_turn(msgs, ["fine thanks"], instructions="be kind")
        # Instructions 2 + message 10, each with 4 template tokens.
        self.assertEqual(self.event["context"]["used"], 2 + 4 + 10 + 4)
        self.assertEqual(self.event["context"]["instructions"], 2)
        # The next request also carries the reply and an empty message.
        self.assertEqual(self.stats["context"]["used"], 20 + (2 + 4) + 4)
        self.assertEqual(self.stats["context"]["window"], 1000)
        self.assertEqual(
            {k: self.stats[k] for k in ("input", "cached", "output")},
            {"input": 100, "cached": 60, "output": 2},
        )

    def test_compacts_only_when_needed(self):
        self.run_turn(self.chat(100, 100, 100), ["ok"])
        self.assertNotIn("notes", self.event)
        state = self.run_turn(self.chat(300, 300, 100, 60, 40), ["the notes", "ok"])
        self.assertEqual(self.event["notes"], "the notes")
        self.assertEqual(self.event["covered"], 2)
        self.assertLess(self.event["after"], self.event["before"])
        self.assertNotIn("dropped", self.stats)
        # Every kept turn is word for word and the notes ride on the first of them.
        self.assertEqual(
            [x["content"][:2] for x in state["messages"]], ["m2", "m3", "m4"]
        )
        sent = self.model.asked[-1]
        self.assertIn("the notes", sent[0]["content"])
        self.assertIn("m2 word", sent[0]["content"])
        self.assertIn("m0 word", self.model.asked[0][0]["content"])

    def test_new_notes_go_below_older_ones(self):
        self.run_turn(self.chat(300, 300, 50, 50, 50), ["newer", "ok"], notes="older")
        self.assertEqual(self.event["notes"], "older\nnewer")
        self.assertNotIn("older", self.model.asked[0][0]["content"])

    def test_long_notes_are_condensed(self):
        older = words(240, "older")
        turns = self.chat(300, 300, 50, 50, 50)
        self.run_turn(turns, [words(20, "new"), "short", "ok"], notes=older)
        self.assertEqual(self.event["notes"], "short")
        self.assertIn(older, self.model.asked[1][0]["content"])

    def test_long_history_takes_several_passes(self):
        # A conversation from a larger model can exceed this window several times.
        replies = [f"notes {i}" for i in range(9)] + ["ok"]
        self.run_turn(self.chat(2000, 1500, 40), replies)
        passes = len(self.model.asked) - 1
        self.assertGreater(passes, 3)
        self.assertEqual(self.event["notes"], "\n".join(replies[:passes]))
        for ask in self.model.asked:
            self.assertLess(sum(len(x["content"].split()) for x in ask), 1000)

    def test_trims_and_says_so(self):
        self.run_turn(self.chat(300, 300, 100, 60, 40), ["ok"], autoCompact=False)
        self.assertEqual(self.stats["dropped"], 2)
        self.assertNotIn("notes", self.event)

    def test_falls_back_when_notes_fail(self):
        self.run_turn(self.chat(300, 300, 100, 60, 40), ["", "ok"])
        self.assertEqual(self.stats["dropped"], 2)

    def test_single_message_too_long(self):
        with self.assertRaisesRegex(ValueError, "needs 904 tokens and 768 fit"):
            self.run_turn(self.chat(900), [])

    def test_manual(self):
        turns = [*self.chat(50, 50, 50), dict(role="assistant", content="last")]
        state = self.run_turn(turns, ["notes"], manual=True)
        self.assertEqual(self.event["covered"], 2)
        self.assertEqual(len(state["messages"]), 2)
        # A lone or oversized last exchange is folded in as well.
        state = self.run_turn(turns[:2], ["notes"], manual=True)
        self.assertEqual((self.event["covered"], state["messages"]), (2, []))
        self.run_turn(self.chat(50, 50, 200, 200), ["notes"], manual=True)
        self.assertEqual(self.event["covered"], 4)

    def test_stop_keeps_partial_counts(self):
        msgs = self.chat(10)

        def stop(kind, **data):
            if kind == "text":
                self.cancel.set()

        cfg, self.cancel, stats = profiles.Settings(), threading.Event(), {}
        m = profiles.Local(label="Test", context=1024, output=200)
        job = dict(messages=msgs, notes="", manual=False, think=False, focus="")
        turn = context.Turn(Server(), m, cfg, job, stats, stop, self.cancel)
        with patch("langchain.chat_models.init_chat_model", Model(["a b c d"])):
            with self.assertRaises(InterruptedError):
                turn.answer(turn.fit({"messages": msgs, "notes": ""}))
        # The server never said how much the model had written.
        self.assertEqual(stats["input"], 14)
        self.assertNotIn("output", stats)
        self.assertEqual(stats["context"]["used"], 14)

    def generate(self, model, cfg, stop, send=lambda *_, **__: None, cancel=None):
        """Run the supervised path, with a loaded model that `stop` would unload."""
        runtime = inference.Runtime()
        runtime.load = lambda *_: None
        runtime.stop, runtime.call = stop, Server().call
        for key in ("window", "trained", "base", "key"):
            setattr(runtime, key, getattr(Server, key))
        cfg.models["local"] = profiles.Local(label="Test", context=1024, output=200)
        state = dict(
            provider="local",
            messages=self.chat(10),
            notes="",
            manual=False,
            think=False,
            focus="",
        )
        run = workflow.Run(cfg, runtime, {}, send, cancel or threading.Event())
        with patch("langchain.chat_models.init_chat_model", model):
            workflow.graph().invoke(state, context=run)

    def test_stop_keeps_the_model_loaded(self):
        stops, cancel = [], threading.Event()
        with self.assertRaises(InterruptedError):
            self.generate(
                Model(["a b c d"]),
                profiles.Settings(),
                lambda: stops.append(True),
                lambda kind, **_: kind == "text" and cancel.set(),
                cancel,
            )
        self.assertEqual(stops, [])

    def test_guard_says_why_it_stopped(self):
        cfg = profiles.Settings()
        for free, limit, reason in (
            (1500, 180, "only 1.5 GB of memory was free"),
            (90000, 0, "too long to respond"),
        ):
            stopped, model = threading.Event(), Model([])

            def hang(_, stopped=stopped):
                stopped.wait(5)
                raise ConnectionError("server gone")
                yield

            model.stream = hang
            with (
                self.subTest(reason),
                patch.object(inference, "RESERVE", 2100),
                patch.object(inference, "free_ram", return_value=free),
                self.assertRaisesRegex(RuntimeError, reason),
            ):
                self.generate(
                    model, cfg.model_copy(update={"firstToken": limit}), stopped.set
                )

    def test_memory_check_scales_with_the_model(self):
        with tempfile.TemporaryDirectory() as raw:
            path = Path(raw) / "model.gguf"
            path.write_bytes(b"GGUF")
            m = profiles.Local(label="Tiny", path=str(path))
            with (
                patch.object(inference, "RESERVE", 1024),
                patch.object(inference, "free_ram", return_value=1500),
                self.assertRaisesRegex(ValueError, "needs 1.6 GB .* 1.5 GB is free"),
            ):
                inference.Runtime().load(m, None, threading.Event())

    def test_hidden_reasoning(self):
        self.run_turn(self.chat(10), ["one two"])
        self.assertNotIn("reasoning", self.stats)
        with patch.object(context.Turn, "count", return_value=2):
            self.run_turn(self.chat(10), [words(40)])
        self.assertEqual(self.stats["reasoning"], 38)
        self.run_turn(self.chat(10), ["one two"], think=True)
        self.assertEqual(self.stats["reasoning"], 0)
        self.assertTrue(
            self.model.options["extra_body"]["chat_template_kwargs"]["enable_thinking"]
        )


class LedgerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = store.initdb(self.root)
        self.addCleanup(self.db.close)

    def generate(self, name, run, **req):
        cfg = profiles.Settings()
        cfg.localOnly = False
        for cli in cfg.cli.values():
            cli.enabled = True
        req = dict(
            provider=name,
            thread="t1",
            messages=[{"role": "user", "content": "hi"}],
            **req,
        )
        events = []

        @contextmanager
        def local(state, job):
            yield types.SimpleNamespace(
                fit=lambda _: None, answer=lambda _: run(job.stats)
            )

        with (
            patch.object(worker, "DATA", self.root),
            patch.object(workflow, "local", local),
            patch.object(agents, "run_cli", run),
        ):
            worker.generate(req, cfg, lambda kind, **d: events.append((kind, d)))
        return events[-1]

    def report(self, **req):
        return worker.request({"op": "usage", **req}, self.db, None)

    def test_ledger(self):
        def local(stats):
            stats.update(
                model="Test", input=10, cached=4, output=5, context={"used": 15}
            )

        def cloud(name, profile, prompt, cfg, stats, *_, scope, current, began):
            self.assertIsNone(scope)
            self.assertIsNone(current)
            stats.update(model="big", input=100, output=20, cost=0.5)

        kind, data = self.generate("local", local)
        self.assertEqual((kind, data["context"]["used"]), ("done", 15))
        self.assertEqual(data["usage"]["cached"], 4)
        self.assertEqual(self.generate("claude", cloud)[0], "done")
        total = self.report(thread="t1")
        self.assertEqual((total["requests"], total["input"]), (2, 110))
        report = self.report(days=7)
        self.assertEqual([r["model"] for r in report["rows"]], ["big", "Test"])
        self.assertEqual(report["rows"][0]["day"], report["today"])
        # Counts only. The prompt must never reach this table.
        self.assertNotIn("hi", str(self.db.execute("SELECT * FROM usage").fetchall()))

    def test_failures_count_and_setup_errors_do_not(self):
        def fails(stats):
            stats.update(model="Test", input=10)
            raise RuntimeError(inference.SLOW)

        def missing(stats):
            raise ValueError("Choose a model file")

        kind, data = self.generate("local", fails)
        self.assertEqual((kind, data["usage"]["input"]), ("error", 10))
        self.generate("local", missing)
        self.assertEqual(self.report(thread="t1")["requests"], 1)

    def test_ledger_failure_keeps_the_reply(self):
        def local(stats):
            stats["model"] = "Test"

        with patch.object(usage, "record", side_effect=sqlite3.OperationalError):
            kind, data = self.generate("local", local)
        self.assertEqual(kind, "done")
        self.assertIn("not saved", data["warning"])

    def test_each_enabled_cli_is_asked_for_its_own_limits(self):
        replies, cfg = queue.Queue(), profiles.Settings()
        answers = {
            "codex": [
                quota.SignedOut("sign in"),
                ValueError("no"),
                [("Weekly limit", "allowed", 0.5, None)],
            ],
            "claude": [
                [
                    ("Weekly limit", "allowed", 0, None),
                    ("5-hour limit", "rejected", 1, None),
                    ("Ended limit", "rejected", 1, 1),
                ]
            ],
        }

        def read(name):
            answer = answers[name].pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        def ask(name):
            now = worker.request(
                {"op": "limits", "provider": name},
                self.db,
                lambda kind, **data: replies.put((kind, data)),
            )
            return replies.get(timeout=10) if now is None else now

        def shown():
            limits = self.report(days=1)["limits"]
            return [(x["provider"], x["kind"]) for x in limits]

        self.db.execute("INSERT INTO limits VALUES('codex','Old','allowed',0.5,NULL)")
        self.db.commit()
        with (
            patch.object(worker, "DATA", self.root),
            patch.object(worker, "checked", {}),
            patch.object(worker, "current", return_value=(1, cfg)),
            patch.object(quota, "read", side_effect=read) as reads,
        ):
            for name in ("codex", "claude", "local", None):
                self.assertEqual(ask(name), {})
            for name in ("codex", "claude"):
                cfg.cli[name].enabled = True
            self.assertEqual((ask("codex"), shown()), ({}, []))
            reads.assert_not_called()
            cfg.localOnly = False
            self.assertEqual(ask("antigravity"), {})
            self.assertEqual(ask("codex"), ("error", {"message": "sign in"}))
            for _ in range(2):
                self.assertEqual(ask("codex"), ("error", {"message": "no"}))
            self.assertEqual(shown(), [("codex", "Old")])
            worker.checked.clear()
            for _ in range(2):
                self.assertEqual(ask("codex"), ("done", {}))
                self.assertEqual(ask("claude"), ("done", {}))
            self.assertEqual(
                shown(),
                [
                    ("codex", "Weekly limit"),
                    ("claude", "Weekly limit"),
                    ("claude", "5-hour limit"),
                ],
            )
            self.assertEqual(
                [x.args[0] for x in reads.call_args_list], ["codex"] * 3 + ["claude"]
            )
            cfg.cli["claude"].enabled = False
            self.assertEqual(shown(), [("codex", "Weekly limit")])

    def test_old_rows(self):
        self.db.execute(
            "INSERT INTO usage(at,provider,model,cloud,kind,thread,status,input) VALUES(1,'x','x',0,'generate','','done',5)"
        )
        self.db.commit()
        report = self.report(days=30)
        self.assertEqual(report["rows"], [])


class ReportTests(unittest.TestCase):
    """Provider reports, in the shapes their documentation publishes."""

    def read(self, name, *events, **stats):
        for e in events:
            agents.read_usage(name, e, stats)
        return stats

    def test_codex(self):
        done = {
            "type": "turn.completed",
            "usage": {
                "input_tokens": 24763,
                "cached_input_tokens": 24448,
                "output_tokens": 122,
                "reasoning_output_tokens": 64,
            },
        }
        stats = self.read("codex", done)
        # Cached input is part of the input, so it is not added again.
        self.assertEqual((stats["input"], stats["cached"]), (24763, 24448))
        self.assertEqual(stats["used"], 24885)
        tool = {"type": "item.completed", "item": {"type": "command_execution"}}
        stats = self.read("codex", tool, done)
        self.assertEqual(stats["input"], 24763)
        self.assertNotIn("used", stats)

    def test_claude(self):
        start = {"input_tokens": 10, "cache_creation_input_tokens": 200}
        stats = self.read(
            "claude",
            {"type": "system", "subtype": "init", "model": "main"},
            {
                "type": "stream_event",
                "event": {
                    "type": "message_start",
                    "message": {"usage": {**start, "cache_read_input_tokens": 3000}},
                },
            },
            {
                "type": "stream_event",
                "event": {"type": "message_delta", "usage": {"output_tokens": 40}},
            },
            {
                "type": "result",
                "total_cost_usd": 0.02,
                "modelUsage": {
                    "helper": {
                        "inputTokens": 5,
                        "outputTokens": 90,
                        "contextWindow": 1,
                    },
                    "main": {
                        "inputTokens": 10,
                        "cacheCreationInputTokens": 200,
                        "cacheReadInputTokens": 3000,
                        "outputTokens": 40,
                        "contextWindow": 200000,
                    },
                },
            },
            model="",
        )
        self.assertEqual((stats["used"], stats["window"]), (3250, 200000))
        self.assertEqual((stats["input"], stats["cached"]), (3215, 3000))
        self.assertEqual((stats["output"], stats["cost"]), (130, 0.02))

    def test_acp(self):
        def update(**u):
            return {"method": "session/update", "params": {"update": u}}

        window = update(sessionUpdate="usage_update", used=53000, size=200000)
        counts = {"totalTokens": 21000, "outputTokens": 3000, "cachedReadTokens": 12000}
        draft = update(sessionUpdate="token_usage", usage=counts)
        stats = self.read("antigravity", window, draft, draft)
        self.assertEqual((stats["used"], stats["window"]), (53000, 200000))
        self.assertEqual((stats["input"], stats["output"]), (36000, 6000))
        # The older draft put the counts on the prompt response instead.
        reply = {"id": 3, "result": {"stopReason": "end_turn", "usage": counts}}
        self.assertEqual(self.read("antigravity", reply)["input"], 18000)
        self.assertEqual(self.read("antigravity", draft, reply)["input"], 18000)

    def test_unreported_stays_unknown(self):
        for name in agents.PROGRAMS:
            stats = self.read(name, {"type": "result", "result": {}}, model="")
            self.assertNotIn("input", stats)
            self.assertFalse(stats.get("used"))
        claude = lambda **u: {"type": "result", "modelUsage": {"": u}}
        acp = lambda **u: {"result": {"usage": u}}
        for name, event, known in (
            (
                "codex",
                {"type": "turn.completed", "usage": {"input_tokens": 9}},
                {"input": 9},
            ),
            ("claude", claude(inputTokens=9), {"input": 9}),
            ("claude", claude(cacheReadInputTokens=5), {"cached": 5}),
            ("antigravity", acp(totalTokens=9), {}),
            ("antigravity", acp(outputTokens=2), {"output": 2}),
            (
                "antigravity",
                acp(inputTokens=4, cachedReadTokens=5),
                {"input": 9, "cached": 5},
            ),
        ):
            with self.subTest(name=name, event=event):
                stats = self.read(name, event, model="")
                self.assertEqual(
                    {k: stats[k] for k in usage.COUNTS if k in stats}, known
                )
                self.assertFalse(stats.get("used"))
        start = {"type": "message_start", "message": {"usage": {"output_tokens": 1}}}
        more = {"type": "message_delta", "usage": {"output_tokens": 40}}
        events = [{"type": "stream_event", "event": e} for e in (start, more)]
        self.assertFalse(self.read("claude", *events)["used"])
        self.assertIsNone(usage.number(True))
        self.assertIsNone(usage.number("12"))
        self.assertIsNone(usage.number(-1))


class DiscoveryTests(unittest.TestCase):
    def test_environment_carries_settings_but_no_keys(self):
        given = {
            "HTTPS_PROXY": "http://proxy:8080",
            "CODEX_HOME": "D:\\codex",
            "OPENAI_API_KEY": "secret",
            "ANTHROPIC_API_KEY": "secret",
        }
        with patch.dict("os.environ", given):
            passed = inference.cleanenv(agents.NETWORK)
            self.assertEqual(passed["HTTPS_PROXY"], "http://proxy:8080")
            self.assertEqual(passed["CODEX_HOME"], "D:\\codex")
            self.assertNotIn("secret", passed.values())
            # The model server and project tests get none of it.
            self.assertNotIn("HTTPS_PROXY", inference.cleanenv())

    def test_native_programs_only(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            (root / "claude.cmd").touch()
            nested = root / agents.PROGRAMS["claude"][1]
            with patch.object(agents, "folders", return_value=[root]):
                with self.assertRaises(ValueError):
                    agents.binary("claude")
                nested.parent.mkdir(parents=True)
                nested.touch()
                self.assertEqual(agents.binary("claude"), str(nested.resolve()))
            chosen = {"cli": {"claude": str(root / "claude.cmd")}}
            with patch.object(agents, "MACHINE", chosen):
                with self.assertRaises(ValueError):
                    agents.binary("claude")


if __name__ == "__main__":
    unittest.main()
