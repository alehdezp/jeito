// Canonical intent-tolerant argument normalization for jeito tools.
// Runs in prepareArguments (before Pi's Ajv additionalProperties:false check) and
// idempotently at the top of execute() so direct/gateway callers get identical behavior.
// Rule: silently normalize unambiguous agent aliases and strip nullish extras;
// fail closed on genuine contradictions, unknown filter keys, and retired v2 fields.
// Maintained as byte-identical copies in shared/, shell/, codeweave-pi/, and websift/.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function expandTildeLocal(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

type PlainObj = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObj {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Clone object and strip all keys whose value is null or undefined. */
function cloneDroppingNullish(raw: PlainObj): PlainObj {
  const out: PlainObj = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) continue;
    out[key] = value;
  }
  return out;
}

/** Clone object and strip unknown keys whose value is null or undefined (never strips known schema keys). */
function cloneDroppingUnknownNullish(raw: PlainObj, knownKeys: ReadonlySet<string>): PlainObj {
  const out: PlainObj = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((value === null || value === undefined) && !knownKeys.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function stableComparable(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value.trim());
  if (Array.isArray(value)) return JSON.stringify(value.map(item => (typeof item === "string" ? item.trim() : item)));
  return JSON.stringify(value);
}

function aliasScalarStringStrict(out: PlainObj, alias: string, target: string, toolName: string): void {
  const value = out[alias];
  if (value === undefined) return;
  if (typeof value !== "string") return;
  if (out[target] === undefined) {
    out[target] = value;
    delete out[alias];
  } else if (typeof out[target] === "string" && (out[target] as string).trim() === value.trim()) {
    delete out[alias];
  } else {
    throw new Error(`${toolName}: conflicting '${alias}' (${JSON.stringify(value)}) and '${target}' (${JSON.stringify(out[target])}) provided.`);
  }
}

function aliasValueStrict(out: PlainObj, alias: string, target: string, toolName: string): void {
  const value = out[alias];
  if (value === undefined) return;
  if (out[target] === undefined) {
    out[target] = value;
    delete out[alias];
  } else if (stableComparable(out[target]) === stableComparable(value)) {
    delete out[alias];
  } else {
    throw new Error(`${toolName}: conflicting '${alias}' (${JSON.stringify(value)}) and '${target}' (${JSON.stringify(out[target])}) provided.`);
  }
}

function toStringArray(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value) && value.every(item => typeof item === "string")) {
    return value.map(item => item.trim()).filter(Boolean);
  }
  return undefined;
}

function aliasStringListStrict(out: PlainObj, alias: string, target: string, toolName: string): void {
  const value = out[alias];
  if (value === undefined) return;
  const aliasArr = toStringArray(value);
  if (aliasArr === undefined) return;
  if (out[target] === undefined) {
    out[target] = aliasArr;
    delete out[alias];
    return;
  }
  const targetArr = toStringArray(out[target]);
  if (targetArr !== undefined && JSON.stringify(targetArr) === JSON.stringify(aliasArr)) {
    out[target] = targetArr;
    delete out[alias];
    return;
  }
  throw new Error(`${toolName}: conflicting '${alias}' (${JSON.stringify(value)}) and '${target}' (${JSON.stringify(out[target])}) provided.`);
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function rejectUnknownKeys(out: PlainObj, knownKeys: ReadonlySet<string>, toolName: string): void {
  const unknown = Object.keys(out).filter(key => out[key] !== undefined && !knownKeys.has(key));
  if (unknown.length > 0) {
    for (const key of unknown) delete out[key];
    const warnSym = Symbol.for("jeito.normalizerWarnings.v1");
    const existing = Array.isArray((out as Record<symbol, unknown>)[warnSym])
      ? ([...(out as Record<symbol, string[]>)[warnSym]!] as string[])
      : [];
    existing.push(`${toolName}: ignored unrecognized parameter(s): ${unknown.join(", ")}.`);
    Object.defineProperty(out, warnSym, { value: existing, enumerable: false, configurable: true });
  }
}

function normalizeRelPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function pathsMatchEditHeader(supplied: string, header: string): boolean {
  const a = normalizeRelPath(supplied);
  const b = normalizeRelPath(header);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.startsWith("/") && !b.startsWith("/") && a.endsWith(`/${b}`)) return true;
  if (b.startsWith("/") && !a.startsWith("/") && b.endsWith(`/${a}`)) return true;
  return false;
}

const PATH_EXTENSION_ALLOWLIST = new Set([
  ".ts", ".tsx", ".mts", ".cts",
  ".js", ".jsx", ".mjs", ".cjs",
  ".rs", ".py", ".pyi", ".go", ".java", ".kt", ".kts",
  ".c", ".h", ".cpp", ".hpp", ".cc", ".rb", ".php", ".swift", ".cs", ".scala", ".ex", ".exs",
  ".md", ".mdx", ".markdown",
  ".json", ".jsonc", ".yaml", ".yml", ".toml",
  ".sh", ".bash", ".zsh", ".fish",
  ".css", ".scss", ".html", ".xml", ".sql", ".txt", ".lock", ".env", ".cfg", ".ini", ".conf", ".csv", ".svg",
]);

function looksLikeFilePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes("/") || trimmed.includes("\\")) return true;
  if (trimmed.startsWith(".")) return true;
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = trimmed.slice(dot).toLowerCase();
  return PATH_EXTENSION_ALLOWLIST.has(ext);
}

/** Return minimum colon index after any Windows drive prefix (e.g. `C:\...` -> 2, else 1). */
export function minSplitIdxForPath(rawPath: string): number {
  return /^[A-Za-z]:/.test(rawPath.trim()) ? 2 : 1;
}

/**
 * True when a `read` path uses single-colon `path:Symbol` shorthand for a single-segment
 * identifier (NOT `:full`, `:raw`, `:L10`, line ranges, Windows drive `C:\...`, or anything
 * ending in / followed by `:raw` or `:full`).
 */
export function isSingleColonSymbolAlias(rawSpec: string): boolean {
  const trimmed = rawSpec.trim();
  if (!trimmed || trimmed.includes(",") || trimmed.includes("::")) return false;
  const minSplitIdx = minSplitIdxForPath(trimmed);
  const rest = trimmed.slice(minSplitIdx);
  const relColon = rest.indexOf(":");
  if (relColon < 0) return false;
  const colonIdx = minSplitIdx + relColon;
  // Must have strictly one selector colon after the drive prefix (excludes :sym:raw, :sym:full, :full:raw, a:b:c).
  if (trimmed.indexOf(":", colonIdx + 1) !== -1) return false;
  const base = trimmed.slice(0, colonIdx);
  const suffix = trimmed.slice(colonIdx + 1);
  if (!base || /[\\/]$/.test(base)) return false;
  if (/^(?:https?|file|ftp|mailto|data|ssh|jeito)$/i.test(base)) return false;
  if (!looksLikeFilePath(base)) return false;
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(suffix)) return false;
  if (/^(?:full|raw|skeleton|L\d+)$/i.test(suffix)) return false;
  return true;
}

function rewriteSingleColonSymbolAlias(rawSpec: string): string {
  if (!isSingleColonSymbolAlias(rawSpec)) return rawSpec;
  const trimmed = rawSpec.trim();
  const minSplitIdx = minSplitIdxForPath(trimmed);
  const colonIdx = minSplitIdx + trimmed.slice(minSplitIdx).indexOf(":");
  return `${trimmed.slice(0, colonIdx)}::${trimmed.slice(colonIdx + 1)}`;
}

function hasInlineReadSelector(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (/^jeito:playbooks\//i.test(trimmed)) {
    const afterScheme = trimmed.slice("jeito:playbooks/".length);
    return /(?::(?:-?\d|L\d)|::|:full(?::raw)?$|:raw$)/i.test(afterScheme);
  }
  const framePrefixMatch = /^(?:frame:(?:sh|cm|tool|web|sa|prompt|draft|ev):[^:\s/]+|(?:sh|cm|tool|web|sa|prompt|draft):[^:\s/]+|ev_[A-Za-z0-9_-]+)/i.exec(trimmed);
  if (framePrefixMatch) {
    const afterFrame = trimmed.slice(framePrefixMatch[0].length);
    return /(?::(?:-?\d|L\d)|::|:full(?::raw)?$|:raw$)/i.test(afterFrame);
  }
  const minSplitIdx = minSplitIdxForPath(trimmed);
  return /(?::(?:-?\d|L\d)|::|:full(?::raw)?$|:raw$)/i.test(trimmed.slice(minSplitIdx));
}

