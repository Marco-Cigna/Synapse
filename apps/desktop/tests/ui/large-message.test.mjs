import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { makeWorkspace, seedDatabase } from "../perf/fixtures.mjs";
import { assertProfileSignedOut, open } from "./harness.mjs";

const execFileAsync = promisify(execFile);
const NATIVE_LIMIT = 16 * 1024 * 1024;
const TEST_TIMEOUT_MS = 120_000;
const COMPILER_TIMEOUT_MS = 30_000;
const TRANSIENT_FS_CODES = new Set([
  "EBUSY",
  "EPERM",
  "EACCES",
  "EMFILE",
  "ENOTEMPTY",
]);
const OVERSIZE_ERROR =
  "Workspace too large for a single save. Back up the database before continuing.";

async function waitForCondition(
  check,
  label,
  { timeoutMs = 15_000, signal } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw Error(`Test timed out or was cancelled while waiting for ${label}`);
    }
    const val = await check();
    if (val) return val;
    if (signal?.aborted) {
      throw Error(`Test timed out or was cancelled while waiting for ${label}`);
    }
    await sleep(50);
  }
  throw Error(`Timed out waiting for ${label}`);
}

async function removeOwnedDir(target, budgetMs = 3500) {
  if (!target) return;
  const end = Date.now() + budgetMs;
  while (true) {
    try {
      await rm(target, { recursive: true, force: true, maxRetries: 0 });
      return;
    } catch (err) {
      if (err?.code === "ENOENT") return;
      if (!TRANSIENT_FS_CODES.has(err?.code) || Date.now() >= end) throw err;
      await sleep(Math.min(100, Math.max(10, end - Date.now())));
    }
  }
}

async function cleanStaleBrowserDir(folder) {
  const browserDir = join(folder, "browser");
  if (!existsSync(browserDir)) return;
  await assertProfileSignedOut(browserDir);
  await removeOwnedDir(browserDir);
}

async function cleanupSession(folder, apps) {
  let firstError = null;
  let allAppsClosed = true;
  const record = (err) => {
    const wrapped = err instanceof Error ? err : Error(String(err));
    if (!firstError) firstError = wrapped;
  };
  for (const app of apps) {
    if (!app) continue;
    try {
      await app.close();
    } catch (err) {
      allAppsClosed = false;
      record(err);
    }
  }
  const browserDir = join(folder, "browser");
  let profileSafeToRemove = !existsSync(browserDir);
  if (!profileSafeToRemove && allAppsClosed) {
    try {
      await assertProfileSignedOut(browserDir);
      profileSafeToRemove = true;
    } catch (err) {
      record(err);
    }
  }
  if (profileSafeToRemove && allAppsClosed) {
    try {
      await removeOwnedDir(folder);
    } catch (err) {
      record(err);
    }
  } else if (existsSync(browserDir)) {
    record(Error("browser profile preserved after uncertain cleanup"));
  } else {
    try {
      await removeOwnedDir(folder);
    } catch (err) {
      record(err);
    }
  }
  if (firstError) {
    try {
      process.stderr.write(`[large-message cleanup] ${firstError.message}\n`);
    } catch {}
    throw firstError;
  }
}

function makeSeedWorkspace() {
  const ws = makeWorkspace({ threadCount: 2, messagesPerThread: 0 });
  ws.threads[0].title = "About tea";
  ws.threads[0].messages = [
    { role: "user", content: "Question 0 on tea", time: 1760000000000 },
    {
      role: "assistant",
      by: "Local model",
      provider: "local",
      cloud: false,
      content: "Answer 1 on tea.",
      time: 1760000001000,
      seconds: 0.2,
    },
    { role: "user", content: "Question 2 on tea", time: 1760000002000 },
    {
      role: "assistant",
      by: "Local model",
      provider: "local",
      cloud: false,
      content: "Answer 3 on tea.",
      time: 1760000003000,
      seconds: 0.2,
    },
  ];
  ws.threads[1].title = "About jam";
  ws.threads[1].messages = [
    { role: "user", content: "Jam prompt", time: 1760000004000 },
    {
      role: "assistant",
      by: "Local model",
      provider: "local",
      cloud: false,
      content:
        "## Jam Heading\n\nStill **formatted** with [safe](https://example.com/jam).",
      time: 1760000005000,
      seconds: 0.2,
    },
  ];
  return ws;
}

