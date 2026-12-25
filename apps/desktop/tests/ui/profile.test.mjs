import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assertProfileSignedOut } from "./harness.mjs";

async function holdExclusiveLock(filePath) {
  const child = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$f = [IO.File]::Open($env:LOCK_TARGET, 'Open', 'ReadWrite', 'None'); " +
        "[Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); " +
        "[Console]::In.ReadLine() | Out-Null; $f.Close()",
    ],
    {
      env: { ...process.env, LOCK_TARGET: filePath },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const rl = createInterface({ input: child.stdout });
  await new Promise((resolve, reject) => {
    rl.once("line", (line) => {
      if (line.trim() === "LOCKED") resolve();
      else reject(Error(`Unexpected lock helper output: ${line}`));
    });
    child.once("exit", (code) =>
      reject(Error(`Lock helper exited early (${code})`)),
    );
  });
  return async () => {
    rl.close();
    child.stdin.write("\n");
    child.stdin.end();
    await new Promise((r) =>
      child.exitCode !== null ? r() : child.once("exit", r),
    );
  };
}

test(
  "profile check handles missing, clean, signed-in, broken JSON, locked and corrupt files",
  { timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "synapse-profile-check-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));

    await assertProfileSignedOut(join(root, "does-not-exist"));

    const cleanDir = join(root, "clean");
    await mkdir(join(cleanDir, "Default", "Sync Data", "LevelDB"), {
      recursive: true,
    });
    await writeFile(
      join(cleanDir, "Default", "Preferences"),
      JSON.stringify({ account_info: [] }),
    );
    await writeFile(
      join(cleanDir, "Local State"),
      JSON.stringify({ profile: { info_cache: { Default: { name: "P1" } } } }),
    );
    await writeFile(
      join(cleanDir, "Default", "Bookmarks"),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            type: "folder",
            children: [
              {
                type: "url",
                source: "oem_preload",
                url: "https://example.invalid/oem",
              },
            ],
          },
        },
      }),
    );
    await writeFile(
      join(cleanDir, "Default", "Sync Data", "LevelDB", "CURRENT"),
      "MANIFEST-000002\n",
    );
    const cleanDb = new DatabaseSync(join(cleanDir, "Default", "History"));
    cleanDb.exec(
      "CREATE TABLE urls (url TEXT); INSERT INTO urls VALUES ('http://127.0.0.1:43210/'), ('about:blank');",
    );
    cleanDb.close();
    await assertProfileSignedOut(cleanDir);

    const signedDir = join(root, "signed");
    await mkdir(join(signedDir, "Default", "Sync Data", "Logs"), {
      recursive: true,
    });
    await writeFile(
      join(signedDir, "Default", "Preferences"),
      JSON.stringify({
        account_info: [{ email: "synthetic-secret@example.invalid" }],
      }),
    );
    await writeFile(
      join(signedDir, "Local State"),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { user_name: "synthetic-secret@example.invalid" },
          },
        },
      }),
    );
    await writeFile(
      join(signedDir, "Default", "Sync Data", "Logs", "sync_diagnostic.log"),
      "sync active",
    );
    await writeFile(
      join(signedDir, "Default", "Bookmarks"),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            type: "folder",
            children: [
              {
                type: "url",
                name: "Private Favorite",
                url: "https://private.example.invalid/",
              },
            ],
          },
        },
      }),
    );
    const signedDb = new DatabaseSync(join(signedDir, "Default", "History"));
    signedDb.exec(
      "CREATE TABLE urls (url TEXT); INSERT INTO urls VALUES ('https://private.example.invalid/page');",
    );
    signedDb.close();

    await assert.rejects(
      () => assertProfileSignedOut(signedDir),
      (err) => {
        assert.match(err.message, /account_info has 1/);
        assert.match(err.message, /Local State has 1 signed-in profile/);
        assert.match(err.message, /Sync Data shows sync activity/);
        assert.match(err.message, /Bookmarks has 1 non-default/);
        assert.match(err.message, /History has 1 non-local URL/);
        assert.ok(!err.message.includes("synthetic-secret"));
        assert.ok(!err.message.includes("private.example.invalid"));
        assert.ok(!err.message.includes(root));
        return true;
      },
    );

    const brokenDir = join(root, "broken");
    await mkdir(join(brokenDir, "Default"), { recursive: true });
    await writeFile(
      join(brokenDir, "Default", "Preferences"),
      '{"secret_token":"never-print-this"',
    );
    await writeFile(join(brokenDir, "Local State"), "{broken-state");
    await writeFile(join(brokenDir, "Default", "Bookmarks"), "[]");
    await writeFile(
      join(brokenDir, "Default", "History"),
      "not a sqlite database",
    );
    await assert.rejects(
      () => assertProfileSignedOut(brokenDir, { retryMs: 200 }),
      (err) => {
        assert.match(
          err.message,
          /Preferences could not be parsed \(SyntaxError\)/,
        );
        assert.match(
          err.message,
          /Local State could not be parsed \(SyntaxError\)/,
        );
        assert.match(
          err.message,
          /Bookmarks could not be parsed \(TypeError\)/,
        );
        assert.match(err.message, /History could not be read \(/);
        assert.ok(!err.message.includes("never-print-this"));
        assert.ok(!err.message.includes("broken-state"));
        assert.ok(!err.message.includes(root));
        return true;
      },
    );

    const lockedDir = join(root, "locked");
    await mkdir(join(lockedDir, "Default"), { recursive: true });
    const lockedPrefs = join(lockedDir, "Default", "Preferences");
    await writeFile(
      lockedPrefs,
      JSON.stringify({
        account_info: [{ email: "locked-secret@example.invalid" }],
      }),
    );
    const lockedHistory = join(lockedDir, "Default", "History");
    const lockedDb = new DatabaseSync(lockedHistory);
    lockedDb.exec(
      "CREATE TABLE urls (url TEXT); INSERT INTO urls VALUES ('https://locked.example.invalid/');",
    );
    lockedDb.close();

    const unlockPrefs = await holdExclusiveLock(lockedPrefs);
    const unlockHistory = await holdExclusiveLock(lockedHistory);
    try {
      await assert.rejects(
        () => assertProfileSignedOut(lockedDir),
        (err) => {
          assert.match(err.message, /Preferences could not be read \(/);
          assert.match(err.message, /History could not be read \(/);
          assert.ok(!err.message.includes("locked-secret"));
          assert.ok(!err.message.includes("locked.example.invalid"));
          assert.ok(!err.message.includes(root));
          return true;
        },
      );
    } finally {
      await unlockHistory();
      await unlockPrefs();
    }

    const transientUnlock = await holdExclusiveLock(lockedPrefs);
    setTimeout(() => void transientUnlock(), 250);
    await assert.rejects(
      () => assertProfileSignedOut(lockedDir),
      (err) => {
        assert.match(err.message, /account_info has 1/);
        assert.match(err.message, /History has 1 non-local URL/);
        return true;
      },
    );
  },
);
