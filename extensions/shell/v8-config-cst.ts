// Lossless comment-preserving Config CST handles (`.yaml()`, `.jsonc()`, `.toml()`)
// plus lazy shadowable globals (`YAML`, `jsonc`) with 0.0ms cold-start cost.
import { createRequire } from "node:module";
import type * as JsoncParser from "jsonc-parser";
import type * as YamlPkg from "yaml";

const nodeRequire = createRequire(import.meta.url);

export const CONFIG_CST_BRAND = Symbol.for("jeito.v8.configCst.v1");

export type ConfigCstKind = "yaml" | "jsonc" | "toml";
export type ConfigPath = string | readonly (string | number)[];

export interface ConfigCstSaveOptions {
  verify?: string | "auto";
  allowSyntax?: boolean;
  force?: boolean;
  dryRun?: boolean;
}

export interface ConfigCstOptions {
  path?: string;
  hash?: string;
  /** Optional VM-realm rehydration cloner so `.data`, `.get()`, and `.toJSON()` satisfy strict cross-realm `assert.deepEqual`. */
  cloneToRealm?: <T>(value: T) => T;
  saveFile?: (
    path: string,
    nextContent: string,
    opts?: ConfigCstSaveOptions,
    originalText?: string,
  ) => Promise<Record<string, unknown>>;
}

export interface ConfigCstDocument {
  readonly [CONFIG_CST_BRAND]: true;
  readonly kind: ConfigCstKind;
  readonly path?: string;
  readonly hash?: string;
  readonly originalText: string;
  readonly changed: boolean;
  readonly data: unknown;
  get(path?: ConfigPath): unknown;
  set(path: ConfigPath, value: unknown): this;
  delete(path: ConfigPath): this;
  toString(): string;
  save(opts?: ConfigCstSaveOptions): Promise<Record<string, unknown>>;
  toJSON(): unknown;
}

export function isConfigCstDocument(val: unknown): val is ConfigCstDocument {
  return Boolean(val && typeof val === "object" && (val as Record<symbol, unknown>)[CONFIG_CST_BRAND] === true);
}

function rehydrateRealmValue<T>(value: T, cloneToRealm?: <U>(v: U) => U): T {
  if (!cloneToRealm || value === null || typeof value !== "object") return value;
  try {
    return cloneToRealm(value);
  } catch {
    return value;
  }
}

// ============================================================================
// Lazy Loaders (`0.0ms` cold-start)
// ============================================================================

let cachedYamlMod: typeof YamlPkg | undefined;
export function getLazyYaml(): typeof YamlPkg {
  if (!cachedYamlMod) {
    cachedYamlMod = nodeRequire("yaml") as typeof YamlPkg;
  }
  return cachedYamlMod;
}

let cachedJsoncMod: typeof JsoncParser | undefined;
export function getLazyJsonc(): typeof JsoncParser {
  if (!cachedJsoncMod) {
    cachedJsoncMod = nodeRequire("jsonc-parser") as typeof JsoncParser;
  }
  return cachedJsoncMod;
}

function normalizePathSegments(path?: ConfigPath): Array<string | number> {
  if (path === undefined || path === null) return [];
  if (Array.isArray(path)) return [...path];
  const s = String(path).trim();
  if (!s) return [];
  // Support dotted path string like "compilerOptions.strict" or "services.web.ports.0"
  return s.split(".").map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg));
}

function detectIndentation(text: string): { tabSize: number; insertSpaces: boolean; eol: string } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  for (const line of text.split(/\r?\n/)) {
    const m = /^([ \t]+)\S/.exec(line);
    if (!m) continue;
    const indent = m[1]!;
    if (indent.startsWith("\t")) {
      return { tabSize: 2, insertSpaces: false, eol };
    }
    return { tabSize: Math.max(1, Math.min(8, indent.length)), insertSpaces: true, eol };
  }
  return { tabSize: 2, insertSpaces: true, eol };
}

