"""Write the licences of everything the Windows installer contains.

    python tools/notices.py [file]

Reads the Python packages of the environment that runs it, the packages in the last
interface build and the Rust crates in Cargo.lock. Parts that ship without their licence
have it in tools/licences. Stops if any licence text is missing."""

import hashlib
import io
import json
import re
import subprocess
import sys
import tarfile
import urllib.request
from functools import lru_cache
from collections import defaultdict
from importlib.metadata import distributions
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "apps/desktop"
LICENCE = re.compile(r"(licen[cs]e|copying|notice|copyright|unlicense)", re.I)
# Crates published without a licence file, and where the same text is.
SAME = {
    "alloc-stdlib": "alloc-no-stdlib",
    "selectors": "cssparser",
    "webview2-com": "webview2-rs.txt",
    "webview2-com-sys": "webview2-rs.txt",
}
HEAD = """SYNAPSE

{licence}

THIRD-PARTY NOTICES

The Windows installer also contains the software listed here. The licence texts follow the
list. Where a licence asks for the source code to be available, such as MPL-2.0, the
address beside the name leads to it, unmodified.
"""


def texts(folder, files):
    found = sorted(f for f in files if LICENCE.match(f.name) and f.is_file())
    return [f.read_text("utf8", errors="replace") for f in found]


def parts():
    for file in sorted((ROOT / "tools/licences").glob("*.txt")):
        head, _, text = file.read_text("utf8").partition("\n\n")
        fields = dict(line.split(": ", 1) for line in head.split("\n"))
        yield fields["Name"], fields["Licence"], fields["Source"], [text]


@lru_cache(maxsize=None)
def crate_texts(name, version, digest):
    key = f"{name}-{version}"
    if key == "wit-bindgen-rt-0.39.0":
        return [
            (ROOT / "tools/licences/wit-bindgen-rt.txt")
            .read_text("utf8")
            .split("\n\n", 1)[1]
        ]
    if not re.fullmatch(r"[\w.+-]+", key) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise SystemExit(f"Invalid crate metadata for {key}")
    cache = APP / "src-tauri/target/package/cache" / digest
    if cache.exists():
        data = cache.read_bytes()
    else:
        url = f"https://static.crates.io/crates/{name}/{key}.crate"
        with urllib.request.urlopen(url, timeout=30) as response:
            data = response.read()
    if hashlib.sha256(data).hexdigest() != digest:
        raise SystemExit(f"Checksum mismatch for {key}")
    if not cache.exists():
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_bytes(data)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        return [
            archive.extractfile(member).read().decode("utf8", errors="replace")
            for member in archive
            if member.isfile()
            and (
                LICENCE.match(Path(member.name).name)
                or (name == "r-efi" and member.name == f"{key}/AUTHORS")
            )
        ]


def python(folder):
    """Python itself and its packages, with the Rust crates that some are built from."""
    wanted = re.findall(
        r"^([\w.-]+)==", (ROOT / "engine/requirements.txt").read_text("utf8"), re.M
    )
    plain = lambda name: re.sub(r"[-_.]+", "-", name).lower()
    found = {plain(d.name): d for d in distributions(path=[str(folder)])}
    for name in map(plain, wanted):
        if name not in found:
            raise SystemExit(f"The Python package {name} is not installed.")
        package = found[name]
        meta = package.metadata
        licence = meta.get("License-Expression") or meta.get("License") or ""
        files = [Path(package.locate_file(f)) for f in package.files or []]
        home = f"https://pypi.org/project/{meta['Name']}/{package.version}/"
        yield (
            f"{meta['Name']} {package.version}",
            licence.split("\n")[0],
            home,
            texts(folder, files),
        )
        for file in files:
            if file.name.endswith(".cyclonedx.json"):
                for part in json.loads(file.read_text("utf8")).get("components", []):
                    names = [x.get("expression") for x in part.get("licenses", [])]
                    if part["bom-ref"].startswith("path+"):
                        if plain(part["name"]) != name and not (
                            name == "cryptography"
                            and part["name"].startswith("cryptography-")
                        ):
                            raise SystemExit(f"Check the licence for {part['name']}")
                        source, found_texts = home, texts(folder, files)
                    else:
                        source = (
                            f"https://crates.io/crates/{part['name']}/{part['version']}"
                        )
                        hashes = {
                            h["alg"]: h["content"] for h in part.get("hashes", [])
                        }
                        found_texts = crate_texts(
                            part["name"], part["version"], hashes.get("SHA-256", "")
                        )
                    yield (
                        f"{part['name']} {part['version']}, in {meta['Name']}",
                        " AND ".join(filter(None, names)),
                        source,
                        found_texts,
                    )


