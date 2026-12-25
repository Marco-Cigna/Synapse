"""Project check definitions and launch inputs. Never run project code here."""

import ctypes
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tomllib

from inference import cleanenv


APP = Path(__file__).resolve().parent.parent
MAX_FILE = 1024 * 1024
KINDS = ("setup", "build", "test", "lint")
EXTENSIONS = (".exe", ".com", ".cmd", ".bat")


def split(command):
    if (
        not isinstance(command, str)
        or not command.strip()
        or any(c in command for c in "\0\r\n")
    ):
        raise ValueError("Enter a command on one line")
    parse = ctypes.windll.shell32.CommandLineToArgvW
    parse.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_int)]
    parse.restype = ctypes.POINTER(ctypes.c_wchar_p)
    count = ctypes.c_int()
    argv = parse("check " + command, ctypes.byref(count))
    if not argv:
        raise ctypes.WinError()
    try:
        args = argv[1 : count.value]
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.cast(argv, ctypes.c_void_p))
    if not args or not args[0].strip():
        raise ValueError("Enter a program name")
    return args


def definition(data):
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("name"), str)
        or not data["name"].strip()
    ):
        raise ValueError("Check needs a name")
    name = data["name"]
    if data.get("kind") not in KINDS:
        raise ValueError(f"{name}: unknown check kind")
    if type(data.get("timeout")) is not int or not 1 <= data["timeout"] <= 86400:
        raise ValueError(f"{name}: time limit must be between 1 and 86400 seconds")
    if type(data.get("required")) is not bool:
        raise ValueError(f"{name}: required must be true or false")
    try:
        split(data.get("command"))
    except ValueError as error:
        raise ValueError(f"{name}: {error}") from error
    if data.keys() != {"name", "kind", "command", "timeout", "required"}:
        raise ValueError(f"{name}: unexpected field")
    return data.copy()


def variable_names(names):
    if not isinstance(names, (list, tuple)) or any(
        not isinstance(n, str) or not re.fullmatch("[A-Za-z_][A-Za-z_0-9()]*", n)
        for n in names
    ):
        raise ValueError("Invalid environment variable name")
    return sorted({n.upper() for n in names})


def environment(names):
    names = variable_names(names)
    env = cleanenv(" ".join(names))
    return env, [n for n in names if n not in env]


def fingerprint(check, names=()):
    fields = [definition(check), variable_names(names)]
    return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


def executable(program, project, worktree):
    root = Path(worktree).resolve(strict=True)
    excluded = (APP, Path(sys.prefix).resolve())
    path = Path(program)
    if path.anchor or ".." in path.parts or ":" in program or not path.name:
        raise ValueError("Program path must stay in the worktree")
    suffixes = ("",) if path.suffix.lower() in EXTENSIONS else EXTENSIONS

    def find(folder, boundary=None):
        for suffix in suffixes:
            candidate = folder / (program + suffix)
            try:
                if not candidate.is_file():
                    continue
                target = candidate.resolve(strict=True)
            except OSError:
                continue
            if boundary and not target.is_relative_to(boundary):
                raise ValueError("Program leaves its allowed folder")
            if not boundary and target.is_relative_to(root):
                continue
            if target.suffix.lower() in EXTENSIONS and not any(
                target.is_relative_to(p) for p in excluded
            ):
                return target

    if "/" in program or "\\" in program:
        target = find(root, root)
        if target:
            return target
    else:
        if program.lower() in ("python", "python.exe"):
            source = Path(project).resolve(strict=True)
            for folder in (".venv", "venv"):
                interpreter = source / folder / "Scripts/python.exe"
                if interpreter.is_file():
                    target = interpreter.resolve(strict=True)
                    if (
                        target.is_relative_to(source)
                        and not target.is_relative_to(root)
                        and not any(target.is_relative_to(p) for p in excluded)
                    ):
                        return target
        for entry in os.environ.get("PATH", "").split(os.pathsep):
            folder = Path(entry)
            if folder.is_absolute() and not any(
                folder.is_relative_to(p) for p in (root, *excluded)
            ):
                target = find(folder)
                if target:
                    return target
    raise ValueError(f"Cannot find program {program}")


def arguments(check, project, worktree):
    check = definition(check)
    program, *args = split(check["command"])
    try:
        target = executable(program, project, worktree)
        if target.suffix.lower() in (".cmd", ".bat"):
            for index, value in enumerate([str(target), *args]):
                for char in value:
                    if char in '"&|<>^%!' or (index and char in "()") or ord(char) < 32:
                        raise ValueError(f"Batch files cannot safely use {char!r}")
                if " " in value and value.endswith("\\"):
                    raise ValueError(
                        "Batch files cannot safely use a trailing backslash after spaces"
                    )
            path = str(target)
            if " " not in path and ("(" in path or ")" in path):
                cmd = Path(os.environ["SystemRoot"]) / "System32/cmd.exe"
                escaped = path.replace("(", "^(").replace(")", "^)")
                return [str(cmd), "/d", "/v:off", "/c", escaped, *args]
        return [str(target), *args]
    except ValueError as error:
        raise ValueError(f"{check['name']}: {error}") from error


def suggest(project):
    root = Path(project).resolve()
    checks = []

    def add(name, command, kind="test"):
        checks.append(
            dict(name=name, kind=kind, command=command, timeout=300, required=True)
        )

    def read(path):
        try:
            if path.is_file() and path.resolve().is_relative_to(root):
                with path.open("rb") as file:
                    data = file.read(MAX_FILE + 1)
                if 0 < len(data) <= MAX_FILE:
                    return data.decode("utf-8-sig").strip()
        except (OSError, UnicodeError):
            pass
        return ""

    def load_json(name):
        try:
            return json.loads(read(root / name))
        except (ValueError, RecursionError):
            return None

    package = load_json("package.json")
    if isinstance(package, dict) and isinstance(load_json("package-lock.json"), dict):
        add("npm ci", "npm ci", "setup")
    if isinstance(package, dict) and isinstance(package.get("scripts"), dict):
        scripts = package["scripts"]
        for kind in ("build", "test", "lint"):
            if isinstance(scripts.get(kind), str) and scripts[kind].strip():
                add(
                    "npm " + kind,
                    "npm test" if kind == "test" else "npm run " + kind,
                    kind,
                )
    if read(root / "gradlew.bat"):
        add("Gradle", r".\gradlew.bat --no-daemon test")

    def manifest(name):
        data = read(root / name)
        try:
            return data if tomllib.loads(data) else ""
        except (ValueError, RecursionError):
            return ""

    config = manifest("pyproject.toml")
    configs = [root / name for name in ("pytest.ini", "tox.ini", "setup.cfg")]
    configs.extend(root.glob("requirements*.txt"))
    pytest = re.compile(r"\bpytest\b", re.I)
    tests = root / "tests"
    root_tests = any(read(path) for path in root.glob("test*.py"))
    has_tests = any(read(path) for path in tests.glob("test*.py"))
    if pytest.search(config) or any(pytest.search(read(path)) for path in configs):
        add("Python", "python -m pytest")
    elif has_tests and not (tests / "__init__.py").is_file():
        if root_tests:
            add("Python", "python -B -m unittest discover -v")
        add(
            "Python (tests)" if root_tests else "Python",
            "python -B -m unittest discover -s tests -v",
        )
    elif config or has_tests or root_tests:
        add("Python", "python -B -m unittest discover -v")
    if manifest("Cargo.toml"):
        add("Cargo", "cargo test")
    return checks
