// Shared credential & secret redactor for jeito Shell (bash raw D9 + codemode Evidence store).
import { isAbsolute, posix, relative } from "node:path";

const CREDENTIAL_FILE_RE = /(?:^|[\s"'/=,:;(`{])(?:\.env(?:\.[A-Za-z0-9_.-]+)?|(?:auth|mcp|models|credentials|secrets)\.json)(?:$|[\s"'/;:,|&>)}\]])/i;

const ANSI_SGR_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const KNOWN_TOKEN_PREFIX_RE = /\b(?:sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{8,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g;
const CONTEXTUAL_SK_TOKEN_RE = /(\b(?:token|bearer|api[_-]?key|secret)\s*[:=]?\s*)sk-[A-Za-z0-9_-]{6,}\b/gi;
const GOOGLE_OAUTH_TOKEN_RE = /(?<![A-Za-z0-9_])ya29\.[A-Za-z0-9._-]{16,}/g;
const BEARER_RE = /(\bBearer\s+)([A-Za-z0-9._~+/-]{12,}=*)/gi;

const EXACT_JSON_CREDENTIAL_KEY_NAMES =
  "apiKey|api_key|api-key|apikey|x-api-key|access|refresh|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|authToken|auth_token|sessionToken|session_token|bearerToken|bearer_token|oauthToken|oauth_token|clientSecret|client_secret|appSecret|app_secret|signingSecret|signing_secret|webhookSecret|webhook_secret|privateKey|private_key|secretKey|secret_key|password|passwd|pwd|secret|token|cookie|credential|credentials|authorization|Authorization|databaseUrl|database_url|connectionString|connection_string";
const UPPER_ENV_CREDENTIAL_KEY_NAMES =
  "(?:(?:[A-Z][A-Z0-9_]*_)?(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIAL|CREDENTIALS|COOKIE|AUTH)(?:_[A-Z0-9_]+)*|DATABASE_URL|CONNECTION_STRING)";
const URL_QUERY_CREDENTIAL_KEY_NAMES =
  "apiKey|api_key|api-key|apikey|x-api-key|accessToken|access_token|access-token|refreshToken|refresh_token|idToken|id_token|authToken|auth_token|sessionToken|session_token|bearerToken|bearer_token|oauthToken|oauth_token|clientSecret|client_secret|appSecret|app_secret|signingSecret|signing_secret|webhookSecret|webhook_secret|privateKey|private_key|secretKey|secret_key|password|passwd|pwd|secret|token|auth|key|sig|signature|authorization|credential|credentials";

const JSON_CREDENTIAL_KEY_RE = new RegExp(
  `("(?:${EXACT_JSON_CREDENTIAL_KEY_NAMES})"\\s*:\\s*)"((?:\\\\.|[^"\\\\\\r\\n])+)"`,
  "g",
);
const JSON_ENV_CREDENTIAL_KEY_RE = new RegExp(
  `("${UPPER_ENV_CREDENTIAL_KEY_NAMES}"\\s*:\\s*)"((?:\\\\.|[^"\\\\\\r\\n])+)"`,
  "g",
);
// Unquoted or single/double-quoted JS/util.inspect object literal credential keys
const JS_INSPECT_CREDENTIAL_KEY_RE = new RegExp(
  `(?<![A-Za-z0-9_$-])((?:"(?:${EXACT_JSON_CREDENTIAL_KEY_NAMES})"|'(?:${EXACT_JSON_CREDENTIAL_KEY_NAMES})'|(?:${EXACT_JSON_CREDENTIAL_KEY_NAMES}))\\s*:\\s*)(["'])((?:\\\\.|[^"'\\\\\\r\\n])+)\\2`,
  "g",
);
const JS_INSPECT_ENV_CREDENTIAL_KEY_RE = new RegExp(
  `(?<![A-Za-z0-9_$-])((?:"${UPPER_ENV_CREDENTIAL_KEY_NAMES}"|'${UPPER_ENV_CREDENTIAL_KEY_NAMES}'|${UPPER_ENV_CREDENTIAL_KEY_NAMES})\\s*:\\s*)(["'])((?:\\\\.|[^"'\\\\\\r\\n])+)\\2`,
  "g",
);
const URL_QUERY_CREDENTIAL_RE = new RegExp(
  `([?&#](?:${URL_QUERY_CREDENTIAL_KEY_NAMES})=)([^&#\\s"'<>\`]+)`,
  "gi",
);
const JSON_GENERIC_KEY_RE = /("key"\s*:\s*)"((?:\\.|[^"\\\r\n])+)"/g;

// Strict ALL-UPPERCASE env assignments only (case-sensitive; catches AWS_SECRET_ACCESS_KEY, STRIPE_SECRET_KEY,
// GITHUB_TOKEN, DATABASE_URL, CONNECTION_STRING while never mangling camelCase/lowercase monkey, primaryKey, maxTokens, author).
const ENV_QUOTED_ASSIGNMENT_RE = new RegExp(
  `((?:^|[\\r\\n;])[ \\t]*(?:export[ \\t]+)?(?:(?:const|let|var)[ \\t]+)?(${UPPER_ENV_CREDENTIAL_KEY_NAMES})(?:[ \\t]*:[ \\t]*[^=;\\r\\n]+)?[ \\t]*=[ \\t]*)(?:"((?:\\\\.|[^"\\\\\\r\\n])+)"|'((?:\\\\.|[^'\\\\\\r\\n])+)')`,
  "gm",
);
const SOURCE_CODE_SECRET_CONST_NAME_RE =
  /^(?:[A-Z0-9]+_)*(?:API_KEY|SECRET_KEY|PRIVATE_KEY|ACCESS_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|CLIENT_SECRET|APP_SECRET|WEBHOOK_SECRET|SIGNING_SECRET|SESSION_SECRET|JWT_SECRET|SECRET|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|BEARER_TOKEN|API_TOKEN|BOT_TOKEN|GITHUB_TOKEN|TOKEN|PASSWORD|PASSWD|PWD|DATABASE_URL|CONNECTION_STRING)(?:_[A-Z0-9]+)*$/;
const NON_SECRET_PLUGIN_MANIFEST_DIRS = new Set([
  "plugins", "plugin", "skills", "examples", "templates", "fixtures", "schemas", "packages", "extensions",
]);
const ENV_BARE_ASSIGNMENT_RE = new RegExp(
  `((?:^|[\\r\\n;])[ \\t]*(?:export[ \\t]+)?(?:(?:const|let|var)[ \\t]+)?${UPPER_ENV_CREDENTIAL_KEY_NAMES}[ \\t]*=[ \\t]*)([^\\s"'#;,]+)`,
  "gm",
);

export const SENSITIVE_EXACT_OBJECT_KEY_RE = new RegExp(`^(?:${EXACT_JSON_CREDENTIAL_KEY_NAMES})$`);
export const SENSITIVE_ENV_OBJECT_KEY_RE = new RegExp(`^${UPPER_ENV_CREDENTIAL_KEY_NAMES}$`);

const SECRET_EXACT_NAMES = new Set([
  "auth.json", "credentials.json",
  "secrets.json", "secrets.yaml", "secrets.yml",
  "vault.db", "vault.sqlite", "vault.sqlite3", "kubeconfig",
  ".npmrc", ".netrc", ".pypirc",
  "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
]);
const SECRET_DIR_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);
const DOT_CONFIG_CREDENTIAL_PARENTS = new Set([
  ".pi", ".claude", ".cursor", ".codex", ".config", ".mcp", ".gemini", ".agents", ".opencode",
]);
const DOT_CONFIG_SCOPED_SECRET_NAMES = new Set(["mcp.json", "models.json"]);
const W3C_FETCH_CREDENTIALS_VALUES = new Set(["include", "same-origin", "omit"]);
export const HARNESS_REDACTED_SENTINEL_RE = /\[REDACTED(?:_PRIVATE_KEY|\s+name=[^\]]+)?\]/;
const HARNESS_REDACTED_SENTINEL_GLOBAL_RE = /\[REDACTED(?:_PRIVATE_KEY|\s+name=[^\]]+)?\]/g;