async function commitConfigCstDocument(
  doc: ConfigCstDocument,
  saveFile?: ConfigCstOptions["saveFile"],
  opts?: ConfigCstSaveOptions,
  onSaved?: (nextText: string) => void,
): Promise<Record<string, unknown>> {
  if (!doc.path) {
    throw new Error(`${doc.kind}().save() requires a file path (open via read("path") first)`);
  }
  const nextText = doc.toString();
  if (nextText === doc.originalText && !opts?.force) {
    return { ok: true, status: "noop", path: doc.path, modified: 0 };
  }
  if (!saveFile) {
    throw new Error(`${doc.kind}().save() is not connected to an edit/commit handler in this context`);
  }
  const res = await saveFile(doc.path, nextText, opts, doc.originalText);
  if (opts?.dryRun !== true && res && res.ok !== false) {
    onSaved?.(nextText);
  }
  return res;
}

// ============================================================================
// 1. Lossless YAML CST Handle (backed by `yaml.parseDocument`)
// ============================================================================

export function createYamlCstDocument(rawText: string, opts: ConfigCstOptions = {}): ConfigCstDocument {
  const YAML = getLazyYaml();
  const doc = YAML.parseDocument(rawText, { keepSourceTokens: true });
  let savedOriginalText = rawText;

  const handle: ConfigCstDocument = {
    [CONFIG_CST_BRAND]: true,
    kind: "yaml",
    path: opts.path,
    hash: opts.hash,
    get originalText() {
      return savedOriginalText;
    },
    get changed() {
      return doc.toString() !== savedOriginalText;
    },
    get data() {
      return rehydrateRealmValue(doc.toJS(), opts.cloneToRealm);
    },
    get(path?: ConfigPath) {
      const segs = normalizePathSegments(path);
      if (segs.length === 0) return rehydrateRealmValue(doc.toJS(), opts.cloneToRealm);
      const val = doc.getIn(segs, true);
      if (val && typeof val === "object" && typeof (val as any).toJSON === "function") {
        return rehydrateRealmValue((val as any).toJSON(), opts.cloneToRealm);
      }
      return rehydrateRealmValue(val, opts.cloneToRealm);
    },
    set(path: ConfigPath, value: unknown) {
      const segs = normalizePathSegments(path);
      if (segs.length === 0) {
        doc.contents = doc.createNode(value) as any;
        return this;
      }
      doc.setIn(segs, value);
      return this;
    },
    delete(path: ConfigPath) {
      const segs = normalizePathSegments(path);
      if (segs.length === 0) {
        doc.contents = null;
        return this;
      }
      doc.deleteIn(segs);
      return this;
    },
    toString() {
      return doc.toString();
    },
    async save(saveOpts?: ConfigCstSaveOptions) {
      return await commitConfigCstDocument(this, opts.saveFile, saveOpts, (nextText) => {
        savedOriginalText = nextText;
      });
    },
    toJSON() {
      return rehydrateRealmValue(doc.toJS(), opts.cloneToRealm);
    },
  };
  return handle;
}

// ============================================================================
// 2. Lossless JSONC CST Handle (backed by Microsoft `jsonc-parser`)
// ============================================================================

