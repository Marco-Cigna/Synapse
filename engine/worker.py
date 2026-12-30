"""Private stdin/stdout bridge. No network server is exposed by Synapse."""

import subprocess
import os, sys, threading, time, json, itertools, sqlite3, uuid
from contextlib import closing
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parent))
os.environ.update(
    LANGSMITH_TRACING="false",
    LANGCHAIN_TRACING="false",
    LANGCHAIN_TRACING_V2="false",
    NO_PROXY=",".join(
        filter(None, (os.environ.get("NO_PROXY"), "localhost,127.0.0.1"))
    ),
)
for key in list(os.environ):
    if key.startswith(("OPENAI_", "LANGSMITH_", "ANTHROPIC_", "LANGCHAIN_API")):
        os.environ.pop(key, None)
from profiles import DATA, RUNTIMES, Settings, Event, current, stored, update
from inference import Runtime
from lifetime import awake, guard_children
import agents, fit, log, records, quota, review, store, usage, workflow
from pydantic import ValidationError

write_lock = threading.Lock()
stop = threading.Event()
closing_engine = threading.Event()
runtime = Runtime()
running = None
started = False
checking = {name: threading.Lock() for name in quota.READERS}
checked = {}  # When each CLI was last asked for its limits, and the fault if it failed.


def emit(i):
    seq = itertools.count()

    def send(kind, **data):
        obj = Event(id=i, seq=next(seq), kind=kind, data=data)
        with write_lock:
            print(obj.model_dump_json(), flush=True)

    return send


def job_of(req):
    """Validate one conversation request from the window."""
    history, notes = req["messages"], req.get("notes", "")
    if (
        not history
        or history[0].get("role") != "user"
        or not isinstance(notes, str)
        or any(
            set(x) != {"role", "content"}
            or x["role"] not in ("user", "assistant")
            or not isinstance(x["content"], str)
            for x in history
        )
    ):
        raise ValueError("Invalid chat request")
    return {
        "provider": req.get("provider"),
        "messages": history,
        "notes": notes,
        "think": bool(req.get("reasoning")),
        "manual": req.get("op") == "compact",
        "focus": str(req.get("focus", ""))[:500],
    }


def scope_of(req):
    """A CLI process is only reused in one conversation and settings revision."""
    keys = req.get("project"), req.get("thread")
    if all(isinstance(key, str) and key for key in keys):
        return (*keys, req.get("rev"))


@awake()
def generate(req, cfg, send, step=None, folder=None, activity_token=None):
    failure = None
    began = time.perf_counter()
    # The runner fills stats as it goes, so a stopped or failed turn still counts.
    name, stats, extra = req.get("provider"), {}, {}
    owned_token = runtime.begin_activity() if activity_token is None else activity_token
    try:
        try:
            state = job_of(req)
            send("phase", label="Starting runner")
            workflow.graph().invoke(
                state,
                context=workflow.Run(
                    cfg,
                    runtime,
                    stats,
                    send,
                    stop,
                    scope=scope_of(req),
                    current=req.get("currentText"),
                    began=began,
                ),
            )
            status = "stopped" if stop.is_set() else "done"
        except Exception as e:
            failure = e
            status = "stopped" if stop.is_set() else "error"
            if status == "error":
                known = isinstance(e, (OSError, RuntimeError, ValueError, MemoryError))
                extra["message"] = str(e)[:500] if known else type(e).__name__
        seconds = round(time.perf_counter() - began, 2)
        if "model" in stats:
            try:
                usage.record(
                    DATA,
                    stats,
                    provider=name,
                    model=stats["model"],
                    cloud=name in cfg.cli,
                    kind="test" if req.get("draft") else req.get("op", "generate"),
                    thread=str(req.get("thread", "")),
                    status=status,
                    seconds=seconds,
                )
            except sqlite3.Error:
                extra["warning"] = "Token usage was not saved. Check free disk space."
        finish(step, status, extra, seconds=seconds, reported=stats, error=failure)
        log.record(
            req.get("op", "generate"),
            (time.perf_counter() - began) * 1000,
            status,
            error=failure,
            folder=folder if folder is not None else log.folder_of(None, DATA, started),
        )
        keys = ("context", "first", "cliTiming", "truncated", "dropped")
        send(
            status,
            loaded=runtime.loaded(),
            seconds=seconds,
            usage={k: stats[k] for k in (*usage.COUNTS, "model") if k in stats},
            **{k: stats[k] for k in keys if k in stats},
            **extra,
        )
    finally:
        runtime.end_activity(owned_token)


