/** Whether everything works with the keyboard, with a screen reader and at 200% scaling. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { open } from "./harness.mjs";

const axe = await readFile(
  createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
  "utf8",
);
/** The space that Windows leaves a full screen window at 200% on a 1920 × 1080 screen,
 * and on a 1366 × 768 one. */
const scaled = [
  [960, 492],
  [683, 344],
];
const pages = {
  Conversation: (app) => app.click("Conversation"),
  Tasks: (app) => app.click("Tasks"),
  Review: async (app) => {
    await app.click("Tasks");
    await app.click("Review changes");
  },
  Agents: (app) => app.click("Agents"),
  Usage: async (app) => {
    await app.click("Usage");
    await app.click("Daily figures");
  },
  Settings: async (app) => {
    await app.click("Settings");
    await app.run(() =>
      document.querySelectorAll("details").forEach((x) => (x.open = true)),
    );
  },
};
/** Opens a dialog from the page that is shown. */
const dialogs = {
  "Search & actions": (app) => app.press("Control+k"),
  "New project": (app) => app.click("New project"),
  "Project details": (app) => app.click("Project details"),
  Context: (app) => app.run(() => document.querySelector(".counter").click()),
  "Export or delete conversation": (app) =>
    app.click("Export or delete conversation"),
  "Delete conversation?": async (app) => {
    await app.click("Export or delete conversation");
    await app.click("Delete conversation…");
  },
};
/** What has the focus, as a screen reader would name it. */
const focused = () => {
  const x = document.activeElement;
  return (
    x.ariaLabel ||
    x.labels?.[0]?.innerText ||
    x.innerText ||
    x.title ||
    x.tagName
  )
    .trim()
    .split("\n")[0];
};
/** Whether someone who looks at the screen can tell that. */
const visible = () => {
  const x = document.activeElement,
    { outlineStyle, outlineWidth } = getComputedStyle(x),
    box = x.closest(".composer");
  const { top, bottom, left, right } = x.getBoundingClientRect();
  return (
    ((outlineStyle !== "none" && parseFloat(outlineWidth) >= 1) ||
      (box && getComputedStyle(box).borderColor === "rgb(135, 147, 161)")) &&
    bottom > 0 &&
    right > 0 &&
    top < innerHeight &&
    left < innerWidth
  );
};
async function faults(app) {
  await app.run((source) => {
    window.axe || (0, eval)(source);
  }, axe);
  return app.run(async () => {
    const { violations } = await window.axe.run(document, {
      runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
      // Edge lets the Tab key reach every area that scrolls. axe does not know that.
      rules: { "scrollable-region-focusable": { enabled: false } },
    });
    return violations.map(
      (v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(" | ")}`,
    );
  });
}
/** What cannot be brought completely into the window. Lines of code may be longer. */
const outside = () => {
  const found = [];
  if (document.documentElement.scrollWidth > innerWidth)
    found.push("the page is wider than the window");
  if (document.querySelector(".sidebar").offsetHeight !== innerHeight)
    found.push("the sidebar is not as high as the window");
  const top = document.querySelector("dialog[open]") || document;
  for (const x of top.querySelectorAll("button, input, select, textarea")) {
    if (!x.checkVisibility() || x.matches(".diffrow")) continue;
    x.scrollIntoView({ block: "nearest", inline: "nearest" });
    const { left, right, top, bottom } = x.getBoundingClientRect();
    if (
      left < -1 ||
      top < -1 ||
      right > innerWidth + 1 ||
      bottom > innerHeight + 1
    )
      found.push(x.ariaLabel || x.innerText.trim() || x.title || x.outerHTML);
  }
  return found;
};

test(
  "every page and dialog passes the automatic checks, at every size",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t, { sample: true }),
      wrong = {};
    for (const [width, height, scale] of [
      [1320, 848, 1],
      ...scaled.map((size) => [...size, 2]),
      [320, 400, 2],
    ]) {
      await app.resize(width, height, scale);
      const look = async (name) => {
        const seen = [...(await faults(app)), ...(await app.run(outside))];
        if (seen.length) wrong[`${name} at ${width} × ${height}`] = seen;
      };
      for (const [name, go] of Object.entries(pages)) {
        await app.load();
        await go(app);
        await look(name);
      }
      for (const [name, show] of Object.entries(dialogs)) {
        await app.load();
        if (width < 950) await app.click("Toggle sidebar · Ctrl+B");
        await show(app);
        await app.until(() => document.querySelector("dialog[open]"));
        await look(name);
      }
    }
    assert.deepEqual(wrong, {});
    assert.deepEqual(app.problems, []);
  },
);

test(
  "the Tab key reaches everything once, and shows where it is",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t, { sample: true });
    for (const [name, go] of Object.entries(pages)) {
      await app.load();
      await go(app);
      const expected = await app.run(() => {
        const stops = [
          ...document.querySelectorAll(
            "button, input, select, textarea, summary, [tabindex]",
          ),
        ].filter((x) => x.tabIndex >= 0 && !x.disabled && x.checkVisibility());
        stops.forEach((x, i) => (x.stop = i));
        document.activeElement.blur();
        getSelection().removeAllRanges();
        return stops.length;
      });
      const seen = [];
      for (let i = 0; i < expected + 10; i++) {
        await app.press("Tab");
        const stop = await app.run(() => document.activeElement.stop ?? null);
        // Areas that scroll are stops as well, but have no number.
        if (stop === null) continue;
        if (seen.includes(stop)) break;
        seen.push(stop);
        assert.ok(
          await app.run(visible),
          `${await app.run(focused)} on ${name} does not show the focus`,
        );
      }
      seen.sort((a, b) => a - b);
      assert.deepEqual(seen, [...Array(expected).keys()], name);
    }
  },
);

test(
  "a conversation, a task and a review need no mouse",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t, { sample: true });
    const is = (name) => app.until(`(name) => (${focused})() === name`, name);
    await is("Message the team");

    await app.press("Control+k");
    await is("Find a chat or action");
    await app.type("tasks");
    await app.press("Enter");
    await app.until(() => document.querySelector("h1").innerText === "Tasks");

    // The list is one stop. The arrow keys move inside it and the details follow.
    await app.run(() =>
      document.querySelector("[role=option][tabindex='0']").focus(),
    );
    const titles = await app.run(() =>
      [...document.querySelectorAll("[role=option] strong")].map(
        (x) => x.innerText,
      ),
    );
    const chosen = () => document.querySelector(".inspector h2").innerText;
    await app.press("Home");
    assert.equal(await app.run(chosen), titles[0]);
    await app.press("ArrowDown");
    assert.equal(await app.run(chosen), titles[1]);
    await app.press("End");
    assert.equal(await app.run(chosen), titles.at(-1));
    await app.press("Tab");
    await is("Assigned provider");

    // The same for the lines of a patch, where Enter chooses a line to comment on.
    await app.load();
    await pages.Review(app);
    await app.run(() => document.querySelector("[role=option]").focus());
    await app.press("ArrowDown", 5);
    await app.press("Enter");
    assert.match(
      await app.run(() => document.querySelector(".inspector").innerText),
      /app\/upload\.py · diff row \d+ ×/,
    );
    await app.press("Tab");
    await app.press("Shift+Tab");
    assert.equal(
      await app.run(() => document.activeElement.ariaSelected),
      "true",
    );

    // Closing a dialog returns to the button that opened it.
    await app.click("New project");
    await is("Name");
    await app.press("Escape");
    await is("New project");
  },
);

test(
  "a screen reader hears names, places and changes",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t);
    const tree = async () => {
      const { nodes } = await app.send("Accessibility.getFullAXTree");
      return nodes
        .filter((x) => !x.ignored)
        .map((x) => ({
          role: x.role?.value,
          name: x.name?.value,
          ...Object.fromEntries(
            (x.properties || []).map((p) => [p.name, p.value.value]),
          ),
        }));
    };
    const has = (nodes, role, name, more = {}) =>
      nodes.some(
        (x) =>
          x.role === role &&
          x.name === name &&
          Object.entries(more).every(([key, value]) => x[key] === value),
      );
    await app.message("What is a walrus?");
    await app.until(() => document.querySelector(".amber[role=status]"));
    let nodes = await tree();
    assert.ok(has(nodes, "navigation", "Main"));
    assert.ok(nodes.some((x) => x.role === "main"));
    // Each message starts with a heading that says who wrote it.
    assert.ok(has(nodes, "heading", "You", { level: 2 }));
    assert.ok(has(nodes, "heading", "Local model", { level: 2 }));
    // A new model has the name of its kind, which is not said twice.
    assert.ok(has(nodes, "option", "Local model"));
    const unnamed = nodes.filter(
      (x) =>
        /^(button|textbox|combobox|checkbox|slider|option|dialog)$/.test(
          x.role,
        ) && !x.name,
    );
    assert.deepEqual(unnamed, []);
    assert.equal(
      await app.run(() => document.querySelector(".tree [aria-current]").title),
      "What is a walrus?",
    );

    // A fault is an alert and stays. Other messages are a status and go away.
    await app.click("Project details");
    nodes = await tree();
    assert.ok(has(nodes, "dialog", "Project details", { modal: true }));
    await app.press("Escape");
    await app.click("Settings");
    await app.click("Locate GGUF");
    await app.until(() => document.querySelector("[role=alert] .toast"));
    await app.click("Dismiss");
    assert.equal(await app.run(() => document.querySelector(".toast")), null);
  },
);

test(
  "Windows contrast themes still show what is chosen",
  { timeout: 120_000 },
  async (t) => {
    const app = await open(t, { sample: true });
    await app.send("Emulation.setEmulatedMedia", {
      features: [{ name: "forced-colors", value: "active" }],
    });
    const outlined = (choice) =>
      [...document.querySelectorAll(choice)].map(
        (x) => getComputedStyle(x).outlineStyle,
      );
    for (const [go, choice] of [
      [pages.Conversation, ".tree [aria-current]"],
      [pages.Tasks, "[role=option][aria-selected=true]"],
      [pages.Usage, ".ranges [aria-pressed=true]"],
    ]) {
      await go(app);
      assert.deepEqual(await app.run(outlined, choice), ["solid"], choice);
    }
  },
);
