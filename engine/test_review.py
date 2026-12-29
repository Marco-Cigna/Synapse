"""Project checks in temporary local repositories, with no provider or build tools."""

import _winapi
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import records, review, store, worker


SUITE = """import os, subprocess, sys, time, unittest
from pathlib import Path

class Tests(unittest.TestCase):
    def test_run(self):
        self.assertFalse(Path('../fail').exists())
        if Path('../slow').exists():
            subprocess.run([sys.executable, '-B', __file__], check=True)
            Path('../suite').write_text(str(os.getpid()))
            time.sleep(12)

if __name__ == '__main__':
    if len(sys.argv) == 1:
        subprocess.Popen([sys.executable, '-B', __file__, 'child'])
    else:
        Path('../child').write_text(str(os.getpid()))
        time.sleep(12)
"""


class ReviewTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(review, "DATA", self.root))

    def preview(self, submodule=False):
        source = self.root / "project"
        source.mkdir()
        review.git(source, "init", "-q")
        review.git(source, "config", "user.name", "Tester")
        review.git(source, "config", "user.email", "tester@example.invalid")
        review.git(source, "config", "core.autocrlf", "false")
        (source / "test_run.py").write_text(SUITE, encoding="utf8", newline="\n")
        (source / "a.txt").write_bytes(b"one\n")
        review.git(source, "add", ".")
        review.git(source, "commit", "-qm", "fixture")
        if submodule:
            head = review.git(source, "rev-parse", "HEAD")
            review.git(
                source, "update-index", "--add", "--cacheinfo", f"160000,{head},lib"
            )
            review.git(source, "commit", "-qm", "gitlink")
        diff = "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n"
        key = review.preview(str(source), diff)["id"]
        self.worktrees = self.root / "worktrees"
        self.slow = self.worktrees / "slow"
        self.slow.touch()
        self.enterContext(patch.object(worker, "DATA", self.root))
        db = store.initdb(self.root)
        with db:
            db.execute("INSERT INTO items VALUES('threads','t','{}')")
        db.close()
        return dict(thread="t", op="test", confirmed="test", review=key, suite="python")

    def pipe(self, req, stop=False):
        config = self.root / "synapse.json"
        config.write_text(json.dumps({"data": str(self.root)}))
        with subprocess.Popen(
            [sys.executable, "-I", "-X", "utf8", "-u", str(Path(worker.__file__))],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            env={**os.environ, "SYNAPSE_CONFIG": str(config)},
        ) as engine:
            timer = threading.Timer(20, engine.kill)
            timer.start()
            try:
                engine.stdin.write(json.dumps(dict(req, id="r")) + "\n")
                engine.stdin.flush()
                if stop:
                    self.processes()
                    engine.stdin.write('{"id":"s","op":"cancel"}\n')
                    engine.stdin.flush()
                for line in engine.stdout:
                    event = json.loads(line)
                    if event["id"] == "r":
                        return event
                self.fail("Worker exited without a reply")
            finally:
                timer.cancel()

    def test_pipe_approval(self):
        req = self.preview()
        self.slow.unlink()
        key = req["review"]
        folder = self.worktrees / key
        tree = review.tree(folder)
        approve = dict(req, op="approve", tree=tree)
        apply = dict(req, op="apply", confirmed="apply")
        project = self.root / "project"

        def refused(message, request=apply):
            event = self.pipe(request)
            self.assertEqual(event["kind"], "error", event)
            self.assertIn(message, event["data"]["message"])
            self.assertEqual(review.git(project, "branch", "--list", "synapse/*"), "")

        def passed():
            event = self.pipe(req)
            self.assertEqual(event["kind"], "done", event)
            self.assertTrue(event["data"]["tested"])

        def approved():
            self.assertTrue(self.pipe(approve)["data"]["approved"])

        refused("successful test", approve)
        passed()
        refused("Approve this revision")
        refused("displayed revision", dict(approve, tree="0" * len(tree)))
        db = store.initdb(self.root)
        with db:
            payload = dict(thread="t", review=dict(id=key, tested=True, approved=True))
            db.execute(
                "INSERT INTO items VALUES('tasks','old',?)", (json.dumps(payload),)
            )
        db.close()
        refused("Approve this revision", dict(apply, task="old"))
        for request in (req, approve, apply):
            request["task"] = "old"
        approved()
        self.assertFalse(self.pipe(dict(req, op="withdraw"))["data"]["approved"])
        refused("Approve this revision")
        approved()
        review.git(folder, "update-index", "--skip-worktree", "a.txt")
        (folder / "a.txt").write_bytes(b"bad\n")
        refused("Worktree changed")
        (folder / "a.txt").write_bytes(b"two\n")
        refused("successful test")
        passed()
        approved()
        fail = self.worktrees / "fail"
        fail.touch()
        self.assertEqual(self.pipe(req)["kind"], "error")
        refused("successful test")
        fail.unlink()
        passed()
        approved()
        self.slow.touch()
        self.assertEqual(self.pipe(req, stop=True)["kind"], "stopped")
        refused("successful test")
        self.slow.unlink()
        passed()
        refused("Approve this revision")
        approved()
        result = self.pipe(apply)
        self.assertEqual(result["kind"], "done", result)
        branch = result["data"]["branch"]
        self.assertEqual(review.git(project, "rev-parse", branch + "^{tree}"), tree)

    def test_junction_cannot_replace_a_folder(self):
        req = self.preview()
        self.slow.unlink()
        folder = self.worktrees / req["review"]
        target = self.root / "outside"
        target.mkdir()
        subprocess.run(
            ["cmd", "/d", "/c", "mklink", "/J", "lib", str(target)],
            cwd=folder,
            check=True,
            capture_output=True,
        )
        event = self.pipe(req)
        self.assertEqual(event["kind"], "error", event)
        self.assertIn("junction", event["data"]["message"])

    def test_unreadable_folder_stops_verification(self):
        req = self.preview()
        self.slow.unlink()
        hidden = self.worktrees / req["review"] / "hidden"
        hidden.mkdir()
        (hidden / "value.py").touch()

        def access(*args):
            subprocess.run(
                ["icacls", str(hidden), *args], check=True, capture_output=True
            )

        access("/deny", "*S-1-1-0:(RD)")
        try:
            event = self.pipe(req)
            self.assertEqual(event["kind"], "error", event)
        finally:
            access("/remove:d", "*S-1-1-0")

    def test_names_are_compared_with_exact_case(self):
        (self.root / "VALUE.py").touch()
        with self.assertRaisesRegex(ValueError, "untracked"):
            review.verify_files(self.root, {"value.py"}, None)

    def test_extra_file_inside_gitlink_invalidates_check(self):
        req = self.preview(submodule=True)
        self.slow.unlink()
        folder = self.worktrees / req["review"]
        (folder / "lib" / "value.py").write_bytes(b"value = 1\n")
        event = self.pipe(req)
        self.assertEqual(event["kind"], "error", event)
        self.assertIn("changed", event["data"]["message"])

    def test_self_ignored_package_cannot_join_check(self):
        req = self.preview()
        self.slow.unlink()
        package = self.worktrees / req["review"] / "value"
        package.mkdir()
        (package / ".gitignore").write_bytes(b"*\n")
        (package / "__init__.py").write_bytes(b"value = 1\n")
        event = self.pipe(req)
        self.assertEqual(event["kind"], "error", event)
        self.assertIn(".gitignore", event["data"]["message"])

    def test_recover_after_ref_creation(self):
        req = self.preview()
        self.slow.unlink()
        key = req["review"]
        tree = review.tree(self.worktrees / key)
        self.assertTrue(self.pipe(req)["data"]["tested"])
        self.assertTrue(
            self.pipe(dict(req, op="approve", tree=tree))["data"]["approved"]
        )
        db = store.initdb(self.root)
        self.addCleanup(db.close)
        step = worker.begin(db, dict(req, op="apply"), 1)
        project = self.root / "project"
        branch = "synapse/" + key[:12]
        review.git(project, "branch", branch)
        self.assertIsNone(review.completed_branch(db, key))
        review.git(project, "branch", "-D", branch)
        with patch.object(review, "save_review", side_effect=OSError("crash")):
            with self.assertRaises(OSError):
                review.change(key, "apply", db=db)
        worker.recover(db)
        worker.recover(db)
        self.assertEqual(records.interruptions(db), [])
        self.assertEqual(
            db.execute("SELECT status,tree FROM steps WHERE id=?", (step,)).fetchone(),
            ("done", tree),
        )
        self.assertEqual(review.change(key, "review", db=db)["branch"], branch)
        self.assertEqual(
            review.git(project, "branch", "--list", "synapse/*").strip(), branch
        )

    def test_restart_before_preview_retry(self):
        key = self.preview()["review"]
        db = store.initdb(self.root)
        try:
            run = records.start_run(db, "t")
            step = records.start_step(db, run, "preview", review=key)
        finally:
            db.close()
        choice = dict(op="decide", thread="t", step=step, decision="retry")
        first = self.pipe(choice)["data"]
        (item,) = self.pipe({"op": "init"})["data"]["interrupted"]
        self.assertEqual(item["step"], step)
        retry = self.pipe(choice)["data"]
        self.assertEqual(first, retry)
        request = dict(op="preview", thread="t", **retry)
        self.assertEqual(self.pipe(dict(request, thread="wrong"))["kind"], "error")
        result = self.pipe(request)
        self.assertEqual(result["kind"], "done", result)
        self.assertEqual((self.worktrees / key / "a.txt").read_bytes(), b"two\n")
        self.assertEqual(self.pipe(request)["kind"], "error")
        self.assertEqual(self.pipe({"op": "init"})["data"]["interrupted"], [])

    def test_close_during_check(self):
        req = self.preview()
        config = self.root / "synapse.json"
        config.write_text(json.dumps({"data": str(self.root)}))
        with subprocess.Popen(
            [sys.executable, "-I", "-u", worker.__file__],
            env={**os.environ, "SYNAPSE_CONFIG": str(config)},
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
        ) as engine:
            engine.stdin.write((json.dumps(dict(req, id="r")) + "\n").encode())
            engine.stdin.flush()
            self.processes()
            engine.stdin.close()
            engine.wait(10)
        (item,) = self.pipe({"op": "init"})["data"]["interrupted"]
        self.assertEqual(item["kind"], "check")
        self.assertEqual(
            self.pipe(
                dict(op="decide", thread="t", step=item["step"], decision="give up")
            )["kind"],
            "done",
        )

    def processes(self):
        handles = []
        deadline = time.monotonic() + 10
        for name in ("suite", "child"):
            path = self.worktrees / name
            while not path.exists() or not path.stat().st_size:
                if time.monotonic() > deadline:
                    self.fail(f"{name} did not start")
                time.sleep(0.02)
            pid = int(path.read_text())
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
            self.addCleanup(_winapi.CloseHandle, handle)
            handles.append(handle)
        return handles

    def assert_ended(self, processes, start):
        for handle in processes:
            remaining = max(0, 5 - (time.monotonic() - start))
            self.assertEqual(
                _winapi.WaitForSingleObject(handle, int(remaining * 1000)),
                _winapi.WAIT_OBJECT_0,
            )
        self.assertLess(time.monotonic() - start, 5)

    def test_stop_ends_orphan_and_allows_retest(self):
        req = self.preview()
        key = req["review"]
        db = store.initdb(self.root)
        self.addCleanup(db.close)
        self.enterContext(patch.object(worker, "running", None))
        self.enterContext(patch.object(worker, "stop", threading.Event()))
        events = []

        def send(kind, **data):
            events.append((kind, data))

        self.slow.unlink()
        self.assertTrue(review.change(key, "test", "python")["tested"])
        self.slow.touch()
        worker.request(req, db, send)
        self.addCleanup(worker.running.join, 15)
        processes = self.processes()
        start = time.monotonic()
        worker.request({"op": "cancel"}, db, send)
        worker.running.join(5)
        self.assert_ended(processes, start)
        self.assertEqual([kind for kind, _ in events], ["stopped"])
        self.assertFalse(events[0][1]["tested"])
        self.assertNotIn("log", events[0][1])
        with self.assertRaisesRegex(ValueError, "successful test"):
            review.change(key, "apply")
        self.slow.unlink()
        worker.request(req, db, send)
        worker.running.join(10)
        self.assertEqual(events[-1][0], "done")
        self.assertTrue(events[-1][1]["tested"])

    def test_time_limit_is_reported_and_blocks_apply(self):
        key = self.preview()["review"]
        with patch.object(review, "TEST_TIMEOUT", 1):
            with self.assertRaisesRegex(TimeoutError, "1-second time limit"):
                review.change(key, "test", "python")
        with self.assertRaisesRegex(ValueError, "successful test"):
            review.change(key, "apply")

    def test_closing_worker_ends_orphan(self):
        req = self.preview()
        config = self.root / "synapse.json"
        config.write_text(json.dumps({"data": str(self.root)}))
        with subprocess.Popen(
            [sys.executable, "-I", "-u", worker.__file__],
            env={**os.environ, "SYNAPSE_CONFIG": str(config)},
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
        ) as engine:
            try:
                engine.stdin.write((json.dumps(dict(req, id="test")) + "\n").encode())
                engine.stdin.flush()
                processes = self.processes()
                start = time.monotonic()
                engine.kill()
                engine.wait(5)
                self.assert_ended(processes, start)
            finally:
                engine.kill()

    def test_timeout_ends_batch_file_and_child(self):
        wrapper = self.root / "run tests.cmd"
        wrapper.write_text(f'@"{sys.executable}" -B wait.py\n')
        (self.root / "wait.py").write_text(
            "import time\nwith open('started', 'w') as f:\n    time.sleep(10)\n"
        )
        start = time.monotonic()
        with self.assertRaisesRegex(subprocess.TimeoutExpired, "2 seconds"):
            review.command(self.root, [str(wrapper)], timeout=2)
        self.assertLess(time.monotonic() - start, 7)
        (self.root / "started").unlink()
