"""Build the Windows installer.

    python tools/package.py [more Tauri configuration files]

Puts the engine, Python with its packages, llama.cpp and their licences into one folder and
adds the desktop program. Every download is checked against downloads.json, and no program
may need a library that a clean Windows PC lacks.

SYNAPSE_SIGN_COMMAND signs one file with a certificate, for example
"signtool sign /a /fd SHA256 %1". It is split at the spaces. docs/RELEASING.md explains the
choices."""

import hashlib
import json
import os
import shutil
import struct
import subprocess
import sys
import tarfile
import urllib.request
import zipfile
from pathlib import Path

import notices

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / "apps/desktop"
BUILD = APP / "src-tauri/target"
WORK = BUILD / "package"
STAGE = WORK / "engine"
# Not used by the engine, or only by tools that are left out with it.
PYTHON_EXTRAS = """include libs Scripts tcl pythonw.exe Lib/ensurepip Lib/idlelib Lib/tkinter
    Lib/turtledemo Lib/turtle.py Lib/venv Lib/site-packages DLLs/_tkinter.pyd
    DLLs/tcl86t.dll DLLs/tk86t.dll DLLs/zlib1.dll""".split()
LLAMA_PARTS = """llama-server.exe llama-server-impl.dll llama-common.dll llama.dll mtmd.dll
    ggml.dll ggml-base.dll ggml-cpu-*.dll ggml-vulkan.dll libomp.dll""".split()
# Part of every supported Windows. The graphics driver brings vulkan-1.dll, and llama.cpp
# runs on the CPU without it.
SYSTEM = """advapi32 bcrypt bcryptprimitives cabinet cfgmgr32 combase comctl32 comdlg32 crypt32
    dbghelp dwmapi gdi32 imm32 iphlpapi kernel32 msi msimg32 mswsock ncrypt normaliz
    ntdll ole32 oleaut32 pdh powrprof propsys psapi rpcrt4 secur32 setupapi shell32
    shlwapi ucrtbase user32 userenv uxtheme version vulkan-1 winhttp winmm ws2_32
    wtsapi32""".split()


def run(*command, **options):
    sys.stdout.flush()
    subprocess.run([str(x) for x in command], check=True, **options)


def tauri(*command, **options):
    program = APP / "node_modules/@tauri-apps/cli/tauri.js"
    run(shutil.which("node"), program, *command, cwd=APP, **options)


def fetch(name):
    source = json.loads((ROOT / "tools/downloads.json").read_text("utf8"))[name]
    file = WORK / "cache" / source["sha256"][:16]
    if not file.exists():
        file.parent.mkdir(parents=True, exist_ok=True)
        part = file.with_suffix(".part")
        with urllib.request.urlopen(source["url"]) as reply, part.open("wb") as out:
            shutil.copyfileobj(reply, out)
        part.replace(file)
    with file.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != source["sha256"]:
            file.unlink()
            raise SystemExit(f"The {name} download does not match its checksum.")
    return file


def add_python():
    clean = WORK / "python"
    shutil.rmtree(clean, ignore_errors=True)
    with tarfile.open(fetch("python")) as archive:
        archive.extractall(clean, filter="data")
    source, target = clean / "python", STAGE / "python"
    shutil.copytree(source, target, ignore=shutil.ignore_patterns("__pycache__"))
    for name in PYTHON_EXTRAS:
        path = target / name
        shutil.rmtree(path) if path.is_dir() else path.unlink()
    for path in target.glob("DLLs/*test*"):
        path.unlink()
    packages = target / "Lib/site-packages"
    run(
        *(source / "python.exe", "-I", "-m", "pip", "install", "--quiet"),
        *("--disable-pip-version-check", "--no-compile", "--no-cache-dir"),
        *("--require-hashes", "--only-binary", ":all:", "--target", packages),
        *("-r", ROOT / "engine/requirements.txt"),
    )
    shutil.rmtree(packages / "bin", ignore_errors=True)


def add_llama():
    target = STAGE / "runtime/vulkan"
    target.mkdir(parents=True)
    with zipfile.ZipFile(fetch("llama")) as archive:
        names = [Path(name) for name in archive.namelist()]
        for pattern in LLAMA_PARTS:
            found = [name for name in names if name.match(pattern)]
            if not found:
                raise SystemExit(f"{pattern} is not in the llama.cpp download.")
            for name in found:
                archive.extract(name.as_posix(), target)
    # llama.cpp is built with Visual C++ and its download leaves out these three.
    tools = Path(os.environ["ProgramFiles(x86)"]) / "Microsoft Visual Studio/Installer"
    where = subprocess.run(
        [
            *(tools / "vswhere.exe", "-latest", "-products", "*", "-find"),
            r"VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT\msvcp140.dll",
        ],
        capture_output=True,
        text=True,
    ).stdout.split("\n")
    if not where[0].strip():
        raise SystemExit("Install the Visual Studio C++ build tools first.")
    for name in ("msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"):
        shutil.copy2(Path(where[-2].strip()).with_name(name), target)


