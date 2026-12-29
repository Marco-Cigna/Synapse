/** Uses the installers made by tools/rehearse.py like someone on a new PC would. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { clock, delays } from "../ui/clock.mjs";
import { connect, drive } from "../ui/harness.mjs";

const run = promisify(execFile),
  source = process.env.SYNAPSE_REHEARSAL,
  product = "Synapse Rehearsal",
  listing = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${product}`,
  [older, newer] = (await readdir(source)).sort(),
  file = (version) => `${product}_${version}_x64-setup.exe`,
  { SystemRoot, SystemDrive, USERPROFILE } = process.env;
let folder, home, data, server, env;
const answer = { status: 200 },
  started = [];

/** Runs a command line on a hidden desktop. Clicks only on the expected pages of an installer. */
function start(line, expected, pages = []) {
  const child = spawn(
    process.env.SYNAPSE_PYTHON || "python",
    [
      ...["-I", join(import.meta.dirname, "hidden.py"), line],
      ...(expected ? [JSON.stringify(expected)] : []),
    ],
    { env, stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await lines.next();
    assert.ok(!done, `This could not be started: ${line}`);
    if (!value.startsWith("[")) return Number(value);
    pages.push(JSON.parse(value));
    return next();
  };
  const pid = next(),
    program = { pid, code: pid.then(next), end: () => child.stdin.end() };
  program.code.catch(() => {}).then(() => (program.over = true));
  started.push(program);
  return program;
}
async function finish(line, expected, pages) {
  const program = start(line, expected, pages);
  const code = await program.code;
  program.end();
  return code;
}
const setup = (version, target = home, how = "/S") =>
  `"${join(source, version, file(version))}" ${how} /NS /D=${target}`;
const install = (...choice) => finish(setup(...choice));
/** Installs with what is already selected. Only these pages may appear. */
async function click(version, ...titles) {
  const pages = [],
    code = await finish(setup(version, home, ""), titles, pages),
    said = JSON.stringify(pages);
  assert.equal(code, 0, said);
  assert.equal(await running(), "", said);
  assert.equal(pages.length, titles.length, said);
  return pages;
}
const welcome = `Welcome to ${product} Setup`,
  place = "Choose Install Location",
  complete = `Completing ${product} Setup`;
const has = (name) => existsSync(join(home, name));
const note = "unfinished-installation.txt";
/** What Windows lists under installed apps. */
const listed = async () =>
  (await run("reg.exe", ["query", listing])).stdout.trim();
/** Ends the process of an update after it has put the old version aside. */
async function interrupt() {
  assert.ok(!has(note) && !has("synapse.old"));
  const update = start(setup(newer)),
    pid = await update.pid;
  try {
    while (!has("synapse.old/engine/worker.py") || !has("engine/python")) {
      assert.ok(!update.over, "The update ended before it was interrupted.");
      await sleep(20);
    }
  } finally {
    if (!update.over) process.kill(pid);
  }
  assert.equal(await update.code, 1);
  update.end();
  assert.ok(has(note));
}
const uninstaller = () => join(home, "uninstall.exe");
/** The uninstaller as an installer runs it, which waits for the result. */
const inPlace = () => `"${uninstaller()}" /S _?=${home}`;
/** Uninstalls like an installer that is about to put another version there. */
async function uninstallFirst() {
  assert.equal(await finish(inPlace()), 0);
  await rm(uninstaller());
}
/** Uninstalls like Windows. The uninstaller goes on in a copy of itself. */
async function uninstall(...options) {
  const program = start([`"${uninstaller()}"`, "/S", ...options].join(" "));
  assert.equal(await program.code, 0);
  while (await running()) await sleep(200);
  program.end();
}
/** Someone's own llama.cpp, linked in the place of the included one. */
async function link() {
  const place = join(home, "engine/runtime/vulkan"),
    own = join(folder, "own");
  await put(own, ["llama-server.exe"]);
  await rm(place, { recursive: true, force: true });
  await mkdir(dirname(place), { recursive: true });
  await symlink(own, place, "junction");
  return async () =>
    assert.equal(await readFile(join(own, "llama-server.exe"), "utf8"), "mine");
}
/** Puts files of someone else in a folder. */
async function put(path, names) {
  for (const name of names) {
    await mkdir(dirname(join(path, name)), { recursive: true });
    await writeFile(join(path, name), "mine");
  }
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
  await app.until(() => document.querySelector(".shell, .empty [role=alert]"));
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
  // Many accounts have a space or an accent in their name. The path is as long as allowed.
  home = join(folder, "Zoë's PC ".padEnd(81 - folder.length, "x"), "Synapse");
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
  for (const program of started) {
    if (!program.over) process.kill(await program.pid);
    program.end();
  }
  if (existsSync(uninstaller()))
    await finish(`"${uninstaller()}" /S /DELETEAPPDATA _?=${home}`);
  await rm(folder, { recursive: true, force: true, maxRetries: 20 });
});

