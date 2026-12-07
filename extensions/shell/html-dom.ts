// Lossless HTML/SVG/XML DOM & CSS query seam backed by linkedom.
// Powers jQuery-familiar `$(selector)` inspection, multi-row colspan/rowspan `.table()`,
// and `application/ld+json` `.jsonLd()` extraction over cached `.cache/web/*.html` sidecars.
import { DOMParser, parseHTML } from "linkedom";

const MAX_COLSPAN = 64;
const MAX_ROWSPAN = 512;
const JSON_LD_TYPE_RE = /^\s*application\/ld\+json(?:\s*;|$)/i;
const APPLICATION_JSON_TYPE_RE = /^\s*application\/json(?:\s*;|$)/i;
const NEXT_FLIGHT_PUSH_RE = /\b__next_f\s*(?:=\s*[^)]+\)\s*)?\.push\s*\(/g;
const NUXT_ASSIGN_RE = /(?:window|self|globalThis)\.__NUXT__\s*=\s*|(?<![A-Za-z0-9_$.])__NUXT__\s*=\s*/g;
const WINDOW_STATE_ASSIGN_RE = /(?:window|self|globalThis)\s*\.\s*(__NEXT_DATA__|__INITIAL_STATE__|__APOLLO_STATE__|__REMIX_CONTEXT__|__remixContext|__PRELOADED_STATE__|__GATSBY_DATA__|__SVELTEKIT_DATA__)\s*=\s*/g;
const PRESERVE_WHITESPACE_TAGS = new Set(["PRE", "CODE", "SCRIPT", "STYLE", "TEXTAREA"]);
const BLOCK_SEPARATOR_TAGS = new Set([
  "BR", "P", "DIV", "LI", "TR", "TD", "TH", "CAPTION", "TABLE", "UL", "OL", "DL",
  "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "HR", "DT", "DD",
  "SECTION", "ARTICLE", "HEADER", "FOOTER", "NAV", "MAIN", "ASIDE",
]);
const SKIP_DESCENDANT_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

type DomNode = {
  nodeType: number;
  nodeName?: string;
  tagName?: string;
  textContent: string | null;
  childNodes?: Iterable<DomNode>;
};

type DomAttr = { name: string; value: string };

export type DomElement = DomNode & {
  tagName: string;
  innerHTML: string;
  outerHTML: string;
  children: Iterable<DomElement>;
  attributes?: Iterable<DomAttr>;
  getAttribute(name: string): string | null;
  matches?(selector: string): boolean;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): Iterable<DomElement>;
};

export type DomDocument = {
  documentElement: DomElement | null;
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): Iterable<DomElement>;
};

export interface ExtractedTable {
  caption?: string;
  headers: string[];
  rows: string[][];
  objects: Record<string, string>[];
}

export interface HydrationBlock {
  kind: "next_data" | "next_flight" | "nuxt" | "application_json" | "window_state";
  id?: string;
  data: unknown;
}

export type HydrationResult = HydrationBlock[] & Record<string, unknown>;

export interface HtmlSelection extends Iterable<HtmlSelection> {
  readonly length: number;
  readonly elements: readonly DomElement[];
  map<T>(fn: (el: HtmlSelection, index: number) => T): T[];
  filter(predicate: string | ((el: HtmlSelection, index: number) => boolean)): HtmlSelection;
  find(selector: string): HtmlSelection;
  first(): HtmlSelection;
  last(): HtmlSelection;
  eq(index: number): HtmlSelection;
  toArray(): HtmlSelection[];
  text(): string;
  texts(): string[];
  html(): string;
  outerHtml(): string;
  attr(name: string): string | undefined;
  attrs(): Record<string, string>;
  table(): ExtractedTable[];
  tables(): ExtractedTable[];
  jsonLd(): unknown[];
  hydration(): HydrationResult;
}

export interface HtmlQueryHandle {
  (selector?: string | DomElement | readonly DomElement[] | HtmlSelection): HtmlSelection;
  readonly document: DomDocument;
  html(): string;
  text(): string;
  title(): string;
  meta(): Record<string, string>;
  table(): ExtractedTable[];
  tables(): ExtractedTable[];
  jsonLd(): unknown[];
  hydration(): HydrationResult;
}

