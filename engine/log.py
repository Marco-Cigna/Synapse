"""Bounded, private diagnostic log and bug-report details."""

import codecs
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import ctypes
from datetime import datetime, timezone
import io
import json
import math
import os
from pathlib import Path
import platform
import re
import select
import subprocess
import sys
import tempfile
import threading
import time

import profiles

if sys.platform == "win32":
    from ctypes import wintypes
    import msvcrt

    _K32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _K32.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    _K32.CreateFileW.restype = wintypes.HANDLE
    _K32.CloseHandle.argtypes = [wintypes.HANDLE]
    _K32.CloseHandle.restype = wintypes.BOOL
    _K32.PeekNamedPipe.argtypes = [
        wintypes.HANDLE,
        wintypes.LPVOID,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
        ctypes.POINTER(wintypes.DWORD),
        ctypes.POINTER(wintypes.DWORD),
    ]
    _K32.PeekNamedPipe.restype = wintypes.BOOL
    _INVALID_HANDLE = ctypes.c_void_p(-1).value
else:
    msvcrt = None
    _K32 = None
    _INVALID_HANDLE = -1

NAME = "synapse.log"
MAX_BYTES = 900_000
KEEP_BYTES = 700_000
MAX_STDERR_FACTS = 16
MAX_REPORT_ENTRIES = 30
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
DISABLED_CLI_STATUS = "disabled (not checked)"

ALLOWED_OPS = frozenset(
    {
        "init",
        "status",
        "save",
        "delete",
        "forget",
        "export",
        "settings",
        "previous",
        "prepare",
        "generate",
        "compact",
        "cancel",
        "unload",
        "usage",
        "limits",
        "probe",
        "history",
        "files",
        "preview",
        "test",
        "review",
        "approve",
        "withdraw",
        "apply",
        "decide",
        "fit",
        "details",
    }
)
ALLOWED_OUTCOMES = frozenset({"done", "stopped", "error"})
ALLOWED_PROGRAMS = frozenset({"llama-server", "codex", "claude", "antigravity"})
CLI_PROGRAMS = ("codex", "claude", "antigravity")
PROGRAM_LABELS = {
    "llama-server": "The model",
    "codex": "Codex",
    "claude": "Claude Code",
    "antigravity": "Antigravity",
}
KNOWN_FLAGS = frozenset(
    {
        "--offline",
        "--no-agent",
        "--no-webui",
        "--host",
        "--port",
        "-m",
        "--alias",
        "-ngl",
        "--fit",
        "-t",
        "-tb",
        "-np",
        "-c",
        "--cache-ram",
        "-fa",
        "-ctk",
        "-ctv",
        "--load-mode",
        "--no-repack",
        "--no-warmup",
        "-b",
        "-ub",
        "--list-devices",
        "--version",
        "--ignore-user-config",
        "--ignore-rules",
        "--skip-git-repo-check",
        "--ephemeral",
        "--json",
        "--sandbox",
        "-C",
        "--model",
        "-p",
        "--restricted",
        "--strict-mcp-config",
        "--tools",
        "--no-session-persistence",
        "--verbose",
        "--output-format",
        "--disable-slash-commands",
        "--include-partial-messages",
        "--input-format",
        "--stdio",
        "--disable",
        "--status",
    }
)

DETAILS_HINT = "Open Settings \u2192 About & updates and copy details for a bug report."

KNOWN_VK_CODES = frozenset(
    {
        "VK_ERROR_OUT_OF_HOST_MEMORY",
        "VK_ERROR_OUT_OF_DEVICE_MEMORY",
        "VK_ERROR_INITIALIZATION_FAILED",
        "VK_ERROR_DEVICE_LOST",
        "VK_ERROR_MEMORY_MAP_FAILED",
        "VK_ERROR_LAYER_NOT_PRESENT",
        "VK_ERROR_EXTENSION_NOT_PRESENT",
        "VK_ERROR_FEATURE_NOT_PRESENT",
        "VK_ERROR_INCOMPATIBLE_DRIVER",
        "VK_ERROR_TOO_MANY_OBJECTS",
        "VK_ERROR_FORMAT_NOT_SUPPORTED",
        "VK_ERROR_FRAGMENTED_POOL",
        "VK_ERROR_UNKNOWN",
        "VK_ERROR_OUT_OF_POOL_MEMORY",
        "VK_ERROR_INVALID_EXTERNAL_HANDLE",
        "VK_ERROR_SURFACE_LOST_KHR",
        "VK_ERROR_OUT_OF_DATE_KHR",
    }
)
KNOWN_CUDA_CODES = frozenset(
    {
        "CUDA_ERROR_OUT_OF_MEMORY",
        "CUDA_ERROR_NOT_INITIALIZED",
        "CUDA_ERROR_DEINITIALIZED",
        "CUDA_ERROR_NO_DEVICE",
        "CUDA_ERROR_INVALID_DEVICE",
        "CUDA_ERROR_INVALID_VALUE",
        "CUDA_ERROR_INVALID_CONTEXT",
        "CUDA_ERROR_LAUNCH_FAILED",
        "CUDA_ERROR_LAUNCH_OUT_OF_RESOURCES",
        "CUDA_ERROR_LAUNCH_TIMEOUT",
        "CUDA_ERROR_COMPAT_NOT_SUPPORTED_ON_DEVICE",
        "CUDA_ERROR_SYSTEM_DRIVER_MISMATCH",
        "CUDA_ERROR_UNSUPPORTED_PTX_VERSION",
        "CUDA_ERROR_ILLEGAL_ADDRESS",
        "CUDA_ERROR_UNKNOWN",
        "cudaErrorMemoryAllocation",
        "cudaErrorInitializationError",
        "cudaErrorInsufficientDriver",
        "cudaErrorNoDevice",
        "cudaErrorInvalidDevice",
        "cudaErrorInvalidValue",
        "cudaErrorLaunchFailure",
        "cudaErrorLaunchOutOfResources",
        "cudaErrorLaunchTimeout",
        "cudaErrorIllegalAddress",
        "cudaErrorCudartUnloading",
        "cudaErrorNotReady",
        "cudaErrorUnsupportedPtxVersion",
        "cudaErrorUnknown",
        "CUBLAS_STATUS_NOT_INITIALIZED",
        "CUBLAS_STATUS_ALLOC_FAILED",
        "CUBLAS_STATUS_INVALID_VALUE",
        "CUBLAS_STATUS_ARCH_MISMATCH",
        "CUBLAS_STATUS_MAPPING_ERROR",
        "CUBLAS_STATUS_EXECUTION_FAILED",
        "CUBLAS_STATUS_INTERNAL_ERROR",
        "CUBLAS_STATUS_NOT_SUPPORTED",
        "CUBLAS_STATUS_LICENSE_ERROR",
    }
)
ALLOWED_ERROR_TYPES = frozenset(
    {
        "Error",
        "Exception",
        "RuntimeError",
        "ValueError",
        "TypeError",
        "KeyError",
        "IndexError",
        "OSError",
        "IOError",
        "PermissionError",
        "FileNotFoundError",
        "FileExistsError",
        "IsADirectoryError",
        "NotADirectoryError",
        "TimeoutError",
        "ConnectionError",
        "ConnectionRefusedError",
        "ConnectionResetError",
        "ConnectionAbortedError",
        "BrokenPipeError",
        "EOFError",
        "MemoryError",
        "OverflowError",
        "UnicodeError",
        "UnicodeDecodeError",
        "UnicodeEncodeError",
        "LookupError",
        "AssertionError",
        "NotImplementedError",
        "CancelledError",
        "JSONDecodeError",
        "OperationalError",
        "IntegrityError",
        "DatabaseError",
        "InterfaceError",
        "ProgrammingError",
        "CalledProcessError",
        "TimeoutExpired",
        "SubprocessError",
        "URLError",
        "HTTPError",
        "SSLError",
        "HTTPException",
        "BadStatusLine",
        "IncompleteRead",
        "RemoteDisconnected",
        "HTTPStatusError",
        "TransportError",
        "NetworkError",
        "ConnectError",
        "ReadError",
        "WriteError",
        "ProtocolError",
        "LocalProtocolError",
        "RemoteProtocolError",
        "ProxyError",
        "RequestError",
        "OpenAIError",
        "APIError",
        "APIStatusError",
        "APIConnectionError",
        "APITimeoutError",
        "BadRequestError",
        "AuthenticationError",
        "PermissionDeniedError",
        "NotFoundError",
        "ConflictError",
        "UnprocessableEntityError",
        "RateLimitError",
        "InternalServerError",
        "OpenAIAPIError",
        "OpenAIInvalidRequestError",
        "OpenAIConnectionError",
        "OpenAIContextOverflowError",
        "OpenAIAPIContextOverflowError",
        "OpenAITimeoutError",
        "OpenAIAuthenticationError",
        "OpenAIPermissionDeniedError",
        "OpenAIModelNotFoundError",
        "OpenAIRateLimitError",
        "OpenAIStreamServerError",
        "OpenAIResponsesServerError",
        "StreamChunkTimeoutError",
        "ValidationError",
        "Busy",
        "Stopped",
        "Cancelled",
    }
)

