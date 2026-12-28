import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import { open, removeTree, spawnTrackedProcess } from "../ui/harness.mjs";

export const ROOT = resolve(import.meta.dirname, "../../../..");
export const SITE = join(ROOT, "apps/desktop/dist/client");
const VENV = join(ROOT, ".venv/Scripts/python.exe");
export const PYTHON =
  process.env.SYNAPSE_PYTHON || (existsSync(VENV) ? VENV : "python");
export const BROWSER =
  process.env.SYNAPSE_BROWSER ||
  join(
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    "Microsoft/Edge/Application/msedge.exe",
  );

const STATUSES = ["Queued", "In review", "Done", "Interrupted", "Failed"];
const SENTENCES = [
  "Check the parser output against the expected schema before saving.",
  "Keep the workspace state consistent when switching between conversations.",
  "Measure latency from keyboard input to the next painted frame.",
  "Confirm that scrolling upward holds the current reading position.",
  "Record the median and ninety-fifth percentile across repeated samples.",
];

export const MESSAGE_MIX = "300 B user / 2,500 B assistant";

function padToBytes(prefix, targetBytes, index) {
  const parts = [prefix];
  let len = Buffer.byteLength(prefix, "utf8");
  let step = index;
  while (len < targetBytes) {
    const s = " " + SENTENCES[step % SENTENCES.length];
    parts.push(s);
    len += Buffer.byteLength(s, "utf8");
    step++;
  }
  return parts.join("").slice(0, targetBytes);
}

function syntheticUser(index) {
  return padToBytes(
    `Question ${index + 1}: Please review this workspace change and explain the storage impact.`,
    300,
    index,
  );
}

function syntheticAssistant(index) {
  const intro =
    `Answer ${index + 1}: Here is a structured breakdown of the **workspace** state and \`sync\` path.\n\n` +
    "```ts\n" +
    `export function summariseTurn_${index}(count: number): string {\n` +
    `  return \`Processed \${count} records without altering earlier turns.\`;\n` +
    "}\n" +
    "```\n\n";
  return padToBytes(intro, 2500, index);
}

export function makeMessages(count, baseTime = 1760000000000) {
  const messages = [];
  for (let i = 0; i < count; i++) {
    const user = i % 2 === 0;
    messages.push(
      user
        ? {
            role: "user",
            content: syntheticUser(i),
            time: baseTime + i * 1000,
          }
        : {
            role: "assistant",
            by: "Local model",
            provider: "local",
            cloud: false,
            content: syntheticAssistant(i),
            time: baseTime + i * 1000 + 500,
            seconds: 0.4,
          },
    );
  }
  return messages;
}

export function makeWorkspace({
  threadCount = 1,
  messagesPerThread = 2,
  taskCount = 0,
} = {}) {
  const project = {
    id: "proj-perf-1",
    name: "Synthetic Workspace",
    path: "",
    team: {},
  };
  const threads = [];
  for (let i = 0; i < threadCount; i++) {
    threads.push({
      id: `thread-${i + 1}`,
      project: project.id,
      title: `Synthetic conversation ${i + 1}`,
      messages: makeMessages(messagesPerThread, 1760000000000 + i * 1000000),
      provider: "local",
    });
  }
  const tasks = [];
  for (let i = 0; i < taskCount; i++) {
    const status = STATUSES[i % STATUSES.length];
    const id = `SYN-${String(i + 1).padStart(4, "0")}`;
    tasks.push({
      id,
      title: `Synthetic task ${i + 1}`,
      brief: `Brief for ${id}. ${SENTENCES[i % SENTENCES.length]}`,
      status,
      assignee: "local",
      thread: threads[0].id,
      origin: threads[0].id,
    });
  }
  return {
    projects: [project],
    threads,
    tasks,
    current: threads[0].id,
    paused: false,
  };
}

