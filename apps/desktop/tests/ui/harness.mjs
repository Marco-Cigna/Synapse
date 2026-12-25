/** Opens the built interface in Microsoft Edge, connected to the real engine and temporary
 * data. Only the desktop shell is replaced. No prompt leaves this PC. With `sample`, it
 * shows the sample data of the browser preview instead. */
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const root = resolve(import.meta.dirname, "../../../.."),
  site = join(root, "apps/desktop/dist/client"),
  venv = join(root, ".venv/Scripts/python.exe"),
  python = process.env.SYNAPSE_PYTHON || (existsSync(venv) ? venv : "python"),
  browser =
    process.env.SYNAPSE_BROWSER ||
    join(
      process.env["ProgramFiles(x86)"],
      "Microsoft/Edge/Application/msedge.exe",
    );
const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
};
const keys = {
  Enter: { windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { windowsVirtualKeyCode: 9 },
  Escape: { windowsVirtualKeyCode: 27 },
  Space: { windowsVirtualKeyCode: 32, text: " ", key: " " },
  Home: { windowsVirtualKeyCode: 36 },
  End: { windowsVirtualKeyCode: 35 },
  ArrowLeft: { windowsVirtualKeyCode: 37 },
  ArrowUp: { windowsVirtualKeyCode: 38 },
  ArrowRight: { windowsVirtualKeyCode: 39 },
  ArrowDown: { windowsVirtualKeyCode: 40 },
};
const modifiers = { Alt: 1, Control: 2, Shift: 8 };

/** Stands in for the part of Tauri that the interface calls. */
function shell() {
  const calls = new Map(),
    callbacks = new Map(),
    heard = [];
  let next = 1;
  window.isTauri = true;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    transformCallback: (f) => (callbacks.set(next, f), next++),
    invoke(name, args) {
      if (name === "plugin:event|listen") {
        heard.push([args.event, callbacks.get(args.handler)]);
        return Promise.resolve(args.handler);
      }
      if (name === "plugin:event|unlisten") return Promise.resolve();
      return new Promise((resolve, reject) => {
        calls.set(next, { resolve, reject });
        window.__shell(JSON.stringify({ id: next++, name, args }));
      });
    },
  };
  window.__settle = (id, value, error) => {
    // A page that was loaded again has forgotten its earlier calls.
    const call = calls.get(id);
    calls.delete(id);
    error ? call?.reject(error) : call?.resolve(value);
  };
  window.__emit = (event, payload) => {
    for (const [name, f] of heard) if (name === event) f({ event, payload });
  };
}

/** Talks to a browser that was started with a debugging port, once it is there. */
export async function connect(profile, seconds = 15) {
  const file = join(profile, "DevToolsActivePort");
  let address;
  for (let tries = 0; !address; tries++) {
    const [port, path] = (await readFile(file, "utf8").catch(() => "")).split(
      "\n",
    );
    if (path) address = `ws://127.0.0.1:${port}${path.trim()}`;
    else if (tries > seconds * 10)
      throw Error(`No browser with its data in ${profile}`);
    else await sleep(100);
  }
  const socket = new WebSocket(address),
    waiting = new Map(),
    listeners = [];
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let next = 1;
  socket.onmessage = ({ data }) => {
    const { id, error, result, ...event } = JSON.parse(data);
    if (!id) return listeners.forEach((f) => f(event));
    const { resolve, reject, method } = waiting.get(id);
    waiting.delete(id);
    error ? reject(Error(`${method}: ${error.message}`)) : resolve(result);
  };
  return {
    listen: (f) => listeners.push(f),
    close: () => socket.close(),
    send: (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        waiting.set(next, { resolve, reject, method });
        socket.send(JSON.stringify({ id: next++, method, params, sessionId }));
      }),
  };
}

