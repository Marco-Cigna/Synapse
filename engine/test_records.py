"""Run records on temporary databases, with engines that are killed while they write."""

import inspect
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

import records, store

ENGINE = Path(__file__).resolve().parent
TASK, REVIEW = "KIT-1-0000", "b" * 32
TREE, OTHER = "a" * 40, "c" * 40

# Stops during a check, or while its outcome is written, until it is killed.
CUT = """
import sys, time
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import records, store

def wait(sql):
    if sql == "COMMIT":
        print("ready", flush=True)
        time.sleep(60)

db = store.connect(Path(sys.argv[2]))
run = records.history(db, threads=["t1"])["runs"][0]["id"]
step = records.start_step(db, run, "check")
if sys.argv[3] == "action":
    wait("COMMIT")
db.execute("PRAGMA cache_size=1")
db.set_trace_callback(wait)
records.finish_step(db, step, "done", result={"tests": 3})
"""


def keep(db, *threads):
    """Store conversations, because a run needs one."""
    with db:
        db.executemany("INSERT INTO items VALUES('threads',?,'{}')", zip(threads))


class RecordTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = Path(self.enterContext(folder))
        self.db = self.open()
        keep(self.db, "shared", *(f"t{n}" for n in range(6)))

    def open(self):
        db = store.initdb(self.root)
        self.addCleanup(db.close)
        return db

    def steps(self, *columns, **owner):
        found = records.history(self.db, **owner)["runs"]
        return [tuple(s[c] for c in columns) for run in found for s in run["steps"]]

    def status(self):
        (run,) = records.history(self.db, task=TASK)["runs"]
        return run["status"]

    def test_a_run_holds_every_step_from_the_answer_to_the_branch(self):
        db = self.db
        about = dict(task=TASK, goal="Compare teas.", provider="codex", rev=4)
        limits = {"tokens": 0, "attempts": 3}
        run = records.start_run(db, "t1", **about, limits=limits)
        self.assertEqual(records.history(db, task=TASK)["runs"][0]["status"], "open")
        step = records.start_step(db, run, "answer")
        self.assertEqual(records.history(db, task=TASK)["runs"][0]["status"], "started")
        records.finish_step(db, step, "done", seconds=2.5)
        step = records.start_step(db, run, "preview")
        records.finish_step(db, step, "done", review=REVIEW, tree=TREE)
        version = dict(review=REVIEW, tree=TREE)
        for outcome, facts in (
            ("failed", dict(result={"exit": 1})),
            ("failed", dict(error=TimeoutError("Stopped after 300 s"))),
            ("stopped", {}),
            ("done", dict(result={"tests": 3})),
        ):
            step = records.start_step(db, run, "check", suite="python", **version)
            records.finish_step(db, step, outcome, **facts)
        for kind in ("approve", "apply"):
            step = records.start_step(db, run, kind, **version)
            records.finish_step(db, step, "done", **version)
        (found,) = records.history(self.open(), task=TASK)["runs"]
        self.assertEqual({k: found[k] for k in about}, about)
        self.assertEqual((found["limits"], found["status"]), (limits, "done"))
        self.assertEqual(
            self.steps("kind", "attempt", "status", "tree", task=TASK),
            [
                ("answer", 1, "done", None),
                ("preview", 1, "done", TREE),
                ("check", 1, "failed", TREE),
                ("check", 2, "failed", TREE),
                ("check", 3, "stopped", TREE),
                ("check", 4, "done", TREE),
                ("approve", 1, "done", TREE),
                ("apply", 1, "done", TREE),
            ],
        )
        self.assertEqual(
            self.steps("result", "error", task=TASK)[2:6],
            [
                ({"exit": 1}, None),
                (None, "TimeoutError"),
                (None, None),
                ({"tests": 3}, None),
            ],
        )
        for step in found["steps"]:
            self.assertGreaterEqual(step["ended"], step["started"])

    def test_reserved_estimated_and_reported_usage_stay_apart(self):
        run = records.start_run(self.db, "t1")
        kinds = "reserved", "estimated", "reported"
        before = {"input": 900, "output": 1024, "seconds": 180}
        step = records.start_step(
            self.db, run, "answer", reserved=before, estimated={"input": 700}
        )
        stats = {
            "input": 640,
            "output": 0,
            "cached": None,
            "cost": "free",
            "model": "x",
        }
        records.finish_step(self.db, step, "done", reported=stats)
        step = records.start_step(self.db, run, "answer", reserved=before)
        records.finish_step(self.db, step, "stopped", reported={})
        self.assertEqual(
            self.steps(*kinds, threads=["t1"]),
            [
                (before, {"input": 700}, {"input": 640, "output": 0}),
                (before, None, None),
            ],
        )
        # A limit that was dropped without a word would be no limit.
        for name, amount in (("token", 5), ("tokens", -1), ("tokens", "5")):
            with self.assertRaises(ValueError):
                records.start_run(self.db, "t1", limits={name: amount})
            with self.assertRaises(ValueError):
                records.start_step(self.db, run, "answer", reserved={name: amount})

    def test_a_review_has_records_before_it_has_a_task(self):
        db = self.db
        run = records.start_run(db, "t1")
        step = records.start_step(db, run, "preview")
        records.finish_step(db, step, "done", review=REVIEW, tree=TREE)
        records.approve(db, REVIEW, "patch", TREE)
        found = records.history(db, review=REVIEW)
        self.assertEqual([r["task"] for r in found["runs"]], [None])
        self.assertEqual([a["version"] for a in found["approvals"]], [TREE])
        self.assertEqual(records.history(db), {"runs": [], "approvals": []})
        # The window makes a task from the review. Its next step takes the run along.
        self.assertEqual(records.history(db, task=TASK, review=REVIEW), found)
        records.start_step(db, run, "check", task=TASK, review=REVIEW, tree=TREE)
        self.assertEqual(self.steps("kind", task=TASK), [("preview",), ("check",)])
        approvals = records.history(db, task=TASK)["approvals"]
        self.assertIsNotNone(approvals[0]["withdrawn"])
        self.assertEqual(approvals, records.history(db, review=REVIEW)["approvals"])
        step = records.start_step(db, run, "apply", task="KIT-2-0000")
        self.assertEqual(records.history(db, task="KIT-2-0000")["runs"], [])

    def test_a_run_needs_a_stored_conversation(self):
        """Nothing would delete its goal otherwise. Saving can fail, or come later."""
        for thread in (None, "unsaved"):
            with self.assertRaisesRegex(ValueError, "not been saved yet"):
                records.start_run(self.db, thread, goal="Compare teas.")
        self.assertNotIn("Compare teas.", "\n".join(self.db.iterdump()))
        keep(self.db, "unsaved")
        records.start_run(self.db, "unsaved", goal="Compare teas.")

    def test_an_interrupted_step_waits_for_the_user(self):
        db = self.db
        run = records.start_run(db, "t1", task=TASK)
        done = records.start_step(db, run, "check", suite="npm")
        records.finish_step(db, done, "done")
        cut = records.start_step(db, run, "check", suite="python")
        for _ in range(2):
            records.interrupt(db)
            self.assertEqual(
                self.steps("status", "ended", "decision", task=TASK)[1:],
                [("interrupted", None, None)],
            )
        self.assertEqual(self.status(), "interrupted")
        with self.assertRaisesRegex(ValueError, "no longer running"):
            records.finish_step(db, cut, "done")
        again = lambda: records.start_step(db, run, "check", suite="python")
        with self.assertRaisesRegex(ValueError, "whether to retry"):
            again()
        self.assertEqual(self.status(), "interrupted")
        for step in (done, 99):
            with self.assertRaisesRegex(ValueError, "Only an interrupted step"):
                records.decide(db, step, "retry")
        with self.assertRaisesRegex(ValueError, "Choose whether"):
            records.decide(db, cut, None)
        # Another action is no repetition, so it needs no decision.
        for kind, suite in (("check", "npm"), ("preview", None)):
            step = records.start_step(db, run, kind, suite=suite)
            records.finish_step(db, step, "done")
        records.decide(db, cut, "retry")
        records.finish_step(db, again(), "done")
        self.assertEqual(
            self.steps("suite", "attempt", "status", "decision", task=TASK),
            [
                ("npm", 1, "done", None),
                ("python", 1, "interrupted", "retry"),
                ("npm", 2, "done", None),
                (None, 1, "done", None),
                ("python", 2, "done", None),
            ],
        )
        self.assertEqual(self.status(), "done")

    def test_a_later_attempt_hides_no_interrupted_one(self):
        db = self.db
        run = records.start_run(db, "t1", task=TASK)
        apply = lambda: records.start_step(db, run, "apply", review=REVIEW, tree=TREE)
        cut, done = apply(), apply()
        records.finish_step(db, done, "done")
        self.assertEqual(self.status(), "started")
        records.interrupt(db)
        with self.assertRaisesRegex(ValueError, "whether to retry"):
            apply()
        records.decide(db, cut, "give up")
        self.assertEqual(self.status(), "done")
        with self.assertRaisesRegex(ValueError, "Only an interrupted"):
            records.decide(db, cut, "retry")
        records.finish_step(db, apply(), "done")
        self.assertEqual(
            self.steps("attempt", "status", "decision", task=TASK),
            [(1, "interrupted", "give up"), (2, "done", None), (3, "done", None)],
        )

    def test_checks_side_by_side_wait_only_for_their_own_decision(self):
        db = self.db
        run = records.start_run(db, "t1", task=TASK)
        check = lambda suite: records.start_step(db, run, "check", suite=suite)
        cut, done = check("python"), check("npm")
        records.finish_step(db, done, "done")
        self.assertEqual(self.status(), "started")
        records.interrupt(db)
        records.finish_step(db, check("npm"), "done")
        self.assertEqual(self.status(), "interrupted")
        with self.assertRaisesRegex(ValueError, "whether to retry"):
            check("python")
        records.decide(db, cut, "retry")
        both = check("python"), check("npm")
        records.interrupt(db)
        for step in reversed(both):
            self.assertEqual(self.status(), "interrupted")
            records.decide(db, step, "retry")
        self.assertEqual(self.status(), "open")
        for step in (check("python"), check("npm")):
            self.assertEqual(self.status(), "started")
            records.finish_step(db, step, "done")
        self.assertEqual(self.status(), "done")

    def test_the_first_outcome_stands_for_the_version_that_was_started(self):
        db = self.db
        run = records.start_run(db, "t1")
        step = records.start_step(db, run, "check", review=REVIEW, tree=TREE)
        with self.assertRaisesRegex(ValueError, "another version"):
            records.finish_step(db, step, "done", tree=OTHER)
        self.assertEqual(self.steps("status", threads=["t1"]), [("started",)])
        records.finish_step(db, step, "failed")
        for gone in (step, step + 1):
            with self.assertRaisesRegex(ValueError, "no longer running"):
                records.finish_step(db, gone, "done")
        self.assertEqual(
            self.steps("status", "tree", threads=["t1"]), [("failed", TREE)]
        )
        with self.assertRaisesRegex(ValueError, "Unknown run"):
            records.start_step(db, run + 1, "check")
        self.assertEqual(len(self.steps("id", threads=["t1"])), 1)

    def test_an_approval_is_for_one_subject_kind_and_version(self):
        brief, second = "d" * 64, "f" * 32
        for review in (REVIEW, REVIEW, second):
            records.approve(self.db, review, "patch", TREE)
        records.approve(self.db, TASK, "brief", brief)
        db = self.open()
        self.assertTrue(records.approved(db, REVIEW, "patch", TREE))
        self.assertTrue(records.approved(db, TASK, "brief", brief))
        for other in (
            (REVIEW, "patch", OTHER),
            (REVIEW, "patch", None),
            (REVIEW, "brief", TREE),
            ("e" * 32, "patch", TREE),
        ):
            self.assertFalse(records.approved(db, *other), other)
        records.withdraw(db, REVIEW, "patch")
        self.assertFalse(records.approved(db, REVIEW, "patch", TREE))
        self.assertTrue(records.approved(db, second, "patch", TREE))
        self.assertTrue(records.approved(db, TASK, "brief", brief))
        records.approve(db, REVIEW, "patch", TREE)
        self.assertTrue(records.approved(self.db, REVIEW, "patch", TREE))
        kept = records.history(db, review=REVIEW)["approvals"]
        self.assertEqual([bool(a["withdrawn"]) for a in kept], [True, False])

    def test_a_killed_engine_leaves_exactly_one_step_interrupted(self):
        run = records.start_run(self.db, "t1", goal="Compare teas. " * 20000)
        step = records.start_step(self.db, run, "preview")
        records.finish_step(self.db, step, "done", review=REVIEW, tree=TREE)
        file = self.root / store.NAME
        for turn, moment in enumerate(("action", "outcome"), 1):
            with self.subTest(moment=moment):
                command = [sys.executable, "-I", "-c", CUT, ENGINE, self.root, moment]
                with subprocess.Popen(command, stdout=subprocess.PIPE) as engine:
                    self.assertEqual(engine.stdout.readline().strip(), b"ready")
                    engine.kill()
                # The second one had begun to overwrite the database.
                torn = file.with_name(store.NAME + "-journal").exists()
                self.assertEqual(torn, moment == "outcome")
                self.db = self.open()
                before = self.steps("kind", "status", threads=["t1"])
                self.assertEqual(before[-1], ("check", "started"))
                records.interrupt(self.db)
                after = self.steps("kind", "status", threads=["t1"])
                self.assertEqual(after, [*before[:-1], ("check", "interrupted")])
                self.assertEqual(after[0], ("preview", "done"))
                self.assertEqual(len(after), 1 + turn)
                (kept,) = records.history(self.db, threads=["t1"])["runs"]
                self.assertEqual(kept["goal"], "Compare teas. " * 20000)
                check = self.db.execute("PRAGMA integrity_check").fetchone()
                self.assertEqual(check, ("ok",))
                records.decide(self.db, kept["steps"][-1]["id"], "retry")

    def test_threads_neither_lose_nor_mix_records(self):
        shared, turns = records.start_run(self.db, "shared"), 5
        together = threading.Barrier(6, timeout=30)

        def work(n):
            with closing(store.connect(self.root)) as db:
                for turn in range(turns):
                    run = records.start_run(db, f"t{n}", goal=f"Goal {n}-{turn}")
                    step = records.start_step(db, run, "answer")
                    counts = {"input": n, "output": turn}
                    records.finish_step(db, step, "done", reported=counts)
                    together.wait()
                    step = records.start_step(db, shared, "check")
                    records.finish_step(db, step, "done", result={"tests": n})
                    records.approve(db, f"t{n}", "brief", f"{turn:040x}")

        with ThreadPoolExecutor(6) as pool:
            list(pool.map(work, range(6)))
        for n in range(6):
            found = records.history(self.db, threads=[f"t{n}"])
            self.assertEqual(
                [
                    (r["goal"], [s["reported"] for s in r["steps"]])
                    for r in found["runs"]
                ],
                [(f"Goal {n}-{t}", [{"input": n, "output": t}]) for t in range(turns)],
            )
            self.assertEqual(len(found["approvals"]), turns)
        checks = self.steps("attempt", "status", "result", threads=["shared"])
        self.assertEqual([c[0] for c in checks], list(range(1, 6 * turns + 1)))
        self.assertEqual({c[1] for c in checks}, {"done"})
        self.assertEqual(
            sorted(c[2]["tests"] for c in checks), sorted([*range(6)] * turns)
        )

    def test_words_of_a_newer_synapse_are_listed_and_left_alone(self):
        db = self.db
        run = records.start_run(db, "t1")
        for kind, status in (("review", "waiting"), ("setup", "started")):
            with db:
                db.execute(
                    """INSERT INTO steps(run,kind,attempt,status,started,reported)
                    VALUES(?,?,1,?,1,'{"audio": 5}')""",
                    (run, kind, status),
                )
        with db:
            db.execute("UPDATE runs SET status='paused'")
            db.execute(
                """INSERT INTO approvals(subject,kind,version,approved)
                VALUES('t1','access',?,1)""",
                (TREE,),
            )
        records.interrupt(db)
        self.assertEqual(
            self.steps("kind", "status", "reported", threads=["t1"]),
            [
                ("review", "waiting", {"audio": 5}),
                ("setup", "interrupted", {"audio": 5}),
            ],
        )
        found = records.history(db, threads=["t1"])["approvals"]
        self.assertEqual([a["kind"] for a in found], ["access"])
        self.assertFalse(records.approved(db, "t1", "brief", TREE))


class ContentTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        store.upgrade(self.db)
        keep(self.db, "t1")

    def test_only_a_goal_takes_text(self):
        """Tries to get text into every argument of every function, also of later ones."""
        db = self.db
        reply = "Here is the patch you asked for."
        session = "019b52c4-7c1e-7d50-9b1c-2f6d8a4e5b10"
        texts = reply, session, "yes", "API_KEY=not-a-real-key", "C:\\Users\\someone\n"
        ids = {"task", "provider", "subject"}

        def step(cut=False):
            found = records.start_step(db, records.start_run(db, "t1"), "check")
            if cut:
                records.interrupt(db)
            return found

        approval = {"subject": REVIEW, "kind": "patch"}
        calls = {
            "start_run": lambda: {"thread": "t1"},
            "set_limits": lambda: {"run": records.start_run(db, "t1"), "limits": {}},
            "pause": lambda: {"run": records.start_run(db, "t1")},
            "start_step": lambda: {
                "run": records.start_run(db, "t1"),
                "kind": "check",
            },
            "extend_step": lambda: {"step": step(), "more": {"input": 1}},
            "finish_step": lambda: {"step": step(), "status": "failed"},
            "finish_apply": lambda: {
                "step": records.start_step(db, records.start_run(db, "t1"), "apply"),
                "tree": TREE,
            },
            "interrupt": dict,
            "decide": lambda: {"step": step(cut=True), "decision": "retry"},
            "approve": lambda: {**approval, "version": TREE},
            "withdraw": lambda: approval,
        }
        helpers = {
            "writing",
            "insert",
            "settle",
            "approved",
            "passed",
            "history",
            "interruptions",
            "unfinished_applies",
            "retry_preview",
        }
        found = {
            name: inspect.signature(function).parameters
            for name, function in inspect.getmembers(records, inspect.isfunction)
            if "db" in inspect.signature(function).parameters
        }
        reading = {"with_steps", "task_runs", "recent"}
        self.assertEqual(set(found), {*calls, *helpers, *reading})
        for name, good in calls.items():
            function = getattr(records, name)
            with db:
                function(db, **good())
            for argument in set(found[name]) - {"db", "goal"}:
                for text in texts:
                    if argument in ids and re.fullmatch(r"[\w-]+", text):
                        continue
                    for value in (
                        text,
                        ValueError(text),
                        {text: 1},
                        {"input": text},
                        {"tests": text},
                    ):
                        try:
                            function(db, **{**good(), argument: value})
                        except (AttributeError, TypeError, ValueError, sqlite3.Error):
                            pass
        records.start_run(db, "t1", goal="Compare teas.")
        stored = "\n".join(db.iterdump())
        self.assertIn("Compare teas.", stored)
        for text in texts:
            self.assertNotIn(text.strip(), stored)

    def test_every_other_column_holds_ids_hashes_words_or_numbers(self):
        for table in ("runs", "steps", "approvals"):
            for _, name, kind, *_ in self.db.execute(f"PRAGMA table_info({table})"):
                if kind == "TEXT" and name not in ("goal", "error"):
                    self.assertIn(name, {*records.FORMS, *records.NUMBERS}, table)

    def test_no_other_module_writes_records(self):
        change = re.compile(r"\b(INTO|UPDATE|FROM|TABLE|ON)\s+(runs|steps|approvals)\b")
        for file in ENGINE.glob("*.py"):
            if file.name != "records.py" and not file.name.startswith("test_"):
                self.assertIsNone(change.search(file.read_text("utf8")), file.name)


if __name__ == "__main__":
    unittest.main()
