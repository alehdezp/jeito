import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
const MAX_INLINE_DOCS_HEALTH_BYTES = 1024 * 1024;
export type NavigationLane = "docs" | "graph";

type Env = Record<string, string | undefined>;

export interface NavigationConfigBundle {
  root: string;
  configPath?: string;
  statePath?: string;
  config: any;
  state: any;
  diagnostics: string[];
}

export interface PreparedLaneReady {
  ok: true;
  lane: NavigationLane;
  backend?: string;
  command?: string;
  queryCommand?: string;
  queryTransport?: string;
  indexCommand?: string;
  repo?: string;
  root: string;
  indexPath?: string;
  cachePath?: string;
  glob?: string;
  indexedAt?: string;
  updatedAt?: string;
  desiredStateHash?: string;
  rootIdentity?: string;
  generationId?: string;
  backendVersion?: string;
  schemaVersion?: string;
  embeddingProvider?: string;
  embeddingModel?: string;
  embeddingStatus?: string;
  embeddingReason?: string;
  observedQuality?: Record<string, unknown>;
  refreshStatus?: string;
  sourceFreshnessStatus?: string;
  sourceSnapshotIdentity?: string;
  lastProbeStatus?: string;
  lastProbeAt?: string;
  representativeProbes?: Record<string, string>;
  reason: string;
  configPath?: string;
  statePath?: string;
  diagnostics: string[];
}

export interface PreparedLaneUnavailable {
  ok: false;
  lane: NavigationLane;
  reason: string;
  configPath?: string;
  statePath?: string;
  diagnostics: string[];
}

export type PreparedLaneResolution = PreparedLaneReady | PreparedLaneUnavailable;

export const DANGEROUS_SCAN_ROOT_ERROR =
  "Refused unbounded scan on system/home directory; cd into a project or pass scope:'subfolder' / path:'file.md'";

function canonicalNavPath(value: string): string {
  try {
    return realpathSync.native(resolve(value));
  } catch {
    return resolve(value);
  }
}

/** Resolve the base directory for machine-wide ~/.pi/navigation state (honoring test overrides). */
export function navigationStateHome(env: Env = process.env, home = homedir()): string {
  const explicitStateHome = env.PI_NAV_STATE_HOME?.trim();
  if (explicitStateHome) return resolve(explicitStateHome);
  const explicitAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (explicitAgentDir) return join(resolve(explicitAgentDir), "navigation");
  const resolvedHome = env.HOME?.trim() || home;
  return join(resolvedHome, ".pi", "navigation");
}

/** External zero-repo-poisoning state directory: ~/.pi/navigation/projects/<slug>-<hash12>/. */
export function externalProjectStateDir(root: string, env: Env = process.env, home = homedir()): string {
  const realRoot = canonicalNavPath(root);
  const slug = basename(realRoot)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "workspace";
  const hash12 = createHash("sha256").update(realRoot).digest("hex").slice(0, 12);
  return join(navigationStateHome(env, home), "projects", `${slug}-${hash12}`);
}

/** True when `<root>` explicitly has an in-repo `.pi/navigation` directory (e.g. legacy fixture). */
export function hasInRepoNavigationState(root: string): boolean {
  const resolved = resolve(root);
  return existsSync(join(resolved, ".pi", "navigation", "state.json"))
    || existsSync(join(resolved, ".pi", "navigation", "locks"))
    || existsSync(join(resolved, ".pi", "navigation", "qmd"))
    || (existsSync(join(resolved, ".pi-navigation.json")) && existsSync(join(resolved, ".pi", "navigation")));
}

/** Dual-location state directory: in-repo only when `.pi/navigation` exists, otherwise `~/.pi/navigation/projects/<slug>-<hash12>/`. */
export function projectNavigationStateDir(root: string, env: Env = process.env, home = homedir()): string {
  const resolved = resolve(root);
  if (hasInRepoNavigationState(resolved)) return join(resolved, ".pi", "navigation");
  return externalProjectStateDir(resolved, env, home);
}

