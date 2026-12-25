import { useEffect, useState } from "react";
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
import {
  request,
  type Interruption,
  type Note,
  type Task,
  type Review,
  native,
} from "./state";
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
  retry,
  endRetry,
  stored,
  task,
  save,
  back,
  feedback,
  notify,
}: {
  retry?: Interruption;
  endRetry: (started: boolean) => void;
  stored: () => Promise<void>;
  task: Task;
  save: (r: Review) => void;
  back: () => void;
  feedback: (s: string) => void;
  notify: (s: Note) => void;
}) {
  const saved = task.review!,
    [current, setCurrent] = useState<Review>(),
    r = current ?? saved,
    [suite, setSuite] = useState(
      () => retry?.suite ?? runningSuites.get(r.id) ?? suiteFor(r.patch),
    ),
    [confirm, setConfirm] = useState<string>(
      retry?.kind === "check"
        ? "test"
        : retry?.kind === "apply"
          ? "apply"
          : retry?.kind === "approve"
            ? "approve"
            : "",
    ),
    [submitting, setSubmitting] = useState(false),
    testing = runningSuites.has(r.id),
    loading = native && !current && !testing,
    busy = submitting || testing || loading,
    [line, setLine] = useState(""),
    [note, setNote] = useState("");
  useEffect(() => {
    if (!native || testing || current) return;
    let live = true,
      timer: number | undefined;
    function update(data: Review) {
      if (!live) return;
      setCurrent(data);
      if (
        data.check !== saved.check ||
        data.tested !== saved.tested ||
        !!data.approved !== !!saved.approved ||
        data.branch !== saved.branch
      )
        save({ ...data, feedback: saved.feedback });
    }
    function refresh() {
      request<Review>("review", { review: saved.id }).then(
        update,
        (e: Error) => {
          if (!live) return;
          if (e.message === "Finish the active run first.") {
            timer = window.setTimeout(refresh, 500);
            return;
          }
          update({
            ...saved,
            log: undefined,
            tested: false,
            approved: false,
            check: e.message,
          });
        },
      );
    }
    refresh();
    return () => {
      window.clearTimeout(timer);
      live = false;
    };
  }, [saved.id, testing, current]);
  const rows = r.patch.split("\n"),
    files: { name: string; rows: { row: number; text: string }[] }[] = [];
  let hunk = false,
    added = 0,
    removed = 0;
  rows.forEach((text, i) => {
    if (text.startsWith("diff --git")) {
      hunk = false;
      files.push({ name: text.split(" b/").pop()!, rows: [] });
    } else {
      if (text.startsWith("@@")) hunk = true;
      if (!hunk && /^(index |--- |\+\+\+ )/.test(text)) return;
      if (text.startsWith("+")) added++;
      if (text.startsWith("-")) removed++;
      files.at(-1)?.rows.push({ row: i + 1, text });
    }
  });
  let idx = 0,
    entry = 0;
  async function operation(action: string) {
    if (action === "test") runningSuites.set(r.id, suite);
    setSubmitting(true);
    try {
      await stored();
      const { warning, ...data } = await request(action, {
        task: task.id,
        thread: task.thread,
        confirmed: action,
        retryStep: retry?.step,
        tree: r.tree,
        review: r.id,
        suite,
      });
      setCurrent(data);
      if (action === "withdraw") {
        feedback([line, note].filter(Boolean).join("\n"));
        return;
      }
      save(data);
      notify(
        warning
          ? Error(warning)
          : data.branch
            ? "Created " + data.branch
            : data.approved
              ? "Revision approved"
              : data.check,
      );
    } catch (e) {
      if (action === "test")
        save({
          ...r,
          approved: false,
          tested: false,
          log: undefined,
          check: suite + " test failed or interrupted",
        });
      setCurrent(undefined);
      notify(e as Error);
    } finally {
      if (action === "test") runningSuites.delete(r.id);
      setSubmitting(false);
      setConfirm("");
      if (retry) endRetry(true);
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
          <GitBranch /> {r.base.slice(0, 9)} · {files.length}{" "}
          {files.length === 1 ? "file" : "files"} &nbsp;{" "}
          <span className="mint">+{added}</span> &nbsp;{" "}
          <span className="red">
            {"\u2212"}
            {removed}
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
        {native && !r.branch && (
          <p role="status">
            {loading
              ? "Checking revision…"
              : testing
                ? "Approval pending"
                : r.approved
                  ? "Revision approved"
                  : saved.approved
                    ? "Saved approval is no longer valid. Approve this revision again."
                    : "Approval required"}
          </p>
        )}
        {native && (
          <p>
            Revision <code>{r.tree?.slice(0, 12) || "unavailable"}</code>
          </p>
        )}
        <p className="line">
          <CheckCircle2 className="mint" />
          Diff format checked
        </p>
        <p className="line">
          {r.tested && !busy ? (
            <CheckCircle2 className="mint" />
          ) : (
            <Circle className="amber" />
          )}
          {testing
            ? "Running tests…"
            : loading
              ? "Checking tests…"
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
              onClick={() =>
                native
                  ? operation("withdraw")
                  : feedback([line, note].filter(Boolean).join("\n"))
              }
            >
              <MessageSquare />
              Request changes
            </button>
            {r.approved && !loading ? (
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
                onClick={() => operation("approve")}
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
                : confirm === "approve"
                  ? "Approve this tested revision?"
                  : "Create a local commit on synapse/" +
                    r.id.slice(0, 12) +
                    "? Your current checkout stays unchanged. Nothing is pushed."}
            </p>
            <button
              className="soft"
              disabled={busy}
              onClick={() => {
                setConfirm("");
                if (retry) endRetry(false);
              }}
            >
              Cancel
            </button>{" "}
            <button
              className="primary"
              disabled={busy}
              onClick={() => operation(confirm)}
            >
              {busy ? "Working…" : "Confirm"}
            </button>
          </div>
        )}
      </aside>
    </div>
  );
}
