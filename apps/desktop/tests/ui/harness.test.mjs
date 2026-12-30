import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  assertProfileSignedOut,
  createAppFolder,
  open,
  removeTree,
  resolveLauncherPython,
  spawnTrackedProcess,
} from "./harness.mjs";

const SYNTHETIC_ACCOUNT_PREFS = JSON.stringify({
  account_info: [{ id: "synthetic" }],
});

function fixtureIdentity(dir, prefix) {
  const name = basename(dir);
  assert.equal(dirname(dir), resolve(tmpdir()));
  assert.ok(name.startsWith(prefix) && name.length === prefix.length + 6);
  let info;
  try {
    info = lstatSync(dir, { bigint: true });
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  assert.ok(info.isDirectory() && info.ino, "Invalid fixture directory");
  return [dir, info.dev, info.ino, info.birthtimeNs].join("|");
}

function markerIdentity(root, parts) {
  let path = root;
  return parts.map((part, i) => {
    path = join(path, part);
    const info = lstatSync(path, { bigint: true });
    assert.ok(i === parts.length - 1 ? info.isFile() : info.isDirectory());
    assert.ok(info.ino);
    return [info.dev, info.ino, info.birthtimeNs].join("|");
  });
}

async function verifyAndCleanSyntheticProfile(
  app,
  expectedPrefix,
  markerRelParts,
  expectedMarkerText,
  identity,
  partial = false,
) {
  const browserDir = app.browserDir;
  assert.ok(browserDir, "missing browserDir");
  assert.equal(resolve(dirname(browserDir)), resolve(tmpdir()));
  assert.ok(basename(browserDir).startsWith(expectedPrefix));
  const verify = () => app.verifyStoppedProfile(browserDir, partial);
  const markerPath = join(browserDir, ...markerRelParts);
  verify();
  assert.deepEqual(markerIdentity(browserDir, markerRelParts), identity);
  if (partial) {
    let parent = browserDir;
    for (const part of markerRelParts) {
      assert.deepEqual(
        readdirSync(parent),
        [part],
        "Unexpected locked profile residue",
      );
      parent = join(parent, part);
    }
  }
  const content = await readFile(markerPath, "utf8");
  assert.equal(
    content,
    expectedMarkerText,
    "Synthetic marker mismatch, preserving profile",
  );
  verify();
  assert.deepEqual(markerIdentity(browserDir, markerRelParts), identity);
  await unlink(markerPath);
  verify();
  await rmdir(dirname(markerPath));
  verify();
  if (partial) {
    await rmdir(join(browserDir, "Default"));
    verify();
    await rmdir(browserDir);
  } else {
    await assertProfileSignedOut(browserDir, { requireEvidence: true });
    await removeTree(browserDir, { verify });
  }
  assert.equal(existsSync(browserDir), false);
  assert.throws(() => lstatSync(browserDir), { code: "ENOENT" });
}

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "../../../..");
const venvPython = join(root, ".venv/Scripts/python.exe");
const pythonBin =
  process.env.SYNAPSE_PYTHON ||
  (existsSync(venvPython) ? venvPython : "python");
const harnessUrl = pathToFileURL(join(import.meta.dirname, "harness.mjs")).href;
const cscPath = `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`;

async function compileCs(dir, name, source) {
  const cs = join(dir, `${name}.cs`);
  const exe = join(dir, `${name}.exe`);
  await writeFile(cs, source, "utf8");
  await execFileAsync(cscPath, ["/nologo", `/out:${exe}`, cs]);
  return exe;
}

function prepareSyntheticProfile(args, prefix) {
  const dir = args.find((arg) => arg.startsWith("--user-data-dir=")).slice(16);
  assert.equal(dirname(dir), resolve(tmpdir()));
  assert.ok(basename(dir).startsWith(prefix + "browser-"));
  assert.ok(lstatSync(dir).isDirectory());
  assert.deepEqual(readdirSync(dir), ["First Run"]);
  mkdirSync(join(dir, "Default"));
  writeFileSync(join(dir, "Local State"), "{}", { flag: "wx" });
  writeFileSync(join(dir, "Default", "Preferences"), "{}", { flag: "wx" });
  return dir;
}

function syntheticBrowserLauncher(browser, prefix) {
  return (exe, args, options) => {
    if (options.label === "Browser" && exe === browser)
      prepareSyntheticProfile(args, prefix);
    return spawnTrackedProcess(exe, args, options);
  };
}

async function buildHangingBrowser(dir) {
  return compileCs(
    dir,
    "hang-browser",
    "using System.Threading;\nstatic class HangBrowser { static void Main() { Thread.Sleep(60000); } }\n",
  );
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function listTempDirsWithPrefix(prefix) {
  const entries = await readdir(tmpdir(), { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
    .map((e) => e.name);
}

function listeningServers() {
  return process
    ._getActiveHandles()
    .filter((h) => h?.constructor?.name === "Server" && h.listening).length;
}

async function settleAll(promises) {
  const results = await Promise.allSettled(promises);
  const errors = results
    .filter((r) => r.status === "rejected")
    .map((r) => r.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(errors, errors.map(String).join("; "));
}

async function runNodeChild(args, { timeoutMs = 30_000, env = {} } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const t0 = performance.now();
    const childEnv = { ...process.env, ...env };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, args, {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    timer.unref?.();
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        ms: Math.round(performance.now() - t0),
      });
    });
  });
}

function createLocker() {
  const script = `
import ctypes, sys
from ctypes import wintypes
k32 = ctypes.WinDLL("kernel32", use_last_error=True)
k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
k32.CreateFileW.restype = wintypes.HANDLE
k32.CloseHandle.argtypes = [wintypes.HANDLE]
k32.CloseHandle.restype = wintypes.BOOL
INVALID = ctypes.c_void_p(-1).value
handles = {}
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    op, path = line.split(" ", 1)
    if op == "LOCK":
        h = k32.CreateFileW(path, 0xC0000000, 0, None, 3, 0x80, None)
        if not h or h == INVALID:
            raise OSError(ctypes.get_last_error(), "CreateFileW failed", path)
        handles[path] = h
        sys.stdout.write("LOCKED\\n")
        sys.stdout.flush()
    elif op == "UNLOCK":
        h = handles.pop(path, None)
        if h:
            k32.CloseHandle(h)
        sys.stdout.write("UNLOCKED\\n")
        sys.stdout.flush()
for h in list(handles.values()):
    k32.CloseHandle(h)
`;
  const proc = spawn(pythonBin, ["-I", "-S", "-u", "-c", script], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  let buf = "";
  const waiters = [];
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      waiters.shift()?.(line);
    }
  });
  const send = (cmd) =>
    new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(
        () => rejectPromise(Error(`Locker timeout on ${cmd}`)),
        5000,
      );
      timer.unref?.();
      waiters.push((line) => {
        clearTimeout(timer);
        resolvePromise(line);
      });
      proc.stdin.write(`${cmd}\n`);
    });
  return {
    lock: (path) => send(`LOCK ${path}`),
    unlock: (path) => send(`UNLOCK ${path}`),
    async close() {
      try {
        proc.stdin.end();
      } catch {}
      await Promise.race([
        new Promise((r) =>
          proc.exitCode !== null || proc.signalCode !== null
            ? r()
            : proc.once("exit", r),
        ),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill();
        } catch {}
      }
    },
  };
}

test(
  "a start that fails at each stage leaves no process or folder behind, with t and with null",
  { timeout: 180_000 },
  async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "synapse-harness-stage-"));
    t.after(() => removeTree(scratch));

    const brokenEngineDir = join(scratch, "broken-engine");
    const blankSiteDir = join(scratch, "blank-site");
    await mkdir(brokenEngineDir, { recursive: true });
    await writeFile(
      join(brokenEngineDir, "worker.py"),
      "import sys\nsys.stderr.write('SYNAPSE_MISSING_DEP_LINE_1\\nSYNAPSE_MISSING_DEP_LINE_2\\n')\nsys.exit(3)\n",
      "utf8",
    );
    await mkdir(blankSiteDir, { recursive: true });
    await writeFile(
      join(blankSiteDir, "problem.js"),
      'setTimeout(() => { throw Error("SYNAPSE_MISSING_SHELL_PROBLEM"); }, 50);\n',
      "utf8",
    );
    await writeFile(
      join(blankSiteDir, "index.html"),
      '<!doctype html><html><body><p>No shell here</p><script src="/problem.js"></script></body></html>',
      "utf8",
    );

    const started = performance.now();
    const stages = [
      {
        name: "no browser",
        options: { browserPath: join(scratch, "missing-browser.exe") },
        match: /Browser failed to start/i,
        minWorkers: 2,
      },
      {
        name: "engine exits on start",
        options: { engineDir: brokenEngineDir },
        match: /Engine exited unexpectedly[\s\S]*SYNAPSE_MISSING_DEP_LINE_2/,
        minWorkers: 2,
      },
      {
        name: "page never shows .shell",
        options: { siteDir: blankSiteDir, readyTimeoutMs: 2500 },
        match:
          /Still waiting for[\s\S]*No shell here[\s\S]*SYNAPSE_MISSING_SHELL_PROBLEM/,
        minWorkers: 2,
      },
    ];

    let step = 0;
    const runStage = async (stage, useT) => {
      const id = ++step;
      const tag = `synapse-hfail-${Date.now()}-${id}-`;
      const customFolder = useT
        ? undefined
        : await createAppFolder(`${tag}app-`);
      const start = customFolder ? customFolder.open : open;
      let closeTimings = null;
      let stageError;
      const stageStart = performance.now();
      try {
        await assert.rejects(
          () =>
            start(useT ? t : null, {
              ...stage.options,
              folderPrefix: tag,
              onTimings: (info) => {
                closeTimings = info;
              },
            }),
          (err) => {
            assert.match(err.message, stage.match);
            assert.doesNotMatch(
              err.message,
              /cleanup failed|Process stop failed/i,
            );
            return true;
          },
          `${stage.name} (${useT ? "t" : "null"})`,
        );
        const stageMs = Math.round(performance.now() - stageStart);
        if (stage.name !== "page never shows .shell") {
          assert.ok(
            stageMs <
              (stage.name === "engine exits on start" ? 30_000 : 20_000),
            `${stage.name} (${useT ? "t" : "null"}) took ${stageMs}ms (${JSON.stringify(closeTimings)})`,
          );
        } else {
          assert.ok(
            stageMs >= 2000 && stageMs < 20_000,
            `${stage.name} (${useT ? "t" : "null"}) took ${stageMs}ms (${JSON.stringify(closeTimings)})`,
          );
        }
      } catch (err) {
        stageError = err;
        throw err;
      } finally {
        t.diagnostic(
          `${stage.name} (${useT ? "t" : "null"}): ${Math.round(performance.now() - stageStart)}ms ${JSON.stringify(closeTimings)}`,
        );
        if (customFolder) {
          try {
            await customFolder.dispose();
          } catch (err) {
            if (stageError)
              throw new AggregateError(
                [stageError, err],
                `${stageError}; ${err}`,
              );
            throw err;
          }
          assert.equal(existsSync(customFolder.path), false);
        }
      }
      const leftover = await listTempDirsWithPrefix(tag);
      assert.deepEqual(
        leftover,
        [],
        `leftover folder for ${stage.name} (${useT ? "t" : "null"}): ${leftover.join(", ")}`,
      );
    };

    const childChannel = channel("child_process");
    for (const stage of stages) {
      const spawned = [];
      const track = ({ process: proc }) => spawned.push(proc);
      childChannel.subscribe(track);
      let firstError = null;
      try {
        const results = await Promise.allSettled([
          runStage(stage, true),
          runStage(stage, false),
        ]);
        const rejected = results.find((r) => r.status === "rejected");
        if (rejected) firstError = rejected.reason;
      } finally {
        childChannel.unsubscribe(track);
      }
      if (firstError) throw firstError;
      const workers = spawned.filter((p) =>
        (p.spawnargs || []).some((arg) => String(arg).endsWith("worker.py")),
      );
      assert.ok(
        workers.length >= stage.minWorkers,
        `${stage.name}: expected >= ${stage.minWorkers} engine workers tracked, got ${workers.length}`,
      );
      for (const proc of spawned) {
        const exited = proc.exitCode !== null || proc.signalCode !== null;
        assert.ok(
          exited,
          `${stage.name}: child ${proc.spawnfile} (pid ${proc.pid}) did not exit`,
        );
        if (proc.pid) {
          assert.equal(
            isPidAlive(proc.pid),
            false,
            `${stage.name}: child ${proc.spawnfile} (pid ${proc.pid}) is still alive`,
          );
        }
      }
    }

    const totalSec = (performance.now() - started) / 1000;
    assert.ok(
      totalSec < 30,
      `All 6 failure stages took ${totalSec.toFixed(1)}s (limit 30s)`,
    );
  },
);

