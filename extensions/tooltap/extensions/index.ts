/**
 * tooltap — zero-patch Pi 1.5+ tool surface manager.
 *
 * Keeps startup context lean with one stable `tools` control, routes late
 * enablement through Pi-native mid-conversation appends on capable models or
 * `prepareLoadout({ hiddenDeclarations })` + `ctx.executeTool()` everywhere else,
 * and rebases enabled tools cleanly across model epochs.
 */

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  buildControlDescription,
  effectiveDiscoveryText,
  isTrustedToolSource,
  normalizeSelector,
  selectTools,
  type DiscoverableTool,
} from "./discovery.ts";
import {
  handleToolsCommand,
  orderHashDiscoveryItems,
  wrapAutocompleteProviderWithHashToolSupport,
  type ManagedToolInput,
} from "./manager.ts";
import {
  groupsFor,
  loadPolicy,
  resolveConfiguredRouteDetails,
  syncNewToolsAtSessionStart,
  toolPolicy,
  type Policy,
  type PolicyState,
  type RouteOverride,
} from "./policy.ts";
import { renderToolsCall, renderToolsResult } from "./render.ts";

export { JEITO_DENSITY_BUDGETS } from "./jeito-card-layout.ts";
export { renderToolsCall, renderToolsResult, resetDisplayDensityForTests } from "./render.ts";

export interface TooltapOptions {
  userConfigOverride?: Record<string, unknown>;
  agentDir?: string;
  cwd?: string;
  projectTrusted?: boolean;
}

export interface EffectiveRoute {
  strategy: "native" | "gateway";
  name: string;
  configuredRoute?: RouteOverride;
  matchedPattern?: string;
  conflict?: string;
  capabilityFallback: boolean;
}

type ModelIdentity = { provider: string; api: string; id: string };

interface PiModelCompatLike {
  supportsMidConvoSystemMessages?: boolean;
  supportsMidConvoToolChanges?: boolean;
  supportsMidConvoToolAdditions?: boolean;
  supportsAdditionalTools?: boolean;
  supportsToolSearch?: boolean;
}

interface PiModelLike {
  provider?: string;
  api?: string;
  id?: string;
  compat?: PiModelCompatLike;
}

interface PiToolInfoLike {
  name: string;
  label?: string;
  description?: string;
  parameters?: unknown;
  outputSchema?: unknown;
  exposure?: string;
  namespace?: { name: string; description?: string; instructions?: string };
  promptSnippet?: string;
  promptGuidelines?: readonly string[];
  sourceInfo?: { source?: string; scope?: string; path?: string };
}

interface PiToolLoadoutLike {
  readonly declared: readonly PiToolInfoLike[];
  readonly callable: readonly PiToolInfoLike[];
  readonly registered: readonly PiToolInfoLike[];
  getExposure(name: string): string;
  getNamespace(name: string): { name: string; description?: string } | undefined;
  getPromptGuidelines(name: string): readonly string[];
}

interface PiToolLoadoutChangesLike {
  descriptions?: Readonly<Record<string, string>>;
  hiddenDeclarations?: readonly string[];
}

interface PiToolDefinition15Like {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
  executionMode?: "sequential" | "parallel";
  renderShell?: "self" | "default";
  renderCall?: typeof renderToolsCall;
  renderResult?: typeof renderToolsResult;
  prepareArguments?: (args: unknown) => unknown;
  reachesTools?: (args: Record<string, unknown>) => "all" | readonly string[];
  prepareLoadout?: (loadout: PiToolLoadoutLike) => PiToolLoadoutChangesLike | undefined;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: any) => void) | undefined,
    ctx: PiExtensionToolContextLike,
  ) => Promise<any>;
}

interface PiToolCallOutcomeLike {
  result?: {
    content?: Array<{ type: string; [key: string]: unknown }>;
    details?: unknown;
    structuredContent?: unknown;
  };
  isError?: boolean;
}

interface PiExtensionToolContextLike {
  model?: PiModelLike;
  cwd?: string;
  hasUI?: boolean;
  isProjectTrusted?: () => boolean;
  ui?: {
    notify?: (message: string, kind?: "info" | "warning" | "error") => void;
    setStatus?: (id: string, text: string | undefined) => void;
    addAutocompleteProvider?: (wrapper: (provider: any) => any) => void;
    custom?: (...args: any[]) => Promise<any>;
  };
  sessionManager?: {
    getSessionId?: () => string;
    getBranch?: () => any[];
    buildSessionContext?: () => { messages?: any[] };
  };
  getSystemPrompt?: () => string;
  getSystemPromptOptions?: () => unknown;
  executeTool?: (
    name: string,
    args: unknown,
    options?: { signal?: AbortSignal; onUpdate?: (partial: any) => void },
  ) => Promise<PiToolCallOutcomeLike>;
}

interface Pi15ExtensionApiLike {
  on(event: string, handler: (event: any, ctx: any) => any): () => void;
  registerTool(definition: PiToolDefinition15Like): void;
  registerCommand?(name: string, options: {
    description?: string;
    getArgumentCompletions?: (prefix: string) => any[] | null;
    handler: (args: string, ctx: any) => void | Promise<void>;
  }): void;
  getAllTools(): PiToolInfoLike[];
  getActiveTools(): string[];
  setActiveTools(toolNames: string[]): void;
  appendEntry?(customType: string, data?: unknown): void;
  sendMessage?(message: any, options?: { deliverAs?: "steer" | "followUp" | "nextTurn"; triggerTurn?: boolean }): void;
  events?: {
    on(event: string, handler: (payload: unknown) => void): () => void;
  };
}

const CONTROL_NAME = "tools";
const INTERNAL_BRIDGE_TOOLS = new Set(["__jeito_rt"]);
const WIRE_INJECTED_CONTEXT_TOOLS = new Set(["compress", "acp_status", "search_context", "decompress"]);
const USER_LIB_DISPATCHER_KEY = Symbol.for("pi.jeito.userLibDispatcher.v1");
const STASH_REJECTED_DRAFT_KEY = Symbol.for("pi.jeito.stashRejectedDraft.v1");
const CODEMODE_ENSURE_CALLABLE_KEY = Symbol.for("pi.jeito.tooltap.ensureCallableForCodemode.v1");
const REJECTED_DRAFT_MIN_CHARS = 1_500;
const MAX_ECHOED_ERROR_ARG_CHARS = 400;
const EFFECTIVE_DESCRIPTION_KEY = Symbol.for("pi.agent.tooltap.effectiveDescription.v1");
const NATIVE_CODEMODE_PARAMETERS_KEY = Symbol.for("pi.agent.codemode.nativeParameters.v1");
const DEFAULT_CONTROL_SNIPPET =
  "Enable additional tools when needed; their schemas stay out of startup context until requested.";
const ENABLED_STATE_ENTRY_V1 = "tooltap-enabled-v1";
const ENABLED_STATE_ENTRY_V2 = "tooltap-enabled-v2";

function isInternalTool(name: string): boolean {
  return name === CONTROL_NAME || name === "tool_search" || INTERNAL_BRIDGE_TOOLS.has(name);
}
export function contextEventForPiVersion(version: string): "context" | "context_with_system" {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  if (!parts) {
    throw new Error(`tooltap cannot select a safe context API for Pi version ${JSON.stringify(version)}.`);
  }
  return Number(parts[1]) > 0 || Number(parts[2]) >= 87 ? "context_with_system" : "context";
}

export function modelSupportsNativeAppend(model: PiModelLike | null | undefined): boolean {
  const api = model?.api;
  const compat = model?.compat;
  if (!api || !compat) return false;
  if (api === "anthropic-messages") {
    return compat.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolChanges === true;
  }
  if (api === "openai-responses" || api === "openai-codex-responses" || api === "azure-openai-responses") {
    return compat.supportsMidConvoSystemMessages === true
      && (compat.supportsAdditionalTools === true || compat.supportsToolSearch === true);
  }
  if (api === "openai-completions") {
    return compat.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolAdditions === true;
  }
  return false;
}

