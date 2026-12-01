// Owned docs configuration resolution, corpus admission policy, snapshot caching, and giant-repo priority caps.
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";

import { createAdmittedAnalysisFileSystem } from "./analysis-source.ts";
import { defaultDocsCacheDbPath, isWebCacheDocPath, localSemanticModelDirectory } from "./docs-engine.ts";
import {
  canonicalDirectory,
  compileGlobPattern,
  GIANT_DOCS_MAX_BYTES,
  GIANT_DOCS_MAX_FILES,
  isIndexableDocPath,
  isNoiseDocPath,
  isPathInside,
  isWebCacheScope,
  sha256Hex,
} from "./docs-primitives.ts";
import { envWithNavigationProviders, loadNavigationAutomationConfig } from "./navigation-automation-config.ts";
import {
  hasInRepoNavigationState,
  projectNavigationConfigPath,
  projectNavigationStatePath,
  readOpenRouterApiKey,
} from "./navigation-config.ts";
import { enumerateNavigationCorpus } from "./navigation-corpus-policy.ts";
import type { PiNavCaller } from "./pi-nav-native.ts";

const ADMITTED_SNAPSHOT_TTL_MS = 2_000;

export interface DocsLlmAdapter {
  embedModelName?: string;
  rerankModelName?: string;
  embed?(text: string): Promise<{ embedding: number[]; model?: string } | null>;
  embedBatch?(texts: string[]): Promise<Array<{ embedding: number[]; model?: string } | null>>;
  rerank?(query: string, documents: Array<{ file: string; text: string; title?: string }>): Promise<{
    model?: string;
    results: Array<{ file: string; index: number; score: number }>;
  }>;
  dispose?(): Promise<void>;
}

export interface QmdDocsOptions {
  root: string;
  /** Owning project root when `root` is a docs subfolder; never inferred from a query. */
  projectRoot?: string;
  indexPath: string;
  repo: string;
  apiKey?: string;
  semanticProvider?: "local" | "zeroentropy" | "voyage" | "openrouter";
  embeddingModel?: string;
  llm?: DocsLlmAdapter;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  paths?: string[];
  pathHints?: string[];
  /** Pre-truncation hard path/glob filters applied BEFORE RRF top-40 and S1 reranking. */
  pathFilter?: string;
  globFilter?: string;
  /** Transparently build/sync a missing index on first query (default false to keep low-level query pure). */
  autoIndexIfMissing?: boolean;
  /** Narrow giant doc trees (>2,000 .md files or >32 MiB) to priority docs during auto-indexing. */
  priorityCapOnGiant?: boolean;
  env?: Record<string, string | undefined>;
  callNative?: PiNavCaller;
  /** Explicit System One reranking options (defaults to enabled when OpenRouter key + cloud allowed + online). */
  allowCloud?: boolean;
  offline?: boolean;
  s1Rerank?: boolean;
  s1Model?: string;
  s1Endpoint?: string;
  openRouterApiKey?: string;
  persistS1Cache?: boolean;
  /** Include workspace `.cache/web/` cached research pages (default true when `.cache/web/` exists and scope does not restrict to another subfolder). */
  includeWebCache?: boolean;
}

export type ProjectDocsUnavailableReason =
  | "docs_lane_disabled"
  | "obsolete_docs_backend"
  | "obsolete_docs_query_configuration"
  | "qmd_repository_identity_missing";

export interface ProjectDocsUnavailable {
  status: "unavailable";
  reason: ProjectDocsUnavailableReason;
  /** True when an explicit config disabled docs (vs simply unconfigured/unprepared). */
  explicitlyDisabled?: boolean;
  summary: string;
  message: string;
}

export interface ProjectDocsReady {
  status: "ready";
  projectRoot: string;
  docsRoot: string;
  options: Pick<
    QmdDocsOptions,
    "root" | "projectRoot" | "indexPath" | "repo" | "semanticProvider" | "apiKey" | "embeddingModel" | "allowCloud" | "openRouterApiKey"
  >;
}

export type ProjectDocsContext = ProjectDocsUnavailable | ProjectDocsReady;