test(
  "a dropped connection, dead browser, dead engine, startup abort or exceeded time limit cleans up completely",
  { timeout: 180_000 },
  async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "synapse-harness-abort-"));
    t.after(() => removeTree(scratch));
    const blankSiteDir = join(scratch, "blank-site");
    await mkdir(blankSiteDir, { recursive: true });
    await writeFile(
      join(blankSiteDir, "index.html"),
      "<!doctype html><html><body><p>No shell</p></body></html>",
      "utf8",
    );
    const brokenEngineDir = join(scratch, "broken-engine");
    await mkdir(brokenEngineDir, { recursive: true });
    await writeFile(
      join(brokenEngineDir, "worker.py"),
      "import sys\nsys.stderr.write('SYNAPSE_UNREADY_BROWSER_ORIG\\n')\nsys.exit(3)\n",
      "utf8",
    );
    const hangBrowserExe = await buildHangingBrowser(scratch);

    const runStartupAborts = async () => {
      const missingPy = join(scratch, "missing-python.exe");
      const missingBrowser = join(scratch, "missing-browser.exe");
      const modes = [
        {
          name: "already aborted",
          run: (useT, tag, ac) => {
            ac.abort();
            return open(useT ? t : null, {
              signal: ac.signal,
              folderPrefix: tag,
              pythonPath: missingPy,
              browserPath: missingBrowser,
            });
          },
        },
        {
          name: "sync abort during mkdtemp",
          run: (useT, tag, ac) => {
            const p = open(useT ? t : null, {
              signal: ac.signal,
              folderPrefix: tag,
              pythonPath: missingPy,
              browserPath: missingBrowser,
            });
            ac.abort();
            return p;
          },
        },
        {
          name: "timer 0ms abort during server/config startup",
          run: (useT, tag, ac) => {
            const timer = setTimeout(() => ac.abort(), 0);
            timer.unref?.();
            return open(useT ? t : null, {
              signal: ac.signal,
              folderPrefix: tag,
              pythonPath: missingPy,
              browserPath: missingBrowser,
            }).finally(() => clearTimeout(timer));
          },
        },
        {
          name: "abort during pre-CDP startup",
          run: (useT, tag, ac) => {
            const timer = setTimeout(() => ac.abort(), 40);
            timer.unref?.();
            return open(useT ? t : null, {
              signal: ac.signal,
              folderPrefix: tag,
              siteDir: blankSiteDir,
            }).finally(() => clearTimeout(timer));
          },
        },
        {
          name: "abort during page load",
          maxMs: 4500,
          run: (useT, tag, ac) => {
            const timer = setTimeout(() => ac.abort(), 1200);
            timer.unref?.();
            return open(useT ? t : null, {
              signal: ac.signal,
              folderPrefix: tag,
              siteDir: blankSiteDir,
              readyTimeoutMs: 10_000,
            }).finally(() => clearTimeout(timer));
          },
        },
        {
          name: "browser never becomes ready on early engine exit",
          match:
            /Engine exited unexpectedly[\s\S]*SYNAPSE_UNREADY_BROWSER_ORIG/,
          maxMs: 5000,
          run: (useT, tag) =>
            open(useT ? t : null, {
              folderPrefix: tag,
              engineDir: brokenEngineDir,
              browserPath: hangBrowserExe,
              processLauncher: syntheticBrowserLauncher(hangBrowserExe, tag),
            }),
        },
      ];

      const serversBefore = listeningServers();
      const childChannel = channel("child_process");
      const spawned = [];
      const track = ({ process: proc }) => spawned.push(proc);
      childChannel.subscribe(track);
      const tags = [];
      try {
        for (const mode of modes) {
          await settleAll(
            [true, false].map(async (useT, idx) => {
              const tag = `synapse-habort-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}-`;
              tags.push(tag);
              const ac = new AbortController();
              const t0 = performance.now();
              await assert.rejects(
                () => mode.run(useT, tag, ac),
                (err) => {
                  assert.match(
                    err.message,
                    mode.match ||
                      /timed out or was cancelled|failed to start|exited unexpectedly/i,
                  );
                  assert.doesNotMatch(
                    err.message,
                    /cleanup failed|Process stop failed/i,
                  );
                  return true;
                },
                `${mode.name} (${useT ? "t" : "null"})`,
              );
              const elapsed = performance.now() - t0;
              if (mode.maxMs) {
                assert.ok(
                  elapsed < mode.maxMs,
                  `${mode.name} (${useT ? "t" : "null"}) took ${Math.round(elapsed)}ms (limit ${mode.maxMs}ms)`,
                );
              }
            }),
          );
        }
      } finally {
        childChannel.unsubscribe(track);
      }

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(
        listeningServers(),
        serversBefore,
        "aborted startup left a listening server behind",
      );
      for (const proc of spawned) {
        assert.ok(
          proc.exitCode !== null || proc.signalCode !== null,
          `aborted startup child ${proc.spawnfile} (pid ${proc.pid}) did not exit`,
        );
        if (proc.pid) {
          assert.equal(
            isPidAlive(proc.pid),
            false,
            `aborted startup child ${proc.spawnfile} (pid ${proc.pid}) is still alive`,
          );
        }
      }
      for (const tag of tags) {
        assert.deepEqual(
          await listTempDirsWithPrefix(tag),
          [],
          `aborted startup left folder for ${tag}`,
        );
      }
    };

    const runDropped = async () => {
      let app;
      try {
        app = await open(t);
        const waiting = app.until(() => false);
        const t0 = performance.now();
        app.cdp.close();
        await assert.rejects(waiting, (err) => {
          assert.match(err.message, /Browser debugging connection closed/);
          assert.doesNotMatch(err.message, /Browser exited unexpectedly/);
          return true;
        });
        assert.ok(performance.now() - t0 < 2000);
        await assert.rejects(
          () => app.send("Runtime.evaluate", { expression: "1" }),
          /Browser debugging connection closed/,
        );
      } finally {
        if (app) await app.close();
      }
    };

    const runDeadEngine = async () => {
      let app;
      try {
        app = await open(t);
        const waiting = app.until(() => false);
        const t0 = performance.now();
        app.engine.kill();
        await assert.rejects(waiting, /Engine exited unexpectedly/);
        assert.ok(performance.now() - t0 < 3000);
      } finally {
        if (app) await app.close();
      }
    };

    const deadHelperScript = join(scratch, "dead-helper-child.mjs");
    await writeFile(
      deadHelperScript,
      `import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { open } from ${JSON.stringify(harnessUrl)};

${fixtureIdentity}
const which = process.argv[2];
const tag = process.argv[3];
const label = which === "engine" ? "Engine" : "Browser";
let app;
let folder = null;
let browserDir = null;
let folderIdentity, browserIdentity;
let closeVerified = false;
let rejectMs = null;
let closeMs = null;
let msg = "";
let childKnownAsEnded = null;
let folderExists = null;
let browserDirExists = null;
let bodyError, waiting;
try {
  app = await open(null, { folderPrefix: tag });
  folder = app.folder;
  browserDir = app.browserDir;
  folderIdentity = fixtureIdentity(folder, tag);
  browserIdentity = fixtureIdentity(browserDir, tag + "browser-");
  assert.ok(folderIdentity && browserIdentity);
  const child = app[which];
  if (which === "edge") await app.waitForProfileFilesBeforeKill();
  waiting = app.until(() => false);
  waiting.catch(() => {});
  await new Promise((r) => setTimeout(r, 40));
  const t0 = performance.now();
  child.launcher.kill();
  await assert.rejects(
    waiting,
    (err) => {
      msg = err.message;
      assert.match(
        err.message,
        new RegExp(
          \`\${label} job launcher exited unexpectedly \\\\(code [^,]+, signal [^)]+\\\\)\`,
        ),
        \`\${which} helper: got "\${err.message}"\`,
      );
      assert.doesNotMatch(
        err.message,
        /Browser debugging connection|Still waiting for/i,
        \`\${which} helper: should name launcher exit\`,
      );
      return true;
    },
    \`dead \${which} helper\`,
  );
  rejectMs = Math.round(performance.now() - t0);
  childKnownAsEnded = child.exitCode !== null || child.signalCode !== null;
  assert.equal(
    childKnownAsEnded,
    false,
    \`\${which} helper loss must not synthesize child exit\`,
  );
  assert.ok(rejectMs < 3000, \`dead \${which} helper took \${rejectMs}ms\`);
  const tClose = performance.now();
  await assert.rejects(
    () => app.close(),
    which === "edge"
      ? (err) => {
          assert.match(
            err.message,
            /^Process stop failed: Browser job launcher exited unexpectedly[\\s\\S]*browser profile preserved/,
          );
          return true;
        }
      : /Engine job launcher exited unexpectedly/,
  );
  closeVerified = true;
  closeMs = Math.round(performance.now() - tClose);
  const remainingFolder = fixtureIdentity(folder, tag);
  const remainingBrowser = fixtureIdentity(browserDir, tag + "browser-");
  folderExists = remainingFolder !== null;
  browserDirExists = remainingBrowser !== null;
  if (folderExists) assert.equal(remainingFolder, folderIdentity);
  if (browserDirExists) assert.equal(remainingBrowser, browserIdentity);
  assert.equal(folderExists, which === "engine");
  assert.equal(browserDirExists, which === "edge");
} catch (err) {
  bodyError = err;
  throw err;
} finally {
  let cleanupError;
  if (app && !closeVerified) {
    await app.close().catch((err) => {
      cleanupError = err;
    });
    await waiting?.catch(() => {});
  }
  console.log(
    "DEAD_HELPER_RESULT=" +
      JSON.stringify({
        which,
        rejectMs,
        closeMs,
        msg,
        childKnownAsEnded,
        folder,
        browserDir,
        folderIdentity,
        browserIdentity,
        folderExists,
        browserDirExists,
      }),
  );
  if (cleanupError) throw new AggregateError([bodyError, cleanupError], "Dead helper failed with cleanup error");
}
`,
      "utf8",
    );

    const runDeadHelper = async (which) => {
      const tag = `synapse-hhelper-${which}-${Date.now()}-`;
      const outerProc = spawnTrackedProcess(
        process.execPath,
        [deadHelperScript, which, tag],
        {
          label: `DeadHelperOuter(${which})`,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      outerProc.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
      });
      outerProc.stderr.on("data", (d) => {
        stderr += d.toString("utf8");
      });
      let parsed = null;
      let outerJobEmpty = false;
      let outerActiveAfter = null;
      let runErr = null;
      const waitStreamEnd = (stream, ms = 500) =>
        new Promise((r) => {
          if (!stream || stream.readableEnded || stream.closed) {
            r();
            return;
          }
          const timer = setTimeout(r, ms);
          const done = () => {
            clearTimeout(timer);
            r();
          };
          stream.once("end", done);
          stream.once("close", done);
        });
      try {
        const ready = await outerProc.ready;
        assert.equal(
          ready.spawned,
          true,
          `dead ${which} outer child failed to spawn`,
        );
        await new Promise((resolveExit, rejectExit) => {
          const timer = setTimeout(
            () => rejectExit(Error(`dead ${which} outer child timed out`)),
            20_000,
          );
          const done = () => {
            clearTimeout(timer);
            resolveExit();
          };
          if (outerProc.exitCode !== null || outerProc.signalCode !== null) {
            done();
          } else {
            outerProc.once("exit", done);
          }
        });
        await Promise.all([
          waitStreamEnd(outerProc.stdout),
          waitStreamEnd(outerProc.stderr),
        ]);
        const match = stdout.match(/DEAD_HELPER_RESULT=(.+)/);
        if (match) parsed = JSON.parse(match[1]);
        assert.equal(
          outerProc.exitCode,
          0,
          `dead ${which} outer child exited ${outerProc.exitCode}:\n${stdout}\n${stderr}`,
        );
        assert.ok(parsed, `missing DEAD_HELPER_RESULT:\n${stdout}\n${stderr}`);
      } catch (err) {
        runErr = err;
      } finally {
        let cleanupErr = null;
        try {
          if (outerProc.exitCode === null && outerProc.signalCode === null) {
            await outerProc.job.terminate();
            await new Promise((r) => {
              const timer = setTimeout(r, 3000);
              outerProc.once("exit", () => {
                clearTimeout(timer);
                r();
              });
            });
          }
          await Promise.all([
            waitStreamEnd(outerProc.stdout, 200),
            waitStreamEnd(outerProc.stderr, 200),
          ]);
          if (!parsed) {
            const match = stdout.match(/DEAD_HELPER_RESULT=(.+)/);
            if (match) parsed = JSON.parse(match[1]);
          }
          const deadline = Date.now() + 4000;
          let info = await outerProc.job.active();
          while (info?.ok && info.active > 0 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
            info = await outerProc.job.active();
          }
          if (!info?.ok || info.active > 0) {
            await outerProc.job.terminate();
            const killDeadline = Date.now() + 2500;
            info = await outerProc.job.active();
            while (info?.ok && info.active > 0 && Date.now() < killDeadline) {
              await new Promise((r) => setTimeout(r, 25));
              info = await outerProc.job.active();
            }
          }
          outerActiveAfter = info?.ok ? info.active : null;
          outerJobEmpty = Boolean(
            info?.ok === true &&
            typeof info.token === "string" &&
            info.token.length > 0 &&
            info.token === outerProc.job.token &&
            info.active === 0,
          );
          await outerProc.job.close();
        } catch (err) {
          cleanupErr = err;
        }
        if (!runErr && !cleanupErr && outerJobEmpty) {
          try {
            assert.equal(parsed.which, which);
            const edge = which === "edge";
            assert.equal(parsed.folderExists, !edge);
            assert.equal(parsed.browserDirExists, edge);
            const dir = edge ? parsed.browserDir : parsed.folder;
            const prefix = edge ? tag + "browser-" : tag;
            const identity = edge
              ? parsed.browserIdentity
              : parsed.folderIdentity;
            assert.ok(identity);
            const verify = () => {
              assert.equal(
                fixtureIdentity(dir, prefix),
                identity,
                "Dead helper directory changed",
              );
              return true;
            };
            verify();
            if (edge)
              await assertProfileSignedOut(dir, { requireEvidence: true });
            await removeTree(dir, { verify });
            assert.equal(fixtureIdentity(dir, prefix), null);
          } catch (err) {
            cleanupErr = err;
          }
        }
        if (cleanupErr)
          runErr = runErr
            ? new AggregateError(
                [runErr, cleanupErr],
                "Dead helper and cleanup failed",
              )
            : cleanupErr;
      }
      if (runErr) throw runErr;
      assert.equal(
        outerJobEmpty,
        true,
        `dead ${which} helper outer job must confirm 0 active processes (got ${outerActiveAfter})`,
      );
      t.diagnostic(
        `dead helper (${which}): rejectMs=${parsed.rejectMs} closeMs=${parsed.closeMs} outerActiveAfter=${outerActiveAfter} msg=${parsed.msg.split("\n")[0]}`,
      );
      assert.deepEqual(await listTempDirsWithPrefix(tag), []);
    };

    const runDeadBrowserOp = async (
      name,
      startOp,
      { openOptions, setup, waitReady } = {},
    ) => {
      let app;
      let killResult = null;
      let exitMs = null;
      let rejectMs = null;
      let caughtMsg = "";
      let closeMs = null;
      let killDiag = null;
      let bodyError;
      let pending;
      try {
        app = await open(t, openOptions);
        await app.waitForProfileFilesBeforeKill();
        if (setup) await setup(app);
        let settled = false;
        pending = Promise.resolve().then(() => startOp(app));
        pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        if (waitReady) {
          await waitReady();
          assert.equal(
            settled,
            false,
            `${name} settled before browser was killed`,
          );
        } else {
          await new Promise((r) => setTimeout(r, 40));
        }
        const t0 = performance.now();
        app.edge.once("exit", () => {
          exitMs = Math.round(performance.now() - t0);
        });
        killResult = app.edge.kill();
        killDiag = app.edge.killDiagnostics;
        await assert.rejects(
          pending,
          (err) => {
            caughtMsg = err.message;
            assert.match(
              err.message,
              /Browser exited unexpectedly \(code [^,]+, signal [^)]+\)/,
              `${name}: got "${err.message}" (kill=${killResult}, exitMs=${exitMs})`,
            );
            assert.doesNotMatch(
              err.message,
              /Browser debugging connection/i,
              `${name}: should report browser exit, not generic connection error`,
            );
            return true;
          },
          `dead browser during ${name}`,
        );
        rejectMs = Math.round(performance.now() - t0);
        assert.ok(
          rejectMs < 3000,
          `dead browser during ${name} took ${rejectMs}ms (kill=${killResult} ackMs=${killDiag?.ackMs} termOk=${killDiag?.termOk} termMs=${killDiag?.termMs} helperSignalMs=${killDiag?.signalAfterKillMs} exitMs=${exitMs})`,
        );
      } catch (err) {
        bodyError = err;
        throw err;
      } finally {
        if (app) {
          const tClose = performance.now();
          try {
            await app.close();
          } catch (err) {
            if (bodyError)
              throw new AggregateError(
                [bodyError, err],
                name + " and cleanup failed",
              );
            throw err;
          } finally {
            closeMs = Math.round(performance.now() - tClose);
            await pending?.catch(() => {});
          }
        }
        t.diagnostic(
          `dead browser (${name}): kill=${killResult} ackMs=${killDiag?.ackMs} termOk=${killDiag?.termOk} termErr=${killDiag?.termErr} termMs=${killDiag?.termMs} helperSignalMs=${killDiag?.signalAfterKillMs} exitMs=${exitMs} rejectMs=${rejectMs} closeMs=${closeMs} code=${app?.edge?.exitCode ?? null} sig=${app?.edge?.signalCode ?? null} msg=${caughtMsg.split("\n")[0]}`,
        );
      }
    };

    const runTimeout = async () => {
      let app;
      let folder;
      let browserDir;
      try {
        app = await open(t, { maxDurationMs: 3800 });
        folder = app.folder;
        browserDir = app.browserDir;
        const t0 = performance.now();
        await assert.rejects(
          app.until(() => false),
          /Browser test timed out/,
        );
        assert.ok(performance.now() - t0 < 6000);
      } finally {
        if (app) await app.close();
      }
      assert.equal(existsSync(folder), false);
      assert.equal(existsSync(browserDir), false);
    };

    const runAbort = async () => {
      const ac = new AbortController();
      const abortTag = `synapse-habort-prof-${Date.now()}-`;
      let app;
      let folder;
      let browserDir;
      let expectedRejectChecked = false,
        abortError;
      let markerPlanted;
      try {
        app = await open(null, { signal: ac.signal, folderPrefix: abortTag });
        folder = app.folder;
        browserDir = app.browserDir;
        await mkdir(join(browserDir, "ProfileSynthetic"));
        await writeFile(
          join(browserDir, "ProfileSynthetic", "Preferences"),
          SYNTHETIC_ACCOUNT_PREFS,
          { flag: "wx" },
        );
        markerPlanted = markerIdentity(browserDir, [
          "ProfileSynthetic",
          "Preferences",
        ]);
        const waiting = app.until(() => false);
        ac.abort();
        await assert.rejects(
          waiting,
          /Browser test timed out or was cancelled/,
        );
        expectedRejectChecked = true;
        await assert.rejects(
          () => app.close(),
          /Test browser profile is not signed out.*account_info has 1.*browser profile preserved/,
        );
        assert.equal(existsSync(folder), false);
        assert.equal(existsSync(browserDir), true);
      } catch (err) {
        abortError = err;
        throw err;
      } finally {
        try {
          if (app && !expectedRejectChecked) await app.close();
          if (markerPlanted) {
            await verifyAndCleanSyntheticProfile(
              app,
              `${abortTag}browser-`,
              ["ProfileSynthetic", "Preferences"],
              SYNTHETIC_ACCOUNT_PREFS,
              markerPlanted,
            );
          }
        } catch (err) {
          if (abortError)
            throw new AggregateError(
              [abortError, err],
              `${abortError}; ${err}`,
            );
          throw err;
        }
      }
    };

    await runStartupAborts();
    await settleAll([runDropped(), runDeadEngine()]);
    await settleAll([runDeadHelper("engine"), runDeadHelper("edge")]);
    const deadBrowserOps = [
      ["until", (app) => app.until(() => false)],
      ["waitFor", (app) => app.waitFor(() => false, [], 10_000)],
      ["run", (app) => app.run(() => new Promise(() => {}))],
      ["click", (app) => app.click("Button That Never Exists")],
      [
        "message",
        async (app) => {
          await app.run(() => document.activeElement?.blur());
          await app.message("Never typed");
        },
      ],
      [
        "press",
        (app) => app.press("Tab"),
        (() => {
          let resolveEntered;
          const entered = new Promise((resolve) => {
            resolveEntered = resolve;
          });
          return {
            openOptions: {
              commands: {
                pressEntered: () => {
                  resolveEntered();
                  return true;
                },
              },
            },
            setup: (app) =>
              app.run(() => {
                window.addEventListener(
                  "keydown",
                  () => {
                    void window.__TAURI_INTERNALS__.invoke("pressEntered");
                    const end = Date.now() + 5000;
                    while (Date.now() < end) {}
                  },
                  { once: true, capture: true },
                );
              }),
            waitReady: () => {
              let timer;
              return Promise.race([
                entered,
                new Promise((_, reject) => {
                  timer = setTimeout(
                    () =>
                      reject(
                        Error("press keydown handler did not signal entry"),
                      ),
                    2000,
                  );
                }),
              ]).finally(() => clearTimeout(timer));
            },
          };
        })(),
      ],
    ];
    const deadBrowserErrors = [];
    for (let i = 0; i < deadBrowserOps.length; i += 2) {
      try {
        await settleAll(
          deadBrowserOps
            .slice(i, i + 2)
            .map((args) => runDeadBrowserOp(...args)),
        );
      } catch (err) {
        deadBrowserErrors.push(err);
      }
    }
    if (deadBrowserErrors.length === 1) throw deadBrowserErrors[0];
    if (deadBrowserErrors.length)
      throw new AggregateError(
        deadBrowserErrors,
        deadBrowserErrors.map(String).join("; "),
      );
    await settleAll([runTimeout(), runAbort()]);
  },
);

