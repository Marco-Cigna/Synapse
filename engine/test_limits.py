"""Limits on temporary databases, with the offline stand-ins for every provider."""

import random
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import codex_stream, context, limits, records, store
import test_context, test_sessions
from test_records import keep

ENGINE = Path(__file__).resolve().parent
TASK, OTHER = "KIT-1-0000", "KIT-2-0000"
FIGURE = {"input": 4000, "output": 1000}
FAR = 10**12

# Reserves for an answer and waits until it is killed.
CUT = """
import sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import limits, store

db = store.connect(Path(sys.argv[2]))
held = {"input": 300, "output": 100, "seconds": 60}
limits.start_step(db, int(sys.argv[3]), "answer", reserved=held)
print("ready", flush=True)
time.sleep(60)
"""


class LimitCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = Path(self.enterContext(folder))
        self.db = self.open()
        keep(self.db, "t1")

    def open(self):
        db = store.initdb(self.root)
        self.addCleanup(db.close)
        return db

    def run_with(self, provider="codex", task=TASK, **allowed):
        about = dict(task=task, provider=provider, limits=allowed)
        return records.start_run(self.db, "t1", **about)

    def start(self, run, kind="answer", **about):
        return limits.start_step(self.db, run, kind, **about)

    def finish(self, step, status="done", **facts):
        records.finish_step(self.db, step, status, **facts)

    def reasons(self, run, kind="answer", **about):
        with self.assertRaises(limits.Paused) as refused:
            self.start(run, kind, **about)
        return refused.exception.reasons

    def used(self, run, name="tokens", **about):
        """What counts already, from the refusal of a step that asks for far too much."""
        about["reserved"] = {"input": FAR, "output": FAR, "seconds": FAR}
        found = self.reasons(run, **about)
        (reason,) = [x for x in found if x["limit"] == name]
        return reason["used"]

    def status(self, run):
        (found,) = [x for x in records.task_runs(self.db, run) if x["id"] == run]
        return found["status"]


