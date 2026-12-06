// First-class live zero-disk `patch(name?)` object in V8 `[heap:]`.
// Supports in-memory `edit`, `replaceFile`, `replaceSymbol`, span-confined `rewrite`,
// `defer`/`residuals`/`resolve`, `files`, `diff`, `drop`, zero-disk `p.import()` via
// `?__jeito_patch=<id>&__jeito_pv=<ver>`, isolated `@lab` `p.lsp()`, and single atomic
// `#HASH`-verified `p.commit()` through `tools.edit`.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { extractPathInput, splitLogicalLines } from "./v8-tool-decorators.ts";
import { isConfigCstDocument, type ConfigCstDocument } from "./v8-config-cst.ts";

const nodeRequire = createRequire(import.meta.url);
let cachedTsMod: typeof import("typescript") | null | undefined;
function getTsSync(): typeof import("typescript") | null {
  if (cachedTsMod !== undefined) return cachedTsMod;
  try {
    cachedTsMod = nodeRequire("typescript") as typeof import("typescript");
  } catch {
    cachedTsMod = null;
  }
  return cachedTsMod;
}

const PATCH_BRAND = Symbol.for("jeito.v8.patchObject.v1");
const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];

/** Global worker-side virtual overlay registry: `patchId -> Map<canonicalAbsPath, content | null (deleted)>`. */
export const patchOverlayRegistry = new Map<string, Map<string, string | null>>();
const MAX_PATCH_OVERLAY_ENTRIES = 64;

function touchPatchOverlay(patchId: string, overlayMap: Map<string, string | null>): void {
  if (patchOverlayRegistry.has(patchId)) {
    patchOverlayRegistry.delete(patchId);
  }
  patchOverlayRegistry.set(patchId, overlayMap);
  while (patchOverlayRegistry.size > MAX_PATCH_OVERLAY_ENTRIES) {
    const oldestKey = patchOverlayRegistry.keys().next().value;
    if (oldestKey === undefined) break;
    patchOverlayRegistry.delete(oldestKey);
  }
}

export function canonOverlayPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    // Walk up to the nearest existing ancestor so non-existent virtual files under symlinked roots
    // (e.g. macOS `/var/folders` -> `/private/var/folders`, `/tmp` -> `/private/tmp`) match sibling realpaths!
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...tail);
      } catch {}
    }
  }
}

export function getPatchOverlayEntry(
  patchId: string,
  absPath: string,
): { found: true; content: string | null } | { found: false } {
  const map = patchOverlayRegistry.get(patchId);
  if (!map) return { found: false };
  touchPatchOverlay(patchId, map);
  const canon = canonOverlayPath(absPath);
  if (map.has(canon)) return { found: true, content: map.get(canon)! };
  const resolvedAbs = resolve(absPath);
  if (map.has(resolvedAbs)) return { found: true, content: map.get(resolvedAbs)! };
  return { found: false };
}

/** Resolve a possibly extensionless path against a Patch's virtual overlay (handles newly added files). */
export function resolveVirtualPatchPath(patchId: string, baseAbsPath: string): string | null {
  const map = patchOverlayRegistry.get(patchId);
  if (!map || map.size === 0) return null;
  touchPatchOverlay(patchId, map);
  const check = (candidate: string): string | null => {
    const canon = canonOverlayPath(candidate);
    if (map.has(canon) && map.get(canon) !== null) return canon;
    const raw = resolve(candidate);
    if (map.has(raw) && map.get(raw) !== null) return raw;
    return null;
  };
  const direct = check(baseAbsPath);
  if (direct) return direct;
  for (const ext of RESOLVE_EXTS) {
    const hit = check(`${baseAbsPath}${ext}`);
    if (hit) return hit;
  }
  for (const ext of RESOLVE_EXTS) {
    const hit = check(resolve(baseAbsPath, `index${ext}`));
    if (hit) return hit;
  }
  return null;
}

export interface LineHunk {
  oldStart: number; // 1-based line number in old (0 if inserting before line 1)
  oldCount: number;
  newStart: number; // 1-based line number in new
  newCount: number;
  oldLines: string[];
  newLines: string[];
}

/**
 * Compute minimal non-overlapping line-level diff hunks between `before` and `after`.
 * Uses Myers/LCS for normal files (<= 4000 lines) with a fast prefix/suffix trim fallback for huge files.
 */
