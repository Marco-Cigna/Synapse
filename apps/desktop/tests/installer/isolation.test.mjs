import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import {
  assertNoExistingTargets,
  assertNotElevated,
  assertUninstallKeyRegistered,
  assertPostUninstallClean,
  buildHiddenHelperArgs,
  buildLockHelperSpec,
  createIsolatedWorkspace,
  createOps,
  createProcessTracker,
  createScenarioGate,
  deriveIdentity,
  exitManagedApp,
  extractUserDataDirArg,
  finishHiddenCommand,
  installerFilename,
  interpretRegistryCheck,
  isExactExecutablePath,
  isPathStrictlyInsideDir,
  knownFolderTargets,
  launchManagedApp,
  parseProcessQueryOutput,
  resolveRehearsalInputs,
  unixMsToFiletime,
  validateToken,
  verifyAndCleanup,
  verifyConfig,
  waitForLockReady,
  windowsPowerShellPath,
  writeVerifiedConfig,
} from "./isolation.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const PYTHON =
  process.env.SYNAPSE_PYTHON ||
  (existsSync(join(REPO_ROOT, ".venv/Scripts/python.exe"))
    ? join(REPO_ROOT, ".venv/Scripts/python.exe")
    : "python");

async function writeCleanSyntheticProfile(
  ebWebViewDir,
  { nonLocalUrl = null, signedIn = false, omitPreferences = false } = {},
) {
  await mkdir(join(ebWebViewDir, "Default", "Sync Data", "LevelDB"), {
    recursive: true,
  });
  await writeFile(
    join(ebWebViewDir, "Local State"),
    JSON.stringify({
      profile: { info_cache: { Default: { name: "Synthetic" } } },
    }),
  );
  if (!omitPreferences) {
    await writeFile(
      join(ebWebViewDir, "Default", "Preferences"),
      JSON.stringify({
        account_info: signedIn ? [{ email: "synthetic@example.invalid" }] : [],
      }),
    );
  }
  await writeFile(
    join(ebWebViewDir, "Default", "Sync Data", "LevelDB", "CURRENT"),
    "MANIFEST-000001\n",
  );
  const db = new DatabaseSync(join(ebWebViewDir, "Default", "History"));
  db.exec("CREATE TABLE urls (url TEXT);");
  db.exec(
    "INSERT INTO urls VALUES ('http://127.0.0.1:47613/'), ('about:blank');",
  );
  if (nonLocalUrl) {
    db.prepare("INSERT INTO urls VALUES (?)").run(nonLocalUrl);
  }
  db.close();
}

function createFakeHiddenSpawner({
  exitCode = 0,
  rootExited = true,
  activeProcesses = 0,
  uninstallActiveProcesses = 0,
  failStatus = false,
  failTerminate = false,
  throwOnTerminate = false,
  neverStart = false,
  hangClose = false,
  closeMode = "good",
  rootCreationTime = "133800000000000000",
  capturedRestart = null,
  waitCapturedResult = null,
  settlesAfter = 0,
  windows = 1,
  shows = [],
  onCommandLine,
  onEvent,
} = {}) {
  let pidSeq = 40000;
  return function spawnHidden(commandLine, { token, pages }) {
    onCommandLine?.(commandLine, pages);
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      onEvent?.({ type: "helper-kill", commandLine });
      if (!hangClose) {
        queueMicrotask(() => proc.emit("exit", 1));
      }
    };
    const pid = ++pidSeq;
    let stateRootExited = rootExited;
    const isUninstall = commandLine.includes("/DELETEAPPDATA");
    let stateActive = isUninstall ? uninstallActiveProcesses : activeProcesses;
    let statuses = 0;

    if (!neverStart) {
      queueMicrotask(() => {
        proc.stdout.write(
          JSON.stringify({
            event: "started",
            token,
            pid,
            creationTime: rootCreationTime,
            imagePath: "C:\\synthetic\\synapse.exe",
            jobAssigned: true,
            activeProcesses: 1,
          }) + "\n",
        );
        for (const texts of shows)
          proc.stdout.write(
            JSON.stringify({ event: "page", token, texts }) + "\n",
          );
        if (rootExited) {
          proc.stdout.write(
            JSON.stringify({
              event: "exited",
              token,
              pid,
              code: exitCode,
              activeProcesses: stateActive,
            }) + "\n",
          );
        }
      });
    }

    let buf = "";
    proc.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        onEvent?.({ type: "cmd", cmd: req.cmd, commandLine, req });
        if (req.cmd === "status") {
          if (settlesAfter && statuses++ === settlesAfter) stateActive = 0;
          proc.stdout.write(
            JSON.stringify(
              failStatus
                ? { id: req.id, ok: false, error: "synthetic status error" }
                : {
                    id: req.id,
                    ok: true,
                    token,
                    rootExited: stateRootExited,
                    exitCode: stateRootExited ? exitCode : null,
                    activeProcesses: stateActive,
                    processes:
                      stateActive > 0
                        ? [
                            {
                              pid,
                              creationTime: rootCreationTime,
                              imagePath: "C:\\synthetic\\synapse.exe",
                            },
                          ]
                        : [],
                  },
            ) + "\n",
          );
        } else if (req.cmd === "capture_restart") {
          const reply = capturedRestart
            ? {
                id: req.id,
                ok: true,
                token,
                found: true,
                inJob: true,
                handleInJobVerified: true,
                distinctFromOriginal: true,
                ...capturedRestart,
              }
            : { id: req.id, ok: true, token, found: false, inJob: false };
          proc.stdout.write(JSON.stringify(reply) + "\n");
        } else if (req.cmd === "wait_captured") {
          const reply = waitCapturedResult
            ? { id: req.id, ok: true, token, ...waitCapturedResult }
            : {
                id: req.id,
                ok: true,
                token,
                rootExited: stateRootExited,
                exited: true,
                exitCode: 0,
                activeProcesses: 0,
              };
          if (reply.exited && reply.activeProcesses === 0) {
            stateActive = 0;
          }
          proc.stdout.write(JSON.stringify(reply) + "\n");
        } else if (req.cmd === "close_windows") {
          proc.stdout.write(
            JSON.stringify({ id: req.id, ok: windows > 0, token }) + "\n",
          );
        } else if (req.cmd === "terminate") {
          if (throwOnTerminate) {
            proc.emit("error", Error("synthetic terminate pipe failure"));
            return;
          }
          if (!failTerminate) {
            stateRootExited = true;
            stateActive = 0;
          }
          proc.stdout.write(
            JSON.stringify({
              id: req.id,
              ok: !failTerminate,
              token,
              rootExited: stateRootExited,
              exitCode: stateRootExited ? 1 : null,
              activeProcesses: stateActive,
            }) + "\n",
          );
        } else if (req.cmd === "close") {
          const reply =
            JSON.stringify({
              id: req.id,
              ok: closeMode !== "negative",
              closing: closeMode !== "notClosing",
              token: closeMode === "wrongToken" ? "other" : token,
            }) + "\n";
          if (closeMode === "buffered") {
            proc.emit("exit", 0);
            setTimeout(() => proc.stdout.end(reply), 80);
            continue;
          }
          if (closeMode !== "missing") proc.stdout.write(reply);
          if (!hangClose) {
            queueMicrotask(() => {
              proc.stdout.end();
              if (closeMode === "signal") proc.emit("exit", null, "SIGTERM");
              else proc.emit("exit", closeMode === "failedExit" ? 1 : 0);
            });
          }
        }
      }
    });
    return proc;
  };
}

function createStrictTrackedSpawner({
  activeAfterTerminate = 0,
  neverReady = false,
  spawnFailed = false,
  onPostCloseCall,
} = {}) {
  const events = [];
  const spawner = (exe, args, { label } = {}) => {
    events.push({ type: "spawn", exe, args, label });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {
      events.push({ type: "kill", label });
      if (child.exitCode === null) {
        child.exitCode = 1;
        queueMicrotask(() => child.emit("exit", 1, null));
      }
    };
    let closed = false;
    const assertOpen = (method) => {
      if (closed) {
        onPostCloseCall?.(method);
        throw Error(`Post-close call to job.${method}() on ${label}`);
      }
    };
    child.ready = neverReady
      ? new Promise(() => {})
      : Promise.resolve(
          spawnFailed
            ? { spawned: false, err: "ENOENT" }
            : { spawned: true, pid: 55001 },
        );
    child.job = {
      get tracked() {
        return !closed;
      },
      async terminate() {
        assertOpen("terminate");
        events.push({ type: "job.terminate", label });
        if (child.exitCode === null) {
          child.exitCode = 1;
          queueMicrotask(() => child.emit("exit", 1, null));
        }
        return true;
      },
      async active() {
        assertOpen("active");
        events.push({ type: "job.active", label });
        return { ok: true, active: activeAfterTerminate };
      },
      async close() {
        assertOpen("close");
        events.push({ type: "job.close", label });
        closed = true;
      },
    };
    return child;
  };
  return { spawner, events };
}

function fakeKnownFolders(base) {
  return {
    local: join(base, "kf-local"),
    roaming: join(base, "kf-roaming"),
    desktop: join(base, "kf-desktop"),
    programs: join(base, "kf-programs"),
  };
}

test("only an acknowledged close and clean helper exit allow final removal", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-close-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const identity = deriveIdentity("babe1234");
  for (const closeMode of [
    "good",
    "buffered",
    "negative",
    "notClosing",
    "wrongToken",
    "missing",
    "failedExit",
    "signal",
  ]) {
    const workspace = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: { SystemRoot: "C:\\Windows", SystemDrive: "C:" },
    });
    await mkdir(workspace.home, { recursive: true });
    await writeFile(join(workspace.home, "uninstall.exe"), "synthetic");
    let removed = false;
    const ops = createOps({
      getKnownFolders: async () => fakeKnownFolders(base),
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({ closeMode }),
      removeTree: async () => {
        removed = true;
      },
    });
    const tracker = createProcessTracker({ workspace, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace,
      identity,
      ops,
      tracker,
      setupComplete: true,
      suiteFailed: false,
    });
    const clean = ["good", "buffered"].includes(closeMode);
    assert.equal(outcome.cleaned, clean, closeMode + outcome.reasons.join());
    assert.equal(outcome.retained, !clean);
    assert.equal(removed, clean);
    if (!clean)
      assert.match(
        outcome.reasons.join(),
        /close not acknowledged|helper exited abnormally/,
      );
  }
});

