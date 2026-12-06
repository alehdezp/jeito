//! Relational / Structural AST `edit` with Compiler-Style Exhaustiveness & Residue Parking (Stage 2A).
//!
//! Supports:
//! - `[AST <path-or-glob-or-scope>]`
//! - `[CALLERS OF <file::Symbol>]` (or `[CALLERS OF <file:Symbol>]`)
//! - Top-to-bottom `REWRITE: <pattern> => <replacement>` arms (single-line or `-old` / `+new` multiline)
//! - Optional `ENSURE IMPORT: <import statement>`
//! - Optional `ALLOW RESIDUE`
//! - Strict exhaustiveness: any call/JSX/callback site matching 0 `REWRITE:` arms (e.g. `...spread` or
//!   callback pass) refuses atomically (`0` disk writes), parks all cleanly rewritten files into
//!   `ParkedPatchStore` (`patch_draft_N`), seeds `SnapshotStore` `#HASH`es on every residue site, and
//!   returns exact `[path:line#HASH]` excerpts ready for `RESUME patch_draft_N`!

import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import {
  astGrepWithPiNav,
  astShapesWithPiNav,
  type PiNavAstCapture,
  type PiNavAstClassifiedSite,
  type PiNavAstMatch,
} from "./pi-nav-native.ts";
import { collectWorkspaceCodeFiles, graphCallers, parseTargetSpec, resolveEffectiveProjectRoot } from "./graph-primitives.ts";
import { CODE_EDGE_EXTS } from "./edges-footer.ts";
import { canonicalExistingPath, canonicalMutationPath, displayPath, expandTilde } from "./path-resolve.ts";
import { detectProjectRoot } from "./project-root.ts";
import { isSecretWorkspacePath } from "./redaction.ts";
import { computeDigest, computeTag, snapshots } from "./snapshot-store.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";
import {
  parkedPatchStore,
  type ParkedPatchDraft,
  type ParkedPatchFile,
} from "./parked-patch-store.ts";

