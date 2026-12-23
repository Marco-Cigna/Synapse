import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { open } from "./harness.mjs";

const says = (text) => document.body.innerText.includes(text);
async function about(app) {
  await app.click("Settings");
  await app.click("About & updates");
}

test("an update waits for a click at every step, and for the last change to be stored", async (t) => {
  const asked = [];
  let answer = () => {
      throw "The check for updates failed. No connection.";
    },
    downloaded;
  const app = await open(t, {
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
  downloaded();
  await app.until(says, "Version 1.1.0 is ready.");

  // Another program keeps the database busy while something is still to be stored.
  const db = new DatabaseSync(join(app.data, "synapse.sqlite"));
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
  while (!asked.includes("install")) await app.until(says, "Closing Synapse…");
  assert.ok((await app.stored()).includes("Last minute plans"));
  assert.deepEqual(app.problems, []);
});

test("a copy that cannot update itself says what to do instead", async (t) => {
  const app = await open(t);
  await about(app);
  await app.until(says, "This copy was built from source.");
  assert.ok(!(await app.run(says, "Check for updates")));
  assert.ok(!(await app.run(says, "Third-party notices")));
});
