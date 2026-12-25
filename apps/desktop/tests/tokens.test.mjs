import assert from "node:assert/strict";
import test from "node:test";
import {
  ceiling,
  cliPrompt,
  cliTimings,
  command,
  daily,
  estimate,
  history,
  meter,
  summarise,
  total,
} from "../src/tokens.ts";

test("CLI timings preserve zero and omit milestones a stopped turn never reached", () => {
  assert.deepEqual(cliTimings({ reusedMs: 54 }), [
    { name: "CLI reused", elapsed: "54 ms" },
  ]);
  assert.deepEqual(cliTimings({ signInMs: 0, launchedMs: 1200 }), [
    { name: "Sign-in checked", elapsed: "0 ms" },
    { name: "CLI launched", elapsed: "1,200 ms" },
  ]);
  assert.deepEqual(
    cliTimings({ shownMs: 516, firstTextMs: 500, receivedMs: 508 }).map(
      ({ elapsed }) => elapsed,
    ),
    ["500 ms", "508 ms", "516 ms"],
  );
  assert.deepEqual(
    cliTimings({ firstTextMs: 900, sentMs: 1, preparedMs: 0 }).map(
      ({ name }) => name,
    ),
    ["CLI prepared while typing", "Message sent to CLI", "First reply text"],
  );
});

const turn = (q, a, extra) => [
  { role: "user", content: q },
  { role: "assistant", content: a, ...extra },
];
const cfg = {
  instructions: "",
  models: {
    main: { context: 4096, output: 1024 },
    tiny: { context: 2048, output: 512 },
  },
  cli: { codex: {} },
};
const contents = (t) => history(t).messages.map((m) => m.content);

test("the model is sent the turns that have a reply, including stopped ones", () => {
  const messages = [
    ...turn("a", "b"),
    ...turn("failed", "", { status: "Model exited" }),
    ...turn("c", "partial", { status: "Stopped" }),
  ];
  assert.deepEqual(contents({ messages }), ["a", "b", "c", "partial"]);
  assert.deepEqual(history({ messages }).index, [0, 1, 4, 5]);
});

test("a compaction maps back to the conversation and hides what it covers", () => {
  const messages = [
    ...turn("a", "b"),
    ...turn("failed", ""),
    ...turn("c", "d"),
  ];
  const event = { notes: "n", covered: 2, before: 900, after: 300 };
  const summary = summarise(
    { messages },
    history({ messages }).index,
    event,
    "Model",
  );
  assert.equal(summary.upto, 4);
  assert.deepEqual(contents({ messages, summary }), ["c", "d"]);
  const all = summarise(
    { messages },
    history({ messages }).index,
    { ...event, covered: 4 },
    "Model",
  );
  assert.equal(all.upto, 6);
  assert.deepEqual(contents({ messages, summary: all }), []);
});

test("the meter is exact after a reply and estimates only what is new", () => {
  const messages = turn("a", "b"),
    context = {
      used: 1500,
      window: 4096,
      trained: 40960,
      instructions: 10,
      notes: 90,
      provider: "main",
      at: 2,
    };
  const m = meter({ messages, context }, cfg, "main", "");
  assert.equal(m.exact, true);
  assert.equal(m.limit, 4096 - 1024 - 32);
  assert.equal(m.used, 1500);
  assert.deepEqual(
    m.parts.map((p) => p.tokens),
    [10, 90, 1400, 0],
  );
  const more = meter(
    {
      messages: [...messages, ...turn("x".repeat(36), "y".repeat(36))],
      context,
    },
    cfg,
    "main",
    "z".repeat(36),
  );
  assert.equal(more.exact, false);
  assert.equal(more.used, 1500 + 14 + 14 + 10);
  // Another model counts differently, so the same figure becomes an estimate.
  assert.equal(meter({ messages, context }, cfg, "tiny", "").exact, false);
});

test("a window larger than the model supports is not counted as space", () => {
  const context = {
    used: 1,
    window: 1024,
    trained: 1500,
    provider: "tiny",
    at: 0,
  };
  assert.equal(meter({ messages: [], context }, cfg, "tiny", "").window, 1500);
});

