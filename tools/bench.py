"""Short, guarded llama-bench run. Stops early if this PC runs low on memory.

python tools/bench.py C:/llama.cpp C:/Models/model.gguf --layers 40 --threads 4,8
Options it does not know go to llama-bench unchanged."""

import argparse
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))
from inference import free_ram

parser = argparse.ArgumentParser(
    description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
)
parser.add_argument("runtime", type=Path, help="folder with llama-bench.exe")
parser.add_argument("model", type=Path, help="local .gguf file")
parser.add_argument("--layers", default="99", help="GPU layers")
parser.add_argument("--threads", default="4", help="CPU threads to compare")
parser.add_argument("--min-ram", type=int, default=2300, help="stop below this MiB")
parser.add_argument("--skip-if", metavar="EXE", help="do not run beside this program")
args, extra = parser.parse_known_args()


def free_vram():
    """Free MiB on an NVIDIA card, or None when it cannot be read."""
    query = ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"]
    try:
        return int(subprocess.check_output(query, text=True).splitlines()[0])
    except (OSError, ValueError, subprocess.CalledProcessError):
        return None


def blocked():
    if args.skip_if:
        query = ["tasklist", "/FI", f"IMAGENAME eq {args.skip_if}"]
        found = subprocess.check_output(query, text=True, errors="ignore")
        if args.skip_if.lower() in found.lower():
            return True
    free = free_vram()
    return free is not None and free < 850


need = args.model.stat().st_size // 1048576 + args.min_ram
if free_ram() < min(need, 13000) or blocked():
    sys.exit("Not started. Free some memory or close the other program first.")
command = [
    args.runtime / "llama-bench.exe",
    *("-m", args.model, "-lm", "none", "--repack", "0"),
    *("-p", "128", "-n", "24", "-b", "128", "-ub", "64", "-r", "2"),
    *("-ngl", args.layers, "-t", args.threads, "-o", "jsonl"),
    *extra,
]
with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
    start, lowest, checks = time.monotonic(), free_ram(), 0
    p = subprocess.Popen(
        command,
        stdout=out,
        stderr=err,
        creationflags=subprocess.BELOW_NORMAL_PRIORITY_CLASS
        | subprocess.CREATE_NO_WINDOW,
    )
    try:
        while p.poll() is None:
            lowest = min(free_ram(), lowest)
            late = time.monotonic() - start > 220
            if lowest < args.min_ram or late or (checks % 15 == 0 and blocked()):
                print("Stopped early. Lowest free RAM", lowest, "MiB", flush=True)
                break
            time.sleep(0.35)
            checks += 1
    finally:
        if p.poll() is None:
            p.terminate()
        p.wait()
    out.seek(0)
    for line in out:
        row = json.loads(line)
        keys = "backends n_prompt n_gen n_threads n_gpu_layers type_k type_v avg_ts"
        print({k: row.get(k) for k in keys.split()})
    err.seek(0)
    if p.returncode:
        print(err.read().decode(errors="replace")[-500:])
    print("Exit", p.returncode, "· lowest free RAM", lowest, "MiB")
    sys.exit(bool(p.returncode))
