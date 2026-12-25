import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { freemem, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { open } from "../ui/harness.mjs";
import {
  MESSAGE_MIX,
  PYTHON,
  ROOT,
  SITE,
  compileStreamCli,
  dbFolderBytes,
  makeWorkspace,
  seedDatabase,
  stats,
} from "./fixtures.mjs";

const execFileAsync = promisify(execFile);
const ACTIVE_CLEANUPS = new Set();

function installEventTimingProbe(eventName = "keydown") {
  const entries = [];
  let delayNextMs = 0;
  let lastEventTs = 0;
  let notifyEntry = null;
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (e.name !== eventName) continue;
      const item = {
        startTime: e.startTime,
        processingStart: e.processingStart,
        processingEnd: e.processingEnd,
        duration: e.duration,
      };
      entries.push(item);
      if (
        notifyEntry &&
        lastEventTs > 0 &&
        Math.abs(item.startTime - lastEventTs) < 50
      ) {
        const cb = notifyEntry;
        notifyEntry = null;
        cb(item);
      }
    }
  });
  obs.observe({ type: "event", durationThreshold: 16 });
  window.addEventListener(
    eventName,
    (ev) => {
      lastEventTs = ev.timeStamp;
      if (delayNextMs > 0) {
        const until = performance.now() + delayNextMs;
        delayNextMs = 0;
        while (performance.now() < until) {}
      }
    },
    true,
  );
  window.__perfProbe = {
    arm(delayMs = 0) {
      entries.length = 0;
      lastEventTs = 0;
      notifyEntry = null;
      delayNextMs = delayMs;
    },
    collect(checkKind, expected) {
      return new Promise((resolve, reject) => {
        const deadline = performance.now() + 5000;
        function matches() {
          if (checkKind === "inspector") {
            return (
              document.querySelector(".inspector h2")?.textContent === expected
            );
          }
          if (checkKind === "textarea") {
            return (
              (document.querySelector("textarea")?.value.length ?? 0) >=
              expected
            );
          }
          return true;
        }
        function finish(afterPaint, matched) {
          const fallbackMs =
            lastEventTs > 0 ? Math.max(0, afterPaint - lastEventTs) : 0;
          resolve({
            durationMs: matched ? matched.duration : fallbackMs,
            fromEventTiming: Boolean(matched),
            eventTimingMs: matched ? matched.duration : null,
            fallbackMs,
            verified: matches(),
          });
        }
        function waitForDom() {
          if (!matches()) {
            if (performance.now() > deadline) {
              reject(
                Error(`Expected ${checkKind} (${expected}) did not update`),
              );
              return;
            }
            requestAnimationFrame(waitForDom);
            return;
          }
          requestAnimationFrame(() => {
            const afterPaint = performance.now();
            const existing = entries.find(
              (e) =>
                lastEventTs > 0 && Math.abs(e.startTime - lastEventTs) < 50,
            );
            if (existing) {
              finish(afterPaint, existing);
              return;
            }
            const fallbackMs =
              lastEventTs > 0 ? Math.max(0, afterPaint - lastEventTs) : 0;
            const waitBudget = fallbackMs >= 12 ? 250 : 24;
            const timer = setTimeout(() => {
              notifyEntry = null;
              const late = entries.find(
                (e) =>
                  lastEventTs > 0 && Math.abs(e.startTime - lastEventTs) < 50,
              );
              finish(afterPaint, late || null);
            }, waitBudget);
            notifyEntry = (item) => {
              clearTimeout(timer);
              finish(afterPaint, item);
            };
          });
        }
        requestAnimationFrame(waitForDom);
      });
    },
  };
}

async function openTracked(options) {
  const app = await open(null, options);
  const close = async () => {
    ACTIVE_CLEANUPS.delete(close);
    await app.close();
  };
  ACTIVE_CLEANUPS.add(close);
  return { app, close };
}

function createIoPoller(pid) {
  const ps = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      `while ($null -ne [Console]::In.ReadLine()) { ` +
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid} OR ParentProcessId=${pid}"; ` +
        `$s = ($p | Measure-Object -Property WriteTransferCount -Sum).Sum; ` +
        `if ($null -eq $s) { $s = 0 }; [Console]::Out.WriteLine($s) }`,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const rl = createInterface({ input: ps.stdout });
  const queue = [];
  rl.on("line", (line) => {
    const next = queue.shift();
    if (next) next(Number(line.trim()) || 0);
  });
  const close = async () => {
    ACTIVE_CLEANUPS.delete(close);
    ps.stdin.end();
    await Promise.race([
      new Promise((r) => ps.once("exit", r)),
      sleep(2000, null, { ref: false }),
    ]);
    ps.kill();
  };
  ACTIVE_CLEANUPS.add(close);
  return {
    poll() {
      return new Promise((resolve) => {
        queue.push(resolve);
        ps.stdin.write("\n");
      });
    },
    close,
  };
}

