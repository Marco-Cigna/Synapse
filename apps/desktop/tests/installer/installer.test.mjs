/** Uses the installers made by tools/rehearse.py like someone on a new PC would. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { clock, delays } from "../ui/clock.mjs";
import { connect, drive } from "../ui/harness.mjs";
import {
  assertNoExistingTargets,
  assertNotElevated,
  assertUninstallKeyRegistered,
  buildLockHelperSpec,
  createIsolatedWorkspace,
  createOps,
  createProcessTracker,
  createScenarioGate,
  finishHiddenCommand,
  installerFilename,
  interpretRegistryCheck,
  isExactExecutablePath,
  isPathStrictlyInsideDir,
  launchManagedApp,
  raceTimeout,
  resolveRehearsalInputs,
  system32Exe,
  verifyAndCleanup,
  verifyConfig,
  waitForLockReady,
  writeVerifiedConfig,
} from "./isolation.mjs";

const execute = promisify(execFile);
function run(...args) {
  gate.assertActive();
  return execute(...args);
}
const ops = createOps();
const gate = createScenarioGate();

let inputs;
let workspace;
let tracker;
let server;
let clockExe;
let restartNotBeforeMs = 0;
const answer = { status: 200 };

function finish(line, { label = "Installer", timeoutMs = 120_000 } = {}) {
  return finishHiddenCommand(tracker, workspace.env, line, {
    label,
    timeoutMs,
  });
}

const install = (version, target = workspace.home) => {
  const exe = join(
    inputs.source,
    version,
    installerFilename(inputs.identity, version),
  );
  return finish(`"${exe}" /S /NS /D=${target}`, {
    label: `Install(${version})`,
    timeoutMs: 120_000,
  });
};

async function runningInWorkspace() {
  gate.assertActive();
  const procs = await ops.queryProcesses();
  return procs
    .filter((p) => isPathStrictlyInsideDir(p.executablePath, workspace.root))
    .map((p) => p.name);
}

/** The page of the running app. */
async function attach(profileRecord, seconds = 30) {
  const cdp = await connect(profileRecord.ebWebView, seconds);
  let page;
  for (let tries = 0; !page && tries < 100; tries++) {
    const { targetInfos } = await cdp.send("Target.getTargets");
    page = targetInfos.find((x) => x.type === "page" && /tauri/.test(x.url));
    if (!page) await sleep(100);
  }
  if (!page) {
    cdp.close();
    throw Error("Tauri page target did not appear");
  }
  const { sessionId } = await cdp.send("Target.attachToTarget", {
    targetId: page.targetId,
    flatten: true,
  });
  const app = drive((method, params) => {
    gate.assertActive();
    return cdp.send(method, params, sessionId);
  });
  await app.until(() => document.querySelector(".shell"));
  app.leave = cdp.close;
  app.closeGraceful = async () => {
    await app.run(() => window.close()).catch(() => {});
    await cdp.closeBrowser(2000).catch(() => {});
    cdp.close();
  };
  return app;
}

function launch(label) {
  return launchManagedApp({
    tracker,
    gate,
    workspace,
    clockExe,
    label,
    attach,
  });
}

async function version(app) {
  await app.click("Settings");
  await app.click("About & updates");
  return app.until(
    () =>
      document
        .querySelector("details[open] .about strong")
        ?.innerText.match(/^Synapse (\d\S*)$/)?.[1],
  );
}

const says = (text) => document.body.innerText.includes(text);
const kept = () =>
  [...document.querySelectorAll(".chatrow")].some((x) =>
    x.innerText.includes("Is this kept?"),
  );

function guardedTest(name, options, fn, { needsSetup = true } = {}) {
  test(name, options, (t) => gate.run(t, fn, { needsSetup }));
}

