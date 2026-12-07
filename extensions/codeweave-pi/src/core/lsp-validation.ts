import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile, stat, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { expandGlobFiles, hasGlobPattern, walkFiles } from "./walk.ts";
import { expandTilde } from "./path-resolve.ts";
import { type HarnessEnvelope } from "./harness-result.ts";
import { isUnconfiguredTypeScriptProject, isWarm, onLspIdleShutdown, peekWarmFileDiagnostics, primaryServerId, queryWarmCodeActions as queryWarmCodeActionsClient, resolveLspProjectRoot, type LspDiagnostic } from "./lsp-client.ts";
export interface LspFileResult {
  path: string;
  status: "diagnostics" | "clean" | "unconfirmed" | "unsupported" | "unavailable" | "skipped";
  diagnostics: Array<{ severity?: number; message?: string; range?: unknown; source?: string; code?: unknown }>;
  preExistingDiagnostics?: Array<{ severity?: number; message?: string; range?: unknown; source?: string; code?: unknown }>;
  note?: string;
}
export interface LspValidationResult {
  root: string;
  files: LspFileResult[];
  text: string;
  envelope?: HarnessEnvelope;
  changedOnly?: boolean;
  preExistingErrorCount?: number;
  preExistingOutsideTouchedCount?: number;
}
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
  changedOnly?: boolean;
  changedContextLines?: number;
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
  const cargoBuckets = new Map<string, {
    workspaceRoot: string;
    packageDirs: Set<string>;
    packageNames: Set<string>;
    files: string[];
  }>();
  const lspGroups: ServerGroup[] = [];
  for (const group of groups) {
    if (!input.dependencies && group.id === "rust") {
      const remainingForLsp: string[] = [];
      for (const filePath of group.files) {
        const cargoInfo = findCargoWorkspaceForFile(filePath);
        if (cargoInfo && !isWarm(cargoInfo.workspaceRoot, "rust") && !isWarm(cargoInfo.packageDir, "rust")) {
          let bucket = cargoBuckets.get(cargoInfo.workspaceRoot);
          if (!bucket) {
            bucket = {
              workspaceRoot: cargoInfo.workspaceRoot,
              packageDirs: new Set(),
              packageNames: new Set(),
              files: [],
            };
            cargoBuckets.set(cargoInfo.workspaceRoot, bucket);
          }
          bucket.packageDirs.add(cargoInfo.packageDir);
          if (cargoInfo.packageName) bucket.packageNames.add(cargoInfo.packageName);
          bucket.files.push(filePath);
        } else {
          remainingForLsp.push(filePath);
        }
      }
      if (remainingForLsp.length > 0) {
        lspGroups.push({ ...group, files: remainingForLsp });
      }
    } else {
      lspGroups.push(group);
    }
  }

  const cargoToolLabels = new Set<string>();
  let outsideTouchedPreExistingCount = 0;
  if (cargoBuckets.size > 0) {
    const cargoTimeoutMs = Math.min(25_000, deadlineMs);
    const useClippy = input.changedOnly === true || input.includeWarnings === true;
    for (const bucket of cargoBuckets.values()) {
      if (input.signal?.aborted) {
        for (const p of bucket.files) byPath.set(p, cancelled(p));
        continue;
      }
      input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
      const cargoRes = await runCargoJsonDiagnostics({
        workspaceRoot: bucket.workspaceRoot,
        packageDirs: [...bucket.packageDirs],
        packageNames: [...bucket.packageNames],
        targetPaths: bucket.files,
        includeWarnings: input.includeWarnings === true,
        useClippy,
        timeoutMs: cargoTimeoutMs,
        signal: input.signal,
      });
      if (cargoRes.toolLabel) cargoToolLabels.add(cargoRes.toolLabel);
      outsideTouchedPreExistingCount += cargoRes.outsideTouchedCount;
      for (const filePath of bucket.files) {
        const canon = safeRealpathSync(filePath);
        if (cargoRes.aborted) {
          byPath.set(filePath, cancelled(filePath));
        } else if (cargoRes.timedOut) {
          byPath.set(filePath, { path: filePath, status: "unconfirmed", diagnostics: [], note: cargoRes.errorNote ?? "Cargo diagnostics timed out before confirmation." });
        } else if (!cargoRes.ok) {
          byPath.set(filePath, { path: filePath, status: "unavailable", diagnostics: [], note: cargoRes.errorNote ?? "Cargo diagnostics failed to run." });
        } else {
          const diags = cargoRes.diagnosticsByCanonicalPath.get(canon) ?? [];
          byPath.set(filePath, { path: filePath, status: diags.length > 0 ? "diagnostics" : "clean", diagnostics: diags });
        }
        checked++;
        input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
      }
    }
  }

  await dependencies.runGroups(lspGroups, Math.max(1, lspGroups.length), async group => {
    if (input.signal?.aborted) {
      for (const path of group.files) byPath.set(path, cancelled(path));
      return;
    }
    input.onProgress?.({ phase: "warming", completed: warmed, total: lspGroups.length });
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
          input.onProgress?.({ phase: "warming", completed: warmed, total: lspGroups.length });
        }
        checked++;
        input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
      }
    }
  }, input.signal);

  const files = keptRequested.map(item => byPath.get(item.path) ?? { path: item.path, status: "unconfirmed" as const, diagnostics: [], note: "Validation did not complete." });
  let changedOnlyNote: string | undefined;
  let preExistingErrorCount = 0;
  const changedContextLines = Math.max(0, Math.min(20, Math.trunc(input.changedContextLines ?? 2)));
  if (input.changedOnly === true) {
    const diffInfo = collectGitChangedLineRanges(root, files, changedContextLines);
    if (!diffInfo.isGitRepo) {
      changedOnlyNote = "not a git repository; showing all diagnostics";
    } else if (!diffInfo.hasHead) {
      changedOnlyNote = "no git HEAD commit yet; treating all lines as changed";
    } else {
      for (const file of files) {
        if (file.status !== "diagnostics" || file.diagnostics.length === 0) continue;
        const canon = safeRealpathSync(file.path);
        if (diffInfo.untrackedCanonicalPaths.has(canon)) continue;
        const ranges = diffInfo.rangesByCanonicalPath.get(canon) ?? [];
        const onChanged: LspFileResult["diagnostics"] = [];
        const outsideDiff: LspFileResult["diagnostics"] = [];
        for (const diag of file.diagnostics) {
          const line = extractDiagnosticStartLineOneBased(diag);
          if (line !== undefined && lineIntersectsRanges(line, ranges)) {
            onChanged.push(diag);
          } else {
            outsideDiff.push(diag);
          }
        }
        if (outsideDiff.length > 0) {
          file.preExistingDiagnostics = outsideDiff;
          preExistingErrorCount += outsideDiff.filter(d => Number(d.severity ?? 1) === 1).length;
        }
        file.diagnostics = onChanged;
        if (onChanged.length === 0) {
          file.status = "clean";
        }
      }
    }
  }
  const provenanceFooter = formatLspProvenanceFooter(
    root,
    files,
    lspGroups,
    input.changedOnly === true,
    cargoToolLabels,
    outsideTouchedPreExistingCount,
  );
  const overflowNote = collected.overflowCount > 0
    ? `Note: ${collected.overflowCount} additional file(s) exceeded limit=${limit} and were not checked; narrow paths or raise limit up to 100.`
    : undefined;
  const baseText = renderLspResults(files, provenanceFooter, input.changedOnly === true ? { contextLines: changedContextLines, note: changedOnlyNote } : undefined);
  const text = overflowNote ? `${baseText}\n${overflowNote}` : baseText;
  return {
    root,
    files,
    text,
    envelope: lspEnvelope(files, overflowNote),
    ...(input.changedOnly === true ? { changedOnly: true, preExistingErrorCount } : {}),
    ...(outsideTouchedPreExistingCount > 0 ? { preExistingOutsideTouchedCount: outsideTouchedPreExistingCount } : {}),
  };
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