def enabled(cfg):
    return [name for name, cli in cfg.cli.items() if cli.enabled and not cfg.localOnly]


def limits(name, send, folder=None):
    """Ask a CLI for its plan limits, at most once a minute."""
    began = time.perf_counter()
    dest = folder if folder is not None else log.folder_of(None, DATA, started)
    cached_fault = False
    try:
        with checking[name]:
            last, fault = checked.get(name, (float("-inf"), None))
            if time.monotonic() - last > 60:
                try:
                    usage.renew(DATA, name, quota.read(name))
                    fault = None
                except quota.SignedOut:
                    raise
                except Exception as e:
                    fault = e
                checked[name] = time.monotonic(), fault
            elif fault is not None:
                cached_fault = True
        if fault:
            if cached_fault:
                log.record(
                    "limits",
                    (time.perf_counter() - began) * 1000,
                    "error",
                    error=ValueError(str(fault)),
                    folder=dest,
                )
                send("error", message=str(fault)[:500])
                return
            raise fault
        log.record("limits", (time.perf_counter() - began) * 1000, "done", folder=dest)
        send("done")
    except Exception as e:
        log.record(
            "limits",
            (time.perf_counter() - began) * 1000,
            "error",
            error=e,
            program=name,
            folder=dest,
        )
        send("error", message=str(e)[:500])


def deleted(*notes):
    """Tell the window about everything that could not be removed as well."""
    left = [note for note in notes if note]
    return {"warning": " ".join(["Deleted.", *left]) if left else None}


def begin(db, req, rev, preview_id=None):
    op = req["op"]
    task = req.get("task")
    if op in ("probe", "compact") or (op == "generate" and task is None):
        return None
    kind = {"generate": "answer", "test": "check"}.get(op, op)
    key = req.get("review") if op in ("test", "approve", "apply") else None
    try:
        thread = req["thread"]
        goal = None
        if task is not None:
            saved = db.execute(
                """SELECT json_extract(payload,'$.thread'), json_extract(payload,'$.brief'),
                json_extract(payload,'$.review.id') FROM items WHERE kind='tasks' AND id=?""",
                (task,),
            ).fetchone()
            if not saved:
                raise ValueError("This task has not been saved yet.")
            owner, goal, review_id = saved
            if owner != thread:
                raise ValueError("This task belongs to another conversation.")
            if key and review_id != key:
                raise ValueError("This review does not belong to this task.")
        retry = req.get("retryStep")
        if retry is not None:
            run = interruption(db, req, retry)["run"]
            return records.start_step(
                db,
                run,
                kind,
                task=task,
                review=preview_id or key,
                suite=req.get("suite") if op == "test" else None,
                retry_step=retry,
            )
        if key:
            runs = records.history(db, review=key)["runs"]
        elif task:
            runs = records.history(db, task=task)["runs"]
        else:
            runs = [
                r
                for r in records.history(db, threads=[thread])["runs"]
                if not r["task"]
            ]
        last = runs[-1] if runs else None
        if last and (last["thread"] != thread or last["task"] not in (None, task)):
            raise ValueError("This run belongs to another task or conversation.")
        if last and (
            key or last["status"] == "interrupted" or (task and op == "preview")
        ):
            run = last["id"]
        else:
            run = records.start_run(
                db, thread, task=task, goal=goal, provider=req.get("provider"), rev=rev
            )
        return records.start_step(
            db,
            run,
            kind,
            task=task,
            review=preview_id or key,
            suite=req.get("suite") if op == "test" else None,
        )
    except (sqlite3.Error, ValueError, OSError, KeyError) as e:
        raise ValueError(f"Could not save the run. Nothing started. {e}") from e


def finish(step, status, data, **details):
    if step is None or closing_engine.is_set():
        return
    try:
        db = store.connect(DATA)
        try:
            records.finish_step(
                db, step, "failed" if status == "error" else status, **details
            )
        finally:
            db.close()
    except Exception:
        warning = "The run result could not be saved. Check free disk space."
        field = "message" if status == "error" else "warning"
        data[field] = (data.get(field, "") + " " + warning).strip()


def recover(db):
    for step, wid, task in records.unfinished_applies(db):
        try:
            rec = review.completed_branch(db, wid)
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            continue
        if rec:
            with records.writing(db):
                db.execute(
                    """UPDATE items SET payload=json_set(payload,'$.status','Done','$.review.branch',?)
                  WHERE kind='tasks' AND id=? AND json_extract(payload,'$.review.id')=?""",
                    (rec["branch"], task, wid),
                )
                records.finish_apply(db, step, rec["tree"])
    records.interrupt(db)


