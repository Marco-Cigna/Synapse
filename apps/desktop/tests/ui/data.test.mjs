import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { open } from "./harness.mjs";

const titles = () =>
  [...document.querySelectorAll(".chatrow button:first-child")].map((x) =>
    x.innerText.trim(),
  );
const toast = (text) =>
  document.querySelector(".toast")?.innerText.includes(text);

test(
  "conversations are exported and deleted, on screen and on disk",
  { timeout: 120_000 },
  async (t) => {
    let suggested;
    const app = await open(t, {
      commands: {
        pick: ({ save }) => join(app.folder, (suggested = save)),
      },
    });
    // Without a model the message fails, but it is kept with the conversation.
    await app.message("Where is the walrus?");
    await app.until(() => document.querySelector(".amber[role=status]"));
    await app.press("Control+n");
    await app.until(() => document.querySelectorAll(".chatrow").length === 2);
    await app.message("Unrelated question");
    await app.click("Where is the walrus?");
    await app.click("Export or delete conversation");
    assert.match(await app.text(), /2 messages/);
    await app.click("Export Markdown");
    await app.until(toast, "Exported to");
    assert.equal(suggested, "Where is the walrus.md");
    const text = await readFile(join(app.folder, suggested), "utf8");
    assert.match(
      text,
      /^# Where is the walrus\?\n\n## You · [-\d]+ [:\d]+\n\nWhere is the walrus\?/,
    );

    assert.ok((await app.stored()).includes("walrus"));
    await app.click("Export or delete conversation");
    await app.click("Delete conversation…");
    assert.equal(
      await app.run(() => document.activeElement.innerText),
      "Cancel",
    );
    await app.click("Delete conversation");
    await app.until(toast, "Conversation deleted");
    assert.deepEqual(await app.run(titles), ["Unrelated question"]);
    assert.ok(!(await app.stored()).includes("walrus"));

    // The last one leaves an empty conversation, and all of it survives a restart.
    await app.click("Export or delete conversation");
    await app.click("Delete conversation…");
    await app.click("Delete conversation");
    await app.until(() => document.querySelector(".suggestions"));
    assert.deepEqual(await app.run(titles), ["New conversation"]);
    await app.message("Still working?");
    await app.until(() => document.querySelector(".turn.mine"));
    await app.until(() => document.querySelector(".amber[role=status]"));
    await app.load();
    assert.deepEqual(await app.run(titles), ["Still working?"]);
    assert.ok(!(await app.text()).includes("Save failed"));
    assert.deepEqual(app.problems, []);
  },
);

test(
  "a task made from a deleted conversation stays, and the window says so",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t);
    await app.message("Where is the walrus?");
    await app.until(() => document.querySelector(".amber[role=status]"));
    await app.click("Make task");
    await app.click("Add to queue");
    await app.click("Original conversation");
    await app.click("Export or delete conversation");
    await app.click("Delete conversation…");
    assert.match(
      await app.text(),
      /1 task made from this conversation will stay/,
    );
    await app.click("Delete conversation");
    await app.until(toast, "Conversation deleted");
    assert.deepEqual(await app.run(titles), ["Where is the walrus?"]);
    await app.click("Tasks");
    await app.until(() => document.querySelector(".inspector"));
    assert.ok(!(await app.text()).includes("Original conversation"));
    assert.deepEqual(app.problems, []);
  },
);

test(
  "an export never leaves out something that could not be stored",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t, {
        commands: { pick: ({ save }) => join(app.folder, save) },
      }),
      change = (sql) => {
        const db = new DatabaseSync(join(app.data, "synapse.sqlite"));
        try {
          db.exec("PRAGMA busy_timeout = 5000");
          db.exec(sql);
        } finally {
          db.close();
        }
      },
      alert = () => document.querySelector("dialog [role=alert]")?.innerText;
    change(
      "CREATE TRIGGER t BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT, 'No space'); END",
    );
    await app.message("Is this stored?");
    await app.until(() => document.body.innerText.includes("Save failed"));
    await app.click("Export or delete conversation");
    await app.click("Export Markdown");
    assert.equal(await app.until(alert), "No space");
    const file = join(app.folder, "Is this stored.md");
    assert.ok(!existsSync(file));
    change("DROP TRIGGER t");
    await app.click("Export Markdown");
    await app.until(toast, "Exported to");
    assert.match(await readFile(file, "utf8"), /Is this stored\?/);
    assert.ok(!(await app.text()).includes("Save failed"));
    assert.deepEqual(app.problems, []);
  },
);

test(
  "a project is deleted from its details, and usage from its own page",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t, {
      commands: { pick: ({ save }) => join(app.folder, save) },
    });
    await app.click("New project");
    await app.type("Secret plans");
    await app.click("Save project");
    await app.message("Launch on Tuesday");
    await app.until(() => document.querySelector(".amber[role=status]"));
    await app.click("Project details");
    await app.click("Export or delete…");
    await app.click("Export JSON");
    await app.until(toast, "Exported to");
    const file = join(app.folder, "Secret plans.json");
    const { projects, threads } = JSON.parse(await readFile(file, "utf8"));
    assert.equal(projects[0].name, "Secret plans");
    assert.ok(threads.some((x) => x.title === "Launch on Tuesday"));
    await app.click("Project details");
    await app.click("Export or delete…");
    await app.click("Delete project…");
    await app.click("Delete project");
    await app.until(toast, "Project deleted");
    const left = await app.stored();
    assert.ok(!left.includes("Secret plans") && !left.includes("Tuesday"));

    await app.click("Usage");
    await app.click("Export CSV");
    await app.until(toast, "Exported to");
    const table = (await readdir(app.folder)).find((x) => x.endsWith(".csv"));
    assert.match(
      await readFile(join(app.folder, table), "utf8"),
      /time,provider/,
    );
    await app.click("Delete records…");
    await app.click("Delete usage records");
    await app.until(toast, "Usage records deleted");
    assert.deepEqual(app.problems, []);
  },
);
