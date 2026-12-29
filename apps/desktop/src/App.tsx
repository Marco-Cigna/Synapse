import { useState, useEffect, useRef, useMemo } from "react";
import { flushSync } from "react-dom";
import {
  Bot,
  Box,
  ChartColumn,
  ChevronRight,
  ChevronDown,
  ClipboardCheck,
  Terminal,
  Ellipsis,
  Monitor,
  PanelLeft,
  Pause,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  SquarePen,
  TriangleAlert,
  Users,
  Unplug,
  X,
} from "lucide-react";
import {
  clipText,
  fileName,
  fresh,
  nameOf,
  pick,
  titleOf,
  native,
  request,
  uid,
  without,
  type Context,
  type Gone,
  type Init,
  type Message,
  type Note,
  type Project,
  type Review,
  type Interruption,
  type Settings,
  type Task,
  type Thread,
  type Workspace,
} from "./state";
import { About, useUpdate } from "./About";
import { Agents, Dialog, Form } from "./Overlay";
import { compactor, ContextDialog } from "./ContextView";
import { DataDialog } from "./DataView";
import { SettingsView } from "./SettingsView";
import { UsageView } from "./UsageView";
import { Chat, Mark } from "./Chat";
import { Status, Tasks } from "./Tasks";
import { ReviewView } from "./ReviewView";
import {
  cliPrompt,
  command,
  estimate,
  full,
  history,
  meter,
  summarise,
} from "./tokens";

function initial({ workspace }: Init): Workspace {
  if (!workspace.projects?.length) return fresh();
  if (!native) return workspace;
  const running = (m: { status?: string }) => m.status === "Running";
  if (
    !workspace.tasks.some(running) &&
    !workspace.threads.some((t) => t.messages.some(running))
  )
    return workspace;
  return {
    ...workspace,
    tasks: workspace.tasks.map((t) =>
      running(t) ? { ...t, status: "Interrupted" } : t,
    ),
    threads: workspace.threads.map((t) =>
      t.messages.some(running)
        ? {
            ...t,
            messages: t.messages.map((m) =>
              running(m)
                ? { ...m, status: "Interrupted · retry when ready" }
                : m,
            ),
          }
        : t,
    ),
  };
}
export function App() {
  const [data, start] = useState<Init>(),
    [error, fail] = useState("");
  useEffect(() => {
    let live = true;
    request<Init>("init")
      .then((r) => {
        if (live) start(r);
      })
      .catch((e) => fail(e.message));
    return () => {
      live = false;
    };
  }, []);
  if (!data)
    return (
      <div className="empty">
        <Mark />
        {error ? (
          <>
            <h1>Synapse could not start</h1>
            <p className="muted" role="alert">
              {error}
            </p>
            <div className="suggestions">
              <button className="primary" onClick={() => location.reload()}>
                Reconnect
              </button>
            </div>
          </>
        ) : (
          "Opening Synapse…"
        )}
      </div>
    );
  return <Desktop data={data} />;
}
type Run = {
  thread: string;
  provider: string;
  phase: string;
  compact?: boolean;
};
type Outgoing = {
  thread: Thread;
  text: string;
  provider: string;
  task?: Task;
  share?: boolean;
  /** A repeated message. The draft and the selected provider stay as they are. */
  again?: boolean;
  retryStep?: number;
};
type Page =
  "Conversation" | "Tasks" | "Review" | "Agents" | "Usage" | "Settings";
