"""Limits on tokens, time and attempts, for a run, its task and its agent.

A step reserves what it may use before it starts. If that might not fit, or nobody knows
how much it is, the run pauses instead."""

import records

# The last two are decisions of the user, so no limit holds them back.
USES = {
    "answer": ("tokens", "seconds", "attempts"),
    "preview": ("seconds", "attempts"),
    "check": ("seconds", "attempts"),
    "approve": (),
    "apply": (),
}
COUNTS = {"tokens": ("input", "output"), "seconds": ("seconds",)}


class Paused(ValueError):
    """`reasons` holds every limit in the way. An amount that nobody knows is None."""

    def __init__(self, reasons):
        super().__init__(" ".join(map(in_words, reasons)))
        self.reasons = reasons


def in_words(reason):
    name, used, needs = reason["limit"], reason["used"], reason["needs"]
    unit, size = ("minutes", 60) if name == "seconds" else (name, 1)

    def say(amount):
        return f"{round(amount / size, 2):,}".removesuffix(".0")

    allowed = say(reason["allowed"])
    unit = unit.removesuffix("s") if allowed == "1" else unit
    text = f"The limit for this {reason['scope']} is {allowed} {unit}"
    if used is None:
        return text + ", but how much is already used is not known."
    if needs is None:
        return text + ", but how much the next step needs is not known."
    text += f": {say(used)} used" + (" or reserved" if name in COUNTS else "")
    if used >= reason["allowed"]:
        return text + "."
    about = "about " if reason["estimated"] else ""
    return text + f", and the next step could need {about}{say(needs)}."


def uses(kind, name):
    """A kind that only a newer Synapse knows counts for everything."""
    return name in USES.get(kind, records.LIMITS)


def used(step, name):
    """What a step counts for, or None if nobody knows."""
    if not uses(step["kind"], name):
        return 0
    if name == "attempts":
        return int(step["status"] != "paused")
    reported = step["reported"] or {}
    final = {"seconds": step["seconds"]}
    if step["status"] == "done" and reported.get("input"):
        final.update(reported)
    held = {**(step["estimated"] or {}), **(step["reserved"] or {})}
    total = 0
    for count in COUNTS[name]:
        amount = final.get(count)
        if amount is None:
            if count not in held:
                return None
            amount = max(held[count], reported.get(count, 0))
        total += amount
    return total


def check(
    db,
    run,
    kind,
    needs,
    *,
    task=None,
    suite=None,
    guess=(),
    per_task=None,
    per_agent=None,
):
    """Raise Paused unless what a step needs fits every limit."""
    runs = records.task_runs(db, run, task)
    own = next((x for x in runs if x["id"] == run), None)
    if not own:
        raise ValueError("Unknown run")
    by_agent = [
        step
        for x in runs
        if x["provider"] == own["provider"]
        for step in x["steps"]
        if uses(step["kind"], "tokens")
    ]
    scopes = {
        "run": (own["limits"], own["steps"]),
        "task": (per_task, [step for x in runs for step in x["steps"]]),
        "agent": (per_agent, by_agent),
    }
    reasons = []
    for scope, (limits, steps) in scopes.items():
        records.numbers(limits, records.LIMITS, exact=True)
        if scope == "agent" and not uses(kind, "tokens"):
            continue
        for name, allowed in (limits or {}).items():
            need = needs.get(name, 0)
            if need == 0 or not uses(kind, name):
                continue
            amounts = [
                used(step, name)
                for step in steps
                if name != "attempts" or (step["kind"], step["suite"]) == (kind, suite)
            ]
            total = None if None in amounts else sum(amounts)
            if total is None or need is None or total + need > allowed:
                reasons.append(
                    {
                        "scope": scope,
                        "limit": name,
                        "allowed": allowed,
                        "used": total,
                        "needs": need,
                        "estimated": any(x in guess for x in COUNTS.get(name, ())),
                    }
                )
    if reasons:
        raise Paused(reasons)


def estimate(db, run, kind, suite, figure):
    """The most that recent steps like this one used, or the user's figure if it is more."""
    records.numbers(figure, records.AMOUNTS, exact=True)
    known = [*records.recent(db, run, kind, suite), figure or {}]
    counts = [x for name in COUNTS if uses(kind, name) for x in COUNTS[name]]
    most = {count: max(x.get(count) or 0 for x in known) for count in counts}
    return {count: amount for count, amount in most.items() if amount}


def start_step(
    db,
    run,
    kind,
    *,
    task=None,
    suite=None,
    reserved=None,
    estimated=None,
    per_task=None,
    per_agent=None,
    **version,
):
    """Start a step like records.start_step(), if what it may use fits every limit.

    `reserved` is what the caller makes sure of. The rest is estimated from earlier steps.
    `estimated` is the user's own figure for it."""
    reserved = reserved or {}
    guess = estimate(db, run, kind, suite, estimated)
    guess = {count: guess[count] for count in guess if count not in reserved}
    held, needs = {**guess, **reserved}, {"attempts": 1}
    for name, counts in COUNTS.items():
        known = all(count in held for count in counts)
        needs[name] = max(1, sum(held[x] for x in counts)) if known else None

    def allow(run, kind):
        limits = dict(per_task=per_task, per_agent=per_agent)
        check(db, run, kind, needs, task=task, suite=suite, guess=guess, **limits)

    try:
        return records.start_step(
            db,
            run,
            kind,
            task=task,
            suite=suite,
            reserved=reserved,
            estimated=guess,
            allow=allow,
            **version,
        )
    except Paused:
        records.pause(db, run)
        raise


def extend(db, step, *, per_task=None, per_agent=None, **more):
    """Reserve more for a step that is running, before it uses it.

    If this raises Paused, stop the step and finish it as paused."""
    needs = {name: sum(more.get(x, 0) for x in COUNTS[name]) for name in COUNTS}

    def allow(run, kind):
        check(db, run, kind, needs, per_task=per_task, per_agent=per_agent)

    records.extend_step(db, step, more, allow=allow)
