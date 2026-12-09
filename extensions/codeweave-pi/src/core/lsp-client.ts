import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import os from "node:os";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface LspDiagnostic {
  range?: { start?: { line: number; character: number }; end?: { line: number; character: number } };
  severity?: number;
  code?: string | number;
  source?: string;
  message?: string;
  relatedInformation?: unknown[];
}

export type DiagnosticsResult = LspDiagnostic[] & { inconclusive?: boolean };
export interface ServerGroup { id: string; files: string[]; }
export interface ConfiguredServer { id: string; name: string; extensions: string[]; root: (filePath: string) => Promise<string | undefined>; }

export type LspLifecycle = "turn-scoped" | "idle-pooled";

export interface ServerCommandSpec {
  command: string;
  args: string[];
  lifecycle?: LspLifecycle;
  skipWatchdog?: boolean;
  buildArgs?: (ctx: { root: string; pid: number }) => string[];
  env?: (ctx: { root: string; pid: number }) => Record<string, string | undefined>;
  isEligible?: (ctx: { root: string; workspaceRoot?: string }) => boolean;
}

export interface ServerLaunchPlan {
  command: string;
  bin: string;
  args: string[];
  lifecycle: LspLifecycle;
  useWatchdog: boolean;
  envOverrides?: Record<string, string | undefined>;
}

export interface ServerSpec {
  id: string;
  name: string;
  extensions: string[];
  commands: ServerCommandSpec[];
  rootMarkers: string[];
  excludeMarkers?: string[];
  languageIdFor: (ext: string) => string;
  preferLocalNodeBin?: boolean;
}

export interface TouchFileOptions {
  diagnostics?: string;
  maxClientWaitMs?: number;
  maxDiagnosticsWaitMs?: number;
  settleMs?: number;
  signal?: AbortSignal;
}

export interface WarmQueryOptions { root?: string; signal?: AbortSignal; timeoutMs?: number; }

const STDERR_MAX_BYTES = 4096;
export const MAX_JSONRPC_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_OPEN_DOCS = 64;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_DIAG_TIMEOUT_MS = 15_000;
const DEFAULT_WARM_QUERY_TIMEOUT_MS = 2_000;
const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_CONCURRENT_SERVERS = 3;
const PUSH_ERROR_SETTLE_MS = 35;
const PUSH_EMPTY_OPEN_SETTLE_MS = 450;
const PUSH_EMPTY_CHANGE_SETTLE_MS = 250;
const PUSH_CLEAN_CHANGE_SETTLE_MS = 750;
const HEADER_SEP_CRLF = Buffer.from("\r\n\r\n", "ascii");
const HEADER_SEP_LF = Buffer.from("\n\n", "ascii");

// POSIX process-group watchdog: spawns the LSP server with inherited stdio inside the
// watchdog's own detached process group, polls parent liveness every 500ms, and sends
// SIGKILL to the full process group (-pgid) the instant the parent dies (even on SIGKILL).
const LSP_WATCHDOG_SCRIPT = [
  `const { spawn } = require("node:child_process");`,
  `const parentPid = Number(process.argv[1]);`,
  `const bin = process.argv[2];`,
  `const args = process.argv.slice(3);`,
  `const childEnv = { ...process.env };`,
  `if (Object.prototype.hasOwnProperty.call(childEnv, "JEITO_LSP_ORIG_NODE_OPTIONS")) {`,
  `  childEnv.NODE_OPTIONS = childEnv.JEITO_LSP_ORIG_NODE_OPTIONS;`,
  `  delete childEnv.JEITO_LSP_ORIG_NODE_OPTIONS;`,
  `} else {`,
  `  delete childEnv.NODE_OPTIONS;`,
  `}`,
  `const child = spawn(bin, args, { stdio: "inherit", detached: false, env: childEnv });`,
  `let done = false;`,
  `const killGroup = (sig) => {`,
  `  try { if (child.pid) process.kill(child.pid, sig); } catch {}`,
  `  try { process.kill(-process.pid, sig); } catch {}`,
  `};`,
  `const parentDead = () => {`,
  `  if (process.ppid !== parentPid) return true;`,
  `  try { process.kill(parentPid, 0); return false; } catch (e) { return Boolean(e && e.code === "ESRCH"); }`,
  `};`,
  `const timer = setInterval(() => {`,
  `  if (!done && parentDead()) { done = true; clearInterval(timer); killGroup("SIGKILL"); process.exit(1); }`,
  `}, 500);`,
  `timer.unref();`,
  `process.on("SIGTERM", () => { try { if (child.pid) child.kill("SIGTERM"); } catch {} });`,
  `process.on("SIGINT", () => { try { if (child.pid) child.kill("SIGINT"); } catch {} });`,
  `child.on("error", (err) => {`,
  `  done = true; clearInterval(timer);`,
  `  process.stderr.write("LSP spawn error: " + (err && err.message ? err.message : String(err)) + "\\n");`,
  `  process.exit(127);`,
  `});`,
  `child.on("exit", (code, sig) => {`,
  `  done = true; clearInterval(timer);`,
  `  if (sig) { process.removeAllListeners(sig); try { process.kill(process.pid, sig); } catch {} process.exit(128); }`,
  `  process.exit(code ?? 0);`,
  `});`,
].join("\n");

function resolveIdleTimeoutMs(): number {
  const raw = process.env.JEITO_LSP_IDLE_MS;
  if (raw === undefined || raw === "") return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_IDLE_TIMEOUT_MS;
}

function resolveMaxConcurrentServers(): number {
  const raw = process.env.JEITO_LSP_MAX_SERVERS;
  if (raw === undefined || raw === "") return DEFAULT_MAX_CONCURRENT_SERVERS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : DEFAULT_MAX_CONCURRENT_SERVERS;
}

function stripJsonc(text: string): string {
  const noComments = text.replace(
    /"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    match => (match.startsWith("\"") ? match : ""),
  );
  return noComments.replace(/,\s*([}\]])/g, "$1");
}

function isTs7LspCompatible(root: string): boolean {
  const visited = new Set<string>();
  const initial = join(root, "tsconfig.json");
  if (!existsSync(initial)) return false;
  const queue: string[] = [initial];
  while (queue.length > 0 && visited.size < 16) {
    const cur = queue.shift()!;
    if (visited.has(cur) || !existsSync(cur)) continue;
    visited.add(cur);
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(stripJsonc(readFileSync(cur, "utf8")));
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== "object") return false;
    const co = parsed.compilerOptions && typeof parsed.compilerOptions === "object" ? parsed.compilerOptions : {};
    if (typeof co.baseUrl === "string" && co.baseUrl.trim() !== "") return false;
    const mr = typeof co.moduleResolution === "string" ? co.moduleResolution.toLowerCase() : "";
    if (mr === "node" || mr === "node10" || mr === "classic") return false;
    const tgt = typeof co.target === "string" ? co.target.toLowerCase() : "";
    if (tgt === "es3" || tgt === "es5") return false;
    if (Array.isArray(co.plugins) && co.plugins.length > 0) return false;
    if (typeof parsed.extends === "string" && parsed.extends.startsWith(".")) {
      const next = resolve(dirname(cur), parsed.extends);
      const resolvedExtends = existsSync(next) ? next : existsSync(`${next}.json`) ? `${next}.json` : "";
      if (!resolvedExtends) return false;
      queue.push(resolvedExtends);
    }
    if (Array.isArray(parsed.references)) {
      for (const ref of parsed.references) {
        const refPath = typeof ref?.path === "string" ? ref.path.trim() : "";
        if (!refPath) continue;
        const base = resolve(dirname(cur), refPath);
        const refConfig = existsSync(base) && statSync(base).isFile()
          ? base
          : existsSync(join(base, "tsconfig.json"))
            ? join(base, "tsconfig.json")
            : existsSync(`${base}.json`)
              ? `${base}.json`
              : "";
        if (refConfig) queue.push(refConfig);
      }
    }
  }
  return true;
}

function killProcessTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child signal if process group is unavailable (e.g. ESRCH).
    }
  }
  try { child.kill(signal); } catch {}
}
export const BUILTIN_SERVERS: ServerSpec[] = [
  {
    id: "typescript",
    name: "TypeScript Language Server",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    commands: [
      {
        command: "tsrs",
        args: ["--lsp", "-stdio"],
        lifecycle: "turn-scoped",
        skipWatchdog: true,
        buildArgs: ({ pid }) => ["--lsp", "-stdio", "-clientProcessId", String(pid)],
        env: () => ({
          MIMALLOC_PURGE_DELAY: process.env.MIMALLOC_PURGE_DELAY ?? "0",
          RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? "2",
        }),
        isEligible: ({ root }) => process.env.JEITO_DISABLE_TSRS_LSP !== "1" && isTs7LspCompatible(root),
      },
      { command: "typescript-language-server", args: ["--stdio"], lifecycle: "idle-pooled" },
    ],
    rootMarkers: ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "tsconfig.json", "jsconfig.json", "package.json"],
    excludeMarkers: ["deno.json", "deno.jsonc"],
    preferLocalNodeBin: true,
    languageIdFor: ext => (ext === ".tsx" ? "typescriptreact" : ext === ".jsx" ? "javascriptreact" : ext === ".js" || ext === ".mjs" || ext === ".cjs" ? "javascript" : "typescript"),
  },
  {
    id: "rust",
    name: "rust-analyzer",
    extensions: [".rs"],
    commands: [
      {
        command: "rust-analyzer",
        args: [],
        lifecycle: "idle-pooled",
        env: () => ({
          RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? "2",
          CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "2",
        }),
      },
    ],
    rootMarkers: ["Cargo.toml"],
    languageIdFor: () => "rust",
  },
  {
    id: "python",
    name: "Python Language Server",
    extensions: [".py", ".pyi"],
    commands: [
      {
        command: "ty",
        args: ["server"],
        lifecycle: "turn-scoped",
        skipWatchdog: true,
        env: ({ root }) => {
          const lexicalVenv = existsSync(join(root, ".venv")) ? join(root, ".venv") : undefined;
          return {
            MIMALLOC_PURGE_DELAY: process.env.MIMALLOC_PURGE_DELAY ?? "0",
            RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? "2",
            ...(lexicalVenv && !process.env.VIRTUAL_ENV ? { VIRTUAL_ENV: lexicalVenv } : {}),
          };
        },
        isEligible: ({ root }) => process.env.JEITO_DISABLE_TY_LSP !== "1" && !existsSync(join(root, "pyrightconfig.json")),
      },
      {
        command: "pyrefly",
        args: ["lsp"],
        lifecycle: "turn-scoped",
        skipWatchdog: true,
        env: () => ({ RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS ?? "2" }),
        isEligible: ({ root }) => process.env.JEITO_DISABLE_PYREFLY_LSP !== "1" && !existsSync(join(root, "pyrightconfig.json")),
      },
      { command: "pyright-langserver", args: ["--stdio"], lifecycle: "idle-pooled" },
      { command: "pylsp", args: [], lifecycle: "idle-pooled" },
    ],
    rootMarkers: ["pyproject.toml", "pyrightconfig.json", "setup.py", "setup.cfg", "requirements.txt", ".venv"],
    languageIdFor: () => "python",
  },
  {
    id: "go",
    name: "gopls",
    extensions: [".go"],
    commands: [
      {
        command: "gopls",
        args: [],
        lifecycle: "idle-pooled",
        env: () => ({
          GOMEMLIMIT: process.env.GOMEMLIMIT ?? "1024MiB",
          GOMAXPROCS: process.env.GOMAXPROCS ?? "2",
        }),
      },
    ],
    rootMarkers: ["go.work", "go.mod"],
    languageIdFor: () => "go",
  },
  {
    id: "clangd",
    name: "clangd",
    extensions: [".c", ".h", ".cpp", ".hpp", ".cc", ".cxx"],
    commands: [{ command: "clangd", args: ["--background-index=false", "-j=2"], lifecycle: "idle-pooled" }],
    rootMarkers: ["compile_commands.json", "CMakeLists.txt", "Makefile", ".clangd", "meson.build"],
    languageIdFor: ext => (ext === ".c" ? "c" : "cpp"),
  },
  {
    id: "java",
    name: "Eclipse JDTLS",
    extensions: [".java"],
    commands: [{ command: "jdtls", args: [] }],
    rootMarkers: ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"],
    languageIdFor: () => "java",
  },
  {
    id: "kotlin",
    name: "Kotlin Language Server",
    extensions: [".kt", ".kts"],
    commands: [{ command: "kotlin-language-server", args: [] }],
    rootMarkers: ["build.gradle.kts", "build.gradle", "settings.gradle.kts", "pom.xml"],
    languageIdFor: () => "kotlin",
  },
  {
    id: "ruby",
    name: "Ruby LSP",
    extensions: [".rb"],
    commands: [{ command: "ruby-lsp", args: [] }],
    rootMarkers: ["Gemfile", ".ruby-version", "Rakefile"],
    languageIdFor: () => "ruby",
  },
  {
    id: "php",
    name: "Intelephense",
    extensions: [".php"],
    commands: [{ command: "intelephense", args: ["--stdio"] }],
    rootMarkers: ["composer.json", "phpunit.xml"],
    languageIdFor: () => "php",
  },
  {
    id: "swift",
    name: "sourcekit-lsp",
    extensions: [".swift"],
    commands: [{ command: "sourcekit-lsp", args: [] }],
    rootMarkers: ["Package.swift", ".xcodeproj"],
    languageIdFor: () => "swift",
  },
  {
    id: "zig",
    name: "zls",
    extensions: [".zig"],
    commands: [{ command: "zls", args: [], lifecycle: "turn-scoped", skipWatchdog: true }],
    rootMarkers: ["build.zig", "build.zig.zon"],
    languageIdFor: () => "zig",
  },
  {
    id: "lua",
    name: "Lua Language Server",
    extensions: [".lua"],
    commands: [{ command: "lua-language-server", args: [] }],
    rootMarkers: [".luarc.json", ".luarc.jsonc", ".stylua.toml", "init.lua"],
    languageIdFor: () => "lua",
  },
  {
    id: "elixir",
    name: "ElixirLS",
    extensions: [".ex", ".exs"],
    commands: [{ command: "elixir-ls", args: [] }],
    rootMarkers: ["mix.exs"],
    languageIdFor: () => "elixir",
  },
  {
    id: "csharp",
    name: "csharp-ls",
    extensions: [".cs"],
    commands: [{ command: "csharp-ls", args: [] }],
    rootMarkers: ["global.json", "Directory.Build.props", "NuGet.Config"],
    languageIdFor: () => "csharp",
  },
];