_LOCK = threading.Lock()
_DEFAULT = object()
_VERSION_RE = re.compile(
    r"^(?:dev|\d{1,4}\.\d{1,4}\.\d{1,4}"
    r"(?:-(?:alpha|beta|rc|dev|preview)(?:\.\d{1,4})?)?)$"
)
_TIMESTAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
_GPU_VENDORS = frozenset(
    {
        "nvidia",
        "amd",
        "intel",
        "intel(r)",
        "apple",
        "qualcomm",
        "qualcomm(r)",
        "snapdragon",
        "snapdragon(r)",
        "microsoft",
        "geforce",
        "radeon",
        "radeon(tm)",
        "quadro",
        "tesla",
        "adreno",
        "adreno(tm)",
        "llvmpipe",
        "mesa",
        "virtio",
        "vmware",
        "parallels",
    }
)
_GPU_WORDS = _GPU_VENDORS | frozenset(
    {
        "rtx",
        "gtx",
        "gt",
        "titan",
        "ada",
        "generation",
        "blackwell",
        "hopper",
        "ampere",
        "turing",
        "pascal",
        "volta",
        "rx",
        "vega",
        "instinct",
        "firepro",
        "ryzen",
        "arc",
        "arc(tm)",
        "iris",
        "iris(r)",
        "uhd",
        "hd",
        "xe",
        "plus",
        "basic",
        "render",
        "driver",
        "gpu",
        "graphics",
        "laptop",
        "mobile",
        "desktop",
        "workstation",
        "pro",
        "max",
        "ultra",
        "super",
        "ti",
        "xt",
        "xtx",
        "xtxh",
        "gre",
        "le",
        "se",
        "fe",
        "oc",
        "edition",
        "series",
        "pcie",
        "sxm",
        "sxm4",
        "sxm5",
        "sff",
        "embedded",
        "integrated",
        "discrete",
        "data",
        "center",
        "flex",
        "max-q",
        "with",
        "design",
        "x",
        "elite",
        "-",
    }
)
_GPU_MODEL_RE = re.compile(
    r"^(?:[1-9]|\d{2,4}(?:MX|[A-Za-z])?|\d{1,3}(?:GB|MB|GiB|MiB)|"
    r"\(\d{1,3}(?:GB|MB|GiB|MiB)\)|"
    r"(?:A|B|H|K|L|M|P|Q|T|V|W|X|MX|MI)\d{1,4}[A-Z]?|"
    r"X\d-\d{1,3}|X\d[A-Z]\d{4,5})$"
)
_ARCH_ALLOWED = frozenset({"AMD64", "ARM64", "x86", "x86_64", "aarch64"})
_OMITTED_RE = re.compile(r"^\(\d+ unrecognised stderr lines? omitted\)$")
_SAFE_CLI_FLAG_FACT_RE = re.compile(
    r"^cli: unsupported option (--[a-z][a-z0-9-]{1,32}|-[A-Za-z]{1,3})$"
)
_SIZE_TOKEN_RE = re.compile(r"^\d{1,7}(?:\.\d{1,2})? (?:GiB|MiB|KiB|GB|MB|KB)$")
_GPU_OOM_FACT_RE = re.compile(
    r"^(?:vulkan|cuda|ggml|gpu): out of graphics memory(?: \(([^()]+)\))?$"
)
_VK_INIT_FACT_RE = re.compile(
    r"^vulkan: driver or backend initialisation failed(?: \(([^()]+)\))?$"
)
_SAFE_FACT_RES = (
    re.compile(r"^context or KV cache allocation failed$"),
    re.compile(
        r"^out of system memory(?: \(\d{1,7}(?:\.\d{1,2})? (?:GiB|MiB|KiB|GB|MB|KB)\))?$"
    ),
    re.compile(r"^vulkan: graphics device lost$"),
    re.compile(r"^cuda: no compatible graphics device found$"),
    re.compile(r"^cuda: graphics driver version is too old$"),
    re.compile(r"^(?:vulkan|cuda|ggml|gpu): backend initialisation failed$"),
    re.compile(r"^missing runtime library \(DLL\)$"),
    re.compile(
        r"^gguf: (?:unknown model architecture|unsupported model architecture or tensor type|unsupported model format or version)$"
    ),
    re.compile(
        r"^gguf: (?:invalid magic bytes|unexpected end of file|missing or invalid tensor|model file damaged or unreadable)(?: \(%USERPROFILE%\))?$"
    ),
    re.compile(r"^no free disk space$"),
    re.compile(
        r"^(?:file access denied|failed to open file|gguf: failed to open model file) \((?:%USERPROFILE%|path omitted)\)$"
    ),
    re.compile(r"^auth: sign-in missing, invalid or expired(?: \(HTTP 401\))?$"),
    re.compile(r"^auth: access forbidden(?: \(HTTP 403\))?$"),
    re.compile(r"^quota: rate limit or quota reached(?: \(HTTP 429\))?$"),
    re.compile(r"^provider: overloaded(?: \(HTTP (?:429|529)\))?$"),
    re.compile(r"^cli: unsupported (?:command option|protocol version)$"),
    re.compile(r"^cli: configured model not found or unavailable$"),
    re.compile(r"^cli: prompt exceeds context window$"),
    re.compile(
        r"^network: (?:TLS certificate verification failed|proxy connection failed|"
        r"connection refused \(ECONNREFUSED\)|connection reset \(ECONNRESET\)|"
        r"connection interrupted|host resolution failed \(DNS\)|"
        r"request timed out|provider unreachable)$"
    ),
    re.compile(r"^provider: server error(?: \(HTTP (?:500|502|503|504)\))?$"),
    re.compile(
        r"^process (?:crashed \(access violation\)|crashed \(illegal instruction\)|aborted)$"
    ),
)

_PROMPT_ECHO_RE = re.compile(
    r"^\s*(?:prompt(?:\s+was)?|user(?:\s+prompt)?|input)\s*:", re.I
)
_RETRYING_RE = re.compile(r"\bretrying\s+(?:in\s+\d|with\b)", re.I)
_CPU_ALLOC_RE = re.compile(
    r"(?:failed|unable)\s+to\s+allocate\s+(?:cpu|host)(?:_mapped)?(?:_host)?\d*\s+buffer\b",
    re.I,
)
_GPU_ALLOC_RE = re.compile(
    r"(?:failed|unable)\s+to\s+allocate\s+"
    r"(?:vulkan|cuda|metal|sycl|rocm|hip|kompute|opencl|cann|musa|rpc)\d*\s+buffer\b",
    re.I,
)
_GPU_OOM_PHRASE_RE = re.compile(
    r"\b(?:gpu|vram|cuda|vulkan|cublas|cudart|ggml_vk|ggml_cuda)\b[^.\n]{0,30}"
    r"\bout\s+of\s+(?:device\s+)?memory\b",
    re.I,
)
_VK_CODE_RE = re.compile(r"\b(VK_ERROR_[A-Z0-9_]{1,40})\b")
_CUDA_CODE_RE = re.compile(
    r"\b(CUDA_ERROR_[A-Z0-9_]{1,40}|cudaError[A-Za-z0-9]{1,32}|CUBLAS_STATUS_[A-Z0-9_]{1,32})\b"
)
_ALLOC_SIZE_RE = re.compile(
    r"(?:failed to allocate|cannot allocate|alloc(?:ation)?[^\n]{0,24}?)\s+(\d{1,7}(?:\.\d{1,2})?)\s*(GiB|MiB|KiB|GB|MB|KB)\b",
    re.I,
)
_ERROR_PREFIX_RE = re.compile(
    r"^\s*(?:error|fatal|exception|api\s+error|http|status|\[error\]|{\s*\"(?:type|error)\")",
    re.I,
)
_HTTP_401_RE = re.compile(r"\b401\b")
_HTTP_403_RE = re.compile(r"\b403\b")
_HTTP_429_RE = re.compile(r"\b429\b")
_HTTP_529_RE = re.compile(r"\b529\b")
_HTTP_5XX_RE = re.compile(
    r"(?:http[/\d.\s]*|status(?:\s+code)?[\s:=]*|api\s+error[\s:=]*|error[\s:=]*)\b(500|502|503|504)\b",
    re.I,
)
_FORBIDDEN_WORD_RE = re.compile(r"\bforbidden\b", re.I)
_UNAUTH_WORD_RE = re.compile(r"\b(?:unauthorized|unauthenticated)\b", re.I)
_FLAG_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])(--[a-z][a-z0-9-]{1,32}|-[A-Za-z]{1,3})(?![A-Za-z0-9_-])"
)
_QUOTED_ARG_RE = re.compile(r"['\"`-]")
_ERRNO_OR_COLON_PERM_RE = re.compile(
    r"(?:errno|oserror|permissionerror|winerror|failed to open|cannot open|gguf|:\\|:/|:\s*(?:permission denied|access is denied)\s*$)",
    re.I,
)
_ERRNO_OR_COLON_ENOENT_RE = re.compile(
    r"(?:errno|oserror|filenotfounderror|winerror|failed to open|cannot open|gguf|:\\|:/|:\s*(?:no such file or directory|cannot find the (?:file|path))\s*$)",
    re.I,
)
_LLAMA_VER_LINE_RE = re.compile(
    r"^\s*(?:version:\s*([0-9]{1,7}(?:\s*\([0-9a-fA-F]{6,12}\))?)|(b[0-9]{3,7}))\s*$"
)
_CLI_VER_LINE_RE = re.compile(
    r"^\s*(?:(?:codex|codex-cli|claude|claude-code|antigravity|agy|version)\s+)?"
    r"v?(\d{1,4}\.\d{1,4}(?:\.\d{1,4})?"
    r"(?:-(?:alpha|beta|rc|dev|preview|canary|nightly|pre)(?:\.\d{1,4})?)?)"
    r"(?:\s+\([A-Za-z0-9 ._-]{1,32}\))?\s*$",
    re.I,
)

