import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";

import { isSectionSelectorChunk } from "./docs-section-ref.ts";
import { callPiNav, type PiNavCaller } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";

export interface SourceInterval {
  start: number;
  end: number;
}

export interface ResolvedSourceSelector {
  intervals: SourceInterval[];
  context: string[];
}

export interface ParsedSourceReference {
  filePath: string;
  selector?: string;
  charRange?: { start: number; end: number };
  raw: boolean;
  explicitSelector: boolean;
  full?: boolean;
  skeleton?: boolean;
  fuzzyMarkdown?: boolean;
}

export const EXPLICIT_SELECTOR_OUTPUT_BUDGET = 64_000;

const RANGE_CHUNK_RE = /^L?(\d+)(?:(\.\.|[-+])L?(\d+)?)?$/i;
const TAIL_CHUNK_RE = /^-(\d+)$/;
const CHAR_WINDOW_SUFFIX_RE = /@chars=(\d+)(?:\.\.|-)(\d+)$/i;
const DATA_FILE_EXT_RE = /\.(?:jsonl?|ndjson|csv|tsv)$/i;
const DATA_SELECTOR_TOKEN_RE = /^(?:\?.+|@?r\d+(?:\s*(?:\.\.|-)\s*@?r?\d+)?|(?:[A-Za-z_$][A-Za-z0-9_$.-]*)?(?:\{[^}]+\}|\[[^\]]+\])+(?::(?:@?r\d+(?:\s*(?:\.\.|-)\s*@?r?\d+)?|\d+\s*(?:\.\.|-)\s*\d+))?|[A-Za-z_$][A-Za-z0-9_$.-]*:(?:@?r\d+(?:\s*(?:\.\.|-)\s*@?r?\d+)?|\d+\s*(?:\.\.|-)\s*\d+))$/i;

export function isDataSelectorToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  return DATA_SELECTOR_TOKEN_RE.test(trimmed);
}

