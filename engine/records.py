"""Task runs, their steps and approvals. A goal is the only text that is kept here."""

import json
import re
import time
from contextlib import contextmanager

import usage

# NULL means unknown. An older Synapse deletes conversations without knowing these tables,
# so triggers remove their records.
TABLES = (
    """CREATE TABLE runs(
    id INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT, task TEXT, goal TEXT,
    provider TEXT, rev INTEGER, limits TEXT, status TEXT NOT NULL,
    started INTEGER NOT NULL)""",
    """CREATE TABLE steps(
    id INTEGER PRIMARY KEY AUTOINCREMENT, run INTEGER NOT NULL, kind TEXT NOT NULL,
    suite TEXT, attempt INTEGER NOT NULL, status TEXT NOT NULL,
    started INTEGER NOT NULL, ended INTEGER, seconds REAL, review TEXT, tree TEXT,
    result TEXT, error TEXT, reserved TEXT, estimated TEXT, reported TEXT,
    decision TEXT, decided INTEGER)""",
    """CREATE TABLE approvals(
    id INTEGER PRIMARY KEY, subject TEXT NOT NULL, kind TEXT NOT NULL,
    version TEXT NOT NULL, approved INTEGER NOT NULL, withdrawn INTEGER)""",
    "CREATE INDEX runs_thread ON runs(thread)",
    "CREATE INDEX runs_task ON runs(task)",
    "CREATE INDEX steps_run ON steps(run)",
    "CREATE INDEX steps_review ON steps(review)",
    "CREATE INDEX approvals_subject ON approvals(subject)",
    """CREATE TRIGGER runs_go_with_items AFTER DELETE ON items BEGIN
    DELETE FROM runs WHERE (old.kind='threads' AND thread=old.id)
    OR (old.kind='tasks' AND task=old.id);
    DELETE FROM approvals WHERE subject=old.id;
    END""",
    """CREATE TRIGGER steps_go_with_runs AFTER DELETE ON runs BEGIN
    DELETE FROM approvals WHERE subject IN (SELECT review FROM steps WHERE run=old.id);
    DELETE FROM steps WHERE run=old.id;
    END""",
)
ID = r"[\w.:-]{1,64}"
HASH = r"[0-9a-f]{40}(?:[0-9a-f]{24})?"
# Error messages can quote replies, test output and paths, so only these forms get in.
# Anything without a form has to be a number.
FORMS = {
    "thread": ID,
    "task": ID,
    "provider": ID,
    "subject": ID,
    "kind": "answer|preview|check|approve|apply",
    "approval": "patch|brief",
    "status": "done|failed|stopped|paused",
    "decision": "retry|give up",
    "suite": f"gradle|python|npm|{HASH}",
    "review": "[0-9a-f]{32}",
    "tree": HASH,
    "version": HASH,
}
LIMITS = ("tokens", "seconds", "attempts")
RESULTS = ("exit", "tests")
AMOUNTS = (*usage.COUNTS, "seconds")
NUMBERS = ("limits", "result", "reserved", "estimated", "reported")


def fit(**values):
    for name, value in values.items():
        form = FORMS.get(name)
        fits = (
            isinstance(value, str) and re.fullmatch(form, value)
            if form
            else usage.number(value) is not None
        )
        if value is not None and not fits:
            raise ValueError(f"Unexpected {name} for the run records")
    return values


def numbers(values, names, exact=False):
    """Known names with their numbers, as JSON. A provider may send anything else."""
    values = values or {}
    kept = {k: values[k] for k in names if usage.number(values.get(k)) is not None}
    if exact and len(kept) < len(values):
        raise ValueError("Unexpected amount for the run records")
    return json.dumps(kept) if kept else None


@contextmanager
def writing(db):
    """Lock the database first, so that what is read stays true until it is changed."""
    with db:
        db.execute("BEGIN IMMEDIATE")
        yield


def insert(db, table, row):
    marks = ",".join("?" * len(row))
    sql = f"INSERT INTO {table}({','.join(row)}) VALUES({marks})"
    return db.execute(sql, tuple(row.values())).lastrowid