_DLL_MISSING_CODES = frozenset({0xC0000135, -1073741515})
_ACCESS_VIOLATION_CODES = frozenset({0xC0000005, -1073741819})
_ILLEGAL_INSTR_CODES = frozenset({0xC000001D, -1073741795})
_WIN_PIPE_EOF_ERRORS = frozenset({6, 109, 232, 233})
_WIN_NOT_PIPE_ERRORS = frozenset({1, 50})


class PipeLineReader:
    """Single-owner non-blocking pipe reader that reads and closes its stream exclusively."""

    def __init__(self, pipe, on_line, *, max_line=None, fast_poll=False, on_eof=None):
        self._pipe = pipe
        self._on_line = on_line
        self._on_eof = on_eof
        self._max_line = max_line
        self._fast_poll = fast_poll
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._partial = []
        self._partial_len = 0
        self._overflow = False
        self._cond = threading.Condition()
        self._wake = threading.Event()
        self._eof = threading.Event()
        self._stopping = False
        self._close_deadline = 0.0
        self._closed = False
        self._cycles = 0
        self._sync_req = 0
        self._sync_done = 0
        self._thread = None
        if pipe is not None:
            self._thread = threading.Thread(target=self._run, daemon=True)
            self._thread.start()
        else:
            self._closed = True
            self._eof.set()

    def _emit_line(self, text):
        if self._max_line is not None and len(text) > self._max_line:
            text = text[: self._max_line]
        self._on_line(text)

    def _append_partial(self, piece):
        if not piece or self._overflow:
            return
        if self._max_line is None:
            self._partial.append(piece)
            self._partial_len += len(piece)
            return
        room = self._max_line - self._partial_len
        if room <= 0:
            self._overflow = True
            return
        if len(piece) > room:
            self._partial.append(piece[:room])
            self._partial_len += room
            self._overflow = True
        else:
            self._partial.append(piece)
            self._partial_len += len(piece)

    def _finish_partial(self):
        line = "".join(self._partial).rstrip("\r")
        self._partial.clear()
        self._partial_len = 0
        self._overflow = False
        self._emit_line(line)

    def _feed_bytes(self, chunk):
        while chunk:
            if self._overflow:
                nl = chunk.find(b"\n")
                if nl == -1:
                    return
                self._decoder.reset()
                self._finish_partial()
                chunk = chunk[nl + 1 :]
                continue
            text = self._decoder.decode(chunk, final=False)
            if not text:
                return
            self._feed_text(text)
            return

    def _feed_text(self, text):
        if "\n" not in text:
            self._append_partial(text)
            return
        parts = text.split("\n")
        self._append_partial(parts[0])
        self._finish_partial()
        for mid in parts[1:-1]:
            self._emit_line(mid.rstrip("\r"))
        if parts[-1]:
            self._append_partial(parts[-1])

    def _flush_partial(self):
        if not self._overflow:
            tail = self._decoder.decode(b"", final=True)
            if tail:
                self._append_partial(tail)
        if self._partial:
            self._finish_partial()
        self._decoder.reset()

    def _peek_win32(self, handle):
        avail = wintypes.DWORD(0)
        ok = _K32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(avail), None)
        if ok:
            if avail.value > 0:
                return "data", avail.value
            return "empty", 0
        err = ctypes.get_last_error()
        if err in _WIN_NOT_PIPE_ERRORS:
            return "fallback", 0
        if err in _WIN_PIPE_EOF_ERRORS:
            return "eof", 0
        return "eof", 0

    def _mark_idle(self):
        with self._cond:
            self._cycles += 1
            self._cond.notify_all()
            recheck = self._sync_req > self._sync_done
            self._sync_done = self._sync_req
            stopping = self._stopping
            if not stopping and not recheck:
                self._wake.clear()
        return stopping, recheck

    def _run_fallback(self, pipe):
        try:
            while True:
                if self._stopping and time.monotonic() >= self._close_deadline:
                    break
                chunk = pipe.read(4096)
                if not chunk:
                    self._flush_partial()
                    break
                if isinstance(chunk, bytes):
                    self._feed_bytes(chunk)
                else:
                    self._feed_text(chunk)
        except (OSError, ValueError):
            pass

    def _run(self):
        pipe = self._pipe
        fd = None
        handle = None
        use_win32 = False
        use_select = False
        try:
            fd = pipe.fileno()
            if sys.platform == "win32" and _K32 is not None and msvcrt is not None:
                handle = msvcrt.get_osfhandle(fd)
                use_win32 = True
            else:
                use_select = True
        except (OSError, ValueError, AttributeError, io.UnsupportedOperation):
            pass

        idle_ticks = 0
        try:
            if use_win32:
                while True:
                    if self._stopping and time.monotonic() >= self._close_deadline:
                        self._flush_partial()
                        break
                    state, avail = self._peek_win32(handle)
                    if state == "eof":
                        self._flush_partial()
                        break
                    if state == "fallback":
                        self._run_fallback(pipe)
                        break
                    if state == "data":
                        idle_ticks = 0
                        chunk = os.read(fd, min(avail, 65536))
                        if not chunk:
                            self._flush_partial()
                            break
                        self._feed_bytes(chunk)
                        continue
                    stopping, recheck = self._mark_idle()
                    if stopping:
                        self._flush_partial()
                        break
                    if recheck:
                        continue
                    idle_ticks += 1
                    step = (
                        (0.001 if idle_ticks < 20 else 0.005)
                        if self._fast_poll
                        else (0.005 if idle_ticks < 10 else 0.01)
                    )
                    self._wake.wait(step)
            elif use_select:
                while True:
                    if self._stopping and time.monotonic() >= self._close_deadline:
                        self._flush_partial()
                        break
                    ready, _, _ = select.select([fd], [], [], 0.0)
                    if ready:
                        idle_ticks = 0
                        chunk = os.read(fd, 65536)
                        if not chunk:
                            self._flush_partial()
                            break
                        self._feed_bytes(chunk)
                        continue
                    stopping, recheck = self._mark_idle()
                    if stopping:
                        self._flush_partial()
                        break
                    if recheck:
                        continue
                    idle_ticks += 1
                    step = (
                        (0.001 if idle_ticks < 20 else 0.005)
                        if self._fast_poll
                        else (0.005 if idle_ticks < 10 else 0.01)
                    )
                    self._wake.wait(step)
            else:
                self._run_fallback(pipe)
        except (OSError, ValueError):
            pass
        finally:
            try:
                pipe.close()
            except OSError:
                pass
            if self._on_eof is not None:
                try:
                    self._on_eof()
                except Exception:
                    pass
            with self._cond:
                self._closed = True
                self._cycles += 1
                self._cond.notify_all()
            self._eof.set()

    def sync(self, wait=0.05):
        if self._thread is None or self._eof.is_set() or wait <= 0:
            return
        end = time.monotonic() + wait
        with self._cond:
            if self._closed:
                return
            self._sync_req += 1
            target = self._cycles + 1
            self._wake.set()
            while not self._closed and self._cycles < target:
                rem = end - time.monotonic()
                if rem <= 0:
                    break
                self._cond.wait(rem)

    def close(self, wait=0.15):
        if self._thread is None:
            return
        budget = max(0.0, float(wait))
        deadline = time.monotonic() + budget
        with self._cond:
            if not self._stopping:
                self._stopping = True
                self._close_deadline = deadline
            elif deadline < self._close_deadline:
                self._close_deadline = deadline
            self._wake.set()
        self._eof.wait(budget + 0.15)
        self._thread.join(0.1)

    def is_alive(self):
        return self._thread is not None and self._thread.is_alive()