test(
  "reusing one data folder across restarts keeps app state and isolates each browser profile",
  { timeout: 180_000 },
  async (t) => {
    const owned = await createAppFolder("synapse-restart-state-");
    const folder = owned.path;
    t.after(() => owned.dispose());
    const profiles = new Set();

    for (let run = 1; run <= 4; run++) {
      let app;
      let savedMessageId = null;
      const done = new Set();
      try {
        app = await owned.open(null, {
          onRequest(msg) {
            if (
              msg.op === "save" &&
              JSON.stringify(msg.changed || {}).includes(
                "Restart isolation check",
              )
            ) {
              savedMessageId = msg.id;
            }
          },
          onEvent(e) {
            if (e.kind === "done") done.add(e.id);
          },
        });
        assert.notEqual(app.browserDir, join(folder, "browser"));
        assert.equal(existsSync(join(folder, "browser")), false);
        assert.equal(profiles.has(app.browserDir), false);
        profiles.add(app.browserDir);

        if (run === 1) {
          await app.message("Restart isolation check");
          for (let i = 0; i < 200; i++) {
            if (savedMessageId && done.has(savedMessageId)) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.ok(
            savedMessageId && done.has(savedMessageId),
            "Save did not finish on launch 1",
          );
        } else {
          await app.until(() =>
            document.body.innerText.includes("Restart isolation check"),
          );
        }
      } finally {
        const usedBrowser = app?.browserDir;
        if (app) await app.close();
        if (usedBrowser) assert.equal(existsSync(usedBrowser), false);
      }
    }

    assert.equal(profiles.size, 4);
    assert.equal(existsSync(join(folder, "data")), true);
  },
);

test(
  "requests survive reload without loss or cross-document settlement, and navigation faults never leave unhandled rejections",
  { timeout: 180_000 },
  async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "synapse-harness-reqnav-"));
    t.after(() => removeTree(scratch));

    const recEngineDir = join(scratch, "rec-engine");
    const reqSiteDir = join(scratch, "req-site");
    const receiptsPath = join(scratch, "receipts.jsonl");
    await mkdir(recEngineDir, { recursive: true });
    await mkdir(reqSiteDir, { recursive: true });
    await writeFile(
      join(recEngineDir, "worker.py"),
      `import json, os, sys
out_path = os.environ["RECEIPTS_PATH"]
with open(out_path, "a", encoding="utf-8") as log:
    for raw in sys.stdin.buffer:
        text = raw.decode("utf-8").strip()
        if not text:
            continue
        msg = json.loads(text)
        log.write(json.dumps({"id": msg.get("id"), "tag": msg.get("tag"), "bytes": len(raw)}) + "\\n")
        log.flush()
        sys.stdout.write(json.dumps({"kind": "ack", "id": msg.get("id")}) + "\\n")
        sys.stdout.flush()
`,
      "utf8",
    );
    await writeFile(
      join(reqSiteDir, "app.js"),
      `window.__sendReq = (msg) => window.__TAURI_INTERNALS__.invoke("request", { message: msg });
window.__callCmd = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args || {});
`,
      "utf8",
    );
    await writeFile(
      join(reqSiteDir, "index.html"),
      `<!doctype html><html><body><div class="shell">ready</div><script src="/app.js"></script></body></html>`,
      "utf8",
    );

    const requestBytes = new Map();
    const pendingCmds = [];
    const acks = new Set();
    let app;
    try {
      app = await open(null, {
        engineDir: recEngineDir,
        siteDir: reqSiteDir,
        env: { RECEIPTS_PATH: receiptsPath },
        commands: {
          deferred: (args) =>
            new Promise((resolvePromise) => {
              pendingCmds.push({ tag: args.tag, resolve: resolvePromise });
            }),
        },
        onRequest(msg, bytes) {
          requestBytes.set(msg.id, bytes);
        },
        onEvent(ev) {
          if (ev.kind === "ack") acks.add(ev.id);
        },
      });

      for (let i = 1; i <= 25; i++) {
        const id = `reload-${i}`;
        const tag = i === 1 ? "café 🚀" : `item-${i}`;
        await app.run(
          (payload) => {
            void window.__sendReq(payload);
          },
          { id, tag },
        );
        await app.load();
      }

      const bigId = "backpressure-1";
      const bigPayload = "x".repeat(96 * 1024);
      await app.run((payload) => window.__sendReq(payload), {
        id: bigId,
        tag: bigPayload,
      });

      for (let i = 0; i < 60 && !acks.has(bigId); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(acks.has(bigId), true, "large request was not acknowledged");

      await app.load();
      await app.run(() => {
        window.__oldPromise = window.__callCmd("deferred", { tag: "old-doc" });
      });
      for (let i = 0; i < 40 && pendingCmds.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(pendingCmds.length, 1);
      assert.equal(pendingCmds[0].tag, "old-doc");

      await app.load();
      await app.run(() => {
        window.__newSettled = null;
        window.__newPromise = window
          .__callCmd("deferred", {
            tag: "new-doc",
          })
          .then((v) => {
            window.__newSettled = v;
            return v;
          });
      });
      for (let i = 0; i < 40 && pendingCmds.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(pendingCmds.length, 2);
      assert.equal(pendingCmds[1].tag, "new-doc");

      pendingCmds[0].resolve("OLD_DOC_VALUE");
      await new Promise((r) => setTimeout(r, 80));
      const premature = await app.run(() => window.__newSettled);
      assert.equal(
        premature,
        null,
        "stale reply from previous document settled reused call id in new document",
      );

      pendingCmds[1].resolve("NEW_DOC_VALUE");
      const settledVal = await app.run(() => window.__newPromise);
      assert.equal(settledVal, "NEW_DOC_VALUE");

      const waitBroken = app.until(() => false);
      app.engine.stdin.destroy(Error("synthetic stdin failure"));
      await assert.rejects(
        waitBroken,
        /Engine stdin error: synthetic stdin failure|Engine exited unexpectedly/,
      );
    } finally {
      if (app) await app.close();
    }

    const lines = (await readFile(receiptsPath, "utf8"))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const reloadLines = lines.filter((r) => String(r.id).startsWith("reload-"));
    assert.equal(
      reloadLines.length,
      25,
      `expected 25/25 requests delivered across reloads, got ${reloadLines.length}`,
    );
    for (let i = 1; i <= 25; i++) {
      const rec = reloadLines[i - 1];
      assert.equal(rec.id, `reload-${i}`);
      assert.equal(rec.bytes, requestBytes.get(rec.id));
    }
    const bigLines = lines.filter((r) => r.id === "backpressure-1");
    assert.equal(
      bigLines.length,
      1,
      `large backpressure request must be delivered once without replay, got ${bigLines.length}`,
    );
    assert.equal(bigLines[0].bytes, requestBytes.get("backpressure-1"));

    const delayedShellDir = join(scratch, "delayed-shell-site");
    await mkdir(delayedShellDir, { recursive: true });
    await writeFile(
      join(delayedShellDir, "delayed.js"),
      `setTimeout(() => {
  const el = document.createElement("div");
  el.className = "shell";
  el.textContent = "delayed-ready";
  document.body.appendChild(el);
  requestAnimationFrame(() => { window.__frameReady = true; });
}, 60);
`,
      "utf8",
    );
    await writeFile(
      join(delayedShellDir, "index.html"),
      `<!doctype html><html><body><script src="/delayed.js"></script></body></html>`,
      "utf8",
    );
    const redirectSiteDir = join(scratch, "redirect-site");
    await mkdir(redirectSiteDir, { recursive: true });
    await writeFile(
      join(redirectSiteDir, "redirect.js"),
      `setTimeout(() => location.replace("/final.html"), 40);\n`,
      "utf8",
    );
    await writeFile(
      join(redirectSiteDir, "index.html"),
      `<!doctype html><html><body><p>redirecting</p><script src="/redirect.js"></script></body></html>`,
      "utf8",
    );
    await writeFile(
      join(redirectSiteDir, "final.js"),
      `setTimeout(() => {
  const el = document.createElement("div");
  el.className = "shell";
  el.textContent = "landed-after-redirect";
  document.body.appendChild(el);
}, 20);
`,
      "utf8",
    );
    await writeFile(
      join(redirectSiteDir, "final.html"),
      `<!doctype html><html><body><script src="/final.js"></script></body></html>`,
      "utf8",
    );

    async function checkDelayedShell() {
      let delayedApp, bodyError;
      try {
        delayedApp = await open(null, {
          siteDir: delayedShellDir,
          sample: true,
          readyTimeoutMs: 5000,
        });
        assert.equal(await delayedApp.run(() => window.__frameReady), true);
        assert.match(await delayedApp.text(), /delayed-ready/);
        await delayedApp.load();
        assert.equal(await delayedApp.run(() => window.__frameReady), true);
      } catch (err) {
        bodyError = err;
        throw err;
      } finally {
        if (delayedApp)
          await delayedApp.close().catch((err) => {
            if (bodyError)
              throw new AggregateError(
                [bodyError, err],
                "Navigation and cleanup failed",
              );
            throw err;
          });
      }
    }

    async function checkRedirect() {
      let redirectApp, bodyError;
      try {
        redirectApp = await open(null, {
          siteDir: redirectSiteDir,
          sample: true,
          readyTimeoutMs: 5000,
        });
        assert.match(await redirectApp.text(), /landed-after-redirect/);
        await redirectApp.load();
        assert.match(await redirectApp.text(), /landed-after-redirect/);
      } catch (err) {
        bodyError = err;
        throw err;
      } finally {
        if (redirectApp)
          await redirectApp.close().catch((err) => {
            if (bodyError)
              throw new AggregateError(
                [bodyError, err],
                "Navigation and cleanup failed",
              );
            throw err;
          });
      }
    }
    await settleAll([checkDelayedShell(), checkRedirect()]);

    const lateShellDir = join(scratch, "late-shell-site");
    await mkdir(lateShellDir, { recursive: true });
    await writeFile(
      join(lateShellDir, "late.js"),
      `window.addEventListener("load", () => {
  setTimeout(() => { throw Error("SYNAPSE_LATE_SHELL_PROBLEM"); }, 0);
  setTimeout(() => {
    const el = document.createElement("div");
    el.className = "shell";
    el.textContent = "late-shell";
    document.body.appendChild(el);
  }, 350);
});
`,
      "utf8",
    );
    await writeFile(
      join(lateShellDir, "index.html"),
      `<!doctype html><html><body><p>waiting-past-deadline</p><script src="/late.js"></script></body></html>`,
      "utf8",
    );
    async function checkLateShell() {
      const lateTag = `synapse-hlate-${Date.now()}-`;
      await assert.rejects(
        () =>
          open(null, {
            siteDir: lateShellDir,
            sample: true,
            readyTimeoutMs: 150,
            folderPrefix: lateTag,
          }),
        (err) => {
          assert.match(
            err.message,
            /Still waiting for[\s\S]*waiting-past-deadline[\s\S]*SYNAPSE_LATE_SHELL_PROBLEM/,
          );
          assert.doesNotMatch(
            err.message,
            /cleanup failed|Process stop failed|browser profile preserved/i,
          );
          return true;
        },
        "shell appearing past deadline must fail",
      );
      assert.deepEqual(await listTempDirsWithPrefix(lateTag), []);
    }

    async function checkZeroBudget() {
      const zeroTag = `synapse-hzero-${Date.now()}-`;
      await assert.rejects(
        () =>
          open(null, {
            siteDir: reqSiteDir,
            sample: true,
            readyTimeoutMs: 0,
            folderPrefix: zeroTag,
          }),
        (err) => {
          assert.match(err.message, /Still waiting for[\s\S]*ready/);
          assert.doesNotMatch(
            err.message,
            /cleanup failed|Process stop failed|browser profile preserved/i,
          );
          return true;
        },
        "zero-budget wait must not probe past deadline",
      );
      assert.deepEqual(await listTempDirsWithPrefix(zeroTag), []);
    }
    await settleAll([checkLateShell(), checkZeroBudget()]);

    const lateRedirectDir = join(scratch, "late-redirect-site");
    await mkdir(lateRedirectDir, { recursive: true });
    await writeFile(
      join(lateRedirectDir, "redirect.js"),
      `window.addEventListener("load", () => {
  setTimeout(() => location.replace("/final.html"), 30);
});
`,
      "utf8",
    );
    await writeFile(
      join(lateRedirectDir, "index.html"),
      `<!doctype html><html><body><p>redirecting-late</p><script src="/redirect.js"></script></body></html>`,
      "utf8",
    );
    await writeFile(
      join(lateRedirectDir, "final.js"),
      `window.addEventListener("load", () => {
  setTimeout(() => {
    const el = document.createElement("div");
    el.className = "shell";
    el.textContent = "post-deadline-shell";
    document.body.appendChild(el);
  }, 350);
});
`,
      "utf8",
    );
    await writeFile(
      join(lateRedirectDir, "final.html"),
      `<!doctype html><html><body><p>post-redirect-late</p><script src="/final.js"></script></body></html>`,
      "utf8",
    );
    async function checkLateRedirect() {
      const lateRedirTag = `synapse-hlateredir-${Date.now()}-`;
      await assert.rejects(
        () =>
          open(null, {
            siteDir: lateRedirectDir,
            sample: true,
            readyTimeoutMs: 150,
            folderPrefix: lateRedirTag,
          }),
        (err) => {
          assert.match(err.message, /Still waiting for/);
          assert.doesNotMatch(
            err.message,
            /cleanup failed|Process stop failed|browser profile preserved/i,
          );
          return true;
        },
        "post-deadline redirect shell must not succeed",
      );
      assert.deepEqual(await listTempDirsWithPrefix(lateRedirTag), []);
    }

    const busySiteDir = join(scratch, "busy-site");
    await mkdir(busySiteDir, { recursive: true });
    await writeFile(
      join(busySiteDir, "busy.js"),
      `addEventListener("load", () => setTimeout(() => {
  const start = performance.now();
  while (performance.now() - start < 700) {}
  document.body.className = "shell";
  document.body.textContent = String(performance.now());
}, 0));
`,
      "utf8",
    );
    await writeFile(
      join(busySiteDir, "index.html"),
      `<!doctype html><html><body><script src="/busy.js"></script></body></html>`,
      "utf8",
    );
    async function checkBusyShell() {
      const busyTag = `synapse-hbusy-${Date.now()}-`;
      await assert.rejects(
        () =>
          open(null, {
            siteDir: busySiteDir,
            sample: true,
            readyTimeoutMs: 150,
            folderPrefix: busyTag,
          }),
        (err) => {
          assert.match(err.message, /Still waiting for/);
          assert.doesNotMatch(
            err.message,
            /cleanup failed|Process stop failed|browser profile preserved/i,
          );
          return true;
        },
        "busy renderer arriving past deadline must fail",
      );
      assert.deepEqual(await listTempDirsWithPrefix(busyTag), []);
    }
    await settleAll([checkLateRedirect(), checkBusyShell()]);

    const blankNavDir = join(scratch, "blank-nav-site");
    await mkdir(blankNavDir, { recursive: true });
    await writeFile(
      join(blankNavDir, "index.html"),
      "<!doctype html><html><body><p>waiting</p></body></html>",
      "utf8",
    );
    const slowNavDir = join(scratch, "slow-nav-site");
    await mkdir(slowNavDir, { recursive: true });
    await writeFile(
      join(slowNavDir, "slow.js"),
      "window.__slowLoaded = true;\n",
      "utf8",
    );
    await writeFile(
      join(slowNavDir, "index.html"),
      `<!doctype html><html><body><div class="shell">ready</div><script src="/slow.js"></script></body></html>`,
      "utf8",
    );
    const initTag = `synapse-hnav-init-${Date.now()}-`;
    const navScript = join(scratch, "nav-faults.mjs");
    await writeFile(
      navScript,
      `import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { open } from ${JSON.stringify(harnessUrl)};

const siteDir = ${JSON.stringify(reqSiteDir)};
const blankSiteDir = ${JSON.stringify(blankNavDir)};
const slowSiteDir = ${JSON.stringify(slowNavDir)};
const initTag = ${JSON.stringify(initTag)};

async function settleAll(promises) {
  const results = await Promise.allSettled(promises);
  const errors = results.filter((r) => r.status === "rejected").map((r) => r.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(String).join("; "));
}

async function closeAfterFault(app, bodyError) {
  try {
    await app.close();
  } catch (err) {
    if (bodyError) throw new AggregateError([bodyError, err], "Fault and cleanup failed");
    throw err;
  }
}

async function runReloadFault(name, dir, pattern, trigger, expected, killEdge = false) {
  const ac = new AbortController();
  const app = await open(null, { siteDir: dir, signal: ac.signal });
  const { folder, browserDir } = app;
  let bodyError;
  try {
    if (killEdge) await app.waitForProfileFilesBeforeKill();
    await app.send("Fetch.enable", { patterns: [{ urlPattern: pattern }] });
    let triggered = false;
    app.cdp.listen(({ method }) => {
      if (method === "Fetch.requestPaused" && !triggered) {
        triggered = true;
        trigger(app, ac);
      }
    });
    await assert.rejects(() => app.load(), expected, name);
  } catch (err) {
    bodyError = err;
    throw err;
  } finally {
    await closeAfterFault(app, bodyError);
  }
  assert.equal(existsSync(folder), false, name + " left folder");
  assert.equal(existsSync(browserDir), false, name + " left browserDir");
}

await settleAll([
  runReloadFault("abort-during-navigate", siteDir, "*", (_app, ac) => ac.abort(), /timed out or was cancelled/),
  runReloadFault("cdp-close-during-navigate", siteDir, "*", (app) => app.cdp.close(), /Browser debugging connection closed/),
]);
await settleAll([
  runReloadFault("engine-kill-during-navigate", siteDir, "*", (app) => app.engine.kill(), /Engine exited unexpectedly/),
  runReloadFault("abort-during-load-event", slowSiteDir, "*/slow.js", (_app, ac) => ac.abort(), /timed out or was cancelled/),
]);
await settleAll([
  runReloadFault("edge-kill-during-navigate", siteDir, "*", (app) => app.edge.kill(), /Browser exited unexpectedly \\(code /, true),
  runReloadFault("edge-kill-during-load-event", slowSiteDir, "*/slow.js", (app) => app.edge.kill(), /Browser exited unexpectedly \\(code /, true),
]);
async function abortInitialOpen() {
  const initAc = new AbortController();
  const initTimer = setTimeout(() => initAc.abort(), 900);
  initTimer.unref?.();
  await assert.rejects(
    () => open(null, { folderPrefix: initTag, siteDir: blankSiteDir, readyTimeoutMs: 10_000, signal: initAc.signal }),
    (err) => {
      assert.match(err.message, /timed out or was cancelled/);
      assert.doesNotMatch(err.message, /cleanup failed|Process stop failed|browser profile preserved/i);
      return true;
    },
    "abort-during-initial-open",
  ).finally(() => clearTimeout(initTimer));
}

async function runReloadShellWaitFault(name, trigger, expected, killEdge = false) {
  const app = await open(null, { siteDir });
  const { folder, browserDir } = app;
  let killTimer = null;
  let bodyError;
  try {
    if (killEdge) await app.waitForProfileFilesBeforeKill();
    await app.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    let triggered = false;
    app.cdp.listen(({ method, params }) => {
      if (method === "Fetch.requestPaused") {
        void app
          .send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 200,
            responseHeaders: [{ name: "content-type", value: "text/html" }],
            body: Buffer.from(
              "<!doctype html><html><body><p>no-shell</p></body></html>",
            ).toString("base64"),
          })
          .catch(() => {});
      } else if (method === "Page.loadEventFired" && !triggered) {
        triggered = true;
        killTimer = setTimeout(() => trigger(app), 30);
        killTimer.unref?.();
      }
    });
    const t0 = Date.now();
    await assert.rejects(() => app.load(), expected, name);
    assert.ok(Date.now() - t0 < 4000, name + " waited too long");
  } catch (err) {
    bodyError = err;
    throw err;
  } finally {
    if (killTimer) clearTimeout(killTimer);
    await closeAfterFault(app, bodyError);
  }
  assert.equal(existsSync(folder), false, name + " left folder");
  assert.equal(existsSync(browserDir), false, name + " left browserDir");
}

await settleAll([
  abortInitialOpen(),
  runReloadShellWaitFault(
    "engine-kill-during-shell-wait",
    (app) => app.engine.kill(),
    /Engine exited unexpectedly/,
  ),
]);

async function runBoundedLoadCheck(
  name,
  files,
  { sample = true, readyTimeoutMs = 150, maxMs, expected, setupApp, killEdge = false } = {},
) {
  let app = null;
  let folder = null;
  let browserDir = null;
  const options = {
    siteDir,
    sample,
    ...(setupApp ? setupApp(() => app) : {}),
  };
  app = await open(null, options);
  folder = app.folder;
  browserDir = app.browserDir;
  let bodyError;
  try {
    if (killEdge) await app.waitForProfileFilesBeforeKill();
    await app.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    let tLoaded = null;
    app.cdp.listen(({ method, params }) => {
      if (method === "Page.loadEventFired") {
        if (tLoaded === null) tLoaded = performance.now();
        return;
      }
      if (method !== "Fetch.requestPaused") return;
      const pathname = new URL(params.request.url).pathname;
      const hit = files[pathname] || files["/"];
      void app
        .send("Fetch.fulfillRequest", {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [{ name: "content-type", value: hit.type }],
          body: Buffer.from(hit.body).toString("base64"),
        })
        .catch(() => {});
    });
    const tNavigate = performance.now();
    await assert.rejects(
      () => app.load(readyTimeoutMs),
      (err) => {
        assert.match(err.message, expected, name + ": " + err.message);
        assert.doesNotMatch(
          err.message,
          /cleanup failed|Process stop failed|browser profile preserved/i,
        );
        return true;
      },
      name,
    );
    assert.notEqual(tLoaded, null, name + " never fired Page.loadEventFired");
    const elapsed = performance.now() - tLoaded;
    console.log(name, "navigationMs", Math.round(tLoaded - tNavigate), "afterLoadMs", Math.round(elapsed));
    assert.ok(elapsed < maxMs, name + " took " + Math.round(elapsed) + "ms after load");
  } catch (err) {
    bodyError = err;
    throw err;
  } finally {
    await closeAfterFault(app, bodyError);
  }
  assert.equal(existsSync(folder), false, name + " left folder");
  assert.equal(existsSync(browserDir), false, name + " left browserDir");
}

await runBoundedLoadCheck(
  "busy-renderer-load-deadline",
  {
    "/": {
      type: "text/html",
      body: '<!doctype html><html><body><p>busy-page</p><script src="/busy.js"></script></body></html>',
    },
    "/busy.js": {
      type: "text/javascript",
      body: [
        'addEventListener("load", () => {',
        '  setTimeout(() => { throw Error("SYNAPSE_BUSY_PROBLEM"); }, 0);',
        "  setTimeout(() => {",
        "    const start = performance.now();",
        "    while (performance.now() - start < 2500) {}",
        '    document.body.className = "shell";',
        "  }, 0);",
        "});",
      ].join("\\n"),
    },
  },
  {
    maxMs: 1400,
    expected:
      /Still waiting for[\\s\\S]*diagnostic read timed out[\\s\\S]*SYNAPSE_BUSY_PROBLEM/,
  },
);

await runBoundedLoadCheck(
  "stalled-diagnostic-read",
  {
    "/": {
      type: "text/html",
      body: '<!doctype html><html><body><p>diag-stall</p><script src="/stall.js"></script></body></html>',
    },
    "/stall.js": {
      type: "text/javascript",
      body: [
        'addEventListener("load", () => {',
        '  setTimeout(() => { throw Error("SYNAPSE_STALLED_DIAG_PROBLEM"); }, 20);',
        "});",
        'Object.defineProperty(document.body, "innerText", {',
        "  configurable: true,",
        "  get() {",
        "    const start = performance.now();",
        "    while (performance.now() - start < 2500) {}",
        '    return "stalled-body";',
        "  },",
        "});",
      ].join("\\n"),
    },
  },
  {
    maxMs: 1400,
    expected:
      /Still waiting for[\\s\\S]*diagnostic read timed out[\\s\\S]*SYNAPSE_STALLED_DIAG_PROBLEM/,
  },
);

await runBoundedLoadCheck(
  "late-frame-delivery",
  {
    "/": {
      type: "text/html",
      body: '<!doctype html><html><body><div class="shell">late-frame</div><script src="/lateframe.js"></script></body></html>',
    },
    "/lateframe.js": {
      type: "text/javascript",
      body: [
        "const origRaf = window.requestAnimationFrame.bind(window);",
        "window.requestAnimationFrame = (cb) => origRaf((ts) => {",
        "  const start = performance.now();",
        "  while (performance.now() - start < 2500) {}",
        "  cb(ts);",
        "});",
      ].join("\\n"),
    },
  },
  {
    maxMs: 1200,
    expected:
      /Timed out waiting for initial frame after \\.shell|Still waiting for/,
  },
);

await runBoundedLoadCheck(
  "busy-post-redirect-same-deadline",
  {
    "/": {
      type: "text/html",
      body: '<!doctype html><html><body><p>redir</p><script src="/redir.js"></script></body></html>',
    },
    "/redir.js": {
      type: "text/javascript",
      body: 'addEventListener("load", () => setTimeout(() => location.replace("/final.html"), 20));',
    },
    "/final.html": {
      type: "text/html",
      body: '<!doctype html><html><body><script src="/final.js"></script></body></html>',
    },
    "/final.js": {
      type: "text/javascript",
      body: [
        'addEventListener("load", () => setTimeout(() => {',
        "  const start = performance.now();",
        "  while (performance.now() - start < 2500) {}",
        '  document.body.className = "shell";',
        "}, 0));",
      ].join("\\n"),
    },
  },
  {
    maxMs: 1400,
    expected: /Still waiting for/,
  },
);

await settleAll([
  runReloadShellWaitFault(
    "edge-kill-during-shell-wait",
    (app) => app.edge.kill(),
    /Browser exited unexpectedly \\(code /,
    true,
  ),
  runBoundedLoadCheck(
    "browser-kill-during-stalled-diagnostic",
    {
      "/": {
        type: "text/html",
        body: '<!doctype html><html><body><p>diag-fatal</p><script src="/diagfatal.js"></script></body></html>',
      },
      "/diagfatal.js": {
        type: "text/javascript",
        body: [
          'Object.defineProperty(document.body, "innerText", {',
          "  configurable: true,",
          "  get() {",
          '    void window.__TAURI_INTERNALS__.invoke("diagEntered");',
          "    const start = performance.now();",
          "    while (performance.now() - start < 2500) {}",
          '    return "never";',
          "  },",
          "});",
        ].join("\\n"),
      },
    },
    {
      sample: false,
      killEdge: true,
      maxMs: 2500,
      expected: /Browser exited unexpectedly \\(code /,
      setupApp: (getApp) => ({
        commands: {
          diagEntered: () => {
            getApp()?.edge?.kill();
            return true;
          },
        },
      }),
    },
  ),
]);
console.log("NAV_FAULTS_OK");
`,
      "utf8",
    );
    const navRes = await runNodeChild(
      ["--unhandled-rejections=strict", navScript],
      { timeoutMs: 45_000 },
    );
    assert.equal(
      navRes.timedOut,
      false,
      `strict nav-fault child timed out:\n${navRes.stdout}\n${navRes.stderr}`,
    );
    assert.equal(
      navRes.code,
      0,
      `strict nav-fault child failed (exit ${navRes.code}):\n${navRes.stdout}\n${navRes.stderr}`,
    );
    assert.doesNotMatch(navRes.stderr, /\[harness cleanup\]/);
    assert.match(navRes.stdout, /NAV_FAULTS_OK/);
    for (const line of navRes.stdout.split(/\r?\n/)) {
      if (line.includes(" navigationMs ")) t.diagnostic(line);
    }
    assert.deepEqual(await listTempDirsWithPrefix(initTag), []);
  },
);

test(
  "a stuck descendant helper, locked nested files, and failing-test cleanup errors stay bounded and visible",
  { timeout: 180_000 },
  async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "synapse-harness-f34-"));
    t.after(() => removeTree(scratch));

    const helperExe = await compileCs(
      scratch,
      "fake-helper",
      `using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
static class FakeHelper {
  static void Main(string[] args) {
    File.WriteAllText(args[0], Process.GetCurrentProcess().Id.ToString());
    Thread.Sleep(200);
    Console.Error.WriteLine("AFTER_ROOT");
    Console.Error.Flush();
    Thread.Sleep(10000);
  }
}
`,
    );
    const fakeBrowserExe = await compileCs(
      scratch,
      "fake-browser",
      `using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
static class FakeBrowser {
  static int Main() {
    Console.Error.WriteLine("TAIL_LINE_1");
    Console.Error.WriteLine("TAIL_LINE_2");
    Console.Error.Flush();
    var helper = Environment.GetEnvironmentVariable("SYNAPSE_FAKE_HELPER");
    var pidFile = Environment.GetEnvironmentVariable("SYNAPSE_FAKE_PIDFILE");
    if (!string.IsNullOrEmpty(helper) && !string.IsNullOrEmpty(pidFile)) {
      var psi = new ProcessStartInfo(helper, "\\"" + pidFile + "\\"");
      psi.UseShellExecute = false;
      var child = Process.Start(psi);
      for (int i = 0; i < 100 && !File.Exists(pidFile); i++) Thread.Sleep(10);
      if (!File.Exists(pidFile) && child != null) File.WriteAllText(pidFile, child.Id.ToString());
    }
    return 7;
  }
}
`,
    );

    const runStuckSupervisor = async (withHelper) => {
      const pidFile = join(
        scratch,
        `helper-${withHelper ? "stuck" : "clean"}.pid`,
      );
      const tag = `synapse-f3-${Date.now()}-${withHelper ? "s" : "c"}-`;
      const runner = join(
        scratch,
        `run-f3-${withHelper ? "stuck" : "clean"}.mjs`,
      );
      await writeFile(
        runner,
        `import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { open, spawnTrackedProcess } from ${JSON.stringify(harnessUrl)};
${prepareSyntheticProfile}
${syntheticBrowserLauncher}
const browserPath = ${JSON.stringify(fakeBrowserExe)};
const folderPrefix = ${JSON.stringify(tag)};
try {
  await open(null, {
    browserPath,
    folderPrefix,
    processLauncher: syntheticBrowserLauncher(browserPath, folderPrefix),
    sample: true,
  });
  process.exitCode = 2;
} catch (err) {
  console.log("CAUGHT=" + JSON.stringify(err.message));
}
`,
        "utf8",
      );
      const res = await runNodeChild([runner], {
        timeoutMs: 12_000,
        env: withHelper
          ? { SYNAPSE_FAKE_HELPER: helperExe, SYNAPSE_FAKE_PIDFILE: pidFile }
          : { SYNAPSE_FAKE_HELPER: "", SYNAPSE_FAKE_PIDFILE: "" },
      });
      assert.equal(
        res.timedOut,
        false,
        `Fault 3 supervisor timed out (withHelper=${withHelper})`,
      );
      assert.equal(
        res.code,
        0,
        `Fault 3 supervisor exit ${res.code}:\n${res.stdout}\n${res.stderr}`,
      );
      assert.ok(
        res.ms < 4500,
        `Fault 3 supervisor took ${res.ms}ms (withHelper=${withHelper}) — must exit well before 10s helper timer`,
      );
      const match = res.stdout.match(/CAUGHT=(.+)/);
      assert.ok(match, `Missing CAUGHT line: ${res.stdout}`);
      const caught = JSON.parse(match[1]);
      assert.match(
        caught,
        /Browser exited unexpectedly \(code 7, signal none\)[\s\S]*TAIL_LINE_1[\s\S]*TAIL_LINE_2/,
      );
      assert.doesNotMatch(caught, /cleanup failed|Process stop failed/i);
      if (withHelper) {
        assert.equal(existsSync(pidFile), true, "helper never wrote its PID");
        const helperPid = Number((await readFile(pidFile, "utf8")).trim());
        assert.ok(helperPid > 0);
        assert.equal(
          isPidAlive(helperPid),
          false,
          `descendant helper pid ${helperPid} survived after Node exited`,
        );
      }
      assert.deepEqual(await listTempDirsWithPrefix(tag), []);
    };

    await runStuckSupervisor(true);
    await runStuckSupervisor(false);

    const locker = createLocker();
    const lockTag = `synapse-flock-${Date.now()}-`;
    const SYNTHETIC_LOCK_TEXT = "synapse-synthetic-lock";
    let lockedBrowserDir = null;
    let lockedHeldPath = null;
    let lockedApp, lockedIdentity, lockError;
    const lockedParts = ["Default", "Network", "held.txt"];
    try {
      const deepTransient = join(scratch, "deep-transient");
      const transientFile = join(
        deepTransient,
        "Default",
        "Network",
        "held.txt",
      );
      await mkdir(join(deepTransient, "Default", "Network"), {
        recursive: true,
      });
      await writeFile(transientFile, SYNTHETIC_LOCK_TEXT, "utf8");
      const topLevelRetryScript = join(scratch, "top-level-retry.mjs");
      await writeFile(
        topLevelRetryScript,
        `import { removeTree } from ${JSON.stringify(harnessUrl)};
await removeTree(${JSON.stringify(deepTransient)}, { budgetMs: 3500 });
console.log("TOP_LEVEL_RETRY_OK");
`,
        "utf8",
      );
      await locker.lock(transientFile);
      const unlockTimer = setTimeout(() => {
        void locker.unlock(transientFile);
      }, 250);
      unlockTimer.unref?.();
      const transRes = await runNodeChild([topLevelRetryScript], {
        timeoutMs: 8000,
      });
      clearTimeout(unlockTimer);
      assert.equal(transRes.timedOut, false);
      assert.equal(
        transRes.code,
        0,
        `standalone top-level await removeTree retry exited ${transRes.code}:\n${transRes.stdout}\n${transRes.stderr}`,
      );
      assert.match(transRes.stdout, /TOP_LEVEL_RETRY_OK/);
      assert.ok(
        transRes.ms < 3000,
        `transient nested lock child took ${transRes.ms}ms`,
      );
      assert.equal(existsSync(deepTransient), false);

      const inspectTransient = join(scratch, "inspect-transient");
      const inspectPrefs = join(inspectTransient, "Default", "Preferences");
      await mkdir(join(inspectTransient, "Default"), { recursive: true });
      await writeFile(inspectPrefs, "{}", "utf8");
      const topLevelInspectScript = join(scratch, "top-level-inspect.mjs");
      await writeFile(
        topLevelInspectScript,
        `import { assertProfileSignedOut } from ${JSON.stringify(harnessUrl)};
await assertProfileSignedOut(${JSON.stringify(inspectTransient)});
console.log("TOP_LEVEL_INSPECT_OK");
`,
        "utf8",
      );
      await locker.lock(inspectPrefs);
      const unlockInspectTimer = setTimeout(() => {
        void locker.unlock(inspectPrefs);
      }, 250);
      unlockInspectTimer.unref?.();
      const inspRes = await runNodeChild([topLevelInspectScript], {
        timeoutMs: 8000,
      });
      clearTimeout(unlockInspectTimer);
      assert.equal(inspRes.timedOut, false);
      assert.equal(
        inspRes.code,
        0,
        `standalone top-level await assertProfileSignedOut retry exited ${inspRes.code}:\n${inspRes.stdout}\n${inspRes.stderr}`,
      );
      assert.match(inspRes.stdout, /TOP_LEVEL_INSPECT_OK/);
      assert.ok(
        inspRes.ms < 3000,
        `transient profile inspection child took ${inspRes.ms}ms`,
      );

      const deepPerm = join(scratch, "deep-permanent");
      const permFile = join(deepPerm, "Default", "Network", "held.txt");
      await mkdir(join(deepPerm, "Default", "Network"), { recursive: true });
      await writeFile(permFile, SYNTHETIC_LOCK_TEXT, "utf8");
      await locker.lock(permFile);
      const extLockTest = join(scratch, "ext-lock.test.mjs");
      await writeFile(
        extLockTest,
        `import test from "node:test";
import { removeTree } from ${JSON.stringify(harnessUrl)};

test("node exits cleanly on persistent nested external lock", { timeout: 10_000 }, (t) => {
  t.after(() => removeTree(${JSON.stringify(deepPerm)}, { budgetMs: 700 }));
});
`,
        "utf8",
      );
      const extRes = await runNodeChild(["--test", extLockTest], {
        timeoutMs: 10_000,
      });
      assert.equal(extRes.timedOut, false, "Node hung on persistent lock");
      assert.notEqual(extRes.code, 0);
      assert.ok(
        extRes.ms >= 600 && extRes.ms < 4000,
        `persistent nested lock child took ${extRes.ms}ms (must exit promptly)`,
      );
      assert.match(
        `${extRes.stdout}\n${extRes.stderr}`,
        /EBUSY|EPERM|EACCES|ENOTEMPTY/,
      );
      await locker.unlock(permFile);
      await removeTree(deepPerm);
      assert.equal(existsSync(deepPerm), false);

      lockedApp = await open(null, {
        folderPrefix: lockTag,
        maxDurationMs: 15_000,
      });
      const app = lockedApp;
      lockedBrowserDir = app.browserDir;
      const appFolder = app.folder;
      lockedHeldPath = join(lockedBrowserDir, "Default", "Network", "held.txt");
      await mkdir(join(lockedBrowserDir, "Default", "Network"), {
        recursive: true,
      });
      await writeFile(lockedHeldPath, SYNTHETIC_LOCK_TEXT, { flag: "wx" });
      lockedIdentity = markerIdentity(lockedBrowserDir, lockedParts);
      await locker.lock(lockedHeldPath);
      const tClose = performance.now();
      await assert.rejects(
        () => app.close(),
        /Test cleanup failed: remove browser profile \((EBUSY|EPERM|EACCES|ENOTEMPTY)\)/,
      );
      const closeMs = performance.now() - tClose;
      assert.ok(
        closeMs < 7000,
        `close() with locked nested browser file took ${Math.round(closeMs)}ms`,
      );
      assert.equal(existsSync(appFolder), false);
      await locker.unlock(lockedHeldPath);
      lockedHeldPath = null;
    } catch (err) {
      lockError = err;
      throw err;
    } finally {
      try {
        if (lockedHeldPath) await locker.unlock(lockedHeldPath).catch(() => {});
        await locker.close();
        let partial = false;
        if (lockedApp)
          await lockedApp.close().catch((err) => {
            if (
              !/^Test cleanup failed: remove browser profile \((EBUSY|EPERM|EACCES|ENOTEMPTY)\)$/.test(
                err.message,
              )
            )
              throw err;
            partial = true;
          });
        if (lockedIdentity && partial)
          await verifyAndCleanSyntheticProfile(
            lockedApp,
            `${lockTag}browser-`,
            lockedParts,
            SYNTHETIC_LOCK_TEXT,
            lockedIdentity,
            true,
          );
      } catch (err) {
        if (lockError)
          throw new AggregateError([lockError, err], `${lockError}; ${err}`);
        throw err;
      }
    }

    const visTag = `synapse-hvis-${Date.now()}-`;
    const visTest = join(scratch, "cleanup-visibility.test.mjs");
    await writeFile(
      visTest,
      `import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { mkdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import test, { after } from "node:test";
import { assertProfileSignedOut, open, removeTree } from ${JSON.stringify(harnessUrl)};

${markerIdentity}
${verifyAndCleanSyntheticProfile}
const visTag = ${JSON.stringify(visTag)};
const syntheticPrefs = ${JSON.stringify(SYNTHETIC_ACCOUNT_PREFS)};
const ownedProfiles = [];

async function poisonProfile(app) {
  const parts = ["ProfileSynthetic", "Preferences"];
  await mkdir(join(app.browserDir, "ProfileSynthetic"));
  await writeFile(
    join(app.browserDir, "ProfileSynthetic", "Preferences"),
    syntheticPrefs, {flag:"wx"}
  );
  ownedProfiles.push({app, parts, identity: markerIdentity(app.browserDir, parts)});
}

test("passing body still surfaces cleanup failure", async (t) => {
  const app = await open(t, { folderPrefix: visTag });
  await poisonProfile(app);
});

test("failing body still surfaces cleanup failure", async (t) => {
  const app = await open(t, { folderPrefix: visTag });
  await poisonProfile(app);
  throw Error("INTENTIONAL_BODY_FAILURE");
});

after(async () => {
  assert.equal(ownedProfiles.length, 2);
  let verified = 0;
  for (const {app, parts, identity} of ownedProfiles) {
    const dir = app.browserDir;
    assert.equal(existsSync(dir), true, "expected failed-inspection profile to be preserved");
    assert.equal(resolve(dirname(dir)), resolve(tmpdir()));
    assert.ok(basename(dir).startsWith(visTag + "browser-"));
    await verifyAndCleanSyntheticProfile(app, visTag + "browser-", parts, syntheticPrefs, identity);
    assert.equal(existsSync(dir), false);
    verified++;
  }
  console.log("VIS_CLEAN_VERIFIED=" + verified);
});
`,
      "utf8",
    );
    const visRes = await runNodeChild(
      ["--test", "--test-concurrency=2", visTest],
      { timeoutMs: 30_000 },
    );
    assert.equal(visRes.timedOut, false);
    assert.notEqual(visRes.code, 0);
    const combined = `${visRes.stdout}\n${visRes.stderr}`;
    assert.match(combined, /passing body still surfaces cleanup failure/);
    assert.match(combined, /failing body still surfaces cleanup failure/);
    assert.match(combined, /tests 2/);
    assert.match(combined, /fail 2/);
    assert.match(combined, /INTENTIONAL_BODY_FAILURE/);
    const matches = combined.match(
      /\[harness cleanup\] Test browser profile is not signed out or clean: account_info has 1 entry\(s\); browser profile preserved/g,
    );
    assert.ok(
      matches && matches.length >= 2,
      `expected cleanup notice for both passing and failing tests, got:\n${combined}`,
    );
    assert.match(combined, /VIS_CLEAN_VERIFIED=2/);
    assert.deepEqual(await listTempDirsWithPrefix(visTag), []);
  },
);

