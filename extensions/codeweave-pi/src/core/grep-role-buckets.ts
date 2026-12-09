// Role-Bucketed Pre-Truncation `grep` with AST/Call-Shape Sibling-Family Collapse,
// Shape-Outlier Surfacing, Graph Fan-In Ranking, and Clean Continuation Pagination.

import { randomBytes } from "node:crypto";
import { basename, dirname, extname, resolve } from "node:path";

import { graphQueryWithPiNav } from "./pi-nav-native.ts";
import { snapshots } from "./snapshot-store.ts";

export interface GrepRoleFileMeta {
  hash?: string;
  fileLines?: number;
  lines?: string[];
  canonicalPath?: string;
  rawText?: string;
}

export interface ParsedMatchFileGroup {
  path: string;
  blocks: string[][];
  originalIndex: number;
  matchLines: number[];
  hash?: string;
  fileLines?: number;
  lines?: string[];
  canonicalPath?: string;
  rawText?: string;
  fanIn: number;
}

export interface CallShapeInfo {
  key: string;
  label: string;
  displayArg0?: string;
  callLine?: number;
  argCount?: number;
  argKinds?: string[];
  argNames?: string[];
  optionKeys?: string[];
  jsxProps?: string[];
  usageKind: "call" | "jsx" | "literal" | "import" | "other";
}

export interface RoleBucketFormatInput {
  text: string;
  query: string;
  sourceRoot: string;
  fileMeta: Map<string, GrepRoleFileMeta>;
  nativeTailCursor?: string;
  isNativeComplete: boolean;
  maxRenderBytes?: number;
  maxTokens?: number;
  countTokens?: (text: string) => number;
  signal?: AbortSignal;
  expandTests?: boolean;
}

export interface RoleBucketFormatResult {
  text: string;
  collapsedPaths: Set<string>;
  bucketCursor?: string;
  shownCount: number;
  totalFiles: number;
  roleCounts: {
    owners: number;
    core: number;
    outliers: number;
    siblingFamilies: number;
    collapsedSiblings: number;
    collapsedTestsData: number;
  };
}

interface BucketCursorBlock {
  path: string;
  role: "core" | "sibling" | "test_data";
  familyLabel?: string;
  rendered: string;
  canonicalPath?: string;
  rawText?: string;
  matchLines: number[];
}

interface BucketCursorState {
  id: string;
  query: string;
  sourceRoot: string;
  remaining: BucketCursorBlock[];
  nativeTailCursor?: string;
  totalFiles: number;
  totalMatches: number;
  createdAt: number;
}

const MAX_BUCKET_CURSORS = 64;
const BUCKET_CURSOR_PREFIX = "grep-bucket-";
const bucketCursorStore = new Map<string, BucketCursorState>();

const TEST_MOCK_GEN_RE = /(?:^|\/)(?:__tests__|tests?|spec|specs|fixtures?|testdata|mocks?|generated)\/|(?:\.|_)(?:test|spec|mock)\.[^/.]+$|_test\.go$|\.(?:pb\.go|pb\.ts|pb\.js|pb\.rs|gen\.[^/.]+|generated\.[^/.]+)$|_grpc\.pb\.go$|_pb2\.py$|(^|\/)mock_[^/]+$/i;
const GENERATED_FILE_RE = /\.(?:pb\.go|pb\.ts|pb\.js|pb\.rs|gen\.[^/.]+|generated\.[^/.]+)$|_grpc\.pb\.go$|_pb2\.py$|(?:^|\/)generated\//i;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec|specs)\/|(?:\.|_)(?:test|spec)\.[^/.]+$|_test\.go$/i;
const DOC_FILE_RE = /\.(?:md|mdx|txt|rst|adoc)$/i;
const DATA_FILE_RE = /\.(?:json|jsonc|yaml|yml|toml|xml|csv|tsv|po|pot|strings)$/i;
const LOCALE_PATH_RE = /(?:^|\/)(?:locales?|i18n|translations?|messages|lang|langs)\//i;
const FOOTER_START_RE = /^(?:Target:|Coverage:|More:|Source handoff:|Live source authority|Connections:|Narrow:|Unsearched:|Note:|---)/;
const DECL_LINE_RE = /^(?:export\s+(?:default\s+)?(?:declare\s+)?|pub(?:\([^)]*\))?\s+|private\s+|public\s+|protected\s+|static\s+|async\s+|unsafe\s+)*(?:function\*?|class|interface|type|enum|struct|trait|fn|def|func(?:\s*\([^)]*\))?|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
const FAMILY_CONTAINER_DIRS = new Set([
  "views", "pages", "screens", "components", "handlers", "plugins", "routes",
  "controllers", "modals", "panels", "cards", "widgets", "commands", "tools",
  "adapters", "providers", "services", "hooks", "steps", "sections", "tabs",
]);

export function isBucketCursor(cursor: string | undefined): boolean {
  return typeof cursor === "string" && cursor.startsWith(BUCKET_CURSOR_PREFIX);
}

function storeBucketCursor(state: Omit<BucketCursorState, "id" | "createdAt">): string {
  const id = `${BUCKET_CURSOR_PREFIX}${randomBytes(8).toString("hex")}`;
  if (bucketCursorStore.size >= MAX_BUCKET_CURSORS) {
    const oldest = bucketCursorStore.keys().next().value;
    if (oldest !== undefined) bucketCursorStore.delete(oldest);
  }
  bucketCursorStore.set(id, { ...state, id, createdAt: Date.now() });
  return id;
}

export function consumeBucketCursorPage(cursor: string, maxPageBytes = 10_000): {
  ok: boolean;
  error?: string;
  text: string;
  nextCursor?: string;
  nativeTailCursor?: string;
  complete: boolean;
  query: string;
  sourceRoot: string;
  returnedPaths: string[];
  totalFiles: number;
  totalMatches: number;
} {
  const state = bucketCursorStore.get(cursor);
  if (!state) {
    return {
      ok: false,
      error: "[pi-nav:domain] cursor is unknown, expired, or evicted; restart the search",
      text: "",
      complete: false,
      query: "",
      sourceRoot: "",
      returnedPaths: [],
      totalFiles: 0,
      totalMatches: 0,
    };
  }

  const pageBlocks: BucketCursorBlock[] = [];
  let bytes = 0;
  let consumed = 0;
  for (let i = 0; i < state.remaining.length; i++) {
    const blk = state.remaining[i]!;
    const blkBytes = Buffer.byteLength(blk.rendered, "utf8") + 2;
    if (pageBlocks.length > 0 && bytes + blkBytes > maxPageBytes) break;
    pageBlocks.push(blk);
    bytes += blkBytes;
    consumed++;
  }

  const leftover = state.remaining.slice(consumed);
  let nextCursor: string | undefined;
  let nativeTail: string | undefined;
  if (leftover.length > 0) {
    nextCursor = storeBucketCursor({
      query: state.query,
      sourceRoot: state.sourceRoot,
      remaining: leftover,
      nativeTailCursor: state.nativeTailCursor,
      totalFiles: state.totalFiles,
      totalMatches: state.totalMatches,
    });
  } else if (state.nativeTailCursor) {
    nativeTail = state.nativeTailCursor;
    nextCursor = state.nativeTailCursor;
  }

  // Seed SnapshotStore for every returned full file block
  const returnedPaths: string[] = [];
  for (const blk of pageBlocks) {
    returnedPaths.push(blk.path);
    if (blk.canonicalPath && blk.rawText && blk.matchLines.length > 0) {
      try {
        snapshots.record(blk.canonicalPath, blk.rawText, blk.matchLines);
      } catch {}
    }
  }

  const complete = !nextCursor;
  const headerBadge = complete ? "[EXHAUSTIVE]" : "[SELECTED]";
  const sections: string[] = [
    `# Search: ${JSON.stringify(state.query)} · ${headerBadge} · continuation (${pageBlocks.length} file${pageBlocks.length === 1 ? "" : "s"} expanded)`,
  ];
  for (const blk of pageBlocks) {
    sections.push(blk.rendered);
  }
  if (nextCursor) {
    const remNote = leftover.length > 0
      ? `${leftover.length} collapsed/remaining file(s)`
      : "more native search results";
    sections.push(`More: cursor ${nextCursor} (${remNote})`);
  } else {
    sections.push(`Coverage: complete · all ${state.totalFiles} matched file(s) delivered`);
  }

  return {
    ok: true,
    text: sections.join("\n\n"),
    nextCursor,
    nativeTailCursor: nativeTail,
    complete,
    query: state.query,
    sourceRoot: state.sourceRoot,
    returnedPaths,
    totalFiles: state.totalFiles,
    totalMatches: state.totalMatches,
  };
}

