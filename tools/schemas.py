"""Refresh the versioned protocol and local settings examples."""

from pathlib import Path
import json
import sys

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "engine"))
from profiles import Event, Settings

example = Settings()
example.models["local"].path = r"C:\Models\model.gguf"
for name, body in (
    ("settings.schema", Settings.model_json_schema()),
    ("event.schema", Event.model_json_schema()),
    ("local.example", example.model_dump()),
):
    if name.endswith(".schema"):
        body = {"$schema": "https://json-schema.org/draft/2020-12/schema", **body}
    (root / "docs" / "profiles" / (name + ".json")).write_text(
        json.dumps(body, indent=2, ensure_ascii=False) + "\n",
        encoding="utf8",
        newline="\n",
    )
