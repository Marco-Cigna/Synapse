import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { open } from "./harness.mjs";

test("confirm a project test, stop it with the keyboard and hear the result", async (t) => {
  const app = await open(t),
    cwd = join(app.folder, "project"),
    git = (...args) =>
      execFileSync("git", ["-c", "core.hooksPath=NUL", ...args], { cwd });
  await mkdir(cwd);
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@example.invalid");
  await writeFile(
    join(cwd, "test_run.py"),
    "import time, unittest\nclass Tests(unittest.TestCase):\n    def test_run(self): time.sleep(1)\n",
  );
  git("add", ".");
  git("commit", "-qm", "fixture");

  await app.click("Tasks");
  await app.click("New task");
  await app.run(() => document.querySelector("dialog input").focus());
  await app.type("Review a change");
  await app.run(() => document.querySelector("dialog textarea").focus());
  await app.type("Check the wait time");
  await app.click("Add to queue");
  await app.click("Check a patch");
  await app.run(() => document.querySelector("dialog input").focus());
  await app.type(cwd);
  await app.run(() => document.querySelector("dialog textarea").focus());
  await app.type(
    "--- a/test_run.py\n+++ b/test_run.py\n@@ -1,3 +1,3 @@\n import time, unittest\n class Tests(unittest.TestCase):\n-    def test_run(self): time.sleep(1)\n+    def test_run(self): time.sleep(12)\n",
  );
  await app.click("Create preview");
  await app.click("Run tests");
  await app.until(() =>
    document.querySelector(".review .notice")?.innerText.includes("Run python"),
  );
  await app.click("Confirm");
  await app.until(() => document.activeElement.innerText === "Stop");
  await app.click("Tasks");
  await app.click("Review changes");
  await app.until(() => document.activeElement.innerText === "Stop");
  await app.press("Enter");
  await app.until(() =>
    document
      .querySelector("[role=status] .toast")
      ?.innerText.includes("Tests stopped"),
  );
  assert.match(await app.text(), /Tests required/);
  await app.click("Run tests");
  await app.click("Cancel");
  assert.deepEqual(app.problems, []);
});
