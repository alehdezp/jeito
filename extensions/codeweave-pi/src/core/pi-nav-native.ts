import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectProjectRoot, isUnsafePreparationRoot } from "./project-root.ts";
import { isDangerousScanRoot, projectNavigationGraphDbPath } from "./navigation-config.ts";
const MAINTENANCE_REVISION = "codeweave-pi.maintenance.1";
const SEMANTIC_MODEL_DIRECTORY = "semantic-model";

export const PI_NAV_BASE_CAPABILITIES = [
  "pi_nav_search",
  "pi_nav_files",
  "pi_nav_ls",
  "pi_nav_read",
  "pi_nav_diff",
  "pi_nav_deps",
  "pi_nav_grok",
  "pi_nav_map",
  "pi_nav_overview",
  "pi_nav_savings",
  "pi_nav_session",
  "pi_nav_symbol_range",
  "pi_nav_outline",
  "source_proof_v1",
] as const;

// Startup and package verification share the supported Grep contract. Keep it
// separate from base reads so a partial upgrade does not disable read or ls.
export const PI_NAV_GREP_CAPABILITIES = [
  "grep_cursor_owner_v1", "matches_corpus_v1", "matches_render_v1",
  "ranked_corpus_v1", "ranked_focus_v1", "ranked_file_v1", "ranked_cursor_v1", "ranked_render_v1",
] as const;
const PI_NAV_UPDATE_GUIDANCE = "Stage a complete verified package; with deployment approval, switch the single effective owner "
  + "and fully restart adopting Pi processes. See docs/setup.md#stage-verify-and-adopt-a-prepared-version. ";
export const PI_NAV_ADDON_API_VERSION = 2;
const RESULT_SCHEMA_VERSION = 1;
const MAX_NATIVE_TEXT_BYTES = 128 * 1024;
const MAX_NATIVE_STRUCTURED_BYTES = 256 * 1024;
const MAX_CENSUS_STRUCTURED_BYTES = 8 * 1024 * 1024;
const NATIVE_CONCURRENCY_LIMIT = 2;
export const MAX_SOURCE_PROOF_FILES = 32;
export const MAX_SOURCE_PROOF_FILE_BYTES = 8 * 1024 * 1024;
export const LARGE_UNINDEXED_LIVE_AST_FILES = 800;
export const UNINDEXED_LIVE_AST_BUDGET_MS = 4_000;
// Private semantic inputs may carry source text; this does not raise model-facing guards.
const MAX_SEMANTIC_PROJECTION_BYTES = 2 * 1024 * 1024;
const EXTENSION_ROOT = realpathSync.native(path.resolve(fileURLToPath(new URL("../..", import.meta.url))));
const STATE_SYMBOL = Symbol.for(`jeito-codeweave-pi.pi-nav-native.v1:${EXTENSION_ROOT}`);

type PiNavTarget = {
  platform: string;
  arch: string;
  releaseKey: "darwin-arm64" | "darwin-x64" | "linux-arm64" | "linux-x64";
  rustTarget:
    | "aarch64-apple-darwin"
    | "x86_64-apple-darwin"
    | "aarch64-unknown-linux-gnu"
    | "x86_64-unknown-linux-gnu";
};

type ArtifactPaths = {
  addon: string;
  cli: string;
};

type BuildInfo = {
  packageVersion: string;
  addonApiVersion: number;
  resultSchemaVersion: number;
  target: string;
  capabilities: string[];
  semanticRecipe?: string;
  semanticDimensions?: number;
  semanticOwnerKinds?: string[];
};

export type NativeStructured = {
  schemaVersion: number;
  operation: string;
  data: Record<string, unknown>;
  completeness: Record<string, unknown>;
  diagnostics: string[];
  [key: string]: unknown;
};
export type NativeSourceSnapshot = {
  canonicalPath: string;
  text: string;
  rawDigest: string;
  lineEnding: "lf" | "crlf";
  bom: boolean;
};


export type RankedCorpusAdmission = { root: string; files: string[]; policyDigest: string; policyFiles: { path: string; digest: string | null }[] };

type MatchesAdmission = {
  owners: { root: string; policy: Record<string, unknown>; policyDigest: string; policyFiles: { path: string; digest: string | null }[] }[];
  directories: Record<string, number>;
  explicitFiles: string[];
  allVisibility?: boolean;
};

export type NativeOutput = {
  text: string;
  structured: NativeStructured;
  sourceSnapshots?: NativeSourceSnapshot[];
  /** Single-use native collection handoff; stripped before returning an answer. */
  searchCapture?: string;
  searchCaptureUnavailable?: string;
  /** Private immutable original-progress handle for final reply fitting; never model metadata. */
  rankedRenderCursor?: string;
  rankedRenderUnavailable?: string;
  /** Private immutable Matches page origin; byte fitting never advances this handle. */
  matchesRenderCursor?: string;
  /** Bridge-owned operation root, including a cursor's original session. Not persisted metadata. */
  sourceRoot?: string;
  /** Private, non-enumerable handoff for final result refusal. Never model/persisted details. */
  readonly liveFallback?: NativeOutput;
  /** Private query admission; never serialize it into model-facing details. */
  readonly corpusAdmission?: RankedCorpusAdmission;
  readonly corpusOptions?: { metadataOnly: boolean; visibility: "project" | "all"; corpusScopes?: string[] };
  readonly matchesAdmission?: MatchesAdmission;
};

export type PiNavCaller = (input: {
  root: string;
  operation: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
  precomputedAdmission?: RankedCorpusAdmission;
  liveOnly?: boolean;
  liveAstFileLimit?: number;
  liveAstTimeoutMs?: number;
}) => Promise<NativeOutput>;
/** Private context, derived from the owning root and machine storage; never query activation.
 * Explicit G1 contexts remain available for retained development candidates. */
export type AnalysisProject = { root: string; directory: string; modelDirectory?: string; kind?: "indexed" };

type RankedCursorDescriptor = {
  query: string; scope: string; visibility: "project" | "all";
  focus?: { target?: string | null; evidence?: string | string[] };
  corpusRoot?: string;
  analysis?: { generation: number; captureDigest: string; interpretationRevision: string; policyDigest?: string }
    | { indexedRunId: string; interpretationRevision: typeof MAINTENANCE_REVISION; policyDigest: string; corpusDigest: string };
};

/** Private retained-state metadata is an admission input, never a freshness claim. */
export function rankedCursorDescriptor(output: NativeOutput): RankedCursorDescriptor | undefined {
  const value = output.structured.data.rankedCursor;
  if (value === undefined || value === null) return undefined;
  const object = value as RankedCursorDescriptor;
  const record = (item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item);
  const digest = (item: unknown) => typeof item === "string" && /^[0-9a-f]{64}$/i.test(item);
  const evidenceCategory = (item: unknown) => typeof item === "string" && ["callers", "callees", "uses", "implementations", "documentation"].includes(item);
  if (!record(value) || Buffer.byteLength(JSON.stringify(value), "utf8") > 64 * 1024
    || typeof object.query !== "string" || !object.query
    || typeof object.scope !== "string" || !path.isAbsolute(object.scope) || object.scope.includes("\0")
    || !["project", "all"].includes(object.visibility)
    || object.corpusRoot != null && (typeof object.corpusRoot !== "string" || !path.isAbsolute(object.corpusRoot) || object.corpusRoot.includes("\0"))
    || object.focus != null && (!record(object.focus)
      || object.focus.target != null && (typeof object.focus.target !== "string" || !object.focus.target || object.focus.target.includes("\0") || object.focus.target.length > 16_384)
      || object.focus.evidence !== undefined && !(Array.isArray(object.focus.evidence)
        ? object.focus.evidence.length <= 32 && object.focus.evidence.every(evidenceCategory)
        : evidenceCategory(object.focus.evidence)))
    || object.analysis != null && (!record(object.analysis)
      || typeof object.analysis.interpretationRevision !== "string" || !object.analysis.interpretationRevision
      || ("indexedRunId" in object.analysis
        ? typeof object.analysis.indexedRunId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(object.analysis.indexedRunId)
          || object.analysis.interpretationRevision !== MAINTENANCE_REVISION
          || typeof object.analysis.policyDigest !== "string" || typeof object.analysis.corpusDigest !== "string"
          || !/^[a-f0-9]{64}$/.test(object.analysis.policyDigest) || !/^[a-f0-9]{64}$/.test(object.analysis.corpusDigest)
          || "generation" in object.analysis || "captureDigest" in object.analysis
        : !Number.isSafeInteger(object.analysis.generation) || object.analysis.generation < 1
          || !digest(object.analysis.captureDigest) || object.analysis.interpretationRevision === MAINTENANCE_REVISION
          || object.analysis.policyDigest != null && !digest(object.analysis.policyDigest)))) {
    throw new Error("[pi-nav:malformed_output] ranked cursor descriptor is invalid or oversized");
  }
  return object;
}

export type IndexedGraphProjection = { nodeKinds?: string[] } & (
  | { operation: "search"; testOnly?: boolean }
  | { operation: "traverse"; depth?: number }
  | { operation: "callers"; depth?: number }
  | { operation: "callees" }
  | { operation: "impact"; files: string[]; depth?: number }
);

/** Read an existing indexed graph for retained consumers. Missing preparation
 * is not permission to create it. Retired stores and bindings are not adopted.
 * Numbered slicing stays with pagePreparedEvidence, not this reader. */
export async function callIndexedGraphNavigation(
  _request: { root: string; query: string; projection: IndexedGraphProjection; signal?: AbortSignal; timeoutMs?: number; runId?: string },
  _callNative: PiNavCaller = callPiNav,
): Promise<NativeOutput | undefined> {
  // Legacy native/analysis indexed store retired in Wave 2; pi-nav graph.sqlite owns code graph queries.
  return undefined;
}

