import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { open } from "./ui/harness.mjs";
import {
  PYTHON,
  makeWorkspace,
  seedDatabase,
  stats,
} from "./perf/fixtures.mjs";

const execFileAsync = promisify(execFile);

async function compileFormattedStreamCli(folder, chunks = 500) {
  const source = `using System;
using System.Diagnostics;
using System.Threading;
static class FormattedStream {
  static void Main(string[] args) {
    if (args.Length > 0 && args[0] == "auth") {
      Console.WriteLine("{\\"loggedIn\\": true, \\"apiProvider\\": \\"firstParty\\"}");
      return;
    }
    Console.In.ReadToEnd();
    string[] pieces = new string[] {
      "## Section ",
      "overview\\n\\n",
      "A **formatted** paragraph with *emphasis*, \`code()\` and [link](https://example.com/docs).\\n\\n",
      "- Bullet one\\n  - Nested bullet\\n- [x] Checked task\\n\\n",
      "| Key | Value |\\n| :--- | ---: |\\n| alpha | 10 |\\n| beta | 20 |\\n\\n",
      "\`\`\`ts\\n",
      "const count: number = 42; // sample\\n",
      "export function run(name: string) { return name; }\\n",
      "\`\`\`\\n\\n",
      "> Quoted takeaway line.\\n\\n"
    };
    var watch = Stopwatch.StartNew();
    for (int i = 0; i < ${chunks}; i++) {
      long targetMs = i * 20L;
      int waitMs = (int)(targetMs - watch.ElapsedMilliseconds);
      if (waitMs > 0) Thread.Sleep(waitMs);
      string piece = pieces[i % pieces.Length];
      string escaped = piece.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"").Replace("\\n", "\\\\n");
      Console.WriteLine("{\\"type\\": \\"stream_event\\", \\"event\\": {\\"delta\\": {\\"text\\": \\"" + escaped + "\\"}}}");
      Console.Out.Flush();
    }
    Console.WriteLine("{\\"type\\": \\"result\\", \\"is_error\\": false}");
  }
}`;
  const cs = join(folder, "fmt-stream.cs");
  const exe = join(folder, "fmt-claude.exe");
  await writeFile(cs, source, "utf8");
  await execFileAsync(
    `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    ["/nologo", `/out:${exe}`, cs],
  );
  return exe;
}

async function measureOne(siteDir) {
  const folder = await mkdtemp(join(tmpdir(), "synapse-rich-perf-"));
  const config = join(folder, "synapse.json");
  const data = join(folder, "data");
  try {
    const cliExe = await compileFormattedStreamCli(folder, 500);
    await seedDatabase(
      config,
      data,
      makeWorkspace({ threadCount: 1, messagesPerThread: 5000 }),
      { cli: { claude: cliExe } },
    );
    let generateId = null;
    let deltas = 0;
    let startedAt = 0;
    let active = false;
    let doneResolve;
    const donePromise = new Promise((r) => (doneResolve = r));
    const app = await open(null, {
      folder,
      siteDir,
      present: true,
      onRequest(msg) {
        if (msg.op === "generate") generateId = msg.id;
      },
      onEvent(evt) {
        if (generateId && evt.id === generateId) {
          if (evt.kind === "text") {
            if (!startedAt) startedAt = performance.now();
            active = true;
            deltas++;
          } else if (
            evt.kind === "done" ||
            evt.kind === "error" ||
            evt.kind === "stopped"
          ) {
            active = false;
            doneResolve(evt.kind);
          }
        }
      },
    });
    try {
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
      await app.click("Synthetic conversation 1");
      await app.until(() => document.querySelector("#picker"));
      await app.run(() => {
        const picker = document.getElementById("picker");
        picker.value = "claude";
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await app.run(() => document.querySelector("textarea").focus());
      await app.type("Stream formatted benchmark");
      await app.press("Enter");
      await app.until(() => {
        const answers = document.querySelectorAll(".answer .rich");
        return answers[answers.length - 1]?.textContent?.includes("Section ");
      });
      await app.run(() => {
        const feed = document.querySelector(".feed");
        feed.scrollTop = Math.max(0, feed.scrollTop - 400);
        feed.dispatchEvent(new Event("scroll"));
      });
      await sleep(300);
      await app.run(() => {
        window.__keys = [];
        window.__entries = [];
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.name === "keydown") {
              window.__entries.push({
                startTime: e.startTime,
                duration: e.duration,
              });
            }
          }
        }).observe({ type: "event", durationThreshold: 16 });
        window.addEventListener(
          "keydown",
          (ev) => {
            if (document.activeElement?.tagName === "TEXTAREA") {
              window.__keys.push(ev.timeStamp);
            }
          },
          true,
        );
        document.querySelector("textarea").focus();
      });

      const keystrokes = 40;
      let expected = "";
      const base = startedAt || performance.now();
      for (let i = 0; i < keystrokes; i++) {
        const target = base + 600 + Math.floor((i * 7400) / keystrokes);
        const waitMs = Math.floor(target - performance.now());
        if (waitMs > 0) await sleep(waitMs);
        if (!active) throw Error(`Stream ended early at key ${i + 1}`);
        const ch = String.fromCharCode(97 + (i % 26));
        expected += ch;
        await app.press(ch);
      }
      await Promise.race([donePromise, sleep(20000, "timeout")]);
      await sleep(100);
      const dataOut = await app.run(() => ({
        text: document.querySelector("textarea")?.value ?? "",
        keys: window.__keys,
        entries: window.__entries,
      }));
      if (dataOut.text !== expected) {
        throw Error(
          `Text mismatch: ${dataOut.text.length} != ${expected.length}`,
        );
      }
      const samples = [];
      const used = new Set();
      for (const ts of dataOut.keys) {
        let best = -1;
        let diff = 50;
        for (let j = 0; j < dataOut.entries.length; j++) {
          if (used.has(j)) continue;
          const d = Math.abs(dataOut.entries[j].startTime - ts);
          if (d < diff) {
            diff = d;
            best = j;
          }
        }
        if (best >= 0) {
          used.add(best);
          samples.push(dataOut.entries[best].duration);
        } else {
          samples.push(16);
        }
      }
      return { samples, deltas };
    } finally {
      await app.close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 10 }).catch(
      () => {},
    );
  }
}

const [siteA, siteB] = process.argv.slice(2);
if (!siteA || !siteB) {
  throw Error("Usage: node tests/rich-perf.mjs <oldDist> <newDist>");
}

const awake = spawn(
  PYTHON,
  [
    "-I",
    "-u",
    "-c",
    "import ctypes, sys; ctypes.windll.kernel32.SetThreadExecutionState(0x80000003); print('OK', flush=True); sys.stdin.readline(); ctypes.windll.kernel32.SetThreadExecutionState(0x80000000)",
  ],
  { stdio: ["pipe", "pipe", "ignore"] },
);
await new Promise((r) =>
  createInterface({ input: awake.stdout }).once("line", r),
);

try {
  const all = { A: [], B: [] };
  for (let round = 1; round <= 2; round++) {
    for (const [tag, dir] of [
      ["A", siteA],
      ["B", siteB],
    ]) {
      const res = await measureOne(dir);
      all[tag].push(...res.samples);
      const s = stats(res.samples);
      console.log(
        `Round ${round} ${tag}: n=${s.n} med=${s.median.toFixed(1)}ms p95=${s.p95.toFixed(1)}ms max=${s.max.toFixed(1)}ms deltas=${res.deltas}`,
      );
    }
  }
  const sA = stats(all.A);
  const sB = stats(all.B);
  console.log(
    "\n| Build (5,000 msgs + formatted 50 chunks/s stream) | Samples | Median | p95 | Max |",
  );
  console.log("|---|---:|---:|---:|---:|");
  console.log(
    `| A (old plain Live) | ${sA.n} | ${sA.median.toFixed(1)} ms | ${sA.p95.toFixed(1)} ms | ${sA.max.toFixed(1)} ms |`,
  );
  console.log(
    `| B (new formatted Rich) | ${sB.n} | ${sB.median.toFixed(1)} ms | ${sB.p95.toFixed(1)} ms | ${sB.max.toFixed(1)} ms |`,
  );
} finally {
  awake.stdin.write("\n");
  awake.stdin.end();
  awake.kill();
}
