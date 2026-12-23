import { useState } from "react";
import {
  ArrowUpRight,
  CheckCircle2,
  Circle,
  CircleDashed,
  CircleDot,
  Pause,
  Play,
  Plus,
  XCircle,
  GitPullRequest,
  Terminal,
  Monitor,
  MessageSquare,
} from "lucide-react";
import { statuses, nameOf, titleOf, type Task, type Settings } from "./state";
import { listbox } from "./Overlay";
/** `named` is for places that do not also show the status in words. */
export function Status({ s, named }: { s: string; named?: boolean }) {
  const Icon =
    s === "Queued"
      ? CircleDashed
      : s === "Running"
        ? CircleDot
        : s === "Done"
          ? CheckCircle2
          : s === "In review"
            ? Circle
            : s === "Interrupted"
              ? Pause
              : XCircle;
  return (
    <Icon
      className={"s-" + s.split(" ")[0]}
      {...(named && { role: "img", "aria-label": s })}
    />
  );
}
export function Tasks({
  list,
  task,
  cfg,
  paused,
  busy,
  choose,
  make,
  pause,
  origin,
  chat,
  review,
  run,
  edit,
  patch,
  stop,
}: {
  list: Task[];
  task?: Task;
  cfg: Settings;
  paused: boolean;
  busy: boolean;
  choose: (t: Task) => void;
  make: () => void;
  pause: () => void;
  /** Left out once the conversation it came from is deleted. */
  origin?: () => void;
  chat: () => void;
  review: () => void;
  run: () => void;
  edit: (data: Partial<Task>) => void;
  patch: () => void;
  stop: () => void;
}) {
  const [filter, set] = useState(false),
    shown = statuses.flatMap((s) =>
      list.filter(
        (t) => t.status === s && (!filter || t.status === "In review"),
      ),
    ),
    entry = task && shown.includes(task) ? task : shown[0];
  return (
    <div className="tasks page">
      <header className="between">
        <h1>Tasks</h1>
        <div className="line">
          <button className="soft" onClick={pause}>
            {paused ? <Play /> : <Pause />}
            {paused ? "Resume" : "Pause queue"}
          </button>
          <button className="primary" onClick={make}>
            <Plus />
            New task
          </button>
        </div>
      </header>
      <div className="split">
        <div className="scroll pane">
          <div className="tabs">
            <button aria-pressed={!filter} onClick={() => set(false)}>
              All tasks
            </button>
            <button
              aria-pressed={filter}
              onClick={() => {
                set(true);
                const t = list.find((t) => t.status === "In review");
                if (t) choose(t);
              }}
            >
              My reviews
            </button>
          </div>
          {!shown.length && (
            <p className="muted">
              {filter
                ? "Nothing waiting for review."
                : "No tasks yet. Create a task or turn a message into one."}
            </p>
          )}
          <div {...listbox} aria-label="Tasks">
            {statuses.map((status) => {
              const rows = shown.filter((t) => t.status === status);
              return rows.length ? (
                <div role="group" aria-label={status} key={status}>
                  <h3 role="presentation">
                    {status} <small>{rows.length}</small>
                  </h3>
                  {rows.map((t) => (
                    <button
                      key={t.id}
                      role="option"
                      aria-selected={task === t}
                      tabIndex={t === entry ? 0 : -1}
                      className="row"
                      onClick={() => choose(t)}
                      onFocus={() => choose(t)}
                    >
                      <Status s={status} />
                      <div>
                        <strong>{t.title}</strong>
                        <small>{t.id}</small>
                      </div>
                      <small>{nameOf(cfg, t.assignee)}</small>
                    </button>
                  ))}
                </div>
              ) : null;
            })}
          </div>
        </div>
        {task && shown.includes(task) && (
          <aside className="inspector scroll" aria-label="Selected task">
            <small>{task.id}</small>
            <h2>{task.title}</h2>
            <p className="line">
              <Status s={task.status} />
              {task.status}
            </p>
            <p className="brief">{task.brief}</p>
            <label>
              Assigned provider
              <select
                value={task.assignee}
                disabled={task.status === "Running"}
                onChange={(e) => edit({ assignee: e.target.value })}
              >
                {[...Object.keys(cfg.models), ...Object.keys(cfg.cli)].map(
                  (x) => (
                    <option
                      key={x}
                      value={x}
                      disabled={
                        !!cfg.cli[x] && (cfg.localOnly || !cfg.cli[x].enabled)
                      }
                    >
                      {titleOf(cfg, x)}
                    </option>
                  ),
                )}
              </select>
            </label>
            <h3>Run history</h3>
            <p className="line muted">
              {cfg.cli[task.assignee] ? <Terminal /> : <Monitor />}
              {nameOf(cfg, task.assignee)} · {task.status}
            </p>
            {task.review && (
              <p className="line">
                <GitPullRequest />
                {task.review.check}
              </p>
            )}
            <button className="soft full" onClick={chat}>
              <MessageSquare />
              Conversation
            </button>
            {origin && task.origin !== task.thread && (
              <button className="full" onClick={origin}>
                Original conversation
              </button>
            )}
            {task.status === "In review" && !task.review && (
              <button
                className="primary full"
                onClick={() => edit({ status: "Done" })}
              >
                Accept answer
              </button>
            )}
            {task.review && (
              <button className="primary full" onClick={review}>
                Review changes <ArrowUpRight />
              </button>
            )}
            {task.status === "Running" ? (
              <button disabled={!busy} className="soft full" onClick={stop}>
                Stop active run
              </button>
            ) : (
              task.status !== "Done" && (
                <>
                  <button className="soft full" disabled={busy} onClick={patch}>
                    Check a patch
                  </button>
                  <button
                    className="soft full"
                    onClick={run}
                    disabled={paused || busy || task.status === "Cancelled"}
                  >
                    <Play />
                    Run task
                  </button>
                  <button
                    className="full"
                    onClick={() =>
                      edit({
                        status:
                          task.status === "Cancelled" ? "Queued" : "Cancelled",
                      })
                    }
                  >
                    {task.status === "Cancelled" ? "Requeue" : "Cancel task"}
                  </button>
                </>
              )
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