/** Looks at one page and uses it with the mouse and the keyboard. */
export function drive(send, problems = []) {
  async function run(f, ...args) {
    const { result, exceptionDetails: fault } = await send("Runtime.evaluate", {
      // An element cannot be returned, only that there is one.
      expression: `(async () => {
        const value = await (${f})(...${JSON.stringify(args)});
        return value instanceof Node || value;
      })()`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (fault) throw Error(fault.exception?.description || fault.text);
    return result.value;
  }
  const app = {
    problems,
    run,
    send,
    resize: (width, height, scale = 1) =>
      send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: scale,
        mobile: false,
      }),
    /** Waits for something to become true, and returns it. */
    async until(f, ...args) {
      for (let tries = 0; tries < 120; tries++) {
        const value = await run(f, ...args).catch(() => {});
        if (value) return value;
        await sleep(50);
      }
      const seen = await run(() => document.body.innerText).catch(String);
      throw Error(
        [
          `Still waiting for ${f} ${JSON.stringify(args)}`,
          seen,
          ...problems,
        ].join("\n\n"),
      );
    },
    /** Presses a key such as "Tab" or "Control+k", as often as asked. */
    async press(combination, times = 1) {
      const names = combination.split("+"),
        key = names.pop(),
        mask = names.reduce((n, name) => n | modifiers[name], 0),
        { text, ...known } = keys[key] || {
          windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
          text: key,
        },
        event = {
          key,
          code: keys[key] ? key : "Key" + key.toUpperCase(),
          modifiers: mask,
          ...known,
        };
      for (let i = 0; i < times; i++) {
        await send("Input.dispatchKeyEvent", {
          type: text && !(mask & 3) ? "keyDown" : "rawKeyDown",
          ...(text && !(mask & 3) && { text }),
          ...event,
        });
        await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
      }
    },
    type: (text) => send("Input.insertText", { text }),
    /** Sends a message with the keyboard, once the message box has the focus. */
    async message(text) {
      const box = (text) =>
        document.activeElement.tagName === "TEXTAREA" &&
        document.activeElement.value === text;
      await app.until(box, "");
      await app.type(text);
      await app.until(box, text);
      await app.press("Enter");
      await app.until(
        (text) => document.querySelector(".feed").innerText.includes(text),
        text,
      );
    },
    /** Clicks the first visible button or link with this accessible name. */
    click: (name) =>
      app.until((name) => {
        const found = [
          ...document.querySelectorAll("button, summary, select, input"),
        ].findLast(
          (x) =>
            [
              x.innerText?.trim(),
              x.title,
              x.ariaLabel,
              x.labels?.[0]?.innerText.trim(),
            ].includes(name) &&
            !x.disabled &&
            x.checkVisibility(),
        );
        found?.focus();
        found?.click();
        return !!found;
      }, name),
    text: () => run(() => document.body.innerText),
    async shot(name) {
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      await writeFile(name, Buffer.from(data, "base64"));
    },
  };
  return app;
}

const EMPTY_SYNC_LEVELDB_NAMES = new Set([
  "LevelDB",
  "CURRENT",
  "LOCK",
  "LOG",
  "LOG.old",
]);
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EMFILE"]);

function errorTag(err) {
  if (err && typeof err === "object") {
    if (typeof err.code === "string" && err.code) return err.code;
    if (err.name === "SyntaxError") return "SyntaxError";
    if (typeof err.errstr === "string" && err.errstr) return err.errstr;
  }
  return "Error";
}

async function retryLocked(fn, maxWaitMs = 2000) {
  const deadline = Date.now() + maxWaitMs;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const code = err?.code;
      const busySqlite =
        code === "ERR_SQLITE_ERROR" &&
        /locked|busy|unable to open/i.test(String(err?.message || ""));
      if (
        (TRANSIENT_FS_CODES.has(code) || busySqlite) &&
        Date.now() < deadline
      ) {
        await sleep(50, null, { ref: false });
        continue;
      }
      throw err;
    }
  }
}

function countNonDefaultBookmarks(node) {
  if (!node || typeof node !== "object") return 0;
  let n = node.type === "url" && node.source !== "oem_preload" ? 1 : 0;
  if (Array.isArray(node.children)) {
    for (const child of node.children) n += countNonDefaultBookmarks(child);
  }
  return n;
}

function isEmptySyncSkeletonFile(rel, isDir, size) {
  const parts = rel.split(/[\\/]/);
  const base = parts[parts.length - 1];
  if (isDir) return parts.length === 1 && base === "LevelDB";
  if (parts.length !== 2 || parts[0] !== "LevelDB") return false;
  if (EMPTY_SYNC_LEVELDB_NAMES.has(base)) return size <= 1024;
  if (/^(MANIFEST-\d+|\d+\.log)$/.test(base)) return size <= 1024;
  return false;
}

