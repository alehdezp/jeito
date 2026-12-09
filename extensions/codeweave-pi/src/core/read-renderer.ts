import { createHash } from "node:crypto";
import { createReadStream, realpathSync, type Stats } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { referenceTokenCount } from "./harness-result.ts";
import { validateFrontmatterRelationships } from "./frontmatter-relationships.ts";
import { canonicalExistingPath, displayPath, resolvePath } from "./path-resolve.ts";
import { callPiNav } from "./pi-nav-native.ts";
import { canonicalProjectPath, detectProjectRoot } from "./project-root.ts";
import { computeTag, snapshots, type SnapshotBlock } from "./snapshot-store.ts";
import { DEFAULT_TAGGED_READ_BYTES, IMAGE_EXTENSIONS, formatBytes, readTextFileSafely, readTextSampleSafely } from "./scan-policy.ts";
import { renderCodeSkeleton, renderSmartSummaryWithMetadata } from "./summary-renderer.ts";
import { isSectionSelectorChunk } from "./docs-section-ref.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";
import { extractBlockSymbolInfo, resolveStructuralBlocks } from "./structural-block-resolver.ts";
import { cloneMarkdownFrontmatterExposureState, commitMarkdownFrontmatterExposure, createMarkdownFrontmatterExposureState, selectMarkdownFrontmatter, type MarkdownFrontmatterExposureState, type MarkdownFrontmatterSelection } from "./markdown-frontmatter.ts";
import { EXPLICIT_SELECTOR_OUTPUT_BUDGET, mergeSourceIntervals, parseLineRanges, PastEofLineSelectorError, resolveDoubleColonRawCandidate, resolveSourceSelector, selectSourceReference, splitSourceReference } from "./source-selector.ts";
import { isSecretWorkspacePath, redactText } from "./redaction.ts";

const DEFAULT_EXACT_LINES = 1_000;
const DEFAULT_EXACT_BUDGET = 45_000;
const SAFE_READ_PREFIX_BYTES = 44_000;
const MAX_AVG_CHARS_PER_LINE_FOR_BARE = 250;
const GENERATED_AUTO_OUTLINE_MIN_LINES = 250;
const GENERATED_FILE_HEADER_RE = /(?:Code generated\b[^\n]*DO NOT EDIT|@generated\b)/i;
const LOCKFILE_BASENAME_RE = /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|composer\.lock|bun\.lock|bun\.lockb|uv\.lock|Pipfile\.lock|flake\.lock)$/i;

function isGeneratedCodeFile(lines: readonly string[]): boolean {
  return GENERATED_FILE_HEADER_RE.test(lines.slice(0, 10).join("\n"));
}

function isLockfilePath(filePath: string): boolean {
  return LOCKFILE_BASENAME_RE.test(basename(filePath));
}

function isWebCacheFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return /(?:^|\/)\.cache\/web(?:\/|$)/i.test(normalized)
    || /(?:^|\/)\.pi\/navigation\/frames(?:\/|$)/i.test(normalized);
}
const DEFAULT_EXPLICIT_SELECTOR_BUDGET = Math.max(EXPLICIT_SELECTOR_OUTPUT_BUDGET, 65_536);
export const READ_TEXT_TOKENS = 16_000;
export const READ_EXPLICIT_FULL_TOKENS = 24_000;
export const CODEMODE_READ_MAX_BYTES = 4 * 1024 * 1024;

export interface Interval {
  start: number;
  end: number;
}


export interface ReadExactResult {
  text: string;
  rawText?: string;
  image?: { data: string; mimeType: string };
  tag?: string;
  canonicalPath?: string;
  displayPath?: string;
  intervals?: Interval[];
  /** Full digest of the content `tag` names and the certified blocks among
   * `intervals`; set only when the read granted edit authority. */
  digest?: string;
  blocks?: SnapshotBlock[];
  raw?: boolean;
  full?: boolean;
  summarized?: boolean;
  complete?: boolean;
  lineCount?: number;
  eofLines?: number;
  conditionalUnchanged?: boolean;
  isDirectory?: boolean;
  refused?: boolean;
  error?: string;
  resolvedSelector?: string;
}

export interface ParsedReadPath {
  filePath: string;
  selector?: string;
  raw: boolean;
  explicitSelector: boolean;
  charRange?: { start: number; end: number };
  full?: boolean;
  skeleton?: boolean;
  fuzzyMarkdown?: boolean;
}

export interface PreparedReadResult extends ReadExactResult {
  authority?: { text: string; seenLines: number[]; blocks: SnapshotBlock[] };
  frontmatter?: { canonicalPath: string; status: MarkdownFrontmatterSelection["status"]; inspected: boolean; digest?: string };
  requestedIntervals?: Interval[];
  requestedBlocks?: SnapshotBlock[];
}

export interface ReadPreflight {
  requestedPath: string;
  target: ParsedReadPath;
  absolutePath: string;
  canonicalPath: string;
  displayPath: string;
  info: Stats;
  extension: string;
  isDirectory?: boolean;
  expectedHash?: string;
}

export type BatchReadStatus = "shown" | "shown_no_authority" | "error" | "omitted";

export interface ReadTextSpan {
  start: number;
  end: number;
  digest: string;
}

export interface BatchReadFileDetail {
  requestIndexes: number[];
  selectors: string[];
  retrySelector: string;
  status: BatchReadStatus;
  mergedRequestCount: number;
  canonicalPath?: string;
  path?: string;
  tag?: string;
  intervals?: Interval[];
  digest?: string;
  lineCount?: number;
  summarized?: boolean;
  complete?: boolean;
  blocks?: SnapshotBlock[];
  reason?: string;
  error?: string;
  raw?: boolean;
  full?: boolean;
  text?: string;
  rawText?: string;
  textSpan?: ReadTextSpan;
}

export interface BatchReadResult {
  text: string;
  files: BatchReadFileDetail[];
  counts: { requested: number; groups: number; shown: number; errors: number; omitted: number };
  complete: boolean;
  reason?: string;
}

const FENCE_OPEN_RE = /^(`{3,}(?!.*`)|~{3,}).*$/;
const ATX_HEADING_RE = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;
const SETEXT_H1_RE = /^=+\s*$/;
const SETEXT_H2_RE = /^-+\s*$/;
const RANGE_CHUNK_RE = /^L?(\d+)(?:(\.\.|[-+])L?(\d+)?)?$/i;
const TAIL_SELECTOR_ONLY_RE = /^-(\d+)$/;
const JSON_DATA_EXT_RE = /\.(?:json|jsonl|ndjson)$/i;
const JSON_OPAQUE_BLOB_MIN_LEN = 240;
const JSON_OPAQUE_FIELD_RE = /^(?:thought_?signature|encrypted_?content|signature|encryptedData|ciphertext)$/i;
const CONTIGUOUS_BASE64_LIKE_RE = /^(?:data:[^;,\s]+;base64,)?[A-Za-z0-9+/_=-]{241,}$/;
const LOOKS_LIKE_FILE_PATH_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|md|mdx|json|jsonl|txt|html|css|yml|yaml|toml|sh)$/i;

function isOpaqueJsonStringBlob(key: string | undefined, value: string): boolean {
  if (value.length <= JSON_OPAQUE_BLOB_MIN_LEN) return false;
  if (key && JSON_OPAQUE_FIELD_RE.test(key)) return true;
  if (!CONTIGUOUS_BASE64_LIKE_RE.test(value)) return false;
  if (value.startsWith("data:") && value.includes(";base64,")) return true;
  if (LOOKS_LIKE_FILE_PATH_RE.test(value)) return false;
  // Avoid collapsing long slash-separated URLs/paths with many segments
  if (value.includes("/") && value.split("/").length >= 12) {
    // Real base64 can contain '/', but paths tend to be lowercase-only segments.
    const hasUpper = /[A-Z]/.test(value);
    const hasDigitOrPlus = /[0-9+=]/.test(value);
    if (!hasUpper || !hasDigitOrPlus) return false;
  }
  return true;
}

function formatOmittedBlobPlaceholder(field: string | undefined, len: number): string {
  return `[${field || "base64"} ${len}ch omitted — pass :raw for verbatim]`;
}

function collapseOpaqueBlobsInJsonValue(value: unknown, fieldKey?: string): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    if (isOpaqueJsonStringBlob(fieldKey, value)) {
      return { value: formatOmittedBlobPlaceholder(fieldKey, value.length), changed: true };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const res = collapseOpaqueBlobsInJsonValue(item, undefined);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const res = collapseOpaqueBlobsInJsonValue(v, k);
      if (res.changed) changed = true;
      out[k] = res.value;
    }
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  return { value, changed: false };
}

/**
 * Collapse giant `thoughtSignature` / `encrypted_content` / contiguous base64-like string values (>240 chars)
 * on non-:raw `.json`/`.jsonl`/`.ndjson` lines while strictly preserving 1:1 line count.
 */
export function collapseJsonOpaqueBlobsInLine(line: string): { line: string; collapsed: boolean } {
  if (line.length <= JSON_OPAQUE_BLOB_MIN_LEN + 2) return { line, collapsed: false };
  const trimmed = line.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(line);
      const res = collapseOpaqueBlobsInJsonValue(parsed);
      if (!res.changed) return { line, collapsed: false };
      const leadingWs = line.slice(0, line.length - trimmed.length);
      return { line: leadingWs + JSON.stringify(res.value), collapsed: true };
    } catch {
      // Multi-line pretty-printed JSON line — fall through to single-line property/string pass
    }
  }
  let collapsed = false;
  // 1. Key-value string pairs on pretty-printed JSON lines: `"thoughtSignature": "..."`
  const replacedPairs = line.replace(
    /"((?:[^"\\]|\\.)+)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g,
    (full, rawKey: string, sep: string, rawVal: string) => {
      if (rawVal.length <= JSON_OPAQUE_BLOB_MIN_LEN) return full;
      let key = rawKey;
      let val = rawVal;
      try { key = JSON.parse(`"${rawKey}"`); } catch {}
      try { val = JSON.parse(`"${rawVal}"`); } catch {}
      if (!isOpaqueJsonStringBlob(key, val)) return full;
      collapsed = true;
      return `"${rawKey}"${sep}${JSON.stringify(formatOmittedBlobPlaceholder(key, val.length))}`;
    },
  );
  // 2. Standalone long base64 string elements on a line (e.g. inside multi-line arrays)
  const finalLine = replacedPairs.replace(
    /(^|[\s,\[])"((?:[^"\\]|\\.)*)"(?=\s*[,\]}\r\n]|$)/g,
    (full, prefix: string, rawVal: string) => {
      if (rawVal.length <= JSON_OPAQUE_BLOB_MIN_LEN) return full;
      let val = rawVal;
      try { val = JSON.parse(`"${rawVal}"`); } catch {}
      if (!isOpaqueJsonStringBlob(undefined, val)) return full;
      collapsed = true;
      return `${prefix}${JSON.stringify(formatOmittedBlobPlaceholder(undefined, val.length))}`;
    },
  );
  return { line: finalLine, collapsed };
}

function collapseJsonDisplayLines(
  lines: string[],
  intervals: Interval[],
  filePath: string,
  raw: boolean,
): { displayLines: string[]; collapsedCount: number } {
  if (raw || !JSON_DATA_EXT_RE.test(filePath) || intervals.length === 0) {
    return { displayLines: lines, collapsedCount: 0 };
  }
  let collapsedCount = 0;
  let copy: string[] | undefined;
  for (const iv of intervals) {
    const from = Math.max(0, iv.start - 1);
    const to = Math.min(lines.length, iv.end);
    for (let i = from; i < to; i++) {
      const orig = lines[i]!;
      if (orig.length <= JSON_OPAQUE_BLOB_MIN_LEN + 2) continue;
      const res = collapseJsonOpaqueBlobsInLine(orig);
      if (res.collapsed) {
        if (!copy) copy = lines.slice();
        copy[i] = res.line;
        collapsedCount++;
      }
    }
  }
  return { displayLines: copy ?? lines, collapsedCount };
}
const LIST_ITEM_RE = /^\s*([-*+]|\d{1,9}[.)])\s+/;
const BLOCKQUOTE_RE = /^\s*>/;
const THEMATIC_BREAK_RE = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;

export function formatHeader(path: string, tag: string): string {
  return `[${path}#${tag}]`;
}

export function formatNumberedLines(lines: string[], startLine: number): string {
  return lines.map((line, index) => `${startLine + index}:${line}`).join("\n");
}

function rawTextFromIntervals(lines: string[], intervals: Interval[]): string {
  if (!intervals.length) return "";
  return intervals
    .map(interval => lines.slice(Math.max(0, interval.start - 1), interval.end).join("\n"))
    .join("\n");
}

function lineNumbersFromIntervals(intervals: Interval[]): number[] {
  const lines: number[] = [];
  for (const interval of intervals) for (let line = interval.start; line <= interval.end; line++) lines.push(line);
  return lines;
}

function seenLinesFromNumberedBody(body: string): number[] {
  const seen = new Set<number>();
  for (const row of body.split("\n")) {
    const match = /^(\d+):/.exec(row);
    if (match) seen.add(Number(match[1]));
  }
  return [...seen].sort((a, b) => a - b);
}

export function intervalsFromLineNumbers(lineNumbers: number[]): Interval[] {
  if (lineNumbers.length === 0) return [];
  const intervals: Interval[] = [];
  let start = lineNumbers[0]!;
  let end = start;
  for (const line of lineNumbers.slice(1)) {
    if (line === end + 1) end = line;
    else {
      intervals.push({ start, end });
      start = end = line;
    }
  }
  intervals.push({ start, end });
  return intervals;
}
export function splitPathSelector(rawPath: string): ParsedReadPath {
  return splitSourceReference(rawPath);
}


// splitPathSelector consumes valid selectors/raw from the end. If we reach a
// missing-path error with no explicit selector but a colon still present, the
// suffix was unrecognized: when the prefix is an existing file, report an
// invalid selector instead of "file not found".
async function invalidSelectorSuffixHint(cwd: string, target: ParsedReadPath): Promise<string | undefined> {
  if (target.explicitSelector || !target.filePath.includes(":")) return undefined;
  const doubleColon = target.filePath.lastIndexOf("::");
  const separator = doubleColon > 0 ? doubleColon : target.filePath.lastIndexOf(":");
  const width = doubleColon > 0 ? 2 : 1;
  const filePart = target.filePath.slice(0, separator);
  const suffixPart = target.filePath.slice(separator + width);
  const partInfo = await stat(resolvePath(cwd, filePart)).catch(() => undefined);
  if (partInfo?.isFile()) {
    return `Read refused: ${filePart} exists but ${JSON.stringify(target.filePath.slice(separator, separator + width) + suffixPart)} is not a valid selector. Use :START, :START-END, :START+COUNT, :symbol, :section/path#LEVEL, :raw, or comma-separated selectors.`;
  }
  return undefined;
}

const CONDITIONAL_HASH_RE = /^(.+?)#([0-9a-f]{4,16})$/i;

function extractConditionalHash(rawPath: string): { cleanPath: string; expectedHash: string } | undefined {
  const match = CONDITIONAL_HASH_RE.exec(rawPath.trim());
  if (!match) return undefined;
  const cleanPath = match[1]!;
  const expectedHash = match[2]!.toUpperCase();
  // Never intercept Markdown section selectors (`doc.md::heading#2`) or explicit :selectors (ranges, :full, :raw, :Symbol).
  if (!cleanPath || cleanPath.includes("::") || /:(?:\d|full$|raw$|[A-Za-z_$][A-Za-z0-9_$.]*$)/i.test(cleanPath) || cleanPath.endsWith(":")) {
    return undefined;
  }
  return { cleanPath, expectedHash };
}