async function measureBundle() {
  const html = await readFile(join(SITE, "index.html"), "utf8");
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(
    (m) => m[1].slice(1),
  );
  let jsGzip = 0;
  let cssGzip = 0;
  for (const rel of assets) {
    const raw = await readFile(join(SITE, rel));
    const gz = gzipSync(raw, { level: 9 }).length;
    if (rel.endsWith(".js")) jsGzip += gz;
    if (rel.endsWith(".css")) cssGzip += gz;
  }
  const allAssets = await readdir(join(SITE, "assets"));
  return {
    jsKiB: jsGzip / 1024,
    cssKiB: cssGzip / 1024,
    bootAssets: assets.map((a) => a.split("/").pop()),
    totalAssets: allAssets.length,
  };
}

async function measureTasks(
  full,
  siteDir = SITE,
  selectionsOverride = null,
  validateDelay = true,
) {
  const selections = selectionsOverride ?? (full ? 100 : 40);
  const folder = await mkdtemp(join(tmpdir(), "synapse-perf-tasks-"));
  const config = join(folder, "synapse.json");
  const data = join(folder, "data");
  try {
    await seedDatabase(
      config,
      data,
      makeWorkspace({ threadCount: 1, messagesPerThread: 2, taskCount: 1000 }),
    );
    const { app, close } = await openTracked({
      folder,
      siteDir,
      present: true,
    });
    try {
      await app.click("Tasks");
      await app.until(
        () => document.querySelectorAll('[role="option"]').length === 1000,
      );
      await app.run(installEventTimingProbe, "keydown");
      await app.run(() => document.querySelector('[role="option"]').focus());
      await app.run(
        () =>
          new Promise((r) => requestAnimationFrame(() => setTimeout(r, 20))),
      );

      const samples = [];
      let eventTimingCount = 0;
      for (let i = 0; i < selections; i++) {
        const expected = await app.run((index) => {
          const items = document.querySelectorAll('[role="option"]');
          return items[Math.min(index + 1, items.length - 1)].querySelector(
            "strong",
          ).textContent;
        }, i);
        await app.run(() => window.__perfProbe.arm(0));
        await app.press("ArrowDown");
        const measured = await app.run(
          (title) => window.__perfProbe.collect("inspector", title),
          expected,
        );
        if (!measured.verified) {
          throw Error(`Inspector did not match expected task ${expected}`);
        }
        if (measured.fromEventTiming) eventTimingCount++;
        samples.push(measured.durationMs);
      }

      let probeCheckMs = null;
      if (validateDelay) {
        const expected = await app.run((index) => {
          const items = document.querySelectorAll('[role="option"]');
          return items[Math.min(index + 1, items.length - 1)].querySelector(
            "strong",
          ).textContent;
        }, selections);
        await app.run(() => window.__perfProbe.arm(200));
        await app.press("ArrowDown");
        const delayed = await app.run(
          (title) => window.__perfProbe.collect("inspector", title),
          expected,
        );
        if (
          !delayed.verified ||
          !delayed.fromEventTiming ||
          delayed.eventTimingMs < 192
        ) {
          throw Error(
            `Event Timing probe validation failed: ${JSON.stringify(delayed)}`,
          );
        }
        probeCheckMs = delayed.eventTimingMs;
      }

      return {
        name: "Queue interaction (1,000 tasks)",
        ...stats(samples),
        raw: samples,
        eventTimingCount,
        probeCheckMs,
      };
    } finally {
      await close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 10 }).catch(
      () => {},
    );
  }
}

