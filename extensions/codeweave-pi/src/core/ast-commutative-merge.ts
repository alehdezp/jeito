// Clean-Room 3-Way Commutative AST Merge (`git.resolveConflict`) — Wave F2.
// 100% clean-room MIT TypeScript implementation (0 external GPL code).
// - Discovers git conflicted files (or a specified workspace-contained `path`).
// - Parses diff3 (`<<<<<<< / ||||||| / ======= / >>>>>>>`) and 2-way conflict markers
//   (reconstructing 3-way base via `git show :1:<relPath>` when in a real git merge/rebase/cherry-pick).
// - Resolves ONLY hunks strictly inside commutative declaration containers:
//     * ES/TS top-level `import` declarations & named `{ a, b }` import/export specifiers
//     * `package.json` dependency/script maps (`dependencies`, `devDependencies`, `peerDependencies`, `scripts`, ...)
//     * Python `import` / `from x import (...)`
//     * Rust `use` declarations
//     * Go `import (...)` blocks
// - Computes exact 3-way set merge `Base -> Ours ∪ Theirs \ (DeletedInOurs ∪ DeletedInTheirs)`.
// - Fails closed (`resolvable: false, reason: "same_key_divergent_value" | "non_commutative_logic"`)
//   whenever both sides diverge on the same key/binding or touch executable statements.
// - Validates JSON / Tree-sitter syntax on the merged output before writing (`apply: true`).

import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type * as TypeScriptModule from "typescript";

import { isInsideRoot, JS_TS_EXTS } from "./doc-code-index.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { detectProjectRoot } from "./project-root.ts";
import { resolveCachedSyntaxDiagnostics } from "./syntax-validation.ts";

const execFileP = promisify(execFile);
const requireTs = createRequire(import.meta.url);
let cachedTs: typeof TypeScriptModule | null | undefined;

function loadTypeScript(): typeof TypeScriptModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = requireTs("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

export type ConflictFailureReason =
  | "same_key_divergent_value"
  | "non_commutative_logic"
  | "syntax_validation_failed"
  | "invalid_json"
  | "unsupported_language"
  | "no_conflict_markers";

export interface ResolveConflictParams {
  cwd?: string;
  path?: string;
  apply?: boolean;
  /** When `apply: true`, stage cleanly resolved files via `git add -- <paths>` (default: true). */
  stageResolved?: boolean;
  signal?: AbortSignal;
}

export interface ConflictHunkOutcome {
  index: number;
  startLine: number;
  endLine: number;
  containerKind?: "ts_imports" | "ts_named_specifiers" | "package_json_map" | "python_imports" | "rust_use" | "go_imports";
  resolvable: boolean;
  reason?: ConflictFailureReason;
  detail?: string;
}

export interface FileConflictResolution {
  path: string;
  resolvable: boolean;
  applied: boolean;
  staged?: boolean;
  hunksTotal: number;
  hunksResolved: number;
  reason?: ConflictFailureReason;
  detail?: string;
  hunks: ConflictHunkOutcome[];
  mergedText?: string;
}

export interface ResolveConflictResult {
  ok: boolean;
  status: "resolved" | "unresolvable" | "no_conflicts" | "error";
  apply: boolean;
  stagedPaths?: string[];
  files: FileConflictResolution[];
  resolvedCount: number;
  unresolvableCount: number;
  text: string;
  error?: string;
}

interface ParsedConflictHunk {
  index: number;
  startLine: number; // 0-based line index of `<<<<<<<`
  endLine: number;   // 0-based line index of `>>>>>>>`
  oursLines: string[];
  baseLines: string[] | undefined; // undefined if 2-way markers without `|||||||`
  theirsLines: string[];
  hasDiff3Base: boolean;
}

const COMMUTATIVE_PKG_MAPS = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "scripts",
  "overrides",
  "resolutions",
]);

async function execGit(cwd: string, args: string[], timeoutMs = 4_000): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await execFileP("git", args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, stdout: String(stdout ?? "") };
  } catch {
    return { ok: false, stdout: "" };
  }
}

async function readGitStage1Base(repoRoot: string, relPath: string): Promise<string | undefined> {
  const res = await execGit(repoRoot, ["show", `:1:${relPath}`], 3_000);
  return res.ok ? res.stdout : undefined;
}

function parseConflictHunks(text: string): ParsedConflictHunk[] {
  const lines = text.split("\n");
  const hunks: ParsedConflictHunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i]!.startsWith("<<<<<<<")) {
      i++;
      continue;
    }
    const startLine = i;
    i++;
    const oursLines: string[] = [];
    let baseLines: string[] | undefined;
    const theirsLines: string[] = [];
    let state: "ours" | "base" | "theirs" = "ours";
    let closed = false;

    while (i < lines.length) {
      const line = lines[i]!;
      if (state === "ours" && line.startsWith("|||||||")) {
        state = "base";
        baseLines = [];
        i++;
        continue;
      }
      if ((state === "ours" || state === "base") && line.startsWith("=======")) {
        state = "theirs";
        i++;
        continue;
      }
      if (state === "theirs" && line.startsWith(">>>>>>>")) {
        closed = true;
        hunks.push({
          index: hunks.length,
          startLine,
          endLine: i,
          oursLines,
          baseLines,
          theirsLines,
          hasDiff3Base: baseLines !== undefined,
        });
        i++;
        break;
      }
      if (state === "ours") oursLines.push(line);
      else if (state === "base") baseLines!.push(line);
      else theirsLines.push(line);
      i++;
    }
    if (!closed) break;
  }
  return hunks;
}

function reconstructSideText(lines: string[], hunks: ParsedConflictHunk[], side: "ours" | "theirs" | "base"): string {
  const out: string[] = [];
  let cursor = 0;
  for (const h of hunks) {
    for (let i = cursor; i < h.startLine; i++) out.push(lines[i]!);
    const seg = side === "ours" ? h.oursLines : side === "theirs" ? h.theirsLines : (h.baseLines ?? []);
    out.push(...seg);
    cursor = h.endLine + 1;
  }
  for (let i = cursor; i < lines.length; i++) out.push(lines[i]!);
  return out.join("\n");
}