export async function preflightRead(params: { cwd: string; path: string; signal?: AbortSignal }): Promise<ReadPreflight> {
  if (params.signal?.aborted) throw new Error("Read aborted before completion.");
  const probe = async (filePath: string) => {
    if (params.signal?.aborted) throw new Error("Read aborted before completion.");
    return lstat(resolvePath(params.cwd, filePath)).catch((error: any) => {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    });
  };
  let expectedHash: string | undefined;
  let selected = await selectSourceReference(params.path, probe);
  if (!selected) {
    const conditional = extractConditionalHash(params.path);
    if (conditional) {
      selected = await selectSourceReference(conditional.cleanPath, probe);
      if (selected && !selected.reference.explicitSelector && !selected.reference.raw) {
        expectedHash = conditional.expectedHash;
      }
    }
  }
  if (!selected) {
    const target = splitPathSelector(params.path);
    throw new Error(await invalidSelectorSuffixHint(params.cwd, target) ?? `Read refused: file not found: ${target.filePath}`);
  }
  const { reference: target, evidence } = selected;
  const absolutePath = resolvePath(params.cwd, target.filePath);
  // An existing symlink fixes the boundary even when its destination is absent.
  const info = evidence.isSymbolicLink() ? await stat(absolutePath) : evidence;
  if (info.isDirectory()) {
    if (target.explicitSelector) {
      throw new Error(`Read refused: ${target.filePath} is a directory. Use ls for directory listing.`);
    }
    return {
      requestedPath: params.path,
      target,
      absolutePath,
      canonicalPath: canonicalExistingPath(absolutePath),
      displayPath: displayPath(params.cwd, absolutePath, target.filePath),
      info,
      extension: "",
      isDirectory: true,
    };
  }
  if (!info.isFile()) throw new Error(`Read refused: ${target.filePath} is not a regular file.`);
  return {
    requestedPath: params.path,
    target,
    absolutePath,
    canonicalPath: canonicalExistingPath(absolutePath),
    displayPath: displayPath(params.cwd, absolutePath, target.filePath),
    info,
    extension: extname(absolutePath).toLowerCase(),
    ...(expectedHash ? { expectedHash } : {}),
  };
}

const DIR_MAP_SKIP = new Set([".git", "node_modules", "target", "dist", "build", ".next", ".nuxt", ".venv", "venv", ".pi", ".cache"]);
const DIR_MAP_ENTRYPOINT_RE = /^(?:README\.md|AGENTS\.md|CLAUDE\.md|package\.json|Cargo\.toml|pyproject\.toml|go\.mod|Makefile|index\.[^.]+|main\.[^.]+|mod\.[^.]+|lib\.[^.]+)$/i;

async function countFileLinesQuick(filePath: string, sizeBytes: number): Promise<number | undefined> {
  if (sizeBytes > 256 * 1024) return undefined;
  try {
    const buf = await readFile(filePath);
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i++) if (buf[i] === 0) return undefined;
    if (buf.length === 0) return 0;
    let lines = 1;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) lines++;
    if (buf[buf.length - 1] === 10) lines--;
    return lines;
  } catch {
    return undefined;
  }
}

async function renderDirectoryOrientationMap(
  absolutePath: string,
  display: string,
  canonicalPath: string,
  signal?: AbortSignal,
): Promise<PreparedReadResult> {
  signal?.throwIfAborted();
  const root = detectProjectRoot(canonicalPath).root;
  const output = await callPiNav({
    root,
    operation: "pi_nav_ls",
    args: {
      path: canonicalProjectPath(canonicalPath),
      view: "list",
      visibility: "project",
      sort: "path",
    },
    timeoutMs: 20_000,
    signal,
  });
  const rawEntries = Array.isArray((output.structured.data as { entries?: unknown[] } | undefined)?.entries)
    ? (output.structured.data as { entries: Array<{ kind?: string; path?: string }> }).entries
    : [];
  const dirs: string[] = [];
  const files: Array<{ name: string; entry: boolean }> = [];
  for (const item of rawEntries) {
    if (!item || typeof item.path !== "string") continue;
    const name = basename(item.path);
    if (!name || DIR_MAP_SKIP.has(name)) continue;
    if (item.kind === "directory" || item.kind === "dir") dirs.push(name);
    else files.push({ name, entry: DIR_MAP_ENTRYPOINT_RE.test(name) });
  }
  dirs.sort((a, b) => a.localeCompare(b));
  files.sort((a, b) => Number(b.entry) - Number(a.entry) || a.name.localeCompare(b.name));
  const entrypoints = files.filter(f => f.entry).map(f => f.name);
  const maxItems = 32;
  const lines: string[] = [
    `[${display}] · ${files.length} file(s), ${dirs.length} dir(s)${entrypoints.length ? ` · entrypoints: ${entrypoints.slice(0, 6).join(", ")}` : ""}`,
  ];
  let shown = 0;
  for (const file of files) {
    if (shown >= maxItems) break;
    signal?.throwIfAborted();
    const full = join(absolutePath, file.name);
    const info = await stat(full).catch(() => undefined);
    if (!info) continue;
    const lc = info.isFile() ? await countFileLinesQuick(full, info.size) : undefined;
    const meta = lc !== undefined ? `${lc}L · ${formatBytes(info.size)}` : formatBytes(info.size);
    lines.push(`- ${file.name} (${meta})`);
    shown++;
  }
  for (const dir of dirs) {
    if (shown >= maxItems) break;
    lines.push(`- ${dir}/`);
    shown++;
  }
  const remaining = (files.length + dirs.length) - shown;
  if (remaining > 0) lines.push(`… ${remaining} more entries (use ls or find to inspect further)`);
  return {
    text: lines.join("\n"),
    displayPath: display,
    canonicalPath,
    complete: remaining === 0,
    isDirectory: true,
  };
}