class StderrBuffer:
    """Bounded, single-owner reader for child stderr with per-request sequence marks."""

    def __init__(self, pipe, maxlen=60, max_line=1024):
        self._pipe = pipe
        self._buf = deque(maxlen=maxlen)
        self._seq = 0
        self._lock = threading.Lock()
        self._max_line = max_line
        self._reader = PipeLineReader(
            pipe, self._append, max_line=max_line, fast_poll=False
        )
        self._thread = self._reader._thread

    def _append(self, text):
        cleaned = text.strip()
        if cleaned:
            with self._lock:
                self._seq += 1
                self._buf.append((self._seq, cleaned[: self._max_line]))

    def mark(self, wait=0.05):
        self._reader.sync(wait=wait)
        with self._lock:
            return self._seq

    def snapshot(self, wait=0.2, *, since=0):
        if wait > 0:
            self._reader.sync(wait=wait)
        with self._lock:
            return tuple(line for seq, line in self._buf if seq > since)

    def close(self, wait=0.15):
        self._reader.close(wait=wait)

    def is_alive(self):
        return self._reader.is_alive()


def safe_error_type(error):
    if error is None:
        return None
    name = error if isinstance(error, str) else type(error).__name__
    return name if name in ALLOWED_ERROR_TYPES else "Error"


_safe_error_type = safe_error_type


def attach(
    exc, *, program=None, exit_code=None, stderr=(), structured=(), error_type=None
):
    """Keep structured child failure details off str(exc) for private logging."""
    exc.log_program = program
    exc.log_exit_code = exit_code
    exc.log_stderr = tuple(stderr) if stderr else ()
    exc.log_structured = tuple(structured) if structured else ()
    if error_type is not None:
        exc.log_error_type = safe_error_type(error_type)
    return exc


def file_path(folder=None):
    return Path(folder if folder is not None else profiles.DATA) / NAME


def folder_of(db=None, fallback=None, started=False):
    """Resolve the active data folder without touching the real profile from unit tests."""
    if db is not None:
        try:
            row = db.execute("PRAGMA database_list").fetchone()
            if row and row[2]:
                return Path(row[2]).parent
        except Exception:
            pass
    target = Path(fallback if fallback is not None else profiles.DATA)
    default_data = profiles.HOME / "data"
    if not started and target == default_data:
        return None
    return target


def synapse_version():
    raw = (os.environ.get("SYNAPSE_VERSION") or "dev").strip()
    return raw if _VERSION_RE.fullmatch(raw) else "dev"


def _home_prefixes():
    prefixes = []
    for raw in (os.environ.get("USERPROFILE"),):
        if raw:
            norm = raw.replace("/", "\\").rstrip("\\").lower()
            if len(norm) >= 3:
                prefixes.append(norm)
    try:
        home = str(Path.home()).replace("/", "\\").rstrip("\\").lower()
        if len(home) >= 3 and home not in prefixes:
            prefixes.append(home)
    except (OSError, RuntimeError):
        pass
    return tuple(prefixes)


def _mentions_home(line, prefixes):
    lower = line.replace("/", "\\").lower()
    if "%userprofile%" in lower:
        return True
    for prefix in prefixes:
        idx = lower.find(prefix)
        while idx != -1:
            end = idx + len(prefix)
            if end == len(lower) or lower[end] in "\\/: \"')]>},;":
                return True
            idx = lower.find(prefix, idx + 1)
    return False


def _backend_tag(lower, program=None):
    if (
        "vulkan" in lower
        or "ggml_vk" in lower
        or "vk::" in lower
        or "vk_error" in lower
    ):
        return "vulkan"
    if "cuda" in lower or "cublas" in lower or "cudart" in lower:
        return "cuda"
    if "ggml" in lower:
        return "ggml"
    return "gpu"


def _is_harmless_or_echo(line, lower):
    if _PROMPT_ECHO_RE.match(line):
        return True
    if "failed to allocate pinned memory" in lower:
        return True
    if "failed to allocate" in lower and "using host copies" in lower:
        return True
    if "retrying" in lower and (
        "retrying with smaller batch size" in lower or _RETRYING_RE.search(line)
    ):
        return True
    return False


