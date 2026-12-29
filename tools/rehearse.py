"""Rehearse a release: install it, update it, go back and uninstall it.

    python tools/rehearse.py

Builds two versions under a fresh run-specific name and identifier with a temporary update
key, so neither an installed Synapse nor an earlier rehearsal is touched. Then runs
apps/desktop/tests/installer against them, on a desktop that is not visible."""

import argparse
import contextlib
import ctypes
from ctypes import wintypes
import json
import os
import re
import secrets
import shutil
import sys
import tempfile
from pathlib import Path

import package
from sign import sign

PORT = 47613
VERSIONS = "1.0.0", "1.0.1"
PRODUCT_PREFIX = "Synapse Rehearsal "
IDENTIFIER_PREFIX = "app.synapse.rehearsal."
TOKEN_RE = re.compile(r"^[a-z0-9]{6,16}$")
FORBIDDEN_PRODUCTS = frozenset({"Synapse", "Synapse Rehearsal"})
FORBIDDEN_IDENTIFIERS = frozenset({"app.synapse.workspace", "app.synapse.rehearsal"})
SIGNING_SECRET_PREFIX = "TAURI_SIGNING_"
SIGNING_SECRET_KEYS = (
    "TAURI_SIGNING_PRIVATE_KEY",
    "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
)
TOKEN_QUERY = 0x0008
TOKEN_ELEVATION_CLASS = 20
ERROR_FILE_NOT_FOUND = 2
KNOWN_FOLDER_GUIDS = {
    "local": "{F1B32785-6FBA-4FCF-9D55-7B8E7F157091}",
    "roaming": "{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}",
    "desktop": "{B4BFCC3A-DB2C-424C-B029-7FE99A87C641}",
    "programs": "{A77F5D77-2E2B-44C3-A6A2-ABA601054A51}",
}


def make_token():
    return secrets.token_hex(4)


def validate_token(token):
    if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
        raise ValueError(
            "Rehearsal token must be 6 to 16 lowercase ASCII letters or digits without underscores."
        )
    return token


def rehearsal_identity(token):
    clean = validate_token(token)
    product = f"{PRODUCT_PREFIX}{clean}"
    identifier = f"{IDENTIFIER_PREFIX}{clean}"
    if (
        "_" in product
        or product in FORBIDDEN_PRODUCTS
        or identifier in FORBIDDEN_IDENTIFIERS
    ):
        raise ValueError("Derived rehearsal identity is not isolated.")
    return {"token": clean, "product": product, "identifier": identifier}


def allocate_output_dir(work_dir, token):
    clean = validate_token(token)
    target = Path(work_dir) / f"rehearsal-{clean}"
    if target.exists() or target.is_symlink():
        raise FileExistsError(f"Rehearsal output folder already exists: {target.name}")
    target.mkdir(parents=True, exist_ok=False)
    return target


def _guid_from_string(text):
    class GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    ole32 = ctypes.WinDLL("ole32", use_last_error=True)
    ole32.CLSIDFromString.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(GUID)]
    ole32.CLSIDFromString.restype = ctypes.c_long
    guid = GUID()
    hr = ole32.CLSIDFromString(text, ctypes.byref(guid))
    if hr != 0:
        raise OSError(f"CLSIDFromString failed (0x{hr & 0xFFFFFFFF:08X})")
    return guid


def query_token_elevation():
    if sys.platform != "win32":
        return {
            "ok": False,
            "elevated": None,
            "error": "Windows required for TokenElevation",
        }
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentProcess.argtypes = []
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    advapi32.OpenProcessToken.argtypes = [
        wintypes.HANDLE,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.HANDLE),
    ]
    advapi32.OpenProcessToken.restype = wintypes.BOOL
    advapi32.GetTokenInformation.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    ]
    advapi32.GetTokenInformation.restype = wintypes.BOOL

    token_handle = wintypes.HANDLE()
    if not advapi32.OpenProcessToken(
        kernel32.GetCurrentProcess(), TOKEN_QUERY, ctypes.byref(token_handle)
    ):
        err = ctypes.get_last_error()
        return {
            "ok": False,
            "elevated": None,
            "error": f"OpenProcessToken failed ({err})",
        }
    try:
        elevation = wintypes.DWORD(0)
        returned = wintypes.DWORD(0)
        if not advapi32.GetTokenInformation(
            token_handle,
            TOKEN_ELEVATION_CLASS,
            ctypes.byref(elevation),
            ctypes.sizeof(elevation),
            ctypes.byref(returned),
        ):
            err = ctypes.get_last_error()
            return {
                "ok": False,
                "elevated": None,
                "error": f"GetTokenInformation(TokenElevation) failed ({err})",
            }
        if returned.value != ctypes.sizeof(elevation):
            return {
                "ok": False,
                "elevated": None,
                "error": f"Unexpected TokenElevation length ({returned.value})",
            }
        return {"ok": True, "elevated": bool(elevation.value)}
    finally:
        kernel32.CloseHandle(token_handle)