export async function prepareRead(params: { cwd: string; path: string; signal?: AbortSignal; preflight?: ReadPreflight; frontmatterExposureState?: MarkdownFrontmatterExposureState; frontmatterMaxBytes?: number; inCodemode?: boolean; redactSecrets?: boolean; allowFullPrefixStream?: boolean }): Promise<PreparedReadResult> {
  const preflight = params.preflight ?? await preflightRead(params);
  const { target, absolutePath, canonicalPath, displayPath: display, info, extension: ext } = preflight;
  if (preflight.isDirectory) {
    return renderDirectoryOrientationMap(absolutePath, display, canonicalPath, params.signal);
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    if (target.raw || target.full) throw new Error("Read refused: full and raw extraction require a text file. Read the image without a selector.");
    const mimeType = ext === ".jpg" ? "image/jpeg" : `image/${ext.slice(1)}`;
    const raw = await readFile(absolutePath);
    return { text: `[${display}]`, image: { data: raw.toString("base64"), mimeType }, displayPath: display, complete: true };
  }
  const safe = await readTextFileSafely(absolutePath, { maxBytes: Math.max(DEFAULT_TAGGED_READ_BYTES, params.inCodemode ? CODEMODE_READ_MAX_BYTES : 0), signal: params.signal });
  if (!safe.ok) {
    const result = await renderUnsafeOrLargeRead({ absolutePath, display, target, sizeBytes: info.size, reason: safe.reason, signal: params.signal, inCodemode: params.inCodemode });
    if (target.full && !target.raw) return { ...result, full: false, complete: false, text: `The whole file was not delivered.\n${result.text}` };
    return result;
  }
  const { text } = stripBom(safe.text);
  const normalized = normalizeToLF(text);
  const { lines } = splitLogicalLines(normalized);
  const rawHashTag = isWebCacheFile(canonicalPath) ? undefined : computeTag(normalized);
  let effectiveTarget = target;
  let resolvedSelector: Awaited<ReturnType<typeof resolveSourceSelector>> | undefined;
  if (effectiveTarget.raw && !effectiveTarget.selector && /::raw$/i.test(preflight.requestedPath.trim())) {
    const rawName = preflight.requestedPath.trim().slice(-3);
    const rawCandidate = await resolveDoubleColonRawCandidate({
      rawName,
      lines,
      display,
      cwd: params.cwd,
      absolutePath,
      sourceText: safe.text,
      signal: params.signal,
    });
    if (rawCandidate) {
      effectiveTarget = { ...effectiveTarget, raw: false, selector: rawCandidate.selector, explicitSelector: true };
      resolvedSelector = { intervals: rawCandidate.intervals, context: rawCandidate.context };
    }
  }
  if (effectiveTarget.raw && !effectiveTarget.selector) {
    const body = params.redactSecrets ? redactText(safe.text) : safe.text;
    return {
      text: body,
      rawText: body,
      ...(rawHashTag ? { tag: rawHashTag } : {}),
      displayPath: display,
      canonicalPath,
      raw: true,
      complete: true,
      lineCount: lines.length,
    };
  }
  if (preflight.expectedHash && !effectiveTarget.selector && !effectiveTarget.raw && !isWebCacheFile(canonicalPath)) {
    const currentTag = computeTag(normalized);
    if (currentTag.toUpperCase() === preflight.expectedHash.toUpperCase()) {
      const seenLines = lines.map((_, index) => index + 1);
      const intervals = lines.length ? [{ start: 1, end: lines.length }] : [];
      const prior = snapshots.head(canonicalPath);
      const blocks = prior && prior.tag === currentTag && prior.blocks ? prior.blocks : [];
      return {
        text: `${formatHeader(display, currentTag)} unchanged (${lines.length} lines) — matches current disk bytes.`,
        tag: currentTag,
        canonicalPath,
        displayPath: display,
        intervals,
        complete: true,
        lineCount: lines.length,
        conditionalUnchanged: true,
        authority: { text: normalized, seenLines, blocks },
      };
    }
  }
  if (effectiveTarget.skeleton) {
    const skel = await renderCodeSkeleton({
      displayPath: display,
      absolutePath,
      normalized,
      lines,
      signal: params.signal,
    });
    if (effectiveTarget.raw) {
      const body = params.redactSecrets ? redactText(skel.text) : skel.text;
      return {
        text: body,
        rawText: body,
        ...(rawHashTag ? { tag: rawHashTag } : {}),
        displayPath: display,
        canonicalPath,
        raw: true,
        summarized: true,
        complete: false,
        lineCount: lines.length,
      };
    }
    const seenLines = skel.seenLines.length > 0 ? skel.seenLines : (lines.length ? [1] : []);
    const seenIntervals = intervalsFromLineNumbers(seenLines);
    const res = preparedAuthority(
      display,
      canonicalPath,
      normalized,
      skel.text,
      seenLines,
      skel.blocks,
      seenIntervals,
      undefined,
      rawTextFromIntervals(lines, seenIntervals),
    );
    res.summarized = true;
    res.complete = false;
    res.lineCount = lines.length;
    if (params.redactSecrets) {
      res.text = redactText(res.text);
      if (typeof res.rawText === "string") res.rawText = redactText(res.rawText);
    }
    return res;
  }
  if (effectiveTarget.selector && !resolvedSelector) {
    try {
      resolvedSelector = await resolveSourceSelector({ selector: effectiveTarget.selector, lines, display, cwd: params.cwd, absolutePath, sourceText: safe.text, signal: params.signal, allowFuzzyMarkdown: effectiveTarget.fuzzyMarkdown, allowFuzzySymbol: true });
    } catch (error) {
      if (params.inCodemode && error instanceof PastEofLineSelectorError) {
        return {
          text: error.message,
          displayPath: display,
          canonicalPath,
          complete: false,
          lineCount: lines.length,
          eofLines: error.eofLines,
          error: error.message,
        };
      }
      throw error;
    }
  }
  const normalizedBytes = Buffer.byteLength(normalized, "utf8");
  if (params.inCodemode && !effectiveTarget.selector && normalizedBytes > CODEMODE_READ_MAX_BYTES) {
    const err = `Read refused: ${boundedSelector(display)} (${formatBytes(normalizedBytes)}) exceeds the ${formatBytes(CODEMODE_READ_MAX_BYTES)} codemode read ceiling. Request a bounded line range.`;
    return {
      text: err,
      displayPath: display,
      canonicalPath,
      ...(effectiveTarget.raw ? { raw: true } : {}),
      ...(effectiveTarget.full ? { full: false } : {}),
      complete: false,
      refused: true,
      error: err,
      lineCount: lines.length,
    };
  }
  const explicitCodemodeRead = Boolean(params.inCodemode && (effectiveTarget.raw || effectiveTarget.full || effectiveTarget.explicitSelector || Boolean(effectiveTarget.selector)));
  const codemodeFitsWhole = Boolean(params.inCodemode && effectiveTarget.full && normalizedBytes <= CODEMODE_READ_MAX_BYTES);
  let intervals = resolvedSelector?.intervals ?? (effectiveTarget.full ? (lines.length ? [{ start: 1, end: lines.length }] : []) : defaultExactIntervals(lines, normalized, display));
  // Extraction neither injects metadata nor creates a snapshot or row authority.
  if (effectiveTarget.raw) {
    const rawBody = renderRaw(safe.text, intervals ?? [], true);
    const body = params.redactSecrets ? redactText(rawBody) : rawBody;
    return {
      text: body,
      rawText: body,
      ...(rawHashTag ? { tag: rawHashTag } : {}),
      displayPath: display,
      canonicalPath,
      raw: true,
      complete: true,
      lineCount: lines.length,
    };
  }
  let selectedHeading: string | undefined;
  if (intervals?.length) {
    for (const iv of intervals) {
      const firstLine = lines[iv.start - 1]?.trim();
      if (firstLine && /^#{1,6}\s+/.test(firstLine)) {
        selectedHeading = firstLine.replace(/^#{1,6}\s+/, "").trim();
        break;
      }
    }
  }
  if (!selectedHeading && resolvedSelector?.context?.length) {
    selectedHeading = resolvedSelector.context[resolvedSelector.context.length - 1];
  }
  const frontmatter = params.frontmatterExposureState && params.frontmatterMaxBytes
    ? selectMarkdownFrontmatter({ path: display, lines, canonicalPath, exposureState: params.frontmatterExposureState, maxBytes: params.frontmatterMaxBytes, visibleIntervals: intervals ?? [], selectedHeading, raw: false })
    : undefined;
  if (frontmatter?.relationships.length) {
    const validation = await validateFrontmatterRelationships({ projectRoot: detectProjectRoot(canonicalPath).root, ownerPath: canonicalPath, relationships: frontmatter.relationships, signal: params.signal });
    frontmatter.relationshipEvidence = validation?.text;
  }
  const summarize = async (): Promise<PreparedReadResult> => {
    const summary = await renderSmartSummaryWithMetadata({ cwd: params.cwd, displayPath: display, absolutePath, normalized, lines, kind: "file", sizeBytes: info.size }, { signal: params.signal });
    let result: PreparedReadResult;
    if (!summary) result = withFrontmatter({ text: fallbackSummary(display, lines), displayPath: display, summarized: true, complete: false, lineCount: lines.length }, canonicalPath, frontmatter);
    else {
      const body = [frontmatter?.text, frontmatter?.governanceNote, summary.text].filter(Boolean).join("\n");
      const seenLines = [...new Set([...lineNumbersFromIntervals(frontmatter?.intervals ?? []), ...seenLinesFromNumberedBody(summary.text)])].sort((a, b) => a - b);
      const seenIntervals = intervalsFromLineNumbers(seenLines);
      result = seenLines.length
        ? { ...preparedAuthority(display, canonicalPath, normalized, body, seenLines, summary.blocks, seenIntervals, frontmatter, rawTextFromIntervals(lines, seenIntervals)), summarized: true, complete: false, lineCount: lines.length }
        : withFrontmatter({ text: summary.text, displayPath: display, summarized: true, complete: false, lineCount: lines.length }, canonicalPath, frontmatter);
    }
    if (effectiveTarget.full) return { ...result, full: false, summarized: true, complete: false, lineCount: lines.length, text: `The whole file is too large to show. It was not delivered.\n${summary ? "Read a symbol, section, or line range from the outline below." : "Read a known symbol, section, or line range instead."}\n\n${result.text}` };
    return result;
  };
  if (!effectiveTarget.selector && !effectiveTarget.full && !effectiveTarget.raw && lines.length > GENERATED_AUTO_OUTLINE_MIN_LINES && isGeneratedCodeFile(lines)) {
    const outlined = await summarize();
    return {
      ...outlined,
      text: `[generated file — structural outline shown; pass full:true if needed]\n${outlined.text}`,
    };
  }
  if (!effectiveTarget.selector && !effectiveTarget.full && intervals === undefined) return summarize();
  const requestedStartLine = resolvedSelector?.intervals?.[0]?.start;
  if (frontmatter?.intervals.length) intervals = mergeSourceIntervals([...(intervals ?? []), ...frontmatter.intervals]);
  const exactIntervals = intervals ?? [];
  // Explicit single-line `@chars=START..END` windowing (or automatic bounded windowing when
  // a single mega-line exceeds the reply ceiling) avoids dead-end refusals on huge JSONL rows.
  if (
    effectiveTarget.charRange
    && !effectiveTarget.raw
    && exactIntervals.length === 1
    && exactIntervals[0]!.start === exactIntervals[0]!.end
  ) {
    const lineNo = exactIntervals[0]!.start;
    const fullLine = lines[lineNo - 1] ?? "";
    const windowed = renderSingleOversizedLineWindow({
      display,
      lineNo,
      fullLine,
      requestedRange: effectiveTarget.charRange,
      tokenCeiling: params.inCodemode ? Number.MAX_SAFE_INTEGER : READ_TEXT_TOKENS,
    });
    return {
      text: params.redactSecrets ? redactText(windowed.text) : windowed.text,
      rawText: params.redactSecrets ? redactText(windowed.slice) : windowed.slice,
      canonicalPath,
      displayPath: display,
      intervals: exactIntervals,
      complete: windowed.complete,
      lineCount: lines.length,
    };
  }
  const { displayLines } = collapseJsonDisplayLines(lines, exactIntervals, canonicalPath || display, false);
  const blocks = exactIntervals.map(interval => formatNumberedLines(displayLines.slice(interval.start - 1, interval.end), interval.start));
  const sourceBody = blocks.join("\n…\n");
  const fmBanner = frontmatter?.intervals.length === 0 && frontmatter.text
    ? frontmatter.text
    : frontmatter?.governanceNote ?? "";
  const markdownScopePin = !effectiveTarget.full && !effectiveTarget.raw && /\.mdx?$/i.test(canonicalPath) && requestedStartLine !== undefined && requestedStartLine > 1
    ? buildMarkdownScopePin(lines, requestedStartLine)
    : undefined;
  const isTailSelector = Boolean(effectiveTarget.selector && TAIL_SELECTOR_ONLY_RE.test(effectiveTarget.selector.trim()));
  const tailNote = isTailSelector && exactIntervals.length === 1
    ? `lines ${exactIntervals[0]!.start}..${exactIntervals[0]!.end} of ${lines.length}`
    : "";
  const context = markdownScopePin ? "" : (resolvedSelector?.context.map(value => `Within: ${value}`).join("\n") ?? "");
  const body = [fmBanner, tailNote, markdownScopePin ?? "", context, sourceBody].filter(Boolean).join("\n");
  const previewOutput = body ? `${formatHeader(display, "0000")}\n${body}` : formatHeader(display, "0000");
  const bareExactBudget = DEFAULT_EXACT_BUDGET + lines.length * 10 + 2_048;
  const exactBudget = explicitCodemodeRead
    ? CODEMODE_READ_MAX_BYTES * 2
    : (effectiveTarget.full || effectiveTarget.explicitSelector)
      ? DEFAULT_TAGGED_READ_BYTES * 2
      : bareExactBudget;
  if (previewOutput.length > exactBudget && !effectiveTarget.explicitSelector && !effectiveTarget.full) return summarize();
  if (previewOutput.length > exactBudget) {
    if (exactIntervals.length === 1 && exactIntervals[0]!.start === exactIntervals[0]!.end) {
      const lineNo = exactIntervals[0]!.start;
      const fullLine = displayLines[lineNo - 1] ?? lines[lineNo - 1] ?? "";
      const windowed = renderSingleOversizedLineWindow({
        display,
        lineNo,
        fullLine,
        tokenCeiling: params.inCodemode ? Number.MAX_SAFE_INTEGER : READ_TEXT_TOKENS,
      });
      return {
        text: params.redactSecrets ? redactText(windowed.text) : windowed.text,
        rawText: params.redactSecrets ? redactText(windowed.slice) : windowed.slice,
        canonicalPath,
        displayPath: display,
        intervals: exactIntervals,
        complete: windowed.complete,
        lineCount: lines.length,
      };
    }
    // Multi-range selectors (e.g. `file.go:1..150,200..400,500..700`) whose combined
    // size exceeds the raw exactBudget should still stream the earlier ranges that fit
    // with valid `[path#HASH]` authority + exact omitted-tail continuation selectors.
    if (!effectiveTarget.raw && exactIntervals.length > 1) {
      const exactSeenLines = lineNumbersFromIntervals(exactIntervals);
      const multiPrep = preparedAuthority(
        display,
        canonicalPath,
        normalized,
        body,
        exactSeenLines,
        [],
        exactIntervals,
        frontmatter,
        rawTextFromIntervals(displayLines, exactIntervals),
      );
      multiPrep.lineCount = lines.length;
      const streamed = streamSafeReadPrefix(
        multiPrep,
        params.inCodemode ? Number.MAX_SAFE_INTEGER : READ_TEXT_TOKENS,
        Math.min(SAFE_READ_PREFIX_BYTES, exactBudget),
      );
      if (streamed) {
        if (streamed.authority) {
          const seenSet = new Set(streamed.authority.seenLines ?? []);
          const structural = await resolveStructuralBlocks({ path: absolutePath, text: normalized, timeoutMs: 2_000, signal: params.signal });
          streamed.authority.blocks = (structural?.blocks ?? []).filter(block => seenSet.has(block.start) && seenSet.has(block.end));
        }
        if (params.redactSecrets) {
          streamed.text = redactText(streamed.text);
          if (typeof streamed.rawText === "string") streamed.rawText = redactText(streamed.rawText);
        }
        return streamed;
      }
    }
    const retry = narrowerReadSelector({ text: "", displayPath: display, intervals: exactIntervals, authority: { text: normalized, seenLines: [], blocks: [] } }, params.path);
    const err = `Read refused: exact selector output for ${boundedSelector(display)} exceeds budget (${formatBytes(Buffer.byteLength(previewOutput, "utf8"))} > ${formatBytes(exactBudget)}). ${retry ? `Narrow the selector, e.g. ${boundedSelector(retry)}.` : "No smaller complete line from this file can be verified; use a different target."}\nNo edit hash was created.`;
    return { text: err, displayPath: display, complete: false, refused: true, error: err };
  }

  const exactSeenLines = lineNumbersFromIntervals(exactIntervals);
  const exactSeen = new Set(exactSeenLines);
  const deliveredRawText = rawTextFromIntervals(displayLines, exactIntervals);
  const result = preparedAuthority(display, canonicalPath, normalized, body, exactSeenLines, [], exactIntervals, frontmatter, deliveredRawText);
  result.complete = true;
  result.lineCount = lines.length;
  if (effectiveTarget !== target && effectiveTarget.selector) {
    result.resolvedSelector = effectiveTarget.selector;
  }
  if (
    !params.allowFullPrefixStream
    && effectiveTarget.full
    && !codemodeFitsWhole
    && (Buffer.byteLength(result.text, "utf8") > DEFAULT_EXACT_BUDGET || referenceTokenCount(result.text) > READ_EXPLICIT_FULL_TOKENS)
  ) {
    return summarize();
  }
  if (result.authority) {
    const structural = await resolveStructuralBlocks({ path: absolutePath, text: normalized, timeoutMs: 2_000, signal: params.signal });
    result.authority.blocks = (structural?.blocks ?? []).filter(block => exactSeen.has(block.start) && exactSeen.has(block.end));
  }
  if (effectiveTarget.full) result.full = true;
  if (params.redactSecrets) {
    result.text = redactText(result.text);
    if (typeof result.rawText === "string") result.rawText = redactText(result.rawText);
  }
  return result;
}

function preparedAuthority(display: string, canonicalPath: string, normalized: string, body: string, seenLines: number[], blocks: SnapshotBlock[], intervals: Interval[], frontmatter?: MarkdownFrontmatterSelection, rawText?: string): PreparedReadResult {
  if (isWebCacheFile(canonicalPath)) {
    const header = `[${display} · web cache · no edit hash]`;
    return withFrontmatter({
      text: body ? `${header}\n${body}` : header,
      ...(rawText !== undefined ? { rawText } : {}),
      canonicalPath,
      displayPath: display,
      intervals,
    }, canonicalPath, frontmatter);
  }
  const tag = computeTag(normalized);
  return withFrontmatter({
    text: body ? `${formatHeader(display, tag)}\n${body}` : formatHeader(display, tag),
    ...(rawText !== undefined ? { rawText } : {}),
    tag,
    canonicalPath,
    displayPath: display,
    intervals,
    authority: { text: normalized, seenLines, blocks },
  }, canonicalPath, frontmatter);
}

function withFrontmatter(prepared: PreparedReadResult, canonicalPath: string, frontmatter?: MarkdownFrontmatterSelection): PreparedReadResult {
  if (frontmatter?.relationshipEvidence) prepared.text = `${prepared.text}\n\n${frontmatter.relationshipEvidence}`;
  if (frontmatter) prepared.frontmatter = { canonicalPath, status: frontmatter.status, inspected: frontmatter.inspected, digest: frontmatter.digest };
  return prepared;
}

export function commitPreparedRead(prepared: PreparedReadResult, frontmatterExposureState?: MarkdownFrontmatterExposureState): ReadExactResult {
  let evidence: Pick<ReadExactResult, "digest" | "blocks"> = {};
  if (prepared.canonicalPath && isWebCacheFile(prepared.canonicalPath)) {
    const { authority: _authority, frontmatter: _frontmatter, tag: _tag, digest: _digest, ...clean } = prepared;
    return clean;
  }
  if (prepared.authority && prepared.canonicalPath) {
    const snapshot = snapshots.record(prepared.canonicalPath, prepared.authority.text, prepared.authority.seenLines, prepared.authority.blocks);
    if (prepared.tag && snapshot.tag !== prepared.tag) throw new Error("Read refused: prepared source identity changed before authority commit.");
    evidence = { digest: snapshot.digest, ...(prepared.authority.blocks.length ? { blocks: prepared.authority.blocks } : {}) };
  }
  if (prepared.frontmatter?.inspected && frontmatterExposureState) commitMarkdownFrontmatterExposure(frontmatterExposureState, prepared.frontmatter.canonicalPath, prepared.frontmatter.digest);
  const { authority: _authority, frontmatter: _frontmatter, ...result } = prepared;
  return { ...result, ...evidence };
}

export async function renderRead(params: { cwd: string; path: string; signal?: AbortSignal; frontmatterExposureState?: MarkdownFrontmatterExposureState; frontmatterMaxBytes?: number; inCodemode?: boolean; redactSecrets?: boolean }): Promise<ReadExactResult> {
  const prepared = await prepareRead({ ...params, allowFullPrefixStream: true });
  if (prepared.image) return commitPreparedRead(prepared, params.frontmatterExposureState);
  const fitted = fitReadText(prepared, params.path, params.inCodemode, true).prepared;
  if (params.redactSecrets && !prepared.raw) {
    fitted.text = redactText(fitted.text);
    if (typeof fitted.rawText === "string") fitted.rawText = redactText(fitted.rawText);
  }
  return commitPreparedRead(fitted, params.frontmatterExposureState);
}

// Public text fitting is deliberately downstream of preparation and upstream of
// snapshot/frontmatter commit. Strict internal source proofs do not use it.
function fitReadText(prepared: PreparedReadResult, requested: string, inCodemode = false, allowPrefixStream = false, prefixByteCeiling = SAFE_READ_PREFIX_BYTES): { prepared: PreparedReadResult; overflowHint?: string } {
  if (prepared.image || prepared.refused) return { prepared };
  if (inCodemode) {
    const rawBytes = Buffer.byteLength(prepared.rawText ?? prepared.text, "utf8");
    if (rawBytes <= CODEMODE_READ_MAX_BYTES) return { prepared };
    const display = boundedSelector(prepared.displayPath ?? splitPathSelector(requested).filePath);
    const err = `Read refused: ${display} (${formatBytes(rawBytes)}) exceeds the ${formatBytes(CODEMODE_READ_MAX_BYTES)} codemode read ceiling. Request a bounded line range.`;
    return {
      prepared: {
        text: err,
        displayPath: prepared.displayPath,
        ...(prepared.raw ? { raw: true } : {}),
        ...(prepared.full !== undefined ? { full: false } : {}),
        complete: false,
        refused: true,
        error: err,
      },
      overflowHint: "request a bounded line range within 4 MiB",
    };
  }
  const parsedReq = splitPathSelector(requested);
  const explicitFull = parsedReq.full === true || prepared.full === true;
  const tokenCeiling = explicitFull ? READ_EXPLICIT_FULL_TOKENS : READ_TEXT_TOKENS;
  const bytes = Buffer.byteLength(prepared.text, "utf8");
  const tokens = referenceTokenCount(prepared.text);
  const withinByteCap = prepared.raw || prepared.summarized || bytes <= DEFAULT_EXACT_BUDGET;
  if (tokens <= tokenCeiling && withinByteCap) return { prepared };
  if (prepared.raw) {
    const singleLine = splitLogicalLines(normalizeToLF(prepared.text)).lines.length === 1;
    throw new Error(`Raw extraction is too large to return. ${singleLine ? "The selected line cannot fit; process the file locally and return only the needed result." : "Request fewer lines."}`);
  }
  // Safe 45 KB prefix streaming for single-file :full or explicit range/multi-range reads:
  // never refuse hand-written source when a complete-line prefix fits safely.
  if (allowPrefixStream && !prepared.summarized && prepared.authority && (prepared.intervals?.length ?? 0) >= 1) {
    const streamed = streamSafeReadPrefix(prepared, tokenCeiling, prefixByteCeiling);
    if (streamed) return { prepared: streamed };
    const onlyIv = prepared.intervals!.length === 1 ? prepared.intervals![0]! : undefined;
    if (onlyIv && onlyIv.start === onlyIv.end) {
      const normLines = splitLogicalLines(prepared.authority.text).lines;
      const fullLine = normLines[onlyIv.start - 1] ?? "";
      const display = prepared.displayPath ?? parsedReq.filePath;
      const windowed = renderSingleOversizedLineWindow({
        display,
        lineNo: onlyIv.start,
        fullLine,
        requestedRange: parsedReq.charRange,
        tokenCeiling,
      });
      return {
        prepared: {
          text: windowed.text,
          rawText: windowed.slice,
          canonicalPath: prepared.canonicalPath,
          displayPath: prepared.displayPath,
          intervals: prepared.intervals,
          complete: windowed.complete,
          lineCount: prepared.lineCount,
        },
      };
    }
  }
  const summary = fitStructuralReadMap(prepared);
  if (summary) {
    if (prepared.full === false) {
      summary.full = false;
      summary.text = `The whole file is too large to show. It was not delivered.\nRead a symbol, section, or line range from the outline below.\n\n${summary.text}`;
    }
    if (referenceTokenCount(summary.text) <= READ_TEXT_TOKENS) return { prepared: summary };
  }
  const display = boundedSelector(prepared.displayPath ?? parsedReq.filePath);
  const retry = narrowerReadSelector(prepared, requested);
  const hint = retry ? `try ${boundedSelector(retry)}` : "no narrower complete line can be verified from this reply; inspect a different file or search for a smaller range";
  const err = `${prepared.full === false ? "The whole file was not delivered.\n" : ""}Read refused: complete text for ${display} exceeds the ${tokenCeiling}-reference-token reply ceiling. No source or edit hash was delivered. Next: ${hint}.`;
  return {
    prepared: { text: err, displayPath: prepared.displayPath, complete: false, refused: true, error: err, ...(prepared.full === false ? { full: false } : {}) },
    overflowHint: hint,
  };
}

function formatIntervalList(intervals: readonly Interval[]): string {
  return intervals.map(iv => (iv.start === iv.end ? `${iv.start}` : `${iv.start}..${iv.end}`)).join(",");
}

function streamSafeReadPrefix(
  prepared: PreparedReadResult,
  tokenCeiling: number,
  byteCeiling: number,
): PreparedReadResult | undefined {
  if (!prepared.authority || !prepared.intervals?.length) return undefined;
  const normalizedLines = splitLogicalLines(prepared.authority.text).lines;
  const totalLines = normalizedLines.length;
  const sourceIntervals = prepared.requestedIntervals ?? prepared.intervals;
  const sourceBlocks = prepared.requestedBlocks ?? prepared.authority.blocks;
  const orderedLines = lineNumbersFromIntervals(sourceIntervals);
  if (orderedLines.length === 0) return undefined;
  const display = prepared.displayPath ?? "";
  const tag = prepared.tag ?? computeTag(prepared.authority.text);
  const header = formatHeader(display, tag);
  const requestedEnd = orderedLines[orderedLines.length - 1]!;
  const canonicalIntervals = intervalsFromLineNumbers(orderedLines);
  const isMultiRange = canonicalIntervals.length > 1;
  const renderPrefix = (count: number): { text: string; deliveredLines: number[]; deliveredIntervals: Interval[] } => {
    const deliveredLines = orderedLines.slice(0, count);
    const deliveredIntervals = intervalsFromLineNumbers(deliveredLines);
    const omittedLines = orderedLines.slice(count);
    const omittedIntervals = intervalsFromLineNumbers(omittedLines);
    const body = deliveredIntervals
      .map(interval => formatNumberedLines(normalizedLines.slice(interval.start - 1, interval.end), interval.start))
      .join("\n…\n");
    if (omittedIntervals.length === 0) {
      return {
        text: `${header}\n${body}`,
        deliveredLines,
        deliveredIntervals,
      };
    }
    const firstLine = deliveredLines[0]!;
    const lastLine = deliveredLines[deliveredLines.length - 1]!;
    const nextStart = Math.min(totalLines, lastLine + 1);
    const isContiguousSingleRange = !isMultiRange
      && deliveredIntervals.length === 1
      && omittedIntervals.length === 1
      && omittedIntervals[0]!.start === lastLine + 1;
    const remainingBlocks = sourceBlocks.filter(b =>
      omittedIntervals.some(iv => b.start <= iv.end && b.end >= iv.start),
    );
    const remInfos = remainingBlocks.length > 0 ? extractBlockSymbolInfo(remainingBlocks, normalizedLines).slice(0, 12) : [];
    const remRangeLabel = isContiguousSingleRange ? `${nextStart}..${requestedEnd}` : formatIntervalList(omittedIntervals);
    const remSymLine = remInfos.length > 0
      ? `\nRemaining symbols (${remRangeLabel}): ${remInfos.map(info => `${info.qualifiedName} ${info.block.start}..${info.block.end}`).join(" · ")}`
      : "";
    const continuation = isContiguousSingleRange
      ? `Delivered lines ${firstLine}..${lastLine} of ${totalLines} ([#${tag}]); continue: read("${display}:${nextStart}..${requestedEnd}")${remSymLine}`
      : `Delivered ranges ${formatIntervalList(deliveredIntervals)} of ${totalLines} ([#${tag}]); omitted tail — continue: read("${display}:${formatIntervalList(omittedIntervals)}")${remSymLine}`;
    return {
      text: `${header}\n${body}\n\n${continuation}`,
      deliveredLines,
      deliveredIntervals,
    };
  };
  // First bound `hi` in O(N) pure UTF-8 bytes (<1 ms even on 50k-line files) before
  // calling tiktoken `referenceTokenCount`, avoiding expensive BPE passes over giant prefixes.
  let byteHi = 0;
  let approxBytes = Buffer.byteLength(header, "utf8") + 160;
  for (let idx = 0; idx < orderedLines.length; idx++) {
    const ln = orderedLines[idx]!;
    const lineBytes = Buffer.byteLength(`${ln}:${normalizedLines[ln - 1] ?? ""}\n`, "utf8");
    if (approxBytes + lineBytes > byteCeiling) break;
    approxBytes += lineBytes;
    byteHi = idx + 1;
  }
  let lo = 1;
  let hi = Math.max(1, byteHi);
  let bestCount = 0;
  // Fast path: check `hi` first; for normal source 44 KB is ~11k tokens <= tokenCeiling (1 BPE call).
  const hiProbe = renderPrefix(hi);
  if (Buffer.byteLength(hiProbe.text, "utf8") <= byteCeiling && referenceTokenCount(hiProbe.text) <= tokenCeiling) {
    bestCount = hi;
  } else {
    hi = Math.max(0, hi - 1);
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const probe = renderPrefix(mid);
      if (Buffer.byteLength(probe.text, "utf8") <= byteCeiling && referenceTokenCount(probe.text) <= tokenCeiling) {
        bestCount = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }
  if (bestCount === 0) return undefined;
  const chosen = renderPrefix(bestCount);
  const deliveredSet = new Set(chosen.deliveredLines);
  const deliveredBlocks = sourceBlocks.filter(b => deliveredSet.has(b.start) && deliveredSet.has(b.end));
  return {
    ...prepared,
    text: chosen.text,
    rawText: rawTextFromIntervals(normalizedLines, chosen.deliveredIntervals),
    intervals: chosen.deliveredIntervals,
    requestedIntervals: sourceIntervals,
    requestedBlocks: sourceBlocks,
    complete: false,
    ...(prepared.full !== undefined ? { full: false } : {}),
    authority: {
      text: prepared.authority.text,
      seenLines: chosen.deliveredLines,
      blocks: deliveredBlocks,
    },
  };
}

function narrowerReadSelector(prepared: PreparedReadResult, requested: string): string | undefined {
  const display = prepared.displayPath ?? splitPathSelector(requested).filePath;
  const source = prepared.authority?.text;
  if (source === undefined) return undefined;
  const lines = splitLogicalLines(source).lines;
  const start = 1;
  const original = splitPathSelector(requested);
  const numericStart = /^L?(\d+)/i.exec(original.selector ?? "");
  const firstLine = numericStart ? Number(numericStart[1]) : original.selector && prepared.intervals?.length ? prepared.intervals.at(-1)!.start : start;
  for (let index = Math.max(0, firstLine - start); index < lines.length; index++) {
    if (!lines[index]?.trim()) continue;
    const line = start + index;
    const interval = prepared.intervals?.find(item => line >= item.start && line <= item.end);
    if (prepared.intervals?.length && !interval) continue;
    // Return a useful bounded chunk where possible, rather than repeatedly
    // recommending the same wide selector or one context-free line.
    let end = Math.min(line + 19, interval?.end ?? start + lines.length - 1, start + lines.length - 1);
    while (end >= line) {
      const selector = `${display}:${line}..${end}`;
      const body = lines.slice(index, index + end - line + 1).map((row, offset) => `${line + offset}:${row}`).join("\n");
      const candidate = `${formatHeader(display, "00000000")}\n${body}`;
      if (original.selector !== `${line}-${end}` && original.selector !== `${line}..${end}` && original.selector !== (end === line ? String(line) : "") &&
          Buffer.byteLength(candidate, "utf8") <= DEFAULT_EXPLICIT_SELECTOR_BUDGET && referenceTokenCount(candidate) <= READ_TEXT_TOKENS - 300) return selector;
      if (end === line) break;
      end = line + Math.floor((end - line) / 2);
    }
  }
  return undefined;
}

function fitStructuralReadMap(prepared: PreparedReadResult): PreparedReadResult | undefined {
  if (!prepared.authority || !prepared.tag || !prepared.text.includes("Structural source summary;")) return undefined;
  const allRows = prepared.text.split("\n");
  const relationshipStart = allRows.findIndex(row => row.startsWith("Relationship selectors:"));
  const rows = relationshipStart < 0 ? allRows : allRows.slice(0, relationshipStart);
  const groups: string[][] = [];
  for (const row of rows) {
    if (/^\d+[:|]/.test(row)) {
      // A Markdown heading starts a new complete section unit even when
      // adjacent sections have no blank line between them.
      if (!groups.length || (/^\d+:#{1,6}\s/.test(row) && groups.at(-1)?.length)) groups.push([]);
      groups[groups.length - 1]!.push(row);
    } else if (groups.at(-1)?.length) groups.push([]);
  }
  const sourceGroups = groups.filter(group => group.length);
  const display = prepared.displayPath ?? "file";
  const prefix = `${formatHeader(display, prepared.tag)}\nStructural source map (complete N:TEXT rows editable; clipped N|TEXT inspection only; other entries and relationship context omitted for reply budget).`;
  const picked: string[][] = [];
  let estimated = referenceTokenCount(`${prefix}\n[map groups omitted; use exact selectors for needed ranges.]`);
  const totalFullCost = sourceGroups.reduce((sum, group) => sum + referenceTokenCount(`${group.join("\n")}\n…\n`), 0);
  const useSingleLineGroups = totalFullCost > READ_TEXT_TOKENS - 300;
  for (const group of sourceGroups) {
    const candidateGroup = useSingleLineGroups ? [group[0]!] : group;
    const cost = referenceTokenCount(`${candidateGroup.join("\n")}\n…\n`);
    if (estimated + cost > READ_TEXT_TOKENS - 200) continue;
    picked.push(candidateGroup);
    estimated += cost;
  }
  if (!picked.length) return undefined;
  const render = () => `${prefix}\n${picked.map(group => group.join("\n")).join("\n…\n")}\n[${sourceGroups.length - picked.length} map groups omitted; use exact selectors for needed ranges.]`;
  while (picked.length && referenceTokenCount(render()) > READ_TEXT_TOKENS - 100) picked.pop();
  if (!picked.length) return undefined;
  const text = render();
  const seenLines = seenLinesFromNumberedBody(text);
  if (!seenLines.length) return undefined;
  const seen = new Set(seenLines);
  const blocks = prepared.authority.blocks.filter(block => seen.has(block.start) && seen.has(block.end));
  const seenIntervals = intervalsFromLineNumbers(seenLines);
  const sourceLines = splitLogicalLines(prepared.authority.text).lines;
  return { ...prepared, text, rawText: rawTextFromIntervals(sourceLines, seenIntervals), intervals: seenIntervals, summarized: true, complete: false, authority: { ...prepared.authority, seenLines, blocks }, frontmatter: undefined };
}
interface BatchGroupPlan {
  requestIndexes: number[];
  selectors: string[];
  retrySelector: string;
  preflight?: ReadPreflight;
  image?: boolean;
  error?: string;
}

interface PreparedBatchGroup extends BatchGroupPlan {
  prepared?: PreparedReadResult;
  rawPrepared?: PreparedReadResult;
  text: string;
  overflowHint?: string;
  textSpan?: ReadTextSpan;
}

interface BatchFilePlan {
  firstIndex: number;
  preflight: ReadPreflight;
  buckets: Map<string, BatchGroupPlan & { selectorChunks: string[] }>;
}

export async function renderReadBatch(params: {
  cwd: string;
  paths: string[];
  signal?: AbortSignal;
  maxBytes?: number;
  maxLines?: number;
  strictAuthority?: boolean;
  proofRoot?: string;
  frontmatterExposureState?: MarkdownFrontmatterExposureState;
  frontmatterMaxBytes?: number;
  inCodemode?: boolean;
  redactSecrets?: boolean;
}): Promise<BatchReadResult> {
  const plannedFrontmatterState = cloneMarkdownFrontmatterExposureState(params.frontmatterExposureState ?? createMarkdownFrontmatterExposureState());
  const plans = await planBatchGroups(params);
  const groups: PreparedBatchGroup[] = [];
  for (const plan of plans) {
    if (params.signal?.aborted) throw new Error("Read aborted before completion.");
    if (plan.error) {
      groups.push({ ...plan, text: `[${boundedSelector(plan.retrySelector)}]\nRead failed: ${boundedReason(plan.error)}` });
      continue;
    }
    if (plan.image) {
      const retry = plan.retrySelector.length <= 240 ? `single-file read({ path: ${JSON.stringify(plan.retrySelector)} })` : `single-file read using original request ${plan.requestIndexes.map(index => index + 1).join(",")} (long path abbreviated here)`;
      groups.push({ ...plan, text: `[${boundedSelector(plan.preflight?.displayPath ?? plan.retrySelector)}]\nRead batch skipped image/media input. Retry this item with ${retry}.` });
      continue;
    }
    try {
      const prepared = await prepareRead({ cwd: params.cwd, path: plan.retrySelector, signal: params.signal, frontmatterExposureState: plannedFrontmatterState, frontmatterMaxBytes: params.frontmatterMaxBytes, inCodemode: params.inCodemode, redactSecrets: params.redactSecrets });
      const isMultiRangePlan = plan.selectors.length > 1 || Boolean(plan.preflight?.target.selector?.includes(","));
      const allowBatchPrefixStream = !params.strictAuthority
        && !params.inCodemode
        && params.maxBytes === undefined
        && (plans.length === 1 || isMultiRangePlan);
      const batchPrefixCap = Math.min(SAFE_READ_PREFIX_BYTES, 40 * 1024 - 256);
      const fitted = params.strictAuthority
        ? { prepared }
        : fitReadText(prepared, plan.retrySelector, params.inCodemode, allowBatchPrefixStream, batchPrefixCap);
      if (!fitted.overflowHint && fitted.prepared.frontmatter?.inspected) commitMarkdownFrontmatterExposure(plannedFrontmatterState, fitted.prepared.frontmatter.canonicalPath, fitted.prepared.frontmatter.digest);
      groups.push({
        ...plan,
        prepared: fitted.prepared,
        rawPrepared: prepared.authority && !prepared.refused ? prepared : undefined,
        text: fitted.prepared.text,
        overflowHint: fitted.overflowHint,
      });
    } catch (error: any) {
      if (params.signal?.aborted || /aborted/i.test(String(error?.message ?? error))) throw new Error("Read aborted before completion.");
      groups.push({ ...plan, error: String(error?.message ?? error), text: `[${boundedSelector(plan.retrySelector)}]\nRead failed: ${boundedReason(error?.message ?? error)}` });
    }
  }
  if (params.signal?.aborted) throw new Error("Read aborted before completion.");

  if (params.strictAuthority) return finishStrictBatch(params, groups);
  return finishPublicBatch(params, groups);
}

async function planBatchGroups(params: { cwd: string; paths: string[]; signal?: AbortSignal }): Promise<BatchGroupPlan[]> {
  const ordered: Array<{ firstIndex: number; file?: BatchFilePlan; error?: BatchGroupPlan }> = [];
  const files = new Map<string, BatchFilePlan>();
  for (let index = 0; index < params.paths.length; index++) {
    if (params.signal?.aborted) throw new Error("Read aborted before completion.");
    const requested = params.paths[index]!;
    let preflight: ReadPreflight;
    try {
      preflight = await preflightRead({ cwd: params.cwd, path: requested, signal: params.signal });
    } catch (error: any) {
      if (params.signal?.aborted || /aborted/i.test(String(error?.message ?? error))) throw new Error("Read aborted before completion.");
      ordered.push({ firstIndex: index, error: { requestIndexes: [index], selectors: [requested], retrySelector: requested, error: String(error?.message ?? error) } });
      continue;
    }
    let file = files.get(preflight.canonicalPath);
    if (!file) {
      file = { firstIndex: index, preflight, buckets: new Map() };
      files.set(preflight.canonicalPath, file);
      ordered.push({ firstIndex: index, file });
    }
    const image = IMAGE_EXTENSIONS.has(preflight.extension);
    const doubleColonRawSuffix = preflight.target.raw && !preflight.target.selector && /::raw$/i.test(requested.trim())
      ? requested.trim().slice(-3)
      : undefined;
    const key = image
      ? "image"
      : doubleColonRawSuffix
        ? `doubleColonRaw:${doubleColonRawSuffix}`
        : `${preflight.target.raw ? "raw" : "text"}:${preflight.target.skeleton ? "skeleton" : preflight.target.full ? "full" : preflight.target.selector ? "explicit" : "bare"}`;
    let bucket = file.buckets.get(key);
    if (!bucket) {
      bucket = { requestIndexes: [], selectors: [], retrySelector: requested, preflight, image, selectorChunks: [] };
      file.buckets.set(key, bucket);
    }
    bucket.requestIndexes.push(index);
    bucket.selectors.push(requested);
    if (preflight.target.selector && !bucket.selectorChunks.includes(preflight.target.selector)) bucket.selectorChunks.push(preflight.target.selector);
  }

  const plans: BatchGroupPlan[] = [];
  for (const item of ordered.sort((a, b) => a.firstIndex - b.firstIndex)) {
    if (item.error) {
      plans.push(item.error);
      continue;
    }
    for (const [bucketKey, bucket] of item.file!.buckets.entries()) {
      const target = bucket.preflight!.target;
      if (bucketKey.startsWith("doubleColonRaw:")) {
        bucket.retrySelector = `${target.filePath}::${bucketKey.slice("doubleColonRaw:".length)}`;
      } else {
        const selector = target.skeleton ? ":skeleton" : target.full ? ":full" : bucket.selectorChunks.length ? `${bucket.selectorChunks.length === 1 && bucket.selectorChunks[0] === "full" ? "::" : ":"}${bucket.selectorChunks.join(",")}` : "";
        bucket.retrySelector = `${target.filePath}${selector}${target.raw ? ":raw" : ""}`;
      }
      plans.push(bucket);
    }
  }
  return plans;
}

function finishStrictBatch(params: { paths: string[]; maxBytes?: number; maxLines?: number; proofRoot?: string }, groups: PreparedBatchGroup[]): BatchReadResult {
  const failure = groups.find(group => group.error || group.image || !group.prepared?.authority || group.prepared.full === false);
  if (failure) return failedStrictBatch(params.paths.length, groups, failure.error ?? (failure.image ? "image/media inputs require single-file read" : failure.prepared?.full === false ? "whole-file source was not delivered" : "live read returned no edit hash"));
  if (params.proofRoot) {
    for (const group of groups) {
      const invalid = validateCompleteNumberedProof(params.proofRoot, group.prepared!);
      if (invalid) return failedStrictBatch(params.paths.length, groups, invalid);
    }
  }
  const lineCount = groups.reduce((total, group) => total + intervalLineCount(group.prepared?.intervals ?? []), 0);
  if (params.maxLines !== undefined && lineCount > params.maxLines) return failedStrictBatch(params.paths.length, groups, `expanded source would display ${lineCount} lines; limit is ${params.maxLines}`);
  const text = groups.map(group => group.text).join("\n\n");
  const bytes = Buffer.byteLength(text, "utf8");
  if (params.maxBytes !== undefined && bytes > params.maxBytes) return failedStrictBatch(params.paths.length, groups, `expanded source would use ${bytes} bytes; limit is ${params.maxBytes}`);
  const files = groups.map(group => detailForGroup(group, "shown", commitPreparedRead(group.prepared!)));
  return { text, files, counts: { requested: params.paths.length, groups: groups.length, shown: groups.length, errors: 0, omitted: 0 }, complete: true };
}

function failedStrictBatch(requested: number, groups: PreparedBatchGroup[], reason: string): BatchReadResult {
  return {
    text: "",
    files: groups.map(group => detailForGroup(group, group.error ? "error" : "omitted")),
    counts: { requested, groups: groups.length, shown: 0, errors: groups.filter(group => group.error).length, omitted: groups.length },
    complete: false,
    reason,
  };
}

async function finishPublicBatch(params: { cwd: string; paths: string[]; signal?: AbortSignal; maxBytes?: number; frontmatterExposureState?: MarkdownFrontmatterExposureState; frontmatterMaxBytes?: number; inCodemode?: boolean; redactSecrets?: boolean }, groups: PreparedBatchGroup[]): Promise<BatchReadResult> {
  const requested = params.paths.length;
  const DEFAULT_PUBLIC_BATCH_BYTES = 40 * 1024;
  const explicitMaxBytes = params.maxBytes !== undefined;
  const maxBytes = params.maxBytes ?? (params.inCodemode ? CODEMODE_READ_MAX_BYTES * 2 : DEFAULT_PUBLIC_BATCH_BYTES);
  const selected = groups.map(group => !group.overflowHint);
  const exceedsBatchCap = (text: string): boolean => {
    if (Buffer.byteLength(text, "utf8") > maxBytes) return true;
    if (params.inCodemode) return false;
    return referenceTokenCount(text) > READ_TEXT_TOKENS;
  };
  // When a multi-file public batch exceeds the shared 40 KB total-batch budget (without an explicit
  // strict maxBytes override), deliver earlier files in full and degrade remaining bare files cleanly
  // to compact structural outlines + exact `:start..end` continuation ranges so ZERO requested files
  // are ever silently dropped off the bottom by the 48.8 KB wire cap.
  if (!params.inCodemode && !explicitMaxBytes && groups.length > 1) {
    const initialText = publicBatchText(groups, selected, requested, groups.filter(group => group.error).length);
    if (exceedsBatchCap(initialText)) {
      // Fair sibling headroom: before outlining small (<=14 KB) bare sibling files in a multi-file
      // batch, stream any oversized (>20 KB) explicit-range slice down so small bare siblings fit in full.
      const smallBareSiblingBytes = groups.reduce((sum, g, idx) => {
        if (
          !selected[idx] ||
          g.error ||
          g.image ||
          !g.prepared ||
          g.preflight?.target.explicitSelector ||
          g.preflight?.target.full ||
          g.preflight?.target.raw
        ) {
          return sum;
        }
        const b = Buffer.byteLength(g.text, "utf8") + 2;
        return b <= 14_336 ? sum + b : sum;
      }, 0);
      if (smallBareSiblingBytes > 0) {
        const sliceCapBytes = Math.max(12_288, Math.min(22_528, maxBytes - smallBareSiblingBytes - 1_024));
        const sliceCapTokens = Math.max(2_048, Math.floor(READ_TEXT_TOKENS * (sliceCapBytes / maxBytes)));
        let curText = initialText;
        for (let i = 0; i < groups.length && exceedsBatchCap(curText); i++) {
          if (!selected[i]) continue;
          const g = groups[i]!;
          const prep = g.prepared;
          if (
            g.error ||
            g.image ||
            !prep?.authority ||
            prep.raw ||
            prep.summarized ||
            !g.preflight?.target.explicitSelector ||
            !(prep.intervals?.length)
          ) {
            continue;
          }
          if (Buffer.byteLength(g.text, "utf8") > sliceCapBytes) {
            const streamed = streamSafeReadPrefix(prep, sliceCapTokens, sliceCapBytes);
            if (streamed) {
              g.prepared = streamed;
              g.text = streamed.text;
              g.overflowHint = undefined;
              curText = publicBatchText(groups, selected, requested, groups.filter(group => group.error).length);
            }
          }
        }
      }
      const perRemainingReserve = 380;
      let usedBytes = 0;
      for (let index = 0; index < groups.length; index++) {
        const group = groups[index]!;
        if (!selected[index] || group.error || group.image || !group.prepared) {
          usedBytes += Buffer.byteLength(group.text, "utf8") + 2;
          continue;
        }
        const isExplicitFullOrRange = Boolean(
          group.preflight?.target.full
          || group.preflight?.target.raw
          || group.preflight?.target.explicitSelector,
        );
        const remainingAfter = groups.length - index - 1;
        const reserveForRest = Math.min(remainingAfter * perRemainingReserve, Math.floor(maxBytes * 0.45));
        const fullBytes = Buffer.byteLength(group.text, "utf8") + 2;
        if (!isExplicitFullOrRange && usedBytes + fullBytes + reserveForRest > maxBytes) {
          const degraded = await buildCompactBatchOutlineForGroup(group, params.signal);
          if (degraded) {
            group.prepared = degraded;
            group.text = degraded.text;
            group.overflowHint = undefined;
          }
        }
        usedBytes += Buffer.byteLength(group.text, "utf8") + 2;
      }
      // Second safety pass: if cumulative bytes/tokens STILL exceed cap (e.g. a single large bare
      // file + several summaries), degrade the largest remaining non-outlined bare group before
      // ever omitting a file!
      const outlinedIdx = new Set<number>();
      let checkText = publicBatchText(groups, selected, requested, groups.filter(group => group.error).length);
      while (exceedsBatchCap(checkText)) {
        let bestIdx = -1;
        let bestBytes = 0;
        for (let i = 0; i < groups.length; i++) {
          if (!selected[i] || outlinedIdx.has(i)) continue;
          const g = groups[i]!;
          if (g.error || g.image || !g.prepared) continue;
          const isExplicit = Boolean(g.preflight?.target.full || g.preflight?.target.raw || g.preflight?.target.explicitSelector);
          if (isExplicit) continue;
          const b = Buffer.byteLength(g.text, "utf8");
          if (b > bestBytes && b > 512) {
            bestBytes = b;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) break;
        outlinedIdx.add(bestIdx);
        const degraded = await buildCompactBatchOutlineForGroup(groups[bestIdx]!, params.signal);
        if (degraded) {
          groups[bestIdx]!.prepared = degraded;
          groups[bestIdx]!.text = degraded.text;
          groups[bestIdx]!.overflowHint = undefined;
        }
        checkText = publicBatchText(groups, selected, requested, groups.filter(group => group.error).length);
      }
    }
  }
  // Graceful multi-range / oversized explicit-range degradation under the default 40 KB batch cap:
  // never drop a multi-range or oversized range group to 0 lines when earlier ranges/slices fit with
  // valid `[path#HASH]` authority and exact continuation selectors for only the omitted tail.
  if (!params.inCodemode && !explicitMaxBytes) {
    const preFitText = publicBatchText(groups, selected, requested, groups.filter(group => group.error).length);
    if (exceedsBatchCap(preFitText)) {
      const footerReserveBytes = groups.length > 1 ? 480 : 0;
      const isMultiRangeGroup = (g: PreparedBatchGroup): boolean =>
        g.selectors.length > 1 || Boolean(g.preflight?.target.selector?.includes(","));
      let reservedSiblingBytes = 0;
      let reservedSiblingTokens = 0;
      for (let i = 0; i < groups.length; i++) {
        if (!selected[i]) continue;
        const g = groups[i]!;
        if (groups.length > 1 && !isMultiRangeGroup(g)) {
          const b = Buffer.byteLength(g.text, "utf8") + 2;
          const t = referenceTokenCount(g.text);
          if (reservedSiblingBytes + b <= maxBytes - footerReserveBytes && reservedSiblingTokens + t <= READ_TEXT_TOKENS - 160) {
            reservedSiblingBytes += b;
            reservedSiblingTokens += t;
          }
        }
      }
      let usedBytes = reservedSiblingBytes;
      let usedTokens = reservedSiblingTokens;
      for (let index = 0; index < groups.length; index++) {
        const group = groups[index]!;
        if (!selected[index]) continue;
        if (groups.length > 1 && !isMultiRangeGroup(group)) continue;
        const canStreamSlices = Boolean(
          !group.error
          && !group.image
          && group.prepared?.authority
          && !group.prepared.raw
          && !group.prepared.summarized
          && (group.prepared.intervals?.length ?? 0) >= 1
        );
        if (!canStreamSlices) continue;
        const remainingBytes = maxBytes - footerReserveBytes - usedBytes;
        const remainingTokens = READ_TEXT_TOKENS - 160 - usedTokens;
        if (canStreamSlices && remainingBytes >= 2_048 && remainingTokens >= 512) {
          const streamed = streamSafeReadPrefix(group.prepared!, remainingTokens, Math.max(1_024, remainingBytes - 256));
          if (streamed) {
            group.prepared = streamed;
            group.text = streamed.text;
            group.overflowHint = undefined;
            usedBytes += Buffer.byteLength(group.text, "utf8") + 2;
            usedTokens += referenceTokenCount(group.text);
            continue;
          }
        }
      }
    }
  }
  const fit = () => {
    let text = publicBatchText(groups, selected, requested, groups.filter(group => group.error).length);
    // Drop complete groups, never rows or certified declarations. A large
    // first group must not erase affordable sibling files.
    while (exceedsBatchCap(text)) {
      const candidates = groups.map((group, index) => ({ index, cost: Buffer.byteLength(group.text, "utf8") + (params.inCodemode ? 0 : referenceTokenCount(group.text) * 4) }))
        .filter(({ index }) => selected[index]);
      if (!candidates.length) break;
      const largest = candidates.reduce((best, candidate) => candidate.cost >= best.cost ? candidate : best);
      selected[largest.index] = false;
      text = publicBatchText(groups, selected, requested, groups.filter(group => group.error).length);
    }
    // Total-wipeout rescue (public default batch cap only): if every non-error group was
    // individually over budget so `fit()` dropped all source to 0 shown lines, stream the first
    // streamable explicit-range group instead of returning an empty batch.
    if (!params.inCodemode && !explicitMaxBytes && !selected.some((ok, idx) => ok && !groups[idx]?.error)) {
      const footerReserve = groups.length > 1 ? 480 : 0;
      for (let index = 0; index < groups.length; index++) {
        const group = groups[index]!;
        const candidatePrep = group.prepared?.authority ? group.prepared : group.rawPrepared;
        if (group.error || group.image || !candidatePrep?.authority || candidatePrep.raw || candidatePrep.summarized || !(candidatePrep.intervals?.length)) {
          continue;
        }
        const streamed = streamSafeReadPrefix(candidatePrep, READ_TEXT_TOKENS - 160, Math.max(1_024, maxBytes - footerReserve - 256));
        if (streamed) {
          group.prepared = streamed;
          group.text = streamed.text;
          group.overflowHint = undefined;
          selected[index] = true;
          text = publicBatchText(groups, selected, requested, groups.filter(group => group.error).length);
          break;
        }
      }
    }
    return text;
  };
  let text = fit();
  // Preparation simulated frontmatter exposure in input order. If that first
  // group was omitted, reprepare a later shown group against only *delivered*
  // exposure. Refit before committing anything; at most one group drops per pass.
  for (let pass = 0; pass < groups.length; pass++) {
    const exposed = cloneMarkdownFrontmatterExposureState(params.frontmatterExposureState ?? createMarkdownFrontmatterExposureState());
    let replayed = false;
    for (let index = 0; index < groups.length; index++) {
      if (!selected[index]) continue;
      const group = groups[index]!;
      const metadata = group.prepared?.frontmatter;
      if (metadata?.status === "already_seen" && !metadata.inspected &&
          (!exposed.seenPaths.has(metadata.canonicalPath) || (exposed.digestByPath.get(metadata.canonicalPath) !== undefined && exposed.digestByPath.get(metadata.canonicalPath) !== metadata.digest))) {
        params.signal?.throwIfAborted();
        const fitted = fitReadText(await prepareRead({ cwd: params.cwd, path: group.retrySelector, signal: params.signal, frontmatterExposureState: exposed, frontmatterMaxBytes: params.frontmatterMaxBytes, inCodemode: params.inCodemode, redactSecrets: params.redactSecrets }), group.retrySelector, params.inCodemode);
        group.prepared = fitted.prepared;
        group.text = fitted.prepared.text;
        group.overflowHint = fitted.overflowHint;
        if (fitted.overflowHint) selected[index] = false;
        replayed = true;
      }
      if (selected[index] && group.prepared?.frontmatter?.inspected) commitMarkdownFrontmatterExposure(exposed, group.prepared.frontmatter.canonicalPath, group.prepared.frontmatter.digest);
    }
    if (!replayed) break;
    text = fit();
  }
  if (!params.inCodemode && referenceTokenCount(text) > READ_TEXT_TOKENS) {
    text = [
      `Read batch incomplete: requested=${requested} groups=${groups.length} shown=0 errors=${groups.filter(group => group.error).length} omitted=${groups.length}. Detailed path diagnostics withheld for reply budget.`,
      ...groups.map(group => `- request ${group.requestIndexes.map(index => index + 1).join(",")}: ${group.error ? compactReadFailure(group.error) : group.overflowHint ? "source oversized; use a narrower original selector if a complete line fits" : "omitted; retry the original path separately"}.`),
    ].join("\n");
  }
  const errors = groups.filter(group => group.error).length;
  const details: BatchReadFileDetail[] = [];
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index]!;
    if (!selected[index]) {
      details.push(detailForGroup(group, "omitted", undefined, group.error ?? group.overflowHint ?? `aggregate ${formatBytes(maxBytes)} / ${READ_TEXT_TOKENS}-token batch budget`));
    } else if (group.error) {
      details.push(detailForGroup(group, "error", undefined, group.error));
    } else if (group.prepared?.authority) {
      details.push(detailForGroup(group, "shown", commitPreparedRead(group.prepared, params.frontmatterExposureState)));
    } else if (group.prepared) {
      details.push(detailForGroup(group, "shown_no_authority", commitPreparedRead(group.prepared, params.frontmatterExposureState), group.image ? "image/media inputs require single-file read" : "displayed output does not grant edit authority"));
    } else {
      details.push(detailForGroup(group, "shown_no_authority", undefined, group.image ? "image/media inputs require single-file read" : "displayed output does not grant edit authority"));
    }
  }
  const shown = selected.filter(Boolean).length;
  const omitted = groups.length - shown;
  return { text, files: details, counts: { requested, groups: groups.length, shown, errors, omitted }, complete: errors === 0 && omitted === 0 && !groups.some(group => group.prepared?.full === false || group.prepared?.summarized === true || group.prepared?.complete === false) };
}

function publicBatchText(groups: PreparedBatchGroup[], selected: boolean[], requested: number, errors: number): string {
  const visible: string[] = [];
  let offset = 0;
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index]!;
    group.textSpan = undefined;
    if (!selected[index]) continue;
    if (group.prepared?.tag && !group.prepared.raw) group.textSpan = { start: offset, end: offset + group.text.length, digest: createHash("sha256").update(group.text).digest("hex") };
    visible.push(group.text);
    offset += group.text.length + 2;
  }
  const omitted = groups.filter((_, index) => !selected[index]);
  if (errors || omitted.length) {
    const lines = [`Read batch incomplete: requested=${requested} groups=${groups.length} shown=${visible.length} errors=${errors} omitted=${omitted.length}.`];
    if (omitted.length) {
      lines.push("Omitted groups — retry separately:");
      for (const group of omitted) lines.push(`- ${boundedSelector(group.retrySelector)}${group.error ? ` — Read failed: ${boundedReason(group.error)}` : group.overflowHint ? ` — ${group.overflowHint}` : ""}`);
    }
    visible.push(lines.join("\n"));
  }
  return visible.join("\n\n");
}

function compactReadFailure(reason: string): string {
  if (/ENAMETOOLONG|name too long/i.test(reason)) return "failed: path too long; use a shorter path";
  if (/file not found|ENOENT/i.test(reason)) return "failed: file not found; check the path";
  if (/directory/i.test(reason)) return "failed: directory; use ls";
  if (/selector/i.test(reason)) return "failed: invalid selector; use a documented selector";
  return "failed; retry the original path separately for its diagnostic";
}

function detailForGroup(group: PreparedBatchGroup, status: BatchReadStatus, result?: ReadExactResult, reason?: string): BatchReadFileDetail {
  return {
    requestIndexes: group.requestIndexes,
    selectors: group.selectors,
    retrySelector: group.retrySelector,
    status,
    mergedRequestCount: group.requestIndexes.length,
    canonicalPath: result?.canonicalPath ?? group.preflight?.canonicalPath,
    path: result?.displayPath ?? group.preflight?.displayPath,
    tag: (status === "shown" || (status === "shown_no_authority" && result?.raw)) ? result?.tag : undefined,
    intervals: status === "shown" ? result?.intervals : undefined,
    digest: status === "shown" ? result?.digest : undefined,
    blocks: status === "shown" ? result?.blocks : undefined,
    raw: result ? result.raw : group.preflight?.target.raw,
    full: result?.full ?? (group.preflight?.target.full ? false : undefined),
    lineCount: result?.lineCount,
    summarized: result?.summarized,
    complete: result?.complete,
    text: (status === "shown" || status === "shown_no_authority") ? result?.text : undefined,
    rawText: (status === "shown" || status === "shown_no_authority") ? result?.rawText : undefined,
    textSpan: status === "shown" ? group.textSpan : undefined,
    reason: reason ? boundedReason(reason) : undefined,
  };
}

async function buildCompactBatchOutlineForGroup(
  group: PreparedBatchGroup,
  signal?: AbortSignal,
): Promise<PreparedReadResult | undefined> {
  const prep = group.prepared;
  if (!prep || prep.image || prep.raw || prep.isDirectory) return undefined;
  const display = prep.displayPath ?? group.preflight?.displayPath ?? group.retrySelector;
  const canonicalPath = prep.canonicalPath ?? group.preflight?.canonicalPath;
  const sourceText = prep.authority?.text ?? prep.rawText ?? "";
  const lines = sourceText ? splitLogicalLines(sourceText).lines : [];
  const totalLines = prep.lineCount ?? lines.length;
  const totalBytes = Buffer.byteLength(sourceText, "utf8");
  const tag = prep.tag ?? (canonicalPath && !isWebCacheFile(canonicalPath) && sourceText ? computeTag(sourceText) : undefined);
  const header = tag
    ? `[${display}#${tag} · outlined for 40 KB batch budget · ${totalLines}L · ${formatBytes(totalBytes)}]`
    : `[${display} · outlined for 40 KB batch budget · ${totalLines}L · ${formatBytes(totalBytes)}]`;

  let blocks: SnapshotBlock[] = prep.authority?.blocks ?? prep.blocks ?? [];
  if (blocks.length === 0 && canonicalPath && sourceText) {
    const structural = await resolveStructuralBlocks({ path: canonicalPath, text: sourceText, timeoutMs: 400, signal }).catch(() => undefined);
    if (structural?.blocks?.length) blocks = structural.blocks;
  }
  const symbolSummaryParts: string[] = [];
  if (blocks.length > 0 && lines.length > 0) {
    const infos = extractBlockSymbolInfo(blocks, lines);
    const seenSpan = new Set<string>();
    for (const info of infos) {
      const key = `${info.block.start}:${info.block.end}`;
      if (seenSpan.has(key)) continue;
      seenSpan.add(key);
      symbolSummaryParts.push(`${info.qualifiedName} :${info.block.start}..${info.block.end}`);
      if (symbolSummaryParts.length >= 10) break;
    }
  } else if (lines.length > 0) {
    for (let i = 0; i < lines.length && symbolSummaryParts.length < 6; i++) {
      const t = (lines[i] ?? "").trim();
      if (/^#{1,4}\s+\S/.test(t) || /^(?:export\s+|function\s+|class\s+|def\s+|pub\s+fn\s+|func\s+)/.test(t)) {
        const snippet = t.length > 48 ? `${t.slice(0, 45)}…` : t;
        symbolSummaryParts.push(`L${i + 1}: ${snippet}`);
      }
    }
  }

  const bodyLines: string[] = [header];
  if (symbolSummaryParts.length > 0) {
    bodyLines.push(`Outline: ${symbolSummaryParts.join(" · ")}`);
  }
  const continueEnd = Math.min(totalLines, 120);
  bodyLines.push(`Continue: read("${display}:1..${continueEnd}")${totalLines > continueEnd ? ` (total ${totalLines}L)` : ""}`);
  const text = bodyLines.join("\n");
  const seenLines = totalLines > 0 ? [1] : [];
  const seenIntervals = seenLines.length ? [{ start: 1, end: 1 }] : [];
  return {
    ...prep,
    text,
    rawText: lines.length > 0 ? lines[0] : "",
    ...(tag ? { tag } : {}),
    displayPath: display,
    canonicalPath,
    intervals: seenIntervals,
    summarized: true,
    complete: false,
    lineCount: totalLines,
    authority: canonicalPath && sourceText && !isWebCacheFile(canonicalPath)
      ? { text: sourceText, seenLines, blocks }
      : undefined,
  };
}

export function validateCompleteNumberedProof(rootPath: string, read: ReadExactResult): string | undefined {
  if (!read.tag || !read.canonicalPath || !read.intervals?.length) return "live read returned no edit hash";
  let root = resolve(rootPath);
  try { root = realpathSync(root); } catch {}
  const rel = relative(root, resolve(read.canonicalPath));
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return "proof target is outside the requested project root";
  const rows = new Set<number>();
  for (const line of read.text.split("\n")) {
    const match = /^(\d+):/.exec(line);
    if (match) rows.add(Number(match[1]));
  }
  for (const interval of read.intervals) {
    for (let line = interval.start; line <= interval.end; line++) if (!rows.has(line)) return `live proof did not display complete line ${line}`;
  }
  return undefined;
}

function intervalLineCount(intervals: Interval[]): number {
  return intervals.reduce((total, interval) => total + Math.max(0, interval.end - interval.start + 1), 0);
}

function boundedSelector(selector: string): string {
  return selector.length <= 240 ? selector : `${selector.slice(0, 237)}...`;
}

function boundedReason(reason: unknown): string {
  const text = String(reason ?? "unknown read failure").replace(/\s+/g, " ").trim();
  return text.length <= 400 ? text : `${text.slice(0, 397)}...`;
}

const LARGE_RANGE_MAX_LINES = 240;
const LARGE_RANGE_SCAN_BYTES = 32 * 1024 * 1024;

async function renderUnsafeOrLargeRead(params: { absolutePath: string; display: string; target: ParsedReadPath; sizeBytes: number; reason: string; signal?: AbortSignal; inCodemode?: boolean }): Promise<ReadExactResult> {
  if (params.reason === "aborted") throw new Error("Read aborted before completion.");
  if (params.target.raw && params.reason !== "large" && !params.inCodemode) throw new Error(`Raw extraction failed: ${boundedSelector(params.display)} could not be read safely (${params.reason}).`);
  if (params.reason === "extension" || params.reason === "binary") {
    const err = `Read refused: ${params.display} looks like binary/media or non-text data. No edit hash was created.\nNext: use a purpose-built media/database/archive tool, or inspect a text export instead.`;
    return {
      text: err,
      displayPath: params.display,
      ...(params.target.raw ? { raw: true } : {}),
      complete: false,
      refused: true,
      error: err,
    };
  }
  if (params.reason !== "large") {
    const err = `Read refused: could not safely read ${params.display}. No edit hash was created.\nNext: check the path and permissions, or use a narrower known text file.`;
    return {
      text: err,
      displayPath: params.display,
      ...(params.target.raw ? { raw: true } : {}),
      complete: false,
      refused: true,
      error: err,
    };
  }

  if (params.target.selector?.split(",").some(chunk => isSectionSelectorChunk(chunk.trim()))) {
    if (params.target.raw && !params.inCodemode) throw new Error("Raw extraction from this large file requires a bounded numeric range, not a Markdown section.");
    const err = `Read refused: markdown section selectors for ${params.display} require a safely snapshotable live file. ${formatBytes(params.sizeBytes)} exceeds the hash-snapshot cap. No edit hash was created.\nNext: use a bounded numeric range for inspection, or narrow the file before editing.`;
    return {
      text: err,
      displayPath: params.display,
      ...(params.target.raw ? { raw: true } : {}),
      complete: false,
      refused: true,
      error: err,
    };
  }

  const sniff = await readTextSampleSafely(params.absolutePath, { maxFileBytes: Number.MAX_SAFE_INTEGER, sampleBytes: 8192, signal: params.signal });
  if (!sniff.ok && sniff.reason !== "large") {
    if (params.target.raw && !params.inCodemode) throw new Error(`Raw extraction failed: ${boundedSelector(params.display)} does not look safely text-readable (${sniff.reason}).`);
    const err = `Read refused: ${params.display} is ${formatBytes(params.sizeBytes)} and does not look safely text-readable (${sniff.reason}). No edit hash was created.`;
    return {
      text: err,
      displayPath: params.display,
      ...(params.target.raw ? { raw: true } : {}),
      complete: false,
      refused: true,
      error: err,
    };
  }
  if (!params.target.selector) {
    if (params.inCodemode) {
      const err = `Read refused: ${boundedSelector(params.display)} (${formatBytes(params.sizeBytes)}) exceeds the ${formatBytes(CODEMODE_READ_MAX_BYTES)} codemode read ceiling. Request a bounded line range.`;
      return {
        text: err,
        displayPath: params.display,
        ...(params.target.raw ? { raw: true } : {}),
        complete: false,
        refused: true,
        error: err,
      };
    }
    if (params.target.raw) throw new Error(`Raw extraction is too large to return. Request a bounded range, e.g. ${boundedSelector(params.display)}:1..40:raw.`);
    return {
      text: largeFileSummary(params.display, params.sizeBytes),
      displayPath: params.display,
      summarized: true,
      complete: false,
    };
  }
  const text = await renderLargeRangeNoTag(params.absolutePath, params.display, params.target.selector, params.target.raw, params.sizeBytes, params.signal, params.inCodemode, params.target.charRange);
  const refused = text.startsWith("Read refused:");
  const windowedPartial = text.includes("[Oversized line ") && text.includes("continue: read(");
  return { text, ...(params.target.raw && !refused ? { rawText: text } : {}), displayPath: params.display, ...(params.target.raw ? { raw: true } : {}), complete: !refused && !windowedPartial, ...(refused ? { refused: true, error: text } : {}) };
}

function largeFileSummary(display: string, sizeBytes: number): string {
  return `[${display} · large file · no edit hash]\n${formatBytes(sizeBytes)} exceeds the ${formatBytes(DEFAULT_TAGGED_READ_BYTES)} hash-snapshot cap; whole-file decode was skipped to protect CPU/RAM.\nNext: use a bounded selector (e.g. ${display}:1..80) for no-hash inspection. Hash edit authority is disabled above this cap.`;
}

async function renderLargeRangeNoTag(absolutePath: string, display: string, selector: string, raw: boolean, sizeBytes: number, signal?: AbortSignal, inCodemode = false, charRange?: { start: number; end: number }): Promise<string> {
  const tailOnlyMatch = TAIL_SELECTOR_ONLY_RE.exec(selector.trim());
  if (tailOnlyMatch) {
    const tailCount = Number.parseInt(tailOnlyMatch[1]!, 10);
    if (tailCount < 1) throw new Error("Tail selector :-0 is invalid; pass a positive line count like :-5.");
    const maxTailLines = inCodemode ? 100_000 : LARGE_RANGE_MAX_LINES;
    if (tailCount > maxTailLines) {
      throw new Error(`Read refused: tail selector :-${tailCount} exceeds the ${maxTailLines}-line large-file inspection limit.`);
    }
    const ring: { line: number; text: string }[] = [];
    let currentLine = 0;
    let bytesSeen = 0;
    let carry = "";
    let scanCapped = false;
    const stream = createReadStream(absolutePath, { encoding: "utf8", highWaterMark: 64 * 1024 });
    try {
      for await (const chunk of stream) {
        if (signal?.aborted) throw new Error("Read aborted before completion.");
        const text = String(chunk);
        bytesSeen += Buffer.byteLength(text, "utf8");
        if (bytesSeen > LARGE_RANGE_SCAN_BYTES) {
          scanCapped = true;
          break;
        }
        carry += text;
        let offset = 0;
        for (const match of carry.matchAll(/\r\n|\r(?!$)|\n/g)) {
          currentLine++;
          const end = match.index! + match[0].length;
          const rowText = raw ? carry.slice(offset, end) : carry.slice(offset, match.index);
          ring.push({ line: currentLine, text: rowText });
          if (ring.length > tailCount) ring.shift();
          offset = end;
        }
        carry = carry.slice(offset);
      }
      if (!scanCapped && carry.length > 0) {
        currentLine++;
        ring.push({ line: currentLine, text: raw ? carry : carry.replace(/\r$/, "") });
        if (ring.length > tailCount) ring.shift();
      }
    } finally {
      stream.destroy();
    }
    if (scanCapped) {
      if (raw && !inCodemode) throw new Error(`Raw tail extraction stopped at the large-file scan limit (${formatBytes(LARGE_RANGE_SCAN_BYTES)}).`);
      return `Read refused: ${display}:${selector} exceeds the ${formatBytes(LARGE_RANGE_SCAN_BYTES)} large-file scan cap (${formatBytes(sizeBytes)} file). No edit hash was created.`;
    }
    if (currentLine === 0) {
      if (raw && !inCodemode) throw new Error(`Raw extraction failed: ${boundedSelector(display)} is empty (0 lines).`);
      return `Read refused: ${display} is empty (0 lines). No edit hash was created.`;
    }
    const displayRows = !raw && JSON_DATA_EXT_RE.test(display)
      ? ring.map(row => ({ line: row.line, text: collapseJsonOpaqueBlobsInLine(row.text).line }))
      : ring;
    const body = raw ? displayRows.map(row => row.text).join("") : renderLargeRows(displayRows);
    const rangeByteCap = inCodemode ? CODEMODE_READ_MAX_BYTES : DEFAULT_EXACT_BUDGET;
    if (Buffer.byteLength(body, "utf8") > rangeByteCap) {
      if (raw && !inCodemode) throw new Error(`Raw extraction is too large to return. Request a smaller tail of ${boundedSelector(display)}.`);
      return `Read refused: exact selector output for ${boundedSelector(display)} exceeds budget (${formatBytes(Buffer.byteLength(body, "utf8"))} > ${formatBytes(rangeByteCap)}). Request a smaller tail count.\nNo edit hash was created.`;
    }
    if (raw) return body;
    const startLine = displayRows[0]!.line;
    const endLine = displayRows[displayRows.length - 1]!.line;
    return `[${display} · tail · no edit hash]\nLarge file ${formatBytes(sizeBytes)}; lines ${startLine}..${endLine} of ${currentLine} shown without edit authority.\n${body}\nNo edit hash was created. Use this for inspection only; edits require a fresh [path#HASH] from a safely snapshotable file.`;
  }
  const intervals = parseBoundedLargeLineRanges(selector, inCodemode);
  const maxEnd = Math.max(...intervals.map(interval => interval.end));
  const minStart = Math.min(...intervals.map(interval => interval.start));
  const rows: { line: number; text: string }[] = [];
  let currentLine = 0;
  let bytesSeen = 0;
  let carry = "";
  let scanCapped = false;

  const stream = createReadStream(absolutePath, { encoding: "utf8", highWaterMark: 64 * 1024 });
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) throw new Error("Read aborted before completion.");
      const text = String(chunk);
      bytesSeen += Buffer.byteLength(text, "utf8");
      if (bytesSeen > LARGE_RANGE_SCAN_BYTES) {
        scanCapped = true;
        break;
      }
      carry += text;
      let offset = 0;
      // Keep a final CR buffered so a CRLF split across chunks stays intact.
      for (const match of carry.matchAll(/\r\n|\r(?!$)|\n/g)) {
        currentLine++;
        const end = match.index! + match[0].length;
        maybeCollectLargeLine(rows, currentLine, raw ? carry.slice(offset, end) : carry.slice(offset, match.index), intervals);
        offset = end;
        if (currentLine >= maxEnd) break;
      }
      carry = carry.slice(offset);
      if (currentLine >= maxEnd || scanCapped) break;
    }
    if (!scanCapped && currentLine < maxEnd && carry.length > 0) {
      currentLine++;
      maybeCollectLargeLine(rows, currentLine, raw ? carry : carry.replace(/\r$/, ""), intervals);
    }
  } finally {
    stream.destroy();
  }

  if (scanCapped && currentLine < maxEnd) {
    if (raw && !inCodemode) throw new Error(`Raw extraction stopped at the large-file scan limit. Request an earlier bounded range of ${boundedSelector(display)}.`);
    return `Read refused: ${display}:${selector} would require scanning beyond the ${formatBytes(LARGE_RANGE_SCAN_BYTES)} large-file range cap (${formatBytes(sizeBytes)} file). No edit hash was created.\nNext: choose an earlier bounded range or use grep with a narrow glob/path.`;
  }
  if (currentLine < minStart) {
    if (raw && !inCodemode) throw new Error(`Raw extraction failed: line ${minStart} is beyond the end of ${boundedSelector(display)} (${currentLine} lines).`);
    return `Read refused: line ${minStart} is beyond end of file (${currentLine} lines scanned). No edit hash was created.`;
  }

  const displayRows = !raw && JSON_DATA_EXT_RE.test(display)
    ? rows.map(row => ({ line: row.line, text: collapseJsonOpaqueBlobsInLine(row.text).line }))
    : rows;
  if (!raw && displayRows.length === 1 && (charRange || Buffer.byteLength(displayRows[0]!.text, "utf8") > (inCodemode ? CODEMODE_READ_MAX_BYTES : DEFAULT_EXACT_BUDGET) || (!inCodemode && referenceTokenCount(displayRows[0]!.text) > READ_TEXT_TOKENS - 200))) {
    const onlyRow = displayRows[0]!;
    const rawSingle = rows[0]!.text;
    const windowed = renderSingleOversizedLineWindow({
      display,
      lineNo: onlyRow.line,
      fullLine: charRange ? rawSingle : onlyRow.text,
      requestedRange: charRange,
      tokenCeiling: inCodemode ? Number.MAX_SAFE_INTEGER : READ_TEXT_TOKENS,
    });
    return windowed.text;
  }
  const body = raw ? displayRows.map(row => row.text).join("") : renderLargeRows(displayRows);
  const rangeByteCap = inCodemode ? CODEMODE_READ_MAX_BYTES : DEFAULT_EXACT_BUDGET;
  if (Buffer.byteLength(body, "utf8") > rangeByteCap) {
    if (raw && !inCodemode) throw new Error(`Raw extraction is too large to return. Request a smaller range of ${boundedSelector(display)}.`);
    const next = rows.find(row => row.text.trim() && selector !== `${row.line}-${row.line}` && selector !== `${row.line}..${row.line}` && Buffer.byteLength(row.text, "utf8") < DEFAULT_EXACT_BUDGET && referenceTokenCount(`${display}:${row.line}..${row.line}\n${row.line}:${row.text}`) <= READ_TEXT_TOKENS - 300);
    return `Read refused: exact selector output for ${boundedSelector(display)} exceeds budget (${formatBytes(Buffer.byteLength(body, "utf8"))} > ${formatBytes(rangeByteCap)}). ${next ? `Narrow the selector, e.g. ${boundedSelector(`${display}:${next.line}..${next.line}`)}.` : "No smaller complete line can be verified within this range; try a different file or search target."}\nNo edit hash was created.`;
  }
  if (raw) return body;
  return `[${display} · range · no edit hash]\nLarge file ${formatBytes(sizeBytes)}; bounded range shown without edit authority.\n${body}\nNo edit hash was created. Use this for inspection only; edits require a fresh [path#HASH] from a safely snapshotable file.`;
}