async function measureLongStream(full) {
  const streamSeconds = full ? 60 : 10;
  const chunks = streamSeconds * 50;
  const keystrokes = full ? 120 : 40;
  const folder = await mkdtemp(join(tmpdir(), "synapse-perf-stream-"));
  const config = join(folder, "synapse.json");
  const data = join(folder, "data");
  try {
    const cliExe = await compileStreamCli(folder, chunks);
    await seedDatabase(
      config,
      data,
      makeWorkspace({ threadCount: 1, messagesPerThread: 5000 }),
      { cli: { claude: cliExe } },
    );

    let generateId = null;
    let deltaCount = 0;
    let streamStartedAt = 0;
    let streamDoneAt = 0;
    let streamActive = false;
    let resolveDone;
    const streamFinished = new Promise((r) => (resolveDone = r));

    const { app, close } = await openTracked({
      folder,
      present: true,
      onRequest(msg) {
        if (msg.op === "generate") generateId = msg.id;
      },
      onEvent(evt) {
        if (generateId && evt.id === generateId) {
          if (evt.kind === "text") {
            if (!streamStartedAt) streamStartedAt = performance.now();
            streamActive = true;
            deltaCount++;
          } else if (
            evt.kind === "done" ||
            evt.kind === "error" ||
            evt.kind === "stopped"
          ) {
            streamActive = false;
            streamDoneAt = performance.now();
            resolveDone(evt.kind);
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
      await app.type("Stream benchmark prompt");
      await app.press("Enter");
      await app.until(() => {
        const answers = document.querySelectorAll(".answer .rich");
        const last = answers[answers.length - 1];
        return last && last.textContent.includes("token");
      });

      const scrollBefore = await app.run(() => {
        const feed = document.querySelector(".feed");
        feed.scrollTop = Math.max(0, feed.scrollTop - 400);
        feed.dispatchEvent(new Event("scroll"));
        return feed.scrollTop;
      });
      await sleep(400);
      const scrollAfter = await app.run(
        () => document.querySelector(".feed").scrollTop,
      );
      const scrollHeld = Math.abs(scrollAfter - scrollBefore) <= 2;

      await app.run(() => {
        window.__streamKeys = [];
        window.__streamEntries = [];
        const obs = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            if (e.name === "keydown") {
              window.__streamEntries.push({
                startTime: e.startTime,
                duration: e.duration,
              });
            }
          }
        });
        obs.observe({ type: "event", durationThreshold: 16 });
        window.__streamObs = obs;
        window.addEventListener(
          "keydown",
          (ev) => {
            if (document.activeElement?.tagName === "TEXTAREA") {
              window.__streamKeys.push({ ts: ev.timeStamp, key: ev.key });
            }
          },
          true,
        );
        document.querySelector("textarea").focus();
      });

      let expectedText = "";
      let activeSamples = 0;
      const streamPositions = [];
      const typingWindowMs = Math.max(2000, (streamSeconds - 2) * 1000);
      const baseStart = streamStartedAt || performance.now();

      for (let i = 0; i < keystrokes; i++) {
        const targetAt =
          baseStart +
          600 +
          Math.floor((i * (typingWindowMs - 600)) / keystrokes);
        const waitMs = Math.floor(targetAt - performance.now());
        if (waitMs > 0) await sleep(waitMs);
        if (!streamActive) {
          throw Error(
            `Stream ended early before keystroke ${i + 1}/${keystrokes} (deltas=${deltaCount}/${chunks})`,
          );
        }
        const ch = String.fromCharCode(97 + (i % 26));
        expectedText += ch;
        streamPositions.push((performance.now() - baseStart) / 1000);
        await app.press(ch);
        if (streamActive) activeSamples++;
      }

      const doneKind = await Promise.race([
        streamFinished,
        sleep((streamSeconds + 15) * 1000, "timeout"),
      ]);
      if (doneKind !== "done") {
        throw Error(`Stream did not complete cleanly: ${doneKind}`);
      }
      await sleep(100);
      const collected = await app.run(() => ({
        text: document.querySelector("textarea")?.value ?? "",
        keys: window.__streamKeys,
        entries: window.__streamEntries,
      }));
      if (collected.text !== expectedText) {
        throw Error(
          `Textarea mismatch: got ${collected.text.length} chars, expected ${expectedText.length}`,
        );
      }
      if (collected.keys.length !== keystrokes) {
        throw Error(
          `Keydown capture count ${collected.keys.length} != ${keystrokes}`,
        );
      }

      const samples = [];
      const slowKeys = [];
      let eventTimingCount = 0;
      const used = new Set();
      for (let i = 0; i < collected.keys.length; i++) {
        const keyTs = collected.keys[i].ts;
        let matchIdx = -1;
        let bestDiff = 50;
        for (let j = 0; j < collected.entries.length; j++) {
          if (used.has(j)) continue;
          const diff = Math.abs(collected.entries[j].startTime - keyTs);
          if (diff < bestDiff) {
            bestDiff = diff;
            matchIdx = j;
          }
        }
        const duration =
          matchIdx >= 0 ? collected.entries[matchIdx].duration : 16;
        if (matchIdx >= 0) {
          used.add(matchIdx);
          eventTimingCount++;
        }
        samples.push(duration);
        if (duration > 100) {
          slowKeys.push({
            index: i + 1,
            total: keystrokes,
            atSec: Number(streamPositions[i].toFixed(2)),
            durationMs: duration,
          });
        }
      }

      const streamDurationSec =
        streamStartedAt && streamDoneAt
          ? (streamDoneAt - streamStartedAt) / 1000
          : 0;
      if (deltaCount < Math.floor(chunks * 0.9)) {
        throw Error(
          `Incomplete stream: received ${deltaCount} deltas, expected at least ${Math.floor(chunks * 0.9)} of ${chunks}`,
        );
      }
      if (streamDurationSec < streamSeconds * 0.85) {
        throw Error(
          `Stream too short: ${streamDurationSec.toFixed(1)}s vs expected ${streamSeconds}s`,
        );
      }

      return {
        name: `Long conversation typing (5,000 msgs, 50 chunks/s, ${streamSeconds}s)`,
        ...stats(samples),
        eventTimingCount,
        slowKeys,
        activeSamples,
        deltaCount,
        expectedChunks: chunks,
        streamDurationSec,
        scrollHeld,
      };
    } finally {
      await close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 10 }).catch(
      () => {},
    );
  }
}