const LANG_ALIASES: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "typescript", jsx: "typescript", typescript: "typescript", javascript: "typescript",
  rs: "rust", rust: "rust", py: "python", pyi: "python", python: "python", go: "go", golang: "go",
  c: "clangd", h: "clangd", cpp: "clangd", hpp: "clangd", cc: "clangd", cxx: "clangd", clangd: "clangd",
  java: "java", kt: "kotlin", kts: "kotlin", kotlin: "kotlin",
  rb: "ruby", ruby: "ruby", php: "php", swift: "swift", zig: "zig",
  lua: "lua", ex: "elixir", exs: "elixir", elixir: "elixir", cs: "csharp", csharp: "csharp",
};

const liveConnections = new Set<LspConnection>();
let processExitHookInstalled = false;

function registerLiveConnection(conn: LspConnection): void {
  liveConnections.add(conn);
  if (processExitHookInstalled) return;
  processExitHookInstalled = true;
  process.once("exit", () => {
    for (const c of liveConnections) c.forceKillSync();
  });
}

function abortError(message = "LSP operation aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function canonicalPath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function isExecutable(filePath: string): boolean {
  try { accessSync(filePath, fsConstants.X_OK); return true; } catch { return false; }
}

function isInside(child: string, parent: string): boolean {
  const c = canonicalPath(child);
  const p = canonicalPath(parent);
  return c === p || c.startsWith(p.endsWith("/") ? p : `${p}/`);
}

function normalizeUri(uri: string): string {
  try { return pathToFileURL(canonicalPath(fileURLToPath(uri))).href; } catch { return uri; }
}

function fileToUri(filePath: string): string {
  return pathToFileURL(canonicalPath(filePath)).href;
}

function resolveLocalNodeBin(command: string, root: string, workspaceRoot: string | undefined): string | undefined {
  if (command.includes("/") || command.includes("\\")) return undefined;
  let cur = canonicalPath(root);
  const stop = workspaceRoot && isInside(cur, workspaceRoot) ? canonicalPath(workspaceRoot) : undefined;
  for (let depth = 0; depth < 24; depth++) {
    const localBin = join(cur, "node_modules", ".bin", command);
    if (isExecutable(localBin)) return localBin;
    if (stop && cur === stop) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

function resolveBinary(command: string, root: string, workspaceRoot: string | undefined, preferLocalNodeBin?: boolean): string | undefined {
  if (command.includes("/") || command.includes("\\")) return isExecutable(command) ? command : undefined;
  if (preferLocalNodeBin) {
    const localBin = resolveLocalNodeBin(command, root, workspaceRoot);
    if (localBin) return localBin;
  }
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  const localUserBin = join(os.homedir(), ".local", "bin", command);
  if (isExecutable(localUserBin)) return localUserBin;
  return undefined;
}

export function resolveServerLaunchPlan(
  spec: ServerSpec,
  root: string,
  workspaceRoot?: string,
  pid = process.pid,
): ServerLaunchPlan | undefined {
  for (const c of spec.commands) {
    if (c.isEligible && !c.isEligible({ root, workspaceRoot })) continue;
    const bin = resolveBinary(c.command, root, workspaceRoot, spec.preferLocalNodeBin);
    if (!bin) continue;
    return {
      command: c.command,
      bin,
      args: c.buildArgs ? c.buildArgs({ root, pid }) : c.args,
      lifecycle: c.lifecycle ?? "idle-pooled",
      useWatchdog: process.platform !== "win32" && c.skipWatchdog !== true,
      envOverrides: c.env ? c.env({ root, pid }) : undefined,
    };
  }
  return undefined;
}

const JS_TS_EXPLICIT_WORKSPACE_FILES = [
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
];
function hasPackageJsonWorkspaces(dir: string): boolean {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { workspaces?: unknown };
    if (!parsed || typeof parsed !== "object") return false;
    if (Array.isArray(parsed.workspaces)) return parsed.workspaces.length > 0;
    return Boolean(parsed.workspaces && typeof parsed.workspaces === "object");
  } catch {
    return false;
  }
}

function hasCargoWorkspace(dir: string): boolean {
  const cargoPath = join(dir, "Cargo.toml");
  if (!existsSync(cargoPath)) return false;
  try {
    return /^\s*\[workspace\]/m.test(readFileSync(cargoPath, "utf8"));
  } catch {
    return false;
  }
}

function hasWorkspaceRootMarker(dir: string, spec: ServerSpec): boolean {
  const isJsTs = spec.id === "typescript" || spec.rootMarkers.includes("package.json") || spec.rootMarkers.includes("tsconfig.json");
  if (isJsTs) {
    if (JS_TS_EXPLICIT_WORKSPACE_FILES.some(m => existsSync(join(dir, m)))) return true;
    if (hasPackageJsonWorkspaces(dir)) return true;
  }
  const isRust = spec.id === "rust" || spec.rootMarkers.includes("Cargo.toml");
  if (isRust && hasCargoWorkspace(dir)) return true;
  const isGo = spec.id === "go" || spec.rootMarkers.includes("go.work") || spec.rootMarkers.includes("go.mod");
  if (isGo && existsSync(join(dir, "go.work"))) return true;
  return false;
}

function findProjectRoot(filePath: string, spec: ServerSpec, workspaceRoot: string | undefined): string | undefined {
  const startDir = dirname(resolve(filePath));
  const bounded = Boolean(workspaceRoot && isInside(startDir, workspaceRoot));
  const stopCanon = bounded ? canonicalPath(workspaceRoot!) : undefined;
  const avoidDirs = new Set([canonicalPath(os.tmpdir()), canonicalPath(os.homedir()), "/"]);
  let nearestRoot: string | undefined;
  let nearestGitRoot: string | undefined;
  let outermostWorkspaceRoot: string | undefined;
  let cur = startDir;
  for (let depth = 0; depth < 64; depth++) {
    const curCanon = canonicalPath(cur);
    if (!bounded && cur !== startDir && avoidDirs.has(curCanon)) break;
    if (spec.excludeMarkers?.some(m => existsSync(join(cur, m)))) return undefined;
    if (!nearestRoot && spec.rootMarkers.some(m => existsSync(join(cur, m)))) {
      nearestRoot = cur;
    }
    if (hasWorkspaceRootMarker(cur, spec)) {
      outermostWorkspaceRoot = cur;
    }
    const hasGit = existsSync(join(cur, ".git"));
    if (!nearestGitRoot && hasGit) {
      nearestGitRoot = cur;
    }
    if (stopCanon && curCanon === stopCanon) break;
    if (!bounded && hasGit) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (outermostWorkspaceRoot && nearestRoot && outermostWorkspaceRoot !== nearestRoot) {
    const nearestCanResolve = spec.commands.some(c => Boolean(resolveBinary(c.command, nearestRoot!, workspaceRoot, spec.preferLocalNodeBin)));
    const outerCanResolve = spec.commands.some(c => Boolean(resolveBinary(c.command, outermostWorkspaceRoot!, workspaceRoot, spec.preferLocalNodeBin)));
    if (nearestCanResolve && !outerCanResolve) return nearestRoot;

    if (spec.preferLocalNodeBin) {
      const nearestHasLocalBin = spec.commands.some(c => Boolean(resolveLocalNodeBin(c.command, nearestRoot!, outermostWorkspaceRoot)));
      const outerHasLocalBin = spec.commands.some(c => !c.command.includes("/") && !c.command.includes("\\") && isExecutable(join(outermostWorkspaceRoot!, "node_modules", ".bin", c.command)));
      if (nearestHasLocalBin && !outerHasLocalBin) return nearestRoot;
    }

    const isJsTs = spec.id === "typescript" || spec.rootMarkers.includes("package.json") || spec.rootMarkers.includes("tsconfig.json");
    if (isJsTs) {
      const subHasTs = existsSync(join(nearestRoot, "node_modules", "typescript")) || existsSync(join(nearestRoot, "node_modules", ".bin", "typescript-language-server"));
      const rootHasTs = existsSync(join(outermostWorkspaceRoot, "node_modules", "typescript")) || existsSync(join(outermostWorkspaceRoot, "node_modules", ".bin", "typescript-language-server"));
      if (subHasTs && !rootHasTs) return nearestRoot;
    }
  }
  return outermostWorkspaceRoot ?? nearestRoot ?? nearestGitRoot ?? stopCanon ?? startDir;
}

function hasNodeModulesInHierarchy(filePath: string, projectRoot: string, workspaceRoot: string | undefined): boolean {
  const startDir = canonicalPath(dirname(resolve(filePath)));
  const rootCanon = canonicalPath(projectRoot);
  const wsCanon = workspaceRoot ? canonicalPath(workspaceRoot) : undefined;
  const stopCanon = wsCanon && isInside(startDir, wsCanon)
    ? wsCanon
    : isInside(startDir, rootCanon)
      ? rootCanon
      : undefined;
  const avoidDirs = new Set([canonicalPath(os.tmpdir()), canonicalPath(os.homedir()), "/"]);
  let cur = startDir;
  for (let depth = 0; depth < 64; depth++) {
    if (!stopCanon && cur !== startDir && avoidDirs.has(cur)) break;
    if (existsSync(join(cur, "node_modules"))) return true;
    if (stopCanon && cur === stopCanon) break;
    if (!stopCanon && existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return existsSync(join(rootCanon, "node_modules"));
}

const ZERO_NM_EXTERNAL_TS_CODES = new Set<number>([
  2688, // Cannot find type definition file for '...'
  2580, // Cannot find name '...'. Do you need to install type definitions for node?
  2591, // Cannot find name '...'. Do you need to install type definitions for node? Try `npm i --save-dev @types/node`
  2584, // Cannot find name 'console'. Do you need to change your target library?
  2318, // Cannot find global type '...'
]);

const ZERO_NM_NODE_AMBIENT_GLOBALS = new Set<string>([
  "process", "Buffer", "require", "module", "exports",
  "__dirname", "__filename", "global",
  "setImmediate", "clearImmediate", "NodeJS", "console",
]);

const TS2307_MODULE_RE = /^Cannot find module\s+['"]([^'"]+)['"]/;
const TS2304_NAME_RE = /^Cannot find name\s+['"]([^'"]+)['"]/;

function isZeroNodeModulesExternalEnvDiagnostic(d: LspDiagnostic): boolean {
  const numCode = typeof d.code === "number"
    ? d.code
    : typeof d.code === "string" && /^\d+$/.test(d.code)
      ? Number(d.code)
      : undefined;
  if (numCode === undefined) return false;
  if (ZERO_NM_EXTERNAL_TS_CODES.has(numCode)) return true;
  const msg = String(d.message ?? "");
  if (numCode === 2307) {
    const m = TS2307_MODULE_RE.exec(msg);
    if (!m) return false;
    const spec = m[1]!;
    // NEVER filter relative or absolute local import failures — only bare external/builtin package specifiers.
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) return false;
    return true;
  }
  if (numCode === 2304) {
    const m = TS2304_NAME_RE.exec(msg);
    if (!m) return false;
    return ZERO_NM_NODE_AMBIENT_GLOBALS.has(m[1]!);
  }
  return false;
}

export function filterZeroNodeModulesTsDiagnostics(diagnostics: DiagnosticsResult): DiagnosticsResult {
  const filtered = diagnostics.filter(d => !isZeroNodeModulesExternalEnvDiagnostic(d)) as DiagnosticsResult;
  if (diagnostics.inconclusive === true) filtered.inconclusive = true;
  return filtered;
}

/** Framed JSON-RPC 2.0 Content-Length parser operating strictly on UTF-8 byte buffers. */
export class JsonRpcFrameParser {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxBytes: number;

  constructor(maxBytes = MAX_JSONRPC_FRAME_BYTES) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer): unknown[] {
    if (this.buffer.length + chunk.length > this.maxBytes * 2) {
      this.buffer = Buffer.alloc(0);
      throw new Error(`LSP JSON-RPC buffer exceeded safety cap (${this.maxBytes} bytes).`);
    }
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    while (this.buffer.length > 0) {
      let sepIdx = this.buffer.indexOf(HEADER_SEP_CRLF);
      let sepLen = 4;
      if (sepIdx < 0) { sepIdx = this.buffer.indexOf(HEADER_SEP_LF); sepLen = 2; }
      if (sepIdx < 0) {
        if (this.buffer.length > this.maxBytes) {
          this.buffer = Buffer.alloc(0);
          throw new Error(`LSP JSON-RPC header/junk buffer exceeded safety cap (${this.maxBytes} bytes).`);
        }
        break;
      }
      if (sepIdx > this.maxBytes) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`LSP JSON-RPC header exceeded safety cap (${this.maxBytes} bytes).`);
      }
      const headerText = this.buffer.subarray(0, sepIdx).toString("ascii");
      const match = /^content-length:\s*(\d+)\s*$/im.exec(headerText);
      const contentLength = match ? Number(match[1]) : -1;
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
        this.buffer = this.buffer.subarray(sepIdx + sepLen);
        continue;
      }
      if (contentLength > this.maxBytes) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`LSP JSON-RPC Content-Length ${contentLength} exceeds safety cap (${this.maxBytes} bytes).`);
      }
      const bodyStart = sepIdx + sepLen;
      const bodyEnd = bodyStart + contentLength;
      if (this.buffer.length < bodyEnd) break;
      const payload = this.buffer.subarray(bodyStart, bodyEnd).toString("utf8");
      this.buffer = this.buffer.subarray(bodyEnd);
      try { messages.push(JSON.parse(payload)); } catch { /* ignore malformed frame */ }
    }
    return messages;
  }
}