function formatLspProvenanceFooter(
  root: string,
  files: LspFileResult[],
  groups: ServerGroup[],
  changedOnly = false,
  cargoToolLabels?: ReadonlySet<string>,
  outsideTouchedPreExistingCount = 0,
): string | undefined {
  const checkedFiles = files.filter((f) => f.status === "clean" || f.status === "diagnostics");
  if (checkedFiles.length === 0) return undefined;

  const serverLabels = new Set<string>();
  for (const g of groups) {
    if (!g.id) continue;
    serverLabels.add(g.id === "typescript" ? "tsserver" : g.id);
  }
  if (cargoToolLabels) {
    for (const label of cargoToolLabels) serverLabels.add(label);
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
  if (changedOnly) bits.push("changedOnly");
  if (outsideTouchedPreExistingCount > 0) {
    bits.push(`${outsideTouchedPreExistingCount} pre-existing outside touched files`);
  }
  return `[LSP: ${bits.join(" · ")}]`;
}

interface CargoWorkspaceInfo {
  workspaceRoot: string;
  packageDir: string;
  packageName?: string;
}

function parseCargoPackageName(tomlText: string): string | undefined {
  let inPackage = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      inPackage = /^\[package\]$/i.test(line);
      continue;
    }
    if (inPackage) {
      const m = /^name\s*=\s*["']([^"']+)["']/.exec(line);
      if (m?.[1]) return m[1].trim();
    }
  }
  return undefined;
}

