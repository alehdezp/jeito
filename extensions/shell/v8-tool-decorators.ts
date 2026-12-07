// Shared zero-Proxy idiomatic decorators, diff parsers, and 1-line TypeError shape witness
// for V8 REPL tool returns, `last.<tool>`, `$frame()`, and `s.last`.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { createHtmlQueryHandle, type HtmlQueryHandle } from "./html-dom.ts";
import {
  createJsoncCstDocument,
  createTomlCstDocument,
  createYamlCstDocument,
  type ConfigCstSaveOptions,
} from "./v8-config-cst.ts";
import { runSqlOnResult, type SqlEngineContext, type TraceResultLike } from "./v8-sql-engine.ts";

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

/** Strip line/symbol/raw selectors from a read path like `src/huge.json:1..40` or `src/huge.json:full`. */
function stripReadSelector(rawPath: string): { barePath: string; hasPartialSelector: boolean } {
  const s = rawPath.trim();
  const m = /^(.+?)(?::(\d+(?:\.\.|-|\+)\d*|::.+|:full|:raw))(?::raw)?$/i.exec(s);
  if (m && m[1]) {
    const sel = m[2] || "";
    const isFull = /^:?full$/i.test(sel) || /^:?raw$/i.test(sel);
    return { barePath: m[1], hasPartialSelector: !isFull };
  }
  const colonFull = /^(.+?):(?:full|raw)(?::raw)?$/i.exec(s);
  if (colonFull && colonFull[1]) {
    return { barePath: colonFull[1], hasPartialSelector: false };
  }
  return { barePath: s, hasPartialSelector: false };
}

function readUnclippedTextForReadResult(
  self: Record<string, unknown>,
  opts?: DecorateToolOptions,
): string | undefined {
  const pathStr = typeof self.path === "string" ? self.path.trim() : "";
  if (!pathStr) return undefined;
  const { barePath, hasPartialSelector } = stripReadSelector(pathStr);
  if (hasPartialSelector || !barePath) return undefined;
  return readSafeDiskFile(barePath, opts);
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
    for (const item of rec.files) decorateReadResult(item, opts);
    decorateCollectionResult(rec, "files");
    return obj;
  }
  if (rec.ok === false || rec.status === "error") return obj;
  const hasRaw = Object.prototype.hasOwnProperty.call(rec, "rawText");
  const hasText = Object.prototype.hasOwnProperty.call(rec, "text");
  if (!hasRaw && !hasText) return obj;

  const getSource = (self: Record<string, unknown>): string => {
    if (typeof self.rawText === "string") return self.rawText;
    if (typeof self.text === "string") return self.text;
    return "";
  };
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
  defineNonEnum(rec, "json", {
    value(this: Record<string, unknown>) {
      const pathStr = typeof this.path === "string" ? this.path : "";
      const isSummarized =
        this.summarized === true
        || this.complete === false
        || this.status === "summarized"
        || this.truncated === true
        || typeof this.blobPath === "string";
      if (isSummarized) {
        if (typeof this.blobPath === "string" && existsSync(this.blobPath)) {
          try {
            return parseJsonOrJsonlText(readFileSync(this.blobPath, "utf8"), pathStr);
          } catch {}
        }
        const diskRaw = readUnclippedTextForReadResult(this, opts);
        if (typeof diskRaw === "string" && diskRaw.length > 0) {
          return parseJsonOrJsonlText(diskRaw, pathStr);
        }
      }
      const src = getSource(this);
      try {
        return parseJsonOrJsonlText(src, pathStr);
      } catch (firstErr) {
        // Fallback: if read() delivered a numbered/summarized/truncated representation of a real JSON file on disk,
        // parse the full raw file bytes rather than crashing with a spurious SyntaxError.
        const diskRaw = readUnclippedTextForReadResult(this, opts);
        if (typeof diskRaw === "string" && diskRaw.length > 0 && diskRaw !== src) {
          try {
            return parseJsonOrJsonlText(diskRaw, pathStr);
          } catch {}
        }
        throw firstErr;
      }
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
  defineNonEnum(obj as Record<string, unknown>, "sql", {
    value(this: unknown, query: string, params?: unknown) {
      return runSqlOnResult(this, query, params, buildSqlCtx(opts));
    },
  });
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
  defineNonEnum(rec, "sql", {
    value(this: Record<string, unknown>, query: string, params?: unknown) {
      const raw = getRaw(this);
      const pathHint = typeof this.path === "string" ? this.path : "";
      return runSqlOnResult(pathHint ? { path: pathHint, rawText: raw } : raw, query, params, buildSqlCtx(opts));
    },
  });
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