export function createJsoncCstDocument(rawText: string, opts: ConfigCstOptions = {}): ConfigCstDocument {
  const jsonc = getLazyJsonc();
  const formattingOptions = detectIndentation(rawText);
  let currentText = rawText;
  let savedOriginalText = rawText;

  const parseData = () => {
    const errors: JsoncParser.ParseError[] = [];
    return jsonc.parse(currentText, errors, { allowTrailingComma: true });
  };

  const handle: ConfigCstDocument = {
    [CONFIG_CST_BRAND]: true,
    kind: "jsonc",
    path: opts.path,
    hash: opts.hash,
    get originalText() {
      return savedOriginalText;
    },
    get changed() {
      return currentText !== savedOriginalText;
    },
    get data() {
      return rehydrateRealmValue(parseData(), opts.cloneToRealm);
    },
    get(path?: ConfigPath) {
      const segs = normalizePathSegments(path);
      if (segs.length === 0) return rehydrateRealmValue(parseData(), opts.cloneToRealm);
      const tree = jsonc.parseTree(currentText);
      if (!tree) return undefined;
      const node = jsonc.findNodeAtLocation(tree, segs);
      return node ? rehydrateRealmValue(jsonc.getNodeValue(node), opts.cloneToRealm) : undefined;
    },
    set(path: ConfigPath, value: unknown) {
      const segs = normalizePathSegments(path);
      if (segs.length === 0) {
        const space = formattingOptions.insertSpaces ? formattingOptions.tabSize : "\t";
        currentText = `${JSON.stringify(value, null, space)}${currentText.endsWith("\n") ? formattingOptions.eol : ""}`;
        return this;
      }
      const edits = jsonc.modify(currentText, segs, value, { formattingOptions });
      if (edits.length > 0) {
        currentText = jsonc.applyEdits(currentText, edits);
      }
      return this;
    },
    delete(path: ConfigPath) {
      const segs = normalizePathSegments(path);
      if (segs.length === 0) return this;
      const edits = jsonc.modify(currentText, segs, undefined, { formattingOptions });
      if (edits.length > 0) {
        currentText = jsonc.applyEdits(currentText, edits);
      }
      return this;
    },
    toString() {
      return currentText;
    },
    async save(saveOpts?: ConfigCstSaveOptions) {
      return await commitConfigCstDocument(this, opts.saveFile, saveOpts, (nextText) => {
        savedOriginalText = nextText;
      });
    },
    toJSON() {
      return rehydrateRealmValue(parseData(), opts.cloneToRealm);
    },
  };
  return handle;
}

// ============================================================================
// 3. Surgical Comment-Preserving TOML CST Handle
// ============================================================================

interface TomlKeyEntrySpan {
  /** Full canonical path (e.g. ["package", "version"] or ["dependencies", "serde", "version"]). */
  fullPath: string[];
  /** Line start byte offset (for top-level key-value entries) or entry start inside an inline table. */
  entryStart: number;
  /** End byte offset including newline for top-level entry (exclusive of next line). */
  entryEnd: number;
  /** Value start offset in the raw text. */
  valueStart: number;
  /** Value end offset in the raw text (strictly before trailing spaces / inline `#` comment). */
  valueEnd: number;
  /** Whether this entry sits inside an inline table `{ ... }`. */
  inlineTableParent?: {
    openBrace: number;
    closeBrace: number;
    entryStart: number;
    entryEnd: number;
  };
}

interface TomlSectionSpan {
  path: string[];
  isArrayTable: boolean;
  headerStart: number;
  headerLineEnd: number;
  /** Offset right after the last key-value entry in this section (or after headerLineEnd if empty). */
  insertOffset: number;
  indent: string;
}

interface ParsedTomlCst {
  data: Record<string, unknown>;
  entries: TomlKeyEntrySpan[];
  sections: TomlSectionSpan[];
  eol: string;
}

function isTomlBareKeyChar(ch: string): boolean {
  return /[A-Za-z0-9_-]/.test(ch);
}

function skipTomlWs(src: string, pos: number): number {
  while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos++;
  return pos;
}

function skipTomlWsAndComments(src: string, pos: number): number {
  while (pos < src.length) {
    const ch = src[pos]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos++;
    } else if (ch === "#") {
      while (pos < src.length && src[pos] !== "\n") pos++;
    } else {
      break;
    }
  }
  return pos;
}

