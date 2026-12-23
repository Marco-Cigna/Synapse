"""Plan limits. Each CLI is asked for its own, and none of the requests is a prompt."""

import json
import re
from datetime import datetime
from threading import Event

import agents
import codex_stream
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
        CliProcess(command, folder, cleanenv(agents.NETWORK), 30) as process,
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


def claude():
    # Claude Code answers /usage itself. The model does not exist, so if the command ever
    # reached Claude as a prompt, it would be refused instead of using up the plan.
    command = (*agents.CLAUDE, "--model", "none", "/usage")
    lines = agents.probe("claude", *command, timeout=30).stdout.splitlines()
    event = json.loads(next(x for x in lines if b'"usage_report"' in x))
    for row in event["usage_report"]["rate_limits"]["limits"]:
        only = row.get("scope") or {}
        scope = (only.get("model") or only.get("surface") or {}).get("display_name")
        window = "5-hour" if row["group"] == "session" else row["group"]
        yield scope, window, row["percent"] / 100, row.get("resets_at")


def antigravity():
    output = agents.probe("antigravity", "usage", "--json", timeout=30).stdout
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
        raise SignedOut(f"{NAMES[name]} needs a sign-in. Check it in Settings.")
    if not account["plan"]:
        return []
    try:
        found = list(READERS[name]())
        rows = [row(*x) for x in found if number(x[2]) is not None]
    except Exception:
        found, rows = True, []
    if found and not rows:
        raise ValueError(
            f"{NAMES[name]} limits could not be refreshed. Try again later, or update the CLI if this keeps happening."
        )
    return rows
