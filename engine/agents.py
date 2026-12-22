"""Adapters for CLIs the user installed. No API credentials or shell interpolation."""

import os, subprocess, threading, json, queue, time, tempfile
from pathlib import Path
from inference import cleanenv
from profiles import DATA, MACHINE
from usage import add, number

NO_WINDOW = subprocess.CREATE_NO_WINDOW
# Native programs below a PATH entry or npm prefix. The npm .cmd shims are left out
# because they would pass arguments through cmd.exe.
PROGRAMS = {
    "codex": (
        "codex.exe",
        "node_modules/@openai/codex/node_modules/@openai/codex-win32-*/vendor/*/bin/codex.exe",
    ),
    "claude": (
        "claude.exe",
        "node_modules/@anthropic-ai/claude-code/bin/claude.exe",
    ),
    "antigravity": ("agy.exe",),
}
# Where a proxy, a company certificate or moved CLI settings are found. No keys.
NETWORK = "HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY NODE_EXTRA_CA_CERTS SSL_CERT_FILE CODEX_HOME CLAUDE_CONFIG_DIR"


def folders():
    """PATH, then per-user folders that an app opened from the desktop may not inherit."""
    env = os.environ
    yield from filter(os.path.isabs, env.get("PATH", "").split(os.pathsep))
    yield Path.home() / ".local/bin"
    yield Path(env["LOCALAPPDATA"]) / "agy/bin"
    yield Path(env["APPDATA"]) / "npm"
    yield Path(env["APPDATA"]) / "fnm/aliases/default"


def binary(name):
    if name not in PROGRAMS:
        raise ValueError("Unknown CLI")
    chosen = MACHINE.get("cli", {}).get(name)
    found = (
        [Path(chosen)]
        if chosen
        else (p for f in folders() for x in PROGRAMS[name] for p in Path(f).glob(x))
    )
    for p in found:
        if p.is_file() and p.suffix.lower() == ".exe":
            return str(p.resolve())
    raise ValueError(f"{name} CLI missing. Check your installation.")


def check(name):
    try:
        exe = binary(name)

        def probe(*args):
            return subprocess.run(
                [exe, *args],
                env=cleanenv(NETWORK),
                cwd=DATA,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=12,
                creationflags=NO_WINDOW,
            )

        version = probe("--version").stdout.decode(errors="replace").strip()[:50]
        # Say which kind of sign-in will be used, because they are billed differently.
        how = ""
        if name == "codex":
            r = probe("login", "status")
            ok = r.returncode == 0
            plan = b"chatgpt" in (r.stdout + r.stderr).lower()
            how = " · ChatGPT plan" if plan else " · API billing"
        elif name == "claude":
            r = probe("auth", "status", "--json")
            s = json.loads(r.stdout or b"{}")
            ok = s.get("loggedIn") and s.get("apiProvider") == "firstParty"
            plan = s.get("authMethod") == "claude.ai"
            how = " · Claude plan" if plan else " · API billing"
        else:
            ok = probe("login", "--status").returncode == 0
        return {
            "version": version,
            "ready": bool(ok),
            "status": "Signed in" + how if ok else "Check account sign-in",
        }
    except (OSError, ValueError, subprocess.SubprocessError):
        return {"ready": False, "status": "CLI missing or sign-in unavailable"}


def argv(name, path, model):
    args = [binary(name)]
    if name == "codex":
        args += [
            "exec",
            "--ignore-user-config",
            "--ignore-rules",
            "--ephemeral",
            "--json",
            "--sandbox",
            "read-only",
            "-C",
            str(path),
        ]
        if model:
            args += ["--model", model]
        args += ["-"]
    elif name == "claude":
        args += [
            "-p",
            "--restricted",
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--tools",
            "",
            "--no-session-persistence",
            "--verbose",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
        ]
        if model:
            args += ["--model", model]
    elif name == "antigravity":
        args += ["acp", "--stdio", "--sandbox"]
    return args


