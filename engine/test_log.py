"""Offline tests for the local diagnostic log, privacy scrubbing and bug-report details."""

import ctypes
import errno
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import agents
from cli_transport import CliProcess
import codex_stream
import fit
import inference
import log
import profiles
from profiles import CLI, Local, Settings
import quota
import store
import worker

SYNTHETIC_USER = "SyntheticLogUser"
SYNTHETIC_HOME = rf"C:\Users\{SYNTHETIC_USER}"
FORBIDDEN = (
    "transfer quarterly payroll alpha nine",
    "draft confidential merger plan beta",
    "secret assistant answer gamma",
    "Board Acquisition Plan Delta",
    "ProjectOrionPrivate",
    "payroll_ledger_2026.gguf",
    "secret_billing_engine.py",
    "syn_test_env_secret_987654321",
    "synthetic.alice@corp.invalid",
    "sess_deadbeefcafebabe1234",
    SYNTHETIC_USER,
    "sk-live-synthetic-key-998877",
)

BAD_CHILD = r"""
import os, sys, json
mode = sys.argv[1]
home = os.environ.get("TEST_HOME", "")
def err(msg):
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()

if mode == "llama_vram":
    err("ggml_vulkan: VK_ERROR_OUT_OF_DEVICE_MEMORY failed to allocate 4096 MiB near secret_billing_engine.py transfer quarterly payroll alpha nine")
    err(f"gguf_init_from_file: failed to open GGUF file '{home}\\ProjectOrionPrivate\\payroll_ledger_2026.gguf': No such file or directory transfer quarterly payroll alpha nine")
    err("unlabelled noise: draft confidential merger plan beta | secret assistant answer gamma | Board Acquisition Plan Delta")
    err("env dump: SECRET_KEY=syn_test_env_secret_987654321 account=synthetic.alice@corp.invalid session=sess_deadbeefcafebabe1234 bearer=sk-live-synthetic-key-998877")
    err("X" * 40000 + " transfer quarterly payroll alpha nine")
    sys.exit(1)
elif mode == "llama_unknown":
    err(f"unexpected boom in {home}\\ProjectOrionPrivate\\secret_billing_engine.py for transfer quarterly payroll alpha nine synthetic.alice@corp.invalid")
    sys.exit(2)
elif mode == "cli_rate_limit":
    err("Error: HTTP 429 Too Many Requests rate limit exceeded for synthetic.alice@corp.invalid sess_deadbeefcafebabe1234 near secret_billing_engine.py transfer quarterly payroll alpha nine")
    err(f"dump {home}\\ProjectOrionPrivate\\payroll_ledger_2026.gguf SECRET=syn_test_env_secret_987654321 Board Acquisition Plan Delta secret assistant answer gamma")
    sys.exit(1)
elif mode == "cli_unknown":
    err(f"mystery crash {home}\\ProjectOrionPrivate\\secret_billing_engine.py transfer quarterly payroll alpha nine syn_test_env_secret_987654321")
    sys.exit(3)
elif mode == "claude_event_error":
    err("HTTP 401 unauthorized synthetic.alice@corp.invalid transfer quarterly payroll alpha nine secret_billing_engine.py")
    print(json.dumps({"type": "result", "is_error": True, "result": "secret assistant answer gamma sk-live-synthetic-key-998877"}), flush=True)
    sys.exit(0)
elif mode == "codex_warm_crash":
    for line in sys.stdin:
        req = json.loads(line)
        m = req.get("method")
        if m == "initialize":
            print(json.dumps({"id": req["id"], "result": {}}), flush=True)
        elif m == "config/read":
            print(json.dumps({"id": req["id"], "result": {"config": {}}}), flush=True)
        elif m == "thread/start":
            print(json.dumps({
                "id": req["id"],
                "result": {
                    "thread": {"id": "sess_deadbeefcafebabe1234", "ephemeral": True},
                    "sandbox": {"type": "readOnly"},
                    "approvalPolicy": "never",
                    "modelProvider": "openai",
                    "model": "demo",
                },
            }), flush=True)
        elif m == "turn/start":
            err("error: unknown option --restricted near secret_billing_engine.py transfer quarterly payroll alpha nine")
            sys.exit(2)
elif mode == "acp_error":
    for line in sys.stdin:
        req = json.loads(line)
        m = req.get("method")
        if m == "initialize":
            print(json.dumps({"id": req["id"], "result": {"protocolVersion": 1}}), flush=True)
        elif m == "session/new":
            print(json.dumps({"id": req["id"], "result": {"sessionId": "sess_deadbeefcafebabe1234"}}), flush=True)
        elif m == "session/prompt":
            err("ECONNREFUSED proxy error transfer quarterly payroll alpha nine secret_billing_engine.py")
            print(json.dumps({"id": req["id"], "error": {"code": -1, "message": "failed for synthetic.alice@corp.invalid transfer quarterly payroll alpha nine"}}), flush=True)
            sys.exit(0)
elif mode == "probe_fail":
    err(f"401 Unauthorized: token expired for synthetic.alice@corp.invalid {home}\\ProjectOrionPrivate\\secret_billing_engine.py transfer quarterly payroll alpha nine")
    sys.exit(1)
"""

PIPE_HOLDER_CHILD = r"""
import json, os, subprocess, sys, time
from pathlib import Path

mode = sys.argv[1]
which = sys.argv[2]
marker_dir = Path(sys.argv[3])
started = marker_dir / "helper.started"
stop_flag = marker_dir / "helper.stop"
exited = marker_dir / "helper.exited"

HELPER_CODE = (
    "import os, sys, time\n"
    "from pathlib import Path\n"
    "s, f, e = map(Path, sys.argv[1:4])\n"
    "busy_flag = sys.argv[4] == '1'\n"
    "stream = sys.stderr if sys.argv[5] == 'stderr' else sys.stdout\n"
    "s.write_text('1', encoding='utf-8')\n"
    "end = time.monotonic() + 12.0\n"
    "while not f.exists() and time.monotonic() < end:\n"
    "    if busy_flag:\n"
    "        try:\n"
    "            stream.write('spam line\\n')\n"
    "            stream.flush()\n"
    "        except OSError:\n"
    "            break\n"
    "        time.sleep(0.005)\n"
    "    else:\n"
    "        time.sleep(0.03)\n"
    "e.write_text('1', encoding='utf-8')\n"
)

def spawn_helper(busy=False, detached_parent=False):
    kw = dict(
        stdin=subprocess.DEVNULL,
        stdout=sys.stdout if which == "stdout" else subprocess.DEVNULL,
        stderr=sys.stderr if which == "stderr" else subprocess.DEVNULL,
    )
    if sys.platform == "win32":
        kw["creationflags"] = 0x08000000
    if detached_parent:
        launcher = (
            "import subprocess, sys; "
            "subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, "
            "stdout=sys.stdout, stderr=sys.stderr, creationflags=0x08000000)"
        )
        p = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-c",
                launcher,
                sys.executable,
                "-I",
                "-c",
                HELPER_CODE,
                str(started),
                str(stop_flag),
                str(exited),
                "1" if busy else "0",
                which,
            ],
            **kw,
        )
        p.wait(5)
    else:
        subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-c",
                HELPER_CODE,
                str(started),
                str(stop_flag),
                str(exited),
                "1" if busy else "0",
                which,
            ],
            **kw,
        )
    end = time.monotonic() + 5.0
    while not started.exists() and time.monotonic() < end:
        time.sleep(0.01)

if mode == "ok":
    sys.stdin.readline()
    spawn_helper(False)
    print(json.dumps({"type": "result", "is_error": False, "result": "Hello."}), flush=True)
    sys.exit(0)
elif mode == "fail":
    sys.stdin.readline()
    spawn_helper(False)
    sys.stderr.write("error: model_not_found\n")
    sys.stderr.flush()
    sys.exit(7)
elif mode == "busy_fail":
    sys.stdin.readline()
    spawn_helper(True)
    sys.stderr.write("HTTP 503 Service Unavailable\n")
    sys.stderr.flush()
    sys.exit(2)
elif mode == "stop_wait":
    sys.stdin.readline()
    spawn_helper(False, detached_parent=True)
    sys.stderr.write("partial_tail")
    sys.stderr.flush()
    time.sleep(10)
elif mode == "runtime_unload":
    spawn_helper(False)
    sys.stderr.write("main: model loaded\n")
    sys.stderr.flush()
    time.sleep(10)
elif mode == "warm_claude":
    for n, _ in enumerate(sys.stdin):
        if n == 0:
            sys.stderr.write("API Error (429 rate_limit_error). Retrying in 1 seconds (attempt 1/10)\n")
            sys.stderr.flush()
            print(json.dumps({"type": "result", "is_error": False, "result": "First reply."}), flush=True)
        else:
            sys.stderr.write("opaque failure\n")
            sys.stderr.flush()
            sys.exit(1)
elif mode == "overloaded":
    sys.stdin.readline()
    print(json.dumps({
        "type": "result",
        "is_error": True,
        "result": 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    }), flush=True)
    sys.exit(1)
elif mode == "partial_utf8":
    sys.stderr.buffer.write(b"first line\npart")
    sys.stderr.buffer.flush()
    time.sleep(0.04)
    sys.stderr.buffer.write(b"ial \xe2\x82")
    sys.stderr.buffer.flush()
    time.sleep(0.04)
    sys.stderr.buffer.write(b"\xac line\n" + b"Z" * 3000 + b"\nfinal_no_nl")
    sys.stderr.buffer.flush()
    sys.exit(0)
"""


def _process_handle_count():
    if sys.platform != "win32":
        return 0
    count = ctypes.c_uint32(0)
    k32 = ctypes.windll.kernel32
    if k32.GetProcessHandleCount(k32.GetCurrentProcess(), ctypes.byref(count)):
        return int(count.value)
    return 0


class LogTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="synapse-log-test-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.data = self.root / "data"
        self.data.mkdir()

    def _release_helper(self, marker_dir):
        stop_flag = marker_dir / "helper.stop"
        exited = marker_dir / "helper.exited"
        started = marker_dir / "helper.started"
        stop_flag.write_text("1", encoding="utf-8")
        if started.exists():
            end = time.monotonic() + 5.0
            while not exited.exists() and time.monotonic() < end:
                time.sleep(0.02)

    def assertNoSecrets(self, text, context=""):
        lower = text.lower()
        for secret in FORBIDDEN:
            self.assertNotIn(
                secret.lower(),
                lower,
                f"Leaked forbidden token {secret!r} in {context}",
            )

    def test_bounded_size_and_oldest_entries_removed_first(self):
        for i in range(120):
            log.record(
                "generate",
                10 + i,
                "error",
                error=RuntimeError("synthetic"),
                program="llama-server",
                exit_code=i,
                stderr=["VK_ERROR_OUT_OF_DEVICE_MEMORY"],
                folder=self.data,
                max_bytes=4000,
                keep_bytes=2500,
            )
        path = log.file_path(self.data)
        self.assertTrue(path.is_file())
        self.assertLessEqual(path.stat().st_size, 4000)
        lines = path.read_text("utf-8").splitlines()
        self.assertGreater(len(lines), 5)
        parsed = [json.loads(line) for line in lines]
        codes = [e["exit_code"] for e in parsed]
        self.assertEqual(codes, sorted(codes))
        self.assertEqual(codes[-1], 119)
        self.assertGreater(codes[0], 0)
        for entry in parsed:
            self.assertTrue(
                {"time", "version", "request", "duration_ms", "outcome", "error_type"}
                <= entry.keys()
            )
        self.assertEqual(
            [p.name for p in self.data.iterdir()],
            [log.NAME],
        )

    def test_real_one_megabyte_cap(self):
        path = log.file_path(self.data)
        filler = json.dumps(
            {
                "time": "2026-12-25T10:00:00Z",
                "version": "0.2.0",
                "request": "generate",
                "duration_ms": 12.0,
                "outcome": "done",
                "error_type": None,
            },
            separators=(",", ":"),
        )
        count = (log.MAX_BYTES // (len(filler) + 1)) + 5
        path.write_text((filler + "\n") * count, encoding="utf-8")
        log.record("save", 1.5, "done", folder=self.data)
        size = path.stat().st_size
        self.assertLess(size, 1_000_000)
        self.assertLessEqual(size, log.KEEP_BYTES)
        entries = log.recent(self.data, limit=5)
        self.assertEqual(entries[-1]["request"], "save")

    def test_privacy_across_every_failure_kind_with_offline_standins(self):
        script = self.root / "bad_child.py"
        script.write_text(BAD_CHILD, encoding="utf-8")
        fake_gguf = self.root / "ProjectOrionPrivate" / "payroll_ledger_2026.gguf"
        fake_gguf.parent.mkdir(parents=True)
        fake_gguf.write_bytes(b"GGUF" + b"\x00" * 64)
        fake_rt = self.root / "runtime" / "vulkan"
        fake_rt.mkdir(parents=True)
        (fake_rt / "llama-server.exe").write_bytes(b"stub")

        db = store.initdb(self.data)
        self.addCleanup(db.close)

        env_patch = {
            "USERPROFILE": SYNTHETIC_HOME,
            "SYNAPSE_VERSION": "0.2.0-rc.1",
            "TEST_HOME": SYNTHETIC_HOME,
            "MY_SECRET_ENV": "syn_test_env_secret_987654321",
        }
        orig_popen = subprocess.Popen

        def spawn_child(mode):
            def _popen(args, **kwargs):
                env = dict(kwargs.get("env") or {})
                env["TEST_HOME"] = SYNTHETIC_HOME
                kwargs["env"] = env
                return orig_popen(
                    [sys.executable, "-I", "-u", str(script), mode], **kwargs
                )

            return _popen

        with (
            patch.dict(os.environ, env_patch),
            patch.object(Path, "home", return_value=Path(SYNTHETIC_HOME)),
            patch.object(profiles, "DATA", self.data),
            patch.object(worker, "DATA", self.data),
            patch.object(agents, "DATA", self.data),
            patch.object(
                profiles, "RUNTIMES", {"vulkan": fake_rt, "cuda": self.root / "cuda"}
            ),
            patch.object(
                inference, "RUNTIMES", {"vulkan": fake_rt, "cuda": self.root / "cuda"}
            ),
            patch.object(
                fit, "RUNTIMES", {"vulkan": fake_rt, "cuda": self.root / "cuda"}
            ),
            patch.object(inference, "free_ram", return_value=16000),
            patch.object(worker, "started", True),
        ):
            cfg = Settings(
                localOnly=False,
                models={
                    "local": Local(
                        label="Board Acquisition Plan Delta", path=str(fake_gguf)
                    )
                },
                cli={
                    "codex": CLI(enabled=True, keepWarm=True),
                    "claude": CLI(enabled=True, keepWarm=False),
                    "antigravity": CLI(enabled=True, keepWarm=False),
                },
                firstToken=10,
                stall=10,
            )

            events = []
            with patch.object(
                inference.subprocess, "Popen", side_effect=spawn_child("llama_vram")
            ):
                worker.generate(
                    {
                        "op": "generate",
                        "provider": "local",
                        "messages": [
                            {
                                "role": "user",
                                "content": "transfer quarterly payroll alpha nine",
                            }
                        ],
                    },
                    cfg,
                    lambda k, **d: events.append((k, d)),
                    folder=self.data,
                )
            self.assertEqual(events[-1][0], "error")
            self.assertIn("graphics memory", events[-1][1]["message"].lower())
            self.assertNoSecrets(events[-1][1]["message"], "llama_vram user message")

            events = []
            with patch.object(
                inference.subprocess, "Popen", side_effect=spawn_child("llama_unknown")
            ):
                worker.generate(
                    {
                        "op": "generate",
                        "provider": "local",
                        "messages": [
                            {
                                "role": "user",
                                "content": "draft confidential merger plan beta",
                            }
                        ],
                    },
                    cfg,
                    lambda k, **d: events.append((k, d)),
                    folder=self.data,
                )
            self.assertEqual(events[-1][0], "error")
            self.assertIn("About & updates", events[-1][1]["message"])
            self.assertNoSecrets(events[-1][1]["message"], "llama_unknown user message")

            for cli_name, mode, expected_sub in (
                ("codex", "cli_rate_limit", "quota or rate limit"),
                ("claude", "claude_event_error", "sign-in"),
                ("antigravity", "acp_error", "could not reach its provider"),
                ("claude", "cli_unknown", "about & updates"),
            ):
                events = []
                cfg_case = cfg.model_copy(deep=True)
                cfg_case.cli[cli_name].keepWarm = False
                with (
                    patch.object(agents, "check", return_value={"ready": True}),
                    patch.object(
                        agents,
                        "argv",
                        return_value=[sys.executable, "-I", "-u", str(script), mode],
                    ),
                    patch.object(
                        agents,
                        "cleanenv",
                        return_value={
                            **inference.cleanenv(),
                            "TEST_HOME": SYNTHETIC_HOME,
                        },
                    ),
                ):
                    worker.generate(
                        {
                            "op": "generate",
                            "provider": cli_name,
                            "messages": [
                                {
                                    "role": "user",
                                    "content": "transfer quarterly payroll alpha nine",
                                }
                            ],
                        },
                        cfg_case,
                        lambda k, **d: events.append((k, d)),
                        folder=self.data,
                    )
                self.assertEqual(events[-1][0], "error", cli_name)
                self.assertIn(expected_sub, events[-1][1]["message"].lower(), cli_name)
                self.assertNoSecrets(
                    events[-1][1]["message"], f"{cli_name}/{mode} user message"
                )

            events = []
            with (
                patch.object(agents, "check", return_value={"ready": True}),
                patch.object(agents, "binary", return_value="codex.exe"),
                patch.object(
                    codex_stream,
                    "command",
                    return_value=[
                        sys.executable,
                        "-I",
                        "-u",
                        str(script),
                        "codex_warm_crash",
                    ],
                ),
            ):
                worker.generate(
                    {
                        "op": "generate",
                        "provider": "codex",
                        "project": "ProjectOrionPrivate",
                        "thread": "Board Acquisition Plan Delta",
                        "rev": 1,
                        "messages": [
                            {
                                "role": "user",
                                "content": "transfer quarterly payroll alpha nine",
                            }
                        ],
                    },
                    cfg,
                    lambda k, **d: events.append((k, d)),
                    folder=self.data,
                )
            agents.sessions.clear()
            self.assertEqual(events[-1][0], "error")
            self.assertIn("command options", events[-1][1]["message"].lower())
            self.assertNoSecrets(
                events[-1][1]["message"], "codex_warm_crash user message"
            )

            probe_events = []
            with (
                patch.object(agents, "binary", return_value=sys.executable),
                patch.object(
                    agents,
                    "probe",
                    side_effect=lambda name, *a, **kw: subprocess.run(
                        [sys.executable, "-I", "-u", str(script), "probe_fail"],
                        env={**inference.cleanenv(), "TEST_HOME": SYNTHETIC_HOME},
                        capture_output=True,
                        timeout=5,
                    ),
                ),
            ):
                worker.request(
                    {"op": "probe", "provider": "codex"},
                    db,
                    lambda k, **d: probe_events.append((k, d)),
                )
                worker.running.join(5)
            self.assertEqual(probe_events[-1][0], "done")
            self.assertFalse(probe_events[-1][1]["ready"])

            log.record(
                "transfer quarterly payroll alpha nine",
                5.0,
                "error",
                error=ValueError(
                    f"Cannot read {SYNTHETIC_HOME}\\ProjectOrionPrivate\\secret_billing_engine.py: syn_test_env_secret_987654321"
                ),
                folder=self.data,
            )

            raw_log = log.file_path(self.data).read_text("utf-8")
            self.assertNoSecrets(raw_log, "synapse.log")
            self.assertIn("%USERPROFILE%", raw_log)
            self.assertIn("VK_ERROR_OUT_OF_DEVICE_MEMORY", raw_log)
            self.assertIn("HTTP 429", raw_log)
            self.assertIn("--restricted", raw_log)
            self.assertIn("network: proxy connection failed", raw_log)

            tampered = json.dumps(
                {
                    "time": "2026-12-25T11:00:00Z",
                    "version": "0.2.0",
                    "request": "generate",
                    "duration_ms": 9.0,
                    "outcome": "error",
                    "error_type": "RuntimeError",
                    "program": "llama-server",
                    "exit_code": 1,
                    "stderr": [
                        "gguf: invalid magic bytes transfer quarterly payroll alpha nine",
                        "secret_billing_engine.py syn_test_env_secret_987654321",
                    ],
                }
            )
            with log.file_path(self.data).open("a", encoding="utf-8") as out:
                out.write(tampered + "\n")
                out.write("RAW LINE transfer quarterly payroll alpha nine\n")

            hostile_run = subprocess.CompletedProcess(
                args=[],
                returncode=0,
                stdout=f"transfer quarterly payroll alpha nine {SYNTHETIC_HOME}\\ProjectOrionPrivate\\secret_billing_engine.py",
                stderr="synthetic.alice@corp.invalid syn_test_env_secret_987654321",
            )
            with (
                patch.object(log.subprocess, "run", return_value=hostile_run),
                patch.object(
                    fit,
                    "devices",
                    return_value=[
                        {
                            "name": f"{SYNTHETIC_HOME}\\secret",
                            "total": 8000,
                            "free": 4000,
                        }
                    ],
                ),
                patch.object(agents, "binary", side_effect=lambda n: f"{n}.exe"),
            ):
                preview = log.report(
                    self.data, enabled_clis=("codex", "claude", "antigravity")
                )
            self.assertNoSecrets(preview, "About report preview")
            self.assertIn("%USERPROFILE%", preview)
            self.assertIn("installed (version unrecognised)", preview)

    def test_cause_diagnosis_credibility_and_fallback(self):
        llama_cases = [
            (["ggml_vulkan: VK_ERROR_OUT_OF_DEVICE_MEMORY"], 1, "graphics memory"),
            (
                [
                    "ggml_vulkan: Device memory allocation of size 1073741824 failed.",
                    "ggml_vulkan: vk::Device::allocateMemory: ErrorOutOfDeviceMemory",
                    "alloc_tensor_range: failed to allocate Vulkan0 buffer of size 1073741824",
                ],
                1,
                "graphics memory",
            ),
            (["CUDA_ERROR_OUT_OF_MEMORY: cudaMalloc failed"], 1, "graphics memory"),
            (
                [
                    "ggml_backend_cpu_buffer_type_alloc_buffer: failed to allocate buffer of size 9663676416",
                    "alloc_tensor_range: failed to allocate CPU buffer of size 9663676416",
                    "llama_model_load: error loading model: unable to allocate CPU buffer",
                ],
                1,
                "not enough memory to load this model",
            ),
            (["failed to create kv cache for context"], 1, "context window"),
            (
                ["terminate called after throwing std::bad_alloc"],
                1,
                "not enough memory",
            ),
            (["gguf_init_from_file: invalid magic bytes"], 1, "damaged or incomplete"),
            (
                ["llama_model_load: missing tensor blk.0.attn_q"],
                1,
                "damaged or incomplete",
            ),
            (["unknown model architecture: 'future99'"], 1, "does not support"),
            (
                ["failed to open GGUF file: Permission denied"],
                1,
                "could not read the model file",
            ),
            (["VK_ERROR_INCOMPATIBLE_DRIVER"], 1, "graphics driver"),
            ([], 0xC0000135, "library (dll) is missing"),
            (["completely opaque line with secret_file.gguf"], 1, "About & updates"),
            (["ggml_vulkan: Failed to allocate pinned memory"], 1, "About & updates"),
            (
                [
                    "srv  update_slots: failed to find free space in the KV cache, retrying with smaller batch size, off = 0, n_batch = 64, ret = 1"
                ],
                1,
                "About & updates",
            ),
        ]
        for lines, code, expected in llama_cases:
            with self.subTest(program="llama-server", lines=lines, code=code):
                msg = log.diagnose("llama-server", code, lines)
                self.assertIn(expected.lower(), msg.lower())
                self.assertNotIn("secret_file.gguf", msg)
        cpu_msg = log.diagnose(
            "llama-server",
            1,
            [
                "ggml_backend_cpu_buffer_type_alloc_buffer: failed to allocate buffer of size 9663676416",
                "alloc_tensor_range: failed to allocate CPU buffer of size 9663676416",
            ],
        )
        self.assertNotIn("graphics memory", cpu_msg.lower())
        self.assertNotIn("gpu layers", cpu_msg.lower())

        self.assertIn(
            "process crashed (access violation)",
            log.sanitize_stderr([], program="llama-server", exit_code=-1073741819),
        )
        self.assertIn(
            "process crashed (access violation)",
            log.sanitize_stderr([], program="llama-server", exit_code=0xC0000005),
        )

        cli_cases = [
            ("codex", ["401 Unauthorized: token expired"], "sign-in"),
            ("claude", ["Error 429: rate limit exceeded"], "quota or rate limit"),
            (
                "claude",
                [
                    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
                ],
                "temporarily overloaded",
            ),
            ("antigravity", ["unknown option '--sandbox'"], "command options"),
            ("codex", ["error: model_not_found"], "configured model"),
            ("claude", ["HTTP 403 Forbidden"], "refused access"),
            (
                "antigravity",
                ["getaddrinfo ENOTFOUND api.example.invalid"],
                "could not reach",
            ),
            ("codex", ["HTTP 503 Service Unavailable"], "temporary server error"),
            ("claude", ["opaque unrecognised failure secret.py"], "About & updates"),
            (
                "claude",
                [
                    "API Error (429 rate_limit_error). Retrying in 1 seconds (attempt 1/10)"
                ],
                "About & updates",
            ),
        ]
        for prog, lines, expected in cli_cases:
            with self.subTest(program=prog, lines=lines):
                msg = log.diagnose(prog, 1, lines)
                self.assertIn(expected.lower(), msg.lower())
                self.assertNotIn("secret.py", msg)
        overload_msg = log.diagnose(
            "claude",
            1,
            [
                'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
            ],
        )
        self.assertNotIn("quota", overload_msg.lower())
        self.assertNotIn("rate limit", overload_msg.lower())

        echo_prompts = (
            "How do I get around the usage limit of an API?",
            "Why is my model not found in the registry?",
            "Explain what an invalid token is.",
            "Fix: permission denied when I open a file",
            "Why does my proxy refuse to connect?",
            "unexpected argument in my shell script",
            "Is a self-signed certificate safe?",
            "What is a bad gateway?",
            "Write a haiku about snow.",
            "Why does my proxy refuse the connection to PRIVATEPROJECT?",
        )
        for prompt in echo_prompts:
            for line in (f"PROMPT: {prompt}", f"prompt was: {prompt}", prompt):
                for prog in ("claude", "codex", "antigravity", "llama-server"):
                    with self.subTest(prog=prog, line=line):
                        self.assertEqual(log._extract_line_facts(line, prog, ()), [])
                        msg = log.diagnose(prog, 1, [line, "opaque failure"])
                        self.assertIn("About & updates", msg)

    def test_about_report_contents_with_synthetic_runtimes_and_clis(self):
        vk_dir = self.root / "vk"
        cu_dir = self.root / "cu"
        vk_dir.mkdir()
        cu_dir.mkdir()
        (vk_dir / "llama-server.exe").write_bytes(b"stub")
        (cu_dir / "llama-server.exe").write_bytes(b"stub")
        log.record(
            "generate",
            88.4,
            "error",
            error=RuntimeError("boom"),
            program="llama-server",
            exit_code=1,
            stderr=["VK_ERROR_OUT_OF_DEVICE_MEMORY"],
            folder=self.data,
        )

        def fake_run(args, **kwargs):
            exe = str(args[0])
            if str(vk_dir) in exe:
                return subprocess.CompletedProcess(
                    args, 0, "version: 13529 (abcdef01)\n", ""
                )
            if str(cu_dir) in exe:
                return subprocess.CompletedProcess(args, 0, "b13529\n", "")
            if "codex" in exe:
                return subprocess.CompletedProcess(args, 0, "codex-cli 0.42.1\n", "")
            if "claude" in exe:
                return subprocess.CompletedProcess(args, 0, "2.1.7 (Claude Code)\n", "")
            return subprocess.CompletedProcess(args, 0, "agy 1.4.0\n", "")

        def fake_devices(name):
            if name == "vulkan":
                return [
                    {
                        "name": "NVIDIA GeForce RTX 4060 Laptop GPU",
                        "total": 8192,
                        "free": 7168,
                    }
                ]
            return []

        with (
            patch.dict(os.environ, {"SYNAPSE_VERSION": "0.2.0"}),
            patch.object(profiles, "RUNTIMES", {"vulkan": vk_dir, "cuda": cu_dir}),
            patch.object(fit, "devices", side_effect=fake_devices),
            patch.object(inference, "ram", return_value=[16384, 6144]),
            patch.object(agents, "binary", side_effect=lambda n: f"C:\\fake\\{n}.exe"),
            patch.object(log.subprocess, "run", side_effect=fake_run) as run_mock,
        ):
            default_text = log.report(self.data)
            self.assertIn("- Codex: disabled (not checked)", default_text)
            self.assertIn("- Claude Code: disabled (not checked)", default_text)
            self.assertIn("- Antigravity: disabled (not checked)", default_text)
            spawned = [str(c.args[0][0]) for c in run_mock.call_args_list]
            self.assertFalse(
                any(
                    "codex" in s or "claude" in s or "antigravity" in s for s in spawned
                )
            )

            text = log.report(
                self.data, enabled_clis=("codex", "claude", "antigravity")
            )

        for expected in (
            "Synapse: 0.2.0",
            "Windows: Windows ",
            "Memory: 16,384 MiB total, 6,144 MiB free",
            "Vulkan: NVIDIA GeForce RTX 4060 Laptop GPU (8,192 MiB total, 7,168 MiB free)",
            "CUDA: none reported",
            "Vulkan: 13529 (abcdef01)",
            "CUDA: b13529",
            "Codex: 0.42.1",
            "Claude Code: 2.1.7",
            "Antigravity: 1.4.0",
            "Recent log entries (1):",
            "program=llama-server exit=1",
            "VK_ERROR_OUT_OF_DEVICE_MEMORY",
        ):
            self.assertIn(expected, text)

    def test_details_respects_saved_cli_permissions_with_sentinels(self):
        db = store.initdb(self.data)
        self.addCleanup(db.close)
        spawned = []
        looked_up = []
        sentinel_versions = {
            "codex": "codex-cli 0.50.0\n",
            "claude": "2.2.0 (Claude Code)\n",
            "antigravity": "agy 1.5.0\n",
        }

        def fake_binary(name):
            looked_up.append(name)
            return f"C:\\fake\\sentinel-{name}.exe"

        def fake_run(args, **kwargs):
            exe = str(args[0])
            for name, out in sentinel_versions.items():
                if f"sentinel-{name}.exe" in exe:
                    spawned.append(name)
                    return subprocess.CompletedProcess(args, 0, out, "")
            return subprocess.CompletedProcess(args, 1, "", "")

        def ask_details(req_extra=None):
            done = threading.Event()
            reply = {}

            def send(kind, **data):
                reply["kind"] = kind
                reply["data"] = data
                done.set()

            worker.request({"op": "details", **(req_extra or {})}, db, send)
            self.assertTrue(done.wait(10), "details timed out")
            self.assertEqual(reply["kind"], "done")
            return reply["data"]["text"]

        with (
            patch.object(profiles, "DATA", self.data),
            patch.object(worker, "DATA", self.data),
            patch.object(worker, "started", True),
            patch.object(
                profiles,
                "RUNTIMES",
                {"vulkan": self.root / "no-vk", "cuda": self.root / "no-cu"},
            ),
            patch.object(agents, "binary", side_effect=fake_binary),
            patch.object(log.subprocess, "run", side_effect=fake_run),
        ):
            rev, cfg = profiles.current(db)
            spawned.clear()
            looked_up.clear()
            text = ask_details(
                {
                    "enabled_clis": ["codex", "claude", "antigravity"],
                    "providers": ["codex", "claude", "antigravity"],
                    "localOnly": False,
                }
            )
            self.assertEqual((looked_up, spawned), ([], []))
            for label in ("Codex", "Claude Code", "Antigravity"):
                self.assertIn(f"- {label}: disabled (not checked)", text)

            one_cfg = cfg.model_copy(deep=True)
            one_cfg.localOnly = False
            one_cfg.cli["claude"].enabled = True
            rev = profiles.update(db, rev, one_cfg.model_dump())["rev"]
            spawned.clear()
            looked_up.clear()
            text = ask_details()
            self.assertEqual((looked_up, spawned), (["claude"], ["claude"]))
            self.assertIn("- Codex: disabled (not checked)", text)
            self.assertIn("- Claude Code: 2.2.0", text)
            self.assertIn("- Antigravity: disabled (not checked)", text)

            mixed_cfg = one_cfg.model_copy(deep=True)
            mixed_cfg.cli["claude"].enabled = False
            mixed_cfg.cli["codex"].enabled = True
            mixed_cfg.cli["antigravity"].enabled = True
            rev = profiles.update(db, rev, mixed_cfg.model_dump())["rev"]
            spawned.clear()
            looked_up.clear()
            text = ask_details()
            self.assertEqual(sorted(looked_up), ["antigravity", "codex"])
            self.assertEqual(sorted(spawned), ["antigravity", "codex"])
            self.assertIn("- Codex: 0.50.0", text)
            self.assertIn("- Claude Code: disabled (not checked)", text)
            self.assertIn("- Antigravity: 1.5.0", text)

            revoked_cfg = mixed_cfg.model_copy(deep=True)
            revoked_cfg.cli["codex"].enabled = False
            revoked_cfg.cli["antigravity"].enabled = False
            revoked_cfg.localOnly = True
            profiles.update(db, rev, revoked_cfg.model_dump())
            spawned.clear()
            looked_up.clear()
            text = ask_details()
            self.assertEqual((looked_up, spawned), ([], []))
            for label in ("Codex", "Claude Code", "Antigravity"):
                self.assertIn(f"- {label}: disabled (not checked)", text)

            spawned.clear()
            looked_up.clear()
            with patch.object(worker, "current", side_effect=ValueError("corrupt")):
                text = ask_details()
            self.assertEqual((looked_up, spawned), ([], []))
            for label in ("Codex", "Claude Code", "Antigravity"):
                self.assertIn(f"- {label}: disabled (not checked)", text)

    def test_inherited_pipe_descendant_never_blocks_cli_or_runtime(self):
        script = self.root / "pipe_child.py"
        script.write_text(PIPE_HOLDER_CHILD, encoding="utf-8")

        for which in ("stderr", "stdout"):
            for mode in ("ok", "fail", "busy_fail"):
                with self.subTest(stream=which, mode=mode):
                    mdir = self.root / f"m-{which}-{mode}"
                    mdir.mkdir()
                    self.addCleanup(self._release_helper, mdir)
                    cmd = [
                        sys.executable,
                        "-I",
                        "-u",
                        str(script),
                        mode,
                        which,
                        str(mdir),
                    ]
                    cancel = threading.Event()
                    t0 = time.perf_counter()
                    with CliProcess(
                        cmd, str(self.root), inference.cleanenv(), 5, program="claude"
                    ) as proc:
                        if mode == "ok":
                            events = list(proc.one_shot("hi", cancel))
                            self.assertEqual(events[-1]["result"], "Hello.")
                        else:
                            with self.assertRaises(ValueError) as ctx:
                                list(proc.one_shot("hi", cancel))
                            expected_rc = 7 if mode == "fail" else 2
                            self.assertEqual(
                                getattr(ctx.exception, "log_exit_code", None),
                                expected_rc,
                            )
                            if mode == "fail":
                                self.assertIn(
                                    "configured model", str(ctx.exception).lower()
                                )
                            else:
                                self.assertIn(
                                    "server error", str(ctx.exception).lower()
                                )
                    elapsed = time.perf_counter() - t0
                    self.assertLess(
                        elapsed, 2.0, f"{which}/{mode} blocked {elapsed:.2f}s"
                    )
                    self.assertTrue((mdir / "helper.started").exists())
                    self.assertFalse(
                        (mdir / "helper.exited").exists(),
                        "helper should still be alive when caller returned",
                    )
                    self.assertFalse(proc.stderr.is_alive())
                    self.assertFalse(proc._stdout_reader.is_alive())
                    self._release_helper(mdir)

            with self.subTest(stream=which, mode="stop_wait"):
                mdir = self.root / f"m-{which}-stop"
                mdir.mkdir()
                self.addCleanup(self._release_helper, mdir)
                cmd = [
                    sys.executable,
                    "-I",
                    "-u",
                    str(script),
                    "stop_wait",
                    which,
                    str(mdir),
                ]
                cancel, stopped = threading.Event(), []

                def stop_once_started(started=mdir / "helper.started"):
                    end = time.monotonic() + 8
                    while not started.exists() and time.monotonic() < end:
                        time.sleep(0.01)
                    stopped.append(time.perf_counter())
                    cancel.set()

                stopper = threading.Thread(target=stop_once_started)
                stopper.start()
                with CliProcess(
                    cmd, str(self.root), inference.cleanenv(), 10, program="claude"
                ) as proc:
                    list(proc.one_shot("hi", cancel))
                stopper.join()
                elapsed = time.perf_counter() - stopped[0]
                self.assertLess(elapsed, 2.5, f"Stop blocked {elapsed:.2f}s on {which}")
                self.assertTrue((mdir / "helper.started").exists())
                self.assertFalse(
                    (mdir / "helper.exited").exists(),
                    "surviving grandchild should still be alive when Stop returned",
                )
                self.assertFalse(proc.stderr.is_alive())
                self.assertFalse(proc._stdout_reader.is_alive())
                self._release_helper(mdir)

        mdir = self.root / "m-runtime-unload"
        mdir.mkdir()
        self.addCleanup(self._release_helper, mdir)
        rt = inference.Runtime()
        p = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-u",
                str(script),
                "runtime_unload",
                "stderr",
                str(mdir),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            bufsize=0,
            creationflags=log.NO_WINDOW,
        )
        rt.proc = p
        rt.stderr = log.StderrBuffer(p.stderr)
        end = time.monotonic() + 5.0
        while not (mdir / "helper.started").exists() and time.monotonic() < end:
            time.sleep(0.01)
        lock_acquired = threading.Event()
        stop_done = threading.Event()

        def do_stop():
            rt.stop()
            stop_done.set()

        t0 = time.perf_counter()
        stopper = threading.Thread(target=do_stop, daemon=True)
        stopper.start()
        with rt.lock:
            lock_acquired.set()
        self.assertTrue(lock_acquired.is_set())
        self.assertTrue(stop_done.wait(2.5), "Runtime.stop blocked on inherited stderr")
        self.assertLess(time.perf_counter() - t0, 2.5)
        self.assertFalse((mdir / "helper.exited").exists())
        self._release_helper(mdir)

    def test_pipe_reader_partial_lines_warm_scope_and_stability(self):
        script = self.root / "pipe_edge.py"
        script.write_text(PIPE_HOLDER_CHILD, encoding="utf-8")

        p = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-u",
                str(script),
                "partial_utf8",
                "stderr",
                str(self.root),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            bufsize=0,
            creationflags=log.NO_WINDOW,
        )
        buf = log.StderrBuffer(p.stderr, max_line=128)
        try:
            p.wait(5)
            lines = buf.snapshot(0.5)
            self.assertEqual(lines[0], "first line")
            self.assertEqual(lines[1], "partial \u20ac line")
            self.assertEqual(len(lines[2]), 128)
            self.assertEqual(lines[3], "final_no_nl")
        finally:
            buf.close(0.15)
        self.assertFalse(buf.is_alive())

        with CliProcess(
            [
                sys.executable,
                "-I",
                "-u",
                str(script),
                "warm_claude",
                "stderr",
                str(self.root),
            ],
            str(self.root),
            inference.cleanenv(),
            5,
            program="claude",
        ) as proc:
            cancel = threading.Event()
            turn1 = list(proc.claude_turn("one", cancel))
            self.assertEqual(turn1[-1]["result"], "First reply.")
            with self.assertRaises(ValueError) as ctx:
                list(proc.claude_turn("two", cancel))
            self.assertIn("About & updates", str(ctx.exception))
            self.assertNotIn("quota", str(ctx.exception).lower())
            self.assertEqual(getattr(ctx.exception, "log_exit_code", None), 1)
            self.assertEqual(
                log.sanitize_stderr(
                    getattr(ctx.exception, "log_stderr", ()),
                    program="claude",
                    exit_code=1,
                ),
                ["(1 unrecognised stderr line omitted)"],
            )

        with CliProcess(
            [
                sys.executable,
                "-I",
                "-u",
                str(script),
                "overloaded",
                "stderr",
                str(self.root),
            ],
            str(self.root),
            inference.cleanenv(),
            5,
            program="claude",
        ) as proc:
            cancel = threading.Event()
            with self.assertRaises(ValueError) as ctx:
                for ev in proc.one_shot("hi", cancel):
                    agents.read_event("claude", ev, False)
            self.assertIn("temporarily overloaded", str(ctx.exception).lower())
            self.assertNotIn("quota", str(ctx.exception).lower())

        log.record("generate", 1.0, "done", folder=None)

        base_threads = threading.active_count()
        base_handles = _process_handle_count()
        for i in range(10):
            mdir = self.root / f"stab-{i}"
            mdir.mkdir()
            self.addCleanup(self._release_helper, mdir)
            which = "stderr" if i % 2 == 0 else "stdout"
            with CliProcess(
                [sys.executable, "-I", "-u", str(script), "ok", which, str(mdir)],
                str(self.root),
                inference.cleanenv(),
                5,
                program="claude",
            ) as proc:
                evs = list(proc.one_shot("hi", threading.Event()))
                self.assertEqual(evs[-1]["result"], "Hello.")
            self.assertFalse(proc.stderr.is_alive())
            self.assertFalse(proc._stdout_reader.is_alive())
            self._release_helper(mdir)
        self.assertLessEqual(threading.active_count(), base_threads + 1)
        if base_handles:
            self.assertLessEqual(_process_handle_count(), base_handles + 30)

    def test_runtime_watch_exit_codes_live_http_cancel_replace_and_unload(self):
        child_code = (
            "import sys, time; "
            "sys.stderr.write('main: model loaded\\n'); sys.stderr.flush(); "
            "print('ready', flush=True); "
            "sys.stdin.read(); "
            "sys.stderr.write('GGML_ASSERT(n_tokens > 0) failed\\n'); sys.stderr.flush(); "
            "time.sleep(float(sys.argv[1])); "
            "sys.exit(int(sys.argv[2]))"
        )

        def spawn_dummy(delay=0.04, code=3):
            p = subprocess.Popen(
                [sys.executable, "-I", "-u", "-c", child_code, str(delay), str(code)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
                creationflags=log.NO_WINDOW,
            )
            self.assertEqual(p.stdout.readline().strip(), b"ready")
            return p

        def make_turn(deadline_offset=10.0):
            return types.SimpleNamespace(
                deadline=time.monotonic() + deadline_offset,
                cancel=threading.Event(),
            )

        with patch.object(inference, "free_ram", return_value=16000):
            for idx in range(5):
                rt = inference.Runtime()
                p = spawn_dummy(delay=0.04, code=3)
                rt.proc = p
                rt.stderr = log.StderrBuffer(p.stderr)
                turn = make_turn()
                try:
                    with self.assertRaises(RuntimeError) as ctx:
                        with rt.watch(turn):
                            p.stdin.close()
                            raise ConnectionResetError("connection lost")
                    self.assertEqual(
                        getattr(ctx.exception, "log_exit_code", None), 3, idx
                    )
                    self.assertIn("Model stopped unexpectedly", str(ctx.exception))
                    self.assertEqual(
                        getattr(ctx.exception, "log_error_type", None),
                        "ConnectionResetError",
                    )
                finally:
                    rt.stop()
                    p.stdout.close()

            rt = inference.Runtime()
            p = spawn_dummy(delay=0.0, code=3)
            rt.proc = p
            rt.stderr = log.StderrBuffer(p.stderr)
            try:
                p.stdin.close()
                self.assertEqual(p.wait(5), 3)
                with self.assertRaises(RuntimeError) as ctx:
                    with rt.watch(make_turn()):
                        raise ConnectionResetError("already dead")
                self.assertEqual(getattr(ctx.exception, "log_exit_code", None), 3)
            finally:
                rt.stop()
                p.stdout.close()

            rt = inference.Runtime()
            p = spawn_dummy(delay=0.0, code=3)
            rt.proc = p
            rt.stderr = log.StderrBuffer(p.stderr)
            try:
                t0 = time.perf_counter()
                with self.assertRaises(RuntimeError) as ctx:
                    with rt.watch(make_turn()):
                        raise HTTPError(
                            "http://127.0.0.1/v1", 500, "Server Error", {}, None
                        )
                self.assertLess(time.perf_counter() - t0, 0.5)
                self.assertIsNone(p.poll())
                self.assertIsNone(getattr(ctx.exception, "log_exit_code", None))
                self.assertEqual(
                    getattr(ctx.exception, "log_error_type", None), "HTTPError"
                )
                self.assertIn("HTTPError, HTTP 500", str(ctx.exception))
                self.assertNotIn("stopped unexpectedly", str(ctx.exception).lower())

                rt_quiet = inference.Runtime()
                rt_quiet.proc = p
                rt_quiet.stderr = None
                with self.assertRaises(RuntimeError) as ctx_q:
                    with rt_quiet.watch(make_turn()):
                        raise HTTPError(
                            "http://127.0.0.1/v1", 500, "Server Error", {}, None
                        )
                self.assertIsNone(getattr(ctx_q.exception, "log_exit_code", None))
                self.assertEqual(
                    getattr(ctx_q.exception, "log_error_type", None), "HTTPError"
                )
                self.assertIn("HTTPError, HTTP 500", str(ctx_q.exception))
                self.assertNotIn("stopped unexpectedly", str(ctx_q.exception).lower())

                class PrivateCustomError(Exception):
                    status_code = 400

                with self.assertRaises(RuntimeError) as ctx2:
                    with rt.watch(make_turn()):
                        raise PrivateCustomError("PRIVATEPROJECT secret")
                self.assertIsNone(getattr(ctx2.exception, "log_exit_code", None))
                self.assertEqual(
                    getattr(ctx2.exception, "log_error_type", None), "Error"
                )
                self.assertIn("Error, HTTP 400", str(ctx2.exception))
                self.assertNotIn("PrivateCustomError", str(ctx2.exception))
                self.assertNotIn("PRIVATEPROJECT", str(ctx2.exception))

                with self.assertRaises(RuntimeError) as ctx3:
                    with rt.watch(make_turn(deadline_offset=0.15)):
                        raise ConnectionResetError("live reset")
                self.assertIsNone(p.poll())
                self.assertIsNone(getattr(ctx3.exception, "log_exit_code", None))
                self.assertEqual(
                    getattr(ctx3.exception, "log_error_type", None),
                    "ConnectionResetError",
                )
                self.assertNotIn("stopped unexpectedly", str(ctx3.exception).lower())

                turn_cancel = make_turn()
                timer = threading.Timer(0.1, turn_cancel.cancel.set)
                timer.start()
                t0 = time.perf_counter()
                try:
                    with self.assertRaises(InterruptedError):
                        with rt.watch(turn_cancel):
                            raise ConnectionResetError("cancel during wait")
                finally:
                    timer.cancel()
                self.assertLess(time.perf_counter() - t0, 0.6)

                with self.assertRaises(RuntimeError) as ctx4:
                    with rt.watch(make_turn()):
                        rt.stop()
                        raise ConnectionResetError("deliberate unload")
                self.assertIsNone(getattr(ctx4.exception, "log_exit_code", None))
                self.assertNotIn("stopped unexpectedly", str(ctx4.exception).lower())
            finally:
                try:
                    p.stdin.close()
                except OSError:
                    pass
                rt.stop()
                p.stdout.close()

            rt = inference.Runtime()
            p1 = spawn_dummy(delay=0.0, code=3)
            p2 = spawn_dummy(delay=0.0, code=9)
            rt.proc = p1
            rt.stderr = log.StderrBuffer(p1.stderr)
            try:
                with self.assertRaises(RuntimeError) as ctx:
                    with rt.watch(make_turn(deadline_offset=0.15)):
                        p2.stdin.close()
                        self.assertEqual(p2.wait(5), 9)
                        with rt.lock:
                            rt.proc = p2
                        raise ConnectionResetError("replaced proc")
                self.assertIsNone(getattr(ctx.exception, "log_exit_code", None))
                self.assertIsNone(p1.poll())
            finally:
                with rt.lock:
                    rt.proc = p1
                try:
                    p1.stdin.close()
                except OSError:
                    pass
                rt.stop()
                p1.stdout.close()
                p2.stdout.close()
                p2.stderr.close()

    def test_deleting_data_removes_log_without_open_handles(self):
        log.record("init", 4.2, "done", folder=self.data)
        path = log.file_path(self.data)
        self.assertTrue(path.is_file())
        shutil.rmtree(self.data)
        self.assertFalse(path.exists())
        self.assertEqual(log.recent(self.data), [])

    def test_unwritable_log_never_fails_a_request_and_writes_stay_under_one_ms(self):
        blocked = self.root / "blocked"
        blocked.mkdir()
        (blocked / log.NAME).mkdir()
        log.record("generate", 12.0, "error", error=ValueError("x"), folder=blocked)

        db = store.initdb(blocked)
        self.addCleanup(db.close)
        events = []
        with patch.object(worker, "DATA", blocked):
            res = worker.request(
                {"op": "status"}, db, lambda k, **d: events.append((k, d))
            )
            self.assertIn("busy", res)
            worker.generate(
                {
                    "op": "generate",
                    "provider": "local",
                    "messages": [{"role": "user", "content": "hi"}],
                },
                profiles.current(db)[1],
                lambda k, **d: events.append((k, d)),
                folder=blocked,
            )
        self.assertEqual(events[-1][0], "error")

        log.record("save", 1.0, "done", folder=self.data)
        samples = []
        for _ in range(200):
            t0 = time.perf_counter()
            log.record("save", 3.5, "done", folder=self.data)
            samples.append((time.perf_counter() - t0) * 1000)
        med = statistics.median(samples)
        self.assertLess(med, 1.0, f"Median log write {med:.3f} ms exceeded 1 ms")

    def test_real_worker_pipe_skips_ok_status_keeps_failures_and_serves_details(self):
        cfg_file = self.root / "synapse.json"
        cfg_file.write_text(
            json.dumps(
                {
                    "data": str(self.data),
                    "runtimes": {
                        "vulkan": str(self.root / "missing-vk"),
                        "cuda": str(self.root / "missing-cu"),
                    },
                    "cli": {
                        "codex": str(self.root / "missing-codex.exe"),
                        "claude": str(self.root / "missing-claude.exe"),
                        "antigravity": str(self.root / "missing-agy.exe"),
                    },
                }
            ),
            encoding="utf-8",
        )
        env = {
            **inference.cleanenv(),
            "SYNAPSE_CONFIG": str(cfg_file),
            "SYNAPSE_VERSION": "0.2.0-dev",
        }
        proc = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-u",
                "-X",
                "utf8",
                str(Path(__file__).with_name("worker.py")),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            text=True,
            encoding="utf-8",
        )

        def ask(req_id, **payload):
            proc.stdin.write(json.dumps({"id": req_id, **payload}) + "\n")
            proc.stdin.flush()
            while True:
                line = proc.stdout.readline()
                self.assertTrue(line, "worker exited early")
                ev = json.loads(line)
                if ev["id"] == req_id and ev["kind"] in ("done", "error", "stopped"):
                    return ev

        try:
            init = ask("1", op="init")
            self.assertEqual(init["kind"], "done")
            gen = ask(
                "2",
                op="generate",
                provider="local",
                rev=init["data"]["rev"],
                messages=[
                    {"role": "user", "content": "transfer quarterly payroll alpha nine"}
                ],
            )
            self.assertEqual(gen["kind"], "error")
            size_before_polls = log.file_path(self.data).stat().st_size
            for idx in range(35):
                st = ask(f"st-{idx}", op="status")
                self.assertEqual(st["kind"], "done")
            self.assertEqual(log.file_path(self.data).stat().st_size, size_before_polls)

            details = ask("3", op="details")
            self.assertEqual(details["kind"], "done")
            text = details["data"]["text"]
            self.assertIn("Synapse: 0.2.0-dev", text)
            self.assertIn("Windows: Windows ", text)
            self.assertIn("Memory: ", text)
            self.assertIn("- Codex: disabled (not checked)", text)
            self.assertIn("| generate |", text)
            self.assertIn("ValueError", text)
            self.assertNotIn("| status |", text)
            self.assertNoSecrets(text, "real pipe details")
            raw_log = log.file_path(self.data).read_text("utf-8")
            self.assertNoSecrets(raw_log, "real pipe synapse.log")
        finally:
            proc.stdin.close()
            proc.wait(10)
            proc.stdout.close()
            proc.stderr.close()

        fail_code = (
            "import io, sys; "
            f"sys.path.insert(0, {str(Path(__file__).resolve().parent)!r}); "
            "import worker; "
            "worker.runtime.loaded = lambda: (_ for _ in ()).throw(RuntimeError('status fault')); "
            'sys.stdin = io.StringIO(\'{"id":"s1","op":"status"}\\n\'); '
            "worker.main()"
        )
        res = subprocess.run(
            [sys.executable, "-I", "-u", "-X", "utf8", "-c", fail_code],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
            creationflags=log.NO_WINDOW,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        preview = log.report(self.data)
        self.assertIn("| status |", preview)
        self.assertIn("| error | RuntimeError", preview)

    def test_gpu_code_allowlist_failed_versions_devices_damaged_rows_and_forbidden_context(
        self,
    ):
        leaked_tokens = (
            "VK_ERROR_PRIVATEPROJECT",
            "CUDA_ERROR_PRIVATESESSION",
            "VK_ERROR_SESSIONALPHA",
            "CUDA_ERROR_PRIVATEKEY",
            "cudaErrorSecretTitle",
            "CUBLAS_STATUS_SECRETFILE",
            "PRIVATEPROJECT.gguf",
            "PrivateLedger.txt",
            "PRIVATEPROJECT",
            "SESSION77",
            "PRIVATEBUILDNOTE",
            "PRIVATETITLE",
            "FORBIDDENPROMPT",
            "FORBIDDENPROJECT",
        )
        log.record(
            "generate",
            15.0,
            "error",
            error=RuntimeError("synthetic"),
            program="llama-server",
            exit_code=7,
            stderr=[
                r"ggml_vulkan: out of device memory in C:\synthetic\VK_ERROR_PRIVATEPROJECT.gguf",
                "CUDA_ERROR_PRIVATESESSION out of device memory",
                "GPU out of memory: VK_ERROR_SESSIONALPHA CUDA_ERROR_PRIVATEKEY",
                "CUDA out of memory: cudaErrorSecretTitle",
                "CUDA out of memory: CUBLAS_STATUS_SECRETFILE",
                "ggml_vulkan: VK_ERROR_OUT_OF_DEVICE_MEMORY failed to allocate 2048 MiB",
                "CUDA_ERROR_OUT_OF_MEMORY: cudaMalloc failed",
                "cudaErrorMemoryAllocation in ggml_cuda",
                "CUBLAS_STATUS_ALLOC_FAILED out of memory",
            ],
            folder=self.data,
        )
        raw_log = log.file_path(self.data).read_text("utf-8")
        for token in leaked_tokens:
            self.assertNotIn(token, raw_log, f"Leaked {token} to synapse.log")
        for kept in (
            "vulkan: out of graphics memory",
            "cuda: out of graphics memory",
            "VK_ERROR_OUT_OF_DEVICE_MEMORY",
            "CUDA_ERROR_OUT_OF_MEMORY",
            "cudaErrorMemoryAllocation",
            "CUBLAS_STATUS_ALLOC_FAILED",
            "2048 MiB",
        ):
            self.assertIn(kept, raw_log)

        forbidden_lines = [
            "PROMPT: FORBIDDENPROMPT",
            '{"title": "FORBIDDENPROJECT"}',
        ]
        self.assertNotIn(
            "403", " ".join(log.sanitize_stderr(forbidden_lines, program="claude"))
        )
        self.assertNotIn(
            "forbidden",
            " ".join(log.sanitize_stderr(forbidden_lines, program="claude")).lower(),
        )
        neutral_msg = log.diagnose("claude", 1, forbidden_lines)
        self.assertIn("About & updates", neutral_msg)
        self.assertNotIn("refused access", neutral_msg.lower())

        real_403_msg = log.diagnose("claude", 1, ["HTTP 403 Forbidden: access denied"])
        self.assertIn("refused access", real_403_msg.lower())
        self.assertIn(
            "auth: access forbidden (HTTP 403)",
            log.sanitize_stderr(
                ["HTTP 403 Forbidden: access denied"], program="claude"
            ),
        )

        path = log.file_path(self.data)
        with path.open("a", encoding="utf-8") as out:
            out.write(
                json.dumps(
                    {
                        "time": "2026-12-25T11:01:00Z",
                        "version": "PRIVATEBUILDNOTE",
                        "request": "generate",
                        "duration_ms": 11.0,
                        "outcome": "error",
                        "error_type": "PRIVATETITLE",
                        "program": "llama-server",
                        "exit_code": 7,
                        "stderr": [
                            "vulkan: out of graphics memory (VK_ERROR_PRIVATEPROJECT)",
                            "cuda: out of graphics memory (cudaErrorSecretTitle)",
                            "cuda: out of graphics memory (CUBLAS_STATUS_SECRETFILE)",
                            "vulkan: out of graphics memory (VK_ERROR_OUT_OF_DEVICE_MEMORY)",
                        ],
                    }
                )
                + "\n"
            )
            out.write(
                json.dumps(
                    {
                        "time": "2026-12-25T11:02:00Z",
                        "version": "0.2.0",
                        "request": [],
                        "duration_ms": 5.0,
                        "outcome": "done",
                        "error_type": None,
                    }
                )
                + "\n"
            )
            out.write(
                json.dumps(
                    {
                        "time": "2026-12-25T11:03:00Z",
                        "version": "0.2.0",
                        "request": "save",
                        "duration_ms": 2.5,
                        "outcome": "done",
                        "error_type": None,
                    }
                )
                + "\n"
            )

        vk_dir = self.root / "vk-bad"
        vk_dir.mkdir()
        (vk_dir / "llama-server.exe").write_bytes(b"stub")

        def failing_version(args, **kwargs):
            exe = str(args[0])
            if "llama-server" in exe:
                return subprocess.CompletedProcess(
                    args, 1, "", "Error in 1.2.3-PRIVATEPROJECT.gguf\n"
                )
            return subprocess.CompletedProcess(
                args, 1, "", "error opening 1.2.3-PrivateLedger.txt\n"
            )

        real_cards = (
            "NVIDIA GeForce RTX 4060 Laptop GPU",
            "AMD Radeon 780M Graphics",
            "AMD Radeon(TM) Vega 8 Graphics",
            "NVIDIA GeForce RTX 2060 with Max-Q Design",
            "Intel(R) Arc(TM) 140V GPU (16GB)",
            "NVIDIA RTX 4000 SFF Ada Generation",
            "Snapdragon(R) X Elite - X1E78100 - Qualcomm(R) Adreno(TM) GPU",
        )
        for name in real_cards:
            self.assertEqual(log._safe_gpu_label(name), name)

        with (
            patch.object(
                profiles, "RUNTIMES", {"vulkan": vk_dir, "cuda": self.root / "no-cu"}
            ),
            patch.object(
                fit,
                "devices",
                return_value=[
                    {"name": "PRIVATEPROJECT SESSION77", "total": 8192, "free": 7168},
                    {
                        "name": "NVIDIA GeForce RTX 4060 PRIVATEPROJECT SESSION77",
                        "total": 8192,
                        "free": 4096,
                    },
                    {"name": "AMD PRIVATEPROJECT.gguf", "total": 8192, "free": 4096},
                    {
                        "name": "Intel(R) Arc A770 PRIVATEPROJECT",
                        "total": 8192,
                        "free": 4096,
                    },
                    {
                        "name": "NVIDIA GeForce RTX 4060 Laptop GPU",
                        "total": 8192,
                        "free": 7168,
                    },
                    {"name": "AMD Radeon 780M Graphics", "total": 4096, "free": 3072},
                ],
            ),
            patch.object(agents, "binary", side_effect=lambda n: f"C:\\fake\\{n}.exe"),
            patch.object(log.subprocess, "run", side_effect=failing_version),
        ):
            preview = log.report(
                self.data, enabled_clis=("codex", "claude", "antigravity")
            )

        for token in leaked_tokens:
            self.assertNotIn(token, preview, f"Leaked {token} to report preview")
        self.assertIn("Graphics device (8,192 MiB total, 7,168 MiB free)", preview)
        self.assertEqual(
            preview.count("Graphics device (8,192 MiB total, 4,096 MiB free)"), 3
        )
        self.assertIn(
            "NVIDIA GeForce RTX 4060 Laptop GPU (8,192 MiB total, 7,168 MiB free)",
            preview,
        )
        self.assertIn(
            "AMD Radeon 780M Graphics (4,096 MiB total, 3,072 MiB free)", preview
        )
        self.assertIn("installed (version unavailable)", preview)
        self.assertIn("version=unknown | generate | 11 ms | error | Error", preview)
        self.assertIn("2026-12-25T11:03:00Z | v0.2.0 | save | 2.5 ms | done", preview)
        self.assertIn("VK_ERROR_OUT_OF_DEVICE_MEMORY", preview)

    def test_locked_reader_bounds_size_and_recovers_after_unlock(self):
        cap = 50_000
        keep = 30_000
        for _ in range(300):
            log.record(
                "save",
                1.0,
                "done",
                folder=self.data,
                max_bytes=cap,
                keep_bytes=keep,
            )
        path = log.file_path(self.data)
        self.assertLessEqual(path.stat().st_size, cap)

        db = store.initdb(self.data)
        self.addCleanup(db.close)
        with path.open("rb"):
            for _ in range(200):
                log.record(
                    "save",
                    2.0,
                    "done",
                    folder=self.data,
                    max_bytes=cap,
                    keep_bytes=keep,
                )
            size_locked = path.stat().st_size
            self.assertLessEqual(size_locked, cap)
            events = []
            with (
                patch.object(worker, "DATA", self.data),
                patch.object(log, "MAX_BYTES", cap),
                patch.object(log, "KEEP_BYTES", keep),
            ):
                worker.generate(
                    {
                        "op": "generate",
                        "provider": "local",
                        "messages": [{"role": "user", "content": "hi"}],
                    },
                    profiles.current(db)[1],
                    lambda k, **d: events.append((k, d)),
                    folder=self.data,
                )
                self.assertEqual(events[-1][0], "error")
                self.assertLessEqual(path.stat().st_size, cap)

        log.record(
            "save",
            3.3,
            "done",
            folder=self.data,
            max_bytes=cap,
            keep_bytes=keep,
        )
        size_after_unlock = path.stat().st_size
        self.assertLessEqual(size_after_unlock, keep)
        self.assertEqual(log.recent(self.data, limit=1)[-1]["request"], "save")
        self.assertEqual(
            [p.name for p in self.data.iterdir() if p.name.startswith(".synapse-log")],
            [],
        )

        for err in (
            OSError(errno.ENOSPC, "No space left on device"),
            PermissionError(errno.EACCES, "Access denied"),
        ):
            events = []
            with (
                patch.object(worker, "DATA", self.data),
                patch.object(log, "MAX_BYTES", 100),
                patch.object(log, "KEEP_BYTES", 80),
                patch.object(log.os, "replace", side_effect=err),
            ):
                worker.generate(
                    {
                        "op": "generate",
                        "provider": "local",
                        "messages": [{"role": "user", "content": "hi"}],
                    },
                    profiles.current(db)[1],
                    lambda k, **d: events.append((k, d)),
                    folder=self.data,
                )
                self.assertEqual(events[-1][0], "error")
                self.assertLessEqual(path.stat().st_size, size_after_unlock)
                self.assertEqual(
                    [
                        p.name
                        for p in self.data.iterdir()
                        if p.name.startswith(".synapse-log")
                    ],
                    [],
                )

    def test_structured_cli_errors_51_documented_texts_and_negatives(self):
        claude_cases = [
            ("Not logged in \u00b7 Please run /login", "sign-in"),
            ("Login expired \u00b7 Please run /login", "sign-in"),
            ("API Error: 401 Invalid authentication credentials", "sign-in"),
            ("Failed to authenticate: OAuth token revoked", "sign-in"),
            ("API Error: 401 OAuth token has expired", "sign-in"),
            ("Invalid API key \u00b7 Please run /login", "sign-in"),
            ("Invalid API key", "sign-in"),
            (
                "Your account does not have access to Claude. Please login again or contact your administrator.",
                "refused access",
            ),
            ("You've hit your session limit \u00b7 resets 3pm", "quota or rate limit"),
            (
                "You've hit your weekly limit \u00b7 resets Monday 9am",
                "quota or rate limit",
            ),
            ("You've hit your Opus limit \u00b7 resets 3pm", "quota or rate limit"),
            ("Credit balance is too low", "quota or rate limit"),
            ("You've hit your monthly spend limit", "quota or rate limit"),
            (
                "API Error: Request rejected (429) \u00b7 this may be a temporary capacity issue",
                "overloaded",
            ),
            (
                "API Error: Server is temporarily limiting requests (not your usage limit)",
                "overloaded",
            ),
            ("API Error: Repeated 529 Overloaded errors", "overloaded"),
            (
                'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
                "overloaded",
            ),
            ("API Error: 500 Internal server error", "server error"),
            (
                'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
                "server error",
            ),
            (
                'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}',
                "sign-in",
            ),
            (
                'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
                "quota or rate limit",
            ),
            ("Unable to connect to API (ConnectionRefused)", "could not reach"),
            ("Unable to connect to API (ENOTFOUND)", "could not reach"),
            ("API Error: Unable to connect to API (ECONNREFUSED)", "could not reach"),
            ("Request timed out", "could not reach"),
            ("Couldn't connect through your proxy (ECONNREFUSED)", "could not reach"),
            (
                "SSL certificate verification failed. Check your proxy or corporate SSL certificates",
                "could not reach",
            ),
            ("unable to get local issuer certificate", "could not reach"),
            (
                "There's an issue with the selected model (opus-9). It may not exist or you may not have access to it.",
                "configured model",
            ),
            (
                "Claude Opus is not available with the Claude Pro plan",
                "configured model",
            ),
            ("Prompt is too long", "too long"),
            ("Input is too long for requested model", "too long"),
            ("error: unknown option '--restricted'", "Update Claude Code"),
        ]
        codex_cases = [
            (
                "You\u2019ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:05 PM.",
                "quota or rate limit",
            ),
            ("You've hit your usage limit. Try again later.", "quota or rate limit"),
            ("rate limit exceeded: too many requests", "quota or rate limit"),
            (
                "Quota exceeded. Check your plan and billing details.",
                "quota or rate limit",
            ),
            (
                "Your workspace is out of credits. Add credits to continue.",
                "quota or rate limit",
            ),
            (
                "exceeded retry limit, last status: 429 Too Many Requests",
                "quota or rate limit",
            ),
            (
                "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://example.invalid/v1/responses",
                "sign-in",
            ),
            ("unexpected status 403 Forbidden: Unknown error", "refused access"),
            (
                "unexpected status 503 Service Unavailable: Unknown error",
                "server error",
            ),
            (
                "Selected model is at capacity. Please try a different model.",
                "overloaded",
            ),
            (
                "We\u2019re currently experiencing high demand, which may cause temporary errors.",
                "overloaded",
            ),
            (
                "stream disconnected before completion: error sending request for url (https://example.invalid/v1/responses)",
                "interrupted",
            ),
            (
                "Connection failed: error sending request for url (https://example.invalid/v1/responses)",
                "could not reach",
            ),
            (
                "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
                "too long",
            ),
            (
                "unexpected status 404 Not Found: The model `gpt-9` does not exist or you do not have access to it.",
                "configured model",
            ),
            (
                'unexpected status 400 Bad Request: {"detail":"The \'gpt-9\' model is not supported when using Codex with a ChatGPT account."}',
                "configured model",
            ),
            (
                "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.",
                "refused access",
            ),
            ("error: unexpected argument '--ignore-user-config' found", "Update Codex"),
        ]
        self.assertEqual(len(claude_cases) + len(codex_cases), 51)

        for prog, cases in (("claude", claude_cases), ("codex", codex_cases)):
            for text, expected in cases:
                with self.subTest(prog=prog, text=text[:50]):
                    ev = (
                        {"type": "result", "is_error": True, "result": text}
                        if prog == "claude"
                        else {"type": "turn.failed", "error": {"message": text}}
                    )
                    with self.assertRaises(ValueError) as ctx:
                        agents.read_event(prog, ev, False)
                    msg = str(ctx.exception)
                    self.assertIn(expected.lower(), msg.lower())
                    self.assertNotIn(log.DETAILS_HINT, msg)
                    if expected == "overloaded":
                        self.assertNotIn("quota", msg.lower())
                    facts = log.sanitize_stderr(
                        (),
                        program=prog,
                        structured=getattr(ctx.exception, "log_structured", ()),
                    )
                    self.assertTrue(facts, f"expected safe fact for {text!r}")
                    for fact in facts:
                        self.assertTrue(
                            log._is_safe_fact(fact), f"unsafe fact {fact!r}"
                        )

        for prog in ("claude", "codex"):
            for bad in (
                "PROMPT: You've hit your usage limit SECRET_TOKEN_1",
                "User asked about Prompt is too long SECRET_TOKEN_2",
                "Opaque provider failure SECRET_TOKEN_3",
            ):
                ev = (
                    {"type": "result", "is_error": True, "result": bad}
                    if prog == "claude"
                    else {"type": "turn.failed", "error": {"message": bad}}
                )
                with self.assertRaises(ValueError) as ctx:
                    agents.read_event(prog, ev, False)
                msg = str(ctx.exception)
                self.assertIn(log.DETAILS_HINT, msg)
                self.assertIn("Check login and quota", msg)
                self.assertNotIn("SECRET_TOKEN", msg)
                log.record(
                    "generate", 5.0, "error", error=ctx.exception, folder=self.data
                )

            for echo in (
                "PROMPT: You've hit your usage limit",
                "PROMPT: Prompt is too long",
                "PROMPT: Invalid API key",
            ):
                stderr_msg = log.diagnose(prog, 1, [echo])
                self.assertIn(log.DETAILS_HINT, stderr_msg)

        raw_log = log.file_path(self.data).read_text("utf-8")
        self.assertNotIn("SECRET_TOKEN", raw_log)

    def test_cli_write_errors_errno22_32_unsubscribe_and_session_retirement(self):
        gone_code = "import sys; sys.stderr.write('HTTP 503 Service Unavailable\\n'); sys.exit(7)"
        with CliProcess(
            [sys.executable, "-I", "-u", "-c", gone_code],
            str(self.root),
            inference.cleanenv(),
            10,
            program="claude",
        ) as proc:
            deadline = time.monotonic() + 5
            while proc.process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(proc.process.poll(), 7)
            with self.assertRaises(ValueError) as ctx:
                list(proc.one_shot("hello", threading.Event()))
            self.assertIn("server error", str(ctx.exception).lower())
            self.assertNotIn("Errno", str(ctx.exception))
            self.assertEqual(getattr(ctx.exception, "log_program", None), "claude")
            self.assertEqual(getattr(ctx.exception, "log_exit_code", None), 7)

        early_claude = "import sys; sys.stderr.write(\"error: unexpected argument '--restricted' found\\n\"); sys.exit(2)"
        long_prompt = "Review this code.\n" + ("x = 1\n" * 4000)
        with CliProcess(
            [sys.executable, "-I", "-u", "-c", early_claude],
            str(self.root),
            inference.cleanenv(),
            10,
            program="claude",
        ) as proc:
            with self.assertRaises(ValueError) as ctx:
                list(proc.claude_turn(long_prompt, threading.Event()))
            self.assertIn("Update Claude Code", str(ctx.exception))
            self.assertNotIn("Broken pipe", str(ctx.exception))
            self.assertNotIn("Errno", str(ctx.exception))
            self.assertEqual(getattr(ctx.exception, "log_exit_code", None), 2)
            self.assertFalse(proc.available)

        alive_code = "import sys, time; sys.stdin.close(); time.sleep(5)"
        with CliProcess(
            [sys.executable, "-I", "-u", "-c", alive_code],
            str(self.root),
            inference.cleanenv(),
            10,
            program="claude",
        ) as proc:
            with patch.object(
                proc,
                "_write_stdin",
                side_effect=BrokenPipeError(errno.EPIPE, "Broken pipe"),
            ):
                with self.assertRaises(ValueError) as ctx:
                    list(proc.claude_turn("hello", threading.Event()))
            msg = str(ctx.exception)
            self.assertNotIn("stopped unexpectedly", msg.lower())
            self.assertNotIn("Broken pipe", msg)
            self.assertNotIn("Errno", msg)
            self.assertIsNone(getattr(ctx.exception, "log_exit_code", None))
            self.assertEqual(
                getattr(ctx.exception, "log_error_type", None), "BrokenPipeError"
            )
            self.assertFalse(proc.available)

            cancelled = threading.Event()
            cancelled.set()
            with patch.object(
                proc,
                "_write_stdin",
                side_effect=OSError(errno.EINVAL, "Invalid argument"),
            ):
                self.assertEqual(list(proc.claude_turn("hello", cancelled)), [])

        codex_complete_die = r"""
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    m = req.get("method")
    if m == "initialize":
        print(json.dumps({"id": req["id"], "result": {}}), flush=True)
    elif m == "config/read":
        print(json.dumps({"id": req["id"], "result": {"config": {}}}), flush=True)
    elif m == "thread/start":
        print(json.dumps({"id": req["id"], "result": {"thread": {"id": "th-1", "ephemeral": True}, "sandbox": {"type": "readOnly"}, "approvalPolicy": "never", "modelProvider": "openai", "model": "gpt-test"}}), flush=True)
    elif m == "turn/start":
        print(json.dumps({"id": req["id"], "result": {"turn": {"id": "tu-1"}}}), flush=True)
        print(json.dumps({"method": "item/agentMessage/delta", "params": {"threadId": "th-1", "turnId": "tu-1", "itemId": "i1", "delta": "Complete reply."}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"threadId": "th-1", "turn": {"id": "tu-1", "status": "completed"}}}), flush=True)
        sys.exit(0)
"""
        with CliProcess(
            [sys.executable, "-I", "-u", "-c", codex_complete_die],
            str(self.root),
            inference.cleanenv(),
            10,
            program="codex",
        ) as proc:
            th = codex_stream.open_thread(proc, str(self.root), "", threading.Event())
            orig_rpc = proc.rpc

            def rpc_fail_unsub(**fields):
                if fields.get("method") == "thread/unsubscribe":
                    raise OSError(errno.EINVAL, "Invalid argument")
                return orig_rpc(**fields)

            with patch.object(proc, "rpc", side_effect=rpc_fail_unsub):
                evs = list(codex_stream.turn(proc, th, "hi", threading.Event()))
            text = "".join(
                e.get("text", "") for e in evs if e.get("type") == "text.delta"
            )
            self.assertEqual(text, "Complete reply.")
            self.assertFalse(proc.available)

        codex_die_before_turn = r"""
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    m = req.get("method")
    if m == "initialize":
        print(json.dumps({"id": req["id"], "result": {}}), flush=True)
    elif m == "config/read":
        print(json.dumps({"id": req["id"], "result": {"config": {}}}), flush=True)
    elif m == "thread/start":
        print(json.dumps({"id": req["id"], "result": {"thread": {"id": "th-1", "ephemeral": True}, "sandbox": {"type": "readOnly"}, "approvalPolicy": "never", "modelProvider": "openai", "model": "gpt-test"}}), flush=True)
        sys.stderr.write("Error: opaque failure\n")
        sys.stderr.flush()
        sys.exit(7)
"""
        with CliProcess(
            [sys.executable, "-I", "-u", "-c", codex_die_before_turn],
            str(self.root),
            inference.cleanenv(),
            10,
            program="codex",
        ) as proc:
            th = codex_stream.open_thread(proc, str(self.root), "", threading.Event())
            deadline = time.monotonic() + 5
            while proc.process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.01)
            with self.assertRaises(ValueError) as ctx:
                list(codex_stream.turn(proc, th, "hi", threading.Event()))
            self.assertNotIn("Errno", str(ctx.exception))
            self.assertIn(log.DETAILS_HINT, str(ctx.exception))
            self.assertEqual(getattr(ctx.exception, "log_program", None), "codex")
            self.assertEqual(getattr(ctx.exception, "log_exit_code", None), 7)
            self.assertFalse(proc.available)
        self.assertTrue(proc.process.stdin.closed)
        self.assertTrue(proc.process.stdout.closed)
        self.assertTrue(proc.process.stderr.closed)

        codex_incomplete = r"""
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    m = req.get("method")
    if m == "initialize":
        print(json.dumps({"id": req["id"], "result": {}}), flush=True)
    elif m == "config/read":
        print(json.dumps({"id": req["id"], "result": {"config": {}}}), flush=True)
    elif m == "thread/start":
        print(json.dumps({"id": req["id"], "result": {"thread": {"id": "th-1", "ephemeral": True}, "sandbox": {"type": "readOnly"}, "approvalPolicy": "never", "modelProvider": "openai", "model": "gpt-test"}}), flush=True)
    elif m == "turn/start":
        print(json.dumps({"id": req["id"], "result": {"turn": {"id": "tu-1"}}}), flush=True)
        print(json.dumps({"method": "item/agentMessage/delta", "params": {"threadId": "th-1", "turnId": "tu-1", "itemId": "i1", "delta": "Partial"}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"threadId": "th-1", "turn": {"id": "wrong-turn", "status": "completed"}}}), flush=True)
        sys.exit(0)
"""
        with CliProcess(
            [sys.executable, "-I", "-u", "-c", codex_incomplete],
            str(self.root),
            inference.cleanenv(),
            10,
            program="codex",
        ) as proc:
            th = codex_stream.open_thread(proc, str(self.root), "", threading.Event())
            with self.assertRaises(ValueError):
                list(codex_stream.turn(proc, th, "hi", threading.Event()))
            self.assertFalse(proc.available)

        silent_cli = self.root / "silent-claude.exe"
        silent_cli.write_bytes(b"stub")
        cfg = types.SimpleNamespace(
            localOnly=False,
            firstToken=0.5,
            stall=0.5,
            idleMinutes=15,
            cli={"claude": CLI(enabled=True, keepWarm=False)},
        )
        with (
            patch.object(agents, "DATA", self.root),
            patch.object(agents, "check", return_value={"ready": True, "plan": True}),
            patch.object(
                agents,
                "argv",
                return_value=[
                    sys.executable,
                    "-I",
                    "-u",
                    "-c",
                    "import time; time.sleep(5)",
                ],
            ),
        ):
            with self.assertRaises(TimeoutError) as tctx:
                agents.run_cli(
                    "claude",
                    cfg.cli["claude"],
                    "hello",
                    cfg,
                    {},
                    lambda *_, **__: None,
                    threading.Event(),
                )
            self.assertIn("Provider timed out", str(tctx.exception))
            self.assertEqual(getattr(tctx.exception, "log_program", None), "claude")

    def test_signin_check_distinction_and_host_copies_warning(self):
        host_copy_warn = "llama_context: failed to allocate the layer input device buffer, using host copies"
        msg_warn = log.diagnose(
            "llama-server", 1, [host_copy_warn, "something unknown"]
        )
        self.assertIn("Model stopped unexpectedly", msg_warn)
        self.assertNotIn("memory", msg_warn.lower())
        facts_warn = log.sanitize_stderr([host_copy_warn], program="llama-server")
        self.assertFalse(any("out of system memory" in f for f in facts_warn))

        real_cpu_oom = log.diagnose(
            "llama-server",
            1,
            [
                "ggml_backend_cpu_buffer_type_alloc_buffer: failed to allocate buffer of size 9663676416"
            ],
        )
        self.assertIn("Not enough memory to load this model", real_cpu_oom)
        real_gpu_oom = log.diagnose(
            "llama-server",
            1,
            [
                "llama_model_load: error loading model: unable to allocate Vulkan0 buffer"
            ],
        )
        self.assertIn("Not enough graphics memory", real_gpu_oom)

        slot = types.SimpleNamespace(process=None, next=None, key=None)
        cfg = profiles.Settings()
        profile = cfg.cli["claude"]

        with (
            patch.object(agents, "binary", return_value="C:\\fake\\claude.exe"),
            patch.object(
                agents,
                "probe",
                return_value=subprocess.CompletedProcess(
                    ["claude"], 1, b'{"loggedIn": false}', b""
                ),
            ),
        ):
            with self.assertRaisesRegex(ValueError, "Sign-in required"):
                agents.ready(slot, "claude", profile, cfg, threading.Event())
            with self.assertRaises(quota.SignedOut):
                quota.read("claude")

        with patch.object(
            agents, "binary", side_effect=ValueError("codex CLI missing")
        ):
            with self.assertRaises(ValueError) as ctx:
                agents.ready(slot, "codex", cfg.cli["codex"], cfg, threading.Event())
            self.assertIn("missing", str(ctx.exception).lower())
            self.assertNotIn("sign-in required", str(ctx.exception).lower())
            with self.assertRaises(ValueError) as qctx:
                quota.read("codex")
            self.assertNotIsInstance(qctx.exception, quota.SignedOut)

        for name in ("claude", "codex", "antigravity"):
            with (
                patch.object(agents, "binary", return_value=f"C:\\fake\\{name}.exe"),
                patch.object(
                    agents,
                    "probe",
                    return_value=subprocess.CompletedProcess(
                        [name], 4, b"", b"opaque failure\n"
                    ),
                ),
            ):
                with self.assertRaises(ValueError) as ctx:
                    agents.ready(slot, name, cfg.cli[name], cfg, threading.Event())
                self.assertIn("Could not check", str(ctx.exception))
                self.assertNotIn("Sign-in required", str(ctx.exception))
                self.assertEqual(getattr(ctx.exception, "log_exit_code", None), 4)
                with self.assertRaises(ValueError) as qctx:
                    quota.read(name)
                self.assertNotIsInstance(qctx.exception, quota.SignedOut)
                self.assertEqual(getattr(qctx.exception, "log_exit_code", None), 4)

        with (
            patch.object(agents, "binary", return_value="C:\\fake\\claude.exe"),
            patch.object(
                agents,
                "probe",
                side_effect=subprocess.TimeoutExpired(["claude"], 12),
            ),
        ):
            with self.assertRaises(TimeoutError) as ctx:
                agents.ready(slot, "claude", profile, cfg, threading.Event())
            self.assertIn("timed out", str(ctx.exception).lower())
            self.assertEqual(
                getattr(ctx.exception, "log_error_type", None), "TimeoutExpired"
            )
            with self.assertRaises(ValueError) as qctx:
                quota.read("claude")
            self.assertNotIsInstance(qctx.exception, quota.SignedOut)
            self.assertEqual(
                getattr(qctx.exception, "log_error_type", None), "TimeoutExpired"
            )

        with (
            patch.object(agents, "binary", return_value="C:\\fake\\claude.exe"),
            patch.object(
                agents,
                "probe",
                return_value=subprocess.CompletedProcess(
                    ["claude"], 0, b"not-json", b""
                ),
            ),
        ):
            with self.assertRaises(ValueError) as ctx:
                agents.ready(slot, "claude", profile, cfg, threading.Event())
            self.assertIn("unexpected status output", str(ctx.exception).lower())
            self.assertEqual(
                getattr(ctx.exception, "log_error_type", None), "JSONDecodeError"
            )
            with self.assertRaises(ValueError) as qctx:
                quota.read("claude")
            self.assertNotIsInstance(qctx.exception, quota.SignedOut)
            self.assertEqual(
                getattr(qctx.exception, "log_error_type", None), "JSONDecodeError"
            )

    def test_local_runtime_lifetime_single_server_and_controls(self):
        class FakeProc:
            def __init__(self, *, exit_gate=None, block_wait=False):
                self.exit_gate = exit_gate
                self.block_wait = block_wait
                self.code = None
                self.terminates = 0
                self.kills = 0
                self.stderr = None

            def poll(self):
                if self.exit_gate is not None and self.exit_gate.is_set():
                    self.code = 0
                return self.code

            def terminate(self):
                self.terminates += 1
                if self.exit_gate is None and not self.block_wait:
                    self.code = 0

            def kill(self):
                self.kills += 1
                if self.exit_gate is None and not self.block_wait:
                    self.code = -9

            def wait(self, timeout=None):
                if self.code is not None:
                    return self.code
                if self.exit_gate is not None:
                    if self.exit_gate.wait(0.05 if self.block_wait else timeout):
                        self.code = 0
                        return 0
                raise subprocess.TimeoutExpired("fake", timeout or 0)

        class FakeStderr:
            def __init__(self):
                self.closes = 0

            def mark(self, wait=0.05):
                return 0

            def snapshot(self, wait=0.2, *, since=0):
                return ()

            def close(self, wait=0.15):
                self.closes += 1

        rt = inference.Runtime()
        proc_a = FakeProc()
        rt.proc = proc_a
        rt.stderr = FakeStderr()
        rt.label = "ModelA"
        rt.idle = 0
        rt.last = time.monotonic() - 10
        snap_hit = threading.Event()
        resume_maint = threading.Event()
        orig_free = inference.free_ram

        def paused_free():
            snap_hit.set()
            resume_maint.wait(5)
            return orig_free()

        rt.idle = 9999
        with patch.object(inference, "free_ram", side_effect=paused_free):
            t_maint = threading.Thread(target=rt.maintenance)
            t_maint.start()
            self.assertTrue(snap_hit.wait(2))
            tok = rt.begin_activity()
            resume_maint.set()
            t_maint.join(2)
            self.assertIs(rt.proc, proc_a)
            self.assertEqual(proc_a.terminates, 0)
            rt.end_activity(tok)

        snap_hit.clear()
        resume_maint.clear()
        proc_b = FakeProc()
        with patch.object(inference, "free_ram", side_effect=paused_free):
            t_maint = threading.Thread(target=rt.maintenance)
            t_maint.start()
            self.assertTrue(snap_hit.wait(2))
            with rt.lock:
                rt.proc = proc_b
                rt.stderr = FakeStderr()
                rt.label = "ModelB"
            resume_maint.set()
            t_maint.join(2)
            self.assertIs(rt.proc, proc_b)
            self.assertEqual(proc_b.terminates, 0)

        rt2 = inference.Runtime()
        proc_reuse = FakeProc()
        rt2.proc = proc_reuse
        rt2.stderr = FakeStderr()
        rt2.label = "ModelReuse"
        guard_seen = threading.Event()
        release_guard = threading.Event()

        def slow_low_ram():
            guard_seen.set()
            release_guard.wait(5)
            return 100

        turn1 = types.SimpleNamespace(
            deadline=time.monotonic() + 60, cancel=threading.Event()
        )
        with (
            patch.object(inference, "RESERVE", 2100),
            patch.object(inference, "free_ram", side_effect=slow_low_ram),
        ):
            with rt2.watch(turn1):
                self.assertTrue(guard_seen.wait(2))
            release_guard.set()
            time.sleep(0.1)
        self.assertIs(rt2.proc, proc_reuse)
        self.assertEqual(proc_reuse.terminates, 0)

        model_file = self.root / "tiny.gguf"
        model_file.write_bytes(b"GGUF" + b"\x00" * 16)
        rt_dir = self.root / "rt-fake"
        rt_dir.mkdir()
        (rt_dir / "llama-server.exe").write_bytes(b"stub")
        m_cfg = profiles.Local(label="Tiny", path=str(model_file), runtime="vulkan")

        rt3 = inference.Runtime()
        gate = threading.Event()
        stuck = FakeProc(exit_gate=gate, block_wait=True)
        stuck_err = FakeStderr()
        rt3.proc = stuck
        rt3.stderr = stuck_err
        rt3.label = "Old"
        rt3.stop(wait=False)
        self.assertFalse(rt3.stop(wait=False))
        self.assertEqual(rt3.loaded(), "")

        cancel_ev = threading.Event()
        threading.Timer(0.08, cancel_ev.set).start()
        with (
            patch.object(inference, "RUNTIMES", {"vulkan": rt_dir}),
            patch.object(inference, "free_ram", return_value=16000) as ram_mock,
            patch.object(inference.subprocess, "Popen") as popen_mock,
        ):
            t0 = time.monotonic()
            with self.assertRaises(InterruptedError):
                rt3.load(m_cfg, lambda *_, **__: None, cancel_ev)
            self.assertLess(time.monotonic() - t0, 1.5)
            ram_mock.assert_not_called()
            popen_mock.assert_not_called()

        with (
            patch.object(inference, "RUNTIMES", {"vulkan": rt_dir}),
            patch.object(inference, "free_ram", return_value=16000) as ram_mock,
            patch.object(inference.subprocess, "Popen") as popen_mock,
        ):
            with self.assertRaisesRegex(RuntimeError, "still stopping"):
                rt3.load(m_cfg, lambda *_, **__: None, threading.Event())
            ram_mock.assert_not_called()
            popen_mock.assert_not_called()
            self.assertEqual(stuck.terminates, 1)
            self.assertEqual(stuck.kills, 1)
            self.assertEqual(stuck_err.closes, 1)

        gate.set()
        launched = []

        def spawn_one(*_, **__):
            p = FakeProc()
            launched.append(p)
            return p

        with (
            patch.object(inference, "RUNTIMES", {"vulkan": rt_dir}),
            patch.object(inference, "free_ram", return_value=16000),
            patch.object(inference.subprocess, "Popen", side_effect=spawn_one),
            patch.object(log, "StderrBuffer", side_effect=lambda *_: FakeStderr()),
            patch.object(
                rt3,
                "call",
                side_effect=[
                    {"status": "ok"},
                    {"data": [{"meta": {"n_ctx_train": 4096}}]},
                    {"default_generation_settings": {"n_ctx": 4096}},
                ],
            ),
        ):
            rt3.load(m_cfg, lambda *_, **__: None, threading.Event())
        self.assertEqual(len(launched), 1)
        self.assertIs(rt3.proc, launched[0])
        rt3.stop()

        rt4 = inference.Runtime()
        held_gate = threading.Event()
        child_on_err = FakeProc(exit_gate=held_gate, block_wait=True)
        with (
            patch.object(inference, "RUNTIMES", {"vulkan": rt_dir}),
            patch.object(inference, "free_ram", return_value=16000),
            patch.object(inference.subprocess, "Popen", return_value=child_on_err),
            patch.object(
                log, "StderrBuffer", side_effect=RuntimeError("reader init failed")
            ),
        ):
            with self.assertRaisesRegex(RuntimeError, "reader init failed"):
                rt4.load(m_cfg, lambda *_, **__: None, threading.Event())
        self.assertIsNone(rt4.proc)
        self.assertEqual(child_on_err.terminates, 1)
        self.assertEqual(child_on_err.kills, 1)
        with (
            patch.object(inference, "RUNTIMES", {"vulkan": rt_dir}),
            patch.object(inference, "free_ram", return_value=16000) as ram_mock,
            patch.object(inference.subprocess, "Popen") as popen_mock,
        ):
            with self.assertRaisesRegex(RuntimeError, "still stopping"):
                rt4.load(m_cfg, lambda *_, **__: None, threading.Event())
            ram_mock.assert_not_called()
            popen_mock.assert_not_called()
        held_gate.set()

        db = store.initdb(self.data)
        self.addCleanup(db.close)
        slow_unload_gate = threading.Event()
        slow_unload_proc = FakeProc(exit_gate=slow_unload_gate, block_wait=True)
        rt5 = inference.Runtime()
        rt5.proc = slow_unload_proc
        rt5.stderr = FakeStderr()
        rt5.label = "Loaded"
        with patch.object(worker, "runtime", rt5):
            t0 = time.monotonic()
            res = worker.request({"op": "unload"}, db, lambda *_, **__: None)
            self.assertEqual(res, {})
            self.assertLess(time.monotonic() - t0, 0.5)
            st = worker.request({"op": "status"}, db, lambda *_, **__: None)
            self.assertEqual(st["loaded"], "")
        slow_unload_gate.set()

    def test_quota_failure_metadata_parse_isolation_and_cache(self):
        signed_in = {
            "claude": {"ready": True, "plan": True},
            "antigravity": {"ready": True, "plan": True},
            "codex": {"ready": True, "plan": True},
        }
        for name, rc, err_bytes in (
            ("claude", 1, b"API Error: 503 SECRET_USAGE_TOKEN\n"),
            ("antigravity", 3, b"HTTP 503 Service Unavailable SECRET_AGY\n"),
        ):
            events = []
            with (
                patch.object(worker, "DATA", self.data),
                patch.object(worker, "checked", {}),
                patch.object(agents, "check", return_value=signed_in[name]),
                patch.object(
                    agents,
                    "probe",
                    return_value=subprocess.CompletedProcess(
                        [name], rc, b"", err_bytes
                    ),
                ),
            ):
                worker.limits(
                    name, lambda k, **d: events.append((k, d)), folder=self.data
                )
                worker.limits(
                    name, lambda k, **d: events.append((k, d)), folder=self.data
                )
            self.assertEqual([k for k, _ in events], ["error", "error"])
            entries = [e for e in log.recent(self.data) if e["request"] == "limits"]
            fresh, cached = entries[-2], entries[-1]
            self.assertEqual(fresh["program"], name)
            self.assertEqual(fresh["exit_code"], rc)
            self.assertIn("provider: server error (HTTP 503)", fresh["stderr"])
            self.assertIsNone(cached["exit_code"])
            self.assertEqual(cached["stderr"], [])
            self.assertIsNone(cached["program"])

        codex_fail = "import sys; sys.stderr.write('unexpected status 503 Service Unavailable\\n'); sys.exit(3)"
        events = []
        with (
            patch.object(worker, "DATA", self.data),
            patch.object(worker, "checked", {}),
            patch.object(agents, "DATA", self.data),
            patch.object(agents, "binary", return_value="codex"),
            patch.object(agents, "check", return_value=signed_in["codex"]),
            patch.object(
                quota.codex_stream,
                "command",
                return_value=[sys.executable, "-I", "-u", "-c", codex_fail],
            ),
        ):
            worker.limits(
                "codex", lambda k, **d: events.append((k, d)), folder=self.data
            )
            worker.limits(
                "codex", lambda k, **d: events.append((k, d)), folder=self.data
            )
        self.assertEqual([k for k, _ in events], ["error", "error"])
        entries = [e for e in log.recent(self.data) if e["request"] == "limits"]
        fresh, cached = entries[-2], entries[-1]
        self.assertEqual(fresh["program"], "codex")
        self.assertEqual(fresh["exit_code"], 3)
        self.assertIn("provider: server error (HTTP 503)", fresh["stderr"])
        self.assertIsNone(cached["exit_code"])
        self.assertEqual(cached["stderr"], [])
        self.assertIsNone(cached["program"])

        events = []
        with (
            patch.object(worker, "DATA", self.data),
            patch.object(worker, "checked", {}),
            patch.object(agents, "check", return_value=signed_in["antigravity"]),
            patch.object(
                agents,
                "probe",
                return_value=subprocess.CompletedProcess(
                    ["antigravity"], 0, b"not-valid-json", b""
                ),
            ),
        ):
            worker.limits(
                "antigravity", lambda k, **d: events.append((k, d)), folder=self.data
            )
        last = [e for e in log.recent(self.data) if e["request"] == "limits"][-1]
        self.assertEqual(last["program"], "antigravity")
        self.assertIsNone(last["exit_code"])
        self.assertEqual(last["error_type"], "JSONDecodeError")
        raw_log = log.file_path(self.data).read_text("utf-8")
        self.assertNotIn("SECRET_USAGE_TOKEN", raw_log)
        self.assertNotIn("SECRET_AGY", raw_log)


if __name__ == "__main__":
    unittest.main()
