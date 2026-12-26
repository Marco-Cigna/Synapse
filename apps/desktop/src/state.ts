import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type Profile = {
  label: string;
  path: string;
  runtime: "vulkan" | "cuda";
  layers: number;
  threads: number;
  batchThreads: number;
  context: number;
  output: number;
  temperature: number;
  minP: number;
  topP: number;
  seed: number;
  cacheMiB: number;
  flash: string;
  kv: string;
};

export type ModelFit = {
  total: number;
  free: number;
  minimum: number;
  cards: { name: string; total: number; free: number }[] | null;
  models: {
    file: string;
    licence: string;
    size: number;
    url: string;
    use: string;
  }[];
};
export type BugDetails = {
  text: string;
};
export type Settings = {
  version: number;
  default: string;
  models: Record<string, Profile>;
  cli: Record<
    string,
    { enabled: boolean; keepWarm?: boolean; model: string; window: number }
  >;
  localOnly: boolean;
  autoCompact: boolean;
  instructions: string;
  firstToken: number;
  stall: number;
  idleMinutes: number;
};
/** Token counts as the provider reported them. A missing count is unknown. */
export type Usage = {
  input?: number;
  cached?: number;
  output?: number;
  reasoning?: number;
  cost?: number;
  model?: string;
};
export type Context = {
  used: number;
  window: number;
  reserve?: number;
  trained?: number;
  instructions?: number;
  notes?: number;
};
/** Notes that stand in for every message before `upto`. */
export type Summary = {
  text: string;
  upto: number;
  before: number;
  after: number;
  by: string;
  time: number;
};
export type Message = {
  role: "user" | "assistant";
  content: string;
  by?: string;
  provider?: string;
  cloud?: boolean;
  shared?: boolean;
  status?: string;
  time?: number;
  seconds?: number;
  usage?: Usage;
  context?: Context;
  truncated?: boolean;
  dropped?: number;
  first?: number;
  cliTiming?: {
    signInMs?: number;
    launchedMs?: number;
    reusedMs?: number;
    preparedMs?: number;
    sentMs?: number;
    firstEventMs?: number;
    firstTextMs?: number;
    receivedMs?: number;
    shownMs?: number;
  };
  rev?: number;
  file?: string;
};
export type Thread = {
  id: string;
  title: string;
  messages: Message[];
  project: string;
  provider?: string;
  summary?: Summary;
  /** Last measurement of what the local model needs next, taken at message `at`. */
  context?: Context & { provider: string; at: number };
};
export type Review = {
  id: string;
  base: string;
  tree: string;
  patch: string;
  tested: boolean;
  check: string;
  log?: string;
  branch?: string;
  approved?: boolean;
  feedback?: string;
};
export type Task = {
  id: string;
  origin?: string;
  title: string;
  brief: string;
  thread: string;
  assignee: string;
  status: string;
  review?: Review;
};
export type Project = {
  id: string;
  name: string;
  path: string;
  team: Record<string, string>;
};
export type Workspace = {
  projects: Project[];
  threads: Thread[];
  tasks: Task[];
  current: string;
  paused: boolean;
};
export type Interruption = {
  step: number;
  started: number;
  thread: string;
  task: string | null;
  provider: string | null;
  kind: "answer" | "preview" | "check" | "approve" | "apply";
  review: string | null;
  suite: string | null;
};
export type Init = {
  interrupted?: Interruption[];
  incremental?: boolean;
  settings: Settings;
  workspace: Workspace;
  loaded: string;
  rev: number;
  runtimes: Record<string, { folder: string; ready: boolean }>;
};
export type Notice = { id: string; seq: number; kind: string; data: any };
export const native = isTauri();
export const uid = () => crypto.randomUUID();
export const providerNames: Record<string, string> = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
};
export const providerKind = (viaCli: boolean) =>
  viaCli ? "Local CLI" : "Local model";
export const nameOf = (cfg: Settings, id: string) =>
  providerNames[id] || cfg.models[id]?.label || "Choose model";
/** Such as "Codex · Local CLI". A new model is called "Local model" already. */
export const titleOf = (cfg: Settings, id: string) =>
  [...new Set([nameOf(cfg, id), providerKind(!!cfg.cli[id])])].join(" · ");
/** What a short message at the bottom says. A fault stays until it is dismissed. */
export type Note = string | Error;
export const statuses = [
  "In review",
  "Running",
  "Queued",
  "Interrupted",
  "Failed",
  "Cancelled",
  "Done",
];
export function fresh(name = "My workspace", path = ""): Workspace {
  const project = uid(),
    current = uid();
  return {
    projects: [{ id: project, name, path, team: {} }],
    threads: [
      { id: current, project, title: "New conversation", messages: [] },
    ],
    tasks: [],
    current,
    paused: false,
  };
}
export type Gone = Record<"threads" | "projects" | "tasks", string[]>;
/** The workspace after deleting a conversation or a project, and everything that goes
 * with it. There is always a project, and the one in use keeps a conversation. */