function isSelection(value: unknown): value is HtmlSelection {
  return Boolean(
    value
    && typeof value === "object"
    && Array.isArray((value as { elements?: unknown }).elements)
    && typeof (value as { attr?: unknown }).attr === "function",
  );
}

function parseMarkupDocument(source: string): DomDocument {
  const cleaned = source.replace(/^\uFEFF/, "");
  const trimmed = cleaned.trimStart();
  if (!trimmed) return parseHTML("").document as unknown as DomDocument;
  // Standalone XML (RSS/Atom/sitemaps) and standalone SVG need XML parsing so HTML5 void
  // rules (e.g. `<link>url</link>` in RSS) and self-closing XML tags stay lossless.
  const looksHtml = /^<!doctype\s+html\b|^<html\b/i.test(trimmed);
  if (!looksHtml) {
    if (/^<\?xml\b/i.test(trimmed)) {
      return new DOMParser().parseFromString(cleaned, "text/xml") as unknown as DomDocument;
    }
    if (/^<svg\b/i.test(trimmed)) {
      return new DOMParser().parseFromString(cleaned, "image/svg+xml") as unknown as DomDocument;
    }
  }
  return parseHTML(cleaned).document as unknown as DomDocument;
}

function upperTag(el: DomNode | null | undefined): string {
  return String(el?.tagName ?? el?.nodeName ?? "").toUpperCase();
}

function collectSpacedText(node: DomNode, parts: string[]): void {
  if (node.nodeType === 3 || node.nodeType === 4) {
    if (node.textContent) parts.push(node.textContent);
    return;
  }
  if (node.nodeType !== 1) return;
  const tag = upperTag(node);
  if (SKIP_DESCENDANT_TEXT_TAGS.has(tag)) return;
  if (tag === "BR" || tag === "HR") {
    parts.push(" ");
    return;
  }
  const isBlock = BLOCK_SEPARATOR_TAGS.has(tag);
  if (isBlock) parts.push(" ");
  if (node.childNodes) {
    for (const child of node.childNodes) collectSpacedText(child, parts);
  }
  if (isBlock) parts.push(" ");
}

function elementText(el: DomElement): string {
  if (PRESERVE_WHITESPACE_TAGS.has(upperTag(el))) {
    return (el.textContent ?? "").trim();
  }
  const parts: string[] = [];
  collectSpacedText(el, parts);
  return parts.join("").replace(/\s+/g, " ").trim();
}

function elementAttrs(el: DomElement): Record<string, string> {
  const out: Record<string, string> = {};
  if (!el.attributes) return out;
  for (const attr of el.attributes) {
    if (attr && typeof attr.name === "string") {
      out[attr.name] = String(attr.value ?? "");
    }
  }
  return out;
}

function directChildren(el: DomElement): DomElement[] {
  return Array.from(el.children ?? []);
}

function parseSpanAttr(el: DomElement, name: "colspan" | "rowspan", max: number): number {
  const raw = el.getAttribute(name);
  if (raw === null) return 1;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 1;
  if (parsed === 0) return name === "rowspan" ? 0 : 1;
  return Math.min(max, Math.max(1, parsed));
}

function isAllHeaderRow(cells: DomElement[]): boolean {
  return cells.length > 0 && cells.every((cell) => upperTag(cell) === "TH");
}

interface TableRowGroup {
  isHeadSection: boolean;
  rows: DomElement[];
}

function collectDirectRowGroups(table: DomElement): TableRowGroup[] {
  const headRows: DomElement[] = [];
  const bodyGroups: DomElement[][] = [];
  let looseRows: DomElement[] = [];
  const footRows: DomElement[] = [];

  for (const child of directChildren(table)) {
    const tag = upperTag(child);
    if (tag === "THEAD") {
      for (const row of directChildren(child)) if (upperTag(row) === "TR") headRows.push(row);
    } else if (tag === "TBODY") {
      if (looseRows.length) {
        bodyGroups.push(looseRows);
        looseRows = [];
      }
      const rows = directChildren(child).filter((row) => upperTag(row) === "TR");
      if (rows.length) bodyGroups.push(rows);
    } else if (tag === "TFOOT") {
      for (const row of directChildren(child)) if (upperTag(row) === "TR") footRows.push(row);
    } else if (tag === "TR") {
      looseRows.push(child);
    }
  }
  if (looseRows.length) bodyGroups.push(looseRows);

  const groups: TableRowGroup[] = [];
  if (headRows.length) groups.push({ isHeadSection: true, rows: headRows });
  for (const rows of bodyGroups) groups.push({ isHeadSection: false, rows });
  if (footRows.length) groups.push({ isHeadSection: false, rows: footRows });
  return groups;
}

