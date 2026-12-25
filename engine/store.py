"""The database: its versions and backup, saving, deleting and exporting."""

import csv
import io
import json
import os
import sqlite3
import tempfile
from contextlib import closing, contextmanager
from datetime import datetime
from pathlib import Path

import records
import usage
from profiles import DATA, Settings, payload

NAME = "synapse.sqlite"
PREVIOUS = "synapse.previous.sqlite"
COLLECTIONS = ("threads", "projects", "tasks")
NEWER = (
    "Your conversations were saved by a newer version of Synapse, so this version has"
    " left them as they are. Install the newer version again."
)
STOP = (
    f"{NEWER} To go back without what was saved since, open the data folder, usually"
    rf" %LOCALAPPDATA%\app.synapse.workspace\data, and replace {NAME} with {PREVIOUS} if"
    " it is there."
)

# A row for each message, numbered from 0 without gaps, because notes count the messages
# they cover. 0.1 ignores the format, but it inserts into workspace at every start. The
# last trigger is for an older version that was open during the update.
MESSAGES = (
    """CREATE TABLE messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT NOT NULL, seq INTEGER NOT NULL,
    payload TEXT NOT NULL, UNIQUE(thread,seq))""",
    """CREATE TRIGGER move_messages BEFORE UPDATE ON items BEGIN
    INSERT INTO messages(thread,seq,payload)
    SELECT old.id,key,value FROM json_each(old.payload,'$.messages') ORDER BY key; END""",
    """UPDATE items SET payload=json_replace(payload,'$.messages',NULL)
    WHERE kind='threads' AND json_type(payload,'$.messages')='array'""",
    "DROP TRIGGER move_messages",
    """CREATE TRIGGER messages_go_with_items AFTER DELETE ON items
    WHEN old.kind='threads' BEGIN DELETE FROM messages WHERE thread=old.id; END""",
    f"""CREATE TRIGGER older_versions_stop_here BEFORE INSERT ON workspace
    BEGIN SELECT RAISE(ABORT,'{STOP}'); END""",
    f"""CREATE TRIGGER older_versions_save_nothing BEFORE INSERT ON items
    WHEN new.kind='threads' AND json_type(new.payload,'$.messages')='array'
    BEGIN SELECT RAISE(ABORT,'{STOP}'); END""",
)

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
        "INSERT OR IGNORE INTO workspace(id,payload) VALUES(1,'{}')",
        *usage.TABLES,
    ),
    101: records.TABLES,
    200: MESSAGES,
}
compact_json = json.JSONEncoder(ensure_ascii=False, separators=(",", ":")).encode


class Connection(sqlite3.Connection):
    last_save = None


def connect(folder=DATA):
    """Another connection to a database that is up to date. Each thread needs its own."""
    db = sqlite3.connect(folder / NAME, timeout=5, factory=Connection)
    db.execute("PRAGMA secure_delete=ON")
    return db


