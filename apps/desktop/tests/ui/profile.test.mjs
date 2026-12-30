import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import {
  lstat,
  mkdir,
  mkdtemp,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  assertProfileSignedOut,
  createOwnedDirectory,
  removeTree,
} from "./harness.mjs";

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
    t.after(() => removeTree(root));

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
    const table = join(cleanDir, "Default", "Sync Data", "LevelDB/000005.ldb");
    await writeFile(table, "x".repeat(200));
    const cleanDb = new DatabaseSync(join(cleanDir, "Default", "History"));
    cleanDb.exec(
      "CREATE TABLE urls (url TEXT); INSERT INTO urls VALUES ('http://127.0.0.1:43210/'), ('http://tauri.localhost/'), ('about:blank');",
    );
    await assertProfileSignedOut(cleanDir);
    await writeFile(table, "x".repeat(201));
    cleanDb.exec(
      "INSERT INTO urls VALUES ('http://tauri.localhost.example.invalid/')",
    );
    cleanDb.close();
    await assert.rejects(
      () => assertProfileSignedOut(cleanDir),
      /Sync Data shows sync activity \(1 .*History has 1 non-local URL/,
    );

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

const stopped = { status: "fulfilled" };

async function disposalFixture(t, browserProfile = true) {
  const dir = await createOwnedDirectory("synapse-disposal-", {
    browserProfile,
  });
  t.after(() => removeTree(dir.path));
  return dir;
}

test("owned disposal requires a successful engine stop", async (t) => {
  const folder = await disposalFixture(t, false);
  const data = join(folder.path, "data");
  await writeFile(data, "synthetic");
  await folder.remove({ status: "rejected", reason: Error("stop failed") });
  await folder.remove(undefined);
  assert.ok((await lstat(data)).isFile());
  await folder.remove(stopped);
  await assert.rejects(lstat(folder.path), { code: "ENOENT" });
});

test("owned disposal requires both parsed files in the launched profile", async (t) => {
  const browser = await disposalFixture(t);
  const state = join(browser.path, "Local State");
  const prefs = join(browser.path, "Default", "Preferences");
  await assert.rejects(browser.inspect(true, false), /Missing Local State/);
  await mkdir(join(browser.path, "Default"));
  await mkdir(join(browser.path, "Other"));
  await writeFile(join(browser.path, "Other", "Preferences"), "{}");
  await writeFile(state, "{}");
  await assert.rejects(browser.inspect(true, false), /Default\/Preferences/);
  await writeFile(prefs, "{}");
  await writeFile(state, "broken");
  await assert.rejects(browser.inspect(true, false), /could not be parsed/);
  await writeFile(state, "{}");
  await assert.rejects(browser.inspect(false, false), /disabled/);
  await browser.remove(stopped);
  assert.ok((await lstat(state)).isFile());
  assert.equal(await browser.inspect(true, false), true);
  await browser.remove({ status: "rejected" });
  assert.ok((await lstat(prefs)).isFile());
  await browser.remove(stopped);
  await assert.rejects(lstat(browser.path), { code: "ENOENT" });
});

test("owned disposal distinguishes absent, unused and unverified profiles", async (t) => {
  const browser = await disposalFixture(t);
  await assert.rejects(browser.inspect(true, false), /Missing/);
  await browser.remove(stopped);
  assert.equal(await browser.inspect(true, true), true);
  const marker = join(browser.path, "First Run");
  await writeFile(marker, "unexpected");
  await assert.rejects(browser.inspect(true, true), /Unexpected data/);
  await writeFile(marker, "");
  assert.equal(await browser.inspect(true, true), true);
  await browser.remove(stopped);
  await assertProfileSignedOut(browser.path);
  assert.equal(await browser.inspect(true, false), false);
  await mkdir(browser.path);
  await browser.remove(stopped);
  assert.ok((await lstat(browser.path)).isDirectory());
});

test("owned disposal rejects replaced and redirected roots", async (t) => {
  const browser = await disposalFixture(t);
  const other = await disposalFixture(t, false);
  const original = join(other.path, "original");
  assert.equal(await browser.inspect(true, true), true);
  await rename(browser.path, original);
  await mkdir(browser.path);
  await assert.rejects(browser.remove(stopped), /identity changed/);
  await assert.rejects(browser.inspect(true, true), /identity changed/);
  await removeTree(browser.path);
  await symlink(original, browser.path, "junction");
  try {
    await assert.rejects(browser.inspect(true, true), /inaccessible/);
    assert.ok((await lstat(original)).isDirectory());
  } finally {
    await unlink(browser.path);
  }
});

test("owned disposal preserves a profile when lookup is denied", async (t) => {
  const browser = await disposalFixture(t);
  const lookup = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (path, ...args) => {
    if (path === browser.path)
      throw Object.assign(Error("private detail"), { code: "EACCES" });
    return lookup(path, ...args);
  });
  try {
    syncBuiltinESMExports();
    await assert.rejects(browser.inspect(true, true), {
      message: "Temporary directory inaccessible (EACCES)",
    });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await browser.remove(stopped);
  assert.ok((await lstat(browser.path)).isDirectory());
});
