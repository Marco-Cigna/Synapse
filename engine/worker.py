"""Private stdin/stdout bridge. No network server is exposed by Synapse."""

import os, sys, threading, time, json, itertools, sqlite3
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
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
import agents, quota, review, store, usage, workflow
from pydantic import ValidationError

write_lock = threading.Lock()
stop = threading.Event()
runtime = Runtime()
running = None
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
def generate(req, cfg, send):
    began = time.perf_counter()
    # The runner fills stats as it goes, so a stopped or failed turn still counts.
    name, stats, extra = req.get("provider"), {}, {}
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
    keys = ("context", "first", "cliTiming", "truncated", "dropped")
    send(
        status,
        loaded=runtime.loaded(),
        seconds=seconds,
        usage={k: stats[k] for k in (*usage.COUNTS, "model") if k in stats},
        **{k: stats[k] for k in keys if k in stats},
        **extra,
    )


def enabled(cfg):
    return [name for name, cli in cfg.cli.items() if cli.enabled and not cfg.localOnly]


def limits(name, send):
    """Ask a CLI for its plan limits, at most once a minute."""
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
        if fault:
            raise fault
        send("done")
    except Exception as e:
        send("error", message=str(e)[:500])


def deleted(*notes):
    """Tell the window about everything that could not be removed as well."""
    left = [note for note in notes if note]
    return {"warning": " ".join(["Deleted.", *left]) if left else None}


def request(req, db, send):
    global running
    op = req.get("op")
    busy = running is not None and running.is_alive()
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
        threading.Thread(target=limits, args=(name, send), daemon=True).start()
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
    if op == "unload":
        agents.sessions.clear()
        runtime.stop()
        return {}
    if op == "delete":
        agents.sessions.clear()
        notes = store.delete(db, req["order"], req["changed"], req["gone"])
        return deleted(*notes, review.discard(store.reviews(db)))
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
        running = threading.Thread(target=generate, args=(req, cfg, send), daemon=True)
        running.start()
        return None
    if op in ("probe", "preview", "test", "apply"):
        if op in ("test", "apply") and req.get("confirmed") != op:
            raise ValueError("Review confirmation required")
        if op == "test":
            stop.clear()

        @awake()
        def perform():
            try:
                if op == "probe":
                    result = agents.check(req["provider"])
                elif op == "preview":
                    result = review.preview(req["path"], req["patch"])
                elif op == "test":
                    result = review.change(req["review"], op, req.get("suite"), stop)
                    if not result["tested"]:
                        send("stopped", **result)
                        return
                else:
                    result = review.change(req["review"], op)
                send("done", **result)
            except Exception as e:
                send("error", message=str(e)[:800])

        running = threading.Thread(target=perform, daemon=True)
        running.start()
        return None
    raise ValueError("Unknown request")


def main():
    guard_children()
    try:
        db = store.initdb()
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
            try:
                result = request(req, db, send)
                if result is not None:
                    send("done", **result)
                if req.get("op") == "init":
                    threading.Thread(target=workflow.graph, daemon=True).start()
            except ValidationError as e:
                issue = e.errors()[0]
                send(
                    "error",
                    message=".".join(map(str, issue["loc"])) + " " + issue["msg"],
                )
            except Exception as e:
                send("error", message=str(e)[:800])
    finally:
        stop.set()
        runtime.stop()
        if running:
            running.join(2)
        agents.sessions.clear()
        db.close()


if __name__ == "__main__":
    main()