function parseBoundedLargeLineRanges(selector: string, inCodemode = false): Interval[] {
  const chunks = selector.split(",").map(chunk => chunk.trim()).filter(Boolean);
  if (!chunks.length) throw new Error("Read refused: empty line selector.");
  const intervals = chunks.map(chunk => {
    const match = RANGE_CHUNK_RE.exec(chunk);
    if (!match) throw new Error(`Read refused: unsupported selector :${chunk}. Use bounded :START-END or :START+COUNT for large files.`);
    const start = Number.parseInt(match[1]!, 10);
    const sep = match[2] === ".." ? "-" : match[2];
    const rhs = match[3] ? Number.parseInt(match[3], 10) : undefined;
    if (start < 1) throw new Error("Line selector 0 is invalid; lines are 1-indexed. Use :1.");
    if (!sep || (sep === "-" && rhs === undefined)) throw new Error(`Read refused: open-ended selector :${chunk} is unsafe for large files. Use bounded :START-END or :START+COUNT.`);
    const end = sep === "+" ? start + (rhs ?? 0) - 1 : rhs ?? start;
    if (sep === "+" && (!rhs || rhs < 1)) throw new Error(`Invalid range ${chunk}: count must be >= 1.`);
    if (end < start) throw new Error(`Invalid range ${chunk}: end must be >= start.`);
    return { start, end };
  });
  const total = intervals.reduce((sum, interval) => sum + interval.end - interval.start + 1, 0);
  const maxRangeLines = inCodemode ? 100_000 : LARGE_RANGE_MAX_LINES;
  if (total > maxRangeLines) throw new Error(`Read refused: selector spans ${total} lines in a large file. Limit large-file inspection to ${maxRangeLines} lines or fewer.`);
  intervals.sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const interval of intervals) {
    const previous = merged[merged.length - 1];
    if (!previous || interval.start > previous.end + 1) merged.push({ ...interval });
    else previous.end = Math.max(previous.end, interval.end);
  }
  return merged;
}

