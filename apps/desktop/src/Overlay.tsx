import {
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Bot,
  Terminal,
  FolderOpen,
  Plus,
  Shield,
  Trash2,
  X,
} from "lucide-react";
import {
  clipText,
  pick,
  request,
  uid,
  nameOf,
  titleOf,
  type Project,
  type Settings,
  type Task,
} from "./state";

/** Without `close`, only the program can close it. */
export function Dialog({
  title,
  close,
  children,
}: {
  title: string;
  close?: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // Closed while it is still on the page, so that the focus goes back.
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    el.querySelector<HTMLElement>("input, textarea")?.focus();
    return () => el.close();
  }, []);
  return (
    <dialog
      aria-label={title}
      ref={ref}
      onCancel={close}
      {...(!close && { closedby: "none" })}
    >
      <header className="between">
        <h2>{title}</h2>
        {close && (
          <button className="icon" title="Close" onClick={close}>
            <X />
          </button>
        )}
      </header>
      {children}
    </dialog>
  );
}
const options = (list: HTMLElement) => [
  ...list.querySelectorAll<HTMLElement>("[role=option]"),
];
/** Makes a list one stop for Tab. The arrow keys, Home and End move inside it. */
export const listbox = {
  role: "listbox",
  onKeyDown(e: KeyboardEvent<HTMLElement>) {
    const all = options(e.currentTarget),
      at = all.indexOf(document.activeElement as HTMLElement),
      to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[
        e.key
      ];
    if (to == null) return;
    e.preventDefault();
    all[to]?.focus();
  },
  onFocus(e: FocusEvent<HTMLElement>) {
    for (const option of options(e.currentTarget))
      if (option.tabIndex === 0) option.tabIndex = -1;
    e.target.tabIndex = 0;
  },
};
export function Picker({
  cfg,
  value,
  change,
}: {
  cfg: Settings;
  value: string;
  change: (id: string) => void;
}) {
  return (
    <select
      aria-label="Select provider"
      value={value}
      onChange={(e) => change(e.target.value)}
    >
      {[...Object.keys(cfg.models), ...Object.keys(cfg.cli)].map((id) => (
        <option
          key={id}
          value={id}
          disabled={!!cfg.cli[id] && (cfg.localOnly || !cfg.cli[id].enabled)}
        >
          {titleOf(cfg, id)}
        </option>
      ))}
    </select>
  );
}
export function Agents({
  project,
  cfg,
  edit,
  start,
  settings,
}: {
  project: Project;
  cfg: Settings;
  edit: (team: Project["team"]) => void;
  start: (id: string) => void;
  settings: () => void;
}) {
  const [name, set] = useState("");
  return (
    <div className="scroll">
      <div className="page settings">
        <h1>Agents</h1>
        <p>
          Choose who handles each role in {project.name}. Starting a chat
          selects that provider for the conversation.
        </p>
        <section>
          {Object.entries(project.team).map(([k, v]) => (
            <div className="role" key={k}>
              <Bot />
              <strong>{k}</strong>
              <Picker
                cfg={cfg}
                value={v}
                change={(id) => edit({ ...project.team, [k]: id })}
              />
              <button
                className="soft"
                disabled={!!cfg.cli[v] && !cfg.cli[v].enabled}
                onClick={() => start(v)}
              >
                New chat
              </button>
              <button
                title="Remove role"
                onClick={() =>
                  edit(
                    Object.fromEntries(
                      Object.entries(project.team).filter(([n]) => n !== k),
                    ),
                  )
                }
              >
                <Trash2 />
              </button>
            </div>
          ))}
          <div className="role">
            <input
              aria-label="Role name"
              placeholder="Role name"
              maxLength={40}
              value={name}
              onChange={(e) => set(e.target.value)}
            />
            <button
              className="soft"
              disabled={!name.trim() || name.trim() in project.team}
              onClick={() => {
                edit({ ...project.team, [name.trim()]: cfg.default });
                set("");
              }}
            >
              <Plus />
              Add role
            </button>
          </div>
        </section>
        <h2>Local CLIs</h2>
        {Object.keys(cfg.cli).map((k) => (
          <div className="between role" key={k}>
            <Terminal />
            {nameOf(cfg, k)}
            <small>{cfg.cli[k].enabled ? "Enabled" : "Disabled"}</small>
            <button onClick={settings}>Settings</button>
          </div>
        ))}
      </div>
    </div>
  );
}