/** Dual-location config path: `<root>/.pi-navigation.json` only when already present, else `<externalStateDir>/config.json`. */
export function projectNavigationConfigPath(root: string, env: Env = process.env, home = homedir()): string {
  const resolved = resolve(root);
  if (existsSync(join(resolved, ".pi-navigation.json"))) return join(resolved, ".pi-navigation.json");
  return join(externalProjectStateDir(resolved, env, home), "config.json");
}
/** Dual-location state.json path: `<root>/.pi/navigation/state.json` when in-repo, else `<externalStateDir>/state.json`. */
export function projectNavigationStatePath(root: string, env: Env = process.env, home = homedir()): string {
  return join(projectNavigationStateDir(root, env, home), "state.json");
}
/** Dual-location setup audit log path: `<root>/.pi/navigation-setup.log.jsonl` only when in-repo state already exists, else `<externalStateDir>/setup.log.jsonl`. */
export function projectNavigationSetupLogPath(root: string, env: Env = process.env, home = homedir()): string {
  const resolved = resolve(root);
  if (hasInRepoNavigationState(resolved)) return join(resolved, ".pi", "navigation-setup.log.jsonl");
  return join(externalProjectStateDir(resolved, env, home), "setup.log.jsonl");
}


/** Dual-location docs SQLite path under the project's state directory. */
export function projectNavigationDocsDbPath(root: string, env: Env = process.env, home = homedir()): string {
  return join(externalProjectStateDir(root, env, home), "docs.sqlite");
}

/** Dedicated external SQLite cache for code S1 reranking (isolated from docs.sqlite). */
export function projectNavigationCodeS1CacheDbPath(root: string, env: Env = process.env, home = homedir()): string {
  return join(externalProjectStateDir(root, env, home), "code-s1-cache.sqlite");
}

/** External SQLite workspace code graph path owned by `pi-nav` (`graph.sqlite`). */
export function projectNavigationGraphDbPath(root: string, env: Env = process.env, home = homedir()): string {
  return join(externalProjectStateDir(root, env, home), "graph.sqlite");
}

/** True when `targetPath` is a dangerous system/home root (NOT a subdirectory like `/tmp/mkdtemp-xxx`). */
export function isDangerousScanRoot(targetPath: string, options: { home?: string; env?: Env } = {}): boolean {
  const env = options.env ?? process.env;
  const resolvedTarget = canonicalNavPath(targetPath);
  if (resolvedTarget === dirname(resolvedTarget)) return true; // filesystem root `/`
  const homeRaw = options.home ?? env.HOME?.trim() ?? homedir();
  const home = canonicalNavPath(homeRaw);
  const homeRel = relative(resolvedTarget, home);
  // Exact $HOME or any ancestor of $HOME (e.g., `/Users`, `/home`).
  if (homeRel === "" || (!isAbsolute(homeRel) && homeRel !== ".." && !homeRel.startsWith(`..${sep}`))) {
    return true;
  }
  const systemTemp = canonicalNavPath(tmpdir());
  const dangerousExact = new Set<string>([
    systemTemp,
    "/tmp",
    "/private/tmp",
    "/var",
    "/private/var",
    "/Users",
    "/home",
    "/Library",
    "/System",
    "/Applications",
    "/opt",
    "/usr",
    "/etc",
    canonicalNavPath(join(home, "Downloads")),
    canonicalNavPath(join(home, "Desktop")),
    canonicalNavPath(join(home, "Documents")),
    canonicalNavPath(join(home, "Library")),
    canonicalNavPath(join(home, "Movies")),
    canonicalNavPath(join(home, "Music")),
    canonicalNavPath(join(home, "Pictures")),
  ]);
  return dangerousExact.has(resolvedTarget);
}

/** Resolve OpenRouter API key from env (`OPENROUTER_API_KEY`) or host `auth.json` (`key` / `apiKey` / `access`). Never logs secrets. */
export function readOpenRouterApiKey(env: Env = process.env, home = homedir()): string | undefined {
  if (Object.prototype.hasOwnProperty.call(env, "OPENROUTER_API_KEY")) {
    const raw = env.OPENROUTER_API_KEY;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      return trimmed || undefined;
    }
    if (raw === undefined) {
      // Explicit undefined in env object still falls through to auth.json only if not explicitly empty string.
    }
  }
  const envKey = env.OPENROUTER_API_KEY?.trim();
  if (envKey) return envKey;
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME?.trim() || home, ".pi", "agent");
  const candidates = [
    join(agentDir, "auth.json"),
    ...(env.PI_CODING_AGENT_DIR?.trim() ? [] : [join(env.HOME?.trim() || home, ".pi", "auth.json")]),
  ];
  for (const authPath of candidates) {
    if (!existsSync(authPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
      const entry = parsed?.openrouter;
      if (typeof entry === "string" && entry.trim()) return entry.trim();
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        for (const field of ["key", "apiKey", "access"]) {
          const val = rec[field];
          if (typeof val === "string" && val.trim()) return val.trim();
        }
      }
    } catch {
      // Ignore unreadable or malformed auth.json.
    }
  }
  return undefined;
}

