/** Opens the built interface in Microsoft Edge, connected to the real engine and temporary
 * data. Only the desktop shell is replaced. No prompt leaves this PC. With `sample`, it
 * shows the sample data of the browser preview instead. */
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

const root = resolve(import.meta.dirname, "../../../.."),
  site = join(root, "apps/desktop/dist/client"),
  venv = join(root, ".venv/Scripts/python.exe"),
  python = process.env.SYNAPSE_PYTHON || (existsSync(venv) ? venv : "python"),
  browser =
    process.env.SYNAPSE_BROWSER ||
    join(
      process.env["ProgramFiles(x86)"],
      "Microsoft/Edge/Application/msedge.exe",
    );
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
};
const keys = {
  Enter: { windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { windowsVirtualKeyCode: 9 },
  Escape: { windowsVirtualKeyCode: 27 },
  Space: { windowsVirtualKeyCode: 32, text: " ", key: " " },
  Home: { windowsVirtualKeyCode: 36 },
  End: { windowsVirtualKeyCode: 35 },
  ArrowLeft: { windowsVirtualKeyCode: 37 },
  ArrowUp: { windowsVirtualKeyCode: 38 },
  ArrowRight: { windowsVirtualKeyCode: 39 },
  ArrowDown: { windowsVirtualKeyCode: 40 },
};
const modifiers = { Alt: 1, Control: 2, Shift: 8 };

/** Stands in for the part of Tauri that the interface calls. */
function shell() {
  const calls = new Map(),
    callbacks = new Map(),
    heard = [],
    docId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let next = 1;
  window.isTauri = true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (f) => (callbacks.set(next, f), next++),
    invoke(name, args) {
      if (name === "plugin:event|listen") {
        heard.push([args.event, callbacks.get(args.handler)]);
        return Promise.resolve(args.handler);
      }
      if (name === "plugin:event|unlisten") return Promise.resolve();
      return new Promise((resolve, reject) => {
        calls.set(next, { resolve, reject });
        window.__shell(JSON.stringify({ id: next++, docId, name, args }));
      });
    },
  };
  window.__settle = (expectedDocId, id, value, error) => {
    if (expectedDocId !== docId) return;
    const call = calls.get(id);
    calls.delete(id);
    error ? call?.reject(error) : call?.resolve(value);
  };
  window.__emit = (event, payload) => {
    for (const [name, f] of heard) if (name === event) f({ event, payload });
  };
}

const EMPTY_SYNC_LEVELDB_NAMES = new Set([
  "LevelDB",
  "CURRENT",
  "LOCK",
  "LOG",
  "LOG.old",
]);
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EMFILE"]);
const READY_DIAGNOSTIC_TIMEOUT_MS = 500;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function raceTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function waitProcExit(proc) {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve) => proc.once("exit", resolve));
}

export async function removeTree(
  target,
  { budgetMs = 3500, deadline, verify } = {},
) {
  if (!target) return;
  const end =
    deadline != null
      ? Math.min(deadline, Date.now() + budgetMs)
      : Date.now() + budgetMs;
  while (true) {
    try {
      if (verify && !verify()) return;
      await rm(target, { recursive: true, force: true, maxRetries: 0 });
      return;
    } catch (err) {
      if (err?.code === "ENOENT") return;
      const retryable =
        TRANSIENT_FS_CODES.has(err?.code) || err?.code === "ENOTEMPTY";
      if (!retryable || Date.now() >= end) throw err;
      await delay(Math.min(100, Math.max(10, end - Date.now())));
    }
  }
}

function destroyPipes(proc) {
  if (!proc) return;
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
    try {
      stream?.destroy();
    } catch {}
  }
}

function waitPipeClose(proc, ms = 150) {
  if (!proc) return Promise.resolve();
  const open = [proc.stdout, proc.stderr].filter(
    (s) => s && !s.destroyed && !s.readableEnded && !s.closed,
  );
  if (!open.length) return Promise.resolve();
  return raceTimeout(
    Promise.all(
      open.map(
        (s) =>
          new Promise((r) => {
            s.once("end", r);
            s.once("close", r);
            s.once("error", r);
          }),
      ),
    ),
    ms,
  );
}

const JOB_LAUNCH_SCRIPT = `
import ctypes, json, msvcrt, os, subprocess, sys, threading, time
from ctypes import wintypes

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
class SECURITY_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("nLength", wintypes.DWORD), ("lpSecurityDescriptor", ctypes.c_void_p), ("bInheritHandle", wintypes.BOOL)]
class BASIC_LIMIT(ctypes.Structure):
    _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]
class IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_uint64) for n in ("r","w","o","rt","wt","ot")]
class EXT_LIMIT(ctypes.Structure):
    _fields_ = [("BasicLimitInformation", BASIC_LIMIT), ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]
class BASIC_ACCT(ctypes.Structure):
    _fields_ = [("TotalUserTime", ctypes.c_int64), ("TotalKernelTime", ctypes.c_int64),
                ("ThisPeriodTotalUserTime", ctypes.c_int64), ("ThisPeriodTotalKernelTime", ctypes.c_int64),
                ("TotalPageFaultCount", wintypes.DWORD), ("TotalProcesses", wintypes.DWORD),
                ("ActiveProcesses", wintypes.DWORD), ("TotalTerminatedProcesses", wintypes.DWORD)]
class STARTUPINFOW(ctypes.Structure):
    _fields_ = [("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR), ("lpDesktop", wintypes.LPWSTR),
                ("lpTitle", wintypes.LPWSTR), ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
                ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD), ("dwXCountChars", wintypes.DWORD),
                ("dwYCountChars", wintypes.DWORD), ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD), ("lpReserved2", ctypes.c_void_p),
                ("hStdInput", wintypes.HANDLE), ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE)]
class STARTUPINFOEXW(ctypes.Structure):
    _fields_ = [("StartupInfo", STARTUPINFOW), ("lpAttributeList", ctypes.c_void_p)]
class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
                ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD)]

k32.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
k32.CreateJobObjectW.restype = wintypes.HANDLE
k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
k32.SetInformationJobObject.restype = wintypes.BOOL
k32.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
k32.QueryInformationJobObject.restype = wintypes.BOOL
k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
k32.AssignProcessToJobObject.restype = wintypes.BOOL
k32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
k32.TerminateJobObject.restype = wintypes.BOOL
k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
k32.TerminateProcess.restype = wintypes.BOOL
k32.ResumeThread.argtypes = [wintypes.HANDLE]
k32.ResumeThread.restype = wintypes.DWORD
k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
k32.WaitForSingleObject.restype = wintypes.DWORD
k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
k32.GetExitCodeProcess.restype = wintypes.BOOL
k32.CloseHandle.argtypes = [wintypes.HANDLE]
k32.CloseHandle.restype = wintypes.BOOL
k32.SetHandleInformation.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD]
k32.SetHandleInformation.restype = wintypes.BOOL
k32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.c_size_t)]
k32.InitializeProcThreadAttributeList.restype = wintypes.BOOL
k32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
k32.UpdateProcThreadAttribute.restype = wintypes.BOOL
k32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
k32.CreateProcessW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR, ctypes.c_void_p, ctypes.POINTER(PROCESS_INFORMATION)]
k32.CreateProcessW.restype = wintypes.BOOL
k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
k32.CreateFileW.restype = wintypes.HANDLE

ctl_in = os.fdopen(3, "r", encoding="utf-8")
ctl_out = os.fdopen(4, "w", encoding="utf-8")
out_lock = threading.Lock()
def emit(obj):
    with out_lock:
        try:
            ctl_out.write(json.dumps(obj) + "\\n")
            ctl_out.flush()
        except OSError:
            pass

k32.SetHandleInformation(msvcrt.get_osfhandle(3), 1, 0)
k32.SetHandleInformation(msvcrt.get_osfhandle(4), 1, 0)

raw_cfg = ctl_in.readline()
if not raw_cfg:
    sys.exit(0)
cfg = json.loads(raw_cfg)
token = cfg["token"]
fail_stage = cfg.get("failStage")
cmdline = subprocess.list2cmdline([cfg["exe"], *cfg["args"]])

h_job = k32.CreateJobObjectW(None, None)
if not h_job:
    emit({"event": "error", "token": token, "stage": "create_job", "errno": ctypes.get_last_error()})
    sys.exit(1)
limit = EXT_LIMIT()
limit.BasicLimitInformation.LimitFlags = 0x2000
if not k32.SetInformationJobObject(h_job, 9, ctypes.byref(limit), ctypes.sizeof(limit)):
    err = ctypes.get_last_error()
    k32.CloseHandle(h_job)
    emit({"event": "error", "token": token, "stage": "limit_job", "errno": err})
    sys.exit(1)

nul_handles = []
INVALID_HANDLE = ctypes.c_void_p(-1).value
sa = SECURITY_ATTRIBUTES(ctypes.sizeof(SECURITY_ATTRIBUTES), None, True)
def fail_setup(stage, err, attr_buf=None):
    if attr_buf is not None:
        k32.DeleteProcThreadAttributeList(attr_buf)
    for nh in nul_handles:
        k32.CloseHandle(nh)
    k32.CloseHandle(h_job)
    emit({"event": "error", "token": token, "stage": stage, "errno": err})
    sys.exit(1)

def std_handle(fd, mode):
    if mode == "ignore":
        access = 0x80000000 if fd == 0 else 0x40000000
        h = k32.CreateFileW("NUL", access, 3, ctypes.byref(sa), 3, 0x80, None)
        if not h or h == INVALID_HANDLE:
            fail_setup("handle_list", ctypes.get_last_error())
        nul_handles.append(h)
        return h
    h = msvcrt.get_osfhandle(fd)
    if not k32.SetHandleInformation(h, 1, 1):
        fail_setup("handle_list", ctypes.get_last_error())
    return h

h_in = std_handle(0, cfg["stdio"][0])
h_out = std_handle(1, cfg["stdio"][1])
h_err = std_handle(2, cfg["stdio"][2])
inherit_list = (wintypes.HANDLE * 3)(h_in, h_out, h_err)

attr_size = ctypes.c_size_t(0)
k32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(attr_size))
if not attr_size.value:
    fail_setup("handle_list", ctypes.get_last_error())
attr_buf = ctypes.create_string_buffer(attr_size.value)
if not k32.InitializeProcThreadAttributeList(attr_buf, 1, 0, ctypes.byref(attr_size)):
    fail_setup("handle_list", ctypes.get_last_error())
if not k32.UpdateProcThreadAttribute(attr_buf, 0, 0x00020002, inherit_list, ctypes.sizeof(inherit_list), None, None):
    fail_setup("handle_list", ctypes.get_last_error(), attr_buf)

si = STARTUPINFOEXW()
si.StartupInfo.cb = ctypes.sizeof(si)
si.StartupInfo.dwFlags = 0x00000101
si.StartupInfo.wShowWindow = 0
si.StartupInfo.hStdInput = h_in
si.StartupInfo.hStdOutput = h_out
si.StartupInfo.hStdError = h_err
si.lpAttributeList = ctypes.addressof(attr_buf)
pi = PROCESS_INFORMATION()

flags = 0x00000004 | 0x00080000
ok = k32.CreateProcessW(None, ctypes.create_unicode_buffer(cmdline), None, None, True, flags, None, None, ctypes.byref(si), ctypes.byref(pi))
create_err = 0 if ok else ctypes.get_last_error()
k32.DeleteProcThreadAttributeList(attr_buf)
for nh in nul_handles:
    k32.CloseHandle(nh)
for fd, mode in enumerate(cfg["stdio"]):
    if mode != "ignore":
        try:
            os.close(fd)
        except OSError:
            pass

if not ok:
    k32.CloseHandle(h_job)
    emit({"event": "spawn_error", "token": token, "errno": create_err})
    sys.exit(0)

if fail_stage == "assign_job" or not k32.AssignProcessToJobObject(h_job, pi.hProcess):
    assign_err = 9999 if fail_stage == "assign_job" else ctypes.get_last_error()
    k32.TerminateProcess(pi.hProcess, 1)
    waited = k32.WaitForSingleObject(pi.hProcess, 2000)
    k32.CloseHandle(pi.hThread)
    k32.CloseHandle(pi.hProcess)
    k32.CloseHandle(h_job)
    emit({"event": "error", "token": token, "stage": "assign_job", "errno": assign_err, "pid": int(pi.dwProcessId), "terminated": waited == 0})
    sys.exit(1)

if k32.ResumeThread(pi.hThread) == 0xFFFFFFFF:
    res_err = ctypes.get_last_error()
    k32.TerminateJobObject(h_job, 1)
    waited = k32.WaitForSingleObject(pi.hProcess, 2000)
    k32.CloseHandle(pi.hThread)
    k32.CloseHandle(pi.hProcess)
    k32.CloseHandle(h_job)
    emit({"event": "error", "token": token, "stage": "resume", "errno": res_err, "pid": int(pi.dwProcessId), "terminated": waited == 0})
    sys.exit(1)
k32.CloseHandle(pi.hThread)

killed_by_root = False
kill_recv_ns = None
emit({"event": "spawned", "token": token, "pid": int(pi.dwProcessId)})

def waiter():
    w = k32.WaitForSingleObject(pi.hProcess, 0xFFFFFFFF)
    sig_ns = time.monotonic_ns()
    if w != 0:
        emit({"event": "error", "token": token, "stage": "wait_exit", "errno": ctypes.get_last_error()})
        return
    ec = wintypes.DWORD(0)
    if not k32.GetExitCodeProcess(pi.hProcess, ctypes.byref(ec)):
        emit({"event": "error", "token": token, "stage": "wait_exit", "errno": ctypes.get_last_error()})
        return
    signal_after_kill_ms = round((sig_ns - kill_recv_ns) / 1_000_000, 1) if kill_recv_ns is not None else None
    emit({"event": "exit", "token": token, "code": int(ec.value), "killed": killed_by_root, "signalAfterKillMs": signal_after_kill_ms})

t = threading.Thread(target=waiter, daemon=True)
t.start()

for raw in ctl_in:
    try:
        req = json.loads(raw)
        rid, op = req["id"], req["op"]
        if req.get("token") != token:
            emit({"id": rid, "ok": False, "err": "stale token"})
            continue
        if op == "active":
            acct = BASIC_ACCT()
            if h_job and k32.QueryInformationJobObject(h_job, 1, ctypes.byref(acct), ctypes.sizeof(acct), None):
                emit({"id": rid, "ok": True, "token": token, "active": int(acct.ActiveProcesses), "total": int(acct.TotalProcesses)})
            else:
                emit({"id": rid, "ok": False, "token": token, "err": ctypes.get_last_error()})
        elif op == "root_status":
            wait = k32.WaitForSingleObject(pi.hProcess, 0)
            ec = wintypes.DWORD()
            ok = wait == 258 or (wait == 0 and bool(k32.GetExitCodeProcess(pi.hProcess, ctypes.byref(ec))))
            emit({"id": rid, "ok": ok, "token": token, "pid": int(pi.dwProcessId), "wait": wait,
                  "code": int(ec.value) if ok and wait == 0 else None, "killed": killed_by_root,
                  "err": 0 if ok else ctypes.get_last_error()})
        elif op == "kill_root":
            killed_by_root = True
            kill_recv_ns = time.monotonic_ns()
            ok = bool(pi.hProcess and k32.TerminateProcess(pi.hProcess, 1))
            term_ms = round((time.monotonic_ns() - kill_recv_ns) / 1_000_000, 1)
            emit({"id": rid, "ok": ok, "token": token, "err": 0 if ok else ctypes.get_last_error(), "termMs": term_ms})
        elif op == "terminate":
            ok = bool(h_job and k32.TerminateJobObject(h_job, 1))
            emit({"id": rid, "ok": ok, "token": token, "err": 0 if ok else ctypes.get_last_error()})
        elif op == "close":
            if h_job:
                k32.CloseHandle(h_job)
                h_job = None
            if pi.hProcess:
                k32.CloseHandle(pi.hProcess)
                pi.hProcess = None
            emit({"id": rid, "ok": True, "token": token})
            break
    except Exception as exc:
        emit({"event": "error", "token": token, "stage": "control", "errno": str(exc)})
        break

if h_job:
    k32.CloseHandle(h_job)
if pi.hProcess:
    k32.CloseHandle(pi.hProcess)
`;