const READ_KNOWN = new Set([
  "path", "paths", "cwd", "connect", "fresh", "dedupe",
  "lines", "tail", "symbol", "section", "mode", "full", "redactSecrets", "expect",
  "grep", "context",
]);
const GREP_KNOWN = new Set([
  "pattern", "patterns", "ast", "query", "target", "paths", "cwd", "syntax", "output", "case",
  "glob", "visibility", "contextLines", "focus", "cursor", "expand", "expandTests", "expect",
  "maxEntries",
]);
const REFS_KNOWN = new Set([
  "target", "queries", "include", "bridgeTo", "to", "runtimeOnly", "includeTests", "includeExternalRepos", "cycles", "cwd", "view", "limit", "expect",
]);
const FIND_KNOWN = new Set(["pattern", "patterns", "scope", "cwd", "type", "visibility", "sort", "budget", "maxEntries"]);
const LS_KNOWN = new Set(["path", "cwd", "view", "depth", "glob", "visibility", "sort", "budget", "maxEntries"]);
const DIFF_KNOWN = new Set(["root", "cwd", "source", "scope", "a", "b", "view", "search", "expand", "budget", "includeUntracked", "maxEntries"]);
const EDIT_KNOWN = new Set(["input", "verify", "cwd", "shadow", "commitShadow"]);
const WRITE_KNOWN = new Set(["path", "content", "overwrite", "files", "verify", "lsp", "cwd", "fromFrame"]);
const BASH_KNOWN = new Set(["command", "id", "action", "background", "wait", "mode", "raw", "cwd", "stdin"]);
const JOBS_KNOWN = new Set(["id", "ids", "mode", "wait", "untilMatch", "filter", "lines", "delta", "signal"]);
const CODEMODE_KNOWN = new Set(["code", "background", "interpreter", "data", "id", "action", "cwd", "resume", "timeoutMs"]);
const LSP_VALIDATE_KNOWN = new Set(["paths", "root", "cwd", "limit", "includeWarnings", "changedOnly"]);
const WEB_FETCH_KNOWN = new Set(["urls", "mode", "objective", "query_terms", "focus", "wait"]);
const WEB_SEARCH_KNOWN = new Set([
  "query", "queries", "lane", "freshness", "country", "count",
  "searchType", "category", "includeDomains", "excludeDomains",
  "fromDate", "toDate", "includeText",
  "handles", "excludeHandles", "parallelToolCalls",
]);
const DOCS_SEARCH_KNOWN = new Set(["query", "queries", "path", "glob", "scope", "cwd", "includeWebCache", "page", "limit", "view"]);
const CONTEXT7_KNOWN = new Set(["library", "query", "version", "libraryId", "mode", "topic"]);
const WEB_ANSWER_KNOWN = new Set(["question"]);
const WEB_LOOKUP_KNOWN = new Set(["source", "query", "limit", "page", "sortBy", "category", "occupation", "language"]);

function formatStructuredLines(linesValue: unknown): string | undefined {
  if (typeof linesValue === "string") {
    const trimmed = linesValue.trim().replace(/^:/, "");
    return trimmed || undefined;
  }
  if (Array.isArray(linesValue) && linesValue.length >= 1) {
    const start = Number(linesValue[0]);
    const end = linesValue.length >= 2 && linesValue[1] !== undefined && linesValue[1] !== null ? Number(linesValue[1]) : undefined;
    if (Number.isFinite(start) && start >= 1) {
      const s = Math.floor(start);
      if (end !== undefined && Number.isFinite(end) && end >= s) return `${s}..${Math.floor(end)}`;
      return `${s}-`;
    }
  }
  if (isPlainObject(linesValue)) {
    const start = Number(linesValue.start ?? linesValue.from);
    const end = linesValue.end !== undefined ? Number(linesValue.end) : linesValue.to !== undefined ? Number(linesValue.to) : undefined;
    if (Number.isFinite(start) && start >= 1) {
      const s = Math.floor(start);
      if (end !== undefined && Number.isFinite(end) && end >= s) return `${s}..${Math.floor(end)}`;
      return `${s}-`;
    }
  }
  return undefined;
}