function extractSectionPath(headerLine: string): string {
  const hashed = /^### \[([^#\]]+)#[A-Fa-f0-9]+\]/.exec(headerLine);
  if (hashed?.[1]) return hashed[1];
  const ranged = /^### ([^:\s]+):\d+/.exec(headerLine);
  if (ranged?.[1]) return ranged[1];
  const plain = /^### (.+?)(?:\s+·\s+\d+\s+match|\s+\[|$)/.exec(headerLine);
  return (plain?.[1] ?? headerLine.slice(4)).trim();
}

function extractSectionHash(headerLine: string): string | undefined {
  const hashed = /^### \[[^#\]]+#([A-Fa-f0-9]+)\]/.exec(headerLine);
  return hashed?.[1];
}

function collectMatchLineNumbers(blocks: string[][]): number[] {
  const seen = new Set<number>();
  const nums: number[] = [];
  for (const blk of blocks) {
    for (const row of blk) {
      const m = /^(\d+):/.exec(row);
      if (!m?.[1]) continue;
      const ln = Number(m[1]);
      if (Number.isInteger(ln) && !seen.has(ln)) {
        seen.add(ln);
        nums.push(ln);
      }
    }
  }
  return nums.sort((a, b) => a - b);
}

/** Fast read-only file connectivity lookup via Rust `pi-nav` (`op: "file_neighbors"`, zero `node:sqlite`). */
export async function queryGraphFanInMap(
  sourceRoot: string,
  relPaths: string[],
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (relPaths.length === 0) return out;
  try {
    const unique = [...new Set(relPaths.map(p => p.replace(/\\/g, "/")))].slice(0, 160);
    const chunks: string[][] = [];
    if (unique.length > 0) chunks.push(unique.slice(0, 80));
    if (unique.length > 80) chunks.push(unique.slice(80, 160));
    for (const chunk of chunks) {
      if (signal?.aborted) break;
      const res = await graphQueryWithPiNav<{ neighbors?: Record<string, string[]> }>({
        root: sourceRoot,
        op: "file_neighbors",
        paths: chunk,
        timeoutMs: 250,
        signal,
      });
      if (!res?.ready || !res.neighbors || typeof res.neighbors !== "object") continue;
      for (const [filePath, list] of Object.entries(res.neighbors)) {
        if (Array.isArray(list) && list.length > 0) {
          out.set(filePath, list.length);
        }
      }
    }
  } catch {
    // Fail open when native graph index is absent or busy.
  }
  return out;
}