function parseTomlBasicString(src: string, pos: number): { value: string; end: number } {
  // Multiline """..."""
  if (src.startsWith('"""', pos)) {
    let i = pos + 3;
    if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
    else if (src[i] === "\n") i += 1;
    let out = "";
    while (i < src.length) {
      if (src.startsWith('"""', i)) {
        // Allow up to 2 extra quotes inside closing delimiter
        let q = 3;
        while (src[i + q] === '"' && q < 5) q++;
        out += '"'.repeat(q - 3);
        return { value: out, end: i + q };
      }
      if (src[i] === "\\") {
        const next = src[i + 1];
        if (next === "\n" || next === "\r" || next === " " || next === "\t") {
          // Line-ending backslash trims whitespace & newlines
          let j = i + 1;
          while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
          if (src[j] === "\r" && src[j + 1] === "\n") j += 2;
          else if (src[j] === "\n") j += 1;
          while (j < src.length && (src[j] === " " || src[j] === "\t" || src[j] === "\r" || src[j] === "\n")) j++;
          i = j;
          continue;
        }
        const esc = decodeTomlEscape(src, i);
        out += esc.char;
        i = esc.next;
      } else {
        out += src[i++];
      }
    }
    throw new SyntaxError("Unterminated TOML multiline basic string");
  }
  // Single-line "..."
  let i = pos + 1;
  let out = "";
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"') return { value: out, end: i + 1 };
    if (ch === "\\") {
      const esc = decodeTomlEscape(src, i);
      out += esc.char;
      i = esc.next;
    } else {
      out += ch;
      i++;
    }
  }
  throw new SyntaxError("Unterminated TOML basic string");
}

function decodeTomlEscape(src: string, pos: number): { char: string; next: number } {
  const ch = src[pos + 1];
  switch (ch) {
    case "b": return { char: "\b", next: pos + 2 };
    case "t": return { char: "\t", next: pos + 2 };
    case "n": return { char: "\n", next: pos + 2 };
    case "f": return { char: "\f", next: pos + 2 };
    case "r": return { char: "\r", next: pos + 2 };
    case '"': return { char: '"', next: pos + 2 };
    case "\\": return { char: "\\", next: pos + 2 };
    case "u": {
      const hex = src.slice(pos + 2, pos + 6);
      return { char: String.fromCodePoint(parseInt(hex, 16)), next: pos + 6 };
    }
    case "U": {
      const hex = src.slice(pos + 2, pos + 10);
      return { char: String.fromCodePoint(parseInt(hex, 16)), next: pos + 10 };
    }
    default:
      return { char: ch ?? "", next: pos + 2 };
  }
}

function parseTomlLiteralString(src: string, pos: number): { value: string; end: number } {
  if (src.startsWith("'''", pos)) {
    let i = pos + 3;
    if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
    else if (src[i] === "\n") i += 1;
    const closeIdx = src.indexOf("'''", i);
    if (closeIdx < 0) throw new SyntaxError("Unterminated TOML multiline literal string");
    return { value: src.slice(i, closeIdx), end: closeIdx + 3 };
  }
  const closeIdx = src.indexOf("'", pos + 1);
  if (closeIdx < 0) throw new SyntaxError("Unterminated TOML literal string");
  return { value: src.slice(pos + 1, closeIdx), end: closeIdx + 1 };
}

function parseTomlKeyPath(src: string, pos: number): { keys: string[]; end: number } {
  const keys: string[] = [];
  let i = skipTomlWs(src, pos);
  while (i < src.length) {
    i = skipTomlWs(src, i);
    const ch = src[i];
    if (ch === '"') {
      const str = parseTomlBasicString(src, i);
      keys.push(str.value);
      i = str.end;
    } else if (ch === "'") {
      const str = parseTomlLiteralString(src, i);
      keys.push(str.value);
      i = str.end;
    } else {
      const start = i;
      while (i < src.length && isTomlBareKeyChar(src[i]!)) i++;
      if (i === start) break;
      keys.push(src.slice(start, i));
    }
    i = skipTomlWs(src, i);
    if (src[i] === ".") {
      i++;
      continue;
    }
    break;
  }
  return { keys, end: i };
}

