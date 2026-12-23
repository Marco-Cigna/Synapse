"""Detached patch previews. Only an explicit apply creates a new local branch."""

from pathlib import Path
import os, shutil, stat, sys, time, json, re, subprocess, uuid
from profiles import DATA
from inference import cleanenv


def command(cwd, args, stdin=None, timeout=60):
    r = subprocess.run(
        args,
        cwd=cwd,
        env=cleanenv(),
        input=stdin or b"",
        capture_output=True,
        timeout=timeout,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    if r.returncode:
        raise ValueError(
            (r.stderr or r.stdout).decode(errors="replace")[-800:] or "Command failed"
        )
    return (
        (r.stdout + (r.stderr if args[0] != "git" else b""))
        .decode(errors="replace")
        .rstrip("\r\n")
    )


def git(cwd, *args, stdin=None):
    return command(
        cwd,
        [
            "git",
            "-c",
            "core.hooksPath=NUL",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "diff.external=",
            *args,
        ],
        stdin,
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


def tree(folder):
    git(folder, "diff", "--quiet")
    if git(folder, "ls-files", "--others", "--exclude-standard"):
        raise ValueError("Unexpected untracked files in worktree.")
    return git(folder, "write-tree")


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


def change(wid, action, suite=""):
    if not re.fullmatch("[a-f0-9]{32}", wid):
        raise ValueError("Unknown review")
    folder = DATA / "worktrees" / wid
    meta = folder.parent / (wid + ".json")
    rec = json.loads(meta.read_text(encoding="utf8"))
    if rec.get("branch"):
        raise ValueError("Branch already created")
    if git(folder, "rev-parse", "HEAD") != rec["base"] or tree(folder) != rec["tree"]:
        raise ValueError("Worktree has changed. Review the new patch.")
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
        rec.update(tested=False, check=suite + " test failed or interrupted")
        meta.write_text(json.dumps(rec), encoding="utf8")
        start = time.monotonic()
        out = command(folder, suites[suite], timeout=300)
        count = re.search(r"Ran (\d+) tests? in ", out) if suite == "python" else None
        if suite == "python" and (not count or int(count[1]) < 1):
            raise ValueError("No Python tests discovered")
        result = (
            f"{count[1]} test{'s' if int(count[1]) != 1 else ''} passed"
            if count
            else suite + " exited 0"
        ) + f" · {time.monotonic() - start:.1f} s"
        if tree(folder) != rec["tree"]:
            raise ValueError("Tests changed files. Inspect the worktree first.")
        rec.update(tested=True, check=result, log=out[-2000:])
    elif action == "apply":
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
