import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMap, isPair, isScalar, parseDocument, type Pair, type YAMLMap } from "yaml";

export const ACCESS = ["always", "on-demand", "only-name", "disabled"] as const;
export type Access = typeof ACCESS[number];

export interface ToolPolicy {
  access?: Access;
  useWhen?: string;
  notWhen?: string;
  description?: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  label?: string;
  unlisted?: boolean;
}

export interface GroupPolicy {
  tools: string[];
  useWhen?: string;
  notWhen?: string;
}

export type RouteOverride = "native" | "gateway";

export interface RoutePattern {
  strategy: RouteOverride;
  raw: string;
  value: string;
  prefix: boolean;
  qualified: boolean;
}

export interface Policy {
  defaults: { access?: Access };
  tools: Record<string, ToolPolicy>;
  groups: Record<string, GroupPolicy>;
  trustedDescriptionSources: string[];
  order: string[];
  routing: RoutePattern[];
  routingWarnings: string[];
  warnings?: string[];
  diagnostics?: boolean;
  notifyOnSessionStart?: boolean;
  showFooterStatus?: boolean;
  footerStatusId?: string;
  hashToolActivation?: boolean;
  registerToolCommand?: boolean;
  controlLabel?: string;
  controlIntro?: string;
  controlPromptSnippet?: string;
  isLegacyShape?: boolean;
  showActiveToolsInManifest?: boolean;
  showHiddenToolsInManifest?: boolean;
  configHealthCheck?: boolean;
}

export interface PolicyLayer {
  scope: "global" | "project";
  path: string;
  text: string;
  policy: Policy;
  isSuiteDefault?: boolean;
}

export interface LoadPolicyOptions {
  suiteFallback?: boolean;
}

export interface PolicyState {
  layers: PolicyLayer[];
  error?: string;
}

export interface ToolAccessUpdate {
  name: string;
  access?: Access;
  remove?: boolean;
}

export interface SavePolicyResult {
  ok: boolean;
  path: string;
  updated: string[];
  removed: string[];
  error?: string;
}

export interface SyncNewToolsResult {
  addedGlobal: string[];
  addedProject: string[];
  skippedLegacyGlobal?: boolean;
  skippedLegacyProject?: boolean;
  skippedContended?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === "string" && item.trim().length > 0);

export const isAccess = (value: unknown): value is Access => ACCESS.includes(value as Access);

function setOwnDataProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function uniqStrings(values: readonly string[]): string[] {
  return [...new Set(values.map(v => v.trim()).filter(Boolean))];
}

const MODERN_ROOT_KEYS = new Set([
  "defaults",
  "tools",
  "groups",
  "trustedDescriptionSources",
  "order",
  "routing",
  "diagnostics",
  "notifyOnSessionStart",
  "showFooterStatus",
  "footerStatusId",
  "hashToolActivation",
  "registerToolCommand",
  "controlLabel",
  "controlIntro",
  "controlPromptSnippet",
  "showActiveToolsInManifest",
  "showHiddenToolsInManifest",
  "configHealthCheck",
]);

const LEGACY_ROOT_KEYS = new Set([
  "policy",
  "alwaysEnabled",
  "toolOverrides",
  "descriptions",
  "manifestBlurbs",
  "promptSnippets",
  "promptGuidelines",
  "labels",
  "proxyNormalize",
  "logPayloads",
  "showToolSearchFooterStatus",
  "showStatus",
  "hashToolPrefixes",
  "label",
  "intro",
  "promptSnippet",
]);

const LEGACY_POLICY_KEYS = new Set([
  "core",
  "startup",
  "active",
  "alwaysEnabled",
  "defaultCoreTools",
  "explicitOnly",
  "noDiscover",
  "unlisted",
  "hidden",
  "neverSuggest",
  "excluded",
  "blocked",
  "neverEnable",
  "neverInject",
  "order",
  "activeOrder",
]);

const TOOL_POLICY_KEYS = new Set([
  "access",
  "useWhen",
  "notWhen",
  "description",
  "promptSnippet",
  "promptGuidelines",
  "label",
  "unlisted",
]);

const TOOL_OVERRIDE_KEYS = new Set([
  "label",
  "description",
  "promptSnippet",
  "promptGuidelines",
  "manifestBlurb",
]);

function parseStringRecord(value: unknown, fieldName: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${fieldName} must be a mapping`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!k.trim() || typeof v !== "string") throw new Error(`Invalid entry in ${fieldName}`);
    setOwnDataProperty(out, k, v);
  }
  return out;
}

function parseStringArrayRecord(value: unknown, fieldName: string): Record<string, string[]> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${fieldName} must be a mapping`);
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!k.trim() || !isStringArray(v)) throw new Error(`Invalid entry in ${fieldName}`);
    setOwnDataProperty(out, k, uniqStrings(v));
  }
  return out;
}