/** Counts account, sync, bookmark and non-local history markers without reading values. */
export async function inspectBrowserProfile(dir, { retryMs = 2000 } = {}) {
  const counts = {
    accountInfo: 0,
    prefAccountMarkers: 0,
    localStateAccounts: 0,
    syncDataDirs: 0,
    syncDataFiles: 0,
    syncDataBytes: 0,
    syncActivityEntries: 0,
    nonDefaultBookmarks: 0,
    historyTotal: 0,
    historyNonLocal: 0,
    inspectionErrors: [],
  };

  async function readJsonFile(full, label) {
    let raw;
    try {
      raw = await retryLocked(() => readFile(full, "utf8"), retryMs);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      counts.inspectionErrors.push(
        `${label} could not be read (${errorTag(err)})`,
      );
      return null;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        counts.inspectionErrors.push(
          `${label} could not be parsed (TypeError)`,
        );
        return null;
      }
      return parsed;
    } catch (err) {
      counts.inspectionErrors.push(
        `${label} could not be parsed (${errorTag(err)})`,
      );
      return null;
    }
  }

  async function walk(cur, depth = 0) {
    let entries;
    try {
      entries = await retryLocked(
        () => readdir(cur, { withFileTypes: true }),
        retryMs,
      );
    } catch (err) {
      if (err?.code === "ENOENT") return;
      const where = depth === 0 ? "profile folder" : "profile subfolder";
      counts.inspectionErrors.push(
        `${where} could not be listed (${errorTag(err)})`,
      );
      return;
    }
    for (const entry of entries) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "Sync Data") {
          counts.syncDataDirs++;
          let inside;
          try {
            inside = await retryLocked(
              () => readdir(full, { recursive: true }),
              retryMs,
            );
          } catch (err) {
            if (err?.code !== "ENOENT") {
              counts.inspectionErrors.push(
                `Sync Data could not be listed (${errorTag(err)})`,
              );
            }
            continue;
          }
          for (const rel of inside) {
            let st;
            try {
              st = await retryLocked(() => stat(join(full, rel)), retryMs);
            } catch (err) {
              if (err?.code !== "ENOENT") {
                counts.inspectionErrors.push(
                  `Sync Data entry could not be read (${errorTag(err)})`,
                );
              }
              continue;
            }
            const isDir = st.isDirectory();
            if (!isDir) {
              counts.syncDataFiles++;
              counts.syncDataBytes += st.size;
            }
            if (!isEmptySyncSkeletonFile(String(rel), isDir, st.size)) {
              counts.syncActivityEntries++;
            }
          }
          continue;
        }
        await walk(full, depth + 1);
      } else if (entry.name === "Preferences") {
        const prefs = await readJsonFile(full, "Preferences");
        if (!prefs) continue;
        if (Array.isArray(prefs.account_info)) {
          counts.accountInfo += prefs.account_info.length;
        }
        if (prefs.google?.services?.account_id) counts.prefAccountMarkers++;
        if (prefs.google?.services?.username) counts.prefAccountMarkers++;
        if (prefs.edge?.account_id) counts.prefAccountMarkers++;
        if (prefs.signin?.last_used_account_id) counts.prefAccountMarkers++;
        if (prefs.sync?.requested) counts.prefAccountMarkers++;
      } else if (entry.name === "Local State" && depth === 0) {
        const state = await readJsonFile(full, "Local State");
        if (!state) continue;
        for (const info of Object.values(state.profile?.info_cache || {})) {
          if (!info || typeof info !== "object") continue;
          if (
            info.user_name ||
            info.gaia_name ||
            info.gaia_id ||
            info.edge_account_id ||
            info.edge_account_puid ||
            info.edge_account_cid ||
            info.hosted_domain ||
            info.signin_state > 0
          ) {
            counts.localStateAccounts++;
          }
        }
      } else if (entry.name === "Bookmarks") {
        const marks = await readJsonFile(full, "Bookmarks");
        if (!marks) continue;
        for (const root of Object.values(marks.roots || {})) {
          counts.nonDefaultBookmarks += countNonDefaultBookmarks(root);
        }
      } else if (entry.name === "History") {
        try {
          const row = await retryLocked(() => {
            let db;
            try {
              db = new DatabaseSync(full, { readOnly: true });
              const table = db
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='urls'",
                )
                .get();
              if (!table) return { total: 0, non_local: 0 };
              return db
                .prepare(
                  "SELECT COUNT(*) AS total, SUM(CASE WHEN url NOT LIKE 'http://127.0.0.1:%' AND url <> 'about:blank' THEN 1 ELSE 0 END) AS non_local FROM urls",
                )
                .get();
            } finally {
              try {
                db?.close();
              } catch {}
            }
          }, retryMs);
          counts.historyTotal += Number(row?.total || 0);
          counts.historyNonLocal += Number(row?.non_local || 0);
        } catch (err) {
          if (existsSync(full)) {
            counts.inspectionErrors.push(
              `History could not be read (${errorTag(err)})`,
            );
          }
        }
      }
    }
  }
  await walk(dir);
  return counts;
}

