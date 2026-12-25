"""Manage Windows process trees and sleep requests."""

from contextlib import contextmanager
import ctypes
import struct
import subprocess
from ctypes import wintypes as win

CREATE_SUSPENDED = 0x00000004
kernel = ctypes.WinDLL("kernel32", use_last_error=True)
ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001
RUN_STATE = ES_CONTINUOUS | ES_SYSTEM_REQUIRED
kernel.SetThreadExecutionState.argtypes = [win.DWORD]
kernel.SetThreadExecutionState.restype = win.DWORD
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
kernel.CloseHandle.argtypes = [win.HANDLE]
resume = ctypes.WinDLL("ntdll").NtResumeProcess
resume.argtypes = [win.HANDLE]
resume.restype = win.LONG


@contextmanager
def awake():
    previous = kernel.SetThreadExecutionState(RUN_STATE)
    try:
        yield previous
    finally:
        if previous:
            kernel.SetThreadExecutionState(ES_CONTINUOUS | previous)


def guard(process):
    if ctypes.sizeof(ctypes.c_void_p) != 8:
        raise RuntimeError("Synapse needs 64-bit Python.")
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    # JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
    info = ctypes.create_string_buffer(144)
    struct.pack_into("<I", info, 16, 0x2000)  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not kernel.SetInformationJobObject(
        job, 9, info, len(info)
    ) or not kernel.AssignProcessToJobObject(job, process):
        error = ctypes.WinError(ctypes.get_last_error())
        kernel.CloseHandle(job)
        raise error
    return job


def guard_children():
    # The worker keeps the sole, non-inheritable handle until it exits.
    return guard(kernel.GetCurrentProcess())


@contextmanager
def guarded_process(args, **options):
    # A wrapper can start children and exit before we assign it to the job.
    flags = subprocess.CREATE_NO_WINDOW | CREATE_SUSPENDED
    with subprocess.Popen(args, creationflags=flags, **options) as process:
        try:
            job = guard(process._handle)
        except BaseException:
            process.kill()
            raise
        try:
            if resume(process._handle) < 0:
                raise OSError("Could not start the command.")
            yield process
        finally:
            kernel.CloseHandle(job)
