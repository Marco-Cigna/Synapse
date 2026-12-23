import os
import time


def command(exe):
    args = [exe, "app-server", "--stdio"]
    for feature in ("plugins", "hooks", "apps", "multi_agent", "memories"):
        args.extend(["--disable", feature])
    for setting in ("notify=[]", "project_doc_max_bytes=0", 'web_search="disabled"'):
        args.extend(["-c", setting])
    return args


def incoming(process, cancel):
    for event in process.receive(cancel):
        if "id" in event and "method" in event:
            process.rpc(
                id=event["id"], error={"code": -32601, "message": "Unsupported"}
            )
        else:
            yield event
    if not cancel.is_set():
        raise ValueError("Codex stopped unexpectedly. Retry the message when ready.")


def request(process, cancel, method, **params):
    if cancel.is_set():
        return {}
    ident = next(process.ids)
    process.rpc(id=ident, method=method, **({"params": params} if params else {}))
    for event in incoming(process, cancel):
        if event.get("id") != ident:
            continue
        if "error" in event or not isinstance(event.get("result"), dict):
            raise RuntimeError(
                f"Codex rejected {method}. Check the CLI version or turn off Keep warm."
            )
        return event["result"]
    return {}


def connect(process, cancel):
    hello = {"name": "synapse", "version": os.environ.get("SYNAPSE_VERSION", "dev")}
    request(process, cancel, "initialize", clientInfo=hello)
    if not cancel.is_set():
        process.rpc(method="initialized")


def limits(process, cancel):
    """Plan limits, read without opening a thread."""
    process.deadline = time.monotonic() + process.first_timeout
    connect(process, cancel)
    return request(process, cancel, "account/rateLimits/read")


def open_thread(process, folder, model, cancel):
    """Open a fresh read-only thread. Codex connects to its provider as soon as it exists."""
    process.deadline = time.monotonic() + process.first_timeout
    if not process.sessions:
        connect(process, cancel)
        if cancel.is_set():
            return None
        config = request(process, cancel, "config/read", includeLayers=False).get(
            "config", {}
        )
        process.disabled_servers = {
            name: {"enabled": False} for name in config.get("mcp_servers") or {}
        }
        del config
    start = request(
        process,
        cancel,
        "thread/start",
        cwd=folder,
        ephemeral=True,
        sandbox="read-only",
        approvalPolicy="never",
        modelProvider="openai",
        config={"mcp_servers": process.disabled_servers},
        **({"model": model} if model else {}),
    )
    if cancel.is_set():
        return None
    thread = start.get("thread", {})
    tid = thread.get("id")
    if (
        not isinstance(tid, str)
        or not tid
        or tid in process.sessions
        or thread.get("ephemeral") is not True
        or start.get("sandbox", {}).get("type") != "readOnly"
        or start.get("approvalPolicy") != "never"
        or start.get("modelProvider") != "openai"
    ):
        raise ValueError("Codex did not open an isolated read-only thread.")
    process.sessions.add(tid)
    return {"id": tid, "model": start.get("model")}


def turn(process, thread, prompt, cancel):
    process.deadline = time.monotonic() + process.first_timeout
    tid = thread["id"]
    result = request(
        process,
        cancel,
        "turn/start",
        threadId=tid,
        input=[{"type": "text", "text": prompt}],
    )
    turn_id = result.get("turn", {}).get("id")
    if cancel.is_set():
        return
    if not turn_id:
        raise ValueError("Codex did not start the turn.")
    yield {"type": "ready", "model": thread["model"]}
    streamed = set()
    for event in incoming(process, cancel):
        data = event.get("params") or {}
        method = event.get("method")
        if data.get("threadId") != tid:
            continue
        if method == "turn/completed":
            finished = data.get("turn") or {}
            if finished.get("id") != turn_id:
                continue
            if finished.get("status") != "completed":
                raise ValueError(
                    "Codex did not finish the turn. Check login and quota."
                )
            process.rpc(
                method="thread/unsubscribe",
                id=next(process.ids),
                params={"threadId": tid},
            )
            return
        if data.get("turnId") != turn_id:
            continue
        if method == "item/agentMessage/delta" and data.get("delta"):
            streamed.add(data.get("itemId"))
            yield {"type": "text.delta", "text": data["delta"]}
        elif method == "item/completed":
            item = data.get("item") or {}
            if item.get("type") == "agentMessage" and item.get("id") not in streamed:
                yield {"type": "text.delta", "text": item.get("text", "")}
        elif method == "thread/tokenUsage/updated":
            yield {"type": "tokens", "usage": data.get("tokenUsage") or {}}
