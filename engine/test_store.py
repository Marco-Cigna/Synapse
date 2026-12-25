"""Database versions, deleting and exporting, on temporary copies of a 0.1 database."""

import csv
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch

from pydantic import ValidationError

import profiles, records, review, store, usage, worker

ENGINE = Path(__file__).resolve().parent
RELEASE = (ENGINE / "test_release_0_1.sql").read_text("utf8")
NONE = {kind: [] for kind in store.COLLECTIONS}
LATEST = max(store.STEPS)


class StoreTests(unittest.TestCase):
    def setUp(self):
        # Git marks its object files read-only, which would stop a plain clean-up.
        self.root = Path(
            self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=True))
        )
        with closing(sqlite3.connect(self.root / store.NAME)) as db:
            db.executescript(RELEASE)
        self.enterContext(patch.object(review, "DATA", self.root))

    def open(self):
        db = store.initdb(self.root)
        self.addCleanup(db.close)
        return db

    def version(self, name=store.NAME):
        with closing(sqlite3.connect(self.root / name)) as db:
            return db.execute("PRAGMA user_version").fetchone()[0]

    def ask(self, op, db, **req):
        return worker.request({"op": op, **req}, db, None)

    def text(self):
        """Everything in the data folder, as anyone reading the disk would see it."""
        files = [p for p in self.root.rglob("*") if p.is_file()]
        return b"".join(p.read_bytes() for p in files)

    def step(self, *statements, number=LATEST + 1):
        steps = {**store.STEPS, number: statements}
        return patch.object(store, "STEPS", steps)

    def before_records(self):
        """The version that knew nothing about run records."""
        return patch.object(store, "STEPS", {100: store.STEPS[100]})

    def record(self, db, thread, goal, task=None):
        """A run with a passed check and an approval. Returns its review."""
        key, tree = uuid.uuid4().hex, "a" * 40
        run = records.start_run(db, thread, task=task, goal=goal)
        step = records.start_step(db, run, "preview")
        records.finish_step(db, step, "done", review=key, tree=tree)
        step = records.start_step(db, run, "check", review=key, tree=tree)
        records.finish_step(db, step, "done", result={"tests": 1})
        records.approve(db, key, "patch", tree)
        return key


