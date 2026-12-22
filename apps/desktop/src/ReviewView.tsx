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
import { request, type Task, type Review, native } from "./state";

/** Start with the suite that suits the changed files. */
const suiteFor = (patch: string) =>
  /^\+\+\+ .*\.py\s*$/m.test(patch)
    ? "python"
    : /^\+\+\+ .*\.(java|kts?|gradle|groovy)\s*$/m.test(patch)
      ? "gradle"
      : "npm";

export function ReviewView({
  task,
  save,
  back,
  feedback,
  notify,
}: {
  task: Task;
  save: (r: Review) => void;
  back: () => void;
  feedback: (s: string) => void;
  notify: (s: string) => void;
}) {
  const r = task.review!,
    [suite, setSuite] = useState(() => suiteFor(r.patch)),
    [confirm, setConfirm] = useState(""),
    [busy, setBusy] = useState(false),
    [line, setLine] = useState(""),
    [note, setNote] = useState("");
  const rows = r.patch.split("\n");
  let idx = 0,
    file = "";
  async function operation() {
    setBusy(true);
    try {
      const data = await request(confirm, {
        confirmed: confirm,
        review: r.id,
        suite,
      });
      save(data);
      notify(data.branch ? "Created " + data.branch : data.check);
    } catch (e) {
      if (confirm === "test")
        save({
          ...r,
          tested: false,
          approved: false,
          check: "Test failed or interrupted",
        });
      notify((e as Error).message);
    } finally {
      setBusy(false);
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
        <div className="diff">
          {rows.map((x, i) => {
            if (x.startsWith("+++ ")) file = x.slice(4);
            if (x.startsWith("@@"))
              idx = Number(x.match(/\+(\d+)/)?.[1] || 1) - 1;
            const delta = x[0] === "+" ? "add" : x[0] === "-" ? "del" : "";
            if (x.startsWith("diff --git"))
              return (
                <div key={i} className="filename">
                  <FileCode2 />
                  {x.split(" b/").pop()}
                </div>
              );
            if (/^(index |--- |\+\+\+ )/.test(x)) return null;
            const number = x.startsWith("@@")
              ? ""
              : x.startsWith("-")
                ? "−"
                : ++idx;
            const target = file + " · diff row " + (i + 1);
            return (
              <button
                key={i}
                title="Comment on this line"
                className={
                  "diffrow " + delta + (line === target ? " active" : "")
                }
                onClick={() => setLine(target)}
              >
                <span>{number}</span>
                <code>{x}</code>
              </button>
            );
          })}
        </div>
      </div>
      <aside className="inspector scroll">
        <h2>Review</h2>
        <p>{task.brief}</p>
        <h3>Verification</h3>
        <p className="line">
          <CheckCircle2 className="mint" />
          Diff format checked
        </p>
        <p className="line">
          {r.tested ? (
            <CheckCircle2 className="mint" />
          ) : (
            <Circle className="amber" />
          )}
          {r.tested
            ? r.check
            : r.check === "Diff clean"
              ? "Tests pending"
              : r.check}
        </p>
        {r.log && (
          <details>
            <summary>Output</summary>
            <pre>{r.log}</pre>
          </details>
        )}
        {!r.branch && native && (
          <div className="line">
            <select
              aria-label="Test suite"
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
        {line && <button onClick={() => setLine("")}>{line} ×</button>}
        <textarea
          rows={4}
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
        {confirm && (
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
