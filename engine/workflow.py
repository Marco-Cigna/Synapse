"""One graph for every request. The selected provider sets the path, not a model call."""

import threading
from contextlib import contextmanager
from dataclasses import dataclass
from functools import cache
from typing import Callable, NotRequired, TypedDict

import agents
from context import Turn
from inference import Runtime
from profiles import Settings

building = threading.Lock()


class State(TypedDict):
    """Plain data that local models and CLIs share. It holds no live objects."""

    provider: str
    messages: list[dict[str, str]]
    notes: str
    think: bool
    manual: bool
    focus: str
    size: NotRequired[int]


@dataclass
class Run:
    """The live objects of one request. They never enter the state."""

    cfg: Settings
    engine: Runtime
    stats: dict
    send: Callable
    cancel: threading.Event
    scope: tuple | None = None
    current: str | None = None
    began: float | None = None
    turn: Turn | None = None


def route(state: State, runtime):
    """Follow the provider the user selected. There is no fallback to another one."""
    cfg, name = runtime.context.cfg, state["provider"]
    if name in cfg.models:
        return "fit"
    if state["manual"]:
        raise ValueError("Compacting needs a local model.")
    if cfg.localOnly or name not in cfg.cli or not cfg.cli[name].enabled:
        raise ValueError("Provider not enabled")
    return "cli"


@contextmanager
def local(state, run):
    """Load the model if needed and supervise it for one step."""
    model = run.cfg.models[state["provider"]]
    agents.sessions.clear()
    run.engine.load(model, run.send, run.cancel)
    run.engine.idle = run.cfg.idleMinutes * 60
    run.turn = run.turn or Turn(
        run.engine, model, run.cfg, state, run.stats, run.send, run.cancel
    )
    with run.engine.watch(run.turn):
        yield run.turn


def fit(state: State, runtime):
    with local(state, runtime.context) as turn:
        return turn.fit(state)


def answer(state: State, runtime):
    with local(state, runtime.context) as turn:
        return turn.answer(state)


def cli(state: State, runtime):
    run, name, messages = runtime.context, state["provider"], state["messages"]
    if len(messages) != 1:
        raise ValueError("A CLI request requires a single prompt")
    run.send("phase", label="Waiting for " + name)
    reply = agents.run_cli(
        name,
        run.cfg.cli[name],
        messages[0]["content"],
        run.cfg,
        run.stats,
        run.send,
        run.cancel,
        scope=run.scope,
        current=run.current,
        began=run.began,
    )
    return {"messages": [*messages, {"role": "assistant", "content": reply}]}


@cache
def build():
    from langgraph.graph import END, START, StateGraph

    steps = StateGraph(State, context_schema=Run)
    steps.add_node("fit", fit)
    steps.add_node("answer", answer)
    steps.add_node("cli", cli)
    steps.add_conditional_edges(START, route, ["fit", "cli"])
    steps.add_conditional_edges(
        "fit", lambda state: END if state["manual"] else "answer", ["answer", END]
    )
    steps.add_edge("answer", END)
    steps.add_edge("cli", END)
    return steps.compile()


def graph():
    """LangGraph takes over a second to import. The worker calls this once it has started."""
    with building:
        return build()
