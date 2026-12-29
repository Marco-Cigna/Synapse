"""Rehearse a release: install it, update it, go back and uninstall it.

    python tools/rehearse.py

Builds two versions under another name with a temporary update key, so an installed Synapse
is not touched. Then runs apps/desktop/tests/installer against them, on a desktop that is
not visible."""

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

import package
from sign import sign

PORT = 47613  # The test serves the update here.
VERSIONS = "1.0.0", "1.0.1"


def main():
    target = package.WORK / "rehearsal"
    shutil.rmtree(target, ignore_errors=True)
    target.mkdir(parents=True)
    with tempfile.TemporaryDirectory() as folder:
        key = Path(folder) / "key"
        package.tauri("signer", "generate", "--ci", "-p", "", "-w", key)
        public_key = key.with_suffix(".pub").read_text("utf8")
        updater = {
            "pubkey": public_key,
            "endpoints": [f"http://127.0.0.1:{PORT}/latest.json"],
            "dangerousInsecureTransportProtocol": True,
        }
        installers = {}
        for version in VERSIONS:
            config = Path(folder) / "rehearsal.json"
            identity = {
                "productName": "Synapse Rehearsal",
                "identifier": "app.synapse.rehearsal",
                "version": version,
                "plugins": {"updater": updater},
                # Much quicker to make than the released one, only larger.
                "bundle": {"windows": {"nsis": {"compression": "zlib"}}},
            }
            config.write_text(json.dumps(identity), "utf8")
            built = package.build([config], fresh=not installers)
            target.joinpath(version).mkdir()
            installers[version] = Path(shutil.copy2(built, target / version))
        os.environ["TAURI_SIGNING_PRIVATE_KEY"] = key.read_text("utf8")
        os.environ["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"] = ""
        for version, installer in installers.items():
            sign(installer, version, public_key)
    package.run(
        *(shutil.which("node"), "--test", "--test-timeout=300000", "--test-force-exit"),
        "tests/installer/*.test.mjs",
        cwd=package.APP,
        env={
            **os.environ,
            "SYNAPSE_REHEARSAL": str(target),
            "SYNAPSE_PYTHON": sys.executable,
        },
    )


if __name__ == "__main__":
    main()