function parseTomlScalarToken(raw: string): unknown {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "inf" || s === "+inf") return Infinity;
  if (s === "-inf") return -Infinity;
  if (s === "nan" || s === "+nan" || s === "-nan") return NaN;
  if (/^[+-]?0x[0-9a-fA-F_]+$/.test(s)) return parseInt(s.replace(/_/g, ""), 16);
  if (/^[+-]?0o[0-7_]+$/.test(s)) return parseInt(s.replace(/0o|_/g, ""), 8);
  if (/^[+-]?0b[01_]+$/.test(s)) return parseInt(s.replace(/0b|_/g, ""), 2);
  if (/^[+-]?\d[\d_]*$/.test(s)) {
    const n = Number(s.replace(/_/g, ""));
    return Number.isSafeInteger(n) ? n : s;
  }
  if (/^[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?$/.test(s)) {
    const n = Number(s.replace(/_/g, ""));
    if (!Number.isNaN(n)) return n;
  }
  return s;
}

function parseTomlValue(
  src: string,
  pos: number,
  prefixPath: string[],
  entries: TomlKeyEntrySpan[],
): { value: unknown; start: number; end: number } {
  const start = skipTomlWs(src, pos);
  const ch = src[start];
  if (ch === '"') {
    const r = parseTomlBasicString(src, start);
    return { value: r.value, start, end: r.end };
  }
  if (ch === "'") {
    const r = parseTomlLiteralString(src, start);
    return { value: r.value, start, end: r.end };
  }
  if (ch === "[") {
    const arr: unknown[] = [];
    let i = start + 1;
    while (i < src.length) {
      i = skipTomlWsAndComments(src, i);
      if (src[i] === "]") return { value: arr, start, end: i + 1 };
      const elem = parseTomlValue(src, i, [...prefixPath, String(arr.length)], entries);
      arr.push(elem.value);
      i = skipTomlWsAndComments(src, elem.end);
      if (src[i] === ",") {
        i++;
        continue;
      }
      if (src[i] === "]") return { value: arr, start, end: i + 1 };
    }
    throw new SyntaxError("Unterminated TOML array");
  }
  if (ch === "{") {
    const obj: Record<string, unknown> = {};
    const openBrace = start;
    const inlineEntries: TomlKeyEntrySpan[] = [];
    let i = start + 1;
    while (i < src.length) {
      i = skipTomlWs(src, i);
      if (src[i] === "}") {
        const closeBrace = i;
        for (const ie of inlineEntries) {
          if (ie.inlineTableParent) ie.inlineTableParent.closeBrace = closeBrace;
          entries.push(ie);
        }
        return { value: obj, start, end: closeBrace + 1 };
      }
      const entryStart = i;
      const kp = parseTomlKeyPath(src, i);
      i = skipTomlWs(src, kp.end);
      if (src[i] !== "=") throw new SyntaxError(`Expected '=' in TOML inline table at offset ${i}`);
      i = skipTomlWs(src, i + 1);
      const val = parseTomlValue(src, i, [...prefixPath, ...kp.keys], entries);
      setDeepObjectValue(obj, kp.keys, val.value);
      inlineEntries.push({
        fullPath: [...prefixPath, ...kp.keys],
        entryStart,
        entryEnd: val.end,
        valueStart: val.start,
        valueEnd: val.end,
        inlineTableParent: {
          openBrace,
          closeBrace: -1,
          entryStart,
          entryEnd: val.end,
        },
      });
      i = skipTomlWs(src, val.end);
      if (src[i] === ",") {
        i++;
        continue;
      }
      if (src[i] === "}") {
        const closeBrace = i;
        for (const ie of inlineEntries) {
          if (ie.inlineTableParent) ie.inlineTableParent.closeBrace = closeBrace;
          entries.push(ie);
        }
        return { value: obj, start, end: closeBrace + 1 };
      }
    }
    throw new SyntaxError("Unterminated TOML inline table");
  }
  // Scalar (number, bool, date/time) up to delimiter or comment/newline
  let i = start;
  while (i < src.length && !/[\r\n#,\}\]]/.test(src[i]!)) i++;
  let end = i;
  while (end > start && (src[end - 1] === " " || src[end - 1] === "\t")) end--;
  return { value: parseTomlScalarToken(src.slice(start, end)), start, end };
}

function setDeepObjectValue(root: Record<string, unknown>, path: string[], value: unknown): void {
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]!;
    const existing = cur[seg];
    if (Array.isArray(existing) && existing.length > 0 && typeof existing[existing.length - 1] === "object") {
      cur = existing[existing.length - 1] as Record<string, unknown>;
    } else if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      cur = existing as Record<string, unknown>;
    } else {
      const next: Record<string, unknown> = {};
      cur[seg] = next;
      cur = next;
    }
  }
  if (path.length > 0) {
    cur[path[path.length - 1]!] = value;
  }
}

