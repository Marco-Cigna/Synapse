"""Offline fixtures for Windows project checks."""

import _winapi
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import checks
import review


class Checks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.work = self.root / "work tree"
        self.project = self.root / "project"
        self.tools = self.root / "tools"
        for folder in (self.work, self.project, self.tools):
            folder.mkdir()
        self.check = dict(
            name="Unit", kind="test", command="python", timeout=12, required=True
        )
        self.python = Path(sys._base_executable).resolve()

    def args(self, *args):
        check = dict(self.check, command=subprocess.list2cmdline(args))
        return checks.arguments(check, self.project, self.work)

    def test_real_program(self):
        values = [
            "two words",
            'a"b',
            "&",
            "%PATH%",
            "^",
            "!",
            "a b\\",
            "\u4e2d\u6587",
            "",
        ]
        with patch.dict(
            os.environ,
            PATH=str(self.python.parent),
            CHECK_LISTED="private",
            CHECK_OTHER="hidden",
        ):
            env, missing = checks.environment(["check_listed", "CHECK_ABSENT"])
            self.assertEqual(missing, ["CHECK_ABSENT"])
            script = """import json,os,sys
assert os.environ['CHECK_LISTED']=='private'
assert 'CHECK_OTHER' not in os.environ
print(json.dumps(sys.argv[1:]))
"""
            (self.work / "echo.py").write_text(script)
            with patch.object(sys, "prefix", str(self.root / "prefix")):
                args = self.args("python", "-I", "echo.py", *values)
            with patch.object(review, "cleanenv", return_value=env):
                self.assertEqual(json.loads(review.command(self.work, args)), values)

    def test_batch(self):
        (self.work / "echo.py").write_text(
            "import json,sys; print(json.dumps(sys.argv[1:]))"
        )
        for ext in ("bat", "cmd"):
            with self.subTest(ext=ext):
                file = self.work / f"echo.{ext}"
                file.write_text(f'@"{self.python}" -I echo.py %*\n')
                program = ".\\" + file.name
                values = ["two words", "end\\", "\u4e2d\u6587", ""]
                args = self.args(program, *values)
                self.assertEqual(json.loads(review.command(self.work, args)), values)
                for char in '"&|<>^%!()':
                    with self.assertRaises(ValueError) as raised:
                        self.args(program, "a" + char + "b")
                    self.assertIn(char, str(raised.exception))
                with self.assertRaisesRegex(ValueError, "backslash"):
                    self.args(program, "a b\\")

    def test_path(self):
        app = self.root / "app"
        prefix = self.root / "prefix"
        app.mkdir()
        prefix.mkdir()
        folders = [self.work, app, prefix, self.tools]
        path = os.pathsep.join(["", ".", "relative", *map(str, folders)])
        with (
            patch.dict(os.environ, PATH=path),
            patch.object(checks, "APP", app),
            patch.object(sys, "prefix", str(prefix)),
        ):
            for name in ("npm.cmd", "python.exe", "git.exe"):
                for folder in folders:
                    (folder / name).touch()
                program = Path(name).stem
                self.assertEqual(self.args(program), [str(self.tools / name)])
                (self.tools / name).unlink()
                with self.assertRaisesRegex(ValueError, "Unit"):
                    self.args(program)
            for folder in ("venv", ".venv"):
                exe = self.project / folder / "Scripts/python.exe"
                exe.parent.mkdir(parents=True)
                exe.touch()
                self.assertEqual(self.args("python"), [str(exe)])

    def test_boundary(self):
        (self.tools / "outside.exe").touch()
        _winapi.CreateJunction(str(self.tools), str(self.work / "junction"))
        for name in (
            r"..\tools\outside.exe",
            r"junction\outside.exe",
            str(self.tools / "outside.exe"),
            r"C:outside.exe",
            r"\outside.exe",
        ):
            with self.assertRaisesRegex(ValueError, "Unit"):
                self.args(name)
        with patch.dict(os.environ, PATH=str(self.work / "junction")):
            with self.assertRaises(ValueError):
                self.args("outside")

    def test_validation(self):
        for key, value in [
            ("kind", "unknown"),
            ("timeout", True),
            ("timeout", 0),
            ("timeout", 86401),
            ("required", 1),
            ("command", ""),
            ("command", "a\0b"),
            ("extra", "oops"),
        ]:
            with self.assertRaisesRegex(ValueError, "Unit"):
                checks.definition({**self.check, key: value})
        with self.assertRaises(ValueError):
            checks.environment(["BAD OTHER"])

    def test_fingerprint(self):
        names = ["FIRST", "SECOND"]
        key = checks.fingerprint(self.check, names)
        with patch.dict(os.environ, FIRST="private"):
            self.assertEqual(
                key,
                checks.fingerprint(
                    json.loads(json.dumps(self.check, sort_keys=True)), names[::-1]
                ),
            )
        self.assertNotEqual(key, checks.fingerprint(self.check))
        for field, value in dict(
            name="Other", kind="lint", command="git", timeout=13, required=False
        ).items():
            self.assertNotEqual(
                key, checks.fingerprint({**self.check, field: value}, names)
            )

    def test_suggestions(self):
        self.assertEqual(checks.suggest(self.project), [])
        files = {
            "package.json": '{"scripts":{"test":"node test.js","lint":"lint","build":"build"}}',
            "gradlew.bat": "@exit 1",
            "pyproject.toml": '[project]\nname="sample"',
            "Cargo.toml": '[package]\nname="sample"',
        }
        for name, contents in files.items():
            (self.project / name).write_text(contents)
        found = [checks.definition(c)["command"] for c in checks.suggest(self.project)]
        self.assertEqual(
            found,
            [
                "npm run build",
                "npm test",
                "npm run lint",
                r".\gradlew.bat --no-daemon test",
                "python -B -m unittest discover -v",
                "cargo test",
            ],
        )
        for bad in (b"\xff", b"x" * (checks.MAX_FILE + 1)):
            for name in files:
                (self.project / name).write_bytes(bad)
            self.assertEqual(checks.suggest(self.project), [])
        for name in ("package.json", "pyproject.toml", "Cargo.toml"):
            (self.project / name).write_text("{")
        self.assertEqual(checks.suggest(self.project), [])

    def test_discovery(self):
        tests = self.work / "tests"
        tests.mkdir()
        (tests / "test_one.py").write_text(
            "import unittest\nclass One(unittest.TestCase):\n    def test_one(self): pass\n"
        )
        for package in (False, True):
            if package:
                (tests / "__init__.py").touch()
            (check,) = checks.suggest(self.work)
            with (
                patch.object(sys, "prefix", str(self.root / "prefix")),
                patch.dict(os.environ, PATH=str(self.python.parent)),
            ):
                args = checks.arguments(check, self.project, self.work)
            self.assertIn("Ran 1 test", review.command(self.work, args))

    def test_mixed_discovery(self):
        tests = self.work / "tests"
        tests.mkdir()
        case = (
            "import unittest\nclass One(unittest.TestCase):\n    def test_one(self): "
        )
        (tests / "test_one.py").write_text(case + "pass")
        (self.work / "test_root.py").write_text(case + "self.fail('root failure')")
        root, nested = checks.suggest(self.work)
        self.assertNotEqual(root["name"], nested["name"])
        self.assertTrue(root["required"] and nested["required"])
        with (
            patch.object(sys, "prefix", str(self.root / "prefix")),
            patch.dict(os.environ, PATH=str(self.python.parent)),
        ):
            root_args = checks.arguments(root, self.project, self.work)
            nested_args = checks.arguments(nested, self.project, self.work)
        with self.assertRaisesRegex(ValueError, "root failure"):
            review.command(self.work, root_args)
        self.assertIn("Ran 1 test", review.command(self.work, nested_args))

    def test_pytest(self):
        for name, data in [
            ("pyproject.toml", "[tool.pytest.ini_options]"),
            ("pytest.ini", "[pytest]"),
            ("tox.ini", "[pytest]"),
            ("setup.cfg", "[tool:pytest]"),
            ("requirements-dev.txt", "pytest>=7"),
        ]:
            path = self.project / name
            path.write_text(data)
            (check,) = checks.suggest(self.project)
            self.assertEqual(check["command"], "python -m pytest")
            path.unlink()

    def test_setup(self):
        (self.project / "package.json").write_text('{"scripts":{"test":"node test"}}')
        (self.project / "package-lock.json").write_text("{}")
        setup, test = checks.suggest(self.project)
        self.assertEqual(
            (setup["kind"], setup["command"], test["command"]),
            ("setup", "npm ci", "npm test"),
        )

    def test_parentheses(self):
        with patch.dict(os.environ, {"ProgramFiles(x86)": "fixture"}):
            env, missing = checks.environment(["ProgramFiles(x86)"])
            self.assertFalse(missing)
            self.assertEqual(env["PROGRAMFILES(X86)"], "fixture")
        for name in ("Tools(x86)", "Program Files (x86)"):
            folder = self.root / name
            folder.mkdir()
            for ext in ("cmd", "bat"):
                (folder / f"yarn.{ext}").write_text("@echo %~1 %~2\n")
                with patch.dict(os.environ, PATH=str(folder)):
                    args = self.args("yarn." + ext, "test", "two words")
                self.assertEqual(review.command(self.work, args), "test two words")