async function measureOpen(
  label,
  wsOptions,
  engineDir = join(ROOT, "engine"),
  launches = 20,
) {
  const folder = await mkdtemp(join(tmpdir(), "synapse-perf-open-"));
  const config = join(folder, "synapse.json");
  const data = join(folder, "data");
  try {
    await seedDatabase(config, data, makeWorkspace(wsOptions), {}, engineDir);
    let initStart = 0;
    let initDuration = 0;
    const { app, close } = await openTracked({
      folder,
      engineDir,
      onRequest(msg) {
        if (msg.op === "init") initStart = performance.now();
      },
      onEvent(evt) {
        if (evt.kind === "done" && initStart) {
          initDuration = performance.now() - initStart;
          initStart = 0;
        }
      },
    });
    try {
      const totalSamples = [];
      const initSamples = [];
      for (let i = 0; i < launches; i++) {
        initDuration = 0;
        const t0 = performance.now();
        await app.load();
        await app.run(
          () => new Promise((r) => requestAnimationFrame(() => r(true))),
        );
        totalSamples.push(performance.now() - t0);
        initSamples.push(initDuration);
      }
      return {
        name: label,
        total: stats(totalSamples),
        init: stats(initSamples),
      };
    } finally {
      await close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 10 }).catch(
      () => {},
    );
  }
}

async function measureSaveLarge(
  engineDir = join(ROOT, "engine"),
  savesCount = 20,
) {
  const folder = await mkdtemp(join(tmpdir(), "synapse-perf-save-"));
  const config = join(folder, "synapse.json");
  const data = join(folder, "data");
  try {
    await seedDatabase(
      config,
      data,
      makeWorkspace({ threadCount: 1, messagesPerThread: 5000 }),
      {},
      engineDir,
    );
    const engine = spawn(
      PYTHON,
      ["-I", "-u", "-X", "utf8", join(engineDir, "worker.py")],
      { env: { ...process.env, SYNAPSE_CONFIG: config } },
    );
    const cleanupEngine = async () => {
      ACTIVE_CLEANUPS.delete(cleanupEngine);
      engine.stdin.end();
      engine.kill();
    };
    ACTIVE_CLEANUPS.add(cleanupEngine);
    const ioPoller = createIoPoller(engine.pid);
    const rl = createInterface({ input: engine.stdout });
    const pending = new Map();
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      const done = pending.get(msg.id);
      if (done && (msg.kind === "done" || msg.kind === "error")) {
        pending.delete(msg.id);
        done({ msg, replyBytes: Buffer.byteLength(line + "\n", "utf8") });
      }
    });
    const sendOp = (id, payload) =>
      new Promise((resolveReply, rejectReply) => {
        const key = String(id);
        pending.set(key, ({ msg, replyBytes }) =>
          msg.kind === "error"
            ? rejectReply(Error(msg.data?.message || JSON.stringify(msg.data)))
            : resolveReply({ msg, replyBytes }),
        );
        engine.stdin.write(JSON.stringify({ id: key, ...payload }) + "\n");
      });

    try {
      const { msg: initReply } = await sendOp("init-1", { op: "init" });
      const loaded = initReply.data.workspace;

      const ctrlDbBefore = await dbFolderBytes(data);
      const ctrlIoBefore = await ioPoller.poll();
      const { replyBytes: ctrlReplyBytes } = await sendOp("ctrl-status", {
        op: "status",
      });
      const ctrlIoAfter = await ioPoller.poll();
      const ctrlDbAfter = await dbFolderBytes(data);
      const ctrlTransferDelta = Math.max(0, ctrlIoAfter - ctrlIoBefore);
      const ctrlNetDelta = Math.max(0, ctrlTransferDelta - ctrlReplyBytes);
      if (ctrlDbAfter !== ctrlDbBefore || ctrlNetDelta > 4096) {
        throw Error(
          `Control status op wrote unexpected bytes: db ${ctrlDbBefore}->${ctrlDbAfter}, net transfers ${ctrlNetDelta}`,
        );
      }

      const times = [];
      const sentBytes = [];
      const writeTransfers = [];
      const dbSizeBefore = await dbFolderBytes(data);

      for (let i = 0; i < savesCount; i++) {
        loaded.threads[0].messages.push({
          role: "user",
          content: `Benchmark appended message ${i + 1}. Measure full save cost.`,
          time: Date.now() + i,
        });
        const order = {
          current: loaded.current,
          paused: loaded.paused,
          threads: loaded.threads.map((t) => t.id),
          projects: loaded.projects.map((p) => p.id),
          tasks: loaded.tasks.map((t) => t.id),
        };
        const changed = {
          threads: [loaded.threads[0]],
          projects: [],
          tasks: [],
        };
        const payload = { op: "save", order, changed };
        const key = `save-${i + 1}`;
        const bytes = Buffer.byteLength(
          JSON.stringify({ id: key, ...payload }) + "\n",
          "utf8",
        );
        const ioBefore = await ioPoller.poll();
        const t0 = performance.now();
        const { replyBytes } = await sendOp(key, payload);
        const dt = performance.now() - t0;
        const ioAfter = await ioPoller.poll();
        const netWritten = Math.max(0, ioAfter - ioBefore - replyBytes);
        if (bytes >= 65536 && netWritten < 4096) {
          throw Error(
            `Save sent ${bytes} bytes to engine (pid ${engine.pid}) but measured only ${netWritten} net write bytes`,
          );
        }
        times.push(dt);
        sentBytes.push(bytes);
        writeTransfers.push(netWritten);
      }
      const dbSizeAfter = await dbFolderBytes(data);
      return {
        name: "Save 1 message in 5,000-message conversation",
        timeMs: stats(times),
        sentBytes: stats(sentBytes),
        writtenBytes: stats(writeTransfers),
        dbSizeBefore,
        dbSizeAfter,
        control: {
          transferDelta: ctrlTransferDelta,
          replyBytes: ctrlReplyBytes,
          netDelta: ctrlNetDelta,
          dbDelta: ctrlDbAfter - ctrlDbBefore,
        },
      };
    } finally {
      await ioPoller.close();
      ACTIVE_CLEANUPS.delete(cleanupEngine);
      engine.stdin.end();
      await new Promise((r) => engine.once("exit", r));
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 10 }).catch(
      () => {},
    );
  }
}

