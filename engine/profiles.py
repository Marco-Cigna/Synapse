"""Typed, versioned settings and model discovery. Never read provider secrets."""

import json
import os
import sqlite3
from pathlib import Path
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator
import usage


def machine():
    """This PC's folders. The installer writes them to synapse.json beside the app."""
    source = os.environ.get("SYNAPSE_CONFIG")
    return json.loads(Path(source).read_text("utf-8-sig")) if source else {}


MACHINE = machine()
HOME = Path(os.environ["LOCALAPPDATA"]) / "app.synapse.workspace"
DATA = Path(MACHINE.get("data") or HOME / "data")
RUNTIMES = {
    name: Path(MACHINE.get("runtimes", {}).get(name) or HOME / "runtime" / name)
    for name in ("vulkan", "cuda")
}


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Local(Strict):
    label: str = Field(min_length=1, max_length=80)
    # Empty until a model file is chosen.
    path: str = Field(default="", max_length=1024)
    runtime: Literal["cuda", "vulkan"] = "vulkan"
    # -1 layers and 0 threads let llama.cpp choose for the hardware it finds.
    layers: int = Field(default=-1, ge=-1, le=999)
    threads: int = Field(default=0, ge=0, le=256)
    batchThreads: int = Field(default=0, ge=0, le=256)
    context: int = Field(default=8192, ge=1024, le=1048576)
    output: int = Field(default=1024, ge=1, le=131072)
    temperature: float = Field(default=0.3, ge=0, le=2)
    topP: float = Field(default=0.95, gt=0, le=1)
    minP: float = Field(default=0.05, ge=0, le=1)
    seed: int = Field(default=-1, ge=-1, le=2147483647)
    cacheMiB: int = Field(default=256, ge=0, le=65536)
    flash: Literal["on", "off", "auto"] = "auto"
    kv: Literal["f16", "q8_0"] = "f16"

    @model_validator(mode="after")
    def validate_profile(self):
        if self.output + 128 >= self.context:
            raise ValueError("Leave room for the prompt and chat template")
        if self.kv == "q8_0" and self.flash != "on":
            raise ValueError("Q8 cache requires Flash Attention on")
        if self.path and (
            not self.path.lower().endswith(".gguf")
            or not Path(self.path).is_absolute()
            or self.path.startswith(("\\\\", "//"))
        ):
            raise ValueError("Select a local GGUF file")
        return self


class CLI(Strict):
    enabled: bool = False
    keepWarm: bool = False
    model: str = Field(
        default="", max_length=96, pattern=r"^([a-zA-Z0-9][a-zA-Z0-9_.:/-]*)?$"
    )
    # Used only when the provider does not report its own context window.
    window: int = Field(default=0, ge=0, le=100000000)


class Settings(Strict):
    version: Literal[2] = 2
    default: str = "local"
    models: dict[str, Local] = Field(
        default_factory=lambda: {"local": Local(label="Local model")}
    )
    cli: dict[str, CLI] = Field(
        default_factory=lambda: {k: CLI() for k in ("codex", "claude", "antigravity")}
    )
    localOnly: bool = True
    autoCompact: bool = True
    instructions: str = Field(default="", max_length=4000)
    firstToken: int = Field(default=180, ge=10, le=900)
    stall: int = Field(default=60, ge=5, le=600)
    idleMinutes: int = Field(default=15, ge=1, le=120)

    @model_validator(mode="after")
    def validate_routes(self):
        if (
            set(self.cli) != {"codex", "claude", "antigravity"}
            or not self.models
            or set(self.cli) & set(self.models)
        ):
            raise ValueError("Invalid provider registry")
        if any(
            not k
            or len(k) > 64
            or k in ("__proto__", "constructor", "prototype", "toString")
            for k in self.models
        ):
            raise ValueError("Invalid model ID")
        if len({m.label.casefold() for m in self.models.values()}) != len(self.models):
            raise ValueError("Choose a distinct display name for each model")
        if self.default not in self.models and (
            self.localOnly
            or self.default not in self.cli
            or not self.cli[self.default].enabled
        ):
            raise ValueError("Select an enabled default model")
        if self.localOnly and any(c.enabled for c in self.cli.values()):
            raise ValueError("Disable CLI profiles for Local only")
        return self


class Event(Strict):
    id: str
    seq: int
    kind: Literal["phase", "text", "context", "done", "error", "stopped"]
    data: dict


def initdb(folder=DATA):
    folder.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(folder / "synapse.sqlite", timeout=5)
    db.executescript("""CREATE TABLE IF NOT EXISTS profiles(rev INTEGER PRIMARY KEY, payload TEXT);
    CREATE TABLE IF NOT EXISTS items(kind TEXT, id TEXT, payload TEXT NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE IF NOT EXISTS workspace(id INTEGER PRIMARY KEY, payload TEXT);
    INSERT OR IGNORE INTO workspace VALUES(1,'{}');""")
    db.executescript(usage.TABLES)
    if not db.execute("SELECT 1 FROM profiles").fetchone():
        db.execute(
            "INSERT INTO profiles(payload) VALUES(?)", (Settings().model_dump_json(),)
        )
        db.commit()
    return db


COLLECTIONS = ("threads", "projects", "tasks")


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
        payload = json.dumps(dict(order, _layout=2), ensure_ascii=False)
        db.execute(
            "UPDATE workspace SET payload=? WHERE id=1 AND payload<>?",
            (payload, payload),
        )


def current(db):
    n, s = db.execute(
        "SELECT rev,payload FROM profiles ORDER BY rev DESC LIMIT 1"
    ).fetchone()
    return n, Settings.model_validate_json(s)


def update(db, rev, obj):
    s = Settings.model_validate(obj)
    with db:
        db.execute("BEGIN IMMEDIATE")
        if rev != current(db)[0]:
            raise ValueError("Settings changed. Reload before saving.")
        db.execute("INSERT INTO profiles(payload) VALUES(?)", (s.model_dump_json(),))
    return {"rev": rev + 1, "settings": s.model_dump()}
