import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { open, removeTree, spawnTrackedProcess } from "../ui/harness.mjs";
import { PYTHON, seedDatabase } from "./fixtures.mjs";

const controller = new AbortController();
export const signal = controller.signal;
export const ACTIVE_CLEANUPS = new Map();
const failures = new Set();
let deadline = Infinity;
let current;
let timedOut = false;

export function record(error) {
  if (
    error instanceof AggregateError &&
    error.errors.length &&
    error.errors.every((e) => failures.has(e))
  )
    return error;
  failures.add(error ?? Error(String(error)));
  return error;
}

function checkErrors() {
  if (!failures.size) return;
  const errors = [...failures];
  if (errors.length === 1) throw errors[0];
  throw new AggregateError(
    errors,
    errors.map((e) => e.message ?? e).join("; "),
    {
      cause: errors[0],
    },
  );
}

let stop;
let warn;

function reserve(next) {
  let ms = current ? (current.removing ? 250 : 3500) : 1;
  for (const label of [...ACTIVE_CLEANUPS.values(), next]) {
    if (label === "Awake") ms = Math.max(ms, 2500);
    else if (label)
      ms = Math.max(
        ms,
        label === "browser" || label === "folder" ? 3500 : 5000,
      );
  }
  return ms;
}

function scheduleStop() {
  clearTimeout(stop);
  if (!timedOut && Number.isFinite(deadline))
    stop = setTimeout(cancel, Math.max(0, deadline - reserve() - Date.now()));
}

function unregister(close) {
  ACTIVE_CLEANUPS.delete(close);
  scheduleStop();
}

function cancel() {
  if (timedOut) return;
  clearTimeout(stop);
  timedOut = true;
  controller.abort(Error("Perf run timed out"));
  for (const close of ACTIVE_CLEANUPS.keys()) close().catch(record);
  if (Date.now() >= deadline - 250) warn();
}

export function checkRun(next) {
  if (!timedOut && Date.now() >= deadline - reserve(next)) cancel();
  signal.throwIfAborted();
  checkErrors();
}

function reportFolder() {
  if (!current || current.reported) return;
  current.reported = true;
  const status = current.removing ? "removal unconfirmed" : "preserved";
  console.error(`Folder ${status} (${current.stage}): ${current.path}`);
}

export async function runBudget(limit, body) {
  deadline = Date.now() + limit;
  const printed = new Set();
  function report() {
    for (const error of failures) {
      if (!printed.has(error)) console.error(error.message ?? error);
      printed.add(error);
    }
    for (const label of ACTIVE_CLEANUPS.values()) {
      if (!printed.has(label)) console.error(`${label} shutdown unconfirmed`);
      printed.add(label);
    }
    reportFolder();
  }
  const hard = setTimeout(
    () => {
      if (!timedOut) cancel();
      report();
      process.exit(124);
    },
    Math.max(0, deadline - Date.now()),
  );
  warn = () => {
    if (!timedOut || printed.has(signal.reason)) return;
    console.error(signal.reason?.message ?? "Perf run timed out");
    printed.add(signal.reason);
    report();
  };
  const warning = setTimeout(warn, Math.max(0, deadline - Date.now() - 250));
  scheduleStop();
  try {
    await body();
  } catch (error) {
    record(error);
  }
  if (!timedOut && Date.now() >= deadline) cancel();
  if (timedOut) return new Promise(() => {});
  clearTimeout(stop);
  clearTimeout(warning);
  clearTimeout(hard);
  deadline = Infinity;
  checkErrors();
}

export function register(label, stop) {
  checkRun(label);
  let closing;
  const close = () =>
    (closing ??= Promise.resolve()
      .then(stop)
      .catch((error) => {
        throw record(error);
      })
      .finally(() => unregister(close)));
  ACTIVE_CLEANUPS.set(close, label);
  scheduleStop();
  return close;
}