export function resolveLauncherPython(configuredPython) {
  if (
    process.platform !== "win32" ||
    typeof configuredPython !== "string" ||
    !configuredPython
  ) {
    return configuredPython;
  }
  if (
    !isAbsolute(configuredPython) ||
    !/^[a-zA-Z]:[\\/]/.test(configuredPython)
  ) {
    return configuredPython;
  }
  const normalized = resolve(configuredPython);
  if (!/^python(\d+(\.\d+)*)?\.exe$/i.test(basename(normalized))) {
    return configuredPython;
  }
  try {
    if (!statSync(normalized).isFile()) return configuredPython;
  } catch {
    return configuredPython;
  }

  const exeDir = dirname(normalized);
  const cfgCandidates = [
    join(exeDir, "pyvenv.cfg"),
    join(dirname(exeDir), "pyvenv.cfg"),
  ];
  let cfgText = null;
  for (const cfgPath of cfgCandidates) {
    try {
      const st = statSync(cfgPath);
      if (st.isFile()) {
        if (st.size > 65536) return configuredPython;
        cfgText = readFileSync(cfgPath, "utf8");
        break;
      }
    } catch {}
  }
  if (!cfgText) return configuredPython;

  let home = null;
  for (const rawLine of cfgText.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const eq = rawLine.indexOf("=");
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim().toLowerCase();
    if (key === "home") {
      home = rawLine.slice(eq + 1).trim();
      break;
    }
  }
  if (
    !home ||
    /[\x00-\x1f]/.test(home) ||
    !isAbsolute(home) ||
    !/^[a-zA-Z]:[\\/]/.test(home) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(home)
  ) {
    return configuredPython;
  }

  const candidate = join(home, "python.exe");
  try {
    if (statSync(home).isDirectory() && statSync(candidate).isFile()) {
      return candidate;
    }
  } catch {}
  return configuredPython;
}

const defaultLauncherPython = resolveLauncherPython(python);