test(
  "shutdown drains late engine output without forwarding events or losing stderr",
  { timeout: 180_000 },
  async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "synapse-harness-drain-"));
    t.after(() => removeTree(scratch));
    await writeFile(join(scratch, "index.html"), '<div class="shell"></div>');
    await writeFile(
      join(scratch, "worker.py"),
      `import sys
sys.stdin.read()
print('{"kind":"late"}' + ' ' * 1048576, flush=True)
print("SYNAPSE_LATE_STDERR", file=sys.stderr, flush=True)
`,
    );
    const events = [];
    const app = await open(t, {
      engineDir: scratch,
      siteDir: scratch,
      onEvent: (event) => events.push(event),
    });
    let stderr = "";
    app.engine.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    await app.close();
    assert.equal(app.engine.exitCode, 0);
    assert.equal(app.engine.stdout.readableEnded, true);
    assert.match(stderr, /SYNAPSE_LATE_STDERR/);
    assert.deepEqual(events, []);
  },
);

test(
  "fallback root refusal requires a matching reply, tracked exit and empty job",
  { timeout: 180_000 },
  async (t) => {
    const run = async (name, reply, failure, exitFrame) => {
      const ac = new AbortController();
      const prefix = `synapse-fallback-${name}-${Date.now()}-`;
      let dir, proc, notifyExit, timings, receiverError;
      let identity, lastActive, expectedError;
      let closedEmpty = false;
      let injecting = false,
        injected = false,
        exits = 0;
      const launch = (_, args, options) => {
        assert.equal(options.label, "Browser");
        dir = prepareSyntheticProfile(args, prefix);
        identity = fixtureIdentity(dir, prefix + "browser-");
        assert.ok(identity);
        proc = spawnTrackedProcess(
          pythonBin,
          ["-I", "-S", "-c", "import time; time.sleep(30)"],
          {
            ...options,
            deliverExit: (notify) => {
              if (injecting) return notify();
              notifyExit = notify;
              if (name === "event" && proc.killed) notify();
            },
          },
        );
        proc.on("exit", () => {
          exits++;
        });
        const { job, launcher } = proc;
        const confirm = job.confirmRootExit.bind(job);
        job.confirmRootExit = async (ms) =>
          proc.killed && !exitFrame && name !== "unverified" && name !== "event"
            ? confirm(ms)
            : false;
        const active = job.active.bind(job);
        job.active = async () => {
          lastActive = null;
          lastActive = await active();
          return name === "active" ? { ...lastActive, active: 1 } : lastActive;
        };
        const close = job.close.bind(job);
        job.close = async () => {
          const empty =
            job.tracked &&
            lastActive?.ok === true &&
            job.token &&
            lastActive.token === job.token &&
            lastActive.active === 0;
          await close();
          closedEmpty = Boolean(
            empty &&
            proc.launcherExitCode === 0 &&
            !proc.launcherExitedEarly &&
            !proc.trackingError,
          );
        };
        const input = launcher.stdio[3];
        const write = input.write.bind(input);
        input.write = (line) => {
          const req = JSON.parse(line);
          if (req.op !== "kill_root") return write(line);
          const inject = (msg) => {
            injecting = true;
            try {
              launcher.stdio[4].emit(
                "data",
                Buffer.from(JSON.stringify(msg) + "\n"),
              );
              if (msg?.event === "exit") injected = true;
            } catch (err) {
              receiverError = err;
            } finally {
              injecting = false;
            }
          };
          if (exitFrame)
            setImmediate(() =>
              inject({ event: "exit", token: req.token, ...exitFrame }),
            );
          if (name === "nullFrame") inject(null);
          else if (reply) inject({ id: req.id, token: req.token, ...reply });
          if (name === "event") notifyExit?.();
          return true;
        };
        proc.ready.then(() => ac.abort());
        return proc;
      };
      try {
        await assert.rejects(
          open(null, {
            sample: true,
            folderPrefix: prefix,
            signal: ac.signal,
            processLauncher: launch,
            onTimings: (info) => {
              timings = info;
            },
          }),
          (err) => {
            assert.match(err.message, /timed out or was cancelled/);
            t.diagnostic(
              `${name}: exits=${exits} saved=${existsSync(dir)} receiver=${receiverError?.name ?? "ok"}`,
            );
            assert.ifError(receiverError);
            if (exitFrame) {
              assert.ok(injected);
              assert.equal(exits, failure ? 0 : 1, name);
              assert.equal(proc.exitCode, failure ? null : exitFrame.code);
              assert.equal(proc.signalCode, null);
            }
            if (failure) {
              expectedError = err;
              assert.match(err.message, failure, name);
              assert.match(err.message, /browser profile preserved/);
              const stop = err.message.split(
                "; cleanup failed: Process stop failed: ",
              );
              assert.equal(stop.length, 2, err.message);
              const failures = stop[1].split("; ");
              assert.equal(failures.pop(), "browser profile preserved");
              if (name === "active")
                assert.equal(
                  failures.pop(),
                  "Browser process group still had 1 active process(es) during cleanup",
                );
              if (name !== "active" || failures.length)
                assert.match(
                  failures.pop(),
                  /^Browser (root termination failed|process \(pid \d+\) did not exit during termination)$/,
                );
              assert.deepEqual(failures, []);
            } else assert.doesNotMatch(err.message, /cleanup failed/);
            return true;
          },
        );
        assert.equal(existsSync(dir), Boolean(failure), name);
        assert.equal(proc.launcherExitCode, 0);
        assert.ok(
          closedEmpty,
          "Real browser substitute job did not confirm clean shutdown",
        );
        const diag = timings.edgeJob.rootKill;
        assert.equal(
          diag.identityMatch,
          !["stale", "noToken", "timeout", "nullFrame"].includes(name),
        );
        assert.ok(diag.ackMs >= 0);
        assert.equal(diag.termErr, reply?.err ?? "job launcher timeout");
        assert.ok(!JSON.stringify(diag).includes(proc.job.token));
        if (!failure) {
          assert.equal(timings.edgeActiveAfter, 0);
          if (name === "status") assert.equal(timings.edgeJob.rootWait, 0);
        }
        t.diagnostic(`${name} ${JSON.stringify(diag)}`);
        if (failure) {
          const verify = () => {
            assert.equal(fixtureIdentity(dir, prefix + "browser-"), identity);
            return true;
          };
          verify();
          await assertProfileSignedOut(dir, { requireEvidence: true });
          await removeTree(dir, { verify });
        }
        assert.equal(fixtureIdentity(dir, prefix + "browser-"), null);
      } catch (err) {
        if (expectedError && err !== expectedError)
          throw new AggregateError(
            [expectedError, err],
            `${expectedError}; ${err}`,
          );
        throw err;
      }
    };
    const denied = { ok: false, err: 5, termMs: 0 };
    const refused = /root termination failed/;
    await settleAll([
      run("event", denied),
      run("status", denied),
      run("stale", { ...denied, token: "wrong" }, refused),
      run("noToken", { ...denied, token: undefined }, refused),
      run("missing", { err: 5, termMs: 0 }, refused),
      run("invalid", { ...denied, ok: "false" }, refused),
      run("timeout", null, refused),
      run("badTiming", { ...denied, termMs: null }, refused),
      run("nullFrame", null, refused),
      run("impossible", { ...denied, termMs: 9000 }, refused),
      run("exceedsElapsed", { ...denied, termMs: 1500 }, refused),
      run("delivered", denied, null, { code: 1, killed: false }),
      run("stringCode", denied, refused, { code: "1", killed: false }),
      run("missingCode", denied, refused, { killed: false }),
      run("badKilled", denied, refused, { code: 1, killed: "false" }),
      run("other", { ...denied, err: 6 }, refused),
      run("unverified", denied, /root termination failed|did not exit/),
      run("active", denied, /process group still had/),
    ]);
  },
);