class VersionTests(StoreTests):
    def test_a_0_1_database_is_copied_then_brought_up_to_date(self):
        db = self.open()
        state = self.ask("init", db)
        titles = [t["title"] for t in state["workspace"]["threads"]]
        self.assertEqual(titles, ["Packing list", "Tea notes"])
        self.assertEqual(state["workspace"]["tasks"][0]["title"], "Compare teas")
        self.assertEqual(state["settings"]["instructions"], "Answer briefly.")
        self.assertFalse(state["settings"]["cli"]["codex"]["keepWarm"])
        self.assertEqual((self.version(), self.version(store.PREVIOUS)), (LATEST, 0))
        copy = self.root / store.PREVIOUS
        copy.write_bytes(b"kept")
        self.open()
        self.assertEqual(copy.read_bytes(), b"kept")

    def test_a_new_database_needs_no_copy(self):
        folder = self.root / "new"
        store.initdb(folder).close()
        self.assertEqual([p.name for p in folder.iterdir()], [store.NAME])

    def test_a_failed_update_changes_nothing(self):
        self.open().close()
        before = (self.root / store.NAME).read_bytes()
        with self.step("ALTER TABLE usage ADD COLUMN note TEXT", "no such statement"):
            with self.assertRaises(sqlite3.Error):
                self.open()
        self.assertEqual((self.root / store.NAME).read_bytes(), before)
        with patch.object(store.os, "replace", side_effect=OSError("disk full")):
            with self.step("ALTER TABLE usage ADD COLUMN note TEXT"):
                with self.assertRaises(OSError):
                    self.open()
        self.assertEqual((self.root / store.NAME).read_bytes(), before)
        self.assertFalse(list(self.root.glob("*.part")))

    def test_an_older_synapse_opens_a_newer_version_of_the_same_format(self):
        tables = "usage", "limits", "items", "profiles", "workspace"
        tables += "runs", "steps", "approvals"
        with self.step(*(f"ALTER TABLE {t} ADD COLUMN note TEXT" for t in tables)):
            self.open().close()
        newer = LATEST + 1, 0
        self.assertEqual((self.version(), self.version(store.PREVIOUS)), newer)
        db = self.open()
        state = self.ask("init", db)
        self.assertEqual(len(state["workspace"]["threads"]), 2)
        row = dict(provider="local", model="Test", cloud=False, kind="generate")
        usage.record(self.root, {}, thread="t1", status="done", seconds=1, **row)
        usage.renew(self.root, "codex", [("Weekly limit", "allowed", 0.1, None)])
        self.ask("settings", db, rev=state["rev"], settings=state["settings"])
        order = {k: [x["id"] for x in state["workspace"][k]] for k in NONE}
        order.update(current="t2", paused=True)
        new = {**state["workspace"]["threads"][0], "title": "Renamed"}
        self.ask("save", db, order=order, changed={**NONE, "threads": [new]})
        self.assertIn(new, store.workspace(db)["threads"])
        key = self.record(db, "t1", "Compare teas.")
        (run,) = records.history(db, review=key)["runs"]
        self.assertEqual((run["note"], len(run["steps"])), (None, 2))
        self.assertEqual(self.version(), LATEST + 1)

    def test_run_records_are_only_added(self):
        with self.before_records():
            db = self.open()
            before = set(db.iterdump())
        db = self.open()
        self.assertEqual((self.version(), self.version(store.PREVIOUS)), (101, 100))
        self.assertLessEqual(before, set(db.iterdump()))
        for statement in store.STEPS[101]:
            self.assertTrue(statement.startswith("CREATE "), statement)

    def test_the_version_before_run_records_keeps_them(self):
        db = self.open()
        self.record(db, "t1", "Compare teas.", "KIT-1-0000")
        whole = records.history(db, threads=["t1"])
        db.close()
        with self.before_records():
            db = self.open()
            state = self.ask("init", db)["workspace"]
            order = {k: [x["id"] for x in state[k]] for k in NONE}
            order.update(current="t2", paused=True)
            new = {**state["threads"][0], "title": "Renamed"}
            self.ask("save", db, order=order, changed={**NONE, "threads": [new]})
            db.close()
        db = self.open()
        self.assertEqual(self.version(), 101)
        self.assertIn(new, store.workspace(db)["threads"])
        self.assertEqual(records.history(db, threads=["t1"]), whole)

    def test_a_newer_format_is_refused_and_the_copy_still_opens(self):
        self.open().close()
        with self.step("DROP TABLE items", number=200):
            self.open().close()
        before = (self.root / store.NAME).read_bytes()
        with self.assertRaisesRegex(ValueError, "newer version") as caught:
            self.open()
        self.assertEqual((self.root / store.NAME).read_bytes(), before)
        self.assertIn(str(self.root), str(caught.exception))
        os.replace(self.root / store.PREVIOUS, self.root / store.NAME)
        self.assertEqual(len(self.ask("init", self.open())["workspace"]["threads"]), 2)

    def test_the_window_is_told_why_the_engine_stopped(self):
        config = self.root / "synapse.json"
        config.write_text(json.dumps({"data": str(self.root)}))
        for change, reason in (
            ("PRAGMA user_version=200", "newer version of Synapse"),
            (
                "PRAGMA user_version=0; DROP TABLE usage; CREATE VIEW usage AS SELECT 1",
                "could not be opened",
            ),
        ):
            with closing(sqlite3.connect(self.root / store.NAME)) as db:
                db.executescript(change)
            run = subprocess.run(
                [sys.executable, "-I", "-X", "utf8", str(ENGINE / "worker.py")],
                env={**os.environ, "SYNAPSE_CONFIG": str(config)},
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=60,
            )
            self.assertEqual(run.returncode, 1)
            self.assertIn(reason, run.stderr.strip().splitlines()[-1])

    def test_settings_from_a_newer_synapse_open_but_cannot_be_saved(self):
        db = self.open()
        rev, settings = profiles.current(db)
        data = {**settings.model_dump(), "later": True}
        with db:
            db.execute("INSERT INTO profiles(payload) VALUES(?)", (json.dumps(data),))
        self.assertEqual(profiles.current(db), (rev + 1, settings))
        with self.assertRaises(ValidationError):
            self.ask("settings", db, rev=rev + 1, settings=data)
        self.ask("settings", db, rev=rev + 1, settings=settings.model_dump())
        self.assertNotIn("later", self.ask("previous", db)["settings"])

    def test_settings_of_a_newer_synapse_survive_a_save(self):
        db = self.open()
        rev, settings = profiles.current(db)
        data = settings.model_dump()
        gone = {**data["models"]["local"], "label": "Removed", "later": 3}
        data["models"]["removed"] = gone
        data.update(later=1)
        data["models"]["local"].update(later=2)
        data["cli"]["codex"].update(later={"deep": True}, keepWarm=True)
        with db:
            db.execute("INSERT INTO profiles(payload) VALUES(?)", (json.dumps(data),))
        known = {**settings.model_dump(), "instructions": "Changed."}
        self.ask("settings", db, rev=rev + 1, settings=known)
        saved = json.loads(profiles.newest(db)[1])
        self.assertEqual(saved["instructions"], "Changed.")
        self.assertEqual(saved["later"], 1)
        self.assertEqual(list(saved["models"]), ["local"])
        self.assertEqual(saved["models"]["local"]["later"], 2)
        self.assertEqual(saved["cli"]["codex"]["later"], {"deep": True})
        # A known setting is never taken from the last revision.
        self.assertNotIn("keepWarm", saved["cli"]["codex"])

    def test_0_1_never_sees_a_setting_it_would_refuse(self):
        settings = profiles.Settings(localOnly=False)
        self.assertNotIn("keepWarm", profiles.payload(settings))
        settings.cli["codex"].enabled = settings.cli["codex"].keepWarm = True
        saved = profiles.payload(settings)
        self.assertEqual(saved.count("keepWarm"), 1)
        self.assertEqual(profiles.stored(saved), settings)


