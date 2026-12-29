import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { join, parse, resolve, win32 } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
  assertProfileSignedOut,
  createOwnedDirectory,
  removeTree,
  spawnTrackedProcess,
} from "../ui/harness.mjs";

const execFileAsync = promisify(execFile);

export const PRODUCT_PREFIX = "Synapse Rehearsal ";
export const IDENTIFIER_PREFIX = "app.synapse.rehearsal.";
export const TOKEN_RE = /^[a-z0-9]{6,16}$/;
export const WILDCARD_RE = /[*?[\]]/;
export const FORBIDDEN_PRODUCTS = new Set(["Synapse", "Synapse Rehearsal"]);
export const FORBIDDEN_IDENTIFIERS = new Set([
  "app.synapse.workspace",
  "app.synapse.rehearsal",
]);

const HIDDEN_PY = join(import.meta.dirname, "hidden.py");
const WINDOWS_TO_UNIX_EPOCH_TICKS = 116444736000000000n;

export function buildHiddenHelperArgs(extraArgs) {
  return ["-I", "-X", "utf8", HIDDEN_PY, ...extraArgs];
}

export function resolveSystemRoot(systemEnv = process.env) {
  const root = systemEnv.SystemRoot || systemEnv.WINDIR;
  if (!root || typeof root !== "string") {
    throw Error("SystemRoot is required");
  }
  return root;
}

export function windowsPowerShellPath(systemEnv = process.env) {
  return join(
    resolveSystemRoot(systemEnv),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

export function system32Exe(name, systemEnv = process.env) {
  return join(resolveSystemRoot(systemEnv), "System32", name);
}

export function filetimeToUnixMs(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const ticks = BigInt(text);
  if (ticks < WINDOWS_TO_UNIX_EPOCH_TICKS) return null;
  return Number((ticks - WINDOWS_TO_UNIX_EPOCH_TICKS) / 10000n);
}

export function unixMsToFiletime(unixMs) {
  if (!Number.isFinite(unixMs) || unixMs <= 0) {
    throw Error(`Invalid Unix millisecond timestamp: ${unixMs}`);
  }
  return String(
    WINDOWS_TO_UNIX_EPOCH_TICKS + BigInt(Math.trunc(unixMs)) * 10000n,
  );
}

export function splitHkcuKey(fullKey) {
  if (typeof fullKey !== "string" || !/^HKCU\\.+/.test(fullKey)) {
    throw Error(`Expected HKCU registry key path, got: ${fullKey}`);
  }
  return fullKey.slice(5);
}

export function interpretRegistryCheck(result, label) {
  if (typeof result === "boolean") return result;
  if (
    result &&
    typeof result === "object" &&
    result.ok === true &&
    typeof result.exists === "boolean"
  ) {
    return result.exists;
  }
  const detail =
    result && typeof result === "object" && result.error
      ? result.error
      : "indeterminate registry query result";
  throw Error(`Registry check failed for ${label}: ${detail}`);
}

export function parseProcessQueryOutput(stdout) {
  const text = typeof stdout === "string" ? stdout.trim() : "";
  if (!text) {
    throw Error("Win32_Process inventory returned empty output");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw Error(
      `Win32_Process inventory returned invalid JSON: ${err.message}`,
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.ok !== true ||
    !Array.isArray(parsed.processes) ||
    !Number.isInteger(parsed.count) ||
    parsed.count !== parsed.processes.length ||
    parsed.processes.length === 0
  ) {
    throw Error(
      "Win32_Process inventory failed envelope validation or returned zero processes",
    );
  }
  for (const item of parsed.processes) {
    if (!item || typeof item !== "object" || !Number.isInteger(item.pid)) {
      throw Error("Win32_Process inventory contained malformed process entry");
    }
  }
  return parsed.processes;
}

export function validateToken(token) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) {
    throw Error(
      "SYNAPSE_REHEARSAL_TOKEN must be 6 to 16 lowercase ASCII letters or digits without underscores",
    );
  }
  return token;
}

export function deriveIdentity(token) {
  const clean = validateToken(token);
  const product = `${PRODUCT_PREFIX}${clean}`;
  const identifier = `${IDENTIFIER_PREFIX}${clean}`;
  if (
    product.includes("_") ||
    FORBIDDEN_PRODUCTS.has(product) ||
    FORBIDDEN_IDENTIFIERS.has(identifier)
  ) {
    throw Error("Derived rehearsal identity is not isolated");
  }
  return {
    token: clean,
    product,
    identifier,
    uninstallKey: `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${product}`,
    publisherKey: `HKCU\\Software\\Synapse contributors\\${product}`,
    runKey: "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
  };
}

export function installerFilename(identity, version) {
  if (!identity?.product || identity.product.includes("_")) {
    throw Error("Invalid rehearsal product name");
  }
  if (
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)
  ) {
    throw Error(`Invalid rehearsal version: ${version}`);
  }
  return `${identity.product}_${version}_x64-setup.exe`;
}

