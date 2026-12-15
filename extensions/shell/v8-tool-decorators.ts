// Shared zero-Proxy idiomatic decorators, diff parsers, and 1-line TypeError shape witness
// for V8 REPL tool returns, `last.<tool>`, `$frame()`, and `s.last`.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { createHtmlQueryHandle, type HtmlQueryHandle } from "./html-dom.ts";
import { redactSecretsText } from "./secret-redactor.ts";
import {
  createJsoncCstDocument,
  createTomlCstDocument,
  createYamlCstDocument,
  type ConfigCstSaveOptions,
} from "./v8-config-cst.ts";
import { runSqlOnResult, type SqlEngineContext, type TraceResultLike } from "./v8-sql-engine.ts";

export interface ShapeOptions {
  maxDepth?: number;
  maxKeys?: number;
  maxLines?: number;
  sampleLen?: number;
  samples?: boolean;
}

/**
 * Compact, recursive type+length+sample schema skeleton of any unfamiliar JSON/API value
 * bounded to <= 30 lines by default (e.g. `{ benchmarks: Array(533)<{ id: string, rows: number }> }`).
 */
export function shape(value: unknown, opts: ShapeOptions = {}): string {
  const maxDepth = Math.max(1, Math.min(8, Math.floor(opts.maxDepth ?? 4)));
  const maxKeys = Math.max(1, Math.min(60, Math.floor(opts.maxKeys ?? 20)));
  const maxLines = Math.max(4, Math.min(120, Math.floor(opts.maxLines ?? 30)));
  const sampleLen = Math.max(8, Math.min(80, Math.floor(opts.sampleLen ?? 28)));
  const showSamples = opts.samples !== false;
  const seen = new WeakSet<object>();

  const fmtSample = (v: unknown): string => {
    if (!showSamples) return "";
    if (typeof v === "string") {
      const clean = redactSecretsText(v).replace(/\s+/g, " ").trim();
      if (!clean) return "";
      const clipped = clean.length > sampleLen ? `${clean.slice(0, sampleLen - 1)}…` : clean;
      return ` (${JSON.stringify(clipped)})`;
    }
    if (typeof v === "number" && Number.isFinite(v)) return ` (${v})`;
    if (typeof v === "boolean") return ` (${v})`;
    return "";
  };

  const mergeArrayElementType = (arr: unknown[], depth: number): string => {
    if (arr.length === 0) return "";
    const sampleIndices: number[] = [];
    const headCount = Math.min(arr.length, 16);
    for (let i = 0; i < headCount; i++) sampleIndices.push(i);
    if (arr.length > headCount) sampleIndices.push(arr.length - 1);
    const samples = sampleIndices.map((i) => arr[i]);
    const allPlainObjs = samples.every((x) => x !== null && typeof x === "object" && !Array.isArray(x) && !(x instanceof Date) && !(x instanceof RegExp));
    if (allPlainObjs && depth < maxDepth) {
      const keyTypes = new Map<string, Set<string>>();
      const keyCount = new Map<string, number>();
      const keyOrder: string[] = [];
      for (const obj of samples as Array<Record<string, unknown>>) {
        for (const k of Object.keys(obj)) {
          if (!keyTypes.has(k)) {
            keyTypes.set(k, new Set());
            keyOrder.push(k);
          }
          keyCount.set(k, (keyCount.get(k) ?? 0) + 1);
          const val = obj[k];
          const t = describeInline(val, depth + 1, false);
          keyTypes.get(k)!.add(t);
        }
      }
      const shownKeys = keyOrder.slice(0, maxKeys);
      const fields = shownKeys.map((k) => {
        const opt = (keyCount.get(k) ?? 0) < samples.length ? "?" : "";
        const types = [...(keyTypes.get(k) ?? [])].slice(0, 3).join(" | ");
        return `${k}${opt}: ${types || "unknown"}`;
      });
      if (keyOrder.length > maxKeys) fields.push(`… +${keyOrder.length - maxKeys} keys`);
      return `{ ${fields.join(", ")} }`;
    }
    const kinds = new Set<string>();
    for (const s of samples) {
      kinds.add(describeInline(s, depth + 1, false));
      if (kinds.size >= 4) break;
    }
    return [...kinds].join(" | ");
  };

  const describeInline = (val: unknown, depth: number, includeSample: boolean): string => {
    if (val === null) return "null";
    if (val === undefined) return "undefined";
    const t = typeof val;
    if (t === "string") return `string${includeSample ? fmtSample(val) : ""}`;
    if (t === "number") return `number${includeSample ? fmtSample(val) : ""}`;
    if (t === "boolean") return `boolean${includeSample ? fmtSample(val) : ""}`;
    if (t === "bigint" || t === "symbol" || t === "function") return t;
    if (val instanceof Date) return `Date(${Number.isNaN(val.getTime()) ? "Invalid" : val.toISOString()})`;
    if (val instanceof RegExp) return `RegExp(${val.toString()})`;
    if (val instanceof Error) return `${val.name}(${JSON.stringify(val.message.slice(0, sampleLen))})`;
    if (Buffer.isBuffer(val)) return `Buffer(${val.length}B)`;
    if (ArrayBuffer.isView(val)) return `${val.constructor?.name ?? "TypedArray"}(${val.byteLength}B)`;
    if (val instanceof Map) return `Map(${val.size})`;
    if (val instanceof Set) return `Set(${val.size})`;
    if (seen.has(val as object)) return "[Circular]";
    seen.add(val as object);
    try {
      if (Array.isArray(val)) {
        if (val.length === 0) return "Array(0)";
        if (depth >= maxDepth) return `Array(${val.length})`;
        const elem = mergeArrayElementType(val, depth);
        return elem ? `Array(${val.length})<${elem}>` : `Array(${val.length})`;
      }
      const rec = val as Record<string, unknown>;
      const keys = Object.keys(rec);
      if (keys.length === 0) return "{}";
      if (depth >= maxDepth) return `{ … ${keys.length} keys }`;
      const shown = keys.slice(0, maxKeys);
      const parts = shown.map((k) => `${k}: ${describeInline(rec[k], depth + 1, false)}`);
      if (keys.length > maxKeys) parts.push(`… +${keys.length - maxKeys} keys`);
      return `{ ${parts.join(", ")} }`;
    } finally {
      seen.delete(val as object);
    }
  };

  const renderBlock = (val: unknown, depth: number, indent: string): string => {
    if (val === null || val === undefined || typeof val !== "object" || val instanceof Date || val instanceof RegExp || val instanceof Error || Buffer.isBuffer(val) || ArrayBuffer.isView(val) || val instanceof Map || val instanceof Set) {
      return describeInline(val, depth, true);
    }
    if (seen.has(val as object)) return "[Circular]";
    if (Array.isArray(val)) {
      return describeInline(val, depth, false);
    }
    const rec = val as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 0) return "{}";
    const inline = describeInline(val, depth, false);
    if (inline.length <= 96 && keys.length <= 4 && depth > 0) return inline;
    if (depth >= maxDepth) return `{ … ${keys.length} keys }`;
    seen.add(val as object);
    try {
      const nextIndent = `${indent}  `;
      const shown = keys.slice(0, maxKeys);
      const bodyLines = shown.map((k) => {
        const child = rec[k];
        const childStr = (child !== null && typeof child === "object" && !Array.isArray(child) && depth + 1 < maxDepth)
          ? renderBlock(child, depth + 1, nextIndent)
          : describeInline(child, depth + 1, depth <= 1);
        return `${nextIndent}${k}: ${childStr}`;
      });
      if (keys.length > maxKeys) {
        bodyLines.push(`${nextIndent}… (+${keys.length - maxKeys} more keys)`);
      }
      return `{\n${bodyLines.join(",\n")}\n${indent}}`;
    } finally {
      seen.delete(val as object);
    }
  };

  const rawOut = renderBlock(value, 0, "");
  const lines = rawOut.split("\n");
  if (lines.length <= maxLines) return rawOut;
  const kept = lines.slice(0, maxLines - 1);
  kept.push(`… (+${lines.length - kept.length} more lines)`);
  return kept.join("\n");
}