class DeleteTests(StoreTests):
    def order(self, db, **gone):
        """What the window sends once some records are gone from its lists."""
        gone = {**NONE, **gone}
        now = store.workspace(db)
        order = {k: [x["id"] for x in now[k] if x["id"] not in gone[k]] for k in NONE}
        order.update(current=order["threads"][0], paused=False)
        return {"order": order, "changed": NONE, "gone": gone}

    def test_nothing_of_a_deleted_conversation_stays_on_disk(self):
        # 0.1 only marked the pages of an earlier wording as free, with the text in them.
        earlier, now = "An earlier reply. " * 600, "Two minutes."
        with closing(sqlite3.connect(self.root / store.NAME)) as raw:
            for change in ((now, earlier), (earlier, now)):
                with raw:
                    raw.execute("UPDATE items SET payload=replace(payload,?,?)", change)
        db = self.open()
        for text in (b"An earlier reply", b"How long should", b"List three teas"):
            self.assertIn(text, self.text())
        gone = self.order(db, threads=["t1"], tasks=["KIT-1-0000"])
        self.assertEqual(self.ask("delete", db, **gone), {"warning": None})
        for text in (b"earlier reply", b"How long", b"Two minutes", b"three teas"):
            self.assertNotIn(text, self.text())
        self.assertIn(b"What should I pack?", self.text())
        self.assertEqual(self.ask("usage", db, thread="t1")["requests"], 0)
        self.assertEqual(self.ask("usage", db, thread="")["today"][:2], "20")
        rows = db.execute("SELECT thread,input,output FROM usage").fetchall()
        self.assertEqual(rows, [("", 52, 8)])
        # The copy from before the update opens too, without the conversation.
        os.replace(self.root / store.PREVIOUS, self.root / "old.sqlite")
        with closing(sqlite3.connect(self.root / "old.sqlite")) as old:
            left = store.workspace(old)
        self.assertEqual([t["id"] for t in left["threads"]], ["t2"])
        self.assertEqual((left["current"], left["tasks"]), ("t2", []))

    goal = "Compare every tea in the cupboard. "

    def two_runs(self, task=None):
        """One with a goal that fills several pages, and one that stays."""
        db = self.open()
        self.record(db, "t1", self.goal * 500, task)
        self.record(db, "t2", "Weigh the bag.")
        self.assertIn(self.goal.encode(), self.text())
        return db

    def assert_one_run_is_left(self, db):
        self.assertNotIn(self.goal.encode(), self.text())
        left = [
            db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
            for table in ("runs", "steps", "approvals")
        ]
        self.assertEqual(left, [1, 2, 1])
        found = records.history(db, threads=["t2"])
        self.assertEqual([r["goal"] for r in found["runs"]], ["Weigh the bag."])
        self.assertEqual(len(found["approvals"]), 1)

    def test_a_goal_goes_with_its_project_and_the_older_copy_stays(self):
        db = self.two_runs()
        records.approve(db, "p1", "brief", "b" * 64)
        gone = {"projects": ["p1"], "threads": ["t1"], "tasks": ["KIT-1-0000"]}
        done = self.ask("delete", db, **self.order(db, **gone))
        self.assertEqual(done, {"warning": None})
        self.assert_one_run_is_left(db)
        self.assertEqual(self.version(store.PREVIOUS), 0)
        with closing(sqlite3.connect(self.root / store.PREVIOUS)) as copy:
            tables = copy.execute("SELECT name FROM sqlite_master").fetchall()
            self.assertFalse({("runs",), ("steps",), ("approvals",)} & set(tables))
            self.assertEqual(
                [t["id"] for t in store.workspace(copy)["threads"]], ["t2"]
            )

    def test_a_goal_goes_from_a_copy_that_already_has_run_records(self):
        self.two_runs("KIT-1-0000").close()
        with self.step("ALTER TABLE usage ADD COLUMN note TEXT"):
            self.open().close()
        self.assertEqual(self.version(store.PREVIOUS), LATEST)
        db = self.open()
        gone = {"threads": ["t1"], "tasks": ["KIT-1-0000"]}
        done = self.ask("delete", db, **self.order(db, **gone))
        self.assertEqual(done, {"warning": None})
        self.assert_one_run_is_left(db)
        with closing(sqlite3.connect(self.root / store.PREVIOUS)) as copy:
            self.assert_one_run_is_left(copy)

    def test_an_older_synapse_deletes_the_goal_as_well(self):
        self.two_runs("KIT-1-0000").close()
        with self.before_records():
            db = self.open()
            done = self.ask("delete", db, **self.order(db, tasks=["KIT-1-0000"]))
            self.assertEqual(done, {"warning": None})
            self.assertNotIn(b"Compare teas", self.text())
            db.close()
        self.assert_one_run_is_left(self.open())

    def test_a_task_forgets_the_deleted_conversation_it_came_from(self):
        with closing(sqlite3.connect(self.root / store.NAME)) as raw, raw:
            raw.execute(
                """UPDATE items SET payload=json_set(payload,'$.thread','t2',
                '$.origin','t1') WHERE kind='tasks'"""
            )
        db = self.open()
        self.ask("delete", db, **self.order(db, threads=["t1"]))
        with closing(sqlite3.connect(self.root / store.PREVIOUS)) as copy:
            for each in (db, copy):
                (task,) = store.workspace(each)["tasks"]
                self.assertEqual(
                    (task["title"], task["thread"]), ("Compare teas", "t2")
                )
                self.assertNotIn("origin", task)

    def test_a_project_goes_with_its_conversations_and_tasks(self):
        db = self.open()
        gone = {"projects": ["p1"], "threads": ["t1"], "tasks": ["KIT-1-0000"]}
        self.ask("delete", db, **self.order(db, **gone))
        left = store.workspace(db)
        self.assertEqual([p["name"] for p in left["projects"]], ["Travel"])
        self.assertNotIn(b"Kitchen", self.text())

    def test_the_last_conversation_can_be_replaced(self):
        db = self.open()
        fresh = {"id": "t3", "project": "p2", "title": "New", "messages": []}
        req = self.order(db, threads=["t1"], tasks=["KIT-1-0000"])
        req["gone"]["threads"] = ["t1", "t2"]
        req["order"].update(threads=["t3"], current="t3")
        done = self.ask(
            "delete", db, **{**req, "changed": {**NONE, "threads": [fresh]}}
        )
        self.assertEqual(done, {"warning": None})
        self.assertEqual(store.workspace(db)["threads"], [fresh])
        # Nothing is left in the copy, so there is no reason to keep it.
        self.assertFalse((self.root / store.PREVIOUS).exists())

    def test_a_refused_delete_changes_nothing(self):
        db = self.open()
        copy = (self.root / store.PREVIOUS).read_bytes()
        req = self.order(db, threads=["t1"], tasks=["KIT-1-0000"])
        req["order"]["threads"].append("t1")
        with self.assertRaisesRegex(ValueError, "still in use"):
            self.ask("delete", db, **req)
        with patch.object(worker, "running", Mock(is_alive=lambda: True)):
            for op in ("delete", "forget"):
                with self.assertRaisesRegex(ValueError, "Finish the active run"):
                    self.ask(op, db, **self.order(db, threads=["t1"]))
        self.assertEqual(len(store.workspace(db)["threads"]), 2)
        self.assertEqual((self.root / store.PREVIOUS).read_bytes(), copy)

    def test_a_copy_that_cannot_be_edited_is_removed(self):
        db, copy = self.open(), self.root / store.PREVIOUS
        for content in (b"not a database", b""):
            copy.write_bytes(content)
            done = self.ask("delete", db, **self.order(db, tasks=["KIT-1-0000"]))
            self.assertIn("so it was removed", done["warning"])
            self.assertFalse(copy.exists())
        copy.write_bytes(b"not a database")
        with copy.open():
            done = self.ask("delete", db, **self.order(db, tasks=["KIT-1-0000"]))
        self.assertIn(f"Delete {copy} yourself", done["warning"])

    def test_reviews_go_with_their_task_and_branches_stay(self):
        project = self.root / "project"
        project.mkdir()
        review.git(project, "init", "-q")
        for key, value in (("name", "Tester"), ("email", "tester@example.invalid")):
            review.git(project, "config", "user." + key, value)
        (project / "a.txt").write_bytes(b"one\n")
        review.git(project, "add", ".")
        review.git(project, "commit", "-qm", "fixture")
        patch_of = "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+{}\n".format
        kept, gone, lost = (
            review.preview(str(project), patch_of(word))
            for word in ("kept", "secretly", "misplaced")
        )
        review.git(project, "branch", "synapse/made")
        db = self.open()
        tasks = [
            {"id": "A", "thread": "t2", "review": kept},
            {"id": "B", "thread": "t1", "review": gone},
            {"id": "C", "thread": "t1", "review": lost},
        ]
        order = self.order(db, tasks=["KIT-1-0000"])["order"]
        order["tasks"] = ["A", "B", "C"]
        self.ask("save", db, order=order, changed={**NONE, "tasks": tasks})
        # One project folder is no longer where the review was made.
        record = self.root / "worktrees" / f"{lost['id']}.json"
        record.write_text(json.dumps({**lost, "path": str(self.root / "moved")}))
        stray = self.root / "worktrees" / "notes.json"
        stray.write_text("{}")
        self.ask("delete", db, **self.order(db, threads=["t1"], tasks=["B", "C"]))
        left = {p.name for p in (self.root / "worktrees").iterdir()}
        self.assertEqual(left, {kept["id"], f"{kept['id']}.json", "notes.json"})
        self.assertNotIn(b"secretly", self.text())
        self.assertNotIn(b"misplaced", self.text())
        self.assertIn("synapse/made", review.git(project, "branch"))

    def test_a_review_folder_in_use_is_reported(self):
        db = self.open()
        folder = self.root / "worktrees" / ("a" * 32)
        folder.mkdir(parents=True)
        folder.with_suffix(".json").write_text(json.dumps({"path": str(self.root)}))
        with (folder / "open.txt").open("w"):
            result = self.ask("delete", db, **self.order(db, tasks=["KIT-1-0000"]))
        self.assertIn("another program", result["warning"])
        # A fault in one place does not stop the others from being cleaned.
        with patch.object(store, "compact", return_value="No space."):
            result = self.ask("delete", db, **self.order(db, threads=["t1"]))
        self.assertEqual(result, {"warning": "Deleted. No space."})
        self.assertFalse(folder.exists())

    def test_usage_is_deleted_by_age_or_completely(self):
        db = self.open()
        row = dict(provider="local", model="Test", cloud=False, kind="generate")
        usage.record(self.root, {}, thread="t1", status="done", seconds=1, **row)
        usage.renew(self.root, "codex", [("Weekly limit", "allowed", 0.1, None)])
        count = lambda: [
            db.execute("SELECT count(*) FROM " + t).fetchone()[0]
            for t in ("usage", "limits")
        ]
        self.assertEqual(count(), [2, 1])
        for days in (None, -1, "0", True):
            with self.assertRaises(ValueError):
                self.ask("forget", db, days=days)
        self.ask("forget", db, days=30)
        self.assertEqual(count(), [1, 1])
        with closing(sqlite3.connect(self.root / store.PREVIOUS)) as copy:
            self.assertFalse(copy.execute("SELECT 1 FROM usage").fetchone())
        self.ask("forget", db, days=0)
        self.assertEqual(count(), [0, 0])
        self.assertEqual(len(store.workspace(db)["threads"]), 2)

    def test_clearing_usage_gives_a_run_no_budget_back(self):
        db = self.open()
        run = records.start_run(db, "t1", limits={"tokens": 100})
        step = records.start_step(db, run, "answer", reserved={"output": 90})
        records.finish_step(db, step, "done", reported={"input": 52, "output": 8})
        whole = records.history(db, threads=["t1"])
        self.ask("forget", db, days=0)
        self.assertEqual(self.ask("usage", db, thread="t1")["requests"], 0)
        self.assertEqual(records.history(db, threads=["t1"]), whole)

    def test_too_little_disk_space_is_reported_after_the_rows_are_gone(self):
        db = self.open()
        full = Mock(wraps=db)
        full.execute.side_effect = lambda sql, *args: (
            db.execute(sql, *args) if sql != "VACUUM" else db.execute("no space")
        )
        self.assertIn("disk space", store.compact(full))


