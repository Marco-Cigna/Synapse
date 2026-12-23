import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { open } from "./harness.mjs";

/** Every byte in the data folder, to see what is left on disk. */
async function stored(folder) {
  const found = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = found.filter((x) => x.isFile());
  return Buffer.concat(
    await Promise.all(files.map((x) => readFile(join(x.parentPath, x.name)))),
  );
}
const titles = () =>
  [...document.querySelectorAll(".chatrow button:first-child")].map((x) =>
    x.innerText.trim(),
  );
const toast = (text) =>
  document.querySelector(".toast")?.innerText.includes(text);

test("conversations are exported and deleted, on screen and on disk", async (t) => {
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
    /^# Where is the walrus\?\n\n## You\n\nWhere is the walrus\?/,
  );

  assert.ok((await stored(app.data)).includes("walrus"));
  await app.click("Export or delete conversation");
  await app.click("Delete conversation…");
  assert.equal(await app.run(() => document.activeElement.innerText), "Cancel");
  await app.click("Delete conversation");
  await app.until(toast, "Conversation deleted");
  assert.deepEqual(await app.run(titles), ["Unrelated question"]);
  assert.ok(!(await stored(app.data)).includes("walrus"));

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
});

test("a project is deleted from its details, and usage from its own page", async (t) => {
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
  const left = await stored(app.data);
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
});