export function encodeJsonRpcMessage(message: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

interface OpenDoc {
  uri: string;
  version: number;
  lastText: string;
  lastUsed: number;
  lastDiagVersion?: number;
  lastDiagSeq?: number;
  diagnostics?: LspDiagnostic[];
  needsPostBatchCheck?: boolean;
}
interface PendingRpc { resolve: (value: any) => void; reject: (error: Error) => void; cleanup: () => void; }
interface DiagWaiter { expectedVersion: number; onDiagnostics: (diagnostics: LspDiagnostic[], version?: number) => void; }

export interface LspConnectionLifecycleOptions {
  idleTimeoutMs?: number;
  onIdleEvict?: (conn: LspConnection) => void;
  onClosed?: (conn: LspConnection) => void;
  onOperationDone?: (conn: LspConnection) => void;
}

export class LspConnection {
  readonly spec: ServerSpec;
  readonly root: string;
  private readonly workspaceRoot: string | undefined;
  private readonly maxOpenDocs: number;
  private readonly idleTimeoutMs: number;
  private readonly onIdleEvict?: (conn: LspConnection) => void;
  private readonly onClosed?: (conn: LspConnection) => void;
  private readonly onOperationDone?: (conn: LspConnection) => void;
  private inFlightOps = 0;
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly parser = new JsonRpcFrameParser();
  private stderrBuf: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly openDocs = new Map<string, OpenDoc>();
  private readonly diagWaiters = new Map<string, Set<DiagWaiter>>();
  private readonly uriSyncChain = new Map<string, Promise<void>>();
  private changeSeq = 0;
  private capabilities: Record<string, any> = {};
  private pullUnsupported = false;
  private initPromise: Promise<void> | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private lastActivityAt = Date.now();
  private _initialized = false;
  private closed = false;
  private closing = false;
  private closedNotified = false;
  private exitError: Error | undefined;
  private _lifecycle: LspLifecycle = "idle-pooled";

  get lifecycle(): LspLifecycle {
    return this._lifecycle;
  }

  constructor(
    spec: ServerSpec,
    root: string,
    workspaceRoot?: string,
    maxOpenDocs = DEFAULT_MAX_OPEN_DOCS,
    lifecycle?: LspConnectionLifecycleOptions,
  ) {
    this.spec = spec;
    this.root = canonicalPath(root);
    this.workspaceRoot = workspaceRoot;
    this.maxOpenDocs = Math.max(1, maxOpenDocs);
    this.idleTimeoutMs = lifecycle?.idleTimeoutMs ?? resolveIdleTimeoutMs();
    this.onIdleEvict = lifecycle?.onIdleEvict;
    this.onClosed = lifecycle?.onClosed;
    this.onOperationDone = lifecycle?.onOperationDone;
  }

  get initialized(): boolean { return this._initialized && !this.closed && !this.closing; }
  get alive(): boolean { return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && !this.closed); }
  get isClosedOrClosing(): boolean { return this.closed || this.closing; }
  get lastUsedAt(): number { return this.lastActivityAt; }
  get activeRequests(): number { return this.inFlightOps + this.pending.size + this.uriSyncChain.size; }
  get isBusy(): boolean {
    return this.inFlightOps > 0 || this.pending.size > 0 || this.uriSyncChain.size > 0 || Boolean(this.initPromise && !this._initialized);
  }
  get pid(): number | undefined { return this.child?.pid; }
  getStderr(): string { return this.stderrBuf.toString("utf8").trim(); }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private resetIdleTimer(): void {
    this.lastActivityAt = Date.now();
    this.clearIdleTimer();
    if (this.closed || this.closing || !this._initialized) return;
    const delay = this.idleTimeoutMs;
    if (!Number.isFinite(delay) || delay <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.closed || this.closing) return;
      if (this.isBusy) {
        this.resetIdleTimer();
        return;
      }
      this.onIdleEvict?.(this);
      void this.shutdown();
    }, delay);
    this.idleTimer.unref?.();
  }

  private notifyClosed(): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    this.onClosed?.(this);
  }

  async ensureInitialized(timeoutMs = DEFAULT_INIT_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    this.inFlightOps++;
    try {
      if (this._initialized && this.alive) return;
      if (this.closed) throw this.exitError ?? new Error(`${this.spec.name} is closed.`);
      if (!this.initPromise) {
        this.initPromise = this.spawnAndInitialize(timeoutMs, signal).catch(err => { this.initPromise = undefined; throw err; });
      }
      return await this.initPromise;
    } finally {
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }

  private async spawnAndInitialize(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError();
    const plan = resolveServerLaunchPlan(this.spec, this.root, this.workspaceRoot);
    if (!plan) throw new Error(`Language server binary not found: ${this.spec.commands.map(c => c.command).join(", ")}`);

    this._lifecycle = plan.lifecycle;
    const useWatchdog = plan.useWatchdog;
    const watchdogEnv: NodeJS.ProcessEnv | undefined = useWatchdog ? { ...process.env } : undefined;
    if (watchdogEnv) {
      const origNodeOptions = watchdogEnv.NODE_OPTIONS;
      delete watchdogEnv.NODE_OPTIONS;
      if (origNodeOptions !== undefined) {
        const sanitized = origNodeOptions.replace(/(^|\s)--max-old-space-size(?:=\d+|\s+\d+)/g, " ").trim();
        if (sanitized) watchdogEnv.JEITO_LSP_ORIG_NODE_OPTIONS = sanitized;
        else delete watchdogEnv.JEITO_LSP_ORIG_NODE_OPTIONS;
      } else {
        delete watchdogEnv.JEITO_LSP_ORIG_NODE_OPTIONS;
      }
      if (plan.envOverrides) {
        for (const [k, v] of Object.entries(plan.envOverrides)) {
          if (v !== undefined) watchdogEnv[k] = v;
        }
      }
    }
    const directEnv: NodeJS.ProcessEnv | undefined = !useWatchdog
      ? {
        ...process.env,
        ...(plan.envOverrides ?? {}),
      }
      : undefined;
    const child = useWatchdog
      ? spawn(process.execPath, ["-e", LSP_WATCHDOG_SCRIPT, String(process.pid), plan.bin, ...plan.args], {
          cwd: this.root,
          stdio: ["pipe", "pipe", "pipe"],
          env: watchdogEnv,
          detached: true,
        })
      : spawn(plan.bin, plan.args, {
          cwd: this.root,
          stdio: ["pipe", "pipe", "pipe"],
          env: directEnv ?? process.env,
          detached: process.platform !== "win32",
        });
    this.child = child;
    registerLiveConnection(this);

    const onTermination = (reason: string) => {
      if (this.closed) return;
      this.closed = true;
      this._initialized = false;
      this.clearIdleTimer();
      liveConnections.delete(this);
      this.notifyClosed();
      const stderr = this.getStderr();
      const err = new Error(stderr ? `${reason}\nstderr: ${stderr}` : reason);
      this.exitError = err;
      for (const [id, entry] of this.pending) { this.pending.delete(id); entry.cleanup(); entry.reject(err); }
    };
    child.stderr.on("data", (chunk: Buffer) => {
      const combined = this.stderrBuf.length === 0 ? chunk : Buffer.concat([this.stderrBuf, chunk]);
      this.stderrBuf = combined.length > STDERR_MAX_BYTES ? combined.subarray(combined.length - STDERR_MAX_BYTES) : combined;
    });
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const msg of this.parser.push(chunk)) this.handleMessage(msg as Record<string, any>);
      } catch (err) {
        onTermination(`${this.spec.name} protocol error: ${err instanceof Error ? err.message : String(err)}`);
        killProcessTree(child, "SIGKILL");
      }
    });

    child.on("error", err => onTermination(`${this.spec.name} spawn error: ${err.message}`));
    child.on("close", (code, sig) => onTermination(`${this.spec.name} exited (code=${code ?? "null"}, signal=${sig ?? "null"})`));
    child.stdin.on("error", () => {});

    const initCtrl = new AbortController();
    const timer = setTimeout(() => initCtrl.abort(), timeoutMs);
    timer.unref?.();
    const onOuterAbort = () => initCtrl.abort();
    signal?.addEventListener("abort", onOuterAbort, { once: true });

    try {
      const rootUri = pathToFileURL(this.root).href;
      const result = await this.sendRequest("initialize", {
        processId: process.pid,
        rootPath: this.root,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: basename(this.root) || this.root }],
        ...(this.spec.id === "typescript"
          ? {
            initializationOptions: {
              disableAutomaticTypingAcquisition: true,
              maxTsServerMemory: 1024,
              tsserver: {
                useSyntaxServer: "never",
              },
              preferences: {
                providePrefixAndSuffixTextForRename: false,
              },
            },
          }
          : {}),
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          textDocument: {
            synchronization: { dynamicRegistration: false, willSave: false, willSaveWaitUntil: false, didSave: true },
            publishDiagnostics: { relatedInformation: true, versionSupport: true, tagSupport: { valueSet: [1, 2] } },
            diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false },
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: true },
            references: {},
            rename: { prepareSupport: true },
            codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ["quickfix"] } } },
          },
          workspace: { workspaceFolders: true, configuration: true },
        },
      }, initCtrl.signal);
      this.capabilities = result && typeof result === "object" && result.capabilities ? result.capabilities : {};
      this.sendNotification("initialized", {});
      this._initialized = true;
      this.resetIdleTimer();
    } catch (err) {
      await this.shutdown().catch(() => {});
      if (signal?.aborted) throw abortError("LSP initialize cancelled");
      if (initCtrl.signal.aborted) {
        const stderr = this.getStderr();
        throw new Error(`${this.spec.name} initialize timed out after ${timeoutMs}ms${stderr ? `\nstderr: ${stderr}` : ""}`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  private writeRaw(message: Record<string, unknown>): void {
    if (!this.child || this.closed || !this.child.stdin.writable) return;
    try { this.child.stdin.write(encodeJsonRpcMessage(message)); } catch { /* handled by close/error */ }
  }

  sendNotification(method: string, params?: unknown): void {
    this.writeRaw({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  sendRequest(method: string, params: unknown, signal?: AbortSignal): Promise<any> {
    if (this.closed) return Promise.reject(this.exitError ?? new Error(`${this.spec.name} is closed.`));
    if (signal?.aborted) return Promise.reject(abortError());
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.sendNotification("$/cancelRequest", { id });
        rejectReq(abortError(`LSP request ${method} cancelled`));
      };
      const cleanup = () => { signal?.removeEventListener("abort", onAbort); };
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.writeRaw(params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params });
    });
  }

  private handleMessage(msg: Record<string, any>): void {
    if (!msg || typeof msg !== "object") return;
    if (msg.id !== undefined && typeof msg.method === "string") {
      if (msg.method === "workspace/configuration") {
        const items = Array.isArray(msg.params?.items) ? msg.params.items : [];
        const cfg = this.spec.id === "typescript"
          ? { useAliasesForRename: false, preferences: { useAliasesForRename: false } }
          : {};
        this.writeRaw({ jsonrpc: "2.0", id: msg.id, result: items.map(() => cfg) });
      } else if (msg.method === "workspace/applyEdit") {
        this.writeRaw({ jsonrpc: "2.0", id: msg.id, result: { applied: false } });
      } else {
        this.writeRaw({ jsonrpc: "2.0", id: msg.id, result: null });
      }
      return;
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(Number(msg.id));
      if (!entry) return;
      this.pending.delete(Number(msg.id));
      entry.cleanup();
      if (msg.error) {
        const err = new Error(msg.error.message ? `LSP error ${msg.error.code ?? ""}: ${msg.error.message}`.trim() : "LSP request failed");
        (err as any).code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics" && msg.params?.uri) {
      const uri = normalizeUri(String(msg.params.uri));
      const diagnostics: LspDiagnostic[] = Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : [];
      const version = typeof msg.params.version === "number" ? msg.params.version : undefined;
      const doc = this.openDocs.get(uri);
      if (doc && (version === undefined || version >= doc.version)) {
        doc.diagnostics = diagnostics;
        doc.lastDiagVersion = version ?? doc.version;
        doc.lastDiagSeq = this.changeSeq;
        doc.needsPostBatchCheck = false;
      }
      const waiters = this.diagWaiters.get(uri);
      if (waiters) for (const waiter of [...waiters]) waiter.onDiagnostics(diagnostics, version);
    }
  }

  private evictIfNeeded(): void {
    if (this.openDocs.size < this.maxOpenDocs) return;
    let oldestKey: string | undefined;
    let oldestTime = Infinity;
    for (const [key, doc] of this.openDocs) {
      if (doc.lastUsed < oldestTime) { oldestTime = doc.lastUsed; oldestKey = key; }
    }
    if (oldestKey) {
      this.openDocs.delete(oldestKey);
      this.sendNotification("textDocument/didClose", { textDocument: { uri: oldestKey } });
    }
  }

  private syncDocument(filePath: string, content: string): { uri: string; version: number; sent: boolean; opened: boolean } {
    const uri = fileToUri(filePath);
    const existing = this.openDocs.get(uri);
    const now = Date.now();
    if (!existing) {
      this.evictIfNeeded();
      this.changeSeq++;
      this.openDocs.set(uri, { uri, version: 1, lastText: content, lastUsed: now });
      this.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId: this.spec.languageIdFor(extname(filePath).toLowerCase()), version: 1, text: content },
      });
      return { uri, version: 1, sent: true, opened: true };
    }
    existing.lastUsed = now;
    const contentChanged = existing.lastText !== content;
    const stale = contentChanged
      || existing.needsPostBatchCheck === true
      || (existing.lastDiagSeq !== undefined && existing.lastDiagSeq < this.changeSeq)
      || existing.diagnostics === undefined;
    if (stale) {
      existing.version += 1;
      existing.lastText = content;
      existing.diagnostics = undefined;
      existing.lastDiagVersion = undefined;
      existing.needsPostBatchCheck = false;
      if (contentChanged) this.changeSeq++;
      this.sendNotification("textDocument/didChange", {
        textDocument: { uri, version: existing.version },
        contentChanges: [{ text: content }],
      });
      return { uri, version: existing.version, sent: true, opened: false };
    }
    return { uri, version: existing.version, sent: false, opened: false };
  }

  /**
   * Synchronize a batch of modified (or deleted) files with an already-warm server BEFORE
   * collecting per-file diagnostics so cross-file edits resolve against each other's new bytes.
   */
  async syncDocumentsBatch(
    docs: ReadonlyArray<{ filePath: string; content: string | null }>,
    options: { signal?: AbortSignal; barrierTimeoutMs?: number } = {},
  ): Promise<number> {
    if (!this.initialized || this.closed || docs.length === 0 || options.signal?.aborted) return 0;
    const uniqueDocs = [...new Map(docs.map(d => [fileToUri(d.filePath), d])).entries()]
      .sort(([a], [b]) => a.localeCompare(b));
    if (uniqueDocs.length === 0) return 0;

    this.inFlightOps++;
    this.resetIdleTimer();
    const releases: Array<() => void> = [];
    const chains: Array<{ uri: string; tail: Promise<void> }> = [];
    for (const [uri] of uniqueDocs) {
      const prev = this.uriSyncChain.get(uri) ?? Promise.resolve();
      let releaseChain!: () => void;
      const current = new Promise<void>(res => { releaseChain = res; });
      const tail = prev.catch(() => {}).then(() => current);
      this.uriSyncChain.set(uri, tail);
      chains.push({ uri, tail });
      releases.push(releaseChain);
      await prev.catch(() => {});
    }

    try {
      if (!this.initialized || this.closed || options.signal?.aborted) return 0;
      let synced = 0;
      let lastSyncedUri: string | undefined;
      for (const [uri, item] of uniqueDocs) {
        if (item.content === null) {
          if (this.openDocs.has(uri)) {
            this.openDocs.delete(uri);
            this.changeSeq++;
            this.sendNotification("textDocument/didClose", { textDocument: { uri } });
            synced++;
          }
          continue;
        }
        const res = this.syncDocument(item.filePath, item.content);
        if (res.sent) synced++;
        lastSyncedUri = uri;
        const doc = this.openDocs.get(uri);
        if (doc && uniqueDocs.length > 1) {
          doc.diagnostics = undefined;
          doc.lastDiagVersion = undefined;
          doc.lastDiagSeq = undefined;
          doc.needsPostBatchCheck = true;
        }
      }

      // When multiple files synced together, issue one short barrier RPC on the last synced URI
      // so the server finishes ingesting all didOpen/didChange notifications in FIFO order before
      // per-file diagnostic waiters register (eliminating mid-batch stale versionless pushes).
      const supportsBarrier = Boolean(this.capabilities.documentSymbolProvider || this.capabilities.hoverProvider);
      if (uniqueDocs.length > 1 && synced > 0 && lastSyncedUri && supportsBarrier && !this.closed && !options.signal?.aborted) {
        const barrierMs = Math.min(150, Math.max(20, options.barrierTimeoutMs ?? 150));
        const ctrl = new AbortController();
        const onOuterAbort = () => ctrl.abort();
        options.signal?.addEventListener("abort", onOuterAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), barrierMs);
        timer.unref?.();
        try {
          const method = this.capabilities.documentSymbolProvider ? "textDocument/documentSymbol" : "textDocument/hover";
          const params = method === "textDocument/hover"
            ? { textDocument: { uri: lastSyncedUri }, position: { line: 0, character: 0 } }
            : { textDocument: { uri: lastSyncedUri } };
          await this.sendRequest(method, params, ctrl.signal);
        } catch {
          // Best-effort barrier; proceed cleanly to per-file checks.
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onOuterAbort);
        }
        for (const [uri, item] of uniqueDocs) {
          if (item.content === null) continue;
          const doc = this.openDocs.get(uri);
          if (doc) {
            doc.diagnostics = undefined;
            doc.lastDiagVersion = undefined;
            doc.lastDiagSeq = undefined;
            doc.needsPostBatchCheck = true;
          }
        }
      }
      return synced;
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]!();
        const entry = chains[i]!;
        if (this.uriSyncChain.get(entry.uri) === entry.tail) {
          this.uriSyncChain.delete(entry.uri);
        }
      }
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }

  async touchFile(filePath: string, content: string, options: TouchFileOptions = {}): Promise<DiagnosticsResult> {
    this.inFlightOps++;
    try {
      await this.ensureInitialized(options.maxClientWaitMs ?? DEFAULT_INIT_TIMEOUT_MS, options.signal);
      this.resetIdleTimer();
      const uri = fileToUri(filePath);
      // Serialize sync+wait per URI so didChange(v2) never starts before didChange(v1)'s
      // barrier has settled. Single-threaded servers like tsserver emit versionless
      // publishDiagnostics between didChange and the barrier reply and do not re-emit after.
      const prev = this.uriSyncChain.get(uri) ?? Promise.resolve();
      let releaseChain!: () => void;
      const current = new Promise<void>(resolveChain => { releaseChain = resolveChain; });
      const tail = prev.catch(() => {}).then(() => current);
      this.uriSyncChain.set(uri, tail);
      await prev.catch(() => {});
      try {
        return await this.touchFileSerialized(filePath, uri, content, options);
      } finally {
        releaseChain();
        if (this.uriSyncChain.get(uri) === tail) this.uriSyncChain.delete(uri);
      }
    } finally {
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }

  private async touchFileSerialized(filePath: string, uri: string, content: string, options: TouchFileOptions): Promise<DiagnosticsResult> {
    const hasPull = Boolean(this.capabilities.diagnosticProvider) && !this.pullUnsupported;
    const diagTimeout = options.maxDiagnosticsWaitMs ?? DEFAULT_DIAG_TIMEOUT_MS;
    const deadlineAt = Date.now() + diagTimeout;

    let latestPush: LspDiagnostic[] | undefined;
    let pushReceived = false;
    let pushToken = 0;
    let inPullPhase = hasPull;
    let settleTimer: NodeJS.Timeout | undefined;
    let barrierCtrl: AbortController | undefined;
    let barrierInFlight = false;
    let resolveWait: ((result: DiagnosticsResult) => void) | undefined;
    let waitFinished = false;
    const clearSettle = () => {
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined; }
      if (barrierCtrl) { barrierCtrl.abort(); barrierCtrl = undefined; }
      barrierInFlight = false;
    };

    const runServerBarrier = async (token: number, isFirstOpen: boolean, requireServerConfirmation: boolean) => {
      const remaining = () => Math.max(0, deadlineAt - Date.now());
      const supportsSymbol = Boolean(this.capabilities.documentSymbolProvider);
      const supportsHover = Boolean(this.capabilities.hoverProvider);
      const barrierCap = requireServerConfirmation
        ? (isFirstOpen ? 4000 : 2500)
        : (supportsSymbol || supportsHover ? (isFirstOpen ? 1500 : 800) : 300);
      const barrierBudget = Math.min(remaining(), barrierCap);
      let barrierConfirmed = false;
      if (barrierBudget > 25 && !waitFinished && !this.closed && !options.signal?.aborted) {
        const ctrl = new AbortController();
        barrierCtrl = ctrl;
        barrierInFlight = true;
        const onOuterAbort = () => ctrl.abort();
        options.signal?.addEventListener("abort", onOuterAbort, { once: true });
        const bt = setTimeout(() => ctrl.abort(), barrierBudget);
        bt.unref?.();
        try {
          const method = supportsSymbol
            ? "textDocument/documentSymbol"
            : supportsHover
              ? "textDocument/hover"
              : "textDocument/documentSymbol";
          const params = method === "textDocument/hover"
            ? { textDocument: { uri }, position: { line: 0, character: 0 } }
            : { textDocument: { uri } };
          await this.sendRequest(method, params, ctrl.signal);
          barrierConfirmed = true;
        } catch {
          // Ignore unsupported/cancelled barrier errors; only confirm clean if push arrived or barrier succeeded.
        } finally {
          clearTimeout(bt);
          options.signal?.removeEventListener("abort", onOuterAbort);
          if (barrierCtrl === ctrl) { barrierCtrl = undefined; barrierInFlight = false; }
        }
      }
      if (waitFinished || token !== pushToken || options.signal?.aborted || this.closed) return;
      if (requireServerConfirmation && !barrierConfirmed && !pushReceived) {
        // Server did not confirm processing the edit and sent no push diagnostics;
        // keep waiting until publishDiagnostics arrives or deadline marks inconclusive.
        return;
      }
      const baseQuietMs = options.settleMs !== undefined
        ? options.settleMs
        : requireServerConfirmation && !pushReceived
          ? (isFirstOpen ? PUSH_EMPTY_OPEN_SETTLE_MS : PUSH_CLEAN_CHANGE_SETTLE_MS)
          : (isFirstOpen ? PUSH_EMPTY_OPEN_SETTLE_MS : PUSH_EMPTY_CHANGE_SETTLE_MS);
      const quietMs = Math.min(baseQuietMs, remaining());
      settleTimer = setTimeout(() => {
        const finalDiagnostics = latestPush ?? [];
        resolveWait?.(finalDiagnostics);
      }, quietMs);
      settleTimer.unref?.();
    };

    const scheduleSettle = (diagnostics: LspDiagnostic[], isFirstOpen: boolean) => {
      if (diagnostics.length === 0 && options.settleMs === undefined && barrierInFlight) {
        // An empty push arrived while our server-processing barrier RPC is already
        // in-flight; let that single barrier complete instead of aborting & duplicating it.
        return;
      }
      clearSettle();
      const token = ++pushToken;
      if (diagnostics.length > 0) {
        const cap = options.settleMs !== undefined ? Math.min(PUSH_ERROR_SETTLE_MS, options.settleMs) : PUSH_ERROR_SETTLE_MS;
        const delay = Math.min(cap, Math.max(0, deadlineAt - Date.now()));
        settleTimer = setTimeout(() => { resolveWait?.(latestPush ?? []); }, delay);
        settleTimer.unref?.();
        return;
      }
      if (options.settleMs !== undefined) {
        const delay = Math.min(options.settleMs, Math.max(0, deadlineAt - Date.now()));
        settleTimer = setTimeout(() => { resolveWait?.(latestPush ?? []); }, delay);
        settleTimer.unref?.();
        return;
      }
      void runServerBarrier(token, isFirstOpen, false);
    };

    let syncedOpened = true;
    const waiter: DiagWaiter = {
      expectedVersion: (this.openDocs.get(uri)?.version ?? 0) + 1,
      onDiagnostics: (diagnostics, version) => {
        if (version !== undefined && version < waiter.expectedVersion) return;
        latestPush = diagnostics;
        pushReceived = true;
        if (!inPullPhase) scheduleSettle(diagnostics, syncedOpened);
      },
    };
    // Register push waiter BEFORE didOpen/didChange on ALL servers so early push notifications
    // are captured even if a pull-capable server falls back (-32601 or unpopulated unchanged).
    let waiterSet = this.diagWaiters.get(uri);
    if (!waiterSet) { waiterSet = new Set(); this.diagWaiters.set(uri, waiterSet); }
    waiterSet.add(waiter);

    const unregisterWaiter = () => {
      waitFinished = true;
      clearSettle();
      this.diagWaiters.get(uri)?.delete(waiter);
    };

    try {
      const synced = this.syncDocument(filePath, content);
      waiter.expectedVersion = synced.version;
      syncedOpened = synced.opened;
      if (hasPull) {
        try {
          const pull = await this.sendRequest("textDocument/diagnostic", { textDocument: { uri } }, options.signal);
          if (pull?.kind === "full" && Array.isArray(pull.items)) {
            const doc = this.openDocs.get(uri);
            if (doc) { doc.diagnostics = pull.items; doc.lastDiagVersion = synced.version; doc.lastDiagSeq = this.changeSeq; }
            return pull.items;
          }
          if (pull?.kind === "unchanged") {
            const known = this.openDocs.get(uri)?.diagnostics;
            if (known !== undefined) return known;
          }
        } catch (err: any) {
          if (options.signal?.aborted || err?.name === "AbortError" || err?.code !== -32601) throw err;
          this.pullUnsupported = true;
        }
      }

      if (!synced.sent) {
        const cached = this.openDocs.get(uri)?.diagnostics;
        if (cached !== undefined) return cached;
      }

      return await new Promise<DiagnosticsResult>((res, rej) => {
        let finished = false;
        const finish = (fn: () => void) => {
          if (finished) return;
          finished = true;
          waitFinished = true;
          clearTimeout(deadlineTimer);
          clearSettle();
          options.signal?.removeEventListener("abort", onAbort);
          this.child?.off("close", onClose);
          this.diagWaiters.get(uri)?.delete(waiter);
          fn();
        };
        resolveWait = value => finish(() => res(value));
        const onAbort = () => finish(() => rej(abortError("Diagnostics wait aborted")));
        const onClose = () => finish(() => rej(this.exitError ?? new Error(`${this.spec.name} exited before publishing diagnostics.`)));
        const remainingMs = Math.max(0, deadlineAt - Date.now());
        const deadlineTimer = setTimeout(() => {
          finish(() => res(pushReceived ? (latestPush ?? []) : Object.assign([], { inconclusive: true })));
        }, remainingMs);
        deadlineTimer.unref?.();

        if (options.signal?.aborted) { onAbort(); return; }
        if (this.closed) { onClose(); return; }
        options.signal?.addEventListener("abort", onAbort, { once: true });
        this.child?.once("close", onClose);

        inPullPhase = false;
        if (pushReceived) {
          scheduleSettle(latestPush ?? [], syncedOpened);
        } else if (this.capabilities.documentSymbolProvider || this.capabilities.hoverProvider) {
          // Push-only servers (e.g. typescript-language-server) often emit zero
          // publishDiagnostics notifications when a clean file stays clean after
          // didChange. Issue a lightweight documentSymbol/hover barrier to prove
          // the server processed this version, then settle after a short window.
          const token = ++pushToken;
          void runServerBarrier(token, syncedOpened, true);
        }
      });
    } finally {
      unregisterWaiter();
    }
  }

  async queryWarm(
    method: "textDocument/hover" | "textDocument/definition" | "textDocument/references",
    filePath: string,
    line: number,
    character: number,
    options: WarmQueryOptions = {},
  ): Promise<unknown | undefined> {
    if (!this.initialized) return undefined;
    this.inFlightOps++;
    this.resetIdleTimer();
    try {
      const uri = fileToUri(filePath);
      if (!this.openDocs.has(uri)) {
        let text: string;
        try { text = await readFile(filePath, "utf8"); } catch { return undefined; }
        if (!this.initialized || this.closed) return undefined;
        this.syncDocument(filePath, text);
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? DEFAULT_WARM_QUERY_TIMEOUT_MS);
      timer.unref?.();
      const onAbort = () => ctrl.abort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const params = method === "textDocument/references"
          ? { textDocument: { uri }, position: { line, character }, context: { includeDeclaration: true } }
          : { textDocument: { uri }, position: { line, character } };
        return await this.sendRequest(method, params, ctrl.signal);
      } catch {
        return undefined;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }

  async peekDiagnostics(filePath: string, deadlineMs = 150, signal?: AbortSignal, content?: string): Promise<LspDiagnostic[] | undefined> {
    if (!this.initialized || this.closed) return undefined;
    this.inFlightOps++;
    this.resetIdleTimer();
    try {
      const uri = fileToUri(filePath);
      // A5: Sync exact pre-edit document bytes before reading/pulling baseline diagnostics.
      if (content !== undefined) {
        this.syncDocument(filePath, content);
      }
      const cached = this.openDocs.get(uri)?.diagnostics;
      if (cached !== undefined) return [...cached];
      if (!this.capabilities.diagnosticProvider || this.pullUnsupported) return undefined;
      if (!this.openDocs.has(uri)) {
        let text: string;
        try { text = content ?? await readFile(filePath, "utf8"); } catch { return undefined; }
        if (!this.initialized || this.closed) return undefined;
        this.syncDocument(filePath, text);
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.max(10, deadlineMs));
      timer.unref?.();
      const onAbort = () => ctrl.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const pull = await this.sendRequest("textDocument/diagnostic", { textDocument: { uri } }, ctrl.signal);
        if (pull?.kind === "full" && Array.isArray(pull.items)) {
          const doc = this.openDocs.get(uri);
          if (doc) doc.diagnostics = pull.items;
          return [...pull.items];
        }
        if (pull?.kind === "unchanged") {
          const known = this.openDocs.get(uri)?.diagnostics;
          return known ? [...known] : undefined;
        }
        return undefined;
      } catch {
        return undefined;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }

  async queryCodeActions(
    filePath: string,
    range: LspDiagnostic["range"],
    diagnostics: LspDiagnostic[],
    deadlineMs = 250,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    if (!this.initialized || this.closed) return undefined;
    this.inFlightOps++;
    this.resetIdleTimer();
    try {
      const uri = fileToUri(filePath);
      if (!this.openDocs.has(uri)) {
        let text: string;
        try { text = await readFile(filePath, "utf8"); } catch { return undefined; }
        if (!this.initialized || this.closed) return undefined;
        this.syncDocument(filePath, text);
      }
      const safeRange = range?.start && range?.end
        ? range
        : { start: range?.start ?? { line: 0, character: 0 }, end: range?.end ?? range?.start ?? { line: 0, character: 0 } };
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.max(10, deadlineMs));
      timer.unref?.();
      const onAbort = () => ctrl.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const actions = await this.sendRequest("textDocument/codeAction", {
          textDocument: { uri },
          range: safeRange,
          context: { diagnostics, only: ["quickfix"] },
        }, ctrl.signal);
        if (!Array.isArray(actions) || actions.length === 0) return undefined;
        const valid = actions.filter((a: any) => a && typeof a.title === "string" && a.title.trim().length > 0);
        if (valid.length === 0) return undefined;
        const preferred = valid.find((a: any) => a.isPreferred === true) ?? valid[0];
        return String(preferred.title).trim();
      } catch {
        return undefined;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }

  async queryRename(
    filePath: string,
    line: number,
    character: number,
    newName: string,
    options: { timeoutMs?: number; signal?: AbortSignal; preloadFiles?: string[]; settleMs?: number } = {},
  ): Promise<any | undefined> {
    await this.ensureInitialized(options.timeoutMs ?? DEFAULT_INIT_TIMEOUT_MS, options.signal);
    if (!this.initialized || this.closed) return undefined;
    this.inFlightOps++;
    this.resetIdleTimer();
    try {
      const uri = fileToUri(filePath);
      let text: string;
      try { text = await readFile(filePath, "utf8"); } catch { return undefined; }
      if (!this.initialized || this.closed) return undefined;
      this.syncDocument(filePath, text);
      const preloadList = Array.isArray(options.preloadFiles) ? options.preloadFiles.slice(0, 8) : [];
      let preloadedAny = false;
      for (const extraPath of preloadList) {
        if (!extraPath || extraPath === filePath) continue;
        try {
          const extraText = await readFile(extraPath, "utf8");
          if (!this.initialized || this.closed) return undefined;
          this.syncDocument(extraPath, extraText);
          preloadedAny = true;
        } catch {}
      }
      const settleMs = Math.max(0, Math.min(800, options.settleMs ?? (preloadedAny ? 250 : 0)));
      if (settleMs > 0 && !options.signal?.aborted) {
        await new Promise<void>(resolveWait => {
          const onAbortWait = () => {
            clearTimeout(waitTimer);
            resolveWait();
          };
          const waitTimer = setTimeout(() => {
            options.signal?.removeEventListener("abort", onAbortWait);
            resolveWait();
          }, settleMs);
          waitTimer.unref?.();
          options.signal?.addEventListener("abort", onAbortWait, { once: true });
        });
        if (!this.initialized || this.closed || options.signal?.aborted) return undefined;
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), options.timeoutMs ?? 8_000);
      timer.unref?.();
      const onAbort = () => ctrl.abort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await this.sendRequest("textDocument/rename", {
          textDocument: { uri },
          position: { line, character },
          newName,
        }, ctrl.signal);
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }

  async queryWillRenameFiles(
    oldFilePath: string,
    newFilePath: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<any | undefined> {
    if (!this.initialized || this.closed) return undefined;
    this.inFlightOps++;
    this.resetIdleTimer();
    try {
      const oldUri = fileToUri(oldFilePath);
      const newUri = fileToUri(newFilePath);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Math.min(800, Math.max(50, options.timeoutMs ?? 800)));
      timer.unref?.();
      const onAbort = () => ctrl.abort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await this.sendRequest("workspace/willRenameFiles", {
          files: [{ oldUri, newUri }],
        }, ctrl.signal);
      } catch {
        return undefined;
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }

  /** Snapshot of an open document's cached text (used by tests & virtual-overlay hygiene checks). */
  getOpenDocText(filePath: string): string | undefined {
    return this.openDocs.get(fileToUri(filePath))?.lastText;
  }

  /**
   * Run a counterfactual virtual overlay against this warm LSP server without touching disk.
   * Unconditionally restores every overlaid URI in `openDocs` (and notifies the server) to real disk bytes
   * or closes newly opened URIs in `finally` — even if `fn` throws or aborts!
   */
  async withVirtualOverlay<T>(
    overlays: ReadonlyArray<{ filePath: string; content: string | null }>,
    fn: (ctx: {
      syncVirtual: (filePath: string, content: string) => void;
      touchVirtual: (filePath: string, content: string, options?: TouchFileOptions) => Promise<DiagnosticsResult>;
      peekBaseline: (filePath: string, content?: string) => Promise<LspDiagnostic[] | undefined>;
    }) => Promise<T>,
    options: { settleMs?: number; maxDiagnosticsWaitMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (!this.initialized || this.closed) {
      throw new Error(`${this.spec.name} is not warm for virtual overlay.`);
    }
    const settleMs = options.settleMs ?? 650;
    const maxDiagnosticsWaitMs = options.maxDiagnosticsWaitMs ?? 2_500;
    const uniqueOverlays = [...new Map(overlays.map(o => [fileToUri(o.filePath), o])).entries()]
      .sort(([a], [b]) => a.localeCompare(b));

    this.inFlightOps++;
    this.resetIdleTimer();

    // Acquire uriSyncChain locks in deterministic URI order so real CHECK LSP never interleaves with virtual bytes.
    const releases: Array<() => void> = [];
    const chains: Array<{ uri: string; tail: Promise<void> }> = [];
    for (const [uri] of uniqueOverlays) {
      const prev = this.uriSyncChain.get(uri) ?? Promise.resolve();
      let releaseChain!: () => void;
      const current = new Promise<void>(res => { releaseChain = res; });
      const tail = prev.catch(() => {}).then(() => current);
      this.uriSyncChain.set(uri, tail);
      chains.push({ uri, tail });
      releases.push(releaseChain);
      await prev.catch(() => {});
    }

    // Snapshot pre-overlay openDocs state before mutating anything.
    const snapshots = uniqueOverlays.map(([uri, item]) => {
      const existing = this.openDocs.get(uri);
      return {
        uri,
        filePath: item.filePath,
        wasOpen: Boolean(existing),
        priorText: existing?.lastText,
        priorDiagnostics: existing?.diagnostics ? [...existing.diagnostics] : undefined,
      };
    });

    const restoreAll = async () => {
      if (this.closed) return;
      for (const snap of snapshots) {
        const currentDoc = this.openDocs.get(snap.uri);
        if (!snap.wasOpen) {
          if (currentDoc) {
            this.openDocs.delete(snap.uri);
            this.changeSeq++;
            this.sendNotification("textDocument/didClose", { textDocument: { uri: snap.uri } });
          }
          continue;
        }
        let realDiskText = snap.priorText;
        try {
          realDiskText = await readFile(snap.filePath, "utf8");
        } catch {
          // Keep priorText if file is unreadable
        }
        if (realDiskText === undefined) {
          if (currentDoc) {
            this.openDocs.delete(snap.uri);
            this.changeSeq++;
            this.sendNotification("textDocument/didClose", { textDocument: { uri: snap.uri } });
          }
          continue;
        }
        if (!currentDoc) {
          this.changeSeq++;
          this.openDocs.set(snap.uri, {
            uri: snap.uri,
            version: 1,
            lastText: realDiskText,
            lastUsed: Date.now(),
            diagnostics: realDiskText === snap.priorText ? snap.priorDiagnostics : undefined,
            lastDiagSeq: realDiskText === snap.priorText && snap.priorDiagnostics !== undefined ? this.changeSeq : undefined,
          });
          this.sendNotification("textDocument/didOpen", {
            textDocument: {
              uri: snap.uri,
              languageId: this.spec.languageIdFor(extname(snap.filePath).toLowerCase()),
              version: 1,
              text: realDiskText,
            },
          });
        } else if (currentDoc.lastText !== realDiskText) {
          currentDoc.version += 1;
          currentDoc.lastText = realDiskText;
          currentDoc.lastUsed = Date.now();
          currentDoc.diagnostics = realDiskText === snap.priorText ? snap.priorDiagnostics : undefined;
          currentDoc.lastDiagVersion = realDiskText === snap.priorText && snap.priorDiagnostics !== undefined ? currentDoc.version : undefined;
          currentDoc.lastDiagSeq = realDiskText === snap.priorText && snap.priorDiagnostics !== undefined ? this.changeSeq + 1 : undefined;
          this.changeSeq++;
          this.sendNotification("textDocument/didChange", {
            textDocument: { uri: snap.uri, version: currentDoc.version },
            contentChanges: [{ text: realDiskText }],
          });
        }
      }
    };

    try {
      const ctx = {
        syncVirtual: (filePath: string, content: string) => {
          this.syncDocument(filePath, content);
        },
        touchVirtual: async (filePath: string, content: string, touchOpts: TouchFileOptions = {}) => {
          const uri = fileToUri(filePath);
          return this.touchFileSerialized(filePath, uri, content, {
            settleMs: touchOpts.settleMs ?? settleMs,
            maxDiagnosticsWaitMs: touchOpts.maxDiagnosticsWaitMs ?? maxDiagnosticsWaitMs,
            signal: touchOpts.signal ?? options.signal,
          });
        },
        peekBaseline: async (filePath: string, content?: string) => {
          const uri = fileToUri(filePath);
          const cached = this.openDocs.get(uri)?.diagnostics;
          if (cached !== undefined && (content === undefined || this.openDocs.get(uri)?.lastText === content)) {
            return [...cached];
          }
          if (content !== undefined) {
            this.syncDocument(filePath, content);
          }
          return this.openDocs.get(uri)?.diagnostics ? [...this.openDocs.get(uri)!.diagnostics!] : undefined;
        },
      };
      // Apply tombstones (`content === null`) by closing them in the virtual view before running fn.
      for (const [uri, item] of uniqueOverlays) {
        if (item.content === null && this.openDocs.has(uri)) {
          this.openDocs.delete(uri);
          this.changeSeq++;
          this.sendNotification("textDocument/didClose", { textDocument: { uri } });
        }
      }
      return await fn(ctx);
    } finally {
      await restoreAll().catch(() => {});
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]!();
        const entry = chains[i]!;
        if (this.uriSyncChain.get(entry.uri) === entry.tail) {
          this.uriSyncChain.delete(entry.uri);
        }
      }
      this.inFlightOps--;
      this.lastActivityAt = Date.now();
      this.resetIdleTimer();
      this.onOperationDone?.(this);
    }
  }
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closing = true;
    this.clearIdleTimer();
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.closed = true;
      this._initialized = false;
      liveConnections.delete(this);
      this.notifyClosed();
      return;
    }
    const waitExit = (ms: number) => new Promise<boolean>(resolveExit => {
      if (child.exitCode !== null || child.signalCode !== null) { resolveExit(true); return; }
      const onExit = () => { clearTimeout(t); resolveExit(true); };
      const t = setTimeout(() => { child.off("exit", onExit); resolveExit(false); }, ms);
      t.unref?.();
      child.once("exit", onExit);
    });

    const pid = child.pid;
    if (this._initialized && !this.closed) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1500);
      t.unref?.();
      await this.sendRequest("shutdown", undefined, ctrl.signal).catch(() => {});
      clearTimeout(t);
      this.sendNotification("exit");
      if (await waitExit(500)) {
        if (pid && process.platform !== "win32") { try { process.kill(-pid, "SIGTERM"); } catch {} }
        this.cleanupStreams(child);
        return;
      }
    }
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(new Error(`${this.spec.name} shutting down.`));
    }
    killProcessTree(child, "SIGTERM");
    if (await waitExit(500)) {
      if (pid && process.platform !== "win32") { try { process.kill(-pid, "SIGKILL"); } catch {} }
      this.cleanupStreams(child);
      return;
    }
    killProcessTree(child, "SIGKILL");
    await waitExit(500);
    this.cleanupStreams(child);
  }

  forceKillSync(): void {
    const child = this.child;
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
      killProcessTree(child, "SIGKILL");
    } else if (child.pid && process.platform !== "win32") {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
  }

  private cleanupStreams(child: ChildProcessWithoutNullStreams): void {
    this.closed = true;
    this._initialized = false;
    this.clearIdleTimer();
    liveConnections.delete(this);
    this.notifyClosed();
    try { child.stdin.end(); } catch {}
    try { child.stdout.destroy(); } catch {}
    try { child.stderr.destroy(); } catch {}
  }
}