export function normalizeReadArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, READ_KNOWN);

  aliasScalarStringStrict(out, "root", "cwd", "read");
  aliasScalarStringStrict(out, "workdir", "cwd", "read");

  for (const alias of ["file_path", "file"] as const) {
    if (Array.isArray(out[alias])) {
      aliasValueStrict(out, alias, "paths", "read");
    } else {
      aliasScalarStringStrict(out, alias, "path", "read");
    }
  }

  // path: string[] -> paths; paths: "single" -> path (or [single] if path already set)
  if (Array.isArray(out.path)) {
    if (out.paths === undefined) {
      out.paths = out.path;
      delete out.path;
    } else if (stableComparable(out.paths) === stableComparable(out.path)) {
      delete out.path;
    } else {
      throw new Error("read: conflicting 'path' array and 'paths' provided.");
    }
  }
  if (typeof out.paths === "string") {
    if (out.path === undefined) {
      out.path = out.paths;
      delete out.paths;
    } else if (typeof out.path === "string" && out.path.trim() === out.paths.trim()) {
      delete out.paths;
    } else {
      out.paths = [out.paths];
    }
  }

  // Normalize single-colon path:Symbol -> path::Symbol (with Windows drive shield)
  if (typeof out.path === "string") {
    out.path = rewriteSingleColonSymbolAlias(out.path);
  }
  if (Array.isArray(out.paths)) {
    out.paths = out.paths.map(item => (typeof item === "string" ? rewriteSingleColonSymbolAlias(item) : item));
  }

  // Silent aliases for read({ grep, context })
  aliasScalarStringStrict(out, "filter", "grep", "read");
  aliasScalarStringStrict(out, "pattern", "grep", "read");
  for (const ctxAlias of ["contextLines", "C"] as const) {
    if (out[ctxAlias] === undefined) continue;
    const aliasNum = parseFiniteNumber(out[ctxAlias]);
    if (aliasNum === undefined) continue;
    if (out.context === undefined) {
      out.context = aliasNum;
      delete out[ctxAlias];
    } else {
      const targetNum = parseFiniteNumber(out.context);
      if (targetNum !== undefined && Math.trunc(targetNum) === Math.trunc(aliasNum)) {
        delete out[ctxAlias];
      } else {
        throw new Error(`read: conflicting '${ctxAlias}' (${JSON.stringify(out[ctxAlias])}) and 'context' (${JSON.stringify(out.context)}) provided.`);
      }
    }
  }
  if (typeof out.context === "number" && Number.isFinite(out.context)) {
    out.context = Math.max(0, Math.min(20, Math.trunc(out.context)));
  } else if (typeof out.context === "string" && /^-?\d+$/.test(out.context.trim())) {
    out.context = Math.max(0, Math.min(20, Number.parseInt(out.context.trim(), 10)));
  }

  // Inline grep shorthand: read("big.ts?/CREATE TABLE/") or read("big.ts?/CREATE TABLE/i")
  if (typeof out.path === "string") {
    const inlineGrepMatch = /^(.+?)\?\/(.+)\/([ims]*)$/.exec(out.path.trim());
    if (inlineGrepMatch && inlineGrepMatch[1] && inlineGrepMatch[2]) {
      const basePath = inlineGrepMatch[1].trim();
      const flags = inlineGrepMatch[3] ?? "";
      const extracted = flags ? `/${inlineGrepMatch[2]}/${flags}` : inlineGrepMatch[2];
      if (out.grep === undefined) {
        out.grep = extracted;
        out.path = rewriteSingleColonSymbolAlias(basePath);
      } else if (typeof out.grep === "string" && (out.grep.trim() === extracted || out.grep.trim() === inlineGrepMatch[2])) {
        out.path = rewriteSingleColonSymbolAlias(basePath);
      } else {
        throw new Error(`read: conflicting inline grep (${JSON.stringify(extracted)}) and 'grep' (${JSON.stringify(out.grep)}) provided.`);
      }
    }
  }

  if (typeof out.ifHash === "string") {
    const hash = out.ifHash.trim().replace(/^#/, "");
    delete out.ifHash;
    if (/^[0-9a-f]{4,16}$/i.test(hash) && typeof out.path === "string" && out.path.trim() && !out.path.includes("#")) {
      out.path = `${out.path.trim()}#${hash.toUpperCase()}`;
    }
  }
  if (typeof out.selector === "string") {
    const sel = out.selector.trim();
    delete out.selector;
    if (sel && typeof out.path === "string" && out.path.trim()) {
      const base = out.path.trim();
      if (sel.startsWith(":")) out.path = `${base}${sel}`;
      else if (/^(?:-\d+|L?\d+(?:(?:\.\.|[-+])L?\d*)?)$/i.test(sel) || sel === "full" || sel === "raw") out.path = `${base}:${sel}`;
      else out.path = `${base}::${sel}`;
    }
  }

  if (out.tail !== undefined) {
    const parsedTail = parseFiniteNumber(out.tail);
    if (parsedTail === undefined || !Number.isInteger(parsedTail) || parsedTail < 1) {
      throw new Error("Read refused: tail must be a positive integer (>= 1).");
    }
    const appendTail = (rawEntry: string): string => {
      const trimmed = rawEntry.trim();
      if (!trimmed) return rawEntry;
      let work = trimmed;
      let rawSuffix = "";
      if (work.toLowerCase().endsWith("::raw")) {
        rawSuffix = work.slice(-5);
        work = work.slice(0, -5);
      } else if (work.toLowerCase().endsWith(":raw")) {
        rawSuffix = work.slice(-4);
        work = work.slice(0, -4);
      }
      if (hasInlineReadSelector(work)) {
        throw new Error("Read refused: path already carries a selector; do not pass both inline selector and tail.");
      }
      return `${work}:-${parsedTail}${rawSuffix}`;
    };
    if (typeof out.path === "string" && out.path.trim()) {
      out.path = appendTail(out.path);
    }
    if (Array.isArray(out.paths)) {
      out.paths = out.paths.map((item) => (typeof item === "string" ? appendTail(item) : item));
    }
    delete out.tail;
  }

  const hasStartEnd = typeof out.startLine === "number" || typeof out.endLine === "number";
  const hasOffsetLimit = typeof out.offset === "number" || typeof out.limit === "number";
  if ((hasStartEnd || hasOffsetLimit) && typeof out.path === "string" && out.path.trim()) {
    const base = out.path.trim();
    if (hasInlineReadSelector(base)) {
      throw new Error("Read refused: path already carries a selector; do not pass both inline selector and offset/startLine.");
    }
    if (hasStartEnd) {
      const start = typeof out.startLine === "number" && Number.isFinite(out.startLine) ? Math.max(1, Math.floor(out.startLine)) : 1;
      const end = typeof out.endLine === "number" && Number.isFinite(out.endLine) ? Math.max(start, Math.floor(out.endLine)) : undefined;
      out.path = end !== undefined ? `${base}:${start}..${end}` : `${base}:${start}-`;
    } else {
      const start = typeof out.offset === "number" && Number.isFinite(out.offset) ? Math.max(1, Math.floor(out.offset)) : 1;
      const limit = typeof out.limit === "number" && Number.isFinite(out.limit) ? Math.max(1, Math.floor(out.limit)) : undefined;
      out.path = limit !== undefined ? `${base}:${start}+${limit}` : `${base}:${start}-`;
    }
    delete out.startLine;
    delete out.endLine;
    delete out.offset;
    delete out.limit;
  }

  // Fold structured { lines, symbol, section, mode } onto path when path is a single bare path.
  if (typeof out.path === "string" && out.path.trim()) {
    const chunks: string[] = [];
    const linesChunk = formatStructuredLines(out.lines);
    if (linesChunk) chunks.push(linesChunk);
    if (typeof out.symbol === "string" && out.symbol.trim()) {
      chunks.push(out.symbol.trim().replace(/^:+/, ""));
    }
    if (typeof out.section === "string" && out.section.trim()) {
      chunks.push(out.section.trim().replace(/^:+/, ""));
    }
    const modeStr = typeof out.mode === "string" ? out.mode.trim().toLowerCase() : "";
    let base = out.path.trim();
    if (chunks.length > 0 && !hasInlineReadSelector(base)) {
      const sep = chunks.length === 1 && !/^L?\d+/i.test(chunks[0]!) ? "::" : ":";
      base = `${base}${sep}${chunks.join(",")}`;
    }
    if (modeStr === "full" && !/:full(?::raw)?$/i.test(base)) {
      base = `${base}:full`;
    } else if (modeStr === "raw" && !/:raw$/i.test(base)) {
      base = `${base}:raw`;
    }
    out.path = base;
    if (out.lines !== undefined) delete out.lines;
    if (out.symbol !== undefined) delete out.symbol;
    if (out.section !== undefined) delete out.section;
    if (out.mode !== undefined && (modeStr === "full" || modeStr === "raw" || modeStr === "default" || modeStr === "")) {
      delete out.mode;
    }
  }
  if (typeof out.full === "boolean") {
    if (out.full === true) {
      if (typeof out.path === "string" && out.path.trim() && !/:(?:full|raw)(?::raw)?$/i.test(out.path.trim())) {
        out.path = `${out.path.trim()}:full`;
      }
      if (Array.isArray(out.paths)) {
        out.paths = out.paths.map(item =>
          typeof item === "string" && item.trim() && !/:(?:full|raw)(?::raw)?$/i.test(item.trim())
            ? `${item.trim()}:full`
            : item,
        );
      }
    }
    delete out.full;
  }

  return out;
}

