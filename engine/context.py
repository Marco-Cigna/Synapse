"""Fit a conversation into the local model's window, then answer it."""

import time
from contextlib import closing
from typing import TypedDict
from usage import add

MARGIN = 32  # Tokens kept free for small template differences.
KEEP = 0.35  # Share of the usable window left word for word after compaction.
NOTES = "[Notes from earlier in this conversation]\n{}\n[End of notes]\n\n{}"
# Small models follow instructions that come after long text far better than before it.
COMPACT = """<conversation>
{text}
</conversation>

Write notes so that this conversation can continue from them alone. Record what was said about goals, constraints, decisions, names, exact values, file paths, errors, finished work and open questions. Leave out anything that was not said. One fact per line, at most {words} words. Write only the notes.{focus}"""


class State(TypedDict):
    messages: list
    notes: str
    size: int


def assemble(cfg, msgs, notes):
    """The messages the model receives. Notes travel with the oldest kept turn."""
    out = [dict(x) for x in msgs]
    if notes:
        out[0]["content"] = NOTES.format(notes, out[0]["content"])
    if cfg.instructions:
        out.insert(0, {"role": "system", "content": cfg.instructions})
    return out


def recent(msgs, size, room, pending):
    """Index where the kept tail begins, sharing `size` tokens out by message length.

    A pending message has not been answered yet, so it is kept whatever its size."""
    weights = [len(x["content"].encode("utf8", "replace")) + 16 for x in msgs]
    scale = size / sum(weights)
    start, used = len(msgs), 0
    for i in reversed(range(len(msgs))):
        used += weights[i] * scale
        if msgs[i]["role"] == "user":
            if used > room and not (pending and start == len(msgs)):
                break
            start = i
    return start