export function containsHarnessRedactedSentinel(text: string): boolean {
  return typeof text === "string" && HARNESS_REDACTED_SENTINEL_RE.test(text);
}

export function countHarnessRedactedSentinels(text: string): number {
  if (typeof text !== "string" || !text) return 0;
  let count = 0;
  for (const _ of text.matchAll(HARNESS_REDACTED_SENTINEL_GLOBAL_RE)) count += 1;
  return count;
}

const SYSTEM_SENSITIVE_PREFIXES = [
  "/etc",
  "/private/etc",
  "/proc",
  "/sys",
  "/var/db/dslocal",
  "/private/var/db/dslocal",
];

export function isSensitiveSystemPath(filePath: string): boolean {
  if (typeof filePath !== "string" || !filePath) return false;
  const cleaned = stripReadSelectorSuffix(filePath).replace(/\\/g, "/");
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  for (const prefix of SYSTEM_SENSITIVE_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) return true;
  }
  const segs = lower.split("/").filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    if (segs[i] === "keychains" && i > 0 && segs[i - 1] === "library") return true;
  }
  if (/^[a-z]:\/windows\/system32\/config(?:\/|$)/i.test(lower)) return true;
  return false;
}

export function isDotGitInternalPath(filePath: string): boolean {
  if (typeof filePath !== "string" || !filePath) return false;
  const cleaned = stripReadSelectorSuffix(filePath);
  return /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(cleaned);
}