export function without(
  w: Workspace,
  kind: "threads" | "projects",
  id: string,
) {
  const place = kind === "threads" ? "id" : "project",
    going = w.threads.filter((t) => t[place] === id),
    ids = new Set(going.map((t) => t.id)),
    gone: Gone = {
      projects: kind === "projects" ? [id] : [],
      threads: [...ids],
      tasks: w.tasks.filter((t) => ids.has(t.thread)).map((t) => t.id),
    },
    projects = w.projects.filter((p) => p.id !== id);
  if (!projects.length)
    return { gone, workspace: { ...fresh(), paused: w.paused } };
  const threads = w.threads.filter((t) => !ids.has(t.id)),
    home = kind === "threads" ? going[0].project : projects[0].id;
  if (!threads.some((t) => t.project === home))
    threads.unshift({
      id: uid(),
      project: home,
      title: "New conversation",
      messages: [],
    });
  const workspace: Workspace = {
    ...w,
    projects,
    threads,
    tasks: w.tasks
      .filter((t) => !ids.has(t.thread))
      .map((t) =>
        t.origin && ids.has(t.origin) ? { ...t, origin: undefined } : t,
      ),
    current: ids.has(w.current)
      ? threads.find((t) => t.project === home)!.id
      : w.current,
  };
  return { gone, workspace };
}
type WellFormedString = string & {
  isWellFormed?: () => boolean;
  toWellFormed?: () => string;
};
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Replaces unpaired UTF-16 surrogates with U+FFFD so text never fails UTF-8 encoding. */
export function cleanText(text: string): string {
  const s = text as WellFormedString;
  if (typeof s.isWellFormed === "function") {
    return s.isWellFormed() ? text : s.toWellFormed!();
  }
  return text.replace(loneSurrogate, "\uFFFD");
}

/** Cuts text to at most `max` UTF-16 code units without splitting a visible character. */
export function clipText(text: string, max: number): string {
  const clean = cleanText(text);
  if (clean.length <= max) return clean;
  let end = 0;
  for (const { segment, index } of graphemes.segment(clean)) {
    if (index + segment.length > max) break;
    end = index + segment.length;
  }
  return clean.slice(0, end);
}

/** Recursively replaces unpaired surrogates in outgoing request payloads, copying only on change. */
export function cleanValue<T>(value: T): T {
  if (typeof value === "string") return cleanText(value) as T;
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const prev = value[i];
      const next = cleanValue(prev);
      if (next !== prev) {
        out ??= value.slice();
        out[i] = next;
      }
    }
    return (out ?? value) as T;
  }
  const obj = value as Record<string, unknown>;
  let out: Record<string, unknown> | undefined;
  for (const key of Object.keys(obj)) {
    const cleanKey = cleanText(key);
    const prev = obj[key];
    const next = cleanValue(prev);
    if (cleanKey !== key || next !== prev) {
      if (!out) {
        out = {};
        for (const k of Object.keys(obj)) {
          if (k === key) break;
          out[k] = obj[k];
        }
      }
      out[cleanKey] = next;
    } else if (out) {
      out[key] = prev;
    }
  }
  return (out ?? value) as T;
}

/** A file name that Windows accepts, made from a title. */
export const fileName = (title: string) =>
  clipText(
    cleanText(title)
      .replace(/[<>:"/\\|?*\p{Cc}]+/gu, " ")
      .replace(/\s+/g, " "),
    60,
  ).replace(/^[ .]+|[ .]+$/g, "") || "Synapse";
const windowsOnly = "Available in the Windows app only.";
/** Runs a command of the desktop shell. */
export async function call<T = void>(name: string, args = {}): Promise<T> {
  if (!native) throw Error(windowsOnly);
  return invoke<T>(name, args).catch((e) => {
    throw Error(String(e));
  });
}
/** Shows a Windows file dialog. Nothing comes back when it is closed. */
export const pick = (options: {
  folder?: boolean;
  save?: string;
  kinds?: [name: string, extension: string][];
}) => call<string | null>("pick", { folder: false, kinds: [], ...options });
const pending = new Map<
  string,
  {
    event?: (e: Notice) => void;
    resolve: (r: any) => void;
    reject: (e: Error) => void;
    seq: number;
  }
>();
let ready: Promise<unknown> | undefined;
export function request<T = any>(
  op: string,
  arg: Record<string, unknown> = {},
  event?: (e: Notice) => void,
): Promise<T> {
  const safeOp = cleanText(op);
  const safeArg = cleanValue(arg);
  if (!native)
    return import("./demo").then((m) => m.respond(safeOp, safeArg, event));
  ready ??= listen<Notice & { reason?: string }>(
    "synapse",
    ({ payload: e }) => {
      if (e.kind === "offline") {
        for (const item of pending.values())
          item.reject(
            Error("The Synapse engine stopped. " + (e.reason || "Try again.")),
          );
        pending.clear();
        return;
      }
      const item = pending.get(e.id);
      if (!item || item.seq >= e.seq) return;
      item.seq = e.seq;
      item.event?.(e);
      if (["phase", "text", "context"].includes(e.kind)) return;
      pending.delete(e.id);
      if (e.kind === "error")
        item.reject(
          Object.assign(Error(e.data.message || "Unknown error"), e.data),
        );
      else item.resolve({ ...e.data, stopped: e.kind === "stopped" });
    },
  );
  return new Promise((resolve, reject) => {
    const id = uid();
    pending.set(id, { event, resolve, reject, seq: -1 });
    ready!
      .then(() =>
        invoke("request", { message: { ...safeArg, op: safeOp, id } }),
      )
      .catch((e) => {
        pending.delete(id);
        reject(Error(String(e)));
      });
  });
}
