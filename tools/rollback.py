"""Check upgrades and restoring a copy after a format change.

    python tools/rollback.py [commit or tag ...]

Without arguments it checks 0.1 and every release tag. Both engines run on a temporary
data folder, and no prompt is sent."""

import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIRST = "47c99e6"  # 0.1 has no tag.


def git(*args):
    return subprocess.run(["git", "-C", ROOT, *args], check=True, capture_output=True)


@contextmanager
def engine(folder, config):
    """Start one version's engine and yield a function that asks it something."""
    process = subprocess.Popen(
        [sys.executable, "-I", "-u", "-X", "utf8", folder / "worker.py"],
        env={**os.environ, "SYNAPSE_CONFIG": str(config)},
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        encoding="utf8",
    )

    def ask(op, **args):
        process.stdin.write(json.dumps({"id": op, "op": op, **args}) + "\n")
        process.stdin.flush()
        for line in process.stdout:
            event = json.loads(line)
            if event["kind"] == "error":
                raise SystemExit(f"{folder}: {op} failed. {event['data']['message']}")
            if event["kind"] == "done":
                return event["data"]
        raise SystemExit(f"{folder}: the engine stopped during {op}.")

    try:
        yield ask
    finally:
        process.stdin.close()
        process.stdout.close()
        process.wait(20)


def visit(folder, config, name, seen):
    """Open the data, compare it with what was there, then add to it."""
    with engine(folder, config) as ask:
        state = ask("init")
        found = state["workspace"].get("threads", [])
        assert found == seen["threads"], f"{name}: conversations differ"
        assert state["settings"]["instructions"] == seen["instructions"], name
        thread = {
            "id": name,
            "project": "p",
            "title": f"From {name}",
            "messages": [{"role": "user", "content": f"Grüße from {name} \u2764"}],
        }
        project = {"id": "p", "name": "Test", "path": "", "team": {}}
        seen["threads"] = [thread, *found]
        ask(
            "save",
            order={
                "current": name,
                "paused": False,
                "threads": [x["id"] for x in seen["threads"]],
                "projects": ["p"],
                "tasks": [],
            },
            changed={"threads": [thread], "projects": [project], "tasks": []},
        )
        seen["instructions"] = f"Answer like {name}"
        settings = {**state["settings"], "instructions": seen["instructions"]}
        ask("settings", rev=state["rev"], settings=settings)


def refused(folder, config, file):
    before = file.read_bytes()
    result = subprocess.run(
        [sys.executable, "-I", "-u", "-X", "utf8", folder / "worker.py"],
        env={**os.environ, "SYNAPSE_CONFIG": str(config)},
        input='{"id":"init","op":"init"}\n',
        capture_output=True,
        encoding="utf8",
        timeout=20,
    )
    assert result.returncode and "newer version" in result.stderr, result.stderr
    assert "synapse.previous.sqlite" in result.stderr, result.stderr
    assert file.read_bytes() == before, "An older version changed the database"


def version(file):
    with sqlite3.connect(file) as db:
        number = db.execute("PRAGMA user_version").fetchone()[0]
    db.close()
    return number // 100


def check(ref):
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        tmp = Path(tmp)
        with tarfile.open(
            fileobj=io.BytesIO(git("archive", ref, "engine").stdout)
        ) as t:
            t.extractall(tmp, filter="data")
        config = tmp / "synapse.json"
        config.write_text(json.dumps({"data": str(tmp / "data")}), "utf8")
        seen = {"threads": [], "instructions": ""}
        old, new = tmp / "engine", ROOT / "engine"
        file = tmp / "data" / "synapse.sqlite"
        visit(old, config, "old", seen)
        saved = seen.copy()
        previous = version(file)
        visit(new, config, "new", seen)
        if previous != version(file):
            refused(old, config, file)
            shutil.copyfile(file.with_name("synapse.previous.sqlite"), file)
            seen = saved
        visit(old, config, "restored", seen)
        visit(new, config, "again", seen)
    print(
        f"{ref}: upgrade and return preserved the expected conversations and settings"
    )


if __name__ == "__main__":
    tags = git("tag", "--list", "v*").stdout.decode().split()
    for ref in sys.argv[1:] or [FIRST, "b8f57be", *tags]:
        check(ref)
