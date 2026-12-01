#!/usr/bin/env node
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { detectProjectRoot } from "./navigation-doctor.mjs";
import { compileNavigationDesiredState, desiredLaneStateHash } from "../src/core/navigation-desired-state.ts";
import { VALUE_EXCLUDE_DIR_NAMES } from "../src/core/navigation-value-policy.ts";
import { withLaneTransaction, withLaneTransactionSync } from "../src/core/navigation-lane-transaction.ts";
import { appendLifecycleAuditSync } from "../src/core/navigation-lifecycle-audit.ts";
import { syncQmdDocs } from "../src/core/qmd-docs-search.ts";
import { loadNavigationAutomationConfig, envWithNavigationProviders } from "../src/core/navigation-automation-config.ts";
import {
  externalProjectStateDir,
  hasInRepoNavigationState,
  readOpenRouterApiKey,
} from "../src/core/navigation-config.ts";
import { readCandidateMetadata } from "../src/core/prepared-mutation.ts";
import { resolvePreparationRoot } from "../src/core/project-root.ts";
import { preflightNavigationTarget } from "../src/core/navigation-preflight.ts";
import { planNavigationScope } from "../src/core/scope-planner.ts";
import { enumerateNavigationCorpus } from "../src/core/navigation-corpus-policy.ts";
import { callPiNav, graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";

const CONFIG_NAME = ".pi-navigation.json";
const STATE_NAME = path.join(".pi", "navigation", "state.json");
const EXTENSION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Prepared builds run detached. Twenty minutes is long enough for large rich
// indexes while still bounding a genuinely stuck backend process.
const DEFAULT_PREPARED_BUILD_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_DOCS_INDEX_TIMEOUT_MS = DEFAULT_PREPARED_BUILD_TIMEOUT_MS;
const DOC_EXTENSIONS = new Set([".md", ".markdown", ".mdx", ".txt", ".rst", ".adoc", ".asciidoc", ".asc", ".ipynb", ".html", ".htm"]);
const DOC_SKIP_DIRS = new Set([".git", ".svn", "node_modules", "vendor", "dist", "build", "target", "coverage", ".tmp", ".pi", ".research", ".code-review-graph", "graphify-out", ".codanna", ".codedb-mcp", ".codescope", ".codesearch.db", ".rtfm", ".venv", "venv", ".cache"]);
const DOC_IGNORE_PATTERNS = [
  ".git/", ".svn/", ".tmp/", ".pi/", ".research/", ".cache/", ".venv/", "venv/", "node_modules/", "vendor/", "dist/", "build/", "target/", "coverage/", ".code-review-graph/", "graphify-out/", ".codanna/", ".codedb-mcp/", ".codescope/", ".codesearch.db/", ".rtfm/",
  "**/node_modules/**", "**/.git/**", "**/.svn/**", "**/.tmp/**", "**/.cache/**", "**/.venv/**", "**/venv/**", "**/dist/**", "**/build/**", "**/target/**", "**/coverage/**", "**/vendor/**",
  "**/.pi/**", "**/.research/**", "**/.code-review-graph/**", "**/graphify-out/**", "**/.codanna/**", "**/.codedb-mcp/**", "**/.codescope/**", "**/.codesearch.db/**", "**/.rtfm/**",
  "**/*.log", "**/*.lock", "**/*.jsonl", "**/*.svg", "**/*.png", "**/*.jpg", "**/*.jpeg", "**/*.gif", "**/*.pdf",
];

const QUALITY_UNSAFE_SEGMENTS = new Set([
  ...VALUE_EXCLUDE_DIR_NAMES,
  "node_modules", "npm", ".pnpm-store", ".yarn", "dist", "build", "out", "target", "coverage", "vendor",
  "logs", "log", "archive", "archives", ".archive", "old", "sessions", "graphify-out", ".tmp", ".pi",
  ".agents", ".agent", ".claude", ".codex", ".research", ".rtfm", ".gsd",
  ".codanna", ".code-review-graph", ".codescope", ".codedb-mcp", ".codesearch.db", ".trace-mcp", ".semble", ".fastembed_cache",
]);

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { lane: undefined, path: process.cwd(), json: false, inRepo: false, trigger: undefined, docsRepo: undefined, docsIndexPath: undefined, docsProvider: undefined, query: undefined, scope: undefined, semanticCache: undefined, timeoutMs: undefined };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith("--")) args.lane = rest.shift();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = () => {
      const next = rest[++i];
      if (next === undefined) throw new Error(`${flag} requires a value`);
      return next;
    };
    if (flag === "--path" || flag === "-C") args.path = value();
    else if (flag === "--json") args.json = true;
    else if (flag === "--in-repo") args.inRepo = true;
    else if (flag === "--trigger") args.trigger = value();
    else if (flag.startsWith("--graphify-")) throw new Error("Graphify is retired; no extraction, replacement or state change was attempted");
    else if (flag === "--docs-repo") args.docsRepo = value();
    else if (flag === "--docs-index-path") args.docsIndexPath = value();
    else if (flag === "--docs-provider") args.docsProvider = value();
    else if (flag === "--max-files") args.maxFiles = value();
    else if (flag === "--query") args.query = value();
    else if (flag === "--scope") args.scope = value();
    else if (flag === "--semantic-cache") args.semanticCache = value();
    else if (flag === "--use-embeddings") args.useEmbeddings = value();
    else if (flag === "--use-ai-summaries") args.useAiSummaries = true;
    else if (flag === "--no-ai-summaries") args.useAiSummaries = false;
    else if (flag === "--force-reindex") args.forceReindex = true;
    else if (flag === "--cleanup-legacy-docs") args.cleanupLegacyDocs = true;
    else if (flag === "--timeout-ms") args.timeoutMs = Number(value());
    else if (flag === "--verify-timeout-ms") args.verifyTimeoutMs = Number(value());
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (args.lane === "code") {
    const unsupported = ["trigger", "docsRepo", "docsIndexPath", "docsProvider", "maxFiles", "query", "scope", "semanticCache", "useEmbeddings", "useAiSummaries", "forceReindex", "cleanupLegacyDocs", "timeoutMs", "verifyTimeoutMs"].filter(key => args[key] !== undefined);
    if (unsupported.length) throw new Error(`Code refresh does not accept docs-only parameters: ${unsupported.join(", ")}`);
  }
  return args;
}
function withFreshenTransaction(lane, root, options, operation) {
  const trigger = options.trigger ?? "manual_freshen";
  return withLaneTransactionSync({ root, lane, desiredStateHash: "compiling", extensionVersion: "0.9.0", operation: `freshen:${lane}`, timeoutMs: Number(options.transactionTimeoutMs ?? 10 * 60_000), staleMs: 10 * 60_000 }, () => {
    appendLifecycleAuditSync({ root, lane, actorPid: process.pid, operation: "freshen", trigger, approval: trigger === "manual_freshen" ? "explicit_non_destructive" : "automatic_safe", result: "started" });
    try {
      const result = operation();
      appendLifecycleAuditSync({ root, lane, actorPid: process.pid, operation: "freshen", trigger, desiredStateHash: result?.diagnostics?.find?.(value => String(value).startsWith("desired_state_hash="))?.split("=")[1], newArtifactId: result?.diagnostics?.find?.(value => /_generation=/.test(String(value)))?.split("=")[1], result: result?.status === "success" ? "success" : "error", failure: result?.status === "success" ? undefined : result?.root_cause ?? result?.summary ?? "unknown failure" });
      return result;
    } catch (error) {
      appendLifecycleAuditSync({ root, lane, actorPid: process.pid, operation: "freshen", trigger, result: "error", failure: String(error?.message ?? error) });
      throw error;
    }
  });
}