test("ending a program on purpose passes, and the last scenario may have uninstalled everything", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-end-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const identity = deriveIdentity("babe1234");
  for (const [problem, change, reason] of [
    ["", {}, null],
    ["not ended", { failTerminate: true }, /required forced stop/],
    ["program left", { uninstaller: true }, /uninstaller is still there/],
    ["entry left", { registered: true }, /verification failed.*uninstallKey/],
  ]) {
    const { uninstaller, registered, ...fake } = change;
    const workspace = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: { SystemRoot: "C:\\Windows", SystemDrive: "C:" },
    });
    await mkdir(workspace.home, { recursive: true });
    if (uninstaller)
      await writeFile(join(workspace.home, "uninstall.exe"), "synthetic");
    const commands = [];
    let removed = false;
    const ops = createOps({
      getKnownFolders: async () => fakeKnownFolders(base),
      registryKeyExists: async (key) =>
        Boolean(registered) && key === identity.uninstallKey,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        rootExited: false,
        activeProcesses: 1,
        onCommandLine: (line) => commands.push(line),
        ...fake,
      }),
      removeTree: async () => {
        removed = true;
      },
    });
    const tracker = createProcessTracker({ workspace, identity, ops });
    const update = await tracker.startHidden("setup.exe", { label: "Update" });
    if (fake.failTerminate)
      await assert.rejects(update.interrupt(), /could not be interrupted/);
    else assert.equal(await update.interrupt(), 1);
    assert.equal(
      tracker.forcedInterventions.length,
      fake.failTerminate ? 1 : 0,
    );
    const outcome = await verifyAndCleanup({
      workspace,
      identity,
      ops,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      uninstalled: true,
    });
    assert.equal(outcome.cleaned, !problem, problem + outcome.reasons.join());
    assert.equal(removed, !problem);
    assert.deepEqual(commands, ["setup.exe"]);
    if (problem) assert.match(outcome.reasons.join(), reason);
  }
});

test("an uninstaller may go on in a copy of itself, and its pages are reported", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-settle-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const identity = deriveIdentity("babe1234");
  const workspace = await createIsolatedWorkspace({
    baseDir: base,
    systemEnv: { SystemRoot: "C:\\Windows", SystemDrive: "C:" },
  });
  const shown = [["Welcome"], ["Ready", "*Replace it"]];
  const asked = [],
    seen = [];
  const ops = createOps({
    spawnHidden: createFakeHiddenSpawner({
      activeProcesses: 1,
      settlesAfter: 2,
      shows: shown,
      onCommandLine: (_, pages) => asked.push(pages),
    }),
  });
  const tracker = createProcessTracker({ workspace, identity, ops });
  const finish = (options) =>
    finishHiddenCommand(tracker, workspace.env, "uninstall.exe", options);
  const code = await finish({
    settleTimeoutMs: 5000,
    pages: ["Welcome", "Ready"],
    onPage: (texts) => seen.push(texts),
  });
  assert.equal(code, 0);
  assert.deepEqual([asked, seen], [[["Welcome", "Ready"]], shown]);
  assert.equal(tracker.sessions[0].verifiedClosed, true);
  await assert.rejects(finish(), /required forced stop/);
});

test("the app is closed through its window, and its browser may end a moment later", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-window-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  for (const [change, fault] of [
    [{ activeProcesses: 1, settlesAfter: 2 }, null],
    [{ windows: 0 }, /App\(shown\) has no window to close/],
  ]) {
    const cmds = [];
    const left = [];
    const workspace = await createIsolatedWorkspace({ baseDir: base });
    const tracker = createProcessTracker({
      workspace,
      identity: deriveIdentity("babe1234"),
      ops: createOps({
        spawnHidden: createFakeHiddenSpawner({
          ...change,
          onEvent: ({ cmd }) => cmds.push(cmd),
        }),
      }),
    });
    const app = await launchManagedApp({
      tracker,
      workspace,
      label: "shown",
      verifyConfigFn: async () => {},
      attach: async () => ({ leave: () => left.push(cmds.at(-1)) }),
    });
    if (fault) await assert.rejects(() => app.exit(), fault);
    else {
      await app.exit();
      assert.deepEqual(cmds, [
        "close_windows",
        ...["status", "status", "status"],
        "close",
      ]);
      assert.deepEqual(left, ["close_windows"]);
    }
    assert.equal(app.session.verifiedClosed, !fault);
    assert.equal(app.session.forcedTermination, Boolean(fault));
  }
});

test("the program folder has exactly the length that is asked for", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-length-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = async (homeLength) =>
    (
      await createIsolatedWorkspace({
        baseDir: base,
        systemEnv: { SystemRoot: "C:\\Windows", SystemDrive: "C:" },
        homeLength,
      })
    ).home;
  const shortest = (await home()).length;
  for (const length of [shortest, shortest + 1, shortest + 30])
    assert.equal((await home(length)).length, length);
  await assert.rejects(home(shortest - 1), /temporary folder is too long/);
});

test("the exact uninstall key appears only while installed", async () => {
  const identity = deriveIdentity("babe1234");
  for (const registration of [true, false, { ok: false, winerror: 5 }]) {
    const gate = createScenarioGate();
    const seen = [];
    let installed = false;
    const ops = {
      getKnownFolders: async () => fakeKnownFolders("synthetic"),
      pathExists: async () => false,
      registryValueExists: async () => false,
      registryKeyExists: async (key) => {
        if (key !== identity.uninstallKey) return false;
        seen.push(installed);
        return installed ? registration : false;
      },
    };
    await assertNoExistingTargets(identity, ops);
    installed = true;
    const setup = gate.run(
      {},
      async () => {
        await assertUninstallKeyRegistered(identity, ops);
        gate.markSetupComplete();
      },
      { needsSetup: false },
    );
    if (registration === true) {
      await setup;
      installed = false;
      await assertPostUninstallClean(identity, ops);
      assert.deepEqual(seen, [false, true, false]);
    } else {
      await assert.rejects(setup);
      assert.equal(gate.suiteFailed, true);
      assert.equal(gate.setupComplete, false);
      assert.deepEqual(seen, [false, true]);
    }
  }
});

test("real runner timeout blocks successors and late actions and retains teardown", async () => {
  const script = `
    import { test, after } from "node:test";
    import { setTimeout as delay } from "node:timers/promises";
    import {createScenarioGate,createProcessTracker,verifyAndCleanup} from ${JSON.stringify(new URL("./isolation.mjs", import.meta.url).href)};
    const gate=createScenarioGate();
    const workspace={verifyRoot:()=>true,createdProfiles:[]};
    const forbidden=()=>{console.log("UNSAFE");throw Error("unexpected dispatch")};
    const ops={spawnHidden:forbidden,spawnTracked:forbidden,removeTree:forbidden,getKnownFolders:async()=>({local:"L",roaming:"R",desktop:"D",programs:"P"}),pathExists:async()=>false};
    const tracker=createProcessTracker({workspace,ops,gate});
    test("normal", t=>gate.run(t,async()=>gate.markSetupComplete(),{needsSetup:false}));
    test("successor", t=>gate.run(t,async()=>console.log("normal successor")));
    test("intentional timeout",{timeout:30},t=>gate.run(t,async()=>{
      await delay(160);
      let blocked=0;
      for(const act of [()=>tracker.startHidden("install"),()=>tracker.spawnHelper("helper",[]),()=>tracker.markUpdateTriggered()]){
        try{await act();console.log("UNSAFE")}catch(e){if(/earlier failure/.test(e.message))blocked++}
      }
      console.log("late",t.signal.aborted,blocked);
    }));
    test("later",async t=>{
      try{await gate.run(t,forbidden)}catch(e){if(!/earlier failure/.test(e.message))throw e;}
    });
    after(async()=>{
      const result=await verifyAndCleanup({workspace,identity:{identifier:"fake",product:"fake"},tracker:{verifyAndStopOwned:async()=>({ok:true})},ops,setupComplete:gate.setupComplete,suiteFailed:gate.suiteFailed});
      console.log("retained",gate.suiteFailed,result.retained,result.reasons.some(r=>r.includes("Test failure")));
    });
  `;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  await assert.rejects(
    execFileAsync(
      process.execPath,
      ["--test-reporter=tap", "--input-type=module", "-e", script],
      { env, timeout: 10000 },
    ),
    (err) => {
      assert.equal(err.code, 1, err.stderr);
      assert.match(err.stdout, /normal successor/);
      assert.match(err.stdout, /not ok 3 - intentional timeout/);
      assert.match(err.stdout, /testTimeoutFailure/);
      assert.match(err.stdout, /ok 4 - later/);
      assert.match(err.stdout, /retained true true true/);
      assert.match(err.stdout, /late true 3/);
      assert.doesNotMatch(err.stdout, /UNSAFE/);
      return true;
    },
  );
});

test("TokenElevation preflight accepts standard user and rejects elevated or indeterminate tokens", async () => {
  const normalOps = createOps({
    queryTokenElevation: async () => ({ ok: true, elevated: false }),
  });
  const res = await assertNotElevated(normalOps);
  assert.equal(res.elevated, false);

  const elevatedOps = createOps({
    queryTokenElevation: async () => ({ ok: true, elevated: true }),
  });
  await assert.rejects(
    () => assertNotElevated(elevatedOps),
    /elevated Windows token/,
  );

  for (const [label, fn] of [
    [
      "query error",
      async () => ({ ok: false, elevated: null, error: "Access denied" }),
    ],
    ["null elevated", async () => ({ ok: true, elevated: null })],
    ["missing ok", async () => ({ elevated: false })],
    [
      "thrown error",
      async () => {
        throw Error("token api failure");
      },
    ],
  ]) {
    const unknownOps = createOps({ queryTokenElevation: fn });
    await assert.rejects(
      () => assertNotElevated(unknownOps),
      /indeterminate|unknown|failed/,
      label,
    );
  }
});

