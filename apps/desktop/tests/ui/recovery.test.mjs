import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createAppFolder, removeTree } from "./harness.mjs";

const axe = await readFile(
  createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
  "utf8",
);

async function checkQuestion(app) {
  await app.run((source) => {
    (0, eval)(source);
  }, axe);
  for (const size of [
    [960, 492, 2],
    [683, 344, 2],
    [1320, 848, 1],
  ]) {
    await app.resize(...size);
    const faults = await app.run(async () => {
      const question = document.querySelector(
        '[aria-label="Interrupted work"]',
      );
      const { violations } = await window.axe.run(question, {
        runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
      });
      const issues = violations.map((v) => v.id);
      for (const button of question.querySelectorAll("button")) {
        const box = button.getBoundingClientRect();
        if (
          box.left < 0 ||
          box.right > innerWidth ||
          box.top < 0 ||
          box.bottom > innerHeight
        )
          issues.push(button.innerText);
      }
      return issues;
    });
    assert.deepEqual(faults, [], size.join("x"));
  }
}

async function enter(app, name) {
  await app.until(
    (name) =>
      [...document.querySelectorAll("button:enabled")].some(
        (x) => x.innerText.trim() === name,
      ),
    name,
  );
  for (let n = 0; n < 100; n++) {
    if (
      await app.run(
        (name) =>
          document.activeElement.matches("button:enabled") &&
          document.activeElement.innerText.trim() === name,
        name,
      )
    ) {
      await app.press("Enter");
      return;
    }
    await app.press("Tab");
  }
  assert.fail("Cannot reach " + name);
}