/** A manual request uses the existing admission, private store and supervised
 * writer, but never acquires the process-local automatic lifecycle reservation. */
export async function freshenCode(startPath = process.cwd(), options = {}) {
  const signal = options.signal ?? new AbortController().signal;
  const root = realpathSync.native(resolveFreshenRoot(startPath));
  const refused = (root_cause, extra = {}) => errorReport({ summary: "Code index refresh refused.", root, root_cause,
    stop_condition: "Preserve existing state; inspect project or automation policy.", next_actions: [], diagnostics: ["code_maintenance_refused"], ...extra });
  try {
    signal.throwIfAborted();
    const loaded = loadNavigationAutomationConfig(options.configOptions ?? {});
    if (loaded.loadFailed) throw new Error("Code refresh requires a readable machine automation configuration");
    const config = loaded.config;
    const local = readCandidateMetadata(root, ".pi-navigation.json") ?? {};
    readCandidateMetadata(root, ".pi/navigation/state.json");
    if (local.architecture === false || local.architecture?.enabled === false
      || config.backends.architecture === false || config.backends.architecture?.enabled === false
      || config.backends.crg?.enabled === false) throw new Error("Code analysis is explicitly disabled by project or backend policy");
    const admitted = await resolvePreparationRoot(root, { home: options.home, signal });
    if (!admitted.allowed || admitted.root !== root) throw new Error(admitted.reason);
    const timeoutMs = Math.min(1_200_000, config.automation.startupAutoPrepareActionTimeoutMs);
    const synced = await graphSyncWithPiNav({ root, force: Boolean(options.forceReindex), timeoutMs, signal, callNative: options.callNative ?? callPiNav });
    if (!synced?.ok) {
      return errorReport({ summary: "Code graph refresh did not complete.", root, root_cause: "pi-nav graph sync returned unavailable",
        stop_condition: "Retry after checking pi-nav runtime status.", next_actions: [], diagnostics: ["code_graph_sync_unavailable"] });
    }
    return {
      status: "success",
      summary: `Code graph refreshed (${synced.totalFiles ?? 0} files, ${synced.totalNodes ?? 0} nodes, ${synced.totalEdges ?? 0} edges).`,
      root,
      next_actions: [`Inspect code with grep({pattern:'KnownSymbol', paths:'${root}'}).`],
      diagnostics: ["freshened_lane=code", "engine=pi-nav-graph-sqlite"],
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return refused(String(error?.message ?? error));
  }
}

export async function freshenDocs(startPath = process.cwd(), options = {}) {
  const env = options.env ?? lifecycleFreshenEnv(process.env);
  const root = resolveFreshenRoot(startPath);
  const useInRepo = Boolean(options.inRepo) || hasInRepoNavigationState(root);
  const effectiveHome = options.home ?? (options.env && !("HOME" in options.env) ? root : undefined);
  const lockRoot = useInRepo ? root : externalProjectStateDir(root, env, effectiveHome);
  return withLaneTransaction({
    root: lockRoot,
    lane: "docs",
    desiredStateHash: "qmd-sections-v3",
    extensionVersion: "0.9.0",
    backendVersion: "qmd-2.5.3",
    operation: "qmd_section_reconcile",
    timeoutMs: 120_000,
    staleMs: 60_000,
  }, () => freshenDocsUnlocked(startPath, { ...options, env, inRepo: useInRepo }));
}

async function freshenDocsUnlocked(startPath = process.cwd(), options = {}) {
  const env = options.env ?? lifecycleFreshenEnv(process.env);
  const root = resolveFreshenRoot(startPath);
  const scopeRel = options.scope ? relativeDisplay(root, path.resolve(root, options.scope)) : ".";
  const docsRoot = scopeRel === "." ? root : path.resolve(root, scopeRel);
  const useInRepo = Boolean(options.inRepo) || hasInRepoNavigationState(root);
  const effectiveHome = options.home ?? (options.env && !("HOME" in options.env) ? root : undefined);
  const stateDir = useInRepo ? path.join(root, ".pi", "navigation") : externalProjectStateDir(root, env, effectiveHome);
  const configPath = useInRepo ? path.join(root, CONFIG_NAME) : path.join(stateDir, "config.json");
  const statePath = path.join(stateDir, "state.json");
  const config = readJson(configPath) ?? {};
  const existingDocs = typeof config.docs === "object" ? config.docs : {};
  const repoName = options.docsRepo || env.PI_NAV_DOC_REPO?.replace(/^local\//, "") || String(existingDocs.repo ?? "").replace(/^local\//, "") || currentDocsRepoName(root);
  const repo = repoName.startsWith("local/") ? repoName : `local/${repoName}`;
  const existingIsQmd = String(existingDocs.backend ?? "").toLowerCase() === "qmd"
    && !String(existingDocs.queryCommand ?? "").trim()
    && !String(existingDocs.queryTransport ?? "").trim()
    && !String(existingDocs.indexCommand ?? "").trim();
  const existingQmdIndexPath = existingIsQmd ? existingDocs.indexPath : undefined;
  const defaultDocsIndexPath = useInRepo ? path.join(root, ".pi", "navigation", "qmd") : path.join(stateDir, "docs.sqlite");
  const docsIndexPath = path.resolve(root, String(options.docsIndexPath ?? existingQmdIndexPath ?? defaultDocsIndexPath));
  const docsIndexPathStored = useInRepo ? relativeDisplay(root, docsIndexPath) : docsIndexPath;
  const automation = loadNavigationAutomationConfig({ env, home: effectiveHome });
  const docsEnv = envWithNavigationProviders(automation, env, effectiveHome);
  console.error(`[navigation-freshen] Reconciling QMD Markdown sections for ${scopeRel}…`);
  let qmd;
  let requestedProvider = "lexical";
  try {
    const configuredProvider = String(options.docsProvider ?? existingDocs.embeddingProvider ?? existingDocs.embedding_provider ?? automation.config.backends.docs?.embeddingProvider ?? "auto").trim().toLowerCase();
    requestedProvider = options.useEmbeddings === false || options.useEmbeddings === "false" ? "lexical" : configuredProvider;
    if (!["auto", "local", "zeroentropy", "voyage", "openrouter", "lexical"].includes(requestedProvider)) throw new Error(`Unsupported QMD docs provider: ${requestedProvider}. Use auto, local, zeroentropy, voyage, openrouter, or lexical.`);
    const localAllowed = automation.config.providers.allowEmbeddings;
    if (requestedProvider === "local" && !localAllowed) throw new Error("QMD local inference is disabled by providers.allow_embeddings.");
    const allowedList = Array.isArray(automation.config.providers.allowed) ? automation.config.providers.allowed : [];
    const openRouterAllowed = automation.config.providers.allowCloud
      && automation.config.providers.allowEmbeddings
      && (allowedList.includes("openrouter") || allowedList.includes("zeroentropy") || allowedList.includes("voyage") || requestedProvider === "auto");
    if (requestedProvider === "openrouter" && !openRouterAllowed) throw new Error("OpenRouter docs inference is disabled by provider policy.");
    const offline = docsEnv.PI_OFFLINE === "1";
    const openRouterKey = readOpenRouterApiKey(docsEnv, effectiveHome);
    const semanticProvider = requestedProvider === "lexical"
      ? undefined
      : requestedProvider === "local"
        ? "local"
        : requestedProvider === "openrouter"
          ? "openrouter"
          : (!options.qmdLlm && openRouterAllowed && openRouterKey && !offline)
            ? "openrouter"
            : localAllowed
              ? "local"
              : undefined;
    const apiKey = semanticProvider === "openrouter" ? openRouterKey : undefined;
    // Project reconciliation cannot acquire models or bypass machine-setup verification.
    qmd = await syncQmdDocs({
      root: docsRoot,
      projectRoot: root,
      indexPath: docsIndexPath,
      repo,
      semanticProvider,
      apiKey,
      openRouterApiKey: semanticProvider === "openrouter" ? openRouterKey : "",
      allowCloud: automation.config.providers.allowCloud !== false,
      offline,
      env: docsEnv,
      llm: options.qmdLlm,
      fetchImpl: options.providerFetch ?? options.zeroEntropyFetch,
      callNative: options.callNative,
      signal: options.signal,
      paths: options.paths,
    });
  } catch (error) {
    return errorReport({
      summary: "QMD section reconciliation failed",
      root,
      root_cause: String(error?.message ?? error).replace(/(?:ze_|sk-or-)[A-Za-z0-9_-]+/g, "<redacted>"),
      safe_retry: "Fix the reported QMD/pi-nav/filesystem failure and rerun incremental docs freshen.",
      stop_condition: "Do not report current docs readiness from a failed reconciliation.",
      diagnostics: ["qmd_docs_reconcile_failed=true"],
    });
  }
  if (!["ready", "lexical_ready"].includes(String(qmd.status))) return errorReport({
    summary: "QMD section reconciliation is degraded",
    root,
    root_cause: String(qmd.reason ?? `status=${qmd.status}`),
    safe_retry: "Inspect QMD vector health/provider diagnostics; lexical data may still be current.",
    stop_condition: "Do not claim hybrid readiness while changed sections lack current vectors.",
    diagnostics: ["qmd_docs_degraded=true"],
  });
  config.docs = {
    ...existingDocs,
    enabled: true,
    backend: "qmd",
    repo,
    root: scopeRel,
    indexPath: docsIndexPathStored,
    embeddingProvider: requestedProvider,
  };
  for (const key of ["queryCommand", "queryTransport", "indexCommand", "quality", "aiSummaries", "summaryProvider", "summaryModel", "useEmbeddings", "useAiSummaries"]) delete config.docs[key];
  const state = readJson(statePath) ?? {};
  state.indexes ??= {};
  state.indexes.docs = {
    ...(typeof state.indexes.docs === "object" ? state.indexes.docs : {}),
    backend: "qmd",
    repo,
    root: scopeRel,
    indexPath: docsIndexPathStored,
    indexedAt: new Date().toISOString(),
    generationId: qmd.generation,
    refreshStatus: "ready",
    qmd,
  };
  for (const key of ["queryCommand", "queryTransport", "indexCommand", "quality", "observedQuality", "nativeVerification", "effectiveQuality", "requestedQuality", "backendIdentity", "broker", "workerLease", "eligibleFiles", "selectedFiles", "lastIncrementalProviderQuality", "lastIncrementalMode", "lastIncrementalChanged"]) delete state.indexes.docs[key];
  writeJson(statePath, state);
  writeJson(configPath, config);
  return {
    status: "success",
    summary: "docs lane freshened with QMD section indexing",
    root,
    configPath,
    statePath,
    repo,
    scope: scopeRel,
    qmd,
    next_actions: [`docs_search({ query:"${escapeForAction(options.query || "project documentation")}", scope:"${escapeForAction(root)}" })`],
    diagnostics: ["query_time_full_rebuild=false", "freshened_lane=docs", "docs_backend=qmd-sections", `qmd_docs=${qmd.status}`, `qmd_semantic=${qmd.semantic?.status ?? "unknown"}`, `qmd_provider=${qmd.semantic_provider ?? "lexical"}`, `docs_scope=${scopeRel}`, `qmd_generation=${qmd.generation}`, `qmd_changed=${qmd.changed}`, `qmd_removed=${qmd.removed}`],
  };
}



export function freshenGraph(_startPath = process.cwd(), _options = {}) {
  throw new Error("Graphify is retired; existing graph stores and configuration were not changed");
}


export function freshenSemantic(startPath = process.cwd(), options = {}) {
  const env = options.env ?? process.env;
  const root = resolveFreshenRoot(startPath);
  const command = options.sembleBin || env.PI_SEMBLE_BIN || env.SEMBLE_BIN || findCommand("semble", env);
  if (!command) {
    return errorReport({
      summary: "Semble executable not found",
      root,
      root_cause: "No semble executable was found on PATH, PI_SEMBLE_BIN, SEMBLE_BIN, or --semble-bin.",
      safe_retry: "Install/configure Semble explicitly or rerun with --semble-bin /path/to/semble.",
      stop_condition: "Do not enable the semantic lane until Semble can search this repo and emit JSON results.",
      next_actions: ["Ask/confirm before installing Semble or downloading any embedding/model dependencies.", "Or rerun with --semble-bin /path/to/semble"],
      diagnostics: ["missing_semble_bin=true"],
    });
  }
  const query = options.query || "project structure";
  const scopeRel = options.scope ? relativeDisplay(root, path.resolve(root, options.scope)) : ".";
  const searchRoot = scopeRel === "." ? root : path.resolve(root, scopeRel);
  const semanticCache = options.semanticCache || env.SEMBLE_CACHE_LOCATION;
  if (options.semanticCache && !path.isAbsolute(options.semanticCache)) {
    return errorReport({
      summary: "Semble cache path must be absolute",
      root,
      root_cause: `--semantic-cache must be an absolute path: ${options.semanticCache}`,
      safe_retry: "Pass an absolute cache directory under the configured navigation index root.",
      stop_condition: "Do not enable the semantic lane with an ambiguous or backend-default cache location.",
      diagnostics: ["semble_cache_relative=true"],
    });
  }
  const verifyEnv = semanticCache ? { ...env, SEMBLE_CACHE_LOCATION: semanticCache } : env;
  const verify = verifySembleSearch({ root: searchRoot, command, env: verifyEnv, query, timeoutMs: options.verifyTimeoutMs ?? 120_000 });
  if (verify.status !== "success") {
    return errorReport({
      summary: "Semble search verification failed",
      root,
      root_cause: verify.root_cause,
      safe_retry: verify.safe_retry,
      stop_condition: "Do not enable the semantic lane until Semble search succeeds with JSON results for this repo.",
      stderr: verify.stderr,
      next_actions: ["Fix Semble install/configuration or choose a repo/query with indexable code, then rerun navigation-freshen semantic."],
      diagnostics: ["semble_verify_failed=true", ...(verify.diagnostics ?? [])],
    });
  }
  const markerDir = path.join(root, ".semble");
  const markerPath = path.join(markerDir, "navigation-ready.json");
  const verifiedAt = new Date().toISOString();
  mkdirSync(markerDir, { recursive: true });
  writeJson(markerPath, { backend: "Semble", command, query, verifiedAt, resultCount: verify.resultCount, root: scopeRel, cachePath: semanticCache });
  const configPath = path.join(root, CONFIG_NAME);
  const statePath = path.join(root, STATE_NAME);
  const config = readJson(configPath) ?? {};
  const state = readJson(statePath) ?? {};
  config.semantic = { ...(typeof config.semantic === "object" ? config.semantic : {}), enabled: true, backend: "Semble", command, indexPath: ".semble", root: scopeRel, cachePath: semanticCache };
  state.indexes = state.indexes ?? {};
  state.indexes.semantic = { ...(typeof state.indexes.semantic === "object" ? state.indexes.semantic : {}), indexPath: ".semble", root: scopeRel, cachePath: semanticCache, updatedAt: verifiedAt };
  writeJson(configPath, config);
  writeJson(statePath, state);
  return {
    status: "success",
    summary: "semantic lane freshened with Semble",
    root,
    configPath,
    statePath,
    indexPath: markerDir,
    searchRoot,
    scope: scopeRel,
    cachePath: semanticCache,
    stdout: verify.stdout,
    stderr: verify.stderr,
    verify: { summary: verify.summary, resultCount: verify.resultCount },
    next_actions: [`grep({ query:"${escapeForAction(query)}", kind:"content", scope:"${escapeForAction(root)}" })`],
    diagnostics: ["query_time_rebuild=false", "freshened_lane=semantic", `verified_results=${verify.resultCount}`, ...(semanticCache ? [`semantic_cache=${semanticCache}`] : [])],
  };
}

function verifySembleSearch({ root, command, env, query, timeoutMs }) {
  const child = spawnSync(command, ["search", query, root, "--content", "code", "docs", "config", "--top-k", "1"], { cwd: root, env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
  if (child.error || child.status !== 0) return { status: "error", root_cause: `Semble search exited ${child.status ?? "before completion"}: ${trim(child.stderr || child.error?.message)}`, safe_retry: "Check the Semble command, repo root, and whether model/index setup is allowed, then rerun navigation-freshen semantic.", stderr: trim(child.stderr || child.error?.message), diagnostics: ["semble_search_nonzero=true"] };
  let parsed;
  try { parsed = JSON.parse(child.stdout); } catch (error) { return { status: "error", root_cause: `Semble search returned non-JSON output: ${String(error?.message ?? error)}`, safe_retry: "Run semble search directly and ensure it emits JSON on stdout only.", stderr: trim(child.stderr), diagnostics: ["semble_search_non_json=true"] }; }
  const results = Array.isArray(parsed?.results) ? parsed.results : [];
  const resultCount = results.length;
  if (!resultCount) return { status: "error", root_cause: "Semble search returned zero results during readiness verification.", safe_retry: "Use a repo/query with indexable code or leave the semantic lane disabled.", stderr: trim(child.stderr), diagnostics: ["semble_zero_results=true"] };
  const unsafe = firstUnsafeSembleResult(results);
  if (unsafe) return { status: "error", root_cause: `Semble top result points at generated/vendor/cache/archive path: ${unsafe}`, safe_retry: "Tighten .sembleignore or choose a narrower scope/cache, then rerun navigation-freshen semantic.", stderr: trim(child.stderr), diagnostics: ["semble_unsafe_top_result=true", `unsafe_path=${unsafe}`] };
  return { status: "success", summary: String(parsed?.summary ?? "semantic search verified"), resultCount, stdout: trim(child.stdout), stderr: trim(child.stderr), diagnostics: [] };
}

export function freshenCodanna(startPath = process.cwd(), options = {}) {
  const env = options.env ?? process.env;
  const root = resolveFreshenRoot(startPath);
  const command = options.codannaBin || env.CODANNA_BIN || findCommand("codanna", env);
  if (!command) {
    return errorReport({
      summary: "Codanna executable not found",
      root,
      root_cause: "No codanna executable was found on PATH, CODANNA_BIN, or --codanna-bin.",
      safe_retry: "Install/configure Codanna explicitly or rerun with --codanna-bin /path/to/codanna.",
      stop_condition: "Do not enable the Codanna trace lane until Codanna can index and retrieve known symbols.",
      next_actions: ["Install/configure Codanna explicitly, then rerun navigation-freshen codanna.", "Or rerun with --codanna-bin /path/to/codanna"],
      diagnostics: ["missing_codanna_bin=true"],
    });
  }
  const scopeRel = options.scope ? relativeDisplay(root, path.resolve(root, options.scope)) : ".";
  if (!scopeRel || scopeRel === "." || path.isAbsolute(scopeRel) || scopeRel.startsWith("..") || isUnsafeNavigationPath(scopeRel)) {
    return errorReport({
      summary: "Codanna needs one narrow safe scope",
      root,
      root_cause: `Codanna automatic preparation requires --scope to be a concrete non-root source/project folder inside ${root}; got ${scopeRel}.`,
      safe_retry: "Pass --scope for a specific package/source folder, e.g. agent/extensions/codeweave-pi, src, packages/core, or another first-party code scope.",
      stop_condition: "Do not run Codanna over the broad project root or generated/vendor/cache folders.",
      next_actions: ["Choose a narrow first-party code scope, then rerun navigation-freshen codanna --scope <scope>."],
      diagnostics: ["codanna_scope_invalid=true", `codanna_scope=${scopeRel}`],
    });
  }
  const codeRoot = path.resolve(root, scopeRel);
  if (!existsSync(codeRoot) || !safeStat(codeRoot)?.isDirectory()) {
    return errorReport({
      summary: "Codanna scope not found",
      root,
      root_cause: `Codanna scope does not exist or is not a directory: ${scopeRel}`,
      safe_retry: "Choose an existing first-party code directory.",
      stop_condition: "Do not enable Codanna until the selected scope exists.",
      diagnostics: ["codanna_scope_missing=true", `codanna_scope=${scopeRel}`],
    });
  }
  const indexedPaths = codannaIndexPaths(codeRoot);
  if (!indexedPaths.length) {
    return errorReport({
      summary: "Codanna found no safe code paths to index",
      root,
      root_cause: `No preferred first-party code paths were found under ${scopeRel}; automatic Codanna indexing refuses to fall back to a broad/noisy root scan.`,
      safe_retry: "Choose a scope with src/lib/app/scripts/tests/cmd/internal code paths, or prepare Codanna manually after reviewing scope noise.",
      stop_condition: "Do not enable Codanna automatically for a scope without safe code roots.",
      diagnostics: ["codanna_no_index_paths=true", `codanna_scope=${scopeRel}`],
    });
  }

  const version = spawnSync(command, ["--version"], { cwd: codeRoot, env, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 });
  const init = spawnSync(command, ["init", "--force", "--info"], { cwd: codeRoot, env, encoding: "utf8", timeout: Number(options.initTimeoutMs ?? 30_000), maxBuffer: 20 * 1024 * 1024 });
  if (init.error || init.status !== 0) return codannaCommandError({ root, codeRoot, scopeRel, stage: "init", run: init });
  const indexArgs = ["index", ...indexedPaths, "--max-files", String(options.maxFiles ?? 50000), "--threads", String(options.threads ?? 4), "--no-progress", "--info"];
  const index = spawnSync(command, indexArgs, { cwd: codeRoot, env, encoding: "utf8", timeout: Number(options.timeoutMs ?? 180_000), maxBuffer: 20 * 1024 * 1024 });
  if (index.error || index.status !== 0) return codannaCommandError({ root, codeRoot, scopeRel, stage: "index", run: index });

  const benchmark = options.query || findCodannaBenchmarkSymbol(codeRoot, indexedPaths);
  const verify = verifyCodannaReady({ command, codeRoot, env, benchmark, timeoutMs: options.verifyTimeoutMs ?? 30_000 });
  if (verify.status !== "success") {
    return errorReport({
      summary: "Codanna index built but quality verification failed",
      root,
      root_cause: verify.root_cause,
      safe_retry: verify.safe_retry,
      stop_condition: "Do not enable Codanna until symbol retrieval returns valid JSON paths inside the selected scope.",
      stdout: trim(index.stdout),
      stderr: verify.stderr,
      next_actions: ["Tighten scope/ignores or inspect Codanna output, then rerun navigation-freshen codanna."],
      diagnostics: ["codanna_verify_failed=true", `codanna_scope=${scopeRel}`, ...(verify.diagnostics ?? [])],
    });
  }

  const markerDir = path.join(codeRoot, ".codanna");
  const markerPath = path.join(markerDir, "navigation-ready.json");
  const marker = {
    backend: "Codanna",
    version: trim(version.stdout || version.stderr || "unknown"),
    command,
    scope: scopeRel,
    indexedPaths,
    updatedAt: new Date().toISOString(),
    qualityGates: verify.qualityGates,
    knownWritePaths: [".codanna/settings.toml", ".codanna/navigation-ready.json", ".codanna/index/**", ".codannaignore", ".fastembed_cache", "~/.codanna/projects.json", "~/.codanna/providers.json", "~/.codanna/models/**"],
    modelCacheNote: "Codanna semantic/local embedding cache may use ~/.codanna/models via .fastembed_cache; this lane is for trace known-symbol queries only.",
  };
  writeJson(markerPath, marker);

  const configPath = path.join(root, CONFIG_NAME);
  const statePath = path.join(root, STATE_NAME);
  const config = readJson(configPath) ?? {};
  const state = readJson(statePath) ?? {};
  config.codanna = { ...(typeof config.codanna === "object" ? config.codanna : {}), enabled: true, backend: "Codanna", command, indexPath: relativeDisplay(root, markerPath), root: scopeRel };
  state.indexes = state.indexes ?? {};
  state.indexes.codanna = { ...(typeof state.indexes.codanna === "object" ? state.indexes.codanna : {}), indexPath: relativeDisplay(root, markerPath), root: scopeRel, indexedPaths, updatedAt: marker.updatedAt };
  writeJson(configPath, config);
  writeJson(statePath, state);

  return {
    status: "success",
    summary: "Codanna symbol trace lane freshened",
    root,
    configPath,
    statePath,
    indexPath: markerPath,
    scope: scopeRel,
    indexedPaths,
    stdout: trim(index.stdout),
    stderr: trim(index.stderr),
    verify: { summary: verify.summary, benchmark, symbolPath: verify.symbolPath },
    next_actions: [`trace({ target:"${escapeForAction(benchmark)}", relation:"callers", path:"${escapeForAction(codeRoot)}" })`],
    diagnostics: ["query_time_rebuild=false", "freshened_lane=codanna", `codanna_scope=${scopeRel}`, `codanna_indexed_paths=${indexedPaths.join(",")}`, `codanna_benchmark=${benchmark}`],
  };
}

function codannaCommandError({ root, codeRoot, scopeRel, stage, run }) {
  return errorReport({
    summary: `Codanna ${stage} failed${run.status === null ? "" : ` (${run.status})`}`,
    root,
    root_cause: `The explicit Codanna ${stage} command returned a non-zero status or failed to start for ${scopeRel}.`,
    safe_retry: "Inspect Codanna stderr/stdout, fix install/configuration/model-cache issues, then rerun navigation-freshen codanna.",
    stop_condition: "Do not enable the Codanna lane from this run; readiness marker was not written.",
    stdout: trim(run.stdout),
    stderr: trim(run.stderr || run.error?.message),
    next_actions: ["Inspect Codanna output, then rerun navigation-freshen codanna on a narrow scope."],
    diagnostics: [`codanna_${stage}_failed=true`, `codanna_scope=${scopeRel}`, `codanna_cwd=${codeRoot}`],
  });
}

function codannaIndexPaths(codeRoot) {
  const preferred = ["src", "lib", "app", "scripts", "tests", "test", "cmd", "internal", "crates"];
  const found = preferred.filter(item => existsSync(path.join(codeRoot, item)) && safeStat(path.join(codeRoot, item))?.isDirectory() && !isUnsafeNavigationPath(item));
  if (found.length) return found;
  return scopeHasSourceFiles(codeRoot) ? ["."] : [];
}

function scopeHasSourceFiles(dir, cap = 300, seen = { count: 0 }) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (seen.count >= cap) return false;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (isUnsafeNavigationPath(entry.name)) continue;
      if (scopeHasSourceFiles(full, cap, seen)) return true;
    } else if (entry.isFile()) {
      seen.count++;
      if (/\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go)$/i.test(entry.name)) return true;
    }
  }
  return false;
}