def settle(db, step):
    """A run stands where its latest step does, unless another one still runs or needs a
    decision."""
    db.execute(
        """UPDATE runs SET status=(SELECT CASE decision WHEN 'retry' THEN 'open'
        WHEN 'give up' THEN 'stopped' ELSE status END
        FROM steps WHERE run=runs.id ORDER BY status='started' DESC,
        (status='interrupted' AND decision IS NULL) DESC, id DESC LIMIT 1)
        WHERE id=(SELECT run FROM steps WHERE id=?)""",
        (step,),
    )


def start_run(
    db, thread, *, task=None, goal=None, provider=None, rev=None, limits=None
):
    """Record a run and return its ID. A review can have a run before it has a task.

    Its conversation has to be stored, because the run is deleted with it."""
    row = fit(thread=thread, task=task, provider=provider, rev=rev)
    row.update(goal=goal, limits=numbers(limits, LIMITS, exact=True), status="open")
    with writing(db):
        stored = "SELECT 1 FROM items WHERE kind='threads' AND id=?"
        if not db.execute(stored, (thread,)).fetchone():
            raise ValueError(
                "This conversation has not been saved yet, so nothing was started."
            )
        return insert(db, "runs", {**row, "started": int(time.time())})


def set_limits(db, run, limits):
    """Replace the limits of a run. The next step or model call is held to the new ones."""
    row = {**fit(run=run), "limits": numbers(limits, LIMITS, exact=True)}
    with writing(db):
        changed = db.execute("UPDATE runs SET limits=:limits WHERE id=:run", row)
        if not changed.rowcount:
            raise ValueError("Unknown run")


def pause(db, run):
    """Note that a run waits for the user, unless one of its steps still runs or needs a
    decision."""
    with writing(db):
        db.execute(
            """UPDATE runs SET status='paused'
            WHERE id=? AND status NOT IN ('started','interrupted')""",
            (run,),
        )


def start_step(
    db,
    run,
    kind,
    *,
    task=None,
    suite=None,
    review=None,
    tree=None,
    reserved=None,
    estimated=None,
    retry_step=None,
    allow=None,
):
    """Record a step before its action begins and return its ID.

    A run that began without a task joins the one named here. `allow` is called with the
    run and the kind while nothing else can write, and refuses the step with an error."""
    fit(task=task)
    row = fit(run=run, kind=kind, suite=suite, review=review, tree=tree)
    row.update(
        reserved=numbers(reserved, AMOUNTS, exact=True),
        estimated=numbers(estimated, AMOUNTS, exact=True),
        status="started",
    )
    with writing(db):
        if retry_step is not None:
            if (
                type(retry_step) is not int
                or not db.execute(
                    """UPDATE steps SET decision='retry',decided=?
                WHERE id=? AND run=? AND kind=? AND suite IS ? AND review IS ?
                AND status='interrupted' AND decision IS NULL""",
                    (int(time.time()), retry_step, run, kind, suite, review),
                ).rowcount
            ):
                raise ValueError("No matching interrupted step to retry.")
        attempts, undecided = db.execute(
            """SELECT count(*),sum(status='interrupted' AND decision IS NULL)
            FROM steps WHERE run=? AND kind=? AND suite IS ?""",
            (run, kind, suite),
        ).fetchone()
        if undecided:
            raise ValueError(
                "An earlier attempt was interrupted. Choose whether to retry it."
            )
        if allow:
            allow(run, kind)
        joined = db.execute(
            "UPDATE runs SET status='started',task=coalesce(task,?) WHERE id=?",
            (task, run),
        )
        if not joined.rowcount:
            raise ValueError("Unknown run")
        if kind == "check":
            db.execute(
                "UPDATE approvals SET withdrawn=? WHERE subject=? AND kind='patch' AND withdrawn IS NULL",
                (int(time.time()), review),
            )
        row.update(attempt=attempts + 1, started=int(time.time()))
        return insert(db, "steps", row)