export async function seedDatabase(
  configPath,
  dataDir,
  workspace,
  machine = {},
  engineDir = join(ROOT, "engine"),
  { signal, deadline = Date.now() + 49_000 } = {},
) {
  let acquired = false;
  try {
    return await seed();
  } catch (cause) {
    if (typeof cause?.seedExitUnverified === "boolean") throw cause;
    const error = Error(cause?.message ?? String(cause), { cause });
    error.seedExitUnverified = acquired;
    throw error;
  }

  async function seed() {
    signal?.throwIfAborted();
    const replyBy = deadline - 19_000;
    const remaining = () => {
      const ms = replyBy - Date.now();
      if (ms <= 0) throw Error("Insufficient time for seed shutdown");
      return ms;
    };
    const config = JSON.stringify({ data: dataDir, ...machine });
    remaining();
    let configTimer;
    try {
      const timeout = new Promise((_, reject) => {
        configTimer = setTimeout(() => {
          const error = Error("Seed config write unverified, preserve data");
          error.seedExitUnverified = true;
          reject(error);
        }, remaining());
      });
      await Promise.race([timeout, writeFile(configPath, config, { signal })]);
    } finally {
      clearTimeout(configTimer);
    }
    remaining();
    signal?.throwIfAborted();
    const engine = spawnTrackedProcess(
      PYTHON,
      ["-I", "-u", "-X", "utf8", join(engineDir, "worker.py")],
      { label: "Seed", env: { ...process.env, SYNAPSE_CONFIG: configPath } },
    );
    acquired = true;
    const errors = new Set();
    const listeners = [];
    const listen = (target, event, handler) => {
      target.on(event, handler);
      listeners.push(() => target.off(event, handler));
    };
    let abnormalLauncher = false;
    let spawned = false;
    listen(engine, "spawn", () => {
      spawned = true;
    });
    let stderr = "";
    let exit, finishReply, finishExit, finishClose;
    const job = engine.job;
    let verified = false;
    let failedStart = false;
    let wrote = false;
    let done = false;
    const reply = new Promise((resolve) => (finishReply = resolve));
    const stopped = new Promise((resolve) => (finishExit = resolve));
    const closed = new Promise((resolve) => (finishClose = resolve));
    const fail = (err) => {
      errors.add(err instanceof Error ? err : Error(String(err)));
      finishReply();
    };
    const abort = () => fail(signal.reason);
    const wait = async (event, ms) => {
      let timer;
      try {
        await Promise.race([
          event,
          new Promise((resolve) => (timer = setTimeout(resolve, ms))),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    listen(engine, "exit", (code, reason) => {
      exit = { code, reason, early: !done };
      finishExit();
      finishReply();
    });
    listen(engine.launcher ?? engine, "close", finishClose);
    listen(engine, "error", (err) => {
      failedStart ||= job
        ? engine.spawnState === "not_spawned"
        : !spawned && err.syscall === `spawn ${PYTHON}`;
      fail(
        failedStart
          ? Error(`Seed engine failed to start: ${err.message}`, { cause: err })
          : err,
      );
      if (failedStart) finishExit();
    });
    listen(engine, "launcherExit", fail);
    for (const stream of [engine.stdin, engine.stdout, engine.stderr])
      listen(stream, "error", fail);
    listen(engine.stderr, "data", (d) => {
      stderr = (stderr + d.toString("utf8")).slice(-4096);
    });
    const rl = createInterface({ input: engine.stdout });
    listen(rl, "error", fail);
    const onLine = (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return fail(Error("Invalid seed reply JSON"));
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg))
        return fail(Error("Invalid seed reply"));
      if (msg.id !== "seed-1") return;
      if (msg.kind === "error")
        fail(
          Error(msg.data?.message || JSON.stringify(msg.data) || "Seed failed"),
        );
      if (msg.kind === "done") {
        done = true;
        if (wrote) finishReply();
      }
    };
    rl.on("line", onLine);
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(
      () => fail(Error("Seed reply timed out")),
      Math.min(30_000, Math.max(0, replyBy - Date.now())),
    );
    try {
      const ready = await Promise.race([engine.ready, reply]);
      if (!ready?.spawned) {
        if (ready?.error && !failedStart) fail(ready.error);
        if (!errors.size) fail(Error("Seed did not start"));
      } else {
        signal?.throwIfAborted();
        remaining();
        const order = {
          current: workspace.current,
          paused: workspace.paused,
          threads: workspace.threads.map((t) => t.id),
          projects: workspace.projects.map((p) => p.id),
          tasks: workspace.tasks.map((t) => t.id),
        };
        const changed = {
          threads: workspace.threads,
          projects: workspace.projects,
          tasks: workspace.tasks,
        };
        engine.stdin.write(
          JSON.stringify({ id: "seed-1", op: "save", order, changed }) + "\n",
          (err) => {
            if (err) return fail(err);
            wrote = true;
            if (done) finishReply();
          },
        );
        await reply;
      }
    } catch (err) {
      fail(err);
    } finally {
      clearTimeout(timer);
      rl.off("line", onLine);
      rl.close();
      engine.stdout.resume();
      if (!exit && !failedStart) {
        try {
          engine.stdin.end();
          await wait(stopped, 3000);
        } catch (err) {
          fail(err);
        }
        if (!exit && !failedStart) {
          fail(Error("Seed shutdown timed out waiting for exit"));
          try {
            if (job ? !(await job.terminate()) : !engine.kill())
              fail(Error("Seed termination refused"));
          } catch (err) {
            fail(err);
          }
          await wait(stopped, 1000);
        }
      }
      verified = failedStart || !!exit;
      if (job) {
        verified = false;
        try {
          if (!failedStart) {
            if (!exit && job.tracked) await job.confirmRootExit(1000);
            let reliable = true;
            const empty = async () => {
              const status = await job.active();
              if (
                !job.tracked ||
                status?.ok !== true ||
                !job.token ||
                status.token !== job.token ||
                !Number.isSafeInteger(status.active) ||
                status.active < 0 ||
                status.active > 0xffffffff
              ) {
                reliable = false;
                fail(
                  Error(
                    `Seed job query failed: ${status?.err ?? "invalid status"}`,
                  ),
                );
                return false;
              }
              if (status.active > 0)
                fail(
                  Error(`Seed job still has ${status.active} active processes`),
                );
              return status.active === 0;
            };
            let clear = await empty();
            if (!clear && job.tracked) {
              if (job.tracked && !(await job.terminate()))
                fail(Error("Seed job termination refused"));
              clear = await empty();
            }
            verified = !!exit && reliable && clear;
          } else {
            verified = true;
          }
        } catch (err) {
          fail(err);
        }
        try {
          await job.close();
        } catch (err) {
          verified = false;
          fail(err);
        }
      }
      await wait(closed, 150);
      if (job) {
        const { launcherExitCode: code, launcherSignalCode: reason } = engine;
        if (!Number.isInteger(code) && !reason) {
          verified = false;
        } else if (code !== 0 || reason) {
          abnormalLauncher = true;
          if (!engine.launcherExitedEarly)
            fail(Error(`Seed launcher exited abnormally (${reason ?? code})`));
        }
      }
      if (
        exit &&
        (exit.code !== 0 ||
          exit.reason ||
          (!errors.size && (exit.early || !wrote)))
      )
        fail(Error(`Seed engine exited ${exit.reason ?? exit.code}`));
      if (!verified) fail(Error("Seed exit unverified, preserve data"));
      for (const detach of listeners) detach();
      signal?.removeEventListener("abort", abort);
      for (const stream of [engine.stdin, engine.stdout, engine.stderr])
        stream.destroy();
    }
    if (errors.size) {
      const failures = [...errors];
      const error = new AggregateError(
        failures,
        failures.map((err) => err.message).join("; ") +
          (stderr ? `; Seed stderr: ${stderr}` : ""),
        { cause: failures[0] },
      );
      error.stderr = stderr;
      error.seedExitUnverified = !verified;
      error.seedLauncherFailed = abnormalLauncher;
      throw error;
    }
  }
}

export function seedSession(t, folder, deadline) {
  const controller = new AbortController();
  const signal = controller.signal;
  const cancel = () => controller.abort(t.signal.reason);
  if (t.signal.aborted) cancel();
  else t.signal.addEventListener("abort", cancel, { once: true });
  let app, pending, cleanup, failure, unsafe;
  let acquiring = false;
  const cutoff = deadline - 3500;
  async function bounded(operation, end, removing = false) {
    let timer;
    try {
      return await Promise.race([
        operation,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => {
              unsafe = removing
                ? Error(`Removal still pending, state uncertain for ${folder}`)
                : Error(`Ownership unverified, preserve ${folder}`);
              controller.abort(unsafe);
              reject(unsafe);
            },
            Math.max(0, end - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  function run(action, seed = false) {
    signal.throwIfAborted();
    if (failure) throw failure;
    if (
      pending ||
      cleanup ||
      (action !== close &&
        (app || Date.now() >= cutoff - (seed ? 19_000 : 1500)))
    )
      throw Error("Session busy, closed or insufficient cleanup time");
    acquiring = action !== close;
    pending = Promise.resolve().then(async () => {
      try {
        signal.throwIfAborted();
        return await action();
      } catch (err) {
        failure = err;
        if (!seed || err.seedExitUnverified !== false || err.seedLauncherFailed)
          unsafe = err;
        throw err;
      } finally {
        acquiring = false;
        pending = undefined;
      }
    });
    return bounded(pending, cutoff).then((value) => {
      signal.throwIfAborted();
      return value;
    });
  }
  async function close() {
    if (!app) return;
    const current = app;
    app = undefined;
    await current.close();
  }
  function dispose() {
    if (cleanup) return cleanup;
    if (acquiring) controller.abort();
    t.signal.removeEventListener("abort", cancel);
    cleanup = bounded(
      Promise.resolve().then(async () => {
        await pending?.catch(() => {});
        try {
          await close();
        } catch (err) {
          unsafe = err;
        }
      }),
      cutoff,
    ).then(async () => {
      if (unsafe || existsSync(join(folder, "browser")))
        throw Error(
          `Ownership unverified, preserve ${folder}: ${unsafe?.message ?? "nested profile"}`,
          { cause: unsafe },
        );
      const removalEnd = deadline - 250;
      const left = removalEnd - Date.now();
      if (left <= 0)
        throw Error(`Removal deadline expired, preserve ${folder}`);
      await bounded(
        removeTree(folder, {
          deadline: removalEnd,
          budgetMs: Math.min(3500, left),
        }),
        removalEnd,
        true,
      );
    });
    return cleanup;
  }
  let reported = false;
  let bodyError;
  t.after(() => {
    if (reported) return;
    reported = true;
    const result = dispose();
    result.catch((error) => {
      const brief = (err) =>
        String(err?.message ?? err)
          .split(/; Seed stderr:|[\r\n]/, 1)[0]
          .slice(0, 160);
      try {
        const cause =
          bodyError && bodyError !== error.cause && bodyError !== error
            ? "; body: " + brief(bodyError)
            : "";
        console.error(
          "Cleanup failed for %s: %s%s",
          folder,
          brief(error),
          cause,
        );
      } catch {}
    });
    return result;
  });
  async function use(body) {
    try {
      await body();
    } catch (cause) {
      bodyError = cause;
      try {
        await dispose();
      } catch (cleanupError) {
        const detail =
          cleanupError.cause === cause
            ? `preserve ${folder}`
            : cleanupError.message;
        throw new AggregateError(
          [cause, cleanupError],
          `${cause.message}; cleanup failed: ${detail}`,
          { cause },
        );
      } finally {
        if (!t.signal.aborted) reported = true;
      }
      throw cause;
    }
    try {
      await dispose();
    } finally {
      if (!t.signal.aborted) reported = true;
    }
  }
  return {
    dispose,
    use,
    prepare: (fn) => run(() => fn(signal)),
    seed: (workspace, machine) =>
      run(
        () =>
          seedDatabase(
            join(folder, "synapse.json"),
            join(folder, "data"),
            workspace,
            machine,
            undefined,
            { signal, deadline: cutoff },
          ),
        true,
      ),
    close: () => run(close),
    open: (options = {}) =>
      run(async () => {
        if (existsSync(join(folder, "browser")))
          throw Error("Unexpected nested browser profile");
        const maxDurationMs = Math.min(115_000, cutoff - Date.now());
        if (maxDurationMs <= 0) throw Error("Insufficient time for browser");
        app = await open(null, { ...options, folder, signal, maxDurationMs });
        if (signal.aborted) {
          await close();
        }
        return app;
      }),
  };
}

export async function compileStreamCli(
  folder,
  chunks = 500,
  compile = promisify(execFile),
  signal,
) {
  const program = join(folder, "claude.exe");
  await compile(
    `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    ["/nologo", `/out:${program}`, join(import.meta.dirname, "stream.cs")],
  );
  signal?.throwIfAborted();
  await writeFile(join(folder, "chunks.txt"), `${chunks}\n`, "utf8");
  return program;
}

export async function dbFolderBytes(dataDir) {
  const names = await readdir(dataDir).catch(() => []);
  let total = 0;
  for (const name of names) {
    if (name.startsWith("synapse.sqlite")) {
      const info = await stat(join(dataDir, name)).catch(() => null);
      if (info?.isFile()) total += info.size;
    }
  }
  return total;
}

export function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return { n: 0, median: 0, p95: 0, max: 0 };
  const at = (q) => {
    const idx = Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1));
    return sorted[idx];
  };
  const mid = Math.floor(n / 2);
  const median = n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    n,
    median,
    p95: at(0.95),
    max: sorted[n - 1],
  };
}
