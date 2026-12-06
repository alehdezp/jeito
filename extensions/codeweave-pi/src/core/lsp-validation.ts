import { existsSync, readFileSync } from "node:fs";
import { readFile, stat, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { expandGlobFiles, hasGlobPattern, walkFiles } from "./walk.ts";
import { expandTilde } from "./path-resolve.ts";
import { type HarnessEnvelope } from "./harness-result.ts";
import { isUnconfiguredTypeScriptProject, isWarm, onLspIdleShutdown, peekWarmFileDiagnostics, primaryServerId, queryWarmCodeActions as queryWarmCodeActionsClient, resolveLspProjectRoot, type LspDiagnostic } from "./lsp-client.ts";
export interface LspFileResult {
  path: string;
  status: "diagnostics" | "clean" | "unconfirmed" | "unsupported" | "unavailable" | "skipped";
  diagnostics: Array<{ severity?: number; message?: string; range?: unknown; source?: string; code?: unknown }>;
  note?: string;
}
export interface LspValidationResult { root: string; files: LspFileResult[]; text: string; envelope?: HarnessEnvelope; }
export interface LspProgress { phase: "detecting" | "warming" | "checking"; completed: number; total: number; }

interface LspServiceLike {
  supportsLSP(path: string): boolean;
  touchFile(path: string, content: string, options: Record<string, unknown>): Promise<any[] | undefined>;
  shutdown(): Promise<unknown>;
}
interface ServerGroup { id?: string; files: string[]; }
export interface LspDependencies {
  initConfig(root: string): Promise<unknown>;
  getService(): LspServiceLike;
  groupFiles(paths: string[]): ServerGroup[];
  runGroups(groups: ServerGroup[], concurrency: number, worker: (group: ServerGroup) => Promise<void>, signal?: AbortSignal): Promise<void>;
  resetService(): void;
}

const OWNER = Symbol.for("jeito-codeweave-pi.lsp.v1");
const globals = globalThis as typeof globalThis & { [OWNER]?: { service: LspServiceLike; resetService: () => void } };
const DEFAULT_DEADLINE_MS = 30_000;

export async function validateLspPaths(input: {
  cwd: string;
  paths: string[];
  root?: string;
  limit?: number;
  includeWarnings?: boolean;
  signal?: AbortSignal;
  deadlineMs?: number;
  onProgress?: (progress: LspProgress) => void;
  dependencies?: LspDependencies;
}): Promise<LspValidationResult> {
  const limit = Math.min(100, Math.max(1, input.limit ?? 100));
  if (!Array.isArray(input.paths) || input.paths.length === 0) throw new Error("lsp_validate requires at least one path.");
  const rootInput = resolve(input.cwd, input.root ?? ".");
  const root = await realpath(rootInput);
  const collected = await collectRequestedFiles(root, input.paths, limit, input.signal);
  const requested = collected.files;
  const dependencies = input.dependencies ?? await loadDefaultDependencies();
  const deadlineMs = boundedDeadline(input.deadlineMs);

  input.onProgress?.({ phase: "detecting", completed: 0, total: requested.length });
  await dependencies.initConfig(root);
  let owner = globals[OWNER];
  if (!owner) {
    owner = { service: dependencies.getService(), resetService: dependencies.resetService };
    globals[OWNER] = owner;
  }
  const service = owner.service;

  const byPath = new Map<string, LspFileResult>();
  const supported: string[] = [];
  const keptRequested: Array<{ path: string; note?: string; fromDirectory?: boolean }> = [];
  for (const item of requested) {
    if (item.note) {
      byPath.set(item.path, { path: item.path, status: "skipped", diagnostics: [], note: item.note });
      keptRequested.push(item);
    } else if (!service.supportsLSP(item.path)) {
      // Silently skip non-LSP files (e.g. .json configs) discovered during directory expansion;
      // only report Unsupported on explicitly named file paths!
      if (item.fromDirectory) continue;
      byPath.set(item.path, { path: item.path, status: "unsupported", diagnostics: [], note: "No primary language server candidate." });
      keptRequested.push(item);
    } else {
      supported.push(item.path);
      keptRequested.push(item);
    }
  }

  const groups = dependencies.groupFiles(supported);
  let warmed = 0;
  let checked = 0;
  await dependencies.runGroups(groups, Math.max(1, groups.length), async group => {
    if (input.signal?.aborted) {
      for (const path of group.files) byPath.set(path, cancelled(path));
      return;
    }
    input.onProgress?.({ phase: "warming", completed: warmed, total: groups.length });
    for (const [groupIndex, path] of group.files.entries()) {
      if (input.signal?.aborted) { byPath.set(path, cancelled(path)); continue; }
      input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
      try {
        const content = await readFile(path, "utf8");
        const touched = await runBounded(signal => service.touchFile(path, content, {
          diagnostics: "document",
          maxDiagnosticsWaitMs: deadlineMs,
          ...(groupIndex === 0 ? { maxClientWaitMs: deadlineMs } : {}),
          signal,
        }), input.signal, deadlineMs);
        if (touched.status === "aborted") byPath.set(path, cancelled(path));
        else if (touched.status === "timeout") byPath.set(path, { path, status: "unconfirmed", diagnostics: [], note: "Diagnostics timed out before confirmation." });
        else if (touched.status === "error") byPath.set(path, { path, status: "unavailable", diagnostics: [], note: errorText(touched.error) });
        else {
          const diagnostics = touched.value;
          if (!diagnostics) {
            byPath.set(path, { path, status: "unavailable", diagnostics: [], note: "Primary server candidate did not become available." });
          } else if ((diagnostics as any).inconclusive === true) byPath.set(path, { path, status: "unconfirmed", diagnostics: [], note: "Diagnostics timed out or were otherwise unconfirmed." });
          else {
            const maxSeverity = input.includeWarnings ? 2 : 1;
            const filtered = diagnostics.filter((diagnostic: any) => Number(diagnostic.severity ?? 1) <= maxSeverity);
            byPath.set(path, { path, status: filtered.length ? "diagnostics" : "clean", diagnostics: filtered });
          }
        }
      } catch (error) {
        byPath.set(path, { path, status: "unavailable", diagnostics: [], note: errorText(error) });
      } finally {
        if (groupIndex === 0) {
          warmed++;
          input.onProgress?.({ phase: "warming", completed: warmed, total: groups.length });
        }
        checked++;
        input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
      }
    }
  }, input.signal);

  const files = keptRequested.map(item => byPath.get(item.path) ?? { path: item.path, status: "unconfirmed" as const, diagnostics: [], note: "Validation did not complete." });
  const provenanceFooter = formatLspProvenanceFooter(root, files, groups);
  const overflowNote = collected.overflowCount > 0
    ? `Note: ${collected.overflowCount} additional file(s) exceeded limit=${limit} and were not checked; narrow paths or raise limit up to 100.`
    : undefined;
  const baseText = renderLspResults(files, provenanceFooter);
  const text = overflowNote ? `${baseText}\n${overflowNote}` : baseText;
  return { root, files, text, envelope: lspEnvelope(files, overflowNote) };
}

export async function shutdownLspValidation(): Promise<void> {
  prewarmedKeys.clear();
  const owner = globals[OWNER];
  if (owner) {
    await owner.service.shutdown().catch(() => {});
    delete globals[OWNER];
    owner.resetService();
  }
  const { shutdownAllLspServices } = await import("./lsp-client.ts");
  await shutdownAllLspServices().catch(() => {});
}

export const validateFilesWithLsp = validateLspPaths;

const PREWARM_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".pyi", ".go"]);
const HEAVY_PREWARM_SERVER_IDS = new Set(["rust", "rust-analyzer", "java", "jdtls", "kotlin", "kotlin-language-server", "clangd"]);
const FAST_PREWARM_SERVER_IDS = new Set(["typescript", "python", "go"]);
const MAX_PREWARM_FILE_BYTES = 512 * 1024;
const MAX_GO_MOD_PREWARM_BYTES = 64 * 1024;
const prewarmedKeys = new Set<string>();