function ensureTableTarget(
  root: Record<string, unknown>,
  path: string[],
  isArrayTable: boolean,
): { target: Record<string, unknown>; canonicalPath: string[] } {
  let cur: Record<string, unknown> = root;
  const canonicalPath: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!;
    const isLast = i === path.length - 1;
    if (isLast && isArrayTable) {
      if (!Array.isArray(cur[seg])) cur[seg] = [];
      const arr = cur[seg] as unknown[];
      const elem: Record<string, unknown> = {};
      arr.push(elem);
      canonicalPath.push(seg, String(arr.length - 1));
      return { target: elem, canonicalPath };
    }
    const existing = cur[seg];
    if (Array.isArray(existing) && existing.length > 0 && typeof existing[existing.length - 1] === "object") {
      canonicalPath.push(seg, String(existing.length - 1));
      cur = existing[existing.length - 1] as Record<string, unknown>;
    } else if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      canonicalPath.push(seg);
      cur = existing as Record<string, unknown>;
    } else {
      const next: Record<string, unknown> = {};
      cur[seg] = next;
      canonicalPath.push(seg);
      cur = next;
    }
  }
  return { target: cur, canonicalPath };
}

function parseTomlCst(src: string): ParsedTomlCst {
  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const data: Record<string, unknown> = {};
  const entries: TomlKeyEntrySpan[] = [];
  const sections: TomlSectionSpan[] = [];

  let currentSectionPath: string[] = [];
  let currentTarget: Record<string, unknown> = data;
  let currentSection: TomlSectionSpan | null = null;

  let pos = 0;
  while (pos < src.length) {
    const lineStart = pos;
    const wsEnd = skipTomlWs(src, pos);
    const ch = src[wsEnd];

    // Blank line or full-line comment
    if (ch === undefined || ch === "\n" || ch === "\r" || ch === "#") {
      while (pos < src.length && src[pos] !== "\n") pos++;
      if (src[pos] === "\n") pos++;
      continue;
    }

    // Table header `[section]` or `[[array.of.tables]]`
    if (ch === "[") {
      const isArrayTable = src[wsEnd + 1] === "[";
      const headerKeys = parseTomlKeyPath(src, wsEnd + (isArrayTable ? 2 : 1));
      let afterClose = skipTomlWs(src, headerKeys.end);
      if (isArrayTable && src.startsWith("]]", afterClose)) afterClose += 2;
      else if (!isArrayTable && src[afterClose] === "]") afterClose += 1;
      let lineEnd = afterClose;
      while (lineEnd < src.length && src[lineEnd] !== "\n") lineEnd++;
      if (src[lineEnd] === "\n") lineEnd++;

      const ensured = ensureTableTarget(data, headerKeys.keys, isArrayTable);
      currentSectionPath = ensured.canonicalPath;
      currentTarget = ensured.target;
      currentSection = {
        path: [...currentSectionPath],
        isArrayTable,
        headerStart: lineStart,
        headerLineEnd: lineEnd,
        insertOffset: lineEnd,
        indent: src.slice(lineStart, wsEnd),
      };
      sections.push(currentSection);
      pos = lineEnd;
      continue;
    }

    // Key = Value entry
    const kp = parseTomlKeyPath(src, wsEnd);
    const eqPos = skipTomlWs(src, kp.end);
    if (kp.keys.length === 0 || src[eqPos] !== "=") {
      // Unrecognized line — skip safely to next line
      while (pos < src.length && src[pos] !== "\n") pos++;
      if (src[pos] === "\n") pos++;
      continue;
    }

    const fullPath = [...currentSectionPath, ...kp.keys];
    const parsedVal = parseTomlValue(src, eqPos + 1, fullPath, entries);
    setDeepObjectValue(currentTarget, kp.keys, parsedVal.value);

    // Advance to end of the line containing parsedVal.end (preserving trailing `# comment`)
    let entryEnd = parsedVal.end;
    while (entryEnd < src.length && src[entryEnd] !== "\n") entryEnd++;
    if (src[entryEnd] === "\n") entryEnd++;

    entries.push({
      fullPath,
      entryStart: lineStart,
      entryEnd,
      valueStart: parsedVal.start,
      valueEnd: parsedVal.end,
    });
    if (currentSection) {
      currentSection.insertOffset = entryEnd;
    }
    pos = entryEnd;
  }

  return { data, entries, sections, eol };
}