export interface AdmittedDocs {
  ownerRoot: string;
  docsRoot: string;
  admitted: Set<string>;
  files: string[];
  excludedPrefixes: string[];
  fromCache: boolean;
  filesystem: ReturnType<typeof createAdmittedAnalysisFileSystem>;
}

const admittedDocsCache = new Map<string, {
  cachedAt: number;
  policyStamps: Map<string, string>;
  admitted: AdmittedDocs;
}>();

export function clearAdmittedDocsCache(): void {
  admittedDocsCache.clear();
}

function attachNonEnumerableKeys(opts: QmdDocsOptions, openRouterApiKey: string | undefined): void {
  Object.defineProperties(opts, {
    apiKey: { value: openRouterApiKey, enumerable: false, configurable: true, writable: true },
    openRouterApiKey: { value: openRouterApiKey, enumerable: false, configurable: true, writable: true },
  });
}

function resolveEffectiveDocsProvider(args: {
  configuredProvider: string;
  stateProvider: string;
  allowCloud: boolean;
  offline: boolean;
  openRouterKey?: string;
  inRepoWithoutExplicitProvider?: boolean;
}): { semanticProvider?: QmdDocsOptions["semanticProvider"]; openRouterApiKey?: string } {
  const cfg = args.configuredProvider.trim().toLowerCase();
  const st = args.stateProvider.trim().toLowerCase();
  if (cfg === "lexical") return {};
  const wantsCloudOrAuto =
    st === "openrouter"
    || st === "zeroentropy"
    || st === "voyage"
    || cfg === "openrouter"
    || cfg === "auto"
    || cfg === "zeroentropy"
    || cfg === "voyage"
    || (!cfg && !st && !args.inRepoWithoutExplicitProvider);
  if (wantsCloudOrAuto && args.allowCloud && !args.offline && args.openRouterKey) {
    return { semanticProvider: "openrouter", openRouterApiKey: args.openRouterKey };
  }
  if (st === "local" || cfg === "local") {
    return { semanticProvider: "local" };
  }
  if (wantsCloudOrAuto && localSemanticModelDirectory()) {
    return { semanticProvider: "local" };
  }
  return {};
}

async function readDocsContextJson(path: string): Promise<any> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Shared owner for docs config/provider policy (`docs_search` and ranked `grep`).
 * Reads in-repo `.pi-navigation.json` / `.pi/navigation/state.json` first, or external
 * `~/.pi/navigation/projects/<slug>-<hash12>/{config.json,state.json}`; never opens the index,
 * runs inference, or downloads models.
 */