function alignBaseHunkFromStage1(
  fileLines: string[],
  hunk: ParsedConflictHunk,
  stage1Lines: string[],
): string[] {
  // Match up to 3 context lines before startLine and up to 3 context lines after endLine in stage1Lines
  const prefix = fileLines.slice(Math.max(0, hunk.startLine - 3), hunk.startLine).filter(l => !/^(?:<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/.test(l));
  const suffix = fileLines.slice(hunk.endLine + 1, Math.min(fileLines.length, hunk.endLine + 4)).filter(l => !/^(?:<<<<<<<|\|\|\|\|\|\|\||=======|>>>>>>>)/.test(l));

  let startIdx = 0;
  if (prefix.length > 0) {
    for (let i = 0; i <= stage1Lines.length - prefix.length; i++) {
      let ok = true;
      for (let j = 0; j < prefix.length; j++) {
        if (stage1Lines[i + j] !== prefix[j]) { ok = false; break; }
      }
      if (ok) {
        startIdx = i + prefix.length;
        break;
      }
    }
  }

  let endIdx = stage1Lines.length;
  if (suffix.length > 0) {
    for (let i = startIdx; i <= stage1Lines.length - suffix.length; i++) {
      let ok = true;
      for (let j = 0; j < suffix.length; j++) {
        if (stage1Lines[i + j] !== suffix[j]) { ok = false; break; }
      }
      if (ok) {
        endIdx = i;
        break;
      }
    }
  }

  return startIdx <= endIdx ? stage1Lines.slice(startIdx, endIdx) : [];
}

/**
 * Exact 3-way set/map merge: `Base -> Ours ∪ Theirs \ (DeletedInOurs ∪ DeletedInTheirs)`.
 * Fails closed with `same_key_divergent_value` on any key modified divergently by both sides
 * (or modified by one side and deleted by the other).
 */
function threeWayKeyedMerge<V>(
  base: Map<string, V>,
  ours: Map<string, V>,
  theirs: Map<string, V>,
  eq: (a: V, b: V) => boolean,
): { ok: true; merged: Map<string, V> } | { ok: false; reason: "same_key_divergent_value"; key: string; detail: string } {
  const merged = new Map<string, V>();
  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  const addKey = (k: string) => { if (!seen.has(k)) { seen.add(k); orderedKeys.push(k); } };
  for (const k of base.keys()) addKey(k);
  for (const k of ours.keys()) addKey(k);
  for (const k of theirs.keys()) addKey(k);

  for (const k of orderedKeys) {
    const inB = base.has(k);
    const inO = ours.has(k);
    const inT = theirs.has(k);

    if (!inB) {
      if (inO && !inT) {
        merged.set(k, ours.get(k)!);
      } else if (!inO && inT) {
        merged.set(k, theirs.get(k)!);
      } else if (inO && inT) {
        const oV = ours.get(k)!;
        const tV = theirs.get(k)!;
        if (eq(oV, tV)) merged.set(k, oV);
        else return { ok: false, reason: "same_key_divergent_value", key: k, detail: `both sides added '${k}' with divergent values` };
      }
    } else {
      const bV = base.get(k)!;
      if (!inO && !inT) {
        // Deleted by both -> omit
        continue;
      }
      if (!inO && inT) {
        if (eq(bV, theirs.get(k)!)) continue; // Deleted in ours, unchanged in theirs -> omit
        return { ok: false, reason: "same_key_divergent_value", key: k, detail: `'${k}' deleted in ours but modified in theirs` };
      }
      if (inO && !inT) {
        if (eq(bV, ours.get(k)!)) continue; // Deleted in theirs, unchanged in ours -> omit
        return { ok: false, reason: "same_key_divergent_value", key: k, detail: `'${k}' modified in ours but deleted in theirs` };
      }
      const oV = ours.get(k)!;
      const tV = theirs.get(k)!;
      const oSame = eq(bV, oV);
      const tSame = eq(bV, tV);
      if (oSame && tSame) merged.set(k, bV);
      else if (!oSame && tSame) merged.set(k, oV);
      else if (oSame && !tSame) merged.set(k, tV);
      else if (eq(oV, tV)) merged.set(k, oV);
      else return { ok: false, reason: "same_key_divergent_value", key: k, detail: `both sides modified '${k}' divergently` };
    }
  }

  return { ok: true, merged };
}

function detectJsonIndent(raw: string): string {
  for (const line of raw.split("\n")) {
    const m = /^(\s+)"/.exec(line);
    if (m && m[1]) return m[1];
  }
  return "  ";
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function resolvePackageJsonConflicts(
  rawText: string,
  hunks: ParsedConflictHunk[],
  stage1Text: string | undefined,
): { ok: true; mergedText: string; outcomes: ConflictHunkOutcome[] } | { ok: false; reason: ConflictFailureReason; detail: string; outcomes: ConflictHunkOutcome[] } {
  const lines = rawText.split("\n");
  const oursText = reconstructSideText(lines, hunks, "ours");
  const theirsText = reconstructSideText(lines, hunks, "theirs");
  const baseText = stage1Text ?? (hunks.every(h => h.hasDiff3Base) ? reconstructSideText(lines, hunks, "base") : undefined);

  let oursObj: Record<string, unknown>;
  let theirsObj: Record<string, unknown>;
  let baseObj: Record<string, unknown> | undefined;
  try {
    oursObj = JSON.parse(oursText);
    theirsObj = JSON.parse(theirsText);
    if (baseText !== undefined) baseObj = JSON.parse(baseText);
  } catch (err: any) {
    const detail = `JSON parse error on conflict sides: ${err?.message ?? String(err)}`;
    return {
      ok: false,
      reason: "invalid_json",
      detail,
      outcomes: hunks.map(h => ({ index: h.index, startLine: h.startLine + 1, endLine: h.endLine + 1, resolvable: false, reason: "invalid_json", detail })),
    };
  }

  if (!isPlainRecord(oursObj) || !isPlainRecord(theirsObj) || (baseObj !== undefined && !isPlainRecord(baseObj))) {
    const detail = "package.json root must be a JSON object";
    return {
      ok: false,
      reason: "non_commutative_logic",
      detail,
      outcomes: hunks.map(h => ({ index: h.index, startLine: h.startLine + 1, endLine: h.endLine + 1, resolvable: false, reason: "non_commutative_logic", detail })),
    };
  }

  const allTopKeys = new Set([...Object.keys(baseObj ?? {}), ...Object.keys(oursObj), ...Object.keys(theirsObj)]);
  const mergedObj: Record<string, unknown> = {};

  for (const key of allTopKeys) {
    const oVal = oursObj[key];
    const tVal = theirsObj[key];
    const bVal = baseObj ? baseObj[key] : undefined;

    if (JSON.stringify(oVal) === JSON.stringify(tVal)) {
      if (oVal !== undefined) mergedObj[key] = oVal;
      continue;
    }

    if (!COMMUTATIVE_PKG_MAPS.has(key)) {
      // If base exists and only one side changed a non-map top-level key, still refuse if the conflict touched it directly;
      // otherwise check if one side equals base (clean non-conflicting change outside hunk).
      if (baseObj && JSON.stringify(bVal) === JSON.stringify(oVal)) {
        if (tVal !== undefined) mergedObj[key] = tVal;
        continue;
      }
      if (baseObj && JSON.stringify(bVal) === JSON.stringify(tVal)) {
        if (oVal !== undefined) mergedObj[key] = oVal;
        continue;
      }
      const detail = `non-commutative package.json field '${key}' diverges between ours and theirs`;
      return {
        ok: false,
        reason: "same_key_divergent_value",
        detail,
        outcomes: hunks.map(h => ({ index: h.index, startLine: h.startLine + 1, endLine: h.endLine + 1, containerKind: "package_json_map", resolvable: false, reason: "same_key_divergent_value", detail })),
      };
    }

    if (!isPlainRecord(oVal ?? {}) || !isPlainRecord(tVal ?? {}) || (bVal !== undefined && !isPlainRecord(bVal))) {
      const detail = `package.json '${key}' is not a plain object map on both sides`;
      return {
        ok: false,
        reason: "non_commutative_logic",
        detail,
        outcomes: hunks.map(h => ({ index: h.index, startLine: h.startLine + 1, endLine: h.endLine + 1, containerKind: "package_json_map", resolvable: false, reason: "non_commutative_logic", detail })),
      };
    }

    const baseMap = new Map<string, unknown>(Object.entries((bVal as Record<string, unknown>) ?? {}));
    const oursMap = new Map<string, unknown>(Object.entries((oVal as Record<string, unknown>) ?? {}));
    const theirsMap = new Map<string, unknown>(Object.entries((tVal as Record<string, unknown>) ?? {}));
    const res = threeWayKeyedMerge(baseMap, oursMap, theirsMap, (a, b) => JSON.stringify(a) === JSON.stringify(b));
    if (!res.ok) {
      return {
        ok: false,
        reason: res.reason,
        detail: `${key}.${res.key}: ${res.detail}`,
        outcomes: hunks.map(h => ({ index: h.index, startLine: h.startLine + 1, endLine: h.endLine + 1, containerKind: "package_json_map", resolvable: false, reason: res.reason, detail: `${key}.${res.key}: ${res.detail}` })),
      };
    }
    const sortedEntries = [...res.merged.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    mergedObj[key] = Object.fromEntries(sortedEntries);
  }

  const indent = detectJsonIndent(oursText);
  const trailingNewline = rawText.endsWith("\n") ? "\n" : "";
  const mergedText = JSON.stringify(mergedObj, null, indent) + trailingNewline;
  return {
    ok: true,
    mergedText,
    outcomes: hunks.map(h => ({
      index: h.index,
      startLine: h.startLine + 1,
      endLine: h.endLine + 1,
      containerKind: "package_json_map",
      resolvable: true,
    })),
  };
}

// --- ES / TypeScript Commutative Import & Named Specifier Merger ---

interface ParsedTsImport {
  moduleSpecifier: string;
  isTypeOnly: boolean;
  defaultBinding?: string;
  defaultIsTypeOnly?: boolean;
  namespaceBinding?: string;
  namespaceIsTypeOnly?: boolean;
  named: Map<string, { imported: string; local: string; isTypeOnly: boolean }>; // keyed by local binding
  quote: "'" | "\"";
  semi: boolean;
  raw: string;
}

function parseTsImportBlock(
  ts: typeof TypeScriptModule,
  lines: string[],
  filePath: string,
): { ok: true; imports: ParsedTsImport[] } | { ok: false; detail: string } {
  const text = lines.join("\n").trim();
  if (!text) return { ok: true, imports: [] };

  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  // Check for syntax errors in the hunk itself
  const parseDiags = (sf as any).parseDiagnostics as any[] | undefined;
  if (Array.isArray(parseDiags) && parseDiags.length > 0) {
    return { ok: false, detail: "conflict hunk is not a self-contained import declaration block" };
  }

  const imports: ParsedTsImport[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) {
      return { ok: false, detail: `non-import statement (${ts.SyntaxKind[stmt.kind]}) inside conflict hunk` };
    }
    if (!stmt.importClause) {
      // Bare side-effect import `import "./polyfill"` is order-sensitive -> non-commutative!
      return { ok: false, detail: "side-effect-only import is order-sensitive (non-commutative)" };
    }
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) {
      return { ok: false, detail: "non-literal module specifier" };
    }
    const rawStmt = text.slice(stmt.getStart(sf), stmt.getEnd()).trim();
    const rawMod = text.slice(stmt.moduleSpecifier.getStart(sf), stmt.moduleSpecifier.getEnd());
    const quote: "'" | "\"" = rawMod.startsWith("'") ? "'" : "\"";
    const semi = rawStmt.endsWith(";");
    const clause = stmt.importClause;
    const isTypeOnly = clause.isTypeOnly === true;
    const defaultBinding = clause.name?.text;
    const defaultIsTypeOnly = defaultBinding ? isTypeOnly : undefined;
    let namespaceBinding: string | undefined;
    let namespaceIsTypeOnly: boolean | undefined;
    const named = new Map<string, { imported: string; local: string; isTypeOnly: boolean }>();

    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaceBinding = clause.namedBindings.name.text;
        namespaceIsTypeOnly = isTypeOnly;
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const local = el.name.text;
          const imported = el.propertyName ? el.propertyName.text : local;
          const specTypeOnly = isTypeOnly || el.isTypeOnly === true;
          const prev = named.get(local);
          if (prev && prev.imported !== imported) {
            return { ok: false, detail: `duplicate local import binding '${local}'` };
          }
          named.set(local, {
            imported,
            local,
            isTypeOnly: prev ? (prev.isTypeOnly && specTypeOnly) : specTypeOnly,
          });
        }
      }
    }

    imports.push({
      moduleSpecifier: stmt.moduleSpecifier.text,
      isTypeOnly,
      defaultBinding,
      defaultIsTypeOnly,
      namespaceBinding,
      namespaceIsTypeOnly,
      named,
      quote,
      semi,
      raw: rawStmt,
    });
  }
  return { ok: true, imports };
}