export function normalizeWinPath(value) {
  let text = win32.normalize(String(value || "")).replace(/\//g, "\\");
  if (text.startsWith("\\\\?\\")) text = text.slice(4);
  return text.toLowerCase();
}

export function normalizeDirPrefix(dir) {
  const base = normalizeWinPath(dir).replace(/\\+$/, "");
  if (!base || base.length < 2) throw Error("Invalid directory boundary");
  return `${base}\\`;
}

export function isPathStrictlyInsideDir(candidate, dir) {
  if (!candidate || !dir) return false;
  return normalizeWinPath(candidate).startsWith(normalizeDirPrefix(dir));
}

export function isExactExecutablePath(candidate, expectedExe) {
  if (!candidate || !expectedExe) return false;
  return normalizeWinPath(candidate) === normalizeWinPath(expectedExe);
}

export function extractUserDataDirArg(commandLine) {
  if (typeof commandLine !== "string" || !commandLine) return null;
  const quoted = commandLine.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)')/i);
  if (quoted) return quoted[1] || quoted[2] || null;
  const bare = commandLine.match(/--user-data-dir=([^\s"]+)/i);
  return bare ? bare[1] : null;
}

export function pathExistsIncludingSymlink(target) {
  try {
    lstatSync(target);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

export function knownFolderTargets(identity, folders) {
  for (const key of ["local", "roaming", "desktop", "programs"]) {
    if (!folders?.[key]) {
      throw Error(`Missing Windows Known Folder: ${key}`);
    }
  }
  return {
    localId: join(folders.local, identity.identifier),
    roamingId: join(folders.roaming, identity.identifier),
    defaultInstall: join(folders.local, identity.product),
    desktopLink: join(folders.desktop, `${identity.product}.lnk`),
    programsLink: join(folders.programs, `${identity.product}.lnk`),
    programsDir: join(folders.programs, identity.product),
  };
}

export async function resolveRehearsalInputs(env = process.env) {
  const source = env.SYNAPSE_REHEARSAL;
  if (typeof source !== "string" || !source.trim()) {
    throw Error("SYNAPSE_REHEARSAL is required");
  }
  if (WILDCARD_RE.test(source)) {
    throw Error("SYNAPSE_REHEARSAL contains wildcard characters");
  }
  const identity = deriveIdentity(env.SYNAPSE_REHEARSAL_TOKEN);
  const versions = (await readdir(source)).sort();
  if (versions.length !== 2) {
    throw Error(
      `Expected exactly two rehearsal versions in ${source}, found ${versions.length}`,
    );
  }
  const [older, newer] = versions;
  for (const ver of [older, newer]) {
    const exe = join(source, ver, installerFilename(identity, ver));
    const sig = `${exe}.sig`;
    const latest = join(source, ver, "latest.json");
    for (const file of [exe, sig, latest]) {
      if (!existsSync(file)) {
        throw Error(`Missing rehearsal artifact for ${ver}: ${file}`);
      }
    }
  }
  return { source: resolve(source), identity, older, newer };
}

function defaultWindowsOps(pythonExe, systemEnv = process.env) {
  const py = pythonExe || process.env.SYNAPSE_PYTHON || "python";

  async function runJsonHelper(flag, request, timeoutMs) {
    const child = spawn(py, buildHiddenHelperArgs([flag]), {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    if (request !== undefined) {
      child.stdin.end(Buffer.from(JSON.stringify(request), "utf8"));
    } else {
      child.stdin.end();
    }
    let code;
    try {
      code = await raceTimeout(
        new Promise((resolveExit, rejectExit) => {
          child.once("error", rejectExit);
          child.once("exit", (c) => resolveExit(c));
        }),
        timeoutMs,
        `Helper ${flag} timed out`,
      );
    } catch (e) {
      try {
        child.kill();
      } catch {}
      throw e;
    }
    if (code !== 0) {
      throw Error(
        `Helper ${flag} exited ${code}: ${Buffer.concat(err).toString("utf8").trim()}`,
      );
    }
    return JSON.parse(Buffer.concat(out).toString("utf8").trim());
  }

  return {
    async queryTokenElevation() {
      try {
        return await runJsonHelper("--check-elevation", undefined, 10_000);
      } catch (err) {
        return {
          ok: false,
          elevated: null,
          error: err.message,
        };
      }
    },
    async getKnownFolders() {
      const cmd =
        "$ErrorActionPreference = 'Stop'; " +
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
        "@{local=[Environment]::GetFolderPath('LocalApplicationData');" +
        "roaming=[Environment]::GetFolderPath('ApplicationData');" +
        "desktop=[Environment]::GetFolderPath('DesktopDirectory');" +
        "programs=[Environment]::GetFolderPath('Programs')} | ConvertTo-Json -Compress";
      const { stdout } = await execFileAsync(
        windowsPowerShellPath(systemEnv),
        ["-NoProfile", "-Command", cmd],
        { timeout: 10_000 },
      );
      const parsed = JSON.parse(stdout.trim());
      for (const k of ["local", "roaming", "desktop", "programs"]) {
        if (typeof parsed?.[k] !== "string" || !parsed[k].trim()) {
          throw Error(`Known folder unavailable: ${k}`);
        }
      }
      return parsed;
    },
    pathExists: pathExistsIncludingSymlink,
    async registryKeyExists(key) {
      const subkey = splitHkcuKey(key);
      const res = await runJsonHelper(
        "--query-registry",
        { hive: "HKCU", subkey },
        10_000,
      );
      return interpretRegistryCheck(res, key);
    },
    async registryValueExists(key, valueName) {
      const subkey = splitHkcuKey(key);
      const res = await runJsonHelper(
        "--query-registry",
        { hive: "HKCU", subkey, valueName },
        10_000,
      );
      return interpretRegistryCheck(res, `${key}\\${valueName}`);
    },
    async queryProcesses() {
      const cmd =
        "$ErrorActionPreference = 'Stop'; " +
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
        "$items = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop | ForEach-Object { " +
        "$ct = if ($_.CreationDate) { ([DateTime]$_.CreationDate).ToFileTimeUtc().ToString() } else { '' }; " +
        "$ms = if ($_.CreationDate) { [DateTimeOffset]::new(([DateTime]$_.CreationDate).ToUniversalTime()).ToUnixTimeMilliseconds() } else { 0 }; " +
        "[pscustomobject]@{pid=[int]$_.ProcessId;parentPid=[int]$_.ParentProcessId;name=[string]$_.Name;executablePath=[string]$_.ExecutablePath;commandLine=[string]$_.CommandLine;creationTime=$ct;creationTimeMs=[long]$ms} }); " +
        "if ($items.Count -eq 0) { throw 'Empty Win32_Process inventory' }; " +
        "[pscustomobject]@{ok=$true;count=$items.Count;processes=$items} | ConvertTo-Json -Compress -Depth 4";
      const { stdout } = await execFileAsync(
        windowsPowerShellPath(systemEnv),
        ["-NoProfile", "-Command", cmd],
        { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 },
      );
      return parseProcessQueryOutput(stdout);
    },
    async verifyHandleAction(request) {
      return runJsonHelper(
        "--verify-handle",
        request,
        Math.max(5000, Number(request.timeoutMs || 5000) + 3000),
      );
    },
    spawnHidden(commandLine, { env, token, pages }) {
      const args = ["--token", token];
      if (pages) args.push("--pages", JSON.stringify(pages));
      return spawn(py, buildHiddenHelperArgs([...args, commandLine]), {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    },
    spawnTracked(exe, args, options) {
      return spawnTrackedProcess(exe, args, {
        ...options,
        launcherPython: py,
      });
    },
    assertProfileSignedOut(dir, options) {
      return assertProfileSignedOut(dir, options);
    },
    removeTree(target, options) {
      return removeTree(target, options);
    },
    async checkDirQuiescent(dir) {
      const probe = `${dir}.q-${randomBytes(3).toString("hex")}`;
      await rename(dir, probe);
      try {
        await rename(probe, dir);
      } catch (err) {
        throw Error(`Failed to restore quiescent folder name: ${err.message}`);
      }
    },
  };
}

export function createOps(overrides = {}, pythonExe, systemEnv = process.env) {
  return { ...defaultWindowsOps(pythonExe, systemEnv), ...overrides };
}

export async function assertNotElevated(ops) {
  let info;
  try {
    info = await ops.queryTokenElevation();
  } catch (err) {
    throw Error(
      `Refusing rehearsal: TokenElevation query failed (${err?.message || err})`,
    );
  }
  if (!info || info.ok !== true) {
    throw Error(
      `Refusing rehearsal: indeterminate TokenElevation (${info?.error || "unknown"})`,
    );
  }
  if (info.elevated !== false) {
    if (info.elevated === true) {
      throw Error(
        "Refusing rehearsal under an elevated Windows token; RunAsUser can lose private environment paths",
      );
    }
    throw Error("Refusing rehearsal: TokenElevation state is unknown");
  }
  return info;
}

export async function assertNoExistingTargets(identity, ops) {
  const folders = await ops.getKnownFolders();
  const targets = knownFolderTargets(identity, folders);
  const collisions = [];
  for (const [label, path] of Object.entries(targets)) {
    if (await ops.pathExists(path)) collisions.push(label);
  }
  if (
    interpretRegistryCheck(
      await ops.registryKeyExists(identity.uninstallKey),
      identity.uninstallKey,
    )
  ) {
    collisions.push("uninstallKey");
  }
  if (
    interpretRegistryCheck(
      await ops.registryKeyExists(identity.publisherKey),
      identity.publisherKey,
    )
  ) {
    collisions.push("publisherKey");
  }
  if (
    interpretRegistryCheck(
      await ops.registryValueExists(identity.runKey, identity.product),
      `${identity.runKey}\\${identity.product}`,
    )
  ) {
    collisions.push("runValue");
  }
  if (collisions.length) {
    throw Error(
      `Refusing rehearsal because target(s) already exist: ${collisions.join(", ")}`,
    );
  }
  return { folders, targets };
}

export async function assertUninstallKeyRegistered(identity, ops) {
  const present = interpretRegistryCheck(
    await ops.registryKeyExists(identity.uninstallKey),
    identity.uninstallKey,
  );
  if (present !== true) {
    throw Error(
      `Expected Uninstall registry key to be registered after install: ${identity.uninstallKey}`,
    );
  }
}

export async function assertPostUninstallClean(identity, ops) {
  const folders = await ops.getKnownFolders();
  const targets = knownFolderTargets(identity, folders);
  const leftovers = [];
  for (const [label, path] of Object.entries(targets)) {
    if (await ops.pathExists(path)) leftovers.push(label);
  }
  if (
    interpretRegistryCheck(
      await ops.registryKeyExists(identity.uninstallKey),
      identity.uninstallKey,
    )
  ) {
    leftovers.push("uninstallKey");
  }
  if (
    interpretRegistryCheck(
      await ops.registryKeyExists(identity.publisherKey),
      identity.publisherKey,
    )
  ) {
    leftovers.push("publisherKey");
  }
  if (
    interpretRegistryCheck(
      await ops.registryValueExists(identity.runKey, identity.product),
      `${identity.runKey}\\${identity.product}`,
    )
  ) {
    leftovers.push("runValue");
  }
  if (leftovers.length) {
    throw Error(
      `Rehearsal left Windows target(s) behind: ${leftovers.join(", ")}`,
    );
  }
}

export function createOwnedDirIdentity(dirPath) {
  const read = () => {
    const info = lstatSync(dirPath, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink() || !info.ino) {
      throw Error("Invalid owned directory");
    }
    return info;
  };
  const original = read();
  return function verify() {
    let current;
    try {
      current = read();
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw Error(
        `Owned directory inaccessible (${err?.code || err?.message})`,
      );
    }
    if (
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.birthtimeNs !== original.birthtimeNs
    ) {
      throw Error("Owned directory identity changed");
    }
    return true;
  };
}

export function buildIsolatedEnv(paths, systemEnv = process.env) {
  const SystemRoot = systemEnv.SystemRoot || systemEnv.WINDIR;
  const SystemDrive =
    systemEnv.SystemDrive ||
    (SystemRoot ? parse(SystemRoot).root.slice(0, 2) : "");
  if (!SystemRoot || !SystemDrive) {
    throw Error("SystemRoot and SystemDrive are required");
  }
  const parsedHome = parse(paths.userHome);
  const HOMEDRIVE = parsedHome.root.slice(0, 2);
  const HOMEPATH = paths.userHome.slice(HOMEDRIVE.length) || "\\";
  const env = {
    SystemRoot,
    WINDIR: SystemRoot,
    SystemDrive,
    ComSpec: join(SystemRoot, "System32", "cmd.exe"),
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: join(SystemRoot, "System32"),
    USERPROFILE: paths.userHome,
    HOME: paths.userHome,
    HOMEDRIVE,
    HOMEPATH,
    LOCALAPPDATA: paths.localAppData,
    APPDATA: paths.roamingAppData,
    TEMP: paths.tempDir,
    TMP: paths.tempDir,
    CODEX_HOME: paths.codexHome,
    CLAUDE_CONFIG_DIR: paths.claudeConfigDir,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0",
  };
  for (const key of ["PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"]) {
    if (typeof systemEnv[key] === "string" && systemEnv[key].trim()) {
      env[key] = systemEnv[key];
    }
  }
  const forbidden = [
    systemEnv.USERPROFILE,
    systemEnv.LOCALAPPDATA,
    systemEnv.APPDATA,
    systemEnv.TEMP,
    systemEnv.TMP,
  ]
    .filter((v) => typeof v === "string" && v.trim())
    .map(normalizeWinPath);
  for (const key of ["USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP"]) {
    const val = normalizeWinPath(env[key]);
    if (forbidden.includes(val)) {
      throw Error(`Isolated ${key} overlaps host environment`);
    }
  }
  return env;
}

/** Many accounts have a space or an accent in their name. A length pads the path to it. */
function programFolder(root, length) {
  const name = "Zoë's PC";
  if (!length) return join(root, name, "Synapse");
  const space = length - join(root, "Synapse").length - 1;
  if (space < name.length) {
    throw Error(
      `The temporary folder is too long for a program folder of ${length} characters: ${root}`,
    );
  }
  return join(root, name.padEnd(space, "x"), "Synapse");
}

export async function createIsolatedWorkspace({
  baseDir,
  systemEnv = process.env,
  prefix = "synapse-install-",
  homeLength,
} = {}) {
  let root;
  let verifyRoot;
  if (baseDir) {
    root = await mkdtemp(join(baseDir, prefix));
    verifyRoot = createOwnedDirIdentity(root);
  } else {
    const owned = await createOwnedDirectory(prefix);
    root = owned.path;
    verifyRoot = owned.verify;
  }
  if (WILDCARD_RE.test(root)) {
    throw Error(`Temporary rehearsal folder contains wildcards: ${root}`);
  }
  const userHome = join(root, "u");
  const localAppData = join(userHome, "AppData", "Local");
  const roamingAppData = join(userHome, "AppData", "Roaming");
  const codexHome = join(userHome, ".codex");
  const claudeConfigDir = join(userHome, ".claude");
  const tempDir = join(root, "t");
  const dataDir = join(root, "d");
  const runtimeDir = join(root, "r");
  const cudaDir = join(runtimeDir, "cuda");
  const webviewBase = join(root, "w");
  const clockDir = join(root, "c");
  const home = programFolder(root, homeLength);

  const dirs = [
    userHome,
    localAppData,
    roamingAppData,
    join(userHome, ".local", "bin"),
    join(localAppData, "agy", "bin"),
    join(roamingAppData, "npm"),
    join(roamingAppData, "fnm", "aliases", "default"),
    codexHome,
    claudeConfigDir,
    tempDir,
    dataDir,
    runtimeDir,
    cudaDir,
    webviewBase,
    clockDir,
  ];
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true });
  }

  const paths = {
    root,
    home,
    userHome,
    localAppData,
    roamingAppData,
    codexHome,
    claudeConfigDir,
    tempDir,
    dataDir,
    runtimeDir,
    cudaDir,
    webviewBase,
    clockDir,
  };
  const env = buildIsolatedEnv(paths, systemEnv);
  const createdProfiles = [];
  let profileSeq = 0;

  async function allocateBrowserProfile(label) {
    verifyRoot();
    const dir = join(webviewBase, `b-${++profileSeq}`);
    await mkdir(dir);
    const verify = createOwnedDirIdentity(dir);
    const record = {
      label: label || `launch-${profileSeq}`,
      dir,
      ebWebView: join(dir, "EBWebView"),
      portFile: join(dir, "EBWebView", "DevToolsActivePort"),
      verify,
      launched: false,
    };
    createdProfiles.push(record);
    return record;
  }

  return {
    ...paths,
    env,
    verifyRoot,
    createdProfiles,
    allocateBrowserProfile,
  };
}

export async function writeVerifiedConfig(workspace, clockExePath) {
  if (!isPathStrictlyInsideDir(clockExePath, workspace.clockDir)) {
    throw Error(
      "Clock stand-in must reside inside the isolated clock directory",
    );
  }
  const clockStat = lstatSync(clockExePath);
  if (
    !clockStat.isFile() ||
    clockStat.isSymbolicLink() ||
    clockStat.size <= 0
  ) {
    throw Error("Clock stand-in executable is missing or invalid");
  }
  const config = {
    data: workspace.dataDir,
    runtimes: { cuda: workspace.cudaDir },
    cli: {
      claude: clockExePath,
      codex: join(workspace.clockDir, "disabled-codex.exe"),
      antigravity: join(workspace.clockDir, "disabled-agy.exe"),
    },
  };
  const file = join(workspace.home, "synapse.json");
  await writeFile(file, JSON.stringify(config));
  return verifyConfig(workspace, clockExePath);
}

export async function verifyConfig(workspace, clockExePath) {
  const file = join(workspace.home, "synapse.json");
  let info;
  try {
    info = lstatSync(file);
  } catch {
    throw Error("Verified synapse.json is missing");
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw Error("Verified synapse.json is not a regular file");
  }
  const raw = await readFile(file, "utf8");
  let cfg;
  try {
    cfg = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw Error("Verified synapse.json contains invalid JSON");
  }
  if (
    !cfg ||
    typeof cfg !== "object" ||
    !isExactExecutablePath(cfg.data, workspace.dataDir) ||
    !isPathStrictlyInsideDir(cfg.data, workspace.root)
  ) {
    throw Error(
      "synapse.json data path does not match isolated data directory",
    );
  }
  if (
    !cfg.runtimes ||
    !isExactExecutablePath(cfg.runtimes.cuda, workspace.cudaDir) ||
    !isPathStrictlyInsideDir(cfg.runtimes.cuda, workspace.root)
  ) {
    throw Error("synapse.json CUDA runtime path is not isolated");
  }
  if (
    !cfg.cli ||
    !isExactExecutablePath(cfg.cli.claude, clockExePath) ||
    !isPathStrictlyInsideDir(cfg.cli.claude, workspace.clockDir)
  ) {
    throw Error(
      "synapse.json claude CLI does not match verified clock stand-in",
    );
  }
  let clockStat;
  try {
    clockStat = lstatSync(cfg.cli.claude);
  } catch {
    throw Error("Configured clock stand-in is missing on disk");
  }
  if (
    !clockStat.isFile() ||
    clockStat.isSymbolicLink() ||
    clockStat.size <= 0
  ) {
    throw Error("Configured clock stand-in is invalid on disk");
  }
  for (const name of ["codex", "antigravity"]) {
    const val = cfg.cli[name];
    if (!val || !isPathStrictlyInsideDir(val, workspace.clockDir)) {
      throw Error(
        `synapse.json ${name} override is missing or outside clock directory`,
      );
    }
    if (pathExistsIncludingSymlink(val)) {
      throw Error(`Disabled ${name} override unexpectedly exists on disk`);
    }
  }
  return cfg;
}

export function buildLockHelperSpec(
  workspace,
  targetPath,
  systemEnv = process.env,
) {
  const exe = windowsPowerShellPath(systemEnv);
  const args = [
    "-NoProfile",
    "-Command",
    "$ErrorActionPreference = 'Stop'; $f = [IO.File]::Open($env:NAME, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('open'); [Console]::Out.Flush(); Start-Sleep 60",
  ];
  return {
    exe,
    args,
    options: {
      label: "WorkerLock",
      env: {
        ...workspace.env,
        NAME: targetPath,
      },
    },
  };
}

export async function waitForLockReady(
  child,
  { expectedLine = "open", timeoutMs = 10_000 } = {},
) {
  const stderrChunks = [];
  let stdoutBuf = "";
  let onStdout;
  let onStderr;
  let onExit;
  let onError;

  const readyPromise = new Promise((resolveReady, rejectReady) => {
    const checkLines = () => {
      const parts = stdoutBuf.split(/\r?\n/);
      stdoutBuf = parts.pop();
      for (const raw of parts) {
        const line = raw.trim();
        if (!line) continue;
        if (line === expectedLine) {
          resolveReady();
          return;
        }
        rejectReady(
          Error(
            `Lock helper emitted unexpected output instead of ${expectedLine}: ${line}`,
          ),
        );
        return;
      }
    };

    onStdout = (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      checkLines();
    };
    onStderr = (chunk) => {
      stderrChunks.push(chunk.toString("utf8").trim());
    };
    onExit = (code, signal) => {
      const tail = stdoutBuf.trim();
      if (tail === expectedLine) {
        resolveReady();
        return;
      }
      const errText = stderrChunks.filter(Boolean).join(" | ");
      rejectReady(
        Error(
          `Lock helper exited before opening target (code=${code}, signal=${signal}${errText ? `, stderr=${errText}` : ""})`,
        ),
      );
    };
    onError = (err) => {
      rejectReady(Error(`Lock helper failed: ${err.message}`));
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
    }
  });

  try {
    await raceTimeout(
      readyPromise,
      timeoutMs,
      "Lock helper did not signal readiness",
    );
  } finally {
    if (onStdout) child.stdout?.off("data", onStdout);
    if (onStderr) child.stderr?.off("data", onStderr);
    if (onExit) child.off("exit", onExit);
    if (onError) child.off("error", onError);
  }
}

export function createScenarioGate() {
  let setupComplete = false;
  let suiteFailed = false;
  let failureReason = "";

  function assertActive(signal, action = "rehearsal operation") {
    if (signal?.aborted) {
      const reason = signal.reason;
      const detail =
        reason instanceof Error
          ? reason.message
          : typeof reason === "string" && reason
            ? reason
            : "cancelled";
      suiteFailed = true;
      if (!failureReason) failureReason = detail;
      throw Error(`Stopping ${action}: rehearsal cancellation (${detail})`);
    }
    if (suiteFailed) {
      throw Error(
        `Stopping ${action} after earlier failure${failureReason ? ` (${failureReason})` : ""}`,
      );
    }
  }

  return {
    get setupComplete() {
      return setupComplete;
    },
    get suiteFailed() {
      return suiteFailed;
    },
    get failureReason() {
      return failureReason;
    },
    markSetupComplete(signal) {
      assertActive(signal, "completing initial setup");
      setupComplete = true;
    },
    markFailed(reason = "") {
      suiteFailed = true;
      if (!failureReason && reason) failureReason = String(reason);
    },
    assertActive,
    assertRunnable(t, { needsSetup = true } = {}) {
      assertActive(t?.signal, "remaining rehearsal scenarios");
      if (needsSetup && !setupComplete) {
        throw Error(
          "Stopping because initial rehearsal setup did not complete",
        );
      }
    },
    async run(t, fn, { needsSetup = true } = {}) {
      this.assertRunnable(t, { needsSetup });
      const signal = t?.signal;
      let completed = false;
      const onAbort = () => {
        if (completed) return;
        const reason = signal?.reason;
        const detail =
          reason instanceof Error
            ? reason.message
            : typeof reason === "string" && reason
              ? reason
              : "cancelled or timed out";
        this.markFailed(detail);
      };
      if (signal?.addEventListener) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        if (signal?.aborted) {
          onAbort();
          throw Error("Rehearsal scenario was cancelled");
        }
        await fn(t);
        if (signal?.aborted) {
          onAbort();
          throw Error("Rehearsal scenario was cancelled");
        }
        completed = true;
      } catch (err) {
        this.markFailed(err?.message || String(err));
        throw err;
      } finally {
        if (signal?.removeEventListener) {
          signal.removeEventListener("abort", onAbort);
        }
      }
    },
  };
}

export function raceTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createProcessTracker({
  workspace,
  identity,
  ops,
  gate = null,
}) {
  const sessions = [];
  const trackedChildren = [];
  const forcedInterventions = [];
  const escapedRecords = new Map();
  let updateTriggered = false;
  let capturedRestart = null;
  let restartProofError = null;
  let runAsUserEnvLoss = false;
  let runAsUserNotes = [];

  async function startHidden(
    commandLine,
    {
      label = "Hidden",
      env = workspace.env,
      startTimeoutMs = 15_000,
      closeTimeoutMs = 4000,
      pages,
      onPage,
    } = {},
  ) {
    if (gate) {
      gate.assertActive(null, `starting ${label}`);
    }
    const token = randomBytes(8).toString("hex");
    const helper = ops.spawnHidden(commandLine, { env, token, pages });
    const rl = createInterface({ input: helper.stdout });
    const pending = new Map();
    const stderrTail = [];
    let nextId = 1;
    let startedResolve;
    let startedReject;
    let exitResolve;
    let helperExitResolve;
    let started = false;
    let exited = false;
    let exitCode = null;
    let rootPid = null;
    let creationTime = null;
    let imagePath = null;
    let helperExited = false;
    let helperExitCode = null;
    let helperExitSignal = null;
    let helperSpawnError = null;
    let verifiedClosed = false;
    let containedClosed = false;
    let forcedTermination = false;
    let forcedReason = null;
    let closePromise;
    let closeError = null;
    let startupError = null;

    const startedPromise = new Promise((res, rej) => {
      startedResolve = res;
      startedReject = rej;
    });
    const exitPromise = new Promise((res) => {
      exitResolve = res;
    });
    const helperExitPromise = new Promise((res) => {
      helperExitResolve = res;
    });

    helper.stderr?.on("data", (chunk) => {
      stderrTail.push(chunk.toString("utf8").trim());
      if (stderrTail.length > 10) stderrTail.shift();
    });

    const failPending = (reason) => {
      for (const resolveReq of pending.values()) {
        resolveReq({ ok: false, error: reason });
      }
      pending.clear();
    };

    rl.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id != null && pending.has(msg.id)) {
        const cb = pending.get(msg.id);
        pending.delete(msg.id);
        cb(msg);
        return;
      }
      if (msg.token !== token) return;
      if (msg.event === "started") {
        started = true;
        rootPid = msg.pid;
        creationTime = msg.creationTime;
        imagePath = msg.imagePath;
        if (msg.jobAssigned !== true) {
          startedReject(Error(`${label}: job assignment unconfirmed`));
        } else {
          startedResolve(msg);
        }
      } else if (msg.event === "page") {
        onPage?.(msg.texts);
      } else if (msg.event === "exited") {
        exited = true;
        exitCode = msg.code;
        exitResolve(msg.code);
      } else if (msg.event === "error") {
        if (!started) startedReject(Error(`${label}: ${msg.error}`));
      }
    });

    rl.once("close", () => {
      failPending(
        helperExited
          ? `helper exited (${helperExitCode ?? "null"}, signal=${helperExitSignal ?? "none"})`
          : "helper stdout closed",
      );
      if (!started) {
        startedReject(
          Error(
            `${label} helper closed before start: ${stderrTail.join(" | ") || "no output"}`,
          ),
        );
      }
    });

    helper.once("error", (err) => {
      helperSpawnError = err.message;
      helperExited = true;
      helperExitResolve();
      failPending(err.message);
      if (!started) startedReject(err);
    });
    helper.once("exit", (code, signal) => {
      helperExited = true;
      helperExitCode = code;
      helperExitSignal = signal ?? null;
      helperExitResolve();
      if (!started) {
        startedReject(
          Error(
            `${label} helper exited ${code}: ${stderrTail.join(" | ") || "no output"}`,
          ),
        );
      }
    });

    const call = (cmd, extra = {}, timeoutMs = 5000) => {
      if (helperExited) {
        return Promise.resolve({ ok: false, error: "helper exited" });
      }
      return new Promise((resolveReq) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          resolveReq({ ok: false, error: `${cmd} timed out` });
        }, timeoutMs);
        pending.set(id, (reply) => {
          clearTimeout(timer);
          resolveReq(reply);
        });
        try {
          helper.stdin.write(
            Buffer.from(
              JSON.stringify({ id, token, cmd, ...extra }) + "\n",
              "utf8",
            ),
          );
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          resolveReq({ ok: false, error: err.message });
        }
      });
    };

    const recordForced = (reason) => {
      if (!forcedTermination) {
        forcedTermination = true;
        forcedReason = reason || "forced termination";
        forcedInterventions.push({ label, reason: forcedReason });
      }
    };

    const session = {
      label,
      get pid() {
        return rootPid;
      },
      get creationTime() {
        return creationTime;
      },
      get imagePath() {
        return imagePath;
      },
      get exited() {
        return exited;
      },
      get exitCode() {
        return exitCode;
      },
      get verifiedClosed() {
        return verifiedClosed;
      },
      get containedClosed() {
        return containedClosed;
      },
      get forcedTermination() {
        return forcedTermination;
      },
      get forcedReason() {
        return forcedReason;
      },
      get closeCalled() {
        return Boolean(closePromise);
      },
      get closeError() {
        return closeError;
      },
      get startupError() {
        return startupError;
      },
      markVerifiedClosed() {
        if (forcedTermination) {
          throw Error(
            `${label}: cannot mark session naturally verified after forced termination`,
          );
        }
        verifiedClosed = true;
      },
      markContainedClosed() {
        containedClosed = true;
      },
      waitExit(timeoutMs = 60_000) {
        if (exited) return Promise.resolve(exitCode);
        return raceTimeout(
          exitPromise,
          timeoutMs,
          `${label} did not exit within ${timeoutMs}ms`,
        );
      },
      status(timeoutMs = 5000) {
        return call("status", {}, timeoutMs);
      },
      captureRestart(expectedImagePath, notBeforeMs, timeoutMs = 5000) {
        return call(
          "capture_restart",
          { expectedImagePath, notBeforeMs },
          timeoutMs,
        );
      },
      waitCaptured(pid, creationTime, timeoutMs = 8000) {
        return call(
          "wait_captured",
          { pid, creationTime, timeoutMs },
          timeoutMs + 2000,
        );
      },
      async terminate(timeoutMs = 8000, reason = "forced termination") {
        // Record intervention synchronously before awaiting so throws or later active=0 cannot erase it.
        recordForced(reason);
        const res = await call("terminate", { timeoutMs }, timeoutMs + 2000);
        if (res?.rootExited) {
          exited = true;
          if (res.exitCode != null) exitCode = res.exitCode;
          exitResolve(exitCode);
        }
        return res;
      },
      /** Closes the window as its own button would. */
      async closeWindow(timeoutMs = 5000) {
        const res = await call("close_windows", {}, timeoutMs);
        if (res?.ok !== true)
          throw Error(`${label} has no window to close (${res?.error || 0})`);
      },
      /** Ends the program on purpose, as a crash or a power cut would. */
      async interrupt(timeoutMs = 8000) {
        const res = await call("terminate", { timeoutMs }, timeoutMs + 2000);
        if (
          res?.ok !== true ||
          res.rootExited !== true ||
          res.activeProcesses !== 0
        ) {
          recordForced(`${label} could not be interrupted`);
          throw Error(
            `${label} could not be interrupted (rootExited=${res?.rootExited}, active=${res?.activeProcesses}, error=${res?.error || "none"})`,
          );
        }
        exited = true;
        exitCode = res.exitCode;
        exitResolve(exitCode);
        containedClosed = true;
        await session.close();
        return exitCode;
      },
      close() {
        return (closePromise ??= closeHelper());
      },
    };

    async function closeHelper() {
      const problems = [];
      try {
        if (helperSpawnError) {
          problems.push(`helper error: ${helperSpawnError}`);
        } else if (helperExited) {
          problems.push(
            `helper exited before close acknowledgement (code=${helperExitCode}, signal=${helperExitSignal})`,
          );
        } else {
          const closeReply = await call(
            "close",
            {},
            Math.min(3000, closeTimeoutMs),
          );
          if (
            !closeReply ||
            closeReply.ok !== true ||
            closeReply.closing !== true ||
            closeReply.token !== token
          ) {
            problems.push(
              `close not acknowledged (ok=${closeReply?.ok}, closing=${closeReply?.closing}, error=${closeReply?.error || "none"})`,
            );
          }
          try {
            helper.stdin?.end();
          } catch {}
          let exitTimedOut = false;
          try {
            await raceTimeout(
              helperExitPromise,
              closeTimeoutMs,
              `${label} helper did not exit`,
            );
          } catch {
            exitTimedOut = true;
            try {
              helper.kill?.();
            } catch {}
            try {
              await raceTimeout(
                helperExitPromise,
                Math.min(2000, closeTimeoutMs),
                `${label} helper did not exit after kill`,
              );
              problems.push("helper timed out closing and required kill");
            } catch {
              problems.push("helper did not exit within timeout");
            }
          }
          if (!exitTimedOut) {
            if (helperSpawnError) {
              problems.push(`helper error: ${helperSpawnError}`);
            } else if (helperExitCode !== 0 || helperExitSignal !== null) {
              problems.push(
                `helper exited abnormally (code=${helperExitCode}, signal=${helperExitSignal})`,
              );
            }
          }
        }
      } finally {
        rl.close();
      }
      if (problems.length > 0) {
        closeError = `${label}: ${problems.join("; ")}`;
        throw Error(closeError);
      }
    }

    // Register before awaiting startup so timeouts cannot leak a live helper outside cleanup.
    sessions.push(session);

    try {
      await raceTimeout(
        startedPromise,
        startTimeoutMs,
        `${label} failed to start within ${startTimeoutMs}ms`,
      );
    } catch (err) {
      startupError = err.message;
      const term = await session
        .terminate(8000, `${label} startup failed: ${err.message}`)
        .catch(() => null);
      if (
        term?.ok === true &&
        term.rootExited === true &&
        term.activeProcesses === 0
      ) {
        session.markContainedClosed();
      }
      try {
        await session.close();
      } catch {
        // closeError is retained on session for teardown.
      }
      throw err;
    }

    return session;
  }

  async function spawnHelper(
    exe,
    args,
    { label = "Helper", env = workspace.env, readyTimeoutMs = 10_000 } = {},
  ) {
    if (gate) {
      gate.assertActive(null, `spawning ${label}`);
    }
    const child = ops.spawnTracked(exe, args, { label, env });
    const entry = {
      label,
      child,
      retired: false,
      jobClosed: false,
      closeError: null,
    };
    trackedChildren.push(entry);

    if (child.ready) {
      try {
        const info = await raceTimeout(
          child.ready,
          readyTimeoutMs,
          `${label} launcher failed to become ready`,
        );
        if (info && info.spawned === false) {
          throw Error(
            `${label} failed to spawn: ${info.err || info.error?.message || "unknown"}`,
          );
        }
      } catch (err) {
        entry.closeError = `${label} startup failed: ${err.message}`;
        try {
          if (child.job?.terminate) {
            await child.job.terminate();
          } else {
            child.kill?.();
          }
        } catch {}
        if (child.job?.close && !entry.jobClosed) {
          entry.jobClosed = true;
          try {
            await child.job.close();
          } catch (closeErr) {
            entry.closeError = `${entry.closeError}; close failed: ${closeErr.message}`;
          }
        }
        throw err;
      }
    }
    return child;
  }

  async function terminateHelper(child, timeoutMs = 5000) {
    const entry = trackedChildren.find((item) => item.child === child);
    if (entry?.retired) return;

    let failure = null;
    try {
      if (child.job?.terminate) {
        const termOk = await child.job.terminate();
        if (termOk === false) {
          failure = Error("Tracked helper job terminate returned false");
        }
      } else {
        child.kill?.();
      }
      await raceTimeout(
        new Promise((r) =>
          child.exitCode !== null || child.signalCode !== null
            ? r()
            : child.once("exit", () => r()),
        ),
        timeoutMs,
        "Tracked helper did not exit after terminate",
      );
      if (child.job?.active) {
        const info = await child.job.active();
        if (!info?.ok || info.active !== 0) {
          throw Error(
            `Tracked helper job did not empty (active=${info?.active ?? "unknown"})`,
          );
        }
      }
    } catch (err) {
      failure = err;
    } finally {
      if (child.job?.close && !entry?.jobClosed) {
        if (entry) entry.jobClosed = true;
        try {
          await child.job.close();
        } catch (closeErr) {
          if (!failure) failure = closeErr;
        }
      }
    }

    if (failure) {
      if (entry) entry.closeError = failure.message;
      throw failure;
    }
    if (entry) entry.retired = true;
  }

  function markUpdateTriggered() {
    gate?.assertActive(null, "triggering update");
    updateTriggered = true;
  }

  async function captureUpdateRestart({
    session,
    knownLocalIdDir,
    profile,
    notBeforeMs,
    timeoutMs = 5000,
    pollMs = 150,
  }) {
    updateTriggered = true;
    const homeExe = join(workspace.home, "synapse.exe");

    if (!Number.isFinite(notBeforeMs) || notBeforeMs <= 0) {
      restartProofError =
        "Missing valid notBeforeMs update trigger timestamp for restart proof";
      throw Error(restartProofError);
    }

    if (profile) {
      try {
        if (!profile.verify()) {
          restartProofError =
            "Private browser profile disappeared before update restart proof";
          throw Error(restartProofError);
        }
      } catch (err) {
        if (err.message === restartProofError) throw err;
        restartProofError = `Private browser profile verification failed (${err.message})`;
        throw Error(restartProofError);
      }
      if (
        !isPathStrictlyInsideDir(profile.portFile, workspace.webviewBase) ||
        !existsSync(profile.portFile)
      ) {
        restartProofError =
          "Missing private DevToolsActivePort evidence after update restart";
        throw Error(restartProofError);
      }
    }

    if (knownLocalIdDir && (await ops.pathExists(knownLocalIdDir))) {
      try {
        const entries = await readdir(knownLocalIdDir);
        if (entries.length > 0) {
          runAsUserEnvLoss = true;
          runAsUserNotes.push(
            `Known Folder ${identity.identifier} received ${entries.length} entry(s) after update`,
          );
          restartProofError =
            "Update restart wrote into Known Folder (private environment lost)";
          throw Error(restartProofError);
        }
      } catch (err) {
        if (err.message === restartProofError) throw err;
        restartProofError = `Unable to verify Known Folder isolation after update (${err.message})`;
        throw Error(restartProofError);
      }
    }

    const deadline = Date.now() + timeoutMs;
    let lastReply = null;
    while (true) {
      lastReply = await session.captureRestart(homeExe, notBeforeMs, 3000);
      if (lastReply?.ok && lastReply.found) {
        const ctMs = filetimeToUnixMs(lastReply.creationTime);
        const origCtBig =
          session.creationTime && /^\d+$/.test(String(session.creationTime))
            ? BigInt(String(session.creationTime))
            : null;
        const candCtBig =
          lastReply.creationTime && /^\d+$/.test(String(lastReply.creationTime))
            ? BigInt(String(lastReply.creationTime))
            : null;
        const distinctIdentity =
          lastReply.pid !== session.pid ||
          String(lastReply.creationTime) !== String(session.creationTime);
        if (
          lastReply.inJob !== true ||
          lastReply.handleInJobVerified !== true ||
          lastReply.distinctFromOriginal !== true ||
          !distinctIdentity ||
          !lastReply.pid ||
          !lastReply.creationTime ||
          ctMs === null ||
          ctMs < notBeforeMs ||
          (origCtBig !== null && candCtBig !== null && candCtBig < origCtBig) ||
          !isExactExecutablePath(lastReply.imagePath, homeExe)
        ) {
          restartProofError =
            "Captured update restart failed held-handle job membership, post-trigger timestamp, or exact identity proof";
          throw Error(restartProofError);
        }
        capturedRestart = {
          session,
          pid: lastReply.pid,
          creationTime: String(lastReply.creationTime),
          creationTimeMs: ctMs,
          imagePath: lastReply.imagePath,
          confirmedExited: false,
        };
        return capturedRestart;
      }
      if (lastReply && lastReply.ok === false) {
        restartProofError = `In-job restart capture failed: ${lastReply.error || "unknown"}`;
        throw Error(restartProofError);
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }

    const escaped = await discoverEscapedRestart({
      notBeforeMs,
      knownLocalIdDir,
    });
    restartProofError = escaped.roots.length
      ? `Restarted synapse.exe escaped non-breakaway job (escapedRoots=${escaped.roots.length}, envLoss=${escaped.runAsUserEnvLoss})`
      : "Missing update restart: no distinct post-trigger installed synapse.exe observed in held non-breakaway job";
    throw Error(restartProofError);
  }

  async function confirmCapturedRestartExited(timeoutMs = 8000) {
    if (!capturedRestart) {
      return ["Update restart was never captured in the held job"];
    }
    if (capturedRestart.confirmedExited) return [];
    if (capturedRestart.session.forcedTermination) {
      return [
        `Update session ${capturedRestart.session.label} required forced termination`,
      ];
    }
    const res = await capturedRestart.session.waitCaptured(
      capturedRestart.pid,
      capturedRestart.creationTime,
      timeoutMs,
    );
    if (!res?.ok || res.exited !== true) {
      return [
        `Captured update restart pid=${capturedRestart.pid} did not exit on held handle (${res?.error || "still running"})`,
      ];
    }
    if (res.rootExited !== true) {
      return ["Original pre-update app root exit was not confirmed"];
    }
    if (res.activeProcesses !== 0) {
      return [
        `Update job still has ${res.activeProcesses} active process(es) (browser/children not closed)`,
      ];
    }
    capturedRestart.confirmedExited = true;
    capturedRestart.session.markVerifiedClosed();
    try {
      await capturedRestart.session.close();
    } catch (err) {
      return [`Update helper close failed: ${err.message}`];
    }
    return [];
  }

  function recordEscapedProcess(proc, kind) {
    const key = `${proc.pid}:${proc.creationTime || "unknown"}:${kind}`;
    if (!escapedRecords.has(key)) {
      escapedRecords.set(key, {
        pid: proc.pid,
        creationTime: proc.creationTime,
        executablePath: proc.executablePath,
        kind,
      });
    }
  }

  async function confirmEscapedExited() {
    if (escapedRecords.size > 0) {
      return [
        `Out-of-job process(es) detected outside non-breakaway job (count=${escapedRecords.size}); preserving profiles without /DELETEAPPDATA`,
      ];
    }
    return [];
  }

  async function discoverEscapedRestart({
    notBeforeMs = 0,
    knownLocalIdDir,
  } = {}) {
    const all = await ops.queryProcesses();
    const homeExe = join(workspace.home, "synapse.exe");
    const knownPids = new Set();
    const uncertaintyErrors = [];
    for (const s of sessions) {
      if (!s.verifiedClosed && !s.containedClosed && !s.closeCalled) {
        const st = await s.status(3000);
        if (st?.ok && Array.isArray(st.processes)) {
          for (const m of st.processes) knownPids.add(m.pid);
        }
      }
      if (s.pid) knownPids.add(s.pid);
    }

    const roots = [];
    for (const p of all) {
      if (p.pid <= 0 || knownPids.has(p.pid)) continue;
      if (!isExactExecutablePath(p.executablePath, homeExe)) continue;
      if (!p.creationTime) {
        uncertaintyErrors.push(
          `Out-of-job synapse.exe pid=${p.pid} lacks creation time; retaining without terminating`,
        );
        continue;
      }
      if (notBeforeMs > 0 && Number(p.creationTimeMs || 0) < notBeforeMs) {
        uncertaintyErrors.push(
          `Pre-trigger synapse.exe pid=${p.pid} observed in rehearsal install folder; retaining without terminating`,
        );
        continue;
      }
      roots.push(p);
      recordEscapedProcess(p, "restarted-app");
    }

    const treePids = new Map(roots.map((r) => [r.pid, r]));
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of all) {
        if (treePids.has(p.pid) || knownPids.has(p.pid)) continue;
        const parent = treePids.get(p.parentPid);
        if (!parent) continue;
        if (!p.creationTime) {
          uncertaintyErrors.push(
            `Out-of-job descendant pid=${p.pid} lacks creation time; retaining without terminating`,
          );
          continue;
        }
        if (
          Number(p.creationTimeMs || 0) < Number(parent.creationTimeMs || 0)
        ) {
          uncertaintyErrors.push(
            `Ambiguous ancestry: pid=${p.pid} predates parent pid=${parent.pid}; retaining without terminating`,
          );
          continue;
        }
        treePids.set(p.pid, p);
        recordEscapedProcess(p, "restarted-descendant");
        grew = true;
      }
    }

    const webviews = [];
    for (const p of all) {
      if (knownPids.has(p.pid)) continue;
      const udd = extractUserDataDirArg(p.commandLine);
      if (!udd) continue;
      const inPrivate = isPathStrictlyInsideDir(udd, workspace.webviewBase);
      const inKnown =
        knownLocalIdDir && isPathStrictlyInsideDir(udd, knownLocalIdDir);
      if (inPrivate || inKnown) {
        if (inKnown) {
          runAsUserEnvLoss = true;
          runAsUserNotes.push(
            `Observed process pid=${p.pid} referencing Known Folder ${identity.identifier}`,
          );
        }
        webviews.push(p);
        recordEscapedProcess(p, "observed-user-data-dir");
      }
    }

    return {
      roots,
      descendants: [...treePids.values()].filter((p) => !roots.includes(p)),
      webviews,
      runAsUserEnvLoss,
      uncertaintyErrors,
    };
  }

  async function verifyAndStopOwned({
    terminateMs = 8000,
    knownLocalIdDir,
    restartNotBeforeMs = 0,
  } = {}) {
    const errors = [];
    const forcedSet = new Set(forcedInterventions.map((item) => item.label));

    if (updateTriggered) {
      if (!capturedRestart) {
        errors.push(
          restartProofError ||
            "Missing update restart proof: restarted synapse.exe was not captured inside the held job",
        );
      } else if (!capturedRestart.confirmedExited) {
        const waitErrs = await confirmCapturedRestartExited(terminateMs);
        errors.push(...waitErrs);
      }
    }

    for (const session of sessions) {
      if (session.startupError) {
        errors.push(`${session.label}: ${session.startupError}`);
      }
      if (session.forcedTermination) {
        forcedSet.add(session.label);
      }
      if (session.closeCalled) {
        try {
          await session.close();
        } catch (err) {
          errors.push(err.message);
        }
      }
      if (session.verifiedClosed || session.containedClosed) continue;
      if (session.closeCalled) {
        errors.push(
          `${session.label}: session closed without positive zero-active confirmation`,
        );
        continue;
      }
      try {
        const st = await session.status(3000);
        if (!st?.ok) {
          errors.push(
            `${session.label}: status unavailable (${st?.error || "unknown"})`,
          );
          forcedSet.add(session.label);
          const term = await session.terminate(
            terminateMs,
            `${session.label} status unavailable during teardown`,
          );
          if (
            term?.ok === true &&
            term.rootExited === true &&
            term.activeProcesses === 0
          ) {
            session.markContainedClosed();
          } else {
            errors.push(
              `${session.label}: terminate unconfirmed (rootExited=${term?.rootExited}, active=${term?.activeProcesses})`,
            );
          }
        } else if (st.rootExited !== true || st.activeProcesses !== 0) {
          forcedSet.add(session.label);
          const term = await session.terminate(
            terminateMs,
            `${session.label} lingered into teardown (rootExited=${st.rootExited}, active=${st.activeProcesses})`,
          );
          if (
            term?.ok !== true ||
            term.rootExited !== true ||
            term.activeProcesses !== 0
          ) {
            errors.push(
              `${session.label}: terminate unconfirmed (rootExited=${term?.rootExited}, active=${term?.activeProcesses})`,
            );
          } else {
            session.markContainedClosed();
          }
        } else if (session.forcedTermination) {
          session.markContainedClosed();
        } else {
          session.markVerifiedClosed();
        }
      } catch (err) {
        errors.push(`${session.label}: ${err.message}`);
      } finally {
        try {
          await session.close();
        } catch (closeErr) {
          errors.push(closeErr.message);
        }
      }
    }

    for (const entry of trackedChildren) {
      if (entry.retired) continue;
      if (entry.closeError) {
        errors.push(`${entry.label}: ${entry.closeError}`);
        continue;
      }
      if (entry.jobClosed) {
        errors.push(
          `${entry.label}: helper job closed without verified zero active`,
        );
        continue;
      }
      const { label, child } = entry;
      try {
        if (child.exitCode === null && child.signalCode === null) {
          await terminateHelper(child, terminateMs);
        } else if (child.job?.active) {
          const info = await child.job.active();
          if (!info?.ok || info.active !== 0) {
            await terminateHelper(child, terminateMs);
          } else {
            entry.jobClosed = true;
            await child.job.close();
            entry.retired = true;
          }
        } else {
          entry.retired = true;
        }
      } catch (err) {
        errors.push(`${label}: ${err.message}`);
      }
    }

    try {
      const discovered = await discoverEscapedRestart({
        notBeforeMs: restartNotBeforeMs,
        knownLocalIdDir,
      });
      if (discovered.uncertaintyErrors.length) {
        errors.push(...discovered.uncertaintyErrors);
      }
    } catch (err) {
      errors.push(`Escaped process discovery failed: ${err.message}`);
    }

    if (escapedRecords.size > 0) {
      errors.push(
        `Out-of-job process(es) detected outside non-breakaway job (count=${escapedRecords.size}); preserving profiles without /DELETEAPPDATA`,
      );
    }

    try {
      const remaining = await ops.queryProcesses();
      for (const p of remaining) {
        const inHome = isPathStrictlyInsideDir(
          p.executablePath,
          workspace.home,
        );
        const inRoot = isPathStrictlyInsideDir(
          p.executablePath,
          workspace.root,
        );
        const udd = extractUserDataDirArg(p.commandLine);
        const uddPrivate =
          udd && isPathStrictlyInsideDir(udd, workspace.webviewBase);
        const uddKnown =
          udd &&
          knownLocalIdDir &&
          isPathStrictlyInsideDir(udd, knownLocalIdDir);
        if (uddKnown) {
          runAsUserEnvLoss = true;
          runAsUserNotes.push(
            `Residual process pid=${p.pid} references Known Folder ${identity.identifier}`,
          );
        }
        if (inHome || inRoot || uddPrivate || uddKnown) {
          errors.push(
            `Residual observed process still running: pid=${p.pid} name=${p.name || "unknown"}`,
          );
        }
      }
    } catch (err) {
      errors.push(`Residual process verification failed: ${err.message}`);
    }

    const forcedSessions = [...forcedSet];
    return {
      ok: errors.length === 0 && forcedSessions.length === 0,
      errors: [
        ...errors,
        ...forcedSessions.map(
          (name) => `${name}: required forced stop and cannot pass cleanly`,
        ),
      ],
      forcedSessions,
      forcedInterventions: [...forcedInterventions],
      runAsUserEnvLoss,
      runAsUserNotes: [...runAsUserNotes],
      escapedCount: escapedRecords.size,
    };
  }

  return {
    sessions,
    trackedChildren,
    forcedInterventions,
    escapedRecords,
    get updateTriggered() {
      return updateTriggered;
    },
    get capturedRestart() {
      return capturedRestart;
    },
    startHidden,
    spawnHelper,
    terminateHelper,
    markUpdateTriggered,
    captureUpdateRestart,
    confirmCapturedRestartExited,
    recordEscapedProcess,
    confirmEscapedExited,
    discoverEscapedRestart,
    verifyAndStopOwned,
  };
}

