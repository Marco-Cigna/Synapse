import { useEffect, useState, type ReactNode } from "react";
import { Check, RotateCcw, FolderOpen, Plus, Shield } from "lucide-react";
import {
  pick,
  call,
  type ModelFit,
  request,
  uid,
  nameOf,
  native,
  providerNames,
  providerKind,
  type Init,
  type Note,
  type Profile,
  type Settings,
} from "./state";

export function ModelGuide({ runtime }: { runtime: Profile["runtime"] }) {
  const [fit, setFit] = useState<ModelFit>();
  const [error, setError] = useState("");
  const [attempt, refresh] = useState(0);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError("");
    request<ModelFit>("fit", { runtime })
      .then((result) => {
        if (active) setFit(result);
      })
      .catch((e) => {
        if (active) {
          setFit(undefined);
          setError(String(e));
        }
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [runtime, attempt]);
  const memory = (mib: number) => (mib / 1024).toFixed(1) + " GiB";
  return (
    <div className="model-guide">
      <div className="between">
        <h2>First model</h2>
        <button disabled={busy} onClick={() => refresh((n) => n + 1)}>
          Check again
        </button>
      </div>
      <div role="status">
        {busy
          ? "Checking this PC…"
          : fit && (
              <>
                <div>
                  Memory · {memory(fit.free)} free of {memory(fit.total)}
                </div>
                {fit.cards?.length ? (
                  fit.cards.map((card, i) => (
                    <div key={i}>
                      Graphics · {card.name} · {memory(card.free)} free of{" "}
                      {memory(card.total)}
                    </div>
                  ))
                ) : (
                  <div>
                    {fit.cards
                      ? "No graphics device reported"
                      : "Graphics information unavailable"}
                  </div>
                )}
                <div className="muted">
                  {fit.models.length
                    ? "These files fit the current memory check. Open a publisher page to download one, then choose the file in Settings."
                    : "No suggestion fits. Close other programs to free at least " +
                      fit.minimum +
                      " MiB in total, then check again."}
                </div>
              </>
            )}
        {error && <span className="amber">{error}</span>}
      </div>
      {!busy &&
        fit?.models.map((m) => (
          <div className="model-option" key={m.file}>
            <div>
              <strong>{m.file}</strong>
              <div className="muted">
                {m.use} · {(m.size / 1e9).toFixed(2)} GB · {m.licence}
              </div>
            </div>
            <button
              aria-label={"Get this model · " + m.file}
              onClick={() =>
                call("open_link", { url: m.url }).catch((e) =>
                  setError(String(e)),
                )
              }
            >
              Get this model
            </button>
          </div>
        ))}
    </div>
  );
}

type Props = {
  cfg: Settings;
  rev: number;
  runtimes: Init["runtimes"];
  loaded: string;
  initial: string;
  save: (d: Settings) => Promise<void>;
  busy: boolean;
  unload: () => void;
  notify: (s: Note) => void;
  children: ReactNode;
};
export function SettingsView({
  cfg,
  rev,
  runtimes,
  initial,
  loaded,
  save,
  busy,
  unload,
  notify,
  children,
}: Props) {
  const [draft, set] = useState(() => structuredClone(cfg)),
    [id, select] = useState(initial),
    [info, report] = useState(""),
    [testing, test] = useState(false);
  const m = draft.models[id],
    cli = draft.cli[id];
  function edit(key: keyof Profile, value: any) {
    set({
      ...draft,
      models: { ...draft.models, [id]: { ...m, [key]: value } },
    });
  }
  function cliEdit(x: object) {
    set({ ...draft, cli: { ...draft.cli, [id]: { ...cli, ...x } } });
  }
  const field = (key: keyof Profile, label: string, unit = "", step = 1) => (
    <label>
      {label}
      <span className="field">
        <input
          type="number"
          step={step}
          value={m[key]}
          onChange={(e) => edit(key, Number(e.target.value))}
        />
        {unit}
      </span>
    </label>
  );
  const choice = (key: keyof Profile, label: string, items: string[]) => (
    <label>
      {label}
      <select value={m[key]} onChange={(e) => edit(key, e.target.value)}>
        {items.map((x) => (
          <option key={x}>{x}</option>
        ))}
      </select>
    </label>
  );
  const setId = (k: string) => {
    select(k);
    report("");
  };
  const change = JSON.stringify(draft) !== JSON.stringify(cfg);
  async function check() {
    test(true);
    report("Checking…");
    try {
      if (cli) {
        const result = await request("probe", { provider: id });
        report([result.status, result.version].filter(Boolean).join(" · "));
      } else {
        let text = "";
        const result = await request(
          "generate",
          {
            draft,
            provider: id,
            rev,
            messages: [
              {
                role: "user",
                content: "What is 17 plus 25? Reply with the number alone.",
              },
            ],
          },
          (e) => {
            if (e.kind === "phase") report(e.data.label);
            if (e.kind === "text") text += e.data.text;
          },
        );
        report(
          result.stopped
            ? "Stopped"
            : native
              ? "Test reply · " +
                text.slice(0, 100) +
                " in " +
                result.seconds +
                "s"
              : text,
        );
      }
    } catch (e) {
      report((e as Error).message);
    } finally {
      test(false);
    }
  }
  return (
    <div className="scroll">
      <div className="page settings">
        <div className="between">
          <h1>Model profiles</h1>
          <button
            className="soft"
            onClick={() => {
              const key = uid();
              set({
                ...draft,
                models: {
                  ...draft.models,
                  [key]: {
                    ...Object.values(draft.models)[0],
                    path: "",
                    label: "New GGUF",
                  },
                },
              });
              setId(key);
            }}
          >
            <Plus />
            Add model
          </button>
        </div>
        <div className="tabs">
          {[...Object.keys(draft.models), ...Object.keys(draft.cli)].map(
            (k) => (
              <button key={k} aria-pressed={id === k} onClick={() => setId(k)}>
                {nameOf(draft, k)}
                <small>{providerKind(!!draft.cli[k])}</small>
              </button>
            ),
          )}
        </div>
        {m ? (
          <>
            <h2>Local inference</h2>
            {!m.path && <ModelGuide key={m.runtime} runtime={m.runtime} />}
            <div className="line muted">
              <i className={"dot " + (loaded === m.label ? "mint" : "")} />
              {loaded === m.label ? "Model loaded" : "Model unloaded"}
              {loaded && (
                <button onClick={unload} disabled={busy || testing}>
                  Unload {loaded}
                </button>
              )}
            </div>
            <section>
              <label>
                Model file
                <span className="field">
                  <input
                    value={m.path}
                    title={m.path}
                    placeholder="Absolute path to a local .gguf"
                    onChange={(e) => edit("path", e.target.value)}
                  />
                  <button
                    title="Locate GGUF"
                    onClick={async () => {
                      try {
                        const file = await pick({ kinds: [["GGUF", "gguf"]] });
                        if (file) edit("path", file);
                      } catch (e) {
                        notify(e as Error);
                      }
                    }}
                  >
                    <FolderOpen />
                  </button>
                </span>
              </label>
              {choice("runtime", "Backend", ["vulkan", "cuda"])}
              {!runtimes[m.runtime]?.ready && (
                <p className="amber">
                  llama-server.exe is not in {runtimes[m.runtime]?.folder}.
                  Unpack a llama.cpp build there, then restart Synapse.
                </p>
              )}
              {field("layers", "GPU layers", "−1 = automatic, 0 = CPU")}
              {field("context", "Context window", "tokens")}
              {field("output", "Max output", "tokens")}
              <label>
                Temperature
                <span className="field">
                  <input
                    aria-label="Temperature slider"
                    type="range"
                    min={0}
                    max={2}
                    step={0.05}
                    value={m.temperature}
                    onChange={(e) =>
                      edit("temperature", Number(e.target.value))
                    }
                  />
                  <output>{m.temperature.toFixed(2)}</output>
                </span>
              </label>
              <details>
                <summary>Advanced inference</summary>
                <label>
                  Display name
                  <input
                    value={m.label}
                    onChange={(e) => edit("label", e.target.value)}
                  />
                </label>
                {field("threads", "CPU threads", "0 = automatic")}
                {field("batchThreads", "Batch threads", "0 = automatic")}
                {choice("flash", "Flash attention", ["auto", "on", "off"])}
                {choice("kv", "KV cache", ["f16", "q8_0"])}
                {field("cacheMiB", "Prompt cache", "MiB")}
                {field("minP", "Minimum P", "", 0.01)}
                {field("topP", "Top P", "", 0.01)}
                {field("seed", "Seed", "−1 = random")}
              </details>
            </section>
          </>
        ) : cli ? (
          <>
            <h2>{providerNames[id]} CLI</h2>
            <p className="muted">
              The CLI runs on this PC and sends prompts to your provider for
              processing. Messages and tasks go directly to the selected CLI.
              Your provider may retain data or charge for usage.
            </p>
            <section>
              <label>
                Allow local CLIs
                <input
                  type="checkbox"
                  checked={!draft.localOnly}
                  onChange={(e) => {
                    const on = e.target.checked;
                    set({
                      ...draft,
                      localOnly: !on,
                      default:
                        !on && draft.cli[draft.default]
                          ? Object.keys(draft.models)[0]
                          : draft.default,
                      cli: on
                        ? draft.cli
                        : Object.fromEntries(
                            Object.entries(draft.cli).map(([k, c]) => [
                              k,
                              { ...c, enabled: false },
                            ]),
                          ),
                    });
                  }}
                />
              </label>
              <label>
                Enable {providerNames[id]}
                <input
                  type="checkbox"
                  disabled={draft.localOnly}
                  checked={cli.enabled}
                  onChange={(e) => cliEdit({ enabled: e.target.checked })}
                />
              </label>
              <label>
                Keep warm
                <input
                  type="checkbox"
                  checked={!!cli.keepWarm}
                  disabled={draft.localOnly || !cli.enabled}
                  onChange={(e) => cliEdit({ keepWarm: e.target.checked })}
                />
              </label>
              <p className="muted">
                Keep warm gets the CLI ready when you start typing. Your draft
                stays here until you send it.{" "}
                {id === "claude"
                  ? "Each message gets a fresh Claude Code process. If you include earlier turns, it can continue the conversation still in memory."
                  : id === "codex"
                    ? "Each message gets a fresh read-only thread. Codex follows your own Codex settings, including reasoning effort."
                    : "Each message gets a fresh Antigravity session in the same process."}{" "}
                Idle processes close after {draft.idleMinutes} min.
              </p>
              {id !== "antigravity" && (
                <label>
                  CLI model
                  <input
                    value={cli.model}
                    placeholder="Account default"
                    onChange={(e) => cliEdit({ model: e.target.value })}
                  />
                </label>
              )}
              <label>
                Context window
                <span className="field">
                  <input
                    type="number"
                    min={0}
                    title="Used only when the CLI does not report its own window"
                    value={cli.window}
                    onChange={(e) =>
                      cliEdit({ window: Number(e.target.value) })
                    }
                  />
                  tokens, 0 = from the CLI
                </span>
              </label>
              <p className="note">
                <Shield />
                Sign in from your own terminal with{" "}
                {id === "antigravity"
                  ? "agy login"
                  : id === "claude"
                    ? "claude auth login"
                    : "codex login"}
                . No API key is stored.
              </p>
            </section>
          </>
        ) : null}
        <details>
          <summary>Workspace defaults &amp; memory</summary>
          <section>
            <label>
              New conversation
              <select
                value={draft.default}
                onChange={(e) => set({ ...draft, default: e.target.value })}
              >
                {[
                  ...Object.keys(draft.models),
                  ...Object.keys(draft.cli).filter((k) => draft.cli[k].enabled),
                ].map((k) => (
                  <option key={k} value={k}>
                    {nameOf(draft, k)}
                  </option>
                ))}
              </select>
            </label>
            {(
              [
                ["firstToken", "First token"],
                ["stall", "Stalled response"],
                ["idleMinutes", "Unload after"],
              ] as const
            ).map(([key, label]) => (
              <label key={key}>
                {label}
                <span className="field">
                  <input
                    type="number"
                    value={draft[key]}
                    onChange={(e) =>
                      set({ ...draft, [key]: Number(e.target.value) })
                    }
                  />
                  {key === "idleMinutes" ? "min" : "sec"}
                </span>
              </label>
            ))}
            <label>
              Compact long conversations automatically
              <input
                type="checkbox"
                checked={draft.autoCompact}
                onChange={(e) =>
                  set({ ...draft, autoCompact: e.target.checked })
                }
              />
            </label>
            <label>
              Local instructions
              <textarea
                value={draft.instructions}
                onChange={(e) =>
                  set({ ...draft, instructions: e.target.value })
                }
                placeholder="Optional system prompt"
              />
            </label>
            <p className="muted">
              Chat history stays on this PC. When a conversation outgrows the
              context window, the model turns older messages into notes. With
              this off, the oldest messages are left out instead.
            </p>
            <button
              className="soft"
              disabled={rev < 2}
              onClick={async () => {
                try {
                  const r = await request("previous");
                  set(r.settings);
                  setId(r.settings.default);
                } catch (e) {
                  notify(e as Error);
                }
              }}
            >
              <RotateCcw />
              Load previous revision
            </button>
          </section>
        </details>
        {children}
        {info && (
          <p className="note" role="status">
            {info}
          </p>
        )}
        <footer className="between">
          <small>
            {change
              ? "Unsaved changes · applies next run"
              : "Saved · revision " + rev}
          </small>
          <div className="line">
            {testing ? (
              <button className="soft" onClick={() => request("cancel")}>
                Stop
              </button>
            ) : (
              <button className="soft" disabled={busy} onClick={check}>
                {cli ? "Check sign-in" : "Test locally"}
              </button>
            )}
            <button
              className="primary"
              disabled={testing || !change}
              onClick={() => save(draft).catch((e) => report(e.message))}
            >
              <Check />
              Save profile
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