export async function loadNavigationConfig(scope: string, options: { env?: Env; home?: string } = {}): Promise<NavigationConfigBundle> {
  const diagnostics: string[] = [];
  const configPath = nearestFile(scope, ".pi-navigation.json");
  const statePath = configPath ? navigationStatePath(dirname(configPath)) : nearestNavigationStatePath(scope);
  if (configPath || statePath) {
    const root = configPath ? dirname(configPath) : rootFromStatePath(statePath!);
    const config = configPath ? await readJson(configPath, diagnostics) : undefined;
    const state = statePath ? await readJson(statePath, diagnostics) : undefined;
    return { root, configPath, statePath, config, state, diagnostics };
  }
  const env = options.env ?? process.env;
  const start = startDir(scope);
  for (let current = start; ; current = dirname(current)) {
    const extDir = externalProjectStateDir(current, env, options.home);
    const extConfigPath = existing(join(extDir, "config.json"));
    const extStatePath = existing(join(extDir, "state.json"));
    if (extConfigPath || extStatePath) {
      const config = extConfigPath ? await readJson(extConfigPath, diagnostics) : undefined;
      const state = extStatePath ? await readJson(extStatePath, diagnostics) : undefined;
      return { root: current, configPath: extConfigPath, statePath: extStatePath, config, state, diagnostics };
    }
    const parent = dirname(current);
    if (parent === current) break;
  }
  return { root: start, configPath: undefined, statePath: undefined, config: undefined, state: undefined, diagnostics };
}

export async function resolvePreparedLane(scope: string, lane: NavigationLane, options: { env?: Env; now?: Date; home?: string } = {}): Promise<PreparedLaneResolution> {
  const bundles = await loadNavigationConfigChain(scope, options);
  const fallbackBundle = bundles[0] ?? await loadNavigationConfig(scope, options);
  if (lane === "graph") return unavailable(fallbackBundle, lane, "Graphify graph lane is retired; existing configuration and stores were not changed");
  if (lane !== "docs") throw new Error("Unknown prepared lane; code navigation uses Core maintenance");
  const env = options.env ?? process.env;
  for (const bundle of bundles) {
    if (bundle.configPath && bundle.diagnostics.length) return unavailable(bundle, lane, `navigation config error: ${bundle.diagnostics[0]}`);
    const configLane = laneConfig(bundle.config, lane);
    const stateLane = laneState(bundle.state, lane);
    if (configLane === false || configLane?.enabled === false) return unavailable(bundle, lane, "docs disabled by .pi-navigation.json");
    if (!(configLane === true || configLane?.enabled === true || envEnablesLane(env, lane) || stateLane?.enabled === true)) continue;
    const normalized = normalizeLane(bundle, configLane, stateLane, env);
    const unhealthy = laneHealthProblem(lane, configLane, stateLane);
    if (unhealthy) return unavailable(bundle, lane, unhealthy);
    if (!normalized.repo) return unavailable(bundle, lane, "docs lane configured without docs repo id");
    if (!normalized.indexPath) return unavailable(bundle, lane, "docs lane configured without QMD indexPath");
    if (!existsSync(normalized.indexPath)) return unavailable(bundle, lane, `QMD docs indexPath missing at ${normalized.indexPath}`);
    if (normalized.queryTransport || normalized.queryCommand) return unavailable(bundle, lane, "obsolete docs query command/transport remains configured; run QMD docs freshen");
    return { ok: true, lane, ...normalized, reason: readyReason(lane, normalized, bundle), configPath: bundle.configPath, statePath: bundle.statePath, diagnostics: [...bundle.diagnostics] };
  }
  const legacy = legacyPreparedHints(scope);
  const legacySuffix = legacy.length ? `; legacy artifacts found but not used: ${legacy.join(", ")}. Run approved nav:prepare/nav:freshen to write canonical .pi-navigation.json and .pi/navigation/state.json.` : "";
  return unavailable(fallbackBundle, lane, `docs lane not configured; hooks/config must declare prepared intelligence before query-time use${legacySuffix}`);
}