/** The status once nothing runs any more, or the last one when the time is up. */
async function settled(session, settleTimeoutMs, statusTimeoutMs) {
  const deadline = Date.now() + settleTimeoutMs;
  for (;;) {
    const st = await session.status(statusTimeoutMs);
    if (st?.ok !== true || !st.activeProcesses || Date.now() >= deadline)
      return st;
    await new Promise((r) => setTimeout(r, 200));
  }
}

export async function finishHiddenCommand(
  tracker,
  env,
  line,
  {
    label = "Installer",
    timeoutMs = 120_000,
    // An uninstaller that Windows starts ends at once and goes on in a copy of itself.
    settleTimeoutMs = 0,
    statusTimeoutMs = 5000,
    terminateTimeoutMs = 8000,
    startTimeoutMs = 15_000,
    closeTimeoutMs = 4000,
    pages,
    onPage,
  } = {},
) {
  const session = await tracker.startHidden(line, {
    label,
    env,
    startTimeoutMs,
    closeTimeoutMs,
    pages,
    onPage,
  });
  let code;
  let failure = null;
  let terminateAttempted = false;
  try {
    code = await session.waitExit(timeoutMs);
    const st = await settled(session, settleTimeoutMs, statusTimeoutMs);
    if (
      st?.ok === true &&
      st.rootExited === true &&
      st.activeProcesses === 0 &&
      !session.forcedTermination
    ) {
      session.markVerifiedClosed();
    } else {
      terminateAttempted = true;
      const term = await session.terminate(
        terminateTimeoutMs,
        `${label} did not close cleanly (statusOk=${st?.ok}, rootExited=${st?.rootExited}, active=${st?.activeProcesses})`,
      );
      if (
        term?.ok === true &&
        term.rootExited === true &&
        term.activeProcesses === 0
      ) {
        session.markContainedClosed();
      }
      failure = Error(
        `${label} required forced stop after exit (code=${code}, statusOk=${st?.ok}, rootExited=${st?.rootExited}, active=${st?.activeProcesses}, termOk=${term?.ok}, termActive=${term?.activeProcesses})`,
      );
    }
  } catch (err) {
    failure = err;
    if (
      !terminateAttempted &&
      !session.verifiedClosed &&
      !session.containedClosed
    ) {
      terminateAttempted = true;
      const term = await session
        .terminate(
          terminateTimeoutMs,
          `${label} failed or timed out: ${err.message}`,
        )
        .catch(() => null);
      if (
        term?.ok === true &&
        term.rootExited === true &&
        term.activeProcesses === 0
      ) {
        session.markContainedClosed();
      }
    }
  } finally {
    try {
      await session.close();
    } catch (closeErr) {
      if (!failure) failure = closeErr;
    }
  }
  if (failure) throw failure;
  return code;
}