export const COLLECTION_DELEGATE_METHODS = [
  "map",
  "filter",
  "find",
  "some",
  "every",
  "includes",
  "at",
  "slice",
  "flatMap",
  "forEach",
  "reduce",
] as const;

export interface DecorateToolOptions {
  cwd?: string;
  /** Safe file reader callback (must enforce secret-path refusal in the caller). */
  readDiskFile?: (filePath: string) => string | undefined;
  /** Optional frames.sqlite paths for `.sql()` cross-joins with `session_frames`. */
  framesDbPath?: string;
  parentFramesDbPath?: string;
  /** Optional secret-path guard for `.sql()` file literals. */
  isSecretPath?: (absPath: string) => boolean;
  /** Optional `#HASH`-guarded atomic commit callback for `.yaml()/.jsonc()/.toml().save()`. */
  saveConfigFile?: (path: string, nextContent: string, opts?: ConfigCstSaveOptions, originalText?: string) => Promise<Record<string, unknown>>;
  /** Optional getter for the latest `trace()` result (mounts `trace_calls` virtual table in `.sql()`). */
  getLatestTrace?: () => TraceResultLike | null | undefined;
  /** Optional VM-realm cloner so CST/JSON values match strict cross-realm `assert.deepEqual`. */
  cloneToRealm?: <T>(value: T) => T;
}