class RuleTests(LimitCase):
    def test_every_kind_of_step_says_what_it_uses(self):
        self.assertEqual(set(limits.USES), set(records.FORMS["kind"].split("|")))

    def test_a_limit_can_be_absent_zero_or_already_passed(self):
        run = self.run_with()
        for _ in range(2):
            self.finish(self.start(run), reported={"input": 60, "output": 40})
        exact = {"input": 30, "output": 20}
        for allowed, fits in ((0, False), (150, False), (249, False), (250, True)):
            with self.subTest(allowed=allowed):
                records.set_limits(self.db, run, {"tokens": allowed})
                if fits:
                    self.finish(self.start(run, reserved=exact), "stopped")
                    continue
                (reason,) = self.reasons(run, reserved=exact)
                self.assertEqual(
                    (reason["allowed"], reason["used"], reason["needs"]),
                    (allowed, 200, 50),
                )
        records.set_limits(self.db, run, None)
        self.start(run)

    def test_zero_stops_every_step_that_uses_any(self):
        blocked = {
            "tokens": {"answer"},
            "seconds": {"answer", "preview", "check"},
            "attempts": {"answer", "preview", "check"},
        }
        nothing = {"input": 0, "output": 0, "seconds": 0}
        for name, kinds in blocked.items():
            run = self.run_with(**{name: 0})
            for kind in limits.USES:
                with self.subTest(limit=name, kind=kind):
                    if kind in kinds:
                        (reason,) = self.reasons(run, kind, reserved=nothing)
                        self.assertEqual((reason["used"], reason["needs"]), (0, 1))
                    else:
                        self.finish(self.start(run, kind, reserved=nothing))

    def test_a_limit_nobody_can_read_is_refused(self):
        run = self.run_with()
        for wrong in ({"token": 5}, {"tokens": None}, {"tokens": -1}, {"tokens": "5"}):
            for scope in ("per_task", "per_agent"):
                for kind in ("answer", "check"):
                    with self.assertRaisesRegex(ValueError, "Unexpected amount"):
                        self.start(run, kind, **{scope: wrong})
            with self.assertRaisesRegex(ValueError, "Unexpected amount"):
                records.set_limits(self.db, run, wrong)
            with self.assertRaisesRegex(ValueError, "Unexpected amount"):
                self.start(run, estimated=wrong)
        with self.db:
            self.db.execute("""UPDATE runs SET limits='{"cost": 5}'""")
        with self.assertRaisesRegex(ValueError, "Unexpected amount"):
            self.start(run)
        for unknown in (self.start, lambda run: records.set_limits(self.db, run, {})):
            with self.assertRaisesRegex(ValueError, "Unknown run"):
                unknown(run + 1)
        self.assertEqual(records.task_runs(self.db, run)[0]["steps"], [])

    def test_the_first_step_of_an_agent_has_no_basis(self):
        run = self.run_with(tokens=50_000)
        (reason,) = self.reasons(run)
        self.assertIsNone(reason["needs"])
        # Another agent, another kind, a stopped answer and an empty report are no basis.
        self.finish(
            self.start(self.run_with("claude")), reported={"input": 9, "output": 9}
        )
        free = self.run_with()
        self.finish(self.start(free, "check"), seconds=5)
        self.finish(self.start(free), "stopped", reported={"input": 9, "output": 9})
        self.finish(self.start(free), reported={"input": 0, "output": 0})
        self.assertIsNone(self.reasons(run)[0]["needs"])
        self.finish(self.start(run, estimated=FIGURE))
        self.assertEqual(self.used(run), 5000)

    def test_an_estimate_is_the_most_of_recent_steps(self):
        free = self.run_with(task=OTHER)
        for n in (900, *range(100, 120)):
            facts = dict(seconds=n / 10, reported={"input": n, "output": 200 - n % 100})
            self.finish(self.start(free), **facts)
        run = self.run_with(tokens=318, seconds=11)
        for figure, needs in ((None, 319), ({"input": 5}, 319), ({"input": 800}, 1000)):
            tokens, seconds = self.reasons(run, estimated=figure)
            self.assertEqual((tokens["needs"], tokens["estimated"]), (needs, True))
            self.assertEqual((seconds["needs"], seconds["estimated"]), (11.9, True))
        # What the caller makes sure of needs no estimate.
        tight = {"input": 200, "output": 119}
        (tokens, _) = self.reasons(run, reserved=tight)
        self.assertEqual((tokens["needs"], tokens["estimated"]), (319, False))
        records.set_limits(self.db, run, {"tokens": 319, "seconds": 12})
        self.start(run)
        (step,) = records.task_runs(self.db, run)[0]["steps"]
        self.assertEqual(
            (step["reserved"], step["estimated"]),
            (None, {"input": 119, "output": 200, "seconds": 11.9}),
        )
        # A slow test suite says nothing about a quick one.
        for suite, seconds in (("gradle", 90), ("python", 5)):
            self.finish(self.start(free, "check", suite=suite), seconds=seconds)
        records.set_limits(self.db, run, {"seconds": 0})
        (reason,) = self.reasons(run, "check", suite="python")
        self.assertEqual(reason["needs"], 5)

    def test_a_running_step_can_reserve_more(self):
        run, budget = self.run_with(), {"tokens": 5100}
        step = self.start(run, estimated=FIGURE)
        for scope in ("per_task", "per_agent"):
            with self.assertRaisesRegex(
                limits.Paused, "5,000 used or reserved, .* 101"
            ):
                limits.extend(self.db, step, input=101, **{scope: budget})
        both = dict(per_task=budget, per_agent=budget)
        limits.extend(self.db, step, input=60, output=40, **both)
        for scope in both:
            self.assertEqual(self.used(run, **{scope: budget}), 5100)
        self.finish(step, "stopped")
        with self.assertRaisesRegex(ValueError, "no longer running"):
            limits.extend(self.db, step, input=1)

    def test_only_a_finished_step_gives_back_what_it_did_not_use(self):
        held = {"input": 300, "output": 100}
        part = {"input": 200, "output": 10}
        for status, reported, counts in (
            ("done", part, 210),
            ("done", {"input": 200, "output": 0}, 200),
            ("done", {"input": 500, "output": 100}, 600),
            ("done", None, 400),
            ("done", {"input": 0, "output": 0}, 400),
            ("done", {"input": 200}, 300),
            ("done", {"output": 10}, 400),
            ("stopped", part, 400),
            ("stopped", {"input": 500}, 600),
            ("failed", part, 400),
            ("paused", part, 400),
        ):
            with self.subTest(status=status, reported=reported):
                run = self.run_with(task=None, tokens=1000)
                step = self.start(run, reserved=held)
                self.assertEqual(self.used(run), 400)
                self.finish(step, status, reported=reported)
                self.assertEqual(self.used(run), counts)
                # A report that comes late changes nothing.
                with self.assertRaisesRegex(ValueError, "no longer running"):
                    self.finish(step, reported={"input": 1, "output": 1})
                self.assertEqual(self.used(run), counts)

    def test_an_unknown_amount_stays_unknown(self):
        run = self.run_with()
        step = self.start(run)
        limits.extend(self.db, step, input=5, output=5)
        records.set_limits(self.db, run, {"tokens": 1000, "seconds": 1000})
        for reported in (None, {"input": 9, "output": 9}):
            for reason in self.reasons(run, reserved={**FIGURE, "seconds": 1}):
                self.assertIsNone(reason["used"])
            with self.assertRaises(limits.Paused):
                limits.extend(self.db, step, input=1)
            self.finish(step, "failed", reported=reported)
            records.set_limits(self.db, run, None)
            step = self.start(run)
            records.set_limits(self.db, run, {"tokens": 1000, "seconds": 1000})
        with self.db:
            self.db.execute("UPDATE steps SET kind='review',status='done',seconds=1")
        self.assertIsNone(self.used(run))

    def test_measured_time_counts_for_every_step_of_the_run(self):
        run = self.run_with(seconds=100)
        self.finish(self.start(run, "preview", reserved={"seconds": 60}), seconds=2.5)
        check = dict(reserved={"seconds": 40}, suite="python")
        self.finish(self.start(run, "check", **check), "failed", seconds=30)
        self.finish(self.start(run, reserved={"seconds": 60}), "stopped", seconds=50)
        self.assertEqual(self.used(run, "seconds"), 82.5)
        self.assertEqual(self.reasons(run, "check", **check)[0]["used"], 82.5)
        self.start(run, "check", reserved={"seconds": 17.5})

    def test_attempts_count_for_the_same_action(self):
        run = self.run_with(attempts=2)
        for kind, suite in (("answer", None), ("check", "python"), ("check", "npm")):
            for status in ("failed", "paused", "stopped"):
                self.finish(self.start(run, kind, suite=suite), status)
            (reason,) = self.reasons(run, kind, suite=suite)
            self.assertEqual((reason["used"], reason["needs"]), (2, 1))
        for _ in range(3):
            self.finish(self.start(run, "apply"), "failed")

    def test_each_scope_counts_its_own_steps(self):
        spent = {"input": 60, "output": 40}
        first, second = self.run_with(), self.run_with("claude")
        elsewhere = self.run_with(task=OTHER)
        for run in (first, first, second, elsewhere):
            self.finish(self.start(run), seconds=1, reported=spent)
            step = self.start(run, "check", reserved={"seconds": 10})
            self.finish(step, seconds=10)
        nothing = {"tokens": 0, "seconds": 0, "attempts": 0}
        run = self.run_with(**nothing)
        needs = {"seconds": 1, **spent}
        found = self.reasons(run, per_task=nothing, per_agent=nothing, reserved=needs)
        counts = {"run": (0, 0, 0), "task": (300, 33, 3), "agent": (200, 2, 2)}
        self.assertEqual(
            [(x["scope"], x["limit"], x["used"]) for x in found],
            [(scope, *x) for scope in counts for x in zip(nothing, counts[scope])],
        )
        # A check is not the work of an agent.
        self.finish(
            self.start(second, "check", per_agent=nothing, reserved={"seconds": 1})
        )

    def test_a_run_counts_for_the_task_that_it_joins(self):
        spent = dict(reported={"input": 60, "output": 40})
        self.finish(self.start(self.run_with()), **spent)
        run = self.run_with(task=None)
        self.finish(self.start(run), **spent)
        budget = dict(per_task={"tokens": 250})
        self.assertEqual(self.used(run, **budget), 100)
        self.assertEqual(self.used(run, task=TASK, **budget), 200)
        fits = {"input": 25, "output": 25}
        self.finish(self.start(run, task=TASK, reserved=fits, **budget), "stopped")
        # It has joined by now, so another task cannot take it over.
        self.assertEqual(self.used(run, task=OTHER, **budget), 250)

    def test_a_pause_waits_for_the_user_and_survives_a_restart(self):
        run = self.run_with(tokens=100)
        step = self.start(run, "check")
        self.reasons(run, reserved=FIGURE)
        self.assertEqual(self.status(run), "started")
        records.interrupt(self.db)
        self.reasons(run, reserved=FIGURE)
        self.assertEqual(self.status(run), "interrupted")
        records.decide(self.db, step, "give up")
        self.reasons(run, reserved=FIGURE)
        self.db = self.open()
        records.interrupt(self.db)
        self.assertEqual(self.status(run), "paused")
        self.assertEqual(len(records.task_runs(self.db, run)[0]["steps"]), 1)
        records.set_limits(self.db, run, {"tokens": 5000})
        self.finish(self.start(run, reserved=FIGURE), "paused")
        self.assertEqual(self.status(run), "paused")

    def test_the_reason_is_in_words(self):
        cases = {
            ("run", "tokens", 50000, 46200, 8192, False): (
                "The limit for this run is 50,000 tokens: 46,200 used or reserved, "
                "and the next step could need 8,192."
            ),
            ("task", "tokens", 50000, 0, 61999, True): (
                "The limit for this task is 50,000 tokens: 0 used or reserved, "
                "and the next step could need about 61,999."
            ),
            ("agent", "seconds", 600, 412.3, 300, False): (
                "The limit for this agent is 10 minutes: 6.87 used or reserved, "
                "and the next step could need 5."
            ),
            ("run", "attempts", 1, 1, 1, False): (
                "The limit for this run is 1 attempt: 1 used."
            ),
            ("run", "tokens", 0, 0, 1, False): (
                "The limit for this run is 0 tokens: 0 used or reserved."
            ),
            ("run", "seconds", 60, None, 5, False): (
                "The limit for this run is 1 minute, "
                "but how much is already used is not known."
            ),
            ("run", "tokens", 1000, 0, None, False): (
                "The limit for this run is 1,000 tokens, "
                "but how much the next step needs is not known."
            ),
        }
        names = ("scope", "limit", "allowed", "used", "needs", "estimated")
        reasons = [dict(zip(names, case)) for case in cases]
        self.assertEqual([limits.in_words(x) for x in reasons], [*cases.values()])
        self.assertEqual(
            str(limits.Paused(reasons[3:5])), " ".join([*cases.values()][3:5])
        )


