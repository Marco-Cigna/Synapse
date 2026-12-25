import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { cleanText, cleanValue, clipText, fileName } from "../../src/state.ts";
import { choose, enable } from "./clock.mjs";
import { open } from "./harness.mjs";

const execFileAsync = promisify(execFile);

async function buildSplitStreamCli(folder) {
  const source = `using System;
using System.Text;
using System.Threading;
static class SplitStreamCli {
  static void Main(string[] args) {
    if (args.Length > 0 && args[0] == "auth") {
      Console.WriteLine("{\\"loggedIn\\": true, \\"apiProvider\\": \\"firstParty\\"}");
      return;
    }
    Console.In.ReadToEnd();
    var stdout = Console.OpenStandardOutput();
    byte[] line1 = Encoding.UTF8.GetBytes("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"Split bytes \\uD83D\\uDE80 and accent e\\"}}}");
    int splitAt = Array.IndexOf(line1, (byte)0xF0) + 2;
    if (splitAt < 2) throw new Exception("Expected UTF-8 0xF0 lead byte");
    stdout.Write(line1, 0, splitAt);
    stdout.Flush();
    Thread.Sleep(50);
    stdout.Write(line1, splitAt, line1.Length - splitAt);
    stdout.WriteByte((byte)'\\n');
    stdout.Flush();
    Thread.Sleep(50);
    byte[] line2 = Encoding.UTF8.GetBytes("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"\\u0301 and family \\uD83D\\uDC68\\u200D\\uD83D\\uDC69\\u200D\\"}}}\\n");
    stdout.Write(line2, 0, line2.Length);
    stdout.Flush();
    Thread.Sleep(50);
    byte[] line3 = Encoding.UTF8.GetBytes("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"\\uD83D\\uDC67\\"}}}\\n");
    stdout.Write(line3, 0, line3.Length);
    stdout.Flush();
    byte[] done = Encoding.UTF8.GetBytes("{\\"type\\": \\"result\\", \\"is_error\\": false}\\n");
    stdout.Write(done, 0, done.Length);
    stdout.Flush();
  }
}`;
  const cs = join(folder, "split-stream.cs");
  const exe = join(folder, "split-claude.exe");
  await writeFile(cs, source, "utf8");
  await execFileAsync(
    `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    ["/nologo", `/out:${exe}`, cs],
  );
  return exe;
}

test("clipText, fileName and cleanValue protect graphemes and replace lone surrogates in under 5 ms for 7 MB", (t) => {
  assert.equal(clipText("a".repeat(63) + "🚀", 64), "a".repeat(63));
  assert.equal(clipText("a".repeat(62) + "🚀", 64), "a".repeat(62) + "🚀");
  assert.equal(clipText("a".repeat(63) + "e\u0301", 64), "a".repeat(63));
  assert.equal(clipText("a".repeat(60) + "👨‍👩‍👧‍👦", 64), "a".repeat(60));
  assert.equal(clipText("🇺🇸".repeat(20), 64), "🇺🇸".repeat(16));
  assert.equal(clipText("👩🏽‍💻".repeat(12), 64), "👩🏽‍💻".repeat(9));
  assert.equal(clipText("1️⃣".repeat(25), 64), "1️⃣".repeat(21));
  assert.equal(clipText("e" + "\u0301".repeat(70), 64), "");
  assert.equal(clipText("bad\uD83Dtitle", 64), "bad\uFFFDtitle");
  assert.equal(cleanText("high\uD83Dlow\uDE80ok🚀"), "high\uFFFDlow\uFFFDok🚀");
  assert.equal(cleanText("\uD83D\uD83D\uDE80"), "\uFFFD🚀");
  assert.equal(cleanText("\uD83D\uDE80\uDE80"), "🚀\uFFFD");
  assert.equal(cleanText("\uDE80\uD83D"), "\uFFFD\uFFFD");

  for (const valid of [
    "Plain ASCII 123",
    "日本語とÜbung · مرحبا",
    "e\u0301 🚀 𝄞 👨‍👩‍👧‍👦 👩🏽‍💻 🇺🇸 1️⃣",
  ]) {
    assert.equal(cleanText(valid), valid);
    const wrapped = { text: valid, nested: [valid] };
    assert.equal(cleanValue(wrapped), wrapped);
  }

  assert.equal(fileName("b".repeat(59) + "🚀"), "b".repeat(59));
  assert.equal(fileName("b".repeat(59) + "e\u0301"), "b".repeat(59));
  assert.equal(fileName("b".repeat(55) + "👨‍👩‍👧‍👦"), "b".repeat(55));
  assert.equal(fileName("report\uD83Ddraft"), "report\uFFFDdraft");

  const dirty = {
    changed: {
      threads: [
        {
          id: "t1",
          title: "bad\uD83Dtitle",
          messages: [{ role: "user", content: "msg\uDE80body🚀" }],
        },
      ],
      tasks: [{ id: "k1", title: "task\uD83D", brief: "brief\uDE80" }],
      projects: [{ id: "p1", name: "proj\uD83D" }],
    },
    settings: { instructions: "inst\uD83D", ["k\uD83D"]: "v\uDE80" },
    path: "C:/tmp/file\uD83D.md",
  };
  const cleaned = cleanValue(dirty);
  assert.equal(cleaned.changed.threads[0].title, "bad\uFFFDtitle");
  assert.equal(
    cleaned.changed.threads[0].messages[0].content,
    "msg\uFFFDbody🚀",
  );
  assert.equal(cleaned.changed.tasks[0].title, "task\uFFFD");
  assert.equal(cleaned.changed.tasks[0].brief, "brief\uFFFD");
  assert.equal(cleaned.changed.projects[0].name, "proj\uFFFD");
  assert.equal(cleaned.settings.instructions, "inst\uFFFD");
  assert.equal(cleaned.settings["k\uFFFD"], "v\uFFFD");
  assert.equal(cleaned.path, "C:/tmp/file\uFFFD.md");

  let reassembled = "";
  reassembled += "Pair \uD83D";
  reassembled += "\uDE80 whole";
  assert.equal(cleanValue({ content: reassembled }).content, "Pair 🚀 whole");

  const body = "x".repeat(1450);
  const bigSave = {
    op: "save",
    order: {
      current: "t1",
      paused: false,
      threads: ["t1"],
      projects: ["p1"],
      tasks: [],
    },
    changed: {
      threads: [
        {
          id: "t1",
          project: "p1",
          title: "Large save",
          messages: Array.from({ length: 5000 }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "assistant",
            content: `${i}: ${body}`,
            time: 1760000000000 + i,
          })),
        },
      ],
      projects: [],
      tasks: [],
    },
  };
  const bytes = Buffer.byteLength(JSON.stringify(bigSave), "utf8");
  assert.ok(bytes >= 7 * 1024 * 1024, `expected >= 7 MB, got ${bytes}`);

  cleanValue(bigSave);
  const cleanTimes = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const res = cleanValue(bigSave);
    cleanTimes.push(performance.now() - t0);
    assert.equal(res, bigSave);
  }
  cleanTimes.sort((a, b) => a - b);
  const cleanMedian = cleanTimes[5];
  t.diagnostic(
    `cleanValue on ${(bytes / (1024 * 1024)).toFixed(2)} MB clean save: median ${cleanMedian.toFixed(2)} ms, max ${cleanTimes[9].toFixed(2)} ms`,
  );
  assert.ok(
    cleanMedian < 5,
    `clean 7 MB check took ${cleanMedian.toFixed(2)} ms`,
  );

  bigSave.changed.threads[0].messages[4999].content += "\uD83D";
  const dirtyTimes = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const res = cleanValue(bigSave);
    dirtyTimes.push(performance.now() - t0);
    assert.ok(res.changed.threads[0].messages[4999].content.endsWith("\uFFFD"));
  }
  dirtyTimes.sort((a, b) => a - b);
  const dirtyMedian = dirtyTimes[5];
  t.diagnostic(
    `cleanValue on ${(bytes / (1024 * 1024)).toFixed(2)} MB dirty save: median ${dirtyMedian.toFixed(2)} ms, max ${dirtyTimes[9].toFixed(2)} ms`,
  );
  assert.ok(
    dirtyMedian < 5,
    `dirty 7 MB check took ${dirtyMedian.toFixed(2)} ms`,
  );
});

test(
  "a 63-letter title followed by an emoji, lone surrogates and split streamed characters all save cleanly",
  { timeout: 120_000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "synapse-text-ui-"));
    let app;
    t.after(async () => {
      try {
        await app?.close();
      } finally {
        await rm(folder, { recursive: true, force: true, maxRetries: 10 });
      }
    });
    const cliExe = await buildSplitStreamCli(folder);
    const savedNames = [];
    const saves = [];
    const settledSaves = new Map();
    app = await open(null, {
      signal: t.signal,
      machine: { cli: { claude: cliExe } },
      onRequest(msg) {
        if (msg.op === "save") {
          saves.push({ id: msg.id, body: JSON.stringify(msg.changed || {}) });
        }
      },
      onEvent(e) {
        if (e.kind === "done" || e.kind === "error") {
          settledSaves.set(e.id, e);
        }
      },
      commands: {
        pick: ({ save }) => {
          savedNames.push(save);
          return join(app.folder, save);
        },
      },
    });

    async function waitSaved(needle) {
      for (let i = 0; i < 200; i++) {
        for (let j = saves.length - 1; j >= 0; j--) {
          const item = saves[j];
          if (!item.body.includes(needle)) continue;
          const ev = settledSaves.get(item.id);
          if (ev) {
            assert.equal(
              ev.kind,
              "done",
              `Save containing ${JSON.stringify(needle)} failed: ${JSON.stringify(ev.data)}`,
            );
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.fail(
        `Timed out waiting for save containing ${JSON.stringify(needle)}`,
      );
    }

    const edgePrompt = "a".repeat(63) + "🚀";
    await app.message(edgePrompt);
    await app.until(() => document.querySelector(".amber[role=status]"));
    await waitSaved("a".repeat(63));
    await app.message("Follow-up saved cleanly");
    await app.until(
      () => document.querySelectorAll(".amber[role=status]").length === 2,
    );
    await waitSaved("Follow-up saved cleanly");
    assert.ok(!(await app.text()).includes("Save failed"));

    await app.load();
    assert.equal(
      await app.run(() => document.querySelector(".tree [aria-current]").title),
      "a".repeat(63),
    );
    assert.ok((await app.text()).includes("Follow-up saved cleanly"));

    await app.click("New project");
    await app.run(() => {
      const input = document.querySelector("dialog input");
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set;
      setter.call(input, "Proj\uD83DName");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await app.click("Save project");
    await app.until(
      () =>
        !document.querySelector("dialog[open]") &&
        document.querySelector(".composer textarea"),
    );

    await app.run(() => {
      const box = document.querySelector(".composer textarea");
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      ).set;
      setter.call(box, "b".repeat(59) + "🚀 and lone \uD83D surrogate");
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.focus();
    });
    await app.press("Enter");
    await app.until(() => document.querySelector(".amber[role=status]"));
    assert.ok(!(await app.text()).includes("Save failed"));

    await app.click("Export or delete conversation");
    await app.click("Export Markdown");
    await app.until(() =>
      document.querySelector(".toast")?.innerText.includes("Exported to"),
    );
    assert.equal(savedNames[0], "b".repeat(59) + ".md");
    const exportedMd = await readFile(join(app.folder, savedNames[0]), "utf8");
    assert.ok(exportedMd.includes("and lone \uFFFD surrogate"));

    await app.run(() => document.querySelector(".composer textarea").focus());
    await app.message("c".repeat(69) + "🚀 task seed");
    await app.until(
      () => document.querySelectorAll(".amber[role=status]").length === 2,
    );
    await app.click("Make task");
    await app.until(() => document.querySelector("dialog[open] input"));
    assert.equal(
      await app.run(() => document.querySelector("dialog[open] input").value),
      "c".repeat(69),
    );
    await app.click("Add to queue");
    await app.until(
      () =>
        !document.querySelector("dialog[open]") &&
        document.querySelector(".inspector"),
    );

    await app.click("New task");
    await app.until(() => document.querySelector("dialog[open] input"));
    await app.run(() => {
      const input = document.querySelector("dialog[open] input");
      const box = document.querySelector("dialog[open] textarea");
      const setIn = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set;
      const setTa = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      ).set;
      setIn.call(input, "Task\uD83DTitle");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      setTa.call(box, "Brief\uDE80Body");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await app.click("Add to queue");
    await app.until(
      () =>
        !document.querySelector("dialog[open]") &&
        document.querySelector(".inspector"),
    );
    assert.ok(!(await app.text()).includes("Save failed"));

    await app.click("Settings");
    await app.until(() => document.querySelector("details"));
    await app.run(() => {
      document.querySelectorAll("details").forEach((d) => (d.open = true));
      const box = document.querySelector("textarea");
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      ).set;
      setter.call(box, "System\uD83DNote");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await app.click("Save profile");
    await app.until(() =>
      document.querySelector(".toast")?.innerText.includes("Profile saved"),
    );
    await app.run(() => document.querySelector(".toast")?.click());
    await app.until(() => !document.querySelector(".toast"));

    await enable(app);
    await app.click("New chat");
    await choose(app, "claude");
    await app.run(() => document.querySelector("textarea").focus());
    await app.message("Test split stream");
    await app.until(() =>
      document.querySelector(".answer .rich")?.textContent?.includes("👨‍👩‍👧"),
    );
    await app.until(() => document.querySelector(".replyStats summary"));
    await waitSaved("👨‍👩‍👧");
    await waitSaved("Task\uFFFDTitle");
    await waitSaved("Proj\uFFFDName");

    const db = new DatabaseSync(join(app.data, "synapse.sqlite"), {
      readOnly: true,
    });
    try {
      const items = db
        .prepare("SELECT kind, payload FROM items")
        .all()
        .map((r) => ({ kind: r.kind, obj: JSON.parse(r.payload) }));
      const loadMessages = (th) => {
        if (Array.isArray(th.messages)) return th.messages;
        assert.equal(th.messages, null);
        return db
          .prepare("SELECT payload FROM messages WHERE thread=? ORDER BY seq")
          .all(th.id)
          .map((row) => JSON.parse(row.payload));
      };
      const threads = items
        .filter((r) => r.kind === "threads")
        .map((r) => ({ ...r.obj, messages: loadMessages(r.obj) }));
      const tasks = items.filter((r) => r.kind === "tasks").map((r) => r.obj);
      const projects = items
        .filter((r) => r.kind === "projects")
        .map((r) => r.obj);
      const profile = JSON.parse(
        db
          .prepare("SELECT payload FROM profiles ORDER BY rev DESC LIMIT 1")
          .get().payload,
      );

      const userTexts = (th) =>
        th.messages.filter((m) => m.role === "user").map((m) => m.content);
      const edgeThread = threads.find((th) => th.title === "a".repeat(63));
      assert.ok(edgeThread);
      assert.deepEqual(userTexts(edgeThread), [
        edgePrompt,
        "Follow-up saved cleanly",
      ]);

      const repairedThread = threads.find((th) =>
        th.messages.some(
          (m) =>
            m.content ===
            "b".repeat(59) + "\u{1F680} and lone \uFFFD surrogate",
        ),
      );
      assert.ok(repairedThread);
      assert.deepEqual(userTexts(repairedThread), [
        "b".repeat(59) + "\u{1F680} and lone \uFFFD surrogate",
        "c".repeat(69) + "\u{1F680} task seed",
      ]);

      const streamedThread = threads.find((th) =>
        userTexts(th).includes("Test split stream"),
      );
      assert.ok(streamedThread);
      assert.deepEqual(
        streamedThread.messages
          .filter((m) => m.role === "assistant")
          .map((m) => m.content),
        [
          "Split bytes \u{1F680} and accent e\u0301 and family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
        ],
      );
      assert.ok(tasks.some((k) => k.title === "c".repeat(69)));
      assert.ok(
        tasks.some(
          (k) => k.title === "Task\uFFFDTitle" && k.brief === "Brief\uFFFDBody",
        ),
      );
      assert.ok(projects.some((p) => p.name === "Proj\uFFFDName"));
      assert.equal(profile.instructions, "System\uFFFDNote");
    } finally {
      db.close();
    }
    assert.deepEqual(app.problems, []);
  },
);