const AST_SECTION_HEADER_RE = /^\[(AST|CALLERS\s+OF)\s+([^\]\r\n]+)\]\s*$/i;
const STANDARD_SECTION_HEADER_RE = /^\[([^#\]\r\n]+)#([0-9A-Fa-f]{8})\]\s*$/;
const REWRITE_LINE_RE = /^REWRITE\s*:\s*(.*)$/i;
const ENSURE_IMPORT_RE = /^ENSURE\s+IMPORT\s*:\s*(.+)$/i;
const ALLOW_RESIDUE_RE = /^ALLOW\s+RESIDUE\s*$/i;
const ALLOW_PARTIAL_RE = /^ALLOW\s+PARTIAL\s*$/i;

export interface AstRewriteArm {
  pattern: string;
  replacement: string;
  line: number;
}

export interface ParsedAstRelationalSection {
  kind: "ast" | "callers_of";
  selector: string;
  rewrites: AstRewriteArm[];
  ensureImports: string[];
  allowResidue: boolean;
  headerLine: number;
}

export interface AstResidueSite {
  path: string;
  canonicalPath: string;
  hash: string;
  line: number;
  endLine: number;
  kind: string;
  shape: string;
  callText: string;
  excerpt: string;
}

export type AstRelationalExpansionResult =
  | { kind: "none" }
  | {
      kind: "expanded";
      expandedPatch: string;
      rewrittenSites: number;
      rewrittenFiles: number;
    }
  | {
      kind: "residue_parked";
      draft: ParkedPatchDraft;
      residues: AstResidueSite[];
      rewrittenSites: number;
      rewrittenFiles: number;
      text: string;
    };

export function hasAstRelationalSections(patch: string): boolean {
  const lines = patch.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  return lines.some(l => AST_SECTION_HEADER_RE.test(l));
}

/** Split `pattern => replacement` at the first top-level `=>` outside quotes and balanced brackets. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extract local import aliases bound to `symbol` inside a caller file:
 * - JS/TS ES named imports: `import { Sym as localAlias } from "..."`
 * - CommonJS destructuring: `const { Sym: localAlias } = require("...")`
 * - Python imports: `from mod import Sym as local_alias` / `from mod import (Sym as local_alias)`
 * - Rust use aliases: `use crate::mod::Sym as local_alias;` / `use crate::mod::{Sym as local_alias};`
 */
export function extractImportAliasesForSymbol(source: string, symbol: string): string[] {
  const cleanSym = symbol.trim();
  if (!cleanSym) return [];
  const esc = escapeRegExp(cleanSym);
  const aliases = new Set<string>();

  // 1. JS/TS ES named imports (skip `import type { ... }` and `type Sym as Alias`)
  const esImportRe = /\bimport\s+(?!type\b)(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([\s\S]*?)\}\s*from\s*['"`]/g;
  const esSpecRe = new RegExp(`(?:^|,)\\s*(?!type\\s+)${esc}\\s+as\\s+([A-Za-z_$][\\w$]*)\\b`, "g");
  for (const m of source.matchAll(esImportRe)) {
    const body = m[1] ?? "";
    for (const sm of body.matchAll(esSpecRe)) {
      const alias = sm[1]?.trim();
      if (alias && alias !== cleanSym) aliases.add(alias);
    }
  }

  // 2. CommonJS destructuring: `const { Sym: alias } = require(...)`
  const cjsRe = /\{([\s\S]*?)\}\s*=\s*require\s*\(/g;
  const cjsSpecRe = new RegExp(`(?:^|,)\\s*${esc}\\s*:\\s*([A-Za-z_$][\\w$]*)\\b`, "g");
  for (const m of source.matchAll(cjsRe)) {
    const body = m[1] ?? "";
    for (const sm of body.matchAll(cjsSpecRe)) {
      const alias = sm[1]?.trim();
      if (alias && alias !== cleanSym) aliases.add(alias);
    }
  }

  // 3. Python `from ... import Sym as alias` (inline or parenthesized)
  const pyRe = /\bfrom\s+[A-Za-z0-9_.]+\s+import\s+(?:\(([\s\S]*?)\)|([^\r\n;]+))/g;
  const pySpecRe = new RegExp(`\\b${esc}\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*)\\b`, "g");
  for (const m of source.matchAll(pyRe)) {
    const body = m[1] ?? m[2] ?? "";
    for (const sm of body.matchAll(pySpecRe)) {
      const alias = sm[1]?.trim();
      if (alias && alias !== cleanSym) aliases.add(alias);
    }
  }

  // 4. Rust `use ...::Sym as alias;` / `use ...::{..., Sym as alias};`
  const rsUseRe = /\buse\s+([^;]+);/g;
  const rsSpecRe = new RegExp(`(?:::|\\{|,|\\s)${esc}\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*)\\b`, "g");
  for (const m of source.matchAll(rsUseRe)) {
    const body = m[1] ?? "";
    for (const sm of body.matchAll(rsSpecRe)) {
      const alias = sm[1]?.trim();
      if (alias && alias !== cleanSym) aliases.add(alias);
    }
  }

  return [...aliases];
}

function substituteSymbolForAlias(text: string, symbol: string, alias: string): string {
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(symbol)}(?![A-Za-z0-9_$])`, "g");
  return text.replace(re, alias);
}

function splitRewriteRule(raw: string): { pattern: string; replacement: string } | undefined {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < raw.length - 1; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < raw.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && ch === "=" && raw[i + 1] === ">") {
      const lhs = raw.slice(0, i).trim();
      const rhs = raw.slice(i + 2).trim();
      if (lhs && rhs !== undefined) {
        return { pattern: lhs, replacement: rhs };
      }
    }
  }
  return undefined;
}

function parseAstRelationalProgram(patch: string): {
  allowPartial: boolean;
  allowResidueGlobal: boolean;
  standardSections: Array<{ path: string; hash: string; rawText: string }>;
  astSections: ParsedAstRelationalSection[];
} {
  const lines = patch.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let allowPartial = false;
  let allowResidueGlobal = false;
  const standardSections: Array<{ path: string; hash: string; rawText: string }> = [];
  const astSections: ParsedAstRelationalSection[] = [];

  type Mode =
    | { kind: "none" }
    | { kind: "std"; path: string; hash: string; lines: string[] }
    | {
        kind: "ast";
        sec: ParsedAstRelationalSection;
        pendingMultilineRewrite?: { line: number; oldLines: string[]; newLines: string[] };
      };

  let mode: Mode = { kind: "none" };

  const flushPendingRewrite = () => {
    if (mode.kind !== "ast" || !mode.pendingMultilineRewrite) return;
    const pm = mode.pendingMultilineRewrite;
    const pattern = pm.oldLines.join("\n").trim();
    const replacement = pm.newLines.join("\n").trim();
    if (!pattern) {
      throw new Error(`Line ${pm.line}: multiline REWRITE: requires at least one '-' pattern line.`);
    }
    mode.sec.rewrites.push({ pattern, replacement, line: pm.line });
    mode.pendingMultilineRewrite = undefined;
  };

  const flushMode = () => {
    if (mode.kind === "std") {
      standardSections.push({
        path: mode.path,
        hash: mode.hash,
        rawText: mode.lines.join("\n").trimEnd(),
      });
    } else if (mode.kind === "ast") {
      flushPendingRewrite();
      if (mode.sec.rewrites.length === 0) {
        throw new Error(`Line ${mode.sec.headerLine}: [${mode.sec.kind === "callers_of" ? "CALLERS OF" : "AST"} ${mode.sec.selector}] requires at least one REWRITE: arm.`);
      }
      astSections.push(mode.sec);
    }
    mode = { kind: "none" };
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const astHdr = AST_SECTION_HEADER_RE.exec(line);
    if (astHdr) {
      flushMode();
      const kind = /^callers/i.test(astHdr[1]!) ? "callers_of" : "ast";
      mode = {
        kind: "ast",
        sec: {
          kind,
          selector: astHdr[2]!.trim(),
          rewrites: [],
          ensureImports: [],
          allowResidue: false,
          headerLine: i + 1,
        },
      };
      continue;
    }
    const stdHdr = STANDARD_SECTION_HEADER_RE.exec(line);
    if (stdHdr) {
      flushMode();
      mode = {
        kind: "std",
        path: stdHdr[1]!.trim(),
        hash: stdHdr[2]!.toUpperCase(),
        lines: [line],
      };
      continue;
    }

    if (mode.kind === "none") {
      if (!trimmed) continue;
      if (ALLOW_PARTIAL_RE.test(trimmed)) {
        allowPartial = true;
        continue;
      }
      if (ALLOW_RESIDUE_RE.test(trimmed)) {
        allowResidueGlobal = true;
        continue;
      }
      throw new Error(`Line ${i + 1}: unexpected directive outside section header ("${trimmed.slice(0, 80)}").`);
    }

    if (mode.kind === "std") {
      mode.lines.push(line);
      continue;
    }

    // Inside AST / CALLERS OF section
    if (!trimmed) {
      flushPendingRewrite();
      continue;
    }
    if (mode.pendingMultilineRewrite) {
      if (line.startsWith("-")) {
        mode.pendingMultilineRewrite.oldLines.push(line.slice(1));
        continue;
      }
      if (line.startsWith("+")) {
        mode.pendingMultilineRewrite.newLines.push(line.slice(1));
        continue;
      }
      flushPendingRewrite();
    }
    const rw = REWRITE_LINE_RE.exec(trimmed);
    if (rw) {
      const rest = rw[1]!.trim();
      if (!rest) {
        mode.pendingMultilineRewrite = { line: i + 1, oldLines: [], newLines: [] };
      } else {
        const split = splitRewriteRule(rest);
        if (!split) {
          throw new Error(`Line ${i + 1}: REWRITE: expects '<pattern> => <replacement>' (got "${rest.slice(0, 80)}").`);
        }
        mode.sec.rewrites.push({ ...split, line: i + 1 });
      }
      continue;
    }
    const ei = ENSURE_IMPORT_RE.exec(trimmed);
    if (ei?.[1]) {
      mode.sec.ensureImports.push(ei[1].trim());
      continue;
    }
    if (ALLOW_RESIDUE_RE.test(trimmed)) {
      mode.sec.allowResidue = true;
      continue;
    }
    throw new Error(`Line ${i + 1}: unknown directive in AST section ("${trimmed.slice(0, 80)}"). Expected REWRITE:, ENSURE IMPORT:, or ALLOW RESIDUE.`);
  }
  flushMode();
  return { allowPartial, allowResidueGlobal, standardSections, astSections };
}

/** Substitute `$VAR` and `$$$ARGS` captures into a rewrite replacement template in one single pass,
 *  with clean empty-variadic comma trimming and zero double-substitution of `$IDENT` inside captured text. */
export function renderRewriteTemplate(template: string, captures: Record<string, PiNavAstCapture>): string {
  const lookup = (name: string): PiNavAstCapture | undefined => {
    if (Object.prototype.hasOwnProperty.call(captures, name)) return captures[name];
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(captures)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };

  const TOKEN_RE = /\$\$\$([A-Za-z_][A-Za-z0-9_]*)|(?<![A-Za-z0-9_$])\$([A-Za-z_][A-Za-z0-9_]*)/g;
  type Part =
    | { kind: "lit"; text: string }
    | { kind: "cap"; raw: string; isMulti: boolean; cap: PiNavAstCapture | undefined };
  const parts: Part[] = [];
  let lastIdx = 0;
  for (const m of template.matchAll(TOKEN_RE)) {
    const idx = m.index ?? 0;
    if (idx > lastIdx) {
      parts.push({ kind: "lit", text: template.slice(lastIdx, idx) });
    }
    const isMulti = m[1] !== undefined;
    const name = (m[1] ?? m[2])!;
    parts.push({ kind: "cap", raw: m[0], isMulti, cap: lookup(name) });
    lastIdx = idx + m[0].length;
  }
  if (lastIdx < template.length) {
    parts.push({ kind: "lit", text: template.slice(lastIdx) });
  }

  // Resolve captures left-to-right, trimming adjacent literal separator commas on empty `$$$` captures
  // without ever re-scanning substituted capture text.
  const rendered: string[] = [];
  let trimNextLeadingComma = false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.kind === "lit") {
      let txt = p.text;
      if (trimNextLeadingComma) {
        txt = txt.replace(/^\s*,\s*/, "");
        trimNextLeadingComma = false;
      }
      rendered.push(txt);
      continue;
    }
    if (!p.cap) {
      trimNextLeadingComma = false;
      rendered.push(p.raw);
      continue;
    }
    if (p.isMulti && !p.cap.text.trim()) {
      // Prefer trimming a preceding `, ` in the immediately preceding literal segment;
      // otherwise trim a following `, ` in the next literal segment.
      const prevIdx = rendered.length - 1;
      if (prevIdx >= 0 && parts[i - 1]?.kind === "lit" && /,\s*$/.test(rendered[prevIdx]!)) {
        rendered[prevIdx] = rendered[prevIdx]!.replace(/,\s*$/, "");
      } else {
        trimNextLeadingComma = true;
      }
      continue;
    }
    trimNextLeadingComma = false;
    rendered.push(p.cap.text);
  }
  return rendered.join("");
}

function applyEnsureImports(source: string, ensureImports: string[]): string {
  if (ensureImports.length === 0) return source;
  let updated = source;
  for (const rawImport of ensureImports) {
    const imp = rawImport.trim();
    if (!imp) continue;
    if (updated.includes(imp)) continue;
    const lines = updated.split("\n");
    let insertIdx = 0;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i]!.trim();
      if (t.startsWith("import ") || t.startsWith("from ") || t.startsWith("use ")) {
        insertIdx = i + 1;
      } else if (i === 0 && (t.startsWith("#!") || /^['"]use (?:strict|client|server)['"];?$/.test(t))) {
        insertIdx = i + 1;
      } else if (insertIdx > 0 && t !== "" && !t.startsWith("//") && !t.startsWith("#")) {
        break;
      }
    }
    lines.splice(insertIdx, 0, imp);
    updated = lines.join("\n");
  }
  return updated;
}

export interface MinimalLineHunk {
  /** 1-based line number in `beforeLines` where the hunk starts (or insertion point). */
  beforeStart: number;
  /** Number of lines in `beforeLines` replaced/deleted (0 for pure insertion). */
  beforeCount: number;
  /** Replacement/inserted lines (empty for pure deletion). */
  newLines: string[];
}

/**
 * Exact Myers shortest-edit-script line diff producing minimal disjoint hunks.
 * Guarantees unmodified lines (including same-file residue lines between multi-line
 * shrink+expand rewrites) are never touched or overlapped.
 */
export function computeMinimalLineHunks(beforeLines: readonly string[], afterLines: readonly string[]): MinimalLineHunk[] {
  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix++;
  }
  let beforeEnd = beforeLines.length;
  let afterEnd = afterLines.length;
  while (beforeEnd > prefix && afterEnd > prefix && beforeLines[beforeEnd - 1] === afterLines[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }

  const A = beforeLines.slice(prefix, beforeEnd);
  const B = afterLines.slice(prefix, afterEnd);
  const N = A.length;
  const M = B.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [{ beforeStart: prefix + 1, beforeCount: 0, newLines: [...B] }];
  if (M === 0) return [{ beforeStart: prefix + 1, beforeCount: N, newLines: [] }];

  const maxD = Math.min(N + M, 4000);
  const off = maxD + 1;
  const v = new Int32Array(2 * maxD + 3);
  const trace: Int32Array[] = [];
  let foundD = -1;

  outer: for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const goDown = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!);
      let x = goDown ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break outer;
      }
    }
  }

  if (foundD < 0) {
    return [{ beforeStart: prefix + 1, beforeCount: N, newLines: [...B] }];
  }

  // Backtrack edit script from (N, M) to (0, 0)
  type Op = { kind: "eq" | "del" | "ins"; bx: number; ay: number };
  const revOps: Op[] = [];
  let x = N;
  let y = M;
  for (let d = foundD; d >= 1; d--) {
    const snap = trace[d]!;
    const getPrev = (kIdx: number) => snap[kIdx + d + 1]!;
    const k = x - y;
    const goDown = k === -d || (k !== d && getPrev(k - 1) < getPrev(k + 1));
    const prevK = goDown ? k + 1 : k - 1;
    const prevX = getPrev(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      revOps.push({ kind: "eq", bx: x, ay: y });
    }
    if (x === prevX) {
      y--;
      revOps.push({ kind: "ins", bx: x, ay: y });
    } else {
      x--;
      revOps.push({ kind: "del", bx: x, ay: y });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    revOps.push({ kind: "eq", bx: x, ay: y });
  }
  revOps.reverse();

  // Group contiguous non-equal operations into minimal disjoint hunks
  const hunks: MinimalLineHunk[] = [];
  let i = 0;
  while (i < revOps.length) {
    if (revOps[i]!.kind === "eq") {
      i++;
      continue;
    }
    let startBefore = -1;
    let beforeCount = 0;
    const newLines: string[] = [];
    while (i < revOps.length && revOps[i]!.kind !== "eq") {
      const op = revOps[i]!;
      if (startBefore < 0) startBefore = op.bx;
      if (op.kind === "del") {
        beforeCount++;
      } else {
        newLines.push(B[op.ay]!);
      }
      i++;
    }
    hunks.push({
      beforeStart: prefix + Math.max(0, startBefore) + 1,
      beforeCount,
      newLines,
    });
  }
  return hunks;
}

/**
 * Convert before/after normalized text into exact minimal concrete patch hunks
 * (`REPLACE`, `DELETE`, `INSERT AFTER`, `INSERT AT START`) against `beforeNormalized`
 * so unmodified lines (such as same-file residue calls) stay completely untouched.
 */
export function buildMinimalSectionText(
  display: string,
  hash: string,
  beforeNormalized: string,
  afterNormalized: string,
): string {
  const beforeLines = splitLogicalLines(beforeNormalized).lines;
  const afterLines = splitLogicalLines(afterNormalized).lines;

  if (beforeLines.length === 0) {
    const body = afterLines.map(l => `+${l}`).join("\n");
    return `[${display}#${hash}]\nINSERT AT START:\n${body}`;
  }

  const minimalHunks = computeMinimalLineHunks(beforeLines, afterLines);
  if (minimalHunks.length === 0) {
    const end = Math.max(1, beforeLines.length);
    const body = afterLines.map(l => `+${l}`).join("\n");
    return `[${display}#${hash}]\nREPLACE 1..${end}:\n${body}`;
  }

  const out: string[] = [`[${display}#${hash}]`];
  for (const h of minimalHunks) {
    if (h.beforeCount === 0 && h.newLines.length > 0) {
      const body = h.newLines.map(l => `+${l}`).join("\n");
      if (h.beforeStart <= 1) {
        out.push(`INSERT AT START:\n${body}`);
      } else {
        out.push(`INSERT AFTER ${h.beforeStart - 1}:\n${body}`);
      }
    } else if (h.beforeCount > 0 && h.newLines.length === 0) {
      const s = h.beforeStart;
      const e = s + h.beforeCount - 1;
      out.push(s === e ? `DELETE ${s}` : `DELETE ${s}..${e}`);
    } else if (h.beforeCount > 0 && h.newLines.length > 0) {
      const s = h.beforeStart;
      const e = s + h.beforeCount - 1;
      const body = h.newLines.map(l => `+${l}`).join("\n");
      out.push(s === e ? `REPLACE ${s}:\n${body}` : `REPLACE ${s}..${e}:\n${body}`);
    }
  }
  return out.join("\n");
}

function buildNumberedExcerpt(lines: string[], targetLine: number, radius = 3): { excerpt: string; start: number; end: number } {
  const start = Math.max(1, targetLine - radius);
  const end = Math.min(lines.length, targetLine + radius);
  const rows: string[] = [];
  for (let ln = start; ln <= end; ln++) {
    rows.push(`${ln}:${lines[ln - 1] ?? ""}`);
  }
  return { excerpt: rows.join("\n"), start, end };
}

interface AstByteMatch {
  startByte: number;
  endByte: number;
  startLine: number;
  endLine: number;
  replacementTemplate: string;
  captures: Record<string, PiNavAstCapture>;
}

function canRecordNestedMatch(
  existing: ReadonlyArray<{ startByte: number; endByte: number }>,
  startByte: number,
  endByte: number,
): boolean {
  for (const e of existing) {
    // Identical span: earlier REWRITE arm wins.
    if (e.startByte === startByte && e.endByte === endByte) return false;
    // Disjoint spans: always ok.
    if (endByte <= e.startByte || startByte >= e.endByte) continue;
    // Proper nesting (one strictly/weakly contains the other): allowed for bottom-up rewrite!
    const eContainsNew = e.startByte <= startByte && e.endByte >= endByte;
    const newContainsE = startByte <= e.startByte && endByte >= e.endByte;
    if (eContainsNew || newContainsE) continue;
    // Partial crossing overlap: reject.
    return false;
  }
  return true;
}

function spliceChildRewritesIntoRange(
  buf: Buffer,
  rangeStart: number,
  rangeEnd: number,
  children: ReadonlyArray<{ startByte: number; endByte: number; replacement: string }>,
): string {
  const sorted = [...children].sort((a, b) => a.startByte - b.startByte);
  const parts: Buffer[] = [];
  let cursor = rangeStart;
  for (const child of sorted) {
    if (child.startByte < cursor || child.endByte > rangeEnd) continue;
    if (child.startByte > cursor) {
      parts.push(buf.subarray(cursor, child.startByte));
    }
    parts.push(Buffer.from(child.replacement, "utf8"));
    cursor = child.endByte;
  }
  if (cursor < rangeEnd) {
    parts.push(buf.subarray(cursor, rangeEnd));
  }
  return Buffer.concat(parts).toString("utf8");
}

function applyNonOverlappingByteRewritesBuffer(
  buf: Buffer,
  rewrites: ReadonlyArray<{ startByte: number; endByte: number; replacement: string }>,
): string {
  const sorted = [...rewrites].sort((a, b) => b.startByte - a.startByte);
  const parts: Buffer[] = [];
  let cursor = buf.length;
  for (const rw of sorted) {
    if (rw.endByte > cursor || rw.startByte > rw.endByte || rw.startByte < 0) continue;
    if (rw.endByte < cursor) {
      parts.push(buf.subarray(rw.endByte, cursor));
    }
    parts.push(Buffer.from(rw.replacement, "utf8"));
    cursor = rw.startByte;
  }
  if (cursor > 0) {
    parts.push(buf.subarray(0, cursor));
  }
  parts.reverse();
  return Buffer.concat(parts).toString("utf8");
}

/**
 * Apply arbitrarily nested AST matches bottom-up (innermost byte spans first),
 * splicing already-rewritten child spans cleanly into enclosing outer capture ranges.
 */
function applyNestedByteRewrites(
  sourceBuf: Buffer,
  matches: readonly AstByteMatch[],
): string {
  if (matches.length === 0) return sourceBuf.toString("utf8");
  const ordered = [...matches].sort(
    (a, b) => (a.endByte - a.startByte) - (b.endByte - b.startByte) || a.startByte - b.startByte,
  );
  let applied: Array<{ startByte: number; endByte: number; replacement: string }> = [];

  for (const m of ordered) {
    const effectiveCaptures: Record<string, PiNavAstCapture> = {};
    for (const [k, cap] of Object.entries(m.captures)) {
      if (cap.endByte > cap.startByte) {
        const insideCap = applied.filter(
          c => c.startByte >= cap.startByte && c.endByte <= cap.endByte,
        );
        if (insideCap.length > 0) {
          effectiveCaptures[k] = {
            ...cap,
            text: spliceChildRewritesIntoRange(sourceBuf, cap.startByte, cap.endByte, insideCap),
          };
          continue;
        }
      }
      effectiveCaptures[k] = cap;
    }
    const rendered = renderRewriteTemplate(m.replacementTemplate, effectiveCaptures);
    // Outer rewrite subsumes all child rewrites contained within [m.startByte, m.endByte].
    applied = applied.filter(c => !(c.startByte >= m.startByte && c.endByte <= m.endByte));
    applied.push({
      startByte: m.startByte,
      endByte: m.endByte,
      replacement: rendered,
    });
  }

  return applyNonOverlappingByteRewritesBuffer(sourceBuf, applied);
}

async function discoverCallerFilesForSymbol(params: {
  cwd: string;
  targetSpec: string;
  ownerCanonical: string;
  symbol: string;
  signal?: AbortSignal;
}): Promise<Array<{ canonicalPath: string; absolutePath: string; display: string }>> {
  const { cwd, targetSpec, ownerCanonical, symbol, signal } = params;
  const root = resolveEffectiveProjectRoot(cwd, ownerCanonical);
  const byCanon = new Map<string, { canonicalPath: string; absolutePath: string; display: string }>();
  const addPath = (abs: string) => {
    try {
      if (isSecretWorkspacePath(abs)) return;
      if (!existsSync(abs) || !statSync(abs).isFile()) return;
      const canon = canonicalExistingPath(abs);
      if (isSecretWorkspacePath(canon)) return;
      if (canon === ownerCanonical) return;
      if (!byCanon.has(canon)) {
        byCanon.set(canon, {
          canonicalPath: canon,
          absolutePath: canon,
          display: displayPath(cwd, canon),
        });
      }
    } catch {}
  };

  // 1. Structural graph callers (`refs` owner)
  try {
    const gc = await graphCallers(targetSpec, { cwd, limit: 500, signal });
    if (gc?.ok) {
      for (const item of [...gc.items, ...(gc.overflowItems ?? [])]) {
        if (!item.path) continue;
        const abs = isAbsolute(item.path) ? item.path : resolve(cwd, expandTilde(item.path));
        addPath(abs);
      }
    }
  } catch {}

  // 2. Fast literal-prefiltered live workspace union so cold/unsynced repos never miss a caller!
  try {
    const wsFiles = collectWorkspaceCodeFiles(root, 1_500, CODE_EDGE_EXTS, { maxDirs: 500, deadlineMs: 400 }).files;
    for (const abs of wsFiles) {
      if (signal?.aborted) break;
      const canon = (() => { try { return canonicalExistingPath(abs); } catch { return abs; } })();
      if (canon === ownerCanonical || byCanon.has(canon)) continue;
      if (!CODE_EDGE_EXTS.has(extname(abs).toLowerCase())) continue;
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size <= 0 || st.size > 512 * 1024) continue;
        const raw = readFileSync(abs, "utf8");
        if (raw.includes(symbol)) {
          addPath(canon);
        }
      } catch {}
    }
  } catch {}

  return [...byCanon.values()].sort((a, b) => a.display.localeCompare(b.display));
}

export async function expandAstRelationalPatch(params: {
  cwd: string;
  patch: string;
  sessionId: string;
  signal?: AbortSignal;
}): Promise<AstRelationalExpansionResult> {
  if (!hasAstRelationalSections(params.patch)) {
    return { kind: "none" };
  }

  const program = parseAstRelationalProgram(params.patch);
  if (program.astSections.length === 0) {
    return { kind: "none" };
  }

  const projectRoot = detectProjectRoot(params.cwd).root;
  const allowResidueGlobal = program.allowResidueGlobal;

  interface PreparedAstFileRewrite {
    canonicalPath: string;
    absolutePath: string;
    display: string;
    beforeHash: string;
    beforeDigest: string;
    beforeNormalized: string;
    afterNormalized: string;
    rawSectionText: string;
    rewrittenSiteCount: number;
    hasResidueInSameFile: boolean;
  }

  const rewrittenByCanon = new Map<string, PreparedAstFileRewrite>();
  const residues: AstResidueSite[] = [];
  let totalRewrittenSites = 0;

  for (const sec of program.astSections) {
    const allowResidue = allowResidueGlobal || sec.allowResidue;

    if (sec.kind === "callers_of") {
      const parsed = parseTargetSpec(sec.selector);
      if (!parsed.symbol || !parsed.filePart) {
        throw new Error(`Line ${sec.headerLine}: [CALLERS OF ${sec.selector}] must specify '<file>::<Symbol>' (e.g. 'src/pricing.ts::applyDiscount').`);
      }
      const ownerAbs = resolve(params.cwd, expandTilde(parsed.filePart));
      if (isSecretWorkspacePath(parsed.filePart) || isSecretWorkspacePath(ownerAbs)) {
        throw new Error(`Edit refused: cannot target secret/credential file: ${parsed.filePart}`);
      }
      if (!existsSync(ownerAbs)) {
        throw new Error(`Line ${sec.headerLine}: [CALLERS OF ${sec.selector}] owner file does not exist: ${parsed.filePart}`);
      }
      const ownerCanon = canonicalExistingPath(ownerAbs);
      if (isSecretWorkspacePath(ownerCanon)) {
        throw new Error(`Edit refused: cannot target secret/credential file: ${parsed.filePart}`);
      }
      const callerFiles = await discoverCallerFilesForSymbol({
        cwd: params.cwd,
        targetSpec: `${ownerCanon}::${parsed.symbol}`,
        ownerCanonical: ownerCanon,
        symbol: parsed.symbol,
        signal: params.signal,
      });

      if (callerFiles.length === 0) {
        continue;
      }

      const fileSources = new Map<string, { display: string; canonicalPath: string; normalized: string; lines: string[]; hash: string; digest: string; aliases: string[] }>();
      for (const cf of callerFiles) {
        if (isSecretWorkspacePath(cf.display) || isSecretWorkspacePath(cf.canonicalPath)) continue;
        try {
          const raw = readFileSync(cf.canonicalPath, "utf8");
          const normalized = normalizeToLF(stripBom(raw).text);
          const lines = splitLogicalLines(normalized).lines;
          const aliases = extractImportAliasesForSymbol(normalized, parsed.symbol);
          fileSources.set(cf.display, {
            display: cf.display,
            canonicalPath: cf.canonicalPath,
            normalized,
            lines,
            hash: computeTag(normalized),
            digest: computeDigest(normalized),
            aliases,
          });
        } catch {}
      }

      // 1. Classify ALL call/JSX/callback sites (including per-file import aliases!) via native Rust Tree-sitter AST!
      const shapeRes = await astShapesWithPiNav({
        root: projectRoot,
        symbol: parsed.symbol,
        files: [...fileSources.values()].map(f => ({
          path: f.canonicalPath,
          display: f.display,
          text: f.normalized,
          ...(f.aliases.length > 0 ? { localNames: f.aliases } : {}),
        })),
        signal: params.signal,
      });
      const allSites: PiNavAstClassifiedSite[] = Array.isArray(shapeRes?.sites) ? shapeRes.sites : [];

      // 2. Run REWRITE arms top-to-bottom via native Rust 17-language AST matcher
      //    (expanding import-aliased callers cleanly so `disc(100, 10)` rewrites as `disc(...)` without mangling!).
      const suppliedFiles = [...fileSources.values()].map(f => ({
        path: f.display,
        text: f.normalized,
      }));
      const filesByAlias = new Map<string, Array<{ path: string; text: string }>>();
      for (const f of fileSources.values()) {
        for (const alias of f.aliases) {
          const list = filesByAlias.get(alias) ?? [];
          list.push({ path: f.display, text: f.normalized });
          filesByAlias.set(alias, list);
        }
      }
      const armMatchesByFile = new Map<string, AstByteMatch[]>();

      const recordArmHits = (hits: PiNavAstMatch[], replacementTemplate: string) => {
        for (const hit of hits) {
          const existing = armMatchesByFile.get(hit.file) ?? [];
          if (!canRecordNestedMatch(existing, hit.startByte, hit.endByte)) continue;
          existing.push({
            startByte: hit.startByte,
            endByte: hit.endByte,
            startLine: hit.startLine,
            endLine: hit.endLine,
            replacementTemplate,
            captures: hit.captures ?? {},
          });
          armMatchesByFile.set(hit.file, existing);
        }
      };

      for (const arm of sec.rewrites) {
        const res = await astGrepWithPiNav({
          root: projectRoot,
          pattern: arm.pattern,
          suppliedFiles,
          limit: 1_000,
          signal: params.signal,
        });
        const hits: PiNavAstMatch[] = Array.isArray(res?.matches) ? res.matches : [];
        recordArmHits(hits, arm.replacement);

        for (const [alias, aliasFiles] of filesByAlias.entries()) {
          const aliasPattern = substituteSymbolForAlias(arm.pattern, parsed.symbol, alias);
          if (aliasPattern === arm.pattern) continue;
          const aliasReplacement = substituteSymbolForAlias(arm.replacement, parsed.symbol, alias);
          const aliasRes = await astGrepWithPiNav({
            root: projectRoot,
            pattern: aliasPattern,
            suppliedFiles: aliasFiles,
            limit: 1_000,
            signal: params.signal,
          });
          const aliasHits: PiNavAstMatch[] = Array.isArray(aliasRes?.matches) ? aliasRes.matches : [];
          recordArmHits(aliasHits, aliasReplacement);
        }
      }

      // 3. Exhaustiveness check: every site in `allSites` must be covered by a matched REWRITE arm!
      const residueFilesSet = new Set<string>();
      for (const site of allSites) {
        const fileRewrites = armMatchesByFile.get(site.path) ?? [];
        const covered = fileRewrites.some(rw => rw.startByte === site.startByte && rw.endByte === site.endByte);
        if (covered) continue;

        const fMeta = fileSources.get(site.path);
        if (!fMeta) continue;
        residueFilesSet.add(site.path);
        const { excerpt, start, end } = buildNumberedExcerpt(fMeta.lines, site.line, 3);
        // Seed SnapshotStore with exact #HASH & context lines so user can immediately edit residue in RESUME!
        const seenLines: number[] = [];
        for (let ln = start; ln <= end; ln++) seenLines.push(ln);
        snapshots.record(fMeta.canonicalPath, fMeta.normalized, seenLines);
        residues.push({
          path: fMeta.display,
          canonicalPath: fMeta.canonicalPath,
          hash: fMeta.hash,
          line: site.line,
          endLine: site.endLine,
          kind: site.kind,
          shape: site.shape,
          callText: site.callText,
          excerpt,
        });
      }

      // 4. Synthesize concrete rewrites for every file that had >= 1 matched rewrite
      for (const [disp, rewrites] of armMatchesByFile.entries()) {
        if (rewrites.length === 0) continue;
        const fMeta = fileSources.get(disp);
        if (!fMeta) continue;
        let after = applyNestedByteRewrites(Buffer.from(fMeta.normalized, "utf8"), rewrites);
        after = applyEnsureImports(after, sec.ensureImports);
        if (after === fMeta.normalized) continue;

        // Seed SnapshotStore authority on cleanly rewritten file too so concrete applyPatch passes immediately
        snapshots.record(fMeta.canonicalPath, fMeta.normalized);

        const hasResidueHere = residueFilesSet.has(disp);
        const rawSectionText = buildMinimalSectionText(
          fMeta.display,
          fMeta.hash,
          fMeta.normalized,
          after,
        );
        rewrittenByCanon.set(fMeta.canonicalPath, {
          canonicalPath: fMeta.canonicalPath,
          absolutePath: fMeta.canonicalPath,
          display: fMeta.display,
          beforeHash: fMeta.hash,
          beforeDigest: fMeta.digest,
          beforeNormalized: fMeta.normalized,
          afterNormalized: after,
          rawSectionText,
          rewrittenSiteCount: rewrites.length,
          hasResidueInSameFile: hasResidueHere,
        });
        totalRewrittenSites += rewrites.length;
      }

      if (!allowResidue && residues.length > 0) {
        // Continue checking any remaining sections before parking so all residues are reported together
        continue;
      }
    } else {
      // `[AST <path-or-glob-or-scope>]` section
      const selector = sec.selector.trim();
      const hasGlob = /[*?[\]{}!]/.test(selector);
      const absTarget = hasGlob ? undefined : resolve(params.cwd, expandTilde(selector));
      if (!hasGlob && (isSecretWorkspacePath(selector) || (absTarget && isSecretWorkspacePath(absTarget)))) {
        throw new Error(`Edit refused: cannot target secret/credential file: ${selector}`);
      }
      if (!hasGlob && absTarget && existsSync(absTarget)) {
        let canonTarget: string | undefined;
        try { canonTarget = canonicalExistingPath(absTarget); } catch {}
        if (canonTarget && isSecretWorkspacePath(canonTarget)) {
          throw new Error(`Edit refused: cannot target secret/credential file: ${selector}`);
        }
      }
      const globArg = hasGlob ? selector : undefined;
      const pathsArg = !hasGlob && absTarget ? absTarget : undefined;

      const matchesByCanon = new Map<string, AstByteMatch[]>();
      const metaByCanon = new Map<string, { display: string; canonicalPath: string; rawBuf: Buffer; normalized: string; lines: string[]; hash: string; digest: string }>();

      for (const arm of sec.rewrites) {
        const res = await astGrepWithPiNav({
          root: projectRoot,
          pattern: arm.pattern,
          ...(pathsArg ? { paths: pathsArg } : {}),
          ...(globArg ? { glob: globArg } : {}),
          limit: 1_000,
          signal: params.signal,
        });
        const hits: PiNavAstMatch[] = Array.isArray(res?.matches) ? res.matches : [];
        for (const hit of hits) {
          const absFile = isAbsolute(hit.file) ? hit.file : resolve(projectRoot, hit.file);
          if (isSecretWorkspacePath(hit.file) || isSecretWorkspacePath(absFile)) {
            if (!hasGlob) throw new Error(`Edit refused: cannot target secret/credential file: ${hit.file}`);
            continue;
          }
          let canonFile: string;
          try {
            canonFile = canonicalExistingPath(absFile);
          } catch {
            continue;
          }
          if (isSecretWorkspacePath(canonFile)) {
            if (!hasGlob) throw new Error(`Edit refused: cannot target secret/credential file: ${hit.file}`);
            continue;
          }
          if (!metaByCanon.has(canonFile)) {
            try {
              const rawBuf = readFileSync(canonFile);
              const raw = rawBuf.toString("utf8");
              const normalized = normalizeToLF(stripBom(raw).text);
              const lines = splitLogicalLines(normalized).lines;
              metaByCanon.set(canonFile, {
                display: displayPath(params.cwd, canonFile),
                canonicalPath: canonFile,
                rawBuf,
                normalized,
                lines,
                hash: computeTag(normalized),
                digest: computeDigest(normalized),
              });
            } catch {
              continue;
            }
          }
          const existing = matchesByCanon.get(canonFile) ?? [];
          if (!canRecordNestedMatch(existing, hit.startByte, hit.endByte)) continue;
          existing.push({
            startByte: hit.startByte,
            endByte: hit.endByte,
            startLine: hit.startLine,
            endLine: hit.endLine,
            replacementTemplate: arm.replacement,
            captures: hit.captures ?? {},
          });
          matchesByCanon.set(canonFile, existing);
        }
      }

      for (const [canonFile, rewrites] of matchesByCanon.entries()) {
        if (rewrites.length === 0) continue;
        const fMeta = metaByCanon.get(canonFile)!;
        // Slice raw disk UTF-8 Buffer BEFORE stripBom + normalizeToLF so CRLF (`\r\n`) and
        // UTF-8 BOM files never drift byte offsets relative to pi-nav's workspace scan!
        const afterRaw = applyNestedByteRewrites(fMeta.rawBuf, rewrites);
        let after = normalizeToLF(stripBom(afterRaw).text);
        after = applyEnsureImports(after, sec.ensureImports);
        if (after === fMeta.normalized) continue;

        snapshots.record(fMeta.canonicalPath, fMeta.normalized);
        const rawSectionText = buildMinimalSectionText(
          fMeta.display,
          fMeta.hash,
          fMeta.normalized,
          after,
        );
        rewrittenByCanon.set(fMeta.canonicalPath, {
          canonicalPath: fMeta.canonicalPath,
          absolutePath: fMeta.canonicalPath,
          display: fMeta.display,
          beforeHash: fMeta.hash,
          beforeDigest: fMeta.digest,
          beforeNormalized: fMeta.normalized,
          afterNormalized: after,
          rawSectionText,
          rewrittenSiteCount: rewrites.length,
          hasResidueInSameFile: false,
        });
        totalRewrittenSites += rewrites.length;
      }
    }
  }

  // If unhandled residues exist (and not overridden by ALLOW RESIDUE), refuse atomically (0 disk writes)
  // and park all cleanly rewritten files + standard sections in ParkedPatchStore!
  const anyStrictResidue = residues.length > 0 && !allowResidueGlobal && !program.astSections.every(s => s.allowResidue);
  if (anyStrictResidue) {
    const parkedFiles: ParkedPatchFile[] = [];
    for (const std of program.standardSections) {
      const abs = resolve(params.cwd, expandTilde(std.path));
      if (isSecretWorkspacePath(std.path) || isSecretWorkspacePath(abs)) {
        throw new Error(`Edit refused: cannot target secret/credential file: ${std.path}`);
      }
      let canon = abs;
      try { canon = canonicalMutationPath(abs); } catch {}
      if (isSecretWorkspacePath(canon)) {
        throw new Error(`Edit refused: cannot target secret/credential file: ${std.path}`);
      }
      try {
        const raw = existsSync(abs) ? readFileSync(abs, "utf8") : "";
        const norm = normalizeToLF(stripBom(raw).text);
        parkedFiles.push({
          canonicalPath: canon,
          absolutePath: abs,
          display: std.path,
          operation: "edit",
          beforeHash: std.hash,
          beforeDigest: computeDigest(norm),
          afterNormalized: norm,
          rawSectionText: std.rawText,
        });
      } catch {}
    }
    for (const rw of rewrittenByCanon.values()) {
      parkedFiles.push({
        canonicalPath: rw.canonicalPath,
        absolutePath: rw.absolutePath,
        display: rw.display,
        operation: "edit",
        beforeHash: rw.beforeHash,
        beforeDigest: rw.beforeDigest,
        afterNormalized: rw.afterNormalized,
        rawSectionText: rw.rawSectionText,
        ...(rw.hasResidueInSameFile ? { mergeWithOverride: true } : {}),
      });
    }

    const failedPaths = [...new Set(residues.map(r => r.path))];
    const totalSections = parkedFiles.length + failedPaths.filter(p => !parkedFiles.some(f => f.display === p)).length;
    const draft = parkedPatchStore.park({
      sessionId: params.sessionId,
      cwd: params.cwd,
      totalSections: Math.max(totalSections, parkedFiles.length + 1),
      failedPaths,
      files: parkedFiles,
    });

    const firstResidue = residues[0]!;
    const outLines: string[] = [
      `[0 files written · ${parkedFiles.length} cleanly rewritten file${parkedFiles.length === 1 ? "" : "s"} (${totalRewrittenSites} site${totalRewrittenSites === 1 ? "" : "s"}) parked as ${draft.id} · ${residues.length} unhandled residue call site${residues.length === 1 ? "" : "s"}]`,
      "",
      `Exhaustiveness check refused atomic commit: ${residues.length} call site${residues.length === 1 ? "" : "s"} matched 0 REWRITE: arms (pass ALLOW RESIDUE to bypass, or resolve below via RESUME ${draft.id}):`,
    ];
    for (const res of residues) {
      outLines.push("", `[${res.path}:${res.line}#${res.hash}] (${res.shape})`, res.excerpt);
    }
    outLines.push(
      "",
      `Next step (commits all ${parkedFiles.length} parked file(s) + residue fix atomically):`,
      `RESUME ${draft.id}`,
      `[${firstResidue.path}#${firstResidue.hash}]`,
      `REPLACE MATCH:`,
      `-  ...`,
      `+  ...`,
    );

    return {
      kind: "residue_parked",
      draft,
      residues,
      rewrittenSites: totalRewrittenSites,
      rewrittenFiles: rewrittenByCanon.size,
      text: outLines.join("\n"),
    };
  }

  // Zero residues (or ALLOW RESIDUE): emit combined concrete patch ready for atomic applyPatch!
  const parts: string[] = [];
  if (program.allowPartial) parts.push("ALLOW PARTIAL");
  for (const std of program.standardSections) parts.push(std.rawText);
  for (const rw of rewrittenByCanon.values()) parts.push(rw.rawSectionText);

  if (parts.length === 0) {
    throw new Error("AST edit matched 0 sites across the requested scope; no files were modified.");
  }

  return {
    kind: "expanded",
    expandedPatch: parts.join("\n\n"),
    rewrittenSites: totalRewrittenSites,
    rewrittenFiles: rewrittenByCanon.size,
  };
}