async function checkReleaseBinary() {
  const exe = join(ROOT, "apps/desktop/src-tauri/target/release/synapse.exe");
  if (!existsSync(exe)) {
    return {
      measured: false,
      reason:
        "Release binary not found at apps/desktop/src-tauri/target/release/synapse.exe.",
    };
  }
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-Command",
    "(Get-Process -Name 'synapse' -ErrorAction SilentlyContinue | Measure-Object).Count",
  ]);
  if (Number(stdout.trim()) > 0) {
    return {
      measured: false,
      reason:
        "An installed Synapse instance is currently running; tauri_plugin_single_instance shares the app.synapse.workspace mutex, so launching target/release/synapse.exe would focus the installed window and exit.",
    };
  }
  return {
    measured: false,
    reason:
      "Release binary idle/launch benchmark requires an interactive desktop session without an installed Synapse running.",
  };
}

const fmt = (n, digits = 1) => Number(n).toFixed(digits);
const fmtKiB = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;

function fixedCalcMs() {
  const t0 = performance.now();
  let acc = 0x811c9dc5;
  for (let i = 0; i < 10_000_000; i++) {
    acc = Math.imul(acc ^ i, 0x01000193);
  }
  if (acc === 0) process.stdout.write("");
  return performance.now() - t0;
}

async function hostLoad() {
  const calcMs = fixedCalcMs();
  const freeMiB = Math.round(freemem() / (1024 * 1024));
  const totalMiB = Math.round(totalmem() / (1024 * 1024));
  let cpuPct = null;
  let procPerfPct = null;
  try {
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-Command",
      "$c = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average; " +
        "$p = (Get-Counter '\\Processor Information(_Total)\\% Processor Performance' -ErrorAction SilentlyContinue).CounterSamples[0].CookedValue; " +
        'Write-Output "$c|$p"',
    ]);
    const [rawCpu, rawPerf] = stdout.trim().split("|");
    if (rawCpu && Number.isFinite(Number(rawCpu)))
      cpuPct = Math.round(Number(rawCpu));
    if (rawPerf && Number.isFinite(Number(rawPerf)))
      procPerfPct = Math.round(Number(rawPerf));
  } catch {
    cpuPct = null;
    procPerfPct = null;
  }
  return { cpuPct, procPerfPct, calcMs, freeMiB, totalMiB };
}

function formatHost(label, h) {
  const cpu = h.cpuPct === null ? "unknown" : `${h.cpuPct}%`;
  const perf = h.procPerfPct === null ? "unknown" : `${h.procPerfPct}%`;
  return `${label}: CPU load ${cpu}, proc perf ${perf}, fixed calc ${fmt(h.calcMs)} ms, free memory ${h.freeMiB} / ${h.totalMiB} MiB`;
}