function maybeCollectLargeLine(rows: { line: number; text: string }[], line: number, text: string, intervals: Interval[]): void {
  if (intervals.some(interval => line >= interval.start && line <= interval.end)) rows.push({ line, text });
}

function renderLargeRows(rows: { line: number; text: string }[]): string {
  const out: string[] = [];
  let previous = 0;
  for (const row of rows) {
    if (previous && row.line > previous + 1) out.push("…");
    out.push(`${row.line}:${row.text}`);
    previous = row.line;
  }
  return out.join("\n");
}

function defaultExactIntervals(lines: string[], normalized: string, filePath = ""): Interval[] | undefined {
  if (lines.length === 0) return [];
  if (filePath && isLockfilePath(filePath)) return undefined;
  const rawBytes = Buffer.byteLength(normalized, "utf8");
  if (rawBytes / lines.length > MAX_AVG_CHARS_PER_LINE_FOR_BARE) return undefined;
  if (lines.length <= DEFAULT_EXACT_LINES && rawBytes <= DEFAULT_EXACT_BUDGET) return [{ start: 1, end: lines.length }];
  return undefined;
}

/**
 * Compute a compact 1-line parent-heading breadcrumb `[Scope: # H1 > ## H2 > ### H3 (L<line>)]`
 * for a `.md`/`.mdx` line-range read starting at `startLine > 1`, ignoring headings inside code fences.
 */
