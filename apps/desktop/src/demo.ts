/** Sample data for the browser preview. Nothing in this file is real. */
import {
  fresh,
  uid,
  type Init,
  type Message,
  type Notice,
  type Settings,
} from "./state";
import { estimate, total, type Report, type UsageRow } from "./tokens";

const patch = `diff --git a/app/upload.py b/app/upload.py
--- a/app/upload.py
+++ b/app/upload.py
@@ -8,8 +8,14 @@
 ENDPOINT = "/api/files"


 def upload(client, path):
-    return client.post(ENDPOINT, path)
+    for attempt in range(3):
+        try:
+            return client.post(ENDPOINT, path)
+        except ConnectionError:
+            if attempt == 2:
+                raise
+            time.sleep(0.25 * 2**attempt)


 def remove(client, file_id):`;
const model = {
  label: "Qwen3 8B",
  path: "C:\\Models\\qwen3-8b-q4_k_m.gguf",
  runtime: "vulkan" as const,
  layers: -1,
  threads: 0,
  batchThreads: 0,
  context: 16384,
  output: 2048,
  temperature: 0.3,
  topP: 0.95,
  minP: 0.05,
  flash: "auto",
  kv: "f16",
  seed: -1,
  cacheMiB: 256,
};
const settings: Settings = {
  version: 2,
  models: {
    main: model,
    small: {
      ...model,
      label: "Qwen3 4B",
      path: "C:\\Models\\qwen3-4b-q4_k_m.gguf",
    },
  },
  default: "main",
  localOnly: true,
  autoCompact: true,
  cli: Object.fromEntries(
    ["codex", "claude", "antigravity"].map((k) => [
      k,
      { enabled: false, model: "", window: 0 },
    ]),
  ),
  instructions: "",
  firstToken: 180,
  stall: 60,
  idleMinutes: 15,
};

const ago = (minutes: number) => Date.now() - minutes * 6e4;
const ask = (content: string): Message => ({ role: "user", content });
const local = (content: string, input: number, output: number): Message => ({
  role: "assistant",
  by: "Qwen3 8B",
  provider: "main",
  content,
  time: ago(42),
  seconds: Math.round(output / 4.1) / 10,
  first: 0.3,
  rev: 1,
  usage: { input, cached: Math.round(input * 0.8), output, model: "Qwen3 8B" },
});
function sample(): Init {
  const workspace = fresh("Demo project"),
    [main] = workspace.threads,
    project = workspace.projects[0];
  main.title = "Retry failed uploads";
  main.messages = [
    ask(
      "Uploads fail when the connection drops for a second. Retry them, but keep the error if every attempt fails.",
    ),
    {
      role: "assistant",
      by: "Codex",
      provider: "codex",
      cloud: true,
      content:
        "Uploads now try three times and wait a little longer after each attempt. The last error still reaches the caller.",
      file: "app/upload.py",
      time: ago(12),
      seconds: 21.4,
      usage: { input: 24763, cached: 19840, output: 612, reasoning: 256 },
    },
  ];
  const notes = {
    id: uid(),
    project: project.id,
    title: "Release checklist",
    provider: "main",
    messages: [
      ask("Help me plan the 2.0 release. Here is the draft changelog."),
      local("The changelog groups into three areas.", 5210, 640),
      ask("Which changes break existing users?"),
      local("Two changes need a migration note.", 6980, 910),
      ask("Write the upgrade steps for the config file."),
      local(
        "1. Back up `config.toml`.\n2. Rename `[server]` to `[http]`.\n3. Run `app migrate` and check the summary it prints.",
        4310,
        122,
      ),
    ],
    summary: {
      text: "Goal: ship version 2.0.\nChangelog areas: storage, HTTP server, command line.\nBreaking: `[server]` is renamed to `[http]`; the old cache format is dropped.\nDecision: keep the 1.x branch open for security fixes until June.\nOpen: who writes the announcement.",
      upto: 4,
      before: 14388,
      after: 4304,
      by: "Qwen3 8B",
      time: ago(44),
    },
    context: {
      used: 4440,
      window: 16384,
      trained: 40960,
      instructions: 0,
      notes: 312,
      provider: "main",
      at: 6,
    },
  };
  workspace.threads.push(notes, {
    id: uid(),
    project: project.id,
    title: "Explain the build error",
    messages: [],
  });
  project.team = { Lead: "main", Developer: "codex", Reviewer: "claude" };
  workspace.tasks = [
    ["Retry failed uploads", "In review", "codex"],
    ["Check the config migration", "In review", "claude"],
    ["Test the cache cleanup", "Running", "small"],
    ["Update the changelog", "Queued", "main"],
    ["Review error messages", "Queued", "antigravity"],
    ["Rename the server section", "Done", "main"],
  ].map(([title, status, assignee], i) => ({
    id: "DEM-" + (12 + i),
    title,
    status,
    assignee,
    thread: workspace.threads[i % 3].id,
    brief: i
      ? "Sample task for the preview."
      : "Retry uploads after a dropped connection. Keep the error if every attempt fails.",
    review: i
      ? undefined
      : {
          id: "sample",
          base: "1d5ab26",
          tree: "b124dc",
          patch,
          check: "12 tests passed · 8.4 s",
          tested: true,
        },
  }));
  return {
    settings,
    workspace,
    loaded: "",
    rev: 1,
    runtimes: {
      vulkan: { folder: "C:\\llama.cpp\\vulkan", ready: true },
      cuda: { folder: "C:\\llama.cpp\\cuda", ready: false },
    },
  };
}