export async function withFolder(prefix, body) {
  checkRun("folder");
  if (current) throw Error("Previous performance folder still in use");
  current = { path: prefix, stage: "creating folder" };
  scheduleStop();
  try {
    const folder = await mkdtemp(join(tmpdir(), prefix));
    current.path = folder;
    try {
      checkRun();
      return await body(folder);
    } catch (error) {
      throw record(error);
    } finally {
      if (
        current.unsafe ||
        current.pollerUnconfirmed ||
        Date.now() >= deadline - 250
      ) {
        reportFolder();
      } else {
        current.removing = true;
        scheduleStop();
        current.stage = "removeTree";
        try {
          await removeTree(folder, { deadline: deadline - 250 });
        } catch (error) {
          record(error);
          reportFolder();
        }
      }
      checkErrors();
    }
  } finally {
    current = null;
    scheduleStop();
  }
}

export async function seed(config, data, workspace, machine, engineDir) {
  checkRun();
  current.stage = "seed";
  current.unsafe = true;
  try {
    await seedDatabase(config, data, workspace, machine, engineDir, {
      signal,
      deadline: Math.min(deadline - 500, Date.now() + 49_000),
    });
    current.unsafe = false;
  } catch (error) {
    current.unsafe =
      error?.seedExitUnverified !== false || !!error.seedLauncherFailed;
    throw error;
  }
  checkRun();
}

export async function openTracked(options) {
  const owner = current;
  let opening;
  const close = register("browser", async () => {
    const app = await opening;
    await app.close();
    if (owner) owner.unsafe = false;
  });
  if (owner) {
    owner.stage = "browser";
    owner.unsafe = true;
  }
  try {
    opening = open(null, { maxDurationMs: 180_000, ...options, signal });
    const app = await opening;
    checkRun();
    return { app, close };
  } catch (error) {
    if (opening) await close().catch(record);
    else unregister(close);
    throw record(error);
  }
}

export async function within(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error(`${label} unconfirmed`)),
          Math.max(0, Math.min(ms, deadline - Date.now() - 300)),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function interrupted(promise, ...signals) {
  let rejectWait;
  const stopped = new Promise((_, reject) => (rejectWait = reject));
  const abort = ({ target }) => rejectWait(target.reason);
  for (const target of signals) {
    if (target.aborted) abort({ target });
    else target.addEventListener("abort", abort);
  }
  return Promise.race([stopped, promise]).finally(() => {
    for (const target of signals) target.removeEventListener("abort", abort);
  });
}