export function splitLogicalLines(src: string): string[] {
  if (src.length === 0) return [];
  const normalized = src.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function defineNonEnum(obj: Record<string, unknown>, key: string | symbol, descriptor: PropertyDescriptor): void {
  if (Object.prototype.hasOwnProperty.call(obj, key)) return;
  try {
    Object.defineProperty(obj, key, { enumerable: false, configurable: true, ...descriptor });
  } catch {}
}

/**
 * Attach non-enumerable `Symbol.iterator`, `length`, and read-only Array methods
 * delegating to `obj[prop]` (zero fuzzy `Proxy`s; `JSON.stringify` & `Object.keys` stay untouched).
 */
export function decorateCollectionResult<T>(
  obj: T,
  prop: string | ((self: Record<string, unknown>) => unknown[] | null),
): T {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const rec = obj as Record<string, unknown>;
  const getArr = typeof prop === "function"
    ? prop
    : (self: Record<string, unknown>): unknown[] | null => {
        if (Array.isArray(self[prop])) return self[prop] as unknown[];
        if (prop === "matches" && self.mode === "ranked" && Array.isArray(self.targets)) {
          return self.targets as unknown[];
        }
        return null;
      };
  if (!getArr(rec)) return obj;
  defineNonEnum(rec, Symbol.iterator, {
    value(this: Record<string, unknown>) {
      const a = getArr(this) ?? [];
      return a[Symbol.iterator]();
    },
  });
  defineNonEnum(rec, "length", {
    get(this: Record<string, unknown>) {
      const a = getArr(this);
      return a ? a.length : 0;
    },
  });
  for (const m of COLLECTION_DELEGATE_METHODS) {
    defineNonEnum(rec, m, {
      value(this: Record<string, unknown>, ...args: unknown[]) {
        const a = (getArr(this) ?? []) as any;
        return a[m](...args);
      },
    });
  }
  return obj;
}

function parseJsonOrJsonlText(raw: string, pathHint = ""): unknown {
  const src = raw.trim();
  const isJsonl = /\.(?:jsonl|ndjson)(?:[:?#]|$)/i.test(pathHint);
  const parseJsonLines = (text: string): unknown[] =>
    splitLogicalLines(text)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l));
  if (isJsonl) {
    if (!src) return [];
    try {
      return parseJsonLines(src);
    } catch (lineErr) {
      try {
        return JSON.parse(src);
      } catch {
        throw lineErr;
      }
    }
  }
  try {
    return JSON.parse(src);
  } catch (singleErr) {
    const nonEmpty = splitLogicalLines(src).map((l) => l.trim()).filter((l) => l.length > 0);
    if (nonEmpty.length >= 2) {
      try {
        return nonEmpty.map((l) => JSON.parse(l));
      } catch {}
    }
    throw singleErr;
  }
}

type ParsedReadSelector = {
  barePath: string;
  hasPartialSelector: boolean;
  lineRanges?: Array<{ start: number; end?: number }>;
  negTail?: number;
  symbolName?: string;
};

/** Strip line/multi-range/tail/symbol/grep/raw selectors from a read path like `src/a.ts:1..40,50..60`, `a.ts:-5`, `a.ts::sym`, or `a.ts:sym`. */
function stripReadSelector(rawPath: string): ParsedReadSelector {
  const s = rawPath.trim().replace(/:raw$/i, "");
  // Inline regex grep `big.ts?/pattern/flags`
  const inlineGrep = /^(.+?)\?\/.+\/[A-Za-z]*$/.exec(s);
  if (inlineGrep?.[1]) {
    return { barePath: inlineGrep[1], hasPartialSelector: true };
  }
  // Explicit `:full` / `::full` / `:raw`
  const colonFull = /^(.+?)::?full$/i.exec(s);
  if (colonFull?.[1]) {
    return { barePath: colonFull[1], hasPartialSelector: false };
  }
  // Double-colon `path::Symbol`
  const dbl = /^(.+?)::(.+)$/.exec(s);
  if (dbl?.[1] && dbl[2]) {
    return { barePath: dbl[1], hasPartialSelector: true, symbolName: dbl[2].trim() };
  }
  // Negative tail `path:-N`
  const negTailMatch = /^(.+?):-(\d+)$/.exec(s);
  if (negTailMatch?.[1] && negTailMatch[2]) {
    return { barePath: negTailMatch[1], hasPartialSelector: true, negTail: Math.max(1, Number(negTailMatch[2])) };
  }
  // Single or comma-separated line ranges: `path:1..2,9..10` or `path:20+10` or `path:20-`
  const colonIdx = (() => {
    const startSearch = /^[A-Za-z]:[\\/]/.test(s) ? 2 : 0;
    return s.indexOf(":", startSearch);
  })();
  if (colonIdx > 0) {
    const bare = s.slice(0, colonIdx);
    const sel = s.slice(colonIdx + 1).trim();
    if (/^L?\d+(?:(?:\.\.|-)L?\d+|\+\d+|-)?(?:\s*,\s*L?\d+(?:(?:\.\.|-)L?\d+|\+\d+|-)?)*$/i.test(sel)) {
      const ranges: Array<{ start: number; end?: number }> = [];
      for (const chunk of sel.split(",")) {
        const rm = /^L?(\d+)(?:(?:\.\.|-)L?(\d+)|(\+)(\d+)|(-))?$/i.exec(chunk.trim());
        if (!rm) continue;
        const start = Math.max(1, Number(rm[1]));
        let end: number | undefined;
        if (rm[2] !== undefined) end = Math.max(start, Number(rm[2]));
        else if (rm[3] === "+" && rm[4] !== undefined) end = start + Math.max(1, Number(rm[4])) - 1;
        else if (rm[5] === "-") end = undefined;
        else end = start;
        ranges.push({ start, end });
      }
      if (ranges.length > 0) {
        return { barePath: bare, hasPartialSelector: true, lineRanges: ranges };
      }
    }
    // Single-colon symbol selector `a.ts:trickySym`
    if (/^[A-Za-z_$][\w$.#/-]*$/.test(sel) && !/^(?:full|raw)$/i.test(sel)) {
      return { barePath: bare, hasPartialSelector: true, symbolName: sel };
    }
  }
  return { barePath: s, hasPartialSelector: false };
}

function extractNumberedBodyLinesFromReadText(textVal: string): { lines: string[]; firstLineNo?: number } {
  const numbered: string[] = [];
  let firstLineNo: number | undefined;
  for (const ln of textVal.split(/\r?\n/)) {
    if (/^\[(?:Connected|Edges|Certified|Subfolder|Same-file|Governing|Behavioral-shift|ACP guardrail)\b/.test(ln)) break;
    const m = /^(\d+):(.*)$/.exec(ln);
    if (m) {
      if (firstLineNo === undefined) firstLineNo = Number(m[1]);
      numbered.push(m[2]!);
    }
  }
  return { lines: numbered, firstLineNo };
}

function sliceBraceBalancedSymbolFromLines(allLines: string[], startLine1Based: number): string {
  const startIdx = Math.max(0, startLine1Based - 1);
  let depth = 0;
  let sawOpenBrace = false;
  let endIdx = allLines.length - 1;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inBlockComment = false;
  for (let i = startIdx; i < allLines.length; i++) {
    const ln = allLines[i]!;
    for (let j = 0; j < ln.length; j++) {
      const ch = ln[j]!;
      const nxt = ln[j + 1] ?? "";
      if (inBlockComment) {
        if (ch === "*" && nxt === "/") {
          inBlockComment = false;
          j++;
        }
        continue;
      }
      if (!inSingle && !inDouble && !inTemplate) {
        if (ch === "/" && nxt === "/") break;
        if (ch === "/" && nxt === "*") {
          inBlockComment = true;
          j++;
          continue;
        }
      }
      if (ch === "\\" && (inSingle || inDouble || inTemplate)) {
        j++;
        continue;
      }
      if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue; }
      if (!inSingle && !inTemplate && ch === "\"") { inDouble = !inDouble; continue; }
      if (!inSingle && !inDouble && ch === "`") { inTemplate = !inTemplate; continue; }
      if (inSingle || inDouble || inTemplate) continue;
      if (ch === "{") {
        sawOpenBrace = true;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (sawOpenBrace && depth <= 0) {
          endIdx = i;
          return allLines.slice(startIdx, endIdx + 1).join("\n");
        }
      }
    }
  }
  return allLines.slice(startIdx, endIdx + 1).join("\n");
}

function readUnclippedTextForReadResult(
  self: Record<string, unknown>,
  opts?: DecorateToolOptions,
): string | undefined {
  const reqPathStr = typeof (self as any)._requestedPath === "string" && (self as any)._requestedPath.trim()
    ? String((self as any)._requestedPath).trim()
    : "";
  const pathStr = reqPathStr || (typeof self.path === "string" ? self.path.trim() : "");
  if (!pathStr) return undefined;
  const parsed = stripReadSelector(pathStr);
  if (!parsed.barePath) return undefined;
  const structuredTail = typeof (self as any)._tail === "number" && (self as any)._tail > 0
    ? Math.floor((self as any)._tail)
    : undefined;
  const hasStructuredSlice = Boolean((self as any)._hasStructuredSlice);
  const redactFn = typeof (self as any)._redactFn === "function" ? ((self as any)._redactFn as (s: string) => string) : undefined;
  const applyOptRedact = (s: string | undefined): string | undefined =>
    typeof s === "string" && redactFn ? redactFn(s) : s;

  const textVal = typeof self.text === "string" ? self.text : "";
  const acpTruncated =
    textVal.includes("[ACP guardrail:")
    || textVal.includes("The whole file is too large to show")
    || textVal.includes("The whole file was not delivered");

  // Structured `{ grep, symbols }` or symbol/grep selector: reconstruct from numbered `self.text` when complete,
  // or slice symbol body from disk via `firstLineNo` when `>48.8KB` ACP-truncated!
  if ((parsed.hasPartialSelector && !parsed.lineRanges && !parsed.negTail) || (hasStructuredSlice && !structuredTail)) {
    const extracted = extractNumberedBodyLinesFromReadText(textVal);
    if (!acpTruncated && self.summarized !== true && extracted.lines.length > 0) {
      return applyOptRedact(extracted.lines.join("\n"));
    }
    if (acpTruncated && extracted.firstLineNo !== undefined && (parsed.symbolName || hasStructuredSlice)) {
      const effectiveOpts = typeof (self as any)._requestedCwd === "string" && (self as any)._requestedCwd
        ? { ...opts, cwd: String((self as any)._requestedCwd) }
        : opts;
      const fullDisk = readSafeDiskFile(parsed.barePath, effectiveOpts);
      if (typeof fullDisk === "string") {
        const allLines = splitLogicalLines(fullDisk);
        return applyOptRedact(sliceBraceBalancedSymbolFromLines(allLines, extracted.firstLineNo));
      }
    }
    return undefined;
  }

  const effectiveOpts = typeof (self as any)._requestedCwd === "string" && (self as any)._requestedCwd
    ? { ...opts, cwd: String((self as any)._requestedCwd) }
    : opts;
  const fullDisk = readSafeDiskFile(parsed.barePath, effectiveOpts);
  if (typeof fullDisk !== "string") return undefined;
  const effTail = parsed.negTail ?? structuredTail;
  if (effTail !== undefined) {
    const allLines = splitLogicalLines(fullDisk);
    return applyOptRedact(allLines.slice(Math.max(0, allLines.length - effTail)).join("\n"));
  }
  if (!parsed.lineRanges) return applyOptRedact(fullDisk);
  const allLines = splitLogicalLines(fullDisk);
  const outChunks: string[] = [];
  for (const r of parsed.lineRanges) {
    const startIdx = Math.max(0, r.start - 1);
    const endIdx = r.end !== undefined ? Math.min(allLines.length, r.end) : allLines.length;
    outChunks.push(...allLines.slice(startIdx, endIdx));
  }
  return applyOptRedact(outChunks.join("\n"));
}
function readSafeDiskFile(
  filePath: string,
  opts?: DecorateToolOptions,
): string | undefined {
  const clean = filePath.trim();
  if (!clean) return undefined;
  if (typeof opts?.readDiskFile === "function") {
    return opts.readDiskFile(clean);
  }
  const abs = isAbsolute(clean) ? clean : (opts?.cwd ? resolve(opts.cwd, clean) : resolve(clean));
  try {
    if (existsSync(abs)) return readFileSync(abs, "utf8");
  } catch {}
  return undefined;
}

const MARKUP_EXT_RE = /\.(?:html?|xhtml|svg|xml)(?:[:?#]|$)/i;

/**
 * Standalone HTML/SVG/XML DOM handle used by V8 & Node `html(str)` / `parseHTML(str)`.
 * Preserves `shared/html-dom.ts` byte-identity while adding `.$` self-alias and
 * multi-root HTML fragment wrapping (`<table>...</table><script type="application/ld+json">...`).
 */
export function createStandaloneHtmlHandle(htmlString: string): HtmlQueryHandle & { readonly $: HtmlQueryHandle } {
  const raw = typeof htmlString === "string" ? htmlString : String(htmlString ?? "");
  const trimmed = raw.replace(/^\uFEFF/, "").trimStart();
  const isDocOrXml = /^<!doctype\s+html\b|^<html\b|^<\?xml\b|^<svg\b/i.test(trimmed);
  const normalized = !isDocOrXml && trimmed.startsWith("<")
    ? `<!doctype html><html><body>${raw}</body></html>`
    : raw;
  const handle = createHtmlQueryHandle(normalized) as HtmlQueryHandle & { readonly $: HtmlQueryHandle };
  if (!Object.prototype.hasOwnProperty.call(handle, "$")) {
    Object.defineProperty(handle, "$", { value: handle, enumerable: false, configurable: true });
  }
  return handle;
}

function attachDomDecorators(
  rec: Record<string, unknown>,
  getHtmlSource: (self: Record<string, unknown>) => string,
): void {
  let cachedHtml: string | undefined;
  let cachedHandle: HtmlQueryHandle | undefined;
  const getDom = (self: Record<string, unknown>): HtmlQueryHandle => {
    const html = getHtmlSource(self);
    if (cachedHandle && cachedHtml === html) return cachedHandle;
    cachedHtml = html;
    cachedHandle = createStandaloneHtmlHandle(html);
    return cachedHandle;
  };
  defineNonEnum(rec, "dom", {
    value(this: Record<string, unknown>) {
      return getDom(this);
    },
  });
  defineNonEnum(rec, "$", {
    value(this: Record<string, unknown>, selector?: unknown) {
      return getDom(this)(selector as any);
    },
  });
  defineNonEnum(rec, "tables", {
    value(this: Record<string, unknown>) {
      return getDom(this).table();
    },
  });
  defineNonEnum(rec, "table", {
    value(this: Record<string, unknown>) {
      return getDom(this).table();
    },
  });
  defineNonEnum(rec, "jsonLd", {
    value(this: Record<string, unknown>) {
      return getDom(this).jsonLd();
    },
  });
  defineNonEnum(rec, "hydration", {
    value(this: Record<string, unknown>) {
      return getDom(this).hydration();
    },
  });
}

/**
 * Decorate single-file or multi-file `read()` results:
 * - Multi-file `read([...])` (`Array.isArray(rec.files)`): iterable + array methods over `.files`,
 *   and every child file is individually decorated.
 * - Single-file `read(p)`: `.lines`, `.at(i)`, `.slice(a, b)`, `Symbol.iterator`, `.toString()`,
 *   and `.json()` (which transparently reads actual disk bytes when `read()` returned a ShapeDigest/summary!).
 */
export function decorateReadResult<T>(obj: T, opts?: DecorateToolOptions): T {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    for (const item of obj) decorateReadResult(item, opts);
    return obj;
  }
  const rec = obj as Record<string, unknown>;
  if (Array.isArray(rec.files)) {
    const reqPaths = Array.isArray((rec as any)._requestedPaths) ? ((rec as any)._requestedPaths as unknown[]) : undefined;
    const parentCwd = (rec as any)._requestedCwd;
    const parentRedactFn = (rec as any)._redactFn;
    for (let idx = 0; idx < rec.files.length; idx++) {
      const item = rec.files[idx];
      if (item && typeof item === "object") {
        try {
          if (reqPaths && typeof reqPaths[idx] === "string") {
            Object.defineProperty(item, "_requestedPath", { value: reqPaths[idx], enumerable: false, configurable: true });
          }
          if (typeof parentCwd === "string") {
            Object.defineProperty(item, "_requestedCwd", { value: parentCwd, enumerable: false, configurable: true });
          }
          if (typeof parentRedactFn === "function") {
            Object.defineProperty(item, "_redactFn", { value: parentRedactFn, enumerable: false, configurable: true });
          }
        } catch {}
      }
      decorateReadResult(item, opts);
    }
    decorateCollectionResult(rec, "files");
    return obj;
  }
  if (rec.ok === false || rec.status === "error") return obj;
  const hasRaw = Object.prototype.hasOwnProperty.call(rec, "rawText");
  const hasText = Object.prototype.hasOwnProperty.call(rec, "text");
  if (!hasRaw && !hasText) return obj;

  const computeImmutableSnapshotSource = (self: Record<string, unknown>): string => {
    const textVal = typeof self.text === "string" ? self.text : "";
    const acpTruncated =
      textVal.includes("[ACP guardrail:")
      || textVal.includes("The whole file is too large to show")
      || textVal.includes("The whole file was not delivered");
    const needsDiskFallback =
      typeof self.rawText !== "string"
      || self.rawText.length === 0
      || self.summarized === true
      || self.complete === false
      || acpTruncated;
    if (needsDiskFallback) {
      const diskRaw = readUnclippedTextForReadResult(self, opts);
      if (typeof diskRaw === "string") return diskRaw;
    }
    if (typeof self.rawText === "string") return self.rawText;
    if (typeof self.text === "string") return self.text;
    return "";
  };
  // Eagerly freeze one immutable authorized snapshot at `read()` completion time so post-read disk writes NEVER cause snapshot drift!
  const frozenSnapshotSource: string = computeImmutableSnapshotSource(rec);
  const getSource = (_self?: Record<string, unknown>): string => frozenSnapshotSource;
  const existingRawVal = typeof rec.rawText === "string" ? rec.rawText : undefined;
  const needsSnapshotRawGetter =
    existingRawVal === undefined
    || existingRawVal !== frozenSnapshotSource;
  if (needsSnapshotRawGetter) {
    try {
      Object.defineProperty(rec, "rawText", {
        enumerable: false,
        configurable: true,
        get() {
          return frozenSnapshotSource;
        },
      });
    } catch {}
  }
  let cachedSrc: string | undefined;
  let cachedLines: string[] | undefined;
  const getLines = (self: Record<string, unknown>): string[] => {
    const src = getSource(self);
    if (cachedLines !== undefined && cachedSrc === src) return cachedLines;
    cachedSrc = src;
    cachedLines = splitLogicalLines(src);
    return cachedLines;
  };

  defineNonEnum(rec, "lines", {
    get(this: Record<string, unknown>) {
      return getLines(this);
    },
  });
  const rehydrate = <U>(val: U): U => {
    if (!opts?.cloneToRealm || val === null || typeof val !== "object") return val;
    try { return opts.cloneToRealm(val); } catch { return val; }
  };
  const parseReadAsJson = (self: Record<string, unknown>, forceJsonl: boolean): unknown => {
    const rawPathStr = typeof self.path === "string" ? self.path : "";
    const pathHint = forceJsonl && !/\.(?:jsonl|ndjson)(?:[:?#]|$)/i.test(rawPathStr)
      ? `${rawPathStr || "data"}.jsonl`
      : rawPathStr;
    const src = getSource(self);
    const looksLikeDigestOrHeader =
      /^\[[^\n#\]]+#[0-9A-Fa-f]{6,16}\]/.test(src.trimStart())
      || /^(?:ShapeDigest|JSONL\b|JSON\b|\/)/i.test(src.trimStart());
    const isSummarized =
      self.summarized === true
      || self.complete === false
      || self.status === "summarized"
      || self.truncated === true
      || typeof self.blobPath === "string"
      || typeof self.shapeDigest === "string"
      || looksLikeDigestOrHeader;
    if (isSummarized) {
      if (typeof self.blobPath === "string" && existsSync(self.blobPath)) {
        try {
          return rehydrate(parseJsonOrJsonlText(readFileSync(self.blobPath, "utf8"), pathHint));
        } catch {}
      }
      const diskRaw = readUnclippedTextForReadResult(self, opts);
      if (typeof diskRaw === "string" && diskRaw.length > 0) {
        return rehydrate(parseJsonOrJsonlText(diskRaw, pathHint));
      }
    }
    try {
      return rehydrate(parseJsonOrJsonlText(src, pathHint));
    } catch (firstErr) {
      // Fallback: if read() delivered a numbered/summarized/ShapeDigest representation of a real JSON/JSONL file on disk,
      // parse the full raw file bytes rather than crashing with a spurious SyntaxError.
      const diskRaw = readUnclippedTextForReadResult(self, opts);
      if (typeof diskRaw === "string" && diskRaw.length > 0 && diskRaw !== src) {
        try {
          return rehydrate(parseJsonOrJsonlText(diskRaw, pathHint));
        } catch {}
      }
      throw firstErr;
    }
  };
  defineNonEnum(rec, "json", {
    value(this: Record<string, unknown>) {
      return parseReadAsJson(this, false);
    },
  });
  defineNonEnum(rec, "jsonl", {
    value(this: Record<string, unknown>) {
      const parsed = parseReadAsJson(this, true);
      return Array.isArray(parsed) ? parsed : [parsed];
    },
  });
  defineNonEnum(rec, "at", {
    value(this: Record<string, unknown>, index: number) {
      return getLines(this).at(index);
    },
  });
  defineNonEnum(rec, "slice", {
    value(this: Record<string, unknown>, start?: number, end?: number) {
      return getLines(this).slice(start, end);
    },
  });
  defineNonEnum(rec, "section", {
    value(this: Record<string, unknown>, headingQuery: string) {
      const needle = String(headingQuery ?? "").trim().toLowerCase();
      if (!needle) return "";
      const all = getLines(this);
      let startIdx = -1;
      let startDepth = 0;
      for (let idx = 0; idx < all.length; idx++) {
        const m = /^(#{1,6})\s+(.+)$/.exec(all[idx]!);
        if (!m) continue;
        const depth = m[1]!.length;
        const headingText = m[2]!.trim().toLowerCase();
        if (startIdx === -1) {
          if (headingText.includes(needle)) {
            startIdx = idx;
            startDepth = depth;
          }
        } else if (depth <= startDepth) {
          return all.slice(startIdx, idx).join("\n");
        }
      }
      return startIdx >= 0 ? all.slice(startIdx).join("\n") : "";
    },
  });
  defineNonEnum(rec, Symbol.iterator, {
    value(this: Record<string, unknown>) {
      return getLines(this)[Symbol.iterator]();
    },
  });
  defineNonEnum(rec, "toString", {
    value(this: Record<string, unknown>) {
      return getSource(this);
    },
  });
  attachDomDecorators(rec, (self) => {
    const isSummarized =
      self.summarized === true
      || self.complete === false
      || self.status === "summarized"
      || self.truncated === true
      || typeof self.blobPath === "string";
    if (isSummarized) {
      if (typeof self.blobPath === "string" && existsSync(self.blobPath)) {
        try {
          return readFileSync(self.blobPath, "utf8");
        } catch {}
      }
      const diskRaw = readUnclippedTextForReadResult(self, opts);
      if (typeof diskRaw === "string") return diskRaw;
    }
    if (typeof self.rawText === "string") return self.rawText;
    if (typeof self.path === "string" && typeof self.text === "string" && self.text.startsWith("[")) {
      const diskRaw = readUnclippedTextForReadResult(self, opts);
      if (typeof diskRaw === "string") return diskRaw;
    }
    return getSource(self);
  });
  const getFullUnclippedText = (self: Record<string, unknown>): string => {
    const isSummarized =
      self.summarized === true
      || self.complete === false
      || self.status === "summarized"
      || self.truncated === true
      || typeof self.blobPath === "string";
    if (isSummarized) {
      if (typeof self.blobPath === "string" && existsSync(self.blobPath)) {
        try {
          return readFileSync(self.blobPath, "utf8");
        } catch {}
      }
      const diskRaw = readUnclippedTextForReadResult(self, opts);
      if (typeof diskRaw === "string") return diskRaw;
    }
    if (typeof self.rawText === "string") return self.rawText;
    if (typeof self.path === "string" && typeof self.text === "string" && self.text.startsWith("[")) {
      const diskRaw = readUnclippedTextForReadResult(self, opts);
      if (typeof diskRaw === "string") return diskRaw;
    }
    return getSource(self);
  };
  const buildCstOpts = (self: Record<string, unknown>) => {
    const rawPath = typeof self.path === "string" ? self.path.trim() : "";
    const barePath = rawPath ? stripReadSelector(rawPath).barePath : undefined;
    const hash = typeof self.hash === "string" ? self.hash : undefined;
    return {
      ...(barePath ? { path: barePath } : {}),
      ...(hash ? { hash } : {}),
      ...(opts?.cloneToRealm ? { cloneToRealm: opts.cloneToRealm } : {}),
      ...(opts?.saveConfigFile ? { saveFile: opts.saveConfigFile } : {}),
    };
  };
  defineNonEnum(rec, "yaml", {
    value(this: Record<string, unknown>) {
      return createYamlCstDocument(getFullUnclippedText(this), buildCstOpts(this));
    },
  });
  defineNonEnum(rec, "jsonc", {
    value(this: Record<string, unknown>) {
      return createJsoncCstDocument(getFullUnclippedText(this), buildCstOpts(this));
    },
  });
  defineNonEnum(rec, "toml", {
    value(this: Record<string, unknown>) {
      return createTomlCstDocument(getFullUnclippedText(this), buildCstOpts(this));
    },
  });
  attachSqlDecorator(rec, opts);
  return obj;
}

function buildSqlCtx(opts?: DecorateToolOptions): SqlEngineContext {
  return {
    cwd: opts?.cwd || process.cwd(),
    ...(opts?.framesDbPath ? { framesDbPath: opts.framesDbPath } : {}),
    ...(opts?.parentFramesDbPath ? { parentFramesDbPath: opts.parentFramesDbPath } : {}),
    ...(opts?.isSecretPath ? { isSecretPath: opts.isSecretPath } : {}),
    ...(opts?.readDiskFile ? { readDiskFile: opts.readDiskFile } : {}),
    ...(opts?.getLatestTrace ? { getLatestTrace: opts.getLatestTrace } : {}),
  };
}

export function attachSqlDecorator<T>(obj: T, opts?: DecorateToolOptions): T {
  if (!obj || typeof obj !== "object") return obj;
  const rec = obj as Record<string, unknown>;
  defineNonEnum(obj as Record<string, unknown>, "sql", {
    value(this: unknown, query: string, params?: unknown) {
      return runSqlOnResult(this, query, params, buildSqlCtx(opts));
    },
  });
  if (!("schema" in rec)) {
    defineNonEnum(rec, "schema", {
      get(this: unknown) {
        try {
          return runSqlOnResult(this, "PRAGMA table_info(t)", undefined, buildSqlCtx(opts)).filter((c: any) => String(c.name) !== "_json");
        } catch {
          return [];
        }
      },
    });
  }
  if (!("columns" in rec)) {
    defineNonEnum(rec, "columns", {
      get(this: unknown) {
        try {
          return runSqlOnResult(this, "PRAGMA table_info(t)", undefined, buildSqlCtx(opts)).map((c: any) => String(c.name)).filter((n: string) => n !== "_json");
        } catch {
          return [];
        }
      },
    });
  }
  return obj;
}

/**
 * Decorate `refs()` result:
 * - Makes `callers`, `imports`, `docs`, `coupled` (plus `callees`/`importers`) non-enumerably iterable
 *   with `.map/.filter/.at/.length/...` delegating to `.items`.
 * - Adds top-level non-enumerable `.paths` returning deduped `string[]` across all connected items.
 */
export function decorateRefsResult<T>(obj: T): T {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const rec = obj as Record<string, unknown>;
  const sectionKeys = ["callers", "imports", "docs", "coupled", "callees", "importers"] as const;
  for (const key of sectionKeys) {
    const sec = rec[key];
    if (sec && typeof sec === "object" && !Array.isArray(sec) && Array.isArray((sec as Record<string, unknown>).items)) {
      decorateCollectionResult(sec, "items");
    }
  }
  defineNonEnum(rec, "paths", {
    get(this: Record<string, unknown>): string[] {
      const seen = new Set<string>();
      const addPath = (val: unknown) => {
        if (typeof val === "string") {
          const clean = val.trim();
          if (clean) seen.add(clean);
        }
      };
      for (const key of sectionKeys) {
        const sec = this[key];
        const items = Array.isArray(sec)
          ? sec
          : (sec && typeof sec === "object" && Array.isArray((sec as Record<string, unknown>).items)
              ? ((sec as Record<string, unknown>).items as unknown[])
              : []);
        for (const item of items) {
          if (typeof item === "string") addPath(item);
          else if (item && typeof item === "object") {
            addPath((item as Record<string, unknown>).path ?? (item as Record<string, unknown>).file);
          }
        }
      }
      const nb = this.neighborhood;
      if (nb && typeof nb === "object" && !Array.isArray(nb)) {
        const nbRec = nb as Record<string, unknown>;
        for (const subKey of ["callers", "types", "owner", "files"]) {
          const sub = nbRec[subKey];
          if (Array.isArray(sub)) {
            for (const item of sub) {
              if (item && typeof item === "object") {
                addPath((item as Record<string, unknown>).path ?? (item as Record<string, unknown>).file);
              }
            }
          } else if (sub && typeof sub === "object") {
            addPath((sub as Record<string, unknown>).path ?? (sub as Record<string, unknown>).file);
          }
        }
      }
      const st = this.state;
      if (st && typeof st === "object" && !Array.isArray(st)) {
        for (const subKey of ["writers", "readers", "timers", "syncIo"]) {
          const arr = (st as Record<string, unknown>)[subKey];
          if (Array.isArray(arr)) {
            for (const item of arr) {
              if (item && typeof item === "object") {
                addPath((item as Record<string, unknown>).path ?? (item as Record<string, unknown>).file);
              }
            }
          }
        }
      }
      return [...seen];
    },
  });
  return obj;
}

export interface ParsedUnifiedDiffFile {
  path: string;
  oldPath?: string;
  status: "modified" | "added" | "deleted" | "renamed";
  added: number;
  removed: number;
  addedLines: number[];
  removedLines: number[];
}

export function parseUnifiedDiffText(diffText: string): {
  files: ParsedUnifiedDiffFile[];
  changedLines: Record<string, { added: number[]; removed: number[] }>;
} {
  const files: ParsedUnifiedDiffFile[] = [];
  const changedLines: Record<string, { added: number[]; removed: number[] }> = {};
  if (!diffText || typeof diffText !== "string") return { files, changedLines };

  const lines = diffText.split(/\r?\n/);
  let current: ParsedUnifiedDiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  const finalizeCurrent = () => {
    if (!current || !current.path) return;
    files.push(current);
    changedLines[current.path] = {
      added: [...current.addedLines],
      removed: [...current.removedLines],
    };
  };

  for (const line of lines) {
    const gitHdr = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (gitHdr) {
      finalizeCurrent();
      const oldP = gitHdr[1]!;
      const newP = gitHdr[2]!;
      current = {
        path: newP,
        ...(oldP !== newP ? { oldPath: oldP } : {}),
        status: oldP !== newP ? "renamed" : "modified",
        added: 0,
        removed: 0,
        addedLines: [],
        removedLines: [],
      };
      inHunk = false;
      continue;
    }
    if (line.startsWith("--- ")) {
      const p = line.slice(4).trim().replace(/^a\//, "");
      if (!current) {
        current = {
          path: p === "/dev/null" ? "" : p,
          status: p === "/dev/null" ? "added" : "modified",
          added: 0,
          removed: 0,
          addedLines: [],
          removedLines: [],
        };
      } else if (p === "/dev/null") {
        current.status = "added";
      }
      inHunk = false;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim().replace(/^b\//, "");
      if (current) {
        if (p === "/dev/null") {
          current.status = "deleted";
        } else {
          current.path = p;
        }
      }
      inHunk = false;
      continue;
    }
    if (line.startsWith("new file mode")) {
      if (current) current.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      if (current) current.status = "deleted";
      continue;
    }
    const hunkHdr = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkHdr && current) {
      oldLine = Number(hunkHdr[1]);
      newLine = Number(hunkHdr[3]);
      inHunk = true;
      continue;
    }
    if (inHunk && current) {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        current.added++;
        current.addedLines.push(newLine);
        newLine++;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        current.removed++;
        current.removedLines.push(oldLine);
        oldLine++;
      } else if (line.startsWith(" ")) {
        oldLine++;
        newLine++;
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file"
      } else {
        inHunk = false;
      }
    }
  }
  finalizeCurrent();
  return { files, changedLines };
}

/**
 * Decorate `diff()` and `git.diff()` results with parsed `.files` and `.changedLines`.
 */
export function decorateDiffResult<T>(obj: T): T {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const rec = obj as Record<string, unknown>;
  const rawDiff = typeof rec.diff === "string"
    ? rec.diff
    : (typeof rec.text === "string" ? rec.text : (typeof rec.output === "string" ? rec.output : ""));
  let parsedCache: ReturnType<typeof parseUnifiedDiffText> | null = null;
  const getParsed = () => {
    if (!parsedCache) parsedCache = parseUnifiedDiffText(rawDiff);
    return parsedCache;
  };
  if (!Array.isArray(rec.files)) {
    defineNonEnum(rec, "files", {
      get() {
        return getParsed().files;
      },
    });
  }
  if (!Object.prototype.hasOwnProperty.call(rec, "changedLines")) {
    defineNonEnum(rec, "changedLines", {
      get() {
        return getParsed().changedLines;
      },
    });
  }
  return obj;
}

/**
 * Decorate `frames.last()`, `bash`, or raw frame objects so `.text`, `.lines`, and `.json()`
 * read untruncated raw stdout/blob (never display-clipped text).
 */
export function decorateRawOutputResult<T>(
  obj: T,
  readFullRaw?: () => string | undefined,
  opts?: DecorateToolOptions,
): T {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const rec = obj as Record<string, unknown>;
  let cachedRaw: string | undefined;
  const getRaw = (self: Record<string, unknown>): string => {
    if (cachedRaw !== undefined) return cachedRaw;
    if (typeof readFullRaw === "function") {
      try {
        const loaded = readFullRaw();
        if (typeof loaded === "string") {
          cachedRaw = loaded;
          return cachedRaw;
        }
      } catch {}
    }
    if (typeof self.blobPath === "string" && existsSync(self.blobPath)) {
      try {
        cachedRaw = readFileSync(self.blobPath, "utf8");
        return cachedRaw;
      } catch {}
    }
    if (typeof self.externalPath === "string" && existsSync(self.externalPath)) {
      try {
        cachedRaw = readFileSync(self.externalPath, "utf8");
        return cachedRaw;
      } catch {}
    }
    if (typeof self.stdout === "string") return self.stdout;
    if (typeof self.rawText === "string") return self.rawText;
    if (typeof self.output === "string") return self.output;
    if (typeof self.text === "string") return self.text;
    return "";
  };

  if (!Object.prototype.hasOwnProperty.call(rec, "text") || typeof readFullRaw === "function") {
    try {
      Object.defineProperty(rec, "text", {
        get(this: Record<string, unknown>) {
          return getRaw(this);
        },
        enumerable: Object.prototype.hasOwnProperty.call(rec, "text"),
        configurable: true,
      });
    } catch {}
  }
  defineNonEnum(rec, "lines", {
    get(this: Record<string, unknown>) {
      return splitLogicalLines(getRaw(this));
    },
  });
  defineNonEnum(rec, "json", {
    value(this: Record<string, unknown>) {
      const raw = getRaw(this);
      return parseJsonOrJsonlText(raw, typeof this.path === "string" ? this.path : "");
    },
  });
  defineNonEnum(rec, "jsonl", {
    value(this: Record<string, unknown>) {
      const raw = getRaw(this);
      const pathHint = typeof this.path === "string" && this.path ? `${this.path}.jsonl` : "data.jsonl";
      const parsed = parseJsonOrJsonlText(raw, pathHint);
      return Array.isArray(parsed) ? parsed : [parsed];
    },
  });
  defineNonEnum(rec, "sql", {
    value(this: Record<string, unknown>, query: string, params?: unknown) {
      const raw = getRaw(this);
      const pathHint = typeof this.path === "string" ? this.path : "";
      return runSqlOnResult(pathHint ? { path: pathHint, rawText: raw } : raw, query, params, buildSqlCtx(opts));
    },
  });
  if (!("schema" in rec)) {
    defineNonEnum(rec, "schema", {
      get(this: Record<string, unknown>) {
        try {
          const raw = getRaw(this);
          const pathHint = typeof this.path === "string" ? this.path : "";
          return runSqlOnResult(pathHint ? { path: pathHint, rawText: raw } : raw, "PRAGMA table_info(t)", undefined, buildSqlCtx(opts)).filter((c: any) => String(c.name) !== "_json");
        } catch {
          return [];
        }
      },
    });
  }
  if (!("columns" in rec)) {
    defineNonEnum(rec, "columns", {
      get(this: Record<string, unknown>) {
        try {
          const raw = getRaw(this);
          const pathHint = typeof this.path === "string" ? this.path : "";
          return runSqlOnResult(pathHint ? { path: pathHint, rawText: raw } : raw, "PRAGMA table_info(t)", undefined, buildSqlCtx(opts)).map((c: any) => String(c.name)).filter((n: string) => n !== "_json");
        } catch {
          return [];
        }
      },
    });
  }
  return obj;
}

/**
 * Decorate `web_fetch()` (and `last.web_fetch`) results and each child `pages[i]`:
 * - Preserves non-enumerable collection methods over `.pages`.
 * - Lazily reads `htmlCachePath` (or `.html`/`.htm`/`.svg`/`.xml` `cachePath`) from disk
 *   on first `.$()`, `.dom()`, `.tables()`, `.table()`, or `.jsonLd()` call (respecting secret-path refusal).
 */
export function decorateWebFetchResult<T>(obj: T, opts?: DecorateToolOptions): T {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const rec = obj as Record<string, unknown>;
  const readPageHtml = (page: Record<string, unknown>): string | undefined => {
    if (typeof page.htmlCachePath === "string" && page.htmlCachePath.trim()) {
      const raw = readSafeDiskFile(page.htmlCachePath, opts);
      if (typeof raw === "string") return raw;
    }
    if (typeof page.cachePath === "string" && MARKUP_EXT_RE.test(page.cachePath.trim())) {
      const raw = readSafeDiskFile(page.cachePath, opts);
      if (typeof raw === "string") return raw;
    }
    if (typeof page.cachePath === "string" && page.cachePath.trim()) {
      const htmlSidecar = page.cachePath.trim().replace(/\.[^./\\]+$/, ".html");
      if (htmlSidecar !== page.cachePath.trim()) {
        const raw = readSafeDiskFile(htmlSidecar, opts);
        if (typeof raw === "string" && /<[a-z][\s\S]*>/i.test(raw)) return raw;
      }
    }
    if (typeof page.rawHtml === "string") return page.rawHtml;
    if (typeof page.html === "string") return page.html;
    return undefined;
  };
  if (Array.isArray(rec.pages)) {
    for (const page of rec.pages) {
      if (page && typeof page === "object" && !Array.isArray(page)) {
        attachDomDecorators(page as Record<string, unknown>, (self) => readPageHtml(self) ?? "");
      }
    }
  }
  decorateCollectionResult(rec, "pages");
  attachDomDecorators(rec, (self) => {
    if (Array.isArray(self.pages)) {
      for (const page of self.pages) {
        if (page && typeof page === "object" && !Array.isArray(page)) {
          const html = readPageHtml(page as Record<string, unknown>);
          if (typeof html === "string") return html;
        }
      }
    }
    return readPageHtml(self) ?? "";
  });
  return obj;
}

/** Unified tool-output decorator used across V8 `invokeHostTool`, `last.*`, `$frame()`, and `s.last`. */
export function decorateToolResult<T>(toolName: string, value: T, opts?: DecorateToolOptions): T {
  if (!value || typeof value !== "object") return value;
  const norm = String(toolName || "").replace(/^tools\./, "").trim();
  let out: T = value;
  if (norm === "read") out = decorateReadResult(value, opts);
  else if (norm === "find" || norm === "ls") out = decorateCollectionResult(value, "entries");
  else if (norm === "grep") out = decorateCollectionResult(value, "matches");
  else if (norm === "docs_search") out = decorateCollectionResult(value, "hits");
  else if (norm === "refs") out = decorateRefsResult(value);
  else if (norm === "diff" || norm === "git.diff") out = decorateDiffResult(value);
  else if (norm === "web_search" || norm === "web.search") out = decorateCollectionResult(value, "results");
  else if (norm === "web_fetch" || norm === "web.fetch") out = decorateWebFetchResult(value, opts);
  else if (norm === "git.log") out = decorateCollectionResult(value, "commits");
  else if (norm === "bash" || norm === "sh" || norm === "frames.last") out = decorateRawOutputResult(value, undefined, opts);
  return attachSqlDecorator(out, opts);
}

/** Extract a path string from `string | { path: string }` uniformly. */
export function extractPathInput(val: unknown): string | undefined {
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed || undefined;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const p = (val as Record<string, unknown>).path;
    if (typeof p === "string" && p.trim()) return p.trim();
  }
  return undefined;
}

/** Normalize an array of `string | { path: string }` into `string[]`. */
export function extractPathArrayInput(arr: unknown[]): string[] {
  const out: string[] = [];
  for (const item of arr) {
    const p = extractPathInput(item);
    if (p) out.push(p);
  }
  return out;
}

/**
 * Summarize an object's live runtime shape concisely for a 1-line `TypeError` witness.
 * Example: `{ target, callers(4), imports(2), docs(1), neighborhood } — use res.callers.map(...)`
 */
function summarizeValueShape(val: unknown): { shape: string; suggestion?: string } | null {
  if (val === null || val === undefined || typeof val !== "object") return null;
  if (Array.isArray(val)) {
    const first = val[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const ks = Object.keys(first as Record<string, unknown>).slice(0, 6).join(", ");
      return { shape: `Array(${val.length}) of { ${ks} }` };
    }
    return { shape: `Array(${val.length})` };
  }
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => !k.startsWith("_")).slice(0, 8);
  if (keys.length === 0) return null;
  const parts: string[] = [];
  let bestArrayField: string | undefined;
  for (const k of keys) {
    const v = rec[k];
    if (Array.isArray(v)) {
      parts.push(`${k}(${v.length})`);
      if (!bestArrayField && v.length >= 0) bestArrayField = k;
    } else if (v && typeof v === "object" && !Array.isArray(v) && Array.isArray((v as Record<string, unknown>).items)) {
      const len = ((v as Record<string, unknown>).items as unknown[]).length;
      parts.push(`${k}(${len})`);
      if (!bestArrayField) bestArrayField = k;
    } else {
      parts.push(k);
    }
  }
  return {
    shape: `{ ${parts.join(", ")} }`,
    ...(bestArrayField ? { suggestion: bestArrayField } : {}),
  };
}

/**
 * Build a factual 1-line `[Shape hint: ...]` witness when a `TypeError` accesses an undefined property
 * or invokes a missing method in V8. Inspects only actual live bindings referenced on the failing line.
 */
export function buildTypeErrorShapeWitness(
  errName: string,
  errMsg: string,
  errStack: string | undefined,
  code: string,
  filename: string,
  liveBindings: Map<string, unknown>,
  recentToolResults?: Map<string, unknown>,
): string | undefined {
  if (errName !== "TypeError") return undefined;
  const propMatch =
    /Cannot read properties of (?:undefined|null) \(reading '([^']+)'\)/i.exec(errMsg)
    || /([^\s.()]+)\.([A-Za-z_$][\w$]*) is not a function/i.exec(errMsg)
    || /([A-Za-z_$][\w$]*) is not iterable/i.exec(errMsg);
  if (!propMatch) return undefined;

  const missingProp = propMatch[2] || propMatch[1] || "";

  // Extract 1-based line number from stack trace matching cell filename
  let failLineText = "";
  if (errStack) {
    const escFile = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lineMatch = new RegExp(`${escFile}:(\\d+)(?::(\\d+))?`).exec(errStack)
      || /:(\d+):(\d+)\)?$/m.exec(errStack);
    if (lineMatch) {
      const lineNo = Number(lineMatch[1]);
      const srcLines = code.split(/\r?\n/);
      if (lineNo >= 1 && lineNo <= srcLines.length) {
        failLineText = srcLines[lineNo - 1] ?? "";
      }
    }
  }
  if (!failLineText) {
    // Fall back to last non-empty line for 1-liners
    const nonEmpty = code.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    failLineText = nonEmpty[nonEmpty.length - 1] ?? "";
  }

  // Extract candidate identifiers / `last.<tool>` / `<tool>()` calls on the failing line
  const candidates: Array<{ label: string; value: unknown }> = [];
  const seenLabels = new Set<string>();
  const addCandidate = (label: string, value: unknown) => {
    if (seenLabels.has(label) || !value || typeof value !== "object") return;
    seenLabels.add(label);
    candidates.push({ label, value });
  };

  // Check `ident.prop` chains on the failing line
  for (const m of failLineText.matchAll(/\b([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?/g)) {
    const rootName = m[1]!;
    const subProp = m[2];
    if (rootName === "last" && subProp && recentToolResults?.has(`last.${subProp}`)) {
      addCandidate(`last.${subProp}`, recentToolResults.get(`last.${subProp}`));
    }
    if (liveBindings.has(rootName)) {
      const rootVal = liveBindings.get(rootName);
      if (rootVal && typeof rootVal === "object") {
        addCandidate(rootName, rootVal);
      }
    }
    if (recentToolResults?.has(rootName)) {
      addCandidate(`${rootName}()`, recentToolResults.get(rootName));
    }
  }

  // Trace same-cell lexical declarations (`const myRefs = last.refs` or `const r = await refs(...)`)
  if (candidates.length === 0 && recentToolResults && recentToolResults.size > 0) {
    const lineIdents = new Set<string>();
    for (const m of failLineText.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      lineIdents.add(m[1]!);
    }
    for (const ident of lineIdents) {
      const esc = ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const assignRe = new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*=\\s*([^;\\n]+)`, "g");
      for (const am of code.matchAll(assignRe)) {
        const rhs = am[1] ?? "";
        const lastM = /\blast\.([A-Za-z_$][\w$]*)/.exec(rhs);
        if (lastM && recentToolResults.has(`last.${lastM[1]}`)) {
          addCandidate(ident, recentToolResults.get(`last.${lastM[1]}`));
        }
        const callM = /\b(refs|read|grep|find|ls|diff|docs_search|bash|web_search|web_fetch)\s*\(/.exec(rhs);
        if (callM && recentToolResults.has(callM[1]!)) {
          addCandidate(ident, recentToolResults.get(callM[1]!));
        }
      }
    }
  }

  // Fallback to most recent tool call result if the failing line used inline `(await refs(...)).foo.bar`
  if (candidates.length === 0 && recentToolResults && recentToolResults.size > 0) {
    for (const toolName of ["refs", "read", "grep", "find", "ls", "diff", "docs_search", "bash"]) {
      if (failLineText.includes(`${toolName}(`) && recentToolResults.has(toolName)) {
        addCandidate(`${toolName}()`, recentToolResults.get(toolName));
      }
    }
    if (candidates.length === 0) {
      const entries = [...recentToolResults.entries()];
      const [lastKey, lastVal] = entries[entries.length - 1]!;
      addCandidate(lastKey.startsWith("last.") ? lastKey : `${lastKey}()`, lastVal);
    }
  }

  for (const cand of candidates) {
    const info = summarizeValueShape(cand.value);
    if (!info) continue;
    const isMethodHint = ["map", "filter", "forEach", "slice", "find", "flatMap", "reduce"].includes(missingProp);
    const useHint = info.suggestion
      ? (isMethodHint
          ? ` — use ${cand.label}.${info.suggestion}.${missingProp}(...)`
          : ` — try ${cand.label}.${info.suggestion}`)
      : "";
    return `[Shape hint: ${cand.label} has ${info.shape}${useHint}]`;
  }
  return undefined;
}
