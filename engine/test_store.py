"""Database versions, on temporary copies of a 0.1 database."""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from pydantic import ValidationError

import profiles, store, usage, worker

ENGINE = Path(__file__).resolve().parent
RELEASE = (ENGINE / "test_release_0_1.sql").read_text("utf8")


class StoreTests(unittest.TestCase):
    def setUp(self):
        # Git marks its object files read-only, which would stop a plain clean-up.
        self.root = Path(
            self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=True))
        )
        with closing(sqlite3.connect(self.root / store.NAME)) as db:
            db.executescript(RELEASE)

    def open(self):
        db = store.initdb(self.root)
        self.addCleanup(db.close)
        return db

    def version(self, name=store.NAME):
        with closing(sqlite3.connect(self.root / name)) as db:
            return db.execute("PRAGMA user_version").fetchone()[0]

    def ask(self, op, db, **req):
        return worker.request({"op": op, **req}, db, None)


class VersionTests(StoreTests):
    def step(self, *statements, number=101):
        steps = {**store.STEPS, number: statements}
        return patch.object(store, "STEPS", steps)

    def test_a_0_1_database_is_copied_then_brought_up_to_date(self):
        db = self.open()
        state = self.ask("init", db)
        titles = [t["title"] for t in state["workspace"]["threads"]]
        self.assertEqual(titles, ["Packing list", "Tea notes"])
        self.assertEqual(state["workspace"]["tasks"][0]["title"], "Compare teas")
        self.assertEqual(state["settings"]["instructions"], "Answer briefly.")
        self.assertFalse(state["settings"]["cli"]["codex"]["keepWarm"])
        self.assertEqual((self.version(), self.version(store.PREVIOUS)), (100, 0))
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

    def test_an_older_synapse_opens_a_newer_version_of_the_same_format(self):
        with self.step("ALTER TABLE usage ADD COLUMN note TEXT"):
            self.open().close()
        self.assertEqual((self.version(), self.version(store.PREVIOUS)), (101, 0))
        db = self.open()
        self.assertEqual(len(self.ask("init", db)["workspace"]["threads"]), 2)
        row = dict(provider="local", model="Test", cloud=False, kind="generate")
        usage.record(self.root, {}, thread="t1", status="done", seconds=1, **row)
        self.assertEqual(self.version(), 101)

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

    def test_0_1_never_sees_a_setting_it_would_refuse(self):
        settings = profiles.Settings(localOnly=False)
        self.assertNotIn("keepWarm", profiles.payload(settings))
        settings.cli["codex"].enabled = settings.cli["codex"].keepWarm = True
        saved = profiles.payload(settings)
        self.assertEqual(saved.count("keepWarm"), 1)
        self.assertEqual(profiles.stored(saved), settings)


if __name__ == "__main__":
    unittest.main()
