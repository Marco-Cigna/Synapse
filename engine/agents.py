"""Adapters for CLIs the user installed. No API credentials or shell interpolation."""

import os, re, shutil, subprocess, json, time, tempfile
from pathlib import Path
from cli_transport import CliProcess
from cli_sessions import Sessions, shared_history
import codex_stream
from inference import cleanenv
from profiles import DATA, MACHINE
from usage import add, number

NO_WINDOW = subprocess.CREATE_NO_WINDOW
sessions = Sessions()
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
# None of the user's own hooks, plugins, commands or tools run, and no session is saved.
CLAUDE = (
    "-p",
    "--restricted",
    "--strict-mcp-config",
    "--tools",
    "",
    "--no-session-persistence",
    "--verbose",
    "--output-format",
    "stream-json",
)

# Antigravity sends this notice as reply text and ends the turn as if it had answered.
USED_UP = re.compile(r"\s*\u26a0\W*([\w ]{0,40}\bquota reached\..*)", re.S)
# The ends of an ACP turn that leave a reply unfinished.
UNFINISHED = {
    "refusal": "Antigravity declined to answer.",
    "max_turn_requests": "Antigravity stopped before it had finished.",
    "cancelled": "Antigravity stopped before it had finished.",
}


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


def empty_folder():
    return tempfile.TemporaryDirectory(dir=DATA, ignore_cleanup_errors=True)


def probe(name, *args, timeout=12):
    """Run one of a CLI's own status commands. None of them sends a prompt."""
    with empty_folder() as folder:
        return subprocess.run(
            [binary(name), *args],
            env=cleanenv(NETWORK),
            cwd=folder,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=timeout,
            creationflags=NO_WINDOW,
        )


