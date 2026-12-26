"""Plan limits. Each CLI is asked for its own, and none of the requests is a prompt."""

import json
import re
import subprocess
from datetime import datetime
from threading import Event

import agents
import codex_stream
import log
from cli_transport import CliProcess
from inference import cleanenv
from usage import number

NAMES = {"codex": "Codex", "claude": "Claude Code", "antigravity": "Antigravity"}


class SignedOut(ValueError):
    """The provider was not asked."""


def length(minutes):
    if not minutes:
        return "plan"
    if minutes == 10080:
        return "weekly"
    for size, unit in ((1440, "day"), (60, "hour"), (1, "minute")):
        if minutes % size == 0:
            return f"{minutes // size}-{unit}"


def codex():
    command = codex_stream.command(agents.binary("codex"))
    with (
        agents.empty_folder() as folder,
        CliProcess(
            command, folder, cleanenv(agents.NETWORK), 30, program="codex"
        ) as process,
    ):
        answer = codex_stream.limits(process, Event())
    buckets = answer.get("rateLimitsByLimitId") or {"codex": answer["rateLimits"]}
    for key, bucket in buckets.items():
        scope = "" if key == "codex" else bucket.get("limitName") or key
        for part in ("primary", "secondary"):
            window = bucket.get(part)
            if window:
                minutes = window.get("windowDurationMins")
                used = window["usedPercent"] / 100
                yield scope, length(minutes), used, window.get("resetsAt")


def _probe_stdout(name, *command):
    r = agents.probe(name, *command, timeout=30)
    if r.returncode != 0:
        lines = tuple(r.stderr.decode("utf-8", "replace").splitlines())
        raise log.attach(
            ValueError(
                f"{NAMES[name]} limits could not be refreshed. Try again later, or update the CLI if this keeps happening."
            ),
            program=name,
            exit_code=r.returncode,
            stderr=lines,
        )
    return r.stdout


def claude():
    # Claude Code answers /usage itself. The model does not exist, so if the command ever
    # reached Claude as a prompt, it would be refused instead of using up the plan.
    command = (*agents.CLAUDE, "--model", "none", "/usage")
    lines = _probe_stdout("claude", *command).splitlines()
    event = json.loads(next(x for x in lines if b'"usage_report"' in x))
    for row in event["usage_report"]["rate_limits"]["limits"]:
        only = row.get("scope") or {}
        scope = (only.get("model") or only.get("surface") or {}).get("display_name")
        window = "5-hour" if row["group"] == "session" else row["group"]
        yield scope, window, row["percent"] / 100, row.get("resets_at")


def antigravity():
    output = _probe_stdout("antigravity", "usage", "--json")
    for group in json.loads(output)["command"]["data"]["groups"]:
        scope = re.sub(r"\s+models$", "", group["name"], flags=re.I)
        for bucket in group["buckets"]:
            if not bucket.get("disabled"):
                window = "5-hour" if bucket["window"] == "5h" else bucket["window"]
                left = number(bucket.get("remaining_fraction"))
                used = None if left is None else max(0, 1 - left)
                yield scope, window, used, bucket.get("reset_time")


READERS = {"codex": codex, "claude": claude, "antigravity": antigravity}


def when(value):
    """Unix seconds from a number or an ISO time, or nothing."""
    try:
        if number(value) is None:
            value = datetime.fromisoformat(value).timestamp()
        return int(value)
    except (TypeError, ValueError, OSError, OverflowError):
        return None


def row(scope, window, used, resets):
    title = f"{scope} {window} limit" if scope else f"{window} limit"
    used = min(1, used)
    status = "allowed" if used < 0.8 else "allowed_warning" if used < 1 else "rejected"
    return (title[0].upper() + title[1:])[:80], status, used, when(resets)


def read(name):
    """Rows for the limits table. Empty when the account has no plan limits."""
    account = agents.check(name, include_version=False)
    if not account["ready"]:
        outcome = agents.last_probe_outcome(name)
        if outcome is None or outcome["kind"] == "signed_out":
            exc = SignedOut(f"{NAMES[name]} needs a sign-in. Check it in Settings.")
            if outcome is not None:
                log.attach(
                    exc,
                    program=name,
                    exit_code=outcome["rc"],
                    stderr=outcome["stderr"],
                )
            raise exc
        kind = outcome["kind"]
        rc = outcome["rc"]
        lines = outcome["stderr"]
        err_type = outcome["error_type"]
        if kind == "missing":
            msg = f"{NAMES[name]} CLI is missing. Check your installation in Settings."
        elif kind == "timeout":
            msg = f"Could not check {NAMES[name]} sign-in because the status command timed out. {log.DETAILS_HINT}"
        elif kind == "parse":
            msg = f"Could not check {NAMES[name]} sign-in (unexpected status output). {log.DETAILS_HINT}"
        else:
            msg = log.diagnose(
                name,
                rc,
                lines,
                fallback=f"Could not check {NAMES[name]} sign-in. {log.DETAILS_HINT}",
            )
        raise log.attach(
            ValueError(msg),
            program=name,
            exit_code=rc,
            stderr=lines,
            error_type=err_type,
        )
    if not account["plan"]:
        return []
    refresh_msg = f"{NAMES[name]} limits could not be refreshed. Try again later, or update the CLI if this keeps happening."
    try:
        found = list(READERS[name]())
        rows = [row(*x) for x in found if number(x[2]) is not None]
    except subprocess.TimeoutExpired as exc:
        raw = exc.stderr or b""
        lines = tuple(
            (
                raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw)
            ).splitlines()
        )
        raise log.attach(
            ValueError(refresh_msg),
            program=name,
            exit_code=None,
            stderr=lines,
            error_type="TimeoutExpired",
        ) from None
    except Exception as exc:
        prog = getattr(exc, "log_program", None) or name
        code = getattr(exc, "log_exit_code", None)
        lines = getattr(exc, "log_stderr", ()) or ()
        structured = getattr(exc, "log_structured", ()) or ()
        err_type = getattr(exc, "log_error_type", None) or log.safe_error_type(exc)
        raise log.attach(
            ValueError(refresh_msg),
            program=prog,
            exit_code=code,
            stderr=lines,
            structured=structured,
            error_type=err_type,
        ) from None
    if found and not rows:
        raise log.attach(ValueError(refresh_msg), program=name)
    return rows