function findCodannaBenchmarkSymbol(codeRoot, indexedPaths) {
  for (const relRoot of indexedPaths) {
    const found = findFirstDeclaredSymbol(path.join(codeRoot, relRoot), codeRoot, 300);
    if (found) return found;
  }
  return "main";
}

function findFirstDeclaredSymbol(dir, codeRoot, cap, seen = { count: 0 }) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
  for (const entry of entries) {
    if (seen.count >= cap) return undefined;
    const full = path.join(dir, entry.name);
    const rel = relativeDisplay(codeRoot, full);
    if (entry.isDirectory()) {
      if (isUnsafeNavigationPath(rel)) continue;
      const nested = findFirstDeclaredSymbol(full, codeRoot, cap, seen);
      if (nested) return nested;
    } else if (entry.isFile() && /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go)$/i.test(entry.name)) {
      seen.count++;
      const text = readFileSync(full, "utf8");
      const match = /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=|\b(?:pub\s+)?fn\s+([A-Za-z_][\w]*)\s*\(|\bdef\s+([A-Za-z_][\w]*)\s*\(/.exec(text);
      if (match) return match.slice(1).find(Boolean);
    }
  }
  return undefined;
}

function verifyCodannaReady({ command, codeRoot, env, benchmark, timeoutMs }) {
  const symbol = codannaJson(command, ["retrieve", "symbol", benchmark, "--json"], codeRoot, env, timeoutMs);
  if (symbol.status !== "success") return symbol;
  const symbols = codannaRows(symbol.parsed).map(row => row.symbol ?? row).filter(Boolean);
  const first = symbols.find(item => validCodannaSymbolPath(codeRoot, item));
  if (!first) return { status: "error", root_cause: `Codanna symbol query for ${benchmark} returned no safe existing source path.`, safe_retry: "Choose a scope with first-party symbols and rerun Codanna freshen.", stderr: symbol.stderr, diagnostics: ["codanna_symbol_no_safe_path=true"] };
  const callers = codannaJson(command, ["retrieve", "callers", benchmark, "--json"], codeRoot, env, timeoutMs);
  const calls = codannaJson(command, ["retrieve", "calls", benchmark, "--json"], codeRoot, env, timeoutMs);
  const unsafe = firstUnsafeStringPath(symbol.parsed)
    || (callers.status === "success" ? firstUnsafeStringPath(callers.parsed) : undefined)
    || (calls.status === "success" ? firstUnsafeStringPath(calls.parsed) : undefined);
  if (unsafe) return { status: "error", root_cause: `Codanna verification returned generated/vendor/cache path: ${unsafe}`, safe_retry: "Tighten scope/ignores before enabling Codanna.", stderr: "", diagnostics: ["codanna_unsafe_path=true", `unsafe_path=${unsafe}`] };
  return {
    status: "success",
    summary: callers.status === "success" && calls.status === "success" ? "Codanna symbol/callers/calls JSON verified" : "Codanna symbol JSON verified; callers/calls will fall back per query if unavailable",
    symbolPath: first.file_path,
    qualityGates: { commandFound: true, symbolJson: true, symbolPathExists: true, callersJson: callers.status === "success", callsJson: calls.status === "success", callersReason: callers.status === "success" ? undefined : callers.root_cause, callsReason: calls.status === "success" ? undefined : calls.root_cause, unsafePathsRejected: true, benchmark },
    diagnostics: [],
  };
}