type IdleShutdownListener = (info: { serverId: string; root: string }) => void;
const idleShutdownListeners = new Set<IdleShutdownListener>();

function notifyIdleShutdown(serverId: string, root: string): void {
  for (const listener of idleShutdownListeners) {
    try { listener({ serverId, root }); } catch {}
  }
}

class LspServicePool {
  private workspaceRoot: string | undefined;
  private customServers: ServerSpec[] = [];
  private readonly connections = new Map<string, LspConnection>();

  async initConfig(root: string): Promise<void> {
    this.workspaceRoot = await realpath(root).catch(() => resolve(root));
    this.customServers = await loadCustomServers(this.workspaceRoot);
  }

  private allSpecs(): ServerSpec[] { return [...this.customServers, ...BUILTIN_SERVERS]; }
  getSpecsForFile(filePath: string): ServerSpec[] {
    const ext = extname(filePath).toLowerCase();
    return ext ? this.allSpecs().filter(s => s.extensions.includes(ext)) : [];
  }
  getConfiguredServers(filePath: string): ConfiguredServer[] {
    return this.getSpecsForFile(filePath).map(spec => ({
      id: spec.id, name: spec.name, extensions: [...spec.extensions],
      root: async target => findProjectRoot(target, spec, this.workspaceRoot),
    }));
  }
  primaryServerId(filePath: string): string | undefined { return this.getSpecsForFile(filePath)[0]?.id; }
  supportsLSP(filePath: string): boolean { return this.getSpecsForFile(filePath).length > 0; }
  resolveProjectRoot(filePath: string, workspaceRootOverride?: string): { serverId: string; root: string } | undefined {
    const spec = this.getSpecsForFile(filePath)[0];
    if (!spec) return undefined;
    const root = findProjectRoot(filePath, spec, workspaceRootOverride ?? this.workspaceRoot);
    if (!root) return undefined;
    return { serverId: spec.id, root: canonicalPath(root) };
  }