def assert_not_elevated(query=None):
    probe = query or query_token_elevation
    try:
        info = probe()
    except Exception as exc:
        raise RuntimeError(
            f"Refusing rehearsal: TokenElevation query failed ({exc})"
        ) from exc
    if not isinstance(info, dict) or info.get("ok") is not True:
        reason = info.get("error") if isinstance(info, dict) else "malformed response"
        raise RuntimeError(
            f"Refusing rehearsal: indeterminate TokenElevation ({reason})"
        )
    elevated = info.get("elevated")
    if elevated is not False:
        if elevated is True:
            raise RuntimeError(
                "Refusing rehearsal under an elevated Windows token; RunAsUser can drop private paths."
            )
        raise RuntimeError("Refusing rehearsal: TokenElevation state is unknown.")


def windows_known_folders():
    if sys.platform != "win32":
        raise RuntimeError("Windows Known Folder lookup requires Windows.")
    shell32 = ctypes.WinDLL("shell32", use_last_error=True)
    ole32 = ctypes.WinDLL("ole32", use_last_error=True)
    shell32.SHGetKnownFolderPath.argtypes = [
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.HANDLE,
        ctypes.POINTER(ctypes.c_void_p),
    ]
    shell32.SHGetKnownFolderPath.restype = ctypes.c_long
    ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    ole32.CoTaskMemFree.restype = None

    resolved = {}
    for name, guid_text in KNOWN_FOLDER_GUIDS.items():
        guid = _guid_from_string(guid_text)
        ptr = ctypes.c_void_p()
        hr = shell32.SHGetKnownFolderPath(
            ctypes.byref(guid), 0, None, ctypes.byref(ptr)
        )
        if hr != 0 or not ptr.value:
            raise OSError(
                f"SHGetKnownFolderPath({name}) failed (0x{hr & 0xFFFFFFFF:08X})"
            )
        try:
            raw = ctypes.wstring_at(ptr.value)
        finally:
            ole32.CoTaskMemFree(ptr)
        if not raw:
            raise OSError(f"SHGetKnownFolderPath({name}) returned an empty path.")
        resolved[name] = Path(raw)
    return resolved


def registry_key_exists(subkey):
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, subkey, 0, winreg.KEY_READ):
            return True
    except FileNotFoundError as exc:
        if getattr(exc, "winerror", ERROR_FILE_NOT_FOUND) == ERROR_FILE_NOT_FOUND:
            return False
        raise


def registry_value_exists(subkey, value_name):
    import winreg

    try:
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, subkey, 0, winreg.KEY_READ
        ) as key:
            winreg.QueryValueEx(key, value_name)
            return True
    except FileNotFoundError as exc:
        if getattr(exc, "winerror", ERROR_FILE_NOT_FOUND) == ERROR_FILE_NOT_FOUND:
            return False
        raise


def target_paths(identity, folders):
    product = identity["product"]
    identifier = identity["identifier"]
    return {
        "local_identifier": Path(folders["local"]) / identifier,
        "roaming_identifier": Path(folders["roaming"]) / identifier,
        "default_install": Path(folders["local"]) / product,
        "desktop_shortcut": Path(folders["desktop"]) / f"{product}.lnk",
        "programs_shortcut": Path(folders["programs"]) / f"{product}.lnk",
        "programs_folder": Path(folders["programs"]) / product,
    }