def _extract_line_facts(line, program, home_prefixes):
    if not isinstance(line, str) or not line.strip():
        return []
    lower = line.lower()
    if _is_harmless_or_echo(line, lower):
        return []

    is_llama = program == "llama-server"
    is_cli = program in CLI_PROGRAMS
    has_err_prefix = bool(_ERROR_PREFIX_RE.match(line))

    def _loc():
        in_home = _mentions_home(line, home_prefixes)
        return in_home, ("%USERPROFILE%" if in_home else "path omitted")

    vk_code = ""
    if "vk_error_" in lower:
        vk_code = next(
            (
                m.group(1)
                for m in _VK_CODE_RE.finditer(line)
                if m.group(1) in KNOWN_VK_CODES
            ),
            "",
        )
    cuda_code = ""
    if "cuda" in lower or "cublas" in lower:
        cuda_code = next(
            (
                m.group(1)
                for m in _CUDA_CODE_RE.finditer(line)
                if m.group(1) in KNOWN_CUDA_CODES
            ),
            "",
        )
    size_note = ""
    if "alloc" in lower:
        alloc = _ALLOC_SIZE_RE.search(line)
        if alloc:
            size_note = f"{alloc.group(1)} {alloc.group(2)}"

    if not is_cli:
        if (
            (
                "allocate" in lower
                and (
                    (
                        "ggml_backend_cpu_buffer_type_alloc_buffer" in lower
                        and "failed to allocate" in lower
                    )
                    or bool(_CPU_ALLOC_RE.search(line))
                    or (
                        "cannot allocate memory" in lower
                        and (is_llama or has_err_prefix)
                    )
                    or (
                        "failed to allocate" in lower
                        and ("host" in lower or "cpu" in lower)
                        and "pinned" not in lower
                    )
                )
            )
            or "std::bad_alloc" in lower
            or "out of host memory" in lower
            or vk_code == "VK_ERROR_OUT_OF_HOST_MEMORY"
        ):
            suffix = f" ({size_note})" if size_note else ""
            return [f"out of system memory{suffix}"]

        if (
            vk_code == "VK_ERROR_OUT_OF_DEVICE_MEMORY"
            or cuda_code
            in (
                "CUDA_ERROR_OUT_OF_MEMORY",
                "cudaErrorMemoryAllocation",
                "CUBLAS_STATUS_ALLOC_FAILED",
            )
            or "out of device memory" in lower
            or "vk::outofdevicememoryerror" in lower
            or "erroroutofdevicememory" in lower
            or (
                "ggml_vulkan" in lower
                and "device memory allocation" in lower
                and "failed" in lower
            )
            or (
                "cudamalloc" in lower
                and ("failed" in lower or "out of memory" in lower)
            )
            or ("allocate" in lower and bool(_GPU_ALLOC_RE.search(line)))
            or (
                "not enough " in lower
                and any(
                    p in lower
                    for p in (
                        "not enough vram",
                        "not enough video memory",
                        "not enough graphics memory",
                        "not enough device memory",
                    )
                )
            )
            or ("out of" in lower and bool(_GPU_OOM_PHRASE_RE.search(line)))
        ):
            backend = _backend_tag(lower, program)
            details = [x for x in (vk_code, cuda_code, size_note) if x]
            suffix = f" ({', '.join(details)})" if details else ""
            return [f"{backend}: out of graphics memory{suffix}"]

        if "kv" in lower and any(
            p in lower
            for p in (
                "failed to create kv cache",
                "failed to allocate kv cache",
                "cannot allocate kv cache",
                "unable to allocate kv cache",
                "llama_kv_cache_init: failed",
            )
        ):
            return ["context or KV cache allocation failed"]

        if vk_code == "VK_ERROR_DEVICE_LOST" or (
            "device lost" in lower and ("vulkan" in lower or "ggml_vk" in lower)
        ):
            return ["vulkan: graphics device lost"]

        if vk_code in (
            "VK_ERROR_INCOMPATIBLE_DRIVER",
            "VK_ERROR_INITIALIZATION_FAILED",
        ) or ("vkcreateinstance" in lower and "failed" in lower):
            code = f" ({vk_code})" if vk_code else ""
            return [f"vulkan: driver or backend initialisation failed{code}"]

        if "no cuda-capable device" in lower or cuda_code == "CUDA_ERROR_NO_DEVICE":
            return ["cuda: no compatible graphics device found"]

        if (
            "cuda driver version is insufficient" in lower
            or cuda_code == "CUDA_ERROR_COMPAT_NOT_SUPPORTED_ON_DEVICE"
        ):
            return ["cuda: graphics driver version is too old"]

        if ("cudagetdevicecount" in lower and "failed" in lower) or (
            "failed to load" in lower
            and any(k in lower for k in ("vulkan", "cuda", "cublas", "cudart"))
        ):
            return [f"{_backend_tag(lower, program)}: backend initialisation failed"]

        if "unknown model architecture" in lower:
            return ["gguf: unknown model architecture"]

        if "unknown tensor type" in lower or (
            "unsupported" in lower
            and any(k in lower for k in ("quant", "tensor type", "architecture"))
            and ("gguf" in lower or "llama" in lower or is_llama)
        ):
            return ["gguf: unsupported model architecture or tensor type"]

        if "gguf" in lower and ("not supported" in lower or "unsupported" in lower):
            return ["gguf: unsupported model format or version"]

        if "invalid magic" in lower or "not a gguf" in lower:
            in_home, loc = _loc()
            return [
                f"gguf: invalid magic bytes ({loc})"
                if in_home
                else "gguf: invalid magic bytes"
            ]

        if "unexpected eof" in lower or (
            "truncated" in lower
            and any(k in lower for k in ("gguf", "llama_model", "tensor"))
        ):
            in_home, loc = _loc()
            return [
                f"gguf: unexpected end of file ({loc})"
                if in_home
                else "gguf: unexpected end of file"
            ]

        if "tensor" in lower and (
            any(
                p in lower for p in ("missing tensor", "invalid tensor", "wrong tensor")
            )
            or (
                "not found" in lower
                and ("gguf" in lower or "llama" in lower or is_llama)
            )
        ):
            in_home, loc = _loc()
            return [
                f"gguf: missing or invalid tensor ({loc})"
                if in_home
                else "gguf: missing or invalid tensor"
            ]

        if (
            "checksum mismatch" in lower
            or (
                "corrupt" in lower
                and any(k in lower for k in ("gguf", "llama_model", "tensor"))
            )
            or (
                "gguf_init_from_file" in lower
                and "failed" in lower
                and "open" not in lower
            )
            or ("failed to read" in lower and "gguf" in lower)
        ):
            in_home, loc = _loc()
            return [
                f"gguf: model file damaged or unreadable ({loc})"
                if in_home
                else "gguf: model file damaged or unreadable"
            ]

    if (
        "the specified module could not be found" in lower
        or "cannot open shared object" in lower
        or "0xc0000135" in lower
    ):
        return ["missing runtime library (DLL)"]

    if any(p in lower for p in ("no space left on device", "enospc")) or (
        "disk full" in lower and has_err_prefix
    ):
        return ["no free disk space"]

    if (
        any(p in lower for p in ("eacces", "eperm"))
        or (
            any(p in lower for p in ("permission denied", "access is denied"))
            and bool(_ERRNO_OR_COLON_PERM_RE.search(line))
        )
    ) and not ("403" in lower and _HTTP_403_RE.search(line)):
        _, loc = _loc()
        return [f"file access denied ({loc})"]

    if (
        "enoent" in lower
        or (
            any(
                p in lower
                for p in (
                    "no such file or directory",
                    "cannot find the file",
                    "cannot find the path",
                )
            )
            and bool(_ERRNO_OR_COLON_ENOENT_RE.search(line))
        )
        or (
            any(p in lower for p in ("failed to open", "cannot open"))
            and any(k in lower for k in ("gguf", "gguf_init_from_file", "model file"))
        )
    ):
        _, loc = _loc()
        prefix = (
            "gguf: failed to open model file"
            if ("gguf" in lower or "model" in lower)
            else "failed to open file"
        )
        return [f"{prefix} ({loc})"]

    if not is_llama:
        has_401 = "401" in lower and bool(_HTTP_401_RE.search(line))
        if (
            (
                has_401
                and any(
                    k in lower
                    for k in (
                        "http",
                        "status",
                        "error",
                        "auth",
                        "token",
                        "login",
                        "unauth",
                        "api",
                    )
                )
            )
            or (
                _UNAUTH_WORD_RE.search(line)
                and any(
                    k in lower
                    for k in (
                        "http",
                        "status",
                        "error",
                        "auth",
                        "token",
                        "login",
                        "sign",
                        "account",
                        "access",
                        "failed",
                        "denied",
                        "401",
                        "api",
                    )
                )
            )
            or any(
                p in lower
                for p in (
                    "invalid_api_key",
                    "authentication_error",
                    "invalid_token",
                    "authentication failed",
                    "authentication error",
                    "authentication required",
                    "not logged in",
                    "login required",
                    "please log in",
                    "sign-in required",
                    "sign in required",
                    "credentials missing",
                    "credentials expired",
                    "invalid credentials",
                )
            )
            or (
                has_err_prefix
                and any(
                    p in lower
                    for p in (
                        "invalid api key",
                        "token expired",
                        "invalid token",
                        "session expired",
                    )
                )
            )
        ):
            code = " (HTTP 401)" if has_401 else ""
            return [f"auth: sign-in missing, invalid or expired{code}"]

        has_529 = "529" in lower and bool(_HTTP_529_RE.search(line))
        if "overloaded_error" in lower or (
            has_529
            and any(
                k in lower
                for k in ("http", "status", "error", "api", "overload", "request")
            )
        ):
            code = " (HTTP 529)" if has_529 else ""
            return [f"provider: overloaded{code}"]

        has_429 = "429" in lower and bool(_HTTP_429_RE.search(line))
        if (
            has_429
            and any(
                k in lower
                for k in (
                    "http",
                    "status",
                    "error",
                    "api",
                    "request",
                    "limit",
                    "retry",
                    "quota",
                )
            )
        ) or any(
            p in lower
            for p in (
                "rate_limit_error",
                "rate_limit_exceeded",
                "insufficient_quota",
                "resource_exhausted",
                "rate limit exceeded",
                "rate limit reached",
                "too many requests",
                "quota exceeded",
                "quota reached",
                "quota exhausted",
                "insufficient quota",
                "credit balance is too low",
                "usage limit reached",
                "usage limit exceeded",
                "plan limit reached",
                "plan limit exceeded",
            )
        ):
            code = " (HTTP 429)" if has_429 else ""
            return [f"quota: rate limit or quota reached{code}"]

        if any(
            p in lower
            for p in (
                "unknown option",
                "unrecognized option",
                "unexpected argument",
                "unknown flag",
                "unknown subcommand",
                "unrecognized subcommand",
                "invalid option",
            )
        ) and (has_err_prefix or bool(_QUOTED_ARG_RE.search(line))):
            matched_flag = next(
                (
                    m.group(1)
                    for m in _FLAG_TOKEN_RE.finditer(line)
                    if m.group(1) in KNOWN_FLAGS
                ),
                "",
            )
            if matched_flag:
                return [f"cli: unsupported option {matched_flag}"]
            return ["cli: unsupported command option"]

        if (
            ("unsupported" in lower and "protocol" in lower)
            or ("acp" in lower and "not supported" in lower)
        ) and (has_err_prefix or "version" in lower or "acp" in lower):
            return ["cli: unsupported protocol version"]

        if "model_not_found" in lower or (
            (has_err_prefix or "404" in lower)
            and (
                any(
                    p in lower
                    for p in (
                        "invalid model",
                        "unknown model",
                        "does not have access to model",
                    )
                )
                or ("model" in lower and "not found" in lower)
            )
        ):
            return ["cli: configured model not found or unavailable"]

        has_403 = "403" in lower and bool(_HTTP_403_RE.search(line))
        if (
            has_403
            and any(
                k in lower
                for k in (
                    "http",
                    "status",
                    "error",
                    "access",
                    "auth",
                    "forbidden",
                    "permission",
                    "denied",
                    "response",
                    "api",
                )
            )
        ) or (
            "forbidden" in lower
            and _FORBIDDEN_WORD_RE.search(line)
            and any(
                k in lower
                for k in (
                    "http",
                    "status",
                    "error",
                    "access",
                    "auth",
                    "permission",
                    "denied",
                    "account",
                    "request",
                    "response",
                    "api",
                    "failed",
                )
            )
        ):
            code = " (HTTP 403)" if has_403 else ""
            return [f"auth: access forbidden{code}"]

        if any(
            p in lower
            for p in (
                "certificate verify failed",
                "unable to verify the first certificate",
                "self-signed certificate in certificate chain",
                "self signed certificate in certificate chain",
                "certificate has expired",
                "unable_to_verify_leaf_signature",
                "depth_zero_self_signed_cert",
                "cert_has_expired",
                "err_tls_cert",
                "tls handshake failed",
                "tls handshake timeout",
                "ssl error:",
                "ssl_error_",
                "ssl:",
                "x509:",
            )
        ):
            return ["network: TLS certificate verification failed"]

        if "proxy" in lower and any(
            p in lower
            for p in (
                "proxy error",
                "proxy connect",
                "proxy connection",
                "proxy auth",
                "407",
                "econnrefused",
                "econnreset",
                "etimedout",
                "tunnel",
            )
        ):
            return ["network: proxy connection failed"]

        if "econnrefused" in lower or (
            "connection refused" in lower
            and (
                has_err_prefix
                or any(
                    k in lower for k in ("connect", "dial", "http", "socket", "failed")
                )
            )
        ):
            return ["network: connection refused (ECONNREFUSED)"]

        if (
            "econnreset" in lower
            or "connection reset by peer" in lower
            or (
                "connection reset" in lower
                and (
                    has_err_prefix
                    or any(k in lower for k in ("socket", "http", "read", "failed"))
                )
            )
        ):
            return ["network: connection reset (ECONNRESET)"]

        if any(
            p in lower
            for p in (
                "enotfound",
                "eai_again",
                "getaddrinfo",
                "could not resolve host",
            )
        ):
            return ["network: host resolution failed (DNS)"]

        if (
            "etimedout" in lower
            or "err_timed_out" in lower
            or (
                "timed out" in lower
                and any(
                    k in lower
                    for k in ("connection", "request", "socket", "http", "fetch")
                )
                and (has_err_prefix or not line.rstrip().endswith("?"))
            )
        ):
            return ["network: request timed out"]

        if any(
            p in lower
            for p in (
                "fetch failed",
                "network is unreachable",
                "enetunreach",
                "ehostunreach",
            )
        ) or ("network error" in lower and has_err_prefix):
            return ["network: provider unreachable"]

        http5 = (
            _HTTP_5XX_RE.search(line)
            if any(c in lower for c in ("500", "502", "503", "504"))
            else None
        )
        if http5 or (
            has_err_prefix
            and any(
                p in lower
                for p in (
                    "internal server error",
                    "bad gateway",
                    "service unavailable",
                    "gateway timeout",
                    "server_error",
                )
            )
        ):
            code = f" (HTTP {http5.group(1)})" if http5 else ""
            return [f"provider: server error{code}"]

    if any(
        p in lower
        for p in ("segmentation fault", "sigsegv", "access violation", "0xc0000005")
    ):
        return ["process crashed (access violation)"]

    if any(p in lower for p in ("illegal instruction", "sigill", "0xc000001d")):
        return ["process crashed (illegal instruction)"]

    if any(
        p in lower
        for p in ("sigabrt", "assertion failed", "abort trap", "ggml_assert(")
    ):
        return ["process aborted"]

    return []