class ProviderTests(LimitCase):
    def cli(self):
        fixture = test_sessions.SessionTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        return fixture

    def answer(self, cli, run, name, *prompt, status="done", **turn):
        """One reply, and what it counts for once its report is in."""
        before = self.used(run)
        step = self.start(run, estimated=FIGURE)
        parts, stats = cli.turn(name, *prompt, **turn)
        self.assertEqual(self.used(run), before + 5000)
        self.finish(step, status, seconds=1, reported=stats)
        return "".join(parts), self.used(run) - before

    def test_each_cli_counts_what_it_reports_and_not_twice(self):
        cli = self.cli()
        prefix = "Earlier in this conversation:\n\nUser: test\n\nAssistant: 1-test"
        following = (prefix + "\n\nCurrent message:\n\nnext", "next")
        # Codex sends a growing count twice in a turn, Claude Code one for both turns.
        for name, counts, again, reply in (
            ("codex", 7, (), "onetwo"),
            ("claude", 13, following, "2-next"),
            ("antigravity", 12, (), "response"),
        ):
            with self.subTest(provider=name):
                run = self.run_with(name, tokens=20_000)
                self.assertEqual(self.answer(cli, run, name)[1], counts)
                self.assertEqual(self.answer(cli, run, name, *again), (reply, counts))

    def test_a_cli_that_was_stopped_or_reports_nothing_keeps_its_reservation(self):
        for name, script, part in (
            ("codex", "CODEX", ("[1,2]", "[]")),
            ("claude", "CLAUDE", ("modelUsage={", "ignored={")),
            ("antigravity", "FAKE", ('"totalTokens":12,"outputTokens":2', "")),
        ):
            with self.subTest(provider=name):
                run = self.run_with(name, tokens=20_000)
                stop = dict(status="stopped", on_text=lambda stop: stop.set())
                self.assertEqual(self.answer(self.cli(), run, name, **stop)[1], 5000)
                silent = getattr(test_sessions, script).replace(*part)
                self.assertNotEqual(silent, getattr(test_sessions, script))
                with patch.object(test_sessions, script, silent):
                    cli = self.cli()
                    if name == "codex":
                        command = [sys.executable, "-I", "-u", "-c", silent]
                        cli.enterContext(
                            patch.object(codex_stream, "command", return_value=command)
                        )
                    self.assertEqual(self.answer(cli, run, name)[1], 5000)

    def local(self, run, sizes, replies, **turn):
        """The engine reserves for each model call, where Turn.ask() begins."""
        fixture = test_context.ContextTests()
        ask, step = context.Turn.ask, None

        def reserve_and_ask(turn, messages, size, cap, *rest, **options):
            limits.extend(self.db, step, input=size, output=cap)
            return ask(turn, messages, size, cap, *rest, **options)

        step = self.start(run, reserved={"input": 0, "output": 0})
        status = "done"
        try:
            with patch.object(context.Turn, "ask", reserve_and_ask):
                fixture.run_turn(fixture.chat(*sizes), replies, **turn)
        except limits.Paused as e:
            status, fixture.reason = "paused", e.reasons[0]
        self.finish(step, status, seconds=1, reported=fixture.stats)
        return fixture, status

    def test_a_local_model_is_bounded_before_each_call(self):
        # The prompt has 14 tokens and the reply up to 200. The server reports 100 and 2.
        run = self.run_with("local", tokens=213)
        fixture, status = self.local(run, [10], ["fine thanks"])
        self.assertEqual((status, fixture.model.asked), ("paused", []))
        self.assertEqual((fixture.reason["used"], fixture.reason["needs"]), (0, 214))
        self.assertFalse(fixture.reason["estimated"])
        self.assertEqual((self.status(run), self.used(run)), ("paused", 0))
        records.set_limits(self.db, run, {"tokens": 214})
        self.assertEqual(self.local(run, [10], ["fine thanks"])[1], "done")
        self.assertEqual(self.used(run), 102)

    def test_a_long_local_turn_pauses_between_its_calls(self):
        sizes, replies = (300, 300, 100, 60, 40), ["the notes", "ok"]
        free = self.run_with("local")
        fixture, status = self.local(free, sizes, replies)
        self.assertEqual((status, len(fixture.model.asked)), ("done", 2))
        (step,) = records.task_runs(self.db, free)[0]["steps"]
        both = step["reserved"]["input"] + step["reserved"]["output"]
        self.assertEqual(step["reported"]["input"] + step["reported"]["output"], 203)
        run = self.run_with("local", tokens=both - 1)
        fixture, status = self.local(run, sizes, list(replies))
        self.assertEqual((status, len(fixture.model.asked)), ("paused", 1))
        self.assertEqual(fixture.reason["used"] + fixture.reason["needs"], both)
        self.assertEqual(self.used(run), fixture.reason["used"])

    def test_a_stopped_local_reply_counts_as_long_as_it_could_be(self):
        run = self.run_with("local", tokens=1000)
        step = self.start(run, reserved={"input": 0, "output": 0})
        limits.extend(self.db, step, input=14, output=200)
        self.finish(step, "stopped", reported={"input": 14})
        self.assertEqual(self.used(run), 214)


