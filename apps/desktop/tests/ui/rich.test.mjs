import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { makeWorkspace, seedSession } from "../perf/fixtures.mjs";
import { open, removeTree } from "./harness.mjs";

const execFileAsync = promisify(execFile);

async function buildPhasedCli(folder) {
  const source = `using System;
using System.Threading;
static class PhasedCli {
  static void Main(string[] args) {
    if (args.Length > 0 && args[0] == "auth") {
      Console.WriteLine("{\\"loggedIn\\": true, \\"apiProvider\\": \\"firstParty\\"}");
      return;
    }
    Console.In.ReadToEnd();
    string[] parts = new string[] {
      "# Live Heading\\n\\nFirst **settled** paragraph.\\n\\n",
      "\`\`\`ts\\nconst pending = 1;\\n",
      "const finished = 2;\\n\`\`\`\\n\\nFinal note."
    };
    for (int i = 0; i < parts.Length; i++) {
      string escaped = parts[i].Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\n", "\\\\n");
      Console.WriteLine("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"" + escaped + "\\"}}}");
      Console.Out.Flush();
      if (i == 1) Thread.Sleep(900);
      else Thread.Sleep(150);
    }
    Console.WriteLine("{\\"type\\": \\"result\\", \\"is_error\\": false}");
  }
}`;
  const cs = join(folder, "phased.cs");
  const exe = join(folder, "phased-claude.exe");
  await writeFile(cs, source, "utf8");
  await execFileAsync(
    `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    ["/nologo", `/out:${exe}`, cs],
  );
  return exe;
}

test(
  "formatted replies render Markdown, block HTML/fetches, open safe links, keep Check patch and pass axe",
  { timeout: 120_000 },
  async (t) => {
    const deadline = Date.now() + 120_000;
    const fetched = [];
    const trap = createServer((req, res) => {
      fetched.push(req.url);
      res.writeHead(200);
      res.end("nope");
    }).listen(0, "127.0.0.1");
    trap.unref();
    await once(trap, "listening");
    t.after(() => trap.close());
    const trapPort = trap.address().port;

    const richReply = [
      "# Top Heading",
      "## Sub Heading",
      "",
      "Paragraph with **bold**, *italic*, ~~struck~~, `inline()`, [Guide](https://example.com/guide), [https://docs.example.org](https://example.org) and [bad](javascript:alert(1)).",
      "",
      `- Raw HTML: <script>window.__xss=1</script> <img src="http://127.0.0.1:${trapPort}/html.png" onerror="window.__xss=2"> <a href="javascript:alert(1)" onclick="window.__xss=3">click</a>`,
      `- Web picture: ![alt](http://127.0.0.1:${trapPort}/md.png)`,
      "  - Nested bullet",
      "",
      "1. First step",
      "2. Second step",
      "",
      "- [x] Done item",
      "- [ ] Open item",
      "",
      "| Name | Count | Side |",
      "| :--- | :---: | ---: |",
      "| Alpha \\| 0 | 1 | left |",
      "| Beta | 2 | right |",
      "",
      "> Quoted note",
      "",
      "---",
      "",
      "```ts",
      'const answer: number = 42; // comment\nreturn "ok";',
      "```",
      "",
      "```diff",
      "--- a/file.txt",
      "+++ b/file.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "```",
      "",
      "A | B",
      "---|---",
      "a|b|Extra detail",
      "",
      "A | B",
      "---|---",
      "`a|b` | Extra paired",
      "",
      "A | B",
      "---|---",
      "`a|b | Extra unmatched",
      "",
      "Unfinished **bold and `code and [broken(link",
      "",
      "~~~js",
      "const unclosedValue = 4;",
    ].join("\n");

    const folder = await mkdtemp(join(tmpdir(), "synapse-rich-ui-"));
    const session = seedSession(t, folder, deadline);
    await session.use(async () => {
      const ws = makeWorkspace({ threadCount: 1, messagesPerThread: 0 });
      ws.threads[0].messages = [
        { role: "user", content: "Show formatted output", time: 1760000000000 },
        {
          role: "assistant",
          by: "Local model",
          provider: "local",
          cloud: false,
          content: richReply,
          time: 1760000001000,
          seconds: 0.3,
        },
      ];
      await session.seed(ws);

      const opened = [];
      const app = await session.open({
        commands: {
          open_link(args) {
            opened.push(args.url);
          },
        },
      });

      await app.until(() => document.querySelector(".answer .rich table"));

      const check = await app.run(() => {
        const rich = document.querySelector(".answer .rich");
        const headings = [...rich.querySelectorAll("h1,h2,h3,h4,h5,h6")].map(
          (h) => `${h.tagName}:${h.textContent}`,
        );
        const ths = [...rich.querySelectorAll("thead th")];
        const links = [...rich.querySelectorAll("a")];
        const link = links[0];
        const spoofed = links[1];
        const checkboxes = [...rich.querySelectorAll('input[type="checkbox"]')];
        const codeblocks = [...rich.querySelectorAll(".codeblock")];
        const unclosedBlock = codeblocks.find((b) =>
          b.textContent?.includes("unclosedValue"),
        );
        const text = rich.textContent || "";
        return {
          xss: window.__xss ?? null,
          headings,
          strong: rich.querySelector("strong")?.textContent,
          em: rich.querySelector("em")?.textContent,
          del: rich.querySelector("del")?.textContent,
          nestedList: !!rich.querySelector("ul ul"),
          orderedList: rich.querySelectorAll("ol li").length,
          checkboxes: checkboxes.map((c) => ({
            disabled: c.disabled,
            checked: c.checked,
          })),
          tableHeaders: ths.map((th) => ({
            text: th.textContent,
            scope: th.getAttribute("scope"),
            align: th.style.textAlign,
          })),
          blockquote: rich.querySelector("blockquote")?.textContent?.trim(),
          hr: !!rich.querySelector("hr"),
          scripts: rich.querySelectorAll("script").length,
          imgs: rich.querySelectorAll("img").length,
          links: links.length,
          linkHref: link?.getAttribute("href"),
          linkTitle: link?.getAttribute("title"),
          linkText: link?.textContent,
          spoofedText: spoofed?.textContent,
          escapedPipeCell: rich.querySelector("tbody td")?.textContent,
          overflowKept:
            text.includes("Extra detail") &&
            text.includes("Extra paired") &&
            text.includes("Extra unmatched"),
          unclosedKept: Boolean(unclosedBlock),
          unclosedHighlighted:
            unclosedBlock?.querySelectorAll(".tok-kw, .tok-num").length ?? -1,
          rawHtmlShown:
            text.includes("<script>window.__xss=1</script>") &&
            text.includes("javascript:alert(1)") &&
            text.includes("![alt]("),
          unfinishedKept: text.includes(
            "Unfinished **bold and `code and [broken(link",
          ),
          langs: codeblocks.map(
            (b) => b.querySelector(".code-lang")?.textContent,
          ),
          hasCopyButtons: codeblocks.every(
            (b) => !!b.querySelector(".code-copy"),
          ),
          highlightedTokens: rich.querySelectorAll(
            ".tok-kw, .tok-str, .tok-num, .tok-com",
          ).length,
          diffHighlight: rich.querySelectorAll(".tok-add, .tok-del").length,
          checkPatchButton: [
            ...document.querySelectorAll(".tools button"),
          ].some((b) => b.textContent?.trim() === "Check patch"),
        };
      });

      assert.equal(check.xss, null);
      assert.deepEqual(check.headings, ["H3:Top Heading", "H4:Sub Heading"]);
      assert.equal(check.strong, "bold");
      assert.equal(check.em, "italic");
      assert.equal(check.del, "struck");
      assert.equal(check.nestedList, true);
      assert.equal(check.orderedList, 2);
      assert.deepEqual(check.checkboxes, [
        { disabled: true, checked: true },
        { disabled: true, checked: false },
      ]);
      assert.deepEqual(check.tableHeaders, [
        { text: "Name", scope: "col", align: "left" },
        { text: "Count", scope: "col", align: "center" },
        { text: "Side", scope: "col", align: "right" },
      ]);
      assert.equal(check.blockquote, "Quoted note");
      assert.equal(check.hr, true);
      assert.equal(check.scripts, 0);
      assert.equal(check.imgs, 0);
      assert.equal(check.links, 2);
      assert.equal(check.linkHref, "https://example.com/guide");
      assert.equal(check.linkTitle, "https://example.com/guide");
      assert.match(check.linkText, /https:\/\/example\.com\/guide/);
      assert.match(check.spoofedText, /\(https:\/\/example\.org\/\)/);
      assert.equal(check.escapedPipeCell, "Alpha | 0");
      assert.equal(check.overflowKept, true);
      assert.equal(check.unclosedKept, true);
      assert.equal(check.unclosedHighlighted, 0);
      assert.equal(check.rawHtmlShown, true);
      assert.equal(check.unfinishedKept, true);
      assert.deepEqual(check.langs, ["ts", "diff", "js"]);
      assert.equal(check.hasCopyButtons, true);
      assert.ok(check.highlightedTokens >= 4);
      assert.ok(check.diffHighlight >= 2);
      assert.equal(check.checkPatchButton, true);
      assert.deepEqual(fetched, []);

      await app.run(() => document.querySelector(".answer .rich a").click());
      await app.run(() => document.querySelector(".answer .rich a").focus());
      await app.press("Enter");
      await app.until(() => true);
      assert.deepEqual(opened, [
        "https://example.com/guide",
        "https://example.com/guide",
      ]);

      const axeSource = await readFile(
        join(import.meta.dirname, "../../node_modules/axe-core/axe.min.js"),
        "utf8",
      );
      await app.send("Runtime.evaluate", {
        expression: axeSource,
        returnByValue: false,
      });
      const violations = await app.run(async () => {
        const res = await window.axe.run(document, {
          runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
          rules: { "scrollable-region-focusable": { enabled: false } },
        });
        return res.violations.map(
          (v) =>
            `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(" | ")}`,
        );
      });
      assert.deepEqual(violations, []);

      await app.send("Emulation.setEmulatedMedia", {
        features: [{ name: "forced-colors", value: "active" }],
      });
      const contrastStyle = await app.run(() => ({
        kwWeight: Number(
          getComputedStyle(document.querySelector(".tok-kw")).fontWeight,
        ),
        delLine: getComputedStyle(document.querySelector(".tok-del"))
          .textDecorationLine,
      }));
      assert.ok(contrastStyle.kwWeight >= 600);
      assert.match(contrastStyle.delLine, /line-through/);
      assert.deepEqual(app.problems, []);
    });
  },
);