  private trimIdleConnections(targetSize: number): void {
    for (const [k, c] of this.connections) {
      if (c.isClosedOrClosing) this.connections.delete(k);
    }
    while (this.connections.size > targetSize) {
      let victimKey: string | undefined;
      let victimConn: LspConnection | undefined;
      for (const [k, c] of this.connections) {
        if (c.isBusy) continue;
        if (!victimConn || c.lastUsedAt < victimConn.lastUsedAt) {
          victimKey = k;
          victimConn = c;
        }
      }
      if (!victimKey || !victimConn) break;
      this.connections.delete(victimKey);
      notifyIdleShutdown(victimConn.spec.id, victimConn.root);
      void victimConn.shutdown().catch(() => {});
    }
  }

  private evictLruIfAtCap(): void {
    const cap = resolveMaxConcurrentServers();
    this.trimIdleConnections(Math.max(0, cap - 1));
  }

  private trimIdleOverflow(): void {
    const cap = resolveMaxConcurrentServers();
    this.trimIdleConnections(cap);
  }

  private getOrCreate(spec: ServerSpec, root: string): { key: string; conn: LspConnection } {
    const canonRoot = canonicalPath(root);
    const key = `${spec.id}::${canonRoot}`;
    const existing = this.connections.get(key);
    if (existing && !existing.isClosedOrClosing) return { key, conn: existing };
    if (existing) this.connections.delete(key);
    this.evictLruIfAtCap();
    const conn = new LspConnection(spec, canonRoot, this.workspaceRoot, DEFAULT_MAX_OPEN_DOCS, {
      onIdleEvict: c => {
        if (this.connections.get(key) === c) this.connections.delete(key);
        notifyIdleShutdown(c.spec.id, c.root);
      },
      onClosed: c => {
        if (this.connections.get(key) === c) this.connections.delete(key);
      },
      onOperationDone: () => {
        this.trimIdleOverflow();
      },
    });
    this.connections.set(key, conn);
    return { key, conn };
  }