export async function resolveProjectDocsContext(
  projectRoot: string,
  baseEnv: Record<string, string | undefined> = process.env,
): Promise<ProjectDocsContext> {
  const root = projectRoot;
  const inRepo = hasInRepoNavigationState(root);
  const configPath = projectNavigationConfigPath(root, baseEnv);
  const config = await readDocsContextJson(configPath);
  if (!config) {
    return { status: "unavailable", reason: "docs_lane_disabled", explicitlyDisabled: false, summary: "Docs search disabled.", message: "Docs search is not enabled for this project." };
  }
  if (config.docs === false || config.docs?.enabled === false) {
    return { status: "unavailable", reason: "docs_lane_disabled", explicitlyDisabled: true, summary: "Docs search disabled.", message: "Docs search is not enabled for this project." };
  }
  if (config?.docs?.enabled !== true) {
    return { status: "unavailable", reason: "docs_lane_disabled", explicitlyDisabled: config.docs !== undefined, summary: "Docs search disabled.", message: "Docs search is not enabled for this project." };
  }
  const backend = String(config.docs.backend ?? "qmd").toLowerCase();
  if (backend !== "qmd" && backend !== "docs-engine") {
    return { status: "unavailable", reason: "obsolete_docs_backend", summary: "Obsolete docs backend configuration.", message: "obsolete docs backend remains configured; run docs freshen." };
  }
  if (String(config.docs.queryCommand ?? "").trim() || String(config.docs.queryTransport ?? "").trim()) {
    return { status: "unavailable", reason: "obsolete_docs_query_configuration", summary: "Obsolete docs query configuration.", message: "obsolete docs query command/transport remains configured; run docs freshen." };
  }
  const repo = String(config.docs.repo ?? "").replace(/^local\//, "");
  if (!repo) {
    return { status: "unavailable", reason: "qmd_repository_identity_missing", summary: "Repository identity missing.", message: "Docs search has no repository identity." };
  }
  const docsRoot = resolve(root, String(config.docs.root ?? "."));
  const automation = loadNavigationAutomationConfig({ env: baseEnv });
  const state = await readDocsContextJson(projectNavigationStatePath(root, baseEnv));
  const semanticStatus = String(state?.indexes?.docs?.qmd?.semantic?.status ?? "unavailable");
  const stateProvider = semanticStatus === "ready" || semanticStatus === "degraded"
    ? String(state?.indexes?.docs?.qmd?.semantic_provider ?? "")
    : "";
  const configProvider = config.docs.embeddings === false
    ? "lexical"
    : String(config.docs.embeddingProvider ?? config.docs.embedding_provider ?? "");
  const env = envWithNavigationProviders(automation, baseEnv);
  const allowCloud = automation.config.providers.allowCloud !== false;
  const offline = baseEnv.PI_OFFLINE === "1";
  const openRouterKey = readOpenRouterApiKey(env);
  const resolvedProvider = resolveEffectiveDocsProvider({
    configuredProvider: configProvider,
    stateProvider,
    allowCloud,
    offline,
    openRouterKey,
    inRepoWithoutExplicitProvider: inRepo && !configProvider && !stateProvider,
  });

  const rawConfiguredIndex = typeof config.docs.indexPath === "string" ? config.docs.indexPath.trim() : "";
  const isDefaultInRepoIndex = rawConfiguredIndex.replace(/\\/g, "/").replace(/^\.\//, "") === ".pi/navigation/qmd";
  const configuredIndexPath = rawConfiguredIndex && (!isDefaultInRepoIndex || inRepo)
    ? resolve(root, rawConfiguredIndex)
    : undefined;
  const legacyDir = resolve(root, ".pi", "navigation", "qmd");
  const envOverrideDb = baseEnv.PI_NAV_DOCS_DB?.trim();
  const indexPath = envOverrideDb
    ? resolve(root, envOverrideDb)
    : configuredIndexPath
      ? configuredIndexPath
      : existsSync(legacyDir)
        ? legacyDir
        : defaultDocsCacheDbPath(root, `local/${repo}`, baseEnv);

  const opts: QmdDocsOptions = {
    root: docsRoot,
    projectRoot: root,
    indexPath,
    repo: `local/${repo}`,
    semanticProvider: resolvedProvider.semanticProvider,
    embeddingModel: undefined,
    allowCloud,
  };
  attachNonEnumerableKeys(opts, resolvedProvider.openRouterApiKey);
  return { status: "ready", projectRoot: root, docsRoot, options: opts };
}

/** Build an Open & Ready external-state docs context for any unprepared project without writing files inside the repo. */
export function resolveAutoDocsContext(
  projectRoot: string,
  docsRoot = projectRoot,
  baseEnv: Record<string, string | undefined> = process.env,
): ProjectDocsReady {
  const canonicalProject = canonicalDirectory(projectRoot);
  const canonicalDocs = canonicalDirectory(docsRoot);
  const safeBase = basename(canonicalDocs).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash8 = sha256Hex(canonicalDocs).slice(0, 8);
  const repo = `local/${safeBase}-docs-${hash8}`;
  const automation = loadNavigationAutomationConfig({ env: baseEnv });
  const env = envWithNavigationProviders(automation, baseEnv);
  const allowCloud = automation.config.providers.allowCloud !== false;
  const offline = baseEnv.PI_OFFLINE === "1";
  const openRouterKey = readOpenRouterApiKey(env);
  const configuredProvider = automation.config.backends?.docs?.embeddings === false
    ? "lexical"
    : String(automation.config.backends?.docs?.embeddingProvider ?? "auto");
  const resolvedProvider = resolveEffectiveDocsProvider({
    configuredProvider,
    stateProvider: "",
    allowCloud,
    offline,
    openRouterKey,
    inRepoWithoutExplicitProvider: false,
  });
  const envOverrideDb = baseEnv.PI_NAV_DOCS_DB?.trim();
  const indexPath = envOverrideDb
    ? resolve(canonicalProject, envOverrideDb)
    : defaultDocsCacheDbPath(canonicalDocs, repo, baseEnv);
  const opts: QmdDocsOptions = {
    root: canonicalDocs,
    projectRoot: canonicalProject,
    indexPath,
    repo,
    semanticProvider: resolvedProvider.semanticProvider,
    embeddingModel: undefined,
    allowCloud,
  };
  attachNonEnumerableKeys(opts, resolvedProvider.openRouterApiKey);
  return {
    status: "ready",
    projectRoot: canonicalProject,
    docsRoot: canonicalDocs,
    options: opts,
  };
}

function statStamp(filePath: string): string {
  try {
    const info = statSync(filePath);
    return `${info.mtimeMs}:${info.size}:${info.ctimeMs}`;
  } catch {
    return "missing";
  }
}

function buildPolicyStamps(ownerRoot: string, policyFiles: string[], includeWebCache = false): Map<string, string> {
  const stamps = new Map<string, string>();
  const tracked = new Set<string>([
    ...policyFiles,
    join(ownerRoot, ".gitignore"),
    join(ownerRoot, ".pi-navigation.json"),
  ]);
  if (includeWebCache) {
    const webCacheDir = join(ownerRoot, ".cache", "web");
    tracked.add(webCacheDir);
    try {
      for (const ent of readdirSync(webCacheDir, { withFileTypes: true })) {
        if (ent.isDirectory()) tracked.add(join(webCacheDir, ent.name));
      }
    } catch {}
  }
  for (const file of tracked) {
    stamps.set(file, statStamp(file));
  }
  return stamps;
}

function policyStampsMatch(stamps: Map<string, string>): boolean {
  for (const [file, prev] of stamps) {
    if (statStamp(file) !== prev) return false;
  }
  return true;
}

export function allowFixturesForScope(prefix: string, options: Pick<QmdDocsOptions, "pathFilter" | "globFilter">): boolean {
  return /(?:^|\/)fixtures(?:\/|$)/i.test(prefix)
    || /(?:^|\/)fixtures(?:\/|$)/i.test(String(options.pathFilter ?? ""))
    || /(?:^|\/)fixtures(?:\/|$)/i.test(String(options.globFilter ?? ""));
}

/** True when `.cache/web/` should be admitted alongside project docs (or exclusively for `.cache/web` scope). */
export function shouldIncludeWebCache(
  ownerRoot: string,
  docsRoot: string,
  options: Pick<QmdDocsOptions, "includeWebCache"> = {},
): boolean {
  if (options.includeWebCache === false) return false;
  if (isWebCacheScope(ownerRoot, docsRoot)) return true;
  if (docsRoot !== ownerRoot) return false;
  const webCacheRoot = join(ownerRoot, ".cache", "web");
  try {
    return existsSync(webCacheRoot) && statSync(webCacheRoot).isDirectory();
  } catch {
    return false;
  }
}

/** Symlink-safe bounded walker for `.cache/web/` indexable Markdown/text files. */
export function collectAdmittedWebCacheFiles(ownerRoot: string, docsRoot: string, maxFiles = 500): string[] {
  const webCacheRoot = isWebCacheScope(ownerRoot, docsRoot) ? docsRoot : join(ownerRoot, ".cache", "web");
  let canonicalWebRoot: string;
  try {
    canonicalWebRoot = realpathSync(webCacheRoot);
    if (!statSync(canonicalWebRoot).isDirectory() || !isPathInside(ownerRoot, canonicalWebRoot)) return [];
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= maxFiles || depth > 8) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      const full = join(dir, ent.name);
      let real: string;
      try { real = realpathSync(full); } catch { continue; }
      if (!isPathInside(canonicalWebRoot, real)) continue;
      try {
        const st = statSync(real);
        if (st.isDirectory()) {
          walk(real, depth + 1);
        } else if (st.isFile() && isIndexableDocPath(ent.name)) {
          const relFromOwner = relative(ownerRoot, real).replace(/\\/g, "/");
          if (relFromOwner && !relFromOwner.startsWith("../") && isWebCacheDocPath(relFromOwner)) {
            out.push(relFromOwner);
          }
        }
      } catch {}
    }
  };
  walk(canonicalWebRoot, 0);
  return [...new Set(out)].sort();
}