function renderTsImportLines(imp: ParsedTsImport): string[] {
  const namedList = [...imp.named.values()]
    .sort((a, b) => a.imported.localeCompare(b.imported) || a.local.localeCompare(b.local));
  const hasDefault = Boolean(imp.defaultBinding);
  const hasNs = Boolean(imp.namespaceBinding);
  const hasNamed = namedList.length > 0;
  const allTypeOnly = (hasDefault || hasNs || hasNamed)
    && (!hasDefault || imp.defaultIsTypeOnly === true)
    && (!hasNs || imp.namespaceIsTypeOnly === true)
    && namedList.every(s => s.isTypeOnly);

  const semiStr = imp.semi ? ";" : "";
  const fromStr = `from ${imp.quote}${imp.moduleSpecifier}${imp.quote}${semiStr}`;

  // TypeScript disallows combining `import type Default` with value named imports on a single statement.
  if (!allTypeOnly && hasDefault && imp.defaultIsTypeOnly && (hasNamed || hasNs)) {
    const lines = [`import type ${imp.defaultBinding} ${fromStr}`];
    const restParts: string[] = [];
    if (hasNs) restParts.push(`* as ${imp.namespaceBinding}`);
    if (hasNamed) {
      const specs = namedList.map(s => {
        const prefix = s.isTypeOnly ? "type " : "";
        return s.imported === s.local ? `${prefix}${s.local}` : `${prefix}${s.imported} as ${s.local}`;
      });
      restParts.push(`{ ${specs.join(", ")} }`);
    }
    if (restParts.length > 0) lines.push(`import ${restParts.join(", ")} ${fromStr}`);
    return lines;
  }

  const parts: string[] = [];
  if (imp.defaultBinding) parts.push(imp.defaultBinding);
  if (imp.namespaceBinding) parts.push(`* as ${imp.namespaceBinding}`);
  if (hasNamed) {
    const specs = namedList.map(s => {
      const prefix = s.isTypeOnly && !allTypeOnly ? "type " : "";
      return s.imported === s.local ? `${prefix}${s.local}` : `${prefix}${s.imported} as ${s.local}`;
    });
    parts.push(`{ ${specs.join(", ")} }`);
  }
  const typeKw = allTypeOnly ? "type " : "";
  return [`import ${typeKw}${parts.join(", ")} ${fromStr}`];
}

function renderTsImport(imp: ParsedTsImport): string {
  return renderTsImportLines(imp).join("\n");
}

function collectBindingNamesFromPattern(ts: typeof TypeScriptModule, name: TypeScriptModule.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNamesFromPattern(ts, el.name, out);
    }
  }
}

function collectTsSurroundingLocalBindings(
  ts: typeof TypeScriptModule,
  filePath: string,
  fileLines: string[],
  hunks: ParsedConflictHunk[],
  excludeLineRanges: Array<[number, number]> = [],
): Set<string> {
  const masked = fileLines.slice();
  for (const h of hunks) {
    for (let i = h.startLine; i <= h.endLine && i < masked.length; i++) masked[i] = "";
  }
  for (const [start, end] of excludeLineRanges) {
    for (let i = Math.max(0, start); i <= Math.min(masked.length - 1, end); i++) masked[i] = "";
  }
  const sf = ts.createSourceFile(filePath, masked.join("\n"), ts.ScriptTarget.Latest, true);
  const locals = new Set<string>();
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      if (stmt.importClause.name) locals.add(stmt.importClause.name.text);
      const nb = stmt.importClause.namedBindings;
      if (nb) {
        if (ts.isNamespaceImport(nb)) locals.add(nb.name.text);
        else if (ts.isNamedImports(nb)) {
          for (const el of nb.elements) locals.add(el.name.text);
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNamesFromPattern(ts, decl.name, locals);
      }
    } else if (
      (ts.isFunctionDeclaration(stmt)
        || ts.isClassDeclaration(stmt)
        || ts.isInterfaceDeclaration(stmt)
        || ts.isTypeAliasDeclaration(stmt)
        || ts.isEnumDeclaration(stmt)
        || ts.isModuleDeclaration(stmt))
      && stmt.name && ts.isIdentifier(stmt.name)
    ) {
      locals.add(stmt.name.text);
    }
  }
  return locals;
}

function indexTsImportsByModule(
  list: ParsedTsImport[],
): { ok: true; map: Map<string, ParsedTsImport> } | { ok: false; detail: string } {
  const map = new Map<string, ParsedTsImport>();
  for (const imp of list) {
    const key = imp.moduleSpecifier;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        ...imp,
        named: new Map(imp.named),
      });
    } else {
      if (imp.defaultBinding) {
        if (existing.defaultBinding && existing.defaultBinding !== imp.defaultBinding) {
          return { ok: false, detail: `conflicting default import bindings for '${key}' (${existing.defaultBinding} vs ${imp.defaultBinding})` };
        }
        existing.defaultBinding = imp.defaultBinding;
        existing.defaultIsTypeOnly = existing.defaultIsTypeOnly !== undefined
          ? (existing.defaultIsTypeOnly && Boolean(imp.defaultIsTypeOnly))
          : imp.defaultIsTypeOnly;
      }
      if (imp.namespaceBinding) {
        if (existing.namespaceBinding && existing.namespaceBinding !== imp.namespaceBinding) {
          return { ok: false, detail: `conflicting namespace import bindings for '${key}' (${existing.namespaceBinding} vs ${imp.namespaceBinding})` };
        }
        existing.namespaceBinding = imp.namespaceBinding;
        existing.namespaceIsTypeOnly = existing.namespaceIsTypeOnly !== undefined
          ? (existing.namespaceIsTypeOnly && Boolean(imp.namespaceIsTypeOnly))
          : imp.namespaceIsTypeOnly;
      }
      for (const [k, v] of imp.named.entries()) {
        const prev = existing.named.get(k);
        if (prev && prev.imported !== v.imported) {
          return { ok: false, detail: `duplicate local import binding '${k}' for '${key}' (${prev.imported} vs ${v.imported})` };
        }
        existing.named.set(k, prev
          ? { imported: v.imported, local: v.local, isTypeOnly: prev.isTypeOnly && v.isTypeOnly }
          : v);
      }
      existing.isTypeOnly = existing.isTypeOnly && imp.isTypeOnly;
    }
  }
  return { ok: true, map };
}

function threeWayMergeTsNamedSpecs(
  baseMap: Map<string, { imported: string; local: string; isTypeOnly: boolean }>,
  oursMap: Map<string, { imported: string; local: string; isTypeOnly: boolean }>,
  theirsMap: Map<string, { imported: string; local: string; isTypeOnly: boolean }>,
): { ok: true; merged: Map<string, { imported: string; local: string; isTypeOnly: boolean }> } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const allKeys: string[] = [];
  const seen = new Set<string>();
  const add = (k: string) => { if (!seen.has(k)) { seen.add(k); allKeys.push(k); } };
  for (const k of baseMap.keys()) add(k);
  for (const k of oursMap.keys()) add(k);
  for (const k of theirsMap.keys()) add(k);

  const merged = new Map<string, { imported: string; local: string; isTypeOnly: boolean }>();
  for (const key of allKeys) {
    const b = baseMap.get(key);
    const o = oursMap.get(key);
    const t = theirsMap.get(key);
    const exactEq = (x: { imported: string; local: string; isTypeOnly: boolean }, y: { imported: string; local: string; isTypeOnly: boolean }) =>
      x.imported === y.imported && x.local === y.local && x.isTypeOnly === y.isTypeOnly;

    if (!b) {
      if (o && !t) { merged.set(key, o); continue; }
      if (!o && t) { merged.set(key, t); continue; }
      if (o && t) {
        if (o.imported === t.imported && o.local === t.local) {
          // Same module + same exported symbol: promote `import type { Foo }` + `import { Foo }` cleanly to value `Foo`!
          merged.set(key, { imported: o.imported, local: o.local, isTypeOnly: o.isTypeOnly && t.isTypeOnly });
          continue;
        }
        return { ok: false, reason: "same_key_divergent_value", detail: `conflicting additions for local binding '${key}' (${o.imported} vs ${t.imported})` };
      }
      continue;
    }
    if (o && t) {
      if (o.imported === t.imported && o.local === t.local) {
        if (o.isTypeOnly === t.isTypeOnly) { merged.set(key, o); continue; }
        if (exactEq(b, o)) { merged.set(key, t); continue; }
        if (exactEq(b, t)) { merged.set(key, o); continue; }
        merged.set(key, { imported: o.imported, local: o.local, isTypeOnly: false });
        continue;
      }
      if (exactEq(b, o)) { merged.set(key, t); continue; }
      if (exactEq(b, t)) { merged.set(key, o); continue; }
      return { ok: false, reason: "same_key_divergent_value", detail: `divergent edits on local binding '${key}' (${o.imported} vs ${t.imported})` };
    }
    if (!o && !t) continue;
    if (!o && t) {
      if (exactEq(b, t)) continue;
      return { ok: false, reason: "same_key_divergent_value", detail: `local binding '${key}' deleted in ours but modified in theirs` };
    }
    if (o && !t) {
      if (exactEq(b, o)) continue;
      return { ok: false, reason: "same_key_divergent_value", detail: `local binding '${key}' modified in ours but deleted in theirs` };
    }
  }
  return { ok: true, merged };
}

