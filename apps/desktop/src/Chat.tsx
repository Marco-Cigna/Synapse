import { Fragment, useState, useEffect, useRef, memo } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  Paperclip,
  Square,
  Brain,
  Copy,
  RefreshCw,
  Pencil,
  ListPlus,
  GitPullRequest,
} from "lucide-react";
import {
  nameOf,
  providerKind,
  titleOf,
  type Init,
  type Message,
  type Thread,
  type Task,
  type Settings,
} from "./state";
import { Compacted, level, Ring } from "./ContextView";
import {
  cliTimings,
  full,
  money,
  percent,
  short,
  tally,
  type Meter,
} from "./tokens";
export function Mark() {
  return <img src="/mark.png" alt="" className="mark" />;
}
export const Rich = memo(function Rich({ text }: { text: string }) {
  return (
    <div className="rich">
      {text.split("```").map((x, i) =>
        i % 2 ? (
          <div className="codeblock" key={i}>
            <div className="between">
              <small>{x.split("\n")[0]}</small>
              <button
                title="Copy code"
                onClick={() =>
                  navigator.clipboard.writeText(x.slice(x.indexOf("\n") + 1))
                }
              >
                <Copy />
              </button>
            </div>
            <pre>{x.slice(x.indexOf("\n") + 1)}</pre>
          </div>
        ) : (
          <span key={i}>
            {x
              .split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
              .map((part, k) =>
                part.startsWith("**") ? (
                  <strong key={k}>{part.slice(2, -2)}</strong>
                ) : part.startsWith("`") ? (
                  <code key={k}>{part.slice(1, -1)}</code>
                ) : (
                  part
                ),
              )}
          </span>
        ),
      )}
    </div>
  );
});
type Drawn = { current: number };
/** The reply while it is written. Notes the time once its first text has been drawn. */
function Live({ text, drawn }: { text: string; drawn: Drawn }) {
  const begun = !!text.trim();
  useEffect(() => {
    if (begun) setTimeout(() => (drawn.current ||= performance.now()));
  }, [begun]);
  return <div className="rich">{text}</div>;
}
type ChatProps = {
  thread: Thread;
  cfg: Settings;
  task?: Task;
  provider: string;
  change: (s: string) => void;
  draft: string;
  edit: (s: string) => void;
  send: (s: string, share?: boolean) => void;
  /** Repeats a request with the provider that answered it, whichever is selected now. */
  again: (s: string, provider: string) => void;
  prepare: (share: boolean) => void;
  loading: boolean;
  drawn: Drawn;
  compacting: boolean;
  phase: string;
  busy: boolean;
  stop: () => void;
  review: () => void;
  make: (s: string) => void;
  attach: () => void;
  patch: (s: string) => void;
  think: boolean;
  setThink: (v: boolean) => void;
  meter?: Meter;
  context: () => void;
  runtimes: Init["runtimes"];
  settings: () => void;
};
function details(m: Message) {
  const u = m.usage;
  return [
    m.first != null && "First token after " + m.first + " s",
    u?.model && "Model " + u.model,
    u?.input != null && full(u.input) + " tokens in",
    u?.cached != null && full(u.cached) + " of them from cache",
    u?.output != null && full(u.output) + " tokens out",
    u?.reasoning ? full(u.reasoning) + " of them reasoning" : "",
    u?.cost != null && "About " + money(u.cost) + ", estimated by the CLI",
    m.rev && "Profile revision " + m.rev,
  ]
    .filter(Boolean)
    .join("\n");
}
function ReplyStats({ message: m }: { message: Message }) {
  const label = [m.seconds + "s", m.usage && tally(m.usage)]
      .filter(Boolean)
      .join(" · "),
    more = details(m);
  if (!m.cliTiming && !more) return <small>{label}</small>;
  return (
    <details className="replyStats">
      <summary>{label}</summary>
      {m.cliTiming && (
        <dl>
          {cliTimings(m.cliTiming).map(({ name, elapsed }) => (
            <Fragment key={name}>
              <dt>{name}</dt>
              <dd>{elapsed}</dd>
            </Fragment>
          ))}
        </dl>
      )}
      <div>{more}</div>
    </details>
  );
}
export function Chat(p: ChatProps) {
  const { thread, cfg, task } = p,
    model = cfg.models[p.provider],
    viaCli = !!cfg.cli[p.provider];
  const [includeHistory, setIncludeHistory] = useState(false);
  const canInclude =
    viaCli &&
    (!!thread.summary ||
      thread.messages.some((m) => m.role === "assistant" && m.content));
  const share = canInclude && includeHistory,
    typing = viaCli && /^\s*[^\s/]/.test(p.draft);
  useEffect(() => {
    if (typing && !p.busy) p.prepare(share);
  }, [typing, p.busy, p.provider, share]);
  function sendDraft() {
    sticky.current = true;
    p.send(p.draft, share);
    setIncludeHistory(false);
  }
  const [count, more] = useState(50),
    bottom = useRef<HTMLDivElement>(null),
    sticky = useRef(true),
    input = useRef<HTMLTextAreaElement>(null);
  const msgs = thread.messages;
  useEffect(() => {
    if (sticky.current) bottom.current?.scrollIntoView({ block: "end" });
  }, [msgs, p.phase, p.compacting]);
  useEffect(() => {
    input.current?.focus();
  }, [thread.id]);
  useEffect(() => {
    if (input.current) {
      input.current.style.height = "auto";
      input.current.style.height =
        Math.min(160, input.current.scrollHeight) + "px";
    }
  }, [p.draft]);
  const tone = p.meter && level(p.meter, cfg.autoCompact || viaCli),
    runtime = model && p.runtimes[model.runtime],
    unready = model && (!model.path || !runtime?.ready);
  return (
    <div className="chat">
      <div
        className="scroll feed"
        onScroll={(e) => {
          const el = e.currentTarget;
          sticky.current =
            el.scrollHeight - el.clientHeight - el.scrollTop < 90;
        }}
      >
        <div className={"column " + (!msgs.length ? "empty" : "")}>
          {!msgs.length && unready ? (
            <>
              <Mark />
              <h1>Set up a local model</h1>
              <p className="muted">
                {!runtime?.ready
                  ? "Synapse runs models with llama.cpp, which is missing. Unpack a build into this folder and restart Synapse."
                  : "Choose a GGUF model file. Local messages stay on this PC."}
              </p>
              {!runtime?.ready && (
                <code className="folder">{runtime?.folder}</code>
              )}
              <div className="suggestions">
                <button className="primary" onClick={p.settings}>
                  {model.path ? "Open Settings" : "Choose a model file"}
                </button>
              </div>
            </>
          ) : !msgs.length ? (
            <>
              <Mark />
              <h1>What are we working on?</h1>
              <p className="muted">
                {viaCli
                  ? "The next message goes to " + nameOf(cfg, p.provider) + "."
                  : "Local messages stay on this PC. The model loads on first send."}
              </p>
              <div className="suggestions">
                {["Plan a change", "Review code", "Explain an error"].map(
                  (x, i) => (
                    <button
                      key={x}
                      onClick={() => {
                        p.edit(
                          [
                            "Help me plan this change:\n",
                            "Review this code for bugs and edge cases:\n",
                            "Explain this error and suggest a fix:\n",
                          ][i],
                        );
                        input.current?.focus();
                      }}
                    >
                      {x}
                    </button>
                  ),
                )}
              </div>
            </>
          ) : (
            <>
              {task && (
                <small className="eyebrow">
                  {task.id} · {task.status}
                </small>
              )}
              <h1>{thread.title}</h1>
              {msgs.length > count && (
                <button onClick={() => more(count + 50)}>
                  Load older messages
                </button>
              )}
              {msgs.slice(-count).map((m, i, array) => {
                const user = m.role === "user",
                  last = i === array.length - 1,
                  active = p.loading && last && !user;
                const diff = m.content.match(
                  /```(?:diff|patch)\s*\n([\s\S]+?)```/i,
                )?.[1];
                const place = msgs.length - array.length + i;
                const from = m.provider || "",
                  known = !!(cfg.models[from] || cfg.cli[from]);
                return (
                  <Fragment key={place}>
                    {thread.summary?.upto === place && (
                      <Compacted summary={thread.summary} open={p.context} />
                    )}
                    <div className={user ? "turn mine" : "turn answer"}>
                      {!user && <Mark />}
                      <div className="body">
                        {user ? (
                          <h2 className="sr">You</h2>
                        ) : (
                          <div className="author">
                            <h2>{m.by}</h2>
                            <small>{providerKind(!!m.cloud)}</small>
                            <small>
                              {m.time
                                ? new Date(m.time).toLocaleTimeString([], {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  })
                                : ""}
                            </small>
                            {m.seconds != null && <ReplyStats message={m} />}
                          </div>
                        )}
                        {m.content &&
                          (active ? (
                            <Live text={m.content} drawn={p.drawn} />
                          ) : (
                            <Rich text={m.content} />
                          ))}
                        {active && (
                          <p className="muted progress" role="status">
                            {p.phase}
                          </p>
                        )}
                        {m.status && (
                          <p role="status" className="amber">
                            {m.status}
                          </p>
                        )}
                        {!!m.dropped && (
                          <small>
                            {m.dropped} older messages did not fit and were left
                            out of this request.
                          </small>
                        )}
                        {m.truncated && (
                          <p className="line amber">
                            Reply reached the output limit.
                            {last && cfg.models[from] && (
                              <button
                                className="soft"
                                disabled={p.busy}
                                onClick={() =>
                                  p.again(
                                    "Continue exactly where you stopped.",
                                    from,
                                  )
                                }
                              >
                                Continue
                              </button>
                            )}
                          </p>
                        )}
                        {m.shared && <small>Sent with earlier turns</small>}
                        {last && !active && !user && task?.review && (
                          <>
                            <button className="result" onClick={p.review}>
                              <span>
                                <FileCode2 />
                                {m.file || "Review patch"}
                                <b className="mint">
                                  +
                                  {
                                    task.review.patch
                                      .split("\n")
                                      .filter(
                                        (x) =>
                                          x.startsWith("+") &&
                                          !x.startsWith("+++"),
                                      ).length
                                  }
                                </b>
                                <b className="red">
                                  −
                                  {
                                    task.review.patch
                                      .split("\n")
                                      .filter(
                                        (x) =>
                                          x.startsWith("-") &&
                                          !x.startsWith("---"),
                                      ).length
                                  }
                                </b>
                                <ChevronRight />
                              </span>
                              <span>
                                {task.review.tested ? (
                                  <CheckCircle2 className="mint" />
                                ) : (
                                  <GitPullRequest />
                                )}
                                {task.review.check}
                              </span>
                            </button>
                            <button className="primary" onClick={p.review}>
                              Review changes <ArrowUpRight />
                            </button>
                          </>
                        )}
                        {!active && (
                          <div className="tools">
                            {m.content && (
                              <button
                                title="Copy message"
                                onClick={() =>
                                  navigator.clipboard.writeText(m.content)
                                }
                              >
                                <Copy />
                              </button>
                            )}
                            {user ? (
                              <button
                                title="Edit and resend"
                                onClick={() => {
                                  p.edit(m.content);
                                  input.current?.focus();
                                }}
                              >
                                <Pencil />
                              </button>
                            ) : (
                              <button
                                title={
                                  known
                                    ? "Retry with " + titleOf(cfg, from)
                                    : "Retry is not possible. This model was removed."
                                }
                                disabled={p.busy || !known}
                                onClick={() => {
                                  const prev = array[i - 1];
                                  if (prev?.role === "user")
                                    p.again(prev.content, from);
                                }}
                              >
                                <RefreshCw />
                              </button>
                            )}
                            {m.content && (
                              <button
                                title="Make task"
                                onClick={() => p.make(m.content)}
                              >
                                <ListPlus />
                                Make task
                              </button>
                            )}
                            {diff && (
                              <button onClick={() => p.patch(diff)}>
                                Check patch
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </Fragment>
                );
              })}
              {thread.summary && thread.summary.upto >= msgs.length && (
                <Compacted summary={thread.summary} open={p.context} />
              )}
              {p.compacting && (
                <p className="muted progress" role="status">
                  {p.phase}
                </p>
              )}
            </>
          )}
          <span role="status" className="sr">
            {!p.loading && msgs.length
              ? msgs.at(-1)?.status || "Reply complete"
              : ""}
          </span>
          <div ref={bottom} />
        </div>
      </div>
      <div className="composerwrap">
        <div className="column">
          <div className="composer">
            <textarea
              ref={input}
              rows={2}
              placeholder="Message the team…"
              aria-label="Message the team"
              value={p.draft}
              onChange={(e) => p.edit(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  if (!p.busy && p.draft.trim()) sendDraft();
                }
                if (e.key === "ArrowUp" && !p.draft) {
                  e.preventDefault();
                  p.edit(
                    [...msgs].reverse().find((m) => m.role === "user")
                      ?.content || "",
                  );
                }
              }}
            />
            {canInclude && (
              <label className="line include-history">
                <input
                  type="checkbox"
                  checked={includeHistory}
                  disabled={p.busy}
                  onChange={(e) => setIncludeHistory(e.target.checked)}
                />
                Include earlier turns{thread.summary ? " and notes" : ""} with
                this message
              </label>
            )}
            <div className="between">
              <div className="line">
                <button
                  className="soft icon"
                  title="Attach project source as text"
                  onClick={p.attach}
                >
                  <Paperclip />
                </button>
                <select
                  aria-label="Model for next message"
                  id="picker"
                  value={p.provider}
                  onChange={(e) => {
                    setIncludeHistory(false);
                    p.change(e.target.value);
                  }}
                >
                  {[...Object.keys(cfg.models), ...Object.keys(cfg.cli)].map(
                    (k) => (
                      <option
                        key={k}
                        value={k}
                        disabled={
                          !!cfg.cli[k] && (cfg.localOnly || !cfg.cli[k].enabled)
                        }
                      >
                        {titleOf(cfg, k)}
                      </option>
                    ),
                  )}
                </select>
                {model && (
                  <button
                    className="icon"
                    aria-pressed={p.think}
                    title="Reasoning for this message"
                    onClick={() => p.setThink(!p.think)}
                  >
                    <Brain />
                  </button>
                )}
              </div>
              <div className="line">
                {(p.meter || viaCli) && (
                  <button
                    className={"counter " + tone}
                    title={
                      p.meter
                        ? "Context: " +
                          (p.meter.exact ? "" : "about ") +
                          full(p.meter.used) +
                          (p.meter.limit ? " of " + full(p.meter.limit) : "") +
                          " tokens"
                        : "Context"
                    }
                    onClick={p.context}
                  >
                    <Ring share={p.meter?.share || 0} />
                    <span>
                      {!p.meter
                        ? "—"
                        : p.meter.window
                          ? percent(p.meter.share)
                          : short(p.meter.used)}
                    </span>
                  </button>
                )}
                {p.busy ? (
                  <button
                    title="Stop generation"
                    className="primary icon"
                    onClick={p.stop}
                  >
                    <Square />
                  </button>
                ) : (
                  <button
                    title="Send message"
                    className="primary icon"
                    disabled={!p.draft.trim()}
                    onClick={sendDraft}
                  >
                    <ArrowUp />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