interface ExpandedRow {
  cells: string[];
  isHeader: boolean;
}

function expandRowGroup(group: TableRowGroup): ExpandedRow[] {
  const rowCount = group.rows.length;
  const grid: Array<Array<string | undefined>> = Array.from({ length: rowCount }, () => []);
  const headerFlags: boolean[] = [];

  for (let r = 0; r < rowCount; r++) {
    const tr = group.rows[r]!;
    const cells = directChildren(tr).filter((el) => {
      const tag = upperTag(el);
      return tag === "TH" || tag === "TD";
    });
    headerFlags.push(group.isHeadSection || isAllHeaderRow(cells));

    let col = 0;
    for (const cell of cells) {
      while (grid[r]![col] !== undefined) col++;
      const colspan = parseSpanAttr(cell, "colspan", MAX_COLSPAN);
      const rawRowspan = parseSpanAttr(cell, "rowspan", MAX_ROWSPAN);
      // HTML spec: rowspan="0" spans to the end of the current row group.
      const rowspan = rawRowspan === 0 ? rowCount - r : Math.min(rawRowspan, rowCount - r);
      const value = elementText(cell);
      for (let dr = 0; dr < rowspan; dr++) {
        const targetRow = grid[r + dr]!;
        for (let dc = 0; dc < colspan; dc++) {
          if (targetRow[col + dc] === undefined) {
            targetRow[col + dc] = value;
          }
        }
      }
      col += colspan;
    }
  }

  return grid.map((row, idx) => ({
    cells: row.map((v) => v ?? ""),
    isHeader: headerFlags[idx]!,
  }));
}

function buildUniqueHeaders(headerRows: string[][], colCount: number): string[] {
  if (headerRows.length === 0 || colCount === 0) return [];
  const combined: string[] = [];
  for (let c = 0; c < colCount; c++) {
    const levels: string[] = [];
    for (const row of headerRows) {
      const value = (row[c] ?? "").trim();
      if (!value) continue;
      if (levels.length === 0 || levels[levels.length - 1] !== value) {
        levels.push(value);
      }
    }
    combined.push(levels.length > 0 ? levels.join(" / ") : `col_${c + 1}`);
  }
  // Ensure unique object keys when two columns share identical header text.
  const counts = new Map<string, number>();
  return combined.map((name) => {
    const seen = (counts.get(name) ?? 0) + 1;
    counts.set(name, seen);
    return seen === 1 ? name : `${name}_${seen}`;
  });
}

