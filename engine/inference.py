import os, subprocess, threading, time, json, socket, secrets, ctypes, struct
from pathlib import Path
from urllib.request import Request, build_opener, ProxyHandler
from context import State, Turn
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


def shortage(free):
    return f"Stopped because only {free / 1024:.1f} GB of memory was free. Close other programs or use a smaller model."


def cleanenv(extra=""):
    allowed = f"SYSTEMROOT WINDIR USERPROFILE APPDATA LOCALAPPDATA PROGRAMDATA TEMP TMP SYSTEMDRIVE PATH HOMEDRIVE HOMEPATH PATHEXT COMSPEC USERNAME PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS {extra}"
    return {k: v for k, v in os.environ.items() if k.upper() in allowed.split()}


class Runtime:
    def __init__(self):
        self.lock = threading.RLock()
        self.proc = None
        self.signature = None
        self.last = 0
        self.idle = 900
        self.label = ""
        self.client = build_opener(ProxyHandler({}))

    def stop(self):
        with self.lock:
            if self.proc and self.proc.poll() is None:
                self.proc.terminate()
                self.proc.wait(4)
            self.proc = None
            self.label = ""
            self.signature = None

    def loaded(self):
        return self.label if self.proc and self.proc.poll() is None else ""

    def maintenance(self):
        if self.proc and (
            time.monotonic() - self.last > self.idle or free_ram() < RESERVE
        ):
            self.stop()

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
        if signature == self.signature and self.loaded():
            return
        self.stop()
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
            # A set layer count is used as it is. Automatic keeps 1 GiB of VRAM free.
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
            self.proc = subprocess.Popen(
                args,
                cwd=exe.parent,
                env={**cleanenv(), "LLAMA_API_KEY": self.key},
                creationflags=subprocess.CREATE_NO_WINDOW
                | subprocess.BELOW_NORMAL_PRIORITY_CLASS,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        start = time.monotonic()
        try:
            while not cancel.wait(0.25):
                if not self.proc or self.proc.poll() != None:
                    raise RuntimeError(
                        "Model exited. Check memory, GGUF and GPU settings."
                    )
                if time.monotonic() - start > 160:
                    raise TimeoutError("Model startup took too long")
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
            # The server may cap the requested window at what the model supports.
            meta = self.call("/v1/models")["data"][0].get("meta") or {}
            self.trained = meta.get("n_ctx_train") or 0
            self.window = self.call("/props")["default_generation_settings"]["n_ctx"]
            self.label = m.label
            self.signature = signature
        except BaseException:
            self.stop()
            raise

    def generate(self, m, cfg, job, stats, send, cancel):
        from langgraph.graph import StateGraph, START, END

        self.load(m, send, cancel)
        self.idle = cfg.idleMinutes * 60
        turn = Turn(self, m, cfg, job, stats, send, cancel)
        failed = []
        done = threading.Event()

        def guard():
            while not done.wait(0.25):
                free = free_ram()
                if free < RESERVE or time.monotonic() > turn.deadline:
                    failed.append(shortage(free) if free < RESERVE else SLOW)
                    self.stop()
                    return
                # A stopped reply ends at its next token and keeps the model loaded.
                # Unload only when the server is too busy to notice.
                if cancel.is_set() and not done.wait(3):
                    self.stop()
                    return

        monitor = threading.Thread(target=guard, daemon=True)
        monitor.start()
        try:
            graph = StateGraph(State)
            graph.add_node("fit", turn.fit)
            graph.add_node("answer", turn.answer)
            graph.add_edge(START, "fit")
            graph.add_conditional_edges(
                "fit", lambda _: END if job["manual"] else "answer"
            )
            graph.add_edge("answer", END)
            graph.compile().invoke(
                {"messages": job["messages"], "notes": job["notes"], "size": 0}
            )
        except Exception as e:
            if failed:
                raise RuntimeError(failed[0]) from None
            if cancel.is_set():
                raise InterruptedError() from None
            if isinstance(e, ValueError):
                raise
            raise RuntimeError(
                f"Local inference failed ({type(e).__name__}). Check runtime settings and try again."
            ) from None
        finally:
            done.set()
            monitor.join(2)
            self.last = time.monotonic()