export function spawnTrackedProcess(
  exe,
  args,
  {
    stdio = ["pipe", "pipe", "pipe"],
    env = process.env,
    label = "Child",
    failStage = null,
    deliverExit = (notify) => notify(),
    launcherPython = defaultLauncherPython,
  } = {},
) {
  if (process.platform !== "win32") {
    const child = spawn(exe, args, { stdio, env });
    child.ready = Promise.resolve({ spawned: true });
    child.spawned = true;
    child.spawnState = "spawned";
    child.trackingError = null;
    child.launcherExitedEarly = false;
    child.job = null;
    return child;
  }

  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const workerArg = args.find((a) => String(a).endsWith("worker.py"));
  const launcherArgs = [
    "-I",
    "-S",
    "-u",
    "-c",
    JOB_LAUNCH_SCRIPT,
    ...(workerArg ? [workerArg] : []),
  ];
  const launcher = spawn(launcherPython, launcherArgs, {
    stdio: [...stdio, "pipe", "pipe"],
    env,
    windowsHide: true,
  });

  const proc = new EventEmitter();
  proc.launcher = launcher;
  proc.stdin = launcher.stdin;
  proc.stdout = launcher.stdout;
  proc.stderr = launcher.stderr;
  proc.pid = null;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  proc.spawned = false;
  proc.spawnState = "pending";
  proc.trackingError = null;
  proc.launcherExitedEarly = false;
  proc.launcherExitCode = null;
  proc.launcherSignalCode = null;

  const ctlIn = launcher.stdio[3];
  const ctlOut = launcher.stdio[4];
  const pending = new Map();
  let nextId = 1;
  let jobAssigned = false;
  let closeRequested = false;
  let readySettled = false;
  let resolveReady;
  proc.ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  const finishReady = (info) => {
    if (readySettled) return;
    readySettled = true;
    resolveReady(info);
  };

  const failAllPending = (err) => {
    for (const resolve of pending.values()) resolve({ ok: false, err });
    pending.clear();
  };

  const callCtl = (req, timeoutMs = 2000) => {
    if (
      proc.launcherExitedEarly ||
      launcher.exitCode !== null ||
      launcher.signalCode !== null
    ) {
      return Promise.resolve({
        ok: false,
        err: `launcher exited (code ${launcher.exitCode ?? "null"}, signal ${launcher.signalCode ?? "none"})`,
      });
    }
    return new Promise((resolve) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, err: "job launcher timeout" });
      }, timeoutMs);
      pending.set(id, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      try {
        ctlIn.write(JSON.stringify({ id, token, ...req }) + "\n");
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, err: "job launcher write failed" });
      }
    });
  };

  const validExit = (msg) =>
    Number.isInteger(msg.code) &&
    msg.code >= 0 &&
    msg.code <= 0xffffffff &&
    typeof msg.killed === "boolean";

  const recordExit = (msg) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    if (proc.killDiagnostics && msg.signalAfterKillMs != null) {
      proc.killDiagnostics.signalAfterKillMs = msg.signalAfterKillMs;
    }
    if (msg.killed) {
      proc.exitCode = null;
      proc.signalCode = "SIGTERM";
    } else {
      proc.exitCode = msg.code;
      proc.signalCode = null;
    }
    proc.emit("exit", proc.exitCode, proc.signalCode);
  };

  const rlCtl = createInterface({ input: ctlOut });
  rlCtl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    if (msg.id != null) {
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
      return;
    }
    if (msg.token !== token) return;
    if (msg.event === "spawned") {
      proc.pid = msg.pid;
      proc.spawned = true;
      proc.spawnState = "spawned";
      jobAssigned = true;
      finishReady({ spawned: true, pid: msg.pid });
    } else if (msg.event === "spawn_error") {
      proc.spawned = false;
      proc.spawnState = "not_spawned";
      const err = Error(
        `ENOENT: failed to start ${exe} (errno ${msg.errno ?? "unknown"})`,
      );
      err.errno = msg.errno;
      finishReady({ spawned: false, error: err });
      proc.emit("error", err);
    } else if (msg.event === "error") {
      proc.pid = msg.pid ?? null;
      if (proc.spawnState === "pending") proc.spawnState = "failed";
      const detail = `job tracking failed at ${msg.stage} (errno ${msg.errno ?? "unknown"}${msg.terminated != null ? `, terminated=${msg.terminated}` : ""})`;
      proc.trackingError = detail;
      const err = Error(detail);
      err.stage = msg.stage;
      err.errno = msg.errno;
      err.terminated = msg.terminated;
      err.pid = msg.pid ?? null;
      finishReady({ spawned: false, error: err });
      proc.emit("error", err);
    } else if (msg.event === "exit" && validExit(msg)) {
      deliverExit(() => recordExit(msg));
    }
  });

  ctlIn.on("error", () => {});
  let launcherExitHandled = false;
  const handleLauncherExit = (code, sig) => {
    if (launcherExitHandled) return;
    launcherExitHandled = true;
    proc.launcherExitCode = code;
    proc.launcherSignalCode = sig;
    if (!closeRequested && (jobAssigned || !readySettled)) {
      proc.launcherExitedEarly = true;
      const reason = `job launcher exited unexpectedly (code ${code ?? "null"}, signal ${sig ?? "none"})`;
      failAllPending(reason);
      const err = Error(`${label} ${reason}`);
      if (!readySettled) {
        proc.trackingError = proc.trackingError || reason;
        finishReady({ spawned: false, error: err });
        proc.emit("error", err);
      } else {
        proc.emit("launcherExit", err, code, sig);
      }
    } else {
      failAllPending("launcher closed");
      finishReady({ spawned: proc.spawned });
    }
  };
  launcher.once("error", (err) => {
    proc.trackingError = `job launcher failed to start: ${err.message}`;
    failAllPending(proc.trackingError);
    finishReady({ spawned: false, error: err });
    proc.emit("error", err);
  });
  launcher.once("exit", (code, sig) => {
    handleLauncherExit(code, sig);
  });
  launcher.once("close", (code, sig) => {
    rlCtl.close();
    handleLauncherExit(code, sig);
  });

  proc.killDiagnostics = null;
  proc.kill = () => {
    if (
      !proc.spawned ||
      proc.exitCode !== null ||
      proc.signalCode !== null ||
      closeRequested
    ) {
      return false;
    }
    proc.killed = true;
    const startedAt = performance.now();
    const timeoutMs = 2000;
    const diag = {
      ackMs: null,
      termOk: null,
      termErr: null,
      termMs: null,
      signalAfterKillMs: null,
    };
    proc.killDiagnostics = diag;
    shutdown.rootKill = diag;
    proc.killAcknowledged = callCtl({ op: "kill_root" }, timeoutMs).then(
      (res) => {
        diag.ackMs = performance.now() - startedAt;
        diag.identityMatch = res.token === token;
        diag.timely = res.id != null && diag.ackMs <= timeoutMs;
        diag.replyOk =
          typeof res.ok === "boolean" && res.id != null ? res.ok : null;
        diag.termErr =
          res.id == null || Number.isInteger(res.err) ? res.err : null;
        diag.termMs =
          Number.isFinite(res.termMs) && res.termMs >= 0 ? res.termMs : null;
        diag.validTiming =
          diag.termMs !== null &&
          diag.termMs <= timeoutMs &&
          diag.termMs <= diag.ackMs + 0.05;
        diag.termOk =
          diag.identityMatch &&
          diag.timely &&
          diag.validTiming &&
          diag.replyOk === true &&
          diag.termErr === 0;
      },
    );
    return true;
  };

  const shutdown = {};
  proc.job = {
    shutdown,
    token,
    get tracked() {
      return (
        jobAssigned &&
        !proc.trackingError &&
        !proc.launcherExitedEarly &&
        !closeRequested
      );
    },
    async active() {
      if (!jobAssigned || proc.trackingError || proc.launcherExitedEarly) {
        return {
          ok: false,
          err: proc.trackingError || "job not tracked",
        };
      }
      const res = await callCtl({ op: "active" });
      if (!res?.ok || res.token !== token) {
        return {
          ok: false,
          err: res?.err || "stale or invalid job token",
        };
      }
      shutdown.firstActive ??= res.active;
      shutdown.lastActive = res.active;
      return res;
    },
    rootStatus: (timeoutMs) => callCtl({ op: "root_status" }, timeoutMs),
    async confirmRootExit(timeoutMs = 2000) {
      if (!this.tracked) throw Error(`${label} root is not tracked`);
      const res = await this.rootStatus(timeoutMs);
      if (
        !this.tracked ||
        res?.ok !== true ||
        res.token !== token ||
        res.pid !== proc.pid
      ) {
        throw Error(
          `${label} root status could not be verified (${res?.err || "invalid identity"})`,
        );
      }
      shutdown.rootWait = res.wait;
      if (res.wait === 258) return false;
      if (res.wait !== 0 || !validExit(res)) {
        throw Error(`${label} invalid root exit status`);
      }
      recordExit(res);
      return true;
    },
    async terminate() {
      if (!jobAssigned || proc.launcherExitedEarly) return false;
      const start = Date.now();
      const attempt = {};
      (shutdown.terminations ??= []).push(attempt);
      const res = await callCtl({ op: "terminate" });
      attempt.ackMs = Date.now() - start;
      attempt.ok = res?.ok === true && res.token === token;
      if (!attempt.ok) attempt.error = res?.err;
      return attempt.ok;
    },
    async close() {
      if (closeRequested) {
        await raceTimeout(waitProcExit(launcher), 1500);
        if (launcher.exitCode === null && launcher.signalCode === null) {
          throw Error(`${label} job launcher did not exit during cleanup`);
        }
        return;
      }
      closeRequested = true;
      let closeErr = null;
      try {
        if (launcher.exitCode === null && launcher.signalCode === null) {
          const res = await callCtl({ op: "close" });
          if (jobAssigned && (!res?.ok || res.token !== token)) {
            closeErr = res?.err || "job close acknowledgement failed";
          }
        }
      } finally {
        try {
          ctlIn.end();
        } catch {}
        await raceTimeout(waitProcExit(launcher), 1500);
        if (launcher.exitCode === null && launcher.signalCode === null) {
          try {
            launcher.kill();
          } catch {}
          await raceTimeout(waitProcExit(launcher), 500);
        }
        try {
          ctlIn.destroy();
        } catch {}
        try {
          ctlOut.destroy();
        } catch {}
      }
      if (launcher.exitCode === null && launcher.signalCode === null) {
        throw Error(`${label} job launcher did not exit during cleanup`);
      }
      if (closeErr) {
        throw Error(`${label} job close failed (${closeErr})`);
      }
    },
  };

  try {
    ctlIn.write(JSON.stringify({ token, exe, args, stdio, failStage }) + "\n");
  } catch (err) {
    proc.trackingError = `failed to send launch config: ${err?.message || err}`;
    finishReady({ spawned: false, error: err });
  }

  return proc;
}

function errorTag(err) {
  if (err && typeof err === "object") {
    if (typeof err.code === "string" && err.code) return err.code;
    if (err.name === "SyntaxError") return "SyntaxError";
    if (typeof err.errstr === "string" && err.errstr) return err.errstr;
  }
  return "Error";
}

async function retryLocked(fn, maxWaitMs = 2000) {
  const deadline = Date.now() + maxWaitMs;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const code = err?.code;
      const busySqlite =
        code === "ERR_SQLITE_ERROR" &&
        /locked|busy|unable to open/i.test(String(err?.message || ""));
      if (
        (TRANSIENT_FS_CODES.has(code) || busySqlite) &&
        Date.now() < deadline
      ) {
        await delay(50);
        continue;
      }
      throw err;
    }
  }
}

function appendTail(lines, chunk, limit) {
  for (const part of chunk.replace(/\r\n/g, "\n").split("\n")) {
    if (part) lines.push(part);
  }
  if (lines.length > limit) lines.splice(0, lines.length - limit);
}

function formatTail(lines, limit) {
  return lines.slice(-limit).join("\n").trim();
}

function isClosedConnectionError(err) {
  const msg = String(err?.message || err || "");
  return (
    msg.includes("Browser debugging connection") ||
    msg.includes("Browser exited") ||
    msg.includes("Browser failed to start") ||
    msg.includes("Engine exited") ||
    msg.includes("Engine failed to start") ||
    msg.includes("Browser test timed out") ||
    msg.includes("Browser test aborted")
  );
}

const debuggerSockets = new WeakMap();

/** Talks to a browser that was started with a debugging port, once it is there. */
export async function connect(
  profile,
  seconds = 15,
  { abortError, waitAbort, resolveDisconnect } = {},
) {
  const file = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + seconds * 1000;
  let address;
  for (let tries = 0; !address; tries++) {
    const aborted = abortError?.();
    if (aborted) throw aborted;
    const [port, path] = (await readFile(file, "utf8").catch(() => "")).split(
      "\n",
    );
    if (path) address = `ws://127.0.0.1:${port}${path.trim()}`;
    else if (tries > 0 && Date.now() >= deadline)
      throw Error(`No browser with its data in ${profile}`);
    else {
      const waitStep = delay(25);
      await (waitAbort ? Promise.race([waitStep, waitAbort]) : waitStep);
    }
  }
  return openDebugger(address, { abortError, waitAbort, resolveDisconnect });
}

async function openDebugger(
  address,
  { abortError, waitAbort, resolveDisconnect },
) {
  const abortedBeforeOpen = abortError?.();
  if (abortedBeforeOpen) throw abortedBeforeOpen;
  const socket = new WebSocket(address),
    waiting = new Map(),
    listeners = [];
  let closedReason = null;
  let disconnectPromise = null;
  let resolveImmediateDisconnect = null;
  let onDisconnect = null;
  const finishDisconnect = (finalReason) => {
    if (closedReason) return closedReason;
    closedReason = finalReason || "Browser debugging connection closed";
    const pending = [...waiting.values()];
    waiting.clear();
    for (const { reject, method } of pending) {
      reject(Error(`${method}: ${closedReason}`));
    }
    onDisconnect?.(closedReason);
    return closedReason;
  };
  const fail = (reason, { immediate = false } = {}) => {
    const raw = reason || "Browser debugging connection closed";
    if (closedReason) return;
    if (immediate) {
      const done = finishDisconnect(raw);
      resolveImmediateDisconnect?.(done);
      resolveImmediateDisconnect = null;
      return;
    }
    if (disconnectPromise) return;
    if (resolveDisconnect) {
      const override = new Promise((resolve) => {
        resolveImmediateDisconnect = resolve;
      });
      disconnectPromise = Promise.race([
        Promise.resolve()
          .then(() => resolveDisconnect(raw))
          .then((resolved) => resolved || raw)
          .catch(
            (err) =>
              `${raw} (disconnect resolver failed: ${err?.message || err})`,
          ),
        override,
      ]).then((finalReason) => {
        resolveImmediateDisconnect = null;
        return finishDisconnect(finalReason);
      });
    } else {
      finishDisconnect(raw);
    }
  };
  let openAborted = false;
  await Promise.race([
    new Promise((resolve, reject) => {
      socket.onopen = () => {
        if (openAborted) {
          try {
            socket.close();
          } catch {}
          return;
        }
        resolve();
      };
      socket.onerror = () =>
        reject(Error("Browser debugging connection failed to open"));
      socket.onclose = (ev) =>
        reject(
          Error(
            `Browser debugging connection closed during open (code ${ev?.code ?? "unknown"})`,
          ),
        );
    }),
    ...(waitAbort ? [waitAbort] : []),
  ]).catch((err) => {
    openAborted = true;
    try {
      socket.close();
    } catch {}
    throw err;
  });
  let next = 1;
  socket.onmessage = ({ data }) => {
    const { id, error, result, ...event } = JSON.parse(data);
    if (!id) return listeners.forEach((f) => f(event));
    const entry = waiting.get(id);
    if (!entry) return;
    waiting.delete(id);
    error
      ? entry.reject(Error(`${entry.method}: ${error.message}`))
      : entry.resolve(result);
  };
  socket.onclose = (ev) =>
    fail(`Browser debugging connection closed (code ${ev?.code ?? "unknown"})`);
  socket.onerror = () => fail("Browser debugging connection error");
  const closeBrowser = (timeoutMs = 2000) => {
    if (socket.readyState !== WebSocket.OPEN) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const done = (sent) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(sent);
      };
      const id = next++;
      const prevClose = socket.onclose;
      const prevError = socket.onerror;
      const prevMessage = socket.onmessage;
      const finish = () => {
        socket.onclose = prevClose;
        socket.onerror = prevError;
        socket.onmessage = prevMessage;
        done(true);
      };
      socket.onclose = (ev) => {
        prevClose?.(ev);
        finish();
      };
      socket.onerror = (ev) => {
        prevError?.(ev);
        finish();
      };
      socket.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed.id === id) {
            finish();
            return;
          }
        } catch {}
        prevMessage?.(ev);
      };
      const timer = setTimeout(finish, timeoutMs);
      try {
        socket.send(
          JSON.stringify({ id, method: "Browser.close", params: {} }),
        );
      } catch {
        socket.onclose = prevClose;
        socket.onerror = prevError;
        socket.onmessage = prevMessage;
        done(false);
      }
    });
  };
  const connection = {
    listen: (f) => listeners.push(f),
    onClose: (f) => {
      onDisconnect = f;
      if (closedReason) f(closedReason);
    },
    fail: (reason) => fail(reason, { immediate: true }),
    closeBrowser,
    close: () => {
      fail("Browser debugging connection closed", { immediate: true });
      try {
        socket.close();
      } catch {}
    },
    send: (method, params = {}, sessionId, signal) => {
      if (closedReason) {
        return Promise.reject(Error(`${method}: ${closedReason}`));
      }
      if (disconnectPromise) {
        return disconnectPromise.then((msg) =>
          Promise.reject(Error(`${method}: ${msg}`)),
        );
      }
      if (socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(
          Error(`${method}: Browser debugging connection is closed`),
        );
      }
      if (signal?.aborted) {
        const why =
          signal.reason instanceof Error
            ? signal.reason.message
            : String(signal.reason || "aborted");
        return Promise.reject(Error(`${method}: ${why}`));
      }
      return new Promise((resolve, reject) => {
        const id = next++;
        const cleanup = () => {
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (!waiting.delete(id)) return;
          cleanup();
          const why =
            signal.reason instanceof Error
              ? signal.reason.message
              : String(signal.reason || "aborted");
          reject(Error(`${method}: ${why}`));
        };
        waiting.set(id, {
          resolve: (value) => {
            cleanup();
            resolve(value);
          },
          reject: (err) => {
            cleanup();
            reject(err);
          },
          method,
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          socket.send(JSON.stringify({ id, method, params, sessionId }));
        } catch (err) {
          waiting.delete(id);
          cleanup();
          reject(Error(`${method}: ${err?.message || err}`));
        }
      });
    },
  };
  debuggerSockets.set(connection, socket);
  return connection;
}

