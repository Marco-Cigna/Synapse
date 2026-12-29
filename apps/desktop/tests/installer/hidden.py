"""Run one command line inside a kill-on-close Windows job on a hidden desktop,
or inspect/stop a process strictly through a verified held OS handle.

With --pages, the command line is an installer with visible pages. The JSON list has one
text for each expected page. Reports what each page says, with a star before the option
that is selected, and selects the default button of an expected page. Any other page ends
the installer. An empty list only reports. Clears every box, so that the installer does not
open the app."""

import ctypes
from ctypes import wintypes as w
import json
import os
import sys
import threading
import time
import uuid

CREATE_SUSPENDED = 0x00000004
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_EXTENDED_LIMIT_INFO = 9
JOB_OBJECT_BASIC_ACCOUNTING_INFO = 1
JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3
SYNCHRONIZE = 0x00100000
PROCESS_TERMINATE = 0x00000001
PROCESS_QUERY_LIMITED_INFORMATION = 0x00001000
WAIT_OBJECT_0 = 0x00000000
WAIT_TIMEOUT = 0x00000102
INFINITE = 0xFFFFFFFF
ERROR_FILE_NOT_FOUND = 2
ERROR_INVALID_PARAMETER = 87
DESKTOP_ALL_ACCESS = 0x10000000
TOKEN_QUERY = 0x0008
TOKEN_ELEVATION_CLASS = 20
WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000
WM_GETTEXT = 0x000D
WM_CLOSE = 0x0010
WM_COMMAND = 0x0111
BM_GETCHECK = 0x00F0
BM_SETCHECK = 0x00F1
BST_CHECKED = 1
GWL_STYLE, GWL_EXSTYLE = -16, -20
WS_EX_TOOLWINDOW = 0x80
BS_TYPE_MASK = 0xF
BS_AUTOCHECKBOX = 3
IDOK, IDCANCEL = 1, 2
UNEXPECTED_PAGE = 3

COUNTS = "x y width height columns rows fill flags".split()


def filetime_to_unix_ms(value):
    try:
        ticks = int(value)
    except (TypeError, ValueError):
        return None
    if ticks < WINDOWS_TO_UNIX_EPOCH_TICKS:
        return None
    return (ticks - WINDOWS_TO_UNIX_EPOCH_TICKS) // 10_000


def unix_ms_to_filetime(unix_ms):
    return WINDOWS_TO_UNIX_EPOCH_TICKS + int(unix_ms) * 10_000


def _write_utf8_json(payload, stream=None):
    target = sys.stdout.buffer if stream is None else stream
    data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    target.write(data)
    target.flush()


def _read_utf8_lines(stream=None):
    source = sys.stdin.buffer if stream is None else stream
    for raw in source:
        yield raw


def _read_utf8_all(stream=None):
    source = sys.stdin.buffer if stream is None else stream
    return source.read().decode("utf-8")


def normalize_win_path(value):
    text = os.path.normpath(str(value or "")).replace("/", "\\").lower()
    if text.startswith("\\\\?\\"):
        text = text[4:]
    return text


def normalize_dir_prefix(value):
    base = normalize_win_path(value).rstrip("\\")
    if not base:
        raise ValueError("Directory prefix is empty.")
    return base + "\\"


def is_exact_executable_in_dir(image_path, directory):
    if not image_path or not directory:
        return False
    return normalize_win_path(image_path).startswith(normalize_dir_prefix(directory))


class Startup(ctypes.Structure):
    _fields_ = [
        *(("size", w.DWORD), ("unused", w.LPWSTR), ("desktop", w.LPWSTR)),
        *(("title", w.LPWSTR), *((name, w.DWORD) for name in COUNTS)),
        *(("show", w.WORD), ("extra", w.WORD), ("more", ctypes.c_void_p)),
        *((name, w.HANDLE) for name in ("input", "output", "error")),
    ]


class ProcessInfo(ctypes.Structure):
    _fields_ = [
        *((name, w.HANDLE) for name in ("process", "thread")),
        *((name, w.DWORD) for name in ("id", "thread_id")),
    ]


class BasicLimitInfo(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", w.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", w.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", w.DWORD),
        ("SchedulingClass", w.DWORD),
    ]


class IoCounters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in ("r", "w", "o", "rt", "wt", "ot")]


