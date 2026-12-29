import { useEffect, useRef, useState } from "react";
import { Copy, Download, RefreshCw } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { Rich } from "./Rich";
import { call, native, request, type BugDetails } from "./state";

type Stage =
  "idle" | "checking" | "newest" | "found" | "fetching" | "ready" | "closing";

/** Each step of an update happens only when the user asks for it. `prepare` settles once
 * nothing runs and everything on screen is stored. */
export function useUpdate(prepare: () => Promise<void>) {
  const [about, learn] = useState({
      version: "",
      updates: false,
      notices: false,
    }),
    [stage, go] = useState<Stage>("idle"),
    [found, find] = useState<{ version: string; notes?: string } | null>(null),
    [share, count] = useState(0),
    [error, fail] = useState("");
  useEffect(() => {
    if (native) call<typeof about>("about").then(learn, () => {});
  }, []);
  async function step(during: Stage, back: Stage, work: () => Promise<Stage>) {
    fail("");
    go(during);
    try {
      go(await work());
    } catch (e) {
      fail((e as Error).message);
      go(back);
    }
  }
  return {
    about,
    stage,
    found,
    share,
    error,
    fail,
    check: () =>
      step("checking", "idle", async () => {
        const next = await call<typeof found>("find_update");
        find(next);
        return next ? "found" : "newest";
      }),
    fetch: () =>
      // The offer may be out of date, so a new check follows a failed download.
      step("fetching", "idle", async () => {
        count(0);
        const stop = await listen<number>("update", (e) => count(e.payload));
        try {
          await call("fetch_update");
        } finally {
          stop();
        }
        return "ready";
      }),
    install: () =>
      step("closing", "ready", async () => {
        await prepare();
        await call("install_update");
        return "closing";
      }),
  };
}

type Props = {
  update: ReturnType<typeof useUpdate>;
  busy: boolean;
};
export function About({ update: u, busy }: Props) {
  const [details, setDetails] = useState<string | null>(null),
    [loadingDetails, setLoadingDetails] = useState(false),
    [detailsNote, setDetailsNote] = useState(""),
    [detailsError, setDetailsError] = useState(""),
    detailsButton = useRef<HTMLButtonElement>(null);
  const { version, updates, notices } = u.about,
    next = "Version " + u.found?.version;
  const status = {
    idle: "Synapse contacts GitHub only when you check for updates.",
    checking: "Asking GitHub…",
    newest: "You have the newest version.",
    found: next + " is available.",
    fetching: "Downloading version " + u.found?.version + "…",
    ready:
      next +
      " is ready. Synapse closes, installs it and opens again. " +
      (busy
        ? "Finish or stop the active run first."
        : "Send or save what you are writing first."),
    closing: "Closing Synapse…",
  };
  async function loadDetails() {
    setLoadingDetails(true);
    setDetailsError("");
    setDetailsNote("");
    try {
      const result = await request<BugDetails>("details");
      setDetails(result.text);
    } catch (e) {
      setDetailsError((e as Error).message);
    } finally {
      setLoadingDetails(false);
    }
  }
  async function copyDetails() {
    if (!details) return;
    setDetailsError("");
    try {
      await navigator.clipboard.writeText(details);
      setDetailsNote("Copied to clipboard.");
    } catch {
      setDetailsError(
        "Could not copy automatically. Select the text above and press Ctrl+C.",
      );
    }
  }
  function closeDetails() {
    setDetails(null);
    setDetailsNote("");
    setDetailsError("");
    setTimeout(() => detailsButton.current?.focus());
  }
  return (
    <details>
      <summary>About &amp; updates</summary>
      <section className="about">
        <div className="between">
          <strong>Synapse {version || "preview"}</strong>
          {!updates ? null : u.stage === "found" ? (
            <button className="primary" onClick={u.fetch}>
              <Download />
              Download
            </button>
          ) : ["ready", "closing"].includes(u.stage) ? (
            <button className="primary" disabled={busy} onClick={u.install}>
              Close and update
            </button>
          ) : (
            <button
              className="soft"
              disabled={!["idle", "newest"].includes(u.stage)}
              onClick={u.check}
            >
              <RefreshCw />
              Check for updates
            </button>
          )}
        </div>
        <p className="muted" role="status">
          {updates
            ? status[u.stage]
            : !native
              ? "This page shows sample data in a browser."
              : notices
                ? "This copy does not update itself. Download new versions from github.com/Marco-Cigna/Synapse."
                : "This copy was built from source. Update the clone and run tools\\install.ps1 again."}
        </p>
        {u.stage === "fetching" && (
          <div className="line">
            <progress aria-label="Download" max={100} value={u.share} />
            <small>{u.share}%</small>
          </div>
        )}
        {u.stage === "found" && u.found?.notes && <Rich text={u.found.notes} />}
        {u.error && (
          <p role="alert" className="red">
            {u.error}
          </p>
        )}
        <button
          ref={detailsButton}
          className="soft"
          disabled={loadingDetails}
          onClick={loadDetails}
        >
          <Copy />
          {loadingDetails
            ? "Collecting details…"
            : "Copy details for a bug report"}
        </button>
        {details !== null && (
          <>
            <p className="muted">
              Review these details before copying or sharing them. Nothing is
              sent automatically.
            </p>
            <textarea
              readOnly
              aria-label="Details for a bug report"
              rows={10}
              spellCheck={false}
              value={details}
            />
            <div className="line">
              <button className="primary" onClick={copyDetails}>
                <Copy />
                Copy
              </button>
              <button className="soft" onClick={closeDetails}>
                Close
              </button>
            </div>
          </>
        )}
        {detailsNote && (
          <p role="status" className="muted">
            {detailsNote}
          </p>
        )}
        {detailsError && (
          <p role="alert" className="red">
            {detailsError}
          </p>
        )}
        {notices && (
          <button
            className="soft"
            onClick={() => call("show_notices").catch((e) => u.fail(e.message))}
          >
            Third-party notices
          </button>
        )}
      </section>
    </details>
  );
}