class Turn:
    """One local request. `stats` keeps its counts even if the turn stops early."""

    def __init__(self, runtime, m, cfg, job, stats, send, cancel):
        self.runtime, self.m, self.cfg, self.job = runtime, m, cfg, job
        self.stats, self.send, self.cancel = stats, send, cancel
        self.window = min(m.context, runtime.window)
        self.limit = self.window - m.output - MARGIN
        self.began = time.monotonic()
        self.deadline = self.began + cfg.firstToken
        stats["model"] = m.label

    def count(self, text):
        body = {"content": text, "parse_special": True}
        return len(self.runtime.call("/tokenize", body)["tokens"])

    def measure(self, msgs, notes):
        """Exact size of the next request, from the model's own template and tokenizer."""
        if not msgs or msgs[-1]["role"] != "user":
            msgs = [*msgs, {"role": "user", "content": ""}]
        body = {
            "messages": assemble(self.cfg, msgs, notes),
            "add_generation_prompt": True,
            "chat_template_kwargs": {"enable_thinking": self.job["think"]},
        }
        return self.count(self.runtime.call("/apply-template", body)["prompt"])

    def context(self, used, notes):
        return {
            "used": used,
            "window": self.window,
            "reserve": self.m.output + MARGIN,
            "trained": self.runtime.trained,
            "instructions": self.count(self.cfg.instructions),
            "notes": self.count(notes),
        }

    def ask(self, messages, size, cap, think=False, show=False):
        """One streamed model call. Returns the visible text."""
        from langchain.chat_models import init_chat_model

        m = self.m
        self.deadline = time.monotonic() + self.cfg.firstToken
        llm = init_chat_model(
            "synapse",
            model_provider="openai",
            base_url=self.runtime.base + "/v1",
            api_key=self.runtime.key,
            max_tokens=cap,
            temperature=m.temperature,
            top_p=m.topP,
            seed=m.seed if m.seed >= 0 else None,
            extra_body={
                "min_p": m.minP,
                "chat_template_kwargs": {"enable_thinking": think},
            },
            timeout=max(self.cfg.stall, self.cfg.firstToken) + 10,
            max_retries=0,
            stream_usage=True,
        )
        parts, reported = [], None
        try:
            # Closing the stream is what tells the server to stop generating.
            with closing(llm.stream(messages)) as stream:
                for chunk in stream:
                    if self.cancel.is_set():
                        raise InterruptedError()
                    self.deadline = time.monotonic() + self.cfg.stall
                    reported = chunk.usage_metadata or reported
                    end = chunk.response_metadata.get("finish_reason")
                    if show and end == "length":
                        self.stats["truncated"] = True
                    if chunk.content and isinstance(chunk.content, str):
                        if show and not parts:
                            wait = time.monotonic() - self.began
                            self.stats["first"] = round(wait, 2)
                        if show:
                            self.send("text", text=chunk.content)
                        parts.append(chunk.content)
        finally:
            # A stopped stream never reports usage. The server sends about one piece
            # per token, so the measured prompt and the pieces stand in for it.
            used = reported or {"input_tokens": size, "output_tokens": len(parts)}
            self.wrote = used["output_tokens"]
            details = used.get("input_token_details") or {}
            add(
                self.stats,
                input=used["input_tokens"],
                cached=details.get("cache_read"),
                output=used["output_tokens"],
            )
            if show and not reported:
                self.stats["context"]["used"] += len(parts)
        return "".join(parts)

    def note(self, text, cap):
        """Notes on one piece of text that fits the window."""
        focus = self.job.get("focus")
        focus = f" Pay special attention to: {focus}" if focus else ""
        prompt = COMPACT.format(words=cap // 2, focus=focus, text=text)
        ask = [{"role": "user", "content": prompt}]
        return self.ask(ask, self.count(prompt), cap).strip()

    def compact(self, msgs, notes):
        """Turn older messages into notes, in several passes if they exceed one window.

        New notes go below the old ones. Facts get lost each time notes are rewritten,
        so that waits until they are twice the size of one pass."""
        cap = min(1024, self.window // 8)
        text = "\n\n".join(f"{x['role']}: {x['content']}" for x in msgs)
        self.send("phase", label=f"Compacting {len(msgs)} earlier messages")
        while text:
            piece = text
            while self.count(piece) > self.window - cap - 250:
                piece = piece[: len(piece) // 2]
            text = text[len(piece) :]
            added = self.note(piece, cap)
            if not added:
                return ""
            notes = f"{notes}\n{added}".strip()
            if self.count(notes) > 2 * cap:
                notes = self.note(notes, cap) or notes
        return notes

    def fit(self, state):
        """Graph step 1. Compact when asked or when the next request would not fit."""
        msgs, notes, manual = state["messages"], state["notes"], self.job["manual"]
        if self.limit < 256:
            raise ValueError(
                f"Max output leaves no room in this {self.window:,}-token window. Lower it in Settings."
            )
        size = before = self.measure(msgs, notes)
        event = {}
        if manual or (size > self.limit and self.cfg.autoCompact):
            split = recent(msgs, size, self.limit * KEEP, not manual)
            if manual and not split:
                # Everything is small. Keep only the last exchange as it is.
                users = [i for i, x in enumerate(msgs) if x["role"] == "user"]
                split = users[-1] or len(msgs)
            written = split and self.compact(msgs[:split], notes)
            if written:
                msgs, notes = msgs[split:], written
                size = self.measure(msgs, notes)
                event = dict(notes=notes, covered=split, before=before, after=size)
            elif manual:
                raise ValueError("The model wrote no notes. Try again.")
        dropped = 0
        while size > self.limit and not manual:
            start = recent(msgs, size, self.limit, True)
            if not start:
                raise ValueError(
                    f"This request needs {size:,} tokens and {self.limit:,} fit. Shorten the message, lower max output or raise the context window in Settings."
                )
            msgs, dropped = msgs[start:], dropped + start
            size = self.measure(msgs, notes)
        if dropped:
            self.stats["dropped"] = dropped
        self.stats["context"] = self.context(size, notes)
        self.send("context", context=dict(self.stats["context"]), **event)
        return {"messages": msgs, "notes": notes, "size": size}

    def answer(self, state):
        """Graph step 2. Stream the reply and measure what the next request will need."""
        msgs, notes = state["messages"], state["notes"]
        self.send("phase", label="Preparing answer")
        text = self.ask(
            assemble(self.cfg, msgs, notes),
            state["size"],
            self.m.output,
            self.job["think"],
            show=True,
        )
        if not text:
            raise ValueError(
                "No visible response. Try disabling reasoning or increasing max output."
            )
        # Hidden reasoning is whatever was generated but not shown. Some models always
        # reason, so look for it even when it was not asked for.
        hidden = self.wrote - self.count(text)
        if self.job["think"] or hidden > 16:
            add(self.stats, reasoning=max(0, hidden))
        msgs = [*msgs, {"role": "assistant", "content": text}]
        self.stats["context"] = self.context(self.measure(msgs, notes), notes)
        return {"messages": msgs}