  isUnconfiguredBuiltinTs(filePath: string, spec: ServerSpec, root: string, workspaceRootOverride?: string): boolean {
    if (spec.id !== "typescript") return false;
    if (this.customServers.includes(spec)) return false;
    return !hasNodeModulesInHierarchy(filePath, root, workspaceRootOverride ?? this.workspaceRoot);
  }

  async touchFile(filePath: string, content: string, options: TouchFileOptions = {}): Promise<DiagnosticsResult | undefined> {
    const spec = this.getSpecsForFile(filePath)[0];
    if (!spec) return undefined;
    const root = findProjectRoot(filePath, spec, this.workspaceRoot);
    if (!root) return undefined;
    const noLocalNodeModules = this.isUnconfiguredBuiltinTs(filePath, spec, root);
    const { key, conn } = this.getOrCreate(spec, root);
    try {
      const diags = await conn.touchFile(filePath, content, options);
      return noLocalNodeModules ? filterZeroNodeModulesTsDiagnostics(diags) : diags;
    } catch (err) {
      if (!conn.alive && this.connections.get(key) === conn) this.connections.delete(key);
      throw err;
    }
  }

  isWarm(root: string, lang: string): boolean {
    const id = LANG_ALIASES[lang.toLowerCase()] ?? lang.toLowerCase();
    const targetRoot = canonicalPath(root);
    if (this.connections.get(`${id}::${targetRoot}`)?.initialized) return true;
    for (const conn of this.connections.values()) {
      if (conn.spec.id === id && conn.initialized && isInside(targetRoot, conn.root)) return true;
    }
    return false;
  }