function tryMergeTsImportHunk(
  ts: typeof TypeScriptModule,
  filePath: string,
  baseLines: string[],
  oursLines: string[],
  theirsLines: string[],
  surroundingLocals: Set<string>,
): { ok: true; mergedLines: string[]; boundLocals: Set<string> } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const bParsed = parseTsImportBlock(ts, baseLines, filePath);
  const oParsed = parseTsImportBlock(ts, oursLines, filePath);
  const tParsed = parseTsImportBlock(ts, theirsLines, filePath);
  if (!bParsed.ok || !oParsed.ok || !tParsed.ok) {
    return {
      ok: false,
      reason: "non_commutative_logic",
      detail: !oParsed.ok ? oParsed.detail : !tParsed.ok ? tParsed.detail : (bParsed as any).detail,
    };
  }

  const baseIdx = indexTsImportsByModule(bParsed.imports);
  const oursIdx = indexTsImportsByModule(oParsed.imports);
  const theirsIdx = indexTsImportsByModule(tParsed.imports);
  if (!baseIdx.ok || !oursIdx.ok || !theirsIdx.ok) {
    return {
      ok: false,
      reason: "same_key_divergent_value",
      detail: !oursIdx.ok ? oursIdx.detail : !theirsIdx.ok ? theirsIdx.detail : (baseIdx as any).detail,
    };
  }
  const baseMap = baseIdx.map;
  const oursMap = oursIdx.map;
  const theirsMap = theirsIdx.map;

  const allKeys: string[] = [];
  const seen = new Set<string>();
  const addK = (k: string) => { if (!seen.has(k)) { seen.add(k); allKeys.push(k); } };
  for (const k of baseMap.keys()) addK(k);
  for (const k of oursMap.keys()) addK(k);
  for (const k of theirsMap.keys()) addK(k);

  const mergedImports: ParsedTsImport[] = [];
  for (const key of allKeys) {
    const b = baseMap.get(key);
    const o = oursMap.get(key);
    const t = theirsMap.get(key);

    if (!b && o && !t) {
      mergedImports.push(o);
      continue;
    }
    if (!b && !o && t) {
      mergedImports.push(t);
      continue;
    }
    if (b && !o && !t) continue;
    if (b && !o && t) {
      if (renderTsImport(b) === renderTsImport(t)) continue;
      return { ok: false, reason: "same_key_divergent_value", detail: `import '${b.moduleSpecifier}' deleted in ours but modified in theirs` };
    }
    if (b && o && !t) {
      if (renderTsImport(b) === renderTsImport(o)) continue;
      return { ok: false, reason: "same_key_divergent_value", detail: `import '${b.moduleSpecifier}' modified in ours but deleted in theirs` };
    }
    if (o && t) {
      const mergeScalar = (
        bS: string | undefined,
        bT: boolean | undefined,
        oS: string | undefined,
        oT: boolean | undefined,
        tS: string | undefined,
        tT: boolean | undefined,
        kind: string,
      ) => {
        if (oS === tS) {
          if (!oS) return { ok: true as const, value: undefined, isTypeOnly: undefined };
          if (oT === tT) return { ok: true as const, value: oS, isTypeOnly: oT };
          if (bS === oS && bT === oT) return { ok: true as const, value: tS, isTypeOnly: tT };
          if (bS === tS && bT === tT) return { ok: true as const, value: oS, isTypeOnly: oT };
          return { ok: true as const, value: oS, isTypeOnly: false };
        }
        if (bS === oS && bT === oT) return { ok: true as const, value: tS, isTypeOnly: tT };
        if (bS === tS && bT === tT) return { ok: true as const, value: oS, isTypeOnly: oT };
        return { ok: false as const, detail: `divergent ${kind} import binding for '${o.moduleSpecifier}' (${oS ?? "none"} vs ${tS ?? "none"})` };
      };
      const defRes = mergeScalar(b?.defaultBinding, b?.defaultIsTypeOnly, o.defaultBinding, o.defaultIsTypeOnly, t.defaultBinding, t.defaultIsTypeOnly, "default");
      if (!defRes.ok) return { ok: false, reason: "same_key_divergent_value", detail: defRes.detail };
      const nsRes = mergeScalar(b?.namespaceBinding, b?.namespaceIsTypeOnly, o.namespaceBinding, o.namespaceIsTypeOnly, t.namespaceBinding, t.namespaceIsTypeOnly, "namespace");
      if (!nsRes.ok) return { ok: false, reason: "same_key_divergent_value", detail: nsRes.detail };
      const namedRes = threeWayMergeTsNamedSpecs(b?.named ?? new Map(), o.named, t.named);
      if (!namedRes.ok) {
        return { ok: false, reason: "same_key_divergent_value", detail: `import '${o.moduleSpecifier}': ${namedRes.detail}` };
      }
      if (nsRes.value && namedRes.merged.size > 0) {
        return { ok: false, reason: "same_key_divergent_value", detail: `cannot combine namespace import '* as ${nsRes.value}' with named imports for '${o.moduleSpecifier}'` };
      }
      mergedImports.push({
        moduleSpecifier: o.moduleSpecifier,
        isTypeOnly: o.isTypeOnly && t.isTypeOnly,
        defaultBinding: defRes.value,
        defaultIsTypeOnly: defRes.isTypeOnly,
        namespaceBinding: nsRes.value,
        namespaceIsTypeOnly: nsRes.isTypeOnly,
        named: namedRes.merged,
        quote: o.quote,
        semi: o.semi,
        raw: "",
      });
    }
  }

  // Strictly enforce unique local identifier bindings across ALL merged imports AND surrounding file!
  const usedLocalBindings = new Set<string>();
  const claimLocal = (local: string): { ok: true } | { ok: false; detail: string } => {
    if (usedLocalBindings.has(local)) {
      return { ok: false, detail: `duplicate local import binding '${local}'` };
    }
    if (surroundingLocals.has(local)) {
      return { ok: false, detail: `local import binding '${local}' collides with existing binding outside conflict hunk` };
    }
    usedLocalBindings.add(local);
    return { ok: true };
  };

  for (const imp of mergedImports) {
    if (imp.defaultBinding) {
      const c = claimLocal(imp.defaultBinding);
      if (!c.ok) return { ok: false, reason: "same_key_divergent_value", detail: c.detail };
    }
    if (imp.namespaceBinding) {
      const c = claimLocal(imp.namespaceBinding);
      if (!c.ok) return { ok: false, reason: "same_key_divergent_value", detail: c.detail };
    }
    for (const spec of imp.named.values()) {
      const c = claimLocal(spec.local);
      if (!c.ok) return { ok: false, reason: "same_key_divergent_value", detail: c.detail };
    }
  }

  return { ok: true, mergedLines: mergedImports.flatMap(renderTsImportLines), boundLocals: usedLocalBindings };
}

