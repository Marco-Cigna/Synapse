"""First models from Qwen's GGUF repositories, checked 25 December 2026."""

import re
import subprocess
import threading

import inference
from profiles import RUNTIMES

MODELS = (
    ("0.6", "Q8_0", 639446688, "Short replies and simple rewrites"),
    ("1.7", "Q8_0", 1834426016, "Everyday chat and summaries"),
    ("4", "Q4_K_M", 2497280256, "Coding help and longer explanations"),
)
probe = threading.Lock()


def devices(runtime):
    exe = RUNTIMES[runtime] / "llama-server.exe"
    if not exe.is_file():
        return None
    try:
        result = subprocess.run(
            [exe, "--list-devices"],
            cwd=exe.parent,
            env=inference.cleanenv(),
            creationflags=subprocess.CREATE_NO_WINDOW,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            encoding="utf8",
            errors="replace",
            timeout=4,
            check=True,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    cards = [
        {"name": name, "total": int(total), "free": int(free)}
        for name, total, free in re.findall(
            r"^\s*(?:Vulkan|CUDA)\d+:\s*(.+) \((\d+) MiB, (\d+) MiB free\)",
            result.stdout,
            re.MULTILINE | re.IGNORECASE,
        )
    ]
    if (
        cards
        or "(none)" in result.stdout
        or result.stdout.strip().endswith("Available devices:")
    ):
        return cards
    return None


def required(size):
    mib = size // 1048576 + 600
    return min(13000, max(mib, inference.RESERVE + min(2900, mib)))


def suggest(runtime):
    with probe:
        cards = devices(runtime)
    total, free = inference.ram()
    models = []
    for scale, quant, size, use in MODELS:
        if required(size) <= free:
            name = f"Qwen3-{scale}B"
            file = f"{name}-{quant}.gguf"
            models.append(
                {
                    "file": file,
                    "size": size,
                    "use": use,
                    "licence": "Apache 2.0",
                    "url": f"https://huggingface.co/Qwen/{name}-GGUF/blob/main/{file}",
                }
            )
    return {
        "total": total,
        "free": free,
        "cards": cards,
        "models": models,
        "minimum": required(MODELS[0][2]),
    }


def respond(runtime, send):
    try:
        result = suggest(runtime)
    except (KeyError, TypeError, OSError):
        send("error", message="Could not check this PC. Try again.")
    else:
        send("done", **result)