onLspIdleShutdown(({ serverId, root }) => {
  prewarmedKeys.delete(`${serverId}::${root}`);
});

function isRunningUnderTestRunner(): boolean {
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (process.env.VITEST || process.env.JEST_WORKER_ID) return true;
  if (process.execArgv.some(arg => arg === "--test" || arg.startsWith("--test-"))) return true;
  if (process.argv.some(arg => arg === "--test" || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg))) return true;
  return false;
}

export function resetLspPrewarmState(): void {
  prewarmedKeys.clear();
}

/**
 * Strictly non-blocking background LSP pre-warm triggered on first code read in a mutating session.
 * Skips read-only sessions and heavy compiler-lock daemons (rust-analyzer, jdtls, kotlin, clangd).
 * Deduplicated once per coalesced (serverId, workspaceRoot); silent no-op in test runners unless
 * JEITO_ENABLE_LSP_PREWARM=1 is explicitly set.
 */
export function prewarmLspForFile(
  filePath: string,
  root: string,
  options?: { hasSession?: boolean; canMutate?: boolean; dependencies?: LspDependencies },
): void {
  if (!filePath || !root) return;
  if (options?.canMutate === false) return;
  if (process.env.JEITO_DISABLE_LSP_PREWARM === "1") return;
  const forceEnable = process.env.JEITO_ENABLE_LSP_PREWARM === "1";
  if (!forceEnable) {
    if (isRunningUnderTestRunner()) return;
    if (options?.hasSession === false) return;
  }
  const ext = extname(filePath).toLowerCase();
  if (!PREWARM_EXTENSIONS.has(ext)) return;
  const serverId = primaryServerId(filePath);
  if (!serverId || HEAVY_PREWARM_SERVER_IDS.has(serverId) || !FAST_PREWARM_SERVER_IDS.has(serverId)) return;
  const resolvedRoot = resolve(root);
  if (serverId === "typescript" && isUnconfiguredTypeScriptProject(filePath, resolvedRoot)) return;
  const lspResolved = resolveLspProjectRoot(filePath, resolvedRoot);
  if (!lspResolved) return;
  const dedupeRoot = lspResolved.root;
  const key = `${serverId}::${dedupeRoot}`;
  if (prewarmedKeys.has(key) || isWarm(dedupeRoot, serverId)) return;
  prewarmedKeys.add(key);
  setImmediate(() => {
    void (async () => {
      try {
        const canonRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
        const canonFile = await realpath(filePath).catch(() => filePath);
        const info = await stat(canonFile).catch(() => undefined);
        if (!info || !info.isFile() || info.size > MAX_PREWARM_FILE_BYTES) return;
        if (serverId === "go") {
          const goMod = await stat(join(dedupeRoot, "go.mod")).catch(() => undefined);
          if (goMod && goMod.size > MAX_GO_MOD_PREWARM_BYTES) return;
        }
        const deps = options?.dependencies ?? await loadDefaultDependencies();
        await deps.initConfig(canonRoot);
        let owner = globals[OWNER];
        if (!owner) {
          owner = { service: deps.getService(), resetService: deps.resetService };
          globals[OWNER] = owner;
        }
        if (!owner.service.supportsLSP(canonFile)) return;
        const content = await readFile(canonFile, "utf8");
        await owner.service.touchFile(canonFile, content, {
          diagnostics: "document",
          maxClientWaitMs: 15_000,
          maxDiagnosticsWaitMs: 5_000,
        });
      } catch {
        // Fire-and-forget pre-warm must never surface errors to callers.
      }
    })();
  });
}
/** Fast non-spawning peek at warm LSP diagnostics before an edit writes to disk (0 ms when cold). */
export async function peekWarmDiagnostics(
  cwd: string,
  filePaths: string[],
  options: {
    deadlineMs?: number;
    signal?: AbortSignal;
    isLspWarm?: (cwd: string, filePath: string) => boolean;
    includeWarnings?: boolean;
    contentByPath?: Map<string, string>;
  } = {},
): Promise<Map<string, LspDiagnostic[]>> {
  const out = new Map<string, LspDiagnostic[]>();
  if (filePaths.length === 0 || options.signal?.aborted) return out;
  const deadlineMs = Math.min(150, Math.max(10, options.deadlineMs ?? 150));
  const maxSeverity = options.includeWarnings ? 2 : 1;
  const isWarmFn = options.isLspWarm ?? ((root: string, fp: string) => {
    const serverId = primaryServerId(fp);
    if (!serverId) return false;
    return isWarm(resolve(fp, ".."), serverId) || isWarm(root, serverId);
  });
  await Promise.all(filePaths.map(async filePath => {
    if (!isWarmFn(cwd, filePath)) return;
    const content = options.contentByPath?.get(filePath);
    const diags = await peekWarmFileDiagnostics(filePath, { root: cwd, deadlineMs, signal: options.signal, content }).catch(() => undefined);
    if (diags !== undefined) {
      out.set(filePath, diags.filter(d => Number(d.severity ?? 1) <= maxSeverity));
    }
  }));
  return out;
}