def interruption(db, req, step):
    if type(step) is not int:
        raise ValueError("Unknown interrupted step.")
    item = next((s for s in records.interruptions(db) if s["step"] == step), None)
    if (
        not item
        or item["task"] != req.get("task")
        or item["thread"] != req.get("thread")
    ):
        raise ValueError(
            "No undecided interruption belongs to this task and conversation."
        )
    return item


def decide(db, req):
    step = req["step"]
    choice = req["decision"]
    if choice not in ("retry", "give up"):
        raise ValueError("Choose Retry or Give up for an interrupted step.")
    item = interruption(db, req, step)
    if item["kind"] == "preview" and item["review"]:
        payload = review.remove_preview(item["review"], keep_payload=choice == "retry")
        if choice == "retry" and payload:
            return {**payload, "retryStep": step}
    elif choice == "retry" and item["kind"] != "preview":
        return {"retryStep": step}
    records.decide(db, step, choice)
    return {}


def request(req, db, send):
    global running
    op = req.get("op")
    busy = running is not None and running.is_alive()
    if op == "fit":
        threading.Thread(
            target=fit.respond, args=(req.get("runtime"), send), daemon=True
        ).start()
        return None
    if op == "details":
        try:
            _, cfg = current(db)
            allowed_clis = tuple(enabled(cfg))
        except Exception:
            allowed_clis = ()
        threading.Thread(
            target=log.respond,
            args=(log.folder_of(db, DATA, started) or DATA, send, allowed_clis),
            daemon=True,
        ).start()
        return None
    if op == "history":
        return records.history(db, task=req["task"])
    if op == "save":
        store.sync(db, req["order"], req["changed"])
        return {}
    rev, cfg = current(db)
    if op == "init":
        layout = db.execute(
            "SELECT json_extract(payload, '$._layout') FROM workspace WHERE id=1"
        ).fetchone()[0]
        return {
            "settings": cfg.model_dump(),
            "rev": rev,
            "workspace": store.workspace(db),
            "interrupted": records.interruptions(db),
            "incremental": layout == 2,
            "loaded": runtime.loaded(),
            "runtimes": {
                name: {
                    "folder": str(folder),
                    "ready": (folder / "llama-server.exe").is_file(),
                }
                for name, folder in RUNTIMES.items()
            },
        }
    if op == "settings":
        saved = update(db, req["rev"], req["settings"])
        agents.sessions.clear()
        return saved
    if op == "previous":
        item = db.execute(
            "SELECT payload FROM profiles WHERE rev=?", (rev - 1,)
        ).fetchone()
        if not item:
            raise ValueError("No prior revision")
        return {"settings": stored(item[0]).model_dump()}

    if op == "usage":
        days, thread = req.get("days", 30), req.get("thread", "")
        return usage.report(db, days, thread, enabled(cfg))
    if op == "limits":
        name = req.get("provider")
        if name not in enabled(cfg):
            return {}
        dest = log.folder_of(db, DATA, started)
        threading.Thread(target=limits, args=(name, send, dest), daemon=True).start()
        return None
    if op == "status":
        return {"loaded": runtime.loaded(), "busy": busy}
    if op == "prepare":
        if not busy and req.get("rev") == rev:
            agents.prepare(
                req.get("provider"), cfg, scope_of(req), req.get("share") is True
            )
        return {}
    if op == "cancel":
        stop.set()
        return {}
    if op == "export":
        store.export(db, req.get("kind"), req.get("key"), req["path"])
        return {}
    if op == "files":
        return {"text": review.get_files(req["path"], req["files"])}
    if busy:
        raise ValueError("Finish the active run first.")
    if op == "decide":
        return decide(db, req)
    if op == "unload":
        agents.sessions.clear()
        runtime.stop(wait=False)
        return {}
    if op == "delete":
        agents.sessions.clear()
        notes = store.delete(db, req["order"], req["changed"], req["gone"])
        return deleted(
            *notes,
            review.discard(
                store.reviews(db) | {s["review"] for s in records.interruptions(db)}
            ),
        )
    if op == "forget":
        return deleted(*store.forget(db, req.get("days")))
    if op in ("generate", "compact"):
        if req.get("rev") != rev:
            raise ValueError("Settings revision changed. Reload Synapse.")
        if req.get("draft"):
            if req["provider"] in cfg.cli:
                raise ValueError("Save CLI settings before testing")
            cfg = Settings.model_validate(req["draft"])
        stop.clear()
        dest = log.folder_of(db, DATA, started)
        step = begin(db, req, rev)
        token = runtime.begin_activity()
        try:
            running = threading.Thread(
                target=generate,
                args=(req, cfg, send, step, dest, token),
                daemon=True,
            )
            running.start()
        except BaseException:
            runtime.end_activity(token)
            raise
        return None
    if op in ("probe", "preview", "test", "approve", "withdraw", "review", "apply"):
        if op in ("test", "apply") and req.get("confirmed") != op:
            raise ValueError("Review confirmation required")
        if op == "test":
            stop.clear()

        preview_id = uuid.uuid4().hex if op == "preview" else None
        if op == "preview" and "retryStep" in req:
            step, preview_id = records.retry_preview(
                db, req["retryStep"], req["thread"], req.get("task")
            )
        else:
            step = (
                None
                if op in ("review", "withdraw")
                else begin(db, req, rev, preview_id)
            )

        dest = log.folder_of(db, DATA, started)

        @awake()
        def perform():
            began = time.perf_counter()
            status, failure = "done", None
            probe_outcome = None
            try:
                if op == "probe":
                    result = agents.check(req["provider"])
                    if not result.get("ready"):
                        probe_outcome = agents.last_probe_outcome(req["provider"])
                elif op == "preview":
                    source = (
                        review.remove_preview(preview_id, keep_payload=True)
                        if "retryStep" in req
                        else req
                    )
                    result = review.preview(source["path"], source["patch"], preview_id)
                else:
                    with closing(store.connect(DATA)) as checks:
                        result = review.change(
                            req["review"],
                            op,
                            req.get("suite"),
                            stop,
                            db=checks,
                            version=req.get("tree"),
                        )
                    if op == "test" and not result["tested"]:
                        status = "stopped"
            except Exception as e:
                status, failure, result = "error", e, {"message": str(e)[:800]}
            finish(
                step,
                status,
                result,
                seconds=time.perf_counter() - began,
                error=failure,
                review=result.get("id"),
                tree=result.get("tree"),
            )
            log.record(
                op,
                (time.perf_counter() - began) * 1000,
                status,
                error=failure,
                program=probe_outcome["name"] if probe_outcome else None,
                exit_code=probe_outcome["rc"] if probe_outcome else None,
                stderr=probe_outcome["stderr"] if probe_outcome else None,
                folder=dest,
            )
            send(status, **result)

        running = threading.Thread(target=perform, daemon=True)
        running.start()
        return None
    raise ValueError("Unknown request")