async function buildLargeReplyCli(folder, trapPort, signal) {
  const source = `using System;
static class LargeReplyCli {
  static void Main(string[] args) {
    if (args.Length > 0 && args[0] == "auth") {
      Console.WriteLine("{\\"loggedIn\\": true, \\"apiProvider\\": \\"firstParty\\"}");
      return;
    }
    string prompt = Console.In.ReadToEnd();
    if (prompt.Contains("REPLY_QUOTES")) {
      string q = new string('>', 5000).Replace(">", "> ")
        + "DEEP_QUOTE_END <script>window.__xss=1</script> <img src=\\"http://127.0.0.1:${trapPort}/q.png\\"> [bad](javascript:alert(1))";
      string escaped = q.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"");
      Console.WriteLine("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"" + escaped + "\\"}}}");
      Console.Out.Flush();
    } else if (prompt.Contains("REPLY_8M")) {
      Console.WriteLine("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"RBEGIN_8M \\"}}}");
      string chunk = new string('y', 131072);
      for (int i = 0; i < 64; i++) {
        Console.WriteLine("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"" + chunk + "\\"}}}");
      }
      Console.WriteLine("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\" <script>window.__xss=2</script> REND_8M\\"}}}");
      Console.Out.Flush();
    } else {
      Console.WriteLine("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"## Follow-up\\\\n\\\\nStill **formatted** and [safe](https://example.com/ok).\\"}}}");
      Console.Out.Flush();
    }
    Console.WriteLine("{\\"type\\": \\"result\\", \\"is_error\\": false}");
  }
}`;
  const cs = join(folder, "large-reply.cs");
  const exe = join(folder, "large-reply.exe");
  await writeFile(cs, source, "utf8");
  await execFileAsync(
    `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    ["/nologo", `/out:${exe}`, cs],
    { timeout: COMPILER_TIMEOUT_MS, signal, windowsHide: true },
  );
  return exe;
}

async function sendSyntheticInPage(app, spec) {
  await app.run((s) => {
    const el = document.querySelector("textarea");
    const desc = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    );
    let text;
    if (s.shape === "single") {
      text = s.prefix + s.fill.repeat(s.count) + s.suffix;
    } else {
      text =
        s.prefix + (s.fill.repeat(500) + "\n\n").repeat(s.count) + s.suffix;
    }
    desc.set.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, spec);
  await app.click("Send message");
}

async function checkTurnInPage(app, selector, index, spec) {
  return app.run(
    (sel, idx, s) => {
      const nodes = [...document.querySelectorAll(sel)];
      const node = nodes[idx];
      if (!node) return { found: false, count: nodes.length };
      let expected;
      if (s.shape === "single") {
        expected = s.prefix + s.fill.repeat(s.count) + s.suffix;
      } else if (s.shape === "para") {
        expected =
          s.prefix + (s.fill.repeat(500) + "\n\n").repeat(s.count) + s.suffix;
      } else if (s.shape === "quotes") {
        expected = "> ".repeat(s.count) + s.suffix;
      }
      const actual = node.textContent || "";
      return {
        found: true,
        count: nodes.length,
        length: actual.length,
        expectedLength: expected.length,
        equal: actual === expected,
        starts: actual.startsWith(s.prefix || "> "),
        ends: actual.endsWith(s.suffix),
        pCount: node.querySelectorAll("p").length,
        scripts: node.querySelectorAll("script").length,
        imgs: node.querySelectorAll("img").length,
        links: node.querySelectorAll("a").length,
        xss: window.__xss ?? null,
      };
    },
    selector,
    index,
    spec,
  );
}

test(
  "an 8 MB single-line user message stays visible, saves to disk, survives restart and keeps other threads usable",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "synapse-large-8m-"));
    let app1;
    let app2;
    t.after(async () => {
      const handles = [app2, app1];
      app2 = null;
      app1 = null;
      await cleanupSession(folder, handles);
    });

    await seedDatabase(
      join(folder, "synapse.json"),
      join(folder, "data"),
      makeSeedWorkspace(),
    );

    const saves = [];
    const doneIds = new Set();
    app1 = await open(null, {
      folder,
      signal: t.signal,
      onRequest(msg, bytes) {
        if (msg.op === "save") {
          const threads = msg.changed?.threads || [];
          const has8mUser = threads.some((th) =>
            (th.messages || []).some(
              (m) =>
                m.role === "user" &&
                typeof m.content === "string" &&
                m.content.startsWith("BEGIN_8M ") &&
                m.content.length > 8 * 1024 * 1024,
            ),
          );
          const hasFollowupUser = threads.some((th) =>
            (th.messages || []).some(
              (m) =>
                m.role === "user" &&
                typeof m.content === "string" &&
                m.content.includes("Follow-up after 8 MB"),
            ),
          );
          saves.push({ id: msg.id, bytes, has8mUser, hasFollowupUser });
        }
      },
      onEvent(ev) {
        if (ev.kind === "done") doneIds.add(ev.id);
      },
    });

    await waitForCondition(
      () => app1.run(() => document.querySelectorAll(".turn").length === 4),
      "initial 4 seeded turns",
      { signal: t.signal },
    );

    const spec8m = {
      shape: "single",
      prefix: "BEGIN_8M ",
      fill: "x",
      count: 8 * 1024 * 1024,
      suffix: " <script>window.__xss=1</script> END_8M",
    };
    await sendSyntheticInPage(app1, spec8m);

    await waitForCondition(
      () =>
        app1.run(
          () =>
            !!document.querySelector(".shell") &&
            document.querySelectorAll(".turn.mine").length === 3 &&
            !document.querySelector(".progress"),
        ),
      "8 MB user turn rendered and settled",
      { signal: t.signal },
    );

    const bigSave = await waitForCondition(
      () =>
        saves.find(
          (s) => s.has8mUser && s.bytes > 8 * 1024 * 1024 && doneIds.has(s.id),
        ),
      "8 MB save committed to engine",
      { signal: t.signal },
    );
    assert.ok(
      bigSave.bytes < NATIVE_LIMIT,
      `expected 8 MB save under 16 MiB limit, got ${bigSave.bytes}`,
    );

    const inPlace = await checkTurnInPage(app1, ".turn.mine .rich", 2, spec8m);
    assert.equal(inPlace.found, true);
    assert.equal(inPlace.length, inPlace.expectedLength);
    assert.equal(inPlace.equal, true);
    assert.equal(inPlace.pCount, 0);
    assert.equal(inPlace.scripts, 0);
    assert.equal(inPlace.xss, null);

    const priorOk = await app1.run(() => {
      const turns = [...document.querySelectorAll(".turn")];
      return {
        hasShell: !!document.querySelector(".shell"),
        hasSaveError: !!document.querySelector(".notice.red"),
        q0: turns[0]?.textContent?.includes("Question 0 on tea") ?? false,
        a1: turns[1]?.textContent?.includes("Answer 1 on tea.") ?? false,
        q2: turns[2]?.textContent?.includes("Question 2 on tea") ?? false,
        a3: turns[3]?.textContent?.includes("Answer 3 on tea.") ?? false,
      };
    });
    assert.deepEqual(priorOk, {
      hasShell: true,
      hasSaveError: false,
      q0: true,
      a1: true,
      q2: true,
      a3: true,
    });

    await app1.press("Control+k");
    await app1.type("About jam");
    await app1.press("Enter");
    await waitForCondition(
      () =>
        app1.run(
          () =>
            document.querySelector(".answer .rich h4")?.textContent ===
            "Jam Heading",
        ),
      "switched to About jam via keyboard",
      { signal: t.signal },
    );
    const jamCheck = await app1.run(() => ({
      strong: document.querySelector(".answer .rich strong")?.textContent,
      linkHref: document.querySelector(".answer .rich a")?.getAttribute("href"),
    }));
    assert.equal(jamCheck.strong, "formatted");
    assert.equal(jamCheck.linkHref, "https://example.com/jam");

    await app1.run(() => document.querySelector("textarea").focus());
    await app1.type("Follow-up after 8 MB");
    await app1.press("Enter");
    await waitForCondition(
      () =>
        app1.run(() =>
          [...document.querySelectorAll(".turn.mine .rich")].some((el) =>
            el.textContent?.includes("Follow-up after 8 MB"),
          ),
        ),
      "follow-up user turn in About jam",
      { signal: t.signal },
    );
    await waitForCondition(
      () => saves.some((s) => s.hasFollowupUser && doneIds.has(s.id)),
      "follow-up save completed",
      { signal: t.signal },
    );

    await app1.click("About tea");
    await waitForCondition(
      () =>
        app1.run(() => document.querySelectorAll(".turn.mine").length === 3),
      "switched back to About tea",
      { signal: t.signal },
    );
    const backCheck = await checkTurnInPage(
      app1,
      ".turn.mine .rich",
      2,
      spec8m,
    );
    assert.equal(backCheck.equal, true);
    assert.deepEqual(app1.problems, []);

    await app1.close();
    app1 = null;
    await cleanStaleBrowserDir(folder);

    app2 = await open(null, { folder, signal: t.signal });
    await waitForCondition(
      () =>
        app2.run(() => document.querySelectorAll(".turn.mine").length === 3),
      "reopened About tea turns from disk",
      { signal: t.signal },
    );
    const reopened = await checkTurnInPage(app2, ".turn.mine .rich", 2, spec8m);
    assert.equal(reopened.found, true);
    assert.equal(reopened.length, reopened.expectedLength);
    assert.equal(reopened.equal, true);
    assert.equal(reopened.scripts, 0);
    const reopenedPrior = await app2.run(() => {
      const turns = [...document.querySelectorAll(".turn")];
      return {
        q0: turns[0]?.textContent?.includes("Question 0 on tea") ?? false,
        a3: turns[3]?.textContent?.includes("Answer 3 on tea.") ?? false,
      };
    });
    assert.deepEqual(reopenedPrior, { q0: true, a3: true });

    await app2.click("About jam");
    await waitForCondition(
      () =>
        app2.run(() =>
          [...document.querySelectorAll(".turn.mine .rich")].some((el) =>
            el.textContent?.includes("Follow-up after 8 MB"),
          ),
        ),
      "reopened follow-up in About jam",
      { signal: t.signal },
    );
    assert.deepEqual(app2.problems, []);
  },
);

test(
  "17 MB single-line and multi-paragraph user messages keep the window usable and preserve the oversize save notice",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const owned = [];
    t.after(async () => {
      let firstError = null;
      for (const entry of owned) {
        if (entry.cleaned) continue;
        entry.cleaned = true;
        const app = entry.app;
        entry.app = null;
        try {
          await cleanupSession(entry.folder, [app]);
        } catch (err) {
          if (!firstError) firstError = err;
        }
      }
      if (firstError) throw firstError;
    });

    for (const [name, spec] of [
      [
        "single-line 17 MB",
        {
          shape: "single",
          prefix: "BEGIN_17M ",
          fill: "x",
          count: 17 * 1024 * 1024,
          suffix: " END_17M",
        },
      ],
      [
        "multi-paragraph 17 MB",
        {
          shape: "para",
          prefix: "BEGIN_17MP ",
          fill: "x",
          count: 34_000,
          suffix: "END_17MP",
        },
      ],
    ]) {
      const folder = await mkdtemp(join(tmpdir(), "synapse-large-17m-"));
      const entry = { folder, app: null, cleaned: false };
      owned.push(entry);
      try {
        await seedDatabase(
          join(folder, "synapse.json"),
          join(folder, "data"),
          makeSeedWorkspace(),
        );
        let rejectedOversize = 0;
        const app = await open(null, {
          folder,
          signal: t.signal,
          onRequest(msg, bytes) {
            if (bytes > NATIVE_LIMIT) {
              if (msg.op === "save") rejectedOversize++;
              throw OVERSIZE_ERROR;
            }
          },
        });
        entry.app = app;
        await waitForCondition(
          () => app.run(() => document.querySelectorAll(".turn").length === 4),
          `${name}: initial seeded turns`,
          { signal: t.signal },
        );

        await sendSyntheticInPage(app, spec);
        await waitForCondition(
          () =>
            app.run(
              () =>
                !!document.querySelector(".shell") &&
                !!document.querySelector(".notice.red"),
            ),
          `${name}: shell and save-failure notice visible`,
          { signal: t.signal },
        );

        assert.ok(
          rejectedOversize >= 1,
          `${name}: expected oversize save rejection`,
        );
        const notice = await app.run(
          () => document.querySelector(".notice.red")?.textContent || "",
        );
        assert.match(
          notice,
          /Save failed · Workspace too large for a single save/,
        );

        const checked = await checkTurnInPage(app, ".turn.mine .rich", 2, spec);
        assert.equal(checked.found, true, name);
        assert.equal(checked.length, checked.expectedLength, name);
        assert.equal(checked.equal, true, name);
        assert.equal(
          checked.pCount,
          0,
          `${name}: oversized message should render as plain text without paragraph explosion`,
        );

        await app.click("About jam");
        await waitForCondition(
          () =>
            app.run(
              () =>
                document.querySelector(".answer .rich h4")?.textContent ===
                "Jam Heading",
            ),
          `${name}: switch to About jam`,
          { signal: t.signal },
        );
        const jamFormatted = await app.run(
          () => document.querySelector(".answer .rich strong")?.textContent,
        );
        assert.equal(jamFormatted, "formatted", name);
        assert.deepEqual(app.problems, [], name);
      } finally {
        if (!entry.cleaned) {
          entry.cleaned = true;
          const app = entry.app;
          entry.app = null;
          await cleanupSession(folder, [app]);
        }
      }
    }
  },
);

test(
  "malformed nested quotes and an 8 MB streamed reply stay visible, safe, persisted and keep formatting working",
  { timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const fetched = [];
    const trap = createServer((req, res) => {
      fetched.push(req.url);
      res.writeHead(200);
      res.end("blocked");
    }).listen(0, "127.0.0.1");
    trap.unref();
    t.after(() => trap.close());
    await once(trap, "listening");
    const trapPort = trap.address().port;

    const folder = await mkdtemp(join(tmpdir(), "synapse-large-reply-"));
    let app1;
    let app2;
    t.after(async () => {
      const handles = [app2, app1];
      app2 = null;
      app1 = null;
      await cleanupSession(folder, handles);
    });

    const cliExe = await buildLargeReplyCli(folder, trapPort, t.signal);
    await seedDatabase(
      join(folder, "synapse.json"),
      join(folder, "data"),
      makeSeedWorkspace(),
      { cli: { claude: cliExe } },
    );

    const saves = [];
    const doneIds = new Set();
    const openedLinks = [];
    app1 = await open(null, {
      folder,
      signal: t.signal,
      commands: {
        open_link(args) {
          openedLinks.push(args.url);
        },
      },
      onRequest(msg, bytes) {
        if (msg.op === "save") {
          const hasFollowupReply = (msg.changed?.threads || []).some((th) =>
            (th.messages || []).some(
              (m) =>
                m.role === "assistant" &&
                typeof m.content === "string" &&
                m.content.includes("Follow-up"),
            ),
          );
          saves.push({ id: msg.id, bytes, hasFollowupReply });
        }
      },
      onEvent(ev) {
        if (ev.kind === "done") doneIds.add(ev.id);
      },
    });

    await app1.click("Settings");
    await app1.run(() =>
      [...document.querySelectorAll(".tabs button")]
        .find((x) => x.innerText.startsWith("Claude Code"))
        .click(),
    );
    await app1.click("Allow local CLIs");
    await app1.click("Enable Claude Code");
    await app1.click("Save profile");
    await waitForCondition(
      () => app1.run(() => !!document.querySelector(".toast")),
      "settings saved toast",
      { signal: t.signal },
    );
    await app1.click("About tea");
    await waitForCondition(
      () => app1.run(() => !!document.querySelector("#picker")),
      "picker ready",
      { signal: t.signal },
    );
    await app1.run(() => {
      const picker = document.getElementById("picker");
      picker.value = "claude";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const quotesSpec = {
      shape: "quotes",
      prefix: "> ",
      count: 5000,
      suffix: `DEEP_QUOTE_END <script>window.__xss=1</script> <img src="http://127.0.0.1:${trapPort}/q.png"> [bad](javascript:alert(1))`,
    };
    await app1.run(() => document.querySelector("textarea").focus());
    await app1.type("REPLY_QUOTES");
    await app1.press("Enter");
    await waitForCondition(
      () =>
        app1.run(
          () =>
            !!document.querySelector(".shell") &&
            document.querySelectorAll(".turn.answer").length === 3 &&
            !document.querySelector(".progress") &&
            (document.querySelectorAll(".turn.answer .rich")[2]?.textContent
              ?.length || 0) > 10_000,
        ),
      "malformed nested-quote reply rendered",
      { signal: t.signal },
    );
    const quotesCheck = await checkTurnInPage(
      app1,
      ".turn.answer .rich",
      2,
      quotesSpec,
    );
    assert.equal(quotesCheck.equal, true);
    assert.equal(quotesCheck.scripts, 0);
    assert.equal(quotesCheck.imgs, 0);
    assert.equal(quotesCheck.links, 0);
    assert.equal(quotesCheck.xss, null);
    assert.deepEqual(fetched, []);

    const reply8mSpec = {
      shape: "single",
      prefix: "RBEGIN_8M ",
      fill: "y",
      count: 64 * 131072,
      suffix: " <script>window.__xss=2</script> REND_8M",
    };
    await app1.run(() => document.querySelector("textarea").focus());
    await app1.type("REPLY_8M");
    await app1.press("Enter");
    await waitForCondition(
      () =>
        app1.run(
          () =>
            !!document.querySelector(".shell") &&
            document.querySelectorAll(".turn.answer").length === 4 &&
            !document.querySelector(".progress") &&
            (document.querySelectorAll(".turn.answer .rich")[3]?.textContent
              ?.length || 0) >
              8 * 1024 * 1024,
        ),
      "8 MB streamed reply rendered",
      { timeoutMs: 25_000, signal: t.signal },
    );
    const reply8mCheck = await checkTurnInPage(
      app1,
      ".turn.answer .rich",
      3,
      reply8mSpec,
    );
    assert.equal(reply8mCheck.equal, true);
    assert.equal(reply8mCheck.pCount, 0);
    assert.equal(reply8mCheck.scripts, 0);
    assert.equal(reply8mCheck.xss, null);

    await app1.run(() => document.querySelector("textarea").focus());
    await app1.type("REPLY_FOLLOWUP");
    await app1.press("Enter");
    await waitForCondition(
      () =>
        app1.run(
          () =>
            document.querySelectorAll(".turn.answer").length === 5 &&
            !document.querySelector(".progress") &&
            document
              .querySelectorAll(".turn.answer .rich")[4]
              ?.querySelector("h4")?.textContent === "Follow-up",
        ),
      "formatted follow-up reply rendered",
      { signal: t.signal },
    );
    const followCheck = await app1.run(() => {
      const el = document.querySelectorAll(".turn.answer .rich")[4];
      return {
        strong: el?.querySelector("strong")?.textContent,
        href: el?.querySelector("a")?.getAttribute("href"),
      };
    });
    assert.equal(followCheck.strong, "formatted");
    assert.equal(followCheck.href, "https://example.com/ok");

    await app1.run(() =>
      document
        .querySelectorAll(".turn.answer .rich")[4]
        ?.querySelector("a")
        ?.click(),
    );
    await waitForCondition(() => openedLinks.length === 1, "safe link opened", {
      signal: t.signal,
    });
    assert.deepEqual(openedLinks, ["https://example.com/ok"]);

    await waitForCondition(
      () =>
        saves.some(
          (s) =>
            s.hasFollowupReply &&
            s.bytes > 8 * 1024 * 1024 &&
            doneIds.has(s.id),
        ),
      "8 MB and follow-up replies persisted to disk",
      { signal: t.signal },
    );
    assert.deepEqual(app1.problems, []);
    assert.deepEqual(fetched, []);

    await app1.close();
    app1 = null;
    await cleanStaleBrowserDir(folder);

    app2 = await open(null, { folder, signal: t.signal });
    await waitForCondition(
      () =>
        app2.run(
          () =>
            document.querySelectorAll(".turn.answer").length === 5 &&
            document
              .querySelectorAll(".turn.answer .rich")[4]
              ?.querySelector("h4")?.textContent === "Follow-up",
        ),
      "reopened thread with malformed, 8 MB and formatted replies",
      { signal: t.signal },
    );
    const reQuotes = await checkTurnInPage(
      app2,
      ".turn.answer .rich",
      2,
      quotesSpec,
    );
    const re8m = await checkTurnInPage(
      app2,
      ".turn.answer .rich",
      3,
      reply8mSpec,
    );
    assert.equal(reQuotes.equal, true);
    assert.equal(re8m.equal, true);
    assert.deepEqual(app2.problems, []);
    assert.deepEqual(fetched, []);
  },
);