export function buildMarkdownScopePin(lines: readonly string[], startLine: number): string | undefined {
  if (!Number.isInteger(startLine) || startLine <= 1 || lines.length === 0) return undefined;
  const limit = Math.min(startLine, lines.length);
  const stack: Array<{ level: number; hashes: string; title: string; line: number }> = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (let idx = 0; idx < limit; idx++) {
    const line = lines[idx] ?? "";
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (!headingMatch) continue;
    const hashes = headingMatch[1]!;
    const title = headingMatch[2]!.trim();
    if (!title) continue;
    const level = hashes.length;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
      stack.pop();
    }
    stack.push({ level, hashes, title, line: idx + 1 });
  }
  if (stack.length === 0) return undefined;
  const deepest = stack[stack.length - 1]!;
  const trail = stack.map(h => `${h.hashes} ${h.title}`).join(" > ");
  return `[Scope: ${trail} (L${deepest.line})]`;
}

function fallbackSummary(path: string, lines: string[]): string {
  return `[${path} · summary · no edit hash]\n${lines.length} lines. To edit, read the relevant numbered source unless you already have it.`;
}

function renderRaw(text: string, intervals: Interval[], ranged: boolean): string {
  if (!ranged) return text;
  const starts = [0];
  for (const match of text.matchAll(/\r\n|\r|\n/g)) starts.push(match.index! + match[0].length);
  // Slice original text, including each selected row's original terminator.
  return intervals.map(interval => text.slice(starts[interval.start - 1], starts[interval.end] ?? text.length)).join("");
}