function tryMergeTsNamedSpecifierLines(
  ts: typeof TypeScriptModule,
  filePath: string,
  fileLines: string[],
  allHunks: ParsedConflictHunk[],
  hunk: ParsedConflictHunk,
  baseLines: string[],
): { ok: true; mergedLines: string[]; boundLocals: Set<string> } | { ok: false; reason: ConflictFailureReason; detail: string } {
  // Verify hunk sits strictly inside an existing `import { ... }` or `export { ... }` block
  const beforeStart = Math.max(0, hunk.startLine - 20);
  const afterEnd = Math.min(fileLines.length, hunk.endLine + 20);
  const beforeContext = fileLines.slice(beforeStart, hunk.startLine).join("\n");
  const afterContext = fileLines.slice(hunk.endLine + 1, afterEnd).join("\n");
  const beforeMatch = /\b(import|export)\s+(?:type\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*\s*,\s*)?\{([^}]*)$/.exec(beforeContext);
  const afterMatch = /^([^{]*)\}/.exec(afterContext);
  if (!beforeMatch || !afterMatch) {
    return { ok: false, reason: "non_commutative_logic", detail: "hunk is not inside a named import/export specifier list" };
  }
  const isImportBlock = beforeMatch[1] === "import";

  // Confirm via TypeScript AST on reconstructed ours/theirs snippet
  const probeSnippetOurs = `${beforeContext}\n${hunk.oursLines.join("\n")}\n${afterContext}`;
  const sf = ts.createSourceFile(filePath, probeSnippetOurs, ts.ScriptTarget.Latest, true);
  const hasImportOrExport = sf.statements.some(s => ts.isImportDeclaration(s) || ts.isExportDeclaration(s));
  if (!hasImportOrExport) {
    return { ok: false, reason: "non_commutative_logic", detail: "enclosing block is not an ES/TS import/export declaration" };
  }

  const SPEC_LINE_RE = /^(\s*)(type\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s*(,?)\s*$/;
  let indent = "  ";
  let trailingComma = true;

  const parseSpecMap = (ls: string[]): { ok: true; map: Map<string, { imported: string; local: string; isTypeOnly: boolean }> } | { ok: false; reason: ConflictFailureReason; detail: string } => {
    const map = new Map<string, { imported: string; local: string; isTypeOnly: boolean }>();
    const addSpec = (imported: string, local: string, isTypeOnly: boolean): boolean => {
      const prev = map.get(local);
      if (prev && prev.imported !== imported) return false;
      map.set(local, prev ? { imported, local, isTypeOnly: prev.isTypeOnly && isTypeOnly } : { imported, local, isTypeOnly });
      return true;
    };
    for (const raw of ls) {
      if (!raw.trim()) continue;
      const segs = raw.split(",").map(s => s.trim()).filter(Boolean);
      const lineIndent = /^(\s*)/.exec(raw)?.[1];
      if (lineIndent) indent = lineIndent;
      if (segs.length === 1) {
        const m = SPEC_LINE_RE.exec(raw);
        if (!m) return { ok: false, reason: "non_commutative_logic", detail: "lines inside hunk are not valid named import/export specifiers" };
        const isTypeOnly = Boolean(m[2]);
        const imported = m[3]!;
        const local = m[4] ?? imported;
        if (m[5] === "") trailingComma = false;
        if (!addSpec(imported, local, isTypeOnly)) {
          return { ok: false, reason: "same_key_divergent_value", detail: `duplicate local specifier binding '${local}'` };
        }
      } else {
        for (const seg of segs) {
          const m = SPEC_LINE_RE.exec(seg);
          if (!m) return { ok: false, reason: "non_commutative_logic", detail: "lines inside hunk are not valid named import/export specifiers" };
          const isTypeOnly = Boolean(m[2]);
          const imported = m[3]!;
          const local = m[4] ?? imported;
          if (!addSpec(imported, local, isTypeOnly)) {
            return { ok: false, reason: "same_key_divergent_value", detail: `duplicate local specifier binding '${local}'` };
          }
        }
      }
    }
    return { ok: true, map };
  };

  const bM = parseSpecMap(baseLines);
  const oM = parseSpecMap(hunk.oursLines);
  const tM = parseSpecMap(hunk.theirsLines);
  if (!bM.ok || !oM.ok || !tM.ok) {
    return !oM.ok ? oM : !tM.ok ? tM : bM;
  }

  const merged = threeWayMergeTsNamedSpecs(bM.map, oM.map, tM.map);
  if (!merged.ok) return { ok: false, reason: merged.reason, detail: merged.detail };

  // Collect existing specifiers already present in the enclosing `{ ... }` outside the conflict hunk
  const existingBlockLocals = new Set<string>();
  for (const part of [beforeMatch[2] ?? "", afterMatch[1] ?? ""]) {
    for (const seg of part.split(",")) {
      const clean = seg.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
      if (!clean) continue;
      const m = SPEC_LINE_RE.exec(clean);
      if (m) existingBlockLocals.add(m[4] ?? m[3]!);
    }
  }
  for (const local of merged.merged.keys()) {
    if (existingBlockLocals.has(local)) {
      return { ok: false, reason: "same_key_divergent_value", detail: `duplicate specifier binding '${local}' already present in enclosing block` };
    }
  }

  const boundLocals = new Set<string>();
  if (isImportBlock) {
    // Compute line range of enclosing import block so we exclude ONLY this import when checking surrounding file bindings
    const linesBeforeOpen = beforeContext.slice(0, beforeMatch.index).split("\n").length - 1;
    const enclosingStart = beforeStart + linesBeforeOpen;
    const linesAfterClose = (afterMatch[1] ?? "").split("\n").length - 1;
    const enclosingEnd = hunk.endLine + 1 + linesAfterClose;
    const surroundingLocals = collectTsSurroundingLocalBindings(ts, filePath, fileLines, allHunks, [[enclosingStart, enclosingEnd]]);
    for (const local of merged.merged.keys()) {
      if (surroundingLocals.has(local)) {
        return { ok: false, reason: "same_key_divergent_value", detail: `local import binding '${local}' collides with existing binding outside conflict hunk` };
      }
      boundLocals.add(local);
    }
  }

  const items = [...merged.merged.values()];
  const outLines = items.map((s, idx) => {
    const prefix = s.isTypeOnly ? "type " : "";
    const body = s.imported === s.local ? `${prefix}${s.local}` : `${prefix}${s.imported} as ${s.local}`;
    const comma = trailingComma || idx < items.length - 1 ? "," : "";
    return `${indent}${body}${comma}`;
  });
  return { ok: true, mergedLines: outLines, boundLocals };
}

// --- Python, Rust, and Go Commutative Import/Use Mergers ---

function extractPythonImportBindings(
  stmt: string,
): { ok: true; bindings: Array<{ local: string; target: string }> } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const t = stmt.trim();
  if (/^from\s+[A-Za-z0-9_.]+\s+import\s+\*/.test(t) || /\bimport\s+\*/.test(t)) {
    return { ok: false, reason: "non_commutative_logic", detail: "Python wildcard import 'from ... import *' is non-commutative" };
  }
  const fromMatch = /^from\s+([A-Za-z0-9_.]+)\s+import\s+(.+)$/.exec(t);
  if (fromMatch) {
    const mod = fromMatch[1]!;
    const rest = fromMatch[2]!.trim();
    if (!rest || rest.includes("(") || rest.includes(")")) {
      return { ok: false, reason: "non_commutative_logic", detail: "non-import Python statement in conflict hunk" };
    }
    const bindings: Array<{ local: string; target: string }> = [];
    for (const seg of rest.split(",")) {
      const clean = seg.trim();
      if (!clean) return { ok: false, reason: "non_commutative_logic", detail: "malformed Python import list" };
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(clean);
      if (!m) return { ok: false, reason: "non_commutative_logic", detail: `invalid Python import specifier '${clean}'` };
      const imported = m[1]!;
      const local = m[2] ?? imported;
      bindings.push({ local, target: `from:${mod}::${imported}` });
    }
    return { ok: true, bindings };
  }
  const impMatch = /^import\s+(.+)$/.exec(t);
  if (impMatch) {
    const rest = impMatch[1]!.trim();
    const bindings: Array<{ local: string; target: string }> = [];
    for (const seg of rest.split(",")) {
      const clean = seg.trim();
      if (!clean) return { ok: false, reason: "non_commutative_logic", detail: "malformed Python import statement" };
      const m = /^([A-Za-z_][A-Za-z0-9_.]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(clean);
      if (!m) return { ok: false, reason: "non_commutative_logic", detail: `invalid Python import module '${clean}'` };
      const mod = m[1]!;
      const local = m[2] ?? mod.split(".")[0]!;
      bindings.push({ local, target: `import:${mod}` });
    }
    return { ok: true, bindings };
  }
  return { ok: false, reason: "non_commutative_logic", detail: "non-import Python statement in conflict hunk" };
}

function collectSurroundingPythonImportLocals(
  fileLines: string[],
  hunks: ParsedConflictHunk[],
): Map<string, string> {
  const hunkSet = new Set<number>();
  for (const h of hunks) {
    for (let i = h.startLine; i <= h.endLine; i++) hunkSet.add(i);
  }
  const locals = new Map<string, string>();
  for (let i = 0; i < fileLines.length; i++) {
    if (hunkSet.has(i)) continue;
    const t = fileLines[i]!.trim();
    if (!t.startsWith("import ") && !t.startsWith("from ")) continue;
    const ex = extractPythonImportBindings(t);
    if (ex.ok) {
      for (const b of ex.bindings) locals.set(b.local, b.target);
    }
  }
  return locals;
}

function tryMergePythonImportHunk(
  fileLines: string[],
  allHunks: ParsedConflictHunk[],
  hunk: ParsedConflictHunk,
  baseLines: string[],
): { ok: true; mergedLines: string[]; boundLocals: Set<string> } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const before = fileLines.slice(Math.max(0, hunk.startLine - 15), hunk.startLine).join("\n");
  const after = fileLines.slice(hunk.endLine + 1, Math.min(fileLines.length, hunk.endLine + 15)).join("\n");
  const inParensFrom = /\bfrom\s+[A-Za-z0-9_.]+\s+import\s*\([^)]*$/.test(before) && /^[^(]*\)/.test(after);

  if (inParensFrom) {
    const ITEM_RE = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s*(,?)\s*$/;
    let indent = "    ";
    const parse = (ls: string[]): { ok: true; map: Map<string, { imported: string; local: string }> } | { ok: false; reason: ConflictFailureReason; detail: string } => {
      const m = new Map<string, { imported: string; local: string }>();
      for (const l of ls) {
        if (!l.trim()) continue;
        const match = ITEM_RE.exec(l);
        if (!match) return { ok: false, reason: "non_commutative_logic", detail: "non-import syntax inside Python import(...)" };
        if (match[1]) indent = match[1];
        const imported = match[2]!;
        const local = match[3] ?? imported;
        const prev = m.get(local);
        if (prev && prev.imported !== imported) {
          return { ok: false, reason: "same_key_divergent_value", detail: `duplicate Python local import binding '${local}'` };
        }
        m.set(local, { imported, local });
      }
      return { ok: true, map: m };
    };
    const bM = parse(baseLines);
    const oM = parse(hunk.oursLines);
    const tM = parse(hunk.theirsLines);
    if (!bM.ok || !oM.ok || !tM.ok) return !oM.ok ? oM : !tM.ok ? tM : bM;
    const res = threeWayKeyedMerge(bM.map, oM.map, tM.map, (a, b) => a.imported === b.imported && a.local === b.local);
    if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };
    const surrounding = collectSurroundingPythonImportLocals(fileLines, allHunks);
    const boundLocals = new Set<string>();
    for (const local of res.merged.keys()) {
      if (surrounding.has(local)) {
        return { ok: false, reason: "same_key_divergent_value", detail: `duplicate Python local import binding '${local}' collides with surrounding import` };
      }
      boundLocals.add(local);
    }
    return {
      ok: true,
      mergedLines: [...res.merged.values()].map(s => `${indent}${s.imported === s.local ? s.local : `${s.imported} as ${s.local}`},`),
      boundLocals,
    };
  }

  const parseLines = (ls: string[]): { ok: true; map: Map<string, { raw: string; bindings: Array<{ local: string; target: string }> }> } | { ok: false; reason: ConflictFailureReason; detail: string } => {
    const map = new Map<string, { raw: string; bindings: Array<{ local: string; target: string }> }>();
    for (const raw of ls) {
      const t = raw.trim();
      if (!t) continue;
      const ex = extractPythonImportBindings(t);
      if (!ex.ok) return ex;
      const key = t.replace(/\s+/g, " ");
      map.set(key, { raw: t, bindings: ex.bindings });
    }
    return { ok: true, map };
  };
  const bM = parseLines(baseLines);
  const oM = parseLines(hunk.oursLines);
  const tM = parseLines(hunk.theirsLines);
  if (!bM.ok || !oM.ok || !tM.ok) return !oM.ok ? oM : !tM.ok ? tM : bM;
  const res = threeWayKeyedMerge(bM.map, oM.map, tM.map, (a, b) => a.raw === b.raw);
  if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };

  const surrounding = collectSurroundingPythonImportLocals(fileLines, allHunks);
  const boundLocals = new Map<string, string>(); // local -> target
  for (const entry of res.merged.values()) {
    for (const b of entry.bindings) {
      const prevTarget = boundLocals.get(b.local);
      if (prevTarget !== undefined) {
        return { ok: false, reason: "same_key_divergent_value", detail: `duplicate Python local import binding '${b.local}' (${prevTarget} vs ${b.target})` };
      }
      const surrTarget = surrounding.get(b.local);
      if (surrTarget !== undefined && surrTarget !== b.target) {
        return { ok: false, reason: "same_key_divergent_value", detail: `Python local import binding '${b.local}' collides with existing import outside hunk` };
      }
      boundLocals.set(b.local, b.target);
    }
  }
  return { ok: true, mergedLines: [...res.merged.values()].map(v => v.raw), boundLocals: new Set(boundLocals.keys()) };
}

function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