def main():
    global started
    guard_children()
    try:
        db = store.initdb()
        recover(db)
        started = True
    except (OSError, sqlite3.Error) as e:
        sys.exit(f"The conversation database could not be opened: {e}")
    except ValueError as e:
        sys.exit(str(e))

    def maintain():
        while True:
            time.sleep(8)
            agents.sessions.clear(expired_only=True)
            if not running or not running.is_alive():
                runtime.maintenance()

    threading.Thread(target=maintain, daemon=True).start()
    try:
        for line in sys.stdin:
            req = json.loads(line)
            send = emit(req["id"])
            op = req.get("op")
            began = time.perf_counter()
            try:
                result = request(req, db, send)
                if result is not None:
                    if op != "status":
                        log.record(
                            op,
                            (time.perf_counter() - began) * 1000,
                            "done",
                            folder=DATA,
                        )
                    send("done", **result)
                if op == "init":
                    threading.Thread(target=workflow.graph, daemon=True).start()
            except ValidationError as e:
                log.record(
                    op,
                    (time.perf_counter() - began) * 1000,
                    "error",
                    error=e,
                    folder=DATA,
                )
                issue = e.errors()[0]
                send(
                    "error",
                    message=".".join(map(str, issue["loc"])) + " " + issue["msg"],
                )
            except Exception as e:
                log.record(
                    op,
                    (time.perf_counter() - began) * 1000,
                    "error",
                    error=e,
                    folder=DATA,
                )
                send("error", message=str(e)[:800])
    finally:
        closing_engine.set()
        stop.set()
        runtime.stop()
        if running:
            running.join(2)
        agents.sessions.clear()
        db.close()


if __name__ == "__main__":
    main()