function codannaJson(command, args, cwd, env, timeoutMs) {
  const child = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
  if (child.error || child.status !== 0) return { status: "error", root_cause: `Codanna ${args.slice(0, 3).join(" ")} exited ${child.status ?? "before completion"}: ${trim(child.stderr || child.error?.message)}`, safe_retry: "Check Codanna readiness and selected scope, then rerun navigation-freshen codanna.", stderr: trim(child.stderr || child.error?.message), diagnostics: ["codanna_retrieve_nonzero=true"] };
  try { return { status: "success", parsed: JSON.parse(child.stdout), stderr: trim(child.stderr) }; }
  catch (error) { return { status: "error", root_cause: `Codanna returned non-JSON output: ${String(error?.message ?? error)}`, safe_retry: "Run Codanna retrieve directly and ensure --json emits JSON on stdout.", stderr: trim(child.stderr), diagnostics: ["codanna_retrieve_non_json=true"] }; }
}

function codannaRows(parsed) {
  return Array.isArray(parsed?.data) ? parsed.data : [];
}

function validCodannaSymbolPath(codeRoot, symbol) {
  if (!symbol?.file_path || isUnsafeNavigationPath(symbol.file_path)) return false;
  const absolute = path.resolve(codeRoot, symbol.file_path);
  const rel = relativeDisplay(codeRoot, absolute);
  return rel && !rel.startsWith("..") && existsSync(absolute);
}