function formatTomlKeySegment(key: string): string {
  if (/^[A-Za-z0-9_-]+$/.test(key)) return key;
  return JSON.stringify(key);
}

function formatTomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "nan";
    if (value === Infinity) return "inf";
    if (value === -Infinity) return "-inf";
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => formatTomlValue(v)).join(", ")}]`;
  }
  if (value && typeof value === "object") {
    const pairs = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${formatTomlKeySegment(k)} = ${formatTomlValue(v)}`);
    return `{ ${pairs.join(", ")} }`;
  }
  return '""';
}

function pathEquals(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function getDeepValue(obj: unknown, path: Array<string | number>): unknown {
  let cur: unknown = obj;
  for (const seg of path) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return cur;
}

export function createTomlCstDocument(rawText: string, opts: ConfigCstOptions = {}): ConfigCstDocument {
  let currentText = rawText;
  let savedOriginalText = rawText;

  const parseNow = () => parseTomlCst(currentText);

  const handle: ConfigCstDocument = {
    [CONFIG_CST_BRAND]: true,
    kind: "toml",
    path: opts.path,
    hash: opts.hash,
    get originalText() {
      return savedOriginalText;
    },
    get changed() {
      return currentText !== savedOriginalText;
    },
    get data() {
      return rehydrateRealmValue(parseNow().data, opts.cloneToRealm);
    },
    get(path?: ConfigPath) {
      const segs = normalizePathSegments(path);
      const parsed = parseNow();
      if (segs.length === 0) return rehydrateRealmValue(parsed.data, opts.cloneToRealm);
      return rehydrateRealmValue(getDeepValue(parsed.data, segs), opts.cloneToRealm);
    },
    set(path: ConfigPath, value: unknown) {
      const segs = normalizePathSegments(path).map(String);
      if (segs.length === 0) return this;
      const parsed = parseNow();
      const formatted = formatTomlValue(value);

      // 1. Exact existing key match (top-level or inside inline table!) -> surgical value-span replacement!
      const match = [...parsed.entries].reverse().find((e) => pathEquals(e.fullPath, segs));
      if (match) {
        currentText = currentText.slice(0, match.valueStart) + formatted + currentText.slice(match.valueEnd);
        return this;
      }

      // 2. Parent is an inline table (e.g. `serde = { version = "1.0" }` -> adding `features`)
      if (segs.length >= 2) {
        const parentPath = segs.slice(0, -1);
        const leafKey = segs[segs.length - 1]!;
        const parentEntry = [...parsed.entries].reverse().find((e) => pathEquals(e.fullPath, parentPath));
        if (parentEntry && currentText[parentEntry.valueStart] === "{") {
          const closeIdx = parentEntry.valueEnd - 1;
          const inner = currentText.slice(parentEntry.valueStart + 1, closeIdx);
          const trimmedInner = inner.trim();
          const hasTrailingSpace = /\s+$/.test(inner);
          const insertText = trimmedInner.length === 0
            ? ` ${formatTomlKeySegment(leafKey)} = ${formatted} `
            : `${trimmedInner.endsWith(",") ? "" : ","} ${formatTomlKeySegment(leafKey)} = ${formatted}${hasTrailingSpace ? "" : " "}`;
          const insertPos = trimmedInner.length === 0
            ? parentEntry.valueStart + 1
            : (parentEntry.valueStart + 1 + inner.trimEnd().length);
          currentText = currentText.slice(0, insertPos) + insertText + currentText.slice(insertPos);
          return this;
        }
      }

      // 3. Existing matching [section] prefix (longest matching section wins)
      const eol = parsed.eol;
      let bestSection: TomlSectionSpan | null = null;
      for (const sec of parsed.sections) {
        if (sec.path.length < segs.length && pathEquals(sec.path, segs.slice(0, sec.path.length))) {
          if (!bestSection || sec.path.length >= bestSection.path.length) {
            bestSection = sec;
          }
        }
      }
      if (bestSection) {
        const relKey = segs.slice(bestSection.path.length).map(formatTomlKeySegment).join(".");
        const prefix = bestSection.insertOffset > 0 && currentText[bestSection.insertOffset - 1] !== "\n" ? eol : "";
        const line = `${prefix}${bestSection.indent}${relKey} = ${formatted}${eol}`;
        currentText = currentText.slice(0, bestSection.insertOffset) + line + currentText.slice(bestSection.insertOffset);
        return this;
      }

      // 4. Top-level key (length === 1): insert before first [section] or at EOF
      if (segs.length === 1) {
        const line = `${formatTomlKeySegment(segs[0]!)} = ${formatted}${eol}`;
        const firstSec = parsed.sections[0];
        if (firstSec) {
          currentText = currentText.slice(0, firstSec.headerStart) + line + eol + currentText.slice(firstSec.headerStart);
        } else {
          const sep = currentText.length > 0 && !currentText.endsWith("\n") ? eol : "";
          currentText = `${currentText}${sep}${line}`;
        }
        return this;
      }

      // 5. Create new [section] at EOF
      const secHeader = segs.slice(0, -1).map(formatTomlKeySegment).join(".");
      const leafKey = formatTomlKeySegment(segs[segs.length - 1]!);
      const leadSep = currentText.length === 0
        ? ""
        : currentText.endsWith("\n\n") || currentText.endsWith("\r\n\r\n")
          ? ""
          : currentText.endsWith("\n")
            ? eol
            : `${eol}${eol}`;
      currentText = `${currentText}${leadSep}[${secHeader}]${eol}${leafKey} = ${formatted}${eol}`;
      return this;
    },
    delete(path: ConfigPath) {
      const segs = normalizePathSegments(path).map(String);
      if (segs.length === 0) return this;
      const parsed = parseNow();
      const match = [...parsed.entries].reverse().find((e) => pathEquals(e.fullPath, segs));
      if (!match) return this;

      if (match.inlineTableParent) {
        // Remove entry + adjacent comma cleanly inside `{ ... }`
        const { openBrace, closeBrace, entryStart, entryEnd } = match.inlineTableParent;
        let delStart = entryStart;
        let delEnd = entryEnd;
        const after = currentText.slice(delEnd, closeBrace);
        const commaAfter = /^[ \t]*,[ \t]*/.exec(after);
        if (commaAfter) {
          delEnd += commaAfter[0].length;
        } else {
          const before = currentText.slice(openBrace + 1, delStart);
          const commaBefore = /[ \t]*,[ \t]*$/.exec(before);
          if (commaBefore) {
            delStart -= commaBefore[0].length;
          }
        }
        currentText = currentText.slice(0, delStart) + currentText.slice(delEnd);
        return this;
      }

      currentText = currentText.slice(0, match.entryStart) + currentText.slice(match.entryEnd);
      return this;
    },
    toString() {
      return currentText;
    },
    async save(saveOpts?: ConfigCstSaveOptions) {
      return await commitConfigCstDocument(this, opts.saveFile, saveOpts, (nextText) => {
        savedOriginalText = nextText;
      });
    },
    toJSON() {
      return rehydrateRealmValue(parseNow().data, opts.cloneToRealm);
    },
  };
  return handle;
}
