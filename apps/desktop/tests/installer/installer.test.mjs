/** Uses the installers made by tools/rehearse.py like someone on a new PC would. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { clock, delays } from "../ui/clock.mjs";
import { connect, drive } from "../ui/harness.mjs";

const run = promisify(execFile),
  source = process.env.SYNAPSE_REHEARSAL,
  product = "Synapse Rehearsal",
  [older, newer] = (await readdir(source)).sort(),
  file = (version) => `${product}_${version}_x64-setup.exe`,
  { SystemRoot, SystemDrive, USERPROFILE } = process.env;
let folder, home, data, server, env;
const answer = { status: 200 },
  started = [];

/** Runs a command line on a hidden desktop. */
function start(line) {
  const child = spawn(
    process.env.SYNAPSE_PYTHON || "python",
    ["-I", join(import.meta.dirname, "hidden.py"), line],
    { env, stdio: ["pipe", "pipe", "inherit"] },
  );
  const code = new Promise((resolve) =>
    child.stdout.once("data", (text) => resolve(Number(text))),
  );
  started.push(child);
  return { code, end: () => child.stdin.end() };
}
async function finish(line) {
  const program = start(line);
  const code = await program.code;
  program.end();
  return code;
}
const setup = (version, target = home) =>
  `"${join(source, version, file(version))}" /S /NS /D=${target}`;
const install = (...choice) => finish(setup(...choice));
/** Ends an update in the middle, as a power cut would. */
async function interrupt() {
  const update = start(setup(newer)),
    begun = ["synapse.old/engine/worker.py", "engine/python"];
  let over;
  update.code.then(() => (over = true));
  while (!over && !begun.every((name) => existsSync(join(home, name))))
    await sleep(20);
  await run("taskkill.exe", ["/F", "/IM", file(newer)]);
  await update.code;
  update.end();
  assert.ok(existsSync(join(home, "unfinished-installation.txt")));
}
const powershell = (command) =>
  run("powershell.exe", ["-NoProfile", "-Command", command], {
    env: { ...process.env, FOLDER: folder },
  }).then(({ stdout }) => stdout.trim());
/** Everything that still runs from the test folder. */
const running = () =>
  powershell(
    "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:FOLDER) } | ForEach-Object Name",
  );
const stop = (name) =>
  powershell(
    `Get-Process | Where-Object { $_.Name -like '${name}' -and $_.Path -like "$env:FOLDER*" } | Stop-Process -Force`,
  );
const profile = () => join(env.WEBVIEW2_USER_DATA_FOLDER, "EBWebView");
const port = () => join(profile(), "DevToolsActivePort");