function firstUnsafeSembleResult(results) {
  const top = results[0];
  const candidate = top?.chunk?.file_path ?? top?.chunk?.path ?? top?.file_path ?? top?.path ?? top?.location;
  return typeof candidate === "string" && isUnsafeNavigationPath(candidate) ? candidate : undefined;
}

function isUnsafeNavigationPath(value) {
  const normalized = String(value).replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  return segments.some(segment => QUALITY_UNSAFE_SEGMENTS.has(segment));
}

function safeStat(file) {
  try { return statSync(file); } catch { return undefined; }
}


function currentDocsRepoName(root) {
  const safeBase = path.basename(root).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha1").update(path.resolve(root)).digest("hex").slice(0, 8);
  return `${safeBase}-docs-${hash}`;
}

export function resolveFreshenRoot(startPath) {
  const configRoot = detectProjectRoot(startPath);
  return nearestNestedProjectRoot(startPath, configRoot) ?? configRoot;
}

function nearestNestedProjectRoot(startPath, configRoot) {
  let current = path.resolve(startPath);
  const info = safeStat(current);
  if (info && !info.isDirectory()) current = path.dirname(current);
  const stop = path.resolve(configRoot);
  for (;;) {
    if (current !== stop && hasProjectMarker(current)) return current;
    if (current === stop) return undefined;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function hasProjectMarker(dir) {
  return [".git", ".pi-navigation.json", "package.json", "Cargo.toml", "pyproject.toml", "go.mod", "Gemfile", "pom.xml", "build.gradle", "flake.nix"].some(marker => existsSync(path.join(dir, marker)));
}

function lifecycleFreshenEnv(env = process.env) {
  const loaded = loadNavigationAutomationConfig({ env, home: env.HOME });
  return loaded.exists ? envWithNavigationProviders(loaded, env, env.HOME) : env;
}

function relativeDisplay(root, target) {
  const rel = path.relative(root, target).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : target;
}

function errorReport(report) { return { status: "error", ...report }; }
function readJson(file) { if (!existsSync(file)) return undefined; try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } }
// F5: atomic JSON write (temp + rename). A crash never leaves .pi-navigation.json
// or state.json half-written/poisoned; the target is either the prior content or
// the complete new content. renameSync is atomic on POSIX when src/dst share a FS.
function writeJson(file, value) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}
function findCommand(command, env = process.env) {
  const pathEnv = env.PATH || "";
  const exts = process.platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}