function extractSingleTable(table: DomElement): ExtractedTable {
  const captionEl = directChildren(table).find((child) => upperTag(child) === "CAPTION");
  const caption = captionEl ? elementText(captionEl) || undefined : undefined;

  const groups = collectDirectRowGroups(table);
  const hasExplicitHead = groups.some((g) => g.isHeadSection);
  const expandedHead: string[][] = [];
  const expandedBody: ExpandedRow[] = [];

  for (const group of groups) {
    const rows = expandRowGroup(group);
    if (group.isHeadSection) {
      for (const row of rows) expandedHead.push(row.cells);
    } else {
      expandedBody.push(...rows);
    }
  }

  let headerRows: string[][] = expandedHead;
  let dataRows: string[][] = [];

  if (hasExplicitHead) {
    dataRows = expandedBody.map((row) => row.cells);
  } else {
    // When no <thead> exists, treat leading all-<th> rows as headers.
    let splitIdx = 0;
    while (splitIdx < expandedBody.length && expandedBody[splitIdx]!.isHeader) splitIdx++;
    if (splitIdx > 0 && splitIdx < expandedBody.length) {
      headerRows = expandedBody.slice(0, splitIdx).map((row) => row.cells);
      dataRows = expandedBody.slice(splitIdx).map((row) => row.cells);
    } else if (splitIdx > 0 && splitIdx === expandedBody.length && splitIdx === 1) {
      headerRows = [expandedBody[0]!.cells];
      dataRows = [];
    } else {
      headerRows = [];
      dataRows = expandedBody.map((row) => row.cells);
    }
  }

  let colCount = 0;
  for (const row of headerRows) if (row.length > colCount) colCount = row.length;
  for (const row of dataRows) if (row.length > colCount) colCount = row.length;

  const paddedRows = dataRows.map((row) => {
    if (row.length === colCount) return row;
    return [...row, ...Array.from({ length: colCount - row.length }, () => "")];
  });
  const headers = buildUniqueHeaders(headerRows, colCount);
  const objects = headers.length > 0
    ? paddedRows.map((row) => {
        const obj: Record<string, string> = {};
        for (let i = 0; i < headers.length; i++) obj[headers[i]!] = row[i] ?? "";
        return obj;
      })
    : [];

  return {
    ...(caption ? { caption } : {}),
    headers,
    rows: paddedRows,
    objects,
  };
}

function collectTablesFromElements(elements: readonly DomElement[]): DomElement[] {
  const seen = new Set<DomElement>();
  const tables: DomElement[] = [];
  for (const el of elements) {
    if (upperTag(el) === "TABLE") {
      if (!seen.has(el)) {
        seen.add(el);
        tables.push(el);
      }
      continue;
    }
    for (const candidate of el.querySelectorAll("table")) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        tables.push(candidate);
      }
    }
  }
  return tables;
}

function parseJsonLdScript(el: DomElement): unknown[] {
  let raw = (el.textContent ?? "").trim();
  if (!raw) return [];
  raw = raw
    .replace(/^<!--\s*/, "")
    .replace(/\s*-->$/, "")
    .replace(/^\/\*\s*<!\[CDATA\[\s*\*\/\s*/, "")
    .replace(/\s*\/\*\s*\]\]>\s*\*\/$/, "")
    .replace(/^<!\[CDATA\[\s*/, "")
    .replace(/\s*\]\]>$/, "")
    .trim();
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function isJsonLdScript(el: DomElement): boolean {
  return upperTag(el) === "SCRIPT" && JSON_LD_TYPE_RE.test(el.getAttribute("type") ?? "");
}

function collectJsonLdFromElements(elements: readonly DomElement[]): unknown[] {
  const seen = new Set<DomElement>();
  const blocks: unknown[] = [];
  for (const el of elements) {
    if (isJsonLdScript(el)) {
      if (!seen.has(el)) {
        seen.add(el);
        blocks.push(...parseJsonLdScript(el));
      }
      continue;
    }
    for (const script of el.querySelectorAll("script[type]")) {
      if (isJsonLdScript(script) && !seen.has(script)) {
        seen.add(script);
        blocks.push(...parseJsonLdScript(script));
      }
    }
  }
  return blocks;
}

function stripScriptJsonWrappers(raw: string): string {
  return raw
    .trim()
    .replace(/^<!--\s*/, "")
    .replace(/\s*-->$/, "")
    .replace(/^\/\*\s*<!\[CDATA\[\s*\*\/\s*/, "")
    .replace(/\s*\/\*\s*\]\]>\s*\*\/$/, "")
    .replace(/^<!\[CDATA\[\s*/, "")
    .replace(/\s*\]\]>$/, "")
    .trim();
}

function extractBalancedJsonLiteral(src: string, startIdx: number): { literal: string; endIdx: number } | undefined {
  let i = startIdx;
  while (i < src.length && /\s/.test(src[i]!)) i++;
  if (i >= src.length) return undefined;
  const open = src[i]!;
  if (open !== "{" && open !== "[") return undefined;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = i; j < src.length; j++) {
    const ch = src[j]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        return { literal: src.slice(i, j + 1), endIdx: j + 1 };
      }
    }
  }
  return undefined;
}

