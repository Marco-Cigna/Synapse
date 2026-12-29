"""Run one command line on a desktop that is not visible.

Prints the process ID, and the exit code when the program ends. What it started may go on
there until standard input closes."""

import ctypes
import sys
import uuid
from ctypes import wintypes as w

COUNTS = "x y width height columns rows fill flags".split()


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


user = ctypes.WinDLL("user32", use_last_error=True)
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
user.CreateDesktopW.restype = w.HANDLE
name = f"synapse-{uuid.uuid4()}"
if not user.CreateDesktopW(name, None, None, 0, 0x10000000, None):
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
code = w.DWORD()
kernel.WaitForSingleObject(w.HANDLE(process.process), -1)
kernel.GetExitCodeProcess(w.HANDLE(process.process), ctypes.byref(code))
print(code.value, flush=True)
sys.stdin.read()