function parseRouting(value: unknown): { routing: RoutePattern[]; routingWarnings: string[] } {
  if (value === undefined) return { routing: [], routingWarnings: [] };
  if (!isRecord(value)) throw new Error("routing must be a mapping");

  const routing: RoutePattern[] = [];
  const routingWarnings: string[] = [];
  const strategyMap: Record<string, RouteOverride> = {
    native: "native",
    gateway: "gateway",
    proxy: "gateway",
    direct: "gateway",
  };

  for (const [key, rawGroup] of Object.entries(value)) {
    if (!Object.hasOwn(strategyMap, key)) {
      routingWarnings.push(`routing.${key} is ignored; use only native or gateway`);
      continue;
    }
    const strategy = strategyMap[key];
    if (rawGroup === undefined || rawGroup === null) continue;
    let entries: string[];
    if (typeof rawGroup === "string") {
      if (!rawGroup.trim()) throw new Error("routing pattern must be non-empty");
      entries = [rawGroup];
    } else if (isStringArray(rawGroup)) {
      entries = rawGroup;
    } else {
      throw new Error("routing group must be a string list");
    }

    for (const entry of entries) {
      const raw = entry.trim();
      const prefix = raw.endsWith("^");
      const normalized = (prefix ? raw.slice(0, -1) : raw).trim().toLowerCase();
      if (!normalized || normalized.includes("^")) {
        routingWarnings.push(`routing.${key} contains invalid model pattern`);
        continue;
      }
      routing.push({
        strategy,
        raw,
        value: normalized,
        prefix,
        qualified: normalized.includes("/"),
      });
    }
  }

  return { routing, routingWarnings };
}

/**
 * Normalize both modern (`defaults`, `tools`, `groups`) and legacy
 * (`policy: { core, startup, explicitOnly, excluded }`, `toolOverrides`, etc.)
 * ToolTap configuration shapes while failing closed on any unknown field or invalid type.
 */