/** Project directory Matches needs policy, not preparation's sampled file eligibility. */
async function callAdmittedMatches(request: Parameters<PiNavCaller>[0], callNative: PiNavCaller): Promise<NativeOutput> {
  const deadline = performance.now() + (request.timeoutMs ?? 25_000);
  const remaining = () => { request.signal?.throwIfAborted(); const left = Math.floor(deadline - performance.now());
    if (left <= 0) throw new Error("[pi-nav:deadline] Matches admission deadline exceeded"); return left; };
  const cursor = request.args.renderMatches ?? request.args.cursor;
  let admission: MatchesAdmission | undefined;
  let root = request.root;
  if (typeof cursor === "string") {
    const owner = await callNative({ ...request, operation: "pi_nav_grep_cursor_owner", args: { cursor }, timeoutMs: remaining() });
    if (owner.structured.data.ownsCursor !== true) throw new Error("[pi-nav:domain] Matches cursor is unavailable; restart the audit");
    admission = owner.structured.data.matchesAdmission as MatchesAdmission | undefined;
    if (!admission) throw new Error("[pi-nav:domain] Matches cursor lacks ownership admission; restart the audit");
    root = owner.sourceRoot ?? root;
  } else {
    const selectors = request.args.paths;
    const paths = Array.isArray(selectors) ? selectors : [selectors ?? request.args.scope ?? "."];
    admission = { owners: [], directories: {}, explicitFiles: [], ...(request.args.visibility === "all" ? { allVisibility: true } : {}) };
    const { compileLaneCorpusPolicy } = await import("./navigation-corpus-policy.ts");
    const ensureOwner = (ownerRoot: string): { index: number; excludedPrefixes: string[] } => {
      let index = admission!.owners.findIndex(owner => owner.root === ownerRoot);
      if (index < 0) {
        const snapshot = compileLaneCorpusPolicy(ownerRoot, undefined, "code", { allowDisabledCode: true });
        index = admission!.owners.length;
        admission!.owners.push({ root: snapshot.root, policy: snapshot.policy as unknown as Record<string, unknown>,
          policyDigest: snapshot.digest, policyFiles: snapshot.policyFiles });
      }
      const rawExcluded = (admission!.owners[index].policy as { excludedPrefixes?: unknown } | undefined)?.excludedPrefixes;
      const excludedPrefixes = Array.isArray(rawExcluded) ? rawExcluded.filter((v): v is string => typeof v === "string") : [];
      return { index, excludedPrefixes };
    };
    for (const selector of paths) {
      remaining();
      if (typeof selector !== "string") throw new Error("[pi-nav:invalid_argument] invalid Matches selector");
      let canonical: string;
      try { canonical = realpathSync(path.resolve(root, selector)); }
      catch (error: any) { if (["ENOENT", "ENOTDIR"].includes(error?.code)) continue; throw error; }
      const kind = statSync(canonical);
      if (kind.isFile()) {
        const ownerRoot = realpathSync(detectProjectRoot(canonical).root);
        const { excludedPrefixes } = ensureOwner(ownerRoot);
        const relPosix = path.relative(ownerRoot, canonical).split(path.sep).join("/");
        const isExcluded = Boolean(
          relPosix && !relPosix.startsWith("..") && !path.isAbsolute(relPosix)
          && excludedPrefixes.some(prefix => relPosix === prefix || relPosix.startsWith(`${prefix}/`)),
        );
        if (!isExcluded) admission.explicitFiles.push(canonical);
        continue;
      }
      if (!kind.isDirectory()) continue;
      const ownerRoot = realpathSync(detectProjectRoot(canonical).root);
      const { index } = ensureOwner(ownerRoot);
      admission.directories[canonical] = index;
    }
    admission.explicitFiles = [...new Set(admission.explicitFiles)];
    if (Buffer.byteLength(JSON.stringify(admission)) > 128 * 1024) throw new Error("[pi-nav:domain] Matches policy metadata exceeds the private bound");
  }
  if (admission && typeof cursor === "string") await validateMatchesCorpus({ matchesAdmission: admission }, callNative,
    { signal: request.signal, timeoutMs: remaining() });
  const output = await callNative({ ...request, root, timeoutMs: remaining(),
    args: { ...request.args, ...(admission && typeof cursor !== "string" ? { matchesAdmission: admission } : {}) } });
  if (!admission) return output;
  const sealed = Object.defineProperties({ ...output }, {
    matchesAdmission: { value: admission },
    ...(typeof cursor !== "string" ? { matchesNonCursor: { value: true } } : {}),
  });
  await validateRankedCorpus(sealed, callNative, { signal: request.signal, timeoutMs: remaining() });
  return sealed;
}

async function validateMatchedSnapshotsDirect(
  admission: MatchesAdmission,
  sourceSnapshots: NativeOutput["sourceSnapshots"],
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  const { compileLaneCorpusPolicy } = await import("./navigation-corpus-policy.ts");
  const allowed = new Set(admission.explicitFiles);
  const ownerDirs: Array<{ owner: MatchesAdmission["owners"][number]; directories: string[]; excludedPrefixes: string[] }> = [];
  for (let index = 0; index < admission.owners.length; index++) {
    signal?.throwIfAborted();
    const owner = admission.owners[index];
    const current = compileLaneCorpusPolicy(owner.root, undefined, "code", { allowDisabledCode: true });
    if (current.root !== owner.root || current.digest !== owner.policyDigest) {
      throw new Error("[pi-nav:domain] Matches policy changed; restart the audit");
    }
    if (Math.floor(deadline - performance.now()) <= 0) {
      throw new Error("[pi-nav:deadline] Matches readmission deadline exceeded");
    }
    const directories = Object.entries(admission.directories).filter(([, ownerIndex]) => ownerIndex === index).map(([directory]) => directory);
    for (const directory of directories) {
      if (realpathSync(directory) !== directory || realpathSync(detectProjectRoot(directory).root) !== owner.root) {
        throw new Error("[pi-nav:domain] Matches directory owner changed; restart the audit");
      }
    }
    const rawExcluded = (owner.policy as { excludedPrefixes?: unknown } | undefined)?.excludedPrefixes;
    const excludedPrefixes = Array.isArray(rawExcluded) ? rawExcluded.filter((v): v is string => typeof v === "string") : [];
    ownerDirs.push({ owner, directories, excludedPrefixes });
  }
  for (const source of sourceSnapshots ?? []) {
    signal?.throwIfAborted();
    const canonical = source.canonicalPath;
    let statOk = false;
    try {
      const lst = lstatSync(canonical);
      statOk = !lst.isSymbolicLink() && lst.isFile() && realpathSync(canonical) === canonical;
    } catch { statOk = false; }
    if (!statOk) throw new Error("[pi-nav:domain] Matches source admission was revoked; restart the audit");
    if (allowed.has(canonical)) continue;
    let admittedByDir = false;
    for (const entry of ownerDirs) {
      if (!entry.directories.some(directory => canonical.startsWith(`${directory}${path.sep}`))) continue;
      const relPosix = path.relative(entry.owner.root, canonical).split(path.sep).join("/");
      if (!relPosix || relPosix.startsWith("..") || path.isAbsolute(relPosix)) continue;
      if (entry.excludedPrefixes.some(prefix => relPosix === prefix || relPosix.startsWith(`${prefix}/`))) continue;
      let cur = path.dirname(canonical);
      let safe = true;
      while (cur !== entry.owner.root && cur.startsWith(`${entry.owner.root}${path.sep}`)) {
        try {
          if (lstatSync(cur).isSymbolicLink() || existsSync(path.join(cur, ".git")) || existsSync(path.join(cur, ".pi-navigation.json"))) {
            safe = false;
            break;
          }
        } catch { safe = false; break; }
        const parent = path.dirname(cur);
        if (parent === cur) { safe = false; break; }
        cur = parent;
      }
      if (safe) { admittedByDir = true; break; }
    }
    if (!admittedByDir) throw new Error("[pi-nav:domain] Matches source admission was revoked; restart the audit");
  }
  for (const { owner } of ownerDirs) {
    if (compileLaneCorpusPolicy(owner.root, undefined, "code", { allowDisabledCode: true }).digest !== owner.policyDigest) {
      throw new Error("[pi-nav:domain] Matches policy changed during readmission");
    }
  }
}

async function validateMatchesCorpus(output: Pick<NativeOutput, "matchesAdmission" | "sourceSnapshots"> & { matchesNonCursor?: boolean }, callNative: PiNavCaller,
  options: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
  const admission = output.matchesAdmission;
  if (!admission) return;
  const deadline = performance.now() + (options.timeoutMs ?? 25_000);
  if (output.matchesNonCursor === true || Array.isArray(output.sourceSnapshots)) {
    await validateMatchedSnapshotsDirect(admission, output.sourceSnapshots, deadline, options.signal);
    return;
  }
  const { compileLaneCorpusPolicy, enumerateNavigationCorpus } = await import("./navigation-corpus-policy.ts");
  for (let index = 0; index < admission.owners.length; index++) {
    options.signal?.throwIfAborted();
    const owner = admission.owners[index];
    const current = compileLaneCorpusPolicy(owner.root, undefined, "code", { allowDisabledCode: true });
    if (current.root !== owner.root || current.digest !== owner.policyDigest) throw new Error("[pi-nav:domain] Matches policy changed; restart the audit");
    const timeoutMs = Math.floor(deadline - performance.now());
    if (timeoutMs <= 0) throw new Error("[pi-nav:deadline] Matches readmission deadline exceeded");
    const directories = Object.entries(admission.directories).filter(([, ownerIndex]) => ownerIndex === index).map(([directory]) => directory);
    for (const directory of directories) if (realpathSync(directory) !== directory || realpathSync(detectProjectRoot(directory).root) !== owner.root) {
      throw new Error("[pi-nav:domain] Matches directory owner changed; restart the audit");
    }
    // Collapse overlaps before the single owner-root walk. A selected owner root
    // still uses the original whole-root census; empty owners need no walk.
    const relative = directories.map(directory => path.relative(owner.root, directory).split(path.sep).join("/"));
    const corpusScopes = relative.includes("") ? undefined : relative.sort().filter((scope, position, sorted) =>
      !sorted.slice(0, position).some(parent => scope === parent || scope.startsWith(`${parent}/`)));
    if (directories.length) {
      const census = await enumerateNavigationCorpus(owner.root, "code", callNative,
        { ...options, timeoutMs, allowDisabledCode: true, metadataOnly: true,
          visibility: admission.allVisibility ? "all" : "project", corpusScopes });
      if (census.digest !== owner.policyDigest) throw new Error("[pi-nav:domain] Matches policy changed during readmission");
    }
    if (compileLaneCorpusPolicy(owner.root, undefined, "code", { allowDisabledCode: true }).digest !== owner.policyDigest) {
      throw new Error("[pi-nav:domain] Matches policy changed during readmission");
    }
  }
}