function splitWildcardPath(rawPath: string): { basePath?: string; glob: string } | undefined {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (!normalized || !/[*?[{]/.test(normalized)) return undefined;
  const segments = normalized.split("/");
  const firstGlobIdx = segments.findIndex(seg => /[*?[{]/.test(seg));
  if (firstGlobIdx < 0) return undefined;
  if (firstGlobIdx === 0) {
    return { glob: normalized };
  }
  const basePath = segments.slice(0, firstGlobIdx).join("/");
  const glob = segments.slice(firstGlobIdx).join("/");
  return { basePath: basePath || undefined, glob };
}

function normalizeSoftLimitToMaxEntries(out: PlainObj, toolName: string): void {
  if (out.limit === undefined) return;
  const num = parseFiniteNumber(out.limit);
  if (num === undefined || num < 1) {
    throw new Error(`${toolName}: 'limit' must be a positive integer (received ${JSON.stringify(out.limit)}).`);
  }
  const capped = Math.max(1, Math.min(2_000, Math.trunc(num)));
  if (out.maxEntries === undefined) {
    out.maxEntries = capped;
  } else {
    const existing = parseFiniteNumber(out.maxEntries);
    if (existing !== undefined) out.maxEntries = Math.min(Math.max(1, Math.trunc(existing)), capped);
  }
  delete out.limit;
}

export function normalizeGrepArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, GREP_KNOWN);
  normalizeSoftLimitToMaxEntries(out, "grep");

  aliasScalarStringStrict(out, "query", "pattern", "grep");
  aliasScalarStringStrict(out, "q", "pattern", "grep");
  aliasValueStrict(out, "path", "paths", "grep");
  aliasValueStrict(out, "file", "paths", "grep");
  aliasValueStrict(out, "files", "paths", "grep");
  aliasValueStrict(out, "dir", "paths", "grep");
  aliasValueStrict(out, "scope", "paths", "grep");
  aliasScalarStringStrict(out, "root", "cwd", "grep");
  aliasScalarStringStrict(out, "workdir", "cwd", "grep");
  aliasValueStrict(out, "include", "glob", "grep");

  // context / C -> contextLines (fail closed on conflict)
  for (const alias of ["context", "C"] as const) {
    if (out[alias] === undefined) continue;
    const aliasNum = parseFiniteNumber(out[alias]);
    if (aliasNum === undefined) continue;
    if (out.contextLines === undefined) {
      out.contextLines = aliasNum;
      delete out[alias];
    } else {
      const targetNum = parseFiniteNumber(out.contextLines);
      if (targetNum !== undefined && Math.trunc(targetNum) === Math.trunc(aliasNum)) {
        delete out[alias];
      } else {
        throw new Error(`grep: conflicting '${alias}' (${JSON.stringify(out[alias])}) and 'contextLines' (${JSON.stringify(out.contextLines)}) provided.`);
      }
    }
  }

  // literal / fixedStrings / regex -> syntax (fail closed on contradictions)
  const wantLiteral = out.literal === true || out.fixedStrings === true;
  const wantRegex = out.regex === true;
  if (wantLiteral && wantRegex) {
    throw new Error("grep: contradictory 'literal'/'fixedStrings' and 'regex' flags.");
  }
  const boolSyntax = wantLiteral ? "literal" : wantRegex ? "regex" : undefined;
  if (boolSyntax !== undefined) {
    if (out.syntax !== undefined) {
      const existing = typeof out.syntax === "string" ? out.syntax.trim().toLowerCase() : String(out.syntax);
      if (existing !== boolSyntax) {
        throw new Error(`grep: contradictory syntax (${JSON.stringify(out.syntax)}) and boolean flag (${boolSyntax}: true).`);
      }
    } else {
      out.syntax = boolSyntax;
    }
  }
  if (typeof out.literal === "boolean") delete out.literal;
  if (typeof out.fixedStrings === "boolean") delete out.fixedStrings;
  if (typeof out.regex === "boolean") delete out.regex;

  if (typeof out.ignoreCase === "boolean") {
    const wantedCase = out.ignoreCase ? "insensitive" : "sensitive";
    if (out.case === undefined) {
      out.case = wantedCase;
    } else if (typeof out.case === "string") {
      const existing = out.case.trim().toLowerCase();
      if ((out.ignoreCase && existing === "sensitive") || (!out.ignoreCase && existing === "insensitive")) {
        throw new Error(`grep: contradictory ignoreCase (${out.ignoreCase}) and case (${JSON.stringify(out.case)}).`);
      }
    }
    delete out.ignoreCase;
  }

  if (typeof out.contextLines === "number" && Number.isFinite(out.contextLines)) {
    out.contextLines = Math.max(0, Math.min(10, Math.trunc(out.contextLines)));
  } else if (typeof out.contextLines === "string" && /^-?\d+$/.test(out.contextLines.trim())) {
    out.contextLines = Math.max(0, Math.min(10, Number.parseInt(out.contextLines.trim(), 10)));
  }

  // Wildcard splitting on paths when glob is omitted (e.g. paths: "src/**/*.ts" -> paths: "src", glob: "**/*.ts")
  if (out.glob === undefined) {
    if (typeof out.paths === "string") {
      const split = splitWildcardPath(out.paths);
      if (split) {
        if (split.basePath) out.paths = split.basePath;
        else delete out.paths;
        out.glob = split.glob;
      }
    } else if (Array.isArray(out.paths) && out.paths.length === 1 && typeof out.paths[0] === "string") {
      const split = splitWildcardPath(out.paths[0]);
      if (split) {
        if (split.basePath) out.paths = split.basePath;
        else delete out.paths;
        out.glob = split.glob;
      }
    }
  }

  const outputMode = typeof out.output === "string" ? out.output.trim().toLowerCase() : "ranked";
  const syntaxMode = typeof out.syntax === "string" ? out.syntax.trim().toLowerCase() : "auto";
  if (
    (outputMode === "matches" || syntaxMode === "literal" || syntaxMode === "regex")
    && typeof out.pattern === "string" && out.pattern.trim()
    && typeof out.target === "string" && out.target.trim()
    && out.target !== out.pattern
    && !out.target.includes("::")
    && out.paths === undefined
    && looksLikeFilePath(out.target)
  ) {
    out.paths = out.target;
    delete out.target;
  }

  return out;
}

export function normalizeRefsArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingNullish(raw);

  aliasScalarStringStrict(out, "root", "cwd", "refs");
  aliasScalarStringStrict(out, "workdir", "cwd", "refs");
  aliasStringListStrict(out, "targets", "queries", "refs");

  // Promote `refs({ target: ["a", "b"] })` -> `queries: ["a", "b"]` (or scalar `target` for 1-item array).
  if (Array.isArray(out.target)) {
    const items = out.target
      .filter((item): item is string => typeof item === "string")
      .map(item => item.trim())
      .filter(Boolean);
    if (items.length === 1) {
      out.target = items[0];
    } else if (items.length >= 2) {
      if (out.queries === undefined) {
        out.queries = items;
        delete out.target;
      } else if (stableComparable(out.queries) === stableComparable(items)) {
        delete out.target;
      } else {
        throw new Error("refs: conflicting 'target' array and 'queries' provided.");
      }
    } else {
      delete out.target;
    }
  }

  // Support ergonomic { path/file, symbol } -> target: "path:symbol" when target is omitted
  const pathLike = typeof out.path === "string" ? out.path.trim()
    : typeof out.file === "string" ? out.file.trim()
      : typeof out.file_path === "string" ? out.file_path.trim()
        : undefined;
  const symLike = typeof out.symbol === "string" ? out.symbol.trim() : undefined;
  if (out.target === undefined && pathLike && symLike) {
    out.target = `${pathLike}:${symLike}`;
    delete out.path;
    delete out.file;
    delete out.file_path;
    delete out.symbol;
  } else {
    aliasScalarStringStrict(out, "path", "target", "refs");
    aliasScalarStringStrict(out, "file", "target", "refs");
    aliasScalarStringStrict(out, "file_path", "target", "refs");
    aliasScalarStringStrict(out, "symbol", "target", "refs");
    aliasScalarStringStrict(out, "from", "target", "refs");
  }

  aliasScalarStringStrict(out, "bridge", "bridgeTo", "refs");
  aliasScalarStringStrict(out, "dest", "bridgeTo", "refs");
  aliasScalarStringStrict(out, "destination", "bridgeTo", "refs");
  aliasScalarStringStrict(out, "to", "bridgeTo", "refs");

  aliasStringListStrict(out, "categories", "include", "refs");
  aliasStringListStrict(out, "kinds", "include", "refs");
  if (typeof out.include === "string") {
    const trimmed = out.include.trim();
    out.include = trimmed ? [trimmed] : [];
  }

  if (typeof out.view === "string") {
    const v = out.view.trim().toLowerCase();
    if (v === "comparison" || v === "siblings") out.view = "compare";
    else if (v === "shared-state" || v === "shared_state") out.view = "state";
    else if (v === "graph") out.view = "default";
    else out.view = v;
  }

  for (const alias of ["count", "maxResults"] as const) {
    if (out[alias] === undefined) continue;
    const num = parseFiniteNumber(out[alias]);
    if (num === undefined) continue;
    const clamped = Math.max(1, Math.min(100, Math.trunc(num)));
    if (out.limit === undefined) {
      out.limit = clamped;
      delete out[alias];
    } else {
      const existing = parseFiniteNumber(out.limit);
      if (existing !== undefined && Math.max(1, Math.min(100, Math.trunc(existing))) === clamped) {
        delete out[alias];
      } else {
        throw new Error(`refs: conflicting '${alias}' (${JSON.stringify(out[alias])}) and 'limit' (${JSON.stringify(out.limit)}) provided.`);
      }
    }
  }

  rejectUnknownKeys(out, REFS_KNOWN, "refs");
  return out;
}

export function normalizeFindArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, FIND_KNOWN);
  normalizeSoftLimitToMaxEntries(out, "find");
  aliasScalarStringStrict(out, "path", "scope", "find");
  aliasScalarStringStrict(out, "dir", "scope", "find");
  aliasScalarStringStrict(out, "root", "cwd", "find");
  aliasScalarStringStrict(out, "workdir", "cwd", "find");
  if (out.scope === undefined && typeof out.cwd === "string" && out.cwd.trim()) {
    out.scope = out.cwd.trim();
    delete out.cwd;
  }
  aliasScalarStringStrict(out, "glob", "pattern", "find");
  aliasScalarStringStrict(out, "name", "pattern", "find");
  aliasScalarStringStrict(out, "query", "pattern", "find");
  if (out.pattern === undefined && out.patterns === undefined) {
    out.pattern = "*";
  }
  return out;
}

export function normalizeLsArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, LS_KNOWN);
  normalizeSoftLimitToMaxEntries(out, "ls");
  aliasScalarStringStrict(out, "dir", "path", "ls");
  aliasScalarStringStrict(out, "scope", "path", "ls");
  aliasScalarStringStrict(out, "root", "cwd", "ls");
  aliasScalarStringStrict(out, "workdir", "cwd", "ls");
  if (out.path === undefined && typeof out.cwd === "string" && out.cwd.trim()) {
    out.path = out.cwd.trim();
    delete out.cwd;
  }
  aliasValueStrict(out, "maxDepth", "depth", "ls");
  if (out.depth !== undefined) {
    const numericDepth = typeof out.depth === "number"
      ? out.depth
      : typeof out.depth === "string" && /^\d+$/.test(out.depth.trim())
        ? Number.parseInt(out.depth.trim(), 10)
        : undefined;
    if (out.view === undefined && numericDepth !== undefined && numericDepth >= 1) {
      out.view = "tree";
    } else if (typeof out.view === "string" && out.view.trim().toLowerCase() === "list" && numericDepth === 1) {
      delete out.depth;
    }
  }
  return out;
}

