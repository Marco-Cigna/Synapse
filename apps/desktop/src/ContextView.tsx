import { useEffect, useState } from "react";
import { FoldVertical, RotateCcw } from "lucide-react";
import {
  nameOf,
  request,
  type Settings,
  type Summary,
  type Thread,
} from "./state";
import {
  full,
  history,
  money,
  percent,
  short,
  type Meter,
  type Totals,
} from "./tokens";
import { Dialog } from "./Overlay";

/** Warn before the window is full. Red means turns will be lost without notes. */
export const level = (m: Meter, auto: boolean) =>
  m.share < 0.8 ? "" : m.share < 1 || auto ? "amber" : "red";

export function Ring({ share }: { share: number }) {
  return (
    <svg className="ring" viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="7.5" />
      <circle
        cx="10"
        cy="10"
        r="7.5"
        pathLength={100}
        strokeDasharray={Math.min(100, share * 100) + " 100"}
      />
    </svg>
  );
}

export function Compacted({
  summary: s,
  open,
}: {
  summary: Summary;
  open: () => void;
}) {
  return (
    <div className="divider">
      <span>
        Earlier messages compacted · {short(s.before)} → {short(s.after)} tokens
      </span>
      <button onClick={open}>View notes</button>
    </div>
  );
}

/** Compaction always runs on this PC, including for a cloud conversation. */
export const compactor = (cfg: Settings, provider: string) =>
  [provider, cfg.default, ...Object.keys(cfg.models)].find(
    (id) => cfg.models[id]?.path,
  );

type Props = {
  thread: Thread;
  cfg: Settings;
  provider: string;
  meter?: Meter;
  busy: boolean;
  close: () => void;
  compact: (focus: string) => void;
  restore: () => void;
  settings: () => void;
};
export function ContextDialog(p: Props) {
  const { thread, cfg, provider, meter: m } = p,
    [sum, load] = useState<Totals>(),
    [focus, set] = useState("");
  const name = nameOf(cfg, provider),
    local = !!cfg.models[provider],
    writer = compactor(cfg, provider),
    s = thread.summary;
  useEffect(() => {
    request<Totals>("usage", { thread: thread.id })
      .then(load)
      .catch(() => {});
  }, [thread.id]);
  const parts = m &&
    local && [
      ...m.parts.filter((x) => x.tokens > 0),
      { name: "Free", tokens: Math.max(0, m.limit - m.used) },
      { name: "Held for the reply", tokens: m.window - m.limit },
    ];
  return (
    <Dialog title="Context" close={p.close}>
      {m ? (
        <>
          <p className="figure">
            <strong>{m.window ? percent(m.share) : short(m.used)}</strong>
            <span>
              {m.exact ? "" : "≈ "}
              {full(m.used)}
              {m.limit > 0 && " of " + full(m.limit)} tokens
              <small>
                {!local
                  ? "Last request to " + name
                  : m.exact
                    ? "Measured by " + name
                    : "Includes estimated text until the next reply"}
              </small>
            </span>
          </p>
          {parts && (
            <>
              <div className="bar" aria-hidden="true">
                {parts.map((x) => (
                  <i
                    key={x.name}
                    className={"c-" + x.name.split(" ")[0]}
                    style={{ flexGrow: x.tokens }}
                  />
                ))}
              </div>
              <table>
                <caption className="sr">
                  {full(m.window)} token window by use
                </caption>
                <tbody>
                  {parts.map((x) => (
                    <tr key={x.name}>
                      <th scope="row">
                        <i className={"swatch c-" + x.name.split(" ")[0]} />
                        {x.name}
                      </th>
                      <td>{full(x.tokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      ) : (
        <p>{name} has not reported its context in this conversation.</p>
      )}
      <p className="muted">
        {!local
          ? "Every CLI request starts a new session. Earlier turns are sent only when you include them."
          : cfg.autoCompact
            ? "At 100% the model turns older messages into notes and carries on. Nothing is deleted from this conversation."
            : "Automatic compaction is off. At 100% the oldest messages are left out of requests."}
        {m && m.trained > m.window && (
          <>
            {" "}
            {name} supports up to {full(m.trained)} tokens.{" "}
            <button className="link" onClick={p.settings}>
              Change the window
            </button>
          </>
        )}
      </p>
      {s && (
        <details>
          <summary>
            Notes in use · {full(s.before)} → {full(s.after)} tokens
          </summary>
          <pre>{s.text}</pre>
          <button className="soft" disabled={p.busy} onClick={p.restore}>
            <RotateCcw />
            Use the full history again
          </button>
        </details>
      )}
      <details>
        <summary>Compact with a focus</summary>
        <input
          aria-label="What to keep in detail"
          placeholder="What should the notes keep in detail?"
          maxLength={500}
          value={focus}
          onChange={(e) => set(e.target.value)}
        />
      </details>
      <div className="end">
        <small>
          {!!sum?.requests &&
            [
              full(sum.requests) +
                (sum.requests === 1 ? " request" : " requests"),
              sum.input != null && short(sum.input) + " in",
              sum.output != null && short(sum.output) + " out",
              sum.cost != null && "about " + money(sum.cost),
            ]
              .filter(Boolean)
              .join(" · ")}
        </small>
        <button
          className="primary"
          disabled={p.busy || !writer || !history(thread).messages.length}
          title={
            writer ? "Runs on " + nameOf(cfg, writer) : "Needs a local model"
          }
          onClick={() => p.compact(focus.trim())}
        >
          <FoldVertical />
          Compact now
        </button>
      </div>
    </Dialog>
  );
}