/** Live navigation is independent; selected prepared evidence may enrich it, never gate it. */
export async function callAnalysisNavigation(
  request: Parameters<PiNavCaller>[0],
  project: AnalysisProject | undefined = undefined,
  callNative: PiNavCaller = callPiNav,
): Promise<NativeOutput> {
  if (request.operation === "pi_nav_search" && (request.args.output === "matches" || typeof request.args.renderMatches === "string"
    || typeof request.args.cursor === "string" && request.args.cursor.startsWith("grep-") && !request.args.cursor.startsWith("grep-ranked-"))) return callAdmittedMatches(request, callNative);
  if (request.operation === "pi_nav_deps") {
    if (Object.hasOwn(request.args, "corpusAdmission")) return callNative(request);
    const started = performance.now();
    const remaining = () => {
      request.signal?.throwIfAborted();
      const timeout = Math.floor((request.timeoutMs ?? 25_000) - (performance.now() - started));
      if (timeout <= 0) throw new Error("[pi-nav:deadline] navigation query deadline exceeded");
      return timeout;
    };
    const targetPath = typeof request.args.path === "string"
      ? realpathSync(path.resolve(request.root, request.args.path))
      : realpathSync(path.resolve(request.root, "."));
    const owner = detectProjectRoot(targetPath);
    const selectedRoot = project ? realpathSync(project.root) : undefined;
    const withinSelected = selectedRoot !== undefined && (targetPath === selectedRoot || targetPath.startsWith(`${selectedRoot}${path.sep}`));
    const admittedRoot = owner.confidence === "low" && withinSelected ? selectedRoot! : realpathSync(owner.root);
    const { compileLaneCorpusPolicy, enumerateNavigationCorpus } = await import("./navigation-corpus-policy.ts");
    let admission: RankedCorpusAdmission;
    if (
      request.precomputedAdmission
      && request.precomputedAdmission.root === admittedRoot
      && request.args.visibility !== "all"
      && compileLaneCorpusPolicy(admittedRoot, undefined, "code", { allowDisabledCode: true }).digest === request.precomputedAdmission.policyDigest
    ) {
      admission = request.precomputedAdmission;
    } else {
      const census = await enumerateNavigationCorpus(admittedRoot, "code", callNative,
        { metadataOnly: true, visibility: request.args.visibility === "all" ? "all" : "project", allowDisabledCode: true, signal: request.signal, timeoutMs: remaining() });
      admission = { root: admittedRoot, files: census.files, policyDigest: census.digest, policyFiles: census.policyFiles };
    }
    return callNative({ ...request, root: admittedRoot, args: { ...request.args, path: targetPath, corpusAdmission: admission }, timeoutMs: remaining() });
  }
  if (request.operation !== "pi_nav_search") return callNative(request);
  const automatic = project === undefined;
  const renderOnly = typeof request.args.renderRanked === "string";
  const cursorId = renderOnly ? request.args.renderRanked : request.args.cursor;
  const continuation = typeof cursorId === "string";
  const started = performance.now();
  const remaining = () => {
    request.signal?.throwIfAborted();
    const timeout = Math.floor((request.timeoutMs ?? 25_000) - (performance.now() - started));
    if (timeout <= 0) throw new Error("[pi-nav:deadline] navigation query deadline exceeded");
    return timeout;
  };
  const { analysisRelation: relation, ...liveArgs } = request.args;
  for (const key of Object.keys(liveArgs)) {
    if (key.startsWith("analysis") || ["captureRanked", "resumeRanked", "corpusAdmission"].includes(key)) delete liveArgs[key];
  }
  if (relation && typeof liveArgs.query === "string" && liveArgs.query.includes("::")) {
    const separator = liveArgs.query.indexOf("::");
    const head = liveArgs.query.slice(0, separator);
    const symbol = liveArgs.query.slice(separator + 2);
    if (!symbol.trim()) throw new Error("[pi-nav:invalid_argument] qualified relation target requires a nonempty symbol");
    const namedPath = path.resolve(request.root, head);
    const fileExists = existsSync(namedPath) && statSync(namedPath).isFile();
    // Namespace qualification is identity, not permission to search its last token.
    const fileLike = fileExists || /[\\/]/.test(head);
    if (fileLike) {
      if (!fileExists) throw new Error("[pi-nav:domain] qualified relation target file is unavailable; no live identity was approximated");
      liveArgs.query = symbol;
      liveArgs.scope = namedPath;
    }
  }
  const description = continuation ? await callNative({ ...request, operation: "pi_nav_grep_cursor_owner",
    args: { cursor: cursorId }, timeoutMs: remaining() }) : undefined;
  if (description && description.structured.data.ownsCursor !== true) throw new Error("[pi-nav:domain] cursor is unknown, expired, or evicted; restart the search");
  const cursor = description ? rankedCursorDescriptor(description) : undefined;
  if (cursor && request.args.contextLines !== undefined) throw new Error("[pi-nav:invalid_argument] contextLines is valid only for Matches continuation");
  // All visibility relaxes ignores, never project ownership. It has no prepared
  // enrichment, but retained captures still require the original admission.
  if (cursor?.visibility === "all" && cursor.analysis) throw new Error("[pi-nav:malformed_output] all-visibility cursor has conflicting prepared evidence");
  if (description && !cursor?.corpusRoot) throw new Error("[pi-nav:domain] ranked cursor lacks corpus admission; restart the query");
  const allVisibility = (cursor?.visibility ?? liveArgs.visibility) === "all";
  const textSearch = ["content", "regex"].includes(String(liveArgs.kind));

  // Privacy admission precedes all live source collection. Prepared readiness
  // is a separate, optional decision and cannot authorize a wider baseline.
  const requestedPath = realpathSync(path.resolve(request.root, String(cursor?.scope ?? liveArgs.scope ?? ".")));
  // An exact text-file selector is deliberate, not a directory-policy bypass.
  // Keep its existing exemption while directory scans remain admitted below.
  if (textSearch && statSync(requestedPath).isFile()) {
    return callNative({ ...request, args: { ...liveArgs, scope: requestedPath }, timeoutMs: remaining() });
  }
  const owner = detectProjectRoot(requestedPath);
  let selectedRoot = project ? realpathSync(project.root) : undefined;
  const withinSelected = selectedRoot !== undefined && (requestedPath === selectedRoot || requestedPath.startsWith(`${selectedRoot}${path.sep}`));
  // A query may inspect an explicitly selected unconfigured folder; admitting
  // that fallback root does not activate it or authorize background preparation.
  const admittedRoot = owner.confidence === "low" && withinSelected ? selectedRoot! : realpathSync(owner.root);
  if (cursor?.corpusRoot && cursor.corpusRoot !== admittedRoot) throw new Error("[pi-nav:domain] owning project changed; restart within the intended project");
  const local = path.relative(admittedRoot, requestedPath).split(path.sep).join("/");
  const scopedSubdir = textSearch && local !== "" && statSync(requestedPath).isDirectory() ? [local] : undefined;
  const corpusOptions = {
    metadataOnly: textSearch || allVisibility,
    visibility: allVisibility ? "all" as const : "project" as const,
    ...(scopedSubdir ? { corpusScopes: scopedSubdir } : {}),
  };
  const { compileLaneCorpusPolicy, enumerateNavigationCorpus } = await import("./navigation-corpus-policy.ts");
  const precomputed = request.precomputedAdmission;
  const singleFileFastAdmission = Boolean(
    request.liveOnly
    && !continuation
    && local
    && !local.startsWith("..")
    && !path.isAbsolute(local)
    && statSync(requestedPath).isFile(),
  );
  let census: { files: string[]; digest: string; policyFiles: { path: string; digest: string | null }[] };
  if (singleFileFastAdmission) {
    const snap = compileLaneCorpusPolicy(admittedRoot, undefined, "code", { allowDisabledCode: true });
    census = { files: [local], digest: snap.digest, policyFiles: snap.policyFiles };
  } else if (
    precomputed
    && precomputed.root === admittedRoot
    && !scopedSubdir
    && !allVisibility
    && compileLaneCorpusPolicy(admittedRoot, undefined, "code", { allowDisabledCode: true }).digest === precomputed.policyDigest
  ) {
    census = { files: precomputed.files, digest: precomputed.policyDigest, policyFiles: precomputed.policyFiles };
  } else {
    census = await enumerateNavigationCorpus(admittedRoot, "code", callNative,
      { ...corpusOptions, allowDisabledCode: true, signal: request.signal, timeoutMs: remaining() });
  }
  if (local && !census.files.some(file => file === local || file.startsWith(`${local}/`))) throw new Error("[pi-nav:domain] requested path is outside the admitted text corpus");
  const admission: RankedCorpusAdmission = { root: admittedRoot, files: census.files, policyDigest: census.digest, policyFiles: census.policyFiles };
  const seal = (output: NativeOutput): NativeOutput => Object.defineProperties({ ...output }, {
    corpusAdmission: { value: admission }, corpusOptions: { value: corpusOptions },
  });
  const assertCurrent = () => singleFileFastAdmission
    ? Promise.resolve().then(() => {
      if (compileLaneCorpusPolicy(admittedRoot, undefined, "code", { allowDisabledCode: true }).digest !== admission.policyDigest || !existsSync(requestedPath)) {
        throw new Error("[pi-nav:domain] ranked corpus changed; restart the query without reusing the old baseline");
      }
    })
    : validateRankedCorpus({ corpusAdmission: admission, corpusOptions }, callNative, { signal: request.signal, timeoutMs: remaining() });
  const transport = { ...request, root: admittedRoot };
  if (!continuation) {
    liveArgs.scope = requestedPath;
    // Admission and focus must use the same path namespace (e.g. /var aliases
    // /private/var on macOS). Native still enforces scope and corpus membership.
    const fileSubject = liveArgs.fileSubject;
    if (liveArgs.kind === "file" && fileSubject && typeof fileSubject === "object"
      && !Array.isArray(fileSubject) && typeof (fileSubject as Record<string, unknown>).path === "string") {
      liveArgs.fileSubject = { ...fileSubject,
        path: realpathSync(path.resolve(request.root, (fileSubject as { path: string }).path)) };
    }
    const focus = liveArgs.focus;
    if (focus && typeof focus === "object" && !Array.isArray(focus)) {
      const target = (focus as Record<string, unknown>).target;
      if (typeof target === "string") {
        const separator = target.indexOf("::");
        const file = target.slice(0, separator);
        if (separator > 0 && path.isAbsolute(file) && !file.split(/[\\/]/).includes("..")) {
          try { liveArgs.focus = { ...focus, target: `${realpathSync(file)}${target.slice(separator)}` }; }
          catch (error: any) { if (!["ENOENT", "ENOTDIR"].includes(error?.code)) throw error; }
        }
      }
    }
  }
  liveArgs.corpusAdmission = admission;
  const focusTarget = liveArgs.focus && typeof liveArgs.focus === "object" && !Array.isArray(liveArgs.focus)
    ? (liveArgs.focus as Record<string, unknown>).target
    : undefined;
  const hasNamedSymbolFocus = typeof focusTarget === "string" && focusTarget.includes("::");
  const isRankedAutoWalk = !continuation && !textSearch && (liveArgs.kind === "auto" || liveArgs.kind === undefined);
  const isLiveAstWalk = !continuation && !textSearch && (liveArgs.kind === "symbol" || isRankedAutoWalk || hasNamedSymbolFocus || request.liveOnly === true);
  const runUnindexedLiveSearch = async (): Promise<NativeOutput> => {
    if (isLiveAstWalk) {
      const envLimit = Number(process.env.PI_NAV_LIVE_AST_FILE_LIMIT);
      const fileLimit = request.liveAstFileLimit ?? (Number.isInteger(envLimit) && envLimit > 0 ? envLimit : LARGE_UNINDEXED_LIVE_AST_FILES);
      if (census.files.length > fileLimit) {
        throw new Error(`[pi-nav:live_ast_too_large] unindexed corpus has ${census.files.length} files (limit ${fileLimit}); live AST walk skipped`);
      }
      const envBudget = Number(process.env.PI_NAV_LIVE_AST_BUDGET_MS);
      const defaultCap = isRankedAutoWalk ? Math.min(UNINDEXED_LIVE_AST_BUDGET_MS, 2_500) : UNINDEXED_LIVE_AST_BUDGET_MS;
      const budgetCap = request.liveAstTimeoutMs ?? (Number.isInteger(envBudget) && envBudget > 0 ? envBudget : defaultCap);
      const liveBudget = Math.min(remaining(), isRankedAutoWalk ? Math.min(budgetCap, 2_500) : budgetCap);
      try {
        const output = await callNative({ ...transport, args: liveArgs, timeoutMs: liveBudget });
        const sealed = seal(output);
        await validateRankedCorpus(sealed, callNative, { signal: request.signal, timeoutMs: remaining() });
        return sealed;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/\[pi-nav:deadline\]/i.test(message) && remaining() > 200) {
          throw new Error(`[pi-nav:live_ast_budget] live AST walk exceeded ${liveBudget}ms budget: ${message}`);
        }
        throw error;
      }
    }
    const output = await callNative({ ...transport, args: liveArgs, timeoutMs: remaining() });
    const sealed = seal(output);
    await validateRankedCorpus(sealed, callNative, { signal: request.signal, timeoutMs: remaining() });
    return sealed;
  };
  if (textSearch || allVisibility || request.liveOnly) {
    return runUnindexedLiveSearch();
  }
  if (continuation && !cursor?.analysis) {
    const output = await callNative({ ...transport, args: liveArgs, timeoutMs: remaining() });
    const sealed = seal(output);
    await validateRankedCorpus(sealed, callNative, { signal: request.signal, timeoutMs: remaining() });
    const diagnostic = "Prepared connections unavailable in this retained live capture; no new search or enrichment was run.";
    return seal({ ...output, text: `${output.text}\n${diagnostic}`,
      structured: { ...output.structured, diagnostics: [...output.structured.diagnostics, diagnostic] } });
  }
  return runUnindexedLiveSearch();
}

