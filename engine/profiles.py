"""Typed, versioned settings and model discovery. Never read provider secrets."""

import json
import os
from pathlib import Path
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator


def machine():
    """This PC's folders, from an optional synapse.json beside the app."""
    source = os.environ.get("SYNAPSE_CONFIG")
    return json.loads(Path(source).read_text("utf-8-sig")) if source else {}


MACHINE = machine()
HOME = Path(os.environ["LOCALAPPDATA"]) / "app.synapse.workspace"
ENGINE = Path(__file__).resolve().parent
# The folder with synapse.exe. The engine folder in it may be a link to another place.
PROGRAM = Path(os.path.abspath(__file__)).parent.parent


def same(one, other):
    try:
        return os.path.samefile(one, other)
    except OSError:
        return False


def follow(path):
    """Where a folder really is, or None if there is none. Windows can also hide one."""
    try:
        os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError:
        pass
    try:
        return Path(os.path.realpath(path))
    except OSError:
        return path


def storage(chosen):
    """The data folder. It cannot be in engine or synapse.old, which updates delete."""
    path = Path(os.path.abspath(chosen))
    # A link anywhere on the way can lead there, or away from there.
    for way in (*reversed(path.parents), path):
        real = follow(way)
        for folder in (way, real, *real.parents) if real else (way,):
            old = folder.name.lower() == "synapse.old" and same(folder.parent, PROGRAM)
            if old or real and same(folder, ENGINE):
                raise ValueError(
                    f"Your data cannot be in {path}, because updates delete {folder}."
                    ' Move it to another folder and change "data" in synapse.json.'
                )
        if not real:
            break
    return Path(chosen)


DATA = storage(MACHINE.get("data") or HOME / "data")


def llama(name):
    """The llama.cpp folder chosen for this PC, the installer's or the user's."""
    chosen = MACHINE.get("runtimes", {}).get(name)
    bundled = ENGINE / "runtime" / name
    if chosen or bundled.is_dir():
        return Path(chosen or bundled)
    return HOME / "runtime" / name


RUNTIMES = {name: llama(name) for name in ("vulkan", "cuda")}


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


def payload(settings, last="{}"):
    """What is stored. Settings that a newer Synapse added to the last revision stay in it.

    0.1 refuses a setting it does not know, so leave out Keep warm wherever it is off."""
    off = {name: {"keepWarm"} for name, cli in settings.cli.items() if not cli.keepWarm}
    data, last = settings.model_dump(exclude={"cli": off}), json.loads(last)
    parts = [(data, last, Settings)]
    for group, kind in (("models", Local), ("cli", CLI)):
        for name, row in data[group].items():
            parts.append((row, last.get(group, {}).get(name, {}), kind))
    for row, old, kind in parts:
        row.update({k: v for k, v in old.items() if k not in kind.model_fields})
    return json.dumps(data)


def stored(text):
    """Settings from the database. A newer Synapse may have added some that are not known."""
    return Settings.model_validate_json(text, extra="ignore")


def newest(db):
    return db.execute(
        "SELECT rev,payload FROM profiles ORDER BY rev DESC LIMIT 1"
    ).fetchone()


def current(db):
    rev, text = newest(db)
    return rev, stored(text)


def update(db, rev, obj):
    s = Settings.model_validate(obj)
    with db:
        db.execute("BEGIN IMMEDIATE")
        last, text = newest(db)
        if rev != last:
            raise ValueError("Settings changed. Reload before saving.")
        db.execute("INSERT INTO profiles(payload) VALUES(?)", (payload(s, text),))
    return {"rev": rev + 1, "settings": s.model_dump()}
