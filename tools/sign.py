"""Sign an installer, so that installed copies accept it as an update.

    python tools/sign.py path\\to\\Synapse_1.2.3_x64-setup.exe
    python tools/sign.py --check 1.2.3

Writes the signature and latest.json, which the app reads, beside the installer. The update
key comes from TAURI_SIGNING_PRIVATE_KEY and TAURI_SIGNING_PRIVATE_KEY_PASSWORD. Only this
step needs it, so no program that takes part in the build ever sees it. With --check, it
only looks whether everything else is ready to release this version."""

import json
import sys
import tomllib
from base64 import b64decode
from datetime import datetime, timezone
from pathlib import Path

from package import APP, ROOT, tauri

DOWNLOADS = "https://github.com/Marco-Cigna/Synapse/releases/download"


def ready(version):
    """Return the public key of the app and this version's part of the changelog."""
    shell = APP / "src-tauri"
    program = tomllib.loads((shell / "Cargo.toml").read_text("utf8"))["package"]
    if program["version"] != version:
        raise SystemExit(f"Cargo.toml has version {program['version']}, not {version}.")
    changes = (ROOT / "CHANGELOG.md").read_text("utf8")
    notes = changes.partition(f"## {version}\n")[2].partition("\n## ")[0].strip()
    if not notes or "Not released yet" in notes:
        raise SystemExit(f"Give {version} its date in CHANGELOG.md first.")
    settings = json.loads((shell / "tauri.installer.conf.json").read_text("utf8"))
    public_key = settings["plugins"]["updater"]["pubkey"]
    if not public_key:
        raise SystemExit("Add the public key first. docs/RELEASING.md explains how.")
    return public_key, notes


def key_id(text):
    """Tells which key a public key or a signature belongs to."""
    return b64decode(b64decode(text).decode().split("\n")[1])[2:10]


def sign(installer, version, public_key, notes=""):
    tauri("signer", "sign", "--app-version", version, installer)
    signature = installer.with_name(installer.name + ".sig").read_text("utf8")
    if key_id(signature) != key_id(public_key):
        raise SystemExit(
            "Installed copies would refuse this. It is another update key."
        )
    latest = {
        "version": version,
        "notes": notes,
        "pub_date": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "platforms": {
            "windows-x86_64": {
                "url": f"{DOWNLOADS}/v{version}/{installer.name}",
                "signature": signature,
            }
        },
    }
    installer.with_name("latest.json").write_text(json.dumps(latest, indent=2), "utf8")


def main():
    if sys.argv[1] == "--check":
        ready(sys.argv[2])
    else:
        installer = Path(sys.argv[1]).resolve()
        version = installer.name.split("_")[1]
        sign(installer, version, *ready(version))


if __name__ == "__main__":
    main()