export async function admitDocsScope(
  options: QmdDocsOptions,
  callNative: PiNavCaller,
  allowCache = false,
): Promise<AdmittedDocs> {
  const docsRoot = canonicalDirectory(options.root);
  const ownerRoot = canonicalDirectory(options.projectRoot ?? options.root);
  if (!isPathInside(ownerRoot, docsRoot)) throw new Error("Docs root must stay inside its owning project root");
  const webCache = isWebCacheScope(ownerRoot, docsRoot);
  const includeWebCache = shouldIncludeWebCache(ownerRoot, docsRoot, options);
  const cacheKey = `${ownerRoot}\0${docsRoot}\0${includeWebCache ? "wc1" : "wc0"}`;
  if (allowCache && !options.callNative) {
    const cached = admittedDocsCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt <= ADMITTED_SNAPSHOT_TTL_MS && policyStampsMatch(cached.policyStamps)) {
      try {
        cached.admitted.filesystem.assertCurrent();
        return { ...cached.admitted, fromCache: true };
      } catch {
        admittedDocsCache.delete(cacheKey);
      }
    }
  }
  const prefix = relative(ownerRoot, docsRoot).split(/[\\/]/).filter(Boolean).join("/");
  const allowFixtures = allowFixturesForScope(prefix, options);
  const useCorpusScopes = Boolean(prefix) && (webCache || !options.callNative);

  const snapshot = await enumerateNavigationCorpus(ownerRoot, "docs", callNative, {
    signal: options.signal,
    ...(webCache ? { visibility: "all" as const } : {}),
    ...(useCorpusScopes ? { corpusScopes: [prefix] } : {}),
  });

  const admitted = new Set<string>();
  const allSnapshotFiles = new Set<string>(snapshot.files);
  for (const file of snapshot.files) {
    if (!isIndexableDocPath(file)) continue;
    const local = prefix ? (file.startsWith(`${prefix}/`) ? file.slice(prefix.length + 1) : undefined) : file;
    if (!local) continue;
    if (!webCache && isNoiseDocPath(local, allowFixtures)) continue;
    admitted.add(local);
  }
  if (includeWebCache) {
    for (const ownerRel of collectAdmittedWebCacheFiles(ownerRoot, docsRoot)) {
      const local = prefix ? (ownerRel.startsWith(`${prefix}/`) ? ownerRel.slice(prefix.length + 1) : undefined) : ownerRel;
      if (!local) continue;
      allSnapshotFiles.add(ownerRel);
      admitted.add(local);
    }
  }
  const result: AdmittedDocs = {
    ownerRoot,
    docsRoot,
    admitted,
    files: [...admitted].sort(),
    excludedPrefixes: snapshot.policy.excludedPrefixes,
    fromCache: false,
    filesystem: createAdmittedAnalysisFileSystem({ root: ownerRoot, files: [...allSnapshotFiles].sort(), policyFiles: snapshot.policyFiles }),
  };
  if (!options.callNative) {
    admittedDocsCache.set(cacheKey, {
      cachedAt: Date.now(),
      policyStamps: buildPolicyStamps(ownerRoot, snapshot.policyFiles, includeWebCache),
      admitted: result,
    });
  }
  return result;
}

function isPriorityDocPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const lower = normalized.toLowerCase();
  const base = basename(lower);
  if (/^(?:readme|agents|contributing|architecture)(?:[._-].*)?\.(?:md|mdx|txt)$/i.test(base)) return true;
  return /^(?:docs|doc|adr|rfcs|skills)\//.test(lower);
}

export function selectPriorityDocsIfGiant(
  admitted: AdmittedDocs,
  candidatePaths: string[],
): { paths: string[]; autoNarrowed: boolean } {
  let exceeded = candidatePaths.length > GIANT_DOCS_MAX_FILES;
  if (!exceeded) {
    let totalBytes = 0;
    for (const rel of candidatePaths) {
      try {
        totalBytes += admitted.filesystem.statSync(resolve(admitted.docsRoot, rel)).size;
        if (totalBytes > GIANT_DOCS_MAX_BYTES) {
          exceeded = true;
          break;
        }
      } catch { /* unreadable/vanished file handled later */ }
    }
  }
  if (!exceeded) return { paths: candidatePaths, autoNarrowed: false };
  const priority = candidatePaths
    .filter(isPriorityDocPath)
    .sort((a, b) => (a.split("/").length - b.split("/").length) || a.localeCompare(b));
  const pool = priority.length > 0 ? priority : candidatePaths;
  const selected: string[] = [];
  let bytes = 0;
  for (const rel of pool) {
    if (selected.length >= GIANT_DOCS_MAX_FILES) break;
    let size = 0;
    try { size = admitted.filesystem.statSync(resolve(admitted.docsRoot, rel)).size; } catch { continue; }
    if (selected.length > 0 && bytes + size > GIANT_DOCS_MAX_BYTES) continue;
    selected.push(rel);
    bytes += size;
  }
  return { paths: selected.sort(), autoNarrowed: true };
}