test("finish and app.exit record forced intervention before awaiting, reject immediately, and fail teardown even after zero active", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-forced-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const identity = deriveIdentity("face1234");
  const kf = fakeKnownFolders(base);
  for (const dir of Object.values(kf)) await mkdir(dir, { recursive: true });
  const hostEnv = { SystemRoot: "C:\\Windows", SystemDrive: "C:" };

  // 1. finishHiddenCommand: surviving child (active=1) followed by successful terminate (active=0) rejects and retains.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const hiddenCmds = [];
    let removeCalled = false;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      removeTree: async () => {
        removeCalled = true;
      },
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        activeProcesses: 1,
        uninstallActiveProcesses: 0,
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    await assert.rejects(
      () =>
        finishHiddenCommand(tracker, ws.env, '"fake-setup.exe" /S', {
          label: "Install(1.0.0)",
        }),
      /required forced stop/,
    );
    assert.equal(tracker.sessions[0].forcedTermination, true);
    assert.equal(tracker.sessions[0].verifiedClosed, false);
    assert.equal(tracker.sessions[0].containedClosed, true);
    assert.equal(tracker.forcedInterventions.length, 1);

    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(removeCalled, false);
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      false,
    );
    assert.match(outcome.reasons.join("; "), /required forced stop/);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 2. finishHiddenCommand: terminate throws -> intervention STILL recorded synchronously before awaiting, teardown retains.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        activeProcesses: 1,
        throwOnTerminate: true,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    await assert.rejects(
      () =>
        finishHiddenCommand(tracker, ws.env, '"fake-setup.exe" /S', {
          label: "Install(throw-term)",
        }),
      /required forced stop/,
    );
    assert.equal(tracker.sessions[0].forcedTermination, true);
    assert.equal(tracker.forcedInterventions.length, 1);
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 3. finishHiddenCommand: ordinary clean exit (code=0, rootExited=true, active=0) succeeds and cleans up.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        activeProcesses: 0,
        uninstallActiveProcesses: 0,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const code = await finishHiddenCommand(
      tracker,
      ws.env,
      '"fake-setup.exe" /S',
      {
        label: "Install(clean)",
      },
    );
    assert.equal(code, 0);
    assert.equal(tracker.sessions[0].verifiedClosed, true);
    assert.equal(tracker.sessions[0].forcedTermination, false);
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, true, outcome.reasons.join("; "));
    assert.equal(existsSync(ws.root), false);
  }

  // 4. launchManagedApp + app.exit(): surviving child (active=1) followed by successful terminate (active=0) rejects and retains.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const clockExe = join(ws.clockDir, "claude.exe");
    await writeFile(clockExe, "synthetic-clock");
    await writeVerifiedConfig(ws, clockExe);

    let removeCalled = false;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      removeTree: async () => {
        removeCalled = true;
      },
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        activeProcesses: 1,
        uninstallActiveProcesses: 0,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const app = await launchManagedApp({
      tracker,
      workspace: ws,
      clockExe,
      label: "surviving-child",
      settleTimeoutMs: 60,
      attach: async (profile) => {
        await writeCleanSyntheticProfile(profile.ebWebView);
        return { leave() {} };
      },
    });
    await assert.rejects(() => app.exit(), /required forced stop/);
    assert.equal(app.session.forcedTermination, true);
    assert.equal(app.session.verifiedClosed, false);
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(removeCalled, false);
    assert.match(outcome.reasons.join("; "), /required forced stop/);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 5. launchManagedApp + app.exit(): root never exits -> waitExit times out -> terminate empties job -> STILL rejects & retains.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const clockExe = join(ws.clockDir, "claude.exe");
    await writeFile(clockExe, "synthetic-clock");
    await writeVerifiedConfig(ws, clockExe);

    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        rootExited: false,
        activeProcesses: 1,
        uninstallActiveProcesses: 0,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const app = await launchManagedApp({
      tracker,
      workspace: ws,
      clockExe,
      label: "hung-root",
      waitTimeoutMs: 60,
      attach: async (profile) => {
        await writeCleanSyntheticProfile(profile.ebWebView);
        return { leave() {} };
      },
    });
    await assert.rejects(() => app.exit(), /did not exit within/);
    assert.equal(app.session.forcedTermination, true);
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 6. launchManagedApp + app.exit(): ordinary clean exit succeeds and cleans up cleanly.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const clockExe = join(ws.clockDir, "claude.exe");
    await writeFile(clockExe, "synthetic-clock");
    await writeVerifiedConfig(ws, clockExe);

    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        activeProcesses: 0,
        uninstallActiveProcesses: 0,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const app = await launchManagedApp({
      tracker,
      workspace: ws,
      clockExe,
      label: "clean-exit",
      attach: async (profile) => {
        await writeCleanSyntheticProfile(profile.ebWebView);
        return { leave() {} };
      },
    });
    await app.exit();
    assert.equal(app.session.verifiedClosed, true);
    assert.equal(app.session.forcedTermination, false);
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, true, outcome.reasons.join("; "));
    assert.equal(existsSync(ws.root), false);
  }

  // 7. launchManagedApp attach failure records forced intervention and retains.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const clockExe = join(ws.clockDir, "claude.exe");
    await writeFile(clockExe, "synthetic-clock");
    await writeVerifiedConfig(ws, clockExe);

    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        rootExited: false,
        activeProcesses: 1,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    await assert.rejects(
      () =>
        launchManagedApp({
          tracker,
          workspace: ws,
          clockExe,
          label: "attach-fail",
          attach: async () => {
            throw Error("CDP port missing");
          },
        }),
      /CDP port missing/,
    );
    assert.equal(tracker.sessions[0].forcedTermination, true);
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 8. exitManagedApp directly rejects forced intervention even with a bare session mock.
  {
    let forcedCount = 0;
    let markedCount = 0;
    const bareSession = {
      closeWindow: async () => {},
      forcedTermination: false,
      verifiedClosed: false,
      containedClosed: false,
      waitExit: async () => 0,
      status: async () => ({ ok: true, rootExited: true, activeProcesses: 1 }),
      terminate: async () => {
        forcedCount++;
        bareSession.forcedTermination = true;
        return { ok: true, rootExited: true, activeProcesses: 0 };
      },
      markVerifiedClosed: () => {
        markedCount++;
        bareSession.verifiedClosed = true;
      },
      markContainedClosed: () => {
        bareSession.containedClosed = true;
      },
      close: async () => {},
    };
    await assert.rejects(
      () =>
        exitManagedApp({
          app: { leave() {} },
          session: bareSession,
          label: "bare",
          settleTimeoutMs: 0,
        }),
      /required forced stop/,
    );
    assert.equal(forcedCount, 1);
    assert.equal(markedCount, 0);
  }
});

