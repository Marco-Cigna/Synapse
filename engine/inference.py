from collections import deque
import os, subprocess, threading, time, json, socket, secrets, ctypes, struct
from contextlib import contextmanager
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, build_opener, ProxyHandler
import log
from profiles import RUNTIMES


def ram():
    """Total and free physical memory in MiB."""
    buf = ctypes.create_string_buffer(64)
    buf[0] = 64
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(buf)):
        raise OSError("Memory check failed")
    return [n // 1048576 for n in struct.unpack_from("<QQ", buf, 8)]


def free_ram():
    return ram()[1]


# Memory always left for the rest of the PC. Smaller machines keep an eighth.
RESERVE = min(2100, ram()[0] // 8)
SLOW = "The model took too long to respond. Use a smaller model, or raise First token and Stalled response in Settings."
STILL_STOPPING = (
    "The previous local model is still stopping. Wait a moment and try again."
)


def shortage(free):
    return f"Stopped because only {free / 1024:.1f} GB of memory was free. Close other programs or use a smaller model."


def cleanenv(extra=""):
    allowed = f"SYSTEMROOT WINDIR USERPROFILE APPDATA LOCALAPPDATA PROGRAMDATA TEMP TMP SYSTEMDRIVE PATH HOMEDRIVE HOMEPATH PATHEXT COMSPEC USERNAME PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS {extra}"
    return {k: v for k, v in os.environ.items() if k.upper() in allowed.split()}


def _http_status(exc):
    if isinstance(exc, HTTPError):
        code = getattr(exc, "code", None)
        if isinstance(code, int) and not isinstance(code, bool) and 100 <= code <= 599:
            return code
    for candidate in (
        getattr(exc, "status_code", None),
        getattr(getattr(exc, "response", None), "status_code", None),
    ):
        if (
            isinstance(candidate, int)
            and not isinstance(candidate, bool)
            and 100 <= candidate <= 599
        ):
            return candidate
    return None


class _Exiting:
    def __init__(self, proc, stderr):
        self.proc = proc
        self.stderr = stderr
        self.done = threading.Event()
        self.confirmed = False


class Runtime:
    def __init__(self):
        self.lock = threading.RLock()
        self.proc = None
        self.stderr = None
        self._exiting = None
        self._active_tokens = set()
        self._stopped_procs = deque(maxlen=16)
        self.signature = None
        self.last = 0
        self.idle = 900
        self.label = ""
        self.client = build_opener(ProxyHandler({}))

    def begin_activity(self):
        token = object()
        with self.lock:
            self._active_tokens.add(token)
        return token

    def end_activity(self, token):
        if token is None:
            return
        with self.lock:
            self._active_tokens.discard(token)

    def _was_stopped(self, proc):
        if proc is None:
            return False
        with self.lock:
            return any(p is proc for p in self._stopped_procs)

    def _reap_exiting_locked(self):
        exiting = self._exiting
        if exiting is None:
            return None
        if exiting.confirmed:
            self._exiting = None
            return None
        if exiting.done.is_set():
            try:
                ended = exiting.proc is None or exiting.proc.poll() is not None
            except OSError:
                ended = False
            if ended:
                exiting.confirmed = True
                self._exiting = None
                return None
        return exiting

    def _detach_locked(
        self,
        *,
        expected_proc=None,
        require_inactive=False,
        expected_last=None,
        watch_done=None,
    ):
        if watch_done is not None and watch_done.is_set():
            return None
        if require_inactive and self._active_tokens:
            return None
        if expected_last is not None and self.last != expected_last:
            return None
        proc = self.proc
        if proc is None:
            return None
        if expected_proc is not None and proc is not expected_proc:
            return None
        stderr = self.stderr
        self._stopped_procs.append(proc)
        self.proc = None
        self.stderr = None
        self.label = ""
        self.signature = None
        exiting = _Exiting(proc, stderr)
        self._exiting = exiting
        return exiting

    def _cleanup_exiting(self, exiting):
        proc = exiting.proc
        confirmed = False
        try:
            if proc is None:
                confirmed = True
            else:
                try:
                    if proc.poll() is not None:
                        confirmed = True
                    else:
                        proc.terminate()
                        try:
                            proc.wait(4)
                            confirmed = True
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            try:
                                proc.wait(2)
                                confirmed = True
                            except subprocess.TimeoutExpired:
                                confirmed = proc.poll() is not None
                except OSError:
                    try:
                        confirmed = proc.poll() is not None
                    except OSError:
                        confirmed = False
        finally:
            with self.lock:
                stderr = exiting.stderr
                exiting.stderr = None
            if stderr is not None:
                try:
                    stderr.close(0.15)
                except Exception:
                    pass
            elif proc is not None and getattr(proc, "stderr", None) is not None:
                try:
                    proc.stderr.close()
                except OSError:
                    pass
            with self.lock:
                exiting.confirmed = confirmed
                if confirmed and self._exiting is exiting:
                    self._exiting = None
                exiting.done.set()

    def stop(
        self,
        *,
        wait=True,
        expected_proc=None,
        require_inactive=False,
        expected_last=None,
        watch_done=None,
    ):
        with self.lock:
            exiting = self._detach_locked(
                expected_proc=expected_proc,
                require_inactive=require_inactive,
                expected_last=expected_last,
                watch_done=watch_done,
            )
        if exiting is None:
            return False
        if wait:
            self._cleanup_exiting(exiting)
        else:
            threading.Thread(
                target=self._cleanup_exiting, args=(exiting,), daemon=True
            ).start()
        return True

    def _wait_for_exiting(self, cancel, timeout=6.0):
        deadline = time.monotonic() + timeout
        while True:
            if cancel.is_set():
                raise InterruptedError()
            with self.lock:
                exiting = self._reap_exiting_locked()
                if exiting is None:
                    return
                if exiting.done.is_set():
                    break
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            cancel.wait(min(0.05, rem))
        if cancel.is_set():
            raise InterruptedError()
        with self.lock:
            if self._reap_exiting_locked() is None:
                return
        raise RuntimeError(STILL_STOPPING)

    def loaded(self):
        with self.lock:
            proc, label = self.proc, self.label
        return label if proc and proc.poll() is None else ""

    def maintenance(self):
        with self.lock:
            if self._active_tokens:
                return
            proc, last, idle = self.proc, self.last, self.idle
        if not proc:
            return
        idle_due = time.monotonic() - last > idle
        low_mem = False if idle_due else (free_ram() < RESERVE)
        if not (idle_due or low_mem):
            return
        with self.lock:
            if self._active_tokens or self.proc is not proc or self.last != last:
                return
            still_due = (time.monotonic() - self.last > self.idle) or (
                low_mem and free_ram() < RESERVE
            )
            if not still_due:
                return
            exiting = self._detach_locked(
                expected_proc=proc, require_inactive=True, expected_last=last
            )
        if exiting is not None:
            self._cleanup_exiting(exiting)

    def call(self, endpoint, body=None):
        r = Request(
            self.base + endpoint,
            data=json.dumps(body).encode() if body else None,
            headers={
                "Authorization": "Bearer " + self.key,
                "Content-Type": "application/json",
            },
        )
        # Tokenising a full window can outlast a health check on a busy CPU.
        with self.client.open(r, timeout=20 if body else 4) as resp:
            return json.load(resp)

    def load(self, m, send, cancel):
        f = Path(m.path)
        if not f.is_file():
            raise ValueError(f"Choose a model file for {m.label} in Settings.")
        with f.open("rb") as file:
            if file.read(4) != b"GGUF":
                raise ValueError("Invalid GGUF file")
        signature = (
            m.path,
            f.stat().st_mtime_ns,
            m.runtime,
            m.context,
            m.layers,
            m.threads,
            m.batchThreads,
            m.flash,
            m.kv,
            m.cacheMiB,
        )
        token = self.begin_activity()
        try:
            with self.lock:
                if (
                    signature == self.signature
                    and self.proc is not None
                    and self.proc.poll() is None
                ):
                    return
                exiting = self._detach_locked()
            if exiting is not None:
                threading.Thread(
                    target=self._cleanup_exiting, args=(exiting,), daemon=True
                ).start()
            self._wait_for_exiting(cancel)
            size = f.stat().st_size // 1048576 + 600
            needed, free = min(13000, max(size, RESERVE + min(2900, size))), free_ram()
            if free < needed:
                raise ValueError(
                    f"{m.label} needs {needed / 1024:.1f} GB of free memory to load and {free / 1024:.1f} GB is free. Close other programs or use a smaller model."
                )
            exe = RUNTIMES[m.runtime] / "llama-server.exe"
            if not exe.exists():
                raise ValueError(
                    f"llama-server.exe is not in {exe.parent}. Install a llama.cpp build there or select another backend in Settings."
                )
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            self.base = f"http://127.0.0.1:{port}"
            self.key = secrets.token_urlsafe(32)
            args = [
                exe,
                "--offline",
                "--no-agent",
                "--no-webui",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "-m",
                f,
                "--alias",
                "synapse",
                *(["-ngl", str(m.layers), "--fit", "off"] if m.layers >= 0 else []),
                *(["-t", str(m.threads)] if m.threads else []),
                *(["-tb", str(m.batchThreads)] if m.batchThreads else []),
                "-np",
                "1",
                "-c",
                str(m.context),
                "--cache-ram",
                str(m.cacheMiB),
                "-fa",
                m.flash,
                "-ctk",
                m.kv,
                "-ctv",
                m.kv,
                "--load-mode",
                "none",
                "--no-repack",
                "--no-warmup",
                "-b",
                "128",
                "-ub",
                "64",
            ]
            send(
                "phase",
                label=f"Loading {m.label} · {f.stat().st_size / 1e9:.1f} GB · {m.runtime.upper()}",
            )
            with self.lock:
                if cancel.is_set():
                    raise InterruptedError()
                if self.proc is not None or self._reap_exiting_locked() is not None:
                    raise RuntimeError(STILL_STOPPING)
                proc = subprocess.Popen(
                    args,
                    cwd=exe.parent,
                    env={**cleanenv(), "LLAMA_API_KEY": self.key},
                    creationflags=subprocess.CREATE_NO_WINDOW
                    | subprocess.BELOW_NORMAL_PRIORITY_CLASS,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    bufsize=0,
                )
                self.proc = proc
                self.stderr = None
            stderr = None
            start = time.monotonic()
            try:
                stderr = log.StderrBuffer(proc.stderr)
                orphan = None
                with self.lock:
                    if self.proc is proc:
                        self.stderr = stderr
                    elif (
                        self._exiting is not None
                        and self._exiting.proc is proc
                        and self._exiting.stderr is None
                        and not self._exiting.done.is_set()
                    ):
                        self._exiting.stderr = stderr
                    else:
                        orphan = stderr
                if orphan is not None:
                    orphan.close(0.15)
                while not cancel.wait(0.25):
                    if self.proc is not proc or proc.poll() is not None:
                        if self._was_stopped(proc):
                            if cancel.is_set():
                                raise InterruptedError()
                            raise RuntimeError(
                                f"Model stopped before loading finished. {log.DETAILS_HINT}"
                            )
                        rc = proc.poll()
                        lines = stderr.snapshot(0.2)
                        raise log.attach(
                            RuntimeError(log.diagnose("llama-server", rc, lines)),
                            program="llama-server",
                            exit_code=rc,
                            stderr=lines,
                        )
                    if time.monotonic() - start > 160:
                        lines = stderr.snapshot(0.2)
                        raise log.attach(
                            TimeoutError(
                                log.diagnose(
                                    "llama-server",
                                    None,
                                    lines,
                                    fallback=f"Model startup took too long. {log.DETAILS_HINT}",
                                )
                            ),
                            program="llama-server",
                            stderr=lines,
                        )
                    free = free_ram()
                    if free < RESERVE:
                        raise MemoryError(shortage(free))
                    try:
                        if self.call("/health").get("status") == "ok":
                            break
                    except OSError:
                        continue
                if cancel.is_set():
                    raise InterruptedError()
                meta = self.call("/v1/models")["data"][0].get("meta") or {}
                self.trained = meta.get("n_ctx_train") or 0
                self.window = self.call("/props")["default_generation_settings"][
                    "n_ctx"
                ]
                with self.lock:
                    if self.proc is not proc:
                        raise InterruptedError()
                    self.label = m.label
                    self.signature = signature
                    self.last = time.monotonic()
            except BaseException:
                with self.lock:
                    exiting = self._detach_locked(expected_proc=proc)
                    close_extra = (
                        stderr
                        if exiting is None
                        and stderr is not None
                        and (
                            self._exiting is None or self._exiting.stderr is not stderr
                        )
                        else None
                    )
                if exiting is not None:
                    if exiting.stderr is None and stderr is not None:
                        exiting.stderr = stderr
                    self._cleanup_exiting(exiting)
                elif close_extra is not None:
                    close_extra.close(0.15)
                raise
        finally:
            self.end_activity(token)

    @contextmanager
    def watch(self, turn):
        """Unload the model if memory runs out, a deadline passes or a stop is ignored."""
        failed = []
        done = threading.Event()
        token = self.begin_activity()
        with self.lock:
            proc = self.proc
            stderr = self.stderr
        start_seq = stderr.mark(wait=0.05) if stderr is not None else 0

        def _guard_stop(reason=None):
            with self.lock:
                if done.is_set():
                    return
                if proc is not None and self.proc is not proc:
                    return
                if reason is not None:
                    failed.append(reason)
                use_override = proc is None or "stop" in self.__dict__
                exiting = (
                    None
                    if use_override
                    else self._detach_locked(expected_proc=proc, watch_done=done)
                )
            if use_override:
                self.stop()
            elif exiting is not None:
                self._cleanup_exiting(exiting)

        def guard():
            while not done.wait(0.25):
                free = free_ram()
                if free < RESERVE or time.monotonic() > turn.deadline:
                    _guard_stop(shortage(free) if free < RESERVE else SLOW)
                    return
                if turn.cancel.is_set() and not done.wait(3):
                    _guard_stop()
                    return

        monitor = threading.Thread(target=guard, daemon=True)
        monitor.start()
        try:
            yield
        except Exception as e:
            if failed:
                raise RuntimeError(failed[0]) from None
            if turn.cancel.is_set():
                raise InterruptedError() from None
            if isinstance(e, ValueError):
                raise
            err_name = log.safe_error_type(e)
            status = _http_status(e)
            rc = None
            if proc is not None and not self._was_stopped(proc):
                rc = proc.poll()
                if rc is None and status is None:
                    budget = min(1.0, max(0.0, turn.deadline - time.monotonic()))
                    wait_until = time.monotonic() + budget
                    while rc is None and not failed and not turn.cancel.is_set():
                        if self._was_stopped(proc):
                            break
                        left = wait_until - time.monotonic()
                        if left <= 0:
                            break
                        if turn.cancel.wait(min(0.025, left)):
                            break
                        rc = proc.poll()
            if failed:
                raise RuntimeError(failed[0]) from None
            if turn.cancel.is_set():
                raise InterruptedError() from None
            if proc is not None and self._was_stopped(proc):
                rc = None
            if rc is not None:
                drain_wait = min(0.2, max(0.0, turn.deadline - time.monotonic()))
                lines = (
                    stderr.snapshot(drain_wait, since=start_seq)
                    if stderr is not None
                    else ()
                )
                msg = log.diagnose("llama-server", rc, lines)
                raise log.attach(
                    RuntimeError(msg),
                    program="llama-server",
                    exit_code=rc,
                    stderr=lines,
                    error_type=err_name,
                ) from None
            drain_wait = min(0.02, max(0.0, turn.deadline - time.monotonic()))
            lines = (
                stderr.snapshot(drain_wait, since=start_seq)
                if stderr is not None
                else ()
            )
            detail = f"{err_name}, HTTP {status}" if status is not None else err_name
            msg = f"Local inference failed ({detail}). {log.DETAILS_HINT}"
            raise log.attach(
                RuntimeError(msg),
                program="llama-server",
                stderr=lines,
                error_type=err_name,
            ) from None
        finally:
            with self.lock:
                done.set()
                self.last = time.monotonic()
            monitor.join(2)
            self.end_activity(token)
