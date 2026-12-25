"""Detached patch previews. Only an explicit apply creates a new local branch."""

from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryFile
import os, shutil, stat, sys, time, json, re, subprocess, uuid
from profiles import DATA
from inference import cleanenv
from lifetime import guarded_process

TEST_TIMEOUT = 300


def check_stop(cancel):
    if cancel is not None and cancel.is_set():
        raise InterruptedError("Tests stopped")


def command(cwd, args, stdin=None, timeout=60, cancel=None):
    check_stop(cancel)
    deadline = time.monotonic() + timeout
    with TemporaryFile() if stdin else nullcontext(subprocess.DEVNULL) as source:
        if stdin:
            source.write(stdin)
            source.seek(0)
        with guarded_process(
            args,
            cwd=cwd,
            env=cleanenv(),
            stdin=source,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as process:
            while True:
                check_stop(cancel)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(args, timeout)
                try:
                    stdout, stderr = process.communicate(
                        timeout=min(remaining, 0.1) if cancel is not None else remaining
                    )
                    break
                except subprocess.TimeoutExpired:
                    continue
    check_stop(cancel)
    if process.returncode:
        raise ValueError(
            (stderr or stdout).decode(errors="replace")[-800:] or "Command failed"
        )
    return (
        (stdout + (stderr if args[0] != "git" else b""))
        .decode(errors="replace")
        .rstrip("\r\n")
    )


def git(cwd, *args, stdin=None, cancel=None):
    return command(
        cwd,
        [
            "git",
            "-c",
            "core.hooksPath=NUL",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.longpaths=true",
            "-c",
            "diff.external=",
            *args,
        ],
        stdin,
        cancel=cancel,
    )


def repo(path):
    p = Path(path)
    if not p.is_absolute() or str(p).startswith("\\\\") or not p.is_dir():
        raise ValueError("Choose a local Git project folder.")
    if p.resolve() != Path(git(p, "rev-parse", "--show-toplevel")).resolve():
        raise ValueError("Use the Git root directory.")
    return p.resolve()


def get_files(path, files):
    if not files:
        return ""
    root = repo(path)
    out = ""
    for name in files[:8]:
        f = (root / name).resolve()
        if (
            not f.is_relative_to(root)
            or not f.is_file()
            or f.stat().st_size > 50000
            or f.suffix.lower()
            not in (
                ".txt",
                ".md",
                ".java",
                ".py",
                ".ts",
                ".tsx",
                ".js",
                ".rs",
                ".css",
                ".kt",
                ".gradle",
                ".html",
            )
        ):
            raise ValueError("Select a small source file inside the repository.")
        git(root, "ls-files", "--error-unmatch", "--", f.relative_to(root).as_posix())
        out += "\n\n" + name + "\n" + f.read_text(encoding="utf8")
    return out


def tree(folder, cancel=None):
    git(folder, "diff", "--quiet", cancel=cancel)
    if git(folder, "ls-files", "--others", "--exclude-standard", cancel=cancel):
        raise ValueError("Unexpected untracked files in worktree.")
    return git(folder, "write-tree", cancel=cancel)


def preview(path, diff):
    root = repo(path)
    if len(diff) > 300000 or "\x00" in diff or "GIT binary patch" in diff:
        raise ValueError("Use a text patch under 300 KB.")
    wid = uuid.uuid4().hex
    base = git(root, "rev-parse", "HEAD")
    folder = DATA / "worktrees" / wid
    folder.parent.mkdir(parents=True, exist_ok=True)
    git(root, "worktree", "add", "--detach", str(folder), base)
    try:
        git(
            folder,
            "apply",
            "--index",
            "--whitespace=error",
            "-",
            stdin=(diff.strip("\r\n") + "\n").encode(),
        )
        git(folder, "diff", "--cached", "--check")
        raw = git(folder, "diff", "--cached", "--no-ext-diff", "--no-textconv")
        if not raw or " 120000" in raw or " 160000" in raw:
            raise ValueError("Empty or unsupported symlink/submodule diff")
        rec = {
            "id": wid,
            "base": base,
            "tree": tree(folder),
            "path": str(root),
            "patch": raw,
            "check": "Diff clean",
            "tested": False,
        }
        (folder.parent / (wid + ".json")).write_text(json.dumps(rec), encoding="utf8")
        return rec
    except Exception:
        if folder.resolve().parent == (DATA / "worktrees").resolve():
            git(root, "worktree", "remove", "--force", str(folder))
        raise


def verify(folder, rec, cancel=None):
    if (
        git(folder, "rev-parse", "HEAD", cancel=cancel) != rec["base"]
        or tree(folder, cancel) != rec["tree"]
    ):
        raise ValueError("Worktree has changed. Review the new patch.")


def run_tests(folder, rec, suite, args, cancel):
    verify(folder, rec, cancel)
    start = time.monotonic()
    out = command(folder, args, timeout=TEST_TIMEOUT, cancel=cancel)
    count = re.search(r"Ran (\d+) tests? in ", out) if suite == "python" else None
    if suite == "python" and (not count or int(count[1]) < 1):
        raise ValueError("No Python tests discovered")
    result = (
        f"{count[1]} test{'s' if int(count[1]) != 1 else ''} passed"
        if count
        else suite + " exited 0"
    ) + f" · {time.monotonic() - start:.1f} s"
    if tree(folder, cancel) != rec["tree"]:
        raise ValueError("Tests changed files. Inspect the worktree first.")
    check_stop(cancel)
    rec.update(tested=True, check=result, log=out[-2000:])


def change(wid, action, suite="", cancel=None):
    if not re.fullmatch("[a-f0-9]{32}", wid):
        raise ValueError("Unknown review")
    folder = DATA / "worktrees" / wid
    meta = folder.parent / (wid + ".json")
    rec = json.loads(meta.read_text(encoding="utf8"))
    if rec.get("branch"):
        raise ValueError("Branch already created")
    if action == "test":
        suites = {
            "gradle": [str(folder / "gradlew.bat"), "--no-daemon", "test"],
            "python": [sys.executable, "-B", "-m", "unittest", "discover", "-v"],
            "npm": ["npm.cmd", "test"],
        }
        if suite not in suites:
            raise ValueError("Unknown suite")
        if suite == "gradle" and not (folder / "gradlew.bat").is_file():
            raise ValueError("No Gradle wrapper")
        rec.pop("log", None)
        rec.update(tested=False, check=suite + " test failed or interrupted")
        meta.write_text(json.dumps(rec), encoding="utf8")
        try:
            run_tests(folder, rec, suite, suites[suite], cancel)
        except InterruptedError:
            rec["check"] = "Tests stopped"
        except subprocess.TimeoutExpired as e:
            rec["check"] = f"Tests reached the {e.timeout}-second time limit."
            meta.write_text(json.dumps(rec), encoding="utf8")
            raise TimeoutError(rec["check"]) from e
    elif action == "apply":
        verify(folder, rec)
        if not rec["tested"]:
            raise ValueError("A successful test run is required.")
        branch = "synapse/" + wid[:12]
        commit = git(
            folder,
            "commit-tree",
            rec["tree"],
            "-p",
            rec["base"],
            "-m",
            "Apply reviewed Synapse change",
        )
        git(folder, "update-ref", "refs/heads/" + branch, commit, "0" * len(commit))
        rec.update(branch=branch)
    else:
        raise ValueError("Unknown operation")
    meta.write_text(json.dumps(rec), encoding="utf8")
    return rec


def discard(kept):
    """Remove the patch, test output and worktree of every review no task uses.

    Branches that were already created stay in the project."""

    def writable(remove, path, _):
        os.chmod(path, stat.S_IWRITE)
        remove(path)

    left = False
    for meta in (DATA / "worktrees").glob("*.json"):
        if meta.stem in kept or not re.fullmatch("[a-f0-9]{32}", meta.stem):
            continue
        folder = meta.with_suffix("")
        try:
            source = json.loads(meta.read_text(encoding="utf8"))["path"]
            git(source, "worktree", "remove", "--force", str(folder))
        except (OSError, ValueError, LookupError, subprocess.SubprocessError):
            pass  # The project may have moved. The copy is still removed below.
        try:
            if folder.exists():
                shutil.rmtree(folder, onexc=writable)
            meta.unlink()
        except OSError:
            left = True
    if left:
        return (
            "A review folder is still in use by another program. It goes with the next"
            " thing you delete."
        )