function firstString(...values) {
  for (const value of values) if (typeof value === "string" && value.trim()) return value.trim();
  return undefined;
}
function trim(value, max = 4000) { const text = String(value ?? "").trim(); return text.length <= max ? text : `${text.slice(0, max)}…`; }
function escapeForAction(value) { return String(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\""); }


function render(report) {
  const lines = [];
  lines.push(`${report.status.toUpperCase()}: ${report.summary}`);
  lines.push(`Root: ${report.root}`);
  if (report.repo) lines.push(`Repo: ${report.repo}`);
  if (report.indexPath) lines.push(`Index: ${report.indexPath}`);
  if (report.configPath) lines.push(`Config: ${report.configPath}`);
  if (report.statePath) lines.push(`State: ${report.statePath}`);
  if (report.stdout) lines.push(`stdout: ${report.stdout}`);
  if (report.stderr) lines.push(`stderr: ${report.stderr}`);
  if (report.root_cause) lines.push(`Root cause: ${report.root_cause}`);
  if (report.safe_retry) lines.push(`Safe retry: ${report.safe_retry}`);
  if (report.stop_condition) lines.push(`Stop condition: ${report.stop_condition}`);
  if (report.next_actions?.length) {
    lines.push("Next actions:");
    for (const action of report.next_actions) lines.push(`- ${action}`);
  }
  return lines.join("\n");
}

