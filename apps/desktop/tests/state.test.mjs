import assert from "node:assert/strict";
import test from "node:test";
import { fileName, without } from "../src/state.ts";

const thread = (id, project) => ({ id, project, title: id, messages: [] });
const task = (id, thread, origin) => ({ id, thread, origin });
const workspace = () => ({
  projects: [{ id: "p1" }, { id: "p2" }],
  threads: [thread("a", "p1"), thread("b", "p1"), thread("c", "p2")],
  tasks: [task("T1", "a", "a"), task("T2", "b", "a"), task("T3", "c", "c")],
  current: "a",
  paused: true,
});
const ids = (rows) => rows.map((x) => x.id);

test("deleting a conversation takes its tasks and opens the next one in the project", () => {
  const before = workspace(),
    { gone, workspace: after } = without(before, "threads", "a");
  assert.deepEqual(gone, { projects: [], threads: ["a"], tasks: ["T1"] });
  assert.deepEqual(ids(after.threads), ["b", "c"]);
  assert.equal(after.current, "b");
  // A task made from it has a conversation of its own, but no way back any more.
  assert.deepEqual(after.tasks, [
    task("T2", "b", undefined),
    task("T3", "c", "c"),
  ]);
  assert.deepEqual(before, workspace());
});

test("another conversation can be deleted without leaving the current one", () => {
  const { workspace: after } = without(workspace(), "threads", "b");
  assert.equal(after.current, "a");
  assert.deepEqual(ids(after.tasks), ["T1", "T3"]);
});

test("a project keeps an empty conversation when its last one is deleted", () => {
  const { gone, workspace: after } = without(
    { ...workspace(), current: "c" },
    "threads",
    "c",
  );
  assert.deepEqual(gone.threads, ["c"]);
  const fresh = after.threads.find((t) => t.project === "p2");
  assert.equal(after.current, fresh.id);
  assert.deepEqual([fresh.title, fresh.messages], ["New conversation", []]);
  assert.deepEqual(ids(after.projects), ["p1", "p2"]);
});

test("deleting a project takes everything in it, and the last one is replaced", () => {
  const first = without(workspace(), "projects", "p1");
  assert.deepEqual(first.gone, {
    projects: ["p1"],
    threads: ["a", "b"],
    tasks: ["T1", "T2"],
  });
  assert.equal(first.workspace.current, "c");
  const last = without(first.workspace, "projects", "p2").workspace;
  assert.equal(last.projects.length, 1);
  assert.equal(last.threads[0].id, last.current);
  assert.equal(last.threads[0].project, last.projects[0].id);
  assert.deepEqual([last.tasks, last.paused], [[], true]);
});

test("a title becomes a file name that Windows accepts", () => {
  assert.equal(fileName('Fix: "a/b"?\n<now> '), "Fix a b now");
  assert.equal(fileName("..."), "Synapse");
  assert.equal(fileName("Grüße ❤."), "Grüße ❤");
  assert.equal(fileName("x".repeat(80)).length, 60);
});