/** Query the top preferred/first quickfix title from an already-warm language server (<= 250 ms). */
export async function queryWarmCodeActions(
  cwd: string,
  filePath: string,
  range: LspDiagnostic["range"],
  diagnostics: LspDiagnostic[],
  deadlineMs = 250,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return queryWarmCodeActionsClient(cwd, filePath, range, diagnostics, deadlineMs, signal);
}

async function loadDefaultDependencies(): Promise<LspDependencies> {
  const module = await import("./lsp-client.ts");
  return {
    initConfig: module.initLSPConfig,
    getService: module.getLSPService,
    groupFiles: module.groupFilesByPrimaryServer,
    runGroups: module.runPerServerGroups,
    resetService: () => module.resetLSPService(),
  };
}

async function collectRequestedFiles(
  root: string,
  paths: string[],
  limit: number,
  signal?: AbortSignal,
): Promise<{ files: Array<{ path: string; note?: string; fromDirectory?: boolean }>; overflowCount: number }> {
  const ordered: Array<{ path: string; note?: string; fromDirectory?: boolean }> = [];
  const seen = new Set<string>();
  let overflowCount = 0;
  for (const authored of paths) {
    if (signal?.aborted) break;
    const expanded = expandTilde(authored.trim());
    const candidate = isAbsolute(expanded) ? expanded : resolve(root, expanded);
    const canonical = await realpath(candidate).catch(() => undefined);
    if (!canonical && hasGlobPattern(expanded)) {
      const globbed = await expandGlobFiles(root, expanded, { limit: limit + 1, signal });
      if (globbed.files.length === 0) {
        ordered.push({ path: candidate, note: `Glob matched 0 files: ${authored}` });
        continue;
      }
      const globCanon: string[] = [];
      for (const f of globbed.files) {
        const rp = await realpath(f).catch(() => f);
        globCanon.push(rp);
      }
      globCanon.sort((a, b) => a.localeCompare(b));
      for (const file of globCanon) {
        if (seen.has(file)) continue;
        if (seen.size >= limit) {
          overflowCount++;
          continue;
        }
        seen.add(file);
        ordered.push({ path: file, fromDirectory: true });
      }
      if (globbed.totalMatched > globbed.files.length) {
        overflowCount += globbed.totalMatched - globbed.files.length;
      }
      continue;
    }
    if (!canonical) { ordered.push({ path: candidate, note: "Path does not exist." }); continue; }
    const info = await stat(canonical);
    const found: string[] = [];
    let fromDirectory = false;
    if (info.isFile()) found.push(canonical);
    else if (info.isDirectory()) {
      fromDirectory = true;
      for await (const file of walkFiles(canonical, limit + 1, { signal })) found.push(await realpath(file));
    }
    else { ordered.push({ path: canonical, note: "Path is not a regular file or directory." }); continue; }
    found.sort((a, b) => a.localeCompare(b));
    for (const file of found) {
      if (seen.has(file)) continue;
      if (seen.size >= limit) {
        overflowCount++;
        continue;
      }
      seen.add(file);
      ordered.push({ path: file, fromDirectory });
    }
  }
  return { files: ordered, overflowCount };
}

