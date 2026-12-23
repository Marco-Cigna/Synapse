/** A program that stands in for Claude Code. Each word of its reply is the time at which it
 * was written, so the page can tell how long the word took to reach the screen. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

export async function clock(folder) {
  const program = join(folder, "claude.exe");
  await promisify(execFile)(
    // Every Windows has this compiler.
    `${process.env.SystemRoot}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    ["/nologo", `/out:${program}`, join(import.meta.dirname, "clock.cs")],
  );
  return program;
}

export async function enable(app) {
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
}
export const choose = (app, provider) =>
  app.run((provider) => {
    const picker = document.getElementById("picker");
    picker.value = provider;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  }, provider);

/** Sends a message and reports how old each word was once it was drawn. */
export async function delays(t, app) {
  await enable(app);
  await app.click("New chat");
  await choose(app, "claude");
  const measured = app.run(
    () =>
      new Promise((resolve) => {
        const ages = [];
        (function look() {
          const text = document.querySelector(".answer .rich")?.textContent;
          const words = text?.split(" ").slice(ages.length, -1) || [];
          for (const word of words) ages.push(Date.now() - word);
          if (ages.length === 100) resolve(ages);
          else requestAnimationFrame(() => setTimeout(look));
        })();
      }),
  );
  await app.run(() => document.querySelector("textarea").focus());
  await app.message("What time is it?");
  const ages = (await measured).sort((a, b) => a - b);
  t.diagnostic(
    `From the CLI to the screen: median ${ages[50]} ms, p95 ${ages[95]} ms, longest ${ages[99]} ms`,
  );
  await app.until(() => document.querySelector(".replyStats summary"));
  const steps = Object.fromEntries(
    await app.run(() =>
      [...document.querySelectorAll(".replyStats dt")].map((x) => [
        x.textContent,
        parseInt(x.nextSibling.textContent.replaceAll(",", "")),
      ]),
    ),
  );
  t.diagnostic(JSON.stringify(steps));
  assert.ok(ages[0] >= 0 && ages[95] < 250);
  assert.ok(steps["Text on screen"] >= steps["Text received by desktop"]);
}
