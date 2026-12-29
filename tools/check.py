"""Run Synapse checks side by side, adapting to free memory."""

from __future__ import annotations

import argparse
import ctypes
import fnmatch
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

GROUPS = ("engine", "interface", "desktop")
DEFAULT_TAIL = 40
RESERVE_MB = 1024


@dataclass(frozen=True)
class Check:
    name: str
    group: str
    command: list[str]
    cwd: Path
    mem_mb: int = 200
    depends_on: tuple[str, ...] = ()
    runner: Callable[[Check], tuple[int, str]] | None = None
    env: dict[str, str] | None = None


@dataclass
class Result:
    name: str
    status: str
    duration: float
    output: str = ""


class _MemoryStatusEx(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_ulong),
        ("dwMemoryLoad", ctypes.c_ulong),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


def free_memory_mb() -> int | None:
    if sys.platform == "win32":
        status = _MemoryStatusEx()
        status.dwLength = ctypes.sizeof(_MemoryStatusEx)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return int(status.ullAvailPhys // (1024 * 1024))
        return None
    meminfo = Path("/proc/meminfo")
    if meminfo.exists():
        for line in meminfo.read_text("utf8").splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    return None


def memory_budget_mb(available_mb: int | None) -> int:
    if available_mb is None:
        return 1024
    return max(256, min(int(available_mb * 0.7), max(256, available_mb - RESERVE_MB)))


def resolve_python(root: Path) -> str:
    candidates = [
        root / ".venv" / "Scripts" / "python.exe",
        root / ".venv" / "bin" / "python",
    ]
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return sys.executable


def resolve_tool(name: str) -> list[str]:
    if sys.platform == "win32" and name in ("npm", "npx"):
        found = shutil.which(f"{name}.cmd") or shutil.which(name)
        return [found or f"{name}.cmd"]
    found = shutil.which(name)
    if found:
        return [found]
    if name == "ruff":
        local_ruff = (
            Path.home()
            / ".local"
            / "bin"
            / ("ruff.exe" if sys.platform == "win32" else "ruff")
        )
        if local_ruff.exists():
            return [str(local_ruff)]
        uvx = shutil.which("uvx")
        if uvx:
            return [uvx, "ruff"]
    return [name]


def snapshot_folder(folder: Path) -> dict[Path, bytes]:
    if not folder.exists():
        return {}
    return {
        path.relative_to(folder): path.read_bytes()
        for path in sorted(folder.rglob("*"))
        if path.is_file()
    }


def run_process(
    command: list[str], cwd: Path, env: dict[str, str] | None = None
) -> tuple[int, str]:
    try:
        done = subprocess.run(
            command,
            cwd=cwd,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf8",
            errors="replace",
        )
    except FileNotFoundError as exc:
        return 127, f"Command not found: {command[0]} ({exc})"
    output = done.stdout
    if done.stderr:
        output = f"{output}\n{done.stderr}" if output else done.stderr
    return done.returncode, output


def run_schemas(root: Path, check: Check) -> tuple[int, str]:
    script = root / "tools" / "schemas.py"
    profiles = root / "docs" / "profiles"
    with tempfile.TemporaryDirectory(prefix="synapse-schemas-") as tmp:
        tmp_root = Path(tmp)
        (tmp_root / "tools").mkdir(parents=True)
        generated_dir = tmp_root / "docs" / "profiles"
        generated_dir.mkdir(parents=True)
        tmp_script = tmp_root / "tools" / "schemas.py"
        shutil.copy2(script, tmp_script)
        env = dict(os.environ)
        existing_py = env.get("PYTHONPATH", "")
        engine_path = str(root / "engine")
        env["PYTHONPATH"] = (
            f"{engine_path}{os.pathsep}{existing_py}" if existing_py else engine_path
        )
        code, output = run_process([check.command[0], str(tmp_script)], root, env=env)
        if code != 0:
            return code, output
        generated = snapshot_folder(generated_dir)
        changed: list[str] = []
        for rel, body in generated.items():
            current = profiles / rel
            if not current.is_file() or current.read_bytes() != body:
                changed.append(rel.as_posix())
        if changed:
            lines = ["Generated files out of date:"]
            lines.extend(f"  docs/profiles/{name}" for name in changed)
            if output.strip():
                lines.append(output.strip())
            return 1, "\n".join(lines)
        return 0, output


def discover_engine_tests(engine_dir: Path) -> list[Path]:
    found: list[Path] = []
    if not engine_dir.is_dir():
        return found

    def walk(folder: Path) -> None:
        for entry in sorted(folder.iterdir()):
            if entry.is_file() and fnmatch.fnmatch(entry.name, "test*.py"):
                found.append(entry)
            elif (
                entry.is_dir()
                and entry.name != "__pycache__"
                and (entry / "__init__.py").is_file()
            ):
                walk(entry)

    walk(engine_dir)
    return found


def run_notices(check: Check) -> tuple[int, str]:
    with tempfile.TemporaryDirectory(prefix="synapse-notices-") as tmp:
        target = Path(tmp) / "NOTICES.txt"
        return run_process([*check.command, str(target)], check.cwd)


def build_checks(root: Path, selected: set[str]) -> list[Check]:
    python = resolve_python(root)
    npm = resolve_tool("npm")
    npx = resolve_tool("npx")
    ruff = resolve_tool("ruff")
    desktop = root / "apps" / "desktop"
    checks: list[Check] = []

    if "engine" in selected:
        checks.append(
            Check(
                name="ruff",
                group="engine",
                command=[*ruff, "format", "--check", "engine", "tools"],
                cwd=root,
                mem_mb=150,
            )
        )
        engine_dir = root / "engine"
        engine_tests = discover_engine_tests(engine_dir)
        if not engine_tests:
            checks.append(
                Check(
                    name="engine:discover",
                    group="engine",
                    command=[],
                    cwd=root,
                    mem_mb=100,
                    runner=lambda _c: (
                        1,
                        f"No engine tests discovered in {engine_dir}",
                    ),
                )
            )
        for test_file in engine_tests:
            rel = test_file.relative_to(engine_dir).with_suffix("")
            label = ".".join(rel.parts)
            checks.append(
                Check(
                    name=f"engine:{label}",
                    group="engine",
                    command=[
                        python,
                        "-m",
                        "unittest",
                        "discover",
                        "-s",
                        str(test_file.parent),
                        "-t",
                        str(engine_dir),
                        "-p",
                        test_file.name,
                    ],
                    cwd=root,
                    mem_mb=250,
                )
            )
        checks.append(
            Check(
                name="install",
                group="engine",
                command=[
                    python,
                    "-m",
                    "unittest",
                    "discover",
                    "-s",
                    "tools",
                    "-p",
                    "test_install.py",
                ],
                cwd=root,
                mem_mb=150,
            )
        )
        checks.append(
            Check(
                name="rollback",
                group="engine",
                command=[python, str(root / "tools" / "rollback.py")],
                cwd=root,
                mem_mb=250,
            )
        )
        checks.append(
            Check(
                name="schemas",
                group="engine",
                command=[python, str(root / "tools" / "schemas.py")],
                cwd=root,
                mem_mb=150,
                runner=lambda c: run_schemas(root, c),
            )
        )

    if "interface" in selected:
        interface_env = dict(os.environ)
        if not interface_env.get("SYNAPSE_PYTHON"):
            interface_env["SYNAPSE_PYTHON"] = sys.executable
        checks.extend(
            [
                Check(
                    name="prettier",
                    group="interface",
                    command=[*npx, "--no-install", "prettier", "--check", "."],
                    cwd=desktop,
                    mem_mb=200,
                    env=interface_env,
                ),
                Check(
                    name="typecheck",
                    group="interface",
                    command=[*npm, "run", "check"],
                    cwd=desktop,
                    mem_mb=400,
                    env=interface_env,
                ),
                Check(
                    name="build",
                    group="interface",
                    command=[*npm, "run", "build"],
                    cwd=desktop,
                    mem_mb=450,
                    env=interface_env,
                ),
                Check(
                    name="node-tests",
                    group="interface",
                    command=[*npm, "test"],
                    cwd=desktop,
                    mem_mb=300,
                    depends_on=("build",),
                    env=interface_env,
                ),
                Check(
                    name="ui-tests",
                    group="interface",
                    command=[*npm, "run", "test:ui"],
                    cwd=desktop,
                    mem_mb=700,
                    depends_on=("build",),
                    env=interface_env,
                ),
            ]
        )

    if "desktop" in selected:
        notices_deps = ("build",) if "interface" in selected else ()
        checks.extend(
            [
                Check(
                    name="rustfmt",
                    group="desktop",
                    command=[
                        "rustfmt",
                        "--check",
                        "--edition",
                        "2021",
                        str(desktop / "src-tauri" / "src" / "main.rs"),
                    ],
                    cwd=root,
                    mem_mb=100,
                ),
                Check(
                    name="cargo-check",
                    group="desktop",
                    command=[
                        "cargo",
                        "check",
                        "--locked",
                        "--manifest-path",
                        str(desktop / "src-tauri" / "Cargo.toml"),
                    ],
                    cwd=root,
                    mem_mb=600,
                ),
                Check(
                    name="notices",
                    group="desktop",
                    command=[python, str(root / "tools" / "notices.py")],
                    cwd=root,
                    mem_mb=200,
                    depends_on=notices_deps,
                    runner=run_notices,
                ),
            ]
        )

    return checks


def execute_check(check: Check) -> Result:
    started = time.perf_counter()
    if check.runner is not None:
        code, output = check.runner(check)
    else:
        code, output = run_process(check.command, check.cwd, env=check.env)
    duration = time.perf_counter() - started
    return Result(
        name=check.name,
        status="PASS" if code == 0 else "FAIL",
        duration=duration,
        output=output,
    )


def run_checks(
    checks: list[Check],
    *,
    jobs: int | None = None,
    sequential: bool = False,
    mem_provider: Callable[[], int | None] = free_memory_mb,
    on_result: Callable[[Result], None] | None = None,
) -> list[Result]:
    if not checks:
        return []

    max_workers = 1 if sequential else max(1, jobs or min(os.cpu_count() or 4, 6))
    depended_on = {dep for check in checks for dep in check.depends_on}
    pending = sorted(checks, key=lambda c: 0 if c.name in depended_on else 1)
    completed: dict[str, Result] = {}
    results: list[Result] = []
    running: dict[Future[Result], Check] = {}
    lock = threading.Lock()

    def record(result: Result) -> None:
        with lock:
            completed[result.name] = result
            results.append(result)
        if on_result:
            on_result(result)

    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        while pending or running:
            progressed = False
            still_pending: list[Check] = []
            inflight_mb = sum(c.mem_mb for c in running.values())
            budget_mb = memory_budget_mb(mem_provider())

            for check in pending:
                failed_dep = next(
                    (
                        dep
                        for dep in check.depends_on
                        if dep in completed and completed[dep].status != "PASS"
                    ),
                    None,
                )
                if failed_dep is not None:
                    record(
                        Result(
                            name=check.name,
                            status="SKIP",
                            duration=0.0,
                            output=f"Skipped because {failed_dep} did not pass.",
                        )
                    )
                    progressed = True
                    continue

                deps_ready = all(dep in completed for dep in check.depends_on)
                can_launch = (
                    deps_ready
                    and len(running) < max_workers
                    and (not running or inflight_mb + check.mem_mb <= budget_mb)
                )
                if can_launch:
                    running[pool.submit(execute_check, check)] = check
                    inflight_mb += check.mem_mb
                    progressed = True
                else:
                    still_pending.append(check)

            pending = still_pending
            if not running:
                if pending and not progressed:
                    for check in pending:
                        record(
                            Result(
                                name=check.name,
                                status="FAIL",
                                duration=0.0,
                                output="Unresolved dependency cycle.",
                            )
                        )
                    break
                continue

            done_futures, _ = wait(running.keys(), return_when=FIRST_COMPLETED)
            for fut in done_futures:
                running.pop(fut)
                record(fut.result())

    return results


def tail_lines(text: str, limit: int) -> str:
    lines = text.strip().splitlines()
    if not lines:
        return "(no output)"
    return "\n".join(lines[-limit:])


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run Synapse checks side by side, adapting to free memory."
    )
    parser.add_argument(
        "groups",
        nargs="*",
        choices=[*GROUPS, "all"],
        help="Check groups to run (default: all).",
    )
    parser.add_argument(
        "--jobs", type=int, default=None, help="Maximum parallel checks."
    )
    parser.add_argument(
        "--sequential",
        action="store_true",
        help="Run checks one after another.",
    )
    parser.add_argument(
        "--tail",
        type=int,
        default=DEFAULT_TAIL,
        help=f"Lines of log to print for each failed check (default: {DEFAULT_TAIL}).",
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Repository root path.",
    )
    return parser.parse_args(argv)


