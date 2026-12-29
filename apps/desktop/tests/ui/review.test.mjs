import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { open } from "./harness.mjs";

async function enter(app, label) {
  await app.until(
    (name) =>
      [...document.querySelectorAll("button:enabled")].some(
        (b) => b.innerText.trim() === name,
      ),
    label,
  );
  for (let i = 0; i < 80; i++) {
    if (
      await app.run(
        (name) => document.activeElement.innerText?.trim() === name,
        label,
      )
    ) {
      await app.press("Enter");
      return;
    }
    await app.press("Tab");
  }
  assert.fail("Could not reach " + label);
}

test(
  "approve a checked patch and create its branch with the keyboard",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t),
      cwd = join(app.folder, "project"),
      git = (...args) =>
        execFileSync("git", ["-c", "core.hooksPath=NUL", ...args], {
          cwd,
          encoding: "utf8",
        });
    await mkdir(cwd);
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("config", "user.name", "Tester");
    git("config", "user.email", "tester@example.invalid");
    await writeFile(
      join(cwd, "test_run.py"),
      "import unittest\nclass Tests(unittest.TestCase):\n    def test_run(self): pass\n-- old\n",
    );
    git("add", ".");
    git("commit", "-qm", "fixture");
    await enter(app, "Tasks");
    await enter(app, "New task");
    await app.until(() => document.activeElement.tagName === "INPUT");
    await app.type("Verify a change");
    await app.press("Tab", 2);
    await app.type("Run the tests");
    await enter(app, "Add to queue");
    await enter(app, "Check a patch");
    await app.until(() => document.activeElement.tagName === "INPUT");
    await app.type(cwd);
    await app.press("Tab", 2);
    await app.type(
      "--- a/test_run.py\n+++ b/test_run.py\n@@ -1,4 +1,5 @@\n import unittest\n class Tests(unittest.TestCase):\n-    def test_run(self): pass\n+    def test_run(self): self.assertFalse(__import__('os').path.exists('../fail'))\n--- old\n+value = 1\n+++ value\n",
    );
    await enter(app, "Create preview");
    await app.until(() => document.querySelector(".diffrow.add code"));
    assert.deepEqual(
      await app.run(() =>
        [...document.querySelectorAll(".diffrow code")]
          .map((x) => x.textContent)
          .filter((text) => text.startsWith("--- ") || text.startsWith("+++ ")),
      ),
      ["--- old", "+++ value"],
    );
    await enter(app, "Run tests");
    await enter(app, "Confirm");
    await enter(app, "Approve revision");
    await app.until(() =>
      document
        .querySelector(".review [role=status]")
        ?.innerText.includes("Revision approved"),
    );
    const flag = join(app.data, "worktrees", "fail");
    await writeFile(flag, "");
    await enter(app, "Run tests");
    await enter(app, "Confirm");
    await app.until(() =>
      document
        .querySelector(".review")
        ?.innerText.includes("test failed or interrupted"),
    );
    await enter(app, "Tasks");
    assert.match(await app.text(), /python test failed or interrupted/);
    assert.doesNotMatch(await app.text(), /1 test passed/);
    await unlink(flag);
    await enter(app, "Review changes");
    await enter(app, "Run tests");
    await enter(app, "Confirm");
    await enter(app, "Approve revision");
    await app.until(() =>
      document
        .querySelector(".review [role=status]")
        ?.innerText.includes("Revision approved"),
    );
    await enter(app, "Tasks");
    await app.run(() => {
      const shell = window.__TAURI_INTERNALS__,
        invoke = shell.invoke;
      shell.invoke = (name, args) => {
        if (args?.message?.op === "review") {
          shell.invoke = invoke;
          return Promise.reject("Finish the active run first.");
        }
        return invoke(name, args);
      };
    });
    await enter(app, "Review changes");
    await enter(app, "Apply to new branch");
    await enter(app, "Confirm");
    await app.until(() =>
      document.querySelector(".review")?.innerText.includes("Local branch"),
    );
    assert.match(git("branch", "--list", "synapse/*"), /synapse\/[a-f0-9]{12}/);
    assert.deepEqual(app.problems, []);
  },
);

test(
  "confirm a project test, stop it with the keyboard and hear the result",
  { timeout: 120_000 },
  async (t) => {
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
      document
        .querySelector(".review .notice")
        ?.innerText.includes("Run python"),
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
  },
);