/** Looks at one page and uses it with the mouse and the keyboard. */
export function drive(send, problems = [], { getFatal, waitFatal } = {}) {
  const raceFatal = (promise) => {
    const fatal = getFatal?.();
    if (fatal) {
      promise?.catch?.(() => {});
      return Promise.reject(fatal);
    }
    return waitFatal ? Promise.race([promise, waitFatal]) : promise;
  };
  async function run(f, ...args) {
    const { result, exceptionDetails: fault } = await raceFatal(
      send("Runtime.evaluate", {
        // An element cannot be returned, only that there is one.
        expression: `(async () => {
        const value = await (${f})(...${JSON.stringify(args)});
        return value instanceof Node || value;
      })()`,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      }),
    );
    if (fault) throw Error(fault.exception?.description || fault.text);
    return result.value;
  }
  async function waitFor(f, args, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    for (let tries = 0; tries === 0 || Date.now() < deadline; tries++) {
      if (getFatal?.()) throw getFatal();
      const value = await raceFatal(
        run(f, ...args).catch((err) => {
          if (getFatal?.()) throw getFatal();
          if (isClosedConnectionError(err)) throw err;
        }),
      );
      if (value) return value;
      await raceFatal(delay(50));
    }
    if (getFatal?.()) throw getFatal();
    const seen = await run(() => document.body.innerText).catch(String);
    throw Error(
      [
        `Still waiting for ${f} ${JSON.stringify(args)}`,
        seen,
        ...problems,
      ].join("\n\n"),
    );
  }
  const app = {
    problems,
    run,
    send: (method, params) => raceFatal(send(method, params)),
    resize: (width, height, scale = 1) =>
      raceFatal(
        send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor: scale,
          mobile: false,
        }),
      ),
    /** Waits for something to become true, and returns it. */
    until: (f, ...args) => waitFor(f, args, 10_000),
    waitFor,
    /** Presses a key such as "Tab" or "Control+k", as often as asked. */
    async press(combination, times = 1) {
      const names = combination.split("+"),
        key = names.pop(),
        mask = names.reduce((n, name) => n | modifiers[name], 0),
        { text, ...known } = keys[key] || {
          windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
          text: key,
        },
        event = {
          key,
          code: keys[key] ? key : "Key" + key.toUpperCase(),
          modifiers: mask,
          ...known,
        };
      for (let i = 0; i < times; i++) {
        await app.send("Input.dispatchKeyEvent", {
          type: text && !(mask & 3) ? "keyDown" : "rawKeyDown",
          ...(text && !(mask & 3) && { text }),
          ...event,
        });
        await app.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
      }
    },
    type: (text) => app.send("Input.insertText", { text }),
    /** Sends a message with the keyboard, once the message box has the focus. */
    async message(text) {
      const box = (text) =>
        document.activeElement.tagName === "TEXTAREA" &&
        document.activeElement.value === text;
      await app.until(box, "");
      await app.type(text);
      await app.until(box, text);
      await app.press("Enter");
      await app.until(
        (text) => document.querySelector(".feed").innerText.includes(text),
        text,
      );
    },
    /** Clicks the first visible button or link with this accessible name. */
    click: (name) =>
      app.until((name) => {
        const found = [
          ...document.querySelectorAll("button, summary, select, input"),
        ].findLast(
          (x) =>
            [
              x.innerText?.trim(),
              x.title,
              x.ariaLabel,
              x.labels?.[0]?.innerText.trim(),
            ].includes(name) &&
            !x.disabled &&
            x.checkVisibility(),
        );
        found?.focus();
        found?.click();
        return !!found;
      }, name),
    text: () => run(() => document.body.innerText),
    async shot(name) {
      const { data } = await app.send("Page.captureScreenshot", {
        format: "png",
      });
      await writeFile(name, Buffer.from(data, "base64"));
    },
  };
  return app;
}

function countNonDefaultBookmarks(node) {
  if (!node || typeof node !== "object") return 0;
  let n = node.type === "url" && node.source !== "oem_preload" ? 1 : 0;
  if (Array.isArray(node.children)) {
    for (const child of node.children) n += countNonDefaultBookmarks(child);
  }
  return n;
}

function isEmptySyncSkeletonFile(rel, isDir, size) {
  const parts = rel.split(/[\\/]/);
  const base = parts[parts.length - 1];
  if (isDir) return parts.length === 1 && base === "LevelDB";
  if (parts.length !== 2 || parts[0] !== "LevelDB") return false;
  if (EMPTY_SYNC_LEVELDB_NAMES.has(base)) return size <= 1024;
  if (/^(MANIFEST-\d+|\d+\.log)$/.test(base)) return size <= 1024;
  // Opening an empty database again moves its only entry, the schema, into a table.
  return /^\d+\.ldb$/.test(base) && size <= 200;
}

/** Counts account, sync, bookmark and non-local history markers without reading values. */
function directoryIdentity(path) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || !info.ino)
    throw Error("Invalid temporary directory");
  return info;
}

export async function createOwnedDirectory(
  prefix,
  { browserProfile = false } = {},
) {
  let inspected = false;
  const path = await mkdtemp(join(tmpdir(), prefix));
  let original;
  try {
    original = directoryIdentity(path);
  } catch (err) {
    throw Error(`Temporary directory identity unavailable (${errorTag(err)})`);
  }
  function verify() {
    let current;
    try {
      current = directoryIdentity(path);
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw Error(`Temporary directory inaccessible (${errorTag(err)})`);
    }
    if (
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.birthtimeNs !== original.birthtimeNs
    )
      throw Error("Temporary directory identity changed");
    return true;
  }
  return {
    path,
    verify,
    async inspect(enabled, noChild) {
      inspected = false;
      if (!verify()) return false;
      if (!enabled) throw Error("Browser profile inspection disabled");
      if (noChild) {
        try {
          const entries = await readdir(path);
          if (!entries.length) return (inspected = verify());
          if (entries.length === 1 && entries[0] === "First Run") {
            const marker = lstatSync(join(path, "First Run"));
            if (marker.isFile() && marker.size === 0)
              return (inspected = verify());
          }
        } catch (err) {
          throw Error(`Unused browser profile inaccessible (${errorTag(err)})`);
        }
        throw Error("Unexpected data in unused browser profile");
      }
      await assertProfileSignedOut(path, { requireEvidence: true });
      return (inspected = verify());
    },
    async remove(stop, options) {
      if (stop?.status !== "fulfilled" || (browserProfile && !inspected))
        return;
      await removeTree(path, { ...options, verify });
    },
  };
}

export async function createAppFolder(prefix) {
  const owned = await createOwnedDirectory(prefix);
  let lastLaunch;
  function check() {
    if (lastLaunch && !lastLaunch.stopped)
      throw Error("Engine stop unconfirmed, test folder preserved");
    if (!owned.verify()) throw Error("Test folder missing");
  }
  return {
    path: owned.path,
    check,
    open(t, options) {
      check();
      const launch = {};
      lastLaunch = launch;
      return open(t, {
        ...options,
        folder: owned.path,
        onEngineStop: (stopped) => {
          launch.stopped = stopped;
        },
      });
    },
    async dispose(options) {
      check();
      await removeTree(owned.path, { ...options, verify: owned.verify });
      if (owned.verify()) throw Error("Test folder still present");
    },
  };
}