def extend_step(db, step, more, *, allow=None):
    """Reserve more for a step that is running. What it never bounded stays unknown."""
    more = json.loads(numbers(more, AMOUNTS, exact=True) or "{}")
    with writing(db):
        found = db.execute(
            """SELECT run,kind,estimated,reserved FROM steps
            WHERE id=? AND status='started'""",
            (step,),
        ).fetchone()
        if not found:
            raise ValueError("This step is no longer running")
        run, kind, *kept = found
        if allow:
            allow(run, kind)
        estimated, reserved = (json.loads(amounts or "{}") for amounts in kept)
        held = {**estimated, **reserved}
        reserved.update({k: held[k] + more[k] for k in more if k in held})
        db.execute(
            "UPDATE steps SET reserved=? WHERE id=?",
            (numbers(reserved, AMOUNTS, exact=True), step),
        )


def finish_step(
    db,
    step,
    status,
    *,
    review=None,
    tree=None,
    seconds=None,
    result=None,
    error=None,
    reported=None,
):
    """Record the outcome of a step. The first one stands.

    A preview names the review and tree it made. Other steps keep the ones they started
    with. Only the type of an error is kept, because its message can quote anything."""
    fit(step=step)
    row = fit(status=status, review=review, tree=tree, seconds=seconds)
    row.update(
        result=numbers(result, RESULTS),
        error=None if error is None else type(error).__name__,
        reported=numbers(reported, usage.COUNTS),
    )
    with writing(db):
        known = db.execute(
            "SELECT review,tree FROM steps WHERE id=? AND status='started'", (step,)
        ).fetchone()
        if not known:
            raise ValueError("This step is no longer running")
        if any(old and new and old != new for old, new in zip(known, (review, tree))):
            raise ValueError("The step was started for another version")
        db.execute(
            """UPDATE steps SET status=:status,ended=:ended,seconds=:seconds,
            review=coalesce(review,:review),tree=coalesce(tree,:tree),
            result=:result,error=:error,reported=:reported WHERE id=:step""",
            {**row, "ended": int(time.time()), "step": step},
        )
        settle(db, step)


def finish_apply(db, step, tree):
    fit(step=step, tree=tree)
    changed = db.execute(
        """UPDATE steps SET status='done',ended=?,tree=?
        WHERE id=? AND kind='apply' AND status='started' AND (tree IS NULL OR tree=?)""",
        (int(time.time()), tree, step, tree),
    )
    if not changed.rowcount:
        raise ValueError("No matching branch creation is underway.")
    settle(db, step)


def interruptions(db):
    rows = db.execute("""SELECT s.id AS step,s.run,s.kind,s.review,s.suite,s.started,r.thread,r.task,r.provider
        FROM steps s JOIN runs r ON r.id=s.run
        WHERE s.status='interrupted' AND s.decision IS NULL ORDER BY s.id""")
    names = [c[0] for c in rows.description]
    return [dict(zip(names, row)) for row in rows]


def unfinished_applies(db):
    return db.execute("""SELECT s.id,s.review,r.task FROM steps s JOIN runs r ON r.id=s.run
        WHERE s.status='started' AND s.kind='apply' AND s.review IS NOT NULL""").fetchall()


def interrupt(db):
    """Mark every step without an outcome. Call this once, when the engine starts."""
    with writing(db):
        cut = db.execute("SELECT id FROM steps WHERE status='started'").fetchall()
        db.execute("UPDATE steps SET status='interrupted' WHERE status='started'")
        for (step,) in cut:
            settle(db, step)


def retry_preview(db, step, thread, task):
    if type(step) is not int:
        raise ValueError("Unknown preview")
    with writing(db):
        saved = db.execute(
            """SELECT s.run,s.review,s.attempt FROM steps s JOIN runs r ON r.id=s.run
            WHERE s.id=? AND s.kind='preview' AND s.status='interrupted'
            AND s.decision IS NULL AND s.review IS NOT NULL AND r.thread=? AND r.task IS ?""",
            (step, thread, task),
        ).fetchone()
        if not saved:
            raise ValueError(
                "No interrupted preview belongs to this task and conversation."
            )
        run, review, attempt = saved
        now = int(time.time())
        db.execute(
            "UPDATE steps SET decision='retry',decided=? WHERE id=?", (now, step)
        )
        replacement = insert(
            db,
            "steps",
            dict(
                run=run,
                review=review,
                kind="preview",
                attempt=attempt + 1,
                status="started",
                started=now,
            ),
        )
        settle(db, replacement)
        return replacement, review


