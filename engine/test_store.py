"""Database versions, deleting and exporting, on temporary copies of a 0.1 database."""

import _winapi
import csv
import json
import os
import random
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

    def until(self, last):
        """The steps of an earlier version. Only its update can be tried this way."""
        steps = {n: step for n, step in store.STEPS.items() if n <= last}
        return patch.object(store, "STEPS", steps)

    def in_one_piece(self, name=store.PREVIOUS):
        """What a version before 200 reads from the database, or from the copy for it."""
        with closing(sqlite3.connect(self.root / name)) as db:
            state = json.loads(
                db.execute("SELECT payload FROM workspace").fetchone()[0]
            )
            found = db.execute("SELECT kind,id,payload FROM items").fetchall()
        rows = {(kind, key): json.loads(row) for kind, key, row in found}
        return {**state, **{k: [rows[k, key] for key in state[k]] for k in NONE}}

    def change(self, db, *talks):
        """What the window sends after something changed in these conversations."""
        now = store.workspace(db)
        order = {k: [x["id"] for x in now[k]] for k in NONE}
        order.update(current="t2", paused=False)
        self.ask("save", db, order=order, changed={**NONE, "threads": talks})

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
        tables += "runs", "steps", "approvals", "messages"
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
        with self.until(100):
            db = self.open()
            before = set(db.iterdump())
        with self.until(101):
            db = self.open()
            self.assertEqual((self.version(), self.version(store.PREVIOUS)), (101, 100))
            self.assertLessEqual(before, set(db.iterdump()))
        for statement in store.STEPS[101]:
            self.assertTrue(statement.startswith("CREATE "), statement)

    def test_run_records_stay_when_messages_get_their_own_rows(self):
        with self.until(101):
            db = self.open()
        self.record(db, "t1", "Compare teas.", "KIT-1-0000")
        before = self.in_one_piece(store.NAME)
        runs = records.history(db, threads=["t1"])
        db.close()
        db = self.open()
        self.assertEqual((self.version(), self.version(store.PREVIOUS)), (LATEST, 101))
        self.assertEqual(records.history(db, threads=["t1"]), runs)
        self.assertEqual(self.in_one_piece(), before)
        state = {**store.workspace(db), "_layout": 2}
        self.assertEqual(state, before)

    def test_a_newer_format_is_refused_and_the_copy_still_opens(self):
        self.open().close()
        with self.step("DROP TABLE items", number=300):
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
            ("PRAGMA user_version=300", "newer version of Synapse"),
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

    def test_an_update_never_deletes_the_folder_with_the_data(self):
        engine, elsewhere = self.root / "engine", self.root / "elsewhere"
        old = self.root / "synapse.old"
        for folder in (engine / "deep", elsewhere / "engine", old):
            folder.mkdir(parents=True)
        for link, target in (
            (self.root / "to-engine", engine),
            (self.root / "to-deep", engine / "deep"),
            (engine / "to-elsewhere", elsewhere),
            (self.root / "to-old", old),
        ):
            _winapi.CreateJunction(str(target), str(link))
        old.rmdir()
        before = sorted(self.root.rglob("*"))
        with patch.multiple(profiles, ENGINE=engine.resolve(), PROGRAM=self.root):
            for folder in (
                engine,
                engine / "data",
                str(engine).upper() + "/data",
                rf"\\?\{engine}\data",
                rf"\\.\{engine}\data",
                elsewhere / "../engine/data",
                self.root / "to-engine/data",
                self.root / "to-deep/data",
                engine / "to-elsewhere",
                old,
                self.root / "Synapse.OLD/engine/data",
                self.root / "to-old/data",
            ):
                with (
                    self.subTest(folder),
                    self.assertRaisesRegex(ValueError, "updates delete"),
                ):
                    profiles.storage(folder)
            for folder in (
                self.root,
                self.root / "engine-data",
                elsewhere / "engine/data",
                elsewhere / "synapse.old",
            ):
                self.assertEqual(profiles.storage(folder), folder)
        self.assertEqual(sorted(self.root.rglob("*")), before)

    def test_a_linked_engine_folder_does_not_hide_where_the_program_is(self):
        app, far = self.root / "app", self.root / "far"
        for folder in (app, far / "build"):
            folder.mkdir(parents=True)
        _winapi.CreateJunction(str(far / "build"), str(app / "engine"))
        _winapi.CreateJunction(str(app), str(self.root / "to-app"))
        engine = (far / "build").resolve()
        with patch.multiple(profiles, ENGINE=engine, PROGRAM=app):
            for folder in (
                app / "engine/data",
                far / "build/data",
                app / "synapse.old/unused/data",
                self.root / "to-app/synapse.old/data",
            ):
                with (
                    self.subTest(folder),
                    self.assertRaisesRegex(ValueError, "updates delete"),
                ):
                    profiles.storage(folder)
            for folder in (
                app / "data",
                far / "data",
                far / "synapse.old/data",
                far / "engine/data",
            ):
                self.assertEqual(profiles.storage(folder), folder)

    def test_the_engine_knows_its_program_folder_through_a_link(self):
        app, config = self.root / "app", self.root / "synapse.json"
        app.mkdir()
        _winapi.CreateJunction(str(ENGINE), str(app / "engine"))
        config.write_text(json.dumps({"data": str(app / "synapse.old/unused")}))
        run = subprocess.run(
            [sys.executable, "-I", "-X", "utf8", str(app / "engine/worker.py")],
            env={**os.environ, "SYNAPSE_CONFIG": str(config)},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(run.returncode, 1)
        self.assertIn("because updates delete", run.stderr.strip().splitlines()[-1])

    def test_a_folder_that_windows_does_not_show_can_still_lead_to_the_engine(self):
        engine, hidden = self.root / "engine", self.root / "locked/hidden"
        for folder in (engine, hidden):
            folder.mkdir(parents=True)
        _winapi.CreateJunction(str(engine), str(hidden / "link"))

        def access(folder, *change):
            command = ["icacls", str(folder), *change]
            subprocess.run(command, check=True, capture_output=True)

        # Without both, Windows still tells what is there.
        for folder, right in ((hidden, "RA"), (hidden.parent, "RD")):
            access(folder, "/deny", f"*S-1-1-0:({right})")
            self.addCleanup(access, folder, "/remove:d", "*S-1-1-0")
        self.assertFalse(os.path.exists(hidden))
        with (
            patch.multiple(profiles, ENGINE=engine.resolve(), PROGRAM=self.root),
            self.assertRaisesRegex(ValueError, "updates delete"),
        ):
            profiles.storage(hidden / "link/data")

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


# Stops right before a change is complete. The small cache has filled the file by then.
HELD = """
import json, sys, time
from pathlib import Path

folder, request = Path(sys.argv[1]), json.load(sys.stdin)
sys.path.insert(0, sys.argv[2])
import store

def hold(sql):
    if sql == "COMMIT":
        print("held", flush=True)
        time.sleep(60)

def slow(folder):
    db = connect(folder)
    db.execute("PRAGMA cache_size=1")
    db.set_trace_callback(hold)
    return db

if request:
    db = store.initdb(folder)
    db.execute("PRAGMA cache_size=1")
    db.set_trace_callback(hold)
    store.sync(db, **request)
else:
    connect, store.connect = store.connect, slow
    store.initdb(folder)
"""


class MessageTests(StoreTests):
    def add(self, **talks):
        """Store conversations the way 0.1 did."""
        with closing(sqlite3.connect(self.root / store.NAME)) as db, db:
            for key, messages in talks.items():
                row = {"id": key, "project": "p1", "title": key, "messages": messages}
                row["summary"] = {"text": "Notes", "upto": len(messages) // 2}
                text = json.dumps(row, ensure_ascii=False)
                db.execute("INSERT INTO items VALUES('threads',?,?)", (key, text))
                db.execute(
                    "UPDATE workspace SET payload=json_insert(payload,'$.threads[#]',?)",
                    (key,),
                )

    def test_every_message_is_the_same_after_the_update(self):
        same = {"role": "user", "content": "Twice"}
        odd = [
            {
                "role": "user",
                "content": "Grüße 你好 שלום 👩‍👩‍👧 \u2028\x7f\0\x1f\r\n\t",
            },
            {
                "content": "</script> \\u0041 \"'\\ %s ${x}",
                "": None,
                "by": "x" * 300_000,
            },
            {
                "time": 1766400000000,
                "usage": {"input": 9007199254740993, "cost": 2.1e-06},
            },
            {
                "numbers": [1, 1.0, True, 1e22, -0.0, [], {}, [None, False]],
                "status": "",
            },
            {},
        ]
        long = [{"role": "user", "content": f"Question {n}"} for n in range(2000)]
        self.add(long=long, odd=odd, twice=[same, same], empty=[], unlisted=[same])
        with closing(sqlite3.connect(self.root / store.NAME)) as db, db:
            db.execute(
                "UPDATE workspace SET payload=json_remove(payload,'$.threads[#-1]')"
            )
        before = self.in_one_piece(store.NAME)
        db = self.open()
        state = store.workspace(db)
        self.assertEqual({**state, "_layout": 2}, before)
        # Unlike a comparison, the text tells 1, 1.0 and true apart.
        for now, then in zip(state["threads"], before["threads"]):
            self.assertEqual(*(json.dumps(x["messages"]) for x in (now, then)))
        self.assertEqual(self.in_one_piece(), before)
        rows = db.execute(
            "SELECT thread,count(*),min(seq),max(seq) FROM messages GROUP BY thread"
        )
        for thread, count, first, last in rows.fetchall():
            self.assertEqual((first, last), (0, count - 1), thread)
        found = db.execute("SELECT payload FROM messages WHERE thread='unlisted'")
        self.assertEqual(json.loads(found.fetchone()[0]), same)

    def test_an_absent_message_list_stays_absent(self):
        self.add(absent=[], empty=[])
        with closing(sqlite3.connect(self.root / store.NAME)) as db, db:
            db.execute(
                "UPDATE items SET payload=json_remove(payload,'$.messages') "
                "WHERE kind='threads' AND id='absent'"
            )
        state = store.workspace(self.open())
        absent, empty = state["threads"][-2:]
        self.assertNotIn("messages", absent)
        self.assertEqual(empty["messages"], [])

    def test_a_save_writes_only_the_messages_that_differ(self):
        self.add(long=[{"role": "user", "content": f"Question {n}"} for n in range(50)])
        db = self.open()
        talk = store.workspace(db)["threads"][-1]
        messages = talk["messages"]
        rows = lambda: db.execute(
            "SELECT id,seq FROM messages WHERE thread='long' ORDER BY seq"
        ).fetchall()
        numbers = rows()
        self.change(db, talk)
        for change, written in (
            (lambda: None, 0),
            (lambda: messages.append({"role": "user", "content": "One more"}), 1),
            (lambda: messages[7].update(content="Another"), 1),
            (lambda: messages.__delitem__(slice(45, None)), 6),
            (lambda: messages.extend([{"content": "a"}, {"content": "b"}]), 2),
        ):
            change()
            count = db.total_changes
            self.change(db, talk)
            self.assertEqual(db.total_changes - count, written)
            self.assertEqual(store.workspace(db)["threads"][-1], talk)
        # A message keeps its number, and a number is never used again.
        self.assertEqual(rows()[:45], numbers[:45])
        self.assertGreater(rows()[45][0], numbers[-1][0] + 1)

    def test_repeated_saves_notice_nested_edits_and_other_writers(self):
        db, other = self.open(), self.open()
        talk = store.workspace(db)["threads"][0]
        message = {"content": "First", "usage": {"input": 1}, "value": 1}
        talk["messages"] = [message]
        self.change(db, talk)
        message["usage"]["input"] = 2
        self.change(db, talk)
        message["value"] = True
        self.change(db, talk)
        saved = store.workspace(other)["threads"][0]["messages"][0]
        self.assertEqual(saved["usage"], {"input": 2})
        self.assertIs(saved["value"], True)
        for writer in (other, db):
            with writer:
                writer.execute(
                    "UPDATE messages SET payload='{}' WHERE thread=?", (talk["id"],)
                )
            self.change(db, talk)
            self.assertEqual(store.workspace(other)["threads"][0], talk)

    def test_random_changes_come_back_as_they_were_saved(self):
        self.add(
            empty=[], long=[{"role": "user", "content": str(n)} for n in range(90)]
        )
        pick, db = random.Random(5), self.open()
        state = store.workspace(db)
        for n in range(150):
            talks, gone = state["threads"], {**NONE}
            talk = pick.choice(talks)
            rows, new = talk["messages"], {"role": "user", "content": f"Text {n} ❤"}
            at = pick.randint(0, len(rows))
            action = pick.choice(
                "add add add edit cut insert rename new order delete".split()
            )
            if action == "add":
                rows += [new, {"role": "assistant", "content": "", "status": "Running"}]
            elif action == "edit":
                rows[at : at + 1] = [new]
            elif action == "cut":
                del rows[at:]
            elif action == "insert":
                rows.insert(at, new)
            elif action == "rename":
                talk["title"] = new["content"]
            elif action == "new":
                talk = {"id": f"n{n}", "title": "New", "messages": [new] * (n % 4)}
                talks.insert(0, talk)
            elif action == "order":
                pick.shuffle(talks)
            elif len(talks) > 2:
                talks.remove(talk)
                gone["threads"], talk = [talk["id"]], talks[0]
                for task in state["tasks"]:
                    if task.get("origin") in gone["threads"]:
                        del task["origin"]
            state["current"] = pick.choice(talks)["id"]
            order = {**state, **{k: [x["id"] for x in state[k]] for k in NONE}}
            request = {"order": order, "changed": {**NONE, "threads": [talk]}}
            if any(gone.values()):
                self.ask("delete", db, **request, gone=gone)
            else:
                self.ask("save", db, **request)
            self.assertEqual(store.workspace(db), state, (n, action))
        self.assertEqual(store.workspace(self.open()), state)

    def test_a_full_disk_changes_nothing_and_the_message_says_what_is_needed(self):
        before, connect = (self.root / store.NAME).read_bytes(), sqlite3.connect
        for name in (store.NAME, "synapse.previous.part"):

            def full(path, *args, **options):
                db = connect(path, *args, **options)
                if Path(path).name == name:
                    db.execute("PRAGMA max_page_count=1")
                return db

            with patch.object(sqlite3, "connect", full):
                with self.assertRaisesRegex(ValueError, "Free up to 10 MB") as caught:
                    self.open()
            self.assertIn(str(self.root), str(caught.exception))
            self.assertEqual((self.root / store.NAME).read_bytes(), before)
            self.assertFalse(list(self.root.glob("*.part")))
        self.assertEqual(len(store.workspace(self.open())["threads"]), 2)

    def hold(self, request=None):
        """End the engine at the last moment of an update or a save."""
        command = [sys.executable, "-c", HELD, self.root, ENGINE]
        with tempfile.TemporaryFile() as source:
            source.write(json.dumps(request).encode())
            source.seek(0)
            engine = subprocess.Popen(command, stdin=source, stdout=subprocess.PIPE)
        with engine:
            self.assertEqual(engine.stdout.readline().strip(), b"held")
            self.assertTrue((self.root / "synapse.sqlite-journal").exists())
            engine.kill()

    def test_an_engine_that_ends_during_a_change_loses_nothing(self):
        self.add(long=[{"content": f"{n} " * 900} for n in range(200)])
        before, old = self.in_one_piece(store.NAME), self.version()
        self.hold()
        self.assertEqual(self.in_one_piece(store.NAME), before)
        self.assertEqual(self.version(), old)
        db = self.open()
        state = store.workspace(db)
        self.assertEqual({**state, "_layout": 2}, before)
        db.close()
        talk = state["threads"][-1]
        changed = {**talk, "title": "New", "messages": talk["messages"][::-1]}
        order = {**state, **{k: [x["id"] for x in state[k]] for k in NONE}}
        self.hold({"order": order, "changed": {**NONE, "threads": [changed]}})
        self.assertEqual(store.workspace(self.open()), state)

    def test_older_versions_are_turned_away(self):
        self.open().close()
        file = self.root / store.NAME
        before = file.read_bytes()
        with self.until(101), self.assertRaisesRegex(ValueError, "newer version"):
            self.open()
        with closing(sqlite3.connect(file)) as db:
            with self.assertRaisesRegex(sqlite3.IntegrityError, store.PREVIOUS):
                # 0.1 does this at every start and never looks at the format.
                db.execute("INSERT OR IGNORE INTO workspace VALUES(1,'{}')")
        self.assertEqual(file.read_bytes(), before)

    def test_an_older_version_that_was_open_during_the_update_stores_nothing(self):
        with closing(sqlite3.connect(self.root / store.NAME)) as older:
            before = self.in_one_piece(store.NAME)
            db = self.open()
            row = json.dumps(before["threads"][0])
            with self.assertRaisesRegex(sqlite3.IntegrityError, "newer version"):
                older.execute(
                    """INSERT INTO items VALUES('threads','t2',?)
                    ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload""",
                    (row,),
                )
            self.assertEqual({**store.workspace(db), "_layout": 2}, before)


class DeleteTests(StoreTests):
    def order(self, db, **gone):
        """What the window sends once some records are gone from its lists."""
        gone = {**NONE, **gone}
        now = store.workspace(db)
        order = {k: [x["id"] for x in now[k] if x["id"] not in gone[k]] for k in NONE}
        order.update(current=order["threads"][0], paused=False)
        return {"order": order, "changed": NONE, "gone": gone}

    def test_deleting_an_edited_thread_removes_both_versions(self):
        db = self.open()
        request = self.order(db, threads=["t1"], tasks=["KIT-1-0000"])
        thread = store.workspace(db)["threads"][1]
        thread["messages"][0]["content"] = "Edited before removal"
        request["changed"] = {**NONE, "threads": [thread]}
        self.assertEqual(self.ask("delete", db, **request), {"warning": None})
        for reopen in (False, True):
            if reopen:
                db.close()
                db = self.open()
            rows = db.execute("SELECT * FROM messages WHERE thread='t1'")
            self.assertEqual(rows.fetchall(), [])
            for name in (store.NAME, store.PREVIOUS):
                data = (self.root / name).read_bytes()
                self.assertNotIn(b"How long should", data)
                self.assertNotIn(b"Edited before removal", data)

    def test_nothing_of_a_deleted_conversation_stays_on_disk(self):
        # 0.1 only marked the pages of an earlier wording as free, with the text in them.
        earlier, now = "An earlier reply. " * 600, "Two minutes."
        with closing(sqlite3.connect(self.root / store.NAME)) as raw:
            for change in ((now, earlier), (earlier, now)):
                with raw:
                    raw.execute("UPDATE items SET payload=replace(payload,?,?)", change)
        db = self.open()
        talk = store.workspace(db)["threads"][1]
        later = {"role": "user", "content": "A later question. " * 600}
        self.change(db, {**talk, "messages": [*talk["messages"], later]})
        for text in (b"An earlier reply", b"How long should", b"List three teas"):
            self.assertIn(text, self.text())
        self.change(db, talk)
        gone = self.order(db, threads=["t1"], tasks=["KIT-1-0000"])
        self.assertEqual(self.ask("delete", db, **gone), {"warning": None})
        for text in (b"earlier reply", b"How long", b"Two minutes", b"three teas"):
            self.assertNotIn(text, self.text())
        self.assertNotIn(b"later question", self.text())
        self.assertIn(b"What should I pack?", self.text())
        self.assertEqual(self.ask("usage", db, thread="t1")["requests"], 0)
        self.assertEqual(self.ask("usage", db, thread="")["today"][:2], "20")
        rows = db.execute("SELECT thread,input,output FROM usage").fetchall()
        self.assertEqual(rows, [("", 52, 8)])
        # The copy from before the update opens too, without the conversation.
        left = self.in_one_piece()
        self.assertEqual([t["id"] for t in left["threads"]], ["t2"])
        self.assertEqual(len(left["threads"][0]["messages"]), 2)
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
        self.assertEqual([t["id"] for t in self.in_one_piece()["threads"]], ["t2"])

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

    def test_the_database_alone_removes_what_belongs_to_a_record(self):
        db = self.two_runs("KIT-1-0000")
        with db:
            db.execute("DELETE FROM items WHERE kind='tasks'")
        self.assert_one_run_is_left(db)
        self.record(db, "t1", "Boil the water.")
        with db:
            db.execute("DELETE FROM items WHERE id='t1'")
        self.assert_one_run_is_left(db)
        left = db.execute("SELECT DISTINCT thread FROM messages").fetchall()
        self.assertEqual(left, [("t2",)])

    def test_a_task_forgets_the_deleted_conversation_it_came_from(self):
        with closing(sqlite3.connect(self.root / store.NAME)) as raw, raw:
            raw.execute(
                """UPDATE items SET payload=json_set(payload,'$.thread','t2',
                '$.origin','t1') WHERE kind='tasks'"""
            )
        db = self.open()
        self.ask("delete", db, **self.order(db, threads=["t1"]))
        for state in (store.workspace(db), self.in_one_piece()):
            (task,) = state["tasks"]
            self.assertEqual((task["title"], task["thread"]), ("Compare teas", "t2"))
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
    def test_workspace_and_exports_read_one_revision(self):
        db = self.open()
        db.execute("PRAGMA journal_mode=WAL").fetchone()
        writer = self.open()
        path = self.root / "snapshot.json"
        read_messages = store.with_messages
        state = store.workspace(db)
        order = {k: [x["id"] for x in state[k]] for k in NONE}
        order.update(current="t2", paused=False)
        for kind, key in (("workspace", ""), ("threads", "t1"), ("projects", "p1")):
            with self.subTest(kind=kind):
                before = store.workspace(db)["threads"][1]
                after = {**before, "title": kind, "messages": [{"content": kind}]}

                def interleave(reader, threads):
                    store.sync(writer, order, {**NONE, "threads": [after]})
                    return read_messages(reader, threads)

                with patch.object(store, "with_messages", side_effect=interleave):
                    if kind == "workspace":
                        result = store.workspace(db)
                    else:
                        self.ask("export", db, kind=kind, key=key, path=str(path))
                        result = json.loads(path.read_text("utf8"))
                self.assertFalse(db.in_transaction)
                self.assertIn(before, result["threads"])
                self.assertIn(after, store.workspace(db)["threads"])

    def test_reading_keeps_the_callers_transaction_open(self):
        db = self.open()
        db.execute("BEGIN")
        store.workspace(db)
        path = self.root / "one.json"
        self.ask("export", db, kind="threads", key="t1", path=str(path))
        self.assertTrue(db.in_transaction)
        db.rollback()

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
