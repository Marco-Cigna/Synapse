import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { choose, clock, enable } from "./clock.mjs";
import { open, removeTree } from "./harness.mjs";

test(
  "a retry goes back to the provider of that reply and leaves the draft alone",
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
    const /** Who answered, and what the message box holds. */
      state = () => [
        [...document.querySelectorAll(".author h2")]
          .map((x) => x.innerText)
          .join(),
        document.querySelector("#picker").value,
        document.querySelector(".composer textarea").value,
      ],
      done = (replies) =>
        app.until(
          (replies) =>
            document.querySelectorAll(".author").length === replies &&
            document.querySelectorAll(".replyStats").length === replies,
          replies,
        );
    await enable(app);
    await app.click("Conversation");
    // Without a model the message fails, but it can be sent again.
    await app.message("Only for this PC");
    await done(1);
    await choose(app, "claude");
    await app.run(() => document.querySelector(".composer textarea").focus());
    await app.type("Not sent yet");
    await app.click("Retry with Local model");
    await done(2);
    assert.deepEqual(await app.run(state), [
      "Local model,Local model",
      "claude",
      "Not sent yet",
    ]);
    await app.run(() => document.querySelector(".composer textarea").focus());
    await app.press("Enter");
    await done(3);
    await choose(app, "local");
    await app.click("Retry with Claude Code · Local CLI");
    await done(4);
    assert.deepEqual(await app.run(state), [
      "Local model,Local model,Claude Code,Claude Code",
      "local",
      "",
    ]);
    const sent = await readFile(join(folder, "sent.txt"), "utf8");
    assert.deepEqual(sent.trim().split(/\s*\n/), [
      "Not sent yet",
      "Not sent yet",
    ]);
    assert.deepEqual(app.problems, []);
  },
);