export async function startWorker(label, exe, args, env, listen) {
  const owner = current;
  let child,
    exit,
    finishExit,
    finishClose,
    closed = false;
  const exited = new Promise((resolve) => (finishExit = resolve));
  const drained = new Promise((resolve) => (finishClose = resolve));
  const failed = new AbortController();
  let stdout = "",
    stderr = "";
  const fail = (error) => failed.abort(record(error));
  const close = register(label, async () => {
    if (!child) return;
    const { job } = child;
    let verified = false;
    try {
      if (child.spawnState === "not_spawned") {
        verified = !!job && !child.spawned && child.pid == null && !exit;
      } else {
        if (!exit) {
          try {
            child.stdin.end();
            if (job?.tracked) await interrupted(exited, signal, failed.signal);
          } catch (error) {
            fail(error);
          }
          if (!exit && job?.tracked) {
            if (!(await within(job.terminate(), 2100, label)))
              fail(Error(`${label} termination refused`));
            await within(exited, 1000, `${label} root exit`);
          }
        }
        if (exit && (exit.code !== 0 || exit.reason)) {
          const error = Error(`${label} exited ${exit.reason ?? exit.code}`);
          if (label === "Compiler") error.cmd = [exe, ...args].join(" ");
          fail(Object.assign(error, { code: exit.code, signal: exit.reason }));
        }
        if (job?.tracked) {
          const status = await within(job.active(), 2100, label);
          verified =
            !!exit &&
            child.spawnState === "spawned" &&
            Number.isSafeInteger(child.pid) &&
            child.pid > 0 &&
            child.pid !== child.launcher?.pid &&
            job.tracked &&
            !!job.token &&
            status?.ok === true &&
            status.token === job.token &&
            status.active === 0;
          if (!verified) {
            fail(
              Error(
                `${label} job unconfirmed: ${status?.err ?? status?.active}`,
              ),
            );
            if (!(await within(job.terminate(), 2100, label)))
              fail(Error(`${label} termination refused`));
          }
        }
      }
    } catch (error) {
      verified = false;
      fail(error);
    }
    try {
      if (job) await within(job.close(), 4200, label);
    } catch (error) {
      verified = false;
      fail(error);
    }
    try {
      await within(drained, 500, `${label} launcher close`);
    } catch (error) {
      verified = false;
      fail(error);
    }
    if (
      !verified ||
      !closed ||
      !child.launcher ||
      child.launcherExitedEarly ||
      child.launcherExitCode !== 0 ||
      child.launcherSignalCode != null
    )
      fail(Error(`${label} shutdown unconfirmed`));
    else if (owner) owner.unsafe = false;
    if (failures.size && (stdout || stderr)) {
      const error = Error(`${label} output: ${stdout}${stderr}`);
      record(Object.assign(error, { stdout, stderr }));
    }
    checkErrors();
  });
  if (owner) {
    owner.stage = label;
    owner.unsafe = true;
  }
  try {
    child = spawnTrackedProcess(exe, args, { label, env });
    child.on("error", fail);
    child.on("launcherExit", fail);
    for (const stream of [child.stdin, child.stdout, child.stderr])
      stream.on("error", fail);
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    if (label === "Compiler")
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
    child.once("exit", (code, reason) => {
      exit = { code, reason };
      finishExit(exit);
    });
    (child.launcher ?? child).once("close", () => {
      closed = true;
      finishClose();
    });
    listen?.(child, fail);
    const ready = await interrupted(child.ready, signal, failed.signal);
    if (
      !ready?.spawned ||
      child.spawnState !== "spawned" ||
      !Number.isSafeInteger(child.pid) ||
      child.pid <= 0 ||
      !child.job?.tracked ||
      !child.launcher ||
      child.pid === child.launcher.pid
    )
      throw ready?.error ?? Error(`${label} start unconfirmed`);
    if (exit && label !== "Compiler")
      throw Error(`${label} exited unexpectedly`);
    checkRun();
    return { child, exited, close, failed: failed.signal, fail, owner };
  } catch (error) {
    record(error);
    await close();
    throw error;
  }
}

export async function compile(exe, args) {
  const worker = await startWorker("Compiler", exe, args);
  await worker.close();
  checkRun();
}

export async function holdAwake(code, clocks = false) {
  let first, done;
  const started = new Promise((resolve) => (first = resolve));
  const worker = await startWorker(
    "Awake",
    PYTHON,
    ["-I", "-u", "-c", code],
    process.env,
    (child, fail) => {
      const lines = createInterface({ input: child.stdout });
      lines.on("error", fail);
      lines.on("line", (line) => {
        if (line.startsWith("DONE ")) done = line;
        else first(line.trim());
      });
    },
  );
  let releasing;
  const { child, exited, failed, close } = worker;
  exited.then(() => {
    if (!releasing && !signal.aborted)
      worker.fail(Error("Awake exited unexpectedly"));
  });
  try {
    const line = await interrupted(started, failed, signal);
    if (clocks ? !/^AWAKE \d+ \d+$/.test(line) : line !== "OK")
      throw Error(`Invalid awake reply: ${line}`);
    const [, u0, t0] = line.split(" ");
    async function release() {
      try {
        if (!signal.aborted) child.stdin.write("\n");
      } catch (error) {
        record(error);
      }
      await close();
      if (!clocks) return;
      if (!/^DONE \d+ \d+$/.test(done))
        throw Error("Awake release unconfirmed");
      const [, u1, t1] = done.split(" ");
      return {
        sleepGapMs: Math.max(
          0,
          Number(t1) - Number(t0) - (Number(u1) - Number(u0)),
        ),
      };
    }
    return { release: () => (releasing ??= release()) };
  } catch (error) {
    record(error);
    await close();
    throw error;
  }
}