export function computeLineDiffHunks(before: string, after: string): LineHunk[] {
  if (before === after) return [];
  const a = splitLogicalLines(before);
  const b = splitLogicalLines(after);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  if (aMid.length === 0 && bMid.length === 0) return [];

  // If the differing middle is large, emit one clean hunk to stay O(N) fast.
  if (aMid.length * bMid.length > 2_000_000) {
    return [{
      oldStart: prefix + 1,
      oldCount: aMid.length,
      newStart: prefix + 1,
      newCount: bMid.length,
      oldLines: aMid,
      newLines: bMid,
    }];
  }

  // Standard DP LCS over middle slice
  const m = aMid.length;
  const n = bMid.length;
  const dp = new Int32Array((m + 1) * (n + 1));
  const stride = n + 1;
  for (let i = m - 1; i >= 0; i--) {
    const rowOff = i * stride;
    const nextRowOff = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (aMid[i] === bMid[j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
      } else {
        const down = dp[nextRowOff + j]!;
        const right = dp[rowOff + j + 1]!;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const hunks: LineHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && aMid[i] === bMid[j]) {
      i++;
      j++;
      continue;
    }
    const oldStartIdx = i;
    const newStartIdx = j;
    while (i < m || j < n) {
      if (i < m && j < n && aMid[i] === bMid[j]) break;
      if (i < m && (j >= n || dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!)) {
        i++;
      } else {
        j++;
      }
    }
    hunks.push({
      oldStart: prefix + oldStartIdx + 1,
      oldCount: i - oldStartIdx,
      newStart: prefix + newStartIdx + 1,
      newCount: j - newStartIdx,
      oldLines: aMid.slice(oldStartIdx, i),
      newLines: bMid.slice(newStartIdx, j),
    });
  }
  return hunks;
}

/** Format a clean unified diff for one file. */
export function formatUnifiedFileDiff(
  relPath: string,
  before: string | null,
  after: string | null,
  contextLines = 2,
): string {
  if (before === after) return "";
  const oldHeader = before === null ? "/dev/null" : `a/${relPath}`;
  const newHeader = after === null ? "/dev/null" : `b/${relPath}`;
  const oldLines = before === null ? [] : splitLogicalLines(before);
  const newLines = after === null ? [] : splitLogicalLines(after);
  const hunks = computeLineDiffHunks(before ?? "", after ?? "");
  if (hunks.length === 0) return "";

  const out: string[] = [
    `diff --git a/${relPath} b/${relPath}`,
    `--- ${oldHeader}`,
    `+++ ${newHeader}`,
  ];

  // Group nearby hunks within 2*contextLines
  let idx = 0;
  while (idx < hunks.length) {
    const group: LineHunk[] = [hunks[idx]!];
    idx++;
    while (idx < hunks.length) {
      const prev = group[group.length - 1]!;
      const next = hunks[idx]!;
      const prevEndOld = prev.oldStart + prev.oldCount;
      if (next.oldStart - prevEndOld <= contextLines * 2) {
        group.push(next);
        idx++;
      } else {
        break;
      }
    }
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const ctxStartOld = Math.max(1, first.oldStart - contextLines);
    const ctxEndOld = Math.min(oldLines.length, last.oldStart + last.oldCount - 1 + contextLines);
    const ctxStartNew = Math.max(1, first.newStart - contextLines);
    const ctxEndNew = Math.min(newLines.length, last.newStart + last.newCount - 1 + contextLines);
    const oldSpanCount = oldLines.length === 0 && before === null ? 0 : Math.max(0, ctxEndOld - ctxStartOld + 1);
    const newSpanCount = newLines.length === 0 && after === null ? 0 : Math.max(0, ctxEndNew - ctxStartNew + 1);
    out.push(`@@ -${oldSpanCount === 0 ? 0 : ctxStartOld},${oldSpanCount} +${newSpanCount === 0 ? 0 : ctxStartNew},${newSpanCount} @@`);

    let curOld = ctxStartOld;
    for (const h of group) {
      while (curOld < h.oldStart) {
        out.push(` ${oldLines[curOld - 1] ?? ""}`);
        curOld++;
      }
      for (const l of h.oldLines) out.push(`-${l}`);
      for (const l of h.newLines) out.push(`+${l}`);
      curOld = h.oldStart + h.oldCount;
    }
    while (curOld <= ctxEndOld) {
      out.push(` ${oldLines[curOld - 1] ?? ""}`);
      curOld++;
    }
  }
  return out.join("\n");
}

/** Compile line diff hunks for a file into exact `tools.edit` operations under `[relPath#HASH]`. */
function compileFileEditSection(relPath: string, hash: string, before: string, after: string | null): string {
  if (after === null) {
    return `[${relPath}#${hash}]\nDELETE FILE`;
  }
  const hunks = computeLineDiffHunks(before, after);
  if (hunks.length === 0) return "";
  const lines: string[] = [`[${relPath}#${hash}]`];
  const oldLineCount = splitLogicalLines(before).length;

  for (const h of hunks) {
    if (h.oldCount === 0) {
      if (h.oldStart <= 1) {
        lines.push("INSERT AT START:");
      } else {
        lines.push(`INSERT AFTER ${Math.min(h.oldStart - 1, oldLineCount)}:`);
      }
      for (const nl of h.newLines) lines.push(`+${nl}`);
    } else if (h.newCount === 0) {
      const endLine = h.oldStart + h.oldCount - 1;
      lines.push(h.oldCount === 1 ? `DELETE ${h.oldStart}` : `DELETE ${h.oldStart}..${endLine}`);
    } else {
      const endLine = h.oldStart + h.oldCount - 1;
      lines.push(h.oldCount === 1 ? `REPLACE ${h.oldStart}:` : `REPLACE ${h.oldStart}..${endLine}:`);
      for (const nl of h.newLines) lines.push(`+${nl}`);
    }
  }
  return lines.join("\n");
}

/** Find a symbol's exact AST span using TypeScript's real parser. */
export function findSymbolSpanInSource(
  source: string,
  filePath: string,
  symbolName: string,
): { start: number; end: number; startLine: number; endLine: number } | null {
  const ts = getTsSync();
  if (!ts) return null;
  const cleanSym = symbolName.trim();
  if (!cleanSym) return null;

  const dotIdx = cleanSym.indexOf(".");
  const className = dotIdx > 0 ? cleanSym.slice(0, dotIdx) : null;
  const memberName = dotIdx > 0 ? cleanSym.slice(dotIdx + 1) : cleanSym;

  const ext = extname(filePath).toLowerCase();
  const scriptKind =
    ext === ".tsx" ? ts.ScriptKind.TSX
      : ext === ".jsx" ? ts.ScriptKind.JSX
        : ext === ".js" || ext === ".mjs" || ext === ".cjs" ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);

  const toSpan = (node: import("typescript").Node) => {
    const start = node.getStart(sf);
    const end = node.getEnd();
    const startLine = sf.getLineAndCharacterOfPosition(start).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line + 1;
    return { start, end, startLine, endLine };
  };

  let methodFallback: { start: number; end: number; startLine: number; endLine: number } | null = null;

  for (const stmt of sf.statements) {
    if (className) {
      if (ts.isClassDeclaration(stmt) && stmt.name?.text === className) {
        for (const member of stmt.members) {
          const mName = member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
            ? member.name.text
            : undefined;
          if (mName === memberName) return toSpan(member);
        }
      }
      continue;
    }

    if (
      (ts.isFunctionDeclaration(stmt)
        || ts.isClassDeclaration(stmt)
        || ts.isInterfaceDeclaration(stmt)
        || ts.isTypeAliasDeclaration(stmt)
        || ts.isEnumDeclaration(stmt))
      && stmt.name?.text === memberName
    ) {
      return toSpan(stmt);
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === memberName) {
          return toSpan(stmt);
        }
      }
    }

    if (ts.isClassDeclaration(stmt)) {
      for (const member of stmt.members) {
        const mName = member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
          ? member.name.text
          : undefined;
        if (mName === memberName && !methodFallback) {
          methodFallback = toSpan(member);
        }
      }
    }
  }

  return methodFallback;
}

