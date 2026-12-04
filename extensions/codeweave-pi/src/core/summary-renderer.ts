import { extname } from "node:path";
import { normalizeSummaryResult } from "./summary-normalize.ts";
import { runSummaryProvider, type SmartSummaryProvider, type SummaryEntry, type SummaryInput, type SummaryResult } from "./smart-summary-provider.ts";
import type { SnapshotBlock } from "./snapshot-store.ts";
import { resolveStructuralBlocks } from "./structural-block-resolver.ts";
import { localConfigTextProvider } from "../providers/local-config-text-provider.ts";
import { localMarkdownProvider } from "../providers/local-markdown-provider.ts";
import { localSourceHeuristicProvider } from "../providers/local-source-heuristic-provider.ts";
import { piNavSmartSummaryProvider } from "../providers/pi-nav-smart-summary-provider.ts";

export interface SummaryParams {
  cwd: string;
  displayPath: string;
  absolutePath: string;
  normalized?: string;
  lines?: string[];
  kind?: "file" | "directory";
  sizeBytes?: number;
}

export interface RenderSmartSummaryOptions {
  providers?: SmartSummaryProvider[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RenderedSmartSummary {
  text: string;
  blocks: SnapshotBlock[];
}

export const DEFAULT_SUMMARY_PROVIDERS: SmartSummaryProvider[] = [
  piNavSmartSummaryProvider,
  localMarkdownProvider,
  localSourceHeuristicProvider,
  localConfigTextProvider,
];



export async function renderSmartSummary(params: SummaryParams, options: RenderSmartSummaryOptions = {}): Promise<string | undefined> {
  return (await renderSmartSummaryWithMetadata(params, options))?.text;
}

export async function renderSmartSummaryWithMetadata(params: SummaryParams, options: RenderSmartSummaryOptions = {}): Promise<RenderedSmartSummary | undefined> {
  const input: SummaryInput = {
    cwd: params.cwd,
    absolutePath: params.absolutePath,
    displayPath: params.displayPath,
    kind: params.kind ?? "file",
    text: params.normalized,
    lines: params.lines,
    sizeBytes: params.sizeBytes ?? params.normalized?.length,
    extension: extname(params.absolutePath).toLowerCase(),
  };

  const render = async (result: SummaryResult | null): Promise<RenderedSmartSummary | undefined> => {
    const text = normalizeSummaryResult(input, result);
    if (!text) return undefined;
    const structural = await resolveStructuralBlocks({ path: input.absolutePath, text: input.text ?? "", timeoutMs: options.timeoutMs ?? 2_000, signal: options.signal });
    const blocks = structural ? visibleStructuralBlocks(structural.blocks, text, input.lines) : editableBlocks(result?.entries ?? [], text, input.lines);
    const isJsonLike = /\.(?:json|jsonl|ndjson)$/i.test(input.displayPath);
    const isNonSymbolConfig = /\.(?:jsonc|yaml|yml|toml|lock|sum|ini|cfg|csv|tsv|xml|txt|log)$/i.test(input.displayPath);
    const jsonOverview = isJsonLike ? summarizeJsonTopLevel(input.displayPath, input.text) : undefined;
    const narrowHint = isJsonLike
      ? `Narrow: read(${JSON.stringify(`${input.displayPath}::key`)}) or read(${JSON.stringify(`${input.displayPath}::?term`)})`
      : isNonSymbolConfig
        ? `Narrow: read(${JSON.stringify(`${input.displayPath}:1..80`)}) or read(${JSON.stringify(`${input.displayPath}?/pattern/`)})`
        : `Narrow: read(${JSON.stringify(`${input.displayPath}::Symbol`)}) or read(${JSON.stringify(`${input.displayPath}?/pattern/`)})`;
    const suffixParts = [
      ...(jsonOverview ? [jsonOverview] : []),
      ...(blocks.length ? [formatBlockHint(blocks)] : []),
      narrowHint,
    ];
    const suffix = suffixParts.join("\n");
    return { text: `${text}\n\n${suffix}`, blocks };
  };

  // Wave 8: Structural JSON Key-Map Outline on bare `read("big.json")` instead of generic line-outline noise.
  if (input.extension === ".json" && input.text) {
    const jsonOutline = renderStructuralJsonOutline(input.displayPath, input.text, input.lines, input.sizeBytes);
    if (jsonOutline) {
      return { text: jsonOutline, blocks: [] };
    }
  }

  const providers = [...(options.providers ?? DEFAULT_SUMMARY_PROVIDERS)].sort((a, b) => a.priority - b.priority);
  const native = providers.find(provider => provider.name === "native-smart-read" && provider.canHandle(input));
  if (native) {
    const rendered = await render(await runSummaryProvider(native, input, { signal: options.signal, timeoutMs: options.timeoutMs }));
    if (rendered) return rendered;
  }
  // Read summarization is a presentation optimization, not prepared project
  // intelligence. A bounded local structural provider is preferable to forcing
  // a second range read when the native summarizer is temporarily unavailable.
  for (const provider of providers) {
    if (provider === native || !provider.canHandle(input)) continue;
    const rendered = await render(await runSummaryProvider(provider, input, { signal: options.signal, timeoutMs: options.timeoutMs }));
    if (rendered) return rendered;
  }
  return native ? { text: nativeSmartReadUnavailable(input), blocks: [] } : undefined;
}

function visibleStructuralBlocks(blocks: SnapshotBlock[], rendered: string, lines?: string[]): SnapshotBlock[] {
  const completeRows = completeRenderedRows(rendered);
  return blocks.filter(block => block.start >= 1 && block.end > block.start && (lines === undefined || block.end <= lines.length) && completeRows.has(block.start) && completeRows.has(block.end));
}

function completeRenderedRows(rendered: string): Set<number> {
  return new Set(rendered.split("\n").flatMap(row => {
    const match = /^(\d+):/.exec(row);
    return match ? [Number(match[1])] : [];
  }));
}

function editableBlocks(entries: SummaryEntry[], rendered: string, lines?: string[]): SnapshotBlock[] {
  const completeRows = completeRenderedRows(rendered);
  const blocks: SnapshotBlock[] = [];
  const visit = (entry: SummaryEntry) => {
    const start = entry.start;
    const end = entry.end;
    if ((entry.confidence === "high" || entry.confidence === "medium") && (entry.kind === "function" || entry.kind === "class" || entry.kind === "heading") && typeof start === "number" && typeof end === "number" && Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end > start && (lines === undefined || end <= lines.length) && completeRows.has(start) && completeRows.has(end) && blockBoundaryLooksSafe(entry.kind, start, end, lines)) {
      blocks.push({ start, end, kind: entry.kind, label: entry.label, parser: "deterministic-local" });
    }
    for (const child of entry.children ?? []) visit(child);
  };
  for (const entry of entries) visit(entry);
  return blocks;
}

function formatBlockHint(blocks: SnapshotBlock[]): string {
  const shown = blocks.slice(0, 4).map(block => `line ${block.start} ${block.label} → ${block.start}..${block.end}`).join("; ");
  const extra = blocks.length > 4 ? `; … ${blocks.length - 4} more` : "";
  return `[Certified whole-block anchors: ${shown}${extra}. Use REPLACE/DELETE BLOCK AT N or INSERT AFTER BLOCK AT N only for these opening lines.]`;
}

function summarizeJsonTopLevel(displayPath: string, rawText: string | undefined): string | undefined {
  if (!rawText || rawText.length > 2 * 1024 * 1024) return undefined;
  const isJsonl = /\.(?:jsonl|ndjson)$/i.test(displayPath);
  try {
    if (isJsonl) {
      const nonEmpty = rawText.split(/\r?\n/).filter(l => l.trim().length > 0);
      if (nonEmpty.length === 0) return undefined;
      let sampleKeys: string[] = [];
      try {
        const first = JSON.parse(nonEmpty[0]!);
        if (first && typeof first === "object" && !Array.isArray(first)) {
          sampleKeys = Object.keys(first as Record<string, unknown>);
        }
      } catch {}
      const keysTag = sampleKeys.length > 0
        ? ` · keys (${sampleKeys.length}): ${sampleKeys.slice(0, 10).join(", ")}${sampleKeys.length > 10 ? ` (+${sampleKeys.length - 10} more)` : ""}`
        : "";
      return `[JSONL summary: ${nonEmpty.length} rows${keysTag}]`;
    }
    const parsed = JSON.parse(rawText);
    if (Array.isArray(parsed)) {
      let itemKeysTag = "";
      const firstObj = parsed.find(x => x && typeof x === "object" && !Array.isArray(x));
      if (firstObj) {
        const keys = Object.keys(firstObj as Record<string, unknown>);
        itemKeysTag = ` · item keys (${keys.length}): ${keys.slice(0, 10).join(", ")}${keys.length > 10 ? ` (+${keys.length - 10} more)` : ""}`;
      }
      return `[JSON summary: top-level array (${parsed.length} items)${itemKeysTag}]`;
    }
    if (parsed && typeof parsed === "object") {
      const entries = Object.entries(parsed as Record<string, unknown>);
      const fmtEntry = ([k, v]: [string, unknown]): string => {
        if (Array.isArray(v)) return `${k} [${v.length}]`;
        if (v && typeof v === "object") return `${k} {${Object.keys(v as Record<string, unknown>).length}}`;
        return k;
      };
      const shown = entries.slice(0, 12).map(fmtEntry).join(", ");
      const extra = entries.length > 12 ? ` (+${entries.length - 12} more)` : "";
      return `[JSON top-level keys (${entries.length}): ${shown}${extra}]`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface JsonValueSpan {
  startLine: number;
  endLine: number;
  items?: Array<{ startLine: number; endLine: number }>;
}

/** Fast single-pass JSON line-span scanner for top-level object keys and array element line ranges. */
function scanJsonStructureSpans(rawText: string): {
  rootKind: "object" | "array" | "other";
  objectKeys: Map<string, JsonValueSpan>;
  rootArrayItems: Array<{ startLine: number; endLine: number }>;
} {
  const objectKeys = new Map<string, JsonValueSpan>();
  const rootArrayItems: Array<{ startLine: number; endLine: number }> = [];
  const n = rawText.length;
  let i = 0;
  let line = 1;

  const skipWs = () => {
    while (i < n) {
      const c = rawText.charCodeAt(i);
      if (c === 10) { line++; i++; }
      else if (c === 32 || c === 9 || c === 13) i++;
      else break;
    }
  };

  const readString = (): string => {
    const start = i;
    i++;
    while (i < n) {
      const ch = rawText.charCodeAt(i);
      if (ch === 92) {
        i++;
        if (i < n && rawText.charCodeAt(i) === 10) line++;
        i++;
        continue;
      }
      if (ch === 10) line++;
      if (ch === 34) {
        i++;
        try { return JSON.parse(rawText.slice(start, i)); }
        catch { return rawText.slice(start + 1, i - 1); }
      }
      i++;
    }
    return rawText.slice(start + 1);
  };

  const skipValue = (captureArrayItemsLimit = 0): JsonValueSpan => {
    skipWs();
    const startLine = line;
    const items: Array<{ startLine: number; endLine: number }> | undefined = captureArrayItemsLimit > 0 ? [] : undefined;
    const ch = rawText[i];
    if (ch === '"') {
      readString();
      return { startLine, endLine: line };
    }
    if (ch === "{") {
      i++;
      skipWs();
      if (rawText[i] === "}") { i++; return { startLine, endLine: line }; }
      while (i < n) {
        skipWs();
        if (rawText[i] === '"') readString();
        skipWs();
        if (rawText[i] === ":") i++;
        skipValue(0);
        skipWs();
        if (rawText[i] === ",") { i++; continue; }
        if (rawText[i] === "}") { i++; break; }
        break;
      }
      return { startLine, endLine: line };
    }
    if (ch === "[") {
      i++;
      skipWs();
      if (rawText[i] === "]") { i++; return { startLine, endLine: line, ...(items ? { items } : {}) }; }
      while (i < n) {
        const elSpan = skipValue(0);
        if (items && items.length < captureArrayItemsLimit) {
          items.push({ startLine: elSpan.startLine, endLine: elSpan.endLine });
        }
        skipWs();
        if (rawText[i] === ",") { i++; continue; }
        if (rawText[i] === "]") { i++; break; }
        break;
      }
      return { startLine, endLine: line, ...(items ? { items } : {}) };
    }
    while (i < n) {
      const c = rawText.charCodeAt(i);
      if (c === 44 || c === 125 || c === 93 || c === 32 || c === 9 || c === 10 || c === 13) break;
      i++;
    }
    return { startLine, endLine: line };
  };

  skipWs();
  if (rawText[i] === "{") {
    i++;
    skipWs();
    if (rawText[i] === "}") return { rootKind: "object", objectKeys, rootArrayItems };
    while (i < n) {
      skipWs();
      const keyStartLine = line;
      if (rawText[i] !== '"') break;
      const key = readString();
      skipWs();
      if (rawText[i] === ":") i++;
      const valSpan = skipValue(4);
      objectKeys.set(key, {
        startLine: keyStartLine,
        endLine: valSpan.endLine,
        ...(valSpan.items ? { items: valSpan.items } : {}),
      });
      skipWs();
      if (rawText[i] === ",") { i++; continue; }
      if (rawText[i] === "}") { i++; break; }
      break;
    }
    return { rootKind: "object", objectKeys, rootArrayItems };
  }
  if (rawText[i] === "[") {
    const span = skipValue(6);
    return { rootKind: "array", objectKeys, rootArrayItems: span.items ?? [] };
  }
  return { rootKind: "other", objectKeys, rootArrayItems };
}

const JSON_ITEM_LABEL_KEYS = ["id", "slug", "key", "code", "name", "title", "label", "type", "route", "path"] as const;

function formatJsonItemLabel(item: unknown): string {
  if (item === null || item === undefined) return String(item);
  if (typeof item === "string") return JSON.stringify(item.length > 44 ? `${item.slice(0, 41)}…` : item);
  if (typeof item !== "object") return String(item);
  if (Array.isArray(item)) return `array[${item.length}]`;
  const rec = item as Record<string, unknown>;
  const picked: string[] = [];
  for (const k of JSON_ITEM_LABEL_KEYS) {
    const v = rec[k];
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      const rendered = typeof v === "string"
        ? JSON.stringify(v.length > 32 ? `${v.slice(0, 29)}…` : v)
        : String(v);
      picked.push(`${k}=${rendered}`);
      if (picked.length >= 2) break;
    }
  }
  if (picked.length > 0) return picked.join(", ");
  const keys = Object.keys(rec);
  return keys.length > 0 ? `{${keys.slice(0, 4).join(", ")}${keys.length > 4 ? ", …" : ""}}` : "{}";
}

function formatLineSpan(startLine: number, endLine: number): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}..L${endLine}`;
}

function renderStructuralJsonOutline(
  displayPath: string,
  rawText: string,
  lines: string[] | undefined,
  sizeBytes: number | undefined,
): string | undefined {
  if (rawText.length > 4 * 1024 * 1024) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  const lineCount = lines?.length ?? rawText.split(/\r?\n/).length;
  const bytes = sizeBytes ?? Buffer.byteLength(rawText, "utf8");
  const sizeLabel = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
  const spans = scanJsonStructureSpans(rawText);
  const topSummary = summarizeJsonTopLevel(displayPath, rawText);
  const narrowHint = `Narrow: read(${JSON.stringify(`${displayPath}::key`)}) or read(${JSON.stringify(`${displayPath}::?term`)})`;

  const out: string[] = [
    `[${displayPath} · Structural JSON Key-Map (${sizeLabel} · ${lineCount.toLocaleString("en-US")} lines)]`,
  ];
  if (topSummary) out.push(topSummary);

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed as Record<string, unknown>);
    const MAX_KEYS = 28;
    for (const [k, v] of entries.slice(0, MAX_KEYS)) {
      const sp = spans.objectKeys.get(k);
      const loc = sp ? `${formatLineSpan(sp.startLine, sp.endLine)} · ` : "";
      if (Array.isArray(v)) {
        out.push(`  ${k} (${loc}array[${v.length}]):`);
        const previewCount = Math.min(3, v.length);
        for (let idx = 0; idx < previewCount; idx++) {
          const itemSp = sp?.items?.[idx];
          const itemLoc = itemSp ? `${formatLineSpan(itemSp.startLine, itemSp.endLine)} · ` : "";
          out.push(`    [${idx}] ${itemLoc}${formatJsonItemLabel(v[idx])}`);
        }
        if (v.length > previewCount) {
          out.push(`    … (+${v.length - previewCount} more items)`);
        }
      } else if (v && typeof v === "object") {
        const subKeys = Object.keys(v as Record<string, unknown>);
        const previewKeys = subKeys.slice(0, 6).join(", ");
        const extraSub = subKeys.length > 6 ? `, +${subKeys.length - 6}` : "";
        out.push(`  ${k} (${loc}object {${subKeys.length}}${previewKeys ? `: ${previewKeys}${extraSub}` : ""})`);
      } else {
        out.push(`  ${k} (${loc}${formatJsonItemLabel(v)})`);
      }
    }
    if (entries.length > MAX_KEYS) {
      out.push(`  … (+${entries.length - MAX_KEYS} more top-level keys)`);
    }
  } else if (Array.isArray(parsed)) {
    const previewCount = Math.min(5, parsed.length);
    for (let idx = 0; idx < previewCount; idx++) {
      const itemSp = spans.rootArrayItems[idx];
      const itemLoc = itemSp ? `${formatLineSpan(itemSp.startLine, itemSp.endLine)} · ` : "";
      out.push(`  [${idx}] ${itemLoc}${formatJsonItemLabel(parsed[idx])}`);
    }
    if (parsed.length > previewCount) {
      out.push(`  … (+${parsed.length - previewCount} more items)`);
    }
  } else {
    return undefined;
  }

  out.push("", narrowHint);
  return out.join("\n");
}
function blockBoundaryLooksSafe(kind: SnapshotBlock["kind"], start: number, end: number, lines?: string[]): boolean {
  if (!lines) return false;
  const opening = (lines[start - 1] ?? "").trim();
  const closing = (lines[end - 1] ?? "").trim();
  if (kind === "heading") return /^#{1,6}\s+\S/.test(opening);
  if (!/\b(?:function|class|interface|struct|impl|trait|object|fn|func)\b/.test(opening)) return false;
  if (!/^}[;,)\]]*(?:\s*\/\/.*)?$/.test(closing)) return false;
  return braceSpanIsExact(lines, start, end);
}

function braceSpanIsExact(lines: string[], start: number, end: number): boolean {
  let depth = 0;
  let sawOpening = false;
  let blockComment = false;
  let quote: "'" | '"' | "`" | undefined;
  let escaped = false;
  for (let lineNumber = start; lineNumber <= end; lineNumber++) {
    const line = lines[lineNumber - 1] ?? "";
    for (let index = 0; index < line.length; index++) {
      const char = line[index]!;
      const next = line[index + 1];
      if (blockComment) {
        if (char === "*" && next === "/") { blockComment = false; index++; }
        continue;
      }
      if (quote) {
        if (escaped) { escaped = false; continue; }
        if (char === "\\") { escaped = true; continue; }
        if (char === quote) quote = undefined;
        continue;
      }
      if (char === "/" && next === "/") break;
      if (char === "/" && next === "*") { blockComment = true; index++; continue; }
      if (char === "'" || char === '"' || char === "`") { quote = char; continue; }
      if (char === "{") { depth++; sawOpening = true; continue; }
      if (char !== "}") continue;
      depth--;
      if (depth < 0 || (depth === 0 && lineNumber < end)) return false;
    }
    if (quote !== "`") { quote = undefined; escaped = false; }
  }
  return sawOpening && depth === 0 && !blockComment && quote === undefined;
}

function nativeSmartReadUnavailable(input: SummaryInput): string {
  const lineText = typeof input.lines?.length === "number" ? `${input.lines.length} lines. ` : "";
  return `[${input.displayPath} · smart read unavailable · no edit hash]\n${lineText}No structural provider returned a usable summary. Read the needed symbol, section, or line range directly.`;
}