/** Re-admit before certification/fallback; this never opens a graph or prepares data. */
export async function validateRankedCorpus(output: Pick<NativeOutput, "corpusAdmission" | "corpusOptions" | "matchesAdmission" | "sourceSnapshots">, callNative: PiNavCaller, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
  await validateMatchesCorpus(output, callNative, options);
  const admission = output.corpusAdmission;
  if (!admission) return;
  if (realpathSync(admission.root) !== admission.root) throw new Error("[pi-nav:domain] ranked corpus root changed");
  const { compileLaneCorpusPolicy, enumerateNavigationCorpus } = await import("./navigation-corpus-policy.ts");
  const currentPolicy = compileLaneCorpusPolicy(admission.root, undefined, "code", { allowDisabledCode: true });
  if (currentPolicy.digest !== admission.policyDigest) {
    throw new Error("[pi-nav:domain] ranked corpus changed; restart the query without reusing the old baseline");
  }
  // Fast O(matched-files) snapshot verification when policy digest is unchanged and snapshots are present,
  // avoiding a duplicate full-repository `enumerateNavigationCorpus` walk on every ranked finish/proof step.
  if (Array.isArray(output.sourceSnapshots)) {
    const admittedSet = new Set(admission.files);
    for (const snap of output.sourceSnapshots) {
      options.signal?.throwIfAborted();
      const canonical = snap.canonicalPath;
      let statOk = false;
      try {
        const lst = lstatSync(canonical);
        statOk = !lst.isSymbolicLink() && lst.isFile() && realpathSync(canonical) === canonical;
      } catch { statOk = false; }
      if (!statOk) throw new Error("[pi-nav:domain] ranked corpus changed; restart the query without reusing the old baseline");
      const relPosix = path.relative(admission.root, canonical).split(path.sep).join("/");
      if (!relPosix || relPosix.startsWith("..") || path.isAbsolute(relPosix) || !admittedSet.has(relPosix)) {
        throw new Error("[pi-nav:domain] ranked corpus changed; restart the query without reusing the old baseline");
      }
    }
    if (compileLaneCorpusPolicy(admission.root, undefined, "code", { allowDisabledCode: true }).digest !== admission.policyDigest) {
      throw new Error("[pi-nav:domain] ranked corpus changed; restart the query without reusing the old baseline");
    }
    return;
  }
  const current = await enumerateNavigationCorpus(admission.root, "code", callNative, { ...options, ...output.corpusOptions, allowDisabledCode: true });
  if (current.digest !== admission.policyDigest || JSON.stringify(current.files) !== JSON.stringify(admission.files)) {
    throw new Error("[pi-nav:domain] ranked corpus changed; restart the query without reusing the old baseline");
  }
}

type NativeSession = {
  call(
    operation: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown>;
};

type NativeAddon = {
  getBuildInfo(): unknown;
  PiNavSession: new (root: string) => NativeSession;
};

type RootState = {
  session: NativeSession;
  tail: Promise<void>;
};

type SemaphoreWaiter = {
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};

class NativeSemaphore {
  #limit: number;
  #active = 0;
  #queue: SemaphoreWaiter[] = [];

  constructor(limit: number) {
    this.#limit = limit;
  }

  acquire(signal?: AbortSignal, deadline?: number): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError(signal.reason));
    if (deadline !== undefined && performance.now() >= deadline) {
      return Promise.reject(new Error("[pi-nav:deadline] operation deadline exceeded while queued or locating a cursor"));
    }
    if (this.#active < this.#limit) {
      this.#active += 1;
      return Promise.resolve(this.#makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const remove = () => {
        const idx = this.#queue.indexOf(waiter);
        if (idx >= 0) this.#queue.splice(idx, 1);
      };
      const onAbort = () => {
        remove();
        cleanup();
        reject(abortError(signal?.reason));
      };
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        if (timer !== undefined) clearTimeout(timer);
      };
      const waiter: SemaphoreWaiter = { resolve, reject, cleanup };
      this.#queue.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (deadline !== undefined) {
        const delay = Math.max(0, Math.ceil(deadline - performance.now()));
        timer = setTimeout(() => {
          remove();
          cleanup();
          reject(new Error("[pi-nav:deadline] operation deadline exceeded while queued or locating a cursor"));
        }, delay);
        timer.unref?.();
      }
    });
  }

  #makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#queue.shift();
      if (next) {
        next.cleanup();
        next.resolve(this.#makeRelease());
      } else {
        this.#active = Math.max(0, this.#active - 1);
      }
    };
  }
}

type GlobalState = {
  loadPromise?: Promise<{ addon: NativeAddon; target: PiNavTarget }>;
  roots: Map<string, RootState>;
  semaphore?: NativeSemaphore;
  backgroundGraphSemaphore?: NativeSemaphore;
  graphWarmupInFlight?: Map<string, Promise<void>>;
  graphWarmupAttempted?: Map<string, number>;
};
export function resolvePiNavTarget(
  platform = process.platform,
  arch = process.arch,
): PiNavTarget {
  if (platform === "darwin" && arch === "arm64") {
    return { platform, arch, releaseKey: "darwin-arm64", rustTarget: "aarch64-apple-darwin" };
  }
  if (platform === "darwin" && arch === "x64") {
    return { platform, arch, releaseKey: "darwin-x64", rustTarget: "x86_64-apple-darwin" };
  }
  if (platform === "linux" && arch === "arm64") {
    return { platform, arch, releaseKey: "linux-arm64", rustTarget: "aarch64-unknown-linux-gnu" };
  }
  if (platform === "linux" && arch === "x64") {
    return { platform, arch, releaseKey: "linux-x64", rustTarget: "x86_64-unknown-linux-gnu" };
  }
  throw new Error(`[pi-nav:unsupported_target] unsupported platform/architecture: ${platform}/${arch}`);
}

export function piNavArtifactPaths(extensionRoot: string, target: PiNavTarget): ArtifactPaths {
  return {
    addon: path.join(
      extensionRoot,
      "native",
      "pi-nav",
      "native",
      `pi_nav.${target.releaseKey}.node`,
    ),
    cli: path.join(extensionRoot, "native", "pi-nav", "bin", target.rustTarget, executableName(target)),
  };
}

const PINNED_SEMANTIC_ASSETS: ReadonlyArray<readonly [string, number]> = [
  ["config.json", 59],
  ["tokenizer.json", 1_024_340],
  ["model.safetensors", 32_490_072],
];
const HF_POTION_CODE_REPO = "models--minishlab--potion-code-16M-v2";

function hasPinnedSemanticAssets(dir: string): boolean {
  try {
    return PINNED_SEMANTIC_ASSETS.every(([name, expectedSize]) => {
      const st = statSync(path.join(dir, name));
      return st.isFile() && st.size === expectedSize;
    });
  } catch {
    return false;
  }
}

/** Resolve the local `potion-code-16M-v2` model directory with zero network calls:
 * 1. `PI_NAV_SEMANTIC_MODEL_DIR` if explicitly configured,
 * 2. package-owned `native/pi-nav/semantic-model` if present,
 * 3. local HuggingFace cache (`$HF_HOME/hub`, `$XDG_CACHE_HOME/huggingface/hub`,
 *    `~/.cache/huggingface/hub`) snapshot matching exact pinned asset sizes
 *    (full SHA-256 verification is always enforced by Rust `semantic.rs`),
 * 4. fallback to package-owned default path. */
export function analysisSemanticModelDirectory(): string {
  const explicit = process.env.PI_NAV_SEMANTIC_MODEL_DIR?.trim();
  if (explicit) return explicit;
  const bundled = path.join(EXTENSION_ROOT, "native", "pi-nav", SEMANTIC_MODEL_DIRECTORY);
  if (hasPinnedSemanticAssets(bundled)) return bundled;

  const hubRoots: string[] = [];
  const hfHome = process.env.HF_HOME?.trim();
  if (hfHome) hubRoots.push(path.join(hfHome, "hub"));
  const xdgCache = process.env.XDG_CACHE_HOME?.trim();
  if (xdgCache) hubRoots.push(path.join(xdgCache, "huggingface", "hub"));
  const home = process.env.HOME?.trim() || homedir();
  if (home) {
    const defHub = path.join(home, ".cache", "huggingface", "hub");
    if (!hubRoots.includes(defHub)) hubRoots.push(defHub);
  }
  for (const hub of hubRoots) {
    const snapshotsDir = path.join(hub, HF_POTION_CODE_REPO, "snapshots");
    try {
      const entries = readdirSync(snapshotsDir, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => e.name)
        .sort();
      for (const name of entries) {
        const candidate = path.join(snapshotsDir, name);
        if (hasPinnedSemanticAssets(candidate)) return candidate;
      }
    } catch {
      // Snapshot dir absent or unreadable; try next candidate root.
    }
  }
  return bundled;
}