function extractRustUseTree(
  prefix: string[],
  tree: string,
  out: Array<{ local: string; path: string }>,
): { ok: true } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const trimmed = tree.trim();
  if (!trimmed) return { ok: true };
  if (trimmed === "*" || trimmed.endsWith("::*")) {
    return { ok: false, reason: "non_commutative_logic", detail: "Rust glob 'use ...::*' import is non-commutative" };
  }
  const braceIdx = trimmed.indexOf("{");
  if (braceIdx !== -1) {
    if (!trimmed.endsWith("}")) {
      return { ok: false, reason: "non_commutative_logic", detail: `malformed Rust use tree '${trimmed}'` };
    }
    const head = trimmed.slice(0, braceIdx).trim().replace(/::$/, "");
    const inner = trimmed.slice(braceIdx + 1, -1).trim();
    const nextPrefix = head
      ? [...prefix, ...head.split("::").map(x => x.trim()).filter(Boolean)]
      : prefix;
    for (const seg of splitTopLevelCommas(inner)) {
      if (!seg.trim()) continue;
      const sub = extractRustUseTree(nextPrefix, seg, out);
      if (!sub.ok) return sub;
    }
    return { ok: true };
  }

  const asMatch = /^(.+?)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  const pathPart = (asMatch ? asMatch[1]! : trimmed).trim();
  const alias = asMatch ? asMatch[2]! : undefined;
  if (pathPart.includes("*")) {
    return { ok: false, reason: "non_commutative_logic", detail: "Rust glob 'use ...::*' import is non-commutative" };
  }
  const segs = pathPart.split("::").map(x => x.trim()).filter(Boolean);
  if (segs.length === 0 || !segs.every(s => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s))) {
    return { ok: false, reason: "non_commutative_logic", detail: `invalid Rust use path '${trimmed}'` };
  }
  const fullSegs = segs.length === 1 && segs[0] === "self" ? prefix : [...prefix, ...segs];
  if (fullSegs.length === 0) {
    return { ok: false, reason: "non_commutative_logic", detail: `invalid Rust use path '${trimmed}'` };
  }
  const local = alias ?? fullSegs[fullSegs.length - 1]!;
  out.push({ local, path: fullSegs.join("::") });
  return { ok: true };
}

interface RustUseBinding {
  vis: string;
  local: string;
  path: string;
  alias?: string;
}

function extractRustUseBindings(
  stmt: string,
): { ok: true; bindings: RustUseBinding[] } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const t = stmt.trim();
  const m = /^(pub(?:\([^)]*\))?\s+)?use\s+([\s\S]+?)\s*;$/.exec(t);
  if (!m) return { ok: false, reason: "non_commutative_logic", detail: "non-use Rust item inside conflict hunk" };
  const vis = (m[1] ?? "").trim();
  const body = m[2]!.trim();
  if (body.includes("*")) {
    return { ok: false, reason: "non_commutative_logic", detail: "Rust glob 'use ...::*' import is non-commutative" };
  }
  // Check balanced braces
  let depth = 0;
  for (const ch of body) {
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth < 0) return { ok: false, reason: "non_commutative_logic", detail: "unbalanced braces in Rust use item" };
    }
  }
  if (depth !== 0) return { ok: false, reason: "non_commutative_logic", detail: "unbalanced braces in Rust use item" };

  const rawBindings: Array<{ local: string; path: string }> = [];
  const res = extractRustUseTree([], body, rawBindings);
  if (!res.ok) return res;
  const bindings: RustUseBinding[] = rawBindings.map(b => {
    const lastSeg = b.path.split("::").pop() ?? b.local;
    const alias = b.local !== lastSeg ? b.local : undefined;
    return { vis, local: b.local, path: b.path, ...(alias ? { alias } : {}) };
  });
  return { ok: true, bindings };
}

function splitRustStatements(text: string): { ok: true; statements: string[] } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const statements: string[] = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    // Skip line comments
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth < 0) return { ok: false, reason: "non_commutative_logic", detail: "unbalanced braces in Rust use item" };
    }
    cur += ch;
    if (ch === ";" && depth === 0) {
      if (cur.trim()) statements.push(cur.trim());
      cur = "";
    }
  }
  if (cur.trim()) {
    return { ok: false, reason: "non_commutative_logic", detail: "incomplete or non-use Rust item inside conflict hunk" };
  }
  return { ok: true, statements };
}

function braceDelta(lines: string[]): number {
  let d = 0;
  for (const line of lines) {
    const code = line.replace(/\/\/.*$/, "");
    for (const ch of code) {
      if (ch === "{") d++;
      else if (ch === "}") d--;
    }
  }
  return d;
}

function expandRustUseContainer(
  fileLines: string[],
  hunk: ParsedConflictHunk,
): { replaceStart: number; replaceEnd: number; prefixLines: string[]; suffixLines: string[] } {
  let replaceStart = hunk.startLine;
  let replaceEnd = hunk.endLine;

  // Check if preceding lines contain an unclosed `use ... {`
  let openBefore = 0;
  for (let i = hunk.startLine - 1; i >= Math.max(0, hunk.startLine - 30); i--) {
    const code = fileLines[i]!.replace(/\/\/.*$/, "");
    if (/^[<=>]{7}/.test(code)) break;
    for (let k = code.length - 1; k >= 0; k--) {
      if (code[k] === "}") openBefore--;
      else if (code[k] === "{") openBefore++;
    }
    if (openBefore > 0) {
      replaceStart = i;
      if (/^\s*(?:pub(?:\([^)]*\))?\s+)?use\b/.test(code)) break;
    } else if (code.trim().endsWith(";") || code.trim() === "") {
      if (replaceStart === hunk.startLine) break;
    }
  }

  const prefixLines = fileLines.slice(replaceStart, hunk.startLine);
  const prefixDelta = braceDelta(prefixLines);
  const oursNeedClose = prefixDelta + braceDelta(hunk.oursLines);
  const theirsNeedClose = prefixDelta + braceDelta(hunk.theirsLines);
  let neededClose = Math.max(oursNeedClose, theirsNeedClose);

  if (neededClose > 0) {
    for (let i = hunk.endLine + 1; i < Math.min(fileLines.length, hunk.endLine + 30); i++) {
      const code = fileLines[i]!.replace(/\/\/.*$/, "");
      if (/^[<=>]{7}/.test(code)) break;
      neededClose += braceDelta([code]);
      replaceEnd = i;
      if (neededClose <= 0 && code.includes(";")) break;
    }
  }

  const suffixLines = fileLines.slice(hunk.endLine + 1, replaceEnd + 1);
  return { replaceStart, replaceEnd, prefixLines, suffixLines };
}

function collectSurroundingRustUseLocals(
  fileLines: string[],
  hunks: ParsedConflictHunk[],
  excludeRange?: { start: number; end: number },
): Map<string, string> {
  const skipSet = new Set<number>();
  for (const h of hunks) {
    for (let i = h.startLine; i <= h.endLine; i++) skipSet.add(i);
  }
  if (excludeRange) {
    for (let i = excludeRange.start; i <= excludeRange.end; i++) skipSet.add(i);
  }
  const locals = new Map<string, string>();
  let buf = "";
  let depth = 0;
  for (let i = 0; i < fileLines.length; i++) {
    if (skipSet.has(i)) {
      buf = "";
      depth = 0;
      continue;
    }
    const line = fileLines[i]!.replace(/\/\/.*$/, "");
    const t = line.trim();
    if (!buf && !/^(?:pub(?:\([^)]*\))?\s+)?use\s+/.test(t)) continue;
    buf += (buf ? "\n" : "") + line;
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") depth = Math.max(0, depth - 1);
    }
    if (depth === 0 && buf.trim().endsWith(";")) {
      const ex = extractRustUseBindings(buf);
      if (ex.ok) {
        for (const b of ex.bindings) {
          if (b.local !== "_") locals.set(b.local, b.path);
        }
      }
      buf = "";
    }
  }
  return locals;
}

function formatMergedRustUseBindings(
  bindings: RustUseBinding[],
  preferMultiline: boolean,
): string[] {
  // Group bindings by `(vis, parentPrefix)` so grouped `use crate::foo::{ ... };` blocks stay clean and idiomatic
  interface GroupEntry {
    vis: string;
    parent: string;
    items: Array<{ leaf: string; alias?: string; fullPath: string }>;
  }
  const groupOrder: string[] = [];
  const groups = new Map<string, GroupEntry>();
  for (const b of bindings) {
    const segs = b.path.split("::");
    const leaf = segs.pop() ?? b.path;
    const parent = segs.join("::");
    const gKey = `${b.vis}|${parent}`;
    let g = groups.get(gKey);
    if (!g) {
      g = { vis: b.vis, parent, items: [] };
      groups.set(gKey, g);
      groupOrder.push(gKey);
    }
    g.items.push({ leaf, alias: b.alias, fullPath: b.path });
  }

  const outLines: string[] = [];
  for (const gKey of groupOrder) {
    const g = groups.get(gKey)!;
    const visPrefix = g.vis ? `${g.vis} ` : "";
    if (g.items.length === 1 || !g.parent) {
      for (const it of g.items) {
        const asPart = it.alias ? ` as ${it.alias}` : "";
        outLines.push(`${visPrefix}use ${it.fullPath}${asPart};`);
      }
    } else if (preferMultiline) {
      outLines.push(`${visPrefix}use ${g.parent}::{`);
      for (const it of g.items) {
        const asPart = it.alias ? ` as ${it.alias}` : "";
        outLines.push(`    ${it.leaf}${asPart},`);
      }
      outLines.push(`};`);
    } else {
      const inner = g.items.map(it => `${it.leaf}${it.alias ? ` as ${it.alias}` : ""}`).join(", ");
      outLines.push(`${visPrefix}use ${g.parent}::{${inner}};`);
    }
  }
  return outLines;
}