def read_event(name, e, started):
    if name == "codex":
        item = e.get("item", {})
        if e.get("type") in ("error", "turn.failed"):
            raise ValueError(
                "Codex declined or failed the turn. Check login and quota."
            )
        if e.get("type") == "item.completed" and item.get("type") == "agent_message":
            return item.get("text", "")
    elif name == "claude":
        if e.get("type") == "stream_event":
            return e.get("event", {}).get("delta", {}).get("text", "")
        if e.get("type") == "result":
            if e.get("is_error"):
                raise ValueError(
                    "Claude Code reported an error. Check login and quota."
                )
            return "" if started else e.get("result", "")
    else:
        u = e.get("params", {}).get("update", {})
        if u.get("sessionUpdate") == "agent_message_chunk":
            return u.get("content", {}).get("text", "")
    return ""


def read_usage(name, e, stats):
    """Collect what the provider reports. Anything it leaves out stays unknown.

    `used` is the context of the latest model call. Input counts include cached tokens."""
    kind = e.get("type")
    if name == "codex":
        item = (e.get("item") or {}).get("type")
        if kind == "item.completed" and item not in (
            "agent_message",
            "reasoning",
            "error",
        ):
            stats["steps"] = True
        if kind == "turn.completed":
            u = e.get("usage") or {}
            add(
                stats,
                input=u.get("input_tokens"),
                cached=u.get("cached_input_tokens"),
                output=u.get("output_tokens"),
                reasoning=u.get("reasoning_output_tokens"),
            )
            # Codex sums every model call in a turn, so the total only equals the
            # context when it answered without using a tool.
            if "input" in stats and not stats.get("steps"):
                stats["used"] = stats["input"] + stats.get("output", 0)
    elif name == "claude":
        if kind == "system" and e.get("subtype") == "init" and e.get("model"):
            stats["model"] = str(e["model"])[:96]
        elif kind == "stream_event":
            inner = e.get("event") or {}
            if inner.get("type") == "message_start":
                u = (inner.get("message") or {}).get("usage") or {}
                parts = ("input", "cache_creation_input", "cache_read_input")
                stats["prompt"] = sum(number(u.get(k + "_tokens")) or 0 for k in parts)
                stats["used"] = stats["prompt"]
            elif inner.get("type") == "message_delta" and "prompt" in stats:
                wrote = number((inner.get("usage") or {}).get("output_tokens"))
                stats["used"] = stats["prompt"] + (wrote or 0)
        elif kind == "rate_limit_event":
            u = e.get("rate_limit_info") or {}
            resets = number(u.get("resetsAt"))
            if resets:
                resets = int(resets / 1000 if resets > 1e11 else resets)
            label = str(u.get("rateLimitType") or "plan")[:40]
            status, used = str(u.get("status"))[:40], number(u.get("utilization"))
            stats.setdefault("limits", {})[label] = (label, status, used, resets)
        elif kind == "result":
            models = e.get("modelUsage") or {}
            for u in models.values():
                read = number(u.get("cacheReadInputTokens")) or 0
                made = number(u.get("cacheCreationInputTokens")) or 0
                add(
                    stats,
                    input=(number(u.get("inputTokens")) or 0) + read + made,
                    cached=read,
                    output=u.get("outputTokens"),
                    reasoning=u.get("thinkingTokens"),
                )
            add(stats, cost=e.get("total_cost_usd"))
            main = models.get(stats["model"]) or max(
                models.values(), key=lambda u: u.get("outputTokens") or 0, default={}
            )
            stats["window"] = number(main.get("contextWindow"))
    else:
        u = (e.get("params") or {}).get("update") or {}
        if u.get("sessionUpdate") == "usage_update":
            stats["used"], stats["window"] = (
                number(u.get("used")),
                number(u.get("size")),
            )
            cost = u.get("cost") or {}
            if cost.get("currency") == "USD" and number(cost.get("amount")) is not None:
                stats["cost"] = cost["amount"]
        # Token counts are still a protocol draft. Accept both published shapes.
        counts = (e.get("result") or {}).get("usage") if "input" not in stats else None
        if u.get("sessionUpdate") == "token_usage":
            counts = u.get("usage")
        if counts:
            wrote = number(counts.get("outputTokens")) or 0
            total = number(counts.get("totalTokens"))
            add(
                stats,
                input=counts.get("inputTokens") if total is None else total - wrote,
                cached=counts.get("cachedReadTokens"),
                output=wrote,
                reasoning=counts.get("thoughtTokens"),
            )