export async function assertProfileSignedOut(dir, options) {
  const counts = await inspectBrowserProfile(dir, options);
  const issues = [...counts.inspectionErrors];
  if (counts.accountInfo > 0) {
    issues.push(`account_info has ${counts.accountInfo} entry(s)`);
  }
  if (counts.prefAccountMarkers > 0) {
    issues.push(
      `Preferences has ${counts.prefAccountMarkers} account/sync marker(s)`,
    );
  }
  if (counts.localStateAccounts > 0) {
    issues.push(
      `Local State has ${counts.localStateAccounts} signed-in profile(s)`,
    );
  }
  if (counts.syncActivityEntries > 0 || counts.syncDataBytes > 2048) {
    issues.push(
      `Sync Data shows sync activity (${counts.syncActivityEntries} non-skeleton entry(s), ${counts.syncDataBytes} bytes)`,
    );
  }
  if (counts.nonDefaultBookmarks > 0) {
    issues.push(
      `Bookmarks has ${counts.nonDefaultBookmarks} non-default entry(s)`,
    );
  }
  if (counts.historyNonLocal > 0) {
    issues.push(`History has ${counts.historyNonLocal} non-local URL(s)`);
  }
  if (issues.length) {
    throw Error(
      `Test browser profile is not signed out or clean: ${issues.join("; ")}`,
    );
  }
  return counts;
}

async function killProcessTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === "win32" && proc.pid) {
    await execFileAsync("taskkill", [
      "/PID",
      String(proc.pid),
      "/T",
      "/F",
    ]).catch(() => {});
  }
  try {
    proc.kill();
  } catch {}
  await Promise.race([
    new Promise((r) => (proc.exitCode !== null ? r() : proc.once("exit", r))),
    sleep(3000, null, { ref: false }),
  ]);
}