  findWarmConnection(filePath: string, rootOverride?: string): LspConnection | undefined {
    const spec = this.getSpecsForFile(filePath)[0];
    if (!spec) return undefined;
    const target = canonicalPath(filePath);
    if (rootOverride) {
      const conn = this.connections.get(`${spec.id}::${canonicalPath(rootOverride)}`);
      if (conn?.initialized) return conn;
    }
    let best: LspConnection | undefined;
    for (const conn of this.connections.values()) {
      if (conn.spec.id !== spec.id || !conn.initialized) continue;
      if (isInside(target, conn.root) && (!best || conn.root.length > best.root.length)) best = conn;
    }
    return best;
  }

  async queryRename(
    filePath: string,
    line: number,
    character: number,
    newName: string,
    options: { root?: string; timeoutMs?: number; signal?: AbortSignal; preloadFiles?: string[]; settleMs?: number } = {},
  ): Promise<any | undefined> {
    const warm = this.findWarmConnection(filePath, options.root);
    if (warm) return warm.queryRename(filePath, line, character, newName, options);
    const spec = this.getSpecsForFile(filePath)[0];
    if (!spec) return undefined;
    const root = findProjectRoot(filePath, spec, options.root ?? this.workspaceRoot);
    if (!root) return undefined;
    const { key, conn } = this.getOrCreate(spec, root);
    try {
      return await conn.queryRename(filePath, line, character, newName, options);
    } catch (err) {
      if (!conn.alive && this.connections.get(key) === conn) this.connections.delete(key);
      throw err;
    }
  }

  async queryWillRenameFiles(
    oldFilePath: string,
    newFilePath: string,
    options: { root?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<any | undefined> {
    // Warm-only fast query (<=800ms): never cold-starts a language server during file moves.
    const warm = this.findWarmConnection(oldFilePath, options.root);
    if (!warm) return undefined;
    return warm.queryWillRenameFiles(oldFilePath, newFilePath, options);
  }

  async shutdown(): Promise<void> {
    const conns = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(conns.map(c => c.shutdown().catch(() => {})));
  }
}
async function loadCustomServers(root: string): Promise<ServerSpec[]> {
  for (const rel of [join(".pi", "lsp.json"), join(".pi-lens", "lsp.json")]) {
    const file = join(root, rel);
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(await readFile(file, "utf8"));
      const entries = parsed?.servers && typeof parsed.servers === "object" ? Object.entries(parsed.servers) : [];
      const specs: ServerSpec[] = [];
      for (const [id, raw] of entries) {
        const cfg = raw as Record<string, any>;
        if (!cfg || typeof cfg.command !== "string" || !Array.isArray(cfg.extensions) || cfg.extensions.length === 0) continue;
        specs.push({
          id,
          name: typeof cfg.name === "string" ? cfg.name : id,
          extensions: cfg.extensions.map((e: unknown) => String(e).toLowerCase()),
          commands: [{ command: cfg.command, args: Array.isArray(cfg.args) ? cfg.args.map(String) : [] }],
          rootMarkers: Array.isArray(cfg.rootMarkers) ? cfg.rootMarkers.map(String) : [],
          excludeMarkers: Array.isArray(cfg.excludeMarkers) ? cfg.excludeMarkers.map(String) : undefined,
          languageIdFor: () => (typeof cfg.languageId === "string" ? cfg.languageId : id),
        });
      }
      return specs;
    } catch {
      return [];
    }
  }
  return [];
}

let activePool: LspServicePool | undefined;
function pool(): LspServicePool { return (activePool ??= new LspServicePool()); }

export async function initLSPConfig(root: string): Promise<void> { await pool().initConfig(root); }
export function getLSPService(): LspServicePool { return pool(); }
export function resetLSPService(): void { activePool = undefined; }
export async function shutdownAllLspServices(): Promise<void> {
  const currentPool = activePool;
  activePool = undefined;
  const tasks: Promise<void>[] = [];
  if (currentPool) tasks.push(currentPool.shutdown().catch(() => {}));
  for (const conn of [...liveConnections]) {
    tasks.push(conn.shutdown().catch(() => {}));
  }
  await Promise.all(tasks);
}
export const shutdownAllLspClients = shutdownAllLspServices;
export async function shutdownLspForRoot(root: string): Promise<void> {
  const target = canonicalPath(root);
  const tasks: Promise<void>[] = [];
  for (const conn of [...liveConnections]) {
    if (conn.root === target || isInside(conn.root, target)) {
      tasks.push(conn.shutdown().catch(() => {}));
    }
  }
  await Promise.all(tasks);
}
(globalThis as any)[Symbol.for("pi.jeito.shutdownLspForRoot.v1")] = shutdownLspForRoot;

export function getLspLifecycleForFile(filePath: string, workspaceRoot?: string): LspLifecycle | undefined {
  const p = pool();
  const spec = p.getSpecsForFile(filePath)[0];
  if (!spec) return undefined;
  const resolved = p.resolveProjectRoot(filePath, workspaceRoot);
  if (!resolved) return undefined;
  return resolveServerLaunchPlan(spec, resolved.root, workspaceRoot)?.lifecycle;
}

export function hasFastNativeLspForFile(filePath: string, workspaceRoot?: string): boolean {
  return getLspLifecycleForFile(filePath, workspaceRoot) === "turn-scoped";
}

export async function shutdownTurnScopedLspServices(): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const conn of [...liveConnections]) {
    if (conn.lifecycle === "turn-scoped" && !conn.isBusy) {
      notifyIdleShutdown(conn.spec.id, conn.root);
      tasks.push(conn.shutdown().catch(() => {}));
    }
  }
  await Promise.all(tasks);
}