/**
 * Distinguish restricted read-only subagents (`hasEditOrBash === false`) from normal full-allow sessions.
 */
export function isRestrictedReadOnlyContext(
  ctxOrOpts?: {
    restricted?: boolean;
    readOnly?: boolean;
    tools?: unknown;
    excludedTools?: unknown;
    getActiveTools?: () => unknown;
    getRegisteredTools?: () => unknown;
  },
  extraTools?: unknown,
): boolean {
  if (ctxOrOpts?.restricted === true || ctxOrOpts?.readOnly === true) return true;
  if (ctxOrOpts?.restricted === false || ctxOrOpts?.readOnly === false) return false;
  if (process.env.JEITO_REPL_READONLY === "1") return true;

  const extractNames = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
      const name = typeof item === "string"
        ? item.trim()
        : (item && typeof item === "object" && typeof (item as any).name === "string" ? String((item as any).name).trim() : "");
      if (name) out.push(name);
    }
    return out;
  };

  const toolSources = [
    extraTools,
    ctxOrOpts?.tools,
    typeof ctxOrOpts?.getActiveTools === "function" ? ctxOrOpts.getActiveTools() : undefined,
  ];
  for (const src of toolSources) {
    const names = extractNames(src).filter((n) => n !== "__jeito_rt");
    if (names.length > 0) {
      const hasEditOrBash = names.some((n) => n === "edit" || n === "write" || n === "bash");
      if (hasEditOrBash) return false;
      const hasCoreReadTool = names.some((n) =>
        n === "read" || n === "grep" || n === "refs" || n === "find" || n === "ls" || n === "docs_search" || n === "diff" || n === "codemode",
      );
      if (hasCoreReadTool) return true;
    }
  }

  const excluded = extractNames(ctxOrOpts?.excludedTools);
  if (excluded.length > 0) {
    const exSet = new Set(excluded);
    if (exSet.has("edit") && exSet.has("bash")) return true;
  }

  return false;
}

export function stripReadSelectorSuffix(filePath: string): string {
  if (typeof filePath !== "string") return "";
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  const driveMatch = /^([A-Za-z]:[\\/])(.*)$/.exec(trimmed);
  if (driveMatch) {
    return `${driveMatch[1]}${driveMatch[2]!.replace(/(?:::|:).*$/, "")}`;
  }
  return trimmed.replace(/(?:::|:).*$/, "");
}

