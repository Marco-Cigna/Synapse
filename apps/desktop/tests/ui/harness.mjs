/** Opens the built interface in Microsoft Edge, connected to the real engine and temporary
 * data. Only the desktop shell is replaced. No prompt leaves this PC. With `sample`, it
 * shows the sample data of the browser preview instead. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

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
  const engine = spawn(
    python,
    ["-I", "-u", "-X", "utf8", join(engineDir, "worker.py")],
    { env: { ...process.env, SYNAPSE_CONFIG: config, ...env } },
  );
  engine.stderr.pipe(process.stderr);
  const edge = spawn(browser, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${join(folder, "browser")}`,
    "--no-first-run",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "about:blank",
  ]);
  const cdp = await connect(join(folder, "browser")),
    { targetId } = await cdp.send("Target.createTarget", {
      url: "about:blank",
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
  const close = async () => {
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
    edge.kill();
    engine.kill();
    if (ownsFolder)
      await rm(folder, { recursive: true, force: true, maxRetries: 10 }).catch(
        () => {},
      );
  };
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