export async function open(
  t,
  {
    width = 1320,
    height = 848,
    scale = 1,
    machine = {},
    commands = {},
    sample = false,
    folder: customFolder,
    siteDir = site,
    engineDir = join(root, "engine"),
    env = {},
    onRequest,
    onEvent,
    present = false,
  } = {},
) {
  commands = {
    about: () => ({ version: "0.0.0", updates: false, notices: false }),
    ...commands,
  };
  const ownsFolder = !customFolder,
    folder = customFolder || (await mkdtemp(join(tmpdir(), "synapse-ui-"))),
    config = join(folder, "synapse.json"),
    data = join(folder, "data"),
    problems = [];
  if (ownsFolder || !existsSync(config))
    await writeFile(config, JSON.stringify({ data, ...machine }));
  const { security } = JSON.parse(
    await readFile(
      join(root, "apps/desktop/src-tauri/tauri.conf.json"),
      "utf8",
    ),
  ).app;
  const server = createServer(async ({ url }, reply) => {
    const name = url === "/" ? "/index.html" : url.split("?")[0];
    const body = await readFile(join(siteDir, name)).catch(() => {});
    reply.writeHead(body ? 200 : name === "/favicon.ico" ? 204 : 404, {
      "content-security-policy": security.csp,
      "content-type": types[extname(name)] || "application/octet-stream",
    });
    reply.end(body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const engine = spawn(
    python,
    ["-I", "-u", "-X", "utf8", join(engineDir, "worker.py")],
    { env: { ...process.env, SYNAPSE_CONFIG: config, ...env } },
  );
  engine.stderr.pipe(process.stderr);
  const browserDir = join(folder, "browser");
  await mkdir(browserDir, { recursive: true });
  await writeFile(join(browserDir, "First Run"), "");
  const edge = spawn(browser, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${browserDir}`,
    "--inprivate",
    "--enable-automation",
    "--disable-sync",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-default-apps",
    "--disable-background-networking",
    "--disable-component-update",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    "about:blank",
  ]);
  const cdp = await connect(browserDir),
    { browserContextId } = await cdp.send("Target.createBrowserContext"),
    { targetId } = await cdp.send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    }),
    { sessionId } = await cdp.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    }),
    send = (method, params) => cdp.send(method, params, sessionId),
    driver = drive(send, problems),
    { run } = driver;
  cdp.listen(async ({ method, params, sessionId: from }) => {
    if (from !== sessionId) return;
    if (method === "Page.screencastFrame") {
      send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(
        () => {},
      );
      return;
    }
    if (method === "Runtime.exceptionThrown")
      problems.push(params.exceptionDetails.exception?.description);
    if (method === "Log.entryAdded" && params.entry.level === "error")
      problems.push(params.entry.text);
    if (method !== "Runtime.bindingCalled") return;
    const { id, name, args } = JSON.parse(params.payload);
    let value = null,
      error;
    try {
      if (name === "request") {
        const line = JSON.stringify(args.message) + "\n";
        onRequest?.(args.message, Buffer.byteLength(line, "utf8"));
        engine.stdin.write(line);
      } else if (commands[name]) value = await commands[name](args);
      else throw `Unexpected command ${name}`;
    } catch (e) {
      error = String(e);
    }
    await run((...a) => window.__settle(...a), id, value ?? null, error);
  });
  createInterface({ input: engine.stdout }).on("line", (line) => {
    const event = JSON.parse(line);
    onEvent?.(event);
    run((e) => window.__emit("synapse", e), event).catch(() => {});
  });
  for (const domain of ["Page", "Runtime", "Log", "Accessibility"])
    await send(domain + ".enable");
  await send("Runtime.addBinding", { name: "__shell" });
  if (!sample)
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${shell})()`,
    });
  await driver.resize(width, height, scale);
  if (present) {
    await send("Page.bringToFront");
    await send("Page.startScreencast", {
      format: "jpeg",
      quality: 10,
      everyNthFrame: 1,
    });
  }
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  let closed;
  const close = () =>
    (closed ??= (async () => {
      try {
        engine.stdin.end();
        server.close();
        await cdp.send("Browser.close").catch(() => {});
        cdp.close();
        await Promise.all(
          [engine, edge].map(
            (p) =>
              p.exitCode ??
              Promise.race([
                new Promise((r) => p.once("exit", r)),
                sleep(8000, null, { ref: false }),
              ]),
          ),
        );
        await killProcessTree(edge);
        await killProcessTree(engine);
        await assertProfileSignedOut(browserDir);
      } finally {
        if (ownsFolder)
          await rm(folder, {
            recursive: true,
            force: true,
            maxRetries: 10,
          }).catch(() => {});
      }
    })());
  const app = Object.assign(driver, {
    close,
    data,
    /** Every byte in the data folder, to see what is left on disk. */
    async stored() {
      const files = await readdir(data, { recursive: true });
      const read = (name) => readFile(join(data, name)).catch(() => "");
      return (await Promise.all(files.map(read))).join("\n");
    },
    emit: (event, payload) =>
      run((...a) => window.__emit(...a), event, payload),
    engine,
    folder,
    load: async () => {
      await send("Page.navigate", {
        url: `http://127.0.0.1:${server.address().port}/`,
      });
      await app.until(() => document.querySelector(".shell"));
    },
  });
  t?.after?.(close);
  await app.load();
  return app;
}