export function isSecretWorkspacePath(
  filePath: string,
  optsOrBaseCwd?: string | { rawFilesystemPath?: boolean; baseCwd?: string },
): boolean {
  if (typeof filePath !== "string" || !filePath) return false;
  const rawFs = typeof optsOrBaseCwd === "object" && optsOrBaseCwd !== null && Boolean(optsOrBaseCwd.rawFilesystemPath);
  const baseCwd = typeof optsOrBaseCwd === "string"
    ? optsOrBaseCwd
    : (typeof optsOrBaseCwd === "object" && optsOrBaseCwd !== null ? optsOrBaseCwd.baseCwd : undefined);
  const cleanedPath = rawFs ? filePath.trim() : stripReadSelectorSuffix(filePath);
  if (!cleanedPath) return false;
  const slashPath = cleanedPath.replace(/\\/g, "/");
  const normalized = posix.normalize(slashPath);
  const segments = normalized.split("/").filter((seg: string) => Boolean(seg) && seg !== "." && seg !== "..");
  for (let idx = 0; idx < segments.length; idx++) {
    const lower = segments[idx]!.toLowerCase();
    if (idx < segments.length - 1 && SECRET_DIR_SEGMENTS.has(lower)) return true;
  }
  const base = (segments[segments.length - 1] ?? normalized).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (SECRET_EXACT_NAMES.has(base)) return true;
  if (DOT_CONFIG_SCOPED_SECRET_NAMES.has(base)) {
    if (segments.length <= 1) return true;
    const parentSegments = segments.slice(0, -1).map((seg: string) => seg.toLowerCase());
    if (parentSegments.some((seg: string) => DOT_CONFIG_CREDENTIAL_PARENTS.has(seg))) return true;
    if (baseCwd && isAbsolute(normalized)) {
      const rel = relative(baseCwd.replace(/\\/g, "/"), normalized).replace(/\\/g, "/");
      if (!rel.startsWith("..") && !isAbsolute(rel)) {
        const relSegs = posix.normalize(rel).split("/").filter((seg: string) => Boolean(seg) && seg !== ".");
        if (relSegs.length <= 1) return true;
      }
    }
    if (!parentSegments.some((seg: string) => NON_SECRET_PLUGIN_MANIFEST_DIRS.has(seg))) {
      return true;
    }
  }
  if (/\.(?:pem|key|p12|pfx|jks)$/.test(base)) return true;
  return false;
}

export function stripAnsiSgr(text: string): string {
  if (typeof text !== "string" || !text) return text;
  return text.replace(ANSI_SGR_RE, "");
}

export function isSensitiveKeyName(key: string): boolean {
  return SENSITIVE_EXACT_OBJECT_KEY_RE.test(key) || SENSITIVE_ENV_OBJECT_KEY_RE.test(key);
}

export function isSensitiveCaptureExpression(expr: string): boolean {
  if (typeof expr !== "string" || !expr) return false;
  if (isSensitiveKeyName(expr.trim())) return true;
  for (const m of expr.matchAll(/["']([^"'\\\r\n]+)["']/g)) {
    if (m[1] && isSensitiveKeyName(m[1])) return true;
  }
  for (const m of expr.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    if (m[0] && isSensitiveKeyName(m[0])) return true;
  }
  return false;
}

export function commandTargetsCredentialFile(command: string): boolean {
  if (typeof command !== "string" || !command) return false;
  return CREDENTIAL_FILE_RE.test(command);
}