def _extract_structured_cli_facts(text, program):
    if program not in CLI_PROGRAMS or not isinstance(text, str) or not text.strip():
        return []
    norm = text.strip().replace("\u2018", "'").replace("\u2019", "'")
    low = " ".join(norm.lower().split())
    if _PROMPT_ECHO_RE.match(norm):
        return []
    body = low[len("api error:") :].strip() if low.startswith("api error:") else low

    if body.startswith(
        (
            "not logged in",
            "login expired",
            "invalid api key",
            "failed to authenticate:",
            "authentication required",
            "authentication failed",
            "authentication error",
            "oauth token",
        )
    ):
        return ["auth: sign-in missing, invalid or expired"]
    if body.startswith(("401 ", "unexpected status 401")):
        return ["auth: sign-in missing, invalid or expired (HTTP 401)"]

    if body.startswith(("repeated 529", "529 ")):
        return ["provider: overloaded (HTTP 529)"]
    if body.startswith("request rejected (429)") and "temporary capacity" in body:
        return ["provider: overloaded (HTTP 429)"]
    if body.startswith(
        (
            "server is temporarily limiting requests",
            "selected model is at capacity",
            "we're currently experiencing high demand",
        )
    ):
        return ["provider: overloaded"]

    if body.startswith(
        (
            "you've hit your session limit",
            "you've hit your weekly limit",
            "you've hit your opus limit",
            "you've hit your monthly spend limit",
            "you've hit your usage limit",
            "credit balance is too low",
            "your workspace is out of credits",
            "rate limit exceeded",
            "quota exceeded",
        )
    ):
        return ["quota: rate limit or quota reached"]
    if body.startswith(("429 ", "exceeded retry limit, last status: 429")):
        return ["quota: rate limit or quota reached (HTTP 429)"]

    if body.startswith(
        (
            "your account does not have access",
            "to use codex with your chatgpt plan",
        )
    ):
        return ["auth: access forbidden"]
    if body.startswith("unexpected status 403"):
        return ["auth: access forbidden (HTTP 403)"]

    if (
        body.startswith("there's an issue with the selected model")
        or (body.startswith("claude ") and " is not available with " in body)
        or (body.startswith("unexpected status 404") and "model" in body)
        or (
            body.startswith("unexpected status 400")
            and "model is not supported" in body
        )
    ):
        return ["cli: configured model not found or unavailable"]

    if body.startswith(
        (
            "prompt is too long",
            "input is too long",
            "codex ran out of room in the model's context window",
        )
    ):
        return ["cli: prompt exceeds context window"]

    if body.startswith(
        (
            "ssl certificate verification failed",
            "unable to get local issuer certificate",
        )
    ):
        return ["network: TLS certificate verification failed"]
    if body.startswith("couldn't connect through your proxy"):
        return ["network: proxy connection failed"]
    if body.startswith("request timed out"):
        return ["network: request timed out"]
    if body.startswith("stream disconnected before completion"):
        return ["network: connection interrupted"]
    if body.startswith("unable to connect to api"):
        if "enotfound" in body:
            return ["network: host resolution failed (DNS)"]
        if "econnrefused" in body or "connectionrefused" in body:
            return ["network: connection refused (ECONNREFUSED)"]
        return ["network: provider unreachable"]
    if body.startswith("connection failed:"):
        return ["network: provider unreachable"]

    for code in ("500", "502", "503", "504"):
        if body.startswith((f"{code} ", f"unexpected status {code}")):
            return [f"provider: server error (HTTP {code})"]

    if body.startswith(
        (
            "error: unknown option",
            "error: unexpected argument",
            "error: unrecognized option",
            "unknown option",
            "unexpected argument",
            "unrecognized option",
        )
    ):
        matched_flag = next(
            (
                m.group(1)
                for m in _FLAG_TOKEN_RE.finditer(norm)
                if m.group(1) in KNOWN_FLAGS
            ),
            "",
        )
        if matched_flag:
            return [f"cli: unsupported option {matched_flag}"]
        return ["cli: unsupported command option"]

    if _ERROR_PREFIX_RE.match(norm):
        return _extract_line_facts(norm, program, _home_prefixes())
    return []


def sanitize_stderr(lines, program=None, exit_code=None, *, structured=()):
    """Extract only safe diagnostic facts from child stderr; never fall back to raw text."""
    home_prefixes = _home_prefixes()
    seen = []
    seen_set = set()
    omitted = 0
    for raw in structured or ():
        if not isinstance(raw, str) or not raw.strip():
            continue
        for fact in _extract_structured_cli_facts(raw, program):
            if fact not in seen_set:
                seen_set.add(fact)
                seen.append(fact)
    for raw in lines or ():
        if not isinstance(raw, str) or not raw.strip():
            continue
        matched = _extract_line_facts(raw, program, home_prefixes)
        if not matched:
            omitted += 1
            continue
        for fact in matched:
            if fact not in seen_set:
                seen_set.add(fact)
                seen.append(fact)
    if not seen and exit_code is not None:
        if exit_code in _DLL_MISSING_CODES:
            seen.append("missing runtime library (DLL)")
        elif exit_code in _ACCESS_VIOLATION_CODES:
            seen.append("process crashed (access violation)")
        elif exit_code in _ILLEGAL_INSTR_CODES:
            seen.append("process crashed (illegal instruction)")
    if omitted > 0:
        word = "line" if omitted == 1 else "lines"
        seen.append(f"({omitted} unrecognised stderr {word} omitted)")
    return seen[-MAX_STDERR_FACTS:]


