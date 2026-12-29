"""Runs install.ps1 from a small copy of this repository, in temporary folders."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class Install(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp(prefix="synapse-source-")).resolve()
        self.addCleanup(shutil.rmtree, self.folder, True)
        self.clone, self.home = self.folder / "clone", self.folder / "Zoë's PC/Synapse"
        for name in ("clone/tools", "clone/engine", "clone/apps/desktop", "bin"):
            (self.folder / name).mkdir(parents=True)
        for name in ("tools/install.ps1", "tools/downloads.json"):
            shutil.copy2(ROOT / name, self.clone / name)
        # Stands in for the Python launcher. Nothing has to be downloaded.
        (self.folder / "bin/py.cmd").write_text(
            '@"%PYTHON%" -m venv --without-pip %4\n'
            '@echo pass > "%~4\\Lib\\site-packages\\pip.py"\n'
        )

    def source(self, version, packages):
        self.clone.joinpath("engine/worker.py").write_text(f"print({version})")
        self.clone.joinpath("engine/requirements.txt").write_text(f"# {packages}")
        build = self.folder / "build/release"
        build.mkdir(parents=True, exist_ok=True)
        build.joinpath("synapse.exe").write_text(str(version))

    def install(self, home=None, **more):
        config = self.folder / "machine.json"
        config.write_text(json.dumps({"install": str(home or self.home), **more}))
        done = subprocess.run(
            [
                *("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass"),
                *("-File", self.clone / "tools/install.ps1", "-SkipBuild"),
                *("-NoShortcut", "-Config", config),
            ],
            env={
                **os.environ,
                "CARGO_TARGET_DIR": str(self.folder / "build"),
                "LOCALAPPDATA": str(self.folder / "local"),
                "PATH": f"{self.folder / 'bin'};{os.environ['PATH']}",
                "PYTHON": sys.executable,
            },
            capture_output=True,
            text=True,
            errors="replace",
        )
        return " ".join(done.stderr.split()) if done.returncode else ""

    def opens(self, home):
        """Start the engine like main.rs does. Return its version and environment."""
        settings = json.loads((home / "synapse.json").read_text("utf-8-sig"))
        python = settings.get("python") or home / ".venv/Scripts/python.exe"
        code = "import runpy, sys; print(sys.prefix); runpy.run_path(sys.argv[1])"
        prefix, version = subprocess.run(
            [python, "-I", "-X", "utf8", "-c", code, home / "engine/worker.py"],
            capture_output=True,
            check=True,
            encoding="utf8",
        ).stdout.split("\n")[:2]
        self.assertEqual((home / "Synapse.exe").read_text(), version)
        return int(version), Path(prefix)

    def test_previous_version_can_still_be_opened(self):
        previous, shared = self.home / "previous", self.home / ".venv"
        self.source(1, "A")
        self.assertEqual(self.install(data=str(self.folder / "data")), "")
        self.assertEqual(self.opens(self.home), (1, shared))
        self.assertFalse(previous.exists())
        self.source(2, "A")
        self.assertEqual(self.install(data=str(self.folder / "data")), "")
        self.assertEqual(self.opens(self.home), (2, shared))
        self.assertEqual(self.opens(previous), (1, shared))
        # Other packages. The old version keeps the ones it was tested with.
        self.source(3, "B")
        self.assertEqual(self.install(), "")
        self.assertEqual(self.opens(self.home), (3, shared))
        self.assertEqual(self.opens(previous), (2, previous / ".venv"))
        kept = json.loads((previous / "synapse.json").read_text("utf-8-sig"))
        self.assertEqual(kept["data"], str(self.folder / "data"))
        self.assertEqual(
            sorted(p.name for p in self.home.iterdir()),
            [".venv", "Synapse.exe", "engine", "previous", "synapse.json"],
        )
        # A file that is in use, then an update that was cut off in the middle.
        self.source(4, "B")
        with (self.home / "engine/worker.py").open():
            self.assertIn("Nothing was installed", self.install())
        self.assertEqual(self.opens(self.home), (3, shared))
        self.assertEqual(self.opens(previous), (3, shared))
        shutil.rmtree(self.home / "engine")
        self.source(5, "C")
        self.assertEqual(self.install(), "")
        self.assertEqual(self.opens(self.home), (5, shared))
        self.assertEqual(self.opens(previous)[0], 3)

    def test_unrelated_staging_folder_survives(self):
        self.source(1, "A")
        sentinel = self.home / "synapse.new/work.txt"
        sentinel.parent.mkdir(parents=True)
        sentinel.write_text("mine")
        self.assertEqual(self.install(), "")
        self.assertEqual(sentinel.read_text(), "mine")

    def test_folders_of_something_else_are_left_alone(self):
        self.source(1, "A")
        theirs = self.folder / "project"
        for name in ("engine", "previous", ".venv"):
            with self.subTest(name):
                (theirs / name).mkdir(parents=True)
                (theirs / name / "work.txt").write_text("")
                self.assertIn("something else", self.install(theirs))
                self.assertEqual(
                    [p.relative_to(theirs).as_posix() for p in theirs.rglob("*")],
                    [name, f"{name}/work.txt"],
                )
                shutil.rmtree(theirs)
        before = sorted(self.clone.rglob("*"))
        self.assertIn("something else", self.install(self.clone))
        self.assertIn("outside", self.install(self.clone / "apps/new"))
        self.assertEqual(sorted(self.clone.rglob("*")), before)
        data = self.home / "previous/data"
        self.assertIn("Every update replaces", self.install(data=str(data)))
        self.assertFalse(self.home.exists())


if __name__ == "__main__":
    unittest.main()