test("update restart proof requires held-handle job membership, post-trigger timestamp, private evidence and browser closure", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-upd-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const identity = deriveIdentity("cafe5678");
  const kf = fakeKnownFolders(base);
  for (const dir of Object.values(kf)) await mkdir(dir, { recursive: true });
  const targets = knownFolderTargets(identity, kf);
  const hostEnv = { SystemRoot: "C:\\Windows", SystemDrive: "C:" };
  const triggerMs = Date.now();
  const postTriggerFt = unixMsToFiletime(triggerMs + 500);
  const preTriggerFt = unixMsToFiletime(triggerMs - 1000);
  const rootFt = unixMsToFiletime(triggerMs - 5000);

  // 1. Normal standard-user in-job post-trigger restart with private portFile and held handle -> cleans up.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const profile = await ws.allocateBrowserProfile("update-injob");
    profile.launched = true;
    await writeCleanSyntheticProfile(profile.ebWebView);
    await writeFile(profile.portFile, "9222\n/devtools/browser/fake");

    const hiddenCmds = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        rootExited: true,
        activeProcesses: 1,
        uninstallActiveProcesses: 0,
        rootCreationTime: rootFt,
        capturedRestart: {
          pid: 45002,
          creationTime: postTriggerFt,
          imagePath: join(ws.home, "synapse.exe"),
          handleInJobVerified: true,
        },
        waitCapturedResult: {
          rootExited: true,
          exited: true,
          exitCode: 0,
          activeProcesses: 0,
        },
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const session = await tracker.startHidden(
      `"${join(ws.home, "synapse.exe")}"`,
      { label: "App(update)" },
    );
    const captured = await tracker.captureUpdateRestart({
      session,
      knownLocalIdDir: targets.localId,
      profile,
      notBeforeMs: triggerMs,
      timeoutMs: 1000,
    });
    assert.equal(captured.pid, 45002);
    const exitErrs = await tracker.confirmCapturedRestartExited(2000);
    assert.deepEqual(exitErrs, []);

    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, true, outcome.reasons.join("; "));
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      true,
    );
    assert.equal(existsSync(ws.root), false);
  }

  // 2. Missing restart: job shows no distinct post-trigger synapse.exe -> fails closed and retains everything.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const profile = await ws.allocateBrowserProfile("missing-restart");
    profile.launched = true;
    await writeCleanSyntheticProfile(profile.ebWebView);

    const hiddenCmds = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        rootExited: true,
        activeProcesses: 0,
        capturedRestart: null,
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const session = await tracker.startHidden(
      `"${join(ws.home, "synapse.exe")}"`,
      { label: "App(update-missing)" },
    );
    await assert.rejects(
      () =>
        tracker.captureUpdateRestart({
          session,
          knownLocalIdDir: targets.localId,
          notBeforeMs: triggerMs,
          timeoutMs: 200,
          pollMs: 50,
        }),
      /Missing update restart/,
    );
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: true,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.match(outcome.reasons.join("; "), /Missing update restart/);
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      false,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 3. Stale/pre-trigger candidate or unverified handleInJobVerified -> rejected even when helper claims found.
  for (const [label, extra] of [
    ["pre-trigger timestamp", { creationTime: preTriggerFt }],
    [
      "unverified job membership",
      { creationTime: postTriggerFt, handleInJobVerified: false },
    ],
  ]) {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        rootExited: true,
        activeProcesses: 0,
        rootCreationTime: rootFt,
        capturedRestart: {
          pid: 45011,
          imagePath: join(ws.home, "synapse.exe"),
          ...extra,
        },
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const session = await tracker.startHidden(
      `"${join(ws.home, "synapse.exe")}"`,
      { label: `App(${label})` },
    );
    await assert.rejects(
      () =>
        tracker.captureUpdateRestart({
          session,
          knownLocalIdDir: targets.localId,
          notBeforeMs: triggerMs,
          timeoutMs: 200,
        }),
      /held-handle job membership, post-trigger timestamp/,
      label,
    );
    await session.close();
    await rm(ws.root, { recursive: true, force: true });
  }

  // 4. Restart captured in-job, but browser stays active (activeProcesses: 1) -> fails closed and retains everything.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const profile = await ws.allocateBrowserProfile("browser-still-open");
    profile.launched = true;
    await writeCleanSyntheticProfile(profile.ebWebView);

    const hiddenCmds = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        rootExited: true,
        activeProcesses: 1,
        rootCreationTime: rootFt,
        capturedRestart: {
          pid: 45009,
          creationTime: postTriggerFt,
          imagePath: join(ws.home, "synapse.exe"),
          handleInJobVerified: true,
        },
        waitCapturedResult: {
          rootExited: true,
          exited: true,
          exitCode: 0,
          activeProcesses: 1,
        },
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const session = await tracker.startHidden(
      `"${join(ws.home, "synapse.exe")}"`,
      { label: "App(update-browser-open)" },
    );
    await tracker.captureUpdateRestart({
      session,
      knownLocalIdDir: targets.localId,
      notBeforeMs: triggerMs,
      timeoutMs: 500,
    });
    const exitErrs = await tracker.confirmCapturedRestartExited(500);
    assert.match(exitErrs.join("; "), /active process/);
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      false,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 5. Restart escapes non-breakaway job: fails closed and retains with ZERO unowned handle termination calls.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const profile = await ws.allocateBrowserProfile("update-escaped");
    profile.launched = true;
    await writeCleanSyntheticProfile(profile.ebWebView);

    const liveProcesses = [
      {
        pid: 46001,
        parentPid: 1000,
        name: "synapse.exe",
        executablePath: join(ws.home, "synapse.exe"),
        commandLine: `"${join(ws.home, "synapse.exe")}"`,
        creationTime: postTriggerFt,
        creationTimeMs: triggerMs + 500,
      },
    ];
    const terminatedPids = [];
    const hiddenCmds = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => liveProcesses,
      verifyHandleAction: async (req) => {
        terminatedPids.push(req.pid);
        return { ok: true, verified: true, exited: true };
      },
      spawnHidden: createFakeHiddenSpawner({
        rootExited: true,
        activeProcesses: 0,
        capturedRestart: null,
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const session = await tracker.startHidden(
      `"${join(ws.home, "synapse.exe")}"`,
      { label: "App(update-escaped)" },
    );
    await assert.rejects(
      () =>
        tracker.captureUpdateRestart({
          session,
          knownLocalIdDir: targets.localId,
          notBeforeMs: triggerMs,
          timeoutMs: 200,
          pollMs: 50,
        }),
      /escaped non-breakaway job/,
    );
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: true,
      restartNotBeforeMs: triggerMs,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.deepEqual(terminatedPids, []);
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      false,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 6. Preserved regression: teardown uninstaller exits code=0 with activeProcesses=1 -> refuses removeTree and retains.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const profile = await ws.allocateBrowserProfile("uninst-still-active");
    profile.launched = true;
    await writeCleanSyntheticProfile(profile.ebWebView);

    let removeCalled = false;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      removeTree: async () => {
        removeCalled = true;
      },
      spawnHidden: createFakeHiddenSpawner({
        rootExited: true,
        activeProcesses: 0,
        uninstallActiveProcesses: 1,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(removeCalled, false);
    assert.match(
      outcome.reasons.join("; "),
      /Teardown uninstall failed or unverified \(code=0, active=1\)/,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }
});

test("out-of-job observations never terminate unproven processes including exact path, older child, or argument-only match", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-esc-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const identity = deriveIdentity("deadbeef");
  const kf = fakeKnownFolders(base);
  for (const dir of Object.values(kf)) await mkdir(dir, { recursive: true });
  const targets = knownFolderTargets(identity, kf);
  const hostEnv = { SystemRoot: "C:\\Windows", SystemDrive: "C:" };

  // Case A: Exact path (31), child predating parent (32), and unrelated argument-only match (33) -> ZERO termination calls, fail and retain.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const profile = await ws.allocateBrowserProfile("unproven-control");
    profile.launched = true;
    await writeCleanSyntheticProfile(profile.ebWebView);

    const all = [
      {
        pid: 31,
        parentPid: 0,
        name: "synapse.exe",
        executablePath: join(ws.home, "synapse.exe"),
        commandLine: `"${join(ws.home, "synapse.exe")}"`,
        creationTime: "133800000000050000",
        creationTimeMs: 5000,
      },
      {
        pid: 32,
        parentPid: 31,
        name: "before-parent.exe",
        executablePath: "C:\\other\\before-parent.exe",
        commandLine: "before-parent.exe",
        creationTime: "133800000000040000",
        creationTimeMs: 4000,
      },
      {
        pid: 33,
        parentPid: 0,
        name: "unrelated.exe",
        executablePath: "C:\\other\\unrelated.exe",
        commandLine: `unrelated --user-data-dir="${profile.dir}"`,
        creationTime: "133800000000060000",
        creationTimeMs: 6000,
      },
    ];
    const actions = [];
    const hiddenCmds = [];
    let removeCalled = false;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => all,
      verifyHandleAction: async (req) => {
        actions.push(req.pid);
        return { ok: true, verified: true, exited: true };
      },
      removeTree: async () => {
        removeCalled = true;
      },
      spawnHidden: createFakeHiddenSpawner({
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      restartNotBeforeMs: 4900,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.deepEqual(actions, []);
    assert.equal(removeCalled, false);
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      false,
    );
    assert.match(outcome.reasons.join("; "), /Ambiguous ancestry: pid=32/);
    assert.match(outcome.reasons.join("; "), /outside non-breakaway job/);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // Case B: RunAsUser drops WEBVIEW2_USER_DATA_FOLDER -> EBWebView written in Known Folder -> refuse /DELETEAPPDATA and retain.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    await writeCleanSyntheticProfile(join(targets.localId, "EBWebView"));
    const hiddenCmds = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      false,
    );
    assert.equal(existsSync(ws.root), true);
    assert.equal(existsSync(join(targets.localId, "EBWebView")), true);
    await rm(targets.localId, { recursive: true, force: true });
    await rm(ws.root, { recursive: true, force: true });
  }

  // Case C: Out-of-job process lacks creationTime or predates trigger -> fails closed with ZERO termination calls.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    let handleCalls = 0;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [
        {
          pid: 8300,
          parentPid: 1000,
          name: "synapse.exe",
          executablePath: join(ws.home, "synapse.exe"),
          commandLine: `"${join(ws.home, "synapse.exe")}"`,
          creationTime: "",
          creationTimeMs: 25000,
        },
        {
          pid: 8301,
          parentPid: 1000,
          name: "synapse.exe",
          executablePath: join(ws.home, "synapse.exe"),
          commandLine: `"${join(ws.home, "synapse.exe")}"`,
          creationTime: "133800000000010000",
          creationTimeMs: 19999,
        },
      ],
      verifyHandleAction: async () => {
        handleCalls++;
        return { ok: true, verified: true, exited: true };
      },
      spawnHidden: createFakeHiddenSpawner(),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      restartNotBeforeMs: 20000,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(handleCalls, 0);
    assert.match(outcome.reasons.join("; "), /lacks creation time/);
    assert.match(outcome.reasons.join("; "), /Pre-trigger synapse.exe/);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }
});

test("teardown requires expected uninstaller, verifies postconditions before removeTree, and distinguishes missing from error in registry and CIM", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-post-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const identity = deriveIdentity("babe1234");
  const kf = fakeKnownFolders(base);
  for (const dir of Object.values(kf)) await mkdir(dir, { recursive: true });
  const hostEnv = { SystemRoot: "C:\\Windows", SystemDrive: "C:" };

  // 1. Missing final uninstaller -> fails closed and retains without calling removeTree.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    let removeCalled = false;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      removeTree: async () => {
        removeCalled = true;
      },
      spawnHidden: createFakeHiddenSpawner(),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(removeCalled, false);
    assert.match(
      outcome.reasons.join("; "),
      /Expected final uninstaller missing/,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 2. Post-uninstall leftover registry key fails BEFORE removeTree and retains workspace.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    let removeCalled = false;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async (k) => k === identity.uninstallKey,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      removeTree: async () => {
        removeCalled = true;
      },
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        uninstallActiveProcesses: 0,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(removeCalled, false);
    assert.match(
      outcome.reasons.join("; "),
      /Post-uninstall verification failed.*uninstallKey/,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 3. Registry access error ({ ok: false, error: 'Access denied' }) is distinct from absence ({ ok: true, exists: false }).
  assert.equal(
    interpretRegistryCheck({ ok: true, exists: false }, "HKCU\\Test"),
    false,
  );
  assert.equal(
    interpretRegistryCheck({ ok: true, exists: true }, "HKCU\\Test"),
    true,
  );
  assert.throws(
    () =>
      interpretRegistryCheck(
        { ok: false, exists: null, winerror: 5, error: "Access denied" },
        "HKCU\\Test",
      ),
    /Access denied/,
  );

  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    let removeCalled = false;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => ({
        ok: false,
        exists: null,
        winerror: 5,
        error: "Access denied",
      }),
      registryValueExists: async () => ({ ok: true, exists: false }),
      queryProcesses: async () => [],
      removeTree: async () => {
        removeCalled = true;
      },
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        uninstallActiveProcesses: 0,
      }),
    });
    await assert.rejects(
      () => assertNoExistingTargets(identity, ops),
      /Access denied/,
    );
    await assert.rejects(
      () => assertPostUninstallClean(identity, ops),
      /Access denied/,
    );
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(removeCalled, false);
    assert.match(outcome.reasons.join("; "), /Access denied/);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 4. CIM output validation rejects empty, malformed, zero-count, or count-mismatched payloads; CIM failure retains workspace.
  for (const bad of [
    "",
    "   ",
    "not-json",
    "[]",
    JSON.stringify({ ok: false, count: 1, processes: [{ pid: 1 }] }),
    JSON.stringify({ ok: true, count: 0, processes: [] }),
    JSON.stringify({ ok: true, count: 2, processes: [{ pid: 1 }] }),
    JSON.stringify({ ok: true, count: 1, processes: [{ name: "no-pid" }] }),
  ]) {
    assert.throws(
      () => parseProcessQueryOutput(bad),
      /Win32_Process inventory/,
    );
  }
  const validProcs = parseProcessQueryOutput(
    JSON.stringify({
      ok: true,
      count: 1,
      processes: [{ pid: 1234, parentPid: 1, name: "powershell.exe" }],
    }),
  );
  assert.equal(validProcs.length, 1);
  assert.equal(validProcs[0].pid, 1234);

  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    let removeCalled = false;
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => {
        throw Error("Get-CimInstance terminating failure");
      },
      removeTree: async () => {
        removeCalled = true;
      },
      spawnHidden: createFakeHiddenSpawner(),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(removeCalled, false);
    assert.match(
      outcome.reasons.join("; "),
      /Get-CimInstance terminating failure/,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }
});