export function parsePolicy(value: unknown): Policy {
  if (!isRecord(value)) throw new Error("ToolTap policy must be a mapping");

  const policyWarnings: string[] = [];
  for (const key of Object.keys(value)) {
    if (!MODERN_ROOT_KEYS.has(key) && !LEGACY_ROOT_KEYS.has(key)) {
      policyWarnings.push(`Unknown ToolTap policy field ignored: ${key}`);
    }
  }

  // Validate defaults
  const rawDefaults = value.defaults === undefined ? {} : value.defaults;
  if (!isRecord(rawDefaults) || Object.keys(rawDefaults).some(k => k !== "access")) {
    throw new Error("Invalid defaults");
  }
  if (rawDefaults.access !== undefined && !isAccess(rawDefaults.access)) {
    throw new Error("Invalid defaults.access");
  }
  const defaults: Policy["defaults"] = rawDefaults.access !== undefined ? { access: rawDefaults.access } : {};

  // Validate boolean/string root fields
  const boolFields = [
    "diagnostics", "logPayloads",
    "notifyOnSessionStart",
    "showFooterStatus", "showToolSearchFooterStatus", "showStatus",
    "hashToolActivation", "registerToolCommand",
    "proxyNormalize", "showActiveToolsInManifest", "showHiddenToolsInManifest", "configHealthCheck",
  ] as const;
  for (const key of boolFields) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      throw new Error(`${key} must be boolean`);
    }
  }

  const strFields = [
    "footerStatusId", "controlLabel", "label",
    "controlIntro", "intro", "controlPromptSnippet", "promptSnippet",
  ] as const;
  for (const key of strFields) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      throw new Error(`${key} must be string`);
    }
  }

  if (value.trustedDescriptionSources !== undefined && !isStringArray(value.trustedDescriptionSources)) {
    throw new Error("trustedDescriptionSources must be a string list");
  }
  if (value.order !== undefined && !isStringArray(value.order)) {
    throw new Error("order must be a string list");
  }
  if (value.hashToolPrefixes !== undefined && !isStringArray(value.hashToolPrefixes)) {
    throw new Error("hashToolPrefixes must be a string list");
  }
  if (value.alwaysEnabled !== undefined && !isStringArray(value.alwaysEnabled)) {
    throw new Error("alwaysEnabled must be a string list");
  }

  // Validate & normalize legacy `policy:` block
  const isLegacyShape = value.policy !== undefined;
  const normalizedTools: Record<string, ToolPolicy> = {};
  const ensureToolEntry = (name: string): ToolPolicy => {
    if (!Object.hasOwn(normalizedTools, name)) {
      setOwnDataProperty(normalizedTools, name, {});
    }
    return normalizedTools[name];
  };

  let legacyOrder: string[] = [];
  if (value.policy !== undefined) {
    if (!isRecord(value.policy)) throw new Error("policy must be a mapping");
    for (const [k, v] of Object.entries(value.policy)) {
      if (!LEGACY_POLICY_KEYS.has(k)) {
        policyWarnings.push(`Unknown legacy policy field ignored: ${k}`);
        continue;
      }
      if (v !== undefined && !isStringArray(v)) throw new Error(`policy.${k} must be a string list`);
    }
    const p = value.policy as Record<string, string[] | undefined>;
    const alwaysNames = uniqStrings([
      ...(p.core ?? []),
      ...(p.defaultCoreTools ?? []),
      ...(p.startup ?? []),
      ...(p.alwaysEnabled ?? []),
      ...(p.active ?? []),
      ...((value.alwaysEnabled as string[] | undefined) ?? []),
    ]);
    const onlyNameList = uniqStrings([...(p.explicitOnly ?? []), ...(p.noDiscover ?? [])]);
    const disabledList = uniqStrings([
      ...(p.excluded ?? []),
      ...(p.blocked ?? []),
      ...(p.neverEnable ?? []),
      ...(p.neverInject ?? []),
    ]);
    const unlistedList = uniqStrings([
      ...(p.unlisted ?? []),
      ...(p.hidden ?? []),
      ...(p.neverSuggest ?? []),
    ]);

    // Precedence: disabled > only-name > always; unlisted sets unlisted: true
    for (const name of alwaysNames) ensureToolEntry(name).access = "always";
    for (const name of onlyNameList) ensureToolEntry(name).access = "only-name";
    for (const name of disabledList) ensureToolEntry(name).access = "disabled";
    for (const name of unlistedList) ensureToolEntry(name).unlisted = true;

    legacyOrder = uniqStrings(p.order ?? p.activeOrder ?? []);
  } else if (value.alwaysEnabled !== undefined) {
    for (const name of uniqStrings(value.alwaysEnabled as string[])) {
      ensureToolEntry(name).access = "always";
    }
  }

  // Legacy metadata overrides (descriptions, manifestBlurbs, labels, promptSnippets, promptGuidelines, toolOverrides)
  const descriptionsMap = parseStringRecord(value.descriptions, "descriptions");
  const manifestBlurbsMap = parseStringRecord(value.manifestBlurbs, "manifestBlurbs");
  const promptSnippetsMap = parseStringRecord(value.promptSnippets, "promptSnippets");
  const labelsMap = parseStringRecord(value.labels, "labels");
  const promptGuidelinesMap = parseStringArrayRecord(value.promptGuidelines, "promptGuidelines");

  for (const [name, desc] of Object.entries(descriptionsMap)) ensureToolEntry(name).description = desc;
  for (const [name, blurb] of Object.entries(manifestBlurbsMap)) ensureToolEntry(name).useWhen = blurb;
  for (const [name, snippet] of Object.entries(promptSnippetsMap)) ensureToolEntry(name).promptSnippet = snippet;
  for (const [name, lbl] of Object.entries(labelsMap)) ensureToolEntry(name).label = lbl;
  for (const [name, guidelines] of Object.entries(promptGuidelinesMap)) ensureToolEntry(name).promptGuidelines = guidelines;

  if (value.toolOverrides !== undefined) {
    if (!isRecord(value.toolOverrides)) throw new Error("toolOverrides must be a mapping");
    for (const [name, entry] of Object.entries(value.toolOverrides)) {
      if (!name.trim() || !isRecord(entry)) throw new Error("Invalid toolOverrides entry");
      for (const [k, field] of Object.entries(entry)) {
        if (!TOOL_OVERRIDE_KEYS.has(k)) throw new Error("Invalid toolOverrides field");
        if (k === "promptGuidelines") {
          if (!isStringArray(field)) throw new Error("Invalid toolOverrides.promptGuidelines");
        } else if (typeof field !== "string") {
          throw new Error("Invalid toolOverrides field value");
        }
      }
      const target = ensureToolEntry(name);
      if (typeof entry.label === "string") target.label = entry.label;
      if (typeof entry.description === "string") target.description = entry.description;
      if (typeof entry.promptSnippet === "string") target.promptSnippet = entry.promptSnippet;
      if (Array.isArray(entry.promptGuidelines)) target.promptGuidelines = uniqStrings(entry.promptGuidelines as string[]);
      if (typeof entry.manifestBlurb === "string" && target.useWhen === undefined) target.useWhen = entry.manifestBlurb;
    }
  }

  // Modern `tools:` mapping
  const rawTools = value.tools === undefined ? {} : value.tools;
  if (!isRecord(rawTools)) throw new Error("tools must be a mapping");
  for (const [name, entry] of Object.entries(rawTools)) {
    if (!name.trim() || !isRecord(entry)) throw new Error("Invalid tool policy");
    const parsedEntry: ToolPolicy = {};
    for (const [key, field] of Object.entries(entry)) {
      if (!TOOL_POLICY_KEYS.has(key)) {
        policyWarnings.push(`Unknown tool policy field ignored on ${name}: ${key}`);
        continue;
      }
      const valid =
        key === "access" ? isAccess(field)
          : key === "unlisted" ? typeof field === "boolean"
            : key === "promptGuidelines" ? isStringArray(field)
              : typeof field === "string";
      if (!valid) throw new Error("Invalid tool policy field");
      setOwnDataProperty(parsedEntry as Record<string, unknown>, key, key === "promptGuidelines" ? [...(field as string[])] : field);
    }
    const existing = Object.hasOwn(normalizedTools, name) ? normalizedTools[name] : {};
    setOwnDataProperty(normalizedTools, name, { ...existing, ...parsedEntry });
  }

  // Modern + legacy `groups:` mapping
  const rawGroups = value.groups === undefined ? {} : value.groups;
  if (!isRecord(rawGroups)) throw new Error("groups must be a mapping");
  const normalizedGroups: Record<string, GroupPolicy> = {};
  for (const [name, entry] of Object.entries(rawGroups)) {
    if (!/^[\w.:-]+$/.test(name)) throw new Error("Invalid group name");
    // Empty YAML group (`packages:`) parses as null and grants nothing.
    if (entry === null) continue;
    if (!isRecord(entry) || !isStringArray(entry.tools)) {
      throw new Error("Invalid group policy");
    }
    for (const [key, field] of Object.entries(entry)) {
      if (key === "tools") continue;
      if (!["useWhen", "notWhen", "description"].includes(key) || typeof field !== "string") {
        throw new Error("Invalid group policy field");
      }
    }
    const groupPolicy: GroupPolicy = { tools: [...entry.tools] };
    const useWhen = typeof entry.useWhen === "string"
      ? entry.useWhen
      : typeof entry.description === "string" ? entry.description : undefined;
    if (useWhen !== undefined) groupPolicy.useWhen = useWhen;
    if (typeof entry.notWhen === "string") groupPolicy.notWhen = entry.notWhen;
    setOwnDataProperty(normalizedGroups, name, groupPolicy);
  }

  const { routing, routingWarnings } = parseRouting(value.routing);

  const diagnostics = (value.diagnostics as boolean | undefined) ?? (value.logPayloads as boolean | undefined);
  const showFooterStatus =
    value.showFooterStatus !== undefined ? value.showFooterStatus as boolean
      : value.showToolSearchFooterStatus !== undefined ? value.showToolSearchFooterStatus as boolean
        : value.showStatus !== undefined ? value.showStatus as boolean
          : undefined;
  const controlLabel = (value.controlLabel as string | undefined) ?? (value.label as string | undefined);
  const controlIntro = (value.controlIntro as string | undefined) ?? (value.intro as string | undefined);
  const controlPromptSnippet = (value.controlPromptSnippet as string | undefined) ?? (value.promptSnippet as string | undefined);
  const order = value.order !== undefined ? uniqStrings(value.order as string[]) : legacyOrder;
  const trustedDescriptionSources = value.trustedDescriptionSources !== undefined
    ? uniqStrings(value.trustedDescriptionSources as string[])
    : [];

  return {
    defaults,
    tools: normalizedTools,
    groups: normalizedGroups,
    trustedDescriptionSources,
    order,
    routing,
    routingWarnings,
    ...(policyWarnings.length > 0 ? { warnings: policyWarnings } : {}),
    ...(diagnostics !== undefined ? { diagnostics } : {}),
    ...(value.notifyOnSessionStart !== undefined ? { notifyOnSessionStart: value.notifyOnSessionStart as boolean } : {}),
    ...(showFooterStatus !== undefined ? { showFooterStatus } : {}),
    ...(value.footerStatusId !== undefined ? { footerStatusId: value.footerStatusId as string } : {}),
    ...(value.hashToolActivation !== undefined ? { hashToolActivation: value.hashToolActivation as boolean } : {}),
    ...(value.registerToolCommand !== undefined ? { registerToolCommand: value.registerToolCommand as boolean } : {}),
    ...(controlLabel !== undefined ? { controlLabel } : {}),
    ...(controlIntro !== undefined ? { controlIntro } : {}),
    ...(controlPromptSnippet !== undefined ? { controlPromptSnippet } : {}),
    ...(isLegacyShape ? { isLegacyShape: true } : {}),
    ...(value.showActiveToolsInManifest !== undefined ? { showActiveToolsInManifest: value.showActiveToolsInManifest as boolean } : {}),
    ...(value.showHiddenToolsInManifest !== undefined ? { showHiddenToolsInManifest: value.showHiddenToolsInManifest as boolean } : {}),
    ...(value.configHealthCheck !== undefined ? { configHealthCheck: value.configHealthCheck as boolean } : {}),
  };
}