test(
  "streaming formats finished paragraphs immediately while keeping open fences plain until closed",
  { timeout: 120_000 },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "synapse-rich-stream-"));
    let app;
    t.after(async () => {
      try {
        await app?.close();
      } finally {
        await removeTree(folder);
      }
    });
    const cliExe = await buildPhasedCli(folder);
    app = await open(null, {
      signal: t.signal,
      machine: { cli: { claude: cliExe } },
    });

    await app.click("Settings");
    await app.run(() =>
      [...document.querySelectorAll(".tabs button")]
        .find((x) => x.innerText.startsWith("Claude Code"))
        .click(),
    );
    await app.click("Allow local CLIs");
    await app.click("Enable Claude Code");
    await app.click("Save profile");
    await app.until(() => document.querySelector(".toast"));
    await app.click("New chat");
    await app.run(() => {
      const picker = document.getElementById("picker");
      picker.value = "claude";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await app.run(() => document.querySelector("textarea").focus());
    await app.type("Stream formatted");
    await app.press("Enter");

    await app.until(
      () =>
        document.querySelector(".answer .rich h3")?.textContent ===
          "Live Heading" &&
        document
          .querySelector(".answer .rich .rich-tail")
          ?.textContent?.includes("const pending = 1;"),
    );
    const midStream = await app.run(() => {
      const rich = document.querySelector(".answer .rich");
      return {
        strong: rich.querySelector("strong")?.textContent,
        tailHasFence: rich
          .querySelector(".rich-tail")
          ?.textContent?.includes("```ts"),
        highlightedMidStream: rich.querySelectorAll(".tok-kw").length,
      };
    });
    assert.equal(midStream.strong, "settled");
    assert.equal(midStream.tailHasFence, true);
    assert.equal(midStream.highlightedMidStream, 0);

    await app.until(
      () =>
        document.querySelectorAll(".answer .rich .codeblock .tok-kw").length >=
        2,
    );
    assert.deepEqual(app.problems, []);
  },
);