function mergeReports(reports) {
  const failed = reports.find(report => report.status !== "success");
  return {
    status: failed ? "error" : "success",
    summary: reports.map(report => `${report.summary} [${report.status}]`).join("; "),
    root: reports[0]?.root,
    reports,
    next_actions: reports.flatMap(report => report.next_actions ?? []),
    diagnostics: reports.flatMap(report => report.diagnostics ?? []),
    root_cause: failed?.root_cause,
    safe_retry: failed?.safe_retry,
    stop_condition: failed?.stop_condition,
  };
}

export async function main(argv = process.argv.slice(2), signal) {
  const args = { ...parseArgs(argv), signal };
  if (args.help) {
    console.log("Usage: navigation-freshen.mjs docs|code --path <repo> [--json]. Docs accepts QMD-specific options; code is a one-shot admitted Core refresh. Graphify is retired.");
    return 0;
  }
  if (args.lane !== "docs" && args.lane !== "code") throw new Error(`unsupported lane ${args.lane ?? "(none)"}; Graphify graph/all is retired and existing stores were not touched. Use docs for QMD or code for Core.`);
  const report = args.lane === "code" ? await freshenCode(args.path, args) : await freshenDocs(args.path, { ...args, query: args.query ?? "docs" });
  console.log(args.json ? JSON.stringify(report, null, 2) : render(report));
  return report.status === "success" ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  main(process.argv.slice(2), abort.signal).then(code => process.exitCode = code).catch(error => {
    console.error(String(error?.message ?? error));
    process.exitCode = 1;
  }).finally(() => {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  });
}