function hasCargoWorkspaceSection(tomlText: string): boolean {
  return /^\s*\[workspace\]/m.test(tomlText);
}

export function findCargoWorkspaceForFile(filePath: string): CargoWorkspaceInfo | undefined {
  let cur = dirname(resolve(filePath));
  let packageDir: string | undefined;
  let packageName: string | undefined;
  let workspaceRoot: string | undefined;
  for (let hop = 0; hop < 16; hop++) {
    const manifest = join(cur, "Cargo.toml");
    if (existsSync(manifest)) {
      try {
        const text = readFileSync(manifest, "utf8");
        const canonDir = safeRealpathSync(cur);
        if (!packageDir) {
          packageDir = canonDir;
          packageName = parseCargoPackageName(text);
        }
        if (hasCargoWorkspaceSection(text)) {
          workspaceRoot = canonDir;
        }
      } catch {}
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!packageDir) return undefined;
  return {
    workspaceRoot: workspaceRoot ?? packageDir,
    packageDir,
    packageName,
  };
}

function spawnCargoJson(
  cwd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; aborted: boolean; spawnError?: string }> {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise({ stdout: "", stderr: "", exitCode: null, timedOut: false, aborted: true });
      return;
    }
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = "";
    let stderr = "";
    const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
    const child = spawn("cargo", args, {
      cwd,
      env: { ...process.env, CARGO_TERM_COLOR: "never" },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise({ stdout, stderr, exitCode, timedOut, aborted, ...(spawnError ? { spawnError } : {}) });
    };
    const onAbort = () => { aborted = true; killTree(); finish(null); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; killTree(); finish(null); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString("utf8");
    });
    (child as unknown as NodeJS.EventEmitter).once("error", (err: Error) => finish(null, err.message));
    (child as unknown as NodeJS.EventEmitter).once("close", (code: number | null) => finish(code));
  });
}

