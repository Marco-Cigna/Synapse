/** Uses the installers made by tools/rehearse.py like someone on a new PC would. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import * as disk from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { clock, delays } from "../ui/clock.mjs";
import { connect, drive } from "../ui/harness.mjs";
import {
  assertNoExistingTargets,
  assertNotElevated,
  assertPostUninstallClean,
  assertUninstallKeyRegistered,
  buildLockHelperSpec,
  createIsolatedWorkspace,
  createOps,
  createProcessTracker,
  createScenarioGate,
  finishHiddenCommand,
  installerFilename,
  isExactExecutablePath,
  isPathStrictlyInsideDir,
  knownFolderTargets,
  launchManagedApp,
  raceTimeout,
  resolveRehearsalInputs,
  system32Exe,
  verifyAndCleanup,
  verifyConfig,
  waitForLockReady,
  writeVerifiedConfig,
} from "./isolation.mjs";

const { lstat, readdir, readFile } = disk;
const ops = createOps();
const gate = createScenarioGate();
/** Nothing changes any more once a scenario has failed or run out of time. */
const guard =
  (act) =>
  (...args) => {
    gate.assertActive();
    return act(...args);
  };
const [run, copyFile, mkdir, mkdtemp, rename, rm, symlink, writeFile] = [
  promisify(execFile),
  disk.copyFile,
  disk.mkdir,
  disk.mkdtemp,
  disk.rename,
  disk.rm,
  disk.symlink,
  disk.writeFile,
].map(guard);

let inputs;
let workspace;
let tracker;
let server;
let clockExe;
let welcome;
let complete;
let uninstalled = false;
let restartNotBeforeMs = 0;
const place = "Choose Install Location";
const note = "unfinished-installation.txt";
const answer = { status: 200 };

const finish = (line, options) =>
  finishHiddenCommand(tracker, workspace.env, line, {
    timeoutMs: 120_000,
    ...options,
  });
const setup = (version, target = workspace.home, how = "/S") => {
  const name = installerFilename(inputs.identity, version);
  return `"${join(inputs.source, version, name)}" ${how} /NS /D=${target}`;
};
const install = (version, target) =>
  finish(setup(version, target), { label: `Install(${version})` });

/** Installs with what is already selected. Only these pages may appear. */
async function click(version, ...titles) {
  const pages = [];
  const code = await finish(setup(version, workspace.home, ""), {
    label: `Click(${version})`,
    pages: titles,
    onPage: (texts) => pages.push(texts),
  });
  assert.equal(code, 0, JSON.stringify(pages));
  assert.equal(pages.length, titles.length, JSON.stringify(pages));
  return pages;
}

const has = (name) => existsSync(join(workspace.home, name));
/** What Windows lists under installed apps. */
const listed = async () =>
  (
    await run(system32Exe("reg.exe"), ["query", inputs.identity.uninstallKey])
  ).stdout.trim();

/** Ends an update after it has put the old version aside. */
async function interrupt() {
  assert.ok(!has(note) && !has("synapse.old"));
  const update = await tracker.startHidden(setup(inputs.newer), {
    label: "InterruptedUpdate",
  });
  while (!has("synapse.old/engine/worker.py") || !has("engine/python")) {
    assert.ok(!update.exited, "The update ended before it was interrupted.");
    await sleep(20);
  }
  assert.equal(await update.interrupt(), 1);
  assert.ok(has(note));
}

/** Another program, such as a virus scanner, has a file of Synapse open. */
async function whileOpen(name, act) {
  const { exe, args, options } = buildLockHelperSpec(
      workspace,
      join(workspace.home, name),
    ),
    lock = await tracker.spawnHelper(exe, args, options);
  try {
    await waitForLockReady(lock, { expectedLine: "open", timeoutMs: 10_000 });
    await act();
  } finally {
    await tracker.terminateHelper(lock, 8000);
  }
}

/** Windows denies some rights to everyone. */
async function whileDenied(rights, act) {
  const everyone = "*S-1-1-0",
    change = (path, ...how) =>
      run(system32Exe("icacls.exe"), [path, ...how], { timeout: 15_000 });
  try {
    for (const [path, what] of rights)
      await change(path, "/deny", `${everyone}:${what}`);
    await act();
  } finally {
    for (const [path] of rights) await change(path, "/remove:d", everyone);
  }
}