test(
  "keyboard recovery from an interrupted reply, preview, check and branch",
  { timeout: 120_000 },
  async (t) => {
    const owned = await createAppFolder("synapse-recover-"),
      folder = owned.path,
      cwd = join(folder, "project"),
      deadline = Date.now() + 115_000;
    const remainingMs = () => {
      if (t.signal.aborted) {
        throw Error("Browser test timed out or was cancelled");
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw Error("Recovery test exceeded its 115s budget");
      }
      return left;
    };
    let app;
    t.after(async () => {
      const errors = [];
      try {
        await app?.close();
      } catch (err) {
        errors.push(err);
      }
      try {
        await owned.dispose({ deadline: deadline + 3500 });
      } catch (err) {
        errors.push(err);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length)
        throw new AggregateError(errors, errors.map(String).join("; "));
    });
    await mkdir(cwd);
    const workerTmp = join(folder, "worker-tmp");
    await mkdir(workerTmp);
    const git = (...args) =>
      execFileSync("git", ["-c", "core.hooksPath=NUL", ...args], {
        cwd,
        encoding: "utf8",
      });
    git("init", "-q");
    git("config", "user.name", "Tester");
    git("config", "user.email", "test@example.invalid");
    git("config", "core.autocrlf", "false");
    await writeFile(
      join(cwd, "test_run.py"),
      "import unittest\nclass Tests(unittest.TestCase):\n    def test_run(self): pass\n",
    );
    git("add", ".");
    git("commit", "-qm", "fixture");
    await writeFile(
      join(folder, "worker.py"),
      `import os,signal,sys
from pathlib import Path
sys.path.insert(0,os.environ["ENGINE_DIR"])
import worker
def pause(kind):
    if os.environ["PAUSE_AT"]==kind:
        Path(__file__).with_name(kind).touch()
        os.kill(os.getpid(), signal.SIGTERM)
def answer(state,runtime):
    pause("answer")
    runtime.context.send("text",text="Ready for review")
    return state
worker.workflow.fit=lambda state,runtime:state
worker.workflow.answer=answer
command=worker.review.command
def intercept(folder,args,*a,**kw):
    if "unittest" in args: pause("check")
    if "update-ref" in args: pause("apply")
    if "apply" in args: pause("preview")
    return command(folder,args,*a,**kw)
worker.review.command=intercept
decide=worker.decide
def cut(db,req):
    result=decide(db,req)
    pause("decision")
    return result
worker.decide=cut
worker.main()
`,
    );
    async function launch(kind) {
      app = await owned.open(null, {
        engineDir: folder,
        signal: t.signal,
        maxDurationMs: remainingMs(),
        env: {
          ENGINE_DIR: resolve(import.meta.dirname, "../../../../engine"),
          PAUSE_AT: kind,
          TEMP: workerTmp,
          TMP: workerTmp,
          TMPDIR: workerTmp,
        },
      });
    }
    async function crash(kind, next, label) {
      const marker = join(folder, kind);
      const waitUntil = Math.min(deadline, Date.now() + 20_000);
      while (
        !existsSync(marker) &&
        Date.now() < waitUntil &&
        !t.signal.aborted
      ) {
        await sleep(50, null, { ref: false });
      }
      if (!existsSync(marker)) {
        const reason = t.signal.aborted
          ? "aborted"
          : await app.text().catch((err) => String(err?.message || err));
        assert.fail(`${kind} did not start ${reason}`);
      }
      const worker = app.engine;
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        await Promise.race([
          new Promise((r) => worker.once("exit", r)),
          sleep(Math.min(5000, Math.max(0, deadline - Date.now())), null, {
            ref: false,
          }),
        ]);
      }
      assert.ok(
        !worker || worker.exitCode !== null || worker.signalCode !== null,
        `${kind} worker did not exit after creating marker`,
      );
      const current = app;
      app = undefined;
      await current.close();
      owned.check();
      await removeTree(marker, { budgetMs: 2000, deadline });
      await launch(kind === "decision" ? next : "decision");
      await enter(app, "Tasks");
      await app.until(
        (label) =>
          document
            .querySelector('[aria-label="Interrupted work"] [role=alert]')
            ?.innerText.includes(label),
        label,
      );
      await checkQuestion(app);
      await enter(app, "Retry");
      if (kind !== "decision") await crash("decision", next, label);
    }
    await launch("answer");
    await enter(app, "Tasks");
    await enter(app, "New task");
    await app.until(() => document.activeElement.tagName === "INPUT");
    await app.type("Recovery");
    await app.press("Tab", 2);
    await app.type("Verify a change");
    await enter(app, "Add to queue");
    await enter(app, "Run task");
    await crash("answer", "preview", "Reply");
    await app.until(() => document.body.innerText.includes("Ready for review"));
    await enter(app, "Tasks");
    await enter(app, "Check a patch");
    await app.until(() => document.activeElement.tagName === "INPUT");
    await app.type(cwd);
    await app.press("Tab", 2);
    await app.type(
      "--- a/test_run.py\n+++ b/test_run.py\n@@ -1,3 +1,3 @@\n import unittest\n class Tests(unittest.TestCase):\n-    def test_run(self): pass\n+    def test_run(self): self.assertTrue(True)\n",
    );
    await enter(app, "Create preview");
    await crash("preview", "check", "Patch preview");
    await enter(app, "Run tests");
    assert.equal(
      git("worktree", "list", "--porcelain").match(/^worktree /gm).length,
      2,
    );
    await enter(app, "Confirm");
    await crash("check", "apply", "test");
    const workerTmpEntries = await readdir(workerTmp);
    t.diagnostic(
      `recovery worker-tmp count after check crash: ${workerTmpEntries.length}`,
    );
    await enter(app, "Confirm");
    await enter(app, "Approve revision");
    await enter(app, "Apply to new branch");
    await enter(app, "Confirm");
    await crash("apply", "", "Branch creation");
    assert.equal(git("branch", "--list", "synapse/*"), "");
    await enter(app, "Confirm");
    await app.until(() =>
      document.querySelector(".review")?.innerText.includes("Local branch"),
    );
    assert.match(git("branch", "--list", "synapse/*"), /synapse\/[a-f0-9]{12}/);
    assert.deepEqual(app.problems, []);
  },
);
