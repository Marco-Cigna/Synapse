"""Token accounting. Stores counts and timings, never prompt or reply text."""

import sqlite3
import time
from contextlib import closing

# Input always includes cached tokens. NULL means the provider did not report it.
TABLES = (
    """CREATE TABLE IF NOT EXISTS usage(
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, provider TEXT NOT NULL,
    model TEXT NOT NULL, cloud INTEGER NOT NULL, kind TEXT NOT NULL,
    thread TEXT NOT NULL, status TEXT NOT NULL, input INTEGER, cached INTEGER,
    output INTEGER, reasoning INTEGER, cost REAL, seconds REAL)""",
    "CREATE INDEX IF NOT EXISTS usage_at ON usage(at)",
    "CREATE INDEX IF NOT EXISTS usage_thread ON usage(thread)",
    """CREATE TABLE IF NOT EXISTS limits(
    provider TEXT, kind TEXT, status TEXT, used REAL, resets INTEGER,
    PRIMARY KEY(provider, kind))""",
)
COUNTS = ("input", "cached", "output", "reasoning", "cost")
FIELDS = ("time", "provider", "model", "cloud", "kind", "status")
FIELDS += (*COUNTS, "seconds", "conversation")
TOTALS = "count(*) requests," + ",".join(f"sum({k}) {k}" for k in COUNTS)


def number(value):
    """Provider output is untrusted. Accept a plain non-negative number or nothing."""
    ok = isinstance(value, (int, float)) and not isinstance(value, bool)
    return value if ok and 0 <= value < 1e15 else None


def add(stats, **values):
    """Add one model call to a request that may make several."""
    for key, value in values.items():
        if number(value) is not None:
            stats[key] = stats.get(key, 0) + value


def record(folder, stats, **row):
    """Write one finished request from the thread that ran it."""
    row.update({k: stats.get(k) for k in COUNTS}, at=int(time.time()))
    with closing(sqlite3.connect(folder / "synapse.sqlite", timeout=5)) as db, db:
        db.execute(
            f"INSERT INTO usage({','.join(row)}) VALUES({','.join('?' * len(row))})",
            tuple(row.values()),
        )


def renew(folder, provider, limits):
    """Replace every plan limit known for one provider."""
    with closing(sqlite3.connect(folder / "synapse.sqlite", timeout=5)) as db, db:
        db.execute("DELETE FROM limits WHERE provider=?", (provider,))
        db.executemany(
            """INSERT OR REPLACE INTO limits(provider,kind,status,used,resets)
            VALUES(?,?,?,?,?)""",
            [(provider, *x) for x in limits],
        )


def rows(db, sql, *args):
    cursor = db.execute(sql, args)
    names = [c[0] for c in cursor.description]
    return [dict(zip(names, r)) for r in cursor]


def report(db, days, thread="", clis=()):
    """Totals by local calendar day and model, or for one conversation."""
    if thread:
        return rows(db, f"SELECT {TOTALS} FROM usage WHERE thread=?", thread)[0]
    since = f"-{min(max(int(days), 1), 366) - 1} days"
    return {
        "today": db.execute("SELECT date('now','localtime')").fetchone()[0],
        "rows": rows(
            db,
            f"""SELECT date(at,'unixepoch','localtime') day,provider,model,cloud,{TOTALS}
            FROM usage
            WHERE at>=unixepoch('now','localtime','start of day',?,'utc')
            GROUP BY day,provider,model,cloud ORDER BY day""",
            since,
        ),
        "limits": [
            x
            for x in rows(
                db,
                "SELECT * FROM limits WHERE resets IS NULL OR resets>? ORDER BY rowid",
                int(time.time()),
            )
            if x["provider"] in clis
        ],
    }


def export(db):
    """Every record with its UTC time, oldest first."""
    found = rows(
        db,
        """SELECT strftime('%Y-%m-%dT%H:%M:%SZ',at,'unixepoch') time,*,
        thread conversation FROM usage ORDER BY at,id""",
    )
    for row in found:
        # A spreadsheet would run a model name that starts like a formula.
        if row["model"].startswith(("=", "+", "-", "@")):
            row["model"] = "'" + row["model"]
    return [{key: row[key] for key in FIELDS} for row in found]