def check(name, *, include_version=True):
    try:
        version = (
            probe(name, "--version").stdout.decode(errors="replace").strip()[:50]
            if include_version
            else ""
        )
        # Say which kind of sign-in will be used, because they are billed differently.
        how, plan, fault = "", True, "Check account sign-in"
        if name == "codex":
            r = probe(name, "login", "status")
            ok = r.returncode == 0
            plan = b"chatgpt" in (r.stdout + r.stderr).lower()
            how = " · ChatGPT plan" if plan else " · API billing"
        elif name == "claude":
            r = probe(name, "auth", "status", "--json")
            s = json.loads(r.stdout or b"{}")
            ok = s.get("loggedIn")
            if ok and s.get("apiProvider") != "firstParty":
                # Restricted mode ignores the settings that lead to a cloud provider.
                ok = False
                fault = "Sign in to Anthropic. Synapse cannot use a cloud provider"
            plan = s.get("authMethod") == "claude.ai"
            how = " · Claude plan" if plan else " · API billing"
        else:
            ok = probe(name, "login", "--status").returncode == 0
        return {
            "version": version,
            "ready": bool(ok),
            "plan": plan,
            "status": "Signed in" + how if ok else fault,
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
            "--skip-git-repo-check",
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
        args += [*CLAUDE, "--disable-slash-commands", "--include-partial-messages"]
        if model:
            args += ["--model", model]
    elif name == "antigravity":
        args += ["acp", "--stdio", "--sandbox"]
    return args


def read_event(name, e, started):
    if name == "codex":
        if e.get("type") == "text.delta":
            return e.get("text", "")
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
        reason = (e.get("result") or {}).get("stopReason")
        if reason in UNFINISHED:
            raise ValueError(UNFINISHED[reason])
        u = e.get("params", {}).get("update", {})
        if u.get("sessionUpdate") == "agent_message_chunk":
            return u.get("content", {}).get("text", "")
    return ""


def without_notice(events):
    """Fail if the whole reply is the notice about a used-up quota.

    It can arrive in pieces, so a reply that starts like it is held back until it is clear."""
    held, text = [], ""
    for event in events:
        part = "" if held is None else read_event("antigravity", event, False)
        if not part:
            yield event
            continue
        held.append(event)
        text += part
        begins = "\u26a0".startswith(text.strip()[:1]) and len(text) < 80
        if not begins and not USED_UP.match(text):
            yield from held
            held = None
    if held:
        notice = USED_UP.match(text)
        if notice:
            raise ValueError(
                f"Antigravity: {notice[1].strip()} Open Usage to see each limit."
            )
        yield from held


def prompt_size(counts, uncached, *cached):
    """Everything the model read. A cache count is left out when nothing was cached."""
    if number(counts.get(uncached)) is not None:
        return sum(number(counts.get(key)) or 0 for key in (uncached, *cached))


def read_usage(name, e, stats):
    """Collect what the provider reports. Anything it leaves out stays unknown.

    `used` is the context of the latest model call. Input counts include cached tokens."""
    kind = e.get("type")
    if name == "codex":
        if kind == "ready" and e.get("model"):
            stats["model"] = str(e["model"])[:96]
        if kind == "tokens":
            usage = e["usage"]
            total = usage.get("total") or {}
            for key, field in (
                ("input", "inputTokens"),
                ("output", "outputTokens"),
                ("cached", "cachedInputTokens"),
                ("reasoning", "reasoningOutputTokens"),
            ):
                if number(total.get(field)) is not None:
                    stats[key] = total[field]
            stats["used"] = number((usage.get("last") or {}).get("totalTokens"))
            stats["window"] = number(usage.get("modelContextWindow"))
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
            if {"input", "output"} <= stats.keys() and not stats.get("steps"):
                stats["used"] = stats["input"] + stats["output"]
    elif name == "claude":
        if kind == "system" and e.get("subtype") == "init" and e.get("model"):
            stats["model"] = str(e["model"])[:96]
        elif kind == "stream_event":
            inner = e.get("event") or {}
            if inner.get("type") == "message_start":
                stats["used"] = stats["prompt"] = prompt_size(
                    (inner.get("message") or {}).get("usage") or {},
                    "input_tokens",
                    "cache_creation_input_tokens",
                    "cache_read_input_tokens",
                )
            elif inner.get("type") == "message_delta" and stats.get("prompt"):
                wrote = number((inner.get("usage") or {}).get("output_tokens"))
                if wrote is not None:
                    stats["used"] = stats["prompt"] + wrote
        elif kind == "result":
            models = e.get("modelUsage") or {}
            for u in models.values():
                add(
                    stats,
                    input=prompt_size(
                        u,
                        "inputTokens",
                        "cacheCreationInputTokens",
                        "cacheReadInputTokens",
                    ),
                    cached=u.get("cacheReadInputTokens"),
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
        end = e.get("result") or {}
        if end.get("stopReason") == "max_tokens":
            stats["truncated"] = True
        counts = None if {"input", "output"} & stats.keys() else end.get("usage")
        if u.get("sessionUpdate") == "token_usage":
            counts = u.get("usage")
        if counts:
            wrote, total = (
                number(counts.get(key)) for key in ("outputTokens", "totalTokens")
            )
            parts = ("inputTokens", "cachedReadTokens", "cachedWriteTokens")
            add(
                stats,
                input=prompt_size(counts, *parts)
                if None in (wrote, total)
                else total - wrote,
                cached=counts.get("cachedReadTokens"),
                output=wrote,
                reasoning=counts.get("thoughtTokens"),
            )


def warm_key(name, profile, scope):
    return (name, profile.model, scope) if profile.keepWarm and scope else None


def launch(slot, name, profile, cfg, cancel):
    root = slot.enter_context(empty_folder())
    if name == "codex" and slot.key:
        command = codex_stream.command(binary(name))
    else:
        command = argv(name, root, profile.model)
        if name == "claude" and slot.key:
            command.extend(["--input-format", "stream-json"])
    if not cancel.is_set():
        slot.process = slot.enter_context(
            CliProcess(command, root, cleanenv(NETWORK), cfg.firstToken)
        )


def open_session(slot, name, profile, cancel):
    """Give the next message a session of its own, in its own empty folder."""
    if slot.next or not (name == "antigravity" or name == "codex" and slot.key):
        return
    folder = tempfile.mkdtemp(dir=slot.process.cwd)
    if name == "codex":
        session = codex_stream.open_thread(slot.process, folder, profile.model, cancel)
    else:
        session = slot.process.acp_open(folder, cancel)
    slot.next = folder, session


def ready(slot, name, profile, cfg, cancel, mark=lambda key: None):
    """Do everything a message needs before it is sent. Stops early if cancelled."""
    signed_in = check(name, include_version=False)["ready"]
    mark("signInMs")
    if not signed_in:
        raise ValueError("Sign-in required. Use your CLI account and recheck Settings.")
    reused = slot.process is not None
    if not reused and not cancel.is_set():
        launch(slot, name, profile, cfg, cancel)
    if not cancel.is_set():
        mark("reusedMs" if reused else "launchedMs")
        open_session(slot, name, profile, cancel)


def prepare(name, cfg, scope, continuing=False):
    """Get a warm CLI ready while its next message is typed. The draft never comes here."""
    profile = cfg.cli.get(name)
    if cfg.localOnly or not profile or not profile.enabled:
        return
    key = warm_key(name, profile, scope)
    if key:
        sessions.prepare(
            key,
            cfg.idleMinutes * 60,
            lambda slot: ready(slot, name, profile, cfg, slot.abort),
            continuing=continuing,
        )


def run_cli(
    name,
    profile,
    prompt,
    cfg,
    stats,
    send,
    cancel,
    *,
    scope=None,
    current=None,
    began=None,
):
    """Send one message and stream its reply, which is also returned."""
    if cancel.is_set():
        return ""
    began = began or time.perf_counter()
    timing = stats["cliTiming"] = {}

    def mark(key):
        timing[key] = round((time.perf_counter() - began) * 1000)

    key = warm_key(name, profile, scope)
    history = shared_history(prompt, current) if name == "claude" else None
    with sessions.acquire(key, cfg.idleMinutes * 60, history, cancel) as slot:
        if slot.prepared():
            mark("preparedMs")
        elif not cancel.is_set():
            ready(slot, name, profile, cfg, cancel, mark)
        if cancel.is_set():
            return ""
        stats["model"] = profile.model
        process = slot.process
        folder, session = slot.next or (None, None)
        slot.next = slot.ready_at = None
        if name == "antigravity":
            events = without_notice(process.acp_turn(session, prompt, cancel))
        elif key and name == "codex":
            events = codex_stream.turn(process, session, prompt, cancel)
        elif key and name == "claude":
            continuing = slot.transcript is not None
            events = process.claude_turn(current if continuing else prompt, cancel)
        else:
            events = process.one_shot(prompt, cancel)
        reply = []
        mark("sentMs")
        try:
            for event in events:
                if "firstEventMs" not in timing:
                    mark("firstEventMs")
                try:
                    read_usage(name, event, stats)
                except (AttributeError, TypeError):
                    pass
                if key and name == "claude" and event.get("type") == "result":
                    slot.account_turn(stats)
                part = read_event(name, event, bool(reply))
                if part:
                    if "firstTextMs" not in timing and part.strip():
                        mark("firstTextMs")
                    send("text", text=part)
                    reply.append(part)
                    process.deadline = time.monotonic() + cfg.stall
            if not cancel.is_set():
                if not reply:
                    raise ValueError("No answer from CLI. Check sign-in and version.")
                if key and name == "claude":
                    slot.remember(
                        history, current if history else prompt, "".join(reply)
                    )
        finally:
            if folder:
                shutil.rmtree(folder, ignore_errors=True)
            if stats.get("used"):
                stats["context"] = {
                    "used": stats["used"],
                    "window": stats.get("window") or profile.window,
                }
        return "".join(reply)