const uninstaller = () => join(workspace.home, "uninstall.exe");
/** The uninstaller as an installer runs it, which waits for the result. */
const inPlace = () => `"${uninstaller()}" /S _?=${workspace.home}`;
/** Uninstalls like an installer that is about to put another version there. */
async function uninstallFirst() {
  assert.equal(await finish(inPlace(), { label: "UninstallFirst" }), 0);
  await rm(uninstaller());
}
/** Uninstalls like Windows. */
async function uninstall(...options) {
  const line = [`"${uninstaller()}"`, "/S", ...options].join(" ");
  assert.equal(
    await finish(line, { label: "Uninstall", settleTimeoutMs: 60_000 }),
    0,
  );
}

/** Puts files of someone else in a folder. */
async function put(path, names) {
  for (const name of names) {
    await mkdir(dirname(join(path, name)), { recursive: true });
    await writeFile(join(path, name), "mine");
  }
}
/** Someone's own llama.cpp, linked in the place of the included one. */
async function link() {
  const place = join(workspace.home, "engine/runtime/vulkan"),
    own = join(workspace.root, "own");
  await put(own, ["llama-server.exe"]);
  await rm(place, { recursive: true, force: true });
  await mkdir(dirname(place), { recursive: true });
  await symlink(own, place, "junction");
  return async () =>
    assert.equal(await readFile(join(own, "llama-server.exe"), "utf8"), "mine");
}
/** Nothing there is touched, and Windows lists the same as before. */
async function refused(path, names, ...tries) {
  const files = async () =>
      (await readdir(path, { recursive: true, withFileTypes: true }))
        .filter((x) => x.isFile())
        .map((x) => x.name)
        .sort(),
    before = [await files(), await listed()];
  for (const act of tries) {
    const code = await (typeof act === "string" ? finish(act) : act());
    if (code !== undefined) assert.equal(code, 2, `${act} ${names}`);
    assert.deepEqual([await files(), await listed()], before);
    for (const name of names)
      assert.equal(await readFile(join(path, name), "utf8"), "mine");
  }
}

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
  await app.until(() => document.querySelector(".shell, .empty [role=alert]"));
  app.leave = cdp.close;
  return app;
}

