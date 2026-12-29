"""Tests for tools/check.py."""

from __future__ import annotations

import io
import os
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))

import check  # noqa: E402


class CheckTests(unittest.TestCase):
    def test_group_selection_and_dependencies(self):
        engine = check.build_checks(ROOT, {"engine"})
        self.assertTrue(all(c.group == "engine" for c in engine))
        names = {c.name for c in engine}
        self.assertTrue({"ruff", "install", "rollback", "schemas"}.issubset(names))
        self.assertTrue(any(n.startswith("engine:test_") for n in names))

        interface = check.build_checks(ROOT, {"interface"})
        self.assertEqual(
            [c.name for c in interface],
            ["prettier", "typecheck", "build", "node-tests", "ui-tests"],
        )
        by_name = {c.name: c for c in interface}
        self.assertEqual(by_name["node-tests"].depends_on, ("build",))
        self.assertEqual(by_name["ui-tests"].depends_on, ("build",))

        desktop = check.build_checks(ROOT, {"desktop"})
        self.assertEqual(
            [c.name for c in desktop], ["rustfmt", "cargo-check", "notices"]
        )
        self.assertEqual(desktop[-1].depends_on, ())

        both = {c.name: c for c in check.build_checks(ROOT, {"interface", "desktop"})}
        self.assertEqual(both["notices"].depends_on, ("build",))

    def test_memory_budget_adapts(self):
        self.assertEqual(check.memory_budget_mb(None), 1024)
        self.assertEqual(check.memory_budget_mb(800), 256)
        self.assertEqual(check.memory_budget_mb(1800), 776)
        self.assertEqual(check.memory_budget_mb(8000), 5600)

    def test_scheduler_respects_memory_and_runs_parallel(self):
        active = 0
        peak = 0
        lock = threading.Lock()

        def slow_ok(_c: check.Check) -> tuple[int, str]:
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep(0.08)
            with lock:
                active -= 1
            return 0, "ok"

        tasks = [
            check.Check(f"t{i}", "engine", [], ROOT, mem_mb=400, runner=slow_ok)
            for i in range(4)
        ]

        peak = 0
        check.run_checks(tasks, jobs=4, mem_provider=lambda: 600)
        self.assertEqual(peak, 1)

        peak = 0
        check.run_checks(tasks, jobs=4, mem_provider=lambda: 8000)
        self.assertGreaterEqual(peak, 2)

    def test_failed_dependency_skips_dependents(self):
        tasks = [
            check.Check("build", "interface", [], ROOT, runner=lambda _c: (1, "boom")),
            check.Check(
                "node-tests",
                "interface",
                [],
                ROOT,
                depends_on=("build",),
                runner=lambda _c: (0, "should not run"),
            ),
        ]
        results = {r.name: r for r in check.run_checks(tasks, jobs=2)}
        self.assertEqual(results["build"].status, "FAIL")
        self.assertEqual(results["node-tests"].status, "SKIP")

    def test_schemas_detects_drift_without_touching_profiles(self):
        with tempfile.TemporaryDirectory(prefix="synapse-check-") as tmp:
            root = Path(tmp)
            profiles = root / "docs" / "profiles"
            profiles.mkdir(parents=True)
            target = profiles / "settings.schema.json"
            target.write_text('{"old": true}\n', encoding="utf8")
            concurrent = profiles / "unrelated.json"
            concurrent.write_text('{"keep": true}\n', encoding="utf8")

            tools = root / "tools"
            tools.mkdir(parents=True)
            (tools / "schemas.py").write_text(
                "from pathlib import Path\n"
                "Path(__file__).resolve().parents[1].joinpath('docs/profiles/settings.schema.json')"
                ".write_text('{\"new\": true}\\n', encoding='utf8')\n",
                encoding="utf8",
            )

            schema_check = check.Check(
                name="schemas",
                group="engine",
                command=[sys.executable, str(tools / "schemas.py")],
                cwd=root,
            )
            code, output = check.run_schemas(root, schema_check)
            self.assertEqual(code, 1)
            self.assertIn("docs/profiles/settings.schema.json", output)
            self.assertEqual(target.read_text(encoding="utf8"), '{"old": true}\n')
            self.assertEqual(concurrent.read_text(encoding="utf8"), '{"keep": true}\n')

    def test_engine_discovery_matches_unittest_and_guards_empty(self):
        with tempfile.TemporaryDirectory(prefix="synapse-discover-") as tmp:
            root = Path(tmp)
            engine = root / "engine"
            engine.mkdir()
            empty_checks = check.build_checks(root, {"engine"})
            discover = next(c for c in empty_checks if c.name == "engine:discover")
            code, out = check.execute_check(discover).status, ""
            self.assertEqual(code, "FAIL")

            (engine / "testRegression.py").write_text(
                "import unittest\nclass T(unittest.TestCase):\n    def test_x(self): self.fail('boom')\n",
                encoding="utf8",
            )
            nested = engine / "subpkg"
            nested.mkdir()
            (nested / "__init__.py").write_text("", encoding="utf8")
            (nested / "testNested.py").write_text(
                "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): pass\n",
                encoding="utf8",
            )
            discovered = {c.name for c in check.build_checks(root, {"engine"})}
            self.assertIn("engine:testRegression", discovered)
            self.assertIn("engine:subpkg.testNested", discovered)

    def test_deliberate_faults_in_temp_copy_fail(self):
        with tempfile.TemporaryDirectory(prefix="synapse-fault-") as tmp:
            root = Path(tmp)
            (root / "engine").mkdir(parents=True)
            (root / "tools").mkdir(parents=True)
            (root / "docs" / "profiles").mkdir(parents=True)
            (root / "apps" / "desktop" / "src").mkdir(parents=True)
            (root / "apps" / "desktop" / "src-tauri" / "src").mkdir(parents=True)

            (root / "engine" / "test_fault.py").write_text(
                "import unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_fail(self): self.fail('deliberate engine fault')\n",
                encoding="utf8",
            )
            (root / "tools" / "test_install.py").write_text(
                "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): pass\n",
                encoding="utf8",
            )
            (root / "tools" / "rollback.py").write_text("pass\n", encoding="utf8")
            (root / "tools" / "schemas.py").write_text("pass\n", encoding="utf8")

            buf = io.StringIO()
            with redirect_stdout(buf):
                code = check.main(["--root", str(root), "engine"])
            self.assertNotEqual(code, 0)
            self.assertIn("FAIL", buf.getvalue())
            self.assertIn("engine:test_fault", buf.getvalue())

            (root / "apps" / "desktop" / "src-tauri" / "src" / "main.rs").write_text(
                "fn   main( ){let   x=1;}\n", encoding="utf8"
            )
            (root / "apps" / "desktop" / "src-tauri" / "Cargo.toml").write_text(
                '[package]\nname = "bad"\nversion = "0.1.0"\nedition = "2021"\n',
                encoding="utf8",
            )
            (root / "tools" / "notices.py").write_text("pass\n", encoding="utf8")

            buf = io.StringIO()
            with redirect_stdout(buf):
                code = check.main(["--root", str(root), "desktop"])
            self.assertNotEqual(code, 0)
            self.assertIn("rustfmt", buf.getvalue())

            (root / "apps" / "desktop" / "package.json").write_text(
                '{"name":"tmp","scripts":{"check":"node -e \\"process.exit(1)\\"",'
                '"build":"node -e \\"process.exit(0)\\"",'
                '"test":"node -e \\"process.exit(0)\\"",'
                '"test:ui":"node -e \\"process.exit(0)\\""}}\n',
                encoding="utf8",
            )
            buf = io.StringIO()
            with redirect_stdout(buf):
                code = check.main(["--root", str(root), "interface"])
            self.assertNotEqual(code, 0)
            self.assertIn("typecheck", buf.getvalue())

    def test_interface_checks_pass_synapse_python_when_unset(self):
        with tempfile.TemporaryDirectory(prefix="synapse-worktree-") as tmp:
            worktree = Path(tmp)
            target = worktree / ".venv" / "Scripts" / "python.exe"
            for prepared in (False, True):
                if prepared:
                    target.parent.mkdir(parents=True)
                    target.touch()
                    self.assertNotEqual(str(target), sys.executable)
                    self.assertEqual(check.resolve_python(worktree), str(target))

                for override in (None, "", "custom-python.exe"):
                    with self.subTest(prepared=prepared, override=override):
                        with mock.patch.dict(os.environ):
                            if override is None:
                                os.environ.pop("SYNAPSE_PYTHON", None)
                            else:
                                os.environ["SYNAPSE_PYTHON"] = override
                            checks = check.build_checks(worktree, {"interface"})
                        self.assertTrue(checks)
                        for item in checks:
                            self.assertIsNotNone(item.env)
                            self.assertEqual(
                                item.env["SYNAPSE_PYTHON"], override or sys.executable
                            )

    def test_non_utf8_stdout_prints_unicode_failure_output(self):
        with tempfile.TemporaryDirectory(prefix="synapse-unicode-") as tmp:
            root = Path(tmp)
            (root / "engine").mkdir(parents=True)
            (root / "tools").mkdir(parents=True)
            (root / "docs" / "profiles").mkdir(parents=True)
            (root / "engine" / "test_unicode.py").write_text(
                "import sys, unittest\n"
                "class T(unittest.TestCase):\n"
                "    def test_fail(self):\n"
                "        sys.stdout.buffer.write('\\u2716 opening repairs only interrupted work\\n'.encode('utf8'))\n"
                "        self.fail('cross \\u2716 mark')\n",
                encoding="utf8",
            )
            (root / "tools" / "test_install.py").write_text(
                "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): pass\n",
                encoding="utf8",
            )
            (root / "tools" / "rollback.py").write_text("pass\n", encoding="utf8")
            (root / "tools" / "schemas.py").write_text("pass\n", encoding="utf8")

            raw = io.BytesIO()
            stream = io.TextIOWrapper(raw, encoding="cp1252", errors="strict")
            with redirect_stdout(stream):
                code = check.main(["--root", str(root), "engine"])
            stream.flush()
            text = raw.getvalue().decode("cp1252")
            self.assertNotEqual(code, 0)
            self.assertIn("engine:test_unicode", text)
            self.assertIn("opening repairs only interrupted work", text)


if __name__ == "__main__":
    unittest.main()