def run_cli(name, profile, prompt, cfg, stats, send, cancel):
    if not check(name)["ready"]:
        raise ValueError("Sign-in required. Use your CLI account and recheck Settings.")
    if cancel.is_set():
        return
    stats["model"] = profile.model
    with tempfile.TemporaryDirectory(dir=DATA) as tmp:
        if name == "codex":
            subprocess.run(
                ["git", "init", "--quiet", tmp], check=True, creationflags=NO_WINDOW
            )
        p = subprocess.Popen(
            argv(name, tmp, profile.model),
            cwd=tmp,
            env=cleanenv(NETWORK),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=NO_WINDOW,
            text=True,
            encoding="utf8",
            errors="replace",
        )
        lines = queue.Queue()

        def collect():
            try:
                for line in p.stdout:
                    lines.put(line)
            finally:
                lines.put(None)

        def rpc(**fields):
            p.stdin.write(json.dumps({"jsonrpc": "2.0", **fields}) + "\n")
            p.stdin.flush()

        try:
            threading.Thread(target=collect, daemon=True).start()
            acp = name == "antigravity"
            if cancel.is_set():
                return
            if acp:
                rpc(
                    id=1,
                    method="initialize",
                    params={"protocolVersion": 1, "clientCapabilities": {}},
                )
            else:
                p.stdin.write(prompt + "\n")
                p.stdin.close()
            started = False
            until = time.monotonic() + cfg.firstToken
            while not cancel.is_set():
                if time.monotonic() > until:
                    raise TimeoutError(
                        "Provider timed out. Check quota, connection and login."
                    )
                try:
                    l = lines.get(timeout=0.15)
                except queue.Empty:
                    continue
                if l is None:
                    if p.wait(3) or acp:
                        raise ValueError(
                            "CLI stopped unexpectedly. Check installed version and login."
                        )
                    break
                try:
                    e = json.loads(l)
                except ValueError:
                    continue
                try:
                    read_usage(name, e, stats)
                except (AttributeError, TypeError):
                    pass  # An unfamiliar usage report must not cost the reply.
                if acp:
                    if "method" in e and "id" in e:
                        if e["method"] == "session/request_permission":
                            rpc(
                                id=e["id"], result={"outcome": {"outcome": "cancelled"}}
                            )
                        else:
                            rpc(
                                id=e["id"],
                                error={"code": -32601, "message": "Unsupported"},
                            )
                        continue
                    if e.get("error"):
                        raise ValueError(
                            "Antigravity rejected request. Verify ACP support."
                        )
                    if e.get("id") == 1:
                        rpc(
                            id=2,
                            method="session/new",
                            params={"cwd": tmp, "mcpServers": []},
                        )
                    elif e.get("id") == 2:
                        rpc(
                            id=3,
                            method="session/prompt",
                            params={
                                "sessionId": e["result"]["sessionId"],
                                "prompt": [{"type": "text", "text": prompt}],
                            },
                        )
                    elif e.get("id") == 3:
                        break
                part = read_event(name, e, started)
                if part:
                    send("text", text=part)
                    started = True
                    until = time.monotonic() + cfg.stall
            if not started and not cancel.is_set():
                raise ValueError("No answer from CLI. Check sign-in and version.")
        finally:
            if stats.get("used"):
                stats["context"] = {
                    "used": stats["used"],
                    "window": stats.get("window") or profile.window,
                }
            if p.poll() is None:
                subprocess.run(
                    ["taskkill", "/T", "/F", "/PID", str(p.pid)],
                    capture_output=True,
                    creationflags=NO_WINDOW,
                    timeout=6,
                )
                if p.poll() is None:
                    p.kill()
                p.wait(3)
            p.stdin.close()
            p.stdout.close()
