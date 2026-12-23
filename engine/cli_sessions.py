import hashlib
import threading
import time
from contextlib import ExitStack, contextmanager

from usage import COUNTS


class Sessions:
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

    @contextmanager
    def acquire(self, key, idle, history=None):
        with self.lock:
            generation = self.generation
            slot, self.cached = self.cached, None
        if slot and not (
            key and key == slot.key and slot.healthy() and slot.matches(history)
        ):
            slot.close()
            slot = None
        slot = slot or Session(key)
        try:
            yield slot
            if key and slot.process and slot.process.available:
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

    def healthy(self):
        return time.monotonic() < self.expires and self.process.process.poll() is None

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