export async function inspectBrowserProfile(
  dir,
  { retryMs = 2000, requireEvidence = false } = {},
) {
  let localState = false,
    defaultPreferences = false;
  const counts = {
    accountInfo: 0,
    prefAccountMarkers: 0,
    localStateAccounts: 0,
    syncDataDirs: 0,
    syncDataFiles: 0,
    syncDataBytes: 0,
    syncActivityEntries: 0,
    nonDefaultBookmarks: 0,
    historyTotal: 0,
    historyNonLocal: 0,
    inspectionErrors: [],
  };

  async function readJsonFile(full, label) {
    let raw;
    try {
      raw = await retryLocked(() => readFile(full, "utf8"), retryMs);
    } catch (err) {
      if (!requireEvidence && err?.code === "ENOENT") return null;
      counts.inspectionErrors.push(
        `${label} could not be read (${errorTag(err)})`,
      );
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        counts.inspectionErrors.push(
          `${label} could not be parsed (TypeError)`,
        );
        return null;
      }
      return parsed;
    } catch (err) {
      counts.inspectionErrors.push(
        `${label} could not be parsed (${errorTag(err)})`,
      );
      return null;
    }
  }

  async function walk(cur, depth = 0) {
    let entries;
    try {
      entries = await retryLocked(
        () => readdir(cur, { withFileTypes: true }),
        retryMs,
      );
    } catch (err) {
      if (!requireEvidence && err?.code === "ENOENT") return;
      const where = depth === 0 ? "profile folder" : "profile subfolder";
      counts.inspectionErrors.push(
        `${where} could not be listed (${errorTag(err)})`,
      );
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const full = join(cur, entry.name);
        if (requireEvidence && entry.isSymbolicLink()) {
          counts.inspectionErrors.push("Unexpected link in browser profile");
          return;
        }
        if (entry.isDirectory()) {
          if (entry.name === "Sync Data") {
            counts.syncDataDirs++;
            let inside;
            try {
              inside = await retryLocked(
                () => readdir(full, { recursive: true }),
                retryMs,
              );
            } catch (err) {
              if (requireEvidence || err?.code !== "ENOENT") {
                counts.inspectionErrors.push(
                  `Sync Data could not be listed (${errorTag(err)})`,
                );
              }
              return;
            }
            await Promise.all(
              inside.map(async (rel) => {
                let st;
                try {
                  st = await retryLocked(() => stat(join(full, rel)), retryMs);
                } catch (err) {
                  if (requireEvidence || err?.code !== "ENOENT") {
                    counts.inspectionErrors.push(
                      `Sync Data entry could not be read (${errorTag(err)})`,
                    );
                  }
                  return;
                }
                const isDir = st.isDirectory();
                if (!isDir) {
                  counts.syncDataFiles++;
                  counts.syncDataBytes += st.size;
                }
                if (!isEmptySyncSkeletonFile(String(rel), isDir, st.size)) {
                  counts.syncActivityEntries++;
                }
              }),
            );
            return;
          }
          await walk(full, depth + 1);
        } else if (entry.name === "Preferences") {
          const prefs = await readJsonFile(full, "Preferences");
          if (!prefs) return;
          if (cur === join(dir, "Default")) defaultPreferences = true;
          if (Array.isArray(prefs.account_info)) {
            counts.accountInfo += prefs.account_info.length;
          }
          if (prefs.google?.services?.account_id) counts.prefAccountMarkers++;
          if (prefs.google?.services?.username) counts.prefAccountMarkers++;
          if (prefs.edge?.account_id) counts.prefAccountMarkers++;
          if (prefs.signin?.last_used_account_id) counts.prefAccountMarkers++;
          if (prefs.sync?.requested) counts.prefAccountMarkers++;
        } else if (entry.name === "Local State" && depth === 0) {
          const state = await readJsonFile(full, "Local State");
          if (!state) return;
          localState = true;
          for (const info of Object.values(state.profile?.info_cache || {})) {
            if (!info || typeof info !== "object") continue;
            if (
              info.user_name ||
              info.gaia_name ||
              info.gaia_id ||
              info.edge_account_id ||
              info.edge_account_puid ||
              info.edge_account_cid ||
              info.hosted_domain ||
              info.signin_state > 0
            ) {
              counts.localStateAccounts++;
            }
          }
        } else if (entry.name === "Bookmarks") {
          const marks = await readJsonFile(full, "Bookmarks");
          if (!marks) return;
          for (const root of Object.values(marks.roots || {})) {
            counts.nonDefaultBookmarks += countNonDefaultBookmarks(root);
          }
        } else if (entry.name === "History") {
          try {
            const row = await retryLocked(() => {
              let db;
              try {
                db = new DatabaseSync(full, { readOnly: true });
                const table = db
                  .prepare(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='urls'",
                  )
                  .get();
                if (!table) return { total: 0, non_local: 0 };
                return db
                  .prepare(
                    "SELECT COUNT(*) AS total, SUM(CASE WHEN url NOT LIKE 'http://127.0.0.1:%' AND url NOT LIKE 'http://tauri.localhost/%' AND url <> 'about:blank' THEN 1 ELSE 0 END) AS non_local FROM urls",
                  )
                  .get();
              } finally {
                try {
                  db?.close();
                } catch {}
              }
            }, retryMs);
            counts.historyTotal += Number(row?.total || 0);
            counts.historyNonLocal += Number(row?.non_local || 0);
          } catch (err) {
            if (requireEvidence || existsSync(full)) {
              counts.inspectionErrors.push(
                `History could not be read (${errorTag(err)})`,
              );
            }
          }
        }
      }),
    );
  }
  await walk(dir);
  if (requireEvidence && !(localState && defaultPreferences)) {
    const missing = [];
    if (!localState) missing.push("Local State");
    if (!defaultPreferences) missing.push("Preferences");
    counts.inspectionErrors.push(
      `Missing Local State or Default/Preferences evidence (missing: ${missing.join(", ")})`,
    );
  }
  return counts;
}

export async function assertProfileSignedOut(dir, options) {
  const counts = await inspectBrowserProfile(dir, options);
  const issues = [...counts.inspectionErrors];
  if (counts.accountInfo > 0) {
    issues.push(`account_info has ${counts.accountInfo} entry(s)`);
  }
  if (counts.prefAccountMarkers > 0) {
    issues.push(
      `Preferences has ${counts.prefAccountMarkers} account/sync marker(s)`,
    );
  }
  if (counts.localStateAccounts > 0) {
    issues.push(
      `Local State has ${counts.localStateAccounts} signed-in profile(s)`,
    );
  }
  if (counts.syncActivityEntries > 0 || counts.syncDataBytes > 2048) {
    issues.push(
      `Sync Data shows sync activity (${counts.syncActivityEntries} non-skeleton entry(s), ${counts.syncDataBytes} bytes)`,
    );
  }
  if (counts.nonDefaultBookmarks > 0) {
    issues.push(
      `Bookmarks has ${counts.nonDefaultBookmarks} non-default entry(s)`,
    );
  }
  if (counts.historyNonLocal > 0) {
    issues.push(`History has ${counts.historyNonLocal} non-local URL(s)`);
  }
  if (issues.length) {
    throw Error(
      `Test browser profile is not signed out or clean: ${issues.join("; ")}`,
    );
  }
  return counts;
}

async function terminateOwnedProcess(proc, job, label) {
  if (
    !proc ||
    !proc.pid ||
    proc.exitCode !== null ||
    proc.signalCode !== null ||
    proc.launcherExitedEarly
  )
    return;
  const waitForExit = async () => {
    const deadline = performance.now() + 3000;
    const exited = waitProcExit(proc);
    if (!job?.tracked) return raceTimeout(exited, 3000);
    while (proc.exitCode === null && proc.signalCode === null) {
      const left = deadline - performance.now();
      if (left <= 0) break;
      await raceTimeout(exited, Math.min(500, left));
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const confirmed = await job.confirmRootExit(Math.min(2000, remaining));
      if (performance.now() > deadline)
        throw Error(`${label} root status arrived too late`);
      if (confirmed) return;
    }
  };
  const tracked = job?.tracked;
  if (tracked) {
    if (!(await job.terminate()))
      throw Error(`${label} job termination failed`);
    await waitForExit();
    if (proc.exitCode !== null || proc.signalCode !== null) return;
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill();
    } catch {}
    await waitForExit();
    await proc.killAcknowledged;
    const kill = proc.killDiagnostics;
    const refusedAfterExit =
      tracked &&
      job.tracked &&
      kill?.identityMatch &&
      kill.timely &&
      kill.replyOk === false &&
      kill.termErr === 5 &&
      kill.validTiming &&
      (proc.exitCode !== null || proc.signalCode !== null);
    if (kill?.termOk === false && !refusedAfterExit)
      throw Error(`${label} root termination failed`);
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    throw Error(
      `${label} process (pid ${proc.pid}) did not exit during termination`,
    );
  }
}

let cachedSecurity = null;
async function loadSecurity() {
  if (cachedSecurity) return cachedSecurity;
  const { security } = JSON.parse(
    await readFile(
      join(root, "apps/desktop/src-tauri/tauri.conf.json"),
      "utf8",
    ),
  ).app;
  cachedSecurity = security;
  return security;
}