/** Repeatable numbers, so the preview looks the same on every visit. */
const noise = (n: number) => Math.abs(Math.sin(n * 12.9898) * 43758.5453) % 1;
function usage(days: number): Report {
  const start = new Date(Date.now() - new Date().getTimezoneOffset() * 6e4),
    rows: UsageRow[] = [];
  for (let back = Math.min(days, kept) - 1; back >= 0; back--) {
    const day = new Date(+start - back * 864e5).toISOString().slice(0, 10),
      quiet = [0, 6].includes(new Date(day).getUTCDay());
    const add = (provider: string, name: string, size: number, n: number) => {
      const busy = noise(back * 7 + n);
      if (quiet ? busy < 0.8 : busy < 0.25) return;
      const input = Math.round(size * (0.4 + busy)),
        cloud = +!settings.models[provider];
      rows.push({
        day,
        provider,
        model: name,
        cloud,
        requests: Math.ceil(busy * 14),
        input,
        cached: Math.round(input * (0.55 + busy / 4)),
        output: Math.round(input * 0.07),
        reasoning: provider === "codex" ? Math.round(input * 0.02) : null,
        cost: provider === "claude" ? input * 2.1e-6 : null,
      });
    };
    add("main", "Qwen3 8B", 92000, 1);
    add("small", "Qwen3 4B", 24000, 2);
    add("codex", "", 78000, 3);
    if (back < 21) add("claude", "claude-sonnet", 61000, 4);
  }
  return {
    today: new Date(+start).toISOString().slice(0, 10),
    rows,
    limits: (
      [
        ["codex", "Weekly limit", 0.46, 310000],
        ["claude", "5-hour limit", 0.34, 7800],
        ["claude", "Weekly limit", 0.82, 190000],
        ["antigravity", "Gemini weekly limit", 0.12, 420000],
      ] as const
    ).map(([provider, kind, used, left]) => ({
      provider,
      kind,
      status: used < 0.8 ? "allowed" : "allowed_warning",
      used,
      resets: Math.round(Date.now() / 1000) + left,
    })),
  };
}

let kept = Infinity;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let state: Init | undefined,
  previous: Settings | undefined,
  aborted = false;
export async function respond(
  op: string,
  arg: any,
  event?: (n: Notice) => void,
): Promise<any> {
  state ??= sample();
  let seq = 0;
  const send = (kind: string, data: object) =>
    event?.({ id: "demo", seq: seq++, kind, data });
  if (op === "init") return structuredClone(state);
  if (op === "fit")
    return { total: 16384, free: 2048, minimum: 3257, cards: [], models: [] };
  if (op === "details")
    return {
      text: [
        "Synapse: preview",
        "Windows: Sample browser preview",
        "Memory: 16,384 MiB total, 6,144 MiB free",
        "Graphics:",
        "- Vulkan: Sample GPU (8,192 MiB total, 6,144 MiB free)",
        "llama.cpp:",
        "- Vulkan: 13529",
        "- CUDA: not installed",
        "CLIs:",
        "- Codex: disabled (not checked)",
        "- Claude Code: disabled (not checked)",
        "- Antigravity: disabled (not checked)",
        "",
        "Recent log entries: none",
      ].join("\n"),
    };
  if (op === "settings") {
    previous = state.settings;
    state.settings = arg.settings;
    state.rev++;
    return state;
  }
  if (op === "previous") {
    if (!previous) throw Error("No prior revision");
    return { settings: previous };
  }
  if (op === "usage")
    return arg.thread ? total(usage(1).rows.slice(0, 1)) : usage(arg.days);
  if (op === "probe")
    return { ready: false, status: "Open the desktop app to check sign-in" };
  if (op === "cancel") aborted = true;
  if (op === "forget") kept = arg.days;
  if (op === "generate" || op === "compact") {
    aborted = false;
    const profile = (arg.draft || state.settings).models[arg.provider] || model;
    const context = {
      used:
        estimate(arg.messages.map((m: Message) => m.content).join("\n")) +
        estimate(arg.notes || ""),
      window: profile.context,
      trained: 40960,
      instructions: 0,
      notes: estimate(arg.notes || ""),
    };
    send("phase", { label: "Preview · loading model" });
    await wait(650);
    if (op === "compact") {
      send("phase", {
        label: `Compacting ${arg.messages.length} earlier messages`,
      });
      await wait(900);
      if (aborted) return { stopped: true };
      const notes =
        "Sample notes. The desktop app writes these from your chat.";
      const after = {
        ...context,
        used: estimate(notes),
        notes: estimate(notes),
      };
      send("context", {
        context: after,
        notes,
        covered: arg.messages.length,
        before: context.used,
        after: after.used,
      });
      return { context: after };
    }
    send("context", { context });
    let text = "";
    for (const word of "This is a preview. Open Synapse on Windows for live local generation and CLI access.".split(
      " ",
    )) {
      if (aborted) return { stopped: true };
      text += word + " ";
      send("text", { text: word + " " });
      await wait(70);
    }
    return {
      seconds: 2,
      first: 0.7,
      usage: { input: context.used, output: estimate(text) },
      context: { ...context, used: context.used + estimate(text) },
    };
  }
  if (
    [
      "save",
      "delete",
      "forget",
      "status",
      "unload",
      "cancel",
      "prepare",
      "limits",
    ].includes(op)
  )
    return { loaded: "" };
  throw Error("Available in the Windows app only.");
}