export function normalizeDiffArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, DIFF_KNOWN);
  normalizeSoftLimitToMaxEntries(out, "diff");
  // root / workdir -> cwd (NEVER alias scope -> cwd!)
  aliasScalarStringStrict(out, "root", "cwd", "diff");
  aliasScalarStringStrict(out, "workdir", "cwd", "diff");

  // path / file -> scope (only when direct a/b comparison is absent)
  if (out.a === undefined && out.b === undefined) {
    aliasScalarStringStrict(out, "path", "scope", "diff");
    aliasScalarStringStrict(out, "file", "scope", "diff");
  }

  for (const alias of ["ref", "base", "rev", "range", "commit"] as const) {
    aliasScalarStringStrict(out, alias, "source", "diff");
  }

  if (typeof out.view === "string") {
    const v = out.view.trim().toLowerCase();
    if (v === "seam") out.view = "seams";
    else if (v === "behavioral") out.view = "behavior";
  }

  aliasValueStrict(out, "untracked", "includeUntracked", "diff");

  if (out.expand !== undefined && out.a === undefined && out.b === undefined) {
    delete out.expand;
  }
  return out;
}

const STRUCTURED_EDIT_OP_KEYS = ["edits", "replace", "insertAfter", "insertBefore", "delete", "match"] as const;
const SINGLE_FILE_STRUCTURED_KEYS = ["file", "path", "file_path", "hash", "replace", "insertAfter", "insertBefore", "delete", "match", "checkLsp"] as const;

function prefixEditLines(text: string, sigil: "+" | "-"): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n").map(line => `${sigil}${line}`);
}

function requirePositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`Structured edit ${label} must be a positive integer.`);
  }
  return value;
}

function compileStructuredEditSection(rawItem: unknown, indexLabel: string): string {
  if (!isPlainObject(rawItem)) {
    throw new Error(`Structured edit ${indexLabel} must be an object.`);
  }
  const candidates: Array<[string, string]> = [];
  for (const key of ["file", "path", "file_path"] as const) {
    if (typeof rawItem[key] === "string" && (rawItem[key] as string).trim()) {
      candidates.push([key, (rawItem[key] as string).trim()]);
    }
  }
  if (candidates.length === 0) {
    throw new Error(`Structured edit ${indexLabel} requires a non-empty 'file' (or 'path') string.`);
  }
  for (let i = 1; i < candidates.length; i++) {
    if (!pathsMatchEditHeader(candidates[0]![1], candidates[i]![1])) {
      throw new Error(`Structured edit ${indexLabel} ${candidates[0]![0]} (${JSON.stringify(candidates[0]![1])}) and ${candidates[i]![0]} (${JSON.stringify(candidates[i]![1])}) disagree.`);
    }
  }
  const filePath = candidates[0]![1];
  if (typeof rawItem.hash !== "string" || !rawItem.hash.trim()) {
    throw new Error(`Structured edit for ${JSON.stringify(filePath)} requires 'hash' (8-hex snapshot hash from read/edit).`);
  }
  const cleanHash = rawItem.hash.trim().replace(/^#/, "").toUpperCase();
  if (!cleanHash) {
    throw new Error(`Structured edit for ${JSON.stringify(filePath)} requires a non-empty 'hash'.`);
  }

  const lines: string[] = [`[${filePath}#${cleanHash}]`];
  let opCount = 0;

  if (rawItem.replace !== undefined) {
    if (!Array.isArray(rawItem.replace)) throw new Error(`Structured edit for ${JSON.stringify(filePath)}: 'replace' must be an array.`);
    for (const entry of rawItem.replace) {
      let start: number;
      let end: number | undefined;
      let text: unknown;
      if (Array.isArray(entry)) {
        if (entry.length === 2) {
          start = requirePositiveInt(entry[0], "replace line");
          text = entry[1];
        } else if (entry.length === 3) {
          start = requirePositiveInt(entry[0], "replace start");
          end = requirePositiveInt(entry[1], "replace end");
          text = entry[2];
        } else {
          throw new Error(`Structured edit for ${JSON.stringify(filePath)}: replace tuple must be [line, text] or [start, end, text].`);
        }
      } else if (isPlainObject(entry)) {
        start = requirePositiveInt(entry.start, "replace.start");
        end = entry.end !== undefined ? requirePositiveInt(entry.end, "replace.end") : undefined;
        text = entry.text;
      } else {
        throw new Error(`Structured edit for ${JSON.stringify(filePath)}: replace item must be [start, end, text], [line, text], or { start, end?, text }.`);
      }
      if (end !== undefined && end < start) {
        throw new Error(`Structured edit for ${JSON.stringify(filePath)}: replace end (${end}) precedes start (${start}).`);
      }
      if (typeof text !== "string") {
        throw new Error(`Structured edit for ${JSON.stringify(filePath)}: replace text must be a string.`);
      }
      lines.push(end !== undefined ? `REPLACE ${start}..${end}:` : `REPLACE ${start}:`);
      lines.push(...prefixEditLines(text, "+"));
      opCount++;
    }
  }

  const emitInserts = (field: "insertAfter" | "insertBefore", keyword: "AFTER" | "BEFORE") => {
    const list = rawItem[field];
    if (list === undefined) return;
    if (!Array.isArray(list)) throw new Error(`Structured edit for ${JSON.stringify(filePath)}: '${field}' must be an array.`);
    for (const entry of list) {
      let anchor: number;
      let text: unknown;
      if (Array.isArray(entry) && entry.length === 2) {
        anchor = requirePositiveInt(entry[0], `${field} line`);
        text = entry[1];
      } else if (isPlainObject(entry)) {
        anchor = requirePositiveInt(entry.line ?? entry.at, `${field}.line`);
        text = entry.text;
      } else {
        throw new Error(`Structured edit for ${JSON.stringify(filePath)}: ${field} item must be [line, text].`);
      }
      if (typeof text !== "string") {
        throw new Error(`Structured edit for ${JSON.stringify(filePath)}: ${field} text must be a string.`);
      }
      lines.push(`INSERT ${keyword} ${anchor}:`);
      lines.push(...prefixEditLines(text, "+"));
      opCount++;
    }
  };
  emitInserts("insertAfter", "AFTER");
  emitInserts("insertBefore", "BEFORE");

  if (rawItem.delete !== undefined) {
    if (!Array.isArray(rawItem.delete)) throw new Error(`Structured edit for ${JSON.stringify(filePath)}: 'delete' must be an array.`);
    for (const entry of rawItem.delete) {
      if (typeof entry === "number") {
        const line = requirePositiveInt(entry, "delete line");
        lines.push(`DELETE ${line}`);
      } else if (Array.isArray(entry) && (entry.length === 1 || entry.length === 2)) {
        const start = requirePositiveInt(entry[0], "delete start");
        const end = entry.length === 2 ? requirePositiveInt(entry[1], "delete end") : undefined;
        if (end !== undefined && end < start) {
          throw new Error(`Structured edit for ${JSON.stringify(filePath)}: delete end (${end}) precedes start (${start}).`);
        }
        lines.push(end !== undefined ? `DELETE ${start}..${end}` : `DELETE ${start}`);
      } else if (isPlainObject(entry)) {
        const start = requirePositiveInt(entry.start ?? entry.line, "delete.start");
        const end = entry.end !== undefined ? requirePositiveInt(entry.end, "delete.end") : undefined;
        if (end !== undefined && end < start) {
          throw new Error(`Structured edit for ${JSON.stringify(filePath)}: delete end (${end}) precedes start (${start}).`);
        }
        lines.push(end !== undefined ? `DELETE ${start}..${end}` : `DELETE ${start}`);
      } else {
        throw new Error(`Structured edit for ${JSON.stringify(filePath)}: delete item must be line or [start, end].`);
      }
      opCount++;
    }
  }

  if (rawItem.match !== undefined) {
    if (!Array.isArray(rawItem.match)) throw new Error(`Structured edit for ${JSON.stringify(filePath)}: 'match' must be an array.`);
    for (const entry of rawItem.match) {
      if (!isPlainObject(entry) || typeof entry.old !== "string" || typeof entry.with !== "string") {
        throw new Error(`Structured edit for ${JSON.stringify(filePath)}: match item must be { old: string, with: string }.`);
      }
      lines.push("REPLACE MATCH:");
      lines.push(...prefixEditLines(entry.old, "-"));
      lines.push(...prefixEditLines(entry.with, "+"));
      opCount++;
    }
  }

  if (rawItem.checkLsp !== undefined && typeof rawItem.checkLsp !== "boolean") {
    throw new Error(`Structured edit for ${JSON.stringify(filePath)}: 'checkLsp' must be a boolean.`);
  }
  if (rawItem.checkLsp === true) {
    lines.push("CHECK LSP");
    opCount++;
  }

  if (opCount === 0) {
    throw new Error(`Structured edit for ${JSON.stringify(filePath)} has no operations (supply replace, insertAfter, insertBefore, delete, match, or checkLsp: true).`);
  }
  return lines.join("\n");
}

export function normalizeEditArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, EDIT_KNOWN);

  aliasScalarStringStrict(out, "root", "cwd", "edit");
  aliasScalarStringStrict(out, "workdir", "cwd", "edit");
  aliasScalarStringStrict(out, "test", "verify", "edit");
  aliasScalarStringStrict(out, "testCmd", "verify", "edit");

  for (const alias of ["patch", "program", "code"] as const) {
    if (out[alias] === undefined) continue;
    if (out.edits !== undefined) {
      throw new Error(`Cannot mix '${alias}' with structured 'edits'. Provide either 'input' or 'edits'.`);
    }
    aliasScalarStringStrict(out, alias, "input", "edit");
  }

  const presentStructuredOps = STRUCTURED_EDIT_OP_KEYS.filter(key => out[key] !== undefined);

  if (out.input !== undefined) {
    if (presentStructuredOps.length > 0 || out.checkLsp !== undefined) {
      throw new Error(
        `Cannot mix raw 'input' with structured edit fields (${[...presentStructuredOps, ...(out.checkLsp !== undefined ? ["checkLsp"] : [])].join(", ")}). Provide either 'input' or structured edit fields.`,
      );
    }
    const hasPath = typeof out.path === "string";
    const hasFilePath = typeof out.file_path === "string";
    if (hasPath && hasFilePath && !pathsMatchEditHeader(out.path as string, out.file_path as string)) {
      throw new Error(`edit path (${JSON.stringify(out.path)}) and file_path (${JSON.stringify(out.file_path)}) disagree.`);
    }
    const supplied = hasPath ? (out.path as string) : hasFilePath ? (out.file_path as string) : undefined;
    if (supplied !== undefined && typeof out.input === "string") {
      const headers: string[] = [];
      for (const match of out.input.matchAll(/^\[([^\]#\r\n]+)#[^\]]+\]\s*$/gm)) {
        if (match[1]) headers.push(match[1].trim());
      }
      if (headers.length > 0) {
        const mismatch = headers.find(header => !pathsMatchEditHeader(supplied, header));
        if (mismatch) {
          throw new Error(`edit path ${JSON.stringify(supplied)} contradicts section header [${mismatch}#...]. Omit path or match the section header.`);
        }
        delete out.path;
        delete out.file_path;
      }
    }
    return out;
  }

  const hasStructuredIntent =
    presentStructuredOps.length > 0
    || out.checkLsp !== undefined
    || (out.hash !== undefined && (out.file !== undefined || out.path !== undefined || out.file_path !== undefined));
  if (!hasStructuredIntent) return out;

  const extras: PlainObj = {};
  for (const key of ["verify", "cwd", "shadow", "commitShadow"] as const) {
    if (out[key] !== undefined) extras[key] = out[key];
  }

  if (out.edits !== undefined) {
    const conflicting = SINGLE_FILE_STRUCTURED_KEYS.filter(key => out[key] !== undefined);
    if (conflicting.length > 0) {
      throw new Error(`Cannot mix multi-file 'edits' with top-level single-file fields (${conflicting.join(", ")}).`);
    }
    if (!Array.isArray(out.edits) || out.edits.length === 0) {
      throw new Error("Structured edit 'edits' must be a non-empty array of file edits.");
    }
    const sections = out.edits.map((item, idx) => compileStructuredEditSection(item, `edits[${idx}]`));
    return {
      input: sections.join("\n"),
      ...extras,
    };
  }

  const compiled = compileStructuredEditSection(out, "request");
  return {
    input: compiled,
    ...extras,
  };
}

export function normalizeWriteArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, WRITE_KNOWN);

  // NEVER default overwrite to true or alias force/replace to overwrite!
  if (out.force !== undefined || out.replace !== undefined) {
    throw new Error("write does not accept 'force' or 'replace' — pass explicit overwrite: true only for intentional whole-file replacement.");
  }

  aliasScalarStringStrict(out, "file", "path", "write");
  aliasScalarStringStrict(out, "file_path", "path", "write");
  aliasScalarStringStrict(out, "target", "path", "write");
  aliasScalarStringStrict(out, "text", "content", "write");
  aliasScalarStringStrict(out, "body", "content", "write");
  aliasScalarStringStrict(out, "contents", "content", "write");
  aliasScalarStringStrict(out, "root", "cwd", "write");
  aliasScalarStringStrict(out, "workdir", "cwd", "write");
  aliasScalarStringStrict(out, "fromFrames", "fromFrame", "write");

  rejectUnknownKeys(out, WRITE_KNOWN, "write");
  return out;
}