function parseNextFlightPayload(payload: unknown): unknown {
  if (typeof payload !== "string") return payload;
  const trimmed = payload.trim();
  if (!trimmed) return payload;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch { /* fall through to line-delimited RSC flight parser */ }
  }
  const records: Record<string, unknown> = {};
  let parsedAny = false;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0 || colon > 16) continue;
    const key = line.slice(0, colon);
    if (!/^[0-9a-zA-Z]+$/.test(key)) continue;
    let val = line.slice(colon + 1).trim();
    // Next.js flight lines can carry a 1-letter opcode prefix before JSON (`I[...]`, `T...`, `HL[...]`).
    if (/^[A-Z]{1,2}[\[{]/.test(val)) {
      const braceIdx = val.search(/[\[{]/);
      if (braceIdx > 0) val = val.slice(braceIdx);
    }
    if (val.startsWith("{") || val.startsWith("[") || val.startsWith('"')) {
      try {
        records[key] = JSON.parse(val);
        parsedAny = true;
      } catch { /* ignore unparseable flight fragment */ }
    }
  }
  return parsedAny ? records : payload;
}

function extractNextFlightBlocks(rawScript: string, id?: string): HydrationBlock[] {
  if (!rawScript.includes("__next_f")) return [];
  const out: HydrationBlock[] = [];
  NEXT_FLIGHT_PUSH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NEXT_FLIGHT_PUSH_RE.exec(rawScript)) !== null) {
    const argStart = m.index + m[0].length;
    const lit = extractBalancedJsonLiteral(rawScript, argStart);
    if (!lit) continue;
    NEXT_FLIGHT_PUSH_RE.lastIndex = lit.endIdx;
    try {
      const arr: unknown = JSON.parse(lit.literal);
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const data = arr.length >= 2 ? parseNextFlightPayload(arr[1]) : arr[0];
      out.push({ kind: "next_flight", ...(id ? { id } : {}), data });
    } catch { /* ignore malformed push payload */ }
  }
  return out;
}

function extractInlineNuxtBlocks(rawScript: string, id?: string): HydrationBlock[] {
  if (!rawScript.includes("__NUXT__")) return [];
  const out: HydrationBlock[] = [];
  NUXT_ASSIGN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = NUXT_ASSIGN_RE.exec(rawScript)) !== null) {
    const rhsStart = m.index + m[0].length;
    const lit = extractBalancedJsonLiteral(rawScript, rhsStart);
    if (!lit) continue;
    NUXT_ASSIGN_RE.lastIndex = lit.endIdx;
    try {
      const parsed: unknown = JSON.parse(lit.literal);
      out.push({ kind: "nuxt", ...(id ? { id } : {}), data: parsed });
    } catch { /* ignore non-JSON IIFE Nuxt payloads cleanly */ }
  }
  return out;
}