def diagnose(program, exit_code=None, stderr=(), *, structured=(), fallback=None):
    """Return a plain-English cause when stderr makes it certain, else point to About details."""
    facts = sanitize_stderr(
        stderr, program=program, exit_code=exit_code, structured=structured
    )
    label = PROGRAM_LABELS.get(program, "The program")

    if program == "llama-server":
        if any("out of graphics memory" in f for f in facts):
            return (
                "Not enough graphics memory to load this model. Lower GPU layers or"
                " context window in Settings, or use a smaller model."
            )
        if any("context or KV cache" in f for f in facts):
            return (
                "Not enough memory for this context window. Lower Context window or"
                " GPU layers in Settings."
            )
        if any("out of system memory" in f for f in facts):
            return (
                "Not enough memory to load this model. Close other programs, lower"
                " the context window or use a smaller model."
            )
        if any("missing runtime library" in f for f in facts):
            return (
                "The llama.cpp backend could not start because a required library"
                " (DLL) is missing. Check your llama.cpp folder or switch between"
                " Vulkan and CUDA in Settings."
            )
        if any(
            k in f
            for f in facts
            for k in (
                "graphics device lost",
                "driver or backend initialisation failed",
                "no compatible graphics device",
                "driver version is too old",
                "backend initialisation failed",
            )
        ):
            return (
                "The graphics driver or llama.cpp backend could not start. Update"
                " your graphics driver or switch between Vulkan and CUDA in Settings."
            )
        if any(
            k in f
            for f in facts
            for k in (
                "unknown model architecture",
                "unsupported model architecture",
                "unsupported model format",
            )
        ):
            return (
                "This llama.cpp build does not support this model format or"
                " architecture. Update llama.cpp or choose another model."
            )
        if any(
            k in f
            for f in facts
            for k in (
                "invalid magic",
                "unexpected end of file",
                "missing or invalid tensor",
                "model file damaged",
            )
        ):
            return (
                "The model file appears damaged or incomplete. Download the GGUF"
                " file again and check it in Settings."
            )
        if any(k in f for f in facts for k in ("failed to open", "file access denied")):
            return (
                "Synapse could not read the model file. Check that the file exists"
                " and is readable in Settings."
            )
        if any("no free disk space" in f for f in facts):
            return "There is not enough free disk space to continue."
        return fallback or f"Model stopped unexpectedly. {DETAILS_HINT}"

    if program in CLI_PROGRAMS:
        if any("auth: sign-in" in f for f in facts):
            return (
                f"{label} sign-in is missing or expired. Sign in again in your"
                " terminal, then check sign-in in Settings."
            )
        if any("provider: overloaded" in f for f in facts):
            return f"{label}'s provider is temporarily overloaded. Try again shortly."
        if any("quota:" in f for f in facts):
            return (
                f"{label} reported a quota or rate limit. Check Usage or your"
                " provider account and try again later."
            )
        if any("cli: unsupported" in f for f in facts):
            return (
                f"{label} rejected Synapse's command options. Update {label} to a"
                " newer version and try again."
            )
        if any("cli: configured model" in f for f in facts):
            return (
                f"{label} does not recognise or allow the configured model. Check"
                " the CLI model in Settings."
            )
        if any("cli: prompt exceeds context window" in f for f in facts):
            return (
                f"{label} reported that the message is too long for the model's"
                " context window. Start a new conversation or shorten the message."
            )
        if any("auth: access forbidden" in f for f in facts):
            return (
                f"{label} refused access to the account or model. Check your"
                " account permissions and Settings."
            )
        if any("network: connection interrupted" in f for f in facts):
            return (
                f"Connection to {label}'s provider was interrupted before the"
                " reply finished. Try again."
            )
        if any("network:" in f for f in facts):
            return (
                f"{label} could not reach its provider. Check your internet"
                " connection, proxy or certificate settings."
            )
        if any("provider: server error" in f for f in facts):
            return (
                f"{label}'s provider returned a temporary server error. Try again"
                " shortly."
            )
        if any("missing runtime library" in f for f in facts):
            return f"{label} could not start because a required library is missing. Check your installation."
        return fallback or f"{label} stopped unexpectedly. {DETAILS_HINT}"

    return fallback or f"The request failed. {DETAILS_HINT}"


def _can_replace(path):
    if _K32 is None:
        return True
    handle = _K32.CreateFileW(str(path), 0x00010000, 0, None, 3, 0x80, None)
    if handle == _INVALID_HANDLE or not handle:
        return False
    _K32.CloseHandle(handle)
    return True


def _trim_and_append(path, line, max_bytes, keep_bytes):
    if len(line) > max_bytes:
        return False
    if not _can_replace(path):
        return False
    target_keep = min(keep_bytes, max_bytes)
    data = path.read_bytes()
    combined = data + line
    if len(combined) <= max_bytes:
        with path.open("ab") as out:
            if out.tell() + len(line) <= max_bytes:
                out.write(line)
                return True
    if len(combined) <= target_keep:
        kept = combined
    else:
        tail = combined[-target_keep:]
        cut = tail.find(b"\n")
        kept = tail[cut + 1 :] if cut != -1 and cut + 1 < len(tail) else b""
        if not kept or not kept.endswith(b"\n"):
            kept = line
    handle, part = tempfile.mkstemp(
        dir=path.parent, prefix=".synapse-log-", suffix=".part"
    )
    try:
        with os.fdopen(handle, "wb") as out:
            out.write(kept)
        os.replace(part, path)
        return True
    except OSError:
        return False
    finally:
        Path(part).unlink(missing_ok=True)


def record(
    request_op,
    duration_ms,
    outcome,
    *,
    error=None,
    program=None,
    exit_code=None,
    stderr=None,
    structured=None,
    folder=_DEFAULT,
    max_bytes=None,
    keep_bytes=None,
):
    """Append one safe log entry. Never raises to callers."""
    try:
        target = profiles.DATA if folder is _DEFAULT else folder
        if target is None:
            return
        limit = MAX_BYTES if max_bytes is None else max_bytes
        keep = KEEP_BYTES if keep_bytes is None else keep_bytes
        op = (
            request_op
            if isinstance(request_op, str) and request_op in ALLOWED_OPS
            else "unknown"
        )
        status = (
            outcome
            if isinstance(outcome, str) and outcome in ALLOWED_OUTCOMES
            else "error"
        )
        ms = (
            round(float(duration_ms), 1)
            if isinstance(duration_ms, (int, float))
            and not isinstance(duration_ms, bool)
            and math.isfinite(duration_ms)
            and duration_ms >= 0
            else 0.0
        )
        prog = program or getattr(error, "log_program", None)
        if not isinstance(prog, str) or prog not in ALLOWED_PROGRAMS:
            prog = None
        code = (
            exit_code
            if exit_code is not None
            else getattr(error, "log_exit_code", None)
        )
        if not isinstance(code, int) or isinstance(code, bool):
            code = None
        raw_err = stderr if stderr is not None else getattr(error, "log_stderr", None)
        raw_struct = (
            structured
            if structured is not None
            else getattr(error, "log_structured", None)
        )
        facts = (
            sanitize_stderr(
                raw_err, program=prog, exit_code=code, structured=raw_struct
            )
            if (raw_err or raw_struct or code is not None)
            else []
        )
        err_kind = getattr(error, "log_error_type", None) if error is not None else None
        entry = {
            "time": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "version": synapse_version(),
            "request": op,
            "duration_ms": ms,
            "outcome": status,
            "error_type": (
                safe_error_type(err_kind if err_kind is not None else error)
                if status == "error"
                else None
            ),
        }
        if prog is not None:
            entry["program"] = prog
        if code is not None:
            entry["exit_code"] = code
        if facts:
            entry["stderr"] = facts
        line = (
            json.dumps(entry, ensure_ascii=True, separators=(",", ":")) + "\n"
        ).encode("utf-8")
        if len(line) > limit:
            return
        path = file_path(target)
        with _LOCK:
            try:
                out = path.open("ab")
            except FileNotFoundError:
                path.parent.mkdir(parents=True, exist_ok=True)
                out = path.open("ab")
            need_trim = False
            with out:
                if out.tell() + len(line) <= limit:
                    out.write(line)
                else:
                    need_trim = True
            if need_trim:
                _trim_and_append(path, line, limit, keep)
    except Exception:
        pass


def _is_safe_fact(text):
    if not isinstance(text, str) or not text or len(text) > 140:
        return False
    if any(ord(ch) < 32 or ord(ch) > 126 for ch in text):
        return False
    if _OMITTED_RE.fullmatch(text):
        return True
    flag_match = _SAFE_CLI_FLAG_FACT_RE.fullmatch(text)
    if flag_match:
        return flag_match.group(1) in KNOWN_FLAGS
    oom_match = _GPU_OOM_FACT_RE.fullmatch(text)
    if oom_match:
        detail = oom_match.group(1)
        if detail is None:
            return True
        tokens = detail.split(", ")
        return 1 <= len(tokens) <= 3 and all(
            tok in KNOWN_VK_CODES
            or tok in KNOWN_CUDA_CODES
            or bool(_SIZE_TOKEN_RE.fullmatch(tok))
            for tok in tokens
        )
    vk_init = _VK_INIT_FACT_RE.fullmatch(text)
    if vk_init:
        detail = vk_init.group(1)
        return detail is None or detail in KNOWN_VK_CODES
    return any(pattern.fullmatch(text) for pattern in _SAFE_FACT_RES)