test("a new PC needs nothing but the installer", async () => {
  // With one character more, Windows could not delete every file after an update.
  assert.equal(await install(older, `${home}x`), 2);
  assert.ok(!existsSync(`${home}x`));
  await click(older, welcome, place, complete);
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
  const untouched = await link();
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
  assert.ok(has("engine/worker.py") && !has("engine/left_behind.py"));
  await untouched();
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

test("clicking through replaces the other version in place", async () => {
  for (const [version, found] of [
    [newer, "An older version"],
    [older, "A newer version"],
  ]) {
    const asks = "Already Installed",
      pages = await click(version, welcome, asks, place, complete);
    for (const text of [found, "*Replace it (recommended)."])
      assert.ok(pages[1].some((x) => x.startsWith(text)));
    assert.ok(
      (await listed()).includes(`DisplayVersion    REG_SZ    ${version}`),
    );
    assert.ok(!has(note) && !has("synapse.old") && has("synapse.json"));
  }
});

test("nothing else changes the installation while a setup is open", async () => {
  // Whoever starts the installer twice has two windows. The second would not know
  // what the first one did.
  const open = [],
    first = start(setup(newer, home, ""), [], open);
  while (!open.length) await sleep(100);
  assert.ok(open[0].includes(welcome));
  const busy = `${product} is already being installed or removed. Finish that first.`;
  await refused(home, [], setup(newer), uninstall, () =>
    finish(setup(newer, home, ""), [busy]),
  );
  process.kill(await first.pid);
  await first.code;
  first.end();
});

test("an update that cannot finish leaves the old version working", async () => {
  // Another program, such as a virus scanner, has a file of the engine open.
  const lock = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$f = [IO.File]::Open($env:NAME, 'Open', 'Read', 'Read'); 'open'; Start-Sleep 120",
    ],
    { env: { ...process.env, NAME: join(home, "engine/worker.py") } },
  );
  await new Promise((r) => lock.stdout.once("data", r));
  await refused(home, [], setup(newer), uninstall);
  lock.kill();
  assert.ok(!has("synapse.old"), (await readdir(home)).join(", "));
  // The next try has to find the old version again. Its new program is in place, but
  // Windows refuses the folders of the new engine.
  const fail = async () => {
    const everyone = "*S-1-1-0";
    await run("icacls.exe", [home, "/deny", `${everyone}:(CI)(NP)(IO)(AD)`]);
    try {
      assert.equal(await install(newer), 2);
    } finally {
      await run("icacls.exe", [home, "/remove:d", everyone]);
    }
    assert.ok(!has("synapse.old"), (await readdir(home)).join(", "));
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
  const app = await launch();
  assert.equal(await version(app), older);
  assert.ok(await app.run(kept));
  await app.exit();
});

test("a repair leaves unrelated backups alone", async () => {
  assert.equal(await install(older), 0);
  assert.ok(!has(note));
  // A virus scanner may have taken the program away.
  await rm(join(home, "synapse.exe"));
  // Someone moved Synapse to another drive and left a link in its place.
  const moved = join(folder, "other drive");
  await rename(home, moved);
  await symlink(moved, home, "junction");
  try {
    for (const [name, code] of [
      ["engine.old", 0],
      ["synapse.old", 2],
    ]) {
      const backup = join(home, name);
      await mkdir(backup);
      const sentinel = join(backup, "mine.txt");
      await writeFile(sentinel, "mine");
      assert.equal(await install(older), code);
      assert.ok(has("synapse.exe"));
      assert.equal(await readFile(sentinel, "utf8"), "mine");
      await rm(backup, { recursive: true });
    }
    assert.ok((await lstat(home)).isSymbolicLink());
  } finally {
    await rm(home, { recursive: true, force: true });
    await rename(moved, home);
  }
});

test("a folder of something else is left alone", async () => {
  const engine = ["engine/worker.py", "engine/NOTICES.txt"];
  for (const names of [
    [...engine, "engine/mine.txt"],
    [...engine, "synapse.exe"],
    ["uninstall.exe"],
    ["synapse.old/mine.txt"],
    [note],
  ]) {
    const theirs = await mkdtemp(join(folder, "theirs-"));
    await put(theirs, names);
    await refused(theirs, names, setup(older, theirs));
  }
  // It is installed once. A second copy would leave the first one without an entry in Windows.
  const second = join(folder, "second");
  await refused(home, [], setup(newer, second));
  assert.ok(!existsSync(second));
  // Someone moved Synapse away. Windows still lists the folder, and it now has another
  // project in it, together with a copy of the uninstaller.
  const moved = `${home} moved`,
    names = [...engine, "engine/mine.txt", "synapse.exe"];
  await rename(home, moved);
  try {
    await put(home, names);
    await refused(home, names, setup(older));
    await copyFile(join(moved, "uninstall.exe"), uninstaller());
    await refused(home, names, setup(older), inPlace(), uninstall);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rename(moved, home);
  }
});

test("conversations in the engine folder are not deleted", async () => {
  const database = "engine/data/synapse.sqlite",
    settings = join(home, "synapse.json"),
    before = await readFile(settings);
  await put(home, [database]);
  await refused(home, [database], setup(newer), inPlace(), uninstall);
  // Synapse never puts them there itself.
  const inside = dirname(join(home, database));
  await writeFile(settings, JSON.stringify({ data: inside }));
  const app = await launch();
  assert.match(
    await app.text(),
    /could not start\s+The Synapse engine stopped\. Your data cannot be in/,
  );
  await app.exit();
  await writeFile(settings, before);
  assert.equal(await readFile(join(home, database), "utf8"), "mine");
  await rm(inside, { recursive: true });
});

test("uninstalling removes everything except your data", async () => {
  await interrupt();
  const untouched = await link();
  await uninstall("/DELETEAPPDATA");
  await untouched();
  assert.deepEqual(await readdir(home), ["synapse.json"]);
  // A data folder in another place stays, even if the application data is to go.
  assert.ok(existsSync(join(data, "synapse.sqlite")));
  const settings = `HKCU\\Software\\Synapse contributors\\${product}`;
  for (const key of [listing, settings])
    await assert.rejects(run("reg.exe", ["query", key]));
});