function launch(label, options) {
  return launchManagedApp({
    tracker,
    gate,
    workspace,
    clockExe,
    label,
    attach,
    ...options,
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

function guardedTest(name, fn, { needsSetup = true } = {}) {
  test(name, { timeout: 300_000 }, (t) => gate.run(t, fn, { needsSetup }));
}

before(async () => {
  try {
    inputs = await resolveRehearsalInputs(process.env);
    welcome = `Welcome to ${inputs.identity.product} Setup`;
    complete = `Completing ${inputs.identity.product} Setup`;
    await assertNotElevated(ops);
    await assertNoExistingTargets(inputs.identity, ops);
    // The longest path that the installer accepts.
    workspace = await createIsolatedWorkspace({ homeLength: 90 });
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
    uninstalled,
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
  async () => {
    // With one character more, Windows could not delete every file after an update.
    const tooLong = `${workspace.home}x`;
    assert.equal(await install(inputs.older, tooLong), 2);
    assert.ok(!existsSync(tooLong));
    await click(inputs.older, welcome, place, complete);
    await assertUninstallKeyRegistered(inputs.identity, ops);
    gate.assertActive();
    clockExe = await clock(workspace.clockDir);
    gate.assertActive();
    await writeVerifiedConfig(workspace, clockExe);
    const app = await launch("initial");
    try {
      // Only the model is missing, so the engine runs and llama.cpp is in place.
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

guardedTest("a reply is on screen soon after the CLI wrote it", async (t) => {
  const app = await launch("clock");
  try {
    await delays(t, app);
  } finally {
    await app.exit();
  }
});

guardedTest("an update installs from inside the app", async (t) => {
  await verifyConfig(workspace, clockExe);
  await writeFile(join(workspace.home, "engine/left_behind.py"), "");
  const untouched = await link();
  const latest = JSON.parse(
      await readFile(join(inputs.source, inputs.newer, "latest.json"), "utf8"),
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
  try {
    await version(app);

    answer.status = 404;
    await app.click("Check for updates");
    await app.until(says, "The check for updates failed.");
    answer.status = 200;
    offer({ version: inputs.older });
    await app.click("Check for updates");
    await app.until(says, "You have the newest version.");

    // A changed file and an older one under a newer number are both refused.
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
    await rm(app.profile.portFile, { force: true });
    restartNotBeforeMs = Date.now();
    tracker.markUpdateTriggered();
    await app.click("Close and update");
  } finally {
    app.leave();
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

    // The installer is still deleting the old engine.
    const deadline = Date.now() + 60_000;
    let installing;
    do {
      installing = (await runningInWorkspace()).some((x) =>
        /installer/i.test(x),
      );
      if (installing) await sleep(500);
    } while (installing && Date.now() < deadline);
    assert.ok(!installing, "Updater installer did not finish within 60s");

    assert.ok(has("engine/worker.py") && !has("engine/left_behind.py"));
    await untouched();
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
});

guardedTest(
  "going back keeps the data, even while the app is open",
  async () => {
    // A program of the old version may outlive its window.
    const busy = await tracker.spawnHelper(
      join(workspace.home, "engine/python/python.exe"),
      ["-c", "import time; time.sleep(90)"],
      { label: "BusyPython", env: workspace.env },
    );
    try {
      // Someone starts the installer twice. Only one of them may touch the files.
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
  "clicking through replaces the other version in place",
  async () => {
    const asks = "Already Installed";
    for (const [version, found] of [
      [inputs.newer, "An older version"],
      [inputs.older, "A newer version"],
    ]) {
      const pages = await click(version, welcome, asks, place, complete);
      for (const text of [found, "*Replace it (recommended)."])
        assert.ok(pages[1].some((x) => x.startsWith(text)));
      assert.ok(
        (await listed()).includes(`DisplayVersion    REG_SZ    ${version}`),
      );
      assert.ok(!has(note) && !has("synapse.old") && has("synapse.json"));
    }
    // Someone took the program folder away, and Windows still lists it.
    const moved = `${workspace.home} moved`;
    await rename(workspace.home, moved);
    await click(inputs.older, welcome, asks, place, complete);
    await copyFile(
      join(moved, "synapse.json"),
      join(workspace.home, "synapse.json"),
    );
    await rm(moved, { recursive: true });
  },
);

guardedTest(
  "nothing else changes the installation while a setup is open",
  async () => {
    // Whoever starts the installer twice has two windows. The second would not know
    // what the first one did.
    const open = [],
      window = setup(inputs.newer, workspace.home, ""),
      first = await tracker.startHidden(window, {
        label: "OpenSetup",
        pages: [],
        onPage: (texts) => open.push(texts),
      });
    while (!open.length) {
      assert.ok(!first.exited, "The setup closed by itself.");
      await sleep(100);
    }
    assert.ok(open[0].includes(welcome));
    const busy = `${inputs.identity.product} is already being installed or removed. Finish that first.`;
    await refused(workspace.home, [], setup(inputs.newer), uninstall, () =>
      finish(window, { label: "SecondSetup", pages: [busy] }),
    );
    await first.interrupt();
  },
);

guardedTest(
  "an update that cannot finish leaves the old version working",
  async () => {
    const both = () =>
      refused(workspace.home, [], setup(inputs.newer), uninstall);
    await whileOpen("engine/worker.py", both);
    // The installer closes a program that has synapse.exe open, but it cannot change this.
    await whileDenied(
      [
        [workspace.home, "(DC)"],
        [join(workspace.home, "synapse.exe"), "(WD,DE)"],
      ],
      both,
    );
    const alone = async () =>
      assert.ok(
        !has("synapse.old"),
        (await readdir(workspace.home)).join(", "),
      );
    await alone();
    // The next try has to find the old version again. Its new program is in place, but
    // Windows refuses the folders of the new engine.
    const fail = async () => {
      await whileDenied([[workspace.home, "(CI)(NP)(IO)(AD)"]], async () =>
        assert.equal(await install(inputs.newer), 2),
      );
      await alone();
    };
    await interrupt();
    await fail();
    assert.ok(!has(note));
    // The same if the next installer uninstalls first.
    await interrupt();
    const untouched = await link();
    await uninstallFirst();
    await untouched();
    assert.ok(!has("synapse.exe") && has("synapse.old/synapse.exe"));
    await fail();
    assert.ok(!has(note));
    const app = await launch("recovery");
    try {
      assert.equal(await version(app), inputs.older);
      assert.ok(await app.run(kept));
    } finally {
      await app.exit();
    }
  },
);

guardedTest("a repair leaves unrelated backups alone", async () => {
  assert.equal(await install(inputs.older), 0);
  assert.ok(!has(note));
  // A virus scanner may have taken the program away.
  await rm(join(workspace.home, "synapse.exe"));
  // Someone moved Synapse to another drive and left a link in its place.
  const moved = join(workspace.root, "other drive");
  await rename(workspace.home, moved);
  await symlink(moved, workspace.home, "junction");
  try {
    for (const [name, code] of [
      ["engine.old", 0],
      ["synapse.old", 2],
    ]) {
      const backup = join(workspace.home, name);
      await mkdir(backup);
      const sentinel = join(backup, "mine.txt");
      await writeFile(sentinel, "mine");
      assert.equal(await install(inputs.older), code);
      assert.ok(has("synapse.exe"));
      assert.equal(await readFile(sentinel, "utf8"), "mine");
      await rm(backup, { recursive: true });
    }
    assert.ok((await lstat(workspace.home)).isSymbolicLink());
  } finally {
    await rm(workspace.home, { recursive: true, force: true });
    await rename(moved, workspace.home);
  }
});

guardedTest("a folder of something else is left alone", async () => {
  const engine = ["engine/worker.py", "engine/NOTICES.txt"];
  for (const names of [
    [...engine, "engine/mine.txt"],
    [...engine, "synapse.exe"],
    ["uninstall.exe"],
    ["synapse.old/mine.txt"],
    [note],
  ]) {
    const theirs = await mkdtemp(join(workspace.root, "theirs-"));
    await put(theirs, names);
    await refused(theirs, names, setup(inputs.older, theirs));
  }
  // It is installed once. A second copy would leave the first one without an entry in Windows.
  const second = join(workspace.root, "second");
  await refused(workspace.home, [], setup(inputs.newer, second));
  assert.ok(!existsSync(second));
  // Someone moved Synapse away. Windows still lists the folder, and it now has another
  // project in it, together with a copy of the uninstaller.
  const moved = `${workspace.home} moved`,
    names = [...engine, "engine/mine.txt", "synapse.exe"];
  await rename(workspace.home, moved);
  try {
    await put(workspace.home, names);
    await refused(workspace.home, names, setup(inputs.older));
    await copyFile(join(moved, "uninstall.exe"), uninstaller());
    await refused(
      workspace.home,
      names,
      setup(inputs.older),
      inPlace(),
      uninstall,
    );
  } finally {
    await rm(workspace.home, { recursive: true, force: true });
    await rename(moved, workspace.home);
  }
});

guardedTest("conversations in the engine folder are not deleted", async () => {
  const database = "engine/data/synapse.sqlite",
    settings = join(workspace.home, "synapse.json"),
    before = await readFile(settings, "utf8");
  await put(workspace.home, [database]);
  await refused(
    workspace.home,
    [database],
    setup(inputs.newer),
    inPlace(),
    uninstall,
  );
  // Synapse never puts them there itself.
  const inside = dirname(join(workspace.home, database));
  await writeFile(
    settings,
    JSON.stringify({ ...JSON.parse(before), data: inside }),
  );
  const app = await launch("data in engine", {
    verifyConfigFn: async () => {
      const { data } = JSON.parse(await readFile(settings, "utf8"));
      assert.ok(isPathStrictlyInsideDir(data, workspace.root));
    },
  });
  try {
    assert.match(
      await app.text(),
      /could not start\s+The Synapse engine stopped\. Your data cannot be in/,
    );
  } finally {
    await app.exit();
  }
  await writeFile(settings, before);
  assert.equal(await readFile(join(workspace.home, database), "utf8"), "mine");
  await rm(inside, { recursive: true });
});

guardedTest("uninstalling removes everything except your data", async () => {
  // If only the uninstaller stays, the next installer still knows whose it is.
  await whileOpen("uninstall.exe", uninstall);
  assert.deepEqual((await readdir(workspace.home)).sort(), [
    "synapse.json",
    note,
    "uninstall.exe",
  ]);
  assert.equal(await install(inputs.older), 0);
  assert.ok(!has(note));
  await interrupt();
  const untouched = await link();
  // The box deletes these two folders. The app must have used the ones of this test.
  const { localId, roamingId } = knownFolderTargets(
    inputs.identity,
    await ops.getKnownFolders(),
  );
  for (const path of [localId, roamingId])
    assert.ok(!existsSync(path), "The app used a folder outside this test.");
  await uninstall("/DELETEAPPDATA");
  await untouched();
  assert.deepEqual(await readdir(workspace.home), ["synapse.json"]);
  // A data folder in another place stays, even if the application data is to go.
  assert.ok(existsSync(join(workspace.dataDir, "synapse.sqlite")));
  await assertPostUninstallClean(inputs.identity, ops);
  uninstalled = true;
});
