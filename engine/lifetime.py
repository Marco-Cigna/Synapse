"""Keep this 64-bit Windows worker and its subprocesses in one job on exit."""

import ctypes
import struct
from ctypes import wintypes as win


def guard_children():
    # This worker owns the sole, non-inheritable handle. A crash or forced exit
    # closes it too, including when a compiler or server is still running.
    if ctypes.sizeof(ctypes.c_void_p) != 8:
        raise RuntimeError("Synapse needs 64-bit Python.")
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = win.HANDLE
    kernel.CreateJobObjectW.argtypes = [win.LPVOID, win.LPCWSTR]
    kernel.SetInformationJobObject.argtypes = [
        win.HANDLE,
        ctypes.c_int,
        win.LPVOID,
        win.DWORD,
    ]
    kernel.AssignProcessToJobObject.argtypes = [win.HANDLE, win.HANDLE]
    kernel.GetCurrentProcess.restype = win.HANDLE
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    # JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
    info = ctypes.create_string_buffer(144)
    struct.pack_into("<I", info, 16, 0x2000)  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not kernel.SetInformationJobObject(
        job, 9, info, len(info)
    ) or not kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess()):
        raise ctypes.WinError(ctypes.get_last_error())
    return job