export function docsAdmissionUnavailable(): any {
  const reason = "qmd_docs_refresh_required";
  return { status: "unavailable", semantic: { status: "unavailable", reason }, reason, results: [] };
}

export function resolveOpenRouterKey(options: QmdDocsOptions): string | undefined {
  if (options.s1Rerank === false || options.allowCloud === false) return undefined;
  if (options.openRouterApiKey !== undefined) {
    const explicit = options.openRouterApiKey.trim();
    return explicit || undefined;
  }
  if (options.semanticProvider === "openrouter" && options.apiKey?.trim()) return options.apiKey.trim();
  const provider = options.semanticProvider;
  if (provider === "openrouter" || provider === "zeroentropy" || provider === "voyage" || options.s1Rerank === true) {
    const key = (provider === "openrouter" ? options.apiKey?.trim() : undefined) || readOpenRouterApiKey(options.env ?? process.env);
    if (key) return key;
  }
  return undefined;
}

export function isOffline(options: QmdDocsOptions): boolean {
  const env = options.env ?? process.env;
  return options.offline === true || env.PI_OFFLINE === "1";
}

export function buildDocPathFilter(pathFilter?: string, globFilter?: string): ((docPath: string) => boolean) | undefined {
  const exact = String(pathFilter ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const glob = String(globFilter ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!exact && !glob) return undefined;
  const matchGlob = glob ? compileGlobPattern(glob) : undefined;
  return (docPath: string) => {
    const normalized = docPath.replace(/\\/g, "/").replace(/^\.\//, "");
    return (!exact || normalized === exact) && (!matchGlob || matchGlob(normalized));
  };
}

export function isValidFiniteVector(vec: unknown): vec is number[] {
  if (!Array.isArray(vec) || vec.length === 0) return false;
  for (let i = 0; i < vec.length; i++) {
    if (!(i in vec)) return false;
    const v = vec[i];
    if (typeof v !== "number" || !Number.isFinite(v)) return false;
  }
  return true;
}

export function resolveDocsDbPath(options: QmdDocsOptions): { dbPath: string } {
  const env = options.env ?? process.env;
  const configured = options.indexPath?.trim()
    ? resolve(options.root, options.indexPath)
    : (env.PI_NAV_DOCS_DB?.trim() || defaultDocsCacheDbPath(options.projectRoot ?? options.root, options.repo, env));
  return {
    dbPath: extname(configured) === ".sqlite"
      ? configured
      : join(configured, `${sha256Hex(options.repo).slice(0, 20)}.sqlite`),
  };
}