/** The page of the running app. */
async function attach(seconds) {
  const cdp = await connect(profile(), seconds);
  let page;
  for (let tries = 0; !page && tries < 100; tries++) {
    const { targetInfos } = await cdp.send("Target.getTargets");
    page = targetInfos.find((x) => x.type === "page" && /tauri/.test(x.url));
    if (!page) await sleep(100);
  }
  const { sessionId } = await cdp.send("Target.attachToTarget", {
    targetId: page.targetId,
    flatten: true,
  });
  const app = drive((method, params) => cdp.send(method, params, sessionId));
  await app.until(() => document.querySelector(".shell"));
  app.leave = cdp.close;
  return app;
}
async function launch() {
  env.WEBVIEW2_USER_DATA_FOLDER = await mkdtemp(join(folder, "browser-"));
  const program = start(`"${join(home, "synapse.exe")}"`),
    app = await attach();
  app.exit = async () => {
    await stop("synapse");
    app.leave();
    await program.code;
    program.end();
  };
  app.program = program;
  return app;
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

before(async () => {
  folder = await mkdtemp(join(tmpdir(), "synapse-install-"));
  // Many accounts have a space or an accent in their name.
  home = join(folder, "Zoë's PC", "Synapse");
  data = join(folder, "data");
  env = {
    ...{ SystemRoot, SystemDrive, USERPROFILE },
    LOCALAPPDATA: join(folder, "local"),
    APPDATA: join(folder, "roaming"),
    TEMP: join(folder, "temp"),
    TMP: join(folder, "temp"),
    PATH: join(SystemRoot, "System32"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0",
  };
  for (const path of [env.LOCALAPPDATA, env.APPDATA, env.TEMP])
    await mkdir(path);
  server = createServer(async ({ url }, reply) => {
    reply.writeHead(answer.status);
    reply.end(
      url === "/latest.json" ? JSON.stringify(answer.latest) : answer.setup,
    );
  }).listen(47613, "127.0.0.1");
});
after(async () => {
  server.close();
  server.closeAllConnections();
  await stop("*");
  for (const child of started) child.stdin.end();
  const uninstaller = join(home, "uninstall.exe");
  if (existsSync(uninstaller))
    await finish(`"${uninstaller}" /S /DELETEAPPDATA _?=${home}`);
  await rm(folder, { recursive: true, force: true, maxRetries: 20 });
});

test("a new PC needs nothing but the installer", async () => {
  assert.equal(await install(older), 0);
  await writeFile(
    join(home, "synapse.json"),
    JSON.stringify({ data, cli: { claude: await clock(folder) } }),
  );
  const app = await launch();
  // Only the model is missing, so the engine runs and llama.cpp is in place.
  assert.match(await app.text(), /Choose a GGUF model file/);
  await app.message("Is this kept?");
  await app.until(() => document.querySelector(".amber[role=status]"));
  assert.equal(await version(app), older);
  assert.ok(await app.run(says, "Third-party notices"));
  await app.exit();
  assert.equal(await running(), "");
  const python = join(home, "engine/python/python.exe");
  const code = `import sys; sys.path.insert(0, r"${join(home, "engine")}")
import worker, workflow; workflow.graph()`;
  await run(python, ["-I", "-X", "utf8", "-c", code], { env });
  const llama = join(home, "engine/runtime/vulkan/llama-server.exe");
  assert.match((await run(llama, ["--version"], { env })).stderr, /version/);
});

test("a reply is on screen soon after the CLI wrote it", async (t) => {
  const app = await launch();
  await delays(t, app);
  await app.exit();
});

test("an update installs from inside the app", async (t) => {
  await writeFile(join(home, "engine/left_behind.py"), "");
  const latest = JSON.parse(
      await readFile(join(source, newer, "latest.json"), "utf8"),
    ),
    setup = await readFile(join(source, newer, file(newer))),
    offer = (change = {}, bytes = setup) => {
      const [platform] = Object.values(latest.platforms);
      platform.url = "http://127.0.0.1:47613/setup.exe";
      answer.latest = { ...latest, ...change };
      answer.setup = bytes;
    };
  const app = await launch();
  await version(app);

  answer.status = 404;
  await app.click("Check for updates");
  await app.until(says, "The check for updates failed.");
  answer.status = 200;
  offer({ version: older });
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
  await rm(port(), { force: true });
  await app.click("Close and update");
  app.leave();
  const began = Date.now(),
    updated = await attach(90);
  t.diagnostic(`Back after ${Math.round((Date.now() - began) / 1000)} s`);
  assert.ok(await updated.run(kept));
  assert.equal(await version(updated), newer);
  // The installer is still deleting the old engine.
  while (/installer/.test(await running())) await sleep(500);
  const names = await readdir(join(home, "engine"));
  assert.ok(names.includes("worker.py") && !names.includes("left_behind.py"));
  assert.deepEqual((await readdir(home)).sort(), [
    "engine",
    "synapse.exe",
    "synapse.json",
    "uninstall.exe",
  ]);
  updated.leave();
  app.program.end();
});

test("going back keeps the data, even while the app is open", async () => {
  // A program of the old version may outlive its window.
  const busy = spawn(
    join(home, "engine/python/python.exe"),
    ["-c", "import time; time.sleep(90)"],
    { env },
  );
  // Someone starts the installer twice. Only one of them may touch the files.
  const codes = await Promise.all([install(older), install(older)]);
  assert.deepEqual(codes.sort(), [0, 2]);
  assert.equal(busy.exitCode, null);
  busy.kill();
  const app = await launch();
  assert.ok(await app.run(kept));
  assert.equal(await version(app), older);
  await app.exit();
});

test("an update that cannot finish leaves the old version working", async () => {
  // Another program, such as a virus scanner, has a file of the engine open.
  const lock = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$f = [IO.File]::Open($env:NAME, 'Open', 'Read', 'Read'); 'open'; Start-Sleep 60",
    ],
    { env: { ...process.env, NAME: join(home, "engine/worker.py") } },
  );
  await new Promise((r) => lock.stdout.once("data", r));
  assert.equal(await install(newer), 2);
  lock.kill();
  const backup = join(home, "synapse.old");
  assert.deepEqual(existsSync(backup) ? await readdir(backup) : [], []);
  assert.ok(!existsSync(backup), (await readdir(home)).join(", "));
  // The next try has to find the old version again. Its new program is in place, but
  // Windows refuses the folders of the new engine.
  await interrupt();
  const everyone = "*S-1-1-0";
  await run("icacls.exe", [home, "/deny", `${everyone}:(CI)(NP)(IO)(AD)`]);
  try {
    assert.equal(await install(newer), 2);
  } finally {
    await run("icacls.exe", [home, "/remove:d", everyone]);
  }
  assert.deepEqual(existsSync(backup) ? await readdir(backup) : [], []);
  assert.ok(!existsSync(backup), (await readdir(home)).join(", "));
  const app = await launch();
  assert.equal(await version(app), older);
  assert.ok(await app.run(kept));
  await app.exit();
});

test("a repair leaves unrelated backups alone", async () => {
  // A virus scanner may have taken the program away.
  await rm(join(home, "synapse.exe"));
  for (const [name, code] of [
    ["engine.old", 0],
    ["synapse.old", 2],
  ]) {
    const backup = join(home, name);
    await mkdir(backup);
    const sentinel = join(backup, "mine.txt");
    await writeFile(sentinel, "mine");
    assert.equal(await install(older), code);
    assert.ok(existsSync(join(home, "synapse.exe")));
    assert.equal(await readFile(sentinel, "utf8"), "mine");
    await rm(backup, { recursive: true });
  }
});

test("a folder of something else is left alone", async () => {
  const theirs = join(folder, "theirs");
  await mkdir(join(theirs, "engine"), { recursive: true });
  await writeFile(join(theirs, "engine/worker.py"), "");
  assert.equal(await install(older, theirs), 2);
  assert.deepEqual(await readdir(theirs), ["engine"]);
});

test("uninstalling removes everything except your data", async () => {
  await interrupt();
  const uninstaller = join(home, "uninstall.exe");
  assert.equal(await finish(`"${uninstaller}" /S _?=${home}`), 0);
  // An uninstaller cannot delete itself while the test waits for it.
  assert.deepEqual((await readdir(home)).sort(), [
    "synapse.json",
    "uninstall.exe",
  ]);
  assert.ok(existsSync(join(data, "synapse.sqlite")));
  const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${product}`;
  await assert.rejects(run("reg.exe", ["query", key]));
});