def interface():
    built = APP / "dist/client/packages.json"
    if not built.exists():
        raise SystemExit("Build the interface first: npm run build")
    for name in json.loads(built.read_text("utf8")):
        folder = APP / "node_modules" / name
        meta = json.loads((folder / "package.json").read_text("utf8"))
        home = f"https://www.npmjs.com/package/{name}/v/{meta['version']}"
        yield (
            f"{name} {meta['version']}",
            meta["license"],
            home,
            texts(folder, folder.iterdir()),
        )


def crates():
    """Everything linked into the desktop program. Build-time crates are not in it."""
    raw = subprocess.run(
        [
            *("cargo", "metadata", "--locked", "--format-version", "1"),
            *("--filter-platform", "x86_64-pc-windows-msvc"),
        ],
        cwd=APP / "src-tauri",
        check=True,
        capture_output=True,
    ).stdout
    data = json.loads(raw)
    packages = {p["id"]: p for p in data["packages"]}
    needs = {n["id"]: n["deps"] for n in data["resolve"]["nodes"]}
    root = data["resolve"]["root"]
    todo, linked = [root], set()
    while todo:
        key = todo.pop()
        kinds = {kind for t in packages[key]["targets"] for kind in t["kind"]}
        if key in linked or "proc-macro" in kinds:
            continue
        linked.add(key)
        for need in needs[key]:
            if any(kind["kind"] is None for kind in need["dep_kinds"]):
                todo.append(need["pkg"])
    linked.remove(root)
    order = sorted(linked, key=lambda k: (packages[k]["name"], packages[k]["version"]))
    own, named = {}, {}
    for key in order:
        folder = Path(packages[key]["manifest_path"]).parent
        own[key] = named[packages[key]["name"]] = texts(folder, folder.rglob("*"))
    for key in order:
        name, version = packages[key]["name"], packages[key]["version"]
        text, same = own[key], SAME.get(name)
        if not text and same in named:
            text = named[same]
        elif not text and same:
            text = [(ROOT / "tools/licences" / same).read_text("utf8")]
        home = f"https://crates.io/crates/{name}/{version}"
        yield f"{name} {version}", packages[key]["license"], home, text


def write(target, packages=None, extra=()):
    folder = packages or Path(sys.prefix) / "Lib/site-packages"
    groups = {
        "Desktop program and interface": [*interface(), *crates()],
        "Engine": [*extra, *python(folder)],
        "Included parts": list(parts()),
    }
    licence = (ROOT / "LICENSE").read_text("utf8").strip()
    lines, users = [HEAD.format(licence=licence)], defaultdict(list)
    for title, items in groups.items():
        lines += ["", title.upper(), ""]
        for name, licence, home, found in items:
            if not found or not any(t.strip() for t in found) or not licence:
                raise SystemExit(
                    f"No licence text for {name}. Add it to tools/licences."
                )
            lines.append(f"{name}\n    {licence}\n    {home}")
            for text in found:
                # The same text differs in little but its line breaks.
                users[" ".join(text.split())].append((name, text.strip("\n")))
    lines += ["", "LICENCE TEXTS"]
    for same in users.values():
        names = ", ".join(dict.fromkeys(name for name, _ in same))
        lines += ["", "=" * 88, names, "=" * 88, "", same[0][1].replace("\r\n", "\n")]
    target.write_text("\n".join(lines) + "\n", "utf8", newline="\n")
    print(f"{sum(map(len, groups.values()))} parts, {len(users)} licence texts")


if __name__ == "__main__":
    write(Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / "NOTICES.txt"))
