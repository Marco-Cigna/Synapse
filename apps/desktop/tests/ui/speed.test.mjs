import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clock, delays } from "./clock.mjs";
import { open, removeTree } from "./harness.mjs";

test(
  "a reply is on screen soon after the CLI wrote it",
  { timeout: 120_000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "synapse-cli-"));
    let app;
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
    });
    await delays(t, app);
    assert.deepEqual(app.problems, []);
  },
);
