import { useState } from "react";
import {
  FileCode2,
  Check,
  CheckCircle2,
  GitBranch,
  Play,
  Circle,
  MessageSquare,
  ShieldCheck,
} from "lucide-react";
import { request, type Note, type Task, type Review, native } from "./state";
import { listbox } from "./Overlay";

const runningSuites = new Map<string, string>();

/** Start with the suite that suits the changed files. */
const suiteFor = (patch: string) =>
  /^\+\+\+ .*\.py\s*$/m.test(patch)
    ? "python"
    : /^\+\+\+ .*\.(java|kts?|gradle|groovy)\s*$/m.test(patch)
      ? "gradle"
      : "npm";

export function ReviewView({
  stored,
  task,
  save,
  back,
  feedback,
  notify,
}: {
  stored: () => Promise<void>;
  task: Task;
  save: (r: Review) => void;
  back: () => void;
  feedback: (s: string) => void;
  notify: (s: Note) => void;
}) {
  const r = task.review!,
    [suite, setSuite] = useState(
      () => runningSuites.get(r.id) ?? suiteFor(r.patch),
    ),
    [confirm, setConfirm] = useState(""),
    [submitting, setSubmitting] = useState(false),
    testing = runningSuites.has(r.id),
    busy = submitting || testing,
    [line, setLine] = useState(""),
    [note, setNote] = useState("");
  const rows = r.patch.split("\n"),
    files: { name: string; rows: { row: number; text: string }[] }[] = [];
  rows.forEach((text, i) => {
    if (text.startsWith("diff --git"))
      files.push({ name: text.split(" b/").pop()!, rows: [] });
    else files.at(-1)?.rows.push({ row: i + 1, text });
  });
  let idx = 0,
    entry = 0;
  async function operation() {
    if (confirm === "test") runningSuites.set(r.id, suite);
    setSubmitting(true);
    try {
      await stored();
      const { warning, ...data } = await request(confirm, {
        task: task.id,
        thread: task.thread,
        confirmed: confirm,
        review: r.id,
        suite,
      });
      save(data);
      notify(
        warning
          ? Error(warning)
          : data.branch
            ? "Created " + data.branch
            : data.check,
      );
    } catch (e) {
      if (confirm === "test")
        save({
          ...r,
          tested: false,
          approved: false,
          log: undefined,
          check: "Test failed or interrupted",
        });
      notify(e as Error);
    } finally {
      if (confirm === "test") runningSuites.delete(r.id);
      setSubmitting(false);
      setConfirm("");
    }
  }
  return (
    <div className="review split">
      <div className="scroll pane">
        <button className="link" onClick={back}>
          Back to conversation
        </button>
        <h1>{task.title}</h1>
        <p className="muted">
          <GitBranch /> {r.base.slice(0, 9)} ·{" "}
          {rows.filter((x) => x.startsWith("+++ ")).length}{" "}
          {rows.filter((x) => x.startsWith("+++ ")).length === 1
            ? "file"
            : "files"}{" "}
          &nbsp;{" "}
          <span className="mint">
            +
            {
              rows.filter((x) => x.startsWith("+") && !x.startsWith("+++"))
                .length
            }
          </span>{" "}
          &nbsp;{" "}
          <span className="red">
            −
            {
              rows.filter((x) => x.startsWith("-") && !x.startsWith("---"))
                .length
            }
          </span>
        </p>
        <div
          className="diff"
          {...listbox}
          aria-label="Changed lines. Choose one to comment on it."
        >
          {files.map(({ name, rows }) => (
            <div role="group" aria-label={name} key={name}>
              <div className="filename" role="presentation">
                <FileCode2 />
                {name}
              </div>
              {rows.map(({ row, text: x }) => {
                if (x.startsWith("@@"))
                  idx = Number(x.match(/\+(\d+)/)?.[1] || 1) - 1;
                if (/^(index |--- |\+\+\+ )/.test(x)) return null;
                const delta = x[0] === "+" ? "add" : x[0] === "-" ? "del" : "",
                  number = x.startsWith("@@")
                    ? ""
                    : x.startsWith("-")
                      ? "−"
                      : ++idx,
                  target = name + " · diff row " + row;
                return (
                  <button
                    key={row}
                    role="option"
                    aria-selected={line === target}
                    tabIndex={entry++ ? -1 : 0}
                    className={"diffrow " + delta}
                    onClick={() => setLine(target)}
                  >
                    <span>{number}</span>
                    <code>{x}</code>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <aside className="inspector scroll" aria-label="Review">
        <h2>Review</h2>
        <p>{task.brief}</p>
        <h3>Verification</h3>
        <p className="line">
          <CheckCircle2 className="mint" />
          Diff format checked
        </p>
        <p className="line">
          {r.tested && !testing ? (
            <CheckCircle2 className="mint" />
          ) : (
            <Circle className="amber" />
          )}
          {testing
            ? "Running tests…"
            : !r.tested && r.check === "Diff clean"
              ? "Tests pending"
              : r.check}
        </p>
        {r.log && !testing && (
          <details>
            <summary>Output</summary>
            <pre>{r.log}</pre>
          </details>
        )}
        {!r.branch && native && (
          <div className="line">
            <select
              aria-label="Test suite"
              disabled={busy}
              value={suite}
              onChange={(e) => setSuite(e.target.value)}
            >
              <option value="gradle">Gradle</option>
              <option value="python">Python unittest</option>
              <option value="npm">npm test</option>
            </select>
            <button
              disabled={busy}
              className="soft"
              onClick={() => setConfirm("test")}
            >
              <Play />
              Run tests
            </button>
          </div>
        )}
        {!native && (
          <p className="line">
            <Circle className="amber" />
            Manual check pending · preview
          </p>
        )}
        <h3>Feedback</h3>
        {line && (
          <button aria-label={"Remove " + line} onClick={() => setLine("")}>
            {line} ×
          </button>
        )}
        <textarea
          rows={4}
          aria-label="Feedback"
          placeholder="Select a line or leave general feedback…"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        {r.branch ? (
          <p className="mint">Local branch · {r.branch}</p>
        ) : (
          <>
            <button
              disabled={!note.trim() || busy}
              className="soft full"
              onClick={() => feedback([line, note].filter(Boolean).join("\n"))}
            >
              <MessageSquare />
              Request changes
            </button>
            {r.approved ? (
              <button
                className="primary full"
                disabled={busy || !native}
                onClick={() => setConfirm("apply")}
              >
                <GitBranch />
                Apply to new branch
              </button>
            ) : (
              <button
                className="primary full"
                disabled={!r.tested || busy || !native}
                onClick={() => save({ ...r, approved: true })}
              >
                <Check />
                {r.tested ? "Approve revision" : "Tests required"}
              </button>
            )}
          </>
        )}
        {testing && (
          <button
            autoFocus
            className="primary full"
            onClick={() => request("cancel").catch(notify)}
          >
            Stop
          </button>
        )}
        {confirm && !testing && (
          <div className="notice">
            <ShieldCheck />
            <p>
              {confirm === "test"
                ? "Run " +
                  suite +
                  " in the detached worktree? This executes project code with your Windows permissions. Only continue if you trust the project and this patch."
                : "Create a local commit on synapse/" +
                  r.id.slice(0, 12) +
                  "? Your current checkout stays unchanged. Nothing is pushed."}
            </p>
            <button
              className="soft"
              disabled={busy}
              onClick={() => setConfirm("")}
            >
              Cancel
            </button>{" "}
            <button className="primary" disabled={busy} onClick={operation}>
              {busy ? "Working…" : "Confirm"}
            </button>
          </div>
        )}
      </aside>
    </div>
  );
}