test("a CLI meter shows its last report or nothing", () => {
  assert.equal(meter({ messages: [] }, cfg, "codex", "draft"), undefined);
  const messages = turn("a", "b", {
    provider: "codex",
    context: { used: 50, window: 200 },
  });
  assert.equal(meter({ messages }, cfg, "codex", "draft").share, 0.25);
});

test("local CLI prompts omit earlier turns and notes unless selected for this send", () => {
  const thread = { messages: turn("a", "b"), summary: { text: "n", upto: 0 } };
  assert.equal(cliPrompt({ messages: [] }, "hi", true), "hi");
  assert.equal(cliPrompt(thread, "hi"), "hi");
  const text = cliPrompt(thread, "hi", true);
  assert.match(
    text,
    /Notes: n\n\nUser: a\n\nAssistant: b\n\nCurrent message:\n\nhi$/,
  );
  assert.equal(cliPrompt(thread, "next"), "next");
  assert.equal(cliPrompt(thread, "next", false), "next");
});

test("a CLI can include notes even when every earlier turn was compacted", () => {
  const thread = { messages: turn("a", "b"), summary: { text: "n", upto: 2 } };
  assert.equal(cliPrompt(thread, "hi"), "hi");
  assert.equal(
    cliPrompt(thread, "hi", true),
    "Earlier in this conversation:\n\nNotes: n\n\nCurrent message:\n\nhi",
  );
});

test("only Synapse commands are intercepted", () => {
  assert.deepEqual(command(" /compact keep the API names "), {
    name: "compact",
    rest: "keep the API names",
  });
  assert.deepEqual(command("/usage"), { name: "usage", rest: "" });
  for (const text of ["/compaction", "/etc/hosts", "use /compact"])
    assert.equal(command(text), null);
});

test("unreported counts stay unknown and quiet days are kept", () => {
  assert.equal(total([{ input: null }, { input: undefined }]).input, null);
  assert.equal(total([{ input: null }, { input: 4 }]).input, 4);
  const rows = [
    { day: "2026-03-01", provider: "id-1", cloud: 0, input: 5, output: 1 },
    { day: "2026-03-01", provider: "id-2", cloud: 0, input: 4, output: null },
    { day: "2026-03-01", provider: "codex", cloud: 1, input: 7, output: 3 },
  ];
  const days = daily({ today: "2026-03-02", rows }, 3);
  assert.deepEqual(
    days.map((d) => d.day),
    ["2026-02-28", "2026-03-01", "2026-03-02"],
  );
  assert.deepEqual(days[1].parts, { local: 10, codex: 10 });
  assert.deepEqual([days[0].total, days[1].total], [0, 20]);
});

test("daily report includes leap day and crosses year-end boundary", () => {
  const leapRows = [
    { day: "2024-02-28", provider: "codex", cloud: 1, input: 3, output: 2 },
    { day: "2024-03-01", provider: "codex", cloud: 1, input: 4, output: 1 },
  ];
  const leapDays = daily({ today: "2024-03-01", rows: leapRows }, 3);
  assert.deepEqual(
    leapDays.map((d) => d.day),
    ["2024-02-28", "2024-02-29", "2024-03-01"],
  );
  assert.deepEqual(
    leapDays.map((d) => d.total),
    [5, 0, 5],
  );

  const yearEndRows = [
    { day: "2025-12-30", provider: "id-1", cloud: 0, input: 6, output: 4 },
    { day: "2026-01-01", provider: "id-1", cloud: 0, input: 2, output: 3 },
  ];
  const yearEndDays = daily({ today: "2026-01-01", rows: yearEndRows }, 3);
  assert.deepEqual(
    yearEndDays.map((d) => d.day),
    ["2025-12-30", "2025-12-31", "2026-01-01"],
  );
  assert.deepEqual(
    yearEndDays.map((d) => d.total),
    [10, 0, 5],
  );
});

test("axis limits are round and never below the data", () => {
  for (const [max, top] of [
    [0, 1],
    [1, 1],
    [11, 20],
    [499, 500],
    [501, 1000],
    [21000, 50000],
  ])
    assert.equal(ceiling(max), top);
});

test("estimates count bytes, so non-Latin text is not undercounted", () => {
  assert.equal(estimate(""), 0);
  assert.ok(estimate("日本語") > estimate("abc"));
});
