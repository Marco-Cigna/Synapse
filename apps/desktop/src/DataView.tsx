import { useEffect, useRef, useState } from "react";
import { Download, Trash2 } from "lucide-react";
import { request } from "./state";
import { Dialog } from "./Overlay";

type Removal = {
  /** What the button and the question call it. */
  name: string;
  busy: boolean;
  close: () => void;
  erase: () => Promise<void>;
  children: React.ReactNode;
};
/** Asks once more before anything is deleted. Focus starts on Cancel. */
function Confirm({ name, busy, close, erase, children }: Removal) {
  const cancel = useRef<HTMLButtonElement>(null),
    [working, work] = useState(false),
    [error, fail] = useState("");
  useEffect(() => cancel.current?.focus(), []);
  return (
    <Dialog title={`Delete ${name}?`} close={() => !working && close()}>
      {children}
      {busy && <p className="amber">Finish or stop the active run first.</p>}
      {error && (
        <p role="alert" className="red">
          {error}
        </p>
      )}
      <div className="end">
        <button
          className="soft"
          ref={cancel}
          disabled={working}
          onClick={close}
        >
          Cancel
        </button>
        <button
          className="danger"
          disabled={working || busy}
          onClick={() => {
            work(true);
            erase().catch((e) => {
              fail(e.message);
              work(false);
            });
          }}
        >
          <Trash2 />
          {working ? "Deleting…" : `Delete ${name}`}
        </button>
      </div>
    </Dialog>
  );
}

type Props = {
  kind: "threads" | "projects";
  title: string;
  counts: {
    conversations: number;
    messages: number;
    tasks: number;
    /** Tasks made from this conversation that have one of their own. */
    copies: number;
  };
  busy: boolean;
  close: () => void;
  save: (format: "md" | "json") => Promise<void>;
  erase: () => Promise<void>;
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
export function DataDialog(p: Props) {
  const [asking, ask] = useState(false),
    [error, fail] = useState("");
  const project = p.kind === "projects",
    name = project ? "project" : "conversation",
    size = [
      project && plural(p.counts.conversations, "conversation"),
      plural(p.counts.messages, "message"),
      p.counts.tasks > 0 && plural(p.counts.tasks, "task"),
    ]
      .filter(Boolean)
      .join(" · ");
  if (asking)
    return (
      <Confirm {...p} name={name}>
        <p>
          <strong>{p.title}</strong>
          <br />
          {size}
        </p>
        <p>
          This cannot be undone. The text, notes, tasks and patch reviews are
          removed from this PC, also from the copy that Synapse keeps from
          before an update.
        </p>
        {p.counts.copies > 0 && (
          <p>
            {plural(p.counts.copies, "task")} made from this conversation will
            stay, with the text copied from it.
          </p>
        )}
        <p className="muted">
          Token totals stay in Usage. {project && "Your project folder and "}
          {project ? "branches" : "Branches"} created from a review are not
          touched. A CLI provider may keep its own copy of what you sent.
        </p>
      </Confirm>
    );
  const save = (format: "md" | "json") =>
    p.save(format).catch((e) => fail(e.message));
  return (
    <Dialog
      title={project ? "Export or delete project" : "Export or delete"}
      close={p.close}
    >
      <p>
        <strong>{p.title}</strong>
        <br />
        <small>{size}</small>
      </p>
      <div className="line">
        <button className="soft" onClick={() => save("md")}>
          <Download />
          Export Markdown
        </button>
        <button className="soft" onClick={() => save("json")}>
          <Download />
          Export JSON
        </button>
      </div>
      <p className="muted">
        Markdown is for reading. JSON has everything Synapse stores about the{" "}
        {name}, including folder paths.
      </p>
      {error && (
        <p role="alert" className="red">
          {error}
        </p>
      )}
      <div className="end">
        <button className="red" onClick={() => ask(true)}>
          <Trash2 />
          Delete {name}…
        </button>
      </div>
    </Dialog>
  );
}

const ages = {
  "Older than 30 days": 30,
  "Older than 90 days": 90,
  "Older than a year": 365,
  "All records": 0,
};
export function UsageDialog({
  busy,
  close,
  done,
}: {
  busy: boolean;
  close: () => void;
  done: (warning?: string) => void;
}) {
  const [days, choose] = useState(90);
  return (
    <Confirm
      name="usage records"
      busy={busy}
      close={close}
      erase={() =>
        request("forget", { days }).then((r) => done(r.warning || undefined))
      }
    >
      <label>
        Records
        <select value={days} onChange={(e) => choose(Number(e.target.value))}>
          {Object.entries(ages).map(([name, n]) => (
            <option key={n} value={n}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <p>
        This cannot be undone. Token counts, times and models are removed from
        Usage and its exports{!days && ", with the last known plan limits"}. The
        figures beside a reply stay until you delete its conversation.
      </p>
    </Confirm>
  );
}
