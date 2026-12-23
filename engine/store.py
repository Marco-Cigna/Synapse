"""The database: its versions, its backup and what the window saves."""

import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path

import usage
from profiles import DATA, Settings, payload

NAME = "synapse.sqlite"
PREVIOUS = "synapse.previous.sqlite"
COLLECTIONS = ("threads", "projects", "tasks")

# The SQL that brings a database to each version, kept in PRAGMA user_version. Databases
# from 0.1 have no version and are brought to 100. The hundreds are the format: Synapse
# opens any version of a format it knows and refuses a newer format. Add 1 for something
# older code can ignore, such as a table or an optional column. Start the next hundred for
# anything it would misread.
STEPS = {
    100: (
        "CREATE TABLE IF NOT EXISTS profiles(rev INTEGER PRIMARY KEY, payload TEXT)",
        "CREATE TABLE IF NOT EXISTS items(kind TEXT, id TEXT, payload TEXT NOT NULL, PRIMARY KEY(kind,id))",
        "CREATE TABLE IF NOT EXISTS workspace(id INTEGER PRIMARY KEY, payload TEXT)",
        "INSERT OR IGNORE INTO workspace VALUES(1,'{}')",
        *usage.TABLES,
    ),
}


def initdb(folder=DATA):
    folder.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(folder / NAME, timeout=5)
    try:
        db.execute("PRAGMA secure_delete=ON")
        upgrade(db)
        if not db.execute("SELECT 1 FROM profiles").fetchone():
            with db:
                db.execute(
                    "INSERT INTO profiles(payload) VALUES(?)", (payload(Settings()),)
                )
    except BaseException:
        db.close()
        raise
    return db


def previous(db):
    """Where the copy from before the last database update is kept."""
    file = db.execute("PRAGMA database_list").fetchone()[2]
    return Path(file).with_name(PREVIOUS)


def pending(db):
    version = db.execute("PRAGMA user_version").fetchone()[0]
    if version // 100 > max(STEPS) // 100:
        copy = previous(db)
        raise ValueError(
            "Your conversations were saved by a newer version of Synapse, so this"
            " version has left them as they are. Install the newer version again."
            + (
                f" To go back without what was saved since, replace {NAME} with"
                f" {PREVIOUS} in {copy.parent}."
                if copy.exists()
                else ""
            )
        )
    return [STEPS[number] for number in sorted(STEPS) if number > version]


def upgrade(db):
    """Bring the database up to date, in full or not at all."""
    if not pending(db):
        return
    with db:
        db.execute("BEGIN IMMEDIATE")
        steps = pending(db)
        if steps and db.execute("SELECT 1 FROM sqlite_master").fetchone():
            backup(db)
        for step in steps:
            for statement in step:
                db.execute(statement)
        if steps:
            db.execute(f"PRAGMA user_version={max(STEPS)}")


def backup(db):
    target = previous(db)
    part = target.with_suffix(".part")
    part.unlink(missing_ok=True)
    # SQLite cannot copy through a connection that is about to write.
    with (
        closing(sqlite3.connect(target.with_name(NAME))) as source,
        closing(sqlite3.connect(part)) as copy,
    ):
        source.backup(copy)
    os.replace(part, target)


def workspace(db):
    obj = json.loads(
        db.execute("SELECT payload FROM workspace WHERE id=1").fetchone()[0]
    )
    if obj.pop("_layout", None) != 2:
        return obj
    data = {
        (kind, key): payload
        for kind, key, payload in db.execute("SELECT kind,id,payload FROM items")
    }
    for kind in COLLECTIONS:
        obj[kind] = [json.loads(data[kind, key]) for key in obj[kind]]
    return obj


def sync(db, order, changed):
    # Manifest and changed objects are one atomic transaction. An interrupted
    # save can never point the active conversation at an incomplete record.
    if order["current"] not in order["threads"]:
        raise ValueError("Unknown active conversation")
    with db:
        for kind in COLLECTIONS:
            rows = changed[kind]
            if rows:
                db.executemany(
                    """INSERT INTO items VALUES(?,?,?)
                   ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload
                   WHERE items.payload<>excluded.payload""",
                    (
                        (kind, row["id"], json.dumps(row, ensure_ascii=False))
                        for row in rows
                    ),
                )
            ids = {
                key
                for (key,) in db.execute("SELECT id FROM items WHERE kind=?", (kind,))
            }
            if set(order[kind]) - ids:
                raise ValueError("Missing workspace record")
        manifest = json.dumps(dict(order, _layout=2), ensure_ascii=False)
        db.execute(
            "UPDATE workspace SET payload=? WHERE id=1 AND payload<>?",
            (manifest, manifest),
        )