def registry_targets(identity):
    product = identity["product"]
    return (
        (
            "uninstall_key",
            f"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{product}",
            None,
        ),
        ("publisher_key", f"Software\\Synapse contributors\\{product}", None),
        ("run_value", r"Software\Microsoft\Windows\CurrentVersion\Run", product),
    )


def preflight_targets(
    identity,
    output_dir,
    *,
    known_folders=None,
    path_exists=None,
    key_exists=None,
    value_exists=None,
):
    exists = path_exists or (lambda p: Path(p).exists() or Path(p).is_symlink())
    check_key = key_exists or registry_key_exists
    check_value = value_exists or registry_value_exists
    folders = known_folders if known_folders is not None else windows_known_folders()

    collisions = []
    if exists(Path(output_dir)):
        collisions.append("output_dir")
    for label, path in target_paths(identity, folders).items():
        if exists(path):
            collisions.append(label)
    for label, subkey, value_name in registry_targets(identity):
        found = (
            check_key(subkey) if value_name is None else check_value(subkey, value_name)
        )
        if found:
            collisions.append(label)
    if collisions:
        raise RuntimeError(
            f"Refusing rehearsal with existing target(s): {', '.join(collisions)}"
        )
    return []


def build_identity_config(identity, version, public_key, port=PORT):
    return {
        "productName": identity["product"],
        "identifier": identity["identifier"],
        "version": version,
        "plugins": {
            "updater": {
                "pubkey": public_key,
                "endpoints": [f"http://127.0.0.1:{port}/latest.json"],
                "dangerousInsecureTransportProtocol": True,
            }
        },
        # Much quicker to make than the released one, only larger.
        "bundle": {"windows": {"nsis": {"compression": "zlib"}}},
    }


def build_test_env(base_env, target, token, python_exe):
    clean = validate_token(token)
    env = {
        key: value
        for key, value in base_env.items()
        if not key.upper().startswith(SIGNING_SECRET_PREFIX)
    }
    env["SYNAPSE_REHEARSAL"] = str(target)
    env["SYNAPSE_REHEARSAL_TOKEN"] = clean
    env["SYNAPSE_PYTHON"] = str(python_exe)
    return env


@contextlib.contextmanager
def signing_environment(private_key, password="", environ=None):
    target_env = os.environ if environ is None else environ
    saved = {k: target_env.get(k) for k in SIGNING_SECRET_KEYS}
    target_env["TAURI_SIGNING_PRIVATE_KEY"] = private_key
    target_env["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"] = password
    try:
        yield
    finally:
        for key, old in saved.items():
            if old is None:
                target_env.pop(key, None)
            else:
                target_env[key] = old


def main(argv=None):
    parser = argparse.ArgumentParser(description="Rehearse a Synapse release safely.")
    parser.add_argument(
        "--token",
        help="Optional 6-16 char lowercase alphanumeric run token (no underscores).",
    )
    args = parser.parse_args(argv)
    token = validate_token(args.token) if args.token is not None else make_token()
    assert_not_elevated()
    identity = rehearsal_identity(token)
    planned_target = package.WORK / f"rehearsal-{identity['token']}"
    preflight_targets(identity, planned_target)
    target = allocate_output_dir(package.WORK, identity["token"])

    with tempfile.TemporaryDirectory() as folder:
        key = Path(folder) / "key"
        package.tauri("signer", "generate", "--ci", "-p", "", "-w", key)
        public_key = key.with_suffix(".pub").read_text("utf8")
        installers = {}
        for version in VERSIONS:
            config = Path(folder) / f"rehearsal-{version}.json"
            config.write_text(
                json.dumps(build_identity_config(identity, version, public_key)),
                "utf8",
            )
            built = package.build([config], fresh=not installers)
            version_dir = target / version
            version_dir.mkdir(exist_ok=False)
            installers[version] = Path(shutil.copy2(built, version_dir))
        with signing_environment(key.read_text("utf8")):
            for version, installer in installers.items():
                sign(installer, version, public_key)

    package.run(
        *(shutil.which("node"), "--test", "--test-timeout=300000", "--test-force-exit"),
        "tests/installer/*.test.mjs",
        cwd=package.APP,
        env=build_test_env(os.environ, target, identity["token"], sys.executable),
    )


if __name__ == "__main__":
    main()