def initdb(folder=DATA):
    folder.mkdir(parents=True, exist_ok=True)
    db = connect(folder)
    try:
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
            NEWER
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
    try:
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
    except sqlite3.OperationalError as e:
        if getattr(e, "sqlite_errorcode", None) != sqlite3.SQLITE_FULL:
            raise
        file = previous(db).with_name(NAME)
        # The copy, the journal and the larger file, while old and new text are both in it.
        room = max(10, 4 * file.stat().st_size // 10**6)
        raise ValueError(
            "There is too little disk space to update your conversations, so nothing was"
            f" changed. Free up to {room:,} MB on the drive of {file.parent}, then open"
            " Synapse again."
        ) from e


def backup(db):
    target = previous(db)
    part = target.with_suffix(".part")
    part.unlink(missing_ok=True)
    try:
        # SQLite cannot copy through a connection that is about to write.
        with (
            closing(sqlite3.connect(target.with_name(NAME))) as source,
            closing(sqlite3.connect(part)) as copy,
        ):
            source.backup(copy)
        os.replace(part, target)
    finally:
        part.unlink(missing_ok=True)


@contextmanager
def read_snapshot(db):
    if db.in_transaction:
        yield
    else:
        with db:
            db.execute("BEGIN")
            yield


def workspace(db):
    with read_snapshot(db):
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
        with_messages(db, obj["threads"])
    return obj


def with_messages(db, threads):
    decode = json.JSONDecoder().decode
    for thread in threads:
        if "messages" not in thread:
            continue
        found = db.execute(
            "SELECT payload FROM messages WHERE thread=? ORDER BY seq", (thread["id"],)
        )
        thread["messages"] = [decode(payload) for (payload,) in found]
    return threads


def snapshot(message):
    return tuple(
        (
            key,
            type(value),
            value if type(value) in (str, int, bool) else compact_json(value),
        )
        for key, value in message.items()
    )


def save_messages(db, thread, messages, previous=None, current=None):
    """Write only the messages that differ from the stored ones."""
    if previous is None:
        found = db.execute(
            "SELECT payload FROM messages WHERE thread=? ORDER BY seq", (thread,)
        )
        stored, rows = [row for (row,) in found], map(compact_json, messages)
    else:
        stored, rows = previous, current
    db.executemany(
        """INSERT INTO messages(thread,seq,payload) VALUES(?,?,?)
        ON CONFLICT(thread,seq) DO UPDATE SET payload=excluded.payload""",
        (
            (thread, seq, row if previous is None else compact_json(messages[seq]))
            for seq, row in enumerate(rows)
            if seq >= len(stored) or stored[seq] != row
        ),
    )
    db.execute(
        "DELETE FROM messages WHERE thread=? AND seq>=?", (thread, len(messages))
    )


def sync(db, order, changed, gone=None):
    # Manifest and changed objects are one atomic transaction. An interrupted
    # save can never point the active conversation at an incomplete record.
    if order["current"] not in order["threads"]:
        raise ValueError("Unknown active conversation")
    if gone and any(set(gone[kind]) & set(order[kind]) for kind in COLLECTIONS):
        raise ValueError("A deleted record is still in use")
    talks = changed["threads"]
    if gone:
        deleted = set(gone["threads"])
        talks = [talk for talk in talks if talk["id"] not in deleted]
    heads = [{**x, "messages": None} if "messages" in x else x for x in talks]
    cache = isinstance(db, Connection) and len(talks) == 1 and not gone
    previous = None
    current = list(map(snapshot, talks[0].get("messages", []))) if cache else None
    with db:
        if cache:
            if not db.in_transaction:
                db.execute("BEGIN IMMEDIATE")
            version = db.execute("PRAGMA data_version").fetchone()
            key = (talks[0]["id"], version, db.total_changes)
            if db.last_save and db.last_save[0] == key:
                previous = db.last_save[1]
        for kind in COLLECTIONS:
            rows = heads if kind == "threads" else changed[kind]
            if rows:
                db.executemany(
                    """INSERT INTO items(kind,id,payload) VALUES(?,?,?)
                   ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload
                   WHERE items.payload<>excluded.payload""",
                    (
                        (kind, row["id"], json.dumps(row, ensure_ascii=False))
                        for row in rows
                    ),
                )
            if gone:
                db.executemany(
                    "DELETE FROM items WHERE kind=? AND id=?",
                    ((kind, key) for key in gone[kind]),
                )
            ids = {
                key
                for (key,) in db.execute("SELECT id FROM items WHERE kind=?", (kind,))
            }
            if set(order[kind]) - ids:
                raise ValueError("Missing workspace record")
        for talk in talks:
            save_messages(db, talk["id"], talk.get("messages", []), previous, current)
        if gone:
            for change in (
                "UPDATE usage SET thread='' WHERE thread=?",
                """UPDATE items SET payload=json_remove(payload,'$.origin')
                WHERE kind='tasks' AND json_extract(payload,'$.origin')=?""",
            ):
                db.executemany(change, ((key,) for key in gone["threads"]))
        manifest = json.dumps(dict(order, _layout=2), ensure_ascii=False)
        db.execute(
            "UPDATE workspace SET payload=? WHERE id=1 AND payload<>?",
            (manifest, manifest),
        )
    if isinstance(db, Connection):
        db.last_save = None
        if cache:
            key = (talks[0]["id"], version, db.total_changes)
            db.last_save = key, current


def delete(db, order, changed, gone):
    """Remove records and every earlier version of them. Usage totals stay.

    Like forget(), it returns what could not be done, in words."""

    def prune(copy):
        kept = json.loads(copy.execute("SELECT payload FROM workspace").fetchone()[0])
        if kept["_layout"] != 2:
            raise ValueError("Records are not stored one by one")
        for kind in COLLECTIONS:
            kept[kind] = [key for key in kept[kind] if key not in gone[kind]]
        if kept["current"] not in kept["threads"]:
            kept["current"] = next(iter(kept["threads"]), None)
        if kept["current"]:
            sync(copy, kept, dict.fromkeys(COLLECTIONS, ()), gone)
        return kept["current"]

    sync(db, order, changed, gone)
    return [clean(db, prune), compact(db)]


def forget(db, days):
    """Remove usage records older than some days, or all of them and the plan limits."""

    def prune(target):
        with target:
            target.execute(
                "DELETE FROM usage WHERE ?=0 OR at<unixepoch('now','localtime','start of day',?,'utc')",
                (days, f"-{days} days"),
            )
            if not days:
                target.execute("DELETE FROM limits")
        return True

    if type(days) is not int or not 0 <= days <= 3660:
        raise ValueError("Choose which usage to delete")
    prune(db)
    return [clean(db, prune), compact(db)]


def clean(db, prune):
    """Delete from the previous copy too. It goes as a whole if nothing would be left in it
    or it cannot be edited."""
    path, note = previous(db), None
    if not path.exists():
        return
    try:
        with closing(sqlite3.connect(path, timeout=5)) as copy:
            copy.execute("PRAGMA secure_delete=ON")
            if prune(copy):
                copy.execute("VACUUM")
                return
    except (sqlite3.Error, LookupError, ValueError):
        note = "The copy from before the last update could not be edited, so it was removed."
    try:
        path.unlink()
    except OSError:
        note = (
            "The copy from before the last update still has the deleted text, because"
            f" another program is using it. Delete {path} yourself."
        )
    return note


def compact(db):
    """Rewrite the file without the free space that older text can still occupy."""
    try:
        db.execute("VACUUM")
    except sqlite3.Error:
        return (
            "Older text can remain in the database file until something is deleted with"
            " more free disk space."
        )


def reviews(db):
    """The patch reviews that tasks still refer to."""
    rows = db.execute("SELECT payload FROM items WHERE kind='tasks'")
    found = (json.loads(row).get("review") for (row,) in rows)
    return {review["id"] for review in found if review}


def rows(db, kind, field, value):
    found = db.execute("SELECT payload FROM items WHERE kind=?", (kind,))
    items = (json.loads(row) for (row,) in found)
    chosen = [item for item in items if item.get(field) == value]
    return with_messages(db, chosen) if kind == "threads" else chosen


def clock(seconds):
    return datetime.fromtimestamp(seconds).strftime("%Y-%m-%d %H:%M")


def transcript(thread, level):
    yield f"{'#' * level} {thread['title']}"
    for m in thread["messages"]:
        who = "You" if m["role"] == "user" else m.get("by") or "Assistant"
        when = f" · {clock(m['time'] / 1000)}" if m.get("time") else ""
        yield f"{'#' * (level + 1)} {who}{when}"
        yield from filter(None, (m["content"].strip(), m.get("status")))


def export(db, kind, key, path):
    """Write one conversation, one project or the usage record to a chosen file."""
    file = Path(path)
    form = file.suffix.lower()
    if not file.is_absolute() or not file.parent.is_dir():
        raise ValueError("Choose a folder for the export")
    if form not in ((".csv", ".json") if kind == "usage" else (".md", ".json")):
        raise ValueError("Unknown export format")
    with read_snapshot(db):
        if kind == "usage":
            found = {"usage": usage.export(db)}
        else:
            threads = rows(db, "threads", "id" if kind == "threads" else "project", key)
            owner = threads[0]["project"] if threads and kind == "threads" else key
            found = {
                "projects": rows(db, "projects", "id", owner),
                "threads": threads,
                "tasks": [
                    x for t in threads for x in rows(db, "tasks", "thread", t["id"])
                ],
            }
            if not found.get(kind):
                raise ValueError("Nothing to export")
            ids = {k: [x["id"] for x in found[k]] for k in COLLECTIONS}
            others = ids["projects"] + ids["tasks"]
            found.update(records.history(db, threads=ids["threads"], subjects=others))
    if form == ".csv":
        text = io.StringIO()
        sheet = csv.DictWriter(text, usage.FIELDS, lineterminator="\n")
        sheet.writeheader()
        sheet.writerows(found["usage"])
        # Excel reads the file as UTF-8 only with this mark.
        write(file, "\ufeff" + text.getvalue())
    elif form == ".json":
        head = {"format": "synapse.export", "version": 1}
        write(file, json.dumps({**head, **found}, indent=2, ensure_ascii=False) + "\n")
    else:
        blocks = []
        if kind == "projects":
            blocks = [f"# {project['name']}" for project in found["projects"]]
        for thread in threads:
            blocks += transcript(thread, 2 if kind == "projects" else 1)
        write(file, "\n\n".join(blocks) + "\n")


def write(file, text):
    """Replace a file only once the new one is complete."""
    handle, part = tempfile.mkstemp(dir=file.parent, suffix=".part")
    try:
        with open(handle, "w", encoding="utf8", newline="") as out:
            out.write(text)
        os.replace(part, file)
    except PermissionError:
        raise ValueError(f"Close {file.name} in other programs, then export again")
    finally:
        Path(part).unlink(missing_ok=True)