async function runCargoJsonDiagnostics(input: {
  workspaceRoot: string;
  packageDirs: string[];
  packageNames: string[];
  targetPaths: string[];
  includeWarnings: boolean;
  useClippy: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  toolLabel?: string;
  diagnosticsByCanonicalPath: Map<string, LspFileResult["diagnostics"]>;
  outsideTouchedCount: number;
  timedOut?: boolean;
  aborted?: boolean;
  errorNote?: string;
}> {
  const pkgArgs: string[] = [];
  const isMultiCrateWorkspace = input.packageDirs.some(d => d !== input.workspaceRoot);
  if (isMultiCrateWorkspace && input.packageNames.length > 0 && input.packageNames.length <= 8) {
    for (const pkg of input.packageNames) {
      pkgArgs.push("-p", pkg);
    }
  }
  const buildArgs = (subcmd: "clippy" | "check"): string[] =>
    subcmd === "clippy"
      ? ["clippy", "--tests", "--message-format=json", "--no-deps", ...pkgArgs]
      : ["check", "--tests", "--message-format=json", ...pkgArgs];

  let activeSubcmd: "clippy" | "check" = input.useClippy ? "clippy" : "check";
  let run = await spawnCargoJson(input.workspaceRoot, buildArgs(activeSubcmd), input.timeoutMs, input.signal);
  if (
    activeSubcmd === "clippy"
    && !run.aborted
    && !run.timedOut
    && !run.spawnError
    && run.exitCode !== 0
    && /no such (?:sub)?command|is not installed|not found/i.test(run.stderr)
  ) {
    activeSubcmd = "check";
    run = await spawnCargoJson(input.workspaceRoot, buildArgs("check"), input.timeoutMs, input.signal);
  }

  const toolLabel = `cargo ${activeSubcmd}`;
  const diagnosticsByCanonicalPath = new Map<string, LspFileResult["diagnostics"]>();
  if (run.aborted) {
    return { ok: false, toolLabel, diagnosticsByCanonicalPath, outsideTouchedCount: 0, aborted: true };
  }
  if (run.timedOut) {
    return {
      ok: false,
      toolLabel,
      diagnosticsByCanonicalPath,
      outsideTouchedCount: 0,
      timedOut: true,
      errorNote: `${toolLabel} timed out after ${Math.round(input.timeoutMs / 1000)}s.`,
    };
  }
  if (run.spawnError) {
    return {
      ok: false,
      toolLabel,
      diagnosticsByCanonicalPath,
      outsideTouchedCount: 0,
      errorNote: `${toolLabel} unavailable: ${run.spawnError}`,
    };
  }

  const targetCanonSet = new Set(input.targetPaths.map(p => safeRealpathSync(p)));
  const seenPerFile = new Map<string, Set<string>>();
  const outsideKeys = new Set<string>();
  const maxSeverity = input.includeWarnings ? 2 : 1;
  let parsedAnyJson = false;

  const resolveCargoSpanFile = (fileName: string): string => {
    if (isAbsolute(fileName)) return safeRealpathSync(fileName);
    const fromWs = resolve(input.workspaceRoot, fileName);
    if (existsSync(fromWs)) return safeRealpathSync(fromWs);
    for (const dir of input.packageDirs) {
      const fromPkg = resolve(dir, fileName);
      if (existsSync(fromPkg)) return safeRealpathSync(fromPkg);
    }
    return safeRealpathSync(fromWs);
  };

  for (const rawLine of run.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
      parsedAnyJson = true;
    } catch {
      continue;
    }
    if (obj?.reason !== "compiler-message" || !obj.message || typeof obj.message !== "object") continue;
    const msg = obj.message as {
      message?: string;
      level?: string;
      code?: { code?: string } | null;
      spans?: Array<{
        file_name?: string;
        line_start?: number;
        line_end?: number;
        column_start?: number;
        column_end?: number;
        is_primary?: boolean;
        label?: string | null;
      }>;
    };
    const level = String(msg.level ?? "").toLowerCase();
    if (level !== "error" && level !== "warning") continue;
    const severity = level === "error" ? 1 : 2;
    const spans = Array.isArray(msg.spans) ? msg.spans : [];
    if (spans.length === 0) continue;
    const primary = spans.find(s => s?.is_primary) ?? spans[0];
    if (!primary?.file_name) continue;
    const canonFile = resolveCargoSpanFile(primary.file_name);
    const lineStart = Math.max(0, (Number(primary.line_start) || 1) - 1);
    const colStart = Math.max(0, (Number(primary.column_start) || 1) - 1);
    const lineEnd = Math.max(lineStart, (Number(primary.line_end) || Number(primary.line_start) || 1) - 1);
    const colEnd = Math.max(colStart, (Number(primary.column_end) || Number(primary.column_start) || 1) - 1);
    const codeStr = typeof msg.code?.code === "string" && msg.code.code ? msg.code.code : undefined;
    const baseMsg = String(msg.message ?? "diagnostic").trim();
    const labelStr = typeof primary.label === "string" && primary.label.trim() && !baseMsg.includes(primary.label.trim())
      ? ` (${primary.label.trim()})`
      : "";
    const formattedMsg = `${codeStr ? `[${codeStr}] ` : ""}${baseMsg}${labelStr}`;
    const dedupeKey = `${canonFile}:${lineStart}:${colStart}:${severity}:${codeStr ?? ""}:${baseMsg}`;

    if (targetCanonSet.has(canonFile)) {
      if (severity > maxSeverity) continue;
      let fileSeen = seenPerFile.get(canonFile);
      if (!fileSeen) {
        fileSeen = new Set();
        seenPerFile.set(canonFile, fileSeen);
      }
      if (fileSeen.has(dedupeKey)) continue;
      fileSeen.add(dedupeKey);
      let list = diagnosticsByCanonicalPath.get(canonFile);
      if (!list) {
        list = [];
        diagnosticsByCanonicalPath.set(canonFile, list);
      }
      list.push({
        severity,
        message: formattedMsg,
        code: codeStr,
        source: toolLabel,
        range: {
          start: { line: lineStart, character: colStart },
          end: { line: lineEnd, character: colEnd },
        },
      });
    } else {
      outsideKeys.add(dedupeKey);
    }
  }

  if (!parsedAnyJson && run.exitCode !== 0 && run.stderr.trim()) {
    return {
      ok: false,
      toolLabel,
      diagnosticsByCanonicalPath,
      outsideTouchedCount: 0,
      errorNote: `${toolLabel} failed before emitting diagnostics: ${run.stderr.trim().slice(0, 400)}`,
    };
  }
  return {
    ok: true,
    toolLabel,
    diagnosticsByCanonicalPath,
    outsideTouchedCount: outsideKeys.size,
  };
}