def _validate_entry(raw):
    if not isinstance(raw, dict):
        return None
    ts = raw.get("time")
    ver = raw.get("version")
    req = raw.get("request")
    outcome = raw.get("outcome")
    ms = raw.get("duration_ms")
    if (
        not isinstance(ts, str)
        or not _TIMESTAMP_RE.fullmatch(ts)
        or not isinstance(req, str)
        or (req not in ALLOWED_OPS and req != "unknown")
        or not isinstance(outcome, str)
        or outcome not in ALLOWED_OUTCOMES
        or not isinstance(ms, (int, float))
        or isinstance(ms, bool)
        or not math.isfinite(ms)
        or ms < 0
    ):
        return None
    safe_ver = (
        ver if (isinstance(ver, str) and _VERSION_RE.fullmatch(ver)) else "unknown"
    )
    err_type = raw.get("error_type")
    if err_type is not None:
        err_type = (
            err_type
            if (isinstance(err_type, str) and err_type in ALLOWED_ERROR_TYPES)
            else "Error"
        )
    prog = raw.get("program")
    if not isinstance(prog, str) or prog not in ALLOWED_PROGRAMS:
        prog = None
    code = raw.get("exit_code")
    if not isinstance(code, int) or isinstance(code, bool):
        code = None
    stderr_in = raw.get("stderr")
    facts = []
    if isinstance(stderr_in, list):
        for item in stderr_in[-MAX_STDERR_FACTS:]:
            if _is_safe_fact(item):
                facts.append(item)
    return {
        "time": ts,
        "version": safe_ver,
        "request": req,
        "duration_ms": round(float(ms), 1),
        "outcome": outcome,
        "error_type": err_type,
        "program": prog,
        "exit_code": code,
        "stderr": facts,
    }


def recent(folder=None, limit=MAX_REPORT_ENTRIES):
    """Read and re-validate the last safe entries from synapse.log."""
    path = file_path(folder)
    if not path.is_file():
        return []
    entries = deque(maxlen=limit)
    try:
        with path.open("rb") as inp:
            for raw_line in inp:
                try:
                    parsed = json.loads(raw_line.decode("utf-8", "strict"))
                    valid = _validate_entry(parsed)
                except Exception:
                    continue
                if valid is not None:
                    entries.append(valid)
    except OSError:
        return []
    return list(entries)


def _windows_version():
    if sys.platform != "win32":
        return "Non-Windows"
    v = sys.getwindowsversion()
    name = (
        "Windows 11"
        if (v.major == 10 and v.build >= 22000)
        else f"Windows {v.major}.{v.minor}"
    )
    arch = platform.machine()
    arch_part = f", {arch}" if arch in _ARCH_ALLOWED else ""
    return f"{name} ({v.major}.{v.minor}.{v.build}{arch_part})"


def _parse_llama_version(text):
    for line in (text or "").splitlines():
        m = _LLAMA_VER_LINE_RE.match(line)
        if m:
            token = (m.group(1) or m.group(2) or "").strip()
            if token and len(token) <= 32:
                return token
    return None


def _parse_cli_version(text):
    for line in (text or "").splitlines():
        m = _CLI_VER_LINE_RE.match(line)
        if m:
            return m.group(1)
    return None


def _llama_version(runtime_name):
    import inference

    exe = profiles.RUNTIMES[runtime_name] / "llama-server.exe"
    if not exe.is_file():
        return "not installed"
    try:
        r = subprocess.run(
            [exe, "--version"],
            cwd=exe.parent,
            env=inference.cleanenv(),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=4,
            creationflags=NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return "installed (version unavailable)"
    if r.returncode != 0:
        return "installed (version unavailable)"
    parsed = _parse_llama_version(r.stdout) or _parse_llama_version(r.stderr)
    return parsed or "installed (version unrecognised)"


def _cli_version(name, scratch_parent):
    import agents
    import inference

    try:
        exe = agents.binary(name)
    except ValueError:
        return "not installed"
    try:
        with tempfile.TemporaryDirectory(
            dir=scratch_parent
            if scratch_parent and Path(scratch_parent).is_dir()
            else None,
            ignore_cleanup_errors=True,
        ) as cwd:
            r = subprocess.run(
                [exe, "--version"],
                cwd=cwd,
                env=inference.cleanenv(),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=4,
                creationflags=NO_WINDOW,
            )
    except (OSError, subprocess.SubprocessError):
        return "installed (version unavailable)"
    if r.returncode != 0:
        return "installed (version unavailable)"
    parsed = _parse_cli_version(r.stdout)
    return parsed or "installed (version unrecognised)"


def _safe_gpu_label(raw):
    if not isinstance(raw, str):
        return None
    tokens = raw.strip().split()
    if not tokens or len(tokens) > 10:
        return None
    if tokens[0].lower() not in _GPU_VENDORS:
        return None
    for tok in tokens:
        if len(tok) > 24:
            return None
        if tok.lower() in _GPU_WORDS or _GPU_MODEL_RE.fullmatch(tok):
            continue
        return None
    label = " ".join(tokens)
    return label if len(label) <= 64 else None


def _safe_card(card):
    if not isinstance(card, dict):
        return None
    total = card.get("total")
    free = card.get("free")
    if (
        not isinstance(total, int)
        or isinstance(total, bool)
        or not isinstance(free, int)
        or isinstance(free, bool)
        or total < 0
        or free < 0
    ):
        return None
    label = _safe_gpu_label(card.get("name")) or "Graphics device"
    return f"{label} ({total:,} MiB total, {free:,} MiB free)"


def _graphics_lines():
    import fit

    lines = []
    any_installed = False
    for name in ("vulkan", "cuda"):
        exe = profiles.RUNTIMES[name] / "llama-server.exe"
        if not exe.is_file():
            continue
        any_installed = True
        with fit.probe:
            cards = fit.devices(name)
        label = name.upper() if name == "cuda" else name.title()
        if cards is None:
            lines.append(f"- {label}: unavailable")
        elif not cards:
            lines.append(f"- {label}: none reported")
        else:
            safe_cards = [c for c in (_safe_card(x) for x in cards) if c]
            if safe_cards:
                for item in safe_cards:
                    lines.append(f"- {label}: {item}")
            else:
                lines.append(f"- {label}: unavailable")
    if not any_installed:
        lines.append("- unavailable (llama.cpp not installed)")
    return lines


def _format_entry(entry):
    ver = "version=unknown" if entry["version"] == "unknown" else f"v{entry['version']}"
    parts = [
        entry["time"],
        ver,
        entry["request"],
        f"{entry['duration_ms']:g} ms",
        entry["outcome"],
    ]
    if entry["error_type"]:
        parts.append(entry["error_type"])
    prog_bits = []
    if entry["program"]:
        prog_bits.append(f"program={entry['program']}")
    if entry["exit_code"] is not None:
        prog_bits.append(f"exit={entry['exit_code']}")
    if prog_bits:
        parts.append(" ".join(prog_bits))
    if entry["stderr"]:
        parts.append("; ".join(entry["stderr"]))
    return "- " + " | ".join(parts)


def report(folder=None, *, limit=MAX_REPORT_ENTRIES, enabled_clis=()):
    """Build plain-text diagnostic details for About. Contains no raw fallback."""
    import inference

    target = Path(folder) if folder is not None else profiles.DATA
    allowed_clis = frozenset(
        name for name in (enabled_clis or ()) if name in CLI_PROGRAMS
    )
    try:
        total_ram, free_ram = inference.ram()
        mem_text = f"{total_ram:,} MiB total, {free_ram:,} MiB free"
    except OSError:
        mem_text = "unavailable"

    with ThreadPoolExecutor(max_workers=4) as pool:
        gpu_fut = pool.submit(_graphics_lines)
        vk_fut = pool.submit(_llama_version, "vulkan")
        cu_fut = pool.submit(_llama_version, "cuda")
        cli_futs = {
            name: pool.submit(_cli_version, name, target)
            for name in CLI_PROGRAMS
            if name in allowed_clis
        }
        gpu_lines = gpu_fut.result()
        vk_ver = vk_fut.result()
        cu_ver = cu_fut.result()
        cli_vers = {
            name: (cli_futs[name].result() if name in cli_futs else DISABLED_CLI_STATUS)
            for name in CLI_PROGRAMS
        }

    entries = recent(target, limit=limit)
    out = [
        f"Synapse: {synapse_version()}",
        f"Windows: {_windows_version()}",
        f"Memory: {mem_text}",
        "Graphics:",
        *gpu_lines,
        "llama.cpp:",
        f"- Vulkan: {vk_ver}",
        f"- CUDA: {cu_ver}",
        "CLIs:",
        f"- Codex: {cli_vers['codex']}",
        f"- Claude Code: {cli_vers['claude']}",
        f"- Antigravity: {cli_vers['antigravity']}",
        "",
    ]
    if entries:
        out.append(f"Recent log entries ({len(entries)}):")
        out.extend(_format_entry(e) for e in entries)
    else:
        out.append("Recent log entries: none")
    return "\n".join(out)


def respond(folder, send, enabled_clis=()):
    try:
        text = report(folder, enabled_clis=enabled_clis)
    except Exception:
        send("error", message="Could not collect bug report details. Try again.")
    else:
        send("done", text=text)