def imports(path):
    """The libraries that Windows loads together with a program or library."""
    data = path.read_bytes()
    header = struct.unpack_from("<I", data, 0x3C)[0]
    count, size = (struct.unpack_from("<H", data, header + n)[0] for n in (6, 20))
    fields = header + 24
    wide = struct.unpack_from("<H", data, fields)[0] == 0x20B
    table = struct.unpack_from("<I", data, fields + (120 if wide else 104))[0]
    sections = [
        struct.unpack_from("<III", data, fields + size + 40 * i + 12)
        for i in range(count)
    ]

    def place(address):
        for start, length, offset in sections:
            if start <= address < start + length:
                return address - start + offset

    at = place(table) if table else None
    while at and (name := struct.unpack_from("<I", data, at + 12)[0]):
        begin = place(name)
        yield data[begin : data.index(b"\0", begin)].decode().lower()
        at += 20


def check_libraries(programs, near=()):
    """A program finds a library in Windows, beside itself or beside python.exe."""
    for path in programs:
        for name in imports(path):
            known = name.startswith("api-ms-win-") or name.rpartition(".")[0] in SYSTEM
            if not known and not any((p / name).exists() for p in near):
                raise SystemExit(f"{path.name} needs {name}.")


def check_private(files, folders):
    """Nothing in the installer may show where it was built."""
    names = [x.encode() for path in folders for x in (str(path), path.as_posix())]
    for file in files:
        data = file.read_bytes()
        if any(name in data for name in names):
            raise SystemExit(f"{file} contains a folder name of this PC.")


def assemble():
    shutil.rmtree(STAGE, ignore_errors=True)
    STAGE.mkdir(parents=True)
    for path in (ROOT / "engine").glob("*.py"):
        if not path.name.startswith("test_"):
            shutil.copy2(path, STAGE)
    add_python()
    add_llama()
    # Without these, Python would write its own copies into the program folder. -B keeps
    # it from doing so here, because its copies contain the builder's own folder names.
    run(
        *(STAGE / "python/python.exe", "-I", "-B", "-m", "compileall", "-q", "-j", "0"),
        *("-s", STAGE, "--invalidation-mode", "unchecked-hash", STAGE),
        stdout=subprocess.DEVNULL,
    )
    files = [p for p in STAGE.rglob("*") if p.is_file()]
    for path in files:
        if path.suffix.lower() in (".exe", ".dll", ".pyd"):
            check_libraries([path], (path.parent, STAGE / "python"))
    check_private(files, [ROOT])
    licence = (STAGE / "python/LICENSE.txt").read_text("utf8")
    python = "Python", "PSF-2.0", "https://www.python.org", [licence]
    notices.write(STAGE / "NOTICES.txt", STAGE / "python/Lib/site-packages", [python])
    size = sum(p.stat().st_size for p in files) / 1e6
    print(f"{len(files)} files, {size:.0f} MB")


def build(extra, fresh=True):
    """Return the installer. Without `fresh`, it carries the engine folder made before."""
    env = {
        **os.environ,
        # Leaves the builder's own folder names out of the program.
        "CARGO_ENCODED_RUSTFLAGS": "\x1f".join(
            f"--remap-path-prefix={path}={name}"
            for path, name in ((Path.home(), "~"), (ROOT, "synapse"))
        ),
    }
    if fresh:
        run(shutil.which("node"), "node_modules/vite/bin/vite.js", "build", cwd=APP)
        assemble()
    signing = env.get("SYNAPSE_SIGN_COMMAND")
    if signing:
        # Tauri signs the programs and DLLs, but not this kind of library.
        for path in STAGE.rglob("*.pyd"):
            run(*(part.replace("%1", str(path)) for part in signing.split()))
    settings = WORK / "build.json"
    windows = {"signCommand": signing} if signing else {}
    settings.write_text(json.dumps({"bundle": {"windows": windows}}), "utf8")
    configs = [APP / "src-tauri/tauri.installer.conf.json", *extra, settings]
    output = BUILD / "release/bundle/nsis"
    shutil.rmtree(output, ignore_errors=True)
    options = (x for config in configs for x in ("--config", Path(config).resolve()))
    tauri("build", *options, "--", "--locked", env=env)
    check_libraries([BUILD / "release/synapse.exe"])
    check_private([BUILD / "release/synapse.exe"], [ROOT, Path.home()])
    (installer,) = output.glob("*-setup.exe")
    print(f"{installer}, {installer.stat().st_size / 1e6:.0f} MB")
    print("Signed for Windows" if signing else "Not signed for Windows")
    return installer


if __name__ == "__main__":
    build(sys.argv[1:])