test(
  "retained root handle distinguishes a live browser from a lost or late exit after disconnect",
  { timeout: 180_000 },
  async (t) => {
    let lateExit;
    let exits = 0;
    let timings;
    const app = await open(t, {
      processLauncher: (exe, args, options) =>
        spawnTrackedProcess(exe, args, {
          ...options,
          deliverExit:
            options.label === "Browser"
              ? (notify) => {
                  lateExit = notify;
                }
              : undefined,
        }),
      onTimings: (info) => {
        timings = info;
      },
    });
    const { edge } = app;
    edge.on("exit", () => exits++);
    try {
      const job = edge.job;
      assert.equal(await job.confirmRootExit(), false);
      assert.equal(job.shutdown.rootWait, 258);
      assert.ok((await job.active()).active > 0);
      const read = job.rootStatus;
      try {
        for (const invalid of [
          { token: "stale" },
          { pid: 0 },
          { ok: false },
          { wait: 0xffffffff },
          { code: null },
        ]) {
          job.rootStatus = async () => ({
            ok: true,
            token: job.token,
            pid: edge.pid,
            wait: 0,
            code: 1,
            ...invalid,
          });
          await assert.rejects(
            job.confirmRootExit(),
            /root status could not be verified|invalid root exit status/,
          );
          assert.equal(exits, 0);
        }
      } finally {
        job.rootStatus = read;
      }
      const waiting = app.until(() => false);
      app.cdp.close();
      await assert.rejects(waiting, /Browser debugging connection closed/);
    } finally {
      await app.close();
    }
    assert.equal(timings.edgeJob.rootWait, 0);
    assert.equal(timings.edgeActiveAfter, 0);
    assert.equal(timings.edgeLauncherCode, 0);
    assert.equal(exits, 1);
    assert.equal(typeof lateExit, "function");
    lateExit();
    assert.equal(exits, 1);
    assert.equal(existsSync(app.browserDir), false);
    assert.equal(existsSync(app.folder), false);
    t.diagnostic(JSON.stringify(timings));
  },
);

