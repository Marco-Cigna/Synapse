import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

export const ROOT = resolve(import.meta.dirname, "../../../..");
export const SITE = join(ROOT, "apps/desktop/dist/client");
const VENV = join(ROOT, ".venv/Scripts/python.exe");
export const PYTHON =
  process.env.SYNAPSE_PYTHON || (existsSync(VENV) ? VENV : "python");
export const BROWSER =
  process.env.SYNAPSE_BROWSER ||
  join(
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    "Microsoft/Edge/Application/msedge.exe",
  );

const STATUSES = ["Queued", "In review", "Done", "Interrupted", "Failed"];
const SENTENCES = [
  "Check the parser output against the expected schema before saving.",
  "Keep the workspace state consistent when switching between conversations.",
  "Measure latency from keyboard input to the next painted frame.",
  "Confirm that scrolling upward holds the current reading position.",
  "Record the median and ninety-fifth percentile across repeated samples.",
];

export const MESSAGE_MIX = "300 B user / 2,500 B assistant";

function padToBytes(prefix, targetBytes, index) {
  const parts = [prefix];
  let len = Buffer.byteLength(prefix, "utf8");
  let step = index;
  while (len < targetBytes) {
    const s = " " + SENTENCES[step % SENTENCES.length];
    parts.push(s);
    len += Buffer.byteLength(s, "utf8");
    step++;
  }
  return parts.join("").slice(0, targetBytes);
}

function syntheticUser(index) {
  return padToBytes(
    `Question ${index + 1}: Please review this workspace change and explain the storage impact.`,
    300,
    index,
  );
}

function syntheticAssistant(index) {
  const intro =
    `Answer ${index + 1}: Here is a structured breakdown of the **workspace** state and \`sync\` path.\n\n` +
    "```ts\n" +
    `export function summariseTurn_${index}(count: number): string {\n` +
    `  return \`Processed \${count} records without altering earlier turns.\`;\n` +
    "}\n" +
    "```\n\n";
  return padToBytes(intro, 2500, index);
}

export function makeMessages(count, baseTime = 1760000000000) {
  const messages = [];
  for (let i = 0; i < count; i++) {
    const user = i % 2 === 0;
    messages.push(
      user
        ? {
            role: "user",
            content: syntheticUser(i),
            time: baseTime + i * 1000,
          }
        : {
            role: "assistant",
            by: "Local model",
            provider: "local",
            cloud: false,
            content: syntheticAssistant(i),
            time: baseTime + i * 1000 + 500,
            seconds: 0.4,
          },
    );
  }
  return messages;
}

export function makeWorkspace({
  threadCount = 1,
  messagesPerThread = 2,
  taskCount = 0,
} = {}) {
  const project = {
    id: "proj-perf-1",
    name: "Synthetic Workspace",
    path: "",
    team: {},
  };
  const threads = [];
  for (let i = 0; i < threadCount; i++) {
    threads.push({
      id: `thread-${i + 1}`,
      project: project.id,
      title: `Synthetic conversation ${i + 1}`,
      messages: makeMessages(messagesPerThread, 1760000000000 + i * 1000000),
      provider: "local",
    });
  }
  const tasks = [];
  for (let i = 0; i < taskCount; i++) {
    const status = STATUSES[i % STATUSES.length];
    const id = `SYN-${String(i + 1).padStart(4, "0")}`;
    tasks.push({
      id,
      title: `Synthetic task ${i + 1}`,
      brief: `Brief for ${id}. ${SENTENCES[i % SENTENCES.length]}`,
      status,
      assignee: "local",
      thread: threads[0].id,
      origin: threads[0].id,
    });
  }
  return {
    projects: [project],
    threads,
    tasks,
    current: threads[0].id,
    paused: false,
  };
}

export async function seedDatabase(
  configPath,
  dataDir,
  workspace,
  machine = {},
  engineDir = join(ROOT, "engine"),
) {
  await writeFile(configPath, JSON.stringify({ data: dataDir, ...machine }));
  const engine = spawn(
    PYTHON,
    ["-I", "-u", "-X", "utf8", join(engineDir, "worker.py")],
    { env: { ...process.env, SYNAPSE_CONFIG: configPath } },
  );
  const stderr = [];
  engine.stderr.on("data", (d) => stderr.push(d.toString("utf8")));
  const rl = createInterface({ input: engine.stdout });
  const reply = new Promise((resolveReply, rejectReply) => {
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.id === "seed-1" && msg.kind === "done") resolveReply(msg);
      if (msg.id === "seed-1" && msg.kind === "error")
        rejectReply(Error(msg.data?.message || JSON.stringify(msg.data)));
    });
    engine.once("exit", (code) => {
      if (code)
        rejectReply(Error(`Seed engine exited ${code}: ${stderr.join("")}`));
    });
  });
  const order = {
    current: workspace.current,
    paused: workspace.paused,
    threads: workspace.threads.map((t) => t.id),
    projects: workspace.projects.map((p) => p.id),
    tasks: workspace.tasks.map((t) => t.id),
  };
  const changed = {
    threads: workspace.threads,
    projects: workspace.projects,
    tasks: workspace.tasks,
  };
  engine.stdin.write(
    JSON.stringify({ id: "seed-1", op: "save", order, changed }) + "\n",
  );
  await reply;
  engine.stdin.end();
  await new Promise((r) => engine.once("exit", r));
}

export async function compileStreamCli(folder, chunks = 500) {
  const program = join(folder, "claude.exe");
  await promisify(execFile)(
    `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    ["/nologo", `/out:${program}`, join(import.meta.dirname, "stream.cs")],
  );
  await writeFile(join(folder, "chunks.txt"), `${chunks}\n`, "utf8");
  return program;
}

export async function dbFolderBytes(dataDir) {
  const names = await readdir(dataDir).catch(() => []);
  let total = 0;
  for (const name of names) {
    if (name.startsWith("synapse.sqlite")) {
      const info = await stat(join(dataDir, name)).catch(() => null);
      if (info?.isFile()) total += info.size;
    }
  }
  return total;
}

export function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return { n: 0, median: 0, p95: 0, max: 0 };
  const at = (q) => {
    const idx = Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1));
    return sorted[idx];
  };
  const mid = Math.floor(n / 2);
  const median = n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    n,
    median,
    p95: at(0.95),
    max: sorted[n - 1],
  };
}