function tryMergeRustUseHunk(
  fileLines: string[],
  allHunks: ParsedConflictHunk[],
  hunk: ParsedConflictHunk,
  baseLines: string[],
  oursLines: string[],
  theirsLines: string[],
): { ok: true; mergedLines: string[]; boundLocals: Set<string>; replaceStart: number; replaceEnd: number } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const { replaceStart, replaceEnd, prefixLines, suffixLines } = expandRustUseContainer(fileLines, hunk);
  const expanded = replaceStart !== hunk.startLine || replaceEnd !== hunk.endLine;

  const parseSide = (sideLines: string[], isBase: boolean): { ok: true; map: Map<string, RustUseBinding>; hasMultilineBrace: boolean } | { ok: false; reason: ConflictFailureReason; detail: string } => {
    const combinedLines = isBase && sideLines.length === 0 && !expanded
      ? []
      : [...prefixLines, ...sideLines, ...suffixLines];
    const text = combinedLines.join("\n").trim();
    if (!text) return { ok: true, map: new Map(), hasMultilineBrace: false };
    const hasMultilineBrace = /\{\s*\n/.test(text);
    const split = splitRustStatements(text);
    if (!split.ok) return split;
    const map = new Map<string, RustUseBinding>();
    for (const stmt of split.statements) {
      const ex = extractRustUseBindings(stmt);
      if (!ex.ok) return ex;
      for (const b of ex.bindings) {
        const key = `${b.vis}|${b.path}|${b.alias ?? ""}`;
        map.set(key, b);
      }
    }
    return { ok: true, map, hasMultilineBrace };
  };

  const bM = parseSide(baseLines, true);
  const oM = parseSide(oursLines, false);
  const tM = parseSide(theirsLines, false);
  if (!bM.ok || !oM.ok || !tM.ok) return !oM.ok ? oM : !tM.ok ? tM : bM;

  const res = threeWayKeyedMerge(bM.map, oM.map, tM.map, (a, b) => a.vis === b.vis && a.path === b.path && a.alias === b.alias);
  if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };

  const surrounding = collectSurroundingRustUseLocals(fileLines, allHunks, { start: replaceStart, end: replaceEnd });
  const boundLocals = new Map<string, string>(); // local -> path
  for (const b of res.merged.values()) {
    if (b.local === "_") continue;
    const prevPath = boundLocals.get(b.local);
    if (prevPath !== undefined && prevPath !== b.path) {
      return { ok: false, reason: "same_key_divergent_value", detail: `duplicate Rust local use binding '${b.local}' (${prevPath} vs ${b.path})` };
    }
    const surrPath = surrounding.get(b.local);
    if (surrPath !== undefined) {
      return { ok: false, reason: "same_key_divergent_value", detail: `Rust local use binding '${b.local}' collides with existing use outside hunk` };
    }
    boundLocals.set(b.local, b.path);
  }

  const preferMultiline = expanded || oM.hasMultilineBrace || tM.hasMultilineBrace;
  const mergedLines = formatMergedRustUseBindings([...res.merged.values()], preferMultiline);
  return { ok: true, mergedLines, boundLocals: new Set(boundLocals.keys()), replaceStart, replaceEnd };
}

function tryMergeGoImportHunk(
  fileLines: string[],
  hunk: ParsedConflictHunk,
  baseLines: string[],
): { ok: true; mergedLines: string[] } | { ok: false; reason: ConflictFailureReason; detail: string } {
  const before = fileLines.slice(Math.max(0, hunk.startLine - 25), hunk.startLine).join("\n");
  const after = fileLines.slice(hunk.endLine + 1, Math.min(fileLines.length, hunk.endLine + 25)).join("\n");
  const inImportBlock = /\bimport\s*\([^)]*$/.test(before) && /^[^(]*\)/.test(after);
  const GO_SPEC_RE = /^(\s*)(?:import\s+)?(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?("[^"\n]+")\s*$/;

  const parse = (ls: string[]) => {
    const byPkg = new Map<string, { alias?: string; pkg: string; raw: string }>();
    for (const raw of ls) {
      if (!raw.trim()) continue;
      if (!inImportBlock && !/^\s*import\s+/.test(raw)) return undefined;
      const m = GO_SPEC_RE.exec(raw);
      if (!m) return undefined;
      const alias = m[2];
      const pkg = m[3]!;
      byPkg.set(pkg, { alias, pkg, raw });
    }
    return byPkg;
  };

  const bM = parse(baseLines);
  const oM = parse(hunk.oursLines);
  const tM = parse(hunk.theirsLines);
  if (!bM || !oM || !tM) return { ok: false, reason: "non_commutative_logic", detail: "non-import Go statement inside conflict hunk" };

  const res = threeWayKeyedMerge(bM, oM, tM, (a, b) => a.alias === b.alias && a.pkg === b.pkg);
  if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail };

  // Also check alias collisions across distinct Go packages
  const seenAliases = new Map<string, string>();
  for (const item of res.merged.values()) {
    if (item.alias && item.alias !== "_" && item.alias !== ".") {
      const prev = seenAliases.get(item.alias);
      if (prev && prev !== item.pkg) {
        return { ok: false, reason: "same_key_divergent_value", detail: `Go import alias '${item.alias}' conflicts between ${prev} and ${item.pkg}` };
      }
      seenAliases.set(item.alias, item.pkg);
    }
  }
  return { ok: true, mergedLines: [...res.merged.values()].map(v => v.raw) };
}

async function validateMergedFileSyntax(
  absPath: string,
  mergedText: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; error?: string }> {
  const ext = extname(absPath).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(mergedText);
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? "invalid JSON" };
    }
  }

  // TypeScript compiler syntax diagnostics check for JS/TS files
  if (JS_TS_EXTS.has(ext)) {
    const ts = loadTypeScript();
    if (ts) {
      const sf = ts.createSourceFile(absPath, mergedText, ts.ScriptTarget.Latest, true);
      const parseDiags = (sf as any).parseDiagnostics as any[] | undefined;
      if (Array.isArray(parseDiags) && parseDiags.length > 0) {
        return { ok: false, error: String(parseDiags[0]?.messageText ?? "TypeScript syntax error") };
      }
    }
  }

  // Tree-sitter syntax validation via `syntax-validation.ts` (`pi-nav`)
  const diags = await resolveCachedSyntaxDiagnostics({ path: absPath, text: mergedText, signal }).catch(() => undefined);
  if (Array.isArray(diags) && diags.length > 0) {
    return { ok: false, error: `Tree-sitter syntax error at line ${diags[0]!.line}: ${diags[0]!.detail ?? diags[0]!.kind}` };
  }
  return { ok: true };
}