export function normalizeMarkdownSelectorChunk(chunk: string): string {
  return chunk.trim().replace(/\/#(\d+)$/, "#$1");
}

const BRACKETED_PATH_HASH_RE = /^\[([^\]#]+)(?:#[0-9A-Fa-f]{4,16})?\](.*)$/;
const BARE_PATH_HASH_BEFORE_SELECTOR_RE = /^([^:\[\]#]+?)#[0-9A-Fa-f]{4,16}(?=:)/;
const GO_RECEIVER_METHOD_RE = /^\(\*?([A-Za-z_][A-Za-z0-9_]*)\)\.([A-Za-z_][A-Za-z0-9_]*)$/;

export function unwrapSourcePathReference(rawPath: string): string {
  let cur = rawPath;
  const bracketed = BRACKETED_PATH_HASH_RE.exec(cur);
  if (bracketed) {
    cur = `${bracketed[1]!.trim()}${bracketed[2]!}`;
  }
  const bareHash = BARE_PATH_HASH_BEFORE_SELECTOR_RE.exec(cur);
  if (bareHash) {
    cur = `${bareHash[1]!}${cur.slice(bareHash[0].length)}`;
  }
  return cur;
}

export function splitSourceReference(rawPath: string): ParsedSourceReference {
  let candidate = unwrapSourcePathReference(rawPath);
  let raw = false;
  const rawSuffixLength = candidate.toLowerCase().endsWith("::raw") ? 5 : candidate.toLowerCase().endsWith(":raw") ? 4 : 0;
  if (rawSuffixLength) {
    raw = true;
    candidate = candidate.slice(0, -rawSuffixLength);
  }
  let charRange: { start: number; end: number } | undefined;
  const charWin = CHAR_WINDOW_SUFFIX_RE.exec(candidate);
  if (charWin) {
    const cStart = Number.parseInt(charWin[1]!, 10);
    const cEnd = Number.parseInt(charWin[2]!, 10);
    if (Number.isSafeInteger(cStart) && Number.isSafeInteger(cEnd) && cStart >= 1 && cEnd >= cStart) {
      charRange = { start: cStart, end: cEnd };
      candidate = candidate.slice(0, charWin.index);
    }
  }
  // Reserve only the single-colon whole-file form; ::full remains a symbol.
  if (candidate.endsWith(":full") && !candidate.endsWith("::full")) {
    return { filePath: candidate.slice(0, -5), raw, full: raw ? undefined : true, explicitSelector: true };
  }
  // Signature & Control-Flow Skeleton view (`:skeleton` or `::skeleton`).
  if (/::skeleton$/i.test(candidate)) {
    return { filePath: candidate.slice(0, -10), raw, skeleton: true, explicitSelector: true };
  }
  if (/:skeleton$/i.test(candidate)) {
    return { filePath: candidate.slice(0, -9), raw, skeleton: true, explicitSelector: true };
  }
  // Split data-file `::` selectors (e.g. `file.jsonl::rows{message}:8..8`, `data.json::?query`,
  // `data.jsonl::rows:@r0..19`) BEFORE `lastIndexOf(":")` / glob expansion so `{col}` braces
  // inside the selector are never mistaken for shell brace globs in `filePath`.
  const firstDoubleColon = candidate.indexOf("::");
  if (firstDoubleColon > 0) {
    const dataFilePart = candidate.slice(0, firstDoubleColon);
    const dataSel = candidate.slice(firstDoubleColon + 2).trim();
    if (DATA_FILE_EXT_RE.test(dataFilePart) && isDataSelectorToken(dataSel)) {
      return { filePath: dataFilePart, selector: dataSel, ...(charRange ? { charRange } : {}), raw, explicitSelector: true };
    }
  }
  const doubleColon = candidate.lastIndexOf("::");
  if (doubleColon > 0) {
    const filePart = candidate.slice(0, doubleColon);
    const selector = candidate.slice(doubleColon + 2).trim();
    const isMd = /\.mdx?$/i.test(filePart);
    if (isSourceSelectorToken(selector) || (isMd && isMarkdownHeadingQueryToken(selector))) {
      return { filePath: filePart, selector, ...(charRange ? { charRange } : {}), raw, explicitSelector: true, ...(isMd ? { fuzzyMarkdown: true } : {}) };
    }
  }
  const colon = candidate.lastIndexOf(":");
  if (colon > 0) {
    const filePart = candidate.slice(0, colon);
    const selector = candidate.slice(colon + 1).trim();
    const isWindowsDrive = filePart.length === 1 && /^[A-Za-z]$/.test(filePart) && /^[\\/]/.test(selector);
    if (
      !isWindowsDrive
      && (
        isSingleColonSymbolAlias(selector)
        || isSourceSelectorToken(selector)
        || (DATA_FILE_EXT_RE.test(filePart) && isDataSelectorToken(selector))
      )
    ) {
      return { filePath: filePart, selector, ...(charRange ? { charRange } : {}), raw, explicitSelector: true };
    }
  }
  if (raw || charRange) return { filePath: candidate, ...(charRange ? { charRange } : {}), raw, explicitSelector: true };
  return { filePath: candidate, raw: false, explicitSelector: false };
}

/** Pure eligibility only: callers own path probes, admission and source access. */
export function planSourceReference(rawPath: string): {
  literal: ParsedSourceReference;
  legacy: ParsedSourceReference;
  recovery: ParsedSourceReference[];
  recoveryOverflow: boolean;
} {
  const literal = { filePath: rawPath, raw: false, explicitSelector: false };
  const legacy = splitSourceReference(rawPath);
  const unwrapped = unwrapSourcePathReference(rawPath);
  const suffixLength = unwrapped.toLowerCase().endsWith("::raw") ? 5 : unwrapped.toLowerCase().endsWith(":raw") ? 4 : 0;
  const candidate = suffixLength ? unwrapped.slice(0, -suffixLength) : unwrapped;
  const recovery: ParsedSourceReference[] = [];
  const seen = new Set([literal.filePath, legacy.filePath]);
  for (let index = 1; index < candidate.length; index++) {
    if (candidate[index] !== ":") continue;
    // A double delimiter may follow a filename ending in a colon. A single
    // delimiter cannot consume half of a qualified-name delimiter.
    const width = candidate[index + 1] === ":" ? 2 : candidate[index - 1] === ":" ? 0 : 1;
    if (!width) continue;
    const selector = candidate.slice(index + width).trim();
    const chunks = selector.split(",").map(chunk => chunk.trim());
    if (!chunks.some(isQualifiedCodeSymbolChunk) || !chunks.every(chunk =>
      isQualifiedCodeSymbolChunk(chunk) || isSourceSelectorToken(chunk))) continue;
    const filePath = candidate.slice(0, index);
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    if (recovery.length === 16) return { literal, legacy, recovery, recoveryOverflow: true };
    recovery.push({ filePath, selector, raw: Boolean(suffixLength), explicitSelector: true });
  }
  return { literal, legacy, recovery, recoveryOverflow: false };
}

/** Only an absent probe permits another boundary. A selected path is final,
 * including directories and targets subsequently refused by the caller. */
export async function selectSourceReference<T>(
  rawPath: string,
  probe: (filePath: string) => Promise<T | undefined>,
): Promise<{ reference: ParsedSourceReference; evidence: T } | undefined> {
  const literal: ParsedSourceReference = { filePath: rawPath, raw: false, explicitSelector: false };
  const literalEvidence = await probe(literal.filePath);
  if (literalEvidence !== undefined) return { reference: literal, evidence: literalEvidence };
  const legacy = splitSourceReference(rawPath);
  if (legacy.filePath !== literal.filePath) {
    const evidence = await probe(legacy.filePath);
    if (evidence !== undefined) return { reference: legacy, evidence };
  }
  const plan = planSourceReference(rawPath);
  if (plan.recoveryOverflow) throw new Error("Read refused: qualified source boundary recovery exceeds 16 candidates. Use an explicit file and line range.");
  let selected: { reference: ParsedSourceReference; evidence: T } | undefined;
  for (const reference of plan.recovery) {
    const evidence = await probe(reference.filePath);
    if (evidence === undefined) continue;
    if (selected) throw new Error("Read refused: qualified source file boundary is ambiguous. Use an explicit file and line range.");
    selected = { reference, evidence };
  }
  return selected;
}

export function isSourceSelectorToken(token: string): boolean {
  if (!token) return false;
  return token.split(",").every(rawChunk => {
    const chunk = rawChunk.trim();
    return isRangeSelectorChunk(chunk)
      || isSectionSelectorChunk(normalizeMarkdownSelectorChunk(chunk))
      || isCodeSymbolChunk(chunk);
  });
}

export function parseLineRanges(selector: string, lineCount: number): SourceInterval[] {
  const chunks = selector.split(",").map(chunk => chunk.trim()).filter(Boolean);
  if (chunks.length === 0) throw new Error("Read refused: empty line selector.");
  return mergeSourceIntervals(chunks.map(chunk => parseLineRangeChunk(chunk, lineCount)));
}

export async function resolveSourceSelector(params: {
  selector: string;
  lines: string[];
  display: string;
  cwd: string;
  absolutePath: string;
  sourceText: string;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
  /** Explicit supplied-source parsing; sourceText alone never enables this mode. */
  capturedSourceRoot?: string;
  allowFuzzyMarkdown?: boolean;
  allowFuzzySymbol?: boolean;
}): Promise<ResolvedSourceSelector> {
  const chunks = params.selector.split(",").map(chunk => chunk.trim()).filter(Boolean);
  if (chunks.length === 0) throw new Error("Read refused: empty selector.");
  const markdown = /\.mdx?$/i.test(params.display);
  if (markdown) return resolveMarkdownSelector(params, chunks);
  const allowFuzzySymbol = params.allowFuzzySymbol ?? (params.callNative === undefined && params.capturedSourceRoot === undefined);
  const captured = params.capturedSourceRoot !== undefined;
  const root = params.capturedSourceRoot ?? detectProjectRoot(params.cwd).root;
  const path = captured ? relative(root, params.absolutePath).split(sep).join("/") : params.absolutePath;
  if (captured && (!isAbsolute(root) || !path || path === ".." || path.startsWith("../") || isAbsolute(path))) throw new Error("Read refused: supplied-source selector unavailable outside its admitted root.");
  const expectedHash = createHash("sha256").update(params.sourceText).digest("hex");
  const contexts: string[] = [];
  const intervals: SourceInterval[] = [];
  const symbolResults = new Map<string, Record<string, unknown>>();
  for (const chunk of chunks) {
    if (isRangeSelectorChunk(chunk)) {
      intervals.push(parseLineRangeChunk(chunk, params.lines.length));
      continue;
    }
    if (!isCodeSymbolChunk(chunk) && !isQualifiedCodeSymbolChunk(chunk)) throw unsupportedSelector(params.display, chunk);
    let data = symbolResults.get(chunk);
    if (!data) {
      const args = captured ? { path, capturedSource: { text: params.sourceText }, name: chunk } : { path: params.absolutePath, name: chunk };
      const output = await (params.callNative ?? callPiNav)({ root, operation: "pi_nav_symbol_range", args, timeoutMs: 10_000, signal: params.signal });
      data = (output.structured.data ?? {}) as Record<string, unknown>;
      symbolResults.set(chunk, data);
    }
    let definition = data;
    if (captured) {
      if (data.basis !== "supplied" || data.suppliedSourceHash !== expectedHash || data.path !== path) throw new Error("Read refused: supplied-source symbol response unavailable (basis, hash or label mismatch).");
      if (data.status === "ambiguous") {
        const candidates = Array.isArray(data.candidates)
          ? data.candidates.slice(0, 8).map(candidate => `${Number((candidate as any).bodyStart)}..${Number((candidate as any).bodyEnd)}`).join(", ")
          : "multiple supplied ranges";
        throw new Error(`Read refused: symbol selector ${JSON.stringify(chunk)} is ambiguous in supplied source for ${params.display}. Matches: ${candidates}. Use an explicit line range.`);
      }
      if (data.status === "absent") {
        const goResolved = await resolveGoReceiverMethodSymbol({
          chunk, root, path, absolutePath: params.absolutePath, sourceText: params.sourceText,
          lines: params.lines, captured: true, expectedHash, signal: params.signal, callNative: params.callNative ?? callPiNav,
        });
        if (goResolved) {
          intervals.push(goResolved.interval);
          contexts.push(goResolved.context);
          continue;
        }
        const propResolved = await resolveQualifiedContainerMember({
          chunk, root, path, absolutePath: params.absolutePath, sourceText: params.sourceText,
          lines: params.lines, captured: true, expectedHash, signal: params.signal, callNative: params.callNative ?? callPiNav,
        });
        if (propResolved) {
          intervals.push(propResolved.interval);
          contexts.push(propResolved.context);
          continue;
        }
        throw new Error(`Read refused: symbol ${JSON.stringify(chunk)} was not found in supplied source.`);
      }
      if (data.status !== "found" || !data.definition || typeof data.definition !== "object" || Array.isArray(data.definition)) throw new Error("Read refused: supplied-source symbol selectors are unavailable for this response.");
      definition = data.definition as Record<string, unknown>;
    } else {
      if (data.verified === false) {
        if (allowFuzzySymbol) {
          if (params.lines.length > 0) {
            const needle = chunk.toLowerCase();
            const leaf = (chunk.split(/(?:::|\.)/).pop() ?? chunk).toLowerCase();
            let hitIdx = params.lines.findIndex(l => l.toLowerCase().includes(needle));
            if (hitIdx < 0 && leaf && leaf !== needle) {
              hitIdx = params.lines.findIndex(l => l.toLowerCase().includes(leaf));
            }
            if (hitIdx >= 0) {
              const hit = hitIdx + 1;
              intervals.push({ start: Math.max(1, hit - 2), end: Math.min(params.lines.length, hit + 15) });
            } else {
              intervals.push({ start: 1, end: Math.min(40, params.lines.length) });
            }
          }
          contexts.push(`[FUZZY-RESOLVED: structural symbols unavailable for ${params.display}; showing matching/head lines]`);
          continue;
        }
        throw new Error(`Read refused: structural symbol selectors are unavailable for ${params.display}. Use an explicit line range.`);
      }
      const sourceHash = typeof data.sourceHash === "string" ? data.sourceHash.toLowerCase() : "";
      if (!sourceHash || sourceHash !== expectedHash) throw new Error(`Read refused: ${params.display} changed while resolving symbol ${JSON.stringify(chunk)}; retry the read.`);
      if (data.found !== true) {
        const goResolved = await resolveGoReceiverMethodSymbol({
          chunk, root, path, absolutePath: params.absolutePath, sourceText: params.sourceText,
          lines: params.lines, captured: false, expectedHash, signal: params.signal, callNative: params.callNative ?? callPiNav,
        });
        if (goResolved) {
          intervals.push(goResolved.interval);
          contexts.push(goResolved.context);
          continue;
        }
        const propResolved = await resolveQualifiedContainerMember({
          chunk, root, path, absolutePath: params.absolutePath, sourceText: params.sourceText,
          lines: params.lines, captured: false, expectedHash, signal: params.signal, callNative: params.callNative ?? callPiNav,
        });
        if (propResolved) {
          intervals.push(propResolved.interval);
          contexts.push(propResolved.context);
          continue;
        }
        if (allowFuzzySymbol) {
          const recovered = await recoverFuzzyCodeSymbol({
            chunk,
            root,
            absolutePath: params.absolutePath,
            display: params.display,
            sourceText: params.sourceText,
            lines: params.lines,
            signal: params.signal,
            callNative: params.callNative ?? callPiNav,
          });
          if (recovered) {
            intervals.push(...recovered.intervals);
            contexts.push(recovered.context);
            continue;
          }
        }
        throw new Error(`Read refused: symbol ${JSON.stringify(chunk)} was not found in current source.`);
      }
      if (data.ambiguous === true) {
        const candidates = Array.isArray(data.all)
          ? data.all.slice(0, 8).map(candidate => `${Number((candidate as any).bodyStart)}..${Number((candidate as any).bodyEnd)}`).join(", ")
          : "multiple current ranges";
        throw new Error(`Read refused: symbol selector ${JSON.stringify(chunk)} is ambiguous in ${params.display}. Matches: ${candidates}. Use an explicit line range.`);
      }
    }
    const start = Number(definition.bodyStart);
    const end = Number(definition.bodyEnd);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > params.lines.length) {
      throw new Error(`Read refused: native symbol range for ${JSON.stringify(chunk)} is invalid in ${params.display}.`);
    }
    intervals.push({ start, end });
    const kind = typeof definition.kind === "string" ? definition.kind : "symbol";
    const name = typeof definition.name === "string" ? definition.name : chunk;
    contexts.push(`${kind} ${name}`);
  }
  return { intervals: mergeSourceIntervals(intervals), context: [...new Set(contexts)] };
}

export function renderedSourceSelectionLength(display: string, lines: string[], intervals: SourceInterval[], context: string[] = []): number {
  const source = intervals.map(interval => lines.slice(interval.start - 1, interval.end).map((line, index) => `${interval.start + index}:${line}`).join("\n")).join("\n…\n");
  const within = context.length ? `Within: ${context.join(" · ")}` : "";
  const body = [within, source].filter(Boolean).join("\n");
  return `[${display}#0000]${body ? `\n${body}` : ""}`.length;
}

export function mergeSourceIntervals(intervals: SourceInterval[]): SourceInterval[] {
  const ordered = [...intervals].sort((a, b) => a.start - b.start);
  const merged: SourceInterval[] = [];
  for (const interval of ordered) {
    const previous = merged.at(-1);
    if (!previous || interval.start > previous.end + 1) merged.push({ ...interval });
    else previous.end = Math.max(previous.end, interval.end);
  }
  return merged;
}

function isRangeSelectorChunk(chunk: string): boolean {
  const trimmed = chunk.trim();
  return RANGE_CHUNK_RE.test(trimmed) || TAIL_CHUNK_RE.test(trimmed);
}

function isQualifiedCodeSymbolChunk(chunk: string): boolean {
  return /^[^:,\s]+(?:::[^:,\s]+)+$/.test(chunk);
}

function isCodeSymbolChunk(chunk: string): boolean {
  return Boolean(chunk) && chunk !== "raw" && !/[,\s:]/.test(chunk);
}
const SINGLE_COLON_SYMBOL_RE = /^(?:\(\*?[A-Za-z_][A-Za-z0-9_]*\)\.)?[A-Za-z_$][A-Za-z0-9_$.]*$/;

function isSingleColonSymbolAlias(token: string): boolean {
  if (!token) return false;
  const lower = token.toLowerCase();
  if (lower === "raw" || lower === "full") return false;
  if (isRangeSelectorChunk(token)) return false;
  return SINGLE_COLON_SYMBOL_RE.test(token);
}

function isMarkdownHeadingQueryChunk(chunk: string): boolean {
  return Boolean(chunk) && chunk !== "raw" && !/[,:]/.test(chunk) && /[A-Za-z0-9]/.test(chunk);
}

function isMarkdownHeadingQueryToken(token: string): boolean {
  if (!token) return false;
  return token.split(",").every(rawChunk => {
    const chunk = rawChunk.trim();
    return isRangeSelectorChunk(chunk)
      || isSectionSelectorChunk(normalizeMarkdownSelectorChunk(chunk))
      || isMarkdownHeadingQueryChunk(chunk);
  });
}

const LEADING_SECTION_NUM_RE = /^\d+(?:[.-]\d+)*-/;

function stripLeadingSectionNum(slug: string): string {
  return slug.replace(LEADING_SECTION_NUM_RE, "");
}

function slugifyMarkdownHeading(value: string): string {
  return value
    .toLowerCase()
    .split("/")
    .map(part => part.replace(/[^a-z0-9\s_-]+/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-"))
    .filter(Boolean)
    .join("/");
}

function formatAvailableSections(chunk: string, sections: any[], limit = 8): string {
  if (!sections.length) return "";
  const querySlug = slugifyMarkdownHeading(chunk.replace(/#\d+$/, ""));
  const queryTokens = stripLeadingSectionNum(querySlug.split("/").at(-1) ?? "").split("-").filter(t => t.length >= 2);
  const scored = sections.map((section, index) => {
    const sel = String(section.selector ?? "");
    const selLower = sel.replace(/#\d+$/, "").toLowerCase();
    const leaf = selLower.split("/").at(-1) ?? "";
    const titleLower = slugifyMarkdownHeading(String(section.title ?? ""));
    let score = 0;
    if (querySlug && (leaf.includes(querySlug) || selLower.includes(querySlug))) score += 10;
    for (const token of queryTokens) {
      if (leaf.includes(token) || titleLower.includes(token)) score += 3;
      else if (selLower.includes(token)) score += 1;
    }
    return { section, index, score };
  });
  const matched = scored.filter(entry => entry.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
  const picked: any[] = [];
  const seen = new Set<string>();
  for (const entry of [...matched, ...scored]) {
    if (picked.length >= limit) break;
    const sel = String(entry.section.selector ?? "");
    if (!sel || seen.has(sel)) continue;
    seen.add(sel);
    picked.push(entry.section);
  }
  if (!picked.length) return "";
  const items = picked.map(s => `::${s.selector} (${Number(s.headingStartLine)}..${Number(s.subtreeEndLine)})`);
  const suffix = sections.length > picked.length ? ` (${sections.length} total)` : "";
  return `Available sections: ${items.join(", ")}${suffix}.`;
}

async function resolveMarkdownSelector(
  params: Parameters<typeof resolveSourceSelector>[0],
  rawChunks: string[],
): Promise<ResolvedSourceSelector> {
  const chunks = rawChunks.map(chunk => isRangeSelectorChunk(chunk) ? chunk : normalizeMarkdownSelectorChunk(chunk));
  const allowFuzzy = Boolean(params.allowFuzzyMarkdown);
  if (chunks.some(chunk => !isRangeSelectorChunk(chunk) && !isSectionSelectorChunk(chunk) && !(allowFuzzy && isMarkdownHeadingQueryChunk(chunk)))) {
    const invalid = chunks.find(chunk => !isRangeSelectorChunk(chunk) && !isSectionSelectorChunk(chunk) && !(allowFuzzy && isMarkdownHeadingQueryChunk(chunk)))!;
    throw unsupportedSelector(params.display, invalid);
  }

  const captured = params.capturedSourceRoot !== undefined;
  const root = params.capturedSourceRoot ?? detectProjectRoot(params.cwd).root;
  const path = captured ? relative(root, params.absolutePath).split(sep).join("/") : params.absolutePath;
  if (captured && (!isAbsolute(root) || !path || path === ".." || path.startsWith("../") || isAbsolute(path))) throw new Error("Read refused: supplied-source selector unavailable outside its admitted root.");
  const output = await (params.callNative ?? callPiNav)({
    root,
    operation: "pi_nav_read",
    args: captured
      ? { path, capturedSource: { text: params.sourceText }, markdownStructure: true, includeSections: true }
      : { path: params.absolutePath, markdownStructure: true, includeSections: true },
    timeoutMs: 10_000,
    signal: params.signal,
  });
  const data = output.structured.data as any;
  const file = data?.files?.[0];
  const expectedHash = createHash("sha256").update(params.sourceText).digest("hex");
  if (captured) {
    if (data?.basis !== "supplied" || data?.suppliedSourceHash !== expectedHash || file?.path !== path || !Array.isArray(file?.sections)) throw new Error("Read refused: supplied-source Markdown response unavailable (basis, hash, label or sections mismatch).");
  } else if (String(file?.sourceHash ?? "").toLowerCase() !== expectedHash) throw new Error(`Read refused: ${params.display} changed while resolving its Markdown selector; retry the read.`);
  const sections = Array.isArray(file?.sections) ? file.sections : [];
  const bySelector = new Map<string, any>(sections.map((section: any) => [String(section.selector), section]));
  const lineage = (section: any, includeSelf: boolean): string => {
    const titles: string[] = [];
    let current = includeSelf ? section : bySelector.get(String(section?.parent ?? ""));
    const seen = new Set<string>();
    while (current && !seen.has(String(current.selector))) {
      seen.add(String(current.selector));
      titles.unshift(String(current.title));
      current = bySelector.get(String(current.parent ?? ""));
    }
    return titles.join(" > ");
  };
  const ownerAtLine = (line: number): any => sections
    .filter((section: any) => Number(section.headingStartLine) <= line && line <= Number(section.subtreeEndLine))
    .sort((a: any, b: any) => Number(b.level) - Number(a.level))[0];

  const contexts: string[] = [];
  const matchFuzzyHeading = (chunk: string): any[] => {
    const needle = slugifyMarkdownHeading(chunk);
    if (!needle) return [];
    const strippedNeedle = stripLeadingSectionNum(needle);
    const exactPath: any[] = [];
    const leafOrSuffix: any[] = [];
    const strippedLeaf: any[] = [];
    for (const section of sections) {
      const sel = String(section.selector ?? "");
      const selNoLevel = sel.replace(/#\d+$/, "").toLowerCase();
      const leaf = selNoLevel.split("/").at(-1) ?? "";
      const titleSlug = slugifyMarkdownHeading(String(section.title ?? ""));
      if (selNoLevel === needle) exactPath.push(section);
      else if (needle.includes("/") ? selNoLevel.endsWith(`/${needle}`) : (leaf === needle || titleSlug === needle)) leafOrSuffix.push(section);
      else if (!needle.includes("/") && strippedNeedle && (stripLeadingSectionNum(leaf) === strippedNeedle || stripLeadingSectionNum(titleSlug) === strippedNeedle)) strippedLeaf.push(section);
    }
    return exactPath.length ? exactPath : (leafOrSuffix.length ? leafOrSuffix : strippedLeaf);
  };
  const intervals: SourceInterval[] = [];
  for (const chunk of chunks) {
    if (isSectionSelectorChunk(chunk)) {
      let section = bySelector.get(chunk);
      if (!section && !chunk.includes("/")) {
        const lowered = chunk.toLowerCase();
        const unqualified = sections.filter((s: any) => String(s.selector ?? "").toLowerCase().split("/").at(-1) === lowered);
        if (unqualified.length === 1) section = unqualified[0];
        else if (unqualified.length > 1) {
          throw new Error(`Read refused: Markdown section ${chunk} is ambiguous in ${params.display}. Matching selectors: ${unqualified.map((s: any) => `::${s.selector}`).join(", ")}.`);
        }
        if (!section && allowFuzzy) {
          const levelMatch = /#(\d+)$/.exec(lowered);
          const levelSuffix = levelMatch ? levelMatch[0] : "";
          const strippedNeedle = stripLeadingSectionNum(lowered.slice(0, lowered.length - levelSuffix.length));
          if (strippedNeedle) {
            const numMatches = sections.filter((s: any) => {
              const leafFull = String(s.selector ?? "").toLowerCase().split("/").at(-1) ?? "";
              if (levelSuffix && !leafFull.endsWith(levelSuffix)) return false;
              const leafNoLevel = leafFull.slice(0, leafFull.length - levelSuffix.length);
              return stripLeadingSectionNum(leafNoLevel) === strippedNeedle;
            });
            if (numMatches.length === 1) section = numMatches[0];
            else if (numMatches.length > 1) {
              throw new Error(`Read refused: Markdown section ${chunk} is ambiguous in ${params.display}. Matching selectors: ${numMatches.map((s: any) => `::${s.selector}`).join(", ")}.`);
            }
          }
        }
      }
      if (!section) {
        if (allowFuzzy && !captured && sections.length > 0) {
          const recovered = recoverFuzzyMarkdownSections(chunk, sections, params.display, params.lines.length);
          if (recovered) {
            intervals.push(...recovered.intervals);
            contexts.push(recovered.context);
            continue;
          }
        }
        const heading = chunk.split("/").at(-1);
        const matches = [...bySelector.keys()].filter(selector => selector.split("/").at(-1) === heading);
        const available = formatAvailableSections(chunk, sections);
        const correction = matches.length === 1
          ? `Current selector for that heading: ${matches[0]}. Retry with that selector only if it is the intended section.`
          : `${matches.length > 1 ? "More than one current section has that heading. " : ""}${available || "Read the same file without a selector to inspect its current headings."}`;
        throw new Error(`Read refused: Markdown section ${chunk} was not found in current source. Its structure was inspected; no requested section was returned. ${correction}`);
      }
      const parentLineage = lineage(section, true);
      if (parentLineage) contexts.push(parentLineage);
      intervals.push({ start: Number(section.headingStartLine), end: Number(section.subtreeEndLine) });
      continue;
    }
    if (!isRangeSelectorChunk(chunk)) {
      const matches = matchFuzzyHeading(chunk);
      if (matches.length === 1) {
        const section = matches[0];
        const parentLineage = lineage(section, true);
        if (parentLineage) contexts.push(parentLineage);
        intervals.push({ start: Number(section.headingStartLine), end: Number(section.subtreeEndLine) });
        continue;
      }
      if (matches.length > 1) {
        throw new Error(`Read refused: Markdown section ${chunk} is ambiguous in ${params.display}. Matching selectors: ${matches.map((s: any) => `::${s.selector}`).join(", ")}.`);
      }
      if (allowFuzzy && !captured && sections.length > 0) {
        const recovered = recoverFuzzyMarkdownSections(chunk, sections, params.display, params.lines.length);
        if (recovered) {
          intervals.push(...recovered.intervals);
          contexts.push(recovered.context);
          continue;
        }
      }
      const available = formatAvailableSections(chunk, sections);
      throw new Error(`Read refused: Markdown section ${chunk} was not found in current source. Its structure was inspected; no requested section was returned. ${available || "Read the same file without a selector to inspect its current headings."}`);
    }
    const interval = parseLineRangeChunk(chunk, params.lines.length);
    const ownerLineage = lineage(ownerAtLine(interval.start), true);
    if (ownerLineage) contexts.push(ownerLineage);
    intervals.push(interval);
  }
  if (captured && intervals.some(interval => !Number.isSafeInteger(interval.start) || !Number.isSafeInteger(interval.end) || interval.start < 1 || interval.end < interval.start || interval.end > params.lines.length)) throw new Error("Read refused: supplied-source Markdown range is unavailable or invalid.");
  return { intervals: mergeSourceIntervals(intervals), context: [...new Set(contexts)] };
}

export class PastEofLineSelectorError extends Error {
  readonly code = "PAST_EOF";
  readonly requestedStart: number;
  readonly eofLines: number;
  constructor(requestedStart: number, eofLines: number, message?: string) {
    super(
      message ?? (
        eofLines === 0
          ? "Line 1 is beyond end of file (0 lines total). The file is empty."
          : `Line ${requestedStart} is beyond end of file (${eofLines} lines total). Use :1 to read from the start, or :${eofLines} to read the last line.`
      ),
    );
    this.name = "PastEofLineSelectorError";
    this.requestedStart = requestedStart;
    this.eofLines = eofLines;
  }
}

function parseLineRangeChunk(chunk: string, lineCount: number): SourceInterval {
  const tailMatch = TAIL_CHUNK_RE.exec(chunk);
  if (tailMatch) {
    const count = Number.parseInt(tailMatch[1]!, 10);
    if (count < 1) throw new Error("Tail selector :-0 is invalid; pass a positive line count like :-5.");
    if (lineCount === 0) throw new PastEofLineSelectorError(1, 0, "Read refused: file is empty (0 lines).");
    const start = Math.max(1, lineCount - count + 1);
    return { start, end: lineCount };
  }
  const match = RANGE_CHUNK_RE.exec(chunk);
  if (!match) throw unsupportedSelector("file", chunk);
  const start = Number.parseInt(match[1]!, 10);
  const separator = match[2] === ".." ? "-" : match[2];
  const right = match[3] ? Number.parseInt(match[3], 10) : undefined;
  if (separator === "-" && right !== undefined && right < start) throw new Error(`Invalid range ${chunk}: end must be >= start.`);
  if (start < 1) throw new Error("Line selector 0 is invalid; lines are 1-indexed. Use :1.");
  if (lineCount === 0) throw new PastEofLineSelectorError(start, 0);
  if (start > lineCount) throw new PastEofLineSelectorError(start, lineCount);

  let end: number;
  if (separator === "+") {
    if (right === undefined || right < 1) throw new Error(`Invalid range ${chunk}: count must be >= 1.`);
    end = start + right - 1;
  } else if (separator === "-") {
    end = right ?? lineCount;
  } else {
    end = lineCount;
  }
  return { start, end: Math.min(end, lineCount) };
}

function unsupportedSelector(display: string, chunk: string): Error {
  return new Error(`Read refused: unsupported selector :${chunk} for ${display}. Use :START, :START..END, :START+COUNT, :-TAIL, :symbol, :section/path#LEVEL, :raw, or comma-separated selectors.`);
}


async function resolveQualifiedContainerMember(params: {
  chunk: string;
  root: string;
  path: string;
  absolutePath: string;
  sourceText: string;
  lines: string[];
  captured: boolean;
  expectedHash: string;
  signal?: AbortSignal;
  callNative: PiNavCaller;
}): Promise<{ interval: SourceInterval; context: string } | undefined> {
  const dotIdx = params.chunk.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx >= params.chunk.length - 1) return undefined;
  const parentName = params.chunk.slice(0, dotIdx).trim();
  const memberName = params.chunk.slice(dotIdx + 1).trim();
  if (!parentName || !memberName || /[^A-Za-z0-9_$]/.test(memberName)) return undefined;
  const args = params.captured
    ? { path: params.path, capturedSource: { text: params.sourceText }, name: parentName }
    : { path: params.absolutePath, name: parentName };
  const out = await params.callNative({ root: params.root, operation: "pi_nav_symbol_range", args, timeoutMs: 5_000, signal: params.signal });
  const d = (out.structured?.data ?? {}) as Record<string, unknown>;
  let def: Record<string, unknown> | undefined;
  if (params.captured) {
    if (d.basis !== "supplied" || d.suppliedSourceHash !== params.expectedHash || d.status !== "found" || !d.definition || typeof d.definition !== "object") return undefined;
    def = d.definition as Record<string, unknown>;
  } else {
    if (d.found !== true || d.ambiguous === true || String(d.sourceHash ?? "").toLowerCase() !== params.expectedHash) return undefined;
    def = d;
  }
  const pStart = Number(def.bodyStart);
  const pEnd = Number(def.bodyEnd);
  if (!Number.isSafeInteger(pStart) || !Number.isSafeInteger(pEnd) || pStart < 1 || pEnd < pStart || pEnd > params.lines.length) return undefined;
  const escMember = memberName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const memberLineRe = new RegExp(
    `^\\s*(?:(?:export|public|private|protected|static|readonly|abstract|override|async|declare|get|set|pub|mut)\\s+)*\\*?${escMember}\\s*(?:<[^>;\\n]*>)?\\s*(?:\\??\\s*[:=(]|,)`,
  );
  let braceDepth = 0;
  let openedBrace = false;
  for (let ln = pStart; ln <= pEnd; ln++) {
    const line = params.lines[ln - 1] ?? "";
    if (openedBrace && braceDepth === 1 && memberLineRe.test(line)) {
      // Slice the member/method's exact AST span instead of dumping the entire 250L+ enclosing class!
      let mEnd = ln;
      let mBrace = 0;
      let mOpened = false;
      for (let scan = ln; scan <= pEnd; scan++) {
        const sline = params.lines[scan - 1] ?? "";
        for (let ci = 0; ci < sline.length; ci++) {
          const ch = sline[ci];
          if (ch === "{") { mBrace++; mOpened = true; }
          else if (ch === "}") mBrace = Math.max(0, mBrace - 1);
        }
        mEnd = scan;
        if (mOpened && mBrace === 0) break;
        if (!mOpened && /[;,]\s*$/.test(sline.trim())) break;
      }
      if (mOpened || (pEnd - pStart + 1) > 40) {
        return { interval: { start: ln, end: mEnd }, context: `member ${params.chunk}` };
      }
      return { interval: { start: pStart, end: pEnd }, context: `member ${params.chunk}` };
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "{") { braceDepth++; openedBrace = true; }
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }
  return undefined;
}
const FUZZY_MAX_TOTAL_LINES = 48;
const SYMBOL_KIND_PRIORITY = new Set(["function", "method", "class", "struct", "interface", "trait", "enum", "type", "impl"]);

function splitIdentTokens(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function cleanOutlineSymbolName(rawLabel: string): string {
  let s = String(rawLabel ?? "").trim();
  // Strip Go receiver prefix `(*Server) Boolean` or `(s *Server) Boolean`
  s = s.replace(/^\([^)]*\)\s*/, "");
  // Strip leading declaration keywords
  s = s.replace(/^(?:export\s+|default\s+|async\s+|pub(?:\([^)]*\))?\s+|public\s+|private\s+|protected\s+|static\s+)*(?:function|func|method|class|struct|interface|trait|enum|type|const|let|var|def|fn|impl)\s+/i, "");
  // Strip trailing parameter list or generics
  s = s.replace(/[(<{\s].*$/, "").trim();
  return s || String(rawLabel ?? "").trim();
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr.push(Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost));
    }
    prev = curr;
  }
  return prev[n]!;
}

function scoreFuzzySymbolMatch(chunk: string, cleanName: string, rawKind: string): number {
  const q = chunk.split("::").at(-1)!.trim();
  const qLower = q.toLowerCase();
  const nLower = cleanName.toLowerCase();
  if (!qLower || !nLower) return 0;
  let sim = 0;
  if (nLower === qLower) {
    sim = 100;
  } else if (nLower.endsWith(qLower) || nLower.startsWith(qLower)) {
    sim = 82 + (qLower.length / Math.max(1, nLower.length)) * 10;
  } else if (nLower.includes(qLower)) {
    sim = 72 + (qLower.length / Math.max(1, nLower.length)) * 10;
  } else if (nLower.length >= 3 && qLower.includes(nLower)) {
    sim = 64 + (nLower.length / Math.max(1, qLower.length)) * 10;
  } else {
    const qTokens = splitIdentTokens(q);
    const nTokens = splitIdentTokens(cleanName);
    if (qTokens.length > 0 && nTokens.length > 0) {
      let matched = 0;
      for (const qt of qTokens) {
        if (nTokens.some(nt => nt === qt || (qt.length >= 4 && nt.length >= 4 && (nt.startsWith(qt.slice(0, 4)) || qt.startsWith(nt.slice(0, 4)))))) {
          matched++;
        }
      }
      if (matched > 0) {
        sim = Math.max(sim, 48 * (matched / Math.max(qTokens.length, nTokens.length)));
      }
    }
    const maxLen = Math.max(qLower.length, nLower.length);
    if (maxLen <= 48) {
      const dist = levenshteinDistance(qLower, nLower);
      const ratio = 1 - dist / maxLen;
      if (ratio >= 0.45) sim = Math.max(sim, 36 * ratio);
    }
  }
  if (sim > 0 && SYMBOL_KIND_PRIORITY.has(rawKind.toLowerCase())) {
    sim += 4;
  }
  return sim;
}

function isExportedSymbolEntry(cleanName: string, startLine: number, lines: string[], display: string): boolean {
  const row = lines[startLine - 1] ?? "";
  if (/\.go$/i.test(display)) return /^[A-Z]/.test(cleanName);
  if (/\.rs$/i.test(display)) return /^\s*pub\b/.test(row);
  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(display)) return /^\s*export\b/.test(row) || !cleanName.startsWith("_");
  return !cleanName.startsWith("_");
}

function boundIntervalsToLineBudget(
  picked: Array<{ start: number; end: number }>,
  lineCount: number,
  maxLines = FUZZY_MAX_TOTAL_LINES,
): SourceInterval[] {
  if (picked.length === 0) return [];
  const total = picked.reduce((acc, item) => acc + (item.end - item.start + 1), 0);
  if (total <= maxLines) {
    return mergeSourceIntervals(picked.map(item => ({ start: item.start, end: Math.min(lineCount, item.end) })));
  }
  const perSlot = Math.max(12, Math.floor(maxLines / picked.length));
  const bounded: SourceInterval[] = [];
  let remaining = maxLines;
  for (const item of picked) {
    if (remaining <= 0) break;
    const span = item.end - item.start + 1;
    const take = Math.min(span, Math.min(perSlot, remaining));
    bounded.push({ start: item.start, end: Math.min(lineCount, item.start + take - 1) });
    remaining -= take;
  }
  return mergeSourceIntervals(bounded);
}

async function recoverFuzzyCodeSymbol(params: {
  chunk: string;
  root: string;
  absolutePath: string;
  display: string;
  sourceText: string;
  lines: string[];
  signal?: AbortSignal;
  callNative: PiNavCaller;
}): Promise<{ intervals: SourceInterval[]; context: string } | undefined> {
  let blocks: Array<{ kind: string; label: string; start: number; end: number }> = [];
  try {
    const outlineOut = await params.callNative({
      root: params.root,
      operation: "pi_nav_outline",
      args: { path: params.absolutePath, mode: "blocks", suppliedSource: params.sourceText },
      timeoutMs: 5_000,
      signal: params.signal,
    });
    const data = (outlineOut?.structured?.data ?? {}) as Record<string, unknown>;
    const rawBlocks = Array.isArray(data.blocks) ? data.blocks : [];
    blocks = rawBlocks
      .map((b: any) => ({
        kind: String(b?.kind ?? "symbol"),
        label: String(b?.label ?? ""),
        start: Number(b?.start ?? 0),
        end: Number(b?.end ?? 0),
      }))
      .filter(b => b.label && Number.isInteger(b.start) && Number.isInteger(b.end) && b.start >= 1 && b.end >= b.start && b.end <= params.lines.length);
    if (blocks.length === 0 && data.supported === true) {
      // Single-line declarations (start === end) are omitted from multi-line block outlines;
      // recover top-level single-line declarations directly when the grammar is supported.
      const declRe = /^\s*(?:export\s+(?:default\s+)?(?:async\s+)?|pub(?:\([^)]*\))?\s+(?:async\s+)?)?(?:(func)(?:\s*\([^)]*\))?\s+([A-Za-z_]\w*)|(function|class|interface|struct|enum|trait|type|fn|def)\s+([A-Za-z_]\w*))/;
      for (let i = 0; i < params.lines.length; i++) {
        const m = declRe.exec(params.lines[i]!);
        if (!m) continue;
        const kind = (m[1] || m[3] || "function").toLowerCase();
        const label = m[2] || m[4] || "";
        if (!label) continue;
        blocks.push({ kind: kind === "func" || kind === "fn" || kind === "def" ? "function" : kind, label, start: i + 1, end: i + 1 });
      }
    }
  } catch {
    return undefined;
  }
  if (blocks.length === 0) return undefined;

  const scored = blocks.map(b => {
    const cleanName = cleanOutlineSymbolName(b.label);
    const score = scoreFuzzySymbolMatch(params.chunk, cleanName, b.kind);
    const exported = isExportedSymbolEntry(cleanName, b.start, params.lines, params.display);
    const kindRank = /^(?:function|method)$/i.test(b.kind) ? 2 : SYMBOL_KIND_PRIORITY.has(b.kind.toLowerCase()) ? 1 : 0;
    const qLeaf = params.chunk.split("::").at(-1)!.trim().toLowerCase();
    const nLower = cleanName.toLowerCase();
    const editDist = levenshteinDistance(qLeaf, nLower);
    const isTrivialTypo = qLeaf === nLower || (editDist <= 2 && Math.min(qLeaf.length, nLower.length) >= 3);
    return { ...b, cleanName, score, exported, kindRank, editDist, isTrivialTypo };
  });
  // Strictly refuse unrelated symbols: only auto-resolve trivial case/typo matches (edit distance <= 2)!
  const typoMatches = scored
    .filter(s => s.isTrivialTypo)
    .sort((a, b) => a.editDist - b.editDist || b.score - a.score || a.start - b.start);
  if (typoMatches.length === 0) {
    const candidates = [...scored]
      .sort((a, b) => b.score - a.score || Number(b.exported) - Number(a.exported) || b.kindRank - a.kindRank || a.start - b.start);
    const seenNames = new Set<string>();
    const listed: string[] = [];
    for (const c of candidates) {
      if (listed.length >= 12) break;
      if (seenNames.has(c.cleanName)) continue;
      seenNames.add(c.cleanName);
      listed.push(`${c.cleanName} (:${c.start}..${c.end})`);
    }
    throw new Error(
      `Read refused: symbol ${JSON.stringify(params.chunk)} was not found in ${params.display}.` +
      (listed.length > 0 ? ` Available symbols: ${listed.join(", ")}.` : ""),
    );
  }

  const picked: typeof scored = [];
  const seenNames = new Set<string>();
  for (const cand of typoMatches) {
    if (picked.length >= 3) break;
    if (seenNames.has(cand.cleanName)) continue;
    if (picked.some(p => cand.start >= p.start && cand.end <= p.end)) continue;
    seenNames.add(cand.cleanName);
    picked.push(cand);
  }
  if (picked.length === 0) return undefined;

  const intervals = boundIntervalsToLineBudget(picked, params.lines.length, FUZZY_MAX_TOTAL_LINES);
  const names = picked.map(p => p.cleanName).join(", ");
  return {
    intervals,
    context: `[FUZZY-RESOLVED: symbol ${JSON.stringify(params.chunk)} not exact -> closest symbols in ${params.display}: ${names}]`,
  };
}

function recoverFuzzyMarkdownSections(
  chunk: string,
  sections: any[],
  display: string,
  lineCount: number,
): { intervals: SourceInterval[]; context: string } | undefined {
  if (!sections.length) return undefined;
  const cleanQuery = chunk.replace(/#\d+$/, "");
  const querySlug = slugifyMarkdownHeading(cleanQuery);
  const queryTokens = stripLeadingSectionNum(querySlug.split("/").at(-1) ?? "").split("-").filter(t => t.length >= 2);
  const scored = sections
    .map((section, index) => {
      const sel = String(section.selector ?? "");
      const selNoLevel = sel.replace(/#\d+$/, "").toLowerCase();
      const leaf = selNoLevel.split("/").at(-1) ?? "";
      const titleSlug = slugifyMarkdownHeading(String(section.title ?? ""));
      let score = 0;
      if (querySlug && (leaf.includes(querySlug) || selNoLevel.includes(querySlug) || titleSlug.includes(querySlug))) score += 20;
      for (const token of queryTokens) {
        if (leaf.includes(token) || titleSlug.includes(token)) score += 6;
        else if (selNoLevel.includes(token)) score += 2;
      }
      const maxLen = Math.max(querySlug.length, leaf.length);
      if (score === 0 && maxLen > 0 && maxLen <= 64) {
        const ratio = 1 - levenshteinDistance(querySlug, leaf) / maxLen;
        if (ratio >= 0.45) score += 10 * ratio;
      }
      const start = Number(section.headingStartLine ?? 0);
      const end = Number(section.subtreeEndLine ?? 0);
      return { section, sel, start, end, index, score };
    })
    .filter(s => s.sel && Number.isInteger(s.start) && Number.isInteger(s.end) && s.start >= 1 && s.end >= s.start && s.end <= lineCount);
  if (scored.length === 0) return undefined;

  const hasMatch = scored.some(s => s.score > 0);
  const ranked = hasMatch
    ? [...scored].filter(s => s.score > 0).sort((a, b) => b.score - a.score || a.index - b.index)
    : scored;
  const picked = ranked.slice(0, 2);
  const intervals = boundIntervalsToLineBudget(picked, lineCount, FUZZY_MAX_TOTAL_LINES);
  return {
    intervals,
    context: `[FUZZY-RESOLVED: section ${JSON.stringify(chunk)} not exact -> closest section(s) in ${display}: ${picked.map(p => `::${p.sel}`).join(", ")}]`,
  };
}

async function resolveGoReceiverMethodSymbol(params: {
  chunk: string;
  root: string;
  path: string;
  absolutePath: string;
  sourceText: string;
  lines: string[];
  captured: boolean;
  expectedHash: string;
  signal?: AbortSignal;
  callNative: PiNavCaller;
}): Promise<{ interval: SourceInterval; context: string } | undefined> {
  const match = GO_RECEIVER_METHOD_RE.exec(params.chunk);
  if (!match) return undefined;
  const receiver = match[1]!;
  const method = match[2]!;
  const receiverLineRe = new RegExp(`^\\s*func\\s*\\(\\s*(?:[A-Za-z_][A-Za-z0-9_]*\\s+)?\\*?${receiver}(?:\\[[^\\]]+\\])?\\s*\\)\\s*${method}\\b`);
  for (const candidateName of [`${receiver}.${method}`, method]) {
    const args = params.captured
      ? { path: params.path, capturedSource: { text: params.sourceText }, name: candidateName }
      : { path: params.absolutePath, name: candidateName };
    let data: Record<string, unknown>;
    try {
      const output = await params.callNative({ root: params.root, operation: "pi_nav_symbol_range", args, timeoutMs: 10_000, signal: params.signal });
      data = (output.structured.data ?? {}) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (params.captured) {
      if (data.status === "found" && data.definition && typeof data.definition === "object") {
        const def = data.definition as Record<string, unknown>;
        const start = Number(def.bodyStart);
        const end = Number(def.bodyEnd);
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start && end <= params.lines.length) {
          if (candidateName === method && !receiverLineRe.test(params.lines[start - 1] ?? "")) continue;
          return { interval: { start, end }, context: `method ${params.chunk}` };
        }
      } else if (data.status === "ambiguous" && Array.isArray(data.candidates)) {
        const matching = data.candidates.filter((c: any) => {
          const s = Number(c?.bodyStart);
          return Number.isSafeInteger(s) && s >= 1 && s <= params.lines.length && receiverLineRe.test(params.lines[s - 1] ?? "");
        });
        if (matching.length === 1) {
          const def = matching[0] as Record<string, unknown>;
          const start = Number(def.bodyStart);
          const end = Number(def.bodyEnd);
          if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start && end <= params.lines.length) {
            return { interval: { start, end }, context: `method ${params.chunk}` };
          }
        }
      }
    } else {
      if (data.verified === false) break;
      if (data.found === true && data.ambiguous !== true) {
        const start = Number(data.bodyStart);
        const end = Number(data.bodyEnd);
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start && end <= params.lines.length) {
          if (candidateName === method && !receiverLineRe.test(params.lines[start - 1] ?? "")) continue;
          return { interval: { start, end }, context: `method ${params.chunk}` };
        }
      } else if (data.ambiguous === true && Array.isArray(data.all)) {
        const matching = data.all.filter((c: any) => {
          const s = Number(c?.bodyStart);
          return Number.isSafeInteger(s) && s >= 1 && s <= params.lines.length && receiverLineRe.test(params.lines[s - 1] ?? "");
        });
        if (matching.length === 1) {
          const def = matching[0] as Record<string, unknown>;
          const start = Number(def.bodyStart);
          const end = Number(def.bodyEnd);
          if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start && end <= params.lines.length) {
            return { interval: { start, end }, context: `method ${params.chunk}` };
          }
        }
      }
    }
  }
  // Direct Go receiver line-span fallback if native symbol table did not index receiver methods
  const startIdx = params.lines.findIndex(line => receiverLineRe.test(line));
  if (startIdx >= 0) {
    let depth = 0;
    let sawOpen = false;
    let endIdx = startIdx;
    for (let i = startIdx; i < params.lines.length; i++) {
      endIdx = i;
      for (const ch of params.lines[i]!) {
        if (ch === "{") { depth++; sawOpen = true; }
        else if (ch === "}") depth = Math.max(0, depth - 1);
      }
      if (sawOpen && depth === 0) break;
    }
    return { interval: { start: startIdx + 1, end: endIdx + 1 }, context: `method ${params.chunk}` };
  }
  return undefined;
}

/** Resolve double-colon `::raw` / `::RaW` when the file actually defines a matching AST symbol or Markdown heading.
 * Returns undefined when no such symbol/heading exists so callers fall back to `raw: true`. */
export async function resolveDoubleColonRawCandidate(params: {
  rawName: string;
  lines: string[];
  display: string;
  cwd: string;
  absolutePath: string;
  sourceText: string;
  signal?: AbortSignal;
  callNative?: PiNavCaller;
}): Promise<(ResolvedSourceSelector & { selector: string }) | undefined> {
  const rawName = params.rawName.trim();
  if (!/^raw$/i.test(rawName)) return undefined;
  const root = detectProjectRoot(params.cwd).root;
  const expectedHash = createHash("sha256").update(params.sourceText).digest("hex");
  const callNative = params.callNative ?? callPiNav;

  if (/\.mdx?$/i.test(params.display)) {
    try {
      const output = await callNative({
        root,
        operation: "pi_nav_read",
        args: { path: params.absolutePath, markdownStructure: true, includeSections: true },
        timeoutMs: 10_000,
        signal: params.signal,
      });
      const data = output.structured.data as any;
      const file = data?.files?.[0];
      if (String(file?.sourceHash ?? "").toLowerCase() !== expectedHash) return undefined;
      const sections = Array.isArray(file?.sections) ? file.sections : [];
      const exactMatches = sections.filter((s: any) => String(s.title ?? "").trim() === rawName);
      const slugMatches = exactMatches.length
        ? exactMatches
        : sections.filter((s: any) => {
            const selNoLevel = String(s.selector ?? "").replace(/#\d+$/, "").toLowerCase();
            const leaf = selNoLevel.split("/").at(-1) ?? "";
            return leaf === "raw" || slugifyMarkdownHeading(String(s.title ?? "")) === "raw";
          });
      if (slugMatches.length === 0) return undefined;
      const section = slugMatches[0];
      const start = Number(section.headingStartLine);
      const end = Number(section.subtreeEndLine);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > params.lines.length) {
        return undefined;
      }
      const bySelector = new Map<string, any>(sections.map((s: any) => [String(s.selector), s]));
      const titles: string[] = [];
      let current = section;
      const seen = new Set<string>();
      while (current && !seen.has(String(current.selector))) {
        seen.add(String(current.selector));
        titles.unshift(String(current.title));
        current = bySelector.get(String(current.parent ?? ""));
      }
      return {
        intervals: [{ start, end }],
        context: titles.length ? [titles.join(" > ")] : [],
        selector: String(section.selector ?? rawName),
      };
    } catch {
      return undefined;
    }
  }

  try {
    const output = await callNative({
      root,
      operation: "pi_nav_symbol_range",
      args: { path: params.absolutePath, name: rawName },
      timeoutMs: 10_000,
      signal: params.signal,
    });
    const data = (output.structured.data ?? {}) as Record<string, unknown>;
    if (data.verified === false) return undefined;
    const sourceHash = typeof data.sourceHash === "string" ? data.sourceHash.toLowerCase() : "";
    if (!sourceHash || sourceHash !== expectedHash) return undefined;
    if (data.found !== true) return undefined;
    if (data.ambiguous === true) {
      const candidates = Array.isArray(data.all)
        ? data.all.slice(0, 8).map(candidate => `${Number((candidate as any).bodyStart)}..${Number((candidate as any).bodyEnd)}`).join(", ")
        : "multiple current ranges";
      throw new Error(`Read refused: symbol selector ${JSON.stringify(rawName)} is ambiguous in ${params.display}. Matches: ${candidates}. Use an explicit line range.`);
    }
    const start = Number(data.bodyStart);
    const end = Number(data.bodyEnd);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > params.lines.length) {
      return undefined;
    }
    const kind = typeof data.kind === "string" ? data.kind : "symbol";
    const name = typeof data.name === "string" ? data.name : rawName;
    return {
      intervals: [{ start, end }],
      context: [`${kind} ${name}`],
      selector: rawName,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Read refused:")) throw error;
    return undefined;
  }
}