export function parsePolicyText(text: string): Policy {
  try {
    const document = parseDocument(text);
    if (document.errors.length) throw new Error();
    return parsePolicy(document.contents === null ? {} : document.toJS());
  } catch {
    // YAML diagnostics can echo credentials or private guidance. Never forward parser input.
    throw new Error("ToolTap policy could not be parsed or validated");
  }
}

/**
 * Locate the read-only jeito suite default `config/tool.yaml` when tooltap runs
 * inside the jeito monorepo or staged suite release (`<suite>/extensions/tooltap/extensions/policy.ts`).
 * Disabled when `TOOLTAP_DISABLE_SUITE_FALLBACK=1`.
 */
export function findSuiteDefaultPolicyPath(): string | undefined {
  if (process.env.TOOLTAP_DISABLE_SUITE_FALLBACK === "1") return undefined;
  const here = dirname(fileURLToPath(import.meta.url));
  if (basename(resolve(here, "../..")) !== "extensions") return undefined;
  const candidate = resolve(here, "../../../config/tool.yaml");
  return existsSync(candidate) ? candidate : undefined;
}

/**
 * Reads policy layers without mutating disk.
 * When `override` is provided, parses it as a single in-memory global layer.
 * When `options.suiteFallback` is true and `<agentDir>/tool.yaml` is absent (ENOENT),
 * falls back read-only to the jeito suite's `config/tool.yaml` if present.
 */