export function normalizeBashArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, BASH_KNOWN);
  for (const alias of ["cmd", "script"] as const) {
    if (typeof out[alias] === "string") {
      if (typeof out.command === "string" && out.command.trim() !== (out[alias] as string).trim()) {
        throw new Error(`Contradictory 'command' and '${alias}'; provide one command string.`);
      }
      aliasScalarStringStrict(out, alias, "command", "bash");
    }
  }
  aliasScalarStringStrict(out, "workdir", "cwd", "bash");
  aliasScalarStringStrict(out, "root", "cwd", "bash");
  aliasScalarStringStrict(out, "dir", "cwd", "bash");
  aliasValueStrict(out, "bg", "background", "bash");
  if (typeof out.waitSeconds === "number" && Number.isFinite(out.waitSeconds)) {
    if (out.wait === undefined) out.wait = out.waitSeconds;
    delete out.waitSeconds;
  }
  if (typeof out.timeout === "number" && Number.isFinite(out.timeout)) {
    if (out.wait === undefined) {
      out.wait = out.timeout >= 1000 ? Math.ceil(out.timeout / 1000) : Math.max(1, Math.ceil(out.timeout));
    }
    delete out.timeout;
  }
  if (typeof out.action === "string" && out.action.trim()) {
    out.action = [out.action.trim()];
  }
  if (typeof out.command === "string" && typeof out.id === "string") {
    throw new Error("Provide command for a new run or id for a saved script, not both");
  }
  if (
    (out.mode === "lean" && out.raw === true)
    || (out.mode === "raw" && out.raw === false)
  ) {
    throw new Error("Contradictory mode and raw; supply one output selection");
  }
  return out;
}

const JOBS_SIGNAL_ACTIONS = new Set(["kill", "term", "stop", "cont"]);

export function normalizeJobsArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  if (raw.limit !== undefined) {
    throw new Error("Ambiguous 'limit' on jobs — specify lines (output line cap) or wait (seconds)");
  }
  const out = cloneDroppingUnknownNullish(raw, JOBS_KNOWN);
  aliasValueStrict(out, "jobId", "id", "jobs");
  aliasValueStrict(out, "job", "id", "jobs");
  aliasValueStrict(out, "jobIds", "ids", "jobs");
  if (Array.isArray(out.id)) {
    if (out.ids === undefined) out.ids = out.id;
    delete out.id;
  }
  if (typeof out.ids === "string") {
    if (out.id === undefined) out.id = out.ids;
    delete out.ids;
  }
  aliasScalarStringStrict(out, "until", "untilMatch", "jobs");
  aliasScalarStringStrict(out, "match", "untilMatch", "jobs");
  aliasScalarStringStrict(out, "wakeOn", "untilMatch", "jobs");
  aliasScalarStringStrict(out, "grep", "filter", "jobs");
  aliasScalarStringStrict(out, "pattern", "filter", "jobs");
  aliasValueStrict(out, "tail", "lines", "jobs");
  aliasValueStrict(out, "maxLines", "lines", "jobs");
  if (typeof out.waitSeconds === "number" && Number.isFinite(out.waitSeconds)) {
    if (out.wait === undefined) out.wait = out.waitSeconds;
    delete out.waitSeconds;
  }
  if (typeof out.timeout === "number" && Number.isFinite(out.timeout)) {
    if (out.wait === undefined) {
      out.wait = out.timeout >= 1000 ? Math.ceil(out.timeout / 1000) : Math.max(1, Math.ceil(out.timeout));
    }
    delete out.timeout;
  }
  if (typeof out.action === "string") {
    const act = out.action.trim().toLowerCase();
    if (JOBS_SIGNAL_ACTIONS.has(act)) {
      if (out.signal === undefined) out.signal = act;
      delete out.action;
    }
  }
  return out;
}

const CODEMODE_INTERPRETER_ALIASES: Record<string, "quickjs" | "node" | "python3" | "v8"> = {
  py: "python3",
  python: "python3",
  python3: "python3",
  nodejs: "node",
  ts: "node",
  typescript: "node",
  node: "node",
  qjs: "quickjs",
  js: "quickjs",
  javascript: "quickjs",
  quickjs: "quickjs",
  v8: "v8",
  repl: "v8",
  "v8-repl": "v8",
};