function safeRealpathSync(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function extractDiagnosticStartLineOneBased(diagnostic: { range?: unknown }): number | undefined {
  const start = (diagnostic.range as { start?: { line?: unknown } } | undefined)?.start;
  if (start && typeof start.line === "number" && Number.isSafeInteger(start.line) && start.line >= 0) {
    return start.line + 1;
  }
  return undefined;
}

function mergeLineIntervals(intervals: Array<{ start: number; end: number }>): Array<{ start: number; end: number }> {
  if (intervals.length <= 1) return intervals;
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.start <= last.end + 1) {
      last.end = Math.max(last.end, cur.end);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function lineIntersectsRanges(line: number, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
  for (const r of ranges) {
    if (line >= r.start && line <= r.end) return true;
  }
  return false;
}

function unquoteGitPath(raw: string): string {
  if (raw.startsWith("\"") && raw.endsWith("\"") && raw.length >= 2) {
    try { return JSON.parse(raw); } catch { return raw.slice(1, -1); }
  }
  return raw;
}

/** Parse `git diff -U0 HEAD` output into merged 1-based changed line ranges expanded by `±contextLines`. */
export function parseGitDiffChangedLineRanges(
  diffText: string,
  contextLines = 2,
): Map<string, Array<{ start: number; end: number }>> {
  const out = new Map<string, Array<{ start: number; end: number }>>();
  if (!diffText) return out;
  const ctx = Math.max(0, Math.trunc(contextLines));
  let currentFile: string | undefined;
  const hunkRe = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = undefined;
      } else {
        const unquoted = unquoteGitPath(target);
        currentFile = unquoted.startsWith("b/") ? unquoted.slice(2) : unquoted;
      }
      continue;
    }
    if (!currentFile) continue;
    const m = hunkRe.exec(rawLine);
    if (!m) continue;
    const newStart = Number(m[1]);
    const newCount = m[2] !== undefined ? Number(m[2]) : 1;
    if (!Number.isFinite(newStart)) continue;
    const start = Math.max(1, (newStart === 0 ? 1 : newStart) - ctx);
    const end = newCount === 0
      ? Math.max(1, (newStart === 0 ? 1 : newStart) + ctx)
      : newStart + newCount - 1 + ctx;
    let list = out.get(currentFile);
    if (!list) {
      list = [];
      out.set(currentFile, list);
    }
    list.push({ start, end });
  }

  for (const [k, intervals] of out) {
    out.set(k, mergeLineIntervals(intervals));
  }
  return out;
}

