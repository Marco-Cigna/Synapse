/** Context and usage arithmetic. No React and no I/O, so it can be tested alone. */
import type { Message, Settings, Summary, Thread, Usage } from "./state";

const encoder = new TextEncoder();
/** The engine keeps this many tokens free for template differences. */
const MARGIN = 32;

/** Rough size of text that no model has measured yet. */
export const estimate = (text: string) =>
  Math.ceil(encoder.encode(text).length / 3.6);
export const full = (n: number) => Math.round(n).toLocaleString("en");
export const short = (n: number) =>
  Intl.NumberFormat("en", {
    notation: "compact",
    maximumSignificantDigits: 3,
  }).format(n);
export const percent = (share: number) =>
  share > 0 && share < 0.01 ? "<1%" : Math.round(share * 100) + "%";
export const money = (n: number) =>
  n && n < 0.01 ? "<$0.01" : "$" + n.toFixed(2);

/** What a model is sent: the turns on screen that have a reply, after any notes.
 * `index` maps each entry back to its place in the conversation. */
export function history(t: Thread) {
  const messages: Pick<Message, "role" | "content">[] = [],
    index: number[] = [];
  for (let i = t.summary?.upto || 0; i + 1 < t.messages.length; i += 2) {
    if (!t.messages[i + 1].content) continue;
    for (const k of [i, i + 1]) {
      const { role, content } = t.messages[k];
      messages.push({ role, content });
      index.push(k);
    }
  }
  return { messages, index };
}

/** Turn the engine's compaction report into the record kept with the conversation. */
export function summarise(
  t: Thread,
  index: number[],
  e: { notes: string; covered: number; before: number; after: number },
  by: string,
): Summary {
  const upto = index[e.covered] ?? t.messages.length;
  return {
    text: e.notes,
    upto,
    before: e.before,
    after: e.after,
    by,
    time: Date.now(),
  };
}

export function cliPrompt(t: Thread, text: string, includeHistory = false) {
  if (!includeHistory) return text;
  const parts = history(t).messages.map(
    (m) => (m.role === "user" ? "User: " : "Assistant: ") + m.content,
  );
  if (t.summary) parts.unshift("Notes: " + t.summary.text);
  if (!parts.length) return text;
  return [
    "Earlier in this conversation:",
    ...parts,
    "Current message:",
    text,
  ].join("\n\n");
}

export type Meter = {
  used: number;
  window: number;
  /** Tokens available before Synapse compacts or trims. */
  limit: number;
  share: number;
  exact: boolean;
  trained: number;
  parts: { name: string; tokens: number }[];
};
export function meter(
  t: Thread,
  cfg: Settings,
  provider: string,
  draft: string,
): Meter | undefined {
  const m = cfg.models[provider];
  if (!m) {
    // CLI turns are separate sessions, so only the last report is meaningful.
    const c = t.messages.findLast((x) => x.provider === provider)?.context;
    if (!c) return;
    const { used, window } = c;
    return {
      used,
      window,
      limit: window,
      share: window ? used / window : 0,
      exact: true,
      trained: 0,
      parts: [],
    };
  }
  const { messages, index } = history(t),
    known = t.context,
    // Only text added since the last measurement needs an estimate.
    fresh = messages.filter((_, i) => !known || index[i] >= known.at),
    added = fresh.reduce((n, x) => n + estimate(x.content) + 4, 0),
    instructions = known?.instructions ?? estimate(cfg.instructions),
    notes = known?.notes ?? estimate(t.summary?.text || ""),
    base = (known?.used ?? instructions + notes) + added,
    typed = estimate(draft.trim()),
    same = known?.provider === provider,
    trained = (same && known?.trained) || 0,
    window = trained ? Math.min(m.context, trained) : m.context,
    limit = Math.max(1, window - m.output - MARGIN),
    used = base + typed;
  return {
    used,
    window,
    limit,
    share: used / limit,
    exact: same && !added && !typed,
    trained,
    parts: [
      { name: "Instructions", tokens: instructions },
      { name: "Notes", tokens: notes },
      { name: "Conversation", tokens: base - instructions - notes },
      { name: "Draft", tokens: typed },
    ],
  };
}

export const tally = (u: Usage) =>
  [
    u.input != null && short(u.input) + " in",
    u.output != null && short(u.output) + " out",
  ]
    .filter(Boolean)
    .join(" · ");

export function cliTimings(t: NonNullable<Message["cliTiming"]>) {
  const rows: [string, number | undefined][] = [
    ["Sign-in checked", t.signInMs],
    ["CLI launched", t.launchedMs],
    ["CLI reused", t.reusedMs],
    ["CLI prepared while typing", t.preparedMs],
    ["Message sent to CLI", t.sentMs],
    ["First CLI event", t.firstEventMs],
    ["First reply text", t.firstTextMs],
    ["Text received by desktop", t.receivedMs],
    ["Text on screen", t.shownMs],
  ];
  return rows.flatMap(([name, ms]) =>
    ms == null ? [] : [{ name, elapsed: full(ms) + " ms" }],
  );
}

/** Slash commands handled by Synapse. Anything else is an ordinary message. */
export function command(text: string) {
  const m = text.trim().match(/^\/(compact|context|usage)(?:\s+([^]*))?$/);
  return m && { name: m[1], rest: m[2]?.trim() || "" };
}

export type UsageRow = {
  day: string;
  provider: string;
  model: string;
  cloud: number;
  requests: number;
} & { [K in keyof Omit<Usage, "model">]-?: number | null };
export type Report = {
  today: string;
  rows: UsageRow[];
  limits: {
    provider: string;
    kind: string;
    status: string;
    used: number | null;
    resets: number | null;
  }[];
};
const COUNTS = [
  "requests",
  "input",
  "cached",
  "output",
  "reasoning",
  "cost",
] as const;
export type Totals = Record<(typeof COUNTS)[number], number | null>;

/** Adds rows up. A count nobody reported stays unknown instead of becoming zero. */
export function total(rows: Partial<Totals>[]): Totals {
  const out = {} as Totals;
  for (const k of COUNTS) {
    const known = rows.map((r) => r[k]).filter((v) => v != null);
    out[k] = known.length ? known.reduce((a, b) => a + b, 0) : null;
  }
  return out;
}
export const tokens = (r: Pick<Totals, "input" | "output">) =>
  (r.input || 0) + (r.output || 0);
/** Every local model is one series. Each CLI has its own. */
export const series = (r: Pick<UsageRow, "cloud" | "provider">) =>
  r.cloud ? r.provider : "local";

/** One entry per calendar day, including days without any use. */
export function daily(report: Report, days: number) {
  const end = Date.parse(report.today + "T00:00:00Z");
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(end - (days - 1 - i) * 864e5)
        .toISOString()
        .slice(0, 10),
      parts: Record<string, number> = {};
    for (const r of report.rows)
      if (r.day === day) parts[series(r)] = (parts[series(r)] || 0) + tokens(r);
    const sum = Object.values(parts).reduce((a, b) => a + b, 0);
    return { day, parts, total: sum };
  });
}
/** Round axis limit at or above the largest value. */
export function ceiling(max: number) {
  const step = 10 ** Math.floor(Math.log10(Math.max(max, 1)));
  return step * [1, 2, 5, 10].find((k) => k * step >= max)!;
}