class ExtendedLimitInfo(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicLimitInfo),
        ("IoInfo", IoCounters),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class BasicAccountingInfo(ctypes.Structure):
    _fields_ = [
        ("TotalUserTime", ctypes.c_int64),
        ("TotalKernelTime", ctypes.c_int64),
        ("ThisPeriodTotalUserTime", ctypes.c_int64),
        ("ThisPeriodTotalKernelTime", ctypes.c_int64),
        ("TotalPageFaultCount", w.DWORD),
        ("TotalProcesses", w.DWORD),
        ("ActiveProcesses", w.DWORD),
        ("TotalTerminatedProcesses", w.DWORD),
    ]


class FileTime(ctypes.Structure):
    _fields_ = [("low", w.DWORD), ("high", w.DWORD)]


def _filetime_to_int(ft):
    return (int(ft.high) << 32) | int(ft.low)


class Win32Backend:
    def __init__(self):
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.advapi = ctypes.WinDLL("advapi32", use_last_error=True)
        self.kernel.GetCurrentProcess.argtypes = []
        self.kernel.GetCurrentProcess.restype = w.HANDLE
        self.advapi.OpenProcessToken.argtypes = [
            w.HANDLE,
            w.DWORD,
            ctypes.POINTER(w.HANDLE),
        ]
        self.advapi.OpenProcessToken.restype = w.BOOL
        self.advapi.GetTokenInformation.argtypes = [
            w.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            w.DWORD,
            ctypes.POINTER(w.DWORD),
        ]
        self.advapi.GetTokenInformation.restype = w.BOOL
        self.user.CreateDesktopW.argtypes = [
            w.LPCWSTR,
            w.LPCWSTR,
            ctypes.c_void_p,
            w.DWORD,
            w.DWORD,
            ctypes.c_void_p,
        ]
        self.user.CreateDesktopW.restype = w.HANDLE
        self.user.CloseDesktop.argtypes = [w.HANDLE]
        self.user.CloseDesktop.restype = w.BOOL
        self.each_window = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        for enumerate_windows in (
            self.user.EnumDesktopWindows,
            self.user.EnumChildWindows,
        ):
            enumerate_windows.argtypes = [w.HANDLE, self.each_window, w.LPARAM]
            enumerate_windows.restype = w.BOOL
        self.user.SetThreadDesktop.argtypes = [w.HANDLE]
        self.user.SetThreadDesktop.restype = w.BOOL
        for ask in self.user.IsWindowVisible, self.user.IsWindowEnabled:
            ask.argtypes = [w.HWND]
            ask.restype = w.BOOL
        self.user.GetWindowThreadProcessId.argtypes = [
            w.HWND,
            ctypes.POINTER(w.DWORD),
        ]
        self.user.GetWindowThreadProcessId.restype = w.DWORD
        self.user.GetWindowLongW.argtypes = [w.HWND, ctypes.c_int]
        self.user.GetWindowLongW.restype = w.LONG
        self.user.GetDlgItem.argtypes = [w.HWND, ctypes.c_int]
        self.user.GetDlgItem.restype = w.HWND
        self.user.SendMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
        self.user.SendMessageW.restype = ctypes.c_ssize_t
        self.user.PostMessageW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM]
        self.user.PostMessageW.restype = w.BOOL
        self.kernel.CreateProcessW.argtypes = [
            w.LPCWSTR,
            w.LPWSTR,
            ctypes.c_void_p,
            ctypes.c_void_p,
            w.BOOL,
            w.DWORD,
            ctypes.c_void_p,
            w.LPCWSTR,
            ctypes.c_void_p,
            ctypes.c_void_p,
        ]
        self.kernel.CreateProcessW.restype = w.BOOL
        self.kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, w.LPCWSTR]
        self.kernel.CreateJobObjectW.restype = w.HANDLE
        self.kernel.SetInformationJobObject.argtypes = [
            w.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            w.DWORD,
        ]
        self.kernel.SetInformationJobObject.restype = w.BOOL
        self.kernel.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
        self.kernel.AssignProcessToJobObject.restype = w.BOOL
        self.kernel.IsProcessInJob.argtypes = [
            w.HANDLE,
            w.HANDLE,
            ctypes.POINTER(w.BOOL),
        ]
        self.kernel.IsProcessInJob.restype = w.BOOL
        self.kernel.QueryInformationJobObject.argtypes = [
            w.HANDLE,
            ctypes.c_int,
            ctypes.c_void_p,
            w.DWORD,
            ctypes.POINTER(w.DWORD),
        ]
        self.kernel.QueryInformationJobObject.restype = w.BOOL
        self.kernel.TerminateJobObject.argtypes = [w.HANDLE, w.UINT]
        self.kernel.TerminateJobObject.restype = w.BOOL
        self.kernel.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
        self.kernel.OpenProcess.restype = w.HANDLE
        self.kernel.TerminateProcess.argtypes = [w.HANDLE, w.UINT]
        self.kernel.TerminateProcess.restype = w.BOOL
        self.kernel.ResumeThread.argtypes = [w.HANDLE]
        self.kernel.ResumeThread.restype = w.DWORD
        self.kernel.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
        self.kernel.WaitForSingleObject.restype = w.DWORD
        self.kernel.GetExitCodeProcess.argtypes = [w.HANDLE, ctypes.POINTER(w.DWORD)]
        self.kernel.GetExitCodeProcess.restype = w.BOOL
        self.kernel.GetProcessTimes.argtypes = [
            w.HANDLE,
            ctypes.POINTER(FileTime),
            ctypes.POINTER(FileTime),
            ctypes.POINTER(FileTime),
            ctypes.POINTER(FileTime),
        ]
        self.kernel.GetProcessTimes.restype = w.BOOL
        self.kernel.QueryFullProcessImageNameW.argtypes = [
            w.HANDLE,
            w.DWORD,
            w.LPWSTR,
            ctypes.POINTER(w.DWORD),
        ]
        self.kernel.QueryFullProcessImageNameW.restype = w.BOOL
        self.kernel.CloseHandle.argtypes = [w.HANDLE]
        self.kernel.CloseHandle.restype = w.BOOL

    def create_job(self):
        job = self.kernel.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        info = ExtendedLimitInfo()
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.kernel.SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFO,
            ctypes.byref(info),
            ctypes.sizeof(info),
        ):
            err = ctypes.get_last_error()
            self.kernel.CloseHandle(job)
            raise ctypes.WinError(err)
        return job

    def create_desktop(self, name):
        desk = self.user.CreateDesktopW(name, None, None, 0, DESKTOP_ALL_ACCESS, None)
        if not desk:
            raise ctypes.WinError(ctypes.get_last_error())
        return desk

    def spawn_suspended(self, command_line, desktop_name):
        startup = Startup(size=ctypes.sizeof(Startup), desktop=desktop_name)
        proc = ProcessInfo()
        buf = ctypes.create_unicode_buffer(command_line)
        if not self.kernel.CreateProcessW(
            None,
            buf,
            None,
            None,
            False,
            CREATE_SUSPENDED,
            None,
            None,
            ctypes.byref(startup),
            ctypes.byref(proc),
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        return proc.process, proc.thread, int(proc.id)

    def assign_job(self, job, proc_handle):
        if not self.kernel.AssignProcessToJobObject(job, proc_handle):
            raise ctypes.WinError(ctypes.get_last_error())

    def is_process_in_job(self, proc_handle, job):
        in_job = w.BOOL(0)
        if not self.kernel.IsProcessInJob(proc_handle, job, ctypes.byref(in_job)):
            raise ctypes.WinError(ctypes.get_last_error())
        return bool(in_job.value)

    def resume_thread(self, thread_handle):
        if self.kernel.ResumeThread(thread_handle) == 0xFFFFFFFF:
            raise ctypes.WinError(ctypes.get_last_error())

    def query_job_active(self, job):
        info = BasicAccountingInfo()
        if not self.kernel.QueryInformationJobObject(
            job,
            JOB_OBJECT_BASIC_ACCOUNTING_INFO,
            ctypes.byref(info),
            ctypes.sizeof(info),
            None,
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        return int(info.ActiveProcesses)

    def query_job_pids(self, job):
        max_pids = 256

        class PidList(ctypes.Structure):
            _fields_ = [
                ("NumberOfAssignedProcesses", w.DWORD),
                ("NumberOfProcessIdsInList", w.DWORD),
                ("ProcessIdList", ctypes.c_size_t * max_pids),
            ]

        buf = PidList()
        if not self.kernel.QueryInformationJobObject(
            job,
            JOB_OBJECT_BASIC_PROCESS_ID_LIST,
            ctypes.byref(buf),
            ctypes.sizeof(buf),
            None,
        ):
            return []
        count = min(int(buf.NumberOfProcessIdsInList), max_pids)
        return [int(buf.ProcessIdList[i]) for i in range(count)]

    def query_handle_identity(self, handle):
        ct, et, kt, ut = FileTime(), FileTime(), FileTime(), FileTime()
        if not self.kernel.GetProcessTimes(
            handle,
            ctypes.byref(ct),
            ctypes.byref(et),
            ctypes.byref(kt),
            ctypes.byref(ut),
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        size = w.DWORD(4096)
        buf = ctypes.create_unicode_buffer(size.value)
        if not self.kernel.QueryFullProcessImageNameW(
            handle, 0, buf, ctypes.byref(size)
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        return str(_filetime_to_int(ct)), buf.value

    def open_process(self, pid, access):
        handle = self.kernel.OpenProcess(access, False, int(pid))
        if not handle:
            err = ctypes.get_last_error()
            return None, err
        return handle, 0

    def wait_handle(self, handle, timeout_ms):
        return int(self.kernel.WaitForSingleObject(handle, int(timeout_ms)))

    def get_exit_code(self, handle):
        code = w.DWORD()
        if not self.kernel.GetExitCodeProcess(handle, ctypes.byref(code)):
            raise ctypes.WinError(ctypes.get_last_error())
        return int(code.value)

    def terminate_process(self, handle):
        if not self.kernel.TerminateProcess(handle, 1):
            err = ctypes.get_last_error()
            if self.wait_handle(handle, 0) != WAIT_OBJECT_0:
                raise ctypes.WinError(err)

    def terminate_job(self, job, code=1):
        if not self.kernel.TerminateJobObject(job, code):
            raise ctypes.WinError(ctypes.get_last_error())

    def close_handle(self, handle):
        if handle:
            self.kernel.CloseHandle(handle)

    def close_desktop(self, desktop):
        if desktop:
            self.user.CloseDesktop(desktop)

    def use_desktop(self, desktop):
        if not self.user.SetThreadDesktop(desktop):
            raise ctypes.WinError(ctypes.get_last_error())

    def _visible(self, enumerate_windows, parent):
        found = []
        each = self.each_window(lambda window, _: found.append(window) or True)
        enumerate_windows(parent, each, 0)
        return [window for window in found if self.user.IsWindowVisible(window)]

    def _label(self, control):
        text = ctypes.create_unicode_buffer(1000)
        self.user.SendMessageW(control, WM_GETTEXT, len(text), ctypes.addressof(text))
        state = self.user.SendMessageW(control, BM_GETCHECK, 0, 0)
        return "*" * (state == BST_CHECKED) + text.value

    def _read(self, window):
        controls = self._visible(self.user.EnumChildWindows, window)
        for control in controls:
            style = self.user.GetWindowLongW(control, GWL_STYLE)
            if style & BS_TYPE_MASK == BS_AUTOCHECKBOX:
                self.user.SendMessageW(control, BM_SETCHECK, 0, 0)
        return [(control, self._label(control)) for control in controls]

    def next_page(self, desktop, last):
        """What the first page after the last one says, and its button."""
        for window in self._visible(self.user.EnumDesktopWindows, desktop):
            page = self._read(window)
            # A page that is still changing would leave the click to the page after it.
            time.sleep(1)
            if not page or page == last or page != self._read(window):
                continue
            # A message and an installation that failed only have the second button.
            for number in IDOK, IDCANCEL:
                button = self.user.GetDlgItem(window, number)
                if button and self.user.IsWindowEnabled(button):
                    return page, (window, number, button)

    def press(self, window, number, button):
        self.user.PostMessageW(window, WM_COMMAND, number, button)

    def close_windows(self, desktop, pid):
        """Closes what the taskbar shows of a program, as its own button would.
        Returns how many windows that were."""
        closed, owner = 0, w.DWORD()
        for window in self._visible(self.user.EnumDesktopWindows, desktop):
            self.user.GetWindowThreadProcessId(window, ctypes.byref(owner))
            style = self.user.GetWindowLongW(window, GWL_EXSTYLE)
            # The app's own message windows have to stay until it has ended.
            if owner.value == pid and not style & WS_EX_TOOLWINDOW:
                closed += bool(self.user.PostMessageW(window, WM_CLOSE, 0, 0))
        return closed

    def query_token_elevation(self):
        token_handle = w.HANDLE()
        if not self.advapi.OpenProcessToken(
            self.kernel.GetCurrentProcess(), TOKEN_QUERY, ctypes.byref(token_handle)
        ):
            err = ctypes.get_last_error()
            return {
                "ok": False,
                "elevated": None,
                "error": f"OpenProcessToken failed ({err})",
            }
        try:
            elevation = w.DWORD(0)
            returned = w.DWORD(0)
            if not self.advapi.GetTokenInformation(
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
            self.kernel.CloseHandle(token_handle)


def check_token_elevation(backend):
    try:
        info = backend.query_token_elevation()
    except Exception as exc:
        return {"ok": False, "elevated": None, "error": str(exc)}
    if not isinstance(info, dict) or info.get("ok") is not True:
        err = info.get("error") if isinstance(info, dict) else "malformed response"
        return {"ok": False, "elevated": None, "error": str(err or "unknown")}
    elevated = info.get("elevated")
    if not isinstance(elevated, bool):
        return {"ok": False, "elevated": None, "error": "indeterminate TokenElevation"}
    return {"ok": True, "elevated": elevated}


class Win32RegistryBackend:
    def key_exists(self, subkey):
        import winreg

        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, subkey, 0, winreg.KEY_READ):
                return True
        except FileNotFoundError as exc:
            if getattr(exc, "winerror", ERROR_FILE_NOT_FOUND) == ERROR_FILE_NOT_FOUND:
                return False
            raise

    def value_exists(self, subkey, value_name):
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


def query_registry(request, backend=None):
    if not isinstance(request, dict):
        return {"ok": False, "exists": None, "error": "Malformed registry request"}
    hive = request.get("hive", "HKCU")
    subkey = request.get("subkey")
    value_name = request.get("valueName")
    if hive != "HKCU":
        return {"ok": False, "exists": None, "error": f"Unsupported hive: {hive}"}
    if not isinstance(subkey, str) or not subkey.strip():
        return {"ok": False, "exists": None, "error": "Registry subkey is required"}
    if value_name is not None and (
        not isinstance(value_name, str) or not value_name.strip()
    ):
        return {"ok": False, "exists": None, "error": "Registry valueName is invalid"}
    reg = Win32RegistryBackend() if backend is None else backend
    try:
        exists = (
            reg.key_exists(subkey)
            if value_name is None
            else reg.value_exists(subkey, value_name)
        )
        return {"ok": True, "exists": bool(exists)}
    except OSError as exc:
        return {
            "ok": False,
            "exists": None,
            "winerror": getattr(exc, "winerror", None),
            "error": str(exc),
        }


def verify_and_act(request, backend):
    action = request.get("action")
    pid = request.get("pid")
    expected_creation = request.get("expectedCreationTime")
    expected_image = request.get("expectedImagePath")
    allowed_dir = request.get("allowedDirPrefix")
    timeout_ms = int(request.get("timeoutMs", 5000))

    if action not in ("inspect", "wait", "terminate"):
        return {"ok": False, "verified": False, "error": "Unsupported handle action"}
    if not isinstance(pid, int) or pid <= 0 or not expected_creation:
        return {
            "ok": False,
            "verified": False,
            "error": "Handle verification requires positive pid and creation time",
        }
    if not expected_image and not allowed_dir:
        return {
            "ok": False,
            "verified": False,
            "error": "Handle verification requires an exact image path or directory boundary",
        }

    access = SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
    if action == "terminate":
        access |= PROCESS_TERMINATE
    handle, err = backend.open_process(pid, access)
    if not handle:
        if err == ERROR_INVALID_PARAMETER:
            return {
                "ok": True,
                "verified": False,
                "alreadyExited": True,
                "exited": True,
            }
        return {
            "ok": False,
            "verified": False,
            "error": f"OpenProcess failed (err={err})",
        }

    try:
        try:
            actual_creation, actual_image = backend.query_handle_identity(handle)
        except OSError as exc:
            return {
                "ok": False,
                "verified": False,
                "error": f"Handle identity query failed: {exc}",
            }

        if not actual_image:
            return {
                "ok": False,
                "verified": False,
                "error": "Empty image path on held handle",
            }
        if str(actual_creation) != str(expected_creation):
            return {
                "ok": False,
                "verified": False,
                "error": "Creation time mismatch on held handle",
            }
        if expected_image and normalize_win_path(actual_image) != normalize_win_path(
            expected_image
        ):
            return {
                "ok": False,
                "verified": False,
                "error": "Image path mismatch on held handle",
            }
        if allowed_dir and not is_exact_executable_in_dir(actual_image, allowed_dir):
            return {
                "ok": False,
                "verified": False,
                "error": "Image path outside allowed directory boundary",
            }

        if action == "inspect":
            exited = backend.wait_handle(handle, 0) == WAIT_OBJECT_0
            return {
                "ok": True,
                "verified": True,
                "exited": exited,
                "imagePath": actual_image,
                "creationTime": str(actual_creation),
            }
        if action == "wait":
            exited = backend.wait_handle(handle, max(0, timeout_ms)) == WAIT_OBJECT_0
            return {"ok": True, "verified": True, "exited": exited}

        try:
            backend.terminate_process(handle)
        except OSError as exc:
            return {
                "ok": False,
                "verified": True,
                "exited": False,
                "error": f"TerminateProcess failed: {exc}",
            }
        exited = backend.wait_handle(handle, max(0, timeout_ms)) == WAIT_OBJECT_0
        return {"ok": exited, "verified": True, "exited": exited}
    finally:
        backend.close_handle(handle)


class SessionController:
    def __init__(self, backend, command_line, token, emit):
        self.backend = backend
        self.command_line = command_line
        self.token = token
        self.emit = emit
        self.lock = threading.Lock()
        self.job = None
        self.desktop = None
        self.process = None
        self.thread = None
        self.pid = None
        self.creation_time = None
        self.image_path = None
        self.root_exited = False
        self.exit_code = None
        self.closed = False
        self.captured_restarts = {}

    def start(self):
        self.job = self.backend.create_job()
        desktop_name = f"synapse-{uuid.uuid4()}"
        self.desktop = self.backend.create_desktop(desktop_name)
        self.process, self.thread, self.pid = self.backend.spawn_suspended(
            self.command_line, desktop_name
        )
        try:
            # Assign suspended process to the no-breakaway job before any code executes.
            self.backend.assign_job(self.job, self.process)
            self.creation_time, self.image_path = self.backend.query_handle_identity(
                self.process
            )
            self.backend.resume_thread(self.thread)
        except Exception:
            try:
                self.backend.terminate_process(self.process)
            except Exception:
                pass
            self.cleanup()
            raise
        active = self.backend.query_job_active(self.job)
        self.emit(
            {
                "event": "started",
                "token": self.token,
                "pid": self.pid,
                "creationTime": self.creation_time,
                "imagePath": self.image_path,
                "jobAssigned": True,
                "activeProcesses": active,
            }
        )

    def watch_root(self):
        self.backend.wait_handle(self.process, INFINITE)
        code = self.backend.get_exit_code(self.process)
        with self.lock:
            self.root_exited = True
            self.exit_code = code
            try:
                active = (
                    self.backend.query_job_active(self.job)
                    if self.job and not self.closed
                    else None
                )
            except OSError:
                active = None
        self.emit(
            {
                "event": "exited",
                "token": self.token,
                "pid": self.pid,
                "code": code,
                "activeProcesses": active,
            }
        )

    def follow_pages(self, expected):
        self.backend.use_desktop(self.desktop)
        last, turned = None, 0
        while self.backend.wait_handle(self.process, 100) == WAIT_TIMEOUT:
            found = self.backend.next_page(self.desktop, last)
            if not found:
                continue
            last, button = found
            texts = [text for _, text in last if text]
            self.emit({"event": "page", "token": self.token, "texts": texts})
            if turned < len(expected) and expected[turned] in texts:
                turned += 1
                self.backend.press(*button)
            elif expected:
                self.backend.terminate_job(self.job, UNEXPECTED_PAGE)

    def close_windows(self):
        closed = []

        def work():
            self.backend.use_desktop(self.desktop)
            closed.append(self.backend.close_windows(self.desktop, self.pid))

        # Only a thread on that desktop reaches its windows, and it cannot leave it again.
        thread = threading.Thread(target=work)
        thread.start()
        thread.join()
        return sum(closed)

    def _job_members(self):
        members = []
        for pid in self.backend.query_job_pids(self.job):
            handle, _ = self.backend.open_process(
                pid, PROCESS_QUERY_LIMITED_INFORMATION
            )
            if not handle:
                members.append({"pid": pid, "creationTime": None, "imagePath": None})
                continue
            try:
                ct, img = self.backend.query_handle_identity(handle)
                members.append({"pid": pid, "creationTime": ct, "imagePath": img})
            except OSError:
                members.append({"pid": pid, "creationTime": None, "imagePath": None})
            finally:
                self.backend.close_handle(handle)
        return members

    def handle_command(self, req):
        req_id = req.get("id")
        if req.get("token") != self.token:
            return {"id": req_id, "ok": False, "error": "Invalid control token"}
        cmd = req.get("cmd")
        if cmd == "status":
            with self.lock:
                try:
                    active = self.backend.query_job_active(self.job)
                    members = self._job_members()
                except OSError as exc:
                    return {
                        "id": req_id,
                        "ok": False,
                        "error": f"Job status query failed: {exc}",
                    }
                root_exited = self.root_exited
                code = self.exit_code
            return {
                "id": req_id,
                "ok": True,
                "token": self.token,
                "rootExited": root_exited,
                "exitCode": code,
                "activeProcesses": active,
                "processes": members,
            }
        if cmd == "close_windows":
            closed = self.close_windows()
            return {
                "id": req_id,
                "ok": closed > 0,
                "token": self.token,
                "closed": closed,
            }
        if cmd == "terminate":
            timeout_ms = max(0, int(req.get("timeoutMs", 5000)))
            try:
                self.backend.terminate_job(self.job)
                deadline = time.monotonic() + timeout_ms / 1000.0
                active = self.backend.query_job_active(self.job)
                while active > 0 and time.monotonic() < deadline:
                    time.sleep(0.05)
                    active = self.backend.query_job_active(self.job)
                waited = self.backend.wait_handle(
                    self.process, max(0, int((deadline - time.monotonic()) * 1000))
                )
            except OSError as exc:
                return {
                    "id": req_id,
                    "ok": False,
                    "token": self.token,
                    "rootExited": self.root_exited,
                    "exitCode": self.exit_code,
                    "activeProcesses": None,
                    "error": f"Job terminate failed: {exc}",
                }
            with self.lock:
                if waited == WAIT_OBJECT_0:
                    self.root_exited = True
                    if self.exit_code is None:
                        self.exit_code = self.backend.get_exit_code(self.process)
                root_exited = self.root_exited
                code = self.exit_code
            return {
                "id": req_id,
                "ok": root_exited and active == 0,
                "token": self.token,
                "rootExited": root_exited,
                "exitCode": code,
                "activeProcesses": active,
            }
        if cmd == "capture_restart":
            expected_image = req.get("expectedImagePath")
            if not expected_image:
                return {
                    "id": req_id,
                    "ok": False,
                    "found": False,
                    "error": "capture_restart requires expectedImagePath",
                }
            not_before_ft = req.get("notBeforeFileTime")
            not_before_ms = req.get("notBeforeMs")
            if not_before_ft is not None:
                try:
                    min_ft = int(not_before_ft)
                except (TypeError, ValueError):
                    return {
                        "id": req_id,
                        "ok": False,
                        "found": False,
                        "error": "capture_restart received invalid notBeforeFileTime",
                    }
            elif (
                isinstance(not_before_ms, (int, float))
                and not isinstance(not_before_ms, bool)
                and not_before_ms > 0
            ):
                min_ft = unix_ms_to_filetime(not_before_ms)
            else:
                return {
                    "id": req_id,
                    "ok": False,
                    "found": False,
                    "error": "capture_restart requires notBeforeMs or notBeforeFileTime",
                }
            try:
                orig_ct_int = int(self.creation_time)
            except (TypeError, ValueError):
                orig_ct_int = None
            if orig_ct_int is not None and orig_ct_int > min_ft:
                min_ft = orig_ct_int

            target_norm = normalize_win_path(expected_image)
            matches = []
            pre_trigger_rejected = []
            with self.lock:
                pids = self.backend.query_job_pids(self.job)
                for pid in pids:
                    access = (
                        SYNCHRONIZE
                        | PROCESS_QUERY_LIMITED_INFORMATION
                        | PROCESS_TERMINATE
                    )
                    handle, _ = self.backend.open_process(pid, access)
                    if not handle:
                        continue
                    try:
                        if not self.backend.is_process_in_job(handle, self.job):
                            self.backend.close_handle(handle)
                            continue
                        ct, img = self.backend.query_handle_identity(handle)
                    except OSError:
                        self.backend.close_handle(handle)
                        continue
                    distinct = pid != self.pid or str(ct) != str(self.creation_time)
                    if not (
                        distinct and img and normalize_win_path(img) == target_norm
                    ):
                        self.backend.close_handle(handle)
                        continue
                    try:
                        ct_int = int(ct)
                    except (TypeError, ValueError):
                        self.backend.close_handle(handle)
                        pre_trigger_rejected.append(f"{pid}:invalid-ct")
                        continue
                    if ct_int < min_ft:
                        self.backend.close_handle(handle)
                        pre_trigger_rejected.append(f"{pid}:{ct}")
                        continue
                    matches.append((pid, str(ct), img, handle))
                if len(matches) > 1:
                    for _, _, _, h in matches:
                        self.backend.close_handle(h)
                    return {
                        "id": req_id,
                        "ok": False,
                        "found": False,
                        "error": f"Multiple distinct restarted executables in job ({len(matches)})",
                    }
                if not matches and pre_trigger_rejected:
                    return {
                        "id": req_id,
                        "ok": False,
                        "found": False,
                        "error": (
                            "Rejected pre-trigger restart candidate(s) in job: "
                            + ", ".join(pre_trigger_rejected)
                        ),
                    }
                if not matches:
                    return {
                        "id": req_id,
                        "ok": True,
                        "token": self.token,
                        "found": False,
                        "inJob": False,
                    }
                pid, ct, img, handle = matches[0]
                key = f"{pid}:{ct}"
                if key in self.captured_restarts:
                    self.backend.close_handle(handle)
                else:
                    self.captured_restarts[key] = handle
                return {
                    "id": req_id,
                    "ok": True,
                    "token": self.token,
                    "found": True,
                    "inJob": True,
                    "handleInJobVerified": True,
                    "distinctFromOriginal": True,
                    "pid": pid,
                    "creationTime": ct,
                    "creationTimeMs": filetime_to_unix_ms(ct),
                    "imagePath": img,
                }
        if cmd == "wait_captured":
            pid = req.get("pid")
            ct = req.get("creationTime")
            timeout_ms = max(0, int(req.get("timeoutMs", 5000)))
            key = f"{pid}:{ct}"
            with self.lock:
                handle = self.captured_restarts.get(key)
            if not handle:
                return {
                    "id": req_id,
                    "ok": False,
                    "exited": False,
                    "error": "No held handle for captured restart",
                }
            waited = self.backend.wait_handle(handle, timeout_ms)
            exited = waited == WAIT_OBJECT_0
            code = self.backend.get_exit_code(handle) if exited else None
            with self.lock:
                root_exited = self.root_exited
                try:
                    active = self.backend.query_job_active(self.job)
                except OSError as exc:
                    return {
                        "id": req_id,
                        "ok": False,
                        "exited": exited,
                        "error": f"Job active query failed: {exc}",
                    }
            return {
                "id": req_id,
                "ok": True,
                "token": self.token,
                "rootExited": root_exited,
                "exited": exited,
                "exitCode": code,
                "activeProcesses": active,
            }
        if cmd == "close":
            return {"id": req_id, "ok": True, "token": self.token, "closing": True}
        return {"id": req_id, "ok": False, "error": f"Unknown command: {cmd}"}

    def cleanup(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
        if self.job:
            try:
                if self.backend.query_job_active(self.job) > 0:
                    self.backend.terminate_job(self.job)
            except Exception:
                pass
            self.backend.close_handle(self.job)
            self.job = None
        for handle in self.captured_restarts.values():
            self.backend.close_handle(handle)
        self.captured_restarts.clear()
        self.backend.close_handle(self.thread)
        self.thread = None
        self.backend.close_handle(self.process)
        self.process = None
        self.backend.close_desktop(self.desktop)
        self.desktop = None


def _run_session(
    command_line,
    token,
    backend=None,
    stdin_stream=None,
    stdout_stream=None,
    pages=None,
):
    write_lock = threading.Lock()

    def emit(payload):
        with write_lock:
            _write_utf8_json(payload, stdout_stream)

    active_backend = Win32Backend() if backend is None else backend
    controller = SessionController(active_backend, command_line, token, emit)

    try:
        controller.start()
        watcher = threading.Thread(target=controller.watch_root, daemon=True)
        watcher.start()
        if pages is not None:
            threading.Thread(
                target=controller.follow_pages, args=(pages,), daemon=True
            ).start()
        for raw_bytes in _read_utf8_lines(stdin_stream):
            try:
                raw = raw_bytes.decode("utf-8")
            except UnicodeDecodeError:
                emit({"id": None, "ok": False, "error": "Invalid UTF-8 command"})
                continue
            line = raw.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except json.JSONDecodeError:
                emit({"id": None, "ok": False, "error": "Malformed JSON command"})
                continue
            reply = controller.handle_command(req)
            emit(reply)
            if reply.get("closing"):
                break
    except Exception as exc:
        emit({"event": "error", "token": token, "error": str(exc)})
        sys.exit(1)
    finally:
        controller.cleanup()


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if args == ["--check-elevation"]:
        result = check_token_elevation(Win32Backend())
        _write_utf8_json(result)
        return
    if args == ["--verify-handle"]:
        raw = _read_utf8_all()
        req = json.loads(raw) if raw.strip() else {}
        result = verify_and_act(req, Win32Backend())
        _write_utf8_json(result)
        return
    if args == ["--query-registry"]:
        raw = _read_utf8_all()
        req = json.loads(raw) if raw.strip() else {}
        result = query_registry(req)
        _write_utf8_json(result)
        return

    token = uuid.uuid4().hex
    pages = None
    if len(args) >= 3 and args[0] == "--token":
        token = args[1]
        args = args[2:]
    if len(args) == 3 and args[0] == "--pages":
        pages = json.loads(args[1])
        args = args[2:]
    if len(args) != 1:
        raise SystemExit(
            "Usage: hidden.py [--token TOKEN] [--pages JSON] COMMAND_LINE | --verify-handle | --check-elevation | --query-registry"
        )
    _run_session(args[0], token, pages=pages)


if __name__ == "__main__":
    main()