const INLINE_READ_GREP_RE = /^(.+?)\?\/(.+)\/([ims]*)$/;
const READ_GREP_MAX_BYTES = 32 * 1024 * 1024;
const READ_GREP_DEFAULT_CONTEXT = 3;
const READ_GREP_MAX_CONTEXT = 20;
const OVERSIZED_LINE_WINDOW_DEFAULT_CHARS = 32_000;
const READ_GREP_MEGA_LINE_THRESHOLD = 1_200;
const READ_GREP_MEGA_LINE_RADIUS = 240;
const READ_GREP_MEGA_LINE_MAX_WINDOWS = 4;
const MONOLITH_CODE_MIN_LINES = 300;
const MONOLITH_IMPORTS_MAX_LINES = 25;
const MONOLITH_AST_EXPAND_MAX_WINDOWS = 6;
const MONOLITH_AST_EXPAND_MAX_BLOCK_LINES = 60;
const MONOLITH_CODE_EXTS = new Set([
  ".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".jsx",
  ".rs", ".py", ".go", ".java", ".kt", ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp",
  ".rb", ".php", ".scala", ".cs", ".swift", ".ex", ".exs",
]);

function renderSingleOversizedLineWindow(params: {
  display: string;
  lineNo: number;
  fullLine: string;
  requestedRange?: { start: number; end: number };
  tokenCeiling: number;
}): { text: string; slice: string; complete: boolean } {
  const totalChars = params.fullLine.length;
  const start1 = Math.max(1, Math.min(totalChars || 1, params.requestedRange?.start ?? 1));
  const reqEnd1 = params.requestedRange?.end ?? (start1 + OVERSIZED_LINE_WINDOW_DEFAULT_CHARS - 1);
  let end1 = Math.min(totalChars, Math.max(start1, Math.min(reqEnd1, start1 + OVERSIZED_LINE_WINDOW_DEFAULT_CHARS - 1)));
  let slice = params.fullLine.slice(start1 - 1, end1);
  if (Number.isFinite(params.tokenCeiling) && params.tokenCeiling < Number.MAX_SAFE_INTEGER) {
    const budget = Math.max(256, params.tokenCeiling - 250);
    while (slice.length > 512 && referenceTokenCount(slice) > budget) {
      const nextLen = Math.max(512, Math.floor(slice.length * 0.65));
      end1 = start1 + nextLen - 1;
      slice = params.fullLine.slice(start1 - 1, end1);
    }
  }
  const complete = start1 === 1 && end1 >= totalChars;
  const nextStart = end1 + 1;
  const nextEnd = Math.min(totalChars, nextStart + OVERSIZED_LINE_WINDOW_DEFAULT_CHARS - 1);
  const header = `[${params.display} · line ${params.lineNo} chars ${start1}..${end1} of ${totalChars} · no edit hash]`;
  const cont = end1 < totalChars
    ? `\n[Oversized line ${params.lineNo}: showing chars ${start1}..${end1} of ${totalChars} · continue: read(${JSON.stringify(`${params.display}:${params.lineNo}..${params.lineNo}@chars=${nextStart}..${nextEnd}`)})]`
    : `\n[Oversized line ${params.lineNo}: showing chars ${start1}..${end1} of ${totalChars} (end of line)]`;
  return {
    text: `${header}\n${params.lineNo}:${slice}${cont}`,
    slice,
    complete,
  };
}

function extractLeadingImportsBlock(lines: readonly string[], ext: string): { start: number; end: number } | undefined {
  const maxScan = Math.min(lines.length, 160);
  let firstImport = 0;
  let lastImport = 0;
  let inBlockComment = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let started = false;
  const isImportStart = (t: string): boolean => {
    if (/^(?:import|export\s+\*|export\s+\{[^}]*\}\s+from)\b/.test(t)) return true;
    if (/^(?:const|let|var)\s+[^=]+=\s*require\s*\(/.test(t)) return true;
    if (ext === ".rs" && /^(?:pub(?:\([^)]*\))?\s+)?(?:use|extern\s+crate)\b/.test(t)) return true;
    if (ext === ".py" && /^(?:from\s+\S+\s+import|import\s+)/.test(t)) return true;
    if (ext === ".go" && /^(?:package\s+|import\s+)/.test(t)) return true;
    if ((ext === ".c" || ext === ".cc" || ext === ".cpp" || ext === ".cxx" || ext === ".h" || ext === ".hpp") && /^#\s*include\b/.test(t)) return true;
    if ((ext === ".java" || ext === ".kt" || ext === ".scala") && /^(?:package\s+|import\s+)/.test(t)) return true;
    if (ext === ".cs" && /^using\s+/.test(t)) return true;
    return false;
  };
  for (let i = 0; i < maxScan; i++) {
    const raw = lines[i] ?? "";
    const t = raw.trim();
    if (inBlockComment) {
      if (t.includes("*/")) inBlockComment = false;
      continue;
    }
    if (!t) continue;
    if (t.startsWith("#!") && i === 0) continue;
    if (t.startsWith("//") || t.startsWith("#!") || (ext === ".py" && t.startsWith("#"))) continue;
    if (t.startsWith("/*")) {
      if (!t.includes("*/")) inBlockComment = true;
      continue;
    }
    if (ext === ".rs" && (t.startsWith("#![") || t.startsWith("#["))) continue;
    if (/^['"]use (?:strict|client|server)['"];?$/.test(t)) continue;
    if (braceDepth > 0 || parenDepth > 0) {
      lastImport = i + 1;
      for (const ch of t) {
        if (ch === "{") braceDepth++;
        else if (ch === "}" && braceDepth > 0) braceDepth--;
        else if (ch === "(") parenDepth++;
        else if (ch === ")" && parenDepth > 0) parenDepth--;
      }
      continue;
    }
    if (isImportStart(t)) {
      if (!firstImport) firstImport = i + 1;
      lastImport = i + 1;
      started = true;
      for (const ch of t) {
        if (ch === "{") braceDepth++;
        else if (ch === "}" && braceDepth > 0) braceDepth--;
        else if (ch === "(") parenDepth++;
        else if (ch === ")" && parenDepth > 0) parenDepth--;
      }
      continue;
    }
    if (started) break;
    break;
  }
  if (!firstImport || !lastImport) return undefined;
  return { start: 1, end: lastImport };
}

function extractMegaLineMatchWindows(
  line: string,
  findMatches: (line: string) => Array<{ start: number; end: number }>,
  radius = READ_GREP_MEGA_LINE_RADIUS,
  maxWindows = READ_GREP_MEGA_LINE_MAX_WINDOWS,
): string {
  const hits = findMatches(line);
  if (hits.length === 0) {
    return `${line.slice(0, radius * 2)}… [${Math.max(0, line.length - radius * 2)} chars omitted]`;
  }
  const merged: Array<{ start: number; end: number }> = [];
  for (const hit of hits) {
    const wStart = Math.max(0, hit.start - radius);
    const wEnd = Math.min(line.length, hit.end + radius);
    const prev = merged[merged.length - 1];
    if (prev && wStart <= prev.end + 16 && (wEnd - prev.start) <= radius * 4) {
      prev.end = Math.max(prev.end, wEnd);
    } else {
      merged.push({ start: wStart, end: wEnd });
      if (merged.length >= maxWindows) break;
    }
  }
  const parts = merged.map(w => {
    const lead = w.start > 0 ? "…" : "";
    const trail = w.end < line.length ? "…" : "";
    return `@[chars ${w.start + 1}..${w.end} of ${line.length}]: ${lead}${line.slice(w.start, w.end)}${trail}`;
  });
  const extra = hits.length > merged.length ? ` (+${hits.length - merged.length} more match(es) on line)` : "";
  return `${parts.join("  |  ")}${extra}`;
}

export function parseInlineReadGrepShorthand(raw: string): { path: string; grep?: string } {
  const trimmed = String(raw ?? "").trim();
  const m = INLINE_READ_GREP_RE.exec(trimmed);
  if (!m || !m[1] || !m[2]) return { path: trimmed };
  const flags = m[3] ?? "";
  return {
    path: m[1].trim(),
    grep: flags ? `/${m[2]}/${flags}` : m[2],
  };
}

function escapeRegExpLiteral(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasUnescapedUppercase(pattern: string): boolean {
  let escaped = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch >= "A" && ch <= "Z") return true;
  }
  return false;
}

function compileReadGrepMatcher(pattern: string): {
  test: (line: string) => boolean;
  findMatches: (line: string) => Array<{ start: number; end: number }>;
  mode: "regex" | "literal";
} {
  const build = (re: RegExp, mode: "regex" | "literal") => {
    const globalFlags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
    const findMatches = (line: string): Array<{ start: number; end: number }> => {
      const out: Array<{ start: number; end: number }> = [];
      const g = new RegExp(re.source, globalFlags);
      let m: RegExpExecArray | null;
      while ((m = g.exec(line)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        out.push({ start, end });
        if (out.length >= 64) break;
        if (m[0].length === 0) g.lastIndex++;
      }
      return out;
    };
    return { test: (line: string) => re.test(line), findMatches, mode };
  };
  let trimmed = String(pattern ?? "");
  const slashMatch = /^\/(.+)\/([ims]*)$/.exec(trimmed);
  if (slashMatch && slashMatch[1]) {
    const body = slashMatch[1];
    const flags = slashMatch[2] ?? "";
    try {
      return build(new RegExp(body, flags), "regex");
    } catch {
      return build(new RegExp(escapeRegExpLiteral(body), flags.includes("i") ? "i" : ""), "literal");
    }
  }
  let inlineFlags = "";
  const inlineFlagPrefix = /^\(\?([ims]+)\)/.exec(trimmed);
  if (inlineFlagPrefix) {
    inlineFlags = inlineFlagPrefix[1]!;
    trimmed = trimmed.slice(inlineFlagPrefix[0].length);
  } else {
    const inlineGroup = /^\(\?([ims]+):([\s\S]+)\)$/.exec(trimmed);
    if (inlineGroup) {
      inlineFlags = inlineGroup[1]!;
      trimmed = inlineGroup[2]!;
    }
  }
  const baseFlags = inlineFlags || (hasUnescapedUppercase(trimmed) ? "" : "i");
  const dedupedFlags = [...new Set(baseFlags.split(""))].join("");
  try {
    return build(new RegExp(trimmed, dedupedFlags), "regex");
  } catch {
    const litFlags = dedupedFlags.includes("i") ? "i" : "";
    return build(new RegExp(escapeRegExpLiteral(trimmed), litFlags), "literal");
  }
}

function extractMarkdownHeadingBlocks(lines: readonly string[]): SnapshotBlock[] {
  const headings: Array<{ line: number; level: number; label: string }> = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (FENCE_OPEN_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = ATX_HEADING_RE.exec(line);
    if (m) {
      headings.push({ line: i + 1, level: m[1]!.length, label: m[2]!.trim() });
    }
  }
  const blocks: SnapshotBlock[] = [];
  for (let i = 0; i < headings.length; i++) {
    const cur = headings[i]!;
    let end = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= cur.level) {
        end = headings[j]!.line - 1;
        break;
      }
    }
    if (end >= cur.line) {
      blocks.push({ start: cur.line, end, kind: "heading", label: cur.label });
    }
  }
  return blocks;
}