export function loadPolicy(
  agentDir: string,
  cwd: string,
  trusted: boolean,
  override?: Record<string, unknown>,
  options?: LoadPolicyOptions,
): PolicyState {
  if (override !== undefined) {
    try {
      return {
        layers: [{
          scope: "global",
          path: "<override>",
          text: "",
          policy: parsePolicy(override),
        }],
      };
    } catch {
      return { layers: [], error: "ToolTap policy could not be read or validated" };
    }
  }
  const layers: PolicyLayer[] = [];
  try {
    const globalPath = join(agentDir, "tool.yaml");
    let globalLoaded = false;
    try {
      const text = readFileSync(globalPath, "utf8");
      layers.push({ scope: "global", path: globalPath, text, policy: parsePolicyText(text) });
      globalLoaded = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (!globalLoaded && options?.suiteFallback) {
      const suitePath = findSuiteDefaultPolicyPath();
      if (suitePath) {
        const text = readFileSync(suitePath, "utf8");
        layers.push({
          scope: "global",
          path: suitePath,
          text,
          policy: parsePolicyText(text),
          isSuiteDefault: true,
        });
      }
    }

    if (trusted) {
      const projectPath = join(cwd, ".pi", "tool.yaml");
      try {
        const text = readFileSync(projectPath, "utf8");
        layers.push({ scope: "project", path: projectPath, text, policy: parsePolicyText(text) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { layers };
  } catch {
    return { layers: [], error: "ToolTap policy could not be read or validated" };
  }
}

export function matchesPattern(pattern: string, name: string): boolean {
  return new RegExp(`^${pattern.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
}

/** Global fallback, then matching global/project rules. Project defaults are not tool overrides. */
export function toolPolicy(state: PolicyState, name: string): ToolPolicy & { access: Access } {
  if (state.error) return { access: "disabled" };
  const global = state.layers.find(layer => layer.scope === "global");
  let effective: ToolPolicy & { access: Access } = { access: global?.policy.defaults.access ?? "on-demand" };
  for (const { policy } of state.layers) {
    const patterns = Object.entries(policy.tools).filter(([key]) => key.includes("*") && matchesPattern(key, name));
    patterns.sort(([a], [b]) => a.replaceAll("*", "").length - b.replaceAll("*", "").length || a.localeCompare(b));
    for (const [, entry] of patterns) effective = { ...effective, ...entry };
    if (Object.hasOwn(policy.tools, name)) effective = { ...effective, ...policy.tools[name] };
  }
  return effective;
}

export function groupsFor(state: PolicyState): Record<string, GroupPolicy> {
  if (state.error) return {};
  const out: Record<string, GroupPolicy> = {};
  for (const layer of state.layers) {
    for (const [name, group] of Object.entries(layer.policy.groups)) {
      setOwnDataProperty(out, name, group);
    }
  }
  return out;
}

function modelRouteMatch(pattern: RoutePattern, model: { provider?: string; id?: string } | null | undefined): boolean {
  if (!model) return false;
  const provider = String(model.provider ?? "").toLowerCase();
  const id = String(model.id ?? "").toLowerCase();
  if (!id) return false;
  const basenamePart = id.split("/").pop() ?? id;
  const values = pattern.qualified
    ? [...new Set([id, provider && `${provider}/${basenamePart}`, provider && `${provider}/${id}`].filter(Boolean) as string[])]
    : [basenamePart];
  return values.some(value => pattern.prefix ? value.startsWith(pattern.value) : value === pattern.value);
}

function routeSpecificity(pattern: RoutePattern): number {
  return (pattern.qualified ? 1_000_000 : 0) + (pattern.prefix ? 0 : 100_000) + pattern.value.length;
}

export function resolveConfiguredRouteDetails(
  state: PolicyState,
  model: { provider?: string; id?: string } | null | undefined,
): { route?: RouteOverride; matchedPattern?: string; conflict?: string } {
  if (state.error || !model) return {};
  const allPatterns = state.layers.flatMap(layer => layer.policy.routing);
  const matches = allPatterns.filter(route => modelRouteMatch(route, model));
  if (!matches.length) return {};
  const topScore = Math.max(...matches.map(routeSpecificity));
  const top = matches.filter(pattern => routeSpecificity(pattern) === topScore);
  const strategies = [...new Set(top.map(pattern => pattern.strategy))];
  if (strategies.length > 1) {
    return {
      route: "gateway",
      conflict: `conflicting routing rules (${top.map(p => `${p.strategy}:${p.raw}`).join(", ")}); falling back to gateway`,
    };
  }
  return { route: top[0].strategy, matchedPattern: top[0].raw };
}

export function resolveConfiguredRoute(
  state: PolicyState,
  model: { provider?: string; id?: string } | null | undefined,
  warnings?: string[],
): RouteOverride | undefined {
  const details = resolveConfiguredRouteDetails(state, model);
  if (details.conflict && warnings) warnings.push(details.conflict);
  return details.route;
}

// ─── Lockfile & Byte-Preserving Atomic Persistence ──────────────────────────

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

const sleepMs = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export class PolicyLockContentionError extends Error {
  constructor(message = "ToolTap policy file is locked by another live process") {
    super(message);
    this.name = "PolicyLockContentionError";
  }
}

/**
 * Exclusive file lock at `<targetPath>.lock` storing `{ pid, token, createdAt }`.
 * Live PID owners (`process.kill(pid, 0)` succeeds or `EPERM`) are NEVER evicted
 * regardless of elapsed time. Only dead PIDs (`ESRCH`) or stale corrupt/empty
 * lockfiles (>500ms) are evicted, and `finally` only unlinks if `token` matches.
 */
export async function withPolicyLock<T>(
  targetPath: string,
  fn: () => Promise<T> | T,
  options?: { timeoutMs?: number; retryMs?: number },
): Promise<T> {
  const lockPath = `${targetPath}.lock`;
  const timeoutMs = Math.max(0, options?.timeoutMs ?? 600);
  const retryMs = Math.max(5, options?.retryMs ?? 20);
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() });
  const deadline = Date.now() + timeoutMs;

  mkdirSync(dirname(targetPath), { recursive: true });

  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(fd, payload, "utf8");
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;

      let canEvict = false;
      try {
        const raw = readFileSync(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown; token?: unknown };
        if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid)) {
          if (!isPidAlive(parsed.pid)) canEvict = true;
        } else {
          const stat = statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 500) canEvict = true;
        }
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") {
          // Owner just released lock; retry immediately.
          continue;
        }
        try {
          const stat = statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 500) canEvict = true;
        } catch {
          continue;
        }
      }

      if (canEvict) {
        try { unlinkSync(lockPath); } catch {}
        continue;
      }

      if (Date.now() >= deadline) {
        throw new PolicyLockContentionError();
      }
      await sleepMs(Math.min(retryMs, Math.max(1, deadline - Date.now())));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: unknown };
      if (current?.token === token) unlinkSync(lockPath);
    } catch {
      // Lock already removed or replaced; never unlink another owner's lock.
    }
  }
}

function writeFileAtomic(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = join(dirname(targetPath), `.${basename(targetPath)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

function formatYamlKey(name: string): string {
  if (/^[A-Za-z0-9_.:-]+$/.test(name)) return name;
  return `'${name.replaceAll("'", "''")}'`;
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function lineStartAt(text: string, offset: number): number {
  let i = Math.min(offset, text.length);
  while (i > 0 && text[i - 1] !== "\n") i--;
  return i;
}

function lineEndAfter(text: string, offset: number): number {
  let i = Math.max(0, offset);
  while (i < text.length && text[i] !== "\n") i++;
  if (i < text.length && text[i] === "\n") i++;
  return i;
}

function lineContentEndAt(text: string, offset: number): number {
  let i = Math.max(0, offset);
  while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
  return i;
}

function leadingIndentOnLine(text: string, offset: number): string {
  const start = lineStartAt(text, offset);
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  return text.slice(start, i);
}

function scalarKeyName(node: unknown): string | undefined {
  if (isScalar(node) && typeof node.value === "string") return node.value;
  return undefined;
}

function applyYamlToolUpdates(text: string, updates: readonly ToolAccessUpdate[]): {
  nextText: string;
  updated: string[];
  removed: string[];
} {
  let current = text;
  const eol = detectEol(current);
  const updated: string[] = [];
  const removed: string[] = [];

  for (const op of updates) {
    const doc = parseDocument(current, { keepSourceTokens: true });
    if (doc.errors.length) throw new Error("ToolTap policy could not be parsed or validated");

    const rootMap = isMap(doc.contents) ? doc.contents : undefined;
    const toolsPair = rootMap?.items.find(p => isPair(p) && scalarKeyName(p.key) === "tools");
    const toolsMap = toolsPair && isMap(toolsPair.value) ? toolsPair.value : undefined;
    const toolPair = toolsMap?.items.find(p => isPair(p) && scalarKeyName(p.key) === op.name);

    // Removal / clear override
    if (op.remove || op.access === undefined) {
      if (!toolPair || !toolsPair || !toolsMap) continue;
      const toolMap = isMap(toolPair.value) ? toolPair.value : undefined;
      const accessPair = toolMap?.items.find(p => isPair(p) && scalarKeyName(p.key) === "access");
      const hasOtherKeys = Boolean(toolMap && toolMap.items.some(p => isPair(p) && scalarKeyName(p.key) !== "access"));

      // If clearing only `access` while keeping metadata (useWhen/notWhen/description/etc.)
      if (!op.remove && hasOtherKeys && accessPair && toolMap) {
        const toolStart = toolPair.value?.range?.[0];
        const isFlowTool = toolStart !== undefined && current[toolStart] === "{";
        if (isFlowTool && accessPair.key && accessPair.value) {
          const itemStart = (accessPair.key as { range?: number[] }).range?.[0];
          const itemEnd = (accessPair.value as { range?: number[] }).range?.[1];
          if (itemStart !== undefined && itemEnd !== undefined) {
            // Remove `access: <val>` plus adjacent comma/space cleanly
            let delStart = itemStart;
            let delEnd = itemEnd;
            const after = current.slice(delEnd);
            const commaAfter = /^(\s*,\s*)/.exec(after);
            if (commaAfter) {
              delEnd += commaAfter[1].length;
            } else {
              const before = current.slice(0, delStart);
              const commaBefore = /(\s*,\s*)$/.exec(before);
              if (commaBefore) delStart -= commaBefore[1].length;
            }
            current = current.slice(0, delStart) + current.slice(delEnd);
            removed.push(op.name);
            continue;
          }
        } else if (accessPair.key && accessPair.value) {
          const kRange = (accessPair.key as { range?: number[] }).range;
          const vRange = (accessPair.value as { range?: number[] }).range;
          if (kRange && vRange) {
            const delStart = lineStartAt(current, kRange[0]);
            const delEnd = lineEndAfter(current, vRange[1]);
            current = current.slice(0, delStart) + current.slice(delEnd);
            removed.push(op.name);
            continue;
          }
        }
      }

      // Remove the entire tool entry from `tools:`
      const toolsStart = toolsPair.value?.range?.[0];
      const isFlowTools = toolsStart !== undefined && current[toolsStart] === "{";
      const kRange = (toolPair.key as { range?: number[] }).range;
      const vRange = (toolPair.value as { range?: number[] }).range;
      if (!kRange || !vRange) continue;

      if (isFlowTools) {
        let delStart = kRange[0];
        let delEnd = vRange[1];
        const after = current.slice(delEnd);
        const commaAfter = /^(\s*,\s*)/.exec(after);
        if (commaAfter) {
          delEnd += commaAfter[1].length;
        } else {
          const before = current.slice(0, delStart);
          const commaBefore = /(\s*,\s*)$/.exec(before);
          if (commaBefore) delStart -= commaBefore[1].length;
        }
        current = current.slice(0, delStart) + current.slice(delEnd);
      } else if (toolsMap.items.length === 1) {
        // Removing the last entry under `tools:` — replace with `tools: {}` so `tools:` never becomes null!
        const toolsKeyRange = (toolsPair.key as { range?: number[] }).range;
        if (toolsKeyRange) {
          const headLineEnd = lineContentEndAt(current, toolsKeyRange[1]);
          const entryEnd = lineEndAfter(current, vRange[1]);
          const tail = current.slice(entryEnd);
          const hadTrailingNewline = entryEnd > 0 && current[entryEnd - 1] === "\n";
          const hasComment = current.slice(toolsKeyRange[1], headLineEnd).includes("#");
          if (hasComment) {
            const commentIdx = current.indexOf("#", toolsKeyRange[1]);
            const comment = current.slice(commentIdx, headLineEnd);
            current = current.slice(0, toolsKeyRange[0]) + `tools: {} ${comment}${hadTrailingNewline || tail ? eol : ""}` + tail;
          } else {
            current = current.slice(0, toolsKeyRange[0]) + `tools: {}${hadTrailingNewline || tail ? eol : ""}` + tail;
          }
        }
      } else {
        const delStart = lineStartAt(current, kRange[0]);
        const delEnd = lineEndAfter(current, vRange[1]);
        current = current.slice(0, delStart) + current.slice(delEnd);
      }
      removed.push(op.name);
      continue;
    }

    // Insert or Update access
    const newAccess = op.access;
    if (toolPair && isMap(toolPair.value)) {
      const toolMap = toolPair.value;
      const accessPair = toolMap.items.find(p => isPair(p) && scalarKeyName(p.key) === "access");
      if (accessPair && accessPair.value) {
        const vRange = (accessPair.value as { range?: number[] }).range;
        if (vRange) {
          current = current.slice(0, vRange[0]) + newAccess + current.slice(vRange[1]);
          updated.push(op.name);
          continue;
        }
      }
      const tRange = toolMap.range;
      if (tRange) {
        const isFlow = current[tRange[0]] === "{";
        if (isFlow) {
          if (toolMap.items.length === 0) {
            current = current.slice(0, tRange[0]) + `{ access: ${newAccess} }` + current.slice(tRange[1]);
          } else {
            current = current.slice(0, tRange[0] + 1) + ` access: ${newAccess},` + current.slice(tRange[0] + 1);
          }
          updated.push(op.name);
          continue;
        }
        const firstKeyRange = (toolMap.items[0]?.key as { range?: number[] } | undefined)?.range;
        if (firstKeyRange) {
          const indent = leadingIndentOnLine(current, firstKeyRange[0]);
          const insertAt = lineStartAt(current, firstKeyRange[0]);
          current = current.slice(0, insertAt) + `${indent}access: ${newAccess}${eol}` + current.slice(insertAt);
          updated.push(op.name);
          continue;
        }
      }
    }

    // Tool entry does not exist yet in `tools:`
    const yamlKey = formatYamlKey(op.name);
    if (!toolsPair) {
      const needsLeadingEol = current.length > 0 && !current.endsWith("\n");
      const entryBlock = `${needsLeadingEol ? eol : ""}tools:${eol}  ${yamlKey}: { access: ${newAccess} }${eol}`;
      current = current + entryBlock;
      updated.push(op.name);
      continue;
    }

    if (!toolsMap || toolsPair.value === null || (isScalar(toolsPair.value) && toolsPair.value.value === null)) {
      // `tools:` with empty/null value
      const toolsKeyRange = (toolsPair.key as { range?: number[] }).range;
      const anchor = toolsKeyRange ? toolsKeyRange[1] : current.length;
      const lineEnd = lineContentEndAt(current, anchor);
      current = current.slice(0, lineEnd) + `${eol}  ${yamlKey}: { access: ${newAccess} }` + current.slice(lineEnd);
      updated.push(op.name);
      continue;
    }

    const toolsRange = toolsMap.range;
    if (toolsRange && current[toolsRange[0]] === "{") {
      if (toolsMap.items.length === 0) {
        current = current.slice(0, toolsRange[0]) + `${eol}  ${yamlKey}: { access: ${newAccess} }` + current.slice(toolsRange[1]);
      } else {
        const closeBrace = current.lastIndexOf("}", toolsRange[1]);
        const insertAt = closeBrace >= toolsRange[0] ? closeBrace : toolsRange[1] - 1;
        const beforeClose = current.slice(toolsRange[0], insertAt);
        const prefixComma = beforeClose.trimEnd().endsWith(",") || beforeClose.trim() === "{" ? " " : ", ";
        current = current.slice(0, insertAt) + `${prefixComma}${yamlKey}: { access: ${newAccess} } ` + current.slice(insertAt);
      }
      updated.push(op.name);
      continue;
    }

    // Block mapping `tools:` with existing items
    const firstKeyRange = (toolsMap.items[0]?.key as { range?: number[] } | undefined)?.range;
    const indent = firstKeyRange ? leadingIndentOnLine(current, firstKeyRange[0]) : "  ";
    const lastItem = toolsMap.items[toolsMap.items.length - 1];
    const lastValueRange = (lastItem?.value as { range?: number[] } | undefined)?.range;
    const lastKeyRange = (lastItem?.key as { range?: number[] } | undefined)?.range;
    const lastOffset = lastValueRange?.[1] ?? lastKeyRange?.[1] ?? toolsMap.range?.[1] ?? current.length;
    const insertAt = lineContentEndAt(current, lastOffset);
    current = current.slice(0, insertAt) + `${eol}${indent}${yamlKey}: { access: ${newAccess} }` + current.slice(insertAt);
    updated.push(op.name);
  }

  return { nextText: current, updated, removed };
}

function isToolCoveredInPolicy(policy: Policy, toolName: string): boolean {
  if (Object.hasOwn(policy.tools, toolName)) return true;
  return Object.keys(policy.tools).some(key => key.includes("*") && matchesPattern(key, toolName));
}

/**
 * Sync newly discovered user/project tools into `tool.yaml` at session start.
 * Never touches legacy `policy:` files, `temporary`/missing-scope tools, `tools`/`tool_search`,
 * or tools already covered by exact or `*` wildcard rules. Skips quietly on lock contention.
 */
export async function syncNewToolsAtSessionStart(
  agentDir: string,
  cwd: string,
  trusted: boolean,
  state: PolicyState,
  tools: readonly { name: string; sourceInfo?: { scope?: string; source?: string } }[],
): Promise<SyncNewToolsResult> {
  const result: SyncNewToolsResult = { addedGlobal: [], addedProject: [] };
  if (state.error) return result;

  const globalLayer = state.layers.find(l => l.scope === "global");
  const projectLayer = state.layers.find(l => l.scope === "project");
  const defaultAccess: Access = globalLayer?.policy.defaults.access ?? "on-demand";

  const userTools: string[] = [];
  const projectTools: string[] = [];
  for (const tool of tools) {
    if (!tool?.name || tool.name === "tools" || tool.name === "tool_search" || tool.name === "__jeito_rt") continue;
    const scope = tool.sourceInfo?.scope;
    if (scope === "user") userTools.push(tool.name);
    else if (scope === "project" && trusted) projectTools.push(tool.name);
  }

  if (userTools.length && globalLayer && !globalLayer.isSuiteDefault && !globalLayer.policy.isLegacyShape) {
    const globalPath = join(agentDir, "tool.yaml");
    try {
      await withPolicyLock(globalPath, () => {
        let freshText = "";
        try { freshText = readFileSync(globalPath, "utf8"); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
        const freshPolicy = parsePolicyText(freshText);
        if (freshPolicy.isLegacyShape) {
          result.skippedLegacyGlobal = true;
          return;
        }
        const accessToWrite: Access = freshPolicy.defaults.access ?? defaultAccess;
        const missing = [...new Set(userTools)].filter(name => !isToolCoveredInPolicy(freshPolicy, name));
        if (!missing.length) return;
        const { nextText, updated } = applyYamlToolUpdates(
          freshText,
          missing.map(name => ({ name, access: accessToWrite })),
        );
        parsePolicyText(nextText);
        writeFileAtomic(globalPath, nextText);
        result.addedGlobal.push(...updated);
      }, { timeoutMs: 25, retryMs: 5 });
    } catch (error) {
      if (error instanceof PolicyLockContentionError) result.skippedContended = true;
    }
  } else if (userTools.length && globalLayer?.policy.isLegacyShape) {
    result.skippedLegacyGlobal = true;
  }

  if (projectTools.length && trusted && !projectLayer?.policy.isLegacyShape) {
    const projectPath = join(cwd, ".pi", "tool.yaml");
    try {
      await withPolicyLock(projectPath, () => {
        let freshText = "";
        try { freshText = readFileSync(projectPath, "utf8"); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
        const freshProjectPolicy = parsePolicyText(freshText);
        if (freshProjectPolicy.isLegacyShape) {
          result.skippedLegacyProject = true;
          return;
        }
        // Re-check global layer too so project sync doesn't duplicate global coverage.
        let latestGlobal = globalLayer?.policy;
        try {
          const gText = readFileSync(join(agentDir, "tool.yaml"), "utf8");
          latestGlobal = parsePolicyText(gText);
        } catch {}
        const missing = [...new Set(projectTools)].filter(name =>
          !isToolCoveredInPolicy(freshProjectPolicy, name)
          && (!latestGlobal || !isToolCoveredInPolicy(latestGlobal, name)));
        if (!missing.length) return;
        const accessToWrite: Access = latestGlobal?.defaults.access ?? defaultAccess;
        const { nextText, updated } = applyYamlToolUpdates(
          freshText,
          missing.map(name => ({ name, access: accessToWrite })),
        );
        parsePolicyText(nextText);
        writeFileAtomic(projectPath, nextText);
        result.addedProject.push(...updated);
      }, { timeoutMs: 25, retryMs: 5 });
    } catch (error) {
      if (error instanceof PolicyLockContentionError) result.skippedContended = true;
    }
  } else if (projectTools.length && trusted && projectLayer?.policy.isLegacyShape) {
    result.skippedLegacyProject = true;
  }

  return result;
}

/**
 * Concurrency-safe, byte-preserving update/removal of tool access entries in `targetPath`.
 */
export async function saveToolAccessUpdates(
  targetPath: string,
  updates: readonly ToolAccessUpdate[],
  options?: { timeoutMs?: number; retryMs?: number },
): Promise<SavePolicyResult> {
  if (!updates.length) {
    return { ok: true, path: targetPath, updated: [], removed: [] };
  }
  try {
    return await withPolicyLock(targetPath, () => {
      let freshText = "";
      try { freshText = readFileSync(targetPath, "utf8"); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      // Validate fresh bytes before modifying
      parsePolicyText(freshText);
      const { nextText, updated, removed } = applyYamlToolUpdates(freshText, updates);
      if (updated.length || removed.length) {
        parsePolicyText(nextText);
        writeFileAtomic(targetPath, nextText);
      }
      return { ok: true, path: targetPath, updated, removed };
    }, options);
  } catch (error) {
    const message = error instanceof PolicyLockContentionError
      ? error.message
      : "ToolTap policy could not be parsed or validated";
    return { ok: false, path: targetPath, updated: [], removed: [], error: message };
  }
}