/** Owner kinds the loaded native can ever derive for an indexed semantic owner.
 *
 * Necessary, not sufficient: a projection is `ok` only when the kind derived
 * from the source equals the owner's stored kind, and `semantic_source_kind`
 * returns only these. A stored kind outside the published set therefore cannot
 * bind, which is what lets the producer skip it instead of paying a projection.
 *
 * Absent, empty, duplicated or malformed metadata disables only that pruning:
 * the recipe/dimensions contract and the legacy projection path are unchanged,
 * so an older addon never silently loses coverage. Unknown but well-formed kinds
 * pass through — this deliberately owns no vocabulary of its own. */
export function eligibleOwnerKinds(info: BuildInfo): string[] | null {
  const value = (info as { semanticOwnerKinds?: unknown }).semanticOwnerKinds;
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) return null;
  const kinds = new Set<string>();
  for (const kind of value) {
    if (typeof kind !== "string" || kind.length === 0 || !kind.isWellFormed()) return null;
    if (new TextEncoder().encode(kind).byteLength > 64 || /\p{Cc}/u.test(kind)) return null;
    if (kinds.has(kind)) return null;
    kinds.add(kind);
  }
  return [...kinds];
}

/** Native owns the recipe; code preparation needs it even for an empty corpus.
 * Reading build metadata creates no source session and loads no model assets.
 * `eligibleOwnerKinds` is present only when this addon published usable
 * vocabulary metadata; its absence is the ordinary older-addon path. */
export async function getPiNavSemanticInfo(): Promise<{ recipe: string; dimensions: 256; eligibleOwnerKinds?: string[] }> {
  const state = globalState();
  state.loadPromise ??= loadAddon();
  const { addon } = await state.loadPromise;
  const info = validateBuildInfo(addon.getBuildInfo(), packageVersion(), resolvePiNavTarget(), true);
  const kinds = eligibleOwnerKinds(info);
  return kinds
    ? { recipe: info.semanticRecipe!, dimensions: 256, eligibleOwnerKinds: kinds }
    : { recipe: info.semanticRecipe!, dimensions: 256 };
}

/** Metadata-only readiness: no project session, scan, model load or repair. */
export async function assertPiNavGrepAvailable(): Promise<void> {
  const state = globalState();
  state.loadPromise ??= loadAddon();
  const { addon } = await state.loadPromise;
  const info = validateBuildInfo(addon.getBuildInfo(), packageVersion(), resolvePiNavTarget());
  const missing = PI_NAV_GREP_CAPABILITIES.filter(capability => !info.capabilities.includes(capability));
  if (missing.length) {
    throw new Error(`[pi-nav:incompatible_addon] Grep is unavailable: the loaded native addon lacks ${missing.join(", ")}. `
      + PI_NAV_UPDATE_GUIDANCE
      + "Restarting unchanged binaries or changing search arguments cannot fix this. No automatic repair or unrestricted fallback was attempted.");
  }
}

export async function callPiNav({
  root,
  operation,
  args,
  timeoutMs,
  signal,
}: {
  root: string;
  operation: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<NativeOutput> {
  if (signal?.aborted) throw abortError(signal.reason);
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("[pi-nav:invalid_argument] arguments must be an object");
  }
  if (Object.hasOwn(args, "root")) {
    throw new TypeError("[pi-nav:invalid_argument] caller-supplied root is not allowed");
  }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 0xffff_ffff)) {
    throw new TypeError("[pi-nav:invalid_argument] timeoutMs must be an unsigned 32-bit integer");
  }

  if (Object.hasOwn(args, "capturedSource")
    && (!["pi_nav_symbol_range", "pi_nav_read", "pi_nav_semantic_inputs"].includes(operation) || Object.hasOwn(args, "cursor"))) {
    throw new Error("[pi-nav:invalid_argument] supplied-source parsing does not support this operation or a cursor");
  }
  const absoluteDeadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;

  const state = globalState();
  state.loadPromise ??= loadAddon();
  const { addon } = await state.loadPromise;
  // Extension reloads preserve this global state and Node cannot unload an already
  // dlopen'd addon safely. Revalidate on every call so a rebuilt/stale major fails
  // explicitly and directs the operator to restart Pi instead of misrouting args.
  const buildInfo = addon.getBuildInfo();
  validateBuildInfo(buildInfo, packageVersion(), resolvePiNavTarget());
  if (Object.hasOwn(args, "matchesAdmission") || typeof args.renderMatches === "string"
      || typeof args.cursor === "string" && args.cursor.startsWith("grep-") && !args.cursor.startsWith("grep-ranked-")) {
    if (operation !== "pi_nav_search" && operation !== "pi_nav_grep_cursor_owner") {
      throw new TypeError("[pi-nav:invalid_argument] Matches admission and continuation require a Matches search or cursor-owner operation");
    }
    if (!(buildInfo as BuildInfo).capabilities.includes("matches_corpus_v1")) {
      throw new Error("[pi-nav:incompatible_addon] Matches corpus admission is unavailable: the loaded native addon lacks matches_corpus_v1. "
        + "This is a source/addon compatibility mismatch, not a pattern or paths formatting error. "
        + "Reloading unchanged binaries or rewriting the request cannot repair it. "
        + PI_NAV_UPDATE_GUIDANCE
        + "No unrestricted fallback is allowed; no repair was attempted.");
    }
  }
  if (Object.hasOwn(args, "corpusAdmission") && (!(buildInfo as BuildInfo).capabilities.includes("ranked_corpus_v1")
    || !["pi_nav_search", "pi_nav_source_proof", "pi_nav_deps"].includes(operation))) {
    throw new Error("[pi-nav:incompatible_addon] ranked corpus admission is unavailable; no unrestricted fallback is allowed");
  }
  if ((operation === "pi_nav_semantic_encode" || args.analysisModelDirectory !== undefined)
    && !(buildInfo as BuildInfo).capabilities.includes("semantic_encode_v1")) {
    throw new Error("[pi-nav:incompatible_addon] local semantic encoding is unavailable in the loaded addon");
  }
  if (operation === "pi_nav_semantic_inputs" && !(buildInfo as BuildInfo).capabilities.includes("semantic_inputs_v1")) {
    throw new Error("[pi-nav:incompatible_addon] semantic source projection is unavailable in the loaded addon");
  }
  if (Object.hasOwn(args, "capturedSource") && !(buildInfo as BuildInfo).capabilities.includes("captured_source_v1")) {
    throw new Error("[pi-nav:incompatible_addon] supplied-source parsing is unavailable; no pathname fallback is allowed");
  }
  if (operation === "pi_nav_semantic_inputs" || operation === "pi_nav_semantic_encode" || args.analysisModelDirectory !== undefined) {
    validateBuildInfo(buildInfo, packageVersion(), resolvePiNavTarget(), true);
  }
  if (operation === "pi_nav_search" && args.focus !== undefined && !(buildInfo as BuildInfo).capabilities.includes("ranked_focus_v1")) {
    throw new Error("[pi-nav:incompatible_addon] focused ranked navigation is unavailable in the loaded addon; focus was not ignored");
  }
  // A FILE subject ranks whole-file structure, not a symbol or fuzzy query. An
  // older addon would read kind:file as an unknown search kind, so refuse with
  // the compatibility guidance instead of a confusing request error.
  if (operation === "pi_nav_search" && (args.kind === "file" || Object.hasOwn(args, "fileSubject"))
    && !(buildInfo as BuildInfo).capabilities.includes("ranked_file_v1")) {
    throw new Error("[pi-nav:incompatible_addon] FILE subject navigation is unavailable: the loaded native addon lacks ranked_file_v1. "
      + "This is a source/addon compatibility mismatch, not a query or path formatting error. "
      + "Reloading unchanged binaries or rewriting the request cannot repair it. "
      + PI_NAV_UPDATE_GUIDANCE
      + "No unrestricted fallback is allowed; no repair was attempted.");
  }
  if (["retainRankedRender", "renderRanked", "rankedRenderAllowance"].some(key => Object.hasOwn(args, key))
    && (operation !== "pi_nav_search" || !(buildInfo as BuildInfo).capabilities.includes("ranked_render_v1"))) {
    throw new Error("[pi-nav:incompatible_addon] retained ranked rendering is unavailable; no recollection fallback is allowed");
  }
  if (["retainMatchesRender", "renderMatches", "matchesRenderBytes"].some(key => Object.hasOwn(args, key))
    && (operation !== "pi_nav_search" || !(buildInfo as BuildInfo).capabilities.includes("matches_render_v1"))) {
    throw new Error("[pi-nav:incompatible_addon] retained Matches rendering is unavailable; no rescan fallback is allowed");
  }
  if (args.resumeRanked !== undefined && !(buildInfo as BuildInfo).capabilities.includes("ranked_capture_v1")) {
    throw new Error("[pi-nav:incompatible_addon] ranked collection handoff is unavailable in the loaded addon");
  }
  // Older loaded addons keep their existing live/prepared path. The private
  // capture flag is optional and does not change normal compatibility gates.
  if (args.captureRanked !== undefined && !(buildInfo as BuildInfo).capabilities.includes("ranked_capture_v1")) {
    const { captureRanked: _capture, ...ordinaryArgs } = args;
    args = ordinaryArgs;
  }

  const isBackgroundGraphSync = operation === "pi_nav_graph_sync" && args.statusOnly !== true;
  const semaphore = isBackgroundGraphSync
    ? (state.backgroundGraphSemaphore ??= new NativeSemaphore(1))
    : (state.semaphore ??= new NativeSemaphore(NATIVE_CONCURRENCY_LIMIT));
  const callAbort = signal ? new AbortController() : undefined;
  const forwardCallAbort = () => callAbort?.abort(signal?.reason);
  if (signal?.aborted) callAbort?.abort(signal.reason);
  else signal?.addEventListener("abort", forwardCallAbort, { once: true });
  const cleanupCallerSignal = () => { signal?.removeEventListener("abort", forwardCallAbort); };
  const innerSignal = callAbort?.signal;

  const invoke = async (owner: RootState, nativeOperation: string, nativeArgs: Record<string, unknown>) => {
    if (innerSignal?.aborted) throw abortError(innerSignal.reason);
    const release = await semaphore.acquire(innerSignal, absoluteDeadline);
    try {
      if (innerSignal?.aborted) throw abortError(innerSignal.reason);
      const remainingTimeoutMs = absoluteDeadline === undefined
        ? undefined
        : Math.ceil(absoluteDeadline - performance.now());
      if (remainingTimeoutMs !== undefined && remainingTimeoutMs <= 0) {
        throw new Error("[pi-nav:deadline] operation deadline exceeded while queued or locating a cursor");
      }
      const output = await owner.session.call(nativeOperation, nativeArgs, remainingTimeoutMs, innerSignal);
      return validateOutput(output, nativeOperation, Object.hasOwn(nativeArgs, "capturedSource"));
    } finally {
      release();
    }
  };
  try {
  let canonicalRoot: string;
  let rootState: RootState;
  const cursorId = typeof args.renderRanked === "string" ? args.renderRanked
    : typeof args.renderMatches === "string" ? args.renderMatches : args.cursor;
  if (operation === "pi_nav_grep_cursor_owner" || operation === "pi_nav_search" && typeof cursorId === "string") {
    if (!(buildInfo as BuildInfo).capabilities.includes("grep_cursor_owner_v1")) {
      throw new Error("[pi-nav:incompatible_addon] cursor routing requires grep_cursor_owner_v1; restart Pi after installing or rebuilding the matching addon");
    }
    let owner: [string, RootState] | undefined;
    let ownerDescription: NativeOutput | undefined;
    for (const entry of [...state.roots]) {
      // A read-only metadata lookup bypasses unrelated roots' query queues, not
      // the owning root's continuation queue. Rust alone owns cursor lifetime.
      const probe = await invoke(entry[1], "pi_nav_grep_cursor_owner", { cursor: cursorId });
      if (signal?.aborted) throw abortError(signal.reason);
      if (absoluteDeadline !== undefined && performance.now() >= absoluteDeadline) {
        throw new Error("[pi-nav:deadline] operation deadline exceeded while locating a cursor");
      }
      const owns = probe.structured.data.ownsCursor;
      if (typeof owns !== "boolean") throw new Error("[pi-nav:malformed_output] cursor ownership must be a boolean");
      const descriptor = rankedCursorDescriptor(probe);
      if (descriptor && !owns) throw new Error("[pi-nav:malformed_output] ranked descriptor has no cursor owner");
      if (owns) {
        if (owner) throw new Error("[pi-nav:domain] cursor ownership is ambiguous; restart the search");
        owner = entry;
        ownerDescription = probe;
      }
    }
    if (!owner) throw new Error("[pi-nav:domain] cursor is unknown, expired, or evicted; restart the search");
    [canonicalRoot, rootState] = owner;
    if (operation === "pi_nav_grep_cursor_owner") { cleanupCallerSignal(); return { ...ownerDescription!, sourceRoot: canonicalRoot }; }
  } else {
    canonicalRoot = realpathSync.native(root);
    const existing = state.roots.get(canonicalRoot);
    rootState = existing ?? { session: new addon.PiNavSession(canonicalRoot), tail: Promise.resolve() };
    if (existing) {
      // Refresh LRU recency order.
      state.roots.delete(canonicalRoot);
    }
    state.roots.set(canonicalRoot, rootState);
    while (state.roots.size > 3) {
      const oldestKey = state.roots.keys().next().value;
      if (!oldestKey || oldestKey === canonicalRoot) break;
      state.roots.delete(oldestKey);
    }
  }
  // Stateless read-only operations and background WAL graph sync run concurrently
  // on N-API AsyncTask workers behind Rust's thread-safe locks without serializing
  // behind per-root FIFO `rootState.tail` (so a slow `grep` never stalls parallel
  // `read`/`outline`/`files`/`ls`/`graph_query` calls!). Cursor-mutating and
  // session-mutating operations stay serialized through `rootState.tail`.
  const isStatelessReadOnlyOp = isBackgroundGraphSync
    || operation === "pi_nav_graph_sync"
    || operation === "pi_nav_read"
    || operation === "pi_nav_outline"
    || operation === "pi_nav_files"
    || operation === "pi_nav_ls"
    || operation === "pi_nav_graph_query"
    || operation === "pi_nav_symbol_range"
    || operation === "pi_nav_resolve_imports"
    || operation === "pi_nav_resolve_declaration"
    || operation === "pi_nav_source_proof"
    || operation === "pi_nav_ast_grep"
    || operation === "pi_nav_ast_shapes"
    || operation === "pi_nav_toml_edit"
    || (operation === "pi_nav_search" && typeof cursorId !== "string");
  if (isStatelessReadOnlyOp) {
    return invoke(rootState, operation, args)
      .then(result => ({ ...result, sourceRoot: canonicalRoot }))
      .finally(cleanupCallerSignal);
  }
  const prevTail = rootState.tail.catch(() => undefined);
  const waitForTurn = async (): Promise<void> => {
    if (innerSignal?.aborted) throw abortError(innerSignal.reason);
    if (absoluteDeadline !== undefined && performance.now() >= absoluteDeadline) {
      throw new Error("[pi-nav:deadline] operation deadline exceeded while queued");
    }
    const racers: Promise<unknown>[] = [prevTail];
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (innerSignal) {
      racers.push(new Promise<never>((_, reject) => {
        onAbort = () => reject(abortError(innerSignal.reason));
        innerSignal.addEventListener("abort", onAbort, { once: true });
      }));
    }
    if (absoluteDeadline !== undefined) {
      const remainingMs = Math.max(0, Math.ceil(absoluteDeadline - performance.now()));
      racers.push(new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("[pi-nav:deadline] operation deadline exceeded while queued")), remainingMs);
        timer.unref?.();
      }));
    }
    try {
      await Promise.race(racers);
    } finally {
      if (onAbort && innerSignal) innerSignal.removeEventListener("abort", onAbort);
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const run = waitForTurn()
    .then(async () => ({
      ...await invoke(rootState, operation, args), sourceRoot: canonicalRoot,
    }))
    .finally(cleanupCallerSignal);
  rootState.tail = Promise.allSettled([prevTail, run]).then(() => undefined);
  return run;
  } catch (error) {
    cleanupCallerSignal();
    throw error;
  }
}
(callPiNav as unknown as { __isDefaultPiNavCaller: boolean }).__isDefaultPiNavCaller = true;

