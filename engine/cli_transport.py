import itertools
import json
import queue
import subprocess
import time

import log


def finish(steps):
    """Run a request to its end and return its result."""
    while True:
        try:
            next(steps)
        except StopIteration as end:
            return end.value


class CliProcess:
    def __init__(self, command, cwd, env, first_timeout, program=None):
        self.cwd = cwd
        self.first_timeout = first_timeout
        self.program = program
        self.stderr = None
        self._stdout_reader = None
        self.turn_seq = 0
        self._completed_turns = 0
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
            stderr=subprocess.PIPE,
            bufsize=0,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )

    def __enter__(self):
        self.stderr = log.StderrBuffer(self.process.stderr)
        self._stdout_reader = log.PipeLineReader(
            self.process.stdout,
            self.lines.put,
            max_line=None,
            fast_poll=True,
            on_eof=lambda: self.lines.put(None),
        )
        self.turn_seq = 0
        self._completed_turns = 0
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
                    try:
                        p.wait(3)
                    except subprocess.TimeoutExpired:
                        pass
        finally:
            if p.stdin is not None:
                try:
                    p.stdin.close()
                except OSError:
                    pass
            if self._stdout_reader is not None:
                self._stdout_reader.close(0.15)
            elif p.stdout is not None:
                try:
                    p.stdout.close()
                except OSError:
                    pass
            if self.stderr is not None:
                self.stderr.close(0.15)
            elif p.stderr is not None:
                try:
                    p.stderr.close()
                except OSError:
                    pass

    def _close_stdin(self):
        if self.process.stdin is not None:
            try:
                self.process.stdin.close()
            except OSError:
                pass

    def _write_stdin(self, text):
        self.process.stdin.write(text.encode("utf-8", "replace"))
        self.process.stdin.flush()

    def mark_turn(self):
        if (
            self.stderr is not None
            and self._completed_turns > 0
            and self.process.poll() is None
        ):
            self.turn_seq = self.stderr.mark(wait=0.05)

    def finish_turn(self):
        self._completed_turns += 1
        if self.stderr is not None:
            self.turn_seq = self.stderr.mark(wait=0.05)

    def failure(
        self,
        exc_type,
        fallback=None,
        *,
        extra=(),
        structured=(),
        rc=None,
        since=None,
        error_type=None,
    ):
        code = self.process.poll() if rc is None else rc
        mark = self.turn_seq if since is None else since
        lines = (
            self.stderr.snapshot(0.2 if code is not None else 0.05, since=mark)
            if self.stderr
            else ()
        )
        combined = (*lines, *(x for x in extra if isinstance(x, str) and x))
        struct_items = tuple(x for x in structured if isinstance(x, str) and x)
        msg = log.diagnose(
            self.program, code, combined, structured=struct_items, fallback=fallback
        )
        return log.attach(
            exc_type(msg),
            program=self.program,
            exit_code=code,
            stderr=combined,
            structured=struct_items,
            error_type=error_type,
        )

    def write_failure(self, cancel, exc, *, fallback=None):
        self.available = False
        self._close_stdin()
        if cancel.is_set():
            return None
        deadline = getattr(self, "deadline", time.monotonic() + self.first_timeout)
        wait_until = time.monotonic() + min(0.5, max(0.0, deadline - time.monotonic()))
        rc = self.process.poll()
        while rc is None and not cancel.is_set():
            left = wait_until - time.monotonic()
            if left <= 0:
                break
            cancel.wait(min(0.02, left))
            rc = self.process.poll()
        if cancel.is_set():
            return None
        if rc is not None:
            if self._stdout_reader is not None:
                self._stdout_reader.close(0.15)
            return self.failure(ValueError, rc=rc, fallback=fallback)
        label = log.PROGRAM_LABELS.get(self.program, "The CLI")
        return self.failure(
            ValueError,
            rc=None,
            fallback=f"{label} could not send the request to the CLI. {log.DETAILS_HINT}",
            error_type=log.safe_error_type(exc),
        )

    def receive(self, cancel):
        closing_stdout = False
        next_poll = time.monotonic()
        while not cancel.is_set():
            now = time.monotonic()
            if now > self.deadline:
                raise self.failure(
                    TimeoutError,
                    fallback=f"Provider timed out. {log.DETAILS_HINT}",
                )
            if not closing_stdout and now >= next_poll:
                next_poll = now + 0.05
                if self.process.poll() is not None:
                    closing_stdout = True
                    if self._stdout_reader is not None:
                        self._stdout_reader.close(0.15)
            try:
                line = self.lines.get(timeout=0.05)
            except queue.Empty:
                if not closing_stdout and self.process.poll() is not None:
                    closing_stdout = True
                    if self._stdout_reader is not None:
                        self._stdout_reader.close(0.15)
                continue
            if line is None:
                rc = self.process.poll()
                if rc is None:
                    wait_until = time.monotonic() + min(
                        3.0, max(0.0, self.deadline - time.monotonic())
                    )
                    while rc is None and not cancel.is_set():
                        left = wait_until - time.monotonic()
                        if left <= 0:
                            break
                        cancel.wait(min(0.02, left))
                        rc = self.process.poll()
                if cancel.is_set():
                    return
                if rc:
                    raise self.failure(ValueError, rc=rc)
                return
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if isinstance(event, dict):
                yield event

    def one_shot(self, prompt, cancel):
        if not cancel.is_set():
            self.mark_turn()
            self.deadline = time.monotonic() + self.first_timeout
            write_err = None
            try:
                self._write_stdin(prompt + "\n")
            except OSError as exc:
                self.available = False
                write_err = exc
            finally:
                self._close_stdin()
            yielded = False
            for event in self.receive(cancel):
                yielded = True
                yield event
            if write_err is not None and not yielded and not cancel.is_set():
                err = self.write_failure(cancel, write_err)
                if err is not None:
                    raise err

    def claude_turn(self, prompt, cancel):
        if cancel.is_set():
            return
        self.mark_turn()
        self.deadline = time.monotonic() + self.first_timeout
        message = {"type": "user", "message": {"role": "user", "content": prompt}}
        try:
            self._write_stdin(json.dumps(message) + "\n")
        except OSError as exc:
            err = self.write_failure(cancel, exc)
            if err is not None:
                raise err
            return
        for event in self.receive(cancel):
            yield event
            if event.get("type") == "result":
                self.finish_turn()
                return
        if not cancel.is_set():
            self.available = False
            rc = self.process.poll()
            raise self.failure(
                ValueError,
                rc=rc,
                fallback=(
                    f"Claude Code stopped before completing the turn. {log.DETAILS_HINT}"
                    if rc is not None
                    else f"Claude Code did not finish the turn. {log.DETAILS_HINT}"
                ),
            )

    def rpc(self, **fields):
        self._write_stdin(json.dumps({"jsonrpc": "2.0", **fields}) + "\n")

    def acp_request(self, method, params, cancel, session=None):
        if cancel.is_set():
            return
        request = next(self.ids)
        try:
            self.rpc(id=request, method=method, params=params)
        except OSError as exc:
            err = self.write_failure(cancel, exc)
            if err is not None:
                raise err
            return
        for event in self.receive(cancel):
            if "method" in event:
                if "id" in event:
                    try:
                        if event["method"] == "session/request_permission":
                            self.rpc(
                                id=event["id"],
                                result={"outcome": {"outcome": "cancelled"}},
                            )
                        else:
                            self.rpc(
                                id=event["id"],
                                error={"code": -32601, "message": "Unsupported"},
                            )
                    except OSError as exc:
                        err = self.write_failure(cancel, exc)
                        if err is not None:
                            raise err
                        return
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
                err = event.get("error")
                extra = (err.get("message"),) if isinstance(err, dict) else ()
                raise self.failure(
                    ValueError,
                    fallback=f"Antigravity rejected request. {log.DETAILS_HINT}",
                    structured=extra,
                )
            yield event
            return event["result"]
        if not cancel.is_set():
            self.available = False
            rc = self.process.poll()
            raise self.failure(
                ValueError,
                rc=rc,
                fallback=(
                    f"Antigravity stopped before completing the request. {log.DETAILS_HINT}"
                    if rc is not None
                    else f"Antigravity did not finish the request. {log.DETAILS_HINT}"
                ),
            )

    def acp_open(self, folder, cancel):
        """Start a fresh session. Returns its ID, or nothing if cancelled."""
        if not self.available:
            raise ValueError("Start a new CLI after an interrupted turn.")
        self.available = False
        self.mark_turn()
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
        self.mark_turn()
        self.deadline = time.monotonic() + self.first_timeout
        yield from self.acp_request(
            "session/prompt",
            {"sessionId": session, "prompt": [{"type": "text", "text": prompt}]},
            cancel,
            session,
        )
        self.available = not cancel.is_set()
        if self.available:
            self.finish_turn()