before(async () => {
  try {
    inputs = await resolveRehearsalInputs(process.env);
    await assertNotElevated(ops);
    await assertNoExistingTargets(inputs.identity, ops);
    workspace = await createIsolatedWorkspace({ systemEnv: process.env });
    tracker = createProcessTracker({
      gate,
      workspace,
      identity: inputs.identity,
      ops,
    });
    server = createServer((req, reply) => {
      reply.writeHead(answer.status);
      reply.end(
        req.url === "/latest.json"
          ? JSON.stringify(answer.latest)
          : answer.setup,
      );
    }).listen(47613, "127.0.0.1");
    await raceTimeout(
      new Promise((res, rej) => {
        server.once("listening", res);
        server.once("error", rej);
      }),
      5000,
      "Update server failed to listen on 127.0.0.1:47613",
    );
  } catch (err) {
    gate.markFailed(err?.message || String(err));
    throw err;
  }
});

after(async () => {
  if (!workspace || !tracker || !inputs) {
    if (server) {
      server.close();
      server.closeAllConnections?.();
    }
    return;
  }
  const outcome = await verifyAndCleanup({
    workspace,
    identity: inputs.identity,
    tracker,
    server,
    setupComplete: gate.setupComplete,
    suiteFailed: gate.suiteFailed,
    restartNotBeforeMs,
    ops,
  });
  if (!outcome.cleaned && !gate.suiteFailed) {
    throw Error(
      `Rehearsal teardown retained folder: ${outcome.reasons.join("; ")}`,
    );
  }
});

guardedTest(
  "a new PC needs nothing but the installer",
  { timeout: 180_000 },
  async () => {
    assert.equal(await install(inputs.older), 0);
    gate.assertActive();
    await assertUninstallKeyRegistered(inputs.identity, ops);
    gate.assertActive();
    clockExe = await clock(workspace.clockDir);
    gate.assertActive();
    await writeVerifiedConfig(workspace, clockExe);
    const app = await launch("initial");
    try {
      assert.match(await app.text(), /Choose a GGUF model file/);
      await app.message("Is this kept?");
      await app.until(() => document.querySelector(".amber[role=status]"));
      assert.equal(await version(app), inputs.older);
      assert.ok(await app.run(says, "Third-party notices"));
    } finally {
      await app.exit();
    }
    assert.deepEqual(await runningInWorkspace(), []);
    const python = join(workspace.home, "engine/python/python.exe");
    const code = `import sys; sys.path.insert(0, r"${join(workspace.home, "engine")}")
import worker, workflow; workflow.graph()`;
    await run(python, ["-I", "-X", "utf8", "-c", code], {
      env: workspace.env,
      timeout: 30_000,
    });
    const llama = join(
      workspace.home,
      "engine/runtime/vulkan/llama-server.exe",
    );
    assert.match(
      (await run(llama, ["--version"], { env: workspace.env, timeout: 15_000 }))
        .stderr,
      /version/,
    );
    gate.markSetupComplete();
  },
  { needsSetup: false },
);

guardedTest(
  "a reply is on screen soon after the CLI wrote it",
  { timeout: 120_000 },
  async (t) => {
    await verifyConfig(workspace, clockExe);
    const app = await launch("clock");
    try {
      await delays(t, app);
    } finally {
      await app.exit();
    }
  },
);