export function normalizeCodemodeArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, CODEMODE_KNOWN);
  aliasScalarStringStrict(out, "script", "code", "codemode");
  aliasScalarStringStrict(out, "source", "code", "codemode");
  aliasScalarStringStrict(out, "js", "code", "codemode");
  aliasScalarStringStrict(out, "runtime", "interpreter", "codemode");
  aliasScalarStringStrict(out, "lang", "interpreter", "codemode");
  if (typeof out.interpreter === "string") {
    const mapped = CODEMODE_INTERPRETER_ALIASES[out.interpreter.trim().toLowerCase()];
    if (mapped) out.interpreter = mapped;
  }
  aliasValueStrict(out, "bg", "background", "codemode");
  aliasValueStrict(out, "timeout_ms", "timeoutMs", "codemode");
  aliasScalarStringStrict(out, "workdir", "cwd", "codemode");
  aliasScalarStringStrict(out, "root", "cwd", "codemode");
  if (typeof out.action === "string" && out.action.trim()) {
    out.action = [out.action.trim()];
  }
  return out;
}

export function normalizeLspValidateArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingNullish(raw);

  aliasScalarStringStrict(out, "workdir", "cwd", "lsp_validate");
  if (out.cwd === undefined && out.root !== undefined) {
    aliasScalarStringStrict(out, "root", "cwd", "lsp_validate");
  } else if (typeof out.cwd === "string" && typeof out.root === "string" && out.cwd.trim() === out.root.trim()) {
    delete out.root;
  }
  for (const alias of ["path", "file", "files", "target"] as const) {
    aliasStringListStrict(out, alias, "paths", "lsp_validate");
  }
  if (typeof out.paths === "string") {
    const trimmed = out.paths.trim();
    if (trimmed) out.paths = [trimmed];
  }
  aliasValueStrict(out, "warnings", "includeWarnings", "lsp_validate");
  aliasValueStrict(out, "maxFiles", "limit", "lsp_validate");
  aliasValueStrict(out, "count", "limit", "lsp_validate");

  rejectUnknownKeys(out, LSP_VALIDATE_KNOWN, "lsp_validate");
  return out;
}

export function normalizeWebFetchArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingNullish(raw);

  for (const alias of ["url", "href", "link", "links"] as const) {
    aliasValueStrict(out, alias, "urls", "web_fetch");
  }
  aliasScalarStringStrict(out, "terms", "query_terms", "web_fetch");
  aliasScalarStringStrict(out, "prompt", "objective", "web_fetch");
  aliasScalarStringStrict(out, "question", "objective", "web_fetch");

  // query / q -> focus (when focus & query_terms absent; fail closed if conflicting)
  if (typeof out.query === "string" && typeof out.q === "string" && out.query.trim() !== out.q.trim()) {
    throw new Error(`web_fetch: conflicting 'query' (${JSON.stringify(out.query)}) and 'q' (${JSON.stringify(out.q)}) provided.`);
  }
  const queryAlias = typeof out.query === "string" ? out.query : typeof out.q === "string" ? out.q : undefined;
  if (queryAlias !== undefined) {
    if (out.focus === undefined && out.query_terms === undefined) {
      out.focus = queryAlias;
      delete out.query;
      delete out.q;
    } else if (
      (typeof out.focus === "string" && out.focus.trim() === queryAlias.trim())
      || (typeof out.query_terms === "string" && out.query_terms.trim() === queryAlias.trim())
    ) {
      delete out.query;
      delete out.q;
    } else {
      throw new Error("web_fetch: conflicting 'query'/'q' with existing 'focus' or 'query_terms'.");
    }
  }

  // Normalize scalar mode aliases ("refresh" -> "download", "site" -> "map") so TypeBox literal schema accepts them;
  // array modes already pass Type.Array(Type.String()) and preserve web-fetch's resolution notes.
  if (typeof out.mode === "string") {
    const m = out.mode.trim().toLowerCase();
    if (m === "refresh") out.mode = "download";
    else if (m === "site") out.mode = "map";
  }
  if (typeof out.refresh === "boolean") {
    if (out.refresh === true) {
      if (out.mode === undefined || out.mode === "page" || out.mode === "download") {
        out.mode = "download";
      } else if (Array.isArray(out.mode)) {
        if (!out.mode.includes("download")) out.mode = [...out.mode, "download"];
      } else {
        throw new Error(`web_fetch: conflicting 'refresh: true' and mode (${JSON.stringify(out.mode)}).`);
      }
    }
    delete out.refresh;
  }

  if (out.timeout !== undefined) {
    const num = parseFiniteNumber(out.timeout);
    if (num !== undefined) {
      const seconds = num >= 1000 ? Math.min(60, Math.ceil(num / 1000)) : Math.max(0, Math.min(60, num));
      if (out.wait === undefined) {
        out.wait = seconds;
        delete out.timeout;
      } else {
        const existingWait = parseFiniteNumber(out.wait);
        if (existingWait !== undefined && existingWait === seconds) {
          delete out.timeout;
        } else {
          throw new Error(`web_fetch: conflicting 'timeout' (${JSON.stringify(out.timeout)}) and 'wait' (${JSON.stringify(out.wait)}) provided.`);
        }
      }
    }
  }

  rejectUnknownKeys(out, WEB_FETCH_KNOWN, "web_fetch");
  return out;
}

export function normalizeWebSearchArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingNullish(raw);

  // queries: string -> query; ["one"] -> query; 2..4 items -> parallel queries[]!
  if (out.queries !== undefined) {
    if (typeof out.queries === "string") {
      aliasScalarStringStrict(out, "queries", "query", "web_search");
    } else if (Array.isArray(out.queries)) {
      const items = [...new Set(
        out.queries
          .filter((item): item is string => typeof item === "string")
          .map(item => item.trim())
          .filter(Boolean),
      )];
      if (items.length >= 2) {
        const merged = [...items];
        if (typeof out.query === "string" && out.query.trim() && !merged.includes(out.query.trim())) {
          merged.unshift(out.query.trim());
        }
        delete out.query;
        out.queries = merged.slice(0, 4);
      } else if (items.length === 1) {
        if (out.query === undefined) {
          out.query = items[0];
        } else if (typeof out.query !== "string" || out.query.trim() !== items[0]) {
          const merged = [String(out.query).trim(), items[0]!].filter(Boolean);
          delete out.query;
          out.queries = [...new Set(merged)].slice(0, 4);
        }
        if (out.queries !== undefined && (!Array.isArray(out.queries) || out.queries.length < 2)) {
          delete out.queries;
        }
      } else {
        delete out.queries;
      }
    } else {
      throw new Error("web_search: 'queries' must be an array of 1–4 non-empty query strings (or pass 'query').");
    }
  }

  aliasScalarStringStrict(out, "q", "query", "web_search");
  aliasScalarStringStrict(out, "pattern", "query", "web_search");
  aliasScalarStringStrict(out, "question", "query", "web_search");

  // limit / maxResults / numResults / topK / n -> count (clamped 1..20)
  for (const alias of ["limit", "maxResults", "numResults", "topK", "n"] as const) {
    if (out[alias] === undefined) continue;
    const num = parseFiniteNumber(out[alias]);
    if (num === undefined) continue;
    const clamped = Math.max(1, Math.min(20, Math.trunc(num)));
    if (out.count === undefined) {
      out.count = clamped;
      delete out[alias];
    } else {
      const existing = parseFiniteNumber(out.count);
      if (existing !== undefined && Math.max(1, Math.min(20, Math.trunc(existing))) === clamped) {
        out.count = clamped;
        delete out[alias];
      } else {
        throw new Error(`web_search: conflicting '${alias}' (${JSON.stringify(out[alias])}) and 'count' (${JSON.stringify(out.count)}) provided.`);
      }
    }
  }

  // Scalar -> 1-element array for domain/handle lists, and strict alias mapping
  for (const listKey of ["includeDomains", "excludeDomains", "handles", "excludeHandles"] as const) {
    if (typeof out[listKey] === "string") {
      const trimmed = (out[listKey] as string).trim();
      out[listKey] = trimmed ? [trimmed] : [];
    }
  }
  aliasStringListStrict(out, "domains", "includeDomains", "web_search");
  aliasStringListStrict(out, "site", "includeDomains", "web_search");
  aliasStringListStrict(out, "exclude", "excludeDomains", "web_search");
  aliasStringListStrict(out, "allowedHandles", "handles", "web_search");
  aliasStringListStrict(out, "excludedHandles", "excludeHandles", "web_search");

  aliasScalarStringStrict(out, "recency", "freshness", "web_search");
  aliasScalarStringStrict(out, "timeRange", "freshness", "web_search");
  aliasScalarStringStrict(out, "type", "searchType", "web_search");
  aliasScalarStringStrict(out, "since", "fromDate", "web_search");
  aliasScalarStringStrict(out, "startPublishedDate", "fromDate", "web_search");
  aliasScalarStringStrict(out, "until", "toDate", "web_search");
  aliasScalarStringStrict(out, "endPublishedDate", "toDate", "web_search");

  if (typeof out.lane === "string") {
    const lane = out.lane.trim().toLowerCase();
    if (lane === "exa") out.lane = "semantic";
    else if (lane === "social" || lane === "twitter") out.lane = "x";
    else if (lane === "tinyfish") out.lane = "web";
    else out.lane = lane;
  } else if (out.lane === undefined) {
    const hasXFilters =
      (Array.isArray(out.handles) && out.handles.length > 0)
      || (Array.isArray(out.excludeHandles) && out.excludeHandles.length > 0)
      || typeof out.parallelToolCalls === "boolean";
    const hasSemanticFilters =
      (Array.isArray(out.includeDomains) && out.includeDomains.length > 0)
      || (Array.isArray(out.excludeDomains) && out.excludeDomains.length > 0)
      || (typeof out.category === "string" && out.category.trim().length > 0)
      || (typeof out.searchType === "string" && out.searchType.trim().length > 0)
      || (typeof out.includeText === "string" && out.includeText.trim().length > 0);
    if (hasXFilters && !hasSemanticFilters) out.lane = "x";
    else if (hasSemanticFilters && !hasXFilters) out.lane = "semantic";
  }

  rejectUnknownKeys(out, WEB_SEARCH_KNOWN, "web_search");
  return out;
}

