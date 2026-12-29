"""Run one command line on a desktop that is not visible.

Prints the process ID, and the exit code when the program ends. What it started may go on
there until standard input closes. With "click" as the second argument, it selects the default
button on every page of an installer and prints what the page said, with a star before the
option that was selected. It clears every box, so that the installer does not open the app."""

import ctypes
import json
import sys
import time
import uuid
from ctypes import wintypes as w

COUNTS = "x y width height columns rows fill flags".split()
WM_GETTEXT, WM_COMMAND, BM_GETCHECK, BM_SETCHECK = 0xD, 0x111, 0xF0, 0xF1
GWL_STYLE, BS_AUTOCHECKBOX = -16, 3


class Startup(ctypes.Structure):
    _fields_ = [
        *(("size", w.DWORD), ("unused", w.LPWSTR), ("desktop", w.LPWSTR)),
        *(("title", w.LPWSTR), *((name, w.DWORD) for name in COUNTS)),
        *(("show", w.WORD), ("extra", w.WORD), ("more", ctypes.c_void_p)),
        *((name, w.HANDLE) for name in ("input", "output", "error")),
    ]


class Process(ctypes.Structure):
    _fields_ = [
        *((name, w.HANDLE) for name in ("process", "thread")),
        *((name, w.DWORD) for name in ("id", "thread_id")),
    ]


def windows(enumerate_all, parent):
    found = []
    each = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)(
        lambda window, _: found.append(w.HWND(window)) or True
    )
    enumerate_all(w.HANDLE(parent), each, 0)
    return [window for window in found if user.IsWindowVisible(window)]


def label(control):
    text = ctypes.create_unicode_buffer(1000)
    user.SendMessageW(control, WM_GETTEXT, len(text), text)
    selected = user.SendMessageW(control, BM_GETCHECK, 0, 0) == 1
    return "*" * selected + text.value


def read(window):
    controls = windows(user.EnumChildWindows, window.value)
    for control in controls:
        if user.GetWindowLongW(control, GWL_STYLE) & 0xF == BS_AUTOCHECKBOX:
            user.SendMessageW(control, BM_SETCHECK, 0, 0)
    return [(control.value, label(control)) for control in controls]


def click(last):
    for window in windows(user.EnumDesktopWindows, desktop):
        button = w.HWND(user.GetDlgItem(window, 1))
        if not user.IsWindowEnabled(button):
            continue
        # A page that is still changing would leave the click to the page after it.
        page = read(window)
        time.sleep(1)
        if not page or page == last or page != read(window):
            continue
        print(json.dumps([text for _, text in page if text]), flush=True)
        user.PostMessageW(window, WM_COMMAND, 1, button)
        return page
    return last


user = ctypes.WinDLL("user32", use_last_error=True)
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
user.CreateDesktopW.restype = user.GetDlgItem.restype = w.HANDLE
name = f"synapse-{uuid.uuid4()}"
desktop = user.CreateDesktopW(name, None, None, 0, 0x10000000, None)
if not desktop or not user.SetThreadDesktop(w.HANDLE(desktop)):
    raise ctypes.WinError(ctypes.get_last_error())
startup = Startup(size=ctypes.sizeof(Startup), desktop=name)
process = Process()
line = ctypes.create_unicode_buffer(sys.argv[1])
if not kernel.CreateProcessW(
    *(None, line, None, None, False, 0, None, None),
    *(ctypes.byref(startup), ctypes.byref(process)),
):
    raise ctypes.WinError(ctypes.get_last_error())
print(process.id, flush=True)
code, page = w.DWORD(), None
while kernel.WaitForSingleObject(
    w.HANDLE(process.process), 100 if sys.argv[2:] == ["click"] else -1
):
    page = click(page)
kernel.GetExitCodeProcess(w.HANDLE(process.process), ctypes.byref(code))
print(code.value, flush=True)
sys.stdin.read()