function executableName(target: PiNavTarget): string {
  return target.platform === "win32" ? "pi-nav.exe" : "pi-nav";
}

function globalState(): GlobalState {
  const globals = globalThis as typeof globalThis & { [STATE_SYMBOL]?: GlobalState };
  globals[STATE_SYMBOL] ??= { roots: new Map() };
  return globals[STATE_SYMBOL];
}

async function loadAddon(): Promise<{ addon: NativeAddon; target: PiNavTarget }> {
  const target = resolvePiNavTarget();
  const artifacts = piNavArtifactPaths(EXTENSION_ROOT, target);
  if (!existsSync(artifacts.addon)) {
    const sourceCheckout = existsSync(path.join(EXTENSION_ROOT, "native", "pi-nav", "Cargo.toml"));
    const guidance = sourceCheckout
      ? "run `npm run pi-nav:build` from the extension root"
      : "reinstall the verified jeito-codeweave-pi archive for this platform";
    throw new Error(`[pi-nav:missing_addon] missing ${artifacts.addon}; ${guidance}`);
  }
  const require = createRequire(import.meta.url);
  let loaded: unknown;
  try {
    loaded = require(artifacts.addon);
  } catch (error) {
    throw new Error(`[pi-nav:load_failed] failed to load ${artifacts.addon}: ${errorMessage(error)}`);
  }
  if (!loaded || typeof loaded !== "object") {
    throw new Error("[pi-nav:invalid_addon] native module did not export an object");
  }
  const addon = loaded as Partial<NativeAddon>;
  if (typeof addon.getBuildInfo !== "function" || typeof addon.PiNavSession !== "function") {
    throw new Error("[pi-nav:invalid_addon] required getBuildInfo/PiNavSession exports are missing");
  }
  const expectedVersion = packageVersion();
  validateBuildInfo(addon.getBuildInfo(), expectedVersion, target);
  return { addon: addon as NativeAddon, target };
}

interface NativeFileLockHandle {
  release(): void;
}

export async function acquireKernelFileLock(
  lockPath: string,
  timeoutMs = 5_000,
): Promise<{ acquired: boolean; release: () => void } | undefined> {
  try {
    const state = globalState();
    state.loadPromise ??= loadAddon();
    const { addon } = await state.loadPromise;
    const fn = (addon as unknown as {
      acquireFileLock?: (p: string, t?: number) => Promise<NativeFileLockHandle | null | undefined>;
    }).acquireFileLock;
    if (typeof fn !== "function") return undefined;
    const handle = await fn(lockPath, timeoutMs);
    if (!handle) return { acquired: false, release: () => {} };
    return {
      acquired: true,
      release: () => {
        try { handle.release(); } catch {}
      },
    };
  } catch {
    return undefined;
  }
}

function packageVersion(): string {
  const packagePath = path.join(EXTENSION_ROOT, "package.json");
  const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as { version?: unknown };
  if (typeof parsed.version !== "string") {
    throw new Error("[pi-nav:package] package.json version is missing");
  }
  return parsed.version;
}

function validateBuildInfo(raw: unknown, expectedVersion: string, target: PiNavTarget, semanticRequired = false): BuildInfo {
  if (!raw || typeof raw !== "object") {
    throw new Error("[pi-nav:incompatible_addon] build info must be an object");
  }
  const info = raw as Partial<BuildInfo>;
  if (info.packageVersion !== expectedVersion) {
    throw new Error(
      `[pi-nav:incompatible_addon] package version ${String(info.packageVersion)} does not match ${expectedVersion}`,
    );
  }
  if (info.target !== target.rustTarget) {
    throw new Error(
      `[pi-nav:wrong_target] addon target ${String(info.target)} does not match ${target.rustTarget}`,
    );
  }
  if (info.addonApiVersion !== PI_NAV_ADDON_API_VERSION || info.resultSchemaVersion !== RESULT_SCHEMA_VERSION) {
    throw new Error(
      `[pi-nav:incompatible_addon] addon/result schema major is incompatible (expected ${PI_NAV_ADDON_API_VERSION}/${RESULT_SCHEMA_VERSION}, got ${String(info.addonApiVersion)}/${String(info.resultSchemaVersion)}); restart Pi after installing or rebuilding the matching addon`,
    );
  }
  if (!Array.isArray(info.capabilities) || !info.capabilities.every((item) => typeof item === "string")) {
    throw new Error("[pi-nav:incompatible_addon] capabilities must be a string array");
  }
  for (const required of PI_NAV_BASE_CAPABILITIES) {
    if (!info.capabilities.includes(required)) {
      throw new Error(`[pi-nav:incompatible_addon] missing required capability ${required}`);
    }
  }
  if (info.capabilities.includes("pi_nav_write")) {
    throw new Error("[pi-nav:write_capability] N-API addon must not expose pi_nav_write");
  }
  // Optional semantic metadata cannot gate ordinary live or supplied-source parsing.
  if (semanticRequired && (!info.capabilities.includes("semantic_encode_v1") || !info.capabilities.includes("semantic_inputs_v1")
    || typeof info.semanticRecipe !== "string" || !/^[a-f0-9]{64}$/.test(info.semanticRecipe)
    || info.semanticDimensions !== 256)) {
    throw new Error("[pi-nav:incompatible_addon] the loaded addon has no compatible semantic input recipe");
  }
  return info as BuildInfo;
}