class SafetyTests(LimitCase):
    def test_steps_that_start_together_share_one_budget(self):
        held = {"input": 6, "output": 4, "seconds": 10}
        together = threading.Barrier(6, timeout=30)

        def work(run, shared):
            with closing(store.connect(self.root)) as db:
                together.wait()
                try:
                    limits.start_step(db, run, "answer", reserved=held, **shared)
                except limits.Paused:
                    return 0
                return 1

        for name in records.LIMITS:
            budget = {name: 3 if name == "attempts" else 30}
            for scope in ("run", "task", "agent") * 2:
                task = f"task-{records.start_run(self.db, 't1')}"
                if scope == "run":
                    runs, shared = [self.run_with(task=task, **budget)] * 6, {}
                else:
                    runs = [self.run_with(task=task) for _ in range(6)]
                    shared = {f"per_{scope}": budget}
                with self.subTest(limit=name, scope=scope):
                    with ThreadPoolExecutor(6) as pool:
                        started = pool.map(work, runs, [shared] * 6)
                        self.assertEqual(sum(started), 3)

    def test_a_running_step_and_a_new_one_share_one_budget(self):
        for turn in range(6):
            run = self.run_with(task=None, tokens=100)
            step = self.start(run, reserved={"input": 40, "output": 20})
            together = threading.Barrier(2, timeout=30)

            def work(more):
                with closing(store.connect(self.root)) as db:
                    held = {"input": 30, "output": 10}
                    together.wait()
                    try:
                        if more:
                            limits.extend(db, step, **held)
                        else:
                            limits.start_step(db, run, "answer", reserved=held)
                    except limits.Paused:
                        return 0
                    return 1

            with ThreadPoolExecutor(2) as pool:
                self.assertEqual(sum(pool.map(work, (True, False))), 1)
            self.assertEqual(self.used(run), 100)

    def test_a_killed_engine_and_a_retry_give_nothing_back(self):
        run = self.run_with(tokens=1000, seconds=150, attempts=2)
        for turn in (1, 2):
            command = [sys.executable, "-I", "-c", CUT, ENGINE, self.root, str(run)]
            with subprocess.Popen(command, stdout=subprocess.PIPE) as engine:
                self.assertEqual(engine.stdout.readline().strip(), b"ready")
                engine.kill()
            self.db = self.open()
            records.interrupt(self.db)
            step = records.task_runs(self.db, run)[0]["steps"][-1]["id"]
            for decision in ("give up", "retry"):
                records.decide(self.db, step, decision)
                if decision == "give up":
                    with self.assertRaisesRegex(ValueError, "whether to retry"):
                        self.start(run)
            self.assertEqual(self.used(run), 400 * turn)
            self.assertEqual(self.used(run, "seconds"), 60 * turn)
        self.assertIn("attempts", {x["limit"] for x in self.reasons(run)})

    def test_nothing_but_a_report_or_the_user_gives_anything_back(self):
        """Random work with restarts, retries and a clock that jumps both ways."""
        chance, clock = random.Random(5), [1_800_000_000]
        run, running, moves = self.run_with(tokens=10**6, seconds=10**6), [], set()
        with patch("time.time", lambda: clock[0]):
            for _ in range(150):
                before = self.used(run), self.used(run, "seconds")
                move = chance.choice(("start", "extend", "end", "restart", "clock"))
                gives = set()
                if move == "start":
                    held = {name: chance.randrange(500) for name in FIGURE}
                    running.append(self.start(run, reserved={"seconds": 9, **held}))
                elif move == "extend" and running:
                    limits.extend(self.db, running[-1], output=chance.randrange(50))
                elif move == "end" and running:
                    status = chance.choice(("done", "failed", "stopped", "paused"))
                    reported = {"input": 3, "output": chance.randrange(500)}
                    step = running.pop(chance.randrange(len(running)))
                    self.finish(step, status, seconds=4, reported=reported)
                    gives = {"seconds", *(["tokens"] if status == "done" else [])}
                elif move == "restart":
                    self.db.close()
                    self.db = self.open()
                    records.interrupt(self.db)
                    while running:
                        records.decide(self.db, running.pop(), "retry")
                elif move == "clock":
                    clock[0] += chance.choice((-(10**8), 10**8))
                after = self.used(run), self.used(run, "seconds")
                for name, old, new in zip(("tokens", "seconds"), before, after):
                    if name not in gives:
                        self.assertGreaterEqual(new, old, move)
                moves.add(move)
        self.assertEqual(len(moves), 5)


if __name__ == "__main__":
    unittest.main()