async function runCompare(dirA, dirB, full, jsonOut, verifyAwake) {
  const rounds = full ? 4 : 2;
  const perRound = full ? 10 : 5;
  const hostBefore = await hostLoad();
  const started = performance.now();
  const buckets = {
    A: { saveMs: [], sent: [], written: [], openMs: [], initMs: [] },
    B: { saveMs: [], sent: [], written: [], openMs: [], initMs: [] },
  };
  for (let r = 0; r < rounds; r++) {
    for (const [tag, dir] of [
      ["A", dirA],
      ["B", dirB],
    ]) {
      const save = await measureSaveLarge(dir, perRound);
      buckets[tag].saveMs.push(save.timeMs.median);
      buckets[tag].sent.push(save.sentBytes.median);
      buckets[tag].written.push(save.writtenBytes.median);
      const opened = await measureOpen(
        `Open (${tag})`,
        { threadCount: 1, messagesPerThread: 5000 },
        dir,
        perRound,
      );
      buckets[tag].openMs.push(opened.total.median);
      buckets[tag].initMs.push(opened.init.median);
    }
  }
  const hostAfter = await hostLoad();
  const elapsedSec = (performance.now() - started) / 1000;
  await verifyAwake?.();
  const summary = {
    mode: "compare",
    dirA,
    dirB,
    rounds,
    elapsedSec,
    hostBefore,
    hostAfter,
    A: {
      saveMs: stats(buckets.A.saveMs),
      sentBytes: stats(buckets.A.sent),
      writtenBytes: stats(buckets.A.written),
      openMs: stats(buckets.A.openMs),
      initMs: stats(buckets.A.initMs),
    },
    B: {
      saveMs: stats(buckets.B.saveMs),
      sentBytes: stats(buckets.B.sent),
      writtenBytes: stats(buckets.B.written),
      openMs: stats(buckets.B.openMs),
      initMs: stats(buckets.B.initMs),
    },
  };
  if (jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(
    `\nSynapse A/B comparison (${rounds} alternating rounds, ${fmt(elapsedSec)}s)`,
  );
  console.log(`A: ${dirA}`);
  console.log(`B: ${dirB}`);
  console.log(formatHost("Host before", hostBefore));
  console.log(formatHost("Host after ", hostAfter));
  console.log(
    `\n| Metric (5,000 msgs, ${MESSAGE_MIX}) | A median | B median |`,
  );
  console.log(`|---|---:|---:|`);
  console.log(
    `| Save 1 message (time) | ${fmt(summary.A.saveMs.median)} ms | ${fmt(summary.B.saveMs.median)} ms |`,
  );
  console.log(
    `| Save 1 message (bytes sent) | ${fmtKiB(summary.A.sentBytes.median)} | ${fmtKiB(summary.B.sentBytes.median)} |`,
  );
  console.log(
    `| Save 1 message (net write transfers) | ${fmtKiB(summary.A.writtenBytes.median)} | ${fmtKiB(summary.B.writtenBytes.median)} |`,
  );
  console.log(
    `| Open Synapse (total) | ${fmt(summary.A.openMs.median)} ms | ${fmt(summary.B.openMs.median)} ms |`,
  );
  console.log(
    `| Open Synapse (init RPC) | ${fmt(summary.A.initMs.median)} ms | ${fmt(summary.B.initMs.median)} ms |`,
  );
}

async function runCompareUi(siteA, siteB, full, jsonOut, verifyAwake) {
  const rounds = full ? 4 : 2;
  const selectionsPerRound = full ? 50 : 40;
  const hostBefore = await hostLoad();
  const started = performance.now();
  const allSamples = { A: [], B: [] };
  for (let r = 0; r < rounds; r++) {
    for (const [tag, siteDir] of [
      ["A", siteA],
      ["B", siteB],
    ]) {
      const res = await measureTasks(full, siteDir, selectionsPerRound, false);
      allSamples[tag].push(...res.raw);
    }
  }
  const hostAfter = await hostLoad();
  const elapsedSec = (performance.now() - started) / 1000;
  await verifyAwake?.();
  const statsA = stats(allSamples.A);
  const statsB = stats(allSamples.B);
  const summary = {
    mode: "compare-ui",
    siteA,
    siteB,
    rounds,
    elapsedSec,
    hostBefore,
    hostAfter,
    A: statsA,
    B: statsB,
  };
  if (jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(
    `\nSynapse UI A/B comparison (${rounds} alternating rounds, ${fmt(elapsedSec)}s)`,
  );
  console.log(`A: ${siteA}`);
  console.log(`B: ${siteB}`);
  console.log(formatHost("Host before", hostBefore));
  console.log(formatHost("Host after ", hostAfter));
  console.log(
    `\n| Build (1,000 tasks, Event Timing) | Samples | Median | p95 | Max |`,
  );
  console.log(`|---|---:|---:|---:|---:|`);
  console.log(
    `| A (old) | ${statsA.n} | ${fmt(statsA.median)} ms | ${fmt(statsA.p95)} ms | ${fmt(statsA.max)} ms |`,
  );
  console.log(
    `| B (new) | ${statsB.n} | ${fmt(statsB.median)} ms | ${fmt(statsB.p95)} ms | ${fmt(statsB.max)} ms |`,
  );
  const ratio = statsA.p95 ? (statsB.p95 / statsA.p95) * 100 : 0;
  console.log(`p95 B / A: ${fmt(ratio)}%`);
}

async function latestStandbyState() {
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-Command",
    "$e = Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-Kernel-Power';Id=506,507,42,107} -MaxEvents 1 -ErrorAction SilentlyContinue; " +
      'if ($e) { Write-Output "$($e.Id)|$([DateTimeOffset]$e.TimeCreated | ForEach-Object { $_.ToUnixTimeMilliseconds() })" }; exit 0',
  ]);
  const [rawId, rawMs] = stdout.trim().split("|");
  const id = Number(rawId);
  return {
    inStandby: id === 506 || id === 42,
    eventId: Number.isFinite(id) ? id : null,
    eventTimeMs: Number(rawMs) || 0,
  };
}

