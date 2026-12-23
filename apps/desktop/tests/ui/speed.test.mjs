import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clock, delays } from "./clock.mjs";
import { open } from "./harness.mjs";

test("a reply is on screen soon after the CLI wrote it", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "synapse-cli-"));
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 10 }));
  const app = await open(t, {
    machine: { cli: { claude: await clock(folder) } },
  });
  await delays(t, app);
  assert.deepEqual(app.problems, []);
});