type FormProps = {
  stored: () => Promise<void>;
  thread: string;
  task?: string;
  notify: (error: Error) => void;
  kind: string;
  project: Project;
  cfg: Settings;
  value: string;
  provider: string;
  close: () => void;
  put: (p: Project) => void;
  make: (t: Pick<Task, "title" | "brief" | "assignee">) => void;
  attach: (s: string) => void;
  data: () => void;
  review: (r: any) => void;
};
export function Form(p: FormProps) {
  const { kind, project, cfg, provider, close } = p;
  const [name, setName] = useState(
    kind === "edit"
      ? project.name
      : kind === "task"
        ? clipText(p.value.split("\n")[0], 70)
        : "",
  );
  const [path, setPath] = useState(kind === "new" ? "" : project.path),
    [text, setText] = useState(p.value),
    [id, setId] = useState(provider),
    [err, report] = useState(""),
    [busy, wait] = useState(false);
  const folder = kind === "new" || kind === "edit",
    task = kind === "task",
    attach = kind === "attach";
  const title = folder
    ? kind === "new"
      ? "New project"
      : "Project details"
    : task
      ? "Create task"
      : attach
        ? "Attach project files"
        : "Check a patch";
  async function submit() {
    wait(true);
    try {
      if (folder)
        p.put({
          ...(kind === "new" ? { id: uid(), team: {} } : project),
          name: name.trim(),
          path: path.trim(),
        });
      else if (task) p.make({ title: name.trim(), brief: text, assignee: id });
      else if (attach)
        p.attach(
          (
            await request("files", {
              path,
              files: text
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean),
            })
          ).text,
        );
      else {
        await p.stored();
        const { warning, ...review } = await request("preview", {
          path,
          patch: text,
          thread: p.thread,
          task: p.task,
        });
        p.review(review);
        if (warning) p.notify(Error(warning));
      }
      close();
    } catch (e) {
      report((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Dialog
      title={title}
      close={() => {
        if (!busy) close();
      }}
    >
      {(folder || task) && (
        <label>
          {folder ? "Name" : "Title"}
          <input
            value={name}
            maxLength={90}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      )}
      {!task && (
        <label>
          Trusted Git root {folder ? "· optional" : ""}
          <span className="field">
            <input
              placeholder="C:\projects\app"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
            <button
              title="Choose folder"
              onClick={async () => {
                try {
                  const folder = await pick({ folder: true });
                  if (folder) setPath(folder);
                } catch (e) {
                  report((e as Error).message);
                }
              }}
            >
              <FolderOpen />
            </button>
          </span>
        </label>
      )}
      {task && (
        <label>
          Assign to
          <Picker cfg={cfg} value={id} change={setId} />
        </label>
      )}
      {!folder && (
        <label>
          {task
            ? "Brief"
            : attach
              ? "Tracked source paths, one per line"
              : "Unified text diff against HEAD"}
          <textarea
            rows={8}
            spellCheck="false"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
      )}
      {kind === "patch" && (
        <p className="note">
          <Shield />
          Creates a detached Git worktree in Synapse's data folder. Tests and
          branch creation require separate confirmation.
        </p>
      )}
      {err && (
        <p role="alert" className="red">
          {err}
        </p>
      )}
      <div className={kind === "edit" ? "between end" : "end"}>
        {kind === "edit" && (
          <button className="soft" onClick={p.data}>
            Export or delete…
          </button>
        )}
        <button
          className="primary"
          disabled={
            busy ||
            ((task || folder) && !name.trim()) ||
            (!folder && !text.trim()) ||
            (!folder && !task && !path.trim())
          }
          onClick={submit}
        >
          {busy
            ? "Working…"
            : folder
              ? "Save project"
              : attach
                ? "Insert into draft"
                : task
                  ? "Add to queue"
                  : "Create preview"}
        </button>
      </div>
    </Dialog>
  );
}