def decide(db, step, decision):
    """Record what the user wants to do about an interrupted step."""
    if decision is None:
        raise ValueError("Choose whether to retry the step")
    row = fit(step=step, decision=decision)
    with writing(db):
        decided = db.execute(
            """UPDATE steps SET decision=:decision,decided=:decided
            WHERE id=:step AND status='interrupted' AND decision IS NULL""",
            {**row, "decided": int(time.time())},
        )
        if not decided.rowcount:
            raise ValueError("Only an interrupted step needs a decision")
        settle(db, step)


def passed(db, review, tree):
    latest = db.execute(
        """SELECT status,tree FROM steps WHERE review=? AND kind='check'
        ORDER BY id DESC LIMIT 1""",
        (review,),
    ).fetchone()
    return latest == ("done", tree)


def approve(db, subject, kind, version):
    """Record that the user approved exactly this version of a review or a brief."""
    row = {"subject": subject, "kind": kind, "version": version}
    with writing(db):
        if not approved(db, **row):
            insert(db, "approvals", {**row, "approved": int(time.time())})


def withdraw(db, subject, kind):
    """Withdraw an approval, whichever version it was for."""
    fit(subject=subject, approval=kind)
    with writing(db):
        db.execute(
            """UPDATE approvals SET withdrawn=?
            WHERE subject=? AND kind=? AND withdrawn IS NULL""",
            (int(time.time()), subject, kind),
        )


def approved(db, subject, kind, version):
    fit(subject=subject, approval=kind, version=version)
    found = db.execute(
        """SELECT 1 FROM approvals
        WHERE subject=? AND kind=? AND version=? AND withdrawn IS NULL""",
        (subject, kind, version),
    )
    return found.fetchone() is not None


def with_steps(db, which, *args):
    """The runs that an SQL condition finds, each with its steps, oldest first."""
    runs = usage.rows(db, f"SELECT * FROM runs WHERE {which} ORDER BY id", *args)
    for run in runs:
        sql = "SELECT * FROM steps WHERE run=? ORDER BY id"
        run["steps"] = usage.rows(db, sql, run["id"])
        for row in (run, *run["steps"]):
            row.update({k: json.loads(row[k]) for k in NUMBERS if row.get(k)})
    return runs


def task_runs(db, run, task=None):
    """A run and the others of its task, or of the task that it is about to join."""
    owner = "id=? OR task=coalesce((SELECT task FROM runs WHERE id=?),?)"
    return with_steps(db, owner, run, run, task)


def recent(db, run, kind, suite=None):
    """What the last 20 finished steps of this kind by the agent of a run used."""
    found = usage.rows(
        db,
        """SELECT seconds,reported FROM steps WHERE status='done' AND kind=? AND suite IS ?
        AND (SELECT provider FROM runs WHERE id=steps.run)
        IS (SELECT provider FROM runs WHERE id=?) ORDER BY id DESC LIMIT 20""",
        kind,
        suite,
        run,
    )
    return [{**json.loads(x.pop("reported") or "{}"), **x} for x in found]


def history(db, *, task=None, review=None, threads=(), subjects=()):
    """The runs of a task, a review or some conversations, with their steps and approvals.

    The oldest comes first. Approvals can also be for a subject without a run, such as
    a project or a new task."""
    runs = with_steps(
        db,
        """task=? OR id IN (SELECT run FROM steps WHERE review=?)
        OR thread IN (SELECT value FROM json_each(?))""",
        task,
        review,
        json.dumps(threads),
    )
    steps = [step for run in runs for step in run["steps"]]
    subjects = {task, review, *threads, *subjects}
    subjects |= {run["task"] for run in runs} | {step["review"] for step in steps}
    return {
        "runs": runs,
        "approvals": usage.rows(
            db,
            """SELECT * FROM approvals
            WHERE subject IN (SELECT value FROM json_each(?)) ORDER BY id""",
            json.dumps(list(subjects - {None})),
        ),
    }