class ExportTests(StoreTests):
    def save(self, name, kind, key=None):
        path = self.root / name
        self.ask("export", self.open(), kind=kind, key=key, path=str(path))
        return path.read_text("utf8")

    def test_a_conversation_as_markdown(self):
        lines = self.save("Tea.md", "threads", "t1").split("\n\n")
        self.assertEqual(
            lines[:3], ["# Tea notes", "## You", "How long should green tea steep?"]
        )
        self.assertRegex(lines[3], r"^## Local model · 2025-12-22 \d\d:\d\d$")
        self.assertEqual(lines[4], "Two minutes.\n")

    def test_a_project_as_markdown(self):
        text = self.save("Kitchen.md", "projects", "p1")
        self.assertTrue(text.startswith("# Kitchen\n\n## Tea notes\n\n### You\n\n"))
        self.assertNotIn("Packing", text)

    def test_json_holds_everything_that_is_stored(self):
        db = self.open()
        kept = self.record(db, "t1", "Compare teas.", "KIT-1-0000")
        self.record(db, "t2", "Weigh the bag.")
        records.approve(db, "p1", "brief", "b" * 64)
        data = json.loads(self.save("Kitchen.json", "projects", "p1"))
        self.assertEqual((data["format"], data["version"]), ("synapse.export", 1))
        whole = store.workspace(self.open())
        self.assertEqual(data["threads"], [whole["threads"][1]])
        self.assertEqual(data["tasks"], whole["tasks"])
        self.assertEqual(data["projects"], [whole["projects"][0]])
        found = records.history(db, task="KIT-1-0000")
        self.assertEqual(data["runs"], found["runs"])
        self.assertEqual([r["goal"] for r in data["runs"]], ["Compare teas."])
        self.assertEqual([a["subject"] for a in data["approvals"]], [kept, "p1"])
        self.assertEqual(json.loads(self.save("Tea.json", "threads", "t1")), data)

    def test_an_approval_is_exported_before_there_is_a_run(self):
        db = self.open()
        other = {"id": "TRA-1-0000", "thread": "t2"}
        with db:
            row = other["id"], json.dumps(other)
            db.execute("INSERT INTO items VALUES('tasks',?,?)", row)
        for subject in ("KIT-1-0000", "t1", "TRA-1-0000", "t2", "p2"):
            records.approve(db, subject, "brief", "b" * 64)
        for kind, key in (("projects", "p1"), ("threads", "t1")):
            data = json.loads(self.save("Tea.json", kind, key))
            found = [a["subject"] for a in data["approvals"]]
            self.assertEqual((found, data["runs"]), (["KIT-1-0000", "t1"], []))

    def test_usage_as_a_table(self):
        row = dict(provider="codex", model="=2+2", cloud=True, kind="generate")
        self.open()
        usage.record(self.root, {}, thread="", status="done", seconds=1, **row)
        text = self.save("usage.csv", "usage")
        self.assertTrue(text.startswith("\ufefftime,provider,model"))
        rows = list(csv.DictReader(text[1:].splitlines()))
        self.assertEqual(rows[0]["time"], "2025-12-22T10:40:00Z")
        self.assertEqual((rows[0]["input"], rows[0]["cost"]), ("52", ""))
        self.assertEqual(rows[1]["model"], "'=2+2")
        self.assertEqual(len(json.loads(self.save("u.json", "usage"))["usage"]), 2)

    def test_only_a_complete_file_replaces_an_old_one(self):
        target = self.root / "Tea.md"
        target.write_text("old")
        with target.open(), self.assertRaisesRegex(ValueError, "Close Tea.md"):
            self.save("Tea.md", "threads", "t1")
        self.assertEqual(target.read_text(), "old")
        self.assertFalse(list(self.root.glob("*.part")))
        for name, kind, key in (
            ("Tea.exe", "threads", "t1"),
            ("Tea.csv", "threads", "t1"),
            ("usage.md", "usage", None),
            ("Tea.md", "threads", "missing"),
            ("none/Tea.md", "threads", "t1"),
        ):
            with self.subTest(name=name, kind=kind), self.assertRaises(ValueError):
                self.save(name, kind, key)
        with self.assertRaises(ValueError):
            self.ask("export", self.open(), kind="threads", key="t1", path="Tea.md")


if __name__ == "__main__":
    unittest.main()