export async function exitManagedApp({
  app,
  session,
  label,
  waitTimeoutMs = 8000,
  // The browser of the window ends a moment after the app.
  settleTimeoutMs = 8000,
  statusTimeoutMs = 3000,
  terminateTimeoutMs = 8000,
}) {
  let failure = null;
  let terminateAttempted = false;
  try {
    await session.closeWindow();
    await session.waitExit(waitTimeoutMs);
    app.leave();
    const st = await settled(session, settleTimeoutMs, statusTimeoutMs);
    if (
      st?.ok === true &&
      st.rootExited === true &&
      st.activeProcesses === 0 &&
      !session.forcedTermination
    ) {
      session.markVerifiedClosed();
    } else {
      terminateAttempted = true;
      const term = await session.terminate(
        terminateTimeoutMs,
        `Owned app ${label} left active or unverified processes after exit (statusOk=${st?.ok}, rootExited=${st?.rootExited}, active=${st?.activeProcesses})`,
      );
      if (
        term?.ok === true &&
        term.rootExited === true &&
        term.activeProcesses === 0
      ) {
        session.markContainedClosed();
      }
      failure = Error(
        `Owned app ${label} required forced stop after exit (statusOk=${st?.ok}, rootExited=${st?.rootExited}, active=${st?.activeProcesses}, termOk=${term?.ok}, termActive=${term?.activeProcesses})`,
      );
    }
  } catch (err) {
    failure = err;
    if (
      !terminateAttempted &&
      !session.verifiedClosed &&
      !session.containedClosed
    ) {
      terminateAttempted = true;
      const term = await session
        .terminate(
          terminateTimeoutMs,
          `Owned app ${label} did not shut down cleanly: ${err.message}`,
        )
        .catch(() => null);
      if (
        term?.ok === true &&
        term.rootExited === true &&
        term.activeProcesses === 0
      ) {
        session.markContainedClosed();
      }
    }
  } finally {
    try {
      await session.close();
    } catch (closeErr) {
      if (!failure) failure = closeErr;
    }
  }
  if (failure) throw failure;
}