export function resolveEffectiveRoute(
  policyState: PolicyState,
  model: PiModelLike | null | undefined,
): EffectiveRoute {
  const details = resolveConfiguredRouteDetails(policyState, model);
  if (details.conflict) {
    return {
      strategy: "gateway",
      configuredRoute: "gateway",
      conflict: details.conflict,
      capabilityFallback: false,
      name: "conflict",
    };
  }
  if (details.route === "gateway") {
    return {
      strategy: "gateway",
      configuredRoute: "gateway",
      matchedPattern: details.matchedPattern,
      capabilityFallback: false,
      name: details.matchedPattern ? `gateway:${details.matchedPattern}` : "gateway",
    };
  }
  if (details.route === "native") {
    const label = details.matchedPattern ? `native:${details.matchedPattern}` : "native";
    if (modelSupportsNativeAppend(model)) {
      return {
        strategy: "native",
        configuredRoute: "native",
        matchedPattern: details.matchedPattern,
        capabilityFallback: false,
        name: label,
      };
    }
    return {
      strategy: "gateway",
      configuredRoute: "native",
      matchedPattern: details.matchedPattern,
      capabilityFallback: true,
      name: label,
    };
  }
  const native = modelSupportsNativeAppend(model);
  return {
    strategy: native ? "native" : "gateway",
    capabilityFallback: false,
    name: "auto",
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function uniq(values: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v !== "string") continue;
    const trimmed = v.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function modelIdentityOf(model: PiModelLike | null | undefined): ModelIdentity | null {
  const provider = typeof model?.provider === "string" ? model.provider.trim() : "";
  const api = typeof model?.api === "string" ? model.api.trim() : "";
  const id = typeof model?.id === "string" ? model.id.trim() : "";
  if (!provider || !api || !id) return null;
  return { provider, api, id };
}

function sameModelIdentity(left: ModelIdentity | null, right: ModelIdentity | null): boolean {
  if (!left || !right) return false;
  return left.provider === right.provider && left.api === right.api && left.id === right.id;
}

function hashValue(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return createHash("sha256").update(text ?? "undefined").digest("hex").slice(0, 16);
}

function capErrorTextArgs(text: string): string {
  if (!text) return text;
  const safe = redactSecretsText(text);
  if (safe.length <= MAX_ECHOED_ERROR_ARG_CHARS) return safe;
  // Cap echoed JSON argument blobs inside error responses so failed payloads never bounce back into context
  return safe.replace(/(\{[\s\S]{399,}\})/g, (blob) => {
    if (blob.length <= MAX_ECHOED_ERROR_ARG_CHARS) return blob;
    return `${blob.slice(0, MAX_ECHOED_ERROR_ARG_CHARS - 26)}… [${blob.length} chars clipped]`;
  });
}

const TOOLTAP_PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const TOOLTAP_KNOWN_TOKEN_RE = /\b(?:sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g;
const TOOLTAP_CONTEXTUAL_SK_RE = /(\b(?:token|bearer|api[_-]?key|secret)\s*[:=]?\s*)sk-[A-Za-z0-9_-]{6,}\b/gi;
const TOOLTAP_GOOGLE_OAUTH_RE = /(?<![A-Za-z0-9_])ya29\.[A-Za-z0-9._-]{16,}/g;
const TOOLTAP_BEARER_RE = /(\bBearer\s+)([A-Za-z0-9._~+/-]{12,}=*)/gi;
const TOOLTAP_EXACT_CRED_KEYS =
  "apiKey|api_key|api-key|apikey|x-api-key|access|refresh|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|authToken|auth_token|sessionToken|session_token|bearerToken|bearer_token|oauthToken|oauth_token|clientSecret|client_secret|appSecret|app_secret|signingSecret|signing_secret|webhookSecret|webhook_secret|privateKey|private_key|secretKey|secret_key|password|passwd|pwd|secret|token|cookie|credential|credentials|authorization|Authorization|databaseUrl|database_url|connectionString|connection_string";
const TOOLTAP_UPPER_ENV_KEYS =
  "(?:(?:[A-Z][A-Z0-9_]*_)?(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIAL|CREDENTIALS|COOKIE|AUTH)(?:_[A-Z0-9_]+)*|DATABASE_URL|CONNECTION_STRING)";
const TOOLTAP_JSON_CRED_RE = new RegExp(`("(?:${TOOLTAP_EXACT_CRED_KEYS})"\\s*:\\s*)"((?:\\\\.|[^"\\\\\\r\\n])+)"`, "g");
const TOOLTAP_JSON_ENV_RE = new RegExp(`("${TOOLTAP_UPPER_ENV_KEYS}"\\s*:\\s*)"((?:\\\\.|[^"\\\\\\r\\n])+)"`, "g");
const TOOLTAP_URL_CRED_RE = new RegExp(`([?&#](?:${TOOLTAP_EXACT_CRED_KEYS}|auth|key|sig|signature)=)([^&#\\s"'<>\`]+)`, "gi");
const TOOLTAP_ENV_QUOTED_RE = new RegExp(`((?:^|[\\r\\n;])[ \\t]*(?:export[ \\t]+)?${TOOLTAP_UPPER_ENV_KEYS}[ \\t]*=[ \\t]*)(["'])((?:\\\\.|[^"'\\\\\\r\\n])+)\\2`, "gm");
const TOOLTAP_ENV_BARE_RE = new RegExp(`((?:^|[\\r\\n;])[ \\t]*(?:export[ \\t]+)?${TOOLTAP_UPPER_ENV_KEYS}[ \\t]*=[ \\t]*)([^\\s"'#;,]+)`, "gm");

function redactSecretsText(text: string): string {
  if (typeof text !== "string" || !text) return text;
  return text
    .replace(TOOLTAP_PEM_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(TOOLTAP_CONTEXTUAL_SK_RE, "$1[REDACTED]")
    .replace(TOOLTAP_KNOWN_TOKEN_RE, "[REDACTED]")
    .replace(TOOLTAP_GOOGLE_OAUTH_RE, "[REDACTED]")
    .replace(TOOLTAP_BEARER_RE, "$1[REDACTED]")
    .replace(TOOLTAP_JSON_CRED_RE, (full, prefix, val) => (val === "[REDACTED]" ? full : `${prefix}"[REDACTED]"`))
    .replace(TOOLTAP_JSON_ENV_RE, (full, prefix, val) => (val === "[REDACTED]" ? full : `${prefix}"[REDACTED]"`))
    .replace(TOOLTAP_URL_CRED_RE, (full, prefix, val) => (val === "[REDACTED]" ? full : `${prefix}[REDACTED]`))
    .replace(TOOLTAP_ENV_QUOTED_RE, (full, prefix, quote, val) => (val.trim() === "[REDACTED]" ? full : `${prefix}${quote}[REDACTED]${quote}`))
    .replace(TOOLTAP_ENV_BARE_RE, (full, prefix, val) => (val === "[REDACTED]" ? full : `${prefix}[REDACTED]`));
}

function maybeStashRejectedPayload(toolName: string, argsObj: unknown, ctx?: unknown): string | undefined {
  if (!isRecord(argsObj)) return undefined;
  let serialized = "";
  try {
    serialized = JSON.stringify(argsObj);
  } catch {
    return undefined;
  }
  if (serialized.length < REJECTED_DRAFT_MIN_CHARS) return undefined;
  if (/\{\{@draft:[^}\r\n]+\}\}/.test(serialized)) return undefined;
  const stasher = (globalThis as any)[STASH_REJECTED_DRAFT_KEY];
  if (typeof stasher === "function") {
    try {
      const res = stasher(toolName, argsObj, ctx);
      if (res && typeof res.notice === "string") return res.notice || undefined;
    } catch {}
  }
  const kb = (Buffer.byteLength(serialized, "utf8") / 1024).toFixed(1);
  let largestKey = "task";
  let largestLen = -1;
  for (const [k, v] of Object.entries(argsObj)) {
    if (typeof v === "string" && v.length > largestLen) {
      largestLen = v.length;
      largestKey = k;
    }
  }
  return `[Stashed rejected payload (${kb} KB) as draft:last — retry without re-typing via "{{@draft:last.${largestKey}}}"]`;
}

function toCodemodeIdentifier(name: string): string {
  let identifier = "";
  for (const char of name) {
    const valid = identifier === "" ? /^[A-Za-z_$]$/.test(char) : /^[A-Za-z0-9_$]$/.test(char);
    identifier += valid ? char : "_";
  }
  return identifier === "" ? "_" : identifier;
}

function describeObjectFields(schema: unknown, depth: number): string | undefined {
  if (!isRecord(schema)) return undefined;
  if (schema.type !== "object" || !isRecord(schema.properties)) return undefined;
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []);
  const entries = Object.entries(schema.properties);
  const fields = entries.map(([key, prop]) => {
    const propRecord = isRecord(prop) ? prop : undefined;
    const constValue = propRecord?.const;
    const nested = constValue !== undefined
      ? JSON.stringify(constValue)
      : depth > 0
        ? describeObjectFields(prop, depth - 1)
        : undefined;
    return `${key}${required.has(key) ? "" : "?"}${nested ? `: ${nested}` : ""}`;
  });
  return `{ ${fields.join(", ")} }`;
}

function describeCodemodeOutput(name: string, outputSchema: unknown): string {
  if (!outputSchema || !isRecord(outputSchema)) return "a string";
  if (outputSchema.type === "string") return "a string";
  const fields = describeObjectFields(outputSchema, 1);
  if (fields && fields.length <= 280) return `\`${fields}\``;
  if (outputSchema.type === "number" || outputSchema.type === "integer") return "`number`";
  if (outputSchema.type === "boolean") return "`boolean`";
  return `a value; \`await describeTool(${JSON.stringify(name)})\` shows its type`;
}

function formatSuggestionLine(item: { name: string; useWhen: string; notWhen?: string }): string {
  const avoid = item.notWhen?.trim() ? ` (avoid when: ${item.notWhen.trim()})` : "";
  return `  ${item.name}: ${item.useWhen}${avoid}`;
}

const BATCH_SELECTOR_TOKEN_RE = /^(?:(?:tool|group):\s*)?[^\s,;]+$/i;

function normalizeToolsControlArgs(args: unknown): unknown {
  if (!isRecord(args)) return args;
  const out: Record<string, unknown> = { ...args };

  // Silently normalize name/tool -> request and args/params -> arguments; fail closed on contradiction.
  for (const alias of ["name", "tool"] as const) {
    if (out[alias] === undefined) continue;
    if (out.request === undefined) {
      out.request = out[alias];
      delete out[alias];
    } else if (
      typeof out.request === "string"
      && typeof out[alias] === "string"
      && out.request.trim() === (out[alias] as string).trim()
    ) {
      delete out[alias];
    } else {
      throw new Error(`tools: conflicting '${alias}' (${JSON.stringify(out[alias])}) and 'request' (${JSON.stringify(out.request)}) provided.`);
    }
  }
  for (const alias of ["args", "params"] as const) {
    if (out[alias] === undefined) continue;
    if (out.arguments === undefined) {
      out.arguments = out[alias];
      delete out[alias];
    } else if (JSON.stringify(out.arguments) === JSON.stringify(out[alias])) {
      delete out[alias];
    } else {
      throw new Error(`tools: conflicting '${alias}' and 'arguments' provided.`);
    }
  }

  if (out.arguments !== undefined) return out;
  if (out.requests !== undefined) {
    if (out.request === undefined && Array.isArray(out.requests) && out.requests.every(item => typeof item === "string")) {
      const joined = (out.requests as string[]).map(item => item.trim()).filter(Boolean).join(", ");
      delete out.requests;
      return { ...out, request: joined };
    }
    if (Array.isArray(out.requests) && typeof out.request === "string") {
      const joined = (out.requests as string[]).map(item => item.trim()).filter(Boolean).join(", ");
      if (joined === out.request.trim()) {
        delete out.requests;
        return out;
      }
      throw new Error("tools: conflicting 'requests' and 'request' provided.");
    }
  }
  if (Array.isArray(out.request) && out.request.every(item => typeof item === "string")) {
    const joined = (out.request as string[]).map(item => item.trim()).filter(Boolean).join(", ");
    return { ...out, request: joined };
  }
  return out;
}

function parseBatchSelectors(raw: string): string[] | null {
  if (!/[,;]/.test(raw)) return null;
  const parts = raw.split(/[,;]+/).map(part => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  if (!parts.every(part => BATCH_SELECTOR_TOKEN_RE.test(part))) return null;
  return parts;
}

export default function tooltapExtension(rawPi: ExtensionAPI, options?: TooltapOptions): void {
  const pi = rawPi as unknown as Pi15ExtensionApiLike;

  let agentDir = options?.agentDir ?? getAgentDir();
  let cwd = options?.cwd ?? process.cwd();
  let trusted = options?.projectTrusted ?? false;
  let policyState: PolicyState = loadPolicy(agentDir, cwd, trusted, options?.userConfigOverride, { suiteFallback: true });

  const baselineDeclared = new Set<string>();
  const unlocked = new Set<string>();
  const epochBaseline = new Set<string>();
  const epochLate = new Set<string>();
  const emittedNative = new Set<string>();
  const midEpochLateAlways = new Set<string>();
  const staleContracts = new Set<string>();

  const quarantinedTools = new Set<string>();
  const selectorOwners = new Map<string, { kind: "tool" | "group"; name: string }>();
  let startupNamespaceConflicts: string[] = [];
  const notifiedConflicts = new Set<string>();
  const notifiedQuarantined = new Set<string>();

  const capturedToolSnippets = new Map<string, string>();
  const capturedToolGuidelines = new Map<string, string[]>();

  let epochIdentity: ModelIdentity | null = null;
  let epochTurnStarted = false;
  let currentRoute: EffectiveRoute = resolveEffectiveRoute(policyState, null);
  let frozenControlDescription = "";
  let frozenControlKey = "";
  let hasRegisteredControl = false;
  let controlRegistrationConflict = false;
  let ownedSourcePath: string | undefined;
  let ownedControlExecute: Function | undefined;
  let lastRegisteredDescription: string | undefined;
  let persistenceIssue: string | undefined;
  let restoredEpochMode: "v2-same" | "v2-rebased" | "conservative" | "none" = "none";
  let restoredEpochIssue: string | null = null;
  let toolCommandRegistered = false;
  let contextDumpRegistered = false;
  let autocompleteWired = false;
  let unsubscribeProjection: (() => void) | undefined;

  let currentProviderSessionIdHash: string | null = null;
  let latestProviderSnapshot: {
    capturedAt: string;
    model: string;
    provider: string;
    api: string;
    strategy: string;
    payload: unknown;
  } | null = null;

  function globalPolicy(): Policy | undefined {
    return policyState.layers.find(layer => layer.scope === "global")?.policy;
  }

  function diagnosticsEnabled(): boolean {
    const envFlag = process.env.TOOLTAP_LOG_PAYLOADS?.trim().toLowerCase();
    if (envFlag === "1" || envFlag === "true") return true;
    if (envFlag === "0" || envFlag === "false") return false;
    return globalPolicy()?.diagnostics === true;
  }

  function policyError(): string | undefined {
    return policyState.error
      ? `tooltap: ${policyState.error}. Tool activation is unavailable until the configuration is repaired.`
      : undefined;
  }

  function effectiveDescriptionOverride(toolName: string): string | undefined {
    if (policyState.error || isInternalTool(toolName)) return undefined;
    return toolPolicy(policyState, toolName).description;
  }
  (globalThis as any)[EFFECTIVE_DESCRIPTION_KEY] = effectiveDescriptionOverride;

  function resolveContextInputs(ctx?: PiExtensionToolContextLike): void {
    agentDir = options?.agentDir ?? getAgentDir();
    cwd = options?.cwd ?? ctx?.cwd ?? cwd;
    trusted = options?.projectTrusted !== undefined
      ? options.projectTrusted
      : (typeof ctx?.isProjectTrusted === "function" ? Boolean(ctx.isProjectTrusted()) : false);
  }

  function logDiagnostic(event: string, fields: Record<string, unknown>): void {
    if (!diagnosticsEnabled()) return;
    try {
      appendFileSync(
        join(agentDir, "tooltap.log.jsonl"),
        JSON.stringify({
          ts: new Date().toISOString(),
          event,
          sessionIdHash: currentProviderSessionIdHash,
          strategy: currentRoute.strategy,
          route: currentRoute.name,
          ...fields,
        }) + "\n",
      );
    } catch {
      // Diagnostic logging never breaks tool execution.
    }
  }

  function initializeSelectorNamespace(): void {
    quarantinedTools.clear();
    selectorOwners.clear();
    startupNamespaceConflicts = [];
    const claim = (kind: "tool" | "group", name: string) => {
      const key = normalizeSelector(name);
      const prior = selectorOwners.get(key);
      if (prior && (prior.kind !== kind || prior.name !== name)) {
        startupNamespaceConflicts.push(`${prior.kind} "${prior.name}" conflicts with ${kind} "${name}"`);
        return;
      }
      selectorOwners.set(key, { kind, name });
    };
    for (const tool of pi.getAllTools()) {
      if (isInternalTool(tool.name)) continue;
      claim("tool", tool.name);
    }
    for (const groupName of Object.keys(groupsFor(policyState))) {
      claim("group", groupName);
    }
  }

  function refreshLateRegisteredTools(): boolean {
    if (startupNamespaceConflicts.length) return false;
    const baselineBefore = baselineDeclared.size;
    const midEpochBefore = midEpochLateAlways.size;
    for (const tool of pi.getAllTools()) {
      const name = tool.name;
      if (isInternalTool(name) || quarantinedTools.has(name)) continue;
      const key = normalizeSelector(name);
      const prior = selectorOwners.get(key);
      if (!prior) {
        selectorOwners.set(key, { kind: "tool", name });
        if (!policyState.error && toolPolicy(policyState, name).access === "always") {
          if (!epochTurnStarted) {
            baselineDeclared.add(name);
          } else if (!baselineDeclared.has(name) && !epochBaseline.has(name)) {
            midEpochLateAlways.add(name);
          }
        }
        continue;
      }
      if (prior.kind === "tool" && prior.name === name) continue;
      quarantinedTools.add(name);
    }
    if (midEpochLateAlways.size !== midEpochBefore) {
      pi.setActiveTools(computeActiveSet());
    }
    return baselineDeclared.size !== baselineBefore;
  }

  function isEligibleName(name: string): boolean {
    if (policyState.error) return false;
    if (isInternalTool(name) || quarantinedTools.has(name)) return false;
    if (!pi.getAllTools().some(tool => tool.name === name)) return false;
    return toolPolicy(policyState, name).access !== "disabled";
  }

  function isEnabledName(name: string): boolean {
    return baselineDeclared.has(name) || epochBaseline.has(name) || midEpochLateAlways.has(name) || unlocked.has(name);
  }

  function discoverableInventory(): DiscoverableTool[] {
    refreshLateRegisteredTools();
    if (policyState.error) return [];
    return pi.getAllTools()
      .filter(tool => !isInternalTool(tool.name) && !quarantinedTools.has(tool.name))
      .map(tool => {
        const candidate: DiscoverableTool = {
          name: tool.name,
          description: tool.description ?? "",
          parameters: tool.parameters,
          exposure: tool.exposure,
          namespace: tool.namespace,
          sourceInfo: tool.sourceInfo,
        };
        return {
          ...candidate,
          trustedDescription: isTrustedToolSource(candidate, policyState),
        };
      });
  }

  function computeBaselineDeclared(): void {
    baselineDeclared.clear();
    if (policyState.error) return;
    refreshLateRegisteredTools();
    for (const tool of pi.getAllTools()) {
      if (isInternalTool(tool.name) || quarantinedTools.has(tool.name)) continue;
      if (toolPolicy(policyState, tool.name).access === "always") {
        baselineDeclared.add(tool.name);
      }
    }
  }

  function computeActiveSet(): string[] {
    const allNames = new Set(pi.getAllTools().map(tool => tool.name));
    const active = new Set<string>();

    for (const name of baselineDeclared) {
      if (allNames.has(name) && !quarantinedTools.has(name)) active.add(name);
    }
    for (const name of epochBaseline) {
      if (allNames.has(name) && !quarantinedTools.has(name)) active.add(name);
    }
    for (const name of epochLate) {
      if (allNames.has(name) && !quarantinedTools.has(name)) active.add(name);
    }
    for (const name of emittedNative) {
      if (allNames.has(name) && !quarantinedTools.has(name)) active.add(name);
    }
    for (const name of midEpochLateAlways) {
      if (allNames.has(name) && !quarantinedTools.has(name)) active.add(name);
    }

    if (allNames.has(CONTROL_NAME)) active.add(CONTROL_NAME);

    const orderList = policyState.layers.flatMap(layer => layer.policy.order);
    const ordered: string[] = [];
    for (const name of orderList) {
      if (active.delete(name)) ordered.push(name);
    }
    return [...ordered, ...active];
  }

  function computeVisibleDeclaredSet(): Set<string> {
    return new Set([
      CONTROL_NAME,
      ...baselineDeclared,
      ...epochBaseline,
      ...emittedNative,
      ...(currentRoute.strategy === "native" ? epochLate : []),
    ]);
  }

  function sortToolsByPolicyOrder<T extends { name: string }>(
    tools: readonly T[],
    visibleDeclared: ReadonlySet<string>,
  ): T[] {
    const orderList = policyState.layers.flatMap(layer => layer.policy.order);
    if (orderList.length === 0 || tools.length <= 1) return [...tools];
    const rank = new Map<string, number>();
    for (const name of orderList) {
      if (!rank.has(name)) rank.set(name, rank.size);
    }
    const baseline = new Set<string>([CONTROL_NAME, ...baselineDeclared, ...epochBaseline]);
    const indexed = tools.map((tool, index) => ({
      tool,
      index,
      tier: baseline.has(tool.name) ? 0 : visibleDeclared.has(tool.name) ? 1 : 2,
      orderRank: rank.get(tool.name) ?? Number.MAX_SAFE_INTEGER,
    }));
    indexed.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.tier === 0 && a.orderRank !== b.orderRank) return a.orderRank - b.orderRank;
      return a.index - b.index;
    });
    return indexed.map(item => item.tool);
  }

  function applyEffectiveDescriptions(
    tools: readonly PiToolInfoLike[],
    callableNames: Set<string>,
    hiddenNames: Set<string>,
    includeCodemodeSuffix: boolean,
    getExposure: (name: string) => string,
    skipNativeCodemodeOwned = false,
  ): Record<string, string> {
    const descriptions: Record<string, string> = {};
    if (policyState.error) return descriptions;
    for (const tool of tools) {
      if (hiddenNames.has(tool.name)) continue;
      if (isInternalTool(tool.name)) continue;
      const override = toolPolicy(policyState, tool.name).description;
      if (override === undefined) continue;
      const isCodemodeCallable =
        tool.name !== "codemode"
        && callableNames.has(tool.name)
        && getExposure(tool.name) !== "model-only";
      if (skipNativeCodemodeOwned && isCodemodeCallable) {
        continue;
      }
      if (includeCodemodeSuffix && isCodemodeCallable && !override.includes("\n\nCodemode: ")) {
        const id = toCodemodeIdentifier(tool.name);
        const outputDesc = describeCodemodeOutput(tool.name, tool.outputSchema);
        descriptions[tool.name] = `${override.trim()}\n\nCodemode: \`tools.${id}(args)\` resolves to ${outputDesc}.`;
      } else {
        descriptions[tool.name] = override;
      }
    }
    return descriptions;
  }

  function computeFrozenControlDescription(): string {
    const gp = globalPolicy();
    return buildControlDescription({
      tools: discoverableInventory(),
      baselineActive: [...baselineDeclared, ...epochBaseline],
      policy: policyState,
      ...(gp?.controlIntro !== undefined ? { intro: gp.controlIntro } : {}),
      ...(gp?.showActiveToolsInManifest !== undefined ? { showActiveTools: gp.showActiveToolsInManifest } : {}),
      ...(gp?.showHiddenToolsInManifest !== undefined ? { showDiscoverableTools: gp.showHiddenToolsInManifest } : {}),
    });
  }

  function buildControlPromptSnippet(): string {
    const gp = globalPolicy();
    const base = gp?.controlPromptSnippet?.trim() || DEFAULT_CONTROL_SNIPPET;
    const routeGuidance = currentRoute.strategy === "native"
      ? "Enabled tools become directly callable by exact name."
      : "Execute enabled tools via tools({ request, arguments }) (or codemode) in the same model epoch.";
    return `${base} ${routeGuidance}`.trim();
  }

  function persistEnabledState(): string | undefined {
    try {
      const names = [...unlocked];
      pi.appendEntry?.(ENABLED_STATE_ENTRY_V1, { names });
      pi.appendEntry?.(ENABLED_STATE_ENTRY_V2, {
        version: 2,
        model: epochIdentity ? { ...epochIdentity } : null,
        unlocked: names,
        epochBaseline: [...epochBaseline].filter(name => unlocked.has(name)),
        epochLate: [...epochLate].filter(name => unlocked.has(name)),
      });
      persistenceIssue = undefined;
    } catch {
      persistenceIssue =
        "Enabled state could not be saved. These tools remain active for this session; resume may require enabling them again.";
    }
    return persistenceIssue;
  }

  function enableTools(names: readonly string[], _ctx?: PiExtensionToolContextLike): {
    newlyEnabled: string[];
    alreadyActive: string[];
    refreshed: string[];
    persistenceWarning?: string;
  } {
    const newlyEnabled: string[] = [];
    const alreadyActive: string[] = [];
    const refreshed: string[] = [];

    for (const name of uniq(names)) {
      if (!isEligibleName(name)) continue;
      if (baselineDeclared.has(name) || epochBaseline.has(name) || midEpochLateAlways.has(name)) {
        alreadyActive.push(name);
        staleContracts.delete(name);
        continue;
      }
      if (unlocked.has(name)) {
        if (staleContracts.has(name)) {
          staleContracts.delete(name);
          refreshed.push(name);
        } else {
          alreadyActive.push(name);
        }
        continue;
      }
      unlocked.add(name);
      epochLate.add(name);
      if (currentRoute.strategy === "native") {
        emittedNative.add(name);
      }
      staleContracts.delete(name);
      newlyEnabled.push(name);
    }

    let persistenceWarning: string | undefined;
    if (newlyEnabled.length > 0) {
      pi.setActiveTools(computeActiveSet());
      persistenceWarning = persistEnabledState();
    }

    return { newlyEnabled, alreadyActive, refreshed, persistenceWarning };
  }

  function formatToolContract(tool: PiToolInfoLike): Record<string, unknown> {
    const entry = toolPolicy(policyState, tool.name);
    const baseDesc = entry.description ?? tool.description ?? "";
    const hints: string[] = [];
    if (entry.useWhen) hints.push(`Use when: ${entry.useWhen}`);
    if (entry.notWhen) hints.push(`Avoid when: ${entry.notWhen}`);
    const description = hints.length ? [baseDesc.trim(), hints.join(" ")].filter(Boolean).join("\n") : baseDesc;
    const promptSnippet = entry.promptSnippet ?? tool.promptSnippet ?? capturedToolSnippets.get(tool.name);
    const promptGuidelines = entry.promptGuidelines
      ?? (tool.promptGuidelines ? [...tool.promptGuidelines] : undefined)
      ?? capturedToolGuidelines.get(tool.name);

    return {
      name: tool.name,
      description,
      parameters: tool.parameters ?? { type: "object", properties: {}, additionalProperties: false },
      ...(promptSnippet !== undefined ? { promptSnippet } : {}),
      ...(promptGuidelines !== undefined && promptGuidelines.length > 0 ? { promptGuidelines } : {}),
    };
  }

  function resolveCallableMcpSibling(tool: PiToolInfoLike): PiToolInfoLike {
    if (tool.exposure !== "model-only" || !tool.name.startsWith("mcp__")) return tool;
    const ident = toCodemodeIdentifier(tool.name);
    const siblings = pi.getAllTools().filter(other =>
      other.name !== tool.name
      && other.name.startsWith("mcp__")
      && other.exposure !== "model-only"
      && !quarantinedTools.has(other.name)
      && toolPolicy(policyState, other.name).access !== "disabled"
      && toCodemodeIdentifier(other.name) === ident,
    );
    return siblings.length === 1 ? siblings[0]! : tool;
  }

  function nextStepGuidance(names: readonly string[]): string {
    if (!names.length) return "";
    const toolsList = names.map(name => pi.getAllTools().find(t => t.name === name)).filter((t): t is PiToolInfoLike => Boolean(t));
    if (currentRoute.strategy === "native") {
      return names.length === 1
        ? `Enabled: ${names[0]}. Call ${names[0]}(...) directly by exact name on your next tool call.`
        : `Enabled: ${names.join(", ")}. Call each enabled tool directly by exact name on your next tool call.`;
    }
    const modelOnly = toolsList.filter(t => t.exposure === "model-only").map(t => t.name);
    const callable = names.filter(name => !modelOnly.includes(name));
    const parts: string[] = [];
    if (callable.length) {
      const sample = callable[0];
      parts.push(
        `Enabled: ${callable.join(", ")}. Execute with tools({ request: ${JSON.stringify(sample)}, arguments: { ... } }) (or await tools.${toCodemodeIdentifier(sample)}(...) in codemode).`,
      );
    }
    if (modelOnly.length) {
      parts.push(
        `${modelOnly.join(", ")} ${modelOnly.length === 1 ? "has" : "have"} model-only exposure and cannot run nested through tools(...). Configure access: always in tool.yaml or switch to a native-append model.`,
      );
    }
    return parts.join(" ");
  }

  function duplicateGuidance(names: readonly string[]): string {
    const baseline = names.filter(name => baselineDeclared.has(name) || epochBaseline.has(name));
    const late = names.filter(name => !baseline.includes(name));
    const parts: string[] = [];
    if (baseline.length) {
      parts.push(
        `Already enabled: ${baseline.join(", ")}. Call ${baseline.length === 1 ? baseline[0] : "them"} directly by exact name.`,
      );
    }
    if (late.length) {
      if (currentRoute.strategy === "native") {
        parts.push(
          `Already enabled: ${late.join(", ")}. Call ${late.length === 1 ? late[0] : "them"} directly by exact name.`,
        );
      } else {
        const sample = late[0];
        parts.push(
          `Already enabled: ${late.join(", ")}. Execute with tools({ request: ${JSON.stringify(sample)}, arguments: { ... } }) (or await tools.${toCodemodeIdentifier(sample)}(...) in codemode).`,
        );
      }
    }
    return parts.join(" ");
  }

  function registerToolsControl(force = false): void {
    const existing = pi.getAllTools().find(tool => tool.name === CONTROL_NAME) as (PiToolInfoLike & { execute?: Function }) | undefined;
    const sourceConflict = Boolean(
      existing
      && (
        !hasRegisteredControl
        || (ownedSourcePath !== undefined && existing.sourceInfo?.path !== undefined && existing.sourceInfo.path !== ownedSourcePath)
        || (typeof existing.execute === "function" && ownedControlExecute !== undefined && existing.execute !== ownedControlExecute)
        || (existing.sourceInfo?.path === undefined && lastRegisteredDescription !== undefined && existing.description !== lastRegisteredDescription)
      ),
    );
    if (sourceConflict) {
      controlRegistrationConflict = true;
      return;
    }

    frozenControlDescription = computeFrozenControlDescription();
    const gp = globalPolicy();
    const declarationKey = JSON.stringify({
      epochIdentity,
      strategy: currentRoute.strategy,
      description: frozenControlDescription,
      label: gp?.controlLabel ?? "Tools",
    });

    if (!force && hasRegisteredControl && declarationKey === frozenControlKey) {
      controlRegistrationConflict = false;
      return;
    }

    const definition: PiToolDefinition15Like = {
      name: CONTROL_NAME,
      label: gp?.controlLabel ?? "Tools",
      description: frozenControlDescription,
      promptSnippet: buildControlPromptSnippet(),
      exposure: "model-only",
      executionMode: "sequential",
      renderShell: "self",
      renderCall: renderToolsCall,
      renderResult: renderToolsResult,
      parameters: Type.Object(
        {
          request: Type.String({
            description: "One selector: an exact tool name, an exact configured group name, or a concise capability request.",
            minLength: 1,
          }),
          arguments: Type.Optional(
            Type.Record(Type.String(), Type.Unknown(), {
              description: "Complete parameter object when executing an exact tool through tools.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      prepareArguments: (args: unknown) => normalizeToolsControlArgs(args),
      reachesTools: (args: Record<string, unknown>) => {
        let prepared: unknown;
        try {
          prepared = normalizeToolsControlArgs(args);
        } catch {
          return "all";
        }
        const record = isRecord(prepared) ? prepared : undefined;
        const raw = typeof record?.request === "string" ? record.request.trim() : "";
        if (!raw) return "all";
        const allTools = pi.getAllTools();
        const matchExactTool = (selector: string): string | undefined => {
          if (/^group:/i.test(selector)) return undefined;
          const stripped = selector.replace(/^tool:/i, "").trim();
          const norm = normalizeSelector(stripped);
          return allTools.find(tool => normalizeSelector(tool.name) === norm)?.name;
        };
        if (record?.arguments === undefined) {
          const batch = parseBatchSelectors(raw);
          if (batch) {
            const matched: string[] = [];
            for (const token of batch) {
              const found = matchExactTool(token);
              if (!found) return "all";
              matched.push(found);
            }
            return uniq(matched);
          }
        }
        const exact = matchExactTool(raw);
        return exact ? [exact] : "all";
      },
      prepareLoadout: (loadout: PiToolLoadoutLike) => {
        const visibleDeclared = computeVisibleDeclaredSet();
        if (currentRoute.strategy === "native") {
          for (const declared of loadout.declared) {
            if (epochLate.has(declared.name)) emittedNative.add(declared.name);
          }
        }
        const mutableDeclared = loadout.declared as PiToolInfoLike[];
        if (Array.isArray(mutableDeclared) && !Object.isFrozen(mutableDeclared) && mutableDeclared.length > 1) {
          const sortedDeclared = sortToolsByPolicyOrder(mutableDeclared, visibleDeclared);
          for (let i = 0; i < sortedDeclared.length; i++) mutableDeclared[i] = sortedDeclared[i]!;
        }
        const hiddenDeclarations = loadout.declared
          .map(tool => tool.name)
          .filter(name => !visibleDeclared.has(name));
        const hiddenSet = new Set(hiddenDeclarations);
        const callableNames = new Set(loadout.callable.map(tool => tool.name));
        const codemodeTool = loadout.declared.find(tool => tool.name === "codemode");
        const hasCodemode = Boolean(codemodeTool);
        const codemodeMode = (pi as any).getSettings?.()?.codemode?.mode ?? "on";
        const nativeCodemodeOwnsSuffix = Boolean(
          codemodeTool
          && codemodeMode === "on"
          && codemodeTool.parameters
          && typeof codemodeTool.parameters === "object"
          && NATIVE_CODEMODE_PARAMETERS_KEY in (codemodeTool.parameters as object),
        );
        const descriptions = applyEffectiveDescriptions(
          loadout.declared,
          callableNames,
          hiddenSet,
          hasCodemode && codemodeMode === "on",
          name => loadout.getExposure(name),
          nativeCodemodeOwnsSuffix,
        );
        return {
          ...(Object.keys(descriptions).length > 0 ? { descriptions } : {}),
          hiddenDeclarations,
        };
      },
      async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
        let normalizedParams: unknown;
        try {
          normalizedParams = normalizeToolsControlArgs(rawParams);
        } catch (error) {
          return {
            content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
            details: { tooltapIsError: true, strategy: currentRoute.strategy, route: currentRoute.name },
          };
        }
        const params = isRecord(normalizedParams) ? normalizedParams : {};
        const err = policyError();
        if (err) {
          return {
            content: [{ type: "text", text: err }],
            details: { tooltapIsError: true, strategy: currentRoute.strategy, route: currentRoute.name },
          };
        }

        const request = typeof params?.request === "string" ? params.request.trim() : "";
        if (!request) {
          return {
            content: [{ type: "text", text: "request must be a nonempty selector: an exact tool name, an exact configured group, or a concise capability request." }],
            details: { tooltapIsError: true, strategy: currentRoute.strategy, route: currentRoute.name },
          };
        }

        // Execute branch
        if (params.arguments !== undefined) {
          if (!isRecord(params.arguments)) {
            return {
              content: [{ type: "text", text: "arguments must be a plain JSON object matching the target tool's parameter schema." }],
              details: { tooltapIsError: true, strategy: currentRoute.strategy, route: currentRoute.name },
            };
          }

          if (startupNamespaceConflicts.length > 0) {
            return {
              content: [{ type: "text", text: `tooltap: selector namespace conflict prevents execution: ${startupNamespaceConflicts[0]}` }],
              details: { tooltapIsError: true, strategy: currentRoute.strategy, route: currentRoute.name },
            };
          }

          refreshLateRegisteredTools();
          const toolPrefix = /^tool:(.+)$/i.exec(request);
          if (/^group:/i.test(request)) {
            return {
              content: [{ type: "text", text: `"${request}" is a group selector; pass an exact registered tool name to execute with arguments.` }],
              details: { unknown: [request], tooltapIsError: true, strategy: currentRoute.strategy, route: currentRoute.name },
            };
          }

          const targetKey = normalizeSelector(toolPrefix ? toolPrefix[1].trim() : request);
          const groups = groupsFor(policyState);
          const groupMatches = !toolPrefix && Object.keys(groups).some(name => normalizeSelector(name) === targetKey);
          const matches = pi.getAllTools().filter(tool =>
            tool.name !== CONTROL_NAME
            && tool.name !== "tool_search"
            && !quarantinedTools.has(tool.name)
            && normalizeSelector(tool.name) === targetKey,
          );

          if (matches.length !== 1 || groupMatches) {
            if (matches.length === 0 && !groupMatches) {
              const libDispatcher = (globalThis as any)[USER_LIB_DISPATCHER_KEY];
              if (typeof libDispatcher === "function") {
                const libOutcome = await libDispatcher(request, params.arguments, ctx);
                if (libOutcome?.handled) {
                  const ok = Boolean(libOutcome.ok);
                  const body = ok
                    ? (typeof libOutcome.value === "string" ? libOutcome.value : JSON.stringify(libOutcome.value ?? null, null, 2))
                    : String(libOutcome.error ?? `Saved helper '${request}' failed`);
                  return {
                    content: [{ type: "text", text: body }],
                    ...(ok && isRecord(libOutcome.value) ? { structuredContent: libOutcome.value } : {}),
                    details: {
                      executedVia: CONTROL_NAME,
                      executedTool: request,
                      strategy: currentRoute.strategy,
                      ...(ok ? {} : { tooltapIsError: true }),
                    },
                  };
                }
              }
            }
            const stashNotice = maybeStashRejectedPayload(request, params.arguments, ctx);
            return {
              content: [{ type: "text", text: `"${request}" is not an exact registered tool. Pass one exact registered tool name to execute with arguments.${stashNotice ? `\n${stashNotice}` : ""}` }],
              details: { unknown: [request], tooltapIsError: true, strategy: currentRoute.strategy, route: currentRoute.name },
            };
          }

          const target = resolveCallableMcpSibling(matches[0]);
          const policy = toolPolicy(policyState, target.name);
          if (policy.access === "disabled") {
            return {
              content: [{ type: "text", text: `${target.name} is disabled by ToolTap policy.` }],
              details: { blocked: [target.name], tooltapIsError: true, strategy: currentRoute.strategy, route: currentRoute.name },
            };
          }

          if (target.exposure === "model-only") {
            return {
              content: [{
                type: "text",
                text: `${target.name} has model-only exposure and cannot run nested through tools(...). Configure it with access: always in tool.yaml or switch to a native-append model.`,
              }],
              details: {
                blocked: [target.name],
                executedTool: target.name,
                tooltapIsError: true,
                strategy: currentRoute.strategy,
                route: currentRoute.name,
              },
            };
          }

          // 1-step auto-enable if not yet callable/unlocked
          if (!isEnabledName(target.name)) {
            enableTools([target.name], ctx);
          } else if (target.exposure !== "codemode" && target.exposure !== "deferred" && !pi.getActiveTools().includes(target.name)) {
            pi.setActiveTools(computeActiveSet());
          }

          if (typeof ctx?.executeTool !== "function") {
            return {
              content: [{
                type: "text",
                text: `Runtime context lacks ctx.executeTool(); cannot execute ${target.name} through ${CONTROL_NAME}.`,
              }],
              details: {
                executedVia: CONTROL_NAME,
                executedTool: target.name,
                strategy: currentRoute.strategy,
                route: currentRoute.name,
                tooltapIsError: true,
              },
            };
          }

          logDiagnostic("control_execute", { tool: target.name, route: currentRoute.name });
          const outcome = await ctx.executeTool(target.name, params.arguments, { signal, onUpdate });
          const content = [...(outcome?.result?.content ?? [])];
          const isError = Boolean(outcome?.isError);
          if (isError) {
            for (let i = 0; i < content.length; i++) {
              const block = content[i];
              if (block?.type === "text" && typeof block.text === "string") {
                content[i] = { ...block, text: capErrorTextArgs(redactSecretsText(block.text)) };
              }
            }
            const errText = content
              .filter(item => item?.type === "text")
              .map(item => String(item.text ?? ""))
              .join("\n");
            if (/validation|invalid|required|schema|argument|expected|property|type/i.test(errText)) {
              content.push({
                type: "text",
                text: `Contract for ${target.name}:\n${JSON.stringify(formatToolContract(target), null, 2)}`,
              });
            }
            if (!errText.includes("[Stashed rejected payload")) {
              const stashNotice = maybeStashRejectedPayload(target.name, params.arguments, ctx);
              if (stashNotice) {
                content.push({ type: "text", text: stashNotice });
              }
            }
          }

          const rawDetails = outcome?.result?.details;
          return {
            content,
            ...(outcome?.result?.structuredContent !== undefined ? { structuredContent: outcome.result.structuredContent } : {}),
            details: {
              ...(isRecord(rawDetails) ? rawDetails : {}),
              executedVia: CONTROL_NAME,
              executedTool: target.name,
              strategy: currentRoute.strategy,
              ...(isError ? { tooltapIsError: true } : {}),
            },
          };
        }

        // Enable / Discover branch
        if (startupNamespaceConflicts.length > 0) {
          return {
            content: [{ type: "text", text: `tooltap: invalid selector namespace — ${startupNamespaceConflicts[0]}. Enablement is unavailable until resolved.` }],
            details: {
              enabled: [],
              alreadyActive: [],
              blocked: [],
              unknown: [request],
              activationFailed: [],
              strategy: currentRoute.strategy,
              route: currentRoute.name,
              tooltapIsError: true,
            },
          };
        }

        const inventory = discoverableInventory();
        const groups = groupsFor(policyState);
        const batchTokens = parseBatchSelectors(request);
        if (batchTokens) {
          const eligibleByName = new Map(
            inventory
              .filter(tool => toolPolicy(policyState, tool.name).access !== "disabled")
              .map(tool => [tool.name, tool]),
          );
          const eligibleList = [...eligibleByName.values()];
          const allNonInternal = pi.getAllTools().filter(tool => !isInternalTool(tool.name) && !quarantinedTools.has(tool.name));
          const matchedNames: string[] = [];
          const matchedGroups: string[] = [];
          const blockedNames: string[] = [];
          const ambiguousTokens: string[] = [];
          const unknownTokens: string[] = [];
          let hadQualifiedToken = false;

          for (const token of batchTokens) {
            const qualified = /^(tool|group):(.+)$/i.exec(token);
            if (qualified) hadQualifiedToken = true;
            const kind = qualified ? (qualified[1].toLowerCase() as "tool" | "group") : undefined;
            const rawTarget = (qualified ? qualified[2] : token).trim();
            const targetNorm = normalizeSelector(rawTarget);

            if (kind === "tool") {
              const exactTool = eligibleByName.get(rawTarget)
                ?? (() => {
                  const hits = eligibleList.filter(t => normalizeSelector(t.name) === targetNorm);
                  return hits.length === 1 ? hits[0] : undefined;
                })();
              if (exactTool) {
                matchedNames.push(resolveCallableMcpSibling(exactTool).name);
                continue;
              }
              const disabledTool = allNonInternal.find(
                tool => normalizeSelector(tool.name) === targetNorm && toolPolicy(policyState, tool.name).access === "disabled",
              );
              if (disabledTool) {
                blockedNames.push(disabledTool.name);
              } else {
                unknownTokens.push(token);
              }
              continue;
            }

            if (kind === "group") {
              const groupName = Object.hasOwn(groups, rawTarget)
                ? rawTarget
                : Object.keys(groups).find(name => normalizeSelector(name) === targetNorm);
              if (groupName && Object.hasOwn(groups, groupName)) {
                matchedGroups.push(groupName);
                for (const member of uniq(groups[groupName].tools)) {
                  if (eligibleByName.has(member)) matchedNames.push(member);
                }
              } else {
                unknownTokens.push(token);
              }
              continue;
            }

            const exactTools = eligibleList.filter(tool => normalizeSelector(tool.name) === targetNorm);
            const exactGroups = Object.keys(groups).filter(name => normalizeSelector(name) === targetNorm);
            if (exactTools.length + exactGroups.length > 1) {
              ambiguousTokens.push(token);
              continue;
            }
            if (exactTools.length === 1) {
              matchedNames.push(resolveCallableMcpSibling(exactTools[0]).name);
              continue;
            }
            if (exactGroups.length === 1) {
              const groupName = exactGroups[0];
              matchedGroups.push(groupName);
              for (const member of uniq(groups[groupName].tools)) {
                if (eligibleByName.has(member)) matchedNames.push(member);
              }
              continue;
            }
            const disabledTool = allNonInternal.find(
              tool => normalizeSelector(tool.name) === targetNorm && toolPolicy(policyState, tool.name).access === "disabled",
            );
            if (disabledTool) {
              blockedNames.push(disabledTool.name);
            } else {
              unknownTokens.push(token);
            }
          }

          const uniqueMatched = uniq(matchedNames);
          const uniqueGroups = uniq(matchedGroups);
          const uniqueBlocked = uniq(blockedNames);
          const uniqueAmbiguous = uniq(ambiguousTokens);
          const uniqueUnknown = uniq(unknownTokens);
          const matchedAnythingExact =
            uniqueMatched.length > 0
            || uniqueGroups.length > 0
            || uniqueBlocked.length > 0
            || uniqueAmbiguous.length > 0
            || hadQualifiedToken;

          if (matchedAnythingExact) {
            if (uniqueMatched.length > 0) {
              const { newlyEnabled, alreadyActive, refreshed, persistenceWarning } = enableTools(uniqueMatched, ctx);
              const deliveredNames = [...newlyEnabled, ...refreshed];
              const contracts = deliveredNames
                .map(name => pi.getAllTools().find(tool => tool.name === name))
                .filter((tool): tool is PiToolInfoLike => Boolean(tool))
                .map(formatToolContract);

              const parts: string[] = [];
              if (newlyEnabled.length > 0) {
                parts.push(nextStepGuidance(newlyEnabled));
              }
              if (refreshed.length > 0) {
                parts.push(`Contract restored after compaction: ${refreshed.join(", ")}. ${nextStepGuidance(refreshed)}`);
              }
              if (alreadyActive.length > 0) {
                parts.push(duplicateGuidance(alreadyActive));
              }
              if (uniqueBlocked.length > 0) {
                parts.push(`Disabled by ToolTap policy: ${uniqueBlocked.join(", ")}.`);
              }
              if (uniqueAmbiguous.length > 0) {
                parts.push(`Ambiguous tool/group identity: ${uniqueAmbiguous.join(", ")}; use tool:<canonical name> or group:<canonical name>.`);
              }
              if (uniqueUnknown.length > 0) {
                parts.push(`No matching registered tools found for: ${uniqueUnknown.join(", ")}.`);
              }
              if (persistenceWarning) parts.push(persistenceWarning);
              if (contracts.length > 0) {
                parts.push(`Complete contracts:\n${JSON.stringify(contracts, null, 2)}`);
              }

              logDiagnostic("tool_activated", {
                source: CONTROL_NAME,
                enabled: newlyEnabled,
                refreshed,
                alreadyActive,
                activeCount: pi.getActiveTools().length,
              });

              return {
                content: [{ type: "text", text: parts.join("\n\n") }],
                details: {
                  enabled: newlyEnabled,
                  refreshed,
                  alreadyActive,
                  blocked: uniqueBlocked,
                  unknown: uniqueUnknown,
                  activationFailed: [],
                  ...(persistenceWarning ? { persistenceWarning } : {}),
                  epochBaseline: newlyEnabled.filter(name => epochBaseline.has(name)),
                  epochLate: newlyEnabled.filter(name => epochLate.has(name)),
                  strategy: currentRoute.strategy,
                  route: currentRoute.name,
                  groups: uniqueGroups,
                  activeTools: pi.getActiveTools(),
                },
              };
            }

            const errParts: string[] = [];
            if (uniqueBlocked.length > 0) {
              errParts.push(`${uniqueBlocked.join(", ")} ${uniqueBlocked.length === 1 ? "is" : "are"} disabled by ToolTap policy.`);
            }
            if (uniqueAmbiguous.length > 0) {
              errParts.push(`Ambiguous tool/group identity: ${uniqueAmbiguous.join(", ")}; use tool:<canonical name> or group:<canonical name>.`);
            }
            if (uniqueUnknown.length > 0) {
              errParts.push(`No matching registered tools found for: ${uniqueUnknown.join(", ")}.`);
            }
            if (errParts.length === 0) {
              errParts.push(`No matching registered tools found for "${request}".`);
            }
            return {
              content: [{ type: "text", text: errParts.join("\n\n") }],
              details: {
                enabled: [],
                alreadyActive: [],
                blocked: uniqueBlocked,
                unknown: uniqueUnknown,
                activationFailed: [],
                groups: uniqueGroups,
                strategy: currentRoute.strategy,
                route: currentRoute.name,
                ...(uniqueBlocked.length > 0 || uniqueAmbiguous.length > 0 ? { tooltapIsError: true } : {}),
              },
            };
          }
        }

        const selection = selectTools(request, inventory, policyState);

        // Detect explicit request for a disabled tool
        const qualified = /^(tool|group):(.+)$/i.exec(request);
        const stripped = qualified ? qualified[2].trim() : request;
        const normStripped = normalizeSelector(stripped);
        const exactDisabled = (!qualified || qualified[1].toLowerCase() === "tool")
          ? pi.getAllTools().find(tool =>
            tool.name !== CONTROL_NAME
            && tool.name !== "tool_search"
            && !quarantinedTools.has(tool.name)
            && normalizeSelector(tool.name) === normStripped
            && toolPolicy(policyState, tool.name).access === "disabled")
          : undefined;

        if (exactDisabled && selection.names.length === 0) {
          return {
            content: [{ type: "text", text: `${exactDisabled.name} is disabled by ToolTap policy.` }],
            details: {
              enabled: [],
              alreadyActive: [],
              blocked: [exactDisabled.name],
              unknown: [],
              activationFailed: [],
              strategy: currentRoute.strategy,
              route: currentRoute.name,
              tooltapIsError: true,
            },
          };
        }

        const groupTargetName = qualified
          ? (qualified[1].toLowerCase() === "group" ? qualified[2].trim() : undefined)
          : Object.keys(groups).find(name => normalizeSelector(name) === normStripped);
        const matchedGroup = groupTargetName && Object.hasOwn(groups, groupTargetName) ? groupTargetName : undefined;

        if (selection.names.length > 0) {
          const resolvedSelectionNames = uniq(
            selection.names.map(name => {
              const t = pi.getAllTools().find(x => x.name === name);
              return t ? resolveCallableMcpSibling(t).name : name;
            }),
          );
          const { newlyEnabled, alreadyActive, refreshed, persistenceWarning } = enableTools(resolvedSelectionNames, ctx);
          const deliveredNames = [...newlyEnabled, ...refreshed];
          const contracts = deliveredNames
            .map(name => pi.getAllTools().find(tool => tool.name === name))
            .filter((tool): tool is PiToolInfoLike => Boolean(tool))
            .map(formatToolContract);

          const parts: string[] = [];
          if (newlyEnabled.length > 0) {
            parts.push(nextStepGuidance(newlyEnabled));
          }
          if (refreshed.length > 0) {
            parts.push(`Contract restored after compaction: ${refreshed.join(", ")}. ${nextStepGuidance(refreshed)}`);
          }
          if (alreadyActive.length > 0) {
            parts.push(duplicateGuidance(alreadyActive));
          }
          if (persistenceWarning) parts.push(persistenceWarning);
          if (contracts.length > 0) {
            parts.push(`Complete contracts:\n${JSON.stringify(contracts, null, 2)}`);
          }

          logDiagnostic("tool_activated", {
            source: CONTROL_NAME,
            enabled: newlyEnabled,
            refreshed,
            alreadyActive,
            activeCount: pi.getActiveTools().length,
          });

          return {
            content: [{ type: "text", text: parts.join("\n\n") }],
            details: {
              enabled: newlyEnabled,
              refreshed,
              alreadyActive,
              blocked: [],
              unknown: [],
              activationFailed: [],
              ...(persistenceWarning ? { persistenceWarning } : {}),
              epochBaseline: newlyEnabled.filter(name => epochBaseline.has(name)),
              epochLate: newlyEnabled.filter(name => epochLate.has(name)),
              strategy: currentRoute.strategy,
              route: currentRoute.name,
              groups: matchedGroup ? [matchedGroup] : [],
              activeTools: pi.getActiveTools(),
            },
          };
        }

        if (selection.suggestions.length > 0) {
          const lines = selection.suggestions.map(formatSuggestionLine);
          const text = `Possible additional tools:\n${lines.join("\n")}\n\nCall ${CONTROL_NAME}({ request: "<exact tool name>" }) to enable one.`;
          return {
            content: [{ type: "text", text }],
            details: {
              enabled: [],
              alreadyActive: [],
              blocked: [],
              unknown: [],
              activationFailed: [],
              suggestions: selection.suggestions.map(s => s.name),
              strategy: currentRoute.strategy,
              route: currentRoute.name,
            },
          };
        }

        const reason = selection.reason ?? `No matching registered tools found for "${request}".`;
        return {
          content: [{ type: "text", text: reason }],
          details: {
            enabled: [],
            alreadyActive: [],
            blocked: [],
            unknown: selection.reason ? [] : [request],
            activationFailed: [],
            strategy: currentRoute.strategy,
            route: currentRoute.name,
            ...(selection.reason ? { tooltapIsError: true } : {}),
          },
        };
      },
    };
    ownedControlExecute = definition.execute;
    pi.registerTool(definition);
    const afterRegister = pi.getAllTools().find(tool => tool.name === CONTROL_NAME);
    ownedSourcePath = afterRegister?.sourceInfo?.path;
    lastRegisteredDescription = afterRegister?.description ?? frozenControlDescription;
    hasRegisteredControl = true;
    controlRegistrationConflict = false;
    frozenControlKey = declarationKey;
  }

  function eligiblePersistedNames(values: unknown): string[] {
    return uniq(Array.isArray(values) ? values : []).filter(isEligibleName);
  }

  function restorePersistedEnabledState(ctx: PiExtensionToolContextLike | undefined): string[] {
    const branch = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) {
      restoredEpochMode = "none";
      return [];
    }

    const restoreConservatively = (names: string[], issue: string): string[] => {
      for (const name of uniq(names)) {
        if (!isEligibleName(name)) continue;
        unlocked.add(name);
        if (!baselineDeclared.has(name)) {
          epochLate.add(name);
          staleContracts.add(name);
        }
      }
      restoredEpochMode = "conservative";
      restoredEpochIssue = issue;
      return uniq(names);
    };

    const malformedNames: string[] = [];
    const legacyFallbackNames: string[] = [];
    let sawMalformedV2 = false;

    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index];
      if (entry?.type !== "custom") continue;
      if (entry.customType === ENABLED_STATE_ENTRY_V2) {
        const data = entry.data ?? {};
        const unlockedNames = eligiblePersistedNames(data.unlocked);
        const baselineNames = eligiblePersistedNames(data.epochBaseline);
        const lateNames = eligiblePersistedNames(data.epochLate);
        const allMentioned = uniq([...unlockedNames, ...baselineNames, ...lateNames]);
        const unlockedSet = new Set(unlockedNames);
        const baselineSet = new Set(baselineNames);
        const storedIdentity = modelIdentityOf(data.model);
        const arraysPresent = Array.isArray(data.unlocked) && Array.isArray(data.epochBaseline) && Array.isArray(data.epochLate);
        const disjoint = lateNames.every(name => !baselineSet.has(name));
        const complete = baselineNames.every(name => unlockedSet.has(name))
          && lateNames.every(name => unlockedSet.has(name))
          && unlockedNames.every(name => baselineSet.has(name) || lateNames.includes(name));
        const valid = data.version === 2 && arraysPresent && Boolean(storedIdentity) && disjoint && complete;

        if (!valid) {
          sawMalformedV2 = true;
          malformedNames.push(...allMentioned);
          continue;
        }
        if (sawMalformedV2) {
          return restoreConservatively([...malformedNames, ...legacyFallbackNames, ...unlockedNames], "malformed newest model-epoch v2 state");
        }
        for (const name of unlockedNames) unlocked.add(name);
        if (!epochIdentity) {
          return restoreConservatively(unlockedNames, "current model identity is incomplete");
        }
        if (sameModelIdentity(storedIdentity, epochIdentity)) {
          for (const name of baselineNames) {
            if (!baselineDeclared.has(name)) epochBaseline.add(name);
          }
          for (const name of lateNames) {
            if (!baselineDeclared.has(name) && !epochBaseline.has(name)) {
              epochLate.add(name);
              staleContracts.add(name);
              if (currentRoute.strategy === "native") emittedNative.add(name);
            }
          }
          restoredEpochMode = "v2-same";
        } else {
          for (const name of unlockedNames) {
            if (!baselineDeclared.has(name)) epochBaseline.add(name);
          }
          restoredEpochMode = "v2-rebased";
        }
        return unlockedNames;
      }

      if (entry.customType === ENABLED_STATE_ENTRY_V1) {
        const legacyNames = eligiblePersistedNames(entry.data?.names);
        if (sawMalformedV2) {
          legacyFallbackNames.push(...legacyNames);
          continue;
        }
        return restoreConservatively(legacyNames, "legacy names-only enabled state");
      }
    }

    if (sawMalformedV2) {
      return restoreConservatively([...malformedNames, ...legacyFallbackNames], "malformed newest model-epoch v2 state");
    }
    restoredEpochMode = "none";
    return [];
  }

  function restoreFromTranscript(ctx: PiExtensionToolContextLike | undefined): string[] {
    const messages = ctx?.sessionManager?.buildSessionContext?.()?.messages;
    if (!Array.isArray(messages)) return [];
    const declaredInTranscript = new Set<string>();
    for (const message of messages) {
      if (message?.role === "system") {
        for (const removed of message.toolsRemoved ?? []) {
          if (typeof removed?.name === "string") declaredInTranscript.delete(removed.name);
        }
        for (const added of message.toolsAdded ?? []) {
          if (typeof added?.name === "string") declaredInTranscript.add(added.name);
        }
      }
    }
    const restored: string[] = [];
    for (const name of declaredInTranscript) {
      if (!isEligibleName(name) || baselineDeclared.has(name)) continue;
      if (!unlocked.has(name)) {
        unlocked.add(name);
        restored.push(name);
      }
      if (!epochBaseline.has(name)) {
        epochLate.add(name);
        if (currentRoute.strategy === "native") emittedNative.add(name);
      }
    }
    return restored;
  }

  function finalizeRestoredEpoch(ctx: PiExtensionToolContextLike | undefined, transcriptRestoredCount: number): void {
    for (const name of [...unlocked]) {
      if (isEligibleName(name)) continue;
      unlocked.delete(name);
      epochBaseline.delete(name);
      epochLate.delete(name);
      emittedNative.delete(name);
      staleContracts.delete(name);
    }

    if (restoredEpochMode === "conservative") {
      persistEnabledState();
      const issue = restoredEpochIssue ?? "underdetermined enabled state";
      ctx?.ui?.notify?.(
        `tooltap: ${issue} migrated conservatively to model-epoch v2; ${unlocked.size} tool(s) restored as late-bound until the next model switch`,
        issue.startsWith("malformed") ? "warning" : "info",
      );
      return;
    }

    if (!unlocked.size) {
      restoredEpochMode = "none";
      return;
    }

    if (restoredEpochMode === "v2-rebased") {
      persistEnabledState();
      ctx?.ui?.notify?.(
        `tooltap: model changed since the stored epoch; ${unlocked.size} enabled tool(s) promoted into the ordinary baseline for this epoch`,
        "info",
      );
    } else if (restoredEpochMode === "v2-same" && transcriptRestoredCount > 0) {
      persistEnabledState();
    }
  }

  function beginModelEpoch(identity: ModelIdentity): void {
    epochIdentity = identity;
    epochBaseline.clear();
    epochLate.clear();
    emittedNative.clear();
    midEpochLateAlways.clear();
    staleContracts.clear();
    epochTurnStarted = false;
    computeBaselineDeclared();
    for (const name of [...unlocked]) {
      if (!isEligibleName(name)) {
        unlocked.delete(name);
        continue;
      }
      if (!baselineDeclared.has(name)) {
        epochBaseline.add(name);
      }
    }
    persistEnabledState();
    logDiagnostic("model_epoch_begin", {
      provider: identity.provider,
      api: identity.api,
      model: identity.id,
      baseline: [...baselineDeclared, ...epochBaseline],
    });
  }

  function refreshFooterStatus(ctx?: PiExtensionToolContextLike): void {
    const ui = ctx?.ui;
    if (!ui?.setStatus) return;
    const gp = globalPolicy();
    const show = gp?.showFooterStatus !== false;
    const slot = gp?.footerStatusId ?? "tool-search";
    if (!show) {
      ui.setStatus(slot, undefined);
      return;
    }
    const activeCount = pi.getActiveTools().length;
    const totalCount = discoverableInventory().length + 1;
    ui.setStatus(slot, `${activeCount} / ${totalCount} tools (${currentRoute.strategy})`);
  }

  function diagnoseState(ctx?: PiExtensionToolContextLike): void {
    const notify = ctx?.ui?.notify;
    if (!notify) return;
    if (persistenceIssue && !notifiedConflicts.has(persistenceIssue)) {
      notifiedConflicts.add(persistenceIssue);
      notify(persistenceIssue, "warning");
    }
    const err = policyError();
    if (err) {
      if (!notifiedConflicts.has(err)) {
        notifiedConflicts.add(err);
        notify(err, "error");
      }
      return;
    }
    for (const conflict of startupNamespaceConflicts) {
      if (notifiedConflicts.has(conflict)) continue;
      notifiedConflicts.add(conflict);
      notify(`tooltap: invalid selector namespace — ${conflict}; enablement fails closed until resolved`, "error");
    }
    for (const name of quarantinedTools) {
      if (notifiedQuarantined.has(name)) continue;
      notifiedQuarantined.add(name);
      notify(`tooltap: late registered tool "${name}" quarantined due to selector collision`, "warning");
    }
    if (controlRegistrationConflict && !notifiedConflicts.has(CONTROL_NAME)) {
      notifiedConflicts.add(CONTROL_NAME);
      notify(`tooltap: another extension already owns public control "${CONTROL_NAME}"; dynamic tool loading is unavailable`, "error");
    }
    if (currentRoute.conflict && !notifiedConflicts.has(currentRoute.conflict)) {
      notifiedConflicts.add(currentRoute.conflict);
      notify(`tooltap: ${currentRoute.conflict}`, "error");
    } else if (currentRoute.capabilityFallback && !notifiedConflicts.has(`fallback:${currentRoute.name}`)) {
      notifiedConflicts.add(`fallback:${currentRoute.name}`);
      notify(`tooltap: route ${currentRoute.name} requires native mid-conversation tool append support; using gateway`, "warning");
    }
  }

  function parseActivationMarkers(text: string | undefined): { tools: string[]; groups: string[] } {
    if (!text) return { tools: [], groups: [] };
    const tools: string[] = [];
    const groups: string[] = [];
    const knownTools = new Map(
      pi.getAllTools()
        .filter(t => t.name !== CONTROL_NAME && t.name !== "tool_search" && !quarantinedTools.has(t.name))
        .map(t => [normalizeSelector(t.name), t.name] as const),
    );
    const knownGroups = new Map(Object.keys(groupsFor(policyState)).map(name => [normalizeSelector(name), name] as const));

    const tokens = text.match(/(?:^|\s)(##[A-Za-z0-9_.:-]+|#group[:/][A-Za-z0-9_.:-]+|#tool[:/][A-Za-z0-9_.:-]+)/g) ?? [];
    for (const token of tokens) {
      const marker = token.trim();
      if (marker.startsWith("##")) {
        const canonical = knownTools.get(normalizeSelector(marker.slice(2)));
        if (canonical) tools.push(canonical);
      } else if (marker.startsWith("#group:") || marker.startsWith("#group/")) {
        const canonical = knownGroups.get(normalizeSelector(marker.slice(7)));
        if (canonical) groups.push(canonical);
      } else {
        const canonical = knownTools.get(normalizeSelector(marker.slice(6)));
        if (canonical) tools.push(canonical);
      }
    }

    for (const match of text.matchAll(/(?:^|\s)#([A-Za-z0-9_.:-]+)/g)) {
      const canonical = knownGroups.get(normalizeSelector(match[1]));
      if (canonical) groups.push(canonical);
    }

    for (const name of knownTools.values()) {
      if (text.includes(`##${name}`) || text.includes(`#tool:${name}`) || text.includes(`#tool/${name}`)) {
        tools.push(name);
      }
    }
    for (const name of knownGroups.values()) {
      if (text.includes(`#${name}`) || text.includes(`#group:${name}`) || text.includes(`#group/${name}`)) {
        groups.push(name);
      }
    }

    return { tools: uniq(tools), groups: uniq(groups) };
  }

  function activateFromMarkers(text: string | undefined, ctx: PiExtensionToolContextLike): any {
    refreshLateRegisteredTools();
    const markers = parseActivationMarkers(text);
    const groups = groupsFor(policyState);
    const expandedNames = markers.groups.flatMap(groupName => groups[groupName]?.tools ?? []);
    const requested = uniq([...markers.tools, ...expandedNames]).filter(isEligibleName);
    if (!requested.length) return undefined;

    // Reference-only when all matched tools are already enabled and not stale.
    const needsAction = requested.some(name => !isEnabledName(name) || staleContracts.has(name));
    if (!needsAction) return undefined;

    const { newlyEnabled, refreshed, persistenceWarning } = enableTools(requested, ctx);
    const delivered = [...newlyEnabled, ...refreshed];
    if (!delivered.length) return undefined;

    const contracts = delivered
      .map(name => pi.getAllTools().find(tool => tool.name === name))
      .filter((tool): tool is PiToolInfoLike => Boolean(tool))
      .map(formatToolContract);

    const parts: string[] = [];
    if (newlyEnabled.length > 0) parts.push(nextStepGuidance(newlyEnabled));
    if (refreshed.length > 0) parts.push(`Contract restored after compaction: ${refreshed.join(", ")}. ${nextStepGuidance(refreshed)}`);
    if (persistenceWarning) parts.push(persistenceWarning);
    parts.push(`Complete contracts:\n${JSON.stringify(contracts, null, 2)}`);

    refreshFooterStatus(ctx);

    return {
      message: {
        customType: "tooltap-marker-contracts",
        content: parts.join("\n\n"),
        display: false,
        details: {
          enabled: newlyEnabled,
          refreshed,
          groups: markers.groups,
          strategy: currentRoute.strategy,
          route: currentRoute.name,
        },
      },
    };
  }

  function rewriteEpochBaselineMessages(messages: any[]): any[] {
    if (!epochBaseline.size && !baselineDeclared.size) return messages;
    const promoted = new Set<string>([CONTROL_NAME, ...baselineDeclared, ...epochBaseline]);
    const declarations = new Map<string, any>();

    for (const message of messages) {
      if (message?.role !== "system") continue;
      for (const tool of message.toolsRemoved ?? []) {
        if (typeof tool?.name === "string" && promoted.has(tool.name)) declarations.delete(tool.name);
      }
      for (const tool of message.toolsAdded ?? []) {
        if (typeof tool?.name === "string" && promoted.has(tool.name)) declarations.set(tool.name, tool);
      }
    }

    const hasHead = messages[0]?.role === "system";
    return messages.map((message, index) => {
      if (hasHead && message?.role === "system") {
        const existingAdded = Array.isArray(message.toolsAdded) ? message.toolsAdded : [];
        const existingRemoved = Array.isArray(message.toolsRemoved) ? message.toolsRemoved : [];
        let toolsAdded = existingAdded.filter((tool: any) => !promoted.has(tool?.name));
        const toolsRemoved = existingRemoved.filter((tool: any) => !promoted.has(tool?.name));

        if (index === 0) {
          const headNames = new Set(existingAdded.map((tool: any) => tool?.name));
          const preservedHead = existingAdded.flatMap((tool: any) => {
            if (!promoted.has(tool?.name)) return [tool];
            const latest = declarations.get(tool.name);
            return latest ? [latest] : [];
          });
          const appended: any[] = [];
          for (const [name, decl] of declarations) {
            if (!headNames.has(name)) appended.push(decl);
          }
          toolsAdded = [...preservedHead, ...appended];
        }

        if (
          JSON.stringify(toolsAdded) === JSON.stringify(existingAdded)
          && JSON.stringify(toolsRemoved) === JSON.stringify(existingRemoved)
        ) {
          return message;
        }
        const rewritten = { ...message };
        if (toolsAdded.length) rewritten.toolsAdded = toolsAdded;
        else delete rewritten.toolsAdded;
        if (toolsRemoved.length) rewritten.toolsRemoved = toolsRemoved;
        else delete rewritten.toolsRemoved;
        return rewritten;
      }

      if (message?.role === "toolResult" && message.toolName !== "tool_search" && Array.isArray(message.addedToolNames)) {
        const filtered = message.addedToolNames.filter((name: unknown) => typeof name !== "string" || !epochBaseline.has(name));
        if (filtered.length === message.addedToolNames.length) return message;
        const rewritten = { ...message };
        if (filtered.length) rewritten.addedToolNames = filtered;
        else delete rewritten.addedToolNames;
        return rewritten;
      }

      return message;
    });
  }

  function buildManagedToolInputs(): ManagedToolInput[] {
    const groups = groupsFor(policyState);
    const membership = new Map<string, string[]>();
    for (const [groupName, group] of Object.entries(groups)) {
      for (const toolName of group.tools) {
        const list = membership.get(toolName) ?? [];
        list.push(groupName);
        membership.set(toolName, list);
      }
    }

    return pi.getAllTools()
      .filter(tool => !isInternalTool(tool.name))
      .map(tool => ({
        name: tool.name,
        description: effectiveDiscoveryText(
          {
            name: tool.name,
            description: tool.description ?? "",
            sourceInfo: tool.sourceInfo,
          },
          policyState,
        ) || tool.description || "",
        source: tool.sourceInfo?.source ?? "unknown",
        scope: tool.sourceInfo?.scope ?? "unknown",
        installed: true,
        groups: membership.get(tool.name) ?? [],
        baselineActive: baselineDeclared.has(tool.name) || epochBaseline.has(tool.name),
        lateEnabled: epochLate.has(tool.name) || midEpochLateAlways.has(tool.name),
      }));
  }

  function registerCommands(): void {
    pi.registerCommand?.("tools", {
      description: "Open interactive ToolTap policy manager or update tool access (/tools [<name> [always|on-demand|only-name|disabled|clear]] [--project]).",
      handler: async (args: string, ctx: PiExtensionToolContextLike) => {
        resolveContextInputs(ctx);
        await handleToolsCommand(args, ctx as any, {
          policyState,
          tools: buildManagedToolInputs(),
          agentDir,
          cwd,
          trusted,
          routeStrategy: currentRoute.strategy,
          onPolicySaved: async (nextState) => {
            policyState = nextState;
            refreshFooterStatus(ctx);
          },
        });
      },
    });

    if (!toolCommandRegistered && globalPolicy()?.registerToolCommand !== false) {
      toolCommandRegistered = true;
      pi.registerCommand?.("tool", {
        description: "Enable additional tools by exact name. Example: /tool context7 web_search_x",
        getArgumentCompletions: (prefix: string) => {
          const used = new Set(prefix.trim().split(/\s+/).filter(Boolean));
          const current = (prefix.split(/\s+/).pop() ?? "").toLowerCase();
          const items = pi.getAllTools()
            .filter(tool => {
              if (isInternalTool(tool.name) || quarantinedTools.has(tool.name)) return false;
              const entry = toolPolicy(policyState, tool.name);
              if (entry.access === "disabled" || entry.unlisted) return false;
              return !used.has(tool.name) && tool.name.toLowerCase().includes(current);
            })
            .map(tool => {
              const enabled = isEnabledName(tool.name);
              const desc = effectiveDiscoveryText({ name: tool.name, description: tool.description ?? "", sourceInfo: tool.sourceInfo }, policyState);
              return {
                value: tool.name,
                label: tool.name,
                detail: `${enabled ? "Enabled" : "Not enabled"}${desc ? ` · ${desc.split(/\r?\n/)[0]?.slice(0, 80) ?? ""}` : ""}`,
                _tooltapEnabled: enabled,
              };
            });
          const ordered = orderHashDiscoveryItems(items);
          return ordered.length ? ordered : null;
        },
        handler: async (args: string, ctx: PiExtensionToolContextLike) => {
          const err = policyError();
          if (err) {
            ctx?.ui?.notify?.(err, "error");
            return;
          }
          refreshLateRegisteredTools();
          const requested = uniq(args.trim().split(/\s+/));
          if (!requested.length) {
            ctx?.ui?.notify?.("Usage: /tool <tool_name> [<tool_name>...]", "warning");
            return;
          }
          const valid: string[] = [];
          const already: string[] = [];
          const blocked: string[] = [];
          const unknown: string[] = [];
          for (const req of requested) {
            const norm = normalizeSelector(req);
            const match = pi.getAllTools().find(t =>
              !isInternalTool(t.name) && !quarantinedTools.has(t.name) && normalizeSelector(t.name) === norm,
            );
            if (!match) {
              unknown.push(req);
              continue;
            }
            if (toolPolicy(policyState, match.name).access === "disabled") {
              blocked.push(match.name);
              continue;
            }
            if (isEnabledName(match.name) && !staleContracts.has(match.name)) {
              already.push(match.name);
              continue;
            }
            valid.push(match.name);
          }

          const { newlyEnabled, refreshed, persistenceWarning } = enableTools(valid, ctx);
          const delivered = [...newlyEnabled, ...refreshed];
          if (delivered.length > 0) {
            const contracts = delivered
              .map(name => pi.getAllTools().find(t => t.name === name))
              .filter((t): t is PiToolInfoLike => Boolean(t))
              .map(formatToolContract);
            const msgParts = [
              nextStepGuidance(delivered),
              persistenceWarning ?? "",
              `Complete contracts:\n${JSON.stringify(contracts, null, 2)}`,
            ].filter(Boolean);
            pi.sendMessage?.(
              {
                customType: "tooltap-command-activation",
                content: msgParts.join("\n\n"),
                display: false,
                details: { enabled: newlyEnabled, refreshed, strategy: currentRoute.strategy, route: currentRoute.name },
              },
              { deliverAs: "nextTurn", triggerTurn: false },
            );
          }
          refreshFooterStatus(ctx);
          const status: string[] = [];
          if (newlyEnabled.length) status.push(`enabled ${newlyEnabled.join(", ")}`);
          if (refreshed.length) status.push(`refreshed ${refreshed.join(", ")}`);
          if (already.length) status.push(`already active ${already.join(", ")}`);
          if (blocked.length) status.push(`disabled ${blocked.join(", ")}`);
          if (unknown.length) status.push(`unknown ${unknown.join(", ")}`);
          ctx?.ui?.notify?.(status.join("; ") || "no tools requested", delivered.length ? "info" : "warning");
        },
      });
    }

    if (!contextDumpRegistered) {
      contextDumpRegistered = true;
      pi.registerCommand?.("stow-dump-context", {
        description: "Dump the latest observational before_provider_request snapshot (requires diagnostics: true).",
        handler: async (args: string, ctx: PiExtensionToolContextLike) => {
          if (!diagnosticsEnabled()) {
            ctx?.ui?.notify?.("tooltap: set TOOLTAP_LOG_PAYLOADS=1 or logPayloads: true / diagnostics: true in tool.yaml to record provider snapshots.", "warning");
            return;
          }
          if (!latestProviderSnapshot) {
            ctx?.ui?.notify?.("tooltap: no provider request has been observed yet.", "warning");
            return;
          }
          const label = (args.trim() || "manual").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 64);
          const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
          const directory = join(agentDir, "context-dumps");
          const outPath = join(directory, `${timestamp}_tooltap_${label}.json`);
          const dump = {
            format: "tooltap-provider-context-v1",
            dumpedAt: new Date().toISOString(),
            sessionIdHash: currentProviderSessionIdHash,
            activeTools: pi.getActiveTools(),
            systemPrompt: ctx?.getSystemPrompt?.(),
            providerSnapshot: latestProviderSnapshot,
          };
          mkdirSync(directory, { recursive: true });
          writeFileSync(outPath, JSON.stringify(dump, null, 2), "utf8");
          ctx?.ui?.notify?.(`tooltap provider dump: ${outPath}`, "info");
        },
      });
    }
  }

  function registerContextProjection(ctx: PiExtensionToolContextLike): void {
    unsubscribeProjection?.();
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    unsubscribeProjection = pi.events?.on("tooltap:project-context:v1", (raw: unknown) => {
      const request = raw as Record<string, unknown> | undefined;
      if (!request || typeof request.reply !== "function") return;
      const reply = request.reply as (result: unknown) => void;
      const err = policyError();
      if (err) {
        reply({ error: err });
        return;
      }
      if (request.sessionId !== sessionId || !sameModelIdentity(modelIdentityOf(request.model as PiModelLike), epochIdentity)) {
        reply({ error: "Tooltap context belongs to a different session or model." });
        return;
      }
      if (!Array.isArray(request.messages) || !Array.isArray(request.tools)) {
        reply({ error: "Tooltap context projection requires captured messages and tools." });
        return;
      }
      try {
        const projectedMessages = rewriteEpochBaselineMessages(request.messages as any[]);
        const transcriptDeclared = new Map<string, PiToolInfoLike>();
        for (const msg of projectedMessages) {
          if (msg?.role !== "system") continue;
          for (const removed of msg.toolsRemoved ?? []) {
            if (typeof removed?.name === "string") transcriptDeclared.delete(removed.name);
          }
          for (const added of msg.toolsAdded ?? []) {
            if (typeof added?.name === "string") transcriptDeclared.set(added.name, added);
          }
        }
        const visibleDeclared = computeVisibleDeclaredSet();
        const incomingTools = request.tools as PiToolInfoLike[];
        const visibleTools = sortToolsByPolicyOrder(
          incomingTools.filter(tool => visibleDeclared.has(tool.name)),
          visibleDeclared,
        );
        const hasCodemode = visibleTools.some(tool => tool.name === "codemode");
        const allByName = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
        const callableNames = new Set(
          visibleTools
            .filter(tool => {
              const info = allByName.get(tool.name);
              const exp = info?.exposure ?? tool.exposure ?? "direct";
              return exp !== "model-only";
            })
            .map(tool => tool.name),
        );
        const descriptions = applyEffectiveDescriptions(
          visibleTools.map(tool => ({ ...allByName.get(tool.name), ...tool })),
          callableNames,
          new Set<string>(),
          hasCodemode,
          name => allByName.get(name)?.exposure ?? "direct",
        );
        const projectedTools = visibleTools.map(tool => {
          if (tool.name === CONTROL_NAME) {
            return { ...tool, description: frozenControlDescription };
          }
          const desc = descriptions[tool.name];
          if (desc !== undefined) return { ...tool, description: desc };
          const fromTranscript = transcriptDeclared.get(tool.name);
          if (fromTranscript && typeof fromTranscript.description === "string") {
            return {
              ...tool,
              description: fromTranscript.description,
              ...(fromTranscript.parameters !== undefined ? { parameters: fromTranscript.parameters } : {}),
            };
          }
          if (
            hasCodemode
            && ((pi as any).getSettings?.()?.codemode?.mode ?? "on") === "on"
            && tool.name !== "codemode"
            && callableNames.has(tool.name)
            && !(tool.description ?? "").includes("\n\nCodemode: ")
          ) {
            const info = allByName.get(tool.name);
            const id = toCodemodeIdentifier(tool.name);
            const outputDesc = describeCodemodeOutput(tool.name, info?.outputSchema);
            return { ...tool, description: `${(tool.description ?? "").trim()}\n\nCodemode: \`tools.${id}(args)\` resolves to ${outputDesc}.` };
          }
          return tool;
        });
        reply({ messages: projectedMessages, tools: projectedTools });
      } catch {
        reply({ error: "Tooltap could not project the captured context." });
      }
    });
  }

  function wireAutocomplete(ctx: PiExtensionToolContextLike): void {
    if (autocompleteWired) return;
    const addAutocomplete = ctx?.ui?.addAutocompleteProvider;
    if (typeof addAutocomplete !== "function") return;
    autocompleteWired = true;
    addAutocomplete((provider: any) =>
      wrapAutocompleteProviderWithHashToolSupport(
        provider,
        () => groupsFor(policyState),
        () =>
          pi.getAllTools()
            .filter(tool => !isInternalTool(tool.name) && !quarantinedTools.has(tool.name))
            .map(tool => ({
              name: tool.name,
              description: effectiveDiscoveryText(
                { name: tool.name, description: tool.description ?? "", sourceInfo: tool.sourceInfo },
                policyState,
              ),
              access: toolPolicy(policyState, tool.name).access,
              unlisted: toolPolicy(policyState, tool.name).unlisted,
            })),
        () => new Set([...baselineDeclared, ...epochBaseline, ...midEpochLateAlways, ...unlocked]),
      ),
    );
  }

  function initializeBranchIntoCurrentEpoch(ctx: PiExtensionToolContextLike): void {
    resolveContextInputs(ctx);
    policyState = loadPolicy(agentDir, cwd, trusted, options?.userConfigOverride, { suiteFallback: true });

    unlocked.clear();
    epochBaseline.clear();
    epochLate.clear();
    emittedNative.clear();
    midEpochLateAlways.clear();
    staleContracts.clear();
    notifiedConflicts.clear();
    notifiedQuarantined.clear();
    restoredEpochMode = "none";
    restoredEpochIssue = null;
    persistenceIssue = undefined;
    epochTurnStarted = false;

    epochIdentity = modelIdentityOf(ctx?.model);
    currentRoute = resolveEffectiveRoute(policyState, ctx?.model);

    initializeSelectorNamespace();
    computeBaselineDeclared();

    if (!policyState.error) {
      restorePersistedEnabledState(ctx);
      const transcriptRestored = restoreFromTranscript(ctx);
      finalizeRestoredEpoch(ctx, transcriptRestored.length);
    }

    registerToolsControl(true);
    pi.setActiveTools(computeActiveSet());
    registerCommands();
    registerContextProjection(ctx);
    wireAutocomplete(ctx);
    refreshFooterStatus(ctx);
    diagnoseState(ctx);
  }

  // ─── Event Hooks ───────────────────────────────────────────────────────────

  pi.on("tool_call", (event: { toolName?: string; parentToolCallId?: string; input?: Record<string, unknown> }, ctx?: PiExtensionToolContextLike) => {
    const name = String(event?.toolName ?? "");
    if (name === CONTROL_NAME) return undefined;
    if (INTERNAL_BRIDGE_TOOLS.has(name)) {
      return event?.parentToolCallId
        ? undefined
        : { block: true, reason: "__jeito_rt is an internal codemode runtime bridge and cannot be called directly." };
    }
    const err = policyError();
    if (err) return { block: true, reason: err };
    refreshLateRegisteredTools();
    const effectiveAccess = toolPolicy(policyState, name).access;
    if (name === "tool_search" || effectiveAccess === "disabled") {
      return { block: true, reason: `${name} is disabled by ToolTap policy.` };
    }
    if (quarantinedTools.has(name)) {
      return { block: true, reason: `${name} is quarantined due to a ToolTap selector collision.` };
    }
    // Wire-injected context-management tools (billion-context) must NEVER fail with "is not enabled yet"
    if (WIRE_INJECTED_CONTEXT_TOOLS.has(name)) {
      if (pi.getAllTools().some(tool => tool.name === name) && !isEnabledName(name)) {
        enableTools([name], ctx);
      }
      return undefined;
    }
    if (!pi.getAllTools().some(tool => tool.name === name)) {
      return undefined;
    }
    if (!isEnabledName(name)) {
      const stashNotice = maybeStashRejectedPayload(name, event?.input, ctx);
      return {
        block: true,
        reason: `${name} is not enabled yet. Call tools({ request: ${JSON.stringify(name)} }) first.${stashNotice ? `\n${stashNotice}` : ""}`,
      };
    }
    return undefined;
  });

  pi.on("tool_result", (event: { toolName?: string; details?: Record<string, unknown> }) => {
    if (event?.toolName === CONTROL_NAME && event?.details?.tooltapIsError === true) {
      return { details: event.details, isError: true };
    }
    return undefined;
  });

  pi.on("before_agent_start", (event: any, ctx: PiExtensionToolContextLike) => {
    if (refreshLateRegisteredTools() && !epochTurnStarted) {
      pi.setActiveTools(computeActiveSet());
    }
    epochTurnStarted = true;
    const opts = event?.systemPromptOptions;
    if (opts && typeof opts === "object") {
      if (isRecord(opts.toolSnippets)) {
        for (const [name, snippet] of Object.entries(opts.toolSnippets)) {
          if (typeof snippet === "string" && snippet.trim()) {
            capturedToolSnippets.set(name, snippet);
          }
        }
        if (!policyState.error) {
          for (const name of [...baselineDeclared, ...epochBaseline]) {
            const override = toolPolicy(policyState, name).promptSnippet;
            if (override !== undefined) opts.toolSnippets[name] = override;
          }
        }
      }
      if (isRecord(opts.toolGuidelines)) {
        for (const [name, guidelines] of Object.entries(opts.toolGuidelines)) {
          if (Array.isArray(guidelines)) {
            capturedToolGuidelines.set(
              name,
              guidelines.filter((item): item is string => typeof item === "string"),
            );
          }
        }
        if (!policyState.error) {
          for (const name of [...baselineDeclared, ...epochBaseline]) {
            const override = toolPolicy(policyState, name).promptGuidelines;
            if (override !== undefined) opts.toolGuidelines[name] = [...override];
          }
        }
      }
    }

    if (policyState.error || globalPolicy()?.hashToolActivation === false) {
      return undefined;
    }
    return activateFromMarkers(typeof event?.prompt === "string" ? event.prompt : undefined, ctx);
  });

  pi.on("session_compact", () => {
    for (const name of epochLate) {
      staleContracts.add(name);
    }
  });

  pi.on("session_start", async (_event: any, ctx: PiExtensionToolContextLike) => {
    hasRegisteredControl = false;
    frozenControlKey = "";
    ownedSourcePath = undefined;
    ownedControlExecute = undefined;
    lastRegisteredDescription = undefined;
    autocompleteWired = false;

    initializeBranchIntoCurrentEpoch(ctx);

    if (!options?.userConfigOverride && !policyState.error) {
      const sync = await syncNewToolsAtSessionStart(
        agentDir,
        cwd,
        trusted,
        policyState,
        pi.getAllTools().filter(tool => !INTERNAL_BRIDGE_TOOLS.has(tool.name)),
      );
      if (sync.addedGlobal.length > 0 || sync.addedProject.length > 0) {
        policyState = loadPolicy(agentDir, cwd, trusted, options?.userConfigOverride, { suiteFallback: true });
      }
    }

    if (globalPolicy()?.notifyOnSessionStart !== false) {
      const epochSuffix = epochBaseline.size ? `; ${epochBaseline.size} in model baseline` : "";
      ctx?.ui?.notify?.(
        `tooltap: ${pi.getActiveTools().length} tools active; route ${currentRoute.name}/${currentRoute.strategy}${epochSuffix}`,
        "info",
      );
    }
  });

  pi.on("session_tree", (_event: any, ctx: PiExtensionToolContextLike) => {
    initializeBranchIntoCurrentEpoch(ctx);
  });

  pi.on("model_select", (event: { model?: PiModelLike }, ctx: PiExtensionToolContextLike) => {
    const nextModel = event?.model ?? ctx?.model;
    const nextIdentity = modelIdentityOf(nextModel);
    const genuineSwitch = nextIdentity !== null && !sameModelIdentity(nextIdentity, epochIdentity);
    currentRoute = resolveEffectiveRoute(policyState, nextModel);

    if (genuineSwitch) {
      beginModelEpoch(nextIdentity);
      registerToolsControl(true);
      pi.setActiveTools(computeActiveSet());
    } else if (!epochTurnStarted && nextIdentity !== null && !epochIdentity) {
      beginModelEpoch(nextIdentity);
      registerToolsControl(true);
      pi.setActiveTools(computeActiveSet());
    }

    refreshFooterStatus(ctx);
    diagnoseState(ctx);
  });

  pi.on(contextEventForPiVersion(PI_VERSION), (event: { messages?: any[] }) =>
    Array.isArray(event?.messages) ? { messages: rewriteEpochBaselineMessages(event.messages) } : undefined,
  );

  pi.on("before_provider_request", (event: { payload?: unknown }, ctx: PiExtensionToolContextLike) => {
    if (!diagnosticsEnabled()) return;
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    currentProviderSessionIdHash = typeof sessionId === "string" ? hashValue(sessionId) : null;
    let cloned: unknown;
    try {
      cloned = structuredClone(event?.payload);
    } catch {
      try {
        cloned = JSON.parse(JSON.stringify(event?.payload));
      } catch {
        cloned = { unavailable: "Payload could not be cloned for diagnostics." };
      }
    }
    latestProviderSnapshot = {
      capturedAt: new Date().toISOString(),
      model: String((event?.payload as any)?.model ?? ctx?.model?.id ?? ""),
      provider: String(ctx?.model?.provider ?? ""),
      api: String(ctx?.model?.api ?? ""),
      strategy: currentRoute.strategy,
      payload: cloned,
    };
  });

  const ensureCallableForCodemode = (
    rawRequest: string,
    callCtx?: PiExtensionToolContextLike,
  ): { ok: true; resolvedName: string } | { ok: false; error: string } => {
    const err = policyError();
    if (err) return { ok: false, error: err };
    if (startupNamespaceConflicts.length > 0) {
      return { ok: false, error: `tooltap: selector namespace conflict prevents execution: ${startupNamespaceConflicts[0]}` };
    }
    refreshLateRegisteredTools();
    const trimmed = String(rawRequest ?? "").trim().replace(/^tool:/i, "").trim();
    if (!trimmed) return { ok: false, error: "Empty tool name" };
    const targetKey = normalizeSelector(trimmed);
    const groups = groupsFor(policyState);
    if (Object.keys(groups).some((name) => normalizeSelector(name) === targetKey)) {
      return { ok: false, error: `"${rawRequest}" is a group selector; pass an exact tool name.` };
    }
    const matches = pi.getAllTools().filter((tool) =>
      tool.name !== CONTROL_NAME
      && tool.name !== "tool_search"
      && !quarantinedTools.has(tool.name)
      && normalizeSelector(tool.name) === targetKey,
    );
    if (matches.length !== 1) {
      return { ok: false, error: `Tool ${rawRequest} not found` };
    }
    const target = resolveCallableMcpSibling(matches[0]!);
    const policy = toolPolicy(policyState, target.name);
    if (policy.access === "disabled") {
      return { ok: false, error: `${target.name} is disabled by ToolTap policy.` };
    }
    if (target.exposure === "model-only") {
      return { ok: false, error: `${target.name} has model-only exposure and cannot run nested inside codemode.` };
    }
    if (!isEnabledName(target.name)) {
      enableTools([target.name], callCtx);
    } else if (target.exposure !== "codemode" && target.exposure !== "deferred" && !pi.getActiveTools().includes(target.name)) {
      pi.setActiveTools(computeActiveSet());
    }
    logDiagnostic("codemode_auto_enable", { tool: target.name, route: currentRoute.name });
    return { ok: true, resolvedName: target.name };
  };
  (globalThis as any)[CODEMODE_ENSURE_CALLABLE_KEY] = ensureCallableForCodemode;

  pi.on("session_shutdown", () => {
    if ((globalThis as any)[CODEMODE_ENSURE_CALLABLE_KEY] === ensureCallableForCodemode) {
      delete (globalThis as any)[CODEMODE_ENSURE_CALLABLE_KEY];
    }
    unsubscribeProjection?.();
    unsubscribeProjection = undefined;
    latestProviderSnapshot = null;
  });
}
