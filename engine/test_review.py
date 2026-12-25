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

import review, store, worker


SUITE = """import os, subprocess, sys, time, unittest
from pathlib import Path

class Tests(unittest.TestCase):
    def test_run(self):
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

    def preview(self):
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