async function loadNavigationConfigChain(scope: string, options: { env?: Env; home?: string } = {}): Promise<NavigationConfigBundle[]> {
  const env = options.env ?? process.env;
  const bundles: NavigationConfigBundle[] = [];
  for (let current = startDir(scope); ; current = dirname(current)) {
    const configPath = existing(join(current, ".pi-navigation.json"));
    if (configPath) {
      const diagnostics: string[] = [];
      const statePath = navigationStatePath(current);
      const config = await readJson(configPath, diagnostics);
      const state = statePath ? await readJson(statePath, diagnostics) : undefined;
      bundles.push({ root: current, configPath, statePath, config, state, diagnostics });
    } else {
      const extDir = externalProjectStateDir(current, env, options.home);
      const extConfigPath = existing(join(extDir, "config.json"));
      const extStatePath = existing(join(extDir, "state.json"));
      if (extConfigPath || extStatePath) {
        const diagnostics: string[] = [];
        const config = extConfigPath ? await readJson(extConfigPath, diagnostics) : undefined;
        const state = extStatePath ? await readJson(extStatePath, diagnostics) : undefined;
        bundles.push({ root: current, configPath: extConfigPath, statePath: extStatePath, config, state, diagnostics });
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
  }
  if (bundles.length) return bundles;
  return [await loadNavigationConfig(scope, options)];
}

export function nearestFile(path: string, relativeFile: string): string | undefined {
  for (let current = startDir(path); ; current = dirname(current)) {
    const candidate = join(current, relativeFile);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
  }
}

export function canonicalNavigationStatePath(root: string): string {
  return join(root, ".pi", "navigation", "state.json");
}

function navigationStatePath(root: string): string | undefined {
  return existing(canonicalNavigationStatePath(root));
}

function nearestNavigationStatePath(scope: string): string | undefined {
  for (let current = startDir(scope); ; current = dirname(current)) {
    const candidate = navigationStatePath(current);
    if (candidate) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
  }
}

function legacyPreparedHints(scope: string): string[] {
  const hints: string[] = [];
  for (let current = startDir(scope); ; current = dirname(current)) {
    if (existsSync(join(current, ".pi", "navigation-state.json"))) hints.push(`${join(current, ".pi", "navigation-state.json")} (old state path)`);
    if (hints.length) return hints;
    const parent = dirname(current);
    if (parent === current) return hints;
  }
}

function rootFromStatePath(statePath: string): string {
  return dirname(dirname(dirname(statePath)));
}

function startDir(path: string): string {
  try {
    return statSync(path).isDirectory() ? path : dirname(path);
  } catch {
    return path;
  }
}

async function readJson(path: string, diagnostics: string[]): Promise<any> {
  const text = await readFile(path, "utf8").catch(error => {
    diagnostics.push(`${path}: ${error?.message ?? error}`);
    return undefined;
  });
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch (error: any) {
    diagnostics.push(`${path}: invalid JSON (${error?.message ?? error})`);
    return undefined;
  }
}

function existing(path: string): string | undefined {
  return existsSync(path) ? path : undefined;
}

function unavailable(bundle: NavigationConfigBundle, lane: NavigationLane, reason: string): PreparedLaneUnavailable {
  return { ok: false, lane, reason, configPath: bundle.configPath, statePath: bundle.statePath, diagnostics: bundle.diagnostics };
}

function laneConfig(config: any, lane: NavigationLane): any {
  if (lane === "docs") return config?.docs;
  return undefined;
}

function laneState(state: any, lane: NavigationLane): any {
  const indexes = state?.indexes;
  if (lane === "docs") return indexes?.docs;
  return undefined;
}

function envEnablesLane(env: Env, _lane: NavigationLane): boolean {
  return Boolean(env.PI_NAV_DOC_REPO?.trim());
}

function normalizeLane(bundle: NavigationConfigBundle, configLane: any, stateLane: any, env: Env): Omit<PreparedLaneReady, "ok" | "lane" | "reason" | "configPath" | "statePath" | "diagnostics"> {
  const configObject = configLane && typeof configLane === "object" ? configLane : {};
  const stateObject = stateLane && typeof stateLane === "object" ? stateLane : {};
  const root = absoluteMaybe(bundle.root, firstString(configObject.root, stateObject.root)) ?? bundle.root;
  const indexPath = absoluteMaybe(bundle.root, firstString(configObject.indexPath, stateObject.indexPath, stateObject.path));
  const cachePath = absoluteMaybe(bundle.root, firstString(configObject.cachePath, stateObject.cachePath));
  const docsQueryCommand = firstString(configObject.queryCommand, stateObject.queryCommand, env.PI_NAV_DOC_QUERY_COMMAND);
  return {
    backend: firstString(configObject.backend, stateObject.backend, "qmd"),
    command: undefined,
    queryCommand: docsQueryCommand,
    queryTransport: firstString(configObject.queryTransport, stateObject.queryTransport),
    indexCommand: firstString(configObject.indexCommand, stateObject.indexCommand),
    repo: firstString(configObject.repo, stateObject.repo, env.PI_NAV_DOC_REPO),
    root,
    indexPath,
    cachePath,
    glob: firstString(configObject.glob, stateObject.glob),
    indexedAt: firstString(stateObject.indexedAt, configObject.indexedAt),
    updatedAt: firstString(stateObject.updatedAt, stateObject.generatedAt, configObject.updatedAt),
    desiredStateHash: firstString(stateObject.desiredStateHash, configObject.desiredStateHash),
    rootIdentity: firstString(stateObject.rootIdentity, configObject.rootIdentity),
    generationId: firstString(stateObject.generationId, configObject.generationId),
    backendVersion: firstString(stateObject.backendIdentity?.version, configObject.backendIdentity?.version),
    schemaVersion: firstString(stateObject.backendIdentity?.schemaVersion, configObject.backendIdentity?.schemaVersion),
    embeddingProvider: firstString(configObject.embeddingProvider, stateObject.embeddingProvider),
    embeddingModel: firstString(configObject.embeddingModel, stateObject.embeddingModel),
    embeddingStatus: firstString(stateObject.embeddingStatus),
    embeddingReason: firstString(stateObject.embeddingReason),
    observedQuality: stateObject.observedQuality && typeof stateObject.observedQuality === "object" ? stateObject.observedQuality : undefined,
    refreshStatus: firstString(stateObject.refreshStatus, configObject.refreshStatus),
    lastProbeStatus: firstString(stateObject.lastProbeStatus, configObject.lastProbeStatus),
    lastProbeAt: firstString(stateObject.lastProbeAt, configObject.lastProbeAt),
    sourceFreshnessStatus: firstString(stateObject.sourceFreshnessStatus, configObject.sourceFreshnessStatus),
    sourceSnapshotIdentity: firstString(stateObject.sourceSnapshotIdentity, configObject.sourceSnapshotIdentity),
  };
}

function laneHealthProblem(lane: NavigationLane, configLane: any, stateLane: any): string | undefined {
  const configObject = configLane && typeof configLane === "object" ? configLane : {};
  const stateObject = stateLane && typeof stateLane === "object" ? stateLane : {};
  const status = firstString(configObject.status, stateObject.status);
  if (status && /^(error|failed|disabled)$/i.test(status)) return `lane marked unhealthy in navigation state/config: status=${status}`;
  const disabledAt = firstString(configObject.disabledAt, stateObject.disabledAt);
  if (disabledAt) return `lane disabled after failed setup at ${disabledAt}`;
  const lastError = firstString(configObject.lastError, stateObject.lastError);
  if (lastError) return `lane has unresolved setup error: ${lastError}`;
  return undefined;
}







function firstString(...values: any[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function absoluteMaybe(root: string, value?: string): string | undefined {
  if (!value) return undefined;
  return isAbsolute(value) ? value : resolve(root, value);
}

function readyReason(_lane: NavigationLane, normalized: Omit<PreparedLaneReady, "ok" | "lane" | "reason" | "configPath" | "statePath" | "diagnostics">, bundle: NavigationConfigBundle): string {
  const source = bundle.statePath ? "config+state" : bundle.configPath ? "config" : "env";
  return `${normalized.backend ?? "docs"} repo ${normalized.repo} (${source})`;
}