test("tracked helpers retire once without post-close job calls, and lock helper uses absolute Windows PowerShell with verified readiness", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-hlp-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const identity = deriveIdentity("abcd5678");
  const kf = fakeKnownFolders(base);
  for (const dir of Object.values(kf)) await mkdir(dir, { recursive: true });
  const hostEnv = { SystemRoot: "C:\\Windows", SystemDrive: "C:" };

  // 1. Orderly spawnHelper -> terminateHelper -> verifyAndCleanup makes ZERO post-close job calls.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const postCloseCalls = [];
    const strict = createStrictTrackedSpawner({
      activeAfterTerminate: 0,
      onPostCloseCall: (m) => postCloseCalls.push(m),
    });
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnTracked: strict.spawner,
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        uninstallActiveProcesses: 0,
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const busy = await tracker.spawnHelper("python.exe", ["-c", "pass"], {
      label: "BusyPython",
    });
    await tracker.terminateHelper(busy, 2000);
    // Repeated terminateHelper on already-retired helper is a safe no-op.
    await tracker.terminateHelper(busy, 2000);
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.deepEqual(postCloseCalls, []);
    assert.equal(outcome.cleaned, true, outcome.reasons.join("; "));
    assert.equal(existsSync(ws.root), false);
  }

  // 2. Helper failing to empty job (active=1) closes once, rejects, and teardown retains without post-close calls.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const postCloseCalls = [];
    const strict = createStrictTrackedSpawner({
      activeAfterTerminate: 1,
      onPostCloseCall: (m) => postCloseCalls.push(m),
    });
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnTracked: strict.spawner,
      spawnHidden: createFakeHiddenSpawner(),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const helper = await tracker.spawnHelper("python.exe", ["-c", "pass"], {
      label: "BusyLeaker",
    });
    await assert.rejects(
      () => tracker.terminateHelper(helper, 2000),
      /did not empty \(active=1\)/,
    );
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.deepEqual(postCloseCalls, []);
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 3. buildLockHelperSpec uses absolute Windows PowerShell executable and terminating open error.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    const spec = buildLockHelperSpec(
      ws,
      join(ws.home, "engine/worker.py"),
      hostEnv,
    );
    assert.equal(
      spec.exe,
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    assert.equal(windowsPowerShellPath(hostEnv), spec.exe);
    assert.match(spec.args.join(" "), /\$ErrorActionPreference = 'Stop'/);
    assert.match(spec.args.join(" "), /WriteLine\('open'\)/);
    assert.equal(spec.options.env.NAME, join(ws.home, "engine/worker.py"));
    await rm(ws.root, { recursive: true, force: true });
  }

  // 4. waitForLockReady verifies exact "open" line and rejects errors, unexpected output, or premature exit.
  {
    const good = new EventEmitter();
    good.stdout = new PassThrough();
    good.stderr = new PassThrough();
    good.exitCode = null;
    good.signalCode = null;
    queueMicrotask(() => good.stdout.write("open\r\n"));
    await waitForLockReady(good, { expectedLine: "open", timeoutMs: 500 });

    const unexpected = new EventEmitter();
    unexpected.stdout = new PassThrough();
    unexpected.stderr = new PassThrough();
    unexpected.exitCode = null;
    unexpected.signalCode = null;
    queueMicrotask(() => unexpected.stdout.write("Exception calling Open\n"));
    await assert.rejects(
      () =>
        waitForLockReady(unexpected, { expectedLine: "open", timeoutMs: 500 }),
      /unexpected output/,
    );

    const exitedEarly = new EventEmitter();
    exitedEarly.stdout = new PassThrough();
    exitedEarly.stderr = new PassThrough();
    exitedEarly.exitCode = null;
    exitedEarly.signalCode = null;
    queueMicrotask(() => {
      exitedEarly.stderr.write("FileNotFoundException");
      exitedEarly.exitCode = 1;
      exitedEarly.emit("exit", 1, null);
    });
    await assert.rejects(
      () =>
        waitForLockReady(exitedEarly, { expectedLine: "open", timeoutMs: 500 }),
      /FileNotFoundException/,
    );
  }
});

test("startup timeouts register helpers before awaiting, close timeouts propagate uncertainty, and scenario gate halts destructive steps", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-tmo-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const identity = deriveIdentity("9876fedc");
  const kf = fakeKnownFolders(base);
  for (const dir of Object.values(kf)) await mkdir(dir, { recursive: true });
  const hostEnv = { SystemRoot: "C:\\Windows", SystemDrive: "C:" };

  // 1. startHidden timeout registers helper before awaiting, attempts stop/close, and teardown retains.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const events = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        neverStart: true,
        onEvent: (e) => events.push(e),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    await assert.rejects(
      () =>
        tracker.startHidden("late-helper.exe", {
          label: "LateHidden",
          startTimeoutMs: 60,
          closeTimeoutMs: 80,
        }),
      /failed to start within 60ms/,
    );
    assert.equal(tracker.sessions.length, 1);
    assert.equal(tracker.sessions[0].forcedTermination, true);
    assert.equal(
      events.some((e) => e.cmd === "close"),
      true,
    );
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 2. spawnHelper timeout registers child before awaiting, terminates/closes job, and teardown retains without post-close calls.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const postCloseCalls = [];
    const strict = createStrictTrackedSpawner({
      neverReady: true,
      onPostCloseCall: (m) => postCloseCalls.push(m),
    });
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnTracked: strict.spawner,
      spawnHidden: createFakeHiddenSpawner(),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    await assert.rejects(
      () =>
        tracker.spawnHelper("powershell.exe", ["-NoProfile"], {
          label: "LateLock",
          readyTimeoutMs: 60,
        }),
      /launcher failed to become ready/,
    );
    assert.equal(tracker.trackedChildren.length, 1);
    assert.equal(
      strict.events.some((e) => e.type === "job.close"),
      true,
    );
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.deepEqual(postCloseCalls, []);
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 3. session.close() exit timeout is NOT suppressed; propagates error and forces teardown retention.
  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const events = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        exitCode: 0,
        rootExited: true,
        activeProcesses: 0,
        hangClose: true,
        onEvent: (e) => events.push(e),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    await assert.rejects(
      () =>
        finishHiddenCommand(tracker, ws.env, '"fake.exe" /S', {
          label: "HungClose",
          closeTimeoutMs: 60,
        }),
      /helper did not exit within timeout/,
    );
    assert.equal(
      events.some((e) => e.type === "helper-kill"),
      true,
    );
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.match(
      outcome.reasons.join("; "),
      /helper did not exit within timeout/,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  // 4. createScenarioGate stops later destructive scenarios after any failure or cancellation.
  {
    const gate = createScenarioGate();
    let ran = [];
    await gate.run(
      {},
      async () => {
        ran.push("setup");
        gate.markSetupComplete();
      },
      { needsSetup: false },
    );
    await assert.rejects(
      () =>
        gate.run({}, async () => {
          ran.push("update");
          throw Error("restart proof failed");
        }),
      /restart proof failed/,
    );
    assert.equal(gate.suiteFailed, true);
    await assert.rejects(
      () =>
        gate.run({}, async () => {
          ran.push("downgrade");
        }),
      /Stopping remaining rehearsal scenarios/,
    );
    await assert.rejects(
      () =>
        gate.run({}, async () => {
          ran.push("uninstall");
        }),
      /Stopping remaining rehearsal scenarios/,
    );
    assert.deepEqual(ran, ["setup", "update"]);

    const cancelGate = createScenarioGate();
    cancelGate.markSetupComplete();
    const ac = new AbortController();
    ac.abort();
    let ranCancelled = false;
    await assert.rejects(
      () =>
        cancelGate.run({ signal: ac.signal }, async () => {
          ranCancelled = true;
        }),
      /cancellation/,
    );
    assert.equal(ranCancelled, false);
    assert.equal(cancelGate.suiteFailed, true);
  }
});

test("accented Zoë path round-trips cleanly over UTF-8 helper pipes including under cp1252 default", async () => {
  assert.deepEqual(buildHiddenHelperArgs(["--verify-handle"]).slice(0, 3), [
    "-I",
    "-X",
    "utf8",
  ]);
  assert.deepEqual(
    buildHiddenHelperArgs(["--token", "tok", "cmd"]).slice(0, 3),
    ["-I", "-X", "utf8"],
  );

  const script = `
import io, json, sys
sys.path.insert(0, r"${import.meta.dirname}")
import hidden

target = "C:\\\\synthetic\\\\Zo\\u00eb's PC\\\\Synapse\\\\synapse.exe"
trigger_ms = 1700000000000
orig_ft = str(hidden.unix_ms_to_filetime(trigger_ms - 5000))
new_ft = str(hidden.unix_ms_to_filetime(trigger_ms + 500))

class FakeBackend:
    def __init__(self):
        self.open_handles = set()
    def create_job(self): return 201
    def create_desktop(self, name): return 202
    def spawn_suspended(self, cmd, desk): return 1001, 1002, 1001
    def assign_job(self, job, proc): pass
    def resume_thread(self, thread): pass
    def query_job_active(self, job): return 0
    def query_job_pids(self, job): return [1001, 1009]
    def is_process_in_job(self, handle, job): return handle in (1001, 1009)
    def open_process(self, pid, access):
        self.open_handles.add(pid)
        return pid, 0
    def query_handle_identity(self, handle):
        if handle == 1001:
            return orig_ft, target
        return new_ft, target
    def wait_handle(self, handle, ms): return hidden.WAIT_OBJECT_0
    def get_exit_code(self, handle): return 0
    def terminate_job(self, job): pass
    def close_handle(self, handle): self.open_handles.discard(handle)
    def close_desktop(self, desk): pass

req_lines = (
    json.dumps({"id": 1, "token": "tokz", "cmd": "capture_restart", "expectedImagePath": target, "notBeforeMs": trigger_ms}, ensure_ascii=False) + "\\n"
    + json.dumps({"id": 2, "token": "tokz", "cmd": "close"}, ensure_ascii=False) + "\\n"
).encode("utf-8")
stdin_buf = io.BytesIO(req_lines)
stdout_buf = io.BytesIO()
hidden._run_session(target, "tokz", backend=FakeBackend(), stdin_stream=stdin_buf, stdout_stream=stdout_buf)
replies = [json.loads(line) for line in stdout_buf.getvalue().decode("utf-8").splitlines() if line.strip()]
cap = [r for r in replies if r.get("id") == 1][0]
assert cap["ok"] is True and cap["found"] is True and cap["handleInJobVerified"] is True
assert cap["imagePath"] == target
assert cap["pid"] == 1009
sys.stdout.buffer.write(b"UTF8_PIPE_OK\\n")
`;

  for (const modeArgs of [
    ["-I", "-X", "utf8", "-B", "-c", script],
    ["-I", "-X", "utf8=0", "-B", "-c", script],
  ]) {
    const { stdout } = await execFileAsync(PYTHON, modeArgs, {
      timeout: 15_000,
    });
    assert.match(stdout, /UTF8_PIPE_OK/);
  }
});