async function resolveSingleFileConflict(
  repoRoot: string,
  absPath: string,
  relPath: string,
  apply: boolean,
  signal?: AbortSignal,
): Promise<FileConflictResolution> {
  const rawText = readFileSync(absPath, "utf8");
  const hunks = parseConflictHunks(rawText);
  if (hunks.length === 0) {
    return {
      path: relPath,
      resolvable: false,
      applied: false,
      hunksTotal: 0,
      hunksResolved: 0,
      reason: "no_conflict_markers",
      detail: "No git conflict markers found in file.",
      hunks: [],
    };
  }

  const stage1Text = await readGitStage1Base(repoRoot, relPath);
  const ext = extname(relPath).toLowerCase();
  const baseName = basename(relPath).toLowerCase();

  // 1. `package.json` dependency/script map merge
  if (baseName === "package.json") {
    const pkgRes = resolvePackageJsonConflicts(rawText, hunks, stage1Text);
    if (!pkgRes.ok) {
      return {
        path: relPath,
        resolvable: false,
        applied: false,
        hunksTotal: hunks.length,
        hunksResolved: 0,
        reason: pkgRes.reason,
        detail: pkgRes.detail,
        hunks: pkgRes.outcomes,
      };
    }
    const syntaxCheck = await validateMergedFileSyntax(absPath, pkgRes.mergedText, signal);
    if (!syntaxCheck.ok) {
      return {
        path: relPath,
        resolvable: false,
        applied: false,
        hunksTotal: hunks.length,
        hunksResolved: 0,
        reason: "syntax_validation_failed",
        detail: syntaxCheck.error,
        hunks: pkgRes.outcomes.map(h => ({ ...h, resolvable: false, reason: "syntax_validation_failed", detail: syntaxCheck.error })),
      };
    }
    if (apply) writeFileSync(absPath, pkgRes.mergedText, "utf8");
    return {
      path: relPath,
      resolvable: true,
      applied: apply,
      hunksTotal: hunks.length,
      hunksResolved: hunks.length,
      hunks: pkgRes.outcomes,
      mergedText: pkgRes.mergedText,
    };
  }

  // 2. Source code hunks (TS/JS, Python, Rust, Go)
  const fileLines = rawText.split("\n");
  const stage1Lines = stage1Text !== undefined ? stage1Text.split("\n") : undefined;
  const ts = JS_TS_EXTS.has(ext) ? loadTypeScript() : null;
  const tsSurroundingLocals = ts ? collectTsSurroundingLocalBindings(ts, absPath, fileLines, hunks) : new Set<string>();
  const crossHunkLocals = new Set<string>();

  const outcomes: ConflictHunkOutcome[] = [];
  const mergedSegments: Array<{ lines: string[]; replaceStart: number; replaceEnd: number }> = [];
  let firstFailReason: ConflictFailureReason | undefined;
  let firstFailDetail: string | undefined;

  for (const hunk of hunks) {
    const baseLines = hunk.hasDiff3Base
      ? hunk.baseLines!
      : stage1Lines !== undefined
        ? alignBaseHunkFromStage1(fileLines, hunk, stage1Lines)
        : [];

    let res: {
      ok: true;
      mergedLines: string[];
      containerKind: ConflictHunkOutcome["containerKind"];
      boundLocals?: Set<string>;
      replaceStart?: number;
      replaceEnd?: number;
    } | { ok: false; reason: ConflictFailureReason; detail: string };

    if (JS_TS_EXTS.has(ext) && ts) {
      // First try top-level ES/TS import declarations block
      const topRes = tryMergeTsImportHunk(ts, absPath, baseLines, hunk.oursLines, hunk.theirsLines, tsSurroundingLocals);
      if (topRes.ok) {
        res = { ok: true, mergedLines: topRes.mergedLines, containerKind: "ts_imports", boundLocals: topRes.boundLocals };
      } else if (topRes.reason === "same_key_divergent_value") {
        res = topRes;
      } else {
        // Second try multi-line named import/export `{ ... }` specifier list
        const namedRes = tryMergeTsNamedSpecifierLines(ts, absPath, fileLines, hunks, hunk, baseLines);
        if (namedRes.ok) {
          res = { ok: true, mergedLines: namedRes.mergedLines, containerKind: "ts_named_specifiers", boundLocals: namedRes.boundLocals };
        } else {
          res = namedRes;
        }
      }
    } else if (ext === ".py") {
      const pyRes = tryMergePythonImportHunk(fileLines, hunks, hunk, baseLines);
      res = pyRes.ok ? { ok: true, mergedLines: pyRes.mergedLines, containerKind: "python_imports", boundLocals: pyRes.boundLocals } : pyRes;
    } else if (ext === ".rs") {
      const rsRes = tryMergeRustUseHunk(fileLines, hunks, hunk, baseLines, hunk.oursLines, hunk.theirsLines);
      res = rsRes.ok
        ? {
          ok: true,
          mergedLines: rsRes.mergedLines,
          containerKind: "rust_use",
          boundLocals: rsRes.boundLocals,
          replaceStart: rsRes.replaceStart,
          replaceEnd: rsRes.replaceEnd,
        }
        : rsRes;
    } else if (ext === ".go") {
      const goRes = tryMergeGoImportHunk(fileLines, hunk, baseLines);
      res = goRes.ok ? { ok: true, mergedLines: goRes.mergedLines, containerKind: "go_imports" } : goRes;
    } else {
      res = { ok: false, reason: "unsupported_language", detail: `unsupported conflict file extension '${ext || "none"}'` };
    }

    if (res.ok && res.boundLocals) {
      for (const local of res.boundLocals) {
        if (crossHunkLocals.has(local)) {
          res = { ok: false, reason: "same_key_divergent_value", detail: `duplicate local import binding '${local}' across multiple conflict hunks` };
          break;
        }
      }
      if (res.ok && res.boundLocals) {
        for (const local of res.boundLocals) crossHunkLocals.add(local);
      }
    }

    if (res.ok) {
      mergedSegments.push({
        lines: res.mergedLines,
        replaceStart: res.replaceStart ?? hunk.startLine,
        replaceEnd: res.replaceEnd ?? hunk.endLine,
      });
      outcomes.push({
        index: hunk.index,
        startLine: hunk.startLine + 1,
        endLine: hunk.endLine + 1,
        containerKind: res.containerKind,
        resolvable: true,
      });
    } else {
      mergedSegments.push({ lines: [], replaceStart: hunk.startLine, replaceEnd: hunk.endLine });
      if (!firstFailReason) {
        firstFailReason = res.reason;
        firstFailDetail = res.detail;
      }
      outcomes.push({
        index: hunk.index,
        startLine: hunk.startLine + 1,
        endLine: hunk.endLine + 1,
        resolvable: false,
        reason: res.reason,
        detail: res.detail,
      });
    }
  }

  const resolvedCount = outcomes.filter(o => o.resolvable).length;
  if (resolvedCount < hunks.length) {
    return {
      path: relPath,
      resolvable: false,
      applied: false,
      hunksTotal: hunks.length,
      hunksResolved: resolvedCount,
      reason: firstFailReason ?? "non_commutative_logic",
      detail: firstFailDetail,
      hunks: outcomes,
    };
  }

  // Stitch merged file together (honoring expanded enclosing-container spans for Rust multiline `use`)
  const outLines: string[] = [];
  let cursor = 0;
  for (let idx = 0; idx < mergedSegments.length; idx++) {
    const seg = mergedSegments[idx]!;
    const start = Math.max(cursor, seg.replaceStart);
    for (let i = cursor; i < start; i++) outLines.push(fileLines[i]!);
    outLines.push(...seg.lines);
    cursor = Math.max(cursor, seg.replaceEnd + 1);
  }
  for (let i = cursor; i < fileLines.length; i++) outLines.push(fileLines[i]!);
  const mergedText = outLines.join("\n");

  // Validate syntax on merged file BEFORE writing!
  const syntaxCheck = await validateMergedFileSyntax(absPath, mergedText, signal);
  if (!syntaxCheck.ok) {
    return {
      path: relPath,
      resolvable: false,
      applied: false,
      hunksTotal: hunks.length,
      hunksResolved: 0,
      reason: "syntax_validation_failed",
      detail: syntaxCheck.error,
      hunks: outcomes.map(o => ({ ...o, resolvable: false, reason: "syntax_validation_failed", detail: syntaxCheck.error })),
    };
  }

  if (apply) {
    writeFileSync(absPath, mergedText, "utf8");
  }

  return {
    path: relPath,
    resolvable: true,
    applied: apply,
    hunksTotal: hunks.length,
    hunksResolved: hunks.length,
    hunks: outcomes,
    mergedText,
  };
}

export async function resolveGitConflictsCommutative(params: ResolveConflictParams = {}): Promise<ResolveConflictResult> {
  const cwd = resolve(params.cwd ?? process.cwd());
  const canonCwd = (() => { try { return existsSync(cwd) ? canonicalExistingPath(cwd) : cwd; } catch { return cwd; } })();
  const detectedRoot = detectProjectRoot(canonCwd).root;
  const repoRoot = (() => { try { return existsSync(detectedRoot) ? canonicalExistingPath(detectedRoot) : detectedRoot; } catch { return detectedRoot; } })();
  const apply = params.apply === true;

  const targetFiles: Array<{ absPath: string; relPath: string }> = [];

  if (params.path) {
    const raw = String(params.path).trim();
    if (!raw || raw.includes("\0")) {
      return { ok: false, status: "error", apply, files: [], resolvedCount: 0, unresolvableCount: 0, text: "[git.resolveConflict] invalid path.", error: "invalid path" };
    }
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(canonCwd, raw);
    if (!existsSync(abs)) {
      return { ok: false, status: "error", apply, files: [], resolvedCount: 0, unresolvableCount: 0, text: `[git.resolveConflict] file not found: ${raw}`, error: `file not found: ${raw}` };
    }
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, status: "error", apply, files: [], resolvedCount: 0, unresolvableCount: 0, text: `[git.resolveConflict] refusing symlink or non-regular file: ${raw}`, error: "symlink_refused" };
    }
    const canonAbs = canonicalExistingPath(abs);
    if (!isInsideRoot(repoRoot, canonAbs)) {
      return { ok: false, status: "error", apply, files: [], resolvedCount: 0, unresolvableCount: 0, text: `[git.resolveConflict] path escapes workspace: ${raw}`, error: "path escapes workspace" };
    }
    targetFiles.push({ absPath: canonAbs, relPath: relative(repoRoot, canonAbs).replace(/\\/g, "/") });
  } else {
    const unmerged = await execGit(repoRoot, ["diff", "--name-only", "--diff-filter=U"]);
    if (unmerged.ok) {
      for (const line of unmerged.stdout.split("\n")) {
        const rel = line.trim();
        if (!rel) continue;
        const abs = resolve(repoRoot, rel);
        if (!existsSync(abs)) continue;
        let lst;
        try { lst = lstatSync(abs); } catch { continue; }
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return { ok: false, status: "error", apply, files: [], resolvedCount: 0, unresolvableCount: 0, text: `[git.resolveConflict] refusing symlink or non-regular unmerged path: ${rel}`, error: "symlink_refused" };
        }
        const canonAbs = canonicalExistingPath(abs);
        if (!isInsideRoot(repoRoot, canonAbs)) {
          return { ok: false, status: "error", apply, files: [], resolvedCount: 0, unresolvableCount: 0, text: `[git.resolveConflict] unmerged path escapes workspace: ${rel}`, error: "path escapes workspace" };
        }
        targetFiles.push({ absPath: canonAbs, relPath: relative(repoRoot, canonAbs).replace(/\\/g, "/") });
      }
    }
  }

  if (targetFiles.length === 0) {
    return {
      ok: true,
      status: "no_conflicts",
      apply,
      files: [],
      resolvedCount: 0,
      unresolvableCount: 0,
      text: "[git.resolveConflict] No conflicted files found.",
    };
  }

  const results: FileConflictResolution[] = [];
  for (const tf of targetFiles) {
    results.push(await resolveSingleFileConflict(repoRoot, tf.absPath, tf.relPath, apply, params.signal));
  }

  // Stage cleanly resolved files via `git add -- <resolvedPaths>` when `apply: true` and `stageResolved !== false`
  const shouldStage = apply && params.stageResolved !== false;
  const stagedPaths: string[] = [];
  if (shouldStage) {
    const toStage = results.filter(r => r.resolvable && r.applied).map(r => r.path);
    if (toStage.length > 0) {
      const addRes = await execGit(repoRoot, ["add", "--", ...toStage]);
      if (addRes.ok) {
        const stagedSet = new Set(toStage);
        for (const r of results) {
          if (stagedSet.has(r.path)) {
            r.staged = true;
            stagedPaths.push(r.path);
          }
        }
      }
    }
  }

  const resolvedCount = results.filter(r => r.resolvable).length;
  const unresolvableCount = results.length - resolvedCount;
  const status: ResolveConflictResult["status"] = unresolvableCount === 0 ? "resolved" : "unresolvable";

  const lines = [
    `[git.resolveConflict${apply ? " apply" : " dryRun"}] ${resolvedCount}/${results.length} file(s) cleanly resolvable via 3-way commutative AST merge${stagedPaths.length > 0 ? ` (${stagedPaths.length} staged)` : ""}`,
    ...results.map(r => r.resolvable
      ? `  ✅ ${r.path} (${r.hunksResolved}/${r.hunksTotal} hunk(s) ${r.applied ? (r.staged ? "applied & staged" : "applied") : "resolvable"})`
      : `  ❌ ${r.path} (refused: ${r.reason ?? "unresolvable"}${r.detail ? ` — ${r.detail}` : ""})`),
  ];

  return {
    ok: unresolvableCount === 0,
    status,
    apply,
    ...(stagedPaths.length > 0 ? { stagedPaths } : {}),
    files: results,
    resolvedCount,
    unresolvableCount,
    text: lines.join("\n"),
  };
}