export async function launchManagedApp({
  tracker,
  workspace,
  clockExe,
  label,
  attach,
  gate = null,
  verifyConfigFn = verifyConfig,
  waitTimeoutMs = 8000,
  // The browser of the window ends a moment after the app.
  settleTimeoutMs = 8000,
  statusTimeoutMs = 3000,
  terminateTimeoutMs = 8000,
}) {
  if (gate) {
    gate.assertActive(null, `launching App(${label})`);
  }
  await verifyConfigFn(workspace, clockExe);
  const profileRecord = await workspace.allocateBrowserProfile(label);
  const childEnv = {
    ...workspace.env,
    WEBVIEW2_USER_DATA_FOLDER: profileRecord.dir,
  };
  const session = await tracker.startHidden(
    `"${join(workspace.home, "synapse.exe")}"`,
    { label: `App(${label})`, env: childEnv },
  );
  profileRecord.launched = true;
  let app;
  try {
    app = await attach(profileRecord, 30);
  } catch (err) {
    const term = await session
      .terminate(
        terminateTimeoutMs,
        `App(${label}) attach failed: ${err.message}`,
      )
      .catch(() => null);
    if (
      term?.ok === true &&
      term.rootExited === true &&
      term.activeProcesses === 0
    ) {
      session.markContainedClosed();
    }
    try {
      await session.close();
    } catch {
      // closeError is retained on session for teardown.
    }
    throw err;
  }
  app.profile = profileRecord;
  app.session = session;
  app.exit = () =>
    exitManagedApp({
      app,
      session,
      label,
      waitTimeoutMs,
      settleTimeoutMs,
      statusTimeoutMs,
      terminateTimeoutMs,
    });
  return app;
}