async function hadStandbySince(startMs) {
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-Command",
    `$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${startMs}).LocalDateTime; ` +
      "$e = Get-WinEvent -FilterHashtable @{LogName='System';ProviderName='Microsoft-Windows-Kernel-Power';Id=506,42;StartTime=$since} -MaxEvents 1 -ErrorAction SilentlyContinue; " +
      "if ($e) { Write-Output \"$($e.Id)@$($e.TimeCreated.ToString('HH:mm:ss'))\" }; exit 0",
  ]);
  return stdout.trim() || null;
}

async function startAwakeHold() {
  const code =
    "import ctypes, sys; k = ctypes.windll.kernel32; " +
    "k.SetThreadExecutionState(0x80000003); " +
    "u = ctypes.c_uint64(); k.QueryUnbiasedInterruptTime(ctypes.byref(u)); " +
    "print(f'AWAKE {u.value // 10000} {k.GetTickCount64()}', flush=True); " +
    "sys.stdin.readline(); " +
    "k.QueryUnbiasedInterruptTime(ctypes.byref(u)); " +
    "print(f'DONE {u.value // 10000} {k.GetTickCount64()}', flush=True); " +
    "k.SetThreadExecutionState(0x80000000)";
  const child = spawn(PYTHON, ["-I", "-u", "-c", code], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const rl = createInterface({ input: child.stdout });
  const nextLine = () =>
    new Promise((resolve) => rl.once("line", (line) => resolve(line.trim())));
  const first = await nextLine();
  const [, u0, t0] = first.split(" ");
  let released = false;
  const release = async () => {
    if (released) return { sleepGapMs: 0 };
    released = true;
    ACTIVE_CLEANUPS.delete(release);
    let sleepGapMs = 0;
    try {
      const donePromise = Promise.race([
        nextLine(),
        sleep(2000, "", { ref: false }),
      ]);
      child.stdin.write("\n");
      child.stdin.end();
      const line = await donePromise;
      if (line.startsWith("DONE ")) {
        const [, u1, t1] = line.split(" ");
        sleepGapMs = Math.max(
          0,
          Number(t1) - Number(t0) - (Number(u1) - Number(u0)),
        );
      }
    } catch {
      // Ignore cleanup errors on exit.
    }
    child.kill();
    return { sleepGapMs };
  };
  ACTIVE_CLEANUPS.add(release);
  return { release };
}

async function assertStayedAwake(runStartMs, awake) {
  const { sleepGapMs } = await awake.release();
  const standbyHit = await hadStandbySince(runStartMs);
  if (standbyHit || sleepGapMs > 2000) {
    throw Error(
      `Windows entered standby during the run (event=${standbyHit || "none"}, clock gap=${sleepGapMs} ms); figures discarded.`,
    );
  }
}

async function runMain(argv, full, jsonOut) {
  const preStandby = await latestStandbyState();
  if (preStandby.inStandby) {
    throw Error(
      `Refusing to run performance benchmarks while Windows is in standby (Kernel-Power event ${preStandby.eventId}).`,
    );
  }
  const runStartMs = Date.now();
  const awake = await startAwakeHold();
  try {
    const cmpUiIdx = argv.indexOf("--compare-ui");
    if (cmpUiIdx !== -1) {
      const siteA = argv[cmpUiIdx + 1];
      const siteB = argv[cmpUiIdx + 2];
      if (!siteA || !siteB)
        throw Error("Usage: npm run perf -- --compare-ui <distA> <distB>");
      await runCompareUi(siteA, siteB, full, jsonOut, () =>
        assertStayedAwake(runStartMs, awake),
      );
      return;
    }
    const cmpIdx = argv.indexOf("--compare");
    if (cmpIdx !== -1) {
      const dirA = argv[cmpIdx + 1];
      const dirB = argv[cmpIdx + 2];
      if (!dirA || !dirB)
        throw Error("Usage: npm run perf -- --compare <engineA> <engineB>");
      await runCompare(dirA, dirB, full, jsonOut, () =>
        assertStayedAwake(runStartMs, awake),
      );
      return;
    }

    const preRun = await hostLoad();
    const started = performance.now();
    const bundle = await measureBundle();
    const tasks = await measureTasks(full);
    const stream = await measureLongStream(full);
    const openMany = await measureOpen(
      "Open Synapse (200 conversations x 20 msgs)",
      { threadCount: 200, messagesPerThread: 20 },
    );
    const openLarge = await measureOpen(
      "Open Synapse (1 conversation x 5,000 msgs)",
      { threadCount: 1, messagesPerThread: 5000 },
    );
    const saveLarge = await measureSaveLarge();
    const release = await checkReleaseBinary();
    const postRun = await hostLoad();
    const elapsedSec = (performance.now() - started) / 1000;
    await assertStayedAwake(runStartMs, awake);

    const summary = {
      mode: full ? "full" : "normal",
      preRun,
      postRun,
      elapsedSec,
      bundle,
      tasks,
      stream,
      openMany,
      openLarge,
      saveLarge,
      release,
    };
    if (jsonOut) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log(`\nSynapse performance (${summary.mode}, ${fmt(elapsedSec)}s)`);
    console.log(formatHost("Host before", preRun));
    console.log(formatHost("Host after ", postRun));
    console.log("");
    console.log(
      `Initial bundle: ${fmt(bundle.jsKiB)} KiB JS gzip, ${fmt(bundle.cssKiB)} KiB CSS gzip (boot assets: ${bundle.bootAssets.join(", ")})`,
    );
    console.log(
      `Message mix: ${MESSAGE_MIX} (16 MiB single-save limit in main.rs)`,
    );
    console.log(`| Scenario | Samples | Median | p95 | Max | Notes |`);
    console.log(`|---|---:|---:|---:|---:|---|`);
    console.log(
      `| ${tasks.name} | ${tasks.n} | ${fmt(tasks.median)} ms | ${fmt(tasks.p95)} ms | ${fmt(tasks.max)} ms | Event Timing (${tasks.eventTimingCount}/${tasks.n} >=16ms, +200ms probe=${tasks.probeCheckMs}ms); target <= 100 ms |`,
    );
    const slowNote = stream.slowKeys.length
      ? `; >100ms: ${stream.slowKeys.map((k) => `#${k.index}/${k.total}@${k.atSec}s=${k.durationMs}ms`).join(", ")}`
      : "; >100ms: none";
    console.log(
      `| ${stream.name} | ${stream.n} | ${fmt(stream.median)} ms | ${fmt(stream.p95)} ms | ${fmt(stream.max)} ms | Event Timing (${stream.eventTimingCount}/${stream.n} entries, <16ms counted as 16ms${slowNote}); ${stream.deltaCount}/${stream.expectedChunks} deltas in ${fmt(stream.streamDurationSec)}s; active ${stream.activeSamples}/${stream.n}; scroll held: ${stream.scrollHeld ? "yes" : "no"} |`,
    );
    console.log(
      `| ${openMany.name} | ${openMany.total.n} | ${fmt(openMany.total.median)} ms | ${fmt(openMany.total.p95)} ms | ${fmt(openMany.total.max)} ms | warm page reload; init RPC median ${fmt(openMany.init.median)} ms, p95 ${fmt(openMany.init.p95)} ms |`,
    );
    console.log(
      `| ${openLarge.name} | ${openLarge.total.n} | ${fmt(openLarge.total.median)} ms | ${fmt(openLarge.total.p95)} ms | ${fmt(openLarge.total.max)} ms | warm page reload; init RPC median ${fmt(openLarge.init.median)} ms, p95 ${fmt(openLarge.init.p95)} ms |`,
    );
    const pctLimit = (
      (saveLarge.sentBytes.median / (16 * 1024 * 1024)) *
      100
    ).toFixed(1);
    console.log(
      `| ${saveLarge.name} (time) | ${saveLarge.timeMs.n} | ${fmt(saveLarge.timeMs.median)} ms | ${fmt(saveLarge.timeMs.p95)} ms | ${fmt(saveLarge.timeMs.max)} ms | db+journal ${fmtKiB(saveLarge.dbSizeBefore)} -> ${fmtKiB(saveLarge.dbSizeAfter)}; ${MESSAGE_MIX} |`,
    );
    console.log(
      `| ${saveLarge.name} (bytes sent) | ${saveLarge.sentBytes.n} | ${fmtKiB(saveLarge.sentBytes.median)} | ${fmtKiB(saveLarge.sentBytes.p95)} | ${fmtKiB(saveLarge.sentBytes.max)} | ${pctLimit}% of 16 MiB limit |`,
    );
    console.log(
      `| ${saveLarge.name} (net write transfers) | ${saveLarge.writtenBytes.n} | ${fmtKiB(saveLarge.writtenBytes.median)} | ${fmtKiB(saveLarge.writtenBytes.p95)} | ${fmtKiB(saveLarge.writtenBytes.max)} | process WriteTransferCount minus reply (control status: ${saveLarge.control.transferDelta} B total, ${saveLarge.control.netDelta} B net, ${saveLarge.control.dbDelta} B db) |`,
    );
    console.log(`\nRelease binary: ${release.reason}`);
  } finally {
    await awake.release();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const full = argv.includes("--full");
  const jsonOut = argv.includes("--json");
  const limitMs = full ? 8 * 60 * 1000 : 3 * 60 * 1000;
  const watchdog = setTimeout(async () => {
    console.error(
      `Perf run timed out after ${Math.round(limitMs / 1000)}s; closing browser and engine.`,
    );
    await Promise.allSettled([...ACTIVE_CLEANUPS].map((fn) => fn()));
    process.exit(124);
  }, limitMs);
  watchdog.unref();
  try {
    await runMain(argv, full, jsonOut);
  } finally {
    clearTimeout(watchdog);
  }
}

await main();