export const shutdownFastNativeLspServices = shutdownTurnScopedLspServices;

export const PRE_HIBERNATE_HOOKS_KEY = Symbol.for("pi.jeito.preHibernateHooks.v1");
(() => {
  const g = globalThis as Record<symbol, unknown>;
  let hooks = g[PRE_HIBERNATE_HOOKS_KEY] as Set<() => void | Promise<void>> | undefined;
  if (!(hooks instanceof Set)) {
    hooks = new Set();
    g[PRE_HIBERNATE_HOOKS_KEY] = hooks;
  }
  hooks.add(() => shutdownAllLspServices());
})();
export async function queryLspRename(
  filePath: string,
  line: number,
  character: number,
  newName: string,
  options?: { root?: string; timeoutMs?: number; signal?: AbortSignal; preloadFiles?: string[]; settleMs?: number },
): Promise<any | undefined> {
  return pool().queryRename(filePath, line, character, newName, options);
}
export async function queryLspWillRenameFiles(
  oldFilePath: string,
  newFilePath: string,
  options?: { root?: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<any | undefined> {
  return pool().queryWillRenameFiles(oldFilePath, newFilePath, options);
}
export function primaryServerId(filePath: string): string | undefined { return pool().primaryServerId(filePath); }
export function getServersForFileWithConfig(filePath: string): ConfiguredServer[] { return pool().getConfiguredServers(filePath); }

export function groupFilesByPrimaryServer(paths: string[]): ServerGroup[] {
  const groups = new Map<string, ServerGroup>();
  for (const filePath of paths) {
    const id = primaryServerId(filePath) ?? "unknown";
    let group = groups.get(id);
    if (!group) { group = { id, files: [] }; groups.set(id, group); }
    group.files.push(filePath);
  }
  return [...groups.values()];
}

export async function runPerServerGroups(
  groups: ServerGroup[],
  concurrency: number,
  worker: (group: ServerGroup) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (groups.length === 0) return;
  const width = Math.max(1, Math.min(Math.floor(concurrency) || 1, groups.length));
  let index = 0;
  const runWorker = async () => {
    while (index < groups.length) {
      const current = groups[index++]!;
      if (signal?.aborted) return;
      await worker(current);
    }
  };
  await Promise.all(Array.from({ length: width }, () => runWorker()));
}

export function isWarm(root: string, lang: string): boolean {
  return activePool ? activePool.isWarm(root, lang) : false;
}

export function resolveLspProjectRoot(filePath: string, workspaceRoot?: string): { serverId: string; root: string } | undefined {
  return pool().resolveProjectRoot(filePath, workspaceRoot);
}
export function isUnconfiguredTypeScriptProject(filePath: string, workspaceRoot?: string): boolean {
  const p = pool();
  const spec = p.getSpecsForFile(filePath)[0];
  if (!spec || spec.id !== "typescript") return false;
  const resolved = p.resolveProjectRoot(filePath, workspaceRoot);
  if (!resolved) return false;
  return p.isUnconfiguredBuiltinTs(filePath, spec, resolved.root, workspaceRoot);
}

export function onLspIdleShutdown(listener: IdleShutdownListener): () => void {
  idleShutdownListeners.add(listener);
  return () => { idleShutdownListeners.delete(listener); };
}

export async function queryWarmHover(filePath: string, line: number, character: number, options?: WarmQueryOptions): Promise<unknown | undefined> {
  const conn = activePool?.findWarmConnection(filePath, options?.root);
  return conn ? conn.queryWarm("textDocument/hover", filePath, line, character, options) : undefined;
}

export async function queryWarmDefinition(filePath: string, line: number, character: number, options?: WarmQueryOptions): Promise<unknown | undefined> {
  const conn = activePool?.findWarmConnection(filePath, options?.root);
  return conn ? conn.queryWarm("textDocument/definition", filePath, line, character, options) : undefined;
}

export async function queryWarmReferences(filePath: string, line: number, character: number, options?: WarmQueryOptions): Promise<unknown | undefined> {
  const conn = activePool?.findWarmConnection(filePath, options?.root);
  return conn ? conn.queryWarm("textDocument/references", filePath, line, character, options) : undefined;
}

export async function peekWarmFileDiagnostics(
  filePath: string,
  options: { root?: string; deadlineMs?: number; signal?: AbortSignal; content?: string } = {},
): Promise<LspDiagnostic[] | undefined> {
  const conn = activePool?.findWarmConnection(filePath, options.root);
  if (!conn) return undefined;
  const diags = await conn.peekDiagnostics(filePath, options.deadlineMs ?? 150, options.signal, options.content);
  if (diags && activePool?.isUnconfiguredBuiltinTs(filePath, conn.spec, conn.root, options.root)) {
    return filterZeroNodeModulesTsDiagnostics(diags);
  }
  return diags;
}

export async function syncWarmDocuments(
  cwd: string,
  docs: ReadonlyArray<{ filePath: string; content: string | null }>,
  options: { signal?: AbortSignal; barrierTimeoutMs?: number } = {},
): Promise<number> {
  if (!activePool || docs.length === 0 || options.signal?.aborted) return 0;
  const byConn = new Map<LspConnection, Array<{ filePath: string; content: string | null }>>();
  for (const doc of docs) {
    const warm = activePool.findWarmConnection(doc.filePath, cwd) ?? activePool.findWarmConnection(doc.filePath);
    if (!warm) continue;
    let list = byConn.get(warm);
    if (!list) { list = []; byConn.set(warm, list); }
    list.push(doc);
  }
  if (byConn.size === 0) return 0;
  const counts = await Promise.all(
    [...byConn.entries()].map(([conn, list]) => conn.syncDocumentsBatch(list, options).catch(() => 0)),
  );
  return counts.reduce((sum, n) => sum + n, 0);
}

export async function queryWarmCodeActions(
  cwd: string,
  filePath: string,
  range: LspDiagnostic["range"],
  diagnostics: LspDiagnostic[],
  deadlineMs = 250,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const conn = activePool?.findWarmConnection(filePath, cwd) ?? activePool?.findWarmConnection(filePath);
  return conn ? conn.queryCodeActions(filePath, range, diagnostics, deadlineMs, signal) : undefined;
}

export interface VirtualLspOverlayItem {
  filePath: string;
  content: string | null;
  beforeContent?: string;
}

export interface VirtualLspOverlayResult {
  status: "warm" | "cold_skipped" | "unsupported";
  diagnosticsByPath: Map<string, LspDiagnostic[]>;
  baselinesByPath: Map<string, LspDiagnostic[]>;
  coldFiles: string[];
}

/**
 * Counterfactual virtual LSP overlay across one or more proposed file edits (0 disk writes).
 * - When a file's LSP server is warm: runs `conn.withVirtualOverlay` with `settleMs: 650, maxDiagnosticsWaitMs: 2_500`
 *   and unconditionally restores `openDocs` to real disk bytes in `finally`.
 * - When cold: returns `"cold_skipped"` immediately without blocking and triggers background prewarm!
 */
export async function withVirtualLspOverlay<T>(
  overlays: ReadonlyArray<VirtualLspOverlayItem>,
  fn: (overlay: VirtualLspOverlayResult) => Promise<T> | T,
  options: {
    root?: string;
    settleMs?: number;
    maxDiagnosticsWaitMs?: number;
    signal?: AbortSignal;
    prewarmCold?: boolean;
  } = {},
): Promise<T> {
  const settleMs = options.settleMs ?? 650;
  const maxDiagnosticsWaitMs = options.maxDiagnosticsWaitMs ?? 2_500;
  const diagnosticsByPath = new Map<string, LspDiagnostic[]>();
  const baselinesByPath = new Map<string, LspDiagnostic[]>();
  const coldFiles: string[] = [];

  // Group supported files by warm LspConnection; record cold files for non-blocking prewarm.
  const byConn = new Map<LspConnection, VirtualLspOverlayItem[]>();
  let anySupported = false;
  for (const item of overlays) {
    if (!pool().supportsLSP(item.filePath)) continue;
    anySupported = true;
    const warm = activePool?.findWarmConnection(item.filePath, options.root)
      ?? activePool?.findWarmConnection(item.filePath);
    if (!warm) {
      coldFiles.push(item.filePath);
      if (options.prewarmCold !== false && item.content !== null) {
        // Non-blocking background prewarm using real disk bytes (never virtual shadow bytes!)
        void readFile(item.filePath, "utf8")
          .then(diskText => pool().touchFile(item.filePath, diskText, { maxDiagnosticsWaitMs: 2_500 }))
          .catch(() => {});
      }
      continue;
    }
    let list = byConn.get(warm);
    if (!list) { list = []; byConn.set(warm, list); }
    list.push(item);
  }

  if (!anySupported) {
    return await fn({ status: "unsupported", diagnosticsByPath, baselinesByPath, coldFiles });
  }
  if (byConn.size === 0) {
    return await fn({ status: "cold_skipped", diagnosticsByPath, baselinesByPath, coldFiles });
  }

  await Promise.all([...byConn.entries()].map(async ([conn, items]) => {
    await conn.withVirtualOverlay(
      items,
      async ({ syncVirtual, touchVirtual, peekBaseline }) => {
        for (const item of items) {
          if (item.content === null) continue;
          const base = await peekBaseline(item.filePath, item.beforeContent).catch(() => undefined);
          if (base) baselinesByPath.set(item.filePath, base);
        }
        // Sync ALL overlay documents first so cross-file virtual edits resolve together regardless of array order!
        for (const item of items) {
          if (item.content === null || options.signal?.aborted) continue;
          syncVirtual(item.filePath, item.content);
        }
        for (const item of items) {
          if (item.content === null || options.signal?.aborted) continue;
          try {
            const diags = await touchVirtual(item.filePath, item.content, {
              settleMs,
              maxDiagnosticsWaitMs,
              signal: options.signal,
            });
            diagnosticsByPath.set(item.filePath, [...diags]);
          } catch {
            // Timeouts/aborts never poison restoration in finally.
          }
        }
      },
      { settleMs, maxDiagnosticsWaitMs, signal: options.signal },
    );
  }));

  const status: VirtualLspOverlayResult["status"] = coldFiles.length > 0 && diagnosticsByPath.size === 0
    ? "cold_skipped"
    : "warm";
  return await fn({ status, diagnosticsByPath, baselinesByPath, coldFiles });
}
