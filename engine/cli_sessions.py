import hashlib
import threading
import time
from contextlib import ExitStack, contextmanager

from usage import COUNTS

FRESH = 300  # Seconds that a sign-in check made while typing stays valid.


class Sessions:
    """Holds at most one idle CLI. It can get ready before its next message arrives."""

    def __init__(self):
        self.lock = threading.Lock()
        self.cached = None
        self.generation = 0

    def clear(self, *, expired_only=False):
        with self.lock:
            if expired_only:
                if not self.cached or self.cached.healthy():
                    return
            else:
                self.generation += 1
            old, self.cached = self.cached, None
        if old:
            old.close()

    def prepare(self, key, idle, work, *, continuing=False):
        """Run `work` in the background, on the idle CLI if it suits the message or on a new one."""
        with self.lock:
            slot, old = self.cached, None
            if not (
                slot
                and slot.key == key
                and slot.healthy()
                and (continuing or slot.transcript is None)
            ):
                slot, old = Session(key), slot
            elif slot.preparing() or slot.prepared():
                return
            slot.expires = time.monotonic() + idle
            slot.worker = threading.Thread(
                target=slot.prepare, args=(work, old), daemon=True
            )
            slot.worker.start()
            self.cached = slot

    @contextmanager
    def acquire(self, key, idle, history, cancel):
        with self.lock:
            generation = self.generation
            slot, self.cached = self.cached, None
        if slot and slot.key == key:
            slot.settle(cancel)
        if slot and not (
            key and key == slot.key and slot.healthy() and slot.matches(history)
        ):
            slot.close()
            slot = None
        slot = slot or Session(key)
        try:
            yield slot
            if key and slot.process and slot.process.available and not cancel.is_set():
                with self.lock:
                    if self.generation == generation:
                        slot.expires = time.monotonic() + idle
                        self.cached = slot
                        slot = None
        finally:
            if slot:
                slot.close()


class Session(ExitStack):
    def __init__(self, key):
        super().__init__()
        self.key = key
        self.process = None
        self.expires = 0
        self.transcript = None
        self.totals = {}
        self.next = None
        self.worker = None
        self.ready_at = None
        self.failed = False
        self.abort = threading.Event()

    def prepare(self, work, old):
        try:
            if old:
                old.close()
            work(self)
            self.ready_at = time.monotonic()
        except Exception:
            # The message itself repeats the step that failed and reports why.
            self.failed = True
        finally:
            if self.abort.is_set():
                super().close()

    def preparing(self):
        return self.worker is not None and self.worker.is_alive()

    def prepared(self):
        return self.ready_at is not None and time.monotonic() - self.ready_at < FRESH

    def settle(self, cancel):
        while self.preparing() and not cancel.is_set():
            self.worker.join(0.05)

    def close(self):
        self.abort.set()
        if self.preparing():
            self.worker.join(2)
        # A worker that is still busy closes what it started when it ends.
        if not self.preparing():
            super().close()

    def healthy(self):
        if self.failed or time.monotonic() >= self.expires:
            return False
        return self.preparing() or (
            self.process is not None and self.process.process.poll() is None
        )

    def matches(self, history):
        if self.transcript is None:
            return True
        return (
            history is not None
            and hashlib.sha256(history.encode()).digest() == self.transcript
        )

    def remember(self, history, message, reply):
        previous = history or "Earlier in this conversation:"
        transcript = f"{previous}\n\nUser: {message}\n\nAssistant: {reply}"
        self.transcript = hashlib.sha256(transcript.encode()).digest()

    def account_turn(self, stats):
        for key in COUNTS:
            if key in stats:
                previous = self.totals.get(key, 0)
                self.totals[key] = stats[key]
                if stats[key] >= previous:
                    stats[key] -= previous
                else:
                    stats.pop(key)


def shared_history(prompt, current):
    if not isinstance(current, str) or not current:
        return None
    suffix = "\n\nCurrent message:\n\n" + current
    if prompt.startswith("Earlier in this conversation:\n\n") and prompt.endswith(
        suffix
    ):
        return prompt[: -len(suffix)]
    return None
