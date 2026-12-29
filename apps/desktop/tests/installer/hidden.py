"""Run one command line on a desktop that is not visible.

Prints the process ID, and the exit code when the program ends. What it started may go on
there until standard input closes.

For an installer, the second argument lists a text for each expected page. Prints what each
page says, with a star before the option that is selected, and selects the default button of
an expected page. Any other page ends the installer. An empty list only prints. Clears every
box, so that the installer does not open the app."""

import ctypes
import json
import sys
import time
import uuid
from ctypes import wintypes as w

COUNTS = "x y width height columns rows fill flags".split()
WM_GETTEXT, WM_COMMAND, BM_GETCHECK, BM_SETCHECK = 0xD, 0x111, 0xF0, 0xF1
GWL_STYLE, BS_AUTOCHECKBOX = -16, 3
UNEXPECTED = 3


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


def turn(pages, expected):
    """Print a page that is new and complete. Select its button if it is the expected one."""
    for window in windows(user.EnumDesktopWindows, desktop):
        page = read(window)
        # A page that is still changing would leave the click to the page after it.
        time.sleep(1)
        if not page or [page] == pages[-1:] or page != read(window):
            continue
        # A message and an installation that failed only have the second button.
        for number in 1, 2:
            button = w.HWND(user.GetDlgItem(window, number))
            if user.IsWindowEnabled(button):
                texts = [text for _, text in page if text]
                print(json.dumps(texts), flush=True)
                if len(pages) < len(expected) and expected[len(pages)] in texts:
                    user.PostMessageW(window, WM_COMMAND, number, button)
                elif expected:
                    kernel.TerminateProcess(w.HANDLE(process.process), UNEXPECTED)
                pages.append(page)
                return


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
code, pages = w.DWORD(), []
expected = json.loads(sys.argv[2]) if sys.argv[2:] else None
while kernel.WaitForSingleObject(
    w.HANDLE(process.process), -1 if expected is None else 100
):
    turn(pages, expected)
kernel.GetExitCodeProcess(w.HANDLE(process.process), ctypes.byref(code))
print(code.value, flush=True)
sys.stdin.read()