test("token validation and identity derivation fail closed on bad or absent inputs", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-tok-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  for (const bad of [
    undefined,
    null,
    "",
    "short",
    "a".repeat(17),
    "has_under",
    "HasUpper1",
    "has-dash1",
    "has.dot1",
    "has space",
    "../escape",
    "wild*card",
    "rehearsal",
  ]) {
    if (bad === "rehearsal") {
      const id = deriveIdentity(bad);
      assert.equal(id.product, "Synapse Rehearsal rehearsal");
      assert.equal(id.identifier, "app.synapse.rehearsal.rehearsal");
      continue;
    }
    assert.throws(() => validateToken(bad), /SYNAPSE_REHEARSAL_TOKEN/);
    assert.throws(() => deriveIdentity(bad), /SYNAPSE_REHEARSAL_TOKEN/);
  }

  const identity = deriveIdentity("a1b2c3d4");
  assert.equal(identity.product, "Synapse Rehearsal a1b2c3d4");
  assert.equal(identity.identifier, "app.synapse.rehearsal.a1b2c3d4");
  assert.equal(identity.product.includes("_"), false);
  assert.equal(
    installerFilename(identity, "1.0.0"),
    "Synapse Rehearsal a1b2c3d4_1.0.0_x64-setup.exe",
  );
  assert.equal(
    identity.uninstallKey,
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Synapse Rehearsal a1b2c3d4",
  );

  const src = join(base, "src");
  await mkdir(join(src, "1.0.0"), { recursive: true });
  await mkdir(join(src, "1.0.1"), { recursive: true });
  await writeFile(
    join(src, "1.0.0", "Synapse Rehearsal_1.0.0_x64-setup.exe"),
    "x",
  );
  await writeFile(
    join(src, "1.0.0", "Synapse Rehearsal_1.0.0_x64-setup.exe.sig"),
    "x",
  );
  await writeFile(join(src, "1.0.0", "latest.json"), "{}");

  await assert.rejects(
    () => resolveRehearsalInputs({ SYNAPSE_REHEARSAL: src }),
    /SYNAPSE_REHEARSAL_TOKEN/,
  );
  await assert.rejects(
    () =>
      resolveRehearsalInputs({
        SYNAPSE_REHEARSAL: src,
        SYNAPSE_REHEARSAL_TOKEN: "a1b2c3d4",
      }),
    /Missing rehearsal artifact/,
  );

  for (const ver of ["1.0.0", "1.0.1"]) {
    const exe = join(src, ver, installerFilename(identity, ver));
    await writeFile(exe, "exe");
    await writeFile(`${exe}.sig`, "sig");
    await writeFile(join(src, ver, "latest.json"), "{}");
  }
  const resolved = await resolveRehearsalInputs({
    SYNAPSE_REHEARSAL: src,
    SYNAPSE_REHEARSAL_TOKEN: "a1b2c3d4",
  });
  assert.equal(resolved.older, "1.0.0");
  assert.equal(resolved.newer, "1.0.1");
  assert.equal(resolved.identity.identifier, "app.synapse.rehearsal.a1b2c3d4");
});

test("preflight rejects every existing Known Folder, shortcut, or registry collision", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-col-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const identity = deriveIdentity("c0ffee12");
  const kf = fakeKnownFolders(base);
  for (const dir of Object.values(kf)) await mkdir(dir, { recursive: true });
  const targets = knownFolderTargets(identity, kf);

  const cleanOps = createOps({
    getKnownFolders: async () => kf,
    registryKeyExists: async () => false,
    registryValueExists: async () => false,
  });
  await assertNoExistingTargets(identity, cleanOps);

  for (const [label, targetPath] of Object.entries(targets)) {
    if (targetPath.endsWith(".lnk")) {
      await writeFile(targetPath, "lnk");
    } else {
      await mkdir(targetPath, { recursive: true });
    }
    await assert.rejects(
      () => assertNoExistingTargets(identity, cleanOps),
      new RegExp(label),
    );
    await rm(targetPath, { recursive: true, force: true });
  }

  for (const [regCase, overrides] of [
    [
      "uninstallKey",
      { registryKeyExists: async (k) => k === identity.uninstallKey },
    ],
    [
      "publisherKey",
      { registryKeyExists: async (k) => k === identity.publisherKey },
    ],
    [
      "runValue",
      {
        registryValueExists: async (k, v) =>
          k === identity.runKey && v === identity.product,
      },
    ],
  ]) {
    const collideOps = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      ...overrides,
    });
    await assert.rejects(
      () => assertNoExistingTargets(identity, collideOps),
      new RegExp(regCase),
    );
  }
});

test("exact executable boundaries reject sibling paths, production installs and old prefix defect", () => {
  const root = "C:\\synthetic\\synapse-install-abc123";
  const home = `${root}\\Zoë's PC\\Synapse`;
  const sibling = "C:\\synthetic\\synapse-install-abc123-other\\synapse.exe";
  const prod = "C:\\synthetic\\Local\\Synapse\\synapse.exe";
  const inside = `${home}\\synapse.exe`;

  const oldPrefixMatch = (exe, folder) => exe.startsWith(folder);
  assert.equal(oldPrefixMatch(sibling, root), true);

  assert.equal(isPathStrictlyInsideDir(sibling, root), false);
  assert.equal(isPathStrictlyInsideDir(prod, root), false);
  assert.equal(isPathStrictlyInsideDir(inside, root), true);
  assert.equal(isPathStrictlyInsideDir(inside, home), true);
  assert.equal(isExactExecutablePath(inside, `${home}\\synapse.exe`), true);
  assert.equal(isExactExecutablePath(sibling, `${home}\\synapse.exe`), false);
  assert.equal(isExactExecutablePath(prod, `${home}\\synapse.exe`), false);

  assert.equal(
    extractUserDataDirArg(
      'msedgewebview2.exe --type=gpu --user-data-dir="C:\\synthetic\\w\\b-1\\EBWebView" --lang=en',
    ),
    "C:\\synthetic\\w\\b-1\\EBWebView",
  );
  assert.equal(
    extractUserDataDirArg(
      "msedgewebview2.exe --user-data-dir=C:\\synthetic\\w\\b-2\\EBWebView --foo",
    ),
    "C:\\synthetic\\w\\b-2\\EBWebView",
  );
});

test("private workspace isolates user home, provider dirs, CUDA and verified config before prompt and after update", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-ws-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const fakeHostEnv = {
    SystemRoot: "C:\\Windows",
    SystemDrive: "C:",
    USERPROFILE: "C:\\SyntheticHost\\User",
    LOCALAPPDATA: "C:\\SyntheticHost\\User\\AppData\\Local",
    APPDATA: "C:\\SyntheticHost\\User\\AppData\\Roaming",
    TEMP: "C:\\SyntheticHost\\Temp",
    TMP: "C:\\SyntheticHost\\Temp",
    PATH: "C:\\SyntheticHost\\bin;C:\\Windows\\System32",
    TAURI_SIGNING_PRIVATE_KEY: "should-never-leak",
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "secret",
  };

  const ws = await createIsolatedWorkspace({
    baseDir: base,
    systemEnv: fakeHostEnv,
  });
  await mkdir(ws.home, { recursive: true });

  assert.equal(ws.env.USERPROFILE, ws.userHome);
  assert.equal(ws.env.LOCALAPPDATA, ws.localAppData);
  assert.equal(ws.env.APPDATA, ws.roamingAppData);
  assert.equal(ws.env.TEMP, ws.tempDir);
  assert.equal(ws.env.TMP, ws.tempDir);
  assert.equal(ws.env.CODEX_HOME, ws.codexHome);
  assert.equal(ws.env.CLAUDE_CONFIG_DIR, ws.claudeConfigDir);
  assert.equal(ws.env.PATH, "C:\\Windows\\System32");
  assert.equal("TAURI_SIGNING_PRIVATE_KEY" in ws.env, false);
  assert.equal("TAURI_SIGNING_PRIVATE_KEY_PASSWORD" in ws.env, false);
  assert.equal(existsSync(join(ws.userHome, ".local", "bin")), true);
  assert.equal(existsSync(join(ws.localAppData, "agy", "bin")), true);
  assert.equal(existsSync(join(ws.roamingAppData, "npm")), true);
  assert.equal(
    existsSync(join(ws.roamingAppData, "fnm", "aliases", "default")),
    true,
  );
  assert.equal(existsSync(ws.cudaDir), true);

  const clockExe = join(ws.clockDir, "claude.exe");
  await assert.rejects(() => verifyConfig(ws, clockExe), /missing/);
  await assert.rejects(() => writeVerifiedConfig(ws, clockExe), /ENOENT/);

  await writeFile(clockExe, "synthetic-clock-binary");
  const cfg = await writeVerifiedConfig(ws, clockExe);
  assert.equal(cfg.data, ws.dataDir);
  assert.equal(cfg.runtimes.cuda, ws.cudaDir);
  assert.equal(cfg.cli.claude, clockExe);
  assert.equal(isPathStrictlyInsideDir(cfg.cli.codex, ws.clockDir), true);
  assert.equal(isPathStrictlyInsideDir(cfg.cli.antigravity, ws.clockDir), true);

  for (const [label, broken] of [
    [
      "prod data",
      {
        ...cfg,
        data: "C:\\SyntheticHost\\User\\AppData\\Local\\app.synapse.workspace\\data",
      },
    ],
    ["missing cuda", { ...cfg, runtimes: {} }],
    ["missing codex override", { ...cfg, cli: { claude: clockExe } }],
    [
      "outside clock",
      { ...cfg, cli: { ...cfg.cli, claude: "C:\\SyntheticHost\\claude.exe" } },
    ],
  ]) {
    await writeFile(join(ws.home, "synapse.json"), JSON.stringify(broken));
    await assert.rejects(() => verifyConfig(ws, clockExe), Error, label);
  }

  await writeVerifiedConfig(ws, clockExe);
  await rm(clockExe);
  await assert.rejects(
    () => verifyConfig(ws, clockExe),
    /clock stand-in is missing/,
  );
});

