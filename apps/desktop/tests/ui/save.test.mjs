import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { open } from "./harness.mjs";

async function start(t) {
  const saves = [],
    done = new Set();
  const app = await open(null, {
    signal: t.signal,
    onRequest(msg, bytes) {
      if (msg.op === "save") saves.push({ ...msg, bytes });
    },
    onEvent(e) {
      if (e.kind === "done") done.add(e.id);
    },
  });
  let db;
  t.after(async () => {
    try {
      db?.close();
    } finally {
      await app.close();
    }
  });
  async function saved(index) {
    for (let i = 0; i < 200; i++) {
      if (t.signal.aborted) assert.fail("Test aborted while waiting for save");
      if (done.has(saves[index]?.id)) return saves[index];
      await sleep(50);
    }
    assert.fail("Save did not finish");
  }
  const first = await saved(0);
  assert.equal(first.changed.threads.length, 1);
  assert.equal(first.changed.projects.length, 1);
  db = new DatabaseSync(join(app.data, "synapse.sqlite"));
  const [thread] = first.changed.threads;
  function seed(count, tasks = []) {
    const threads = [
      thread,
      ...Array.from({ length: count }, (_, i) => ({
        ...thread,
        id: "old" + i,
        title: "Older " + i,
      })),
    ];
    const workspace = { ...first.order, ...first.changed, threads, tasks };
    db.prepare("UPDATE workspace SET payload=?").run(JSON.stringify(workspace));
  }
  return { app, db, saves, saved, seed, thread };
}

test(
  "a restart leaves unchanged conversations on disk",
  { timeout: 120_000 },
  async (t) => {
    const { app, db, saves, saved, seed, thread } = await start(t);
    seed(5);
    await app.load();
    const legacy = await saved(1);
    assert.equal(legacy.changed.threads.length, 6);
    assert.equal(legacy.changed.projects.length, 1);
    const older = Array.from({ length: 5 }, (_, i) => "old" + i);
    const message = JSON.stringify({
      role: "user",
      content: "x".repeat(4000000),
    });
    const inserted = db
      .prepare(
        "INSERT INTO messages(thread,seq,payload) SELECT id,0,? FROM items WHERE kind='threads' AND id<>? RETURNING thread",
      )
      .all(message, thread.id);
    assert.deepEqual(inserted.map((row) => row.thread).sort(), older);
    function verifyOlder() {
      const rows = db
        .prepare(
          "SELECT thread FROM messages WHERE thread<>? AND seq=0 AND payload=? ORDER BY thread",
        )
        .all(thread.id, message);
      assert.deepEqual(
        rows.map((row) => row.thread),
        older,
      );
    }
    verifyOlder();
    saves.length = 0;
    await app.load();
    assert.equal(saves.length, 0);
    verifyOlder();
    await app.message("Saved after restart");
    const first = await saved(0);
    verifyOlder();
    t.diagnostic("First save in bytes including newline " + first.bytes);
    assert.ok(first.bytes < 16 * 1024 * 1024);
    assert.deepEqual(
      first.changed.threads.map((row) => row.id),
      [thread.id],
    );
    assert.deepEqual(first.changed.projects, []);
    assert.deepEqual(first.changed.tasks, []);
    assert.equal(
      db
        .prepare(
          "SELECT json_extract(payload,'$.title') AS title FROM items WHERE id=?",
        )
        .get(thread.id).title,
      "Saved after restart",
    );
  },
);

test(
  "opening repairs only interrupted work",
  { timeout: 120_000 },
  async (t) => {
    const { app, db, saved, seed, thread } = await start(t);
    seed(2, [{ id: "T1", thread: thread.id, title: "Work", status: "Queued" }]);
    await app.load();
    await saved(1);
    db.exec(`UPDATE items SET payload=json_set(payload,'$.status','Running') WHERE id='T1';
    INSERT INTO messages(thread,seq,payload) VALUES('old0',0,'{"role":"assistant","content":"Partial","status":"Running"}')`);
    function status() {
      return db
        .prepare(
          "SELECT json_extract(payload,'$.status') AS status FROM messages WHERE thread='old0' AND seq=0",
        )
        .get().status;
    }
    assert.equal(status(), "Running");
    await app.load();
    const { changed } = await saved(2);
    assert.deepEqual(changed.projects, []);
    assert.deepEqual(
      changed.tasks.map((t) => [t.id, t.status]),
      [["T1", "Interrupted"]],
    );
    assert.deepEqual(
      changed.threads.map((t) => t.id),
      ["old0"],
    );
    assert.match(changed.threads[0].messages[0].status, /^Interrupted/);
    assert.equal(status(), changed.threads[0].messages[0].status);
  },
);

test(
  "failed saves and deletes retry just the affected conversations",
  { timeout: 120_000 },
  async (t) => {
    const { app, db, saves, saved, seed } = await start(t);
    seed(2);
    await app.load();
    await saved(1);
    db.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT,'No space'); END",
    );
    await app.click("New chat");
    await app.until(() => document.body.innerText.includes("Save failed"));
    const missed = saves[2].order.current;
    db.exec("DROP TRIGGER fail");
    await app.click("New chat");
    const retry = await saved(3);
    assert.deepEqual(
      retry.changed.threads.map((t) => t.id),
      [retry.order.current, missed],
    );
    db.exec(
      "CREATE TRIGGER fail BEFORE DELETE ON items BEGIN SELECT RAISE(ABORT,'No space'); END",
    );
    await app.click("Export or delete conversation");
    await app.click("Delete conversation…");
    await app.click("Delete conversation");
    await app.until(() =>
      document
        .querySelector("dialog [role=alert]")
        ?.innerText.includes("No space"),
    );
    db.exec("DROP TRIGGER fail");
    await app.click("Cancel");
    await app.click("New chat");
    const next = await saved(4);
    assert.deepEqual(
      next.changed.threads.map((t) => t.id),
      [next.order.current, retry.order.current],
    );
    assert.deepEqual(next.changed.projects, []);
  },
);