function validateOutput(raw: unknown, operation: string, suppliedSource = false): NativeOutput {
  if (!raw || typeof raw !== "object") {
    throw new Error("[pi-nav:malformed_output] native result must be an object");
  }
  const output = raw as Partial<NativeOutput>;
  if (typeof output.text !== "string" || !output.structured || typeof output.structured !== "object") {
    throw new Error("[pi-nav:malformed_output] native result requires text and structured object");
  }
  const textBytes = new TextEncoder().encode(output.text).byteLength;
  if (textBytes > MAX_NATIVE_TEXT_BYTES) {
    throw new Error(`[pi-nav:response_too_large] native text exceeded ${MAX_NATIVE_TEXT_BYTES} bytes (got ${textBytes}); payload withheld`);
  }
  const supplied = suppliedSource || operation === "pi_nav_semantic_inputs";
  let currentAuthority = false;
  const structuredBytes = new TextEncoder().encode(JSON.stringify(output.structured, (key, value) => {
    // Inspect metadata fields, not matching words inside captured source strings.
    if (supplied && ["sourceHash", "verified", "sourceSnapshots"].includes(key)) currentAuthority = true;
    return value;
  })).byteLength;
  const structuredLimit =
    operation === "pi_nav_files" || operation === "pi_nav_outline" ? MAX_CENSUS_STRUCTURED_BYTES
    : operation === "pi_nav_semantic_inputs" || operation === "pi_nav_semantic_encode" || operation === "pi_nav_ast_grep" || operation === "pi_nav_ast_shapes" || operation === "pi_nav_toml_edit" ? MAX_SEMANTIC_PROJECTION_BYTES
    : MAX_NATIVE_STRUCTURED_BYTES;
  if (structuredBytes > structuredLimit) {
    throw new Error(`[pi-nav:response_too_large] native structured output exceeded ${structuredLimit} bytes (got ${structuredBytes}); payload withheld`);
  }
  const structured = output.structured;
  if (structured.schemaVersion !== RESULT_SCHEMA_VERSION || structured.operation !== operation) {
    throw new Error("[pi-nav:malformed_output] structured schema/operation mismatch");
  }
  if (!structured.completeness || typeof structured.completeness !== "object") {
    throw new Error("[pi-nav:malformed_output] completeness must be an object");
  }
  for (const key of ["returned", "total", "omitted"]) {
    const value = structured.completeness[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) < 0)) {
      throw new Error(`[pi-nav:malformed_output] completeness.${key} must be a safe non-negative integer`);
    }
  }
  if (!Array.isArray(structured.diagnostics) || !structured.diagnostics.every((item) => typeof item === "string")) {
    throw new Error("[pi-nav:malformed_output] diagnostics must be a string array");
  }
  if (supplied) {
    const data = structured.data;
    if (output.text !== "" || output.sourceSnapshots !== undefined
      || !data || typeof data !== "object" || Array.isArray(data) || data.basis !== "supplied"
      || typeof data.suppliedSourceHash !== "string" || !/^[a-f0-9]{64}$/i.test(data.suppliedSourceHash)
      || currentAuthority) {
      throw new Error("[pi-nav:malformed_output] supplied-source parsing must not return current-file authority");
    }
  }
  if (output.sourceSnapshots !== undefined) {
    if (!Array.isArray(output.sourceSnapshots) || !output.sourceSnapshots.every(isNativeSourceSnapshot)) {
      throw new Error("[pi-nav:malformed_output] sourceSnapshots must contain bounded source-proof records");
    }
    if (output.sourceSnapshots.length > MAX_SOURCE_PROOF_FILES) {
      throw new Error(`[pi-nav:malformed_output] sourceSnapshots exceeds the ${MAX_SOURCE_PROOF_FILES}-file limit`);
    }
    if (operation === "pi_nav_search" && output.sourceSnapshots.some(snapshot => Buffer.byteLength(snapshot.text, "utf8") > MAX_SOURCE_PROOF_FILE_BYTES)) {
      throw new Error(`[pi-nav:malformed_output] search sourceSnapshots exceeds the ${MAX_SOURCE_PROOF_FILE_BYTES}-byte per-file limit`);
    }
  }
  for (const key of ["searchCapture", "searchCaptureUnavailable", "rankedRenderCursor", "rankedRenderUnavailable", "matchesRenderCursor"] as const) {
    const value = output[key];
    if (value !== undefined && (operation !== "pi_nav_search" || typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > 1024)) {
      throw new Error(`[pi-nav:malformed_output] ${key} must be a bounded private search string`);
    }
    if (Object.hasOwn(structured, key) || Object.hasOwn(structured.data ?? {}, key)) {
      throw new Error(`[pi-nav:malformed_output] ${key} must not enter structured metadata`);
    }
  }
  if (output.searchCapture !== undefined && output.searchCaptureUnavailable !== undefined) {
    throw new Error("[pi-nav:malformed_output] retained and refused search captures are mutually exclusive");
  }
  // A retained origin can survive an empty, refused projection. That is not a
  // retained/refused collection contradiction: no public progress is offered.
  if (output.rankedRenderCursor !== undefined && output.rankedRenderUnavailable !== undefined
    && (structured.completeness?.complete !== false || structured.completeness?.returned !== 0
      || !Array.isArray(structured.data?.sourceRows) || structured.data.sourceRows.length !== 0
      || structured.data?.cursor != null)) {
    throw new Error("[pi-nav:malformed_output] a retained refused render must be an empty incomplete page without a public cursor");
  }
  if (Object.prototype.hasOwnProperty.call(structured, "sourceSnapshots")) {
    throw new Error("[pi-nav:malformed_output] sourceSnapshots must not enter schema-v1 structured metadata");
  }
  return output as NativeOutput;
}

function isNativeSourceSnapshot(value: unknown): value is NativeSourceSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snapshot = value as Partial<NativeSourceSnapshot>;
  return typeof snapshot.canonicalPath === "string"
    && typeof snapshot.text === "string"
    && /^[A-F0-9]{64}$/.test(String(snapshot.rawDigest ?? ""))
    && (snapshot.lineEnding === "lf" || snapshot.lineEnding === "crlf")
    && typeof snapshot.bom === "boolean";
}

