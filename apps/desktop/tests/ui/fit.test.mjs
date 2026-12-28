import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { open, removeTree } from "./harness.mjs";

test(
  "first model by keyboard on a synthetic PC",
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "synapse-fit-"));
    const links = [];
    let app;
    t.after(async () => {
      try {
        await app?.close();
      } finally {
        await removeTree(dir);
      }
    });
    await writeFile(
      join(dir, "worker.py"),
      `import os,sys
sys.path.insert(0,os.environ["ENGINE_DIR"])
import worker,fit
fit.devices=lambda runtime: [dict(name="Sample graphics",total=6144,free=5120)]
fit.inference.RESERVE=2048
fit.inference.ram=lambda:[16384,6144]
worker.main()
`,
    );
    app = await open(null, {
      signal: t.signal,
      engineDir: dir,
      env: { ENGINE_DIR: resolve(import.meta.dirname, "../../../../engine") },
      commands: { open_link: ({ url }) => links.push(url) },
    });
    const axe = await readFile(
      createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
      "utf8",
    );
    for (const page of ["Conversation", "Settings"]) {
      if (page === "Settings") await app.click("Settings");
      await app.until(
        () => document.querySelectorAll(".model-option").length === 3,
      );
      assert.match(await app.text(), /Sample graphics/);
      await app.run(() =>
        document.querySelector(".model-guide .between button").focus(),
      );
      await app.press("Tab");
      assert.match(
        await app.run(() => document.activeElement.innerText),
        /Get this model/,
      );
      await app.press("Enter");
      for (const [w, h, scale] of [
        [1320, 848, 1],
        [960, 492, 2],
        [683, 344, 2],
        [320, 400, 2],
      ]) {
        await app.resize(w, h, scale);
        const issues = await app.run(async (source) => {
          window.axe || (0, eval)(source);
          const guide = document.querySelector(".model-guide");
          const result = await window.axe.run(guide, {
            runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
          });
          const faults = result.violations.map((v) => v.id);
          if (
            guide.scrollWidth > guide.clientWidth + 1 ||
            document.documentElement.scrollWidth > innerWidth
          )
            faults.push("overflow");
          return faults;
        }, axe);
        assert.deepEqual(issues, [], page + " at " + w);
      }
      await app.resize(1320, 848);
    }
    assert.equal(links.length, 2);
    for (const url of links)
      assert.match(url, /^https:\/\/huggingface\.co\/Qwen\/.+\.gguf$/);
  },
);