function cancelled(path: string): LspFileResult { return { path, status: "unconfirmed", diagnostics: [], note: "Cancelled before confirmation." }; }
function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function boundedDeadline(value?: number): number { return Number.isFinite(value) && Number(value) > 0 ? Math.min(120_000, Math.floor(Number(value))) : DEFAULT_DEADLINE_MS; }

type Bounded<T> = { status: "value"; value: T } | { status: "timeout" } | { status: "aborted" } | { status: "error"; error: unknown };
async function runBounded<T>(operation: (signal: AbortSignal) => Promise<T>, parent: AbortSignal | undefined, timeoutMs: number): Promise<Bounded<T>> {
  if (parent?.aborted) return { status: "aborted" };
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let parentAbort: (() => void) | undefined;
  const timeout = new Promise<Bounded<T>>(resolveResult => {
    timer = setTimeout(() => { controller.abort(); resolveResult({ status: "timeout" }); }, timeoutMs);
    timer.unref?.();
  });
  const aborted = parent ? new Promise<Bounded<T>>(resolveResult => {
    parentAbort = () => { controller.abort(); resolveResult({ status: "aborted" }); };
    parent.addEventListener("abort", parentAbort, { once: true });
  }) : new Promise<Bounded<T>>(() => {});
  const value = Promise.resolve().then(() => operation(controller.signal)).then(result => ({ status: "value", value: result } as const), error => controller.signal.aborted ? ({ status: parent?.aborted ? "aborted" : "timeout" } as const) : ({ status: "error", error } as const));
  try { return await Promise.race([value, timeout, aborted]); }
  finally { if (timer) clearTimeout(timer); if (parentAbort) parent?.removeEventListener("abort", parentAbort); }
}