function resolveEnclosingChainForLine(
  lineNo: number,
  blocks: readonly SnapshotBlock[],
  symbolInfos: readonly { block: SnapshotBlock; name: string; parent?: string }[],
): string | undefined {
  const infoByBlock = new Map<SnapshotBlock, { name: string; parent?: string }>();
  for (const info of symbolInfos) infoByBlock.set(info.block, info);
  const enclosing = blocks
    .filter(b => b.start <= lineNo && lineNo <= b.end)
    .sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
  if (enclosing.length === 0) return undefined;
  const parts: string[] = [];
  for (const b of enclosing) {
    const info = infoByBlock.get(b);
    const label = (info?.name || b.label || "").trim();
    if (!label) continue;
    if (parts[parts.length - 1] !== label) parts.push(label);
  }
  if (parts.length === 0) return undefined;
  return parts.join(" > ");
}

export interface ReadGrepResult extends ReadExactResult {
  matchedWindows?: number;
  totalWindows?: number;
  matchedLineCount?: number;
  grepMode?: "regex" | "literal";
}

export async function renderReadGrep(params: {
  cwd: string;
  path: string;
  grep: string;
  context?: number;
  signal?: AbortSignal;
  inCodemode?: boolean;
  redactSecrets?: boolean;
}): Promise<ReadGrepResult> {
  const inlineParsed = parseInlineReadGrepShorthand(params.path);
  const cleanPathInput = inlineParsed.path;
  const grepPattern = String(params.grep || inlineParsed.grep || "").trim();
  if (!grepPattern) {
    throw new Error("Read refused: grep pattern must be a non-empty string.");
  }
  const parsedRef = splitPathSelector(cleanPathInput);
  if (isSecretWorkspacePath(cleanPathInput) || isSecretWorkspacePath(parsedRef.filePath)) {
    const err = `Read refused: cannot grep secret/credential file: ${parsedRef.filePath}`;
    return { text: err, displayPath: parsedRef.filePath, complete: false, refused: true, error: err };
  }
  const preflight = await preflightRead({ cwd: params.cwd, path: cleanPathInput, signal: params.signal });
  const { target, absolutePath, canonicalPath, displayPath: display, info, extension: ext } = preflight;
  if (isSecretWorkspacePath(absolutePath) || isSecretWorkspacePath(canonicalPath)) {
    const err = `Read refused: cannot grep secret/credential file: ${display}`;
    return { text: err, displayPath: display, canonicalPath, complete: false, refused: true, error: err };
  }
  if (preflight.isDirectory) {
    const err = `Read refused: ${display} is a directory. Use grep({ pattern, paths: [${JSON.stringify(display)}] }) for directory search.`;
    return { text: err, displayPath: display, canonicalPath, complete: false, refused: true, error: err };
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    const err = `Read refused: ${display} is an image; grep requires a text file.`;
    return { text: err, displayPath: display, canonicalPath, complete: false, refused: true, error: err };
  }

  const safe = await readTextFileSafely(absolutePath, {
    maxBytes: Math.max(DEFAULT_TAGGED_READ_BYTES, READ_GREP_MAX_BYTES),
    signal: params.signal,
  });
  if (!safe.ok) {
    const err = `Read refused: ${display} (${formatBytes(info.size)}) could not be read safely for grep (${safe.reason}).`;
    return { text: err, displayPath: display, canonicalPath, complete: false, refused: true, error: err };
  }

  const { text: stripped } = stripBom(safe.text);
  const normalized = normalizeToLF(stripped);
  const { lines } = splitLogicalLines(normalized);
  const isWebCache = isWebCacheFile(canonicalPath);
  const allowSnapshotTag = !isWebCache && Buffer.byteLength(normalized, "utf8") <= DEFAULT_TAGGED_READ_BYTES;
  const tag = allowSnapshotTag ? computeTag(normalized) : undefined;

  // Optional explicit line-range bounds (e.g. continuation `big.ts:500-` with grep)
  let scanIntervals: Interval[] = lines.length > 0 ? [{ start: 1, end: lines.length }] : [];
  if (target.selector) {
    try {
      const parsedRanges = parseLineRanges(target.selector, lines.length);
      if (parsedRanges.length > 0) scanIntervals = parsedRanges;
    } catch {
      // Ignore non-numeric selectors when grepping; scan full file.
    }
  }

  const matcher = compileReadGrepMatcher(grepPattern);
  const matchLines: number[] = [];
  for (const iv of scanIntervals) {
    const start = Math.max(1, iv.start);
    const end = Math.min(lines.length, iv.end);
    for (let ln = start; ln <= end; ln++) {
      if (matcher.test(lines[ln - 1] ?? "")) {
        matchLines.push(ln);
      }
    }
  }

  const header = tag ? formatHeader(display, tag) : `[${display}]`;
  if (matchLines.length === 0) {
    const scopeLabel = target.selector ? `in ${display}:${target.selector}` : "in file";
    const badge = `[MATCHED 0 windows (0/${lines.length} lines) · EXHAUSTIVE ${scopeLabel}]`;
    const outText = `${badge}\n${header}\nNo matches for ${JSON.stringify(grepPattern)} in ${display} (${lines.length} lines).`;
    return {
      text: outText,
      rawText: "",
      ...(tag ? { tag } : {}),
      canonicalPath,
      displayPath: display,
      intervals: [],
      lineCount: lines.length,
      complete: true,
      matchedWindows: 0,
      totalWindows: 0,
      matchedLineCount: 0,
      grepMode: matcher.mode,
    };
  }

  const isJsonDataFile = JSON_DATA_EXT_RE.test(canonicalPath || display);
  const hasMegaMatchLine = matchLines.some(ln => (lines[ln - 1]?.length ?? 0) > READ_GREP_MEGA_LINE_THRESHOLD);
  const defaultContext = isJsonDataFile && hasMegaMatchLine ? 0 : READ_GREP_DEFAULT_CONTEXT;
  const ctxRadius = Math.max(
    0,
    Math.min(
      READ_GREP_MAX_CONTEXT,
      Number.isFinite(params.context) ? Math.trunc(params.context!) : defaultContext,
    ),
  );
  const windows: Array<{ start: number; end: number; matchLines: number[] }> = [];
  for (const ln of matchLines) {
    const wStart = Math.max(1, ln - ctxRadius);
    const wEnd = Math.min(lines.length, ln + ctxRadius);
    const prev = windows[windows.length - 1];
    if (prev && wStart <= prev.end + 1) {
      prev.end = Math.max(prev.end, wEnd);
      prev.matchLines.push(ln);
    } else {
      windows.push({ start: wStart, end: wEnd, matchLines: [ln] });
    }
  }

  // Resolve enclosing AST symbols (or Markdown headings) for `Within: Class > method` headers.
  let structuralBlocks: SnapshotBlock[] = [];
  let symbolInfos: Array<{ block: SnapshotBlock; name: string; parent?: string }> = [];
  if (ext === ".md" || ext === ".mdx" || ext === ".markdown") {
    structuralBlocks = extractMarkdownHeadingBlocks(lines);
  } else if (Buffer.byteLength(normalized, "utf8") <= DEFAULT_TAGGED_READ_BYTES) {
    const resolvedBlocks = await resolveStructuralBlocks({
      path: canonicalPath,
      text: normalized,
      timeoutMs: 2_500,
      signal: params.signal,
    }).catch(() => undefined);
    if (resolvedBlocks?.blocks?.length) {
      structuralBlocks = resolvedBlocks.blocks;
      symbolInfos = extractBlockSymbolInfo(structuralBlocks, lines);
    }
  }

  // Monolith orientation on code files >300L:
  // (1) Expand <=6 small hits to their enclosing AST function/JSX block (<=60L) unless context:0.
  const isMonolithCode = MONOLITH_CODE_EXTS.has(ext) && lines.length > MONOLITH_CODE_MIN_LINES;
  let effectiveWindows = windows;
  if (
    isMonolithCode
    && params.context !== 0
    && windows.length <= MONOLITH_AST_EXPAND_MAX_WINDOWS
    && structuralBlocks.length > 0
  ) {
    const expanded: Array<{ start: number; end: number; matchLines: number[] }> = [];
    for (const w of windows) {
      let nextStart = w.start;
      let nextEnd = w.end;
      const inner = structuralBlocks
        .filter(b => b.kind !== "heading" && b.start <= w.matchLines[0]! && w.matchLines[0]! <= b.end && (b.end - b.start + 1) <= MONOLITH_AST_EXPAND_MAX_BLOCK_LINES)
        .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
      if (inner) {
        nextStart = Math.min(nextStart, inner.start);
        nextEnd = Math.max(nextEnd, inner.end);
      }
      const prev = expanded[expanded.length - 1];
      if (prev && nextStart <= prev.end + 1) {
        prev.end = Math.max(prev.end, nextEnd);
        prev.matchLines = [...new Set([...prev.matchLines, ...w.matchLines])].sort((a, b) => a - b);
      } else {
        expanded.push({ start: nextStart, end: nextEnd, matchLines: [...w.matchLines] });
      }
    }
    effectiveWindows = expanded;
  }

  const tokenCeiling = params.inCodemode ? Number.MAX_SAFE_INTEGER : READ_TEXT_TOKENS;
  const renderedBlocks: string[] = [];
  const deliveredIntervals: Interval[] = [];
  let deliveredLineCount = 0;
  let usedTokens = referenceTokenCount(`${header}\n[MATCHED 999/999 windows (99999/99999 lines) · EXHAUSTIVE in file]\n`) + 40;
  let capped = false;
  let nextWindowStart: number | undefined;

  // (2) Prepend compact `[Imports: L1..importEnd]` (<=25L) on monolith code files >300L
  // when the first matched window does not already include the leading imports header.
  let importsBanner = "";
  if (isMonolithCode && effectiveWindows.length > 0) {
    const imp = extractLeadingImportsBlock(lines, ext);
    if (imp && effectiveWindows[0]!.start > imp.end) {
      const impCount = imp.end - imp.start + 1;
      const showEnd = impCount > MONOLITH_IMPORTS_MAX_LINES ? imp.start + 21 : imp.end;
      const impLines = lines.slice(imp.start - 1, showEnd);
      const rawImp = formatNumberedLines(impLines, imp.start);
      const safeImp = params.redactSecrets ? redactText(rawImp) : rawImp;
      const omittedNote = showEnd < imp.end ? `\n… (+${imp.end - showEnd} more import lines in L1..${imp.end})` : "";
      const candidateBanner = `[Imports: L${imp.start}..${imp.end}]\n${safeImp}${omittedNote}`;
      const bannerTokens = referenceTokenCount(candidateBanner) + 6;
      if (usedTokens + bannerTokens < tokenCeiling * 0.4) {
        importsBanner = candidateBanner;
        usedTokens += bannerTokens;
        deliveredIntervals.push({ start: imp.start, end: showEnd });
      }
    }
  }

  const matchLineSet = new Set(matchLines);
  let anyMegaWindowed = false;
  for (let i = 0; i < effectiveWindows.length; i++) {
    const w = effectiveWindows[i]!;
    const within = resolveEnclosingChainForLine(w.matchLines[0]!, structuralBlocks, symbolInfos);
    const sliceLines = lines.slice(w.start - 1, w.end).map((rawLine, idx) => {
      const ln = w.start + idx;
      const isMatch = matchLineSet.has(ln);
      if (rawLine.length > READ_GREP_MEGA_LINE_THRESHOLD) {
        anyMegaWindowed = true;
        if (isMatch) {
          return extractMegaLineMatchWindows(rawLine, matcher.findMatches);
        }
        return `${rawLine.slice(0, 180)}… [${rawLine.length - 180} chars omitted]`;
      }
      if (isJsonDataFile) {
        return collapseJsonOpaqueBlobsInLine(rawLine).line;
      }
      return rawLine;
    });
    const rawSlice = formatNumberedLines(sliceLines, w.start);
    const safeSlice = params.redactSecrets ? redactText(rawSlice) : rawSlice;
    const chunk = within ? `Within: ${within}\n${safeSlice}` : safeSlice;
    const chunkTokens = referenceTokenCount(chunk) + 4;
    if (i > 0 && usedTokens + chunkTokens > tokenCeiling) {
      capped = true;
      nextWindowStart = w.start;
      break;
    }
    renderedBlocks.push(chunk);
    deliveredIntervals.push({ start: w.start, end: w.end });
    deliveredLineCount += (w.end - w.start + 1);
    usedTokens += chunkTokens;
  }

  const shownWindows = renderedBlocks.length;
  const totalWindows = effectiveWindows.length;
  const scopeNote = target.selector ? `in ${display}:${target.selector}` : "in file";
  const badge = capped
    ? `[MATCHED ${shownWindows}/${totalWindows} windows (${deliveredLineCount}/${lines.length} lines) · PARTIAL ${scopeNote} (capped)]`
    : `[MATCHED ${totalWindows} windows (${deliveredLineCount}/${lines.length} lines) · EXHAUSTIVE ${scopeNote}]`;
  const continuation = capped && nextWindowStart !== undefined
    ? `\n… ${totalWindows - shownWindows} more window(s) omitted; continue with read({ path: ${JSON.stringify(`${display}:${nextWindowStart}-`)}, grep: ${JSON.stringify(grepPattern)} })`
    : "";

  const bodyParts = importsBanner ? [importsBanner, renderedBlocks.join("\n…\n")] : [renderedBlocks.join("\n…\n")];
  const body = bodyParts.join("\n\n");
  const outText = `${badge}\n${header}\n${body}${continuation}`;
  const rawOut = params.redactSecrets
    ? redactText(rawTextFromIntervals(lines, deliveredIntervals))
    : rawTextFromIntervals(lines, deliveredIntervals);

  // Register exact delivered intervals + #HASH in SnapshotStore so Turn-2 edit lands with 0 extra reads!
  let finalTag = tag;
  let finalDigest: string | undefined;
  if (allowSnapshotTag && !anyMegaWindowed && deliveredIntervals.length > 0) {
    const deliveredSeenLines = lineNumbersFromIntervals(deliveredIntervals);
    const deliveredBlocks = structuralBlocks.filter(b =>
      deliveredIntervals.some(iv => iv.start <= b.start && iv.end >= b.end),
    );
    const snap = snapshots.record(canonicalPath, normalized, deliveredSeenLines, deliveredBlocks);
    finalTag = snap.tag;
    finalDigest = snap.digest;
  }

  return {
    text: outText,
    rawText: rawOut,
    ...(finalTag ? { tag: finalTag } : {}),
    ...(finalDigest ? { digest: finalDigest } : {}),
    canonicalPath,
    displayPath: display,
    intervals: deliveredIntervals,
    blocks: structuralBlocks.filter(b => deliveredIntervals.some(iv => iv.start <= b.start && iv.end >= b.end)),
    lineCount: lines.length,
    complete: !capped,
    matchedWindows: shownWindows,
    totalWindows,
    matchedLineCount: deliveredLineCount,
    grepMode: matcher.mode,
  };
}