function isOwnerDefinitionGroup(group: ParsedMatchFileGroup, query: string): boolean {
  const cleanQuery = query.trim().replace(/^["'`]|["'`]$/g, "");
  const queryLower = cleanQuery.toLowerCase();
  if (queryLower.length < 2) return false;
  const isIdentLike = /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(cleanQuery);
  const queryTokens = queryLower.split(/[^a-z0-9_$]+/).filter(t => t.length >= 2);
  const scopeStarts = new Map<number, string>();

  for (const blk of group.blocks) {
    for (const line of blk) {
      const scopeM = /^\s*\[(\d+)\.\.(\d+)\]:\s*(?:export\s+)?(?:function|class|interface|type|enum|struct|trait|const|let|var|def|fn|method|impl|module|variable)\s+([^\s(]+)/.exec(line);
      if (scopeM?.[1] && scopeM[3]) {
        scopeStarts.set(Number(scopeM[1]), scopeM[3].toLowerCase());
      }
      const hitM = /^(\d+):\s*(.*)$/.exec(line);
      if (!hitM?.[1]) continue;
      const lineNum = Number(hitM[1]);
      const codeText = (hitM[2] ?? "").trim();
      const scopeName = scopeStarts.get(lineNum);
      if (scopeName) {
        if (isIdentLike ? scopeName === queryLower : (scopeName.includes(queryLower) || queryTokens.some(t => scopeName.includes(t)))) {
          return true;
        }
      }
      const declM = DECL_LINE_RE.exec(codeText);
      if (declM?.[1]) {
        const declLower = declM[1].toLowerCase();
        if (isIdentLike ? declLower === queryLower : (declLower.includes(queryLower) || queryTokens.some(t => declLower.includes(t)))) {
          return true;
        }
      }
      // `export { foo }` re-export or `export default function foo`
      if (isIdentLike && new RegExp(`^export\\s+(?:default\\s+)?(?:async\\s+)?(?:function|const|let|var|class|interface|type|enum)\\s+${escapeRe(cleanQuery)}\\b`).test(codeText)) {
        return true;
      }
    }
  }

  // Stem match: e.g. `useStudioChoice.ts` exporting a symbol or `export default`
  if (isIdentLike) {
    const stem = basename(group.path, extname(group.path)).toLowerCase();
    if (stem === queryLower) {
      for (const blk of group.blocks) {
        for (const line of blk) {
          if (/^\d+:\s*export\b/.test(line)) return true;
        }
      }
    }
  }
  return false;
}

function isDataOrLocaleGroup(group: ParsedMatchFileGroup, hasProdCode: boolean): boolean {
  if (DATA_FILE_RE.test(group.path)) {
    if ((group.fileLines ?? 0) > 500) return true;
    if (LOCALE_PATH_RE.test(group.path)) return true;
    if (hasProdCode && (group.matchLines.length >= 4 || (group.fileLines ?? 0) > 120)) return true;
  }
  return false;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitTopLevelArgs(argStr: string): string[] {
  const args: string[] = [];
  let cur = "";
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote: string | undefined;
  let escaped = false;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i]!;
    if (quote) {
      cur += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{") brace++;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    if (ch === "," && paren === 0 && brace === 0 && bracket === 0) {
      if (cur.trim()) args.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

function classifyArg(raw: string): { kind: string; display: string; keys?: string[]; ident?: string } {
  const s = raw.trim();
  if (/^(['"`])[\s\S]*\1$/.test(s)) {
    return { kind: "str", display: s.length > 26 ? `${s.slice(0, 23)}…${s[s.length - 1]}` : s };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    return { kind: "num", display: s };
  }
  if (/^(?:true|false|null|undefined|None|True|False)$/.test(s)) {
    return { kind: "bool", display: s };
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1);
    const props = splitTopLevelArgs(inner)
      .map(p => p.split(":")[0]?.trim().replace(/^\.\.\./, "..."))
      .filter((k): k is string => Boolean(k && /^[.A-Za-z_$][A-Za-z0-9_$.]*$/.test(k)))
      .sort();
    return {
      kind: props.length > 0 ? `obj{${props.join(",")}}` : "obj{}",
      display: props.length > 0 ? `{${props.slice(0, 3).join(",")}}` : "{}",
      keys: props,
    };
  }
  if (s.startsWith("[")) return { kind: "arr", display: "[…]" };
  if (/=>|^(?:async\s+)?function\b|^lambda\b/.test(s)) return { kind: "fn", display: "fn" };
  const cleanIdent = s.replace(/\s+/g, " ");
  return {
    kind: "ident",
    display: cleanIdent.length > 26 ? `${cleanIdent.slice(0, 23)}…` : cleanIdent,
    ident: /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(cleanIdent) ? cleanIdent : undefined,
  };
}

function extractBalancedParenContent(snippet: string, openIdx: number): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  let escaped = false;
  for (let i = openIdx; i < snippet.length; i++) {
    const ch = snippet[i]!;
    if (quote) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return snippet.slice(openIdx + 1, i);
    }
  }
  return undefined;
}

function extractFileCallShape(group: ParsedMatchFileGroup, query: string): CallShapeInfo {
  const cleanQuery = query.trim().replace(/^["'`]|["'`]$/g, "");
  const isIdentLike = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleanQuery);

  // Collect matched code lines, skipping comment-only lines and separating pure imports
  const hitRows: Array<{ line: number; text: string }> = [];
  for (const blk of group.blocks) {
    for (const row of blk) {
      const m = /^(\d+):\s*(.*)$/.exec(row);
      if (!m?.[1]) continue;
      const txt = m[2] ?? "";
      const trimmed = txt.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("#")) {
        continue;
      }
      hitRows.push({ line: Number(m[1]), text: txt });
    }
  }
  const isImportishLine = (text: string): boolean => {
    const t = text.trim();
    if (/^(?:import\b|from\s+\S+\s+import\b|export\s+\{|\}\s*from\s+['"])/.test(t)) return true;
    // Multiline import specifier line: e.g. `useStudioChoice,`
    if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?,?$/.test(t)) return true;
    return false;
  };
  const nonImportHits = hitRows.filter(r => !isImportishLine(r.text));
  if (nonImportHits.length === 0 && hitRows.length > 0) {
    return { key: "import-only", label: "import", usageKind: "import" };
  }
  const primaryHits = nonImportHits.length > 0 ? nonImportHits : hitRows;

  // Build snippet window (joining up to 5 continuation lines from sourceLines for multiline calls/JSX)
  const getWindow = (lineNo: number, fallback: string): string => {
    if (!group.lines || lineNo < 1 || lineNo > group.lines.length) return fallback;
    return group.lines.slice(lineNo - 1, Math.min(group.lines.length, lineNo + 10)).join(" ");
  };

  if (isIdentLike) {
    const callRe = new RegExp(`\\b(${escapeRe(cleanQuery)})\\s*(?:<[^>]{1,200}>)?\\s*\\(`);
    for (const hit of primaryHits) {
      const win = getWindow(hit.line, hit.text);
      const m = callRe.exec(win);
      if (m && m.index !== undefined) {
        const openIdx = win.indexOf("(", m.index + m[1]!.length);
        const rawArgs = openIdx >= 0 ? extractBalancedParenContent(win, openIdx) : undefined;
        if (rawArgs !== undefined) {
          const parsed = splitTopLevelArgs(rawArgs).map(classifyArg);
          const kinds = parsed.map(a => a.kind);
          const names = parsed.map(a => a.ident ?? a.display);
          // Normalize call-shape by arity + any object-literal option keys so passing an inline
          // array/string vs a named constant for the same positional parameter stays in the same family,
          // while extra args or extra option keys surface cleanly as SHAPE OUTLIERs!
          const optionKeys = parsed.flatMap(a => a.keys ?? []).sort();
          const optSig = optionKeys.length > 0 ? `,{${optionKeys.join(",")}}` : "";
          const key = `call:${cleanQuery}(${parsed.length}${optSig})`;
          const label = parsed.length === 0
            ? `${cleanQuery}()`
            : `${cleanQuery}(${parsed.length} arg${parsed.length === 1 ? "" : "s"}${optSig})`;
          return {
            key,
            label,
            displayArg0: parsed[0]?.display,
            callLine: hit.line,
            argCount: parsed.length,
            argKinds: kinds,
            argNames: names,
            optionKeys,
            usageKind: "call",
          };
        }
      }
      // JSX component `<Comp propA=... propB=...>`
      const jsxRe = new RegExp(`<${escapeRe(cleanQuery)}\\b([^>]{0,240})`);
      const jm = jsxRe.exec(win);
      if (jm) {
        const props = [...(jm[1] ?? "").matchAll(/\b([A-Za-z_][A-Za-z0-9_-]*)(?=\s*=|\s|\/|>|$)/g)]
          .map(pm => pm[1]!)
          .filter(p => p !== cleanQuery)
          .sort();
        const uniqueProps = [...new Set(props)];
        return {
          key: `jsx:<${cleanQuery}>(${uniqueProps.join(",")})`,
          label: `<${cleanQuery} ${uniqueProps.join(" ")}>`.trim(),
          jsxProps: uniqueProps,
          usageKind: "jsx",
        };
      }
    }
  }

  // Non-identifier / literal / string-query usage classification (e.g. `"studio"`)
  for (const hit of primaryHits) {
    const trimmed = hit.text.trim();
    if (/\bt\s*\(\s*['"`][^'"`]*['"`]/.test(trimmed)) {
      const m = /\bt\s*\(\s*(['"`][^'"`]{1,40}['"`])/.exec(trimmed);
      return { key: "lit:i18n-t", label: 't("…")', displayArg0: m?.[1], usageKind: "literal" };
    }
    const callLitM = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]{0,160})\)/.exec(trimmed);
    if (callLitM && callLitM[1] && callLitM[2] && callLitM[2].toLowerCase().includes(cleanQuery.toLowerCase())) {
      const callee = callLitM[1];
      const parsed = splitTopLevelArgs(callLitM[2]).map(classifyArg);
      const kinds = parsed.map(a => a.kind);
      return {
        key: `lit-call:${callee}(${parsed.length}:${kinds.join(",")})`,
        label: `${callee}(${kinds.join(",")})`,
        displayArg0: parsed[0]?.display,
        argCount: parsed.length,
        argKinds: kinds,
        argNames: parsed.map(a => a.ident ?? a.display),
        usageKind: "call",
      };
    }
    const jsxAttrM = /\b([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*["'{][^"'}]*["'}]/.exec(trimmed);
    if (jsxAttrM?.[1] && trimmed.includes("<")) {
      return { key: `lit-jsx:${jsxAttrM[1]}`, label: `${jsxAttrM[1]}="…"`, usageKind: "jsx" };
    }
    if (/[!=]==?\s*["'`]/.test(trimmed) || /case\s+["'`]/.test(trimmed)) {
      return { key: "lit:compare", label: '=== "…"', usageKind: "literal" };
    }
    const propValM = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*["'`]/.exec(trimmed);
    if (propValM?.[1]) {
      return { key: `lit-prop:${propValM[1]}`, label: `${propValM[1]}: "…"`, usageKind: "literal" };
    }
  }

  return { key: "other", label: "usage", usageKind: "other" };
}

function describeShapeOutlier(outlier: CallShapeInfo, dominant: CallShapeInfo): string {
  if (outlier.usageKind === "call" && dominant.usageKind === "call") {
    const oCount = outlier.argCount ?? 0;
    const dCount = dominant.argCount ?? 0;
    if (oCount > dCount) {
      const extras = (outlier.argNames ?? []).slice(dCount).filter(Boolean);
      const extraTag = extras.length > 0 ? `passes ${extras.join(", ")}` : `${oCount} args`;
      return `${extraTag} (${oCount} args vs ${dCount})`;
    }
    if (oCount < dCount) {
      return `omits args (${oCount} args vs ${dCount})`;
    }
    // Same arg count, different shape/object keys
    const dOpts = new Set(dominant.optionKeys ?? []);
    const extraOpts = (outlier.optionKeys ?? []).filter(k => !dOpts.has(k));
    if (extraOpts.length > 0) return `passes {${extraOpts.join(", ")}}`;
    const oOpts = new Set(outlier.optionKeys ?? []);
    const missingOpts = (dominant.optionKeys ?? []).filter(k => !oOpts.has(k));
    if (missingOpts.length > 0) return `omits {${missingOpts.join(", ")}}`;
    const oKinds = outlier.argKinds ?? [];
    const dKinds = dominant.argKinds ?? [];
    for (let i = 0; i < oKinds.length; i++) {
      if (oKinds[i] !== dKinds[i]) {
        const argName = outlier.argNames?.[i];
        return argName ? `arg${i + 1} ${argName} (${oKinds[i]} vs ${dKinds[i]})` : `${outlier.label} vs ${dominant.label}`;
      }
    }
  }
  if (outlier.usageKind === "jsx" && dominant.usageKind === "jsx") {
    const dSet = new Set(dominant.jsxProps ?? []);
    const extras = (outlier.jsxProps ?? []).filter(p => !dSet.has(p));
    if (extras.length > 0) return `extra prop ${extras.join(", ")}`;
    const oSet = new Set(outlier.jsxProps ?? []);
    const missing = (dominant.jsxProps ?? []).filter(p => !oSet.has(p));
    if (missing.length > 0) return `missing prop ${missing.join(", ")}`;
  }
  return `${outlier.label} vs ${dominant.label}`;
}

function resolveFamilyDirKey(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  const dir = dirname(norm);
  return dir === "." ? "" : dir;
}

function resolveParentFamilyContainer(dir: string): string | undefined {
  if (!dir) return undefined;
  const parts = dir.split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    if (FAMILY_CONTAINER_DIRS.has(parts[i]!.toLowerCase())) {
      return parts.slice(0, i + 1).join("/");
    }
  }
  return undefined;
}

/** Extract top JSON/YAML key labels near matched lines for large locale/data files. */
function extractDataTopKeys(group: ParsedMatchFileGroup): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const lines = group.lines;
  if (lines && lines.length > 0) {
    for (const ln of group.matchLines.slice(0, 12)) {
      const idx = ln - 1;
      if (idx < 0 || idx >= lines.length) continue;
      const hitLine = lines[idx]!;
      const keyM = /^\s*"([^"]{1,50})"\s*:/.exec(hitLine) ?? /^\s*([A-Za-z0-9_.-]{1,50})\s*:/.exec(hitLine);
      if (keyM?.[1]) {
        const k = keyM[1];
        if (!seen.has(k)) { seen.add(k); keys.push(k); }
      } else {
        // Walk upward a few lines to find the enclosing key
        for (let up = idx - 1; up >= Math.max(0, idx - 8); up--) {
          const upM = /^\s*"([^"]{1,50})"\s*:\s*[\[{]/.exec(lines[up]!) ?? /^\s*([A-Za-z0-9_.-]{1,50})\s*:\s*$/.exec(lines[up]!);
          if (upM?.[1]) {
            const k = upM[1];
            if (!seen.has(k)) { seen.add(k); keys.push(k); }
            break;
          }
        }
      }
      if (keys.length >= 4) break;
    }
  } else {
    for (const blk of group.blocks) {
      for (const row of blk) {
        const m = /^\d+:\s*"([^"]{1,50})"\s*:/.exec(row);
        if (m?.[1] && !seen.has(m[1])) {
          seen.add(m[1]);
          keys.push(m[1]);
          if (keys.length >= 4) break;
        }
      }
      if (keys.length >= 4) break;
    }
  }
  return keys;
}

function renderGroupWithBadge(group: ParsedMatchFileGroup, badge?: string): string {
  const renderedBlocks = group.blocks.map((blk, idx) => {
    if (idx === 0 && badge && blk.length > 0) {
      return [`${blk[0]} ${badge}`, ...blk.slice(1)].join("\n");
    }
    return blk.join("\n");
  });
  return renderedBlocks.join("\n\n");
}

/**
 * Render a file group keeping at most `maxMatchLines` representative match rows
 * (plus exact per-file match count & remaining count) when condensing dense files.
 */
function renderCappedGroupWithBadge(
  group: ParsedMatchFileGroup,
  badge: string | undefined,
  maxMatchLines: number,
): { text: string; shownLines: number[]; truncated: boolean } {
  const matchRowRe = /^(\d+):/;
  const totalMatches = Math.max(group.matchLines.length, 1);
  const rawFirstHeader = group.blocks[0]?.[0] ?? `### ${group.path}`;
  const firstHeader = group.blocks.length > 1
    ? rawFirstHeader.replace(/·\s+\d+\s+match(?:es)?\b/, `· ${totalMatches} matches`)
    : rawFirstHeader;
  const header = badge ? `${firstHeader} ${badge}` : firstHeader;
  const keptRows: string[] = [header];
  const shownLines: number[] = [];
  let hitRowsKept = 0;
  let truncated = false;

  for (const blk of group.blocks) {
    let scopeAddedForBlk = false;
    const scopeLines: string[] = [];
    for (let i = 1; i < blk.length; i++) {
      const line = blk[i] ?? "";
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = matchRowRe.exec(line);
      if (m) {
        if (hitRowsKept >= maxMatchLines) {
          truncated = true;
          break;
        }
        if (!scopeAddedForBlk && scopeLines.length > 0) {
          keptRows.push(...scopeLines.slice(-2));
          scopeAddedForBlk = true;
        }
        const clipped = line.length > 180 ? `${line.slice(0, 179)}…` : line;
        keptRows.push(clipped);
        shownLines.push(Number(m[1]));
        hitRowsKept++;
      } else if (trimmed.startsWith("[") && hitRowsKept < maxMatchLines) {
        scopeLines.push(line.length > 140 ? `${line.slice(0, 139)}…` : line);
      }
    }
    if (hitRowsKept >= maxMatchLines && totalMatches > hitRowsKept) {
      truncated = true;
      break;
    }
  }

  const omittedCount = Math.max(0, totalMatches - shownLines.length);
  if (omittedCount > 0) {
    truncated = true;
    keptRows.push(`… (+${omittedCount} more match${omittedCount === 1 ? "" : "es"} in ${group.path} · ${totalMatches} total)`);
  }
  return { text: keptRows.join("\n"), shownLines, truncated };
}

function parseRawFileGroups(
  text: string,
  fileMeta: Map<string, GrepRoleFileMeta>,
): { preamble: string[]; fileGroups: ParsedMatchFileGroup[]; footer: string[] } | undefined {
  const lines = text.split("\n");
  const firstSectionIdx = lines.findIndex(line => line.startsWith("### "));
  if (firstSectionIdx < 0) return undefined;

  let footerStartIdx = lines.length;
  for (let i = firstSectionIdx + 1; i < lines.length; i++) {
    if (FOOTER_START_RE.test(lines[i]!)) {
      footerStartIdx = i;
      break;
    }
  }

  const preamble = lines.slice(0, firstSectionIdx);
  while (preamble.length > 0 && preamble[preamble.length - 1] === "") preamble.pop();
  const bodyLines = lines.slice(firstSectionIdx, footerStartIdx);
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") bodyLines.pop();
  const footer = lines.slice(footerStartIdx);

  const rawBlocks: Array<{ path: string; lines: string[] }> = [];
  let cur: { path: string; lines: string[] } | undefined;
  for (const line of bodyLines) {
    if (line.startsWith("### ")) {
      if (cur) {
        while (cur.lines.length > 0 && cur.lines[cur.lines.length - 1] === "") cur.lines.pop();
        rawBlocks.push(cur);
      }
      cur = { path: extractSectionPath(line), lines: [line] };
    } else if (cur && !line.startsWith("## ")) {
      cur.lines.push(line);
    }
  }
  if (cur) {
    while (cur.lines.length > 0 && cur.lines[cur.lines.length - 1] === "") cur.lines.pop();
    rawBlocks.push(cur);
  }

  const fileGroups: ParsedMatchFileGroup[] = [];
  const byPath = new Map<string, ParsedMatchFileGroup>();
  for (const blk of rawBlocks) {
    let group = byPath.get(blk.path);
    if (!group) {
      const meta = fileMeta.get(blk.path);
      group = {
        path: blk.path,
        blocks: [],
        originalIndex: fileGroups.length,
        matchLines: [],
        hash: meta?.hash ?? extractSectionHash(blk.lines[0] ?? ""),
        fileLines: meta?.fileLines,
        lines: meta?.lines,
        canonicalPath: meta?.canonicalPath,
        rawText: meta?.rawText,
        fanIn: 0,
      };
      byPath.set(blk.path, group);
      fileGroups.push(group);
    }
    group.blocks.push(blk.lines);
  }

  for (const g of fileGroups) {
    g.matchLines = collectMatchLineNumbers(g.blocks);
  }
  return { preamble, fileGroups, footer };
}

function formatCollapsedTestOrDataLine(group: ParsedMatchFileGroup): string {
  const count = group.matchLines.length;
  const countWord = count === 1 ? "hit" : "hits";
  const shownLines = group.matchLines.slice(0, 5).map(n => `L${n}`).join(", ");
  const moreLines = group.matchLines.length > 5 ? `, +${group.matchLines.length - 5}` : "";
  if (DATA_FILE_RE.test(group.path)) {
    const sizeTag = group.fileLines ? `${group.fileLines.toLocaleString("en-US")}L · ` : "";
    const keys = extractDataTopKeys(group);
    const keysTag = keys.length > 0 ? ` · keys: ${keys.join(", ")}` : "";
    const linesTag = shownLines ? ` · ${shownLines}${moreLines}` : "";
    return `- ${group.path} (${sizeTag}${count} ${countWord}${keysTag}${linesTag})`;
  }
  const kindTag = DOC_FILE_RE.test(group.path) ? "doc" : "";
  const prefix = kindTag ? `${kindTag} · ` : "";
  return `- ${group.path} (${prefix}${count} ${countWord}: ${shownLines}${moreLines})`;
}

export async function formatRoleBucketedMatches(input: RoleBucketFormatInput): Promise<RoleBucketFormatResult | undefined> {
  const lines = input.text.split("\n");
  const firstSectionIdx = lines.findIndex(line => line.startsWith("### "));
  if (firstSectionIdx < 0) return undefined;

  let footerStartIdx = lines.length;
  for (let i = firstSectionIdx + 1; i < lines.length; i++) {
    if (FOOTER_START_RE.test(lines[i]!)) {
      footerStartIdx = i;
      break;
    }
  }

  const preamble = lines.slice(0, firstSectionIdx);
  while (preamble.length > 0 && preamble[preamble.length - 1] === "") preamble.pop();
  const bodyLines = lines.slice(firstSectionIdx, footerStartIdx);
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") bodyLines.pop();
  const footer = lines.slice(footerStartIdx);

  // Parse all `### ` blocks and merge by file path
  const rawBlocks: Array<{ path: string; lines: string[] }> = [];
  let cur: { path: string; lines: string[] } | undefined;
  for (const line of bodyLines) {
    if (line.startsWith("### ")) {
      if (cur) {
        while (cur.lines.length > 0 && cur.lines[cur.lines.length - 1] === "") cur.lines.pop();
        rawBlocks.push(cur);
      }
      cur = { path: extractSectionPath(line), lines: [line] };
    } else if (cur) {
      cur.lines.push(line);
    }
  }
  if (cur) {
    while (cur.lines.length > 0 && cur.lines[cur.lines.length - 1] === "") cur.lines.pop();
    rawBlocks.push(cur);
  }

  const fileGroups: ParsedMatchFileGroup[] = [];
  const byPath = new Map<string, ParsedMatchFileGroup>();
  for (const blk of rawBlocks) {
    let group = byPath.get(blk.path);
    if (!group) {
      const meta = input.fileMeta.get(blk.path);
      group = {
        path: blk.path,
        blocks: [],
        originalIndex: fileGroups.length,
        matchLines: [],
        hash: meta?.hash ?? extractSectionHash(blk.lines[0] ?? ""),
        fileLines: meta?.fileLines,
        lines: meta?.lines,
        canonicalPath: meta?.canonicalPath,
        rawText: meta?.rawText,
        fanIn: 0,
      };
      byPath.set(blk.path, group);
      fileGroups.push(group);
    }
    group.blocks.push(blk.lines);
  }

  // Zero-ceremony bypass for small `<= 3`-file queries!
  if (fileGroups.length < 4) return undefined;

  let totalMatches = 0;
  for (const g of fileGroups) {
    g.matchLines = collectMatchLineNumbers(g.blocks);
    totalMatches += Math.max(1, g.matchLines.length);
  }

  // Attach graph connectivity in batched native `pi-nav` lookups (zero `node:sqlite` in-process)
  const fanInMap = await queryGraphFanInMap(input.sourceRoot, fileGroups.map(g => g.path), input.signal);
  for (const g of fileGroups) {
    g.fanIn = fanInMap.get(g.path.replace(/\\/g, "/")) ?? 0;
  }

  // Pass 1: classify tests/docs/data vs prod candidates
  const hasProdCode = fileGroups.some(g => !TEST_MOCK_GEN_RE.test(g.path) && !DOC_FILE_RE.test(g.path) && !DATA_FILE_RE.test(g.path));

  const owners: ParsedMatchFileGroup[] = [];
  const prodCallers: ParsedMatchFileGroup[] = [];
  const testGroups: ParsedMatchFileGroup[] = [];
  const dataAndDocs: ParsedMatchFileGroup[] = [];

  for (const g of fileGroups) {
    if (TEST_FILE_RE.test(g.path) && !GENERATED_FILE_RE.test(g.path)) {
      testGroups.push(g);
    } else if (TEST_MOCK_GEN_RE.test(g.path)) {
      dataAndDocs.push(g);
    } else if (isDataOrLocaleGroup(g, hasProdCode)) {
      dataAndDocs.push(g);
    } else if (hasProdCode && DOC_FILE_RE.test(g.path)) {
      dataAndDocs.push(g);
    } else if (isOwnerDefinitionGroup(g, input.query)) {
      owners.push(g);
    } else {
      prodCallers.push(g);
    }
  }

  // Pass 2: AST/Call-shape extraction & Sibling-Family collapse on prodCallers
  const shapeByPath = new Map<string, CallShapeInfo>();
  for (const g of prodCallers) {
    shapeByPath.set(g.path, extractFileCallShape(g, input.query));
  }

  interface SiblingFamily {
    dirLabel: string;
    shape: CallShapeInfo;
    representative: ParsedMatchFileGroup;
    siblings: ParsedMatchFileGroup[];
  }
  const siblingFamilies: SiblingFamily[] = [];
  const outlierReasonByPath = new Map<string, string>();
  const claimedInFamily = new Set<string>();

  const clusterByDir = (candidates: ParsedMatchFileGroup[], dirFn: (p: string) => string | undefined) => {
    const byDir = new Map<string, ParsedMatchFileGroup[]>();
    for (const g of candidates) {
      if (claimedInFamily.has(g.path)) continue;
      const d = dirFn(g.path);
      if (!d) continue;
      let list = byDir.get(d);
      if (!list) { list = []; byDir.set(d, list); }
      list.push(g);
    }
    for (const [dirKey, members] of byDir) {
      if (members.length < 4) continue;
      const byShape = new Map<string, { shape: CallShapeInfo; files: ParsedMatchFileGroup[] }>();
      for (const m of members) {
        const sh = shapeByPath.get(m.path)!;
        let bucket = byShape.get(sh.key);
        if (!bucket) { bucket = { shape: sh, files: [] }; byShape.set(sh.key, bucket); }
        bucket.files.push(m);
      }
      // Prefer real call/jsx/literal shapes over `import-only` or `other` when picking the dominant family shape
      const sortedShapes = [...byShape.values()].sort((a, b) => {
        const aReal = a.shape.usageKind === "import" || a.shape.usageKind === "other" ? 0 : 1;
        const bReal = b.shape.usageKind === "import" || b.shape.usageKind === "other" ? 0 : 1;
        return bReal - aReal || b.files.length - a.files.length;
      });
      const dominant = sortedShapes[0];
      if (!dominant || dominant.files.length < 4) continue;

      // Collapse every shape bucket in this dir that has >= 4 identical siblings (e.g. both 22 real callers AND 6 import-only files!)
      const isDominantReal = dominant.shape.usageKind !== "import" && dominant.shape.usageKind !== "other";
      for (const bucket of sortedShapes) {
        if (bucket.files.length < 4) continue;
        const familyFiles = [...bucket.files].sort((a, b) => b.fanIn - a.fanIn || a.originalIndex - b.originalIndex);
        const [representative, ...restSiblings] = familyFiles;
        for (const f of familyFiles) claimedInFamily.add(f.path);
        siblingFamilies.push({
          dirLabel: `${dirKey}/**`,
          shape: bucket.shape,
          representative: representative!,
          siblings: restSiblings,
        });
      }

      // Any remaining real caller in this dir with a different shape is a genuine SHAPE OUTLIER!
      if (isDominantReal) {
        for (const m of members) {
          if (claimedInFamily.has(m.path)) continue;
          const mShape = shapeByPath.get(m.path)!;
          if (mShape.usageKind === "import" || mShape.usageKind === "other") continue;
          outlierReasonByPath.set(m.path, describeShapeOutlier(mShape, dominant.shape));
        }
      }
    }
  };

  // First cluster by semantic family container dir (e.g. `frontend/src/workbench/views`) so nested view subdirs
  // sharing the exact same call shape collapse cleanly into ONE family, then cluster any remaining flat dirs!
  clusterByDir(prodCallers, p => resolveParentFamilyContainer(resolveFamilyDirKey(p)));
  clusterByDir(prodCallers, resolveFamilyDirKey);

  const coreCallers = prodCallers
    .filter(g => !claimedInFamily.has(g.path))
    .sort((a, b) => {
      const aOut = outlierReasonByPath.has(a.path) ? 1 : 0;
      const bOut = outlierReasonByPath.has(b.path) ? 1 : 0;
      return bOut - aOut || b.fanIn - a.fanIn || a.originalIndex - b.originalIndex;
    });

  // Sort owners by fan-in descending, then original order
  owners.sort((a, b) => b.fanIn - a.fanIn || a.originalIndex - b.originalIndex);

  // Render into output budget (~10KB soft cap, tightened proportionally to maxTokens when supplied!)
  const totalFullRenderedBytes =
    Buffer.byteLength(preamble.join("\n"), "utf8")
    + Buffer.byteLength(footer.join("\n"), "utf8")
    + fileGroups.reduce((sum, g) => sum + Buffer.byteLength(renderGroupWithBadge(g), "utf8") + 4, 0)
    + 256;
  const smallSearchFits = totalMatches <= 80 && totalFullRenderedBytes <= 24_000;
  const shouldExpandTests = input.expandTests === true
    ? true
    : input.expandTests === false
      ? false
      : (smallSearchFits || (!hasProdCode && testGroups.length > 0));
  const baseSoftBytes = smallSearchFits || input.expandTests === true ? 24_000 : 11_000;
  const tokenMultiplier = smallSearchFits || input.expandTests === true ? 3.2 : 2.3;
  const tokenDerivedBytes = input.maxTokens ? Math.max(2_400, Math.floor(input.maxTokens * tokenMultiplier)) : baseSoftBytes;
  const maxRenderBytes = Math.min(input.maxRenderBytes ?? baseSoftBytes, tokenDerivedBytes);
  const denseMatchCap = smallSearchFits ? 20 : (totalMatches > 40 || fileGroups.length > 14 ? 3 : 6);
  const sections: string[] = [];
  const collapsedPaths = new Set<string>();
  const cursorBlocks: BucketCursorBlock[] = [];
  let usedBytes = 0;
  let shownCount = 0;
  const singleGroupByteCap = smallSearchFits ? 4_000 : 1_400;
  const renderGroupBounded = (g: ParsedMatchFileGroup, badge?: string): { text: string; truncated: boolean } => {
    const full = renderGroupWithBadge(g, badge);
    if (g.matchLines.length <= denseMatchCap && Buffer.byteLength(full, "utf8") <= singleGroupByteCap) {
      return { text: full, truncated: false };
    }
    const capped = renderCappedGroupWithBadge(g, badge, denseMatchCap);
    return { text: capped.text, truncated: capped.truncated };
  };
  const fitsRemainingBudget = (candidateChunk: string, reserveBytes: number): boolean => {
    const chunkBytes = Buffer.byteLength(candidateChunk, "utf8") + 2;
    if (usedBytes + chunkBytes > maxRenderBytes - reserveBytes) return false;
    if (input.countTokens && input.maxTokens) {
      const projected = [preamble.join("\n"), ...sections, candidateChunk, footer.join("\n")].filter(Boolean).join("\n\n");
      if (input.countTokens(projected) > input.maxTokens) return false;
    }
    return true;
  };

  const pushSection = (text: string) => {
    sections.push(text);
    usedBytes += Buffer.byteLength(text, "utf8") + 2;
  };

  // 1. Owners / Definitions
  if (owners.length > 0) {
    const ownerChunks: string[] = ["## Owners / Definitions"];
    const overflowOwners: ParsedMatchFileGroup[] = [];
    for (const g of owners) {
      const fanBadge = g.fanIn > 0 ? `(fan-in: ${g.fanIn})` : undefined;
      const { text: rendered, truncated } = renderGroupBounded(g, fanBadge);
      const renderedBytes = Buffer.byteLength(rendered, "utf8");
      if (ownerChunks.length > 1 && usedBytes + renderedBytes > maxRenderBytes - 2_400) {
        overflowOwners.push(g);
        collapsedPaths.add(g.path);
        cursorBlocks.push({
          path: g.path,
          role: "core",
          rendered: renderGroupWithBadge(g, fanBadge),
          canonicalPath: g.canonicalPath,
          rawText: g.rawText,
          matchLines: g.matchLines,
        });
      } else {
        ownerChunks.push(rendered);
        usedBytes += renderedBytes + 2;
        shownCount++;
        if (truncated) {
          collapsedPaths.add(g.path);
          cursorBlocks.push({
            path: g.path,
            role: "core",
            rendered: renderGroupWithBadge(g, fanBadge),
            canonicalPath: g.canonicalPath,
            rawText: g.rawText,
            matchLines: g.matchLines,
          });
        }
      }
    }
    if (overflowOwners.length > 0) {
      const preview = overflowOwners.slice(0, 6).map(g => `${g.path} (${g.matchLines.length} hits)`).join(", ");
      const more = overflowOwners.length > 6 ? `, +${overflowOwners.length - 6} more` : "";
      ownerChunks.push(`… ${overflowOwners.length} more owner file(s) behind cursor: ${preview}${more}`);
    }
    pushSection(ownerChunks.join("\n\n"));
  }

  // 2. Core & Unique-Shape Callers
  if (coreCallers.length > 0) {
    const coreChunks: string[] = ["## Core & Unique-Shape Callers"];
    let coreShown = 0;
    const maxInlineCore = smallSearchFits ? 30 : 10;
    const overflowCore: ParsedMatchFileGroup[] = [];
    for (const g of coreCallers) {
      const outlierReason = outlierReasonByPath.get(g.path);
      const badges: string[] = [];
      if (outlierReason) badges.push(`[SHAPE OUTLIER: ${outlierReason}]`);
      if (g.fanIn > 0) badges.push(`(fan-in: ${g.fanIn})`);
      const badgeStr = badges.length > 0 ? badges.join(" ") : undefined;
      const { text: rendered, truncated } = renderGroupBounded(g, badgeStr);
      const renderedBytes = Buffer.byteLength(rendered, "utf8");
      const coreReserve = smallSearchFits ? 300 : 2_200;
      const forceKeep = (outlierReason !== undefined && usedBytes + renderedBytes <= maxRenderBytes - 900) || coreShown < 1;
      if (!forceKeep && (coreShown >= maxInlineCore || usedBytes + renderedBytes > maxRenderBytes - coreReserve)) {
        overflowCore.push(g);
        collapsedPaths.add(g.path);
        cursorBlocks.push({
          path: g.path,
          role: "core",
          rendered: renderGroupWithBadge(g, badgeStr),
          canonicalPath: g.canonicalPath,
          rawText: g.rawText,
          matchLines: g.matchLines,
        });
      } else {
        coreChunks.push(rendered);
        usedBytes += renderedBytes + 2;
        coreShown++;
        shownCount++;
        if (truncated) {
          collapsedPaths.add(g.path);
          cursorBlocks.push({
            path: g.path,
            role: "core",
            rendered: renderGroupWithBadge(g, badgeStr),
            canonicalPath: g.canonicalPath,
            rawText: g.rawText,
            matchLines: g.matchLines,
          });
        }
      }
    }
    if (overflowCore.length > 0) {
      const preview = overflowCore.slice(0, 6).map(g => `${g.path} (${g.matchLines.length} hits)`).join(", ");
      const more = overflowCore.length > 6 ? `, +${overflowCore.length - 6} more` : "";
      coreChunks.push(`… ${overflowCore.length} more caller file(s) behind cursor: ${preview}${more}`);
    }
    pushSection(coreChunks.join("\n\n"));
  }

  // 3. Sibling Families (collapsed to 1 representative + compact census + continuation cursor)
  let collapsedSiblingsCount = 0;
  for (const fam of siblingFamilies) {
    const totalFam = fam.siblings.length + 1;
    const repBadge = fam.representative.fanIn > 0 ? `(representative · fan-in: ${fam.representative.fanIn})` : "(representative)";
    const { text: repRendered, truncated: repTruncated } = renderGroupBounded(fam.representative, repBadge);
    const famChunks: string[] = [
      `## Sibling Family (${fam.dirLabel} · ${totalFam} files, identical shape: ${fam.shape.label})`,
      repRendered,
    ];
    shownCount++;
    if (repTruncated) {
      collapsedPaths.add(fam.representative.path);
      cursorBlocks.push({
        path: fam.representative.path,
        role: "sibling",
        familyLabel: fam.dirLabel,
        rendered: renderGroupWithBadge(fam.representative, repBadge),
        canonicalPath: fam.representative.canonicalPath,
        rawText: fam.representative.rawText,
        matchLines: fam.representative.matchLines,
      });
    }
    const censusItems = fam.siblings.slice(0, 12).map(s => {
      const sh = shapeByPath.get(s.path);
      const lineNum = sh?.callLine ?? s.matchLines[0];
      const lineTag = lineNum ? `:${lineNum}` : "";
      const argTag = sh?.displayArg0 ? ` (${sh.displayArg0})` : "";
      return `${basename(s.path)}${lineTag}${argTag}`;
    });
    const extraTag = fam.siblings.length > 12 ? `, +${fam.siblings.length - 12} more` : "";
    famChunks.push(`Also (${fam.siblings.length}): ${censusItems.join(", ")}${extraTag}`);
    pushSection(famChunks.join("\n\n"));

    for (const s of fam.siblings) {
      collapsedPaths.add(s.path);
      collapsedSiblingsCount++;
      cursorBlocks.push({
        path: s.path,
        role: "sibling",
        familyLabel: fam.dirLabel,
        rendered: renderGroupWithBadge(s),
        canonicalPath: s.canonicalPath,
        rawText: s.rawText,
        matchLines: s.matchLines,
      });
    }
  }

  // 4. Docs & Tests (for small <=80-match searches, expand Docs BEFORE Tests to preserve def < prod < doc < test ordering)
  const docOnlyGroups = shouldExpandTests
    ? dataAndDocs.filter(g => DOC_FILE_RE.test(g.path) && !TEST_MOCK_GEN_RE.test(g.path) && !isDataOrLocaleGroup(g, hasProdCode))
    : [];
  const docOnlySet = new Set(docOnlyGroups);
  const collapsedTestsAndData: ParsedMatchFileGroup[] = dataAndDocs.filter(g => !docOnlySet.has(g));
  if (docOnlyGroups.length > 0) {
    const docChunks: string[] = ["## Docs"];
    const docReserve = (testGroups.length > 0 || collapsedTestsAndData.length > 0) ? 800 : 0;
    for (const g of [...docOnlyGroups].sort((a, b) => a.path.localeCompare(b.path))) {
      const { text: rendered, truncated } = renderGroupBounded(g);
      if (fitsRemainingBudget([...docChunks, rendered].join("\n\n"), docReserve)) {
        docChunks.push(rendered);
        shownCount++;
        if (truncated) {
          collapsedPaths.add(g.path);
          cursorBlocks.push({ path: g.path, role: "test_data", rendered: renderGroupWithBadge(g), canonicalPath: g.canonicalPath, rawText: g.rawText, matchLines: g.matchLines });
        }
      } else {
        collapsedTestsAndData.push(g);
      }
    }
    if (docChunks.length > 1) pushSection(docChunks.join("\n\n"));
  }
  if (testGroups.length > 0) {
    const sortedTests = [...testGroups].sort((a, b) => a.path.localeCompare(b.path));
    if (shouldExpandTests) {
      const testChunks: string[] = ["## Tests"];
      const testReserve = collapsedTestsAndData.length > 0 ? 600 : 0;
      for (const g of sortedTests) {
        const { text: rendered, truncated } = renderGroupBounded(g);
        const canFit = testChunks.length === 1 && !hasProdCode
          ? true
          : fitsRemainingBudget([...testChunks, rendered].join("\n\n"), testReserve);
        if (canFit) {
          testChunks.push(rendered);
          shownCount++;
          if (truncated) {
            collapsedPaths.add(g.path);
            cursorBlocks.push({
              path: g.path,
              role: "test_data",
              rendered: renderGroupWithBadge(g),
              canonicalPath: g.canonicalPath,
              rawText: g.rawText,
              matchLines: g.matchLines,
            });
          }
        } else {
          collapsedTestsAndData.push(g);
        }
      }
      if (testChunks.length > 1) {
        pushSection(testChunks.join("\n\n"));
      }
    } else {
      collapsedTestsAndData.push(...sortedTests);
    }
  }

  // 5. Tests & Data/Locales (collapsed at bottom)
  if (collapsedTestsAndData.length > 0) {
    // Sort data/locales first by size desc, then tests alphabetically
    const sortedTail = [...collapsedTestsAndData].sort((a, b) => {
      const aData = DATA_FILE_RE.test(a.path) ? 1 : 0;
      const bData = DATA_FILE_RE.test(b.path) ? 1 : 0;
      return bData - aData || (b.fileLines ?? 0) - (a.fileLines ?? 0) || a.path.localeCompare(b.path);
    });
    const tailLines: string[] = [`## Tests & Data/Locales (collapsed · ${sortedTail.length} files)`];
    const maxInlineTail = 12;
    for (const g of sortedTail.slice(0, maxInlineTail)) {
      tailLines.push(formatCollapsedTestOrDataLine(g));
    }
    if (sortedTail.length > maxInlineTail) {
      tailLines.push(`… +${sortedTail.length - maxInlineTail} more test/data file(s) behind cursor`);
    }
    pushSection(tailLines.join("\n"));

    for (const g of sortedTail) {
      collapsedPaths.add(g.path);
      cursorBlocks.push({
        path: g.path,
        role: "test_data",
        rendered: renderGroupWithBadge(g),
        canonicalPath: g.canonicalPath,
        rawText: g.rawText,
        matchLines: g.matchLines,
      });
    }
  }

  // Build continuation cursor whenever ANY blocks were collapsed/overflowed OR nativeTailCursor exists
  let bucketCursor: string | undefined;
  if (cursorBlocks.length > 0) {
    bucketCursor = storeBucketCursor({
      query: input.query,
      sourceRoot: input.sourceRoot,
      remaining: cursorBlocks,
      nativeTailCursor: input.nativeTailCursor,
      totalFiles: fileGroups.length,
      totalMatches,
    });
  } else if (input.nativeTailCursor) {
    bucketCursor = input.nativeTailCursor;
  }

  // Adjust preamble badge honestly ([EXHAUSTIVE] -> [SELECTED] if collapsed/paginated)
  const adjustedPreamble = preamble.map(line => {
    if (bucketCursor && /\[EXHAUSTIVE(?:\s+[^\]]+)?\]/.test(line)) {
      return line.replace(/\[EXHAUSTIVE(?:\s+[^\]]+)?\]/, "[SELECTED]");
    }
    return line;
  });

  // Filter footer: drop authority rows for collapsed paths and replace/attach More: cursor
  const filteredFooter = footer.filter(line => {
    const authM = /^\[([^#\]]+)#[A-Fa-f0-9]+\]\s+lines\s/.exec(line);
    if (authM?.[1] && collapsedPaths.has(authM[1])) return false;
    if (/^More:\s+cursor\s+/.test(line) && bucketCursor) return false;
    return true;
  });

  if (bucketCursor) {
    const detail = cursorBlocks.length > 0
      ? `expands ${cursorBlocks.length} collapsed/remaining file(s)${input.nativeTailCursor ? " + further matches" : ""}`
      : "more matches";
    filteredFooter.unshift(`More: cursor ${bucketCursor} (${detail})`);
  }

  const outBlocks: string[] = [];
  if (adjustedPreamble.length > 0) outBlocks.push(adjustedPreamble.join("\n"));
  outBlocks.push(...sections);
  if (filteredFooter.length > 0) outBlocks.push(filteredFooter.join("\n"));

  return {
    text: outBlocks.join("\n\n"),
    collapsedPaths,
    bucketCursor,
    shownCount,
    totalFiles: fileGroups.length,
    roleCounts: {
      owners: owners.length,
      core: coreCallers.length,
      outliers: outlierReasonByPath.size,
      siblingFamilies: siblingFamilies.length,
      collapsedSiblings: collapsedSiblingsCount,
      collapsedTestsData: collapsedTestsAndData.length,
    },
  };
}

export interface CondenseMatchesBudgetInput {
  text: string;
  query: string;
  sourceRoot: string;
  fileMeta: Map<string, GrepRoleFileMeta>;
  nativeTailCursor?: string;
  isNativeComplete: boolean;
  maxTokens: number;
  countTokens: (text: string) => number;
}

export interface CondenseMatchesBudgetResult {
  text: string;
  bucketCursor?: string;
  shownLinesByPath: Map<string, number[]>;
  totalFiles: number;
  shownFiles: number;
}

/**
 * Adaptive matches condenser: guarantees any parseable multi-hit `grep` page fits cleanly within
 * `maxTokens` (NEVER dropping all matches with a 0-hit ceiling error).
 * Keeps role-ordered file groups + top representative match lines per file + exact per-file counts
 * + a working `grep-bucket-*` continuation cursor for every trimmed or deferred file.
 */
export function condenseMatchesTextToTokenBudget(
  input: CondenseMatchesBudgetInput,
): CondenseMatchesBudgetResult | undefined {
  const parsed = parseRawFileGroups(input.text, input.fileMeta);
  if (!parsed || parsed.fileGroups.length === 0) return undefined;

  const { preamble, fileGroups, footer } = parsed;
  let totalMatches = 0;
  for (const g of fileGroups) {
    totalMatches += Math.max(1, g.matchLines.length);
  }

  // Order production code before tests/data/docs so the condensed page surfaces highest-signal hits first.
  const ordered = [...fileGroups].sort((a, b) => {
    const rank = (g: ParsedMatchFileGroup) => {
      if (TEST_MOCK_GEN_RE.test(g.path)) return 2;
      if (DATA_FILE_RE.test(g.path) || DOC_FILE_RE.test(g.path)) return 3;
      if (isOwnerDefinitionGroup(g, input.query)) return 0;
      return 1;
    };
    return rank(a) - rank(b) || a.originalIndex - b.originalIndex;
  });

  const safePreamble = preamble.map(line => line.replace(/\[EXHAUSTIVE(?:\s+[^\]]+)?\]/, "[SELECTED]"));
  const baseFooter = footer.filter(line =>
    !/^\[([^#\]]+)#[A-Fa-f0-9]+\]\s+lines\s/.test(line)
    && !/^Live source authority\b/.test(line)
    && !/^More:\s+cursor\s+/.test(line),
  );
  const placeholderCursor = `${BUCKET_CURSOR_PREFIX}0000000000000000`;

  const buildCandidate = (maxLinesPerFile: number, maxInlineFiles: number) => {
    const shownLinesByPath = new Map<string, number[]>();
    const inlineSections: string[] = [];
    const cursorBlocks: BucketCursorBlock[] = [];
    const deferredFiles: ParsedMatchFileGroup[] = [];

    for (let i = 0; i < ordered.length; i++) {
      const g = ordered[i]!;
      const role: BucketCursorBlock["role"] = TEST_MOCK_GEN_RE.test(g.path) || DATA_FILE_RE.test(g.path) || DOC_FILE_RE.test(g.path)
        ? "test_data"
        : "core";
      if (i < maxInlineFiles) {
        const capped = renderCappedGroupWithBadge(g, undefined, maxLinesPerFile);
        inlineSections.push(capped.text);
        if (capped.shownLines.length > 0) shownLinesByPath.set(g.path, capped.shownLines);
        if (capped.truncated) {
          cursorBlocks.push({
            path: g.path,
            role,
            rendered: renderGroupWithBadge(g),
            canonicalPath: g.canonicalPath,
            rawText: g.rawText,
            matchLines: g.matchLines,
          });
        }
      } else {
        deferredFiles.push(g);
        cursorBlocks.push({
          path: g.path,
          role,
          rendered: renderGroupWithBadge(g),
          canonicalPath: g.canonicalPath,
          rawText: g.rawText,
          matchLines: g.matchLines,
        });
      }
    }

    const parts: string[] = [];
    if (safePreamble.length > 0) parts.push(safePreamble.join("\n"));
    parts.push(
      `[Condensed for ${input.maxTokens.toLocaleString("en-US")}-token ceiling · showing ${Math.min(maxInlineFiles, ordered.length)}/${ordered.length} files (${totalMatches} hits in page, up to ${maxLinesPerFile} line(s)/file)]`,
    );
    if (inlineSections.length > 0) parts.push(inlineSections.join("\n\n"));
    if (deferredFiles.length > 0) {
      const censusLimit = Math.min(deferredFiles.length, 24);
      const censusLines = deferredFiles.slice(0, censusLimit).map(g => {
        const cnt = Math.max(1, g.matchLines.length);
        const lineSample = g.matchLines.slice(0, 3).map(n => `L${n}`).join(", ");
        return `- ${g.path} (${cnt} hit${cnt === 1 ? "" : "s"}${lineSample ? `: ${lineSample}` : ""})`;
      });
      if (deferredFiles.length > censusLimit) {
        censusLines.push(`… +${deferredFiles.length - censusLimit} more file(s) behind cursor`);
      }
      parts.push(`## Remaining Files (${deferredFiles.length} behind cursor)\n${censusLines.join("\n")}`);
    }

    const needsCursor = cursorBlocks.length > 0 || Boolean(input.nativeTailCursor);
    const footerLines: string[] = [];
    if (needsCursor) {
      const detail = cursorBlocks.length > 0
        ? `expands ${cursorBlocks.length} condensed/remaining file(s)${input.nativeTailCursor ? " + further matches" : ""}`
        : "more matches";
      footerLines.push(`More: cursor ${placeholderCursor} (${detail})`);
    }
    footerLines.push(...baseFooter.slice(0, 8));
    if (footerLines.length > 0) parts.push(footerLines.join("\n"));

    return {
      previewText: parts.join("\n\n"),
      cursorBlocks,
      shownLinesByPath,
      shownFiles: Math.min(maxInlineFiles, ordered.length),
    };
  };

  // Progressive tightening: try (3 lines/file -> 2 -> 1) and shrink inline file count until <= maxTokens.
  let chosen: ReturnType<typeof buildCandidate> | undefined;
  const lineTiers = [3, 2, 1];
  outer: for (const linesPerFile of lineTiers) {
    const fileCounts = [ordered.length, 16, 10, 6, 4, 2, 1].filter((n, idx, arr) => n <= ordered.length && arr.indexOf(n) === idx);
    for (const fileCap of fileCounts) {
      const cand = buildCandidate(linesPerFile, fileCap);
      if (input.countTokens(cand.previewText) <= input.maxTokens) {
        chosen = cand;
        break outer;
      }
    }
  }

  // Extreme fallback (e.g. tiny budget or giant file paths): 0 inline snippets + compact file census + cursor.
  if (!chosen) {
    const fallback = buildCandidate(1, 0);
    if (input.countTokens(fallback.previewText) <= input.maxTokens) {
      chosen = fallback;
    } else {
      const minimalBlocks: BucketCursorBlock[] = ordered.map(g => ({
        path: g.path,
        role: "core",
        rendered: renderGroupWithBadge(g),
        canonicalPath: g.canonicalPath,
        rawText: g.rawText,
        matchLines: g.matchLines,
      }));
      const topFiles = ordered.slice(0, 12).map(g => `${g.path} (${Math.max(1, g.matchLines.length)})`).join(", ");
      const moreFiles = ordered.length > 12 ? `, +${ordered.length - 12} more` : "";
      const bucketCursor = storeBucketCursor({
        query: input.query,
        sourceRoot: input.sourceRoot,
        remaining: minimalBlocks,
        nativeTailCursor: input.nativeTailCursor,
        totalFiles: ordered.length,
        totalMatches,
      });
      const minimalText = [
        safePreamble[0] ?? `# Search: ${JSON.stringify(input.query)} · [SELECTED]`,
        `[Condensed for ${input.maxTokens.toLocaleString("en-US")}-token ceiling · ${ordered.length} files, ${totalMatches} hits]`,
        `Files: ${topFiles}${moreFiles}`,
        `More: cursor ${bucketCursor} (expands ${minimalBlocks.length} condensed file(s)${input.nativeTailCursor ? " + further matches" : ""})`,
      ].join("\n");
      return {
        text: minimalText,
        bucketCursor,
        shownLinesByPath: new Map(),
        totalFiles: ordered.length,
        shownFiles: 0,
      };
    }
  }

  let bucketCursor: string | undefined;
  if (chosen.cursorBlocks.length > 0) {
    bucketCursor = storeBucketCursor({
      query: input.query,
      sourceRoot: input.sourceRoot,
      remaining: chosen.cursorBlocks,
      nativeTailCursor: input.nativeTailCursor,
      totalFiles: ordered.length,
      totalMatches,
    });
  } else if (input.nativeTailCursor) {
    bucketCursor = input.nativeTailCursor;
  }

  const finalText = bucketCursor
    ? chosen.previewText.replace(placeholderCursor, bucketCursor)
    : chosen.previewText;

  return {
    text: finalText,
    bucketCursor,
    shownLinesByPath: chosen.shownLinesByPath,
    totalFiles: ordered.length,
    shownFiles: chosen.shownFiles,
  };
}
