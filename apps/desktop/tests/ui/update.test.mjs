import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { clock, enable } from "./clock.mjs";
import { open, removeTree } from "./harness.mjs";

const says = (text) => document.body.innerText.includes(text);
async function about(app) {
  await app.click("Settings");
  await app.click("About & updates");
}

test(
  "an update waits for a click at every step, and for the last change to be stored",
  { timeout: 120_000 },
  async (t) => {
    const asked = [];
    let answer = () => {
        throw "The check for updates failed. No connection.";
      },
      downloaded,
      db,
      app;
    t.after(async () => {
      try {
        db?.close();
      } catch {}
      await app?.close();
    });
    app = await open(null, {
      signal: t.signal,
      commands: {
        about: () => ({ version: "1.0.0", updates: true, notices: true }),
        find_update: () => (asked.push("find"), answer()),
        fetch_update: () => (
          asked.push("fetch"),
          new Promise((resolve) => (downloaded = resolve))
        ),
        install_update: () => void asked.push("install"),
      },
    });
    await about(app);
    await app.until(says, "Synapse 1.0.0");
    assert.deepEqual(asked, []);

    await app.click("Check for updates");
    await app.until(says, "No connection.");
    answer = () => null;
    await app.click("Check for updates");
    await app.until(says, "You have the newest version.");
    answer = () => ({ version: "1.1.0", notes: "**Starts** faster" });
    await app.click("Check for updates");
    await app.until(says, "Version 1.1.0 is available.");
    assert.ok(await app.run(says, "Starts faster"));
    assert.ok(!asked.includes("fetch"));

    await app.click("Download");
    await app.until(says, "Downloading version 1.1.0…");
    await app.emit("update", 40);
    await app.until(() => document.querySelector("progress").value === 40);
    downloaded(Promise.reject("The download failed. It has changed."));
    await app.until(says, "It has changed.");
    await app.click("Check for updates");
    await app.click("Download");
    await app.until(says, "Downloading version 1.1.0…");
    downloaded();
    await app.until(says, "Version 1.1.0 is ready.");

    // Another program keeps the database busy while something is still to be stored.
    db = new DatabaseSync(join(app.data, "synapse.sqlite"));
    db.exec("BEGIN IMMEDIATE");
    await app.click("New project");
    await app.type("Last minute plans");
    await app.click("Save project");
    await about(app);
    await app.click("Close and update");
    await app.until(says, "Closing Synapse…");
    assert.ok(!(await app.stored()).includes("Last minute plans"));
    assert.ok(!asked.includes("install"));
    db.exec("ROLLBACK");
    db.close();
    db = null;
    while (!asked.includes("install"))
      await app.until(says, "Closing Synapse…");
    assert.ok((await app.stored()).includes("Last minute plans"));
    assert.deepEqual(app.problems, []);
  },
);

test(
  "nothing is interrupted, and a refused installer gives the window back",
  { timeout: 120_000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "synapse-cli-"));
    let install, app;
    t.after(async () => {
      try {
        await app?.close();
      } finally {
        await removeTree(folder);
      }
    });
    app = await open(null, {
      signal: t.signal,
      machine: { cli: { claude: await clock(folder) } },
      commands: {
        about: () => ({ version: "1.0.0", updates: true, notices: true }),
        find_update: () => ({ version: "1.1.0" }),
        fetch_update: () => {},
        install_update: () => new Promise((_, reject) => (install = reject)),
      },
    });
    const open_ = () =>
      [...document.querySelectorAll("dialog[open]")].map((x) => x.ariaLabel);
    await enable(app);
    await app.click("About & updates");
    await app.click("Check for updates");
    await app.click("Download");
    // The stand-in needs two seconds to say its version.
    await app.click("Check sign-in");
    await app.click("Close and update");
    await app.until(says, "Finish or stop what is running first.");
    assert.equal(install, undefined);
    await app.until(says, "Signed in");

    await app.click("Close and update");
    while (!install) await app.until(says, "installs version 1.1.0");
    await app.press("Control+k");
    await app.press("Escape", 3);
    assert.deepEqual(await app.run(open_), ["Updating Synapse"]);
    install("The installer did not start. Access denied.");
    await app.until(says, "Access denied.");
    assert.deepEqual(await app.run(open_), []);
    await app.press("Control+k");
    await app.until(() => document.querySelector("dialog[open]"));
    assert.deepEqual(app.problems, []);
  },
);

test(
  "a copy that cannot update itself says what to do instead",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t);
    await about(app);
    await app.until(says, "This copy was built from source.");
    assert.ok(!(await app.run(says, "Check for updates")));
    assert.ok(!(await app.run(says, "Third-party notices")));
  },
);