function collectHydrationFromElements(elements: readonly DomElement[]): HydrationBlock[] {
  const scripts: DomElement[] = [];
  const seen = new Set<DomElement>();
  for (const el of elements) {
    if (upperTag(el) === "SCRIPT") {
      if (!seen.has(el)) {
        seen.add(el);
        scripts.push(el);
      }
      continue;
    }
    for (const script of el.querySelectorAll("script")) {
      if (!seen.has(script)) {
        seen.add(script);
        scripts.push(script);
      }
    }
  }
  const blocks: HydrationBlock[] = [];
  const attachNamed = (key: string | undefined, value: unknown) => {
    if (!key || key in Array.prototype || /^\d+$/.test(key) || key === "length") return;
    if (!Object.prototype.hasOwnProperty.call(blocks, key)) {
      Object.defineProperty(blocks, key, {
        value,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
  };
  for (const script of scripts) {
    const rawText = script.textContent ?? "";
    if (!rawText.trim()) continue;
    const id = script.getAttribute("id")?.trim() || undefined;
    const typeAttr = script.getAttribute("type")?.trim() ?? "";
    if (JSON_LD_TYPE_RE.test(typeAttr)) continue;

    if (id === "__NEXT_DATA__") {
      const cleaned = stripScriptJsonWrappers(rawText);
      try {
        const parsed = JSON.parse(cleaned);
        blocks.push({ kind: "next_data", id, data: parsed });
        attachNamed(id, parsed);
      } catch { /* malformed JSON */ }
      continue;
    }
    if (id === "__NUXT_DATA__") {
      const cleaned = stripScriptJsonWrappers(rawText);
      try {
        const parsed = JSON.parse(cleaned);
        blocks.push({ kind: "nuxt", id, data: parsed });
        attachNamed(id, parsed);
        attachNamed("__NUXT__", parsed);
      } catch { /* malformed JSON */ }
      continue;
    }
    if (APPLICATION_JSON_TYPE_RE.test(typeAttr)) {
      const cleaned = stripScriptJsonWrappers(rawText);
      try {
        const parsed = JSON.parse(cleaned);
        blocks.push({ kind: "application_json", ...(id ? { id } : {}), data: parsed });
        attachNamed(id, parsed);
      } catch { /* malformed JSON */ }
      continue;
    }
    if (rawText.includes("__next_f")) {
      blocks.push(...extractNextFlightBlocks(rawText, id));
    }
    if (rawText.includes("__NUXT__")) {
      const nuxtBlocks = extractInlineNuxtBlocks(rawText, id);
      blocks.push(...nuxtBlocks);
      if (nuxtBlocks.length > 0) attachNamed("__NUXT__", nuxtBlocks[0]!.data);
    }
    WINDOW_STATE_ASSIGN_RE.lastIndex = 0;
    let wm: RegExpExecArray | null;
    while ((wm = WINDOW_STATE_ASSIGN_RE.exec(rawText)) !== null) {
      const stateKey = wm[1]!;
      const lit = extractBalancedJsonLiteral(rawText, wm.index + wm[0].length);
      if (!lit) continue;
      WINDOW_STATE_ASSIGN_RE.lastIndex = lit.endIdx;
      try {
        const parsed = JSON.parse(lit.literal);
        const kind = stateKey === "__NEXT_DATA__" ? "next_data" : "window_state";
        blocks.push({ kind, id: stateKey, data: parsed });
        attachNamed(stateKey, parsed);
      } catch { /* ignore non-JSON assignment */ }
    }
  }
  return blocks as HydrationResult;
}

function matchesSelector(el: DomElement, selector: string, doc: DomDocument): boolean {
  if (typeof el.matches === "function") {
    try {
      return el.matches(selector);
    } catch {
      return false;
    }
  }
  for (const candidate of doc.querySelectorAll(selector)) {
    if (candidate === el) return true;
  }
  return false;
}

function createSelection(elements: readonly DomElement[], doc: DomDocument): HtmlSelection {
  const items = Object.freeze([...elements]);
  const selection: HtmlSelection = {
    get length() {
      return items.length;
    },
    get elements() {
      return items;
    },
    *[Symbol.iterator]() {
      for (const el of items) yield createSelection([el], doc);
    },
    map<T>(fn: (el: HtmlSelection, index: number) => T): T[] {
      return items.map((el, index) => fn(createSelection([el], doc), index));
    },
    filter(predicate: string | ((el: HtmlSelection, index: number) => boolean)): HtmlSelection {
      if (typeof predicate === "string") {
        const trimmed = predicate.trim();
        if (!trimmed) return createSelection([], doc);
        return createSelection(items.filter((el) => matchesSelector(el, trimmed, doc)), doc);
      }
      return createSelection(items.filter((el, index) => predicate(createSelection([el], doc), index)), doc);
    },
    find(selector: string): HtmlSelection {
      const trimmed = selector.trim();
      if (!trimmed || items.length === 0) return createSelection([], doc);
      const seen = new Set<DomElement>();
      const matched: DomElement[] = [];
      for (const el of items) {
        for (const hit of el.querySelectorAll(trimmed)) {
          if (!seen.has(hit)) {
            seen.add(hit);
            matched.push(hit);
          }
        }
      }
      return createSelection(matched, doc);
    },
    first(): HtmlSelection {
      return items.length > 0 ? createSelection([items[0]!], doc) : createSelection([], doc);
    },
    last(): HtmlSelection {
      return items.length > 0 ? createSelection([items[items.length - 1]!], doc) : createSelection([], doc);
    },
    eq(index: number): HtmlSelection {
      const resolved = index < 0 ? items.length + index : index;
      const hit = items[resolved];
      return hit ? createSelection([hit], doc) : createSelection([], doc);
    },
    toArray(): HtmlSelection[] {
      return items.map((el) => createSelection([el], doc));
    },
    text(): string {
      if (items.length === 0) return "";
      if (items.length === 1) return elementText(items[0]!);
      return items.map(elementText).filter(Boolean).join("\n");
    },
    texts(): string[] {
      return items.map(elementText);
    },
    html(): string {
      return items.length > 0 ? String(items[0]!.innerHTML ?? "") : "";
    },
    outerHtml(): string {
      return items.length > 0 ? String(items[0]!.outerHTML ?? "") : "";
    },
    attr(name: string): string | undefined {
      if (items.length === 0) return undefined;
      const value = items[0]!.getAttribute(name);
      return value === null ? undefined : value;
    },
    attrs(): Record<string, string> {
      return items.length > 0 ? elementAttrs(items[0]!) : {};
    },
    table(): ExtractedTable[] {
      return collectTablesFromElements(items).map(extractSingleTable);
    },
    tables(): ExtractedTable[] {
      return collectTablesFromElements(items).map(extractSingleTable);
    },
    jsonLd(): unknown[] {
      return collectJsonLdFromElements(items);
    },
    hydration(): HydrationBlock[] {
      return collectHydrationFromElements(items);
    },
  };
  return selection;
}

/**
 * Create a fast, reusable jQuery-familiar DOM/CSS query handle (`$`) over raw HTML, SVG, or XML.
 * Supports `$(selector)` with `.length`, iteration, `.map`, `.filter`, `.find`, `.text`, `.html`,
 * `.attr`, `.attrs`, `.table()` (colspan/rowspan-aware `{ headers, rows, objects }[]`), and
 * `.jsonLd()` (`application/ld+json` extraction).
 */
export function createHtmlQueryHandle(htmlString: string): HtmlQueryHandle {
  const source = typeof htmlString === "string" ? htmlString : String(htmlString ?? "");
  const doc = parseMarkupDocument(source);

  const rootElements = (): DomElement[] => (doc.documentElement ? [doc.documentElement] : []);

  const query = ((selector?: string | DomElement | readonly DomElement[] | HtmlSelection): HtmlSelection => {
    if (selector === undefined) return createSelection(rootElements(), doc);
    if (typeof selector === "string") {
      const trimmed = selector.trim();
      if (!trimmed || !doc.documentElement) return createSelection([], doc);
      return createSelection(Array.from(doc.querySelectorAll(trimmed)), doc);
    }
    if (isSelection(selector)) return createSelection(selector.elements, doc);
    if (Array.isArray(selector)) return createSelection(selector as readonly DomElement[], doc);
    return createSelection([selector as DomElement], doc);
  }) as HtmlQueryHandle;

  Object.defineProperties(query, {
    document: { value: doc, enumerable: true },
    html: { value: () => (doc.documentElement ? String(doc.documentElement.outerHTML ?? source) : source), enumerable: true },
    text: { value: () => (doc.documentElement ? elementText(doc.documentElement) : ""), enumerable: true },
    title: { value: () => { const el = doc.querySelector("title"); return el ? elementText(el) : ""; }, enumerable: true },
    meta: {
      value: (): Record<string, string> => {
        const result: Record<string, string> = {};
        if (!doc.documentElement) return result;
        for (const el of doc.querySelectorAll("meta[content]")) {
          const key = el.getAttribute("property") ?? el.getAttribute("name") ?? el.getAttribute("http-equiv");
          const content = el.getAttribute("content");
          if (key && content !== null && !(key in result)) {
            result[key] = content;
          }
        }
        return result;
      },
      enumerable: true,
    },
    table: { value: () => createSelection(rootElements(), doc).table(), enumerable: true },
    tables: { value: () => createSelection(rootElements(), doc).table(), enumerable: false },
    jsonLd: { value: () => createSelection(rootElements(), doc).jsonLd(), enumerable: true },
    hydration: { value: () => createSelection(rootElements(), doc).hydration(), enumerable: true },
  });

  return query;
}
