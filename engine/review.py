"""Detached patch previews. Only an explicit apply creates a new local branch."""

from contextlib import contextmanager, nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile
import os, shutil, stat, sys, time, json, re, subprocess, uuid
from profiles import DATA
from inference import cleanenv
from lifetime import guarded_process
import records

TEST_TIMEOUT = 300


def check_stop(cancel):
    if cancel is not None and cancel.is_set():
        raise InterruptedError("Tests stopped")


def command(cwd, args, stdin=None, timeout=60, cancel=None, env=None):
    check_stop(cancel)
    deadline = time.monotonic() + timeout
    with TemporaryFile() if stdin else nullcontext(subprocess.DEVNULL) as source:
        if stdin:
            source.write(stdin)
            source.seek(0)
        with guarded_process(
            args,
            cwd=cwd,
            env={**cleanenv(), **(env or {})},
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


def git(cwd, *args, stdin=None, cancel=None, env=None):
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
        env=env,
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
    return git(folder, "write-tree")


@contextmanager
def own_index(project, folder, version, cancel=None):
    """Git without the worktree's own data, which can hide a change."""
    with TemporaryDirectory() as temp:
        env = {
            "GIT_DIR": git(project, "rev-parse", "--absolute-git-dir", cancel=cancel),
            "GIT_WORK_TREE": str(folder),
            "GIT_INDEX_FILE": str(Path(temp) / "index"),
        }

        def run(*args):
            return git(folder, *args, cancel=cancel, env=env)

        run("read-tree", version)
        yield run


def verify_files(folder, known, cancel, prefix=""):
    with os.scandir(folder) as entries:
        for entry in entries:
            check_stop(cancel)
            name = prefix + entry.name
            if entry.is_junction():
                raise ValueError("Worktree changed. Unexpected junction.")
            if entry.is_dir(follow_symlinks=False):
                if name + "/" not in known:
                    verify_files(entry.path, known, cancel, name + "/")
            elif name not in known:
                raise ValueError("Worktree changed. Unexpected untracked file.")


def contents(project, folder, version, cancel=None):
    with own_index(project, folder, version, cancel) as run:
        ignored = run(
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ).split("\0")
        if any(name.rpartition("/")[2].lower() == ".gitignore" for name in ignored):
            raise ValueError("An untracked .gitignore hides files outside the patch.")
        known = {".git", *run("ls-files", "-z").split("\0")}
        # A folder that no rule ignores is followed by its files. Look into it.
        known.update(
            name
            for name, following in zip(ignored, ignored[1:])
            if not name.endswith("/") or not following.startswith(name)
        )
        verify_files("\\\\?\\" + str(folder.absolute()), known, cancel)
        run(
            "-c",
            "core.sparseCheckout=false",
            "-c",
            "core.safecrlf=false",
            "add",
            "--update",
        )
        return run("write-tree")


def save_review(meta, rec):
    temp = meta.with_suffix(".tmp")
    temp.write_text(json.dumps(rec), encoding="utf8")
    temp.replace(meta)


def preview(path, diff, wid=None):
    root = repo(path)
    if len(diff) > 300000 or "\x00" in diff or "GIT binary patch" in diff:
        raise ValueError("Use a text patch under 300 KB.")
    wid = wid or uuid.uuid4().hex
    base = git(root, "rev-parse", "HEAD")
    folder = DATA / "worktrees" / wid
    folder.parent.mkdir(parents=True, exist_ok=True)
    meta = folder.with_suffix(".json")
    save_review(meta, {"path": str(root), "patch": diff})
    try:
        git(root, "worktree", "add", "--detach", str(folder), base)
        git(
            folder,
            "apply",
            "--index",
            "--whitespace=error",
            "-",
            stdin=(diff.strip("\r\n") + "\n").encode(),
        )
        git(folder, "diff", "--cached", "--check")
        raw = git(
            folder, "diff", "--cached", "--text", "--no-ext-diff", "--no-textconv"
        )
        if not raw or re.search(
            r"^(?:(?:old|new|new file|deleted file) mode |index \S+ )(?:120000|160000)$",
            raw,
            re.M,
        ):
            raise ValueError("Empty or unsupported symlink/submodule diff")
        version = tree(folder)
        rec = {
            "id": wid,
            "base": base,
            "tree": version,
            "files": contents(root, folder, version),
            "path": str(root),
            "patch": raw,
            "check": "Diff clean",
            "tested": False,
        }
        save_review(meta, rec)
        return rec
    except Exception:
        remove_preview(wid)
        raise


def remove_preview(wid, *, keep_payload=False):
    folder = DATA / "worktrees" / wid
    meta = folder.with_suffix(".json")
    if not meta.exists():
        return {}
    rec = json.loads(meta.read_text(encoding="utf8"))
    if folder.exists():
        try:
            git(rec["path"], "worktree", "remove", "--force", str(folder))
        except (OSError, ValueError, subprocess.SubprocessError):
            if folder.exists() and folder.resolve().parent == folder.parent.resolve():
                shutil.rmtree(folder, onexc=writable)
    meta.with_suffix(".tmp").unlink(missing_ok=True)
    if not keep_payload:
        meta.unlink()
    return {"path": rec["path"], "patch": rec["patch"]}


def writable(remove, path, _):
    os.chmod(path, stat.S_IWRITE)
    remove(path)


def completed_branch(db, wid):
    meta = DATA / "worktrees" / (wid + ".json")
    rec = json.loads(meta.read_text(encoding="utf8"))
    branch = "synapse/" + wid[:12]
    if (
        rec["id"] != wid
        or not records.approved(db, wid, "patch", rec["tree"])
        or not records.passed(db, wid, rec["tree"])
    ):
        return None
    actual = git(
        rec["path"], "log", "-1", "--format=%T %P", "refs/heads/" + branch, "--"
    )
    if actual != rec["tree"] + " " + rec["base"]:
        return None
    rec["branch"] = branch
    save_review(meta, rec)
    return rec


def verify(folder, rec, cancel=None):
    if git(folder, "rev-parse", "HEAD", cancel=cancel) != rec["base"] or contents(
        rec["path"], folder, rec["tree"], cancel
    ) != rec.get("files", rec["tree"]):
        raise ValueError("Worktree has changed. Review the new patch.")


def run_tests(folder, rec, suite, args, cancel):
    verify(folder, rec, cancel)
    start = time.monotonic()
    with TemporaryDirectory() as temp:
        out = command(
            folder,
            args,
            timeout=TEST_TIMEOUT,
            cancel=cancel,
            env={"PYTHONPYCACHEPREFIX": temp},
        )
    count = re.search(r"Ran (\d+) tests? in ", out) if suite == "python" else None
    if suite == "python" and (not count or int(count[1]) < 1):
        raise ValueError("No Python tests discovered")
    result = (
        f"{count[1]} test{'s' if int(count[1]) != 1 else ''} passed"
        if count
        else suite + " exited 0"
    ) + f" · {time.monotonic() - start:.1f} s"
    if contents(rec["path"], folder, rec["tree"], cancel) != rec.get(
        "files", rec["tree"]
    ):
        raise ValueError("Tests changed files. Inspect the worktree first.")
    check_stop(cancel)
    rec.update(tested=True, check=result, log=out[-2000:])


def change(wid, action, suite="", cancel=None, *, db=None, version=None):
    if not re.fullmatch("[a-f0-9]{32}", wid):
        raise ValueError("Unknown review")
    folder = DATA / "worktrees" / wid
    meta = folder.parent / (wid + ".json")
    rec = json.loads(meta.read_text(encoding="utf8"))
    if rec["id"] != wid:
        raise ValueError("Unknown review")
    if rec.get("branch") and action != "review":
        raise ValueError("Branch already created")
    if action == "withdraw":
        records.withdraw(db, wid, "patch")
        return {**rec, "approved": False}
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
        save_review(meta, rec)
        try:
            run_tests(folder, rec, suite, suites[suite], cancel)
        except InterruptedError:
            rec["check"] = "Tests stopped"
        except subprocess.TimeoutExpired as e:
            rec["check"] = f"Tests reached the {e.timeout}-second time limit."
            save_review(meta, rec)
            raise TimeoutError(rec["check"]) from e
    elif action in ("approve", "apply", "review"):
        if rec.get("branch"):
            return rec
        try:
            verify(folder, rec)
        except (OSError, ValueError, subprocess.SubprocessError) as e:
            records.withdraw(db, wid, "patch")
            rec.update(tested=False, check="Worktree changed. Review a new patch.")
            save_review(meta, rec)
            raise ValueError(rec["check"]) from e
        tested = (
            rec["tested"] and db is not None and records.passed(db, wid, rec["tree"])
        )
        if action == "review":
            return {
                **rec,
                "tested": tested,
                "approved": tested and records.approved(db, wid, "patch", rec["tree"]),
                "check": rec["check"]
                if tested or not rec["tested"]
                else "Run tests again.",
            }
        if not tested:
            raise ValueError("A successful test run is required.")
        if action == "approve":
            if version != rec["tree"]:
                raise ValueError("The displayed revision has changed. Review it again.")
            records.approve(db, wid, "patch", version)
            return {**rec, "approved": True}
        if not records.approved(db, wid, "patch", rec["tree"]):
            raise ValueError("Approve this revision before applying it.")
        branch = "synapse/" + wid[:12]
        commit = git(
            rec["path"],
            "commit-tree",
            rec["tree"],
            "-p",
            rec["base"],
            "-m",
            "Apply reviewed Synapse change",
        )
        git(
            rec["path"], "update-ref", "refs/heads/" + branch, commit, "0" * len(commit)
        )
        rec.update(branch=branch)
    else:
        raise ValueError("Unknown operation")
    save_review(meta, rec)
    return rec


def discard(kept):
    """Remove the patch, test output and worktree of every review no task uses.

    Branches that were already created stay in the project."""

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