export async function open(
  t,
  {
    width = 1320,
    height = 848,
    scale = 1,
    machine = {},
    commands = {},
    sample = false,
    folder: customFolder,
    folderPrefix = "synapse-ui-",
    siteDir = site,
    engineDir = join(root, "engine"),
    browserPath = browser,
    pythonPath = python,
    env = {},
    onRequest,
    onEvent,
    onTimings,
    onEngineStop,
    processLauncher = spawnTrackedProcess,
    present = false,
    signal = t?.signal,
    readyTimeoutMs = 10_000,
    maxDurationMs = 115_000,
  } = {},
) {
  commands = {
    about: () => ({ version: "0.0.0", updates: false, notices: false }),
    ...commands,
  };
  const ownsFolder = !customFolder,
    problems = [],
    engineStderr = [],
    edgeStderr = [],
    loadWaiters = new Set();

  let folder = customFolder || null,
    ownedFolder,
    ownedBrowser,
    engineAttempted = false,
    browserAttempted = false,
    browserDir = null,
    server = null,
    engine = null,
    edge = null,
    engineJob = null,
    edgeJob = null,
    cdp = null,
    rl = null,
    watchdog = null,
    closing = false,
    onCloseStart = null,
    startupSettled = false,
    fatalError = null,
    pageGeneration = 0,
    rejectFatal;
  const openStarted = Date.now();
  const waitFatal = new Promise((_, reject) => {
    rejectFatal = reject;
  });
  waitFatal.catch(() => {});

  const failAll = (err) => {
    if (fatalError) return;
    fatalError = err instanceof Error ? err : Error(String(err));
    for (const waiter of loadWaiters) waiter.reject(fatalError);
    loadWaiters.clear();
    cdp?.fail?.(fatalError.message);
    rejectFatal(fatalError);
  };

  const checkAborted = () => {
    if (fatalError) throw fatalError;
  };

  const ensureJobEmpty = async (job, proc, label, naturalWaitMs) => {
    if (proc?.trackingError) {
      throw Error(`${label} tracking failed: ${proc.trackingError}`);
    }
    if (proc?.spawnState === "pending") {
      throw Error(
        `${label} launcher did not confirm startup state before cleanup`,
      );
    }
    const hadChild = Boolean(
      proc &&
      (proc.spawnState === "spawned" || proc.spawned || proc.pid != null),
    );
    if (proc?.launcherExitedEarly && hadChild) {
      throw Error(
        `${label} job launcher exited unexpectedly (code ${proc.launcherExitCode ?? "null"}, signal ${proc.launcherSignalCode ?? "none"})`,
      );
    }
    if (!hadChild) {
      if (proc && proc.spawnState !== "not_spawned") {
        throw Error(
          `${label} startup state remained uncertain (${proc.spawnState})`,
        );
      }
      return { active: 0, total: 0, ms: 0 };
    }
    if (process.platform === "win32" && (!job || !job.tracked)) {
      throw Error(`${label} job tracking was missing or incomplete`);
    }
    if (!job) return { active: 0, total: 0, ms: 0 };
    const t0 = Date.now();
    const waitDeadline = t0 + naturalWaitMs;
    const queryActive = async () => {
      const res = await job.active();
      if (
        res?.ok !== true ||
        !Number.isSafeInteger(res.active) ||
        res.active < 0
      )
        return { ok: false, err: res?.err || "query failed" };
      if (job.token != null && res.token !== job.token) {
        return { ok: false, err: "stale or mismatched job token" };
      }
      return res;
    };
    let info = await queryActive();
    while (info?.ok && info.active > 0 && Date.now() < waitDeadline) {
      await delay(25);
      info = await queryActive();
    }
    if (!info?.ok || info.active > 0) {
      const queryError = !info?.ok && info?.err;
      if (!(await job.terminate()))
        throw Error(`${label} job termination failed`);
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill();
        } catch {}
        await raceTimeout(waitProcExit(proc), 1500);
      }
      const killDeadline = Date.now() + 2500;
      info = await queryActive();
      while (info?.ok && info.active > 0 && Date.now() < killDeadline) {
        await delay(25);
        info = await queryActive();
      }
      if (queryError || !info?.ok) {
        throw Error(
          `${label} job status could not be verified during cleanup (${queryError || info?.err || "unknown"})`,
        );
      }
      if (info.active > 0) {
        throw Error(
          `${label} process group still had ${info.active} active process(es) during cleanup`,
        );
      }
    }
    return {
      active: info.active,
      total: info.total ?? 0,
      ms: Date.now() - t0,
    };
  };

  const verifyShutdownRoot = async (remaining, stopRace) => {
    const tracked = () =>
      edge.spawned &&
      !edge.killed &&
      edge.exitCode === null &&
      edge.signalCode === null &&
      !edge.launcherExitedEarly &&
      !edge.launcher?.killed &&
      edge.launcher?.exitCode === null &&
      edge.launcher.signalCode === null &&
      edge.job === edgeJob &&
      edgeJob?.tracked &&
      Boolean(edgeJob.token) &&
      !edgeJob.shutdown.terminations?.length &&
      ownedBrowser.verify() &&
      remaining() > 0;
    if (!tracked()) throw Error("Browser no longer tracked");
    const status = await Promise.race([
      edgeJob.rootStatus(remaining()),
      stopRace,
    ]);
    if (
      status?.ok !== true ||
      status.token !== edgeJob.token ||
      status.pid !== edge.pid ||
      status.wait !== 258 ||
      status.killed !== false ||
      status.code !== null ||
      status.err !== 0 ||
      !tracked()
    )
      throw Error("Browser root no longer live");
  };

  let closed, stoppedProfile, partialRemovalError;
  const close = ({ checkProfile = true, fast = false } = {}) =>
    (closed ??= (async () => {
      closing = true;
      onCloseStart?.();
      onCloseStart = null;
      if (watchdog) clearTimeout(watchdog);
      signal?.removeEventListener("abort", onAbort);
      let primaryError = null;
      let profileCheckedClean = false;
      let browserStop, folderStop;
      const tCloseStart = Date.now();
      const timings = { sinceOpenMs: tCloseStart - openStarted };
      for (const [name, proc] of [
        ["edge", edge],
        ["engine", engine],
      ]) {
        if (!proc) continue;
        timings[name + "Job"] = proc.job?.shutdown;
        if (proc.exitCode !== null || proc.signalCode !== null) {
          timings[name + "ExitMs"] = 0;
        } else {
          proc.once("exit", () => {
            timings[name + "ExitMs"] = Date.now() - tCloseStart;
          });
        }
      }
      try {
        try {
          rl?.close();
          engine?.stdout?.resume();
        } catch {}
        try {
          engine?.stdin?.end();
        } catch {}
        const serverStop = server
          ? new Promise((resolve) => {
              const srv = server;
              server = null;
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(finish, 500);
              const stop = () => {
                try {
                  srv.close(finish);
                  srv.closeAllConnections?.();
                } catch {
                  finish();
                }
              };
              if (srv.listening) stop();
              else {
                srv.once("listening", stop);
                stop();
              }
            })
          : Promise.resolve();
        const graceMs = fast ? 1000 : 4000;
        const waitExit = (p, ms) => raceTimeout(waitProcExit(p), ms);
        const edgeStop = (async () => {
          const t0 = Date.now();
          const errors = [];
          try {
            if (browserAttempted && !edge)
              throw Error("Browser startup state remained uncertain");
            if (edge?.ready) {
              await raceTimeout(
                edge.ready.catch(() => {}),
                1500,
              );
            }
            const tGrace = Date.now();
            const originalSocket = debuggerSockets.get(cdp);
            if (originalSocket?.readyState !== WebSocket.OPEN) {
              cdp?.close();
              if (
                edge &&
                edge.pid &&
                edge.exitCode === null &&
                edge.signalCode === null &&
                !edge.launcherExitedEarly &&
                browserDir
              ) {
                const gracefulDeadline =
                  Date.now() + (cdp && fast ? 1000 : 1500);
                let stopTimer;
                let onEdgeExit;
                const stopRace = new Promise((_, reject) => {
                  const finishEarly = () =>
                    reject(Error("Browser shutdown bounded"));
                  onEdgeExit = () => {
                    clearTimeout(stopTimer);
                    finishEarly();
                  };
                  stopTimer = setTimeout(
                    finishEarly,
                    Math.max(0, gracefulDeadline - Date.now()),
                  );
                  edge.once("exit", onEdgeExit);
                  edge.once("launcherExit", onEdgeExit);
                });
                stopRace.catch(() => {});
                let lateCdp = null;
                try {
                  const remaining = () => gracefulDeadline - Date.now();
                  const abortError = () =>
                    edge.exitCode !== null ||
                    edge.signalCode !== null ||
                    edge.launcherExitedEarly ||
                    remaining() <= 0
                      ? Error("Browser shutdown bounded")
                      : null;
                  const options = { abortError, waitAbort: stopRace };
                  if (cdp) {
                    await verifyShutdownRoot(remaining, stopRace);
                    lateCdp = await openDebugger(originalSocket.url, options);
                    await verifyShutdownRoot(remaining, stopRace);
                  } else {
                    lateCdp = await connect(
                      browserDir,
                      Math.max(0.05, remaining() / 1000),
                      options,
                    );
                  }
                  const closeLeft = remaining();
                  const sent =
                    closeLeft > 0
                      ? await lateCdp.closeBrowser(closeLeft)
                      : false;
                  lateCdp.close();
                  lateCdp = null;
                  const exitLeft = remaining();
                  if (sent && exitLeft > 0) await waitExit(edge, exitLeft);
                } catch {
                } finally {
                  clearTimeout(stopTimer);
                  edge.off("exit", onEdgeExit);
                  edge.off("launcherExit", onEdgeExit);
                  try {
                    lateCdp?.close();
                  } catch {}
                }
              }
            } else {
              const sent = await cdp.closeBrowser(fast ? 1000 : 2000);
              cdp.close();
              if (sent && !edge?.launcherExitedEarly)
                await waitExit(edge, graceMs);
            }
            // A new browser saves its settings when it closes. Ended before that, its profile
            // could not be checked and would stay behind. A slow PC gets more time.
            const running = () =>
              edge?.launcher &&
              edge.pid &&
              edge.exitCode === null &&
              edge.signalCode === null &&
              !edge.launcherExitedEarly;
            const saved = (...names) => existsSync(join(browserDir, ...names));
            if (
              browserDir &&
              running() &&
              !(saved("Local State") && saved("Default", "Preferences"))
            ) {
              let timer;
              const bound = new Promise((_, reject) => {
                timer = setTimeout(
                  () => reject(Error("Browser shutdown bounded")),
                  8000,
                );
              });
              bound.catch(() => {});
              let late;
              try {
                late = await connect(browserDir, 8, {
                  abortError: () =>
                    running() ? null : Error("Browser closed"),
                  waitAbort: bound,
                });
                await late.closeBrowser(2000);
              } catch {
              } finally {
                clearTimeout(timer);
                late?.close();
              }
              await waitExit(edge, 6000);
            }
            timings.edgeGraceMs = Date.now() - tGrace;
            const tKill = Date.now();
            try {
              await terminateOwnedProcess(edge, edgeJob, "Browser");
            } catch (err) {
              errors.push(err instanceof Error ? err.message : String(err));
            }
            timings.edgeKillMs = Date.now() - tKill;
            await waitPipeClose(edge, 150);
            destroyPipes(edge);
            try {
              const jobStats = await ensureJobEmpty(
                edgeJob,
                edge,
                "Browser",
                fast ? 250 : 600,
              );
              timings.edgeJobMs = jobStats.ms;
              timings.edgeActiveAfter = jobStats.active;
            } catch (err) {
              errors.push(err instanceof Error ? err.message : String(err));
            }
            if (edgeJob) {
              const j = edgeJob;
              edgeJob = null;
              try {
                await j.close();
              } catch (err) {
                errors.push(err instanceof Error ? err.message : String(err));
              }
            }
            if (errors.length) {
              throw Error(errors.join("; "));
            }
          } finally {
            if (edgeJob) {
              await edgeJob.close().catch(() => {});
              edgeJob = null;
            }
            timings.edgeLauncherCode = edge?.launcherExitCode ?? null;
            destroyPipes(edge);
            timings.edgeStopMs = Date.now() - t0;
          }
        })();
        const engineStop = (async () => {
          const t0 = Date.now();
          const errors = [];
          try {
            if (engineAttempted && !engine)
              throw Error("Engine startup state remained uncertain");
            if (engine?.ready) {
              await raceTimeout(
                engine.ready.catch(() => {}),
                1500,
              );
            }
            const tGrace = Date.now();
            if (fast && !cdp) {
              if (
                engine &&
                engine.pid &&
                engine.exitCode === null &&
                engine.signalCode === null &&
                !engine.launcherExitedEarly
              ) {
                try {
                  engine.kill();
                } catch {}
                await waitExit(engine, 500);
              }
            } else if (!engine?.launcherExitedEarly) {
              await waitExit(engine, graceMs);
            }
            timings.engineGraceMs = Date.now() - tGrace;
            const tKill = Date.now();
            try {
              await terminateOwnedProcess(engine, engineJob, "Engine");
            } catch (err) {
              errors.push(err instanceof Error ? err.message : String(err));
            }
            timings.engineKillMs = Date.now() - tKill;
            await waitPipeClose(engine, 150);
            destroyPipes(engine);
            try {
              const jobStats = await ensureJobEmpty(
                engineJob,
                engine,
                "Engine",
                fast ? 250 : 500,
              );
              timings.engineJobMs = jobStats.ms;
              timings.engineActiveAfter = jobStats.active;
            } catch (err) {
              errors.push(err instanceof Error ? err.message : String(err));
            }
            if (engineJob) {
              const j = engineJob;
              engineJob = null;
              try {
                await j.close();
              } catch (err) {
                errors.push(err instanceof Error ? err.message : String(err));
              }
            }
            if (errors.length) {
              throw Error(errors.join("; "));
            }
          } finally {
            if (engineJob) {
              await engineJob.close().catch(() => {});
              engineJob = null;
            }
            timings.engineLauncherCode = engine?.launcherExitCode ?? null;
            destroyPipes(engine);
            timings.engineStopMs = Date.now() - t0;
          }
        })();
        const [, ...stopResults] = await Promise.allSettled([
          serverStop,
          edgeStop,
          engineStop,
        ]);
        [browserStop, folderStop] = stopResults;
        if (browserStop.status === "fulfilled") stoppedProfile = ownedBrowser;
        onEngineStop?.(folderStop.status === "fulfilled");
        const stopErrors = stopResults
          .filter((r) => r.status === "rejected")
          .map((r) =>
            r.reason instanceof Error ? r.reason.message : String(r.reason),
          );
        let profileError = null;
        let absent = false;
        if (ownedBrowser) {
          const t0 = Date.now();
          try {
            const noChild =
              !browserAttempted ||
              (edge?.spawnState === "not_spawned" &&
                !edge.spawned &&
                edge.pid == null);
            profileCheckedClean = await ownedBrowser.inspect(
              checkProfile,
              noChild,
            );
            absent = !profileCheckedClean;
          } catch (err) {
            profileError = err instanceof Error ? err : Error(String(err));
          } finally {
            timings.profileCheckMs = Date.now() - t0;
          }
        }
        const preserveNotice =
          ownedBrowser &&
          !absent &&
          !(profileCheckedClean && browserStop.status === "fulfilled")
            ? "browser profile preserved"
            : null;
        const parts = [];
        if (profileError) parts.push(profileError.message);
        if (stopErrors.length)
          parts.push(`Process stop failed: ${stopErrors.join("; ")}`);
        if (preserveNotice) parts.push(preserveNotice);
        if (parts.length) primaryError = Error(parts.join("; "));
      } catch (err) {
        primaryError = err instanceof Error ? err : Error(String(err));
      } finally {
        const cleanupErrors = [];
        const removals = [];
        const rmDeadline =
          maxDurationMs > 0 ? openStarted + maxDurationMs + 3500 : undefined;
        const rmBudgetMs =
          rmDeadline != null
            ? Math.min(3500, Math.max(500, rmDeadline - Date.now()))
            : 3500;
        if (profileCheckedClean && browserStop.status === "fulfilled") {
          removals.push(
            (async () => {
              const t0 = Date.now();
              try {
                await ownedBrowser.remove(browserStop, {
                  budgetMs: rmBudgetMs,
                  deadline: rmDeadline,
                });
              } catch (err) {
                partialRemovalError = err?.code;
                cleanupErrors.push(`remove browser profile (${errorTag(err)})`);
              }
              timings.rmBrowserMs = Date.now() - t0;
            })(),
          );
        }
        if (ownedFolder && folderStop?.status === "fulfilled") {
          removals.push(
            (async () => {
              const t0 = Date.now();
              try {
                await ownedFolder.remove(folderStop, {
                  budgetMs: rmBudgetMs,
                  deadline: rmDeadline,
                });
              } catch (err) {
                cleanupErrors.push(`remove test folder (${errorTag(err)})`);
              }
              timings.rmFolderMs = Date.now() - t0;
            })(),
          );
        }
        await Promise.all(removals);
        timings.totalCloseMs = Date.now() - tCloseStart;
        onTimings?.(timings);
        if (cleanupErrors.length) {
          const detail = cleanupErrors.join("; ");
          primaryError = primaryError
            ? Error(`${primaryError.message}; cleanup failed: ${detail}`)
            : Error(`Test cleanup failed: ${detail}`);
        }
      }
      if (primaryError) {
        const notice = `[harness cleanup] ${primaryError.message} ${JSON.stringify(timings)}`;
        try {
          process.stderr.write(`${notice}\n`);
        } catch {}
        try {
          t?.diagnostic?.(notice);
        } catch {}
        throw primaryError;
      }
    })());

  const cancelRun = (err) => {
    failAll(err);
    // While open() is still acquiring resources, its catch block owns the
    // single cleanup pass once the in-flight await settles.
    if (startupSettled) {
      void close({ checkProfile: true, fast: true }).catch((cleanupErr) => {
        problems.push(String(cleanupErr?.message || cleanupErr));
      });
    }
  };
  const onAbort = () =>
    cancelRun(Error("Browser test timed out or was cancelled"));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  if (maxDurationMs > 0) {
    watchdog = setTimeout(() => {
      cancelRun(
        Error(
          `Browser test timed out after ${Math.round(maxDurationMs / 1000)}s`,
        ),
      );
    }, maxDurationMs);
    watchdog.unref?.();
  }

  try {
    checkAborted();
    if (!folder) {
      ownedFolder = await createOwnedDirectory(folderPrefix);
      folder = ownedFolder.path;
      checkAborted();
    }
    const config = join(folder, "synapse.json"),
      data = join(folder, "data");
    if (ownsFolder || !existsSync(config)) {
      await writeFile(config, JSON.stringify({ data, ...machine }));
      checkAborted();
    }
    const security = await loadSecurity();
    checkAborted();
    server = createServer(async ({ url }, reply) => {
      const name = url === "/" ? "/index.html" : url.split("?")[0];
      const body = await readFile(join(siteDir, name)).catch(() => {});
      reply.writeHead(body ? 200 : name === "/favicon.ico" ? 204 : 404, {
        "content-security-policy": security.csp,
        "content-type": types[extname(name)] || "application/octet-stream",
      });
      reply.end(body);
    });
    server.on("error", (err) => {
      if (!closing) failAll(Error(`Test server failed: ${err.message}`));
    });
    server.listen(0, "127.0.0.1");
    await Promise.race([once(server, "listening"), waitFatal]);
    checkAborted();

    let emitToPage = null;
    if (!sample || onRequest || onEvent) {
      engineAttempted = true;
      engine = processLauncher(
        pythonPath,
        ["-I", "-u", "-X", "utf8", join(engineDir, "worker.py")],
        {
          label: "Engine",
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, SYNAPSE_CONFIG: config, ...env },
        },
      );
      engineJob = engine.job || null;
      engine.stdin?.on("error", (err) => {
        if (!closing) {
          failAll(Error(`Engine stdin error: ${err?.message || err}`));
        }
      });
      engine.stderr?.on("data", (chunk) => {
        process.stderr.write(chunk);
        appendTail(engineStderr, chunk.toString("utf8"), 40);
      });
      engine.on("error", (err) => {
        if (!closing) failAll(Error(`Engine failed to start: ${err.message}`));
      });
      engine.on("exit", (code, sig) => {
        if (closing) return;
        void (async () => {
          await waitPipeClose(engine, 150);
          destroyPipes(engine);
          if (closing) return;
          const tail = formatTail(engineStderr, 15);
          const base = `Engine exited unexpectedly (code ${code ?? "null"}, signal ${sig ?? "none"})`;
          failAll(Error(tail ? `${base}\n${tail}` : base));
        })();
      });
      engine.on("launcherExit", (err) => {
        if (closing) return;
        void (async () => {
          await waitPipeClose(engine, 150);
          destroyPipes(engine);
          if (closing) return;
          const tail = formatTail(engineStderr, 15);
          failAll(tail ? Error(`${err.message}\n${tail}`) : err);
        })();
      });
      if (engine.stdout) {
        rl = createInterface({ input: engine.stdout });
        rl.on("line", (line) => {
          if (closing) return;
          const event = JSON.parse(line);
          onEvent?.(event);
          emitToPage?.(event);
        });
      }
      if (engine.ready) {
        await Promise.race([engine.ready, waitFatal]);
      }
    }
    checkAborted();

    ownedBrowser = await createOwnedDirectory(`${folderPrefix}browser-`, {
      browserProfile: true,
    });
    browserDir = ownedBrowser.path;
    checkAborted();
    await writeFile(join(browserDir, "First Run"), "");
    checkAborted();
    browserAttempted = true;
    edge = processLauncher(
      browserPath,
      [
        "--headless=new",
        "--remote-debugging-port=0",
        `--user-data-dir=${browserDir}`,
        "--inprivate",
        "--enable-automation",
        "--disable-sync",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-default-apps",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-features=CalculateNativeWinOcclusion",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
        "about:blank",
      ],
      {
        label: "Browser",
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    edgeJob = edge.job || null;
    edge.stderr?.on("data", (chunk) => {
      appendTail(edgeStderr, chunk.toString("utf8"), 20);
    });
    edge.on("error", (err) => {
      if (!closing) failAll(Error(`Browser failed to start: ${err.message}`));
    });
    edge.on("exit", (code, sig) => {
      if (closing) return;
      void (async () => {
        await waitPipeClose(edge, 150);
        destroyPipes(edge);
        if (closing) return;
        const tail = formatTail(edgeStderr, 10);
        const base = `Browser exited unexpectedly (code ${code ?? "null"}, signal ${sig ?? "none"})`;
        failAll(Error(tail ? `${base}\n${tail}` : base));
      })();
    });
    edge.on("launcherExit", (err) => {
      if (closing) return;
      void (async () => {
        await waitPipeClose(edge, 150);
        destroyPipes(edge);
        if (closing) return;
        const tail = formatTail(edgeStderr, 10);
        failAll(tail ? Error(`${err.message}\n${tail}`) : err);
      })();
    });
    if (edge.ready) {
      await Promise.race([edge.ready, waitFatal]);
    }
    checkAborted();

    cdp = await connect(browserDir, 15, {
      abortError: () => fatalError,
      waitAbort: waitFatal,
      resolveDisconnect: async (reason) => {
        if (closing) return reason;
        if (
          edge &&
          edge.exitCode === null &&
          edge.signalCode === null &&
          !edge.launcherExitedEarly
        ) {
          let onExit;
          let onLauncherExit;
          const waitExitEvent = new Promise((r) => {
            onExit = r;
            edge.once("exit", onExit);
          });
          const waitLauncherExitEvent = new Promise((r) => {
            onLauncherExit = r;
            edge.once("launcherExit", onLauncherExit);
          });
          const waitClosing = new Promise((r) => {
            onCloseStart = r;
          });
          try {
            await raceTimeout(
              Promise.race([waitExitEvent, waitLauncherExitEvent, waitClosing]),
              2000,
            );
          } finally {
            if (onExit) edge.off("exit", onExit);
            if (onLauncherExit) edge.off("launcherExit", onLauncherExit);
            onCloseStart = null;
          }
        }
        if (closing) return reason;
        if (edge && (edge.exitCode !== null || edge.signalCode !== null)) {
          await waitPipeClose(edge, 150);
          destroyPipes(edge);
          if (closing) return reason;
          const tail = formatTail(edgeStderr, 10);
          const base = `Browser exited unexpectedly (code ${edge.exitCode ?? "null"}, signal ${edge.signalCode ?? "none"})`;
          return tail ? `${base}\n${tail}` : base;
        }
        if (edge && edge.launcherExitedEarly) {
          await waitPipeClose(edge, 150);
          destroyPipes(edge);
          if (closing) return reason;
          const tail = formatTail(edgeStderr, 10);
          const base = `Browser job launcher exited unexpectedly (code ${edge.launcherExitCode ?? "null"}, signal ${edge.launcherSignalCode ?? "none"})`;
          return tail ? `${base}\n${tail}` : base;
        }
        return reason;
      },
    });
    cdp.onClose((reason) => {
      if (!closing) failAll(Error(reason));
    });
    const { browserContextId } = await Promise.race([
        cdp.send("Target.createBrowserContext"),
        waitFatal,
      ]),
      { targetId } = await Promise.race([
        cdp.send("Target.createTarget", {
          url: "about:blank",
          browserContextId,
        }),
        waitFatal,
      ]),
      { sessionId } = await Promise.race([
        cdp.send("Target.attachToTarget", {
          targetId,
          flatten: true,
        }),
        waitFatal,
      ]),
      send = (method, params, opSignal) =>
        cdp.send(method, params, sessionId, opSignal),
      driver = drive(send, problems, {
        getFatal: () => fatalError,
        waitFatal,
      }),
      { run } = driver;

    const settleCall = async (docId, id, value, error, gen, contextId) => {
      if (gen !== pageGeneration || closing) return;
      try {
        const { exceptionDetails: fault } = await send("Runtime.evaluate", {
          expression: `window.__settle?.(${JSON.stringify(docId)}, ${JSON.stringify(id)}, ${JSON.stringify(value ?? null)}, ${JSON.stringify(error)})`,
          ...(contextId != null ? { contextId } : {}),
          awaitPromise: false,
          returnByValue: true,
        });
        if (fault && gen === pageGeneration && !closing) {
          problems.push(fault.exception?.description || fault.text);
        }
      } catch (err) {
        const msg = String(err?.message || err);
        if (
          gen !== pageGeneration ||
          closing ||
          /Execution context was destroyed|Cannot find context/i.test(msg)
        ) {
          return;
        }
        problems.push(msg);
      }
    };

    cdp.listen(async ({ method, params, sessionId: from }) => {
      if (from !== sessionId) return;
      if (method === "Page.loadEventFired") {
        for (const waiter of loadWaiters) waiter.resolve();
        loadWaiters.clear();
        return;
      }
      if (method === "Page.screencastFrame") {
        send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(
          () => {},
        );
        return;
      }
      if (method === "Runtime.exceptionThrown")
        problems.push(params.exceptionDetails.exception?.description);
      if (method === "Log.entryAdded" && params.entry.level === "error")
        problems.push(params.entry.text);
      if (method !== "Runtime.bindingCalled") return;
      const gen = pageGeneration;
      const contextId = params.executionContextId;
      const { id, docId, name, args } = JSON.parse(params.payload);
      if (name === "request") {
        if (
          closing ||
          !engine ||
          engine.exitCode !== null ||
          engine.signalCode !== null ||
          engine.launcherExitedEarly ||
          !engine.stdin ||
          engine.stdin.destroyed ||
          !engine.stdin.writable
        ) {
          void settleCall(
            docId,
            id,
            null,
            "Engine is not writable",
            gen,
            contextId,
          );
          return;
        }
        let line;
        try {
          line = JSON.stringify(args.message) + "\n";
          onRequest?.(args.message, Buffer.byteLength(line, "utf8"));
        } catch (e) {
          void settleCall(docId, id, null, String(e), gen, contextId);
          return;
        }
        let settled = false;
        const finishWrite = (err) => {
          if (settled) return;
          settled = true;
          if (err) {
            const msg = String(err?.message || err);
            if (!closing) failAll(Error(`Engine stdin write failed: ${msg}`));
            void settleCall(docId, id, null, msg, gen, contextId);
          } else {
            void settleCall(docId, id, null, undefined, gen, contextId);
          }
        };
        try {
          engine.stdin.write(line, "utf8", finishWrite);
        } catch (err) {
          finishWrite(err);
        }
        return;
      }
      let value = null,
        error;
      try {
        if (commands[name]) value = await commands[name](args);
        else throw `Unexpected command ${name}`;
      } catch (e) {
        error = String(e);
      }
      await settleCall(docId, id, value ?? null, error, gen, contextId);
    });

    emitToPage = (event) => {
      run((e) => window.__emit("synapse", e), event).catch(() => {});
    };

    await Promise.race([
      Promise.all([
        send("Page.enable"),
        send("Runtime.enable"),
        send("Log.enable"),
        send("Accessibility.enable"),
        send("Runtime.addBinding", { name: "__shell" }),
        ...(!sample
          ? [
              send("Page.addScriptToEvaluateOnNewDocument", {
                source: `(${shell})()`,
              }),
            ]
          : []),
        driver.resize(width, height, scale),
        ...(present
          ? [
              send("Page.bringToFront"),
              send("Page.startScreencast", {
                format: "jpeg",
                quality: 10,
                everyNthFrame: 1,
              }),
            ]
          : []),
        send("Emulation.setFocusEmulationEnabled", { enabled: true }),
      ]),
      waitFatal,
    ]);

    const app = Object.assign(driver, {
      close,
      data,
      /** Every byte in the data folder, to see what is left on disk. */
      async stored() {
        const files = await readdir(data, { recursive: true });
        const read = (name) => readFile(join(data, name)).catch(() => "");
        return (await Promise.all(files.map(read))).join("\n");
      },
      emit: (event, payload) =>
        run((...a) => window.__emit(...a), event, payload),
      engine,
      edge,
      cdp,
      folder,
      browserDir,
      async waitForProfileFilesBeforeKill() {
        const deadline = performance.now() + 12_000;
        const remaining = () => deadline - performance.now();
        const metadata = (path) => {
          try {
            return lstatSync(path, { bigint: true, throwIfNoEntry: false });
          } catch (err) {
            throw Error(
              `Browser settings metadata unavailable (${errorTag(err)})`,
            );
          }
        };
        const nonempty = (path) => {
          const file = metadata(path);
          if (!file) return false;
          if (!file.isFile() || file.nlink !== 1n)
            throw Error("Expected a plain browser settings file");
          return file.size > 0n;
        };
        const checkLive = () => {
          checkAborted();
          if (
            closing ||
            edge.killed ||
            edge.exitCode !== null ||
            edge.signalCode !== null ||
            !edgeJob?.tracked ||
            edge.launcher?.killed
          )
            throw Error("Browser stopped before forced loss");
          if (!ownedBrowser.verify())
            throw Error("Browser profile disappeared");
        };
        while (remaining() > 0) {
          checkLive();
          const dir = join(browserDir, "Default");
          const info = metadata(dir);
          if (info && (!info.isDirectory() || !info.ino))
            throw Error("Expected a plain Default directory");
          if (
            info &&
            nonempty(join(browserDir, "Local State")) &&
            nonempty(join(dir, "Preferences"))
          ) {
            await verifyShutdownRoot(remaining, waitFatal);
            checkLive();
            const current = metadata(dir);
            if (
              !current?.isDirectory() ||
              current.dev !== info.dev ||
              current.ino !== info.ino ||
              current.birthtimeNs !== info.birthtimeNs
            )
              throw Error("Default directory changed before forced loss");
            if (
              nonempty(join(browserDir, "Local State")) &&
              nonempty(join(dir, "Preferences")) &&
              remaining() > 0
            )
              return;
          }
          await Promise.race([delay(Math.min(50, remaining())), waitFatal]);
        }
        throw Error(
          "Timed out waiting for nonempty Local State and Default/Preferences before forced loss",
        );
      },
      verifyStoppedProfile(dir, partial = false) {
        if (
          !stoppedProfile ||
          stoppedProfile.path !== dir ||
          !stoppedProfile.verify()
        )
          throw Error("Browser stop or profile ownership unconfirmed");
        if (
          partial &&
          !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(
            partialRemovalError,
          )
        )
          throw Error(
            "No confirmed clean profile removal interrupted by a lock",
          );
        return true;
      },
      load: async (timeoutMs = readyTimeoutMs) => {
        if (fatalError) throw fatalError;
        let entry;
        const loaded = new Promise((resolve, reject) => {
          entry = { resolve, reject };
          loadWaiters.add(entry);
        });
        loaded.catch(() => {});
        pageGeneration++;
        try {
          await Promise.race([
            Promise.all([
              send("Page.navigate", {
                url: `http://127.0.0.1:${server.address().port}/`,
              }),
              loaded,
            ]),
            waitFatal,
          ]);
        } finally {
          loadWaiters.delete(entry);
        }
        const evalWithSignal = async (f, args, opSignal) => {
          if (fatalError) throw fatalError;
          const req = send(
            "Runtime.evaluate",
            {
              expression: `(async () => {
                const value = await (${f})(...${JSON.stringify(args)});
                return value instanceof Node || value;
              })()`,
              awaitPromise: true,
              returnByValue: true,
              userGesture: true,
            },
            opSignal,
          );
          req.catch(() => {});
          const { result, exceptionDetails: fault } = await Promise.race([
            req,
            waitFatal,
          ]);
          if (fault) throw Error(fault.exception?.description || fault.text);
          return result.value;
        };
        const readyDeadline = performance.now() + timeoutMs;
        let readyState = "shell-timeout";
        while (readyState !== "ready") {
          if (fatalError) throw fatalError;
          const left = readyDeadline - performance.now();
          if (left <= 0) break;
          let hostTimedOut = false;
          try {
            const ac = new AbortController();
            let hostTimer;
            const armHostTimer = () => {
              const rem = readyDeadline - performance.now();
              if (rem <= 0) {
                hostTimedOut = true;
                ac.abort();
                return;
              }
              hostTimer = setTimeout(armHostTimer, Math.ceil(rem));
            };
            armHostTimer();
            let state;
            try {
              state = await evalWithSignal(
                (ms) =>
                  new Promise((resolve) => {
                    const pageDeadline = performance.now() + ms;
                    let done = false;
                    let waitingFrame = false;
                    let observer = null;
                    let rafId = 0;
                    let frameTimer = 0;
                    const settle = (outcome) => {
                      if (done) return;
                      done = true;
                      clearTimeout(timer);
                      clearTimeout(frameTimer);
                      if (rafId) cancelAnimationFrame(rafId);
                      observer?.disconnect();
                      resolve(outcome);
                    };
                    const onShell = () => {
                      if (done || waitingFrame) return;
                      waitingFrame = true;
                      observer?.disconnect();
                      rafId = requestAnimationFrame(() => {
                        rafId = 0;
                        frameTimer = setTimeout(
                          () =>
                            settle(
                              performance.now() > pageDeadline
                                ? "frame-timeout"
                                : "ready",
                            ),
                          0,
                        );
                      });
                    };
                    const timer = setTimeout(
                      () =>
                        settle(
                          waitingFrame ? "frame-timeout" : "shell-timeout",
                        ),
                      ms,
                    );
                    if (document.querySelector(".shell")) {
                      onShell();
                      return;
                    }
                    const root = document.documentElement || document;
                    observer = new MutationObserver(() => {
                      if (document.querySelector(".shell")) onShell();
                    });
                    observer.observe(root, {
                      childList: true,
                      subtree: true,
                      attributes: true,
                      attributeFilter: ["class"],
                    });
                    if (document.querySelector(".shell")) onShell();
                  }),
                [Math.max(0, Math.ceil(left))],
                ac.signal,
              );
            } finally {
              clearTimeout(hostTimer);
              ac.abort();
            }
            if (fatalError) throw fatalError;
            readyState =
              state === "ready" && performance.now() > readyDeadline
                ? "shell-timeout"
                : state;
            break;
          } catch (err) {
            if (fatalError) throw fatalError;
            if (hostTimedOut) {
              readyState = "shell-timeout";
              break;
            }
            if (isClosedConnectionError(err)) throw err;
            if (
              !/Execution context was destroyed|Cannot find context|Inspected target navigated/i.test(
                String(err?.message || err),
              )
            ) {
              throw err;
            }
            const retryLeft = readyDeadline - performance.now();
            if (retryLeft <= 0) {
              readyState = "shell-timeout";
              break;
            }
            let retryTimer;
            try {
              await Promise.race([
                new Promise((resolve) => {
                  retryTimer = setTimeout(
                    resolve,
                    Math.min(25, Math.ceil(retryLeft)),
                  );
                }),
                waitFatal,
              ]);
            } finally {
              clearTimeout(retryTimer);
            }
          }
        }
        if (readyState !== "ready") {
          if (fatalError) throw fatalError;
          const diagAc = new AbortController();
          let diagTimer;
          let diagTimedOut = false;
          let seen;
          try {
            diagTimer = setTimeout(() => {
              diagTimedOut = true;
              diagAc.abort();
            }, READY_DIAGNOSTIC_TIMEOUT_MS);
            seen = await evalWithSignal(
              () => document.body?.innerText ?? "",
              [],
              diagAc.signal,
            );
          } catch (err) {
            if (fatalError) throw fatalError;
            seen = diagTimedOut
              ? `(page body unavailable: diagnostic read timed out after ${READY_DIAGNOSTIC_TIMEOUT_MS}ms)`
              : String(err);
          } finally {
            clearTimeout(diagTimer);
            diagAc.abort();
          }
          if (fatalError) throw fatalError;
          const heading =
            readyState === "frame-timeout"
              ? "Timed out waiting for initial frame after .shell"
              : `Still waiting for ${() => document.querySelector(".shell")} []`;
          throw Error([heading, seen, ...problems].join("\n\n"));
        }
      },
    });
    await app.load();
    checkAborted();
    startupSettled = true;
    t?.after?.(() => close());
    return app;
  } catch (err) {
    startupSettled = true;
    try {
      await close({ checkProfile: true, fast: true });
    } catch (cleanupErr) {
      const base = err instanceof Error ? err.message : String(err);
      const extra =
        cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
      throw Error(`${base}; cleanup failed: ${extra}`);
    }
    throw err;
  }
}