function Desktop({ data }: { data: Init }) {
  const [ws, set] = useState<Workspace>(() => initial(data)),
    [cfg, configure] = useState(data.settings),
    [rev, version] = useState(data.rev),
    [loaded, load] = useState(data.loaded);
  const [pending, setPending] = useState(data.interrupted ?? []),
    [deciding, setDeciding] = useState(false),
    [retry, setRetry] = useState<Interruption>();
  const [page, go] = useState<Page>("Conversation"),
    [rail, collapse] = useState(() => window.innerWidth <= 950),
    [hidden, fold] = useState<Record<string, boolean>>({}),
    [selected, select] = useState("");
  const [modal, show] = useState(""),
    [value, fill] = useState(""),
    [query, search] = useState(""),
    [note, notify] = useState<Note>(""),
    [saveError, warn] = useState("");
  const [drafts, edit] = useState<Record<string, string>>({}),
    [think, reason] = useState(false),
    [active, run] = useState<Run>(),
    [partial, stream] = useState("");
  const lock = useRef(false),
    saves = useRef<Promise<unknown>>(Promise.resolve()),
    committed = useRef<Workspace | null>(
      data.incremental ? data.workspace : null,
    ),
    newest = useRef(ws),
    drawn = useRef(0);
  newest.current = ws;
  const thread = ws.threads.find((t) => t.id === ws.current)!,
    project = ws.projects.find((p) => p.id === thread.project)!;
  const list = useMemo(() => {
    const ids = new Set(
      ws.threads.filter((t) => t.project === project.id).map((t) => t.id),
    );
    return ws.tasks.filter((t) => ids.has(t.thread));
  }, [ws.threads, ws.tasks, project.id]);
  const waiting = new Set(
    ws.tasks.filter((t) => t.status === "In review").map((t) => t.thread),
  );
  const own = ws.threads.filter((t) => t.project === project.id),
    linked = list.find((t) => t.thread === thread.id);
  const task =
    page === "Conversation"
      ? linked
      : list.find((t) => t.id === selected) || linked || list[0];
  const provider = thread.provider || cfg.default,
    draft = drafts[thread.id] || "",
    busy = !!active,
    here = active?.thread === thread.id,
    replying = here && !active.compact;
  const current = active?.provider || provider,
    viaCli = !!cfg.cli[current],
    route = nameOf(cfg, current);
  const close = () => show("");
  function open(kind: string, text = "") {
    fill(text);
    search("");
    show(kind);
  }
  function update(f: (w: Workspace) => Workspace) {
    set(f);
  }
  function projectEdit(p: Project) {
    update((w) => ({
      ...w,
      projects: w.projects.map((x) => (x.id === p.id ? p : x)),
    }));
  }
  function taskEdit(t: Task, d: Partial<Task>) {
    update((w) => ({
      ...w,
      tasks: w.tasks.map((x) => (x.id === t.id ? { ...x, ...d } : x)),
    }));
  }
  function threadEdit(id: string, f: (t: Thread) => Partial<Thread>) {
    update((w) => ({
      ...w,
      threads: w.threads.map((t) => (t.id === id ? { ...t, ...f(t) } : t)),
    }));
  }
  function change(id: string) {
    threadEdit(thread.id, () => ({ provider: id }));
  }
  function write(s: string) {
    edit((d) => ({ ...d, [thread.id]: s }));
  }
  function chat(id: string) {
    update((w) => ({ ...w, current: id }));
    go("Conversation");
    close();
  }
  function addChat(id = cfg.default, p = project, create = false) {
    const t = {
      id: uid(),
      project: p.id,
      title: "New conversation",
      messages: [],
      provider: id,
    };
    update((w) => ({
      ...w,
      current: t.id,
      threads: [t, ...w.threads],
      projects: create ? [...w.projects, p] : w.projects,
    }));
    fold((h) => ({ ...h, [p.id]: false }));
    go("Conversation");
    close();
  }
  function make(
    fields: Pick<Task, "assignee" | "brief" | "title">,
    review?: Review,
  ) {
    const id =
      (project.name
        .replace(/[^a-z0-9]/gi, "")
        .slice(0, 3)
        .toUpperCase() || "SYN") +
      "-" +
      (ws.tasks.length + 1) +
      "-" +
      uid().slice(0, 4).toUpperCase();
    const t = review
      ? thread
      : {
          id: uid(),
          project: project.id,
          title: fields.title,
          messages: [],
          provider: fields.assignee,
        };
    const record = {
      ...fields,
      id,
      thread: t.id,
      origin: thread.id,
      status: review ? "In review" : "Queued",
      review,
    };
    update((w) => ({
      ...w,
      current: t.id,
      tasks: [record, ...w.tasks],
      threads: review ? w.threads : [t, ...w.threads],
    }));
    select(id);
    go(review ? "Review" : "Tasks");
  }
  function pause() {
    update((w) => ({ ...w, paused: !w.paused }));
    close();
  }
  function review() {
    if (task) {
      select(task.id);
      go("Review");
    }
  }
  const interrupted =
    retry && page === "Review"
      ? undefined
      : pending.find((item) =>
          page === "Conversation"
            ? item.thread === thread.id
            : (page === "Tasks" || page === "Review") && item.task === task?.id,
        );
  useEffect(() => {
    if (page !== "Review") setRetry(undefined);
  }, [page]);
  async function decide(item: Interruption, decision: "give up" | "retry") {
    const owner = ws.tasks.find((t) => t.id === item.task);
    const source = ws.threads.find((t) => t.id === item.thread);
    setDeciding(true);
    try {
      const preview = await request("decide", {
        step: item.step,
        thread: item.thread,
        task: item.task,
        decision,
      });
      if (
        decision === "give up" ||
        item.kind === "answer" ||
        item.kind === "preview"
      )
        setPending((items) => items.filter((s) => s.step !== item.step));
      if (decision === "give up") {
        if (owner?.status === "Interrupted")
          taskEdit(owner, { status: "Queued" });
        notify("Stopped. You can start new work.");
        return;
      }
      if (item.kind === "answer" && source && owner) {
        const prompt = [...source.messages]
          .reverse()
          .find((m) => m.role === "user");
        await send({
          thread: source,
          task: owner,
          provider: item.provider || owner.assignee,
          text: prompt?.content || owner.brief,
          share: prompt?.shared,
          again: true,
          retryStep: item.step,
        });
      } else if (item.kind === "preview") {
        if (!preview.patch) {
          if (owner) {
            select(owner.id);
            go("Tasks");
          }
          open("patch");
          return;
        }
        await stored();
        const { warning, ...result } = await request("preview", {
          ...preview,
          thread: item.thread,
          task: item.task,
        });
        if (owner) {
          taskEdit(owner, { review: result, status: "In review" });
          select(owner.id);
          go("Review");
        } else
          make(
            {
              title: thread.title,
              brief: "Review proposed change",
              assignee: provider,
            },
            result,
          );
        if (warning) notify(Error(warning));
      } else if (owner && owner.review?.id === item.review) {
        select(owner.id);
        setRetry(item);
        go("Review");
      } else notify(Error("Open the original task to continue."));
    } catch (e) {
      notify(e as Error);
    } finally {
      setDeciding(false);
    }
  }
  function stop() {
    request("cancel").catch(notify);
    close();
  }
  async function unload() {
    try {
      await request("unload");
      load("");
      notify("Local model unloaded");
      close();
    } catch (e) {
      notify(e as Error);
    }
  }
  async function save(settings: Settings) {
    const r = await request("settings", { settings, rev });
    configure(r.settings);
    version(r.rev);
    notify("Profile saved · revision " + r.rev);
  }
  useEffect(() => {
    const mq = window.matchMedia("(max-width:950px)");
    const resize = () => collapse(mq.matches);
    mq.addEventListener("change", resize);
    return () => mq.removeEventListener("change", resize);
  }, []);
  /** Stores one state of the workspace once every earlier one is stored. */
  function commit(next: Workspace, gone?: Gone) {
    const result = saves.current.then(async () => {
      const keys = ["threads", "projects", "tasks"] as const;
      const order: Record<string, unknown> = {
        current: next.current,
        paused: next.paused,
      };
      const changed: Record<string, unknown> = {};
      for (const k of keys) {
        const previous = new Set<unknown>(committed.current?.[k] || []);
        order[k] = next[k].map((row) => row.id);
        changed[k] = next[k].filter((row) => !previous.has(row));
      }
      if (gone && committed.current) {
        // A delete may reach disk even when its reply is lost.
        const retained = new Set<unknown>([
          ...next.threads,
          ...next.projects,
          ...next.tasks,
        ]);
        const previous = committed.current;
        committed.current = {
          ...previous,
          threads: previous.threads.filter((row) => retained.has(row)),
          projects: previous.projects.filter((row) => retained.has(row)),
          tasks: previous.tasks.filter((row) => retained.has(row)),
        };
      }
      const r = await request(gone ? "delete" : "save", {
        order,
        changed,
        gone,
      });
      committed.current = next;
      return r;
    });
    saves.current = result.catch(() => {});
    return result;
  }
  /** Settles once everything on screen is stored. */
  async function stored() {
    await saves.current;
    if (committed.current !== newest.current) await commit(newest.current);
    warn("");
  }
  const newer = useUpdate(async () => {
    // Also covers what shows no reply, such as a model test or the tests of a project.
    if ((await request("status")).busy)
      throw Error("Finish or stop what is running first.");
    await stored();
  });
  const closing = newer.stage === "closing";
  useEffect(() => {
    if (ws === committed.current) return;
    commit(ws).then(
      () => warn(""),
      (e) => warn("Save failed · " + e.message),
    );
  }, [ws]);
  async function erase(kind: "threads" | "projects") {
    const { gone, workspace } = without(
      ws,
      kind,
      kind === "threads" ? thread.id : project.id,
    );
    const result = await commit(workspace, gone);
    set(workspace);
    edit((d) =>
      Object.fromEntries(
        Object.entries(d).filter(([id]) => !gone.threads.includes(id)),
      ),
    );
    go("Conversation");
    close();
    notify(
      result.warning ||
        (kind === "threads" ? "Conversation deleted" : "Project deleted"),
    );
  }
  async function exportAs(kind: "threads" | "projects", format: "md" | "json") {
    const row = kind === "threads" ? thread : project,
      title = "title" in row ? row.title : row.name;
    const path = await pick({
      save: fileName(title) + "." + format,
      kinds: [[format === "md" ? "Markdown" : "JSON", format]],
    });
    if (!path) return;
    await stored();
    await request("export", { kind, key: row.id, path });
    close();
    notify("Exported to " + path);
  }
  const fault = note instanceof Error,
    toast = fault ? note.message : note;
  useEffect(() => {
    if (!toast || fault) return;
    const timer = setTimeout(() => notify(""), 6000);
    return () => clearTimeout(timer);
  }, [note]);
  useEffect(() => {
    if (!native) return;
    const check = () =>
      request("status")
        .then((r) => load(r.loaded))
        .catch(notify);
    check();
    const timer = setInterval(check, 12000);
    return () => clearInterval(timer);
  }, [busy, page, rev]);
  /** Lets a warm CLI get ready during typing. The draft itself stays here. */
  function prepare(share: boolean) {
    const cli = cfg.cli[provider];
    if (cfg.localOnly || !cli?.enabled || !cli.keepWarm) return;
    request("prepare", {
      provider,
      rev,
      thread: thread.id,
      project: thread.project,
      share,
    }).catch(() => {});
  }
  async function send(o: Outgoing) {
    if (lock.current || !o.text.trim()) return;
    const id = o.provider,
      external = !!cfg.cli[id],
      tid = o.thread.id;
    if (external && (cfg.localOnly || !cfg.cli[id].enabled)) {
      notify(
        Error("Enable " + nameOf(cfg, id) + " in Settings before sending."),
      );
      return;
    }
    lock.current = true;
    const past = external ? undefined : history(o.thread);
    const prompt = external ? cliPrompt(o.thread, o.text, o.share) : o.text;
    const user: Message = {
        role: "user",
        content: o.text,
        time: Date.now(),
        shared: prompt !== o.text || undefined,
      },
      bot: Message = {
        role: "assistant",
        by: nameOf(cfg, id),
        provider: id,
        cloud: external,
        time: Date.now(),
        rev,
        content: "",
        status: "Running",
      };
    const outgoing = [
      ...(past?.messages ?? []),
      { role: "user", content: prompt },
    ];
    const measured = (c: Context, turns = 2) => ({
      context: { ...c, provider: id, at: o.thread.messages.length + turns },
    });
    const subject = o.task ?? list.find((t) => t.thread === tid);
    const append = () =>
      update((w) => ({
        ...w,
        current: tid,
        threads: w.threads.map((t) =>
          t.id === tid
            ? {
                ...t,
                provider: o.again ? t.provider : id,
                title: t.messages.length
                  ? t.title
                  : t.title === "New conversation"
                    ? clipText(o.text.trim().split("\n")[0], 64) ||
                      "New conversation"
                    : t.title,
                messages: [...t.messages, user, bot],
              }
            : t,
        ),
      }));
    if (subject)
      flushSync(() => {
        append();
        if (o.task) taskEdit(o.task, { status: "Running" });
      });
    else append();
    if (!o.task && !o.again) edit((d) => ({ ...d, [tid]: "" }));
    if (!o.again) reason(false);
    close();
    go("Conversation");
    run({ thread: tid, provider: id, phase: "Starting…" });
    const started = performance.now(),
      since = (time: number) => Math.round(time - started);
    drawn.current = 0;
    let receivedMs: number | undefined;
    let answer = "",
      sized = false,
      frame = 0,
      result: any = {},
      error = "";
    try {
      if (subject) await stored();
      result = await request(
        "generate",
        {
          provider: id,
          rev,
          thread: tid,
          task: subject?.id,
          retryStep: o.retryStep,
          project: o.thread.project,
          currentText:
            id === "claude" && cfg.cli[id].keepWarm && o.share
              ? o.text
              : undefined,
          reasoning: think,
          messages: outgoing,
          notes: external ? undefined : o.thread.summary?.text,
        },
        (e) => {
          if (e.kind === "phase")
            run({ thread: tid, provider: id, phase: e.data.label });
          if (e.kind === "context") {
            sized = true;
            threadEdit(tid, () => ({
              ...measured(e.data.context),
              ...(past &&
                e.data.notes && {
                  summary: summarise(o.thread, past.index, e.data, bot.by!),
                }),
            }));
          }
          if (e.kind === "text") {
            if (external && receivedMs == null && e.data.text.trim())
              receivedMs = since(performance.now());
            answer += e.data.text;
            if (!frame)
              frame = requestAnimationFrame(() => {
                frame = 0;
                flushSync(() => stream(answer));
              });
          }
        },
      );
      load(result.loaded || "");
    } catch (e) {
      // A failed request still reports what it used.
      result = e;
      error = (e as Error).message;
    } finally {
      cancelAnimationFrame(frame);
      const reply = {
        ...bot,
        content: answer,
        seconds: result.seconds,
        first: result.first,
        cliTiming: result.cliTiming && {
          ...result.cliTiming,
          receivedMs,
          shownMs: drawn.current ? since(drawn.current) : undefined,
        },
        usage: result.usage,
        context: external ? result.context : undefined,
        truncated: result.truncated,
        dropped: result.dropped,
        status: error || (result.stopped ? "Stopped" : undefined),
      };
      threadEdit(tid, (t) => ({
        messages: [...t.messages.slice(0, -1), reply],
        // A turn without a reply is not sent again, so its measurement is void. A reply
        // that was cut off has not been measured.
        ...(answer && !external && result.context
          ? measured(result.context, error || result.stopped ? 1 : 2)
          : sized && { context: undefined }),
      }));
      if (result.warning) notify(Error(result.warning));
      if (o.task)
        taskEdit(o.task, {
          status: error ? "Failed" : result.stopped ? "Cancelled" : "In review",
        });
      lock.current = false;
      run(undefined);
      stream("");
    }
  }
  async function compact(focus = "") {
    close();
    const id = compactor(cfg, provider),
      past = history(thread),
      tid = thread.id;
    if (lock.current) return;
    if (!id || !past.messages.length) {
      notify(
        id ? "Nothing to compact yet." : "Compacting needs a local model.",
      );
      return;
    }
    lock.current = true;
    const status = (phase: string) =>
      run({ thread: tid, provider: id, phase, compact: true });
    status("Starting…");
    try {
      let note = "Compaction stopped. Nothing changed.";
      const r = await request(
        "compact",
        {
          provider: id,
          rev,
          thread: tid,
          messages: past.messages,
          notes: thread.summary?.text,
          focus,
        },
        (e) => {
          if (e.kind === "phase") status(e.data.label);
          if (e.kind !== "context" || !e.data.notes) return;
          threadEdit(tid, (t) => ({
            summary: summarise(t, past.index, e.data, nameOf(cfg, id)),
            context: {
              ...e.data.context,
              provider: id,
              at: t.messages.length,
            },
          }));
          note = `Compacted from ${full(e.data.before)} to ${full(e.data.after)} tokens`;
        },
      );
      load(r.loaded || "");
      notify(note);
    } catch (e) {
      notify(e as Error);
    } finally {
      lock.current = false;
      run(undefined);
    }
  }
  function submit(text: string, share = false) {
    const c = command(text);
    if (!c) return send({ text, thread, provider, share });
    write("");
    if (c.name === "compact") compact(c.rest);
    else if (c.name === "usage") go("Usage");
    else open("context");
  }
  const views: [string, () => void][] = [
    ["New chat", () => addChat()],
    ["Show context", () => open("context")],
    ...(busy
      ? []
      : [["Compact conversation", () => compact()] as [string, () => void]]),
    ["Token usage", () => go("Usage")],
    ["Project details", () => open("edit")],
    ["Export or delete conversation", () => open("threads")],
    ["Export or delete project", () => open("projects")],
    ["Tasks", () => go("Tasks")],
    ["Agents", () => go("Agents")],
    ["Settings", () => go("Settings")],
    [ws.paused ? "Resume queue" : "Pause queue", pause],
    ...(loaded && !busy
      ? [["Unload model", unload] as [string, () => void]]
      : []),
    ...ws.threads.map(
      (t) => [t.title, () => chat(t.id)] as [string, () => void],
    ),
  ];
  const matches = views.filter(([title]) =>
    title.toLowerCase().includes(query.trim().toLowerCase()),
  );
  function act(action: () => void) {
    close();
    action();
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (modal || closing) return;
      const k = e.key.toLowerCase();
      if (e.ctrlKey && ["b", "n", "k", "m"].includes(k)) {
        e.preventDefault();
        if (k === "b") collapse(!rail);
        if (k === "n") addChat();
        if (k === "k") open("search");
        if (k === "m") {
          go("Conversation");
          setTimeout(() => document.getElementById("picker")?.focus());
        }
      }
      if (e.key === "Escape" && active) stop();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const latest = thread.messages.at(-1);
  const shown =
    replying && latest
      ? {
          ...thread,
          messages: [
            ...thread.messages.slice(0, -1),
            { ...latest, content: partial, status: undefined },
          ],
        }
      : thread;
  const gauge = useMemo(
    () => meter(thread, cfg, provider, draft),
    [thread, cfg, provider, draft],
  );
  // Count the reply while it streams. The engine sends exact figures at the end.
  const written = replying && gauge && !viaCli ? estimate(partial) : 0,
    live = gauge && {
      ...gauge,
      used: gauge.used + written,
      share: gauge.share + (written && written / gauge.limit),
      exact: gauge.exact && !written,
      parts: gauge.parts.map((x) =>
        x.name === "Conversation" ? { ...x, tokens: x.tokens + written } : x,
      ),
    };
  const nav = (
    name: string,
    Icon: typeof Bot,
    action: () => void,
    shortcut = "",
  ) => (
    <button
      title={name}
      aria-current={page === name ? "page" : undefined}
      onClick={action}
    >
      <Icon />
      <span>{name}</span>
      {shortcut && <kbd>{shortcut}</kbd>}
    </button>
  );

  const message = toast && (
    <button className="toast" title="Dismiss" onClick={() => notify("")}>
      {fault && <TriangleAlert className="red" />}
      {toast}
      <X />
    </button>
  );

  return (
    <div className={"shell " + (rail ? "rail" : "")}>
      <nav className="sidebar" aria-label="Main">
        <button
          className="brand"
          title="Conversation"
          onClick={() => go("Conversation")}
        >
          <Mark />
          <span>Synapse</span>
        </button>
        {nav("New chat", SquarePen, () => addChat())}
        {nav("Search", Search, () => open("search"), "Ctrl K")}
        {nav("Tasks", ClipboardCheck, () => go("Tasks"))}
        {nav("Agents", Bot, () => go("Agents"))}
        {nav("Usage", ChartColumn, () => go("Usage"))}
        <div className="between cap">
          <span>Projects</span>
          <button
            className="icon"
            title="New project"
            onClick={() => open("new")}
          >
            <Plus />
          </button>
        </div>
        <div className="scroll projects">
          {ws.projects.map((p) => {
            const openProject = () => {
              if (p !== project || rail)
                chat(ws.threads.find((t) => t.project === p.id)!.id);
              fold((h) => ({ ...h, [p.id]: p === project ? !h[p.id] : false }));
            };
            return (
              <div key={p.id}>
                <div className="project">
                  <button
                    title={p.name}
                    aria-expanded={rail ? undefined : !hidden[p.id]}
                    onClick={openProject}
                  >
                    {hidden[p.id] ? <ChevronRight /> : <ChevronDown />}
                    {Object.keys(p.team).length ? <Users /> : <Box />}
                    <span>{p.name}</span>
                  </button>
                  {p === project && (
                    <button
                      className="icon"
                      title="Project details"
                      onClick={() => open("edit")}
                    >
                      <Ellipsis />
                    </button>
                  )}
                </div>
                {!hidden[p.id] && (
                  <div className="tree">
                    {ws.threads
                      .filter((t) => t.project === p.id)
                      .map((t) => (
                        <div className="chatrow" key={t.id}>
                          <button
                            aria-current={
                              thread === t && page === "Conversation"
                                ? "page"
                                : undefined
                            }
                            title={t.title}
                            onClick={() => chat(t.id)}
                          >
                            {active?.thread === t.id ? (
                              <Status s="Running" named />
                            ) : waiting.has(t.id) ? (
                              <Status s="In review" named />
                            ) : (
                              <i
                                className={
                                  "dot " + (t === thread ? "mint" : "")
                                }
                              />
                            )}
                            <span>{t.title}</span>
                          </button>
                          {t === thread && (
                            <button
                              className="icon"
                              title="Export or delete conversation"
                              onClick={() => open("threads")}
                            >
                              <Ellipsis />
                            </button>
                          )}
                        </div>
                      ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {nav("Settings", SlidersHorizontal, () => go("Settings"))}
      </nav>
      <main>
        <header className="top">
          <button
            title="Toggle sidebar · Ctrl+B"
            onClick={() => collapse(!rail)}
          >
            <PanelLeft />
          </button>
          <button className="projectname" onClick={() => open("edit")}>
            {project.name}
          </button>
          <span className="sep">/</span>
          <span className="crumb">
            {page === "Conversation" ? thread.title : page}
          </span>
          {!native && <small className="preview">Preview</small>}
          <button
            className={"route " + (viaCli ? "amber" : "")}
            onClick={() => open("runtime")}
          >
            {viaCli ? (
              <Terminal />
            ) : (
              <i
                className={
                  "dot " + (busy ? "blue" : loaded === route ? "mint" : "")
                }
              />
            )}
            {titleOf(cfg, current)}
            {!viaCli &&
              (active
                ? " · running"
                : loaded === route
                  ? " · ready"
                  : " · unloaded")}
          </button>
        </header>
        {interrupted && (
          <section className="notice" aria-label="Interrupted work">
            <p role="alert">
              {
                {
                  answer: "Reply",
                  preview: "Patch preview",
                  check: (interrupted.suite || "Project") + " test",
                  approve: "Patch approval",
                  apply: "Branch creation",
                }[interrupted.kind]
              }{" "}
              started {new Date(interrupted.started * 1000).toLocaleString()}{" "}
              and was interrupted. Retry or give up?
            </p>
            <button
              className="primary"
              disabled={busy || deciding}
              onClick={() => decide(interrupted, "retry")}
            >
              Retry
            </button>{" "}
            <button
              className="soft"
              disabled={busy || deciding}
              onClick={() => decide(interrupted, "give up")}
            >
              Give up
            </button>
          </section>
        )}
        {saveError && (
          <div role="alert" className="notice red">
            {saveError}
          </div>
        )}
        {page === "Conversation" && (
          <Chat
            key={thread.id}
            thread={shown}
            cfg={cfg}
            task={linked}
            provider={provider}
            change={change}
            draft={draft}
            edit={write}
            send={submit}
            again={(text, id) =>
              send({ text, thread, provider: id, again: true })
            }
            prepare={prepare}
            loading={replying}
            drawn={drawn}
            compacting={here && !replying}
            phase={partial ? "Generating…" : active?.phase || ""}
            busy={busy}
            stop={stop}
            review={review}
            make={(s) => open("task", s)}
            attach={() => open("attach")}
            patch={(s) => open("patch", s)}
            think={think}
            setThink={reason}
            meter={live}
            context={() => open("context")}
            runtimes={data.runtimes}
            settings={() => go("Settings")}
          />
        )}
        {page === "Agents" && (
          <Agents
            project={project}
            cfg={cfg}
            edit={(team) => projectEdit({ ...project, team })}
            start={(id) => addChat(id)}
            settings={() => go("Settings")}
          />
        )}
        {page === "Settings" && (
          <SettingsView
            cfg={cfg}
            initial={provider}
            loaded={loaded}
            rev={rev}
            runtimes={data.runtimes}
            busy={busy}
            save={save}
            unload={unload}
            notify={notify}
          >
            <About update={newer} busy={busy} />
          </SettingsView>
        )}
        {page === "Usage" && (
          <UsageView
            notify={notify}
            busy={busy}
            clis={Object.keys(cfg.cli).filter(
              (id) => !cfg.localOnly && cfg.cli[id].enabled,
            )}
          />
        )}
        {page === "Tasks" && (
          <Tasks
            list={list}
            task={task}
            cfg={cfg}
            paused={ws.paused}
            busy={busy}
            choose={(t) => select(t.id)}
            make={() => open("task")}
            pause={pause}
            origin={
              ws.threads.some((t) => t.id === task?.origin)
                ? () => chat(task!.origin!)
                : undefined
            }
            chat={() => chat(task!.thread)}
            review={review}
            run={() =>
              send({
                provider: task!.assignee,
                thread: ws.threads.find((t) => t.id === task!.thread)!,
                text: task!.brief,
                task,
              })
            }
            edit={(d) => taskEdit(task!, d)}
            patch={() => open("patch")}
            stop={stop}
          />
        )}
        {page === "Review" && task?.review && (
          <ReviewView
            key={task.review.id + (retry?.step ?? "")}
            retry={retry?.review === task.review.id ? retry : undefined}
            endRetry={(started) => {
              if (started)
                setPending((items) =>
                  items.filter((s) => s.step !== retry?.step),
                );
              setRetry(undefined);
            }}
            stored={stored}
            task={task}
            save={(r) =>
              taskEdit(task, {
                review: r,
                status: r.branch ? "Done" : "In review",
              })
            }
            back={() => chat(task.thread)}
            feedback={(s) => {
              taskEdit(task, {
                review: { ...task.review!, feedback: s, approved: false },
              });
              edit((d) => ({ ...d, [task.thread]: s }));
              chat(task.thread);
            }}
            notify={notify}
          />
        )}
      </main>
      {modal === "runtime" && (
        <Dialog title="Runtime" close={close}>
          <p className="line">
            {viaCli ? <Terminal /> : <Monitor />}
            {titleOf(cfg, current)} · {active?.phase || "Idle"}
          </p>
          <p className="muted">
            {loaded ? "Loaded on this PC · " + loaded : "No local model loaded"}
          </p>
          {active && (
            <>
              <button onClick={() => chat(active.thread)}>
                Go to active thread
              </button>
              <button onClick={stop}>Stop generation</button>
            </>
          )}
          <div className="line">
            <button className="soft" onClick={pause}>
              {ws.paused ? <Play /> : <Pause />}
              {ws.paused ? "Resume queue" : "Pause queue"}
            </button>
            <button
              disabled={!loaded || busy}
              onClick={unload}
              className="soft"
            >
              <Unplug />
              Unload
            </button>
          </div>
        </Dialog>
      )}
      {modal === "context" && (
        <ContextDialog
          thread={thread}
          cfg={cfg}
          provider={provider}
          meter={live}
          busy={busy}
          close={close}
          compact={compact}
          restore={() => {
            threadEdit(thread.id, () => ({
              summary: undefined,
              context: undefined,
            }));
            close();
          }}
          settings={() => {
            close();
            go("Settings");
          }}
        />
      )}
      {modal === "search" && (
        <Dialog title="Search & actions" close={close}>
          <input
            aria-label="Find a chat or action"
            placeholder="Find a chat or action…"
            value={query}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matches.length) act(matches[0][1]);
            }}
          />
          <span role="status" className="sr">
            {matches.length === 1 ? "1 result" : matches.length + " results"}
          </span>
          <div className="commands">
            {matches.map(([title, action], i) => (
              <button key={i} onClick={() => act(action)}>
                {title}
              </button>
            ))}
          </div>
        </Dialog>
      )}
      {(modal === "threads" || modal === "projects") && (
        <DataDialog
          kind={modal}
          title={modal === "threads" ? thread.title : project.name}
          counts={{
            conversations: own.length,
            messages: (modal === "threads" ? [thread] : own).reduce(
              (n, t) => n + t.messages.length,
              0,
            ),
            tasks: list.filter(
              (t) => modal === "projects" || t.thread === thread.id,
            ).length,
            copies: list.filter(
              (t) =>
                modal === "threads" &&
                t.origin === thread.id &&
                t.thread !== thread.id,
            ).length,
          }}
          busy={busy}
          close={close}
          save={(format) => exportAs(modal, format)}
          erase={() => erase(modal)}
        />
      )}
      {["edit", "new", "task", "patch", "attach"].includes(modal) && (
        <Form
          kind={modal}
          stored={stored}
          thread={task?.thread ?? thread.id}
          task={task?.id}
          notify={notify}
          project={project}
          cfg={cfg}
          value={value}
          provider={provider}
          close={close}
          put={(p) =>
            modal === "edit" ? projectEdit(p) : addChat(cfg.default, p, true)
          }
          make={make}
          attach={(s) => write(draft + s)}
          data={() => open("projects")}
          review={(r) => {
            if (task) {
              taskEdit(task, { review: r, status: "In review" });
              review();
            } else
              make(
                {
                  title: thread.title,
                  brief: "Review proposed change",
                  assignee: provider,
                },
                r,
              );
          }}
        />
      )}
      {closing && (
        <Dialog title="Updating Synapse">
          <p>
            Synapse closes, installs version {newer.found?.version} and opens
            again.
          </p>
        </Dialog>
      )}
      <div role="status">{!fault && message}</div>
      <div role="alert">{fault && message}</div>
    </div>
  );
}