test("missing sign-out proof, signed-in markers, non-local History, and partial setup retain workspace without /DELETEAPPDATA", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-prof-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const identity = deriveIdentity("feed1234");
  const kf = fakeKnownFolders(base);
  for (const dir of Object.values(kf)) await mkdir(dir, { recursive: true });
  const hostEnv = { SystemRoot: "C:\\Windows", SystemDrive: "C:" };

  for (const [label, opts, pattern] of [
    [
      "missing Preferences",
      { omitPreferences: true },
      /Missing Local State or Default\/Preferences/,
    ],
    ["signed-in account_info", { signedIn: true }, /account_info/],
    [
      "non-local History URL",
      { nonLocalUrl: "https://example.invalid/outside" },
      /History has 1 non-local URL/,
    ],
  ]) {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const profile = await ws.allocateBrowserProfile(label);
    profile.launched = true;
    await writeCleanSyntheticProfile(profile.ebWebView, opts);

    const hiddenCmds = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false, label);
    assert.equal(outcome.retained, true, label);
    assert.match(outcome.reasons.join("; "), pattern, label);
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      false,
      label,
    );
    assert.equal(existsSync(ws.root), true, label);
    await rm(ws.root, { recursive: true, force: true });
  }

  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const hiddenCmds = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      server: undefined,
      setupComplete: false,
      suiteFailed: true,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.match(outcome.reasons.join("; "), /Partial setup/);
    assert.equal(hiddenCmds.length, 0);
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }

  {
    const ws = await createIsolatedWorkspace({
      baseDir: base,
      systemEnv: hostEnv,
    });
    await mkdir(ws.home, { recursive: true });
    await writeFile(join(ws.home, "uninstall.exe"), "synthetic");
    const unused = await ws.allocateBrowserProfile("unused-dirty");
    await writeFile(join(unused.dir, "stray.dat"), "unexpected");
    const hiddenCmds = [];
    const ops = createOps({
      getKnownFolders: async () => kf,
      registryKeyExists: async () => false,
      registryValueExists: async () => false,
      queryProcesses: async () => [],
      spawnHidden: createFakeHiddenSpawner({
        rootExited: false,
        activeProcesses: 1,
        failTerminate: true,
        onCommandLine: (cmd) => hiddenCmds.push(cmd),
      }),
    });
    const tracker = createProcessTracker({ workspace: ws, identity, ops });
    await tracker.startHidden("synthetic.exe", { label: "StuckJob" });
    const outcome = await verifyAndCleanup({
      workspace: ws,
      identity,
      tracker,
      setupComplete: true,
      suiteFailed: false,
      ops,
    });
    assert.equal(outcome.cleaned, false);
    assert.equal(outcome.retained, true);
    assert.match(outcome.reasons.join("; "), /terminate unconfirmed/);
    assert.match(
      outcome.reasons.join("; "),
      /unexpected files in unused browser profile/,
    );
    assert.equal(
      hiddenCmds.some((c) => c.includes("/DELETEAPPDATA")),
      false,
    );
    assert.equal(existsSync(ws.root), true);
    await rm(ws.root, { recursive: true, force: true });
  }
});

