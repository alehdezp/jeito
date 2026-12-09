import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { readFile, stat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { expandGlobFiles, hasGlobPattern, walkFiles } from "./walk.ts";
import { expandTilde } from "./path-resolve.ts";
import { type HarnessEnvelope } from "./harness-result.ts";
import { getLspLifecycleForFile, isUnconfiguredTypeScriptProject, isWarm, onLspIdleShutdown, peekWarmFileDiagnostics, primaryServerId, queryWarmCodeActions as queryWarmCodeActionsClient, resolveLspProjectRoot, type LspDiagnostic } from "./lsp-client.ts";
export interface LspFileResult {
  path: string;
  status: "diagnostics" | "clean" | "error" | "unconfirmed" | "unsupported" | "unavailable" | "skipped";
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
    filePackageDir: Map<string, string>;
    filePackageName: Map<string, string>;
  }>();
  const looseRustFiles: string[] = [];
  const lspGroups: ServerGroup[] = [];
  for (const group of groups) {
    if (!input.dependencies && group.id === "rust") {
      const remainingForLsp: string[] = [];
      for (const filePath of group.files) {
        const cargoInfo = findCargoWorkspaceForFile(filePath);
        if (cargoInfo && !isWarm(cargoInfo.workspaceRoot, "rust") && !isWarm(cargoInfo.packageDir, "rust")) {
          if (cargoInfo.isLooseVirtualFile) {
            looseRustFiles.push(filePath);
            continue;
          }
          let bucket = cargoBuckets.get(cargoInfo.workspaceRoot);
          if (!bucket) {
            bucket = {
              workspaceRoot: cargoInfo.workspaceRoot,
              packageDirs: new Set(),
              packageNames: new Set(),
              files: [],
              filePackageDir: new Map(),
              filePackageName: new Map(),
            };
            cargoBuckets.set(cargoInfo.workspaceRoot, bucket);
          }
          bucket.packageDirs.add(cargoInfo.packageDir);
          if (cargoInfo.packageName) bucket.packageNames.add(cargoInfo.packageName);
          bucket.files.push(filePath);
          bucket.filePackageDir.set(safeRealpathSync(filePath), cargoInfo.packageDir);
          if (cargoInfo.packageName) bucket.filePackageName.set(safeRealpathSync(filePath), cargoInfo.packageName);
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
    // Keep `cargo check` consistent regardless of `changedOnly`; only switch to clippy when warnings are requested.
    const useClippy = input.includeWarnings === true;
    for (const bucket of cargoBuckets.values()) {
      if (input.signal?.aborted) {
        for (const p of bucket.files) byPath.set(p, cancelled(p));
        continue;
      }
      input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
      const cargoRes = await runCargoBucketDiagnosticsWithFallback({
        displayRoot: root,
        workspaceRoot: bucket.workspaceRoot,
        packageDirs: [...bucket.packageDirs],
        packageNames: [...bucket.packageNames],
        targetPaths: bucket.files,
        filePackageDir: bucket.filePackageDir,
        filePackageName: bucket.filePackageName,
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
          const fileErrNote = cargoRes.fileErrorNotes.get(canon);
          const fileSkipNote = cargoRes.fileSkippedNotes.get(canon);
          if (diags.length > 0) {
            byPath.set(filePath, { path: filePath, status: "diagnostics", diagnostics: diags });
          } else if (fileErrNote) {
            byPath.set(filePath, { path: filePath, status: "error", diagnostics: [], note: fileErrNote });
          } else if (fileSkipNote) {
            byPath.set(filePath, { path: filePath, status: "skipped", diagnostics: [], note: fileSkipNote });
          } else {
            byPath.set(filePath, { path: filePath, status: "clean", diagnostics: [] });
          }
        }
        checked++;
        input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
      }
    }
  }
  if (looseRustFiles.length > 0) {
    const rustcTimeoutMs = Math.min(15_000, deadlineMs);
    for (const filePath of looseRustFiles) {
      if (input.signal?.aborted) {
        byPath.set(filePath, cancelled(filePath));
        checked++;
        continue;
      }
      input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
      const looseRes = await validateLooseRustFileWithRustc(
        filePath,
        input.includeWarnings === true,
        rustcTimeoutMs,
        input.signal,
      );
      if (looseRes.toolLabel) cargoToolLabels.add(looseRes.toolLabel);
      byPath.set(filePath, looseRes.result);
      checked++;
      input.onProgress?.({ phase: "checking", completed: checked, total: supported.length });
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

  // Package-scoped `go vet` fallback for `.go` files when `gopls` is absent/unavailable.
  if (!input.dependencies && !input.signal?.aborted) {
    const unavailableGoFiles = keptRequested
      .map(item => item.path)
      .filter(p => extname(p).toLowerCase() === ".go" && byPath.get(p)?.status === "unavailable");
    if (unavailableGoFiles.length > 0) {
      const goRes = await runGoVetFallbackForFiles({
        files: unavailableGoFiles,
        timeoutMs: Math.min(20_000, deadlineMs),
        signal: input.signal,
      });
      if (goRes.usedGoVet) {
        cargoToolLabels.add("go vet");
        for (const [fp, res] of goRes.results) {
          byPath.set(fp, res);
        }
      }
    }
  }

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
  const baseText = renderLspResults(files, root, provenanceFooter, input.changedOnly === true ? { contextLines: changedContextLines, note: changedOnlyNote } : undefined);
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
  // Turn-scoped fast native LSPs (tsrs / ty / pyrefly / zls) cold-start directly on first edit();
  // skip speculative read()-time prewarm so read-only/scouting/planning turns stay at 0 MB.
  if (!forceEnable && getLspLifecycleForFile(filePath, resolvedRoot) === "turn-scoped") return;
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
  const checkedFiles = files.filter((f) => f.status === "clean" || f.status === "diagnostics" || f.status === "error");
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
  isLooseVirtualFile?: boolean;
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

function stripTomlCommentPreserveStrings(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === "\"") inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\"") { inDouble = true; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function parseCargoWorkspaceArrays(tomlText: string): { hasWorkspace: boolean; exclude: string[]; members: string[] } {
  let hasWorkspace = false;
  let inWorkspace = false;
  const exclude: string[] = [];
  const members: string[] = [];
  let activeArray: "exclude" | "members" | undefined;
  let arrayBuf = "";
  const flushArray = (target: "exclude" | "members", buf: string) => {
    const out = target === "exclude" ? exclude : members;
    const strRe = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g;
    let m: RegExpExecArray | null;
    while ((m = strRe.exec(buf)) !== null) {
      const val = (m[1] ?? m[2] ?? "").trim();
      if (val) out.push(val);
    }
  };
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = stripTomlCommentPreserveStrings(rawLine).trim();
    if (!line) continue;
    if (!activeArray && line.startsWith("[")) {
      inWorkspace = /^\[workspace\]$/i.test(line);
      if (inWorkspace) hasWorkspace = true;
      continue;
    }
    if (!inWorkspace) continue;
    if (activeArray) {
      const closeIdx = line.indexOf("]");
      if (closeIdx >= 0) {
        arrayBuf += " " + line.slice(0, closeIdx);
        flushArray(activeArray, arrayBuf);
        activeArray = undefined;
        arrayBuf = "";
      } else {
        arrayBuf += " " + line;
      }
      continue;
    }
    const m = /^(exclude|members)\s*=\s*\[([\s\S]*)$/.exec(line);
    if (m) {
      const key = m[1] as "exclude" | "members";
      const rest = m[2] ?? "";
      const closeIdx = rest.indexOf("]");
      if (closeIdx >= 0) {
        flushArray(key, rest.slice(0, closeIdx));
      } else {
        activeArray = key;
        arrayBuf = rest;
      }
    }
  }
  return { hasWorkspace, exclude, members };
}

function matchesCargoWorkspacePattern(relPkg: string, rawPattern: string): boolean {
  const normRel = relPkg.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const normPat = rawPattern.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normRel || !normPat) return false;
  if (normRel === normPat || normRel.startsWith(`${normPat}/`)) return true;
  if (!/[*?]/.test(normPat)) return false;
  const escaped = normPat
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}(?:/|$)`).test(normRel);
}

export function findCargoWorkspaceForFile(filePath: string): CargoWorkspaceInfo | undefined {
  let cur = dirname(resolve(filePath));
  let packageDir: string | undefined;
  let packageName: string | undefined;
  let workspaceRoot: string | undefined;
  let virtualWorkspaceRoot: string | undefined;
  for (let hop = 0; hop < 16; hop++) {
    const manifest = join(cur, "Cargo.toml");
    if (existsSync(manifest)) {
      try {
        const text = readFileSync(manifest, "utf8");
        const canonDir = safeRealpathSync(cur);
        const parsedPkgName = parseCargoPackageName(text);
        const ws = parseCargoWorkspaceArrays(text);
        if (!packageDir) {
          if (parsedPkgName) {
            packageDir = canonDir;
            packageName = parsedPkgName;
          } else if (ws.hasWorkspace && !virtualWorkspaceRoot) {
            virtualWorkspaceRoot = canonDir;
          }
        }
        if (ws.hasWorkspace) {
          if (packageDir && canonDir !== packageDir) {
            const relPkg = relative(canonDir, packageDir).replace(/\\/g, "/");
            const isExcluded = ws.exclude.some(pat => matchesCargoWorkspacePattern(relPkg, pat));
            if (isExcluded) {
              // Excluded crate is its own standalone Cargo package; do not attach outer workspaceRoot!
              workspaceRoot = packageDir;
              break;
            }
          }
          workspaceRoot = canonDir;
        }
      } catch {}
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!packageDir) {
    if (virtualWorkspaceRoot) {
      return {
        workspaceRoot: virtualWorkspaceRoot,
        packageDir: virtualWorkspaceRoot,
        isLooseVirtualFile: true,
      };
    }
    return undefined;
  }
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

interface CargoSpan {
  file_name?: string;
  line_start?: number;
  line_end?: number;
  column_start?: number;
  column_end?: number;
  is_primary?: boolean;
  label?: string | null;
  expansion?: {
    span?: CargoSpan | null;
    macro_decl_name?: string | null;
    def_site_span?: CargoSpan | null;
  } | null;
}

interface CargoDiagRunResult {
  ok: boolean;
  toolLabel?: string;
  diagnosticsByCanonicalPath: Map<string, LspFileResult["diagnostics"]>;
  fileErrorNotes: Map<string, string>;
  fileSkippedNotes: Map<string, string>;
  outsideTouchedCount: number;
  timedOut?: boolean;
  aborted?: boolean;
  errorNote?: string;
  packageSpecMismatch?: boolean;
}

function formatRepoRelativePath(displayRoot: string, filePath: string): string {
  const rel = relative(displayRoot, filePath).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : filePath;
}

function isFileCoveredByCargoArtifacts(
  canonFile: string,
  compiledArtifactSrcPaths: ReadonlySet<string>,
  compiledLibOrBinSrcDirs: ReadonlySet<string>,
  compiledTargetParentDirs: ReadonlySet<string>,
): boolean {
  if (compiledArtifactSrcPaths.has(canonFile)) return true;
  for (const srcDir of compiledLibOrBinSrcDirs) {
    if (canonFile.startsWith(srcDir.endsWith(sep) ? srcDir : `${srcDir}${sep}`)) {
      return true;
    }
  }
  // Helper submodules nested under tests/<subdir>/, examples/<subdir>/, benches/<subdir>/
  // when an integration target compiled in that directory.
  for (const parentDir of compiledTargetParentDirs) {
    const rel = relative(parentDir, canonFile).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !isAbsolute(rel) && rel.includes("/")) {
      return true;
    }
  }
  return false;
}

function extractCargoStderrSummary(stderr: string, unspannedErrors: readonly string[]): string {
  const specificUnspanned = unspannedErrors.find(m => !/^aborting due to \d+ previous error/i.test(m));
  if (specificUnspanned) return specificUnspanned.slice(0, 300);
  const lines = stderr.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const panicLine = lines.find(l => /panicked at|failed to run custom build command/i.test(l));
  if (panicLine) {
    const idx = lines.indexOf(panicLine);
    const nextMeaningful = lines.slice(idx + 1, idx + 6).find(l => /panicked at|error:|stderr/i.test(l) || (l.length > 6 && !l.startsWith("---")));
    return (nextMeaningful && !panicLine.includes(nextMeaningful) ? `${panicLine}: ${nextMeaningful}` : panicLine).slice(0, 320);
  }
  const errLine = lines.find(l => /^error(?:\[|:)/i.test(l));
  if (errLine) return errLine.slice(0, 300);
  if (unspannedErrors[0]) return unspannedErrors[0].slice(0, 300);
  return (lines.slice(0, 3).join(" | ") || "cargo exited non-zero without emitting file diagnostics").slice(0, 300);
}

function spawnProcessCapture(
  bin: string,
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
    const child = spawn(bin, args, {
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
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 2 * 1024 * 1024) stderr += chunk.toString("utf8");
    });
    (child as unknown as NodeJS.EventEmitter).once("error", (err: Error) => finish(null, err.message));
    (child as unknown as NodeJS.EventEmitter).once("close", (code: number | null) => finish(code));
  });
}

async function validateLooseRustFileWithRustc(
  filePath: string,
  includeWarnings: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ toolLabel?: string; result: LspFileResult }> {
  const canon = safeRealpathSync(filePath);
  const outPath = join(tmpdir(), `jeito-rustc-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.rmeta`);
  let run;
  try {
    run = await spawnProcessCapture(
      "rustc",
      dirname(canon),
      ["--edition", "2021", "--crate-type", "lib", "--emit=metadata", "--error-format=json", "-o", outPath, canon],
      timeoutMs,
      signal,
    );
  } finally {
    try { unlinkSync(outPath); } catch {}
  }
  if (run.aborted) {
    return { result: cancelled(filePath) };
  }
  if (run.timedOut) {
    return {
      toolLabel: "rustc",
      result: { path: filePath, status: "unconfirmed", diagnostics: [], note: "untracked_by_cargo: standalone rustc timed out before confirmation." },
    };
  }
  if (run.spawnError) {
    return {
      result: { path: filePath, status: "skipped", diagnostics: [], note: `untracked_by_cargo: file is not part of any Cargo package and rustc could not run (${run.spawnError}).` },
    };
  }
  const maxSeverity = includeWarnings ? 2 : 1;
  const diags: LspFileResult["diagnostics"] = [];
  const seen = new Set<string>();
  for (const rawLine of run.stderr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    const level = String(msg?.level ?? "").toLowerCase();
    if (level !== "error" && level !== "warning") continue;
    const severity = level === "error" ? 1 : 2;
    if (severity > maxSeverity) continue;
    const spans: CargoSpan[] = Array.isArray(msg?.spans) ? msg.spans : [];
    const primary = spans.find(s => s?.is_primary) ?? spans[0];
    const lineStart = Math.max(0, (Number(primary?.line_start) || 1) - 1);
    const colStart = Math.max(0, (Number(primary?.column_start) || 1) - 1);
    const lineEnd = Math.max(lineStart, (Number(primary?.line_end) || Number(primary?.line_start) || 1) - 1);
    const colEnd = Math.max(colStart, (Number(primary?.column_end) || Number(primary?.column_start) || 1) - 1);
    const codeStr = typeof msg?.code?.code === "string" && msg.code.code ? msg.code.code : undefined;
    const baseMsg = String(msg?.message ?? "diagnostic").trim();
    if (/^aborting due to \d+ previous error/i.test(baseMsg)) continue;
    const labelStr = typeof primary?.label === "string" && primary.label.trim() && !baseMsg.includes(primary.label.trim())
      ? ` (${primary.label.trim()})`
      : "";
    const formattedMsg = `${codeStr ? `[${codeStr}] ` : ""}${baseMsg}${labelStr}`;
    const key = `${lineStart}:${colStart}:${severity}:${codeStr ?? ""}:${baseMsg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    diags.push({
      severity,
      message: formattedMsg,
      code: codeStr,
      source: "rustc",
      range: {
        start: { line: lineStart, character: colStart },
        end: { line: lineEnd, character: colEnd },
      },
    });
  }
  if (diags.length > 0) {
    return {
      toolLabel: "rustc",
      result: { path: filePath, status: "diagnostics", diagnostics: diags },
    };
  }
  if (run.exitCode !== 0) {
    return {
      toolLabel: "rustc",
      result: {
        path: filePath,
        status: "skipped",
        diagnostics: [],
        note: `untracked_by_cargo: rustc exited ${run.exitCode ?? "?"} without file diagnostics.`,
      },
    };
  }
  return {
    toolLabel: "rustc",
    result: { path: filePath, status: "clean", diagnostics: [], note: "checked via standalone rustc (untracked_by_cargo)" },
  };
}

function findGoModuleRootForFile(filePath: string): string {
  const canon = safeRealpathSync(filePath);
  let cur = dirname(canon);
  for (let depth = 0; depth < 24; depth++) {
    if (existsSync(join(cur, "go.mod")) || existsSync(join(cur, "go.work"))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirname(canon);
}

async function runGoVetFallbackForFiles(input: {
  files: string[];
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ usedGoVet: boolean; results: Map<string, LspFileResult> }> {
  const results = new Map<string, LspFileResult>();
  const byModRoot = new Map<string, { files: string[]; pkgDirs: Set<string> }>();
  for (const fp of input.files) {
    const modRoot = findGoModuleRootForFile(fp);
    let bucket = byModRoot.get(modRoot);
    if (!bucket) {
      bucket = { files: [], pkgDirs: new Set() };
      byModRoot.set(modRoot, bucket);
    }
    bucket.files.push(fp);
    bucket.pkgDirs.add(dirname(safeRealpathSync(fp)));
  }

  let usedGoVet = false;
  for (const [modRoot, bucket] of byModRoot.entries()) {
    if (input.signal?.aborted) {
      for (const fp of bucket.files) results.set(fp, cancelled(fp));
      continue;
    }
    const pkgArgs = [...bucket.pkgDirs].map(dir => {
      const rel = relative(modRoot, dir).replace(/\\/g, "/");
      return !rel || rel === "." ? "." : rel.startsWith(".") ? rel : `./${rel}`;
    });
    const run = await spawnProcessCapture("go", modRoot, ["vet", ...pkgArgs], input.timeoutMs, input.signal);
    if (run.spawnError) {
      for (const fp of bucket.files) {
        results.set(fp, {
          path: fp,
          status: "unavailable",
          diagnostics: [],
          note: `gopls unavailable and go vet could not run (${run.spawnError}).`,
        });
      }
      continue;
    }
    usedGoVet = true;
    if (run.timedOut) {
      for (const fp of bucket.files) {
        results.set(fp, { path: fp, status: "unconfirmed", diagnostics: [], note: "go vet timed out before confirmation." });
      }
      continue;
    }
    const combinedOut = `${run.stderr}\n${run.stdout}`;
    const diagsByCanon = new Map<string, LspFileResult["diagnostics"]>();
    const unmappedLines: string[] = [];
    for (const rawLine of combinedOut.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("# ")) continue;
      const normalizedLine = line.replace(/^vet:\s+/, "");
      const m = /^([^:\s][^:]*\.go):(\d+)(?::(\d+))?:\s*(.+)$/.exec(normalizedLine);
      if (m) {
        const rawFile = m[1]!;
        const lineNum = Math.max(0, Number.parseInt(m[2]!, 10) - 1);
        const colNum = m[3] ? Math.max(0, Number.parseInt(m[3]!, 10) - 1) : 0;
        const message = m[4]!.trim();
        const absFile = isAbsolute(rawFile) ? rawFile : resolve(modRoot, rawFile);
        const canonFile = safeRealpathSync(absFile);
        let list = diagsByCanon.get(canonFile);
        if (!list) { list = []; diagsByCanon.set(canonFile, list); }
        list.push({
          severity: 1,
          message,
          source: "go vet",
          range: {
            start: { line: lineNum, character: colNum },
            end: { line: lineNum, character: colNum + 1 },
          },
        });
      } else {
        unmappedLines.push(line);
      }
    }
    const anyMappedDiag = diagsByCanon.size > 0;
    for (const fp of bucket.files) {
      const canon = safeRealpathSync(fp);
      const diags = diagsByCanon.get(canon) ?? [];
      if (diags.length > 0) {
        results.set(fp, { path: fp, status: "diagnostics", diagnostics: diags });
      } else if (run.exitCode !== 0 && !anyMappedDiag && unmappedLines.length > 0) {
        results.set(fp, {
          path: fp,
          status: "diagnostics",
          diagnostics: [{
            severity: 1,
            message: unmappedLines.slice(0, 3).join(" | ").slice(0, 280),
            source: "go vet",
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          }],
        });
      } else {
        results.set(fp, { path: fp, status: "clean", diagnostics: [], note: "checked via go vet (gopls fallback)" });
      }
    }
  }
  return { usedGoVet, results };
}

async function runCargoBucketDiagnosticsWithFallback(input: {
  displayRoot: string;
  workspaceRoot: string;
  packageDirs: string[];
  packageNames: string[];
  targetPaths: string[];
  filePackageDir: ReadonlyMap<string, string>;
  filePackageName: ReadonlyMap<string, string>;
  includeWarnings: boolean;
  useClippy: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<CargoDiagRunResult> {
  const first = await runCargoJsonDiagnostics(input);
  if (!first.packageSpecMismatch || input.packageDirs.length === 0) {
    return first;
  }
  // Fallback: run each package independently via `--manifest-path <packageDir>/Cargo.toml`
  // so an excluded or workspace-mismatched crate never poisons sibling crates!
  const mergedDiags = new Map<string, LspFileResult["diagnostics"]>();
  const mergedErrNotes = new Map<string, string>();
  const mergedSkipNotes = new Map<string, string>();
  let outsideTotal = 0;
  let toolLabel = first.toolLabel;
  const filesByPkgDir = new Map<string, string[]>();
  for (const fp of input.targetPaths) {
    const pkgDir = input.filePackageDir.get(safeRealpathSync(fp)) ?? input.workspaceRoot;
    const arr = filesByPkgDir.get(pkgDir) ?? [];
    arr.push(fp);
    filesByPkgDir.set(pkgDir, arr);
  }
  for (const [pkgDir, pkgFiles] of filesByPkgDir) {
    const pkgName = pkgFiles
      .map(f => input.filePackageName.get(safeRealpathSync(f)))
      .find((n): n is string => Boolean(n));
    const sub = await runCargoJsonDiagnostics({
      displayRoot: input.displayRoot,
      workspaceRoot: pkgDir,
      packageDirs: [pkgDir],
      packageNames: pkgName ? [pkgName] : [],
      targetPaths: pkgFiles,
      manifestPath: join(pkgDir, "Cargo.toml"),
      includeWarnings: input.includeWarnings,
      useClippy: input.useClippy,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    if (sub.aborted) return sub;
    if (sub.timedOut) return sub;
    if (sub.toolLabel) toolLabel = sub.toolLabel;
    outsideTotal += sub.outsideTouchedCount;
    for (const [k, v] of sub.diagnosticsByCanonicalPath) mergedDiags.set(k, v);
    for (const [k, v] of sub.fileErrorNotes) mergedErrNotes.set(k, v);
    for (const [k, v] of sub.fileSkippedNotes) mergedSkipNotes.set(k, v);
    if (!sub.ok) {
      for (const f of pkgFiles) {
        const c = safeRealpathSync(f);
        if (!mergedDiags.has(c) && !mergedErrNotes.has(c)) {
          mergedErrNotes.set(c, sub.errorNote ?? "Cargo diagnostics failed for package.");
        }
      }
    }
  }
  return {
    ok: true,
    toolLabel,
    diagnosticsByCanonicalPath: mergedDiags,
    fileErrorNotes: mergedErrNotes,
    fileSkippedNotes: mergedSkipNotes,
    outsideTouchedCount: outsideTotal,
  };
}

async function runCargoJsonDiagnostics(input: {
  displayRoot: string;
  workspaceRoot: string;
  packageDirs: string[];
  packageNames: string[];
  targetPaths: string[];
  manifestPath?: string;
  includeWarnings: boolean;
  useClippy: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<CargoDiagRunResult> {
  const pkgArgs: string[] = [];
  if (input.manifestPath) {
    pkgArgs.push("--manifest-path", input.manifestPath);
  }
  const isMultiCrateWorkspace = !input.manifestPath && input.packageDirs.some(d => d !== input.workspaceRoot);
  if (isMultiCrateWorkspace && input.packageNames.length > 0 && input.packageNames.length <= 8) {
    for (const pkg of input.packageNames) {
      pkgArgs.push("-p", pkg);
    }
  }
  const buildArgs = (subcmd: "clippy" | "check", targetFlag: "--all-targets" | "--tests" = "--all-targets"): string[] =>
    subcmd === "clippy"
      ? ["clippy", targetFlag, "--message-format=json", "--no-deps", ...pkgArgs]
      : ["check", targetFlag, "--message-format=json", ...pkgArgs];

  let activeSubcmd: "clippy" | "check" = input.useClippy ? "clippy" : "check";
  let run = await spawnCargoJson(input.workspaceRoot, buildArgs(activeSubcmd, "--all-targets"), input.timeoutMs, input.signal);
  if (
    activeSubcmd === "clippy"
    && !run.aborted
    && !run.timedOut
    && !run.spawnError
    && run.exitCode !== 0
    && /no such (?:sub)?command|is not installed|not found/i.test(run.stderr)
  ) {
    activeSubcmd = "check";
    run = await spawnCargoJson(input.workspaceRoot, buildArgs("check", "--all-targets"), input.timeoutMs, input.signal);
  }

  const toolLabel = `cargo ${activeSubcmd}`;
  const diagnosticsByCanonicalPath = new Map<string, LspFileResult["diagnostics"]>();
  const fileErrorNotes = new Map<string, string>();
  const fileSkippedNotes = new Map<string, string>();
  if (run.aborted) {
    return { ok: false, toolLabel, diagnosticsByCanonicalPath, fileErrorNotes, fileSkippedNotes, outsideTouchedCount: 0, aborted: true };
  }
  if (run.timedOut) {
    return {
      ok: false,
      toolLabel,
      diagnosticsByCanonicalPath,
      fileErrorNotes,
      fileSkippedNotes,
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
      fileErrorNotes,
      fileSkippedNotes,
      outsideTouchedCount: 0,
      errorNote: `${toolLabel} unavailable: ${run.spawnError}`,
    };
  }

  if (run.exitCode !== 0 && /package ID specification .* did not match/i.test(run.stderr)) {
    return {
      ok: false,
      toolLabel,
      diagnosticsByCanonicalPath,
      fileErrorNotes,
      fileSkippedNotes,
      outsideTouchedCount: 0,
      packageSpecMismatch: true,
      errorNote: `${toolLabel} package selection failed: ${run.stderr.trim().slice(0, 300)}`,
    };
  }

  const targetCanonSet = new Set(input.targetPaths.map(p => safeRealpathSync(p)));
  const seenPerFile = new Map<string, Set<string>>();
  const outsideKeys = new Set<string>();
  const outsideErrors: Array<{ canonFile: string; relPath: string; line: number; message: string }> = [];
  const outsideErrorSeen = new Set<string>();
  const unspannedErrors: string[] = [];
  const compiledArtifactSrcPaths = new Set<string>();
  const compiledLibOrBinSrcDirs = new Set<string>();
  const compiledTargetParentDirs = new Set<string>();
  const maxSeverity = input.includeWarnings ? 2 : 1;
  let parsedAnyJson = false;
  let buildFinishedSuccess: boolean | undefined;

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

  const isWorkspacePath = (canonPath: string): boolean => {
    if (targetCanonSet.has(canonPath)) return true;
    const wsPrefix = input.workspaceRoot.endsWith(sep) ? input.workspaceRoot : `${input.workspaceRoot}${sep}`;
    if (canonPath.startsWith(wsPrefix)) return true;
    for (const dir of input.packageDirs) {
      const dirPrefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
      if (canonPath.startsWith(dirPrefix)) return true;
    }
    return false;
  };

  const recordTargetDiag = (
    canonFile: string,
    lineStart: number,
    colStart: number,
    lineEnd: number,
    colEnd: number,
    severity: number,
    codeStr: string | undefined,
    formattedMsg: string,
    dedupeKey: string,
  ) => {
    if (severity > maxSeverity) return;
    let fileSeen = seenPerFile.get(canonFile);
    if (!fileSeen) {
      fileSeen = new Set();
      seenPerFile.set(canonFile, fileSeen);
    }
    if (fileSeen.has(dedupeKey)) return;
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
    if (obj?.reason === "build-finished") {
      buildFinishedSuccess = Boolean(obj.success);
      continue;
    }
    if (obj?.reason === "compiler-artifact" && obj.target && typeof obj.target === "object") {
      const srcPath = typeof obj.target.src_path === "string" ? obj.target.src_path : undefined;
      const kinds: string[] = Array.isArray(obj.target.kind) ? obj.target.kind.map(String) : [];
      if (srcPath) {
        const canonSrc = resolveCargoSpanFile(srcPath);
        compiledArtifactSrcPaths.add(canonSrc);
        if (kinds.some(k => k === "lib" || k === "rlib" || k === "dylib" || k === "cdylib" || k === "staticlib" || k === "proc-macro" || k === "bin")) {
          compiledLibOrBinSrcDirs.add(dirname(canonSrc));
        }
        if (kinds.some(k => k === "test" || k === "example" || k === "bench")) {
          compiledTargetParentDirs.add(dirname(canonSrc));
        }
      }
      continue;
    }
    if (obj?.reason !== "compiler-message" || !obj.message || typeof obj.message !== "object") continue;
    const msg = obj.message as {
      message?: string;
      level?: string;
      code?: { code?: string } | null;
      spans?: CargoSpan[];
    };
    const level = String(msg.level ?? "").toLowerCase();
    if (level !== "error" && level !== "warning") continue;
    const severity = level === "error" ? 1 : 2;
    const codeStr = typeof msg.code?.code === "string" && msg.code.code ? msg.code.code : undefined;
    const baseMsg = String(msg.message ?? "diagnostic").trim();
    const spans = Array.isArray(msg.spans) ? msg.spans : [];
    if (spans.length === 0) {
      if (severity === 1 && baseMsg) {
        unspannedErrors.push(`${codeStr ? `[${codeStr}] ` : ""}${baseMsg}`);
      }
      continue;
    }
    const primary = spans.find(s => s?.is_primary) ?? spans[0];
    if (!primary?.file_name) continue;
    const canonFile = resolveCargoSpanFile(primary.file_name);
    const lineStart = Math.max(0, (Number(primary.line_start) || 1) - 1);
    const colStart = Math.max(0, (Number(primary.column_start) || 1) - 1);
    const lineEnd = Math.max(lineStart, (Number(primary.line_end) || Number(primary.line_start) || 1) - 1);
    const colEnd = Math.max(colStart, (Number(primary.column_end) || Number(primary.column_start) || 1) - 1);
    const labelStr = typeof primary.label === "string" && primary.label.trim() && !baseMsg.includes(primary.label.trim())
      ? ` (${primary.label.trim()})`
      : "";
    const formattedMsg = `${codeStr ? `[${codeStr}] ` : ""}${baseMsg}${labelStr}`;
    const dedupeKey = `${canonFile}:${lineStart}:${colStart}:${severity}:${codeStr ?? ""}:${baseMsg}`;

    // Walk `expansion.span` chain to attribute macro-expanded errors to the outermost workspace call site too!
    let outermostCallSite: {
      canonFile: string;
      lineStart: number;
      colStart: number;
      lineEnd: number;
      colEnd: number;
      macroName?: string;
    } | undefined;
    let curExp = primary.expansion;
    let expDepth = 0;
    while (curExp && curExp.span && expDepth < 16) {
      expDepth++;
      const expSpan = curExp.span;
      if (expSpan.file_name) {
        const expCanon = resolveCargoSpanFile(expSpan.file_name);
        if (isWorkspacePath(expCanon)) {
          const eLineStart = Math.max(0, (Number(expSpan.line_start) || 1) - 1);
          const eColStart = Math.max(0, (Number(expSpan.column_start) || 1) - 1);
          const eLineEnd = Math.max(eLineStart, (Number(expSpan.line_end) || Number(expSpan.line_start) || 1) - 1);
          const eColEnd = Math.max(eColStart, (Number(expSpan.column_end) || Number(expSpan.column_start) || 1) - 1);
          outermostCallSite = {
            canonFile: expCanon,
            lineStart: eLineStart,
            colStart: eColStart,
            lineEnd: eLineEnd,
            colEnd: eColEnd,
            macroName: typeof curExp.macro_decl_name === "string" && curExp.macro_decl_name.trim()
              ? curExp.macro_decl_name.trim()
              : outermostCallSite?.macroName,
          };
        }
      }
      curExp = expSpan.expansion;
    }

    let attributedToAnyTarget = false;
    if (targetCanonSet.has(canonFile)) {
      attributedToAnyTarget = true;
      recordTargetDiag(canonFile, lineStart, colStart, lineEnd, colEnd, severity, codeStr, formattedMsg, dedupeKey);
    }
    if (
      outermostCallSite
      && targetCanonSet.has(outermostCallSite.canonFile)
      && (outermostCallSite.canonFile !== canonFile || outermostCallSite.lineStart !== lineStart)
    ) {
      attributedToAnyTarget = true;
      const primaryRel = formatRepoRelativePath(input.displayRoot, canonFile);
      const macroContext = outermostCallSite.macroName
        ? ` (via macro ${outermostCallSite.macroName} at ${primaryRel}:${lineStart + 1})`
        : ` (via macro expansion at ${primaryRel}:${lineStart + 1})`;
      const callMsg = `${formattedMsg}${macroContext}`;
      const callKey = `${outermostCallSite.canonFile}:${outermostCallSite.lineStart}:${outermostCallSite.colStart}:${severity}:${codeStr ?? ""}:${baseMsg}`;
      recordTargetDiag(
        outermostCallSite.canonFile,
        outermostCallSite.lineStart,
        outermostCallSite.colStart,
        outermostCallSite.lineEnd,
        outermostCallSite.colEnd,
        severity,
        codeStr,
        callMsg,
        callKey,
      );
    }
    if (!attributedToAnyTarget) {
      outsideKeys.add(dedupeKey);
      if (severity === 1 && !outsideErrorSeen.has(dedupeKey)) {
        outsideErrorSeen.add(dedupeKey);
        outsideErrors.push({
          canonFile,
          relPath: formatRepoRelativePath(input.displayRoot, canonFile),
          line: lineStart + 1,
          message: formattedMsg,
        });
      }
    }
  }

  if (!parsedAnyJson && run.exitCode !== 0 && run.stderr.trim()) {
    return {
      ok: false,
      toolLabel,
      diagnosticsByCanonicalPath,
      fileErrorNotes,
      fileSkippedNotes,
      outsideTouchedCount: 0,
      errorNote: `${toolLabel} failed before emitting diagnostics: ${run.stderr.trim().slice(0, 400)}`,
    };
  }

  const cargoFailed = run.exitCode !== 0 || buildFinishedSuccess === false;
  for (const targetPath of input.targetPaths) {
    const canon = safeRealpathSync(targetPath);
    if ((diagnosticsByCanonicalPath.get(canon)?.length ?? 0) > 0) continue;
    const coveredByArtifact = isFileCoveredByCargoArtifacts(
      canon,
      compiledArtifactSrcPaths,
      compiledLibOrBinSrcDirs,
      compiledTargetParentDirs,
    );
    if (cargoFailed) {
      if (!coveredByArtifact) {
        if (outsideErrors.length > 0) {
          const firstErr = outsideErrors[0]!;
          fileErrorNotes.set(
            canon,
            `Blocked by ${outsideErrors.length} compile error(s) in crate target ${firstErr.relPath}:${firstErr.line} (${firstErr.message}) — fix crate errors first`,
          );
        } else {
          const detail = extractCargoStderrSummary(run.stderr, unspannedErrors);
          fileErrorNotes.set(
            canon,
            `${toolLabel} failed (exit ${run.exitCode ?? "?"}): ${detail}`,
          );
        }
      }
    } else if (!coveredByArtifact) {
      // Cargo exited 0 without compiling this file into any target — validate via standalone rustc or mark skipped!
      const loose = await validateLooseRustFileWithRustc(
        targetPath,
        input.includeWarnings,
        Math.min(10_000, input.timeoutMs),
        input.signal,
      );
      if (loose.result.status === "diagnostics" && loose.result.diagnostics.length > 0) {
        diagnosticsByCanonicalPath.set(canon, loose.result.diagnostics);
      } else if (loose.result.status !== "clean") {
        fileSkippedNotes.set(
          canon,
          loose.result.note ?? "untracked_by_cargo: file was not compiled by any Cargo target.",
        );
      }
    }
  }

  return {
    ok: true,
    toolLabel,
    diagnosticsByCanonicalPath,
    fileErrorNotes,
    fileSkippedNotes,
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
  displayRoot: string,
  provenanceFooter?: string,
  changedOnlyMeta?: { contextLines: number; note?: string },
): string {
  if (files.length === 0) return "LSP validation: no files resolved.";
  const fmtPath = (p: string): string => formatRepoRelativePath(displayRoot, p);
  if (!changedOnlyMeta) {
    const rows = ["LSP validation:"];
    for (const file of files) {
      rows.push(`${file.status === "diagnostics" ? "Diagnostics" : file.status[0]!.toUpperCase() + file.status.slice(1)}: ${fmtPath(file.path)}${file.note ? ` — ${file.note}` : ""}`);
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
    rows.push(`${label}: ${fmtPath(file.path)}${file.note ? ` — ${file.note}` : ""}${preSuffix}`);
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
      rows.push(`  ${fmtPath(file.path)} (${list.length}):`);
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
  const hasError = statuses.has("error");
  const hasUnavailable = statuses.has("unavailable");
  const hasUnconfirmed = statuses.has("unconfirmed");
  const hasUnsupported = statuses.has("unsupported");
  if (!hasError && !hasUnavailable && !hasUnconfirmed && !hasUnsupported && !overflowNote) return undefined;
  if (!hasError && !hasUnavailable && !hasUnconfirmed && !hasUnsupported && overflowNote) {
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
  if (hasError) {
    summary = "One or more files failed validation due to a build script panic or upstream crate compile error.";
    status = "error";
    next_actions.add("Fix the reported build script or upstream crate compile error before re-validating downstream targets.");
  } else if (hasUnavailable) {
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
    if (f.status === "error" || f.status === "unavailable" || f.status === "unconfirmed" || f.status === "unsupported") {
      diagnostics.push(`file=${f.path} status=${f.status}${f.note ? ` note=${f.note}` : ""}`);
    }
  }
  return { status, summary, next_actions: [...next_actions], artifacts: [], diagnostics };
}