function validateJsTsSyntaxSync(
  filePath: string,
  source: string,
): { ok: true } | { ok: false; line: number; column: number; message: string } {
  const ext = extname(filePath).toLowerCase();
  if (![".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
    return { ok: true };
  }
  const ts = getTsSync();
  if (!ts) return { ok: true };
  const scriptKind =
    ext === ".tsx" ? ts.ScriptKind.TSX
      : ext === ".jsx" ? ts.ScriptKind.JSX
        : ext === ".js" || ext === ".mjs" || ext === ".cjs" ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
  const parseDiags = (sf as unknown as { parseDiagnostics?: Array<import("typescript").Diagnostic> }).parseDiagnostics ?? [];
  const first = parseDiags.find((d) => d.category === ts.DiagnosticCategory.Error);
  if (!first) return { ok: true };
  const pos = typeof first.start === "number" ? sf.getLineAndCharacterOfPosition(first.start) : { line: 0, character: 0 };
  return {
    ok: false,
    line: pos.line + 1,
    column: pos.character + 1,
    message: ts.flattenDiagnosticMessageText(first.messageText, " "),
  };
}

/** Apply an edit-program string (`[path#HASH]\nREPLACE MATCH:...`) purely in-memory against a single file's content. */
function applySectionOpsInMemory(
  relPath: string,
  source: string,
  opLines: string[],
): string | null {
  let current = source;
  let i = 0;
  const parseDiffBody = () => {
    const oldRows: string[] = [];
    const newRows: string[] = [];
    while (i < opLines.length) {
      const l = opLines[i]!;
      if (/^(?:REPLACE|DELETE|INSERT|CHECK\s+LSP|ALLOW\s+SYNTAX)\b/.test(l)) break;
      if (l.startsWith("-")) {
        oldRows.push(l.slice(1));
      } else if (l.startsWith("+")) {
        newRows.push(l.slice(1));
      } else if (l.startsWith(" ")) {
        oldRows.push(l.slice(1));
        newRows.push(l.slice(1));
      } else if (l === "") {
        // blank separator line between ops
        i++;
        break;
      } else {
        break;
      }
      i++;
    }
    return { oldRows, newRows };
  };

  while (i < opLines.length) {
    const line = opLines[i]!.trim();
    if (!line || line === "CHECK LSP" || line === "ALLOW SYNTAX") {
      i++;
      continue;
    }
    if (line === "DELETE FILE") {
      return null;
    }
    if (line === "REPLACE MATCH:") {
      i++;
      const { oldRows, newRows } = parseDiffBody();
      const fileLines = splitLogicalLines(current);
      const matchIndices: number[] = [];
      for (let start = 0; start <= fileLines.length - oldRows.length; start++) {
        let ok = true;
        for (let k = 0; k < oldRows.length; k++) {
          if (fileLines[start + k] !== oldRows[k]) { ok = false; break; }
        }
        if (ok) matchIndices.push(start);
      }
      if (matchIndices.length !== 1) {
        throw new Error(`Patch REPLACE MATCH in '${relPath}' matched ${matchIndices.length} locations (expected exactly 1)`);
      }
      const at = matchIndices[0]!;
      fileLines.splice(at, oldRows.length, ...newRows);
      current = fileLines.join("\n") + (current.endsWith("\n") || current === "" ? "\n" : "");
      continue;
    }
    const symRep = /^REPLACE SYMBOL\s+([^:]+):$/.exec(line);
    if (symRep) {
      const symName = symRep[1]!.trim();
      i++;
      const { newRows } = parseDiffBody();
      const span = findSymbolSpanInSource(current, relPath, symName);
      if (!span) throw new Error(`Patch REPLACE SYMBOL '${symName}' not found in '${relPath}'`);
      current = current.slice(0, span.start) + newRows.join("\n") + current.slice(span.end);
      continue;
    }
    const symDel = /^DELETE SYMBOL\s+(.+)$/.exec(line);
    if (symDel) {
      const symName = symDel[1]!.trim();
      i++;
      const span = findSymbolSpanInSource(current, relPath, symName);
      if (!span) throw new Error(`Patch DELETE SYMBOL '${symName}' not found in '${relPath}'`);
      current = current.slice(0, span.start) + current.slice(span.end);
      continue;
    }
    const repRange = /^REPLACE\s+(\d+)(?:\.\.(\d+))?:$/.exec(line);
    if (repRange) {
      const startL = Number(repRange[1]);
      const endL = repRange[2] ? Number(repRange[2]) : startL;
      i++;
      const { newRows } = parseDiffBody();
      const fileLines = splitLogicalLines(current);
      fileLines.splice(startL - 1, Math.max(0, endL - startL + 1), ...newRows);
      current = fileLines.join("\n") + (current.endsWith("\n") || current === "" ? "\n" : "");
      continue;
    }
    const delRange = /^DELETE\s+(\d+)(?:\.\.(\d+))?$/.exec(line);
    if (delRange) {
      const startL = Number(delRange[1]);
      const endL = delRange[2] ? Number(delRange[2]) : startL;
      i++;
      const fileLines = splitLogicalLines(current);
      fileLines.splice(startL - 1, Math.max(0, endL - startL + 1));
      current = fileLines.join("\n") + (fileLines.length > 0 && current.endsWith("\n") ? "\n" : "");
      continue;
    }
    const insOp = /^INSERT\s+(BEFORE|AFTER)\s+(\d+):$|^INSERT\s+AT\s+(START|END):$/.exec(line);
    if (insOp) {
      i++;
      const { newRows } = parseDiffBody();
      const fileLines = splitLogicalLines(current);
      if (insOp[3] === "START") {
        fileLines.unshift(...newRows);
      } else if (insOp[3] === "END") {
        fileLines.push(...newRows);
      } else {
        const ln = Number(insOp[2]);
        const idx = insOp[1] === "BEFORE" ? Math.max(0, ln - 1) : Math.min(fileLines.length, ln);
        fileLines.splice(idx, 0, ...newRows);
      }
      current = fileLines.join("\n") + "\n";
      continue;
    }
    throw new Error(`Unsupported patch operation in '${relPath}': ${line}`);
  }
  return current;
}

export interface PatchResidual {
  id: string;
  site: unknown;
  path?: string;
  line?: number;
  startLine?: number;
  endLine?: number;
  symbol?: string;
  reason: string;
  resolved: boolean;
}

export interface StagedPatchFile {
  relPath: string;
  absPath: string;
  baseContent: string | null;
  baseHash?: string;
  content: string | null;
  isNew: boolean;
}

export interface PatchRuntimeDeps {
  getCwd: () => string;
  isReadOnly: () => boolean;
  isSecretPath: (absPath: string) => boolean;
  invokeHostTool: (tool: string, args: unknown) => Promise<unknown>;
  importInPatch: (specifier: string, patchId: string, patchVersion: number) => Promise<unknown>;
  notifyMutation?: (absPaths: string[]) => void;
  onCreated?: (patch: LiveV8Patch) => void;
}

interface RewriteSite {
  path: string;
  line?: number;
  startLine?: number;
  endLine?: number;
  symbol?: string;
  raw: unknown;
}

function normalizeRewriteSites(targetOrSelection: unknown): RewriteSite[] {
  const rawItems: unknown[] = [];
  const pushFromObj = (val: unknown) => {
    if (val === null || val === undefined) return;
    if (typeof val === "string") {
      rawItems.push({ path: val });
      return;
    }
    if (Array.isArray(val)) {
      for (const el of val) pushFromObj(el);
      return;
    }
    if (typeof val === "object") {
      const rec = val as Record<string, unknown>;
      // Multi-file `read([...])`
      if (Array.isArray(rec.files)) {
        for (const f of rec.files) pushFromObj(f);
        return;
      }
      // `refs()` result -> use callers.items (or neighborhood.callers)
      if (rec.callers && typeof rec.callers === "object" && Array.isArray((rec.callers as Record<string, unknown>).items)) {
        for (const c of (rec.callers as Record<string, unknown>).items as unknown[]) pushFromObj(c);
        return;
      }
      // `refs().callers` / `refs().imports` / `find()` / `grep()` / `docs_search()`
      for (const k of ["items", "matches", "entries", "hits", "results"]) {
        if (Array.isArray(rec[k])) {
          for (const el of rec[k] as unknown[]) pushFromObj(el);
          return;
        }
      }
      // Single item (e.g. `read()` result, caller item `{ path, line, symbol }`, or `{ path }`)
      if (typeof rec.path === "string" || typeof rec.file === "string") {
        rawItems.push(rec);
      }
    }
  };

  pushFromObj(targetOrSelection);

  const out: RewriteSite[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawPath = typeof rec.path === "string" ? rec.path : (typeof rec.file === "string" ? rec.file : "");
    const cleanPath = rawPath.split(/[:?#]/, 1)[0]!.trim();
    if (!cleanPath) continue;
    const line = typeof rec.line === "number" && Number.isFinite(rec.line) && rec.line >= 1 ? Math.floor(rec.line) : undefined;
    const startLine = typeof rec.startLine === "number" && Number.isFinite(rec.startLine) && rec.startLine >= 1 ? Math.floor(rec.startLine) : undefined;
    const endLine = typeof rec.endLine === "number" && Number.isFinite(rec.endLine) && rec.endLine >= 1 ? Math.floor(rec.endLine) : undefined;
    const symbol = typeof rec.symbol === "string" && rec.symbol.trim() ? rec.symbol.trim() : undefined;
    out.push({ path: cleanPath, line, startLine, endLine, symbol, raw: item });
  }
  return out;
}

type RewriteTransform =
  | ((snippet: string, site: RewriteSite) => unknown)
  | [string | RegExp, string]
  | { match?: string | RegExp; find?: string | RegExp; old?: string | RegExp; replace?: string; with?: string; new?: string; all?: boolean };

async function applyTransformToWindow(
  snippet: string,
  site: RewriteSite,
  transform: RewriteTransform,
): Promise<{ changed: boolean; next: string }> {
  if (typeof transform === "function") {
    const ret = await transform(snippet, site);
    if (ret === undefined || ret === null || ret === snippet) return { changed: false, next: snippet };
    if (typeof ret !== "string") {
      throw new TypeError(`patch.rewrite callback for '${site.path}' must return a string or undefined/null`);
    }
    return { changed: true, next: ret };
  }
  let pat: string | RegExp | undefined;
  let rep = "";
  let replaceAll = false;
  if (Array.isArray(transform)) {
    pat = transform[0];
    rep = String(transform[1] ?? "");
    replaceAll = true;
  } else if (transform && typeof transform === "object") {
    pat = transform.match ?? transform.find ?? transform.old;
    rep = String(transform.replace ?? transform.with ?? transform.new ?? "");
    replaceAll = transform.all !== false;
  }
  if (pat === undefined) {
    throw new TypeError("patch.rewrite requires a callback function, [match, replace], or { match, replace }");
  }
  let next: string;
  if (pat instanceof RegExp) {
    next = snippet.replace(pat, rep);
  } else {
    next = replaceAll ? snippet.split(String(pat)).join(rep) : snippet.replace(String(pat), rep);
  }
  return { changed: next !== snippet, next };
}

let patchSeq = 0;

export class LiveV8Patch {
  readonly [PATCH_BRAND] = true;
  readonly id: string;
  readonly name: string;
  private version = 1;
  private readonly filesMap = new Map<string, StagedPatchFile>();
  private readonly residualsList: PatchResidual[] = [];
  private residualSeq = 0;
  private readonly deps: PatchRuntimeDeps;
  private readonly overlayMap = new Map<string, string | null>();

  constructor(name: string | undefined, deps: PatchRuntimeDeps) {
    this.id = `patch_${++patchSeq}_${randomBytes(3).toString("hex")}`;
    this.name = (typeof name === "string" && name.trim()) ? name.trim() : this.id;
    this.deps = deps;
    touchPatchOverlay(this.id, this.overlayMap);
  }

  private resolveTarget(pathInput: string | { path: string }): { relPath: string; absPath: string; canonPath: string } {
    const raw = extractPathInput(pathInput);
    if (!raw) throw new Error("Patch operation requires a non-empty file path");
    const cwd = this.deps.getCwd();
    const absPath = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
    const canonPath = canonOverlayPath(absPath);
    if (this.deps.isSecretPath(canonPath) || this.deps.isSecretPath(absPath)) {
      throw new Error(`Secret workspace path refused in patch: ${raw}`);
    }
    const relPath = isAbsolute(raw)
      ? (relative(cwd, absPath).replace(/\\/g, "/") || raw)
      : raw.replace(/\\/g, "/").replace(/^\.\//, "");
    return { relPath, absPath, canonPath };
  }

  private ensureEntry(pathInput: string | { path: string }): StagedPatchFile {
    const { relPath, absPath, canonPath } = this.resolveTarget(pathInput);
    const existing = this.filesMap.get(relPath);
    if (existing) return existing;

    let baseContent: string | null = null;
    let isNew = true;
    if (existsSync(absPath)) {
      baseContent = readFileSync(absPath, "utf8");
      isNew = false;
    }
    const entry: StagedPatchFile = {
      relPath,
      absPath: canonPath,
      baseContent,
      content: baseContent,
      isNew,
    };
    this.filesMap.set(relPath, entry);
    return entry;
  }

  private syncOverlay(entry: StagedPatchFile): void {
    this.overlayMap.set(entry.absPath, entry.content);
    touchPatchOverlay(this.id, this.overlayMap);
    this.version++;
  }

  get currentVersion(): number {
    return this.version;
  }

  get committed(): boolean {
    return this.files().length === 0;
  }

  /** Export virtual staged overlay map (`relPath -> content | null`) for `patch.lsp` / `lab.compare`. */
  exportStagedMap(): Record<string, string | null> {
    const out: Record<string, string | null> = {};
    for (const [rel, entry] of this.filesMap.entries()) {
      if (entry.content !== entry.baseContent || entry.isNew) {
        out[rel] = entry.content;
      }
    }
    return out;
  }

  async replaceFile(
    pathInput: string | { path: string } | ConfigCstDocument,
    nextContent?: string | ConfigCstDocument,
    opts?: { baseContent?: string | null },
  ): Promise<{ ok: true; path: string; bytes: number; version: number }> {
    if (isConfigCstDocument(pathInput)) {
      if (!pathInput.path) {
        throw new Error(`patch.replaceFile(${pathInput.kind}Doc) requires a document opened from a file path`);
      }
      const entry = this.ensureEntry(pathInput.path);
      if (entry.content === entry.baseContent) {
        entry.baseContent = pathInput.originalText;
        entry.isNew = false;
      }
      entry.content = pathInput.toString();
      this.syncOverlay(entry);
      return {
        ok: true,
        path: entry.relPath,
        bytes: Buffer.byteLength(entry.content, "utf8"),
        version: this.version,
      };
    }
    const entry = this.ensureEntry(pathInput);
    if (opts?.baseContent !== undefined) {
      entry.baseContent = opts.baseContent;
      entry.isNew = opts.baseContent === null;
    } else if (isConfigCstDocument(nextContent) && entry.content === entry.baseContent) {
      entry.baseContent = nextContent.originalText;
      entry.isNew = false;
    }
    entry.content = isConfigCstDocument(nextContent) ? nextContent.toString() : String(nextContent ?? "");
    this.syncOverlay(entry);
    return {
      ok: true,
      path: entry.relPath,
      bytes: Buffer.byteLength(entry.content, "utf8"),
      version: this.version,
    };
  }

  async replaceSymbol(
    targetOrPath: string,
    nextCodeOrSym: string,
    maybeNextCode?: string,
  ): Promise<{ ok: true; path: string; symbol: string; startLine: number; endLine: number; version: number }> {
    let filePath: string;
    let symName: string;
    let nextCode: string;
    if (maybeNextCode !== undefined) {
      filePath = targetOrPath;
      symName = nextCodeOrSym;
      nextCode = maybeNextCode;
    } else {
      const dbl = targetOrPath.indexOf("::");
      if (dbl > 0) {
        filePath = targetOrPath.slice(0, dbl).trim();
        symName = targetOrPath.slice(dbl + 2).trim();
      } else {
        const lastColon = targetOrPath.lastIndexOf(":");
        if (lastColon <= 0) {
          throw new Error(`patch.replaceSymbol expects 'path::symbol' or (path, symbol, nextCode), got '${targetOrPath}'`);
        }
        filePath = targetOrPath.slice(0, lastColon).trim();
        symName = targetOrPath.slice(lastColon + 1).trim();
      }
      nextCode = nextCodeOrSym;
    }

    const entry = this.ensureEntry(filePath);
    if (entry.content === null) {
      throw new Error(`Cannot replaceSymbol '${symName}': file '${entry.relPath}' does not exist in patch`);
    }
    const span = findSymbolSpanInSource(entry.content, entry.relPath, symName);
    if (!span) {
      throw new Error(`Symbol '${symName}' not found in '${entry.relPath}'`);
    }
    const trimmedNext = String(nextCode ?? "").replace(/^\n+|\n+$/g, "");
    entry.content = entry.content.slice(0, span.start) + trimmedNext + entry.content.slice(span.end);
    this.syncOverlay(entry);
    return {
      ok: true,
      path: entry.relPath,
      symbol: symName,
      startLine: span.startLine,
      endLine: span.endLine,
      version: this.version,
    };
  }

  async edit(rawEditProgram: string): Promise<{ ok: true; files: string[]; version: number }> {
    const program = String(rawEditProgram ?? "");
    const rawLines = program.split(/\r?\n/);
    const sections: Array<{ path: string; ops: string[] }> = [];
    let current: { path: string; ops: string[] } | null = null;
    for (const line of rawLines) {
      const hdr = /^\[([^#\r\n\]]+)(?:#[0-9A-Fa-f]{4,16})?\]$/.exec(line.trim());
      if (hdr) {
        current = { path: hdr[1]!.trim(), ops: [] };
        sections.push(current);
      } else if (current) {
        current.ops.push(line);
      }
    }
    if (sections.length === 0) {
      throw new Error("patch.edit() expects one or more [path#HASH] or [path] sections");
    }
    const touched: string[] = [];
    for (const sec of sections) {
      const entry = this.ensureEntry(sec.path);
      const next = applySectionOpsInMemory(entry.relPath, entry.content ?? "", sec.ops);
      entry.content = next;
      this.syncOverlay(entry);
      touched.push(entry.relPath);
    }
    return { ok: true, files: touched, version: this.version };
  }

  async rewrite(
    targetOrSelection: unknown,
    fnOrMatchReplace: RewriteTransform,
  ): Promise<{ ok: true; modifiedFiles: string[]; changedSites: number; unchangedSites: number; residuals: number; version: number }> {
    const sites = normalizeRewriteSites(targetOrSelection);
    if (sites.length === 0) {
      return { ok: true, modifiedFiles: [], changedSites: 0, unchangedSites: 0, residuals: this.residuals().length, version: this.version };
    }

    // Group sites by normalized relative file path
    const byFile = new Map<string, RewriteSite[]>();
    for (const site of sites) {
      const { relPath } = this.resolveTarget(site.path);
      const list = byFile.get(relPath);
      if (list) list.push({ ...site, path: relPath });
      else byFile.set(relPath, [{ ...site, path: relPath }]);
    }

    const modifiedFiles: string[] = [];
    let changedSites = 0;
    let unchangedSites = 0;

    for (const [relPath, fileSites] of byFile.entries()) {
      const entry = this.ensureEntry(relPath);
      if (entry.content === null) {
        unchangedSites += fileSites.length;
        continue;
      }
      let curContent = entry.content;
      const hadTrailingNewline = curContent.endsWith("\n");

      // Sort sites bottom-to-top by line number so earlier edits never shift later site anchors
      const sorted = [...fileSites].sort((a, b) => {
        const la = a.startLine ?? a.line ?? 0;
        const lb = b.startLine ?? b.line ?? 0;
        return lb - la;
      });

      let fileChanged = false;
      for (const site of sorted) {
        // Case 1: Explicit line or line range (e.g. refs().callers or grep() match) -> strictly line-window confined
        if (site.startLine !== undefined || site.line !== undefined) {
          const lines = splitLogicalLines(curContent);
          const sL = Math.max(1, site.startLine ?? site.line!);
          const eL = Math.min(lines.length, site.endLine ?? site.line ?? sL);
          if (sL > lines.length) {
            unchangedSites++;
            continue;
          }
          const windowText = lines.slice(sL - 1, eL).join("\n");
          const { changed, next } = await applyTransformToWindow(windowText, site, fnOrMatchReplace);
          if (!changed) {
            unchangedSites++;
            continue;
          }
          const nextLines = next === "" ? [] : next.replace(/\r\n/g, "\n").split("\n");
          lines.splice(sL - 1, eL - sL + 1, ...nextLines);
          curContent = lines.join("\n") + (hadTrailingNewline ? "\n" : "");
          fileChanged = true;
          changedSites++;
          continue;
        }

        // Case 2: Symbol-confined transform
        if (site.symbol) {
          const span = findSymbolSpanInSource(curContent, relPath, site.symbol);
          if (span) {
            const windowText = curContent.slice(span.start, span.end);
            const { changed, next } = await applyTransformToWindow(windowText, site, fnOrMatchReplace);
            if (!changed) {
              unchangedSites++;
              continue;
            }
            curContent = curContent.slice(0, span.start) + next + curContent.slice(span.end);
            fileChanged = true;
            changedSites++;
            continue;
          }
        }

        // Case 3: Whole-file transform (e.g. `read("src/a.ts")` or path string)
        const { changed, next } = await applyTransformToWindow(curContent, site, fnOrMatchReplace);
        if (!changed) {
          unchangedSites++;
          continue;
        }
        curContent = next;
        fileChanged = true;
        changedSites++;
      }

      if (fileChanged) {
        entry.content = curContent;
        this.syncOverlay(entry);
        modifiedFiles.push(relPath);
      }
    }

    return {
      ok: true,
      modifiedFiles,
      changedSites,
      unchangedSites,
      residuals: this.residuals().length,
      version: this.version,
    };
  }

  defer(site: unknown, reason: string): PatchResidual {
    const rec = site && typeof site === "object" ? (site as Record<string, unknown>) : undefined;
    const residual: PatchResidual = {
      id: `res-${++this.residualSeq}`,
      site,
      ...(typeof rec?.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec?.line === "number" ? { line: rec.line } : {}),
      ...(typeof rec?.startLine === "number" ? { startLine: rec.startLine } : {}),
      ...(typeof rec?.endLine === "number" ? { endLine: rec.endLine } : {}),
      ...(typeof rec?.symbol === "string" ? { symbol: rec.symbol } : {}),
      reason: String(reason || "deferred"),
      resolved: false,
    };
    this.residualsList.push(residual);
    return residual;
  }

  residuals(): PatchResidual[] {
    return this.residualsList.filter((r) => !r.resolved);
  }

  async resolve(
    residualOrId: string | PatchResidual,
    fnOrStr: string | ((snippet: string, site: RewriteSite) => unknown),
  ): Promise<{ ok: true; id: string; remaining: number; version: number }> {
    const targetId = typeof residualOrId === "string" ? residualOrId : residualOrId?.id;
    const rec = this.residualsList.find((r) => r.id === targetId && !r.resolved);
    if (!rec) {
      throw new Error(`Patch residual '${String(targetId ?? "")}' not found or already resolved`);
    }
    const transform: RewriteTransform = typeof fnOrStr === "function"
      ? fnOrStr
      : () => String(fnOrStr);
    const siteObj = rec.path
      ? {
          path: rec.path,
          ...(rec.line !== undefined ? { line: rec.line } : {}),
          ...(rec.startLine !== undefined ? { startLine: rec.startLine } : {}),
          ...(rec.endLine !== undefined ? { endLine: rec.endLine } : {}),
          ...(rec.symbol !== undefined ? { symbol: rec.symbol } : {}),
        }
      : rec.site;
    await this.rewrite(siteObj, transform);
    rec.resolved = true;
    return { ok: true, id: rec.id, remaining: this.residuals().length, version: this.version };
  }

  files(): string[] {
    const out: string[] = [];
    for (const [rel, entry] of this.filesMap.entries()) {
      if (entry.content !== entry.baseContent || entry.isNew) {
        out.push(rel);
      }
    }
    return out;
  }

  diff(): string {
    const chunks: string[] = [];
    for (const [rel, entry] of this.filesMap.entries()) {
      if (entry.content === entry.baseContent && !entry.isNew) continue;
      const d = formatUnifiedFileDiff(rel, entry.baseContent, entry.content);
      if (d) chunks.push(d);
    }
    return chunks.join("\n");
  }

  drop(pathInput: string | { path: string }): { ok: true; dropped: boolean; remaining: string[] } {
    const { relPath, canonPath } = this.resolveTarget(pathInput);
    const existed = this.filesMap.delete(relPath);
    this.overlayMap.delete(canonPath);
    if (existed) this.version++;
    return { ok: true, dropped: existed, remaining: this.files() };
  }

  async lsp(): Promise<unknown> {
    const staged = this.exportStagedMap();
    const paths = Object.keys(staged);
    if (paths.length === 0) {
      return { ok: true, clean: true, checked: 0, errors: 0, files: [] };
    }
    return await this.deps.invokeHostTool("patch.lsp", [{ files: staged, paths }]);
  }

  async import(specifier: string): Promise<unknown> {
    return await this.deps.importInPatch(String(specifier ?? ""), this.id, this.version);
  }

  async commit(opts?: { verify?: string | "auto"; allowSyntax?: boolean; force?: boolean; dryRun?: boolean }): Promise<Record<string, unknown>> {
    if (this.deps.isReadOnly()) {
      throw new Error("patch.commit() is refused in read-only mode (--permission)");
    }
    const openResiduals = this.residuals();
    if (openResiduals.length > 0 && opts?.force !== true) {
      throw new Error(
        `patch.commit() refused: ${openResiduals.length} unresolved residual(s) (${openResiduals.map((r) => `${r.id}: ${r.reason}`).join("; ")}). Resolve with p.resolve(...) or pass { force: true }.`,
      );
    }

    const stagedEntries = [...this.filesMap.values()].filter(
      (e) => e.content !== e.baseContent || e.isNew,
    );
    if (stagedEntries.length === 0) {
      return { ok: true, status: "noop", files: [], modified: 0 };
    }

    // Pre-flight syntax check across ALL staged files before touching disk (0 files written on error!)
    if (opts?.allowSyntax !== true) {
      const syntaxErrors: Array<{ path: string; line: number; column: number; message: string }> = [];
      for (const e of stagedEntries) {
        if (e.content === null) continue;
        const chk = validateJsTsSyntaxSync(e.relPath, e.content);
        if (!chk.ok) syntaxErrors.push({ path: e.relPath, line: chk.line, column: chk.column, message: chk.message });
      }
      if (syntaxErrors.length > 0) {
        const first = syntaxErrors[0]!;
        const err = new Error(
          `patch.commit refused atomically (0 files written): syntax error in ${first.path}:${first.line}:${first.column} — ${first.message}`,
        );
        Object.assign(err, { ok: false, syntaxErrors });
        throw err;
      }
    }

    if (opts?.dryRun === true) {
      return {
        ok: true,
        dryRun: true,
        files: stagedEntries.map((e) => ({ path: e.relPath, status: e.isNew ? "added" : (e.content === null ? "deleted" : "modified") })),
        modified: stagedEntries.length,
        diff: this.diff(),
      };
    }

    const existingEdits = stagedEntries.filter((e) => !e.isNew);
    const newFiles = stagedEntries.filter((e) => e.isNew && e.content !== null);

    // Stale-base conflict detection before touching disk (0 files written on concurrent edit!)
    if (opts?.force !== true) {
      const staleConflicts: Array<{ path: string; reason: string }> = [];
      for (const e of existingEdits) {
        const liveDisk = existsSync(e.absPath) ? readFileSync(e.absPath, "utf8") : null;
        if (liveDisk !== e.baseContent) {
          staleConflicts.push({
            path: e.relPath,
            reason: liveDisk === null
              ? "file was deleted on disk since patch snapshot"
              : "file was modified concurrently on disk since patch snapshot",
          });
        }
      }
      for (const nf of newFiles) {
        if (existsSync(nf.absPath)) {
          staleConflicts.push({
            path: nf.relPath,
            reason: "new file already exists on disk (concurrent creation)",
          });
        }
      }
      if (staleConflicts.length > 0) {
        const summary = staleConflicts.map((c) => `${c.path} (${c.reason})`).join("; ");
        const err = new Error(
          `patch.commit() refused atomically (0 files written): stale base / concurrent edit detected in ${summary}. Re-read or pass { force: true } to overwrite.`,
        );
        Object.assign(err, { ok: false, conflict: true, staleFiles: staleConflicts });
        throw err;
      }
    }

    let editResult: Record<string, unknown> | undefined;
    if (existingEdits.length > 0) {
      // Try compiling into ONE atomic `#HASH`-verified `tools.edit` call first
      let canUseEditTool = true;
      const sections: string[] = [];
      for (const e of existingEdits) {
        let readRes: Record<string, unknown> | undefined;
        try {
          readRes = (await this.deps.invokeHostTool("read", { path: `${e.relPath}:full` })) as Record<string, unknown> | undefined;
        } catch {
          canUseEditTool = false;
          break;
        }
        const hash = readRes && typeof readRes === "object" && typeof readRes.hash === "string" ? readRes.hash : undefined;
        const liveBase = readRes && typeof readRes === "object" && typeof readRes.rawText === "string"
          ? readRes.rawText
          : (e.baseContent ?? "");
        if (opts?.force !== true && e.baseContent !== null && liveBase !== e.baseContent) {
          const err = new Error(
            `patch.commit() refused atomically (0 files written): stale base / concurrent edit detected in ${e.relPath}. Re-read or pass { force: true } to overwrite.`,
          );
          Object.assign(err, { ok: false, conflict: true, staleFiles: [{ path: e.relPath, reason: "live content diverged from patch baseContent" }] });
          throw err;
        }
        if (!hash) {
          canUseEditTool = false;
          break;
        }
        const sec = compileFileEditSection(e.relPath, hash, liveBase, e.content);
        if (sec) sections.push(sec);
      }

      if (canUseEditTool && sections.length > 0) {
        const program = `${opts?.allowSyntax ? "ALLOW SYNTAX\n" : ""}${sections.join("\n\n")}`;
        const rawEditRes = (await this.deps.invokeHostTool("edit", {
          input: program,
          ...(opts?.verify ? { verify: opts.verify } : {}),
        })) as Record<string, unknown>;
        if (rawEditRes && typeof rawEditRes === "object" && rawEditRes.ok === false) {
          const err = new Error(String(rawEditRes.error || "patch.commit edit failed"));
          Object.assign(err, rawEditRes);
          throw err;
        }
        if (rawEditRes && typeof rawEditRes === "object" && Array.isArray(rawEditRes.files) && rawEditRes.files.length > 0) {
          editResult = rawEditRes;
        } else {
          canUseEditTool = false;
        }
      }
      if (!canUseEditTool) {
        // Clean atomic fallback via `fs.writeBatchAtomic` when `tools.edit` isn't registered (e.g. standalone shell tests)
        const batchEdits = existingEdits
          .filter((e) => e.content !== null)
          .map((e) => ({ path: e.relPath, before: e.baseContent ?? "", after: e.content! }));
        if (batchEdits.length > 0) {
          const batchRes = (await this.deps.invokeHostTool("fs.writeBatchAtomic", [{
            edits: batchEdits,
            ...(opts?.allowSyntax ? { allowSyntax: true } : {}),
          }])) as Record<string, unknown>;
          if (batchRes && typeof batchRes === "object" && batchRes.ok === false) {
            const err = new Error(String(batchRes.error || "patch.commit writeBatchAtomic failed"));
            Object.assign(err, batchRes);
            throw err;
          }
          editResult = batchRes;
        }
      }
    }

    const writtenNew: Array<Record<string, unknown>> = [];
    for (const nf of newFiles) {
      try {
        const wRes = (await this.deps.invokeHostTool("write", { path: nf.relPath, content: nf.content!, overwrite: true })) as Record<string, unknown>;
        writtenNew.push({ path: nf.relPath, status: "created", ...(wRes && typeof wRes === "object" ? wRes : {}) });
      } catch {
        const wRes = (await this.deps.invokeHostTool("fs.write", [{ path: nf.relPath, content: nf.content! }])) as Record<string, unknown>;
        writtenNew.push({ path: nf.relPath, status: "created", ...(wRes && typeof wRes === "object" ? wRes : {}) });
      }
    }

    // Update base snapshots so committed patch reflects clean committed state
    const mutatedAbs: string[] = [];
    for (const e of stagedEntries) {
      e.baseContent = e.content;
      e.isNew = false;
      mutatedAbs.push(e.absPath);
    }
    this.deps.notifyMutation?.(mutatedAbs);

    const existingFilesOut = Array.isArray(editResult?.files) ? (editResult!.files as Array<Record<string, unknown>>) : [];
    return {
      ...(editResult && typeof editResult === "object" ? editResult : { ok: true, status: "success" }),
      ok: true,
      patch: this.name,
      files: [...existingFilesOut, ...writtenNew],
      modified: stagedEntries.length,
    };
  }

  toJSON(): Record<string, unknown> {
    return {
      id: this.id,
      name: this.name,
      version: this.version,
      files: this.files(),
      residuals: this.residuals().length,
    };
  }
}

export function isLiveV8Patch(val: unknown): val is LiveV8Patch {
  return Boolean(val && typeof val === "object" && (val as Record<symbol, unknown>)[PATCH_BRAND] === true);
}

/** Build the `patch(name?)` factory function (with `patch.shootout`) for the V8 REPL global scope. */
export function createPatchFactory(deps: PatchRuntimeDeps): ((name?: string) => LiveV8Patch) & {
  shootout: (patchesObj: Record<string, LiveV8Patch>, opts?: Record<string, unknown>) => Promise<unknown>;
} {
  const factory = ((name?: string) => {
    const inst = new LiveV8Patch(name, deps);
    deps.onCreated?.(inst);
    return inst;
  }) as ((name?: string) => LiveV8Patch) & {
    shootout: (patchesObj: Record<string, LiveV8Patch>, opts?: Record<string, unknown>) => Promise<unknown>;
  };
  factory.shootout = async (patchesObj: Record<string, LiveV8Patch>, opts: Record<string, unknown> = {}) => {
    const patchesPayload: Record<string, Record<string, string | null>> = {};
    for (const [label, pObj] of Object.entries(patchesObj ?? {})) {
      if (isLiveV8Patch(pObj)) {
        patchesPayload[label] = pObj.exportStagedMap();
      } else if (pObj && typeof pObj === "object") {
        patchesPayload[label] = pObj as unknown as Record<string, string | null>;
      }
    }
    return await deps.invokeHostTool("lab.compare", [{ patches: patchesPayload, ...(opts ?? {}) }]);
  };
  return factory;
}