/** Collect `git diff HEAD` changed line ranges (±contextLines) and untracked paths for checked files. */
export function collectGitChangedLineRanges(
  cwd: string,
  files: readonly LspFileResult[],
  contextLines = 2,
): {
  isGitRepo: boolean;
  hasHead: boolean;
  rangesByCanonicalPath: Map<string, Array<{ start: number; end: number }>>;
  untrackedCanonicalPaths: Set<string>;
} {
  const rangesByCanonicalPath = new Map<string, Array<{ start: number; end: number }>>();
  const untrackedCanonicalPaths = new Set<string>();
  let gitTop: string;
  try {
    gitTop = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    }).trim();
    if (!gitTop) return { isGitRepo: false, hasHead: false, rangesByCanonicalPath, untrackedCanonicalPaths };
  } catch {
    return { isGitRepo: false, hasHead: false, rangesByCanonicalPath, untrackedCanonicalPaths };
  }

  const canonTop = safeRealpathSync(gitTop);
  let hasHead = false;
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: canonTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    });
    hasHead = true;
  } catch {
    hasHead = false;
  }
  if (!hasHead) {
    return { isGitRepo: true, hasHead: false, rangesByCanonicalPath, untrackedCanonicalPaths };
  }

  const relTargets: string[] = [];
  for (const f of files) {
    const canon = safeRealpathSync(f.path);
    const rel = relative(canonTop, canon).replace(/\\/g, "/");
    if (rel && !rel.startsWith("../") && !isAbsolute(rel)) relTargets.push(rel);
  }

  if (relTargets.length > 0) {
    try {
      const diffText = execFileSync(
        "git",
        ["diff", "-U0", "--no-color", "HEAD", "--", ...relTargets],
        {
          cwd: canonTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5_000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      const parsed = parseGitDiffChangedLineRanges(diffText, contextLines);
      for (const [relPath, ranges] of parsed) {
        rangesByCanonicalPath.set(safeRealpathSync(resolve(canonTop, relPath)), ranges);
      }
    } catch {}

    try {
      const untrackedRaw = execFileSync(
        "git",
        ["ls-files", "--others", "--exclude-standard", "-z", "--", ...relTargets],
        {
          cwd: canonTop,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 3_000,
          maxBuffer: 2 * 1024 * 1024,
        },
      );
      for (const relPath of untrackedRaw.split("\0")) {
        if (!relPath) continue;
        untrackedCanonicalPaths.add(safeRealpathSync(resolve(canonTop, relPath)));
      }
    } catch {}
  }

  return { isGitRepo: true, hasHead: true, rangesByCanonicalPath, untrackedCanonicalPaths };
}

function formatDiagnosticLine(diagnostic: { severity?: number; message?: string; range?: unknown }): string {
  const start = (diagnostic.range as { start?: { line?: unknown; character?: unknown } } | undefined)?.start;
  const loc = start && Number.isSafeInteger(start.line)
    ? ` at ${Number(start.line) + 1}:${Number.isSafeInteger(start.character) ? Number(start.character) + 1 : 1}`
    : "";
  return `  severity ${diagnostic.severity ?? "?"}${loc}: ${diagnostic.message ?? "diagnostic"}`;
}

function renderLspResults(
  files: LspFileResult[],
  provenanceFooter?: string,
  changedOnlyMeta?: { contextLines: number; note?: string },
): string {
  if (files.length === 0) return "LSP validation: no files resolved.";
  if (!changedOnlyMeta) {
    const rows = ["LSP validation:"];
    for (const file of files) {
      rows.push(`${file.status === "diagnostics" ? "Diagnostics" : file.status[0]!.toUpperCase() + file.status.slice(1)}: ${file.path}${file.note ? ` — ${file.note}` : ""}`);
      for (const diagnostic of file.diagnostics) {
        rows.push(formatDiagnosticLine(diagnostic));
      }
    }
    if (files.some(file => file.status === "unconfirmed")) rows.push("Retry guidance: do not rerun the unchanged validation. Change the diagnostic hypothesis, server/setup state, scope, or input; otherwise retain the result as unconfirmed and use a distinct owning check.");
    if (provenanceFooter) rows.push(provenanceFooter);
    return rows.join("\n");
  }

  const rows = [`LSP validation (changedOnly · git diff HEAD ±${changedOnlyMeta.contextLines}L):`];
  if (changedOnlyMeta.note) rows.push(`Note: ${changedOnlyMeta.note}`);
  const newErrorCount = files.reduce((sum, f) => sum + f.diagnostics.length, 0);
  const newErrorFiles = files.filter(f => f.status === "diagnostics" && f.diagnostics.length > 0).length;
  rows.push(`New on changed lines (${newErrorCount} diagnostic(s) in ${newErrorFiles} file(s)):`);
  for (const file of files) {
    const preCount = file.preExistingDiagnostics?.length ?? 0;
    const preSuffix = preCount > 0 ? ` (${preCount} pre-existing outside diff)` : "";
    const label = file.status === "diagnostics" ? "Diagnostics" : file.status[0]!.toUpperCase() + file.status.slice(1);
    rows.push(`${label}: ${file.path}${file.note ? ` — ${file.note}` : ""}${preSuffix}`);
    for (const diagnostic of file.diagnostics) {
      rows.push(formatDiagnosticLine(diagnostic));
    }
  }
  const preFiles = files.filter(f => (f.preExistingDiagnostics?.length ?? 0) > 0);
  if (preFiles.length > 0) {
    const totalPre = preFiles.reduce((sum, f) => sum + (f.preExistingDiagnostics?.length ?? 0), 0);
    rows.push("");
    rows.push(`Pre-existing outside diff (${totalPre} diagnostic(s) in ${preFiles.length} file(s) — excluded from failure verdict):`);
    let shownPre = 0;
    for (const file of preFiles) {
      const list = file.preExistingDiagnostics ?? [];
      rows.push(`  ${file.path} (${list.length}):`);
      const cap = Math.min(list.length, 5, Math.max(0, 15 - shownPre));
      for (const diag of list.slice(0, cap)) {
        rows.push(`  ${formatDiagnosticLine(diag)}`);
        shownPre++;
      }
      if (list.length > cap) {
        rows.push(`    … +${list.length - cap} more pre-existing diagnostic(s)`);
      }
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