export async function inspectCreatedProfiles({
  workspace,
  knownLocalIdDir,
  knownRoamingIdDir,
  ops,
}) {
  const errors = [];
  let inspectedCount = 0;
  let knownFolderProfileFound = false;

  for (const profile of workspace.createdProfiles) {
    try {
      if (!profile.verify()) {
        errors.push(
          `${profile.label}: profile folder missing before inspection`,
        );
        continue;
      }
    } catch (err) {
      errors.push(`${profile.label}: ${err.message}`);
      continue;
    }

    try {
      await ops.checkDirQuiescent(profile.dir);
    } catch (err) {
      errors.push(`${profile.label}: folder not quiescent (${err.message})`);
      continue;
    }

    if (!profile.launched) {
      try {
        const entries = await readdir(profile.dir);
        if (entries.length > 0) {
          errors.push(
            `${profile.label}: unexpected files in unused browser profile (${entries.length})`,
          );
        }
      } catch (err) {
        errors.push(
          `${profile.label}: unused profile unreadable (${err.message})`,
        );
      }
      continue;
    }

    try {
      const ebStat = lstatSync(profile.ebWebView);
      if (!ebStat.isDirectory() || ebStat.isSymbolicLink()) {
        errors.push(`${profile.label}: EBWebView is not a regular directory`);
        continue;
      }
    } catch {
      errors.push(
        `${profile.label}: EBWebView missing for launched browser profile`,
      );
      continue;
    }

    try {
      await ops.assertProfileSignedOut(profile.ebWebView, {
        requireEvidence: true,
      });
      if (!profile.verify()) {
        errors.push(`${profile.label}: folder disappeared during inspection`);
        continue;
      }
      inspectedCount++;
    } catch (err) {
      errors.push(`${profile.label}: ${err.message}`);
    }
  }

  for (const [label, dir] of [
    ["localKnownFolder", knownLocalIdDir],
    ["roamingKnownFolder", knownRoamingIdDir],
  ]) {
    if (!dir || !(await ops.pathExists(dir))) continue;
    try {
      const info = lstatSync(dir);
      if (info.isSymbolicLink()) {
        knownFolderProfileFound = true;
        errors.push(
          `${label}: unexpected symlink at rehearsal identifier path`,
        );
        continue;
      }
      const entries = await readdir(dir);
      if (entries.length > 0) {
        knownFolderProfileFound = true;
        const hasEb = entries.includes("EBWebView");
        const hasBrowserFiles =
          hasEb ||
          entries.includes("Local State") ||
          entries.includes("Default");
        if (hasBrowserFiles) {
          const target = hasEb ? join(dir, "EBWebView") : dir;
          try {
            await ops.assertProfileSignedOut(target, { requireEvidence: true });
          } catch (err) {
            errors.push(
              `${label} unexpected profile failed sign-out: ${err.message}`,
            );
          }
        }
        errors.push(
          `${label}: unexpected files in Known Folder (${entries.length}); refusing /DELETEAPPDATA`,
        );
      }
    } catch (err) {
      knownFolderProfileFound = true;
      errors.push(`${label}: unable to inspect Known Folder (${err.message})`);
    }
  }

  return {
    ok: errors.length === 0 && !knownFolderProfileFound,
    errors,
    inspectedCount,
    knownFolderProfileFound,
  };
}