test("Python rehearse.py and hidden.py offline helpers enforce isolation, held-handle membership, post-trigger capture and distinct registry errors", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "synapse-iso-py-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const script = `
import ctypes, json, os, sys, tempfile, threading
from pathlib import Path

sys.path.insert(0, r"${join(REPO_ROOT, "tools")}")
sys.path.insert(0, r"${import.meta.dirname}")
import rehearse
import hidden

base = Path(r"${base}")

# 1. Token validation & identity derivation
tok = rehearse.make_token()
assert len(tok) == 8 and "_" not in tok
ident = rehearse.rehearsal_identity(tok)
assert ident["product"] == f"Synapse Rehearsal {tok}"
assert ident["identifier"] == f"app.synapse.rehearsal.{tok}"
for bad in ("", "abc", "bad_tok1", "BadCase1", "bad-tok1", "../evil1"):
    try:
        rehearse.rehearsal_identity(bad)
        raise AssertionError(f"Expected rejection for {bad}")
    except ValueError:
        pass

# 2. Never wipe an earlier rehearsal output directory
work = base / "work"
prior = work / "rehearsal" / "1.0.0"
prior.mkdir(parents=True)
sentinel = prior / "kept.bin"
sentinel.write_text("prior-output", encoding="utf8")
out_dir = rehearse.allocate_output_dir(work, "a1b2c3d4")
assert out_dir == work / "rehearsal-a1b2c3d4"
assert sentinel.read_text(encoding="utf8") == "prior-output"
try:
    rehearse.allocate_output_dir(work, "a1b2c3d4")
    raise AssertionError("Expected FileExistsError on duplicate output dir")
except FileExistsError:
    pass

# 3. Preflight fails closed on existing Known Folder / registry targets
kf = {
    "local": base / "kf-l",
    "roaming": base / "kf-r",
    "desktop": base / "kf-d",
    "programs": base / "kf-p",
}
for p in kf.values():
    p.mkdir(parents=True)
id2 = rehearse.rehearsal_identity("beef1234")
rehearse.preflight_targets(
    id2,
    work / "rehearsal-beef1234",
    known_folders=kf,
    key_exists=lambda _k: False,
    value_exists=lambda _k, _v: False,
)
(kf["local"] / id2["identifier"]).mkdir()
try:
    rehearse.preflight_targets(
        id2,
        work / "rehearsal-beef1234",
        known_folders=kf,
        key_exists=lambda _k: False,
        value_exists=lambda _k, _v: False,
    )
    raise AssertionError("Expected collision error")
except RuntimeError as exc:
    assert "local_identifier" in str(exc)

# 4. Signing secrets stay out of test subprocesses and clean up on exception
fake_env = {"PATH": "C:\\\\Windows\\\\System32", "TAURI_SIGNING_PRIVATE_KEY": "secret"}
test_env = rehearse.build_test_env(fake_env, out_dir, "a1b2c3d4", "python.exe")
assert "TAURI_SIGNING_PRIVATE_KEY" not in test_env
assert test_env["SYNAPSE_REHEARSAL_TOKEN"] == "a1b2c3d4"

scoped = {"KEEP": "1"}
try:
    with rehearse.signing_environment("priv-key", "pw", environ=scoped):
        assert scoped["TAURI_SIGNING_PRIVATE_KEY"] == "priv-key"
        raise RuntimeError("boom")
except RuntimeError:
    pass
assert "TAURI_SIGNING_PRIVATE_KEY" not in scoped
assert "TAURI_SIGNING_PRIVATE_KEY_PASSWORD" not in scoped

# 5. hidden.py verify_and_act rejects PID reuse & sibling path without terminating
class FakeBackend:
    def __init__(self, ct, img):
        self.ct = ct
        self.img = img
        self.terminated = False
        self.closed = 0
        self.resumed = False
    def open_process(self, pid, access):
        return 101, 0
    def query_handle_identity(self, handle):
        return self.ct, self.img
    def wait_handle(self, handle, ms):
        return hidden.WAIT_OBJECT_0
    def terminate_process(self, handle):
        self.terminated = True
    def close_handle(self, handle):
        self.closed += 1
    def create_job(self):
        return 201
    def create_desktop(self, name):
        return 202
    def spawn_suspended(self, cmd, desk):
        return 203, 204, 9001
    def assign_job(self, job, proc):
        raise OSError("assign failed")
    def resume_thread(self, thread):
        self.resumed = True
    def query_job_active(self, job):
        return 0
    def close_desktop(self, desk):
        pass

b_reuse = FakeBackend("999999", r"C:\\run1\\Synapse\\synapse.exe")
r1 = hidden.verify_and_act({
    "action": "terminate",
    "pid": 500,
    "expectedCreationTime": "111111",
    "expectedImagePath": r"C:\\run1\\Synapse\\synapse.exe",
}, b_reuse)
assert not r1["ok"] and not b_reuse.terminated and b_reuse.closed == 1

b_sib = FakeBackend("111111", r"C:\\run1-other\\Synapse\\synapse.exe")
r2 = hidden.verify_and_act({
    "action": "terminate",
    "pid": 500,
    "expectedCreationTime": "111111",
    "allowedDirPrefix": r"C:\\run1",
}, b_sib)
assert not r2["ok"] and not b_sib.terminated and b_sib.closed == 1

b_ok = FakeBackend("111111", r"C:\\run1\\Synapse\\synapse.exe")
r3 = hidden.verify_and_act({
    "action": "terminate",
    "pid": 500,
    "expectedCreationTime": "111111",
    "expectedImagePath": r"C:\\run1\\Synapse\\synapse.exe",
}, b_ok)
assert r3["ok"] and r3["verified"] and r3["exited"] and b_ok.terminated and b_ok.closed == 1

# 6. hidden.py SessionController fails closed if job assignment fails (never resumes)
b_fail = FakeBackend("111111", r"C:\\run1\\Synapse\\synapse.exe")
ctrl = hidden.SessionController(b_fail, "fake.exe", "tok", lambda _m: None)
try:
    ctrl.start()
    raise AssertionError("Expected assign_job failure")
except OSError:
    pass
assert b_fail.terminated and not b_fail.resumed

# 7. Win32 ctypes structure sizes match 64-bit Windows ABI
if sys.platform == "win32" and ctypes.sizeof(ctypes.c_void_p) == 8:
    assert ctypes.sizeof(hidden.ExtendedLimitInfo) == 144
    assert ctypes.sizeof(hidden.BasicAccountingInfo) == 48
    assert ctypes.sizeof(hidden.Startup) == 104

# 8. TokenElevation checks in both rehearse.py and hidden.py (normal, elevated, indeterminate)
rehearse.assert_not_elevated(lambda: {"ok": True, "elevated": False})
for bad_probe in (
    lambda: {"ok": True, "elevated": True},
    lambda: {"ok": False, "elevated": None, "error": "denied"},
    lambda: {"ok": True, "elevated": None},
    lambda: (_ for _ in ()).throw(OSError("token failure")),
):
    try:
        rehearse.assert_not_elevated(bad_probe)
        raise AssertionError("Expected TokenElevation refusal")
    except RuntimeError:
        pass

class FakeElevBackend:
    def __init__(self, reply):
        self.reply = reply
    def query_token_elevation(self):
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply

assert hidden.check_token_elevation(FakeElevBackend({"ok": True, "elevated": False})) == {"ok": True, "elevated": False}
assert hidden.check_token_elevation(FakeElevBackend({"ok": True, "elevated": True})) == {"ok": True, "elevated": True}
assert hidden.check_token_elevation(FakeElevBackend({"ok": False, "elevated": None, "error": "err"}))["ok"] is False
assert hidden.check_token_elevation(FakeElevBackend({"ok": True, "elevated": None}))["ok"] is False
assert hidden.check_token_elevation(FakeElevBackend(OSError("boom")))["ok"] is False

# 9. hidden.py query_registry distinguishes missing from access denied
class FakeRegBackend:
    def key_exists(self, subkey):
        if "denied" in subkey:
            err = PermissionError("Access is denied")
            err.winerror = 5
            raise err
        return "present" in subkey
    def value_exists(self, subkey, name):
        if "denied" in name:
            err = PermissionError("Access is denied")
            err.winerror = 5
            raise err
        return "present" in name

rb_reg = FakeRegBackend()
assert hidden.query_registry({"hive": "HKCU", "subkey": "Software\\\\absent"}, rb_reg) == {"ok": True, "exists": False}
assert hidden.query_registry({"hive": "HKCU", "subkey": "Software\\\\present"}, rb_reg) == {"ok": True, "exists": True}
denied = hidden.query_registry({"hive": "HKCU", "subkey": "Software\\\\denied"}, rb_reg)
assert denied["ok"] is False and denied["exists"] is None and denied["winerror"] == 5
denied_v = hidden.query_registry({"hive": "HKCU", "subkey": "Software\\\\x", "valueName": "denied"}, rb_reg)
assert denied_v["ok"] is False and denied_v["exists"] is None and denied_v["winerror"] == 5

# 10. hidden.py capture_restart rechecks is_process_in_job on held handle and rejects pre-trigger candidates
trigger_ms = 1700000000000
orig_ft = str(hidden.unix_ms_to_filetime(trigger_ms - 5000))
pre_ft = str(hidden.unix_ms_to_filetime(trigger_ms - 1000))
post_ft = str(hidden.unix_ms_to_filetime(trigger_ms + 500))

class FakeRestartBackend:
    def __init__(self, job_pids, in_job_set, identities):
        self.job_pids = list(job_pids)
        self.in_job_set = set(in_job_set)
        self.identities = dict(identities)
        self.open_handles = set()
        self.active = 0
    def create_job(self): return 201
    def create_desktop(self, name): return 202
    def spawn_suspended(self, cmd, desk): return 9001, 204, 9001
    def assign_job(self, job, proc): pass
    def resume_thread(self, thread): pass
    def query_job_active(self, job): return self.active
    def query_job_pids(self, job): return list(self.job_pids)
    def is_process_in_job(self, handle, job): return handle in self.in_job_set
    def open_process(self, pid, access):
        self.open_handles.add(pid)
        return pid, 0
    def query_handle_identity(self, handle): return self.identities[handle]
    def wait_handle(self, handle, ms): return hidden.WAIT_OBJECT_0
    def get_exit_code(self, handle): return 0
    def terminate_job(self, job): self.active = 0
    def close_handle(self, handle): self.open_handles.discard(handle)
    def close_desktop(self, desk): pass

# 10a. Snapshot contains PID 9003, but held-handle IsProcessInJob returns False (reused PID outside job) -> NOT captured & handle closed.
rb_out = FakeRestartBackend(
    [9001, 9003],
    {9001},
    {
        9001: (orig_ft, r"C:\\run1\\Synapse\\synapse.exe"),
        9003: (post_ft, r"C:\\run1\\Synapse\\synapse.exe"),
    },
)
rc_out = hidden.SessionController(rb_out, "synapse.exe", "tok1", lambda _m: None)
rc_out.start()
cap_out = rc_out.handle_command({
    "id": 1,
    "token": "tok1",
    "cmd": "capture_restart",
    "expectedImagePath": r"C:\\run1\\Synapse\\synapse.exe",
    "notBeforeMs": trigger_ms,
})
assert cap_out["ok"] is True and cap_out["found"] is False and 9003 not in rb_out.open_handles
rc_out.cleanup()

# 10b. Candidate in job predates trigger (pre_ft < trigger_ms) -> REJECTED & handle closed.
rb_pre = FakeRestartBackend(
    [9001, 9004],
    {9001, 9004},
    {
        9001: (orig_ft, r"C:\\run1\\Synapse\\synapse.exe"),
        9004: (pre_ft, r"C:\\run1\\Synapse\\synapse.exe"),
    },
)
rc_pre = hidden.SessionController(rb_pre, "synapse.exe", "tok1", lambda _m: None)
rc_pre.start()
cap_pre = rc_pre.handle_command({
    "id": 1,
    "token": "tok1",
    "cmd": "capture_restart",
    "expectedImagePath": r"C:\\run1\\Synapse\\synapse.exe",
    "notBeforeMs": trigger_ms,
})
assert cap_pre["ok"] is False and cap_pre["found"] is False and "pre-trigger" in cap_pre["error"]
assert 9004 not in rb_pre.open_handles
rc_pre.cleanup()

# 10c. Valid post-trigger candidate in job -> accepted with handleInJobVerified=True and held until cleanup.
rb_ok = FakeRestartBackend(
    [9001, 9002, 9003],
    {9001, 9002, 9003},
    {
        9001: (orig_ft, r"C:\\run1\\Synapse\\synapse.exe"),
        9002: (post_ft, r"C:\\run1-other\\Synapse\\synapse.exe"),
        9003: (post_ft, r"C:\\run1\\Synapse\\synapse.exe"),
    },
)
rc = hidden.SessionController(rb_ok, "synapse.exe", "tok1", lambda _m: None)
rc.start()
rc.root_exited = True
cap = rc.handle_command({
    "id": 1,
    "token": "tok1",
    "cmd": "capture_restart",
    "expectedImagePath": r"C:\\run1\\Synapse\\synapse.exe",
    "notBeforeMs": trigger_ms,
})
assert cap["ok"] and cap["found"] and cap["inJob"] and cap["handleInJobVerified"] and cap["distinctFromOriginal"]
assert cap["pid"] == 9003 and cap["creationTime"] == post_ft
assert 9003 in rb_ok.open_handles and 9002 not in rb_ok.open_handles
wc = rc.handle_command({
    "id": 2,
    "token": "tok1",
    "cmd": "wait_captured",
    "pid": 9003,
    "creationTime": post_ft,
    "timeoutMs": 1000,
})
assert wc["ok"] and wc["exited"] and wc["rootExited"] and wc["activeProcesses"] == 0
rc.cleanup()
assert 9003 not in rb_ok.open_handles

# 11. hidden.py selects the button of an expected page only, and ends the installer on any other
class FakePagesBackend:
    def __init__(self, pages):
        self.pages = list(pages)
        self.pressed = []
        self.ended = None
    def use_desktop(self, desktop): pass
    def wait_handle(self, handle, ms):
        going_on = self.pages and self.ended is None
        return hidden.WAIT_TIMEOUT if going_on else hidden.WAIT_OBJECT_0
    def next_page(self, desktop, last):
        page = self.pages.pop(0)
        return [(1, text) for text in page], (page[0],)
    def press(self, button): self.pressed.append(button)
    def terminate_job(self, job, code): self.ended = code

def follow(expected):
    said = []
    pages = FakePagesBackend([["Welcome", ""], ["Ready", "*Replace it"]])
    hidden.SessionController(pages, "setup.exe", "tok", said.append).follow_pages(expected)
    assert all(m["event"] == "page" and m["token"] == "tok" for m in said)
    assert [m["texts"] for m in said] == [["Welcome"], ["Ready", "*Replace it"]]
    return pages.pressed, pages.ended

assert follow(["Welcome", "Ready"]) == (["Welcome", "Ready"], None)
assert follow(["Welcome", "Other"]) == (["Welcome"], hidden.UNEXPECTED_PAGE)
assert follow(["Welcome"]) == (["Welcome"], hidden.UNEXPECTED_PAGE)
assert follow([]) == ([], None)

# 12. hidden.py closes the windows of the program itself, on their desktop
class FakeWindowsBackend:
    def __init__(self, count): self.count, self.calls = count, []
    def use_desktop(self, desktop): self.calls.append(("use", desktop, threading.get_ident()))
    def close_windows(self, desktop, pid):
        self.calls.append(("close", desktop, threading.get_ident(), pid))
        return self.count

for count in 1, 0:
    windows = FakeWindowsBackend(count)
    controller = hidden.SessionController(windows, "app.exe", "tok", None)
    controller.desktop, controller.pid = "hidden", 41
    reply = controller.handle_command({"id": 5, "token": "tok", "cmd": "close_windows"})
    assert reply == {"id": 5, "ok": count > 0, "token": "tok", "closed": count}
    (_, *using), (_, *closing, pid) = windows.calls
    assert using == closing and using[0] == "hidden" and pid == 41
    assert using[1] != threading.get_ident()

started = []
hidden._run_session = lambda *args, **options: started.append((*args, options["pages"]))
hidden.main(["--token", "tok", "--pages", json.dumps(["Ready"]), "setup.exe"])
hidden.main(["--token", "tok", "setup.exe"])
assert started == [("setup.exe", "tok", ["Ready"]), ("setup.exe", "tok", None)]

print("PY_ISOLATION_OK")
`;

  const { stdout } = await execFileAsync(
    PYTHON,
    ["-I", "-X", "utf8", "-B", "-c", script],
    {
      timeout: 15_000,
    },
  );
  assert.match(stdout, /PY_ISOLATION_OK/);
});

test("installer.test.mjs preserves every scenario, uses safe caller paths and absolute Windows helpers", async () => {
  const source = await readFile(
    join(import.meta.dirname, "installer.test.mjs"),
    "utf8",
  );
  const expectedScenarios = [
    "a new PC needs nothing but the installer",
    "a reply is on screen soon after the CLI wrote it",
    "an update installs from inside the app",
    "going back keeps the data, even while the app is open",
    "clicking through replaces the other version in place",
    "nothing else changes the installation while a setup is open",
    "an update that cannot finish leaves the old version working",
    "a repair leaves unrelated backups alone",
    "a folder of something else is left alone",
    "conversations in the engine folder are not deleted",
    "uninstalling removes everything except your data",
  ];
  for (const name of expectedScenarios) {
    assert.equal(
      source.includes(`"${name}"`),
      true,
      `Missing scenario: ${name}`,
    );
  }
  assert.match(source, /finishHiddenCommand\(/);
  assert.match(source, /launchManagedApp\(/);
  assert.match(source, /buildLockHelperSpec\(/);
  assert.match(source, /waitForLockReady\(/);
  assert.match(source, /createScenarioGate\(/);
  assert.match(source, /system32Exe\("icacls\.exe"\)/);
  assert.doesNotMatch(source, /"powershell\.exe"/i);
  assert.doesNotMatch(source, /markVerifiedClosed/);
  assert.doesNotMatch(source, /Stop-Process/i);
  assert.doesNotMatch(source, /\$env:FOLDER\*/);
  assert.doesNotMatch(source, /"Synapse Rehearsal"/);
  assert.doesNotMatch(source, /while\s*\(\s*\/installer\/\.test/);
});
