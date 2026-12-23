import itertools
import json
import queue
import subprocess
import threading
import time


def finish(steps):
    """Run a request to its end and return its result."""
    while True:
        try:
            next(steps)
        except StopIteration as end:
            return end.value


class CliProcess:
    def __init__(self, command, cwd, env, first_timeout):
        self.cwd = cwd
        self.first_timeout = first_timeout
        self.lines = queue.Queue()
        self.ids = itertools.count(1)
        self.sessions = set()
        self.available = True
        self.process = subprocess.Popen(
            command,
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
            text=True,
            encoding="utf8",
            errors="replace",
        )

    def __enter__(self):
        threading.Thread(target=self.collect, daemon=True).start()
        return self

    def __exit__(self, *_):
        p = self.process
        try:
            if p.poll() is None:
                try:
                    subprocess.run(
                        ["taskkill", "/T", "/F", "/PID", str(p.pid)],
                        capture_output=True,
                        creationflags=subprocess.CREATE_NO_WINDOW,
                        timeout=6,
                    )
                except (OSError, subprocess.TimeoutExpired):
                    pass
                finally:
                    if p.poll() is None:
                        p.kill()
                    p.wait(3)
        finally:
            try:
                p.stdin.close()
            except BrokenPipeError:
                pass
            p.stdout.close()

    def collect(self):
        try:
            for line in self.process.stdout:
                self.lines.put(line)
        finally:
            self.lines.put(None)

    def receive(self, cancel):
        while not cancel.is_set():
            if time.monotonic() > self.deadline:
                raise TimeoutError(
                    "Provider timed out. Check quota, connection and login."
                )
            try:
                line = self.lines.get(timeout=0.15)
            except queue.Empty:
                continue
            if line is None:
                if self.process.wait(3):
                    raise ValueError(
                        "CLI stopped unexpectedly. Check installed version and login."
                    )
                return
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict):
                yield event

    def one_shot(self, prompt, cancel):
        if not cancel.is_set():
            self.deadline = time.monotonic() + self.first_timeout
            self.process.stdin.write(prompt + "\n")
            self.process.stdin.close()
            yield from self.receive(cancel)

    def claude_turn(self, prompt, cancel):
        if cancel.is_set():
            return
        self.deadline = time.monotonic() + self.first_timeout
        message = {"type": "user", "message": {"role": "user", "content": prompt}}
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()
        for event in self.receive(cancel):
            yield event
            if event.get("type") == "result":
                return
        if not cancel.is_set():
            raise ValueError("Claude Code stopped before completing the turn.")

    def rpc(self, **fields):
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", **fields}) + "\n")
        self.process.stdin.flush()

    def acp_request(self, method, params, cancel, session=None):
        if cancel.is_set():
            return
        request = next(self.ids)
        self.rpc(id=request, method=method, params=params)
        for event in self.receive(cancel):
            if "method" in event:
                if "id" in event:
                    if event["method"] == "session/request_permission":
                        self.rpc(
                            id=event["id"], result={"outcome": {"outcome": "cancelled"}}
                        )
                    else:
                        self.rpc(
                            id=event["id"],
                            error={"code": -32601, "message": "Unsupported"},
                        )
                elif session and event["method"] == "session/update":
                    source = event.get("params", {}).get("sessionId")
                    if source == session or (
                        source is None and len(self.sessions) == 1
                    ):
                        yield event
                continue
            if event.get("id") != request:
                continue
            if "error" in event or not isinstance(event.get("result"), dict):
                raise ValueError("Antigravity rejected request. Verify ACP support.")
            yield event
            return event["result"]
        if not cancel.is_set():
            raise ValueError("Antigravity stopped before completing the request.")

    def acp_open(self, folder, cancel):
        """Start a fresh session. Returns its ID, or nothing if cancelled."""
        if not self.available:
            raise ValueError("Start a new CLI after an interrupted turn.")
        self.available = False
        self.deadline = time.monotonic() + self.first_timeout
        if not self.sessions:
            hello = {"protocolVersion": 1, "clientCapabilities": {}}
            finish(self.acp_request("initialize", hello, cancel))
        result = finish(
            self.acp_request("session/new", {"cwd": folder, "mcpServers": []}, cancel)
        )
        if cancel.is_set():
            return None
        session = result.get("sessionId")
        if not isinstance(session, str) or not session or session in self.sessions:
            raise ValueError("Antigravity did not create a fresh session.")
        self.sessions.add(session)
        self.available = True
        return session

    def acp_turn(self, session, prompt, cancel):
        self.available = False
        self.deadline = time.monotonic() + self.first_timeout
        yield from self.acp_request(
            "session/prompt",
            {"sessionId": session, "prompt": [{"type": "text", "text": prompt}]},
            cancel,
            session,
        )
        self.available = not cancel.is_set()
