// Direct structured-data fast-path helpers for JSON and YAML/OpenAPI endpoints.
// Keeps API/spec responses off HTML readability, preserves lossless formatted
// bodies in .cache/web/, and summarizes >5K-token payloads with top-level keys
// and exact 1-based cache line anchors.
import { parse as parseYaml } from "yaml";
import { parseRawGitHubUrl } from "./github.ts";

export type StructuredKind = "json" | "yaml";

const JSON_CONTENT_TYPE_RE = /\b(?:application\/(?:[\w.+-]+\+)?json|text\/json)\b/i;
const YAML_CONTENT_TYPE_RE = /\b(?:application\/(?:[\w.+-]+\+)?(?:x-)?yaml|text\/(?:x-)?yaml)\b/i;
const API_HOST_RE = /^(?:api|[\w-]+-api|openapi|swagger|graphql)\./i;
const API_PATH_RE = /\/(?:api|openapi|swagger|graphql)(?:\/|$)/i;
const SPEC_FORMAT_QUERY_RE = /^(?:json|yaml|yml)$/i;

export function isJsonContentType(contentType?: string): boolean {
  return Boolean(contentType && JSON_CONTENT_TYPE_RE.test(contentType));
}

export function isYamlContentType(contentType?: string): boolean {
  return Boolean(contentType && YAML_CONTENT_TYPE_RE.test(contentType));
}

export function structuredKindFromContentType(contentType?: string): StructuredKind | undefined {
  if (isJsonContentType(contentType)) return "json";
  if (isYamlContentType(contentType)) return "yaml";
  return undefined;
}

export function structuredKindFromUrl(raw: string): StructuredKind | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  // github.com blob/tree URLs are HTML pages owned by the native GitHub handler.
  if (host === "github.com" || host === "www.github.com") return undefined;
  const pathname = url.pathname.toLowerCase();
  if (pathname.endsWith(".json") || pathname.endsWith(".jsonld") || pathname.endsWith(".geojson")) return "json";
  if (pathname.endsWith(".yaml") || pathname.endsWith(".yml")) return "yaml";
  return undefined;
}

/** True when a URL is an explicit JSON/YAML file or a likely JSON/YAML API endpoint
 *  that should try a direct SSRF-guarded HTTP fetch before invoking HTML extraction. */
export function isStructuredEndpointUrl(raw: string): { candidate: boolean; explicit: boolean; expectedKind?: StructuredKind } {
  const extKind = structuredKindFromUrl(raw);
  if (extKind) return { candidate: true, explicit: true, expectedKind: extKind };
  if (parseRawGitHubUrl(raw)) return { candidate: false, explicit: false };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { candidate: false, explicit: false };
  }
  const host = url.hostname.toLowerCase();
  if (host === "github.com" || host === "www.github.com") return { candidate: false, explicit: false };
  const formatParam = url.searchParams.get("format") ?? url.searchParams.get("alt") ?? "";
  if (SPEC_FORMAT_QUERY_RE.test(formatParam)) {
    return {
      candidate: true,
      explicit: false,
      expectedKind: formatParam.toLowerCase() === "json" ? "json" : "yaml",
    };
  }
  if (API_HOST_RE.test(host) || API_PATH_RE.test(url.pathname)) {
    return { candidate: true, explicit: false };
  }
  return { candidate: false, explicit: false };
}

/** Detect JSON or YAML content from contentType, URL, or body shape. */
export function detectStructuredKind(opts: { contentType?: string; url?: string; body?: string }): StructuredKind | undefined {
  const byCt = structuredKindFromContentType(opts.contentType);
  if (byCt) return byCt;
  const byUrl = opts.url ? structuredKindFromUrl(opts.url) : undefined;
  if (byUrl) return byUrl;
  const trimmed = opts.body?.trimStart() ?? "";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Normalize valid JSON with 2-space indentation so cached files are greppable and
 *  line-addressable while keeping structured data lossless. YAML stays exact. */
export function formatStructuredContent(raw: string, kind: StructuredKind): { content: string; contentType: string; parsed?: unknown } {
  if (kind === "json") {
    try {
      const parsed = JSON.parse(raw);
      return {
        content: `${JSON.stringify(parsed, null, 2)}\n`,
        contentType: "application/json",
        parsed,
      };
    } catch {
      return { content: raw, contentType: "application/json" };
    }
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    parsed = undefined;
  }
  return {
    content: raw.endsWith("\n") ? raw : `${raw}\n`,
    contentType: "application/yaml",
    parsed,
  };
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (value.length === 0) return "array[0]";
    const first = value[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const keys = Object.keys(first as Record<string, unknown>).slice(0, 6);
      return `array[${value.length}] of {${keys.join(", ")}${Object.keys(first as Record<string, unknown>).length > 6 ? ", …" : ""}}`;
    }
    return `array[${value.length}] of ${typeof first}`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    const preview = keys.slice(0, 6).join(", ");
    return `object{${keys.length} keys${preview ? `: ${preview}${keys.length > 6 ? ", …" : ""}` : ""}}`;
  }
  if (typeof value === "string") {
    const clean = value.replace(/\s+/g, " ").trim();
    const snippet = clean.length > 70 ? `${clean.slice(0, 67)}…` : clean;
    return JSON.stringify(snippet);
  }
  return String(value);
}