def write_line(text: str, stream=None) -> None:
    out = sys.stdout if stream is None else stream
    encoding = getattr(out, "encoding", None) or "utf-8"
    try:
        out.write(f"{text}\n")
    except UnicodeEncodeError:
        safe = text.encode(encoding, errors="replace").decode(
            encoding, errors="replace"
        )
        out.write(f"{safe}\n")
    out.flush()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    selected = (
        set(GROUPS) if not args.groups or "all" in args.groups else set(args.groups)
    )
    root = args.root.resolve()
    checks = build_checks(root, selected)
    name_width = max((len(c.name) for c in checks), default=10)
    started = time.perf_counter()

    def print_line(res: Result) -> None:
        write_line(f"{res.status:4}  {res.name:<{name_width}}  {res.duration:6.1f}s")

    results = run_checks(
        checks,
        jobs=args.jobs,
        sequential=args.sequential,
        on_result=print_line,
    )
    total = time.perf_counter() - started
    failed = [r for r in results if r.status == "FAIL"]
    skipped = [r for r in results if r.status == "SKIP"]
    passed = [r for r in results if r.status == "PASS"]

    for res in failed:
        write_line(f"\n--- {res.name} (last {args.tail} lines) ---")
        write_line(tail_lines(res.output, args.tail))

    summary = f"\n{len(passed)} passed, {len(failed)} failed"
    if skipped:
        summary += f", {len(skipped)} skipped"
    summary += f" in {total:.1f}s"
    write_line(summary)
    return 1 if failed or skipped else 0


if __name__ == "__main__":
    raise SystemExit(main())