test(
  "job tracking terminates suspended children on pre-resume assignment failure and preserves profiles on tracking or query failure",
  { timeout: 180_000 },
  async (t) => {
    const scratch = await mkdtemp(join(tmpdir(), "synapse-harness-job-"));
    t.after(() => removeTree(scratch));

    const fakeBase = join(scratch, "base-py");
    const fakeBaseExe = join(fakeBase, "python.exe");
    const fakeVenv = join(scratch, "venv-py");
    const fakeVenvScripts = join(fakeVenv, "Scripts");
    const fakeVenvExe = join(fakeVenvScripts, "python.exe");
    const fakeVenvPyw = join(fakeVenvScripts, "pythonw.exe");
    await mkdir(fakeBase, { recursive: true });
    await mkdir(fakeVenvScripts, { recursive: true });
    await writeFile(fakeBaseExe, "", "utf8");
    await writeFile(fakeVenvExe, "", "utf8");
    await writeFile(fakeVenvPyw, "", "utf8");
    await writeFile(
      join(fakeVenv, "pyvenv.cfg"),
      `home = ${fakeBase}\n`,
      "utf8",
    );

    assert.equal(resolveLauncherPython(fakeVenvExe), fakeBaseExe);
    assert.equal(resolveLauncherPython(fakeVenvPyw), fakeVenvPyw);
    assert.equal(resolveLauncherPython(fakeBaseExe), fakeBaseExe);
    assert.equal(resolveLauncherPython("python"), "python");
    assert.equal(
      resolveLauncherPython(".\\Scripts\\python.exe"),
      ".\\Scripts\\python.exe",
    );
    const relExisting = relative(process.cwd(), fakeVenvExe);
    assert.equal(resolveLauncherPython(relExisting), relExisting);
    assert.equal(
      resolveLauncherPython("\\\\server\\share\\venv\\Scripts\\python.exe"),
      "\\\\server\\share\\venv\\Scripts\\python.exe",
    );
    assert.equal(
      resolveLauncherPython(join(scratch, "missing", "Scripts", "python.exe")),
      join(scratch, "missing", "Scripts", "python.exe"),
    );

    const flatVenv = join(scratch, "flat-venv");
    const flatExe = join(flatVenv, "python.exe");
    await mkdir(flatVenv, { recursive: true });
    await writeFile(flatExe, "", "utf8");
    await writeFile(
      join(flatVenv, "pyvenv.cfg"),
      `\uFEFFhome = ${fakeBase}\r\n`,
      "utf8",
    );
    assert.equal(resolveLauncherPython(flatExe), fakeBaseExe);

    const badCfgs = [
      ["missing-home", "version = 3.12.0\n"],
      ["relative-home", "home = ..\\base-py\n"],
      ["unc-home", "home = \\\\server\\share\\py\n"],
      ["drive-rel-home", "home = C:base-py\n"],
      ["root-rel-home", "home = \\base-py\n"],
      ["traversal-home", `home = ${fakeVenv}\\..\\base-py\n`],
      ["missing-dir-home", `home = ${join(scratch, "no-such-dir")}\n`],
    ];
    for (const [name, cfgBody] of badCfgs) {
      const dir = join(scratch, `bad-${name}`);
      const py = join(dir, "Scripts", "python.exe");
      await mkdir(join(dir, "Scripts"), { recursive: true });
      await writeFile(py, "", "utf8");
      await writeFile(join(dir, "pyvenv.cfg"), cfgBody, "utf8");
      assert.equal(
        resolveLauncherPython(py),
        py,
        `expected fallback for ${name}`,
      );
    }

    const dirAsExeHome = join(scratch, "dir-as-exe-home");
    await mkdir(join(dirAsExeHome, "python.exe"), { recursive: true });
    const dirAsExeVenv = join(scratch, "dir-as-exe-venv");
    const dirAsExePy = join(dirAsExeVenv, "Scripts", "python.exe");
    await mkdir(join(dirAsExeVenv, "Scripts"), { recursive: true });
    await writeFile(dirAsExePy, "", "utf8");
    await writeFile(
      join(dirAsExeVenv, "pyvenv.cfg"),
      `home = ${dirAsExeHome}\n`,
      "utf8",
    );
    assert.equal(resolveLauncherPython(dirAsExePy), dirAsExePy);

    const resolvedDefault = resolveLauncherPython(pythonBin);
    const checkChild = async (launcherOverride) => {
      const proc = spawnTrackedProcess(
        pythonBin,
        [
          "-I",
          "-u",
          "-c",
          "import json, os, sys; print(json.dumps({'prefix': sys.prefix, 'arg': sys.argv[1], 'env': os.environ.get('SYNAPSE_LAUNCHER_CHECK')}))",
          "kept-arg",
        ],
        {
          label: "InterpreterCheck",
          env: { ...process.env, SYNAPSE_LAUNCHER_CHECK: "kept-env" },
          ...(launcherOverride ? { launcherPython: launcherOverride } : {}),
        },
      );
      let stdout = "";
      let resolveLine;
      const lineReady = new Promise((r) => {
        resolveLine = r;
      });
      proc.stdout.on("data", (d) => {
        stdout += d.toString("utf8");
        if (stdout.includes("\n")) resolveLine();
      });
      try {
        const ready = await proc.ready;
        assert.equal(ready.spawned, true);
        assert.equal(
          proc.launcher.spawnfile,
          launcherOverride || resolvedDefault,
        );
        await new Promise((r) =>
          proc.exitCode !== null || proc.signalCode !== null
            ? r()
            : proc.once("exit", r),
        );
        await Promise.race([
          lineReady,
          new Promise((_, rej) =>
            setTimeout(
              () => rej(Error("timed out waiting for child output")),
              3000,
            ),
          ),
        ]);
        if (!launcherOverride) {
          let pipeClosed = false;
          await Promise.race([
            new Promise((r) => {
              if (proc.stdout.readableEnded || proc.stdout.closed) {
                pipeClosed = true;
                r();
                return;
              }
              const done = () => {
                pipeClosed = true;
                r();
              };
              proc.stdout.once("end", done);
              proc.stdout.once("close", done);
            }),
            new Promise((r) => setTimeout(r, 1000)),
          ]);
          assert.equal(
            pipeClosed,
            true,
            "direct job helper must close stdout immediately on child exit before job.close()",
          );
        }
        const info = JSON.parse(stdout.trim());
        assert.equal(info.arg, "kept-arg");
        assert.equal(info.env, "kept-env");
        if (existsSync(join(dirname(dirname(pythonBin)), "pyvenv.cfg"))) {
          assert.equal(
            resolve(info.prefix).toLowerCase(),
            resolve(dirname(dirname(pythonBin))).toLowerCase(),
          );
          if (!launcherOverride) {
            assert.notEqual(
              resolve(proc.launcher.spawnfile).toLowerCase(),
              resolve(pythonBin).toLowerCase(),
            );
          }
        }
        const active = await proc.job.active();
        assert.equal(active.ok, true);
        assert.equal(active.active, 0);
      } finally {
        await proc.job.close();
      }
    };
    await checkChild(null);
    await checkChild(pythonBin);

    const sentinel = join(scratch, "must-not-run.txt");
    const preResumeProc = spawnTrackedProcess(
      pythonBin,
      [
        "-I",
        "-S",
        "-c",
        "import sys; open(sys.argv[1], 'w', encoding='utf-8').write('ran')",
        sentinel,
      ],
      { label: "Sentinel", failStage: "assign_job" },
    );
    let preResumeErr = null;
    preResumeProc.on("error", (err) => {
      preResumeErr = err;
    });
    const readyInfo = await preResumeProc.ready;
    await preResumeProc.job.close();
    assert.equal(readyInfo.spawned, false);
    assert.ok(preResumeErr, "expected pre-resume assignment error");
    assert.equal(preResumeErr.stage, "assign_job");
    assert.equal(preResumeErr.terminated, true);
    assert.match(String(preResumeProc.trackingError), /assign_job/);
    assert.equal(
      existsSync(sentinel),
      false,
      "suspended child was resumed despite assignment failure",
    );
    assert.ok(preResumeErr.pid > 0);
    assert.equal(isPidAlive(preResumeErr.pid), false);
    assert.notEqual(preResumeProc.launcher.exitCode, null);

    const runSyntheticCase = async (name, cfg, expectedError) => {
      const tag = `synapse-hjob-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-`;
      let capturedBrowserDir = null,
        capturedIdentity;
      const ac = new AbortController();
      const fakeLauncher = (_exe, args) => {
        const dirArg = args.find((a) =>
          String(a).startsWith("--user-data-dir="),
        );
        if (dirArg) {
          capturedBrowserDir = dirArg.slice("--user-data-dir=".length);
          capturedIdentity = fixtureIdentity(
            capturedBrowserDir,
            tag + "browser-",
          );
          assert.ok(capturedIdentity);
        }
        const proc = new EventEmitter();
        proc.stdin = null;
        proc.stdout = null;
        proc.stderr = null;
        const confirmedNoChild = Boolean(cfg.confirmedNotSpawned);
        const pendingLaunch = Boolean(cfg.deferReadyForever || cfg.lateAckMs);
        proc.pid =
          cfg.failAssign || confirmedNoChild || pendingLaunch ? null : 999991;
        proc.exitCode =
          cfg.failAssign || confirmedNoChild || pendingLaunch || cfg.rootFault
            ? null
            : 0;
        proc.signalCode = null;
        proc.killed = false;
        proc.spawned = !cfg.failAssign && !confirmedNoChild && !pendingLaunch;
        proc.spawnState = cfg.failAssign
          ? "failed"
          : confirmedNoChild
            ? "not_spawned"
            : pendingLaunch
              ? "pending"
              : "spawned";
        proc.trackingError = cfg.failAssign
          ? "job tracking failed at assign_job (errno 9999, terminated=true)"
          : null;
        proc.launcherExitedEarly = Boolean(cfg.earlyLauncherExit);
        proc.launcherExitCode = cfg.earlyLauncherExit ? 9 : 0;
        proc.launcherSignalCode = null;
        proc.kill = () => {
          if (cfg.rootFault) return true;
          if (proc.spawnState === "spawned" && proc.exitCode === null) {
            proc.exitCode = 0;
            queueMicrotask(() => proc.emit("exit", 0, null));
          }
          return true;
        };
        if (cfg.omitJob) {
          proc.job = null;
        } else {
          const tok = "live-tok";
          proc.job = {
            token: tok,
            get tracked() {
              return (
                proc.spawnState === "spawned" &&
                !cfg.failAssign &&
                !cfg.earlyLauncherExit &&
                !cfg.untracked
              );
            },
            async active() {
              if (cfg.failQuery) {
                return { ok: false, err: "synthetic query failure" };
              }
              if (cfg.staleToken) {
                return { ok: true, token: "stale-tok", active: 0, total: 1 };
              }
              return { ok: true, token: tok, active: 0, total: 1 };
            },
            async confirmRootExit() {
              if (cfg.rootFault === "query")
                throw Error("Browser root status could not be verified");
              return false;
            },
            async terminate() {
              if (cfg.rootFault === "terminate") return false;
              proc.kill();
              return true;
            },
            async close() {
              if (cfg.failClose) {
                throw Error("Browser job launcher did not exit during cleanup");
              }
            },
          };
        }
        if (cfg.deferReadyForever) {
          proc.ready = new Promise(() => {});
          queueMicrotask(() => ac.abort());
        } else if (cfg.lateAckMs) {
          mkdirSync(join(capturedBrowserDir, "Default"));
          writeFileSync(join(capturedBrowserDir, "Local State"), "{}");
          writeFileSync(
            join(capturedBrowserDir, "Default", "Preferences"),
            "{}",
          );
          proc.ready = new Promise((resolve) => {
            setTimeout(() => {
              proc.pid = 999991;
              proc.spawned = true;
              proc.spawnState = "spawned";
              resolve({ spawned: true, pid: 999991 });
            }, cfg.lateAckMs);
          });
          queueMicrotask(() => ac.abort());
        } else {
          proc.ready = Promise.resolve({ spawned: proc.spawned });
          if (cfg.failAssign) {
            queueMicrotask(() => {
              proc.emit("error", Error(proc.trackingError));
            });
          } else if (confirmedNoChild) {
            queueMicrotask(() => {
              proc.emit("error", Error("ENOENT: synthetic missing browser"));
            });
          } else {
            queueMicrotask(() => ac.abort());
          }
        }
        return proc;
      };

      const expectPreserved = !cfg.expectCleaned;
      try {
        await assert.rejects(
          () =>
            open(null, {
              sample: true,
              folderPrefix: tag,
              signal: ac.signal,
              processLauncher: fakeLauncher,
            }),
          (err) => {
            assert.match(err.message, expectedError);
            if (!expectPreserved) {
              assert.doesNotMatch(
                err.message,
                /cleanup failed|Process stop failed|browser profile preserved/i,
              );
            }
            return true;
          },
          name,
        );
        assert.ok(capturedBrowserDir, `${name}: expected browserDir`);
        assert.equal(
          existsSync(capturedBrowserDir),
          expectPreserved,
          `${name}: expected browserDir exists=${expectPreserved}`,
        );
      } finally {
        if (
          capturedBrowserDir &&
          fixtureIdentity(capturedBrowserDir, tag + "browser-") !== null
        ) {
          assert.ok(expectPreserved && capturedIdentity);
          assert.equal(
            fixtureIdentity(capturedBrowserDir, tag + "browser-"),
            capturedIdentity,
          );
          assert.equal(resolve(dirname(capturedBrowserDir)), resolve(tmpdir()));
          assert.ok(basename(capturedBrowserDir).startsWith(`${tag}browser-`));
          await assertProfileSignedOut(capturedBrowserDir);
          assert.deepEqual(readdirSync(capturedBrowserDir), ["First Run"]);
          const marker = join(capturedBrowserDir, "First Run");
          const info = lstatSync(marker);
          assert.ok(info.isFile() && info.size === 0);
          assert.equal(
            fixtureIdentity(capturedBrowserDir, tag + "browser-"),
            capturedIdentity,
          );
          await unlink(marker);
          assert.equal(
            fixtureIdentity(capturedBrowserDir, tag + "browser-"),
            capturedIdentity,
          );
          await rmdir(capturedBrowserDir);
          assert.equal(existsSync(capturedBrowserDir), false);
        }
      }
      assert.deepEqual(await listTempDirsWithPrefix(tag), []);
    };

    await runSyntheticCase(
      "live root despite empty job",
      { rootFault: "live" },
      /did not exit during termination[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "root query failure",
      { rootFault: "query" },
      /root status could not be verified[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "termination failure",
      { rootFault: "terminate" },
      /job termination failed[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "assignment failure",
      { failAssign: true },
      /Browser failed to start.*assign_job[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "query failure",
      { failQuery: true },
      /Browser job status could not be verified.*synthetic query failure[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "missing tracking",
      { omitJob: true },
      /Browser job tracking was missing or incomplete[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "stale token",
      { staleToken: true },
      /Browser job status could not be verified.*stale or mismatched job token[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "early launcher exit",
      { earlyLauncherExit: true },
      /Browser job launcher exited unexpectedly \(code 9, signal none\)[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "failed job close",
      { failClose: true },
      /Browser job launcher did not exit during cleanup[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "deferred ready never confirms during abort",
      { deferReadyForever: true },
      /Browser launcher did not confirm startup state before cleanup[\s\S]*browser profile preserved/,
    );
    await runSyntheticCase(
      "deferred ready with late ack during abort cleans cleanly",
      { lateAckMs: 80, expectCleaned: true },
      /Browser test timed out or was cancelled/,
    );
    await runSyntheticCase(
      "confirmed not_spawned control cleans cleanly",
      { confirmedNotSpawned: true, expectCleaned: true },
      /Browser failed to start: ENOENT: synthetic missing browser/,
    );
  },
);