function findTopLevelKeyLines(body: string, kind: StructuredKind, keys: string[]): Map<string, number> {
  const lines = body.split("\n");
  const result = new Map<string, number>();
  const keySet = new Set(keys);
  for (let i = 0; i < lines.length && result.size < keySet.size; i += 1) {
    const line = lines[i]!;
    if (kind === "json") {
      const m = /^  "((?:\\.|[^"\\])+)"\s*:/.exec(line);
      if (m) {
        try {
          const decoded = JSON.parse(`"${m[1]}"`) as string;
          if (keySet.has(decoded) && !result.has(decoded)) result.set(decoded, i + 1);
        } catch {
          if (keySet.has(m[1]!) && !result.has(m[1]!)) result.set(m[1]!, i + 1);
        }
      }
    } else {
      const m = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_./-]+))\s*:/.exec(line);
      const key = m?.[1] ?? m?.[2] ?? m?.[3];
      if (key && keySet.has(key) && !result.has(key)) result.set(key, i + 1);
    }
  }
  return result;
}

const MAX_SUMMARY_KEYS = 25;
const MAX_OPENAPI_PATHS = 20;
const MAX_PREVIEW_LINES = 40;
const MAX_PREVIEW_CHARS = 3_200;

export function renderStructuredSummary(opts: {
  head: string;
  body: string;
  bodyStartLine: number;
  kind: StructuredKind;
  path: string;
}): string {
  const lines = opts.body.split("\n");
  const offset = opts.bodyStartLine - 1;
  let parsed: unknown;
  try {
    parsed = opts.kind === "json" ? JSON.parse(opts.body) : parseYaml(opts.body);
  } catch {
    parsed = undefined;
  }

  const out: string[] = [
    opts.head,
    `Format: ${opts.kind.toUpperCase()} (lossless cached file · ${lines.length} body lines · read lines ${opts.bodyStartLine}-${offset + lines.length})`,
  ];

  if (Array.isArray(parsed)) {
    out.push("", `## Top-level structure: root ${describeValue(parsed)}`);
  } else if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    const keyLines = findTopLevelKeyLines(opts.body, opts.kind, keys);
    out.push("", `## Top-level keys (${keys.length})`);
    for (const key of keys.slice(0, MAX_SUMMARY_KEYS)) {
      const relLine = keyLines.get(key);
      const lineHint = relLine !== undefined ? ` (cache line ${offset + relLine})` : "";
      out.push(`- ${key}${lineHint}: ${describeValue(record[key])}`);
    }
    if (keys.length > MAX_SUMMARY_KEYS) {
      out.push(`- … ${keys.length - MAX_SUMMARY_KEYS} more top-level keys`);
    }

    // OpenAPI / AsyncAPI convenience index: surface paths/channels & schema names.
    const pathsObj = record.paths && typeof record.paths === "object" && !Array.isArray(record.paths)
      ? (record.paths as Record<string, unknown>)
      : undefined;
    if (pathsObj) {
      const routeKeys = Object.keys(pathsObj);
      out.push("", `## OpenAPI paths (${routeKeys.length})`);
      for (const route of routeKeys.slice(0, MAX_OPENAPI_PATHS)) {
        const methods = pathsObj[route] && typeof pathsObj[route] === "object" && !Array.isArray(pathsObj[route])
          ? Object.keys(pathsObj[route] as Record<string, unknown>).filter((k) => /^(get|post|put|patch|delete|head|options|trace)$/i.test(k)).map((k) => k.toUpperCase())
          : [];
        out.push(`- ${route}${methods.length ? ` [${methods.join(", ")}]` : ""}`);
      }
      if (routeKeys.length > MAX_OPENAPI_PATHS) {
        out.push(`- … ${routeKeys.length - MAX_OPENAPI_PATHS} more paths`);
      }
    }
    const components = record.components && typeof record.components === "object" && !Array.isArray(record.components)
      ? (record.components as Record<string, unknown>)
      : undefined;
    const schemas = components?.schemas && typeof components.schemas === "object" && !Array.isArray(components.schemas)
      ? Object.keys(components.schemas as Record<string, unknown>)
      : [];
    if (schemas.length > 0) {
      const shown = schemas.slice(0, 20).join(", ");
      out.push("", `## Schemas (${schemas.length}): ${shown}${schemas.length > 20 ? `, … (+${schemas.length - 20})` : ""}`);
    }
  } else {
    out.push("", "## Top-level structure: raw structured text (parse skipped)");
  }

  let preview = lines.slice(0, MAX_PREVIEW_LINES).join("\n");
  if (preview.length > MAX_PREVIEW_CHARS) {
    preview = `${preview.slice(0, MAX_PREVIEW_CHARS)}\n…`;
  } else if (lines.length > MAX_PREVIEW_LINES) {
    preview = `${preview}\n…`;
  }
  out.push(
    "",
    `## Preview (cache lines ${opts.bodyStartLine}-${offset + Math.min(lines.length, MAX_PREVIEW_LINES)})`,
    "```" + opts.kind,
    preview,
    "```",
    "",
    (() => {
      const sampleKey = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (Object.keys(parsed as Record<string, unknown>)[0] ?? "key").replace(/\//g, "\\/")
        : "key";
      return `Full lossless ${opts.kind.toUpperCase()} retained at \`${opts.path}\` — slice with \`read(${JSON.stringify(`${opts.path}?/${sampleKey}/`)})\` or parse in \`codemode\`.`;
    })(),
  );
  return out.join("\n");
}