export function redactSecretsText(text: string, options: { credentialFile?: boolean } = {}): string {
  if (typeof text !== "string" || !text) return text;
  const isW3cCredentialsMode = (prefix: string, val: string): boolean =>
    /\bcredentials\b/i.test(prefix) && W3C_FETCH_CREDENTIALS_VALUES.has(val.trim().toLowerCase());
  let out = text
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(CONTEXTUAL_SK_TOKEN_RE, "$1[REDACTED]")
    .replace(KNOWN_TOKEN_PREFIX_RE, "[REDACTED]")
    .replace(GOOGLE_OAUTH_TOKEN_RE, "[REDACTED]")
    .replace(BEARER_RE, "$1[REDACTED]")
    .replace(JSON_CREDENTIAL_KEY_RE, (full, prefix, val) => (
      val === "[REDACTED]" || isW3cCredentialsMode(prefix, val) ? full : `${prefix}"[REDACTED]"`
    ))
    .replace(JSON_ENV_CREDENTIAL_KEY_RE, (full, prefix, val) => (
      val === "[REDACTED]" ? full : `${prefix}"[REDACTED]"`
    ))
    .replace(JS_INSPECT_CREDENTIAL_KEY_RE, (full, prefix, quote, val) => (
      val === "[REDACTED]" || isW3cCredentialsMode(prefix, val) ? full : `${prefix}${quote}[REDACTED]${quote}`
    ))
    .replace(JS_INSPECT_ENV_CREDENTIAL_KEY_RE, (full, prefix, quote, val) => (
      val === "[REDACTED]" ? full : `${prefix}${quote}[REDACTED]${quote}`
    ))
    .replace(URL_QUERY_CREDENTIAL_RE, (full, prefix, val) => (
      val === "[REDACTED]" ? full : `${prefix}[REDACTED]`
    ))
    .replace(ENV_QUOTED_ASSIGNMENT_RE, (full, prefix, _varName, dqVal, sqVal) => {
      const quote = dqVal !== undefined ? "\"" : "'";
      const val = String(dqVal ?? sqVal ?? "");
      return val.trim() === "[REDACTED]" ? full : `${prefix}${quote}[REDACTED]${quote}`;
    })
    .replace(ENV_BARE_ASSIGNMENT_RE, (full, prefix, val) => (
      val === "[REDACTED]" ? full : `${prefix}[REDACTED]`
    ));
  if (options.credentialFile) {
    out = out.replace(JSON_GENERIC_KEY_RE, (full, prefix, val) => (
      val === "[REDACTED]" ? full : `${prefix}"[REDACTED]"`
    ));
  }
  return out;
}

/**
 * Redact actual embedded secret values (PEM private keys, sk-/ghp_/AKIA/AIza/ya29 token literals,
 * Bearer tokens, and ALL-UPPERCASE env assignments) without mangling normal source-code JS/TS/Python
 * object properties like `credentials: 'include'`, `accessToken: 'test-token'`, or UI labels.
 */
export function redactSourceSafeSecretsText(text: string): string {
  if (typeof text !== "string" || !text) return text;
  return text
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(CONTEXTUAL_SK_TOKEN_RE, "$1[REDACTED]")
    .replace(KNOWN_TOKEN_PREFIX_RE, "[REDACTED]")
    .replace(GOOGLE_OAUTH_TOKEN_RE, "[REDACTED]")
    .replace(BEARER_RE, "$1[REDACTED]")
    .replace(JSON_ENV_CREDENTIAL_KEY_RE, (full, prefix, val) => (
      val === "[REDACTED]" ? full : `${prefix}"[REDACTED]"`
    ))
    .replace(JS_INSPECT_ENV_CREDENTIAL_KEY_RE, (full, prefix, quote, val) => (
      val === "[REDACTED]" ? full : `${prefix}${quote}[REDACTED]${quote}`
    ))
    .replace(ENV_QUOTED_ASSIGNMENT_RE, (full, prefix, varName, dqVal, sqVal) => {
      const quote = dqVal !== undefined ? "\"" : "'";
      const val = String(dqVal ?? sqVal ?? "");
      const trimmedVal = val.trim();
      if (trimmedVal === "[REDACTED]") return full;
      const isCodeDecl = /\b(?:const|let|var)\b/.test(String(prefix));
      if (isCodeDecl) {
        if (!SOURCE_CODE_SECRET_CONST_NAME_RE.test(String(varName ?? ""))) return full;
        if (trimmedVal.length < 6 || trimmedVal.startsWith("/")) return full;
      }
      return `${prefix}${quote}[REDACTED]${quote}`;
    });
}

export function redactSecretsValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === "string") return redactSecretsText(value) as T;
  if (!value || typeof value !== "object") return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);
  if (Array.isArray(value)) {
    return value.map(item => redactSecretsValue(item, seen)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && v.length > 0 && isSensitiveKeyName(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactSecretsValue(v, seen);
    }
  }
  return out as T;
}