function safeStatPath(baseDir: string, candidate: string): { isDir: boolean; isFile: boolean } | null {
  try {
    const st = statSync(resolve(baseDir, candidate));
    return { isDir: st.isDirectory(), isFile: st.isFile() };
  } catch {
    return null;
  }
}

export function normalizeDocsSearchArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingUnknownNullish(raw, DOCS_SEARCH_KNOWN);

  aliasScalarStringStrict(out, "q", "query", "docs_search");
  aliasScalarStringStrict(out, "pattern", "query", "docs_search");
  aliasScalarStringStrict(out, "search", "query", "docs_search");
  aliasScalarStringStrict(out, "question", "query", "docs_search");

  aliasScalarStringStrict(out, "file", "path", "docs_search");
  aliasScalarStringStrict(out, "file_path", "path", "docs_search");
  aliasScalarStringStrict(out, "dir", "scope", "docs_search");
  aliasScalarStringStrict(out, "folder", "scope", "docs_search");
  aliasScalarStringStrict(out, "root", "cwd", "docs_search");
  aliasScalarStringStrict(out, "workdir", "cwd", "docs_search");
  aliasValueStrict(out, "includeWeb", "includeWebCache", "docs_search");

  for (const alias of ["count", "maxResults", "topK", "n"] as const) {
    if (out[alias] === undefined) continue;
    const num = parseFiniteNumber(out[alias]);
    if (num === undefined) continue;
    const val = Math.max(1, Math.trunc(num));
    if (out.limit === undefined) {
      out.limit = val;
      delete out[alias];
    } else {
      const existing = parseFiniteNumber(out.limit);
      if (existing !== undefined && Math.trunc(existing) === val) {
        delete out[alias];
      } else {
        throw new Error(`docs_search: conflicting '${alias}' (${JSON.stringify(out[alias])}) and 'limit' (${JSON.stringify(out.limit)}) provided.`);
      }
    }
  }

  if (typeof out.queries === "string") {
    aliasScalarStringStrict(out, "queries", "query", "docs_search");
  } else if (Array.isArray(out.queries)) {
    const items = out.queries
      .filter((item): item is string => typeof item === "string")
      .map(item => item.trim())
      .filter(Boolean);
    if (items.length === 1) {
      if (out.query === undefined) {
        out.query = items[0];
        delete out.queries;
      } else if (typeof out.query === "string" && out.query.trim() === items[0]) {
        delete out.queries;
      } else {
        throw new Error(`docs_search: conflicting 'queries' (${JSON.stringify(out.queries)}) and 'query' (${JSON.stringify(out.query)}) provided.`);
      }
    } else if (items.length >= 2) {
      if (out.query !== undefined) {
        throw new Error("docs_search: cannot supply both 'query' and multi-item 'queries'.");
      }
      // Keep multi-item queries intact as string[] (never flatten into one space-joined string).
      out.queries = items;
    } else {
      delete out.queries;
    }
  }

  // Safe statSync auto-swap: path (existing dir) -> scope; scope (existing .md/.mdx/.txt file) -> path
  const baseDir = typeof out.cwd === "string" && out.cwd.trim()
    ? resolve(process.cwd(), expandTildeLocal(out.cwd.trim()))
    : process.cwd();
  const pathStr = typeof out.path === "string" && out.path.trim() ? out.path.trim() : undefined;
  const scopeStr = typeof out.scope === "string" && out.scope.trim() ? out.scope.trim() : undefined;
  const pathIsDir = pathStr ? safeStatPath(baseDir, pathStr)?.isDir === true : false;
  const scopeIsDocFile = scopeStr
    ? /\.(?:md|mdx|txt)$/i.test(scopeStr) && safeStatPath(baseDir, scopeStr)?.isFile === true
    : false;
  if (pathIsDir && scopeIsDocFile) {
    out.scope = pathStr;
    out.path = scopeStr;
  } else if (pathIsDir && scopeStr === undefined) {
    out.scope = pathStr;
    delete out.path;
  } else if (scopeIsDocFile && pathStr === undefined) {
    out.path = scopeStr;
    delete out.scope;
  }

  return out;
}

export function normalizeContext7Args(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingNullish(raw);

  for (const alias of ["lib", "package", "pkg", "name"] as const) {
    aliasScalarStringStrict(out, alias, "library", "context7");
  }
  for (const alias of ["id", "library_id", "repo"] as const) {
    aliasScalarStringStrict(out, alias, "libraryId", "context7");
  }
  if (typeof out.libraryId === "string") {
    const trimmedId = out.libraryId.trim();
    if (trimmedId.startsWith("/")) {
      out.library = trimmedId;
      delete out.libraryId;
    } else if (trimmedId && out.library === undefined) {
      out.library = trimmedId;
      delete out.libraryId;
    }
  }
  for (const alias of ["q", "question", "search"] as const) {
    aliasScalarStringStrict(out, alias, "query", "context7");
  }
  aliasScalarStringStrict(out, "ver", "version", "context7");
  aliasScalarStringStrict(out, "section", "topic", "context7");
  aliasScalarStringStrict(out, "subtopic", "topic", "context7");

  if (typeof out.mode === "string") {
    const m = out.mode.trim().toLowerCase();
    if (m === "search" || m === "list") out.mode = "resolve";
    else out.mode = m;
  }

  rejectUnknownKeys(out, CONTEXT7_KNOWN, "context7");
  return out;
}

export function normalizeWebAnswerArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingNullish(raw);

  for (const alias of ["query", "q", "prompt"] as const) {
    aliasScalarStringStrict(out, alias, "question", "web_answer");
  }

  rejectUnknownKeys(out, WEB_ANSWER_KNOWN, "web_answer");
  return out;
}

export function normalizeWebLookupArgs(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  const out = cloneDroppingNullish(raw);

  aliasScalarStringStrict(out, "q", "query", "web_lookup");
  aliasScalarStringStrict(out, "pattern", "query", "web_lookup");
  aliasScalarStringStrict(out, "search", "query", "web_lookup");
  aliasScalarStringStrict(out, "catalog", "source", "web_lookup");
  aliasScalarStringStrict(out, "registry", "source", "web_lookup");
  aliasScalarStringStrict(out, "sort", "sortBy", "web_lookup");
  aliasScalarStringStrict(out, "orderBy", "sortBy", "web_lookup");
  aliasScalarStringStrict(out, "lang", "language", "web_lookup");

  for (const alias of ["count", "maxResults", "topK", "n"] as const) {
    aliasValueStrict(out, alias, "limit", "web_lookup");
  }

  if (typeof out.source === "string") {
    const src = out.source.trim().toLowerCase();
    if (src === "npm") {
      throw new Error(
        'web_lookup does not support source: "npm" — use context7({ library, query }) for library docs, web_search({ query }) for general npm discovery, or source: "pi-packages" strictly for Pi extensions.',
      );
    }
    if (src === "pi_packages" || src === "pi-package") out.source = "pi-packages";
    else if (src === "skillsmp") out.source = "skillsmp";
  }

  rejectUnknownKeys(out, WEB_LOOKUP_KNOWN, "web_lookup");
  return out;
}