function stripJsonCommentsForTsconfig(raw: string): string {
  return raw
    .replace(/"(?:\\.|[^"\\\r\n])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (m) => (m[0] === "/" ? " " : m))
    .replace(/,\s*([}\]])/g, "$1");
}

function inspectTsLspProvenance(root: string, tsFiles: LspFileResult[]): { configMode: string; hasLocalNodeTypes: boolean } {
  const startDirs = [tsFiles[0] ? dirname(tsFiles[0].path) : root, root];
  let configMode = "default-config";
  let foundConfig = false;
  let hasLocalNodeTypes = false;

  for (const startDir of startDirs) {
    let cur = resolve(startDir);
    for (let depth = 0; depth < 6; depth++) {
      if (!hasLocalNodeTypes && existsSync(join(cur, "node_modules", "@types", "node"))) {
        hasLocalNodeTypes = true;
      }
      if (!foundConfig) {
        const tsconfigPath = join(cur, "tsconfig.json");
        if (existsSync(tsconfigPath)) {
          foundConfig = true;
          try {
            const parsed = JSON.parse(stripJsonCommentsForTsconfig(readFileSync(tsconfigPath, "utf8")));
            const strictVal = parsed?.compilerOptions?.strict;
            if (strictVal === true) configMode = "strict";
            else if (strictVal === false) configMode = "non-strict";
            else configMode = "tsconfig";
          } catch {
            configMode = "tsconfig";
          }
        }
      }
      if (existsSync(join(cur, ".git"))) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return { configMode, hasLocalNodeTypes };
}

function formatLspProvenanceFooter(root: string, files: LspFileResult[], groups: ServerGroup[]): string | undefined {
  const checkedFiles = files.filter((f) => f.status === "clean" || f.status === "diagnostics");
  if (checkedFiles.length === 0) return undefined;

  const serverLabels = new Set<string>();
  for (const g of groups) {
    if (!g.id) continue;
    serverLabels.add(g.id === "typescript" ? "tsserver" : g.id);
  }
  if (serverLabels.size === 0) {
    for (const f of checkedFiles) {
      const ext = extname(f.path).toLowerCase();
      if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) serverLabels.add("tsserver");
      else if (ext === ".py" || ext === ".pyi") serverLabels.add("python");
      else if (ext === ".go") serverLabels.add("go");
      else if (ext === ".rs") serverLabels.add("rust");
    }
  }
  const serverStr = serverLabels.size > 0 ? [...serverLabels].join("+") : "lsp";
  const bits: string[] = [serverStr];
  if (serverLabels.has("tsserver")) {
    const tsFiles = checkedFiles.filter((f) => /\.(?:[cm]?[jt]sx?)$/i.test(f.path));
    const prov = inspectTsLspProvenance(root, tsFiles);
    bits.push(prov.configMode);
    if (!prov.hasLocalNodeTypes) {
      bits.push("bundled @types/node fallback");
    }
  }
  bits.push(`${checkedFiles.length} file(s) checked`);
  return `[LSP: ${bits.join(" · ")}]`;
}

function renderLspResults(files: LspFileResult[], provenanceFooter?: string): string {
  if (files.length === 0) return "LSP validation: no files resolved.";
  const rows = ["LSP validation:"];
  for (const file of files) {
    rows.push(`${file.status === "diagnostics" ? "Diagnostics" : file.status[0]!.toUpperCase() + file.status.slice(1)}: ${file.path}${file.note ? ` — ${file.note}` : ""}`);
    for (const diagnostic of file.diagnostics) {
      const start = (diagnostic.range as { start?: { line?: unknown; character?: unknown } } | undefined)?.start;
      const loc = start && Number.isSafeInteger(start.line)
        ? ` at ${Number(start.line) + 1}:${Number.isSafeInteger(start.character) ? Number(start.character) + 1 : 1}`
        : "";
      rows.push(`  severity ${diagnostic.severity ?? "?"}${loc}: ${diagnostic.message ?? "diagnostic"}`);
    }
  }
  if (files.some(file => file.status === "unconfirmed")) rows.push("Retry guidance: do not rerun the unchanged validation. Change the diagnostic hypothesis, server/setup state, scope, or input; otherwise retain the result as unconfirmed and use a distinct owning check.");
  if (provenanceFooter) rows.push(provenanceFooter);
  return rows.join("\n");
}

function lspEnvelope(files: LspFileResult[], overflowNote?: string): HarnessEnvelope | undefined {
  if (files.length === 0) return undefined;
  const statuses = new Set(files.map(f => f.status));
  const hasUnavailable = statuses.has("unavailable");
  const hasUnconfirmed = statuses.has("unconfirmed");
  const hasUnsupported = statuses.has("unsupported");
  if (!hasUnavailable && !hasUnconfirmed && !hasUnsupported && !overflowNote) return undefined;
  if (!hasUnavailable && !hasUnconfirmed && !hasUnsupported && overflowNote) {
    return {
      status: "warning",
      summary: overflowNote,
      next_actions: ["Narrow paths or raise limit up to 100 to validate omitted files."],
      artifacts: [],
      diagnostics: [overflowNote],
    };
  }
  const next_actions = new Set<string>();
  let summary: string;
  let status: "success" | "warning" | "error";
  if (hasUnavailable) {
    summary = "One or more language servers could not be launched; diagnostics are unavailable for those files.";
    status = "warning";
    next_actions.add("Inspect the captured server stderr in the per-file unavailable note above and verify the language server binary/environment before rerunning.");
  } else if (hasUnconfirmed) {
    summary = "One or more checks timed out before confirmation; treat those files as not verified.";
    status = "warning";
    next_actions.add("Do not retry the unchanged validation; change the server/setup state, scope, input, or diagnostic hypothesis, or retain the result as unconfirmed and use a distinct owning check.");
  } else {
    summary = "One or more files have no configured primary language server candidate.";
    status = "warning";
    next_actions.add("Use navigation-debug if this extension should have a server for these files.");
  }
  const diagnostics: string[] = [];
  for (const f of files) {
    if (f.status === "unavailable" || f.status === "unconfirmed" || f.status === "unsupported") {
      diagnostics.push(`file=${f.path} status=${f.status}${f.note ? ` note=${f.note}` : ""}`);
    }
  }
  return { status, summary, next_actions: [...next_actions], artifacts: [], diagnostics };
}