guardedTest(
  "an update installs from inside the app",
  { timeout: 240_000 },
  async (t) => {
    await verifyConfig(workspace, clockExe);
    gate.assertActive();
    await writeFile(join(workspace.home, "engine/left_behind.py"), "");
    const latest = JSON.parse(
        await readFile(
          join(inputs.source, inputs.newer, "latest.json"),
          "utf8",
        ),
      ),
      setup = await readFile(
        join(
          inputs.source,
          inputs.newer,
          installerFilename(inputs.identity, inputs.newer),
        ),
      ),
      offer = (change = {}, bytes = setup) => {
        const [platform] = Object.values(latest.platforms);
        platform.url = "http://127.0.0.1:47613/setup.exe";
        answer.latest = { ...latest, ...change };
        answer.setup = bytes;
      };
    const app = await launch("update");
    let appLeft = false;
    try {
      await version(app);

      answer.status = 404;
      await app.click("Check for updates");
      await app.until(says, "The check for updates failed.");
      answer.status = 200;
      offer({ version: inputs.older });
      await app.click("Check for updates");
      await app.until(says, "You have the newest version.");

      const damaged = Buffer.from(setup);
      damaged[damaged.length - 5000] ^= 1;
      for (const [change, bytes] of [[{}, damaged], [{ version: "1.0.9" }]]) {
        offer(change, bytes);
        await app.click("Check for updates");
        await app.click("Download");
        await app.until(says, "The download failed.");
        assert.equal(await app.run(says, "Close and update"), false);
        await app.run(() => location.reload());
        await app.until(() => document.querySelector(".shell"));
        await version(app);
      }

      offer({ notes: "What is new" });
      await app.click("Check for updates");
      await app.until(says, "What is new");
      await app.click("Download");
      await app.until(says, "is ready");
      gate.assertActive();
      await rm(app.profile.portFile, { force: true });
      restartNotBeforeMs = Date.now();
      tracker.markUpdateTriggered();
      await app.click("Close and update");
      app.leave();
      appLeft = true;
    } finally {
      if (!appLeft) app.leave();
    }

    const began = Date.now();
    gate.assertActive();
    const folders = await ops.getKnownFolders();
    const knownLocalIdDir = join(folders.local, inputs.identity.identifier);
    let updated;
    try {
      gate.assertActive();
      updated = await attach(app.profile, 90);
    } catch (err) {
      gate.assertActive();
      const escaped = await tracker.discoverEscapedRestart({
        notBeforeMs: restartNotBeforeMs,
        knownLocalIdDir,
      });
      throw Error(
        `Updated app did not reattach (${err.message}; escapedRoots=${escaped.roots.length}, envLoss=${escaped.runAsUserEnvLoss})`,
      );
    }
    try {
      t.diagnostic(`Back after ${Math.round((Date.now() - began) / 1000)} s`);
      await verifyConfig(workspace, clockExe);
      gate.assertActive();
      await tracker.captureUpdateRestart({
        session: app.session,
        knownLocalIdDir,
        profile: app.profile,
        notBeforeMs: restartNotBeforeMs,
      });
      assert.ok(await updated.run(kept));
      assert.equal(await version(updated), inputs.newer);

      const installerDeadline = Date.now() + 60_000;
      while (Date.now() < installerDeadline) {
        const active = await runningInWorkspace();
        if (!active.some((name) => /installer/i.test(name))) break;
        await sleep(500);
      }
      assert.equal(
        (await runningInWorkspace()).some((name) => /installer/i.test(name)),
        false,
        "Updater installer did not finish within 60s",
      );

      const names = await readdir(join(workspace.home, "engine"));
      assert.ok(
        names.includes("worker.py") && !names.includes("left_behind.py"),
      );
      assert.deepEqual((await readdir(workspace.home)).sort(), [
        "engine",
        "synapse.exe",
        "synapse.json",
        "uninstall.exe",
      ]);
    } finally {
      updated.leave();
    }
    await app.session.waitExit(30_000);
  },
);

guardedTest(
  "going back keeps the data, even while the app is open",
  { timeout: 180_000 },
  async () => {
    await verifyConfig(workspace, clockExe);
    const busy = await tracker.spawnHelper(
      join(workspace.home, "engine/python/python.exe"),
      ["-c", "import time; time.sleep(90)"],
      { label: "BusyPython", env: workspace.env },
    );
    try {
      const codes = await Promise.all([
        install(inputs.older),
        install(inputs.older),
      ]);
      assert.deepEqual(codes.sort(), [0, 2]);
      assert.equal(busy.exitCode, null);
    } finally {
      await tracker.terminateHelper(busy, 8000);
    }
    gate.assertActive();
    const capturedErrors = await tracker.confirmCapturedRestartExited(8000);
    assert.deepEqual(capturedErrors, []);
    gate.assertActive();
    const escapedErrors = await tracker.confirmEscapedExited();
    assert.deepEqual(escapedErrors, []);
    gate.assertActive();
    const remainingHome = await ops.queryProcesses();
    assert.equal(
      remainingHome.some((p) =>
        isExactExecutablePath(
          p.executablePath,
          join(workspace.home, "synapse.exe"),
        ),
      ),
      false,
      "Previous Synapse instance remained running after rollback",
    );
    await verifyConfig(workspace, clockExe);
    const app = await launch("rollback");
    try {
      assert.ok(await app.run(kept));
      assert.equal(await version(app), inputs.older);
    } finally {
      await app.exit();
    }
  },
);