function abortError(reason: unknown): Error {
  const error = new Error(reason instanceof Error ? reason.message : "operation aborted");
  error.name = "AbortError";
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface ResolvedSymbolTarget {
  name: string;
  localName?: string;
  typeOnly?: boolean;
  definedIn?: string;
  resolvedPath?: string;
  canonicalPath?: string;
  startLine?: number;
  endLine?: number;
  hops?: number;
  barrelHops?: number;
}
export interface ResolvedImportEntry {
  specifier: string;
  kind: "workspace" | "external" | "builtin" | "unresolved" | string;
  resolvedPath?: string;
  canonicalPath?: string;
  typeOnly?: boolean;
  startLine?: number;
  endLine?: number;
  symbols?: ResolvedSymbolTarget[];
}

export interface ResolvedImportsOutput {
  path: string;
  canonicalPath: string;
  imports: ResolvedImportEntry[];
}

/** Resolve workspace imports and barrel re-exports via native `oxc_resolver` (`pi_nav_resolve_imports`). */
export async function resolveImportsWithPiNav(request: {
  root: string;
  path: string;
  clearCache?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  callNative?: PiNavCaller;
}): Promise<ResolvedImportsOutput> {
  const callNative = request.callNative ?? callPiNav;
  const output = await callNative({
    root: request.root,
    operation: "pi_nav_resolve_imports",
    args: {
      path: request.path,
      ...(request.clearCache ? { clearCache: true } : {}),
    },
    timeoutMs: request.timeoutMs ?? 10_000,
    signal: request.signal,
  });
  const data = (output?.structured?.data ?? {}) as Record<string, unknown>;
  return {
    path: typeof data.path === "string" ? data.path : request.path,
    canonicalPath: typeof data.canonicalPath === "string" ? data.canonicalPath : request.path,
    imports: Array.isArray(data.imports) ? (data.imports as ResolvedImportEntry[]) : [],
  };
}

export interface PiNavGraphSyncOutput {
  ok: boolean;
  status?: "ok" | "skipped_unsafe_root" | "capped_background_limit" | "partial_deadline" | string;
  partial?: boolean;
  reason?: string;
  capped?: boolean;
  seededFromWorktree?: boolean;
  dbPath: string;
  totalFiles: number;
  filesParsed: number;
  filesDeleted: number;
  partialFiles: number;
  nodes: number;
  edges: number;
  elapsedMs: number;
  hitsIterations: number;
  targeted: boolean;
}

export interface PiNavGraphStatusOutput {
  ready: boolean;
  dbPath: string;
  files: number;
  partialFiles: number;
  nodes: number;
  edges: number;
  lastSyncEpochMs?: number | null;
}

/** Sync or inspect `pi-nav`'s external `graph.sqlite` for `request.root`. */
export async function graphSyncWithPiNav(request: {
  root: string;
  paths?: string[];
  dir?: string;
  skipUnchanged?: boolean;
  force?: boolean;
  statusOnly?: boolean;
  maxFiles?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  callNative?: PiNavCaller;
}): Promise<PiNavGraphSyncOutput | PiNavGraphStatusOutput> {
  const callNative = request.callNative ?? callPiNav;
  const args: Record<string, unknown> = {};
  if (request.paths && request.paths.length > 0) args.paths = request.paths;
  if (request.dir) args.dir = request.dir;
  if (request.skipUnchanged) args.skipUnchanged = true;
  if (request.force) args.force = true;
  if (request.statusOnly) args.statusOnly = true;
  if (request.maxFiles !== undefined) args.maxFiles = request.maxFiles;
  if (request.maxBytes !== undefined) args.maxBytes = request.maxBytes;
  const output = await callNative({
    root: request.root,
    operation: "pi_nav_graph_sync",
    args,
    timeoutMs: request.timeoutMs ?? 60_000,
    signal: request.signal,
  });
  return (output?.structured?.data ?? {}) as unknown as PiNavGraphSyncOutput | PiNavGraphStatusOutput;
}

export type PiNavSeamAuditChangedFile =
  | string
  | { path: string; status?: string; ranges?: Array<[number, number]> };

export type PiNavSeamAuditOverride = { path: string; content: string | null };

/** Query `pi-nav`'s read-only `graph.sqlite` (`refs`, `bridge`, `reach`, `connected`, `sibling_cowiring`, `hits_scores`, `seam_audit`, `affected_tests`). */
export async function graphQueryWithPiNav<T extends Record<string, unknown> = Record<string, unknown>>(request: {
  root: string;
  op: "refs" | "bridge" | "reach" | "connected" | "sibling_cowiring" | "hits_scores" | "seam_audit" | "affected_tests" | "dir_topology" | "subgraph_fusion" | "concept_cluster" | "file_neighbors" | "did_you_mean" | "file_symbol_spans" | "ranked_nodes";
  target?: string;
  targets?: Array<{ path: string; ranges?: Array<[number, number]> } | string>;
  seeds?: Array<Record<string, unknown>>;
  query?: string;
  scope?: string;
  bridgeTo?: string;
  from?: string;
  to?: string;
  runtimeOnly?: boolean;
  cycles?: boolean;
  includeTypeFamily?: boolean;
  paths?: string[];
  limit?: number;
  maxPaths?: number;
  maxDepth?: number;
  excludeSelf?: boolean;
  onePerFile?: boolean;
  changedFiles?: PiNavSeamAuditChangedFile[];
  allowedFiles?: string[];
  overrides?: PiNavSeamAuditOverride[] | Record<string, string | null>;
  maxDeclsPerFile?: number;
  extraArgs?: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs?: number;
  callNative?: PiNavCaller;
}): Promise<(T & { ready: boolean }) | undefined> {
  const callNative = request.callNative ?? callPiNav;
  const args: Record<string, unknown> = { ...(request.extraArgs ?? {}), op: request.op };
  if (request.target !== undefined) args.target = request.target;
  if (request.targets !== undefined) args.targets = request.targets;
  if (request.seeds !== undefined) args.seeds = request.seeds;
  if (request.query !== undefined) args.query = request.query;
  if (request.scope !== undefined) args.scope = request.scope;
  if (request.bridgeTo !== undefined) args.bridgeTo = request.bridgeTo;
  if (request.from !== undefined) args.from = request.from;
  if (request.to !== undefined) args.to = request.to;
  if (request.runtimeOnly !== undefined) args.runtimeOnly = request.runtimeOnly;
  if (request.cycles !== undefined) args.cycles = request.cycles;
  if (request.includeTypeFamily !== undefined) args.includeTypeFamily = request.includeTypeFamily;
  if (request.paths !== undefined) args.paths = request.paths;
  if (request.limit !== undefined) args.limit = request.limit;
  if (request.maxPaths !== undefined) args.maxPaths = request.maxPaths;
  if (request.maxDepth !== undefined) args.maxDepth = request.maxDepth;
  if (request.excludeSelf !== undefined) args.excludeSelf = request.excludeSelf;
  if (request.onePerFile !== undefined) args.onePerFile = request.onePerFile;
  if (request.changedFiles !== undefined) args.changedFiles = request.changedFiles;
  if (request.allowedFiles !== undefined) args.allowedFiles = request.allowedFiles;
  if (request.overrides !== undefined) args.overrides = request.overrides;
  if (request.maxDeclsPerFile !== undefined) args.maxDeclsPerFile = request.maxDeclsPerFile;
  try {
    const output = await callNative({
      root: request.root,
      operation: "pi_nav_graph_query",
      args,
      timeoutMs: request.timeoutMs ?? (request.op === "seam_audit" ? 5_000 : 2_000),
      signal: request.signal,
    });
    const data = output?.structured?.data;
    if (!data || typeof data !== "object") return undefined;
    return data as T & { ready: boolean };
  } catch {
    return undefined;
  }
}

export interface PiNavAstCapture {
  text: string;
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
  isMulti?: boolean;
}

export interface PiNavAstMatch {
  file: string;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
  kind: string;
  text: string;
  captures: Record<string, PiNavAstCapture>;
}

export interface PiNavAstGrepResult {
  ok: boolean;
  pattern: string;
  matches: PiNavAstMatch[];
  totalMatches: number;
  returnedMatches?: number;
  filesScanned: number;
  complete: boolean;
  truncated: boolean;
}

export interface PiNavAstShapeArg {
  text: string;
  startByte: number;
  endByte: number;
  isSpread: boolean;
  isObjectLiteral?: boolean;
  keys?: string[];
  kwarg?: string;
}

export interface PiNavAstClassifiedSite {
  path: string;
  line: number;
  endLine: number;
  startByte: number;
  endByte: number;
  kind: "call" | "jsx" | "callback" | "reference";
  shape: string;
  args: PiNavAstShapeArg[];
  hasSpread: boolean;
  isCallback: boolean;
  isResidue: boolean;
  callText: string;
}

export interface PiNavAstShapeCluster {
  id: string;
  signature: string;
  count: number;
  isResidue: boolean;
  sampleLocations: string[];
  commonKeys?: string[];
}

export interface PiNavAstShapesResult {
  ok: boolean;
  symbol: string;
  sites: PiNavAstClassifiedSite[];
  shapes: PiNavAstShapeCluster[];
  totalSites: number;
  residueCount: number;
}

export interface PiNavTomlEditOp {
  op: "set" | "delete" | "get";
  keyPath: string | string[];
  value?: unknown;
  inlineTable?: boolean;
}

export interface PiNavTomlEditResult {
  ok: boolean;
  changed: boolean;
  text: string;
  operationsApplied: number;
  values: Record<string, unknown>;
}

export async function astGrepWithPiNav(request: {
  root: string;
  pattern: string;
  paths?: string | string[];
  glob?: string | string[];
  lang?: string;
  limit?: number;
  suppliedFiles?: Array<{ path: string; text: string; lang?: string }>;
  timeoutMs?: number;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
}): Promise<PiNavAstGrepResult> {
  const callNative = request.callNative ?? callPiNav;
  const args: Record<string, unknown> = { pattern: request.pattern };
  if (request.paths !== undefined) args.paths = request.paths;
  if (request.glob !== undefined) args.glob = request.glob;
  if (request.lang !== undefined) args.lang = request.lang;
  if (request.limit !== undefined) args.limit = request.limit;
  if (request.suppliedFiles !== undefined) args.suppliedFiles = request.suppliedFiles;
  const output = await callNative({
    root: request.root,
    operation: "pi_nav_ast_grep",
    args,
    timeoutMs: request.timeoutMs ?? 8_000,
    signal: request.signal,
  });
  return output.structured.data as unknown as PiNavAstGrepResult;
}

export async function astShapesWithPiNav(request: {
  root: string;
  symbol: string;
  localNames?: string[];
  files: Array<{ path: string; display?: string; text?: string; lines?: number[]; localNames?: string[] }>;
  timeoutMs?: number;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
}): Promise<PiNavAstShapesResult> {
  const callNative = request.callNative ?? callPiNav;
  const args: Record<string, unknown> = {
    symbol: request.symbol,
    files: request.files,
  };
  if (request.localNames?.length) args.localNames = request.localNames;
  const output = await callNative({
    root: request.root,
    operation: "pi_nav_ast_shapes",
    args,
    timeoutMs: request.timeoutMs ?? 4_000,
    signal: request.signal,
  });
  return output.structured.data as unknown as PiNavAstShapesResult;
}

export async function tomlEditWithPiNav(request: {
  root: string;
  path?: string;
  text?: string;
  operations: PiNavTomlEditOp[];
  timeoutMs?: number;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
}): Promise<PiNavTomlEditResult> {
  const callNative = request.callNative ?? callPiNav;
  const args: Record<string, unknown> = { operations: request.operations };
  if (request.text !== undefined) args.text = request.text;
  else if (request.path !== undefined) args.path = request.path;
  const output = await callNative({
    root: request.root,
    operation: "pi_nav_toml_edit",
    args,
    timeoutMs: request.timeoutMs ?? 3_000,
    signal: request.signal,
  });
  return output.structured.data as unknown as PiNavTomlEditResult;
}

function canonicalGraphRoot(root: string): string {
  try {
    return realpathSync.native(path.resolve(root));
  } catch {
    return path.resolve(root);
  }
}

/**
 * Single centralized safety gate for automatic `graph.sqlite` creation/sync:
 * refuses unsafe roots (`/`/`~`/temp), dangerous scan roots (`/usr`, `~/Downloads`),
 * any `node_modules` directory, and unmarked scratch folders with 0 project markers.
 */
export function isSafeGraphSyncRoot(root: string): boolean {
  const canon = canonicalGraphRoot(root);
  if (isUnsafePreparationRoot(canon)) return false;
  if (isDangerousScanRoot(canon)) return false;
  if (/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(canon)) return false;
  if (detectProjectRoot(canon).markers.length === 0) return false;
  return true;
}

/**
 * Trigger one non-blocking background `pi_nav_graph_sync` for a cold workspace so subsequent
 * queries (`refs`, `bridge`, `read` `[Connected]`, `grep` HITS) hit warm `graph.sqlite`.
 * Never blocks Turn 1 and never throws.
 */
export function scheduleBackgroundGraphWarmup(root: string): void {
  if (process.env.PI_NAV_DISABLE_AUTO_GRAPH === "1") return;
  const canon = canonicalGraphRoot(root);
  if (!isSafeGraphSyncRoot(canon)) return;
  const state = globalState();
  state.graphWarmupInFlight ??= new Map();
  state.graphWarmupAttempted ??= new Map();
  if (state.graphWarmupInFlight.has(canon)) return;
  const lastAttempt = state.graphWarmupAttempted.get(canon);
  if (lastAttempt !== undefined && Date.now() - lastAttempt < 60_000) return;
  state.graphWarmupAttempted.set(canon, Date.now());
  const task = new Promise<void>((resolveTask) => {
    const timer = setTimeout(() => {
      graphSyncWithPiNav({ root: canon, timeoutMs: 30_000 })
        .then(() => {})
        .catch(() => {})
        .finally(() => {
          state.graphWarmupInFlight?.delete(canon);
          resolveTask();
        });
    }, 400);
    timer.unref?.();
  });
  state.graphWarmupInFlight.set(canon, task);
}

/**
 * Incrementally re-sync changed file paths after landed `edit`/`write` mutations.
 * Runs non-blocking and only when `graph.sqlite` already exists for the workspace.
 */
export function syncGraphPathsInBackground(root: string, paths: string[]): void {
  if (process.env.PI_NAV_DISABLE_AUTO_GRAPH === "1" || paths.length === 0) return;
  const canon = canonicalGraphRoot(root);
  if (!isSafeGraphSyncRoot(canon)) return;
  if (!existsSync(projectNavigationGraphDbPath(canon))) return;
  const uniquePaths = [...new Set(paths.filter(Boolean))];
  if (uniquePaths.length === 0) return;
  void graphSyncWithPiNav({ root: canon, paths: uniquePaths, timeoutMs: 5_000 }).catch(() => {});
}