export async function verifyAndCleanup({
  workspace,
  identity,
  tracker,
  server,
  setupComplete,
  suiteFailed,
  uninstalled = false,
  restartNotBeforeMs = 0,
  ops,
}) {
  if (server) {
    try {
      server.close();
      server.closeAllConnections?.();
    } catch {}
  }

  const reasons = [];
  let knownTargets = null;
  try {
    const folders = await ops.getKnownFolders();
    knownTargets = knownFolderTargets(identity, folders);
  } catch (err) {
    reasons.push(`Known Folder resolution failed: ${err.message}`);
  }

  const shutdown = await tracker.verifyAndStopOwned({
    knownLocalIdDir: knownTargets?.localId,
    restartNotBeforeMs,
  });
  if (!shutdown.ok) reasons.push(...shutdown.errors);
  if (shutdown.runAsUserEnvLoss) {
    reasons.push(...shutdown.runAsUserNotes);
  }

  let rootOwned = false;
  try {
    rootOwned = workspace.verifyRoot();
    if (!rootOwned) reasons.push("Owned test root missing before cleanup");
  } catch (err) {
    reasons.push(`Owned test root verification failed: ${err.message}`);
  }

  const profiles = await inspectCreatedProfiles({
    workspace,
    knownLocalIdDir: knownTargets?.localId,
    knownRoamingIdDir: knownTargets?.roamingId,
    ops,
  });
  if (!profiles.ok) reasons.push(...profiles.errors);

  if (!setupComplete) reasons.push("Partial setup: retaining workspace");
  if (suiteFailed) reasons.push("Test failure occurred: retaining workspace");

  if (reasons.length > 0 || !rootOwned) {
    return {
      cleaned: false,
      retained: true,
      reasons,
      shutdown,
      profiles,
    };
  }

  const uninstaller = join(workspace.home, "uninstall.exe");
  if (uninstalled) {
    const left = pathExistsIncludingSymlink(uninstaller)
      ? "The uninstaller is still there after the last scenario"
      : await assertPostUninstallClean(identity, ops).then(
          () => null,
          (err) => `Post-uninstall verification failed: ${err.message}`,
        );
    if (left) {
      return {
        cleaned: false,
        retained: true,
        reasons: [left],
        shutdown,
        profiles,
      };
    }
    await ops.removeTree(workspace.root, { verify: workspace.verifyRoot });
    return { cleaned: true, retained: false, reasons: [], shutdown, profiles };
  }
  if (!pathExistsIncludingSymlink(uninstaller)) {
    return {
      cleaned: false,
      retained: true,
      reasons: ["Expected final uninstaller missing before teardown"],
      shutdown,
      profiles,
    };
  }

  const homeInfo = lstatSync(workspace.home);
  const uninstInfo = lstatSync(uninstaller);
  if (
    !homeInfo.isDirectory() ||
    homeInfo.isSymbolicLink() ||
    !uninstInfo.isFile() ||
    uninstInfo.isSymbolicLink()
  ) {
    return {
      cleaned: false,
      retained: true,
      reasons: ["Install folder or uninstaller is not a regular owned path"],
      shutdown,
      profiles,
    };
  }

  let uninst;
  try {
    uninst = await tracker.startHidden(
      `"${uninstaller}" /S /DELETEAPPDATA _?=${workspace.home}`,
      { label: "TeardownUninstall", env: workspace.env },
    );
  } catch (err) {
    return {
      cleaned: false,
      retained: true,
      reasons: [`Teardown uninstall failed to start: ${err.message}`],
      shutdown,
      profiles,
    };
  }

  let code = null;
  let st = null;
  let uninstFailure = null;
  try {
    code = await uninst.waitExit(60_000);
    st = await uninst.status(5000);
    if (
      code === 0 &&
      st?.ok === true &&
      st.rootExited === true &&
      st.activeProcesses === 0 &&
      !uninst.forcedTermination
    ) {
      uninst.markVerifiedClosed();
    } else {
      uninstFailure = `Teardown uninstall failed or unverified (code=${code}, active=${st?.activeProcesses})`;
      if (!st?.ok || st.rootExited !== true || st.activeProcesses !== 0) {
        const term = await uninst
          .terminate(8000, uninstFailure)
          .catch(() => null);
        if (
          term?.ok === true &&
          term.rootExited === true &&
          term.activeProcesses === 0
        ) {
          uninst.markContainedClosed();
        }
      }
    }
  } catch (err) {
    uninstFailure = `Teardown uninstall timed out or failed: ${err.message}`;
    const term = await uninst.terminate(8000, uninstFailure).catch(() => null);
    if (
      term?.ok === true &&
      term.rootExited === true &&
      term.activeProcesses === 0
    ) {
      uninst.markContainedClosed();
    }
  } finally {
    try {
      await uninst.close();
    } catch (closeErr) {
      if (!uninstFailure) {
        uninstFailure = `Teardown uninstall close failed: ${closeErr.message}`;
      }
    }
  }

  if (uninstFailure) {
    return {
      cleaned: false,
      retained: true,
      reasons: [uninstFailure],
      shutdown,
      profiles,
    };
  }

  try {
    await assertPostUninstallClean(identity, ops);
  } catch (err) {
    return {
      cleaned: false,
      retained: true,
      reasons: [`Post-uninstall verification failed: ${err.message}`],
      shutdown,
      profiles,
    };
  }

  await ops.removeTree(workspace.root, { verify: workspace.verifyRoot });
  return {
    cleaned: true,
    retained: false,
    reasons: [],
    shutdown,
    profiles,
  };
}