guardedTest(
  "an update that cannot finish leaves the old version working",
  { timeout: 180_000 },
  async () => {
    await verifyConfig(workspace, clockExe);
    const lockSpec = buildLockHelperSpec(
      workspace,
      join(workspace.home, "engine/worker.py"),
    );
    const lock = await tracker.spawnHelper(
      lockSpec.exe,
      lockSpec.args,
      lockSpec.options,
    );
    try {
      await waitForLockReady(lock, { expectedLine: "open", timeoutMs: 10_000 });
      assert.equal(await install(inputs.newer), 2);
    } finally {
      await tracker.terminateHelper(lock, 8000);
    }
    const backup = join(workspace.home, "synapse.old");
    assert.deepEqual(existsSync(backup) ? await readdir(backup) : [], []);
    assert.ok(!existsSync(backup), (await readdir(workspace.home)).join(", "));
    const everyone = "*S-1-1-0";
    const icacls = system32Exe("icacls.exe");
    await run(
      icacls,
      [workspace.home, "/deny", `${everyone}:(CI)(NP)(IO)(AD)`],
      {
        timeout: 15_000,
      },
    );
    try {
      assert.equal(await install(inputs.newer), 2);
    } finally {
      await run(icacls, [workspace.home, "/remove:d", everyone], {
        timeout: 15_000,
      });
    }
    assert.deepEqual(existsSync(backup) ? await readdir(backup) : [], []);
    assert.ok(!existsSync(backup), (await readdir(workspace.home)).join(", "));
    await verifyConfig(workspace, clockExe);
    const app = await launch("recovery");
    try {
      assert.equal(await version(app), inputs.older);
      assert.ok(await app.run(kept));
    } finally {
      await app.exit();
    }
  },
);

guardedTest(
  "unrelated backups survive setup",
  { timeout: 180_000 },
  async () => {
    for (const name of ["engine.old", "synapse.old"]) {
      const backup = join(workspace.home, name);
      gate.assertActive();
      await mkdir(backup);
      const sentinel = join(backup, "mine.txt");
      gate.assertActive();
      await writeFile(sentinel, "mine");
      assert.equal(await install(inputs.older), name === "engine.old" ? 0 : 2);
      assert.equal(await readFile(sentinel, "utf8"), "mine");
      gate.assertActive();
      await rm(backup, { recursive: true });
    }
  },
);

guardedTest(
  "a folder of something else is left alone",
  { timeout: 120_000 },
  async () => {
    const theirs = join(workspace.root, "theirs");
    gate.assertActive();
    await mkdir(join(theirs, "engine"), { recursive: true });
    gate.assertActive();
    await writeFile(join(theirs, "engine/worker.py"), "");
    assert.equal(await install(inputs.older, theirs), 2);
    assert.deepEqual(await readdir(theirs), ["engine"]);
  },
);

guardedTest(
  "uninstalling removes everything except your data",
  { timeout: 120_000 },
  async () => {
    const uninstaller = join(workspace.home, "uninstall.exe");
    assert.equal(
      await finish(`"${uninstaller}" /S _?=${workspace.home}`, {
        label: "UninstallKeepData",
        timeoutMs: 90_000,
      }),
      0,
    );
    assert.deepEqual((await readdir(workspace.home)).sort(), [
      "synapse.json",
      "uninstall.exe",
    ]);
    assert.ok(existsSync(join(workspace.dataDir, "synapse.sqlite")));
    gate.assertActive();
    assert.equal(
      interpretRegistryCheck(
        await ops.registryKeyExists(inputs.identity.uninstallKey),
        inputs.identity.uninstallKey,
      ),
      false,
    );
    gate.assertActive();
    assert.equal(
      interpretRegistryCheck(
        await ops.registryValueExists(
          inputs.identity.runKey,
          inputs.identity.product,
        ),
        `${inputs.identity.runKey}\\${inputs.identity.product}`,
      ),
      false,
    );
  },
);
