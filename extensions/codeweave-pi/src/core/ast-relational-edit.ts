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

/** Substitute `$VAR` and `$$$ARGS` captures into a rewrite replacement template, with clean empty-variadic comma trimming. */
function renderRewriteTemplate(template: string, captures: Record<string, PiNavAstCapture>): string {
  const lookup = (name: string): PiNavAstCapture | undefined => {
    if (Object.prototype.hasOwnProperty.call(captures, name)) return captures[name];
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(captures)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };

  // First handle `$$$IDENT` with smart empty-capture comma cleanup
  let out = template.replace(/,\s*\$\$\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, name: string) => {
    const cap = lookup(name);
    if (!cap) return full;
    if (!cap.text.trim()) return "";
    return `, ${cap.text}`;
  });
  out = out.replace(/\$\$\$([A-Za-z_][A-Za-z0-9_]*)\s*,\s*/g, (full, name: string) => {
    const cap = lookup(name);
    if (!cap) return full;
    if (!cap.text.trim()) return "";
    return `${cap.text}, `;
  });
  out = out.replace(/\$\$\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, name: string) => {
    const cap = lookup(name);
    return cap ? cap.text : full;
  });

  // Then substitute single `$IDENT` captures
  out = out.replace(/(?<![A-Za-z0-9_$])\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, name: string) => {
    const cap = lookup(name);
    return cap ? cap.text : full;
  });
  return out;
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

/**
 * Convert UTF-8 byte-span replacements into minimal concrete `REPLACE start..end:` hunks
 * against `beforeNormalized` so unmodified lines (such as same-file residue calls) stay untouched.
 */
function buildMinimalSectionText(
  display: string,
  hash: string,
  beforeNormalized: string,
  afterNormalized: string,
  changedLineSpans: Array<{ startLine: number; endLine: number }>,
  fullRewrite: boolean,
): string {
  const beforeLines = splitLogicalLines(beforeNormalized).lines;
  const afterLines = splitLogicalLines(afterNormalized).lines;

  if (fullRewrite || changedLineSpans.length === 0) {
    const end = Math.max(1, beforeLines.length);
    const body = afterLines.map(l => `+${l}`).join("\n");
    return `[${display}#${hash}]\nREPLACE 1..${end}:\n${body}`;
  }

  // Compute tight non-overlapping line hunks using prefix/suffix or exact before/after per-span alignment
  // When byte replacements changed total line count, fall back to minimal diff hunks across the whole file.
  const lineDelta = afterLines.length - beforeLines.length;
  if (lineDelta === 0) {
    const merged: Array<{ start: number; end: number }> = [];
    const sorted = [...changedLineSpans].sort((a, b) => a.startLine - b.startLine);
    for (const s of sorted) {
      const prev = merged[merged.length - 1];
      if (prev && s.startLine <= prev.end + 1) {
        prev.end = Math.max(prev.end, s.endLine);
      } else {
        merged.push({ start: s.startLine, end: s.endLine });
      }
    }
    const hunks: string[] = [`[${display}#${hash}]`];
    for (const span of merged) {
      const s = Math.max(1, span.start);
      const e = Math.min(beforeLines.length, span.end);
      const body = afterLines.slice(s - 1, e).map(l => `+${l}`).join("\n");
      hunks.push(s === e ? `REPLACE ${s}:\n${body}` : `REPLACE ${s}..${e}:\n${body}`);
    }
    return hunks.join("\n");
  }

  // Multi-line expansion/contraction: emit one tight range covering firstChanged..lastChanged
  let firstDiff = 0;
  while (firstDiff < beforeLines.length && firstDiff < afterLines.length && beforeLines[firstDiff] === afterLines[firstDiff]) {
    firstDiff++;
  }
  let beforeEnd = beforeLines.length - 1;
  let afterEnd = afterLines.length - 1;
  while (beforeEnd >= firstDiff && afterEnd >= firstDiff && beforeLines[beforeEnd] === afterLines[afterEnd]) {
    beforeEnd--;
    afterEnd--;
  }
  const startLine = firstDiff + 1;
  const endLine = Math.max(startLine, beforeEnd + 1);
  const body = afterLines.slice(firstDiff, afterEnd + 1).map(l => `+${l}`).join("\n");
  return `[${display}#${hash}]\nREPLACE ${startLine}..${endLine}:\n${body}`;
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

function applyNonOverlappingByteRewrites(
  normalized: string,
  rewrites: Array<{ startByte: number; endByte: number; replacement: string }>,
): string {
  const buf = Buffer.from(normalized, "utf8");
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
      if (!existsSync(abs) || !statSync(abs).isFile()) return;
      const canon = canonicalExistingPath(abs);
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
      if (!existsSync(ownerAbs)) {
        throw new Error(`Line ${sec.headerLine}: [CALLERS OF ${sec.selector}] owner file does not exist: ${parsed.filePart}`);
      }
      const ownerCanon = canonicalExistingPath(ownerAbs);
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
      const armMatchesByFile = new Map<string, Array<{ startByte: number; endByte: number; startLine: number; endLine: number; replacement: string }>>();

      const recordArmHits = (hits: PiNavAstMatch[], replacementTemplate: string) => {
        for (const hit of hits) {
          const existing = armMatchesByFile.get(hit.file) ?? [];
          const overlaps = existing.some(e => hit.startByte < e.endByte && hit.endByte > e.startByte);
          if (overlaps) continue;
          const rendered = renderRewriteTemplate(replacementTemplate, hit.captures ?? {});
          existing.push({
            startByte: hit.startByte,
            endByte: hit.endByte,
            startLine: hit.startLine,
            endLine: hit.endLine,
            replacement: rendered,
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
        const covered = fileRewrites.some(rw => rw.startByte <= site.startByte && rw.endByte >= site.endByte);
        if (covered) continue;

        const fMeta = fileSources.get(site.path);
        if (!fMeta) continue;
        // Skip CommonJS destructuring import bindings (`const { Sym: alias } = require(...)`)
        // which Tree-sitter `pair_pattern` can otherwise report as non-call `callback pass` identifiers.
        if (site.isCallback) {
          const lineText = fMeta.lines[site.line - 1] ?? "";
          if (/^\s*(?:const|let|var)\s*\{[^}]*\}\s*=\s*require\s*\(/.test(lineText)) {
            continue;
          }
        }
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
        let after = applyNonOverlappingByteRewrites(fMeta.normalized, rewrites);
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
          rewrites.map(r => ({ startLine: r.startLine, endLine: r.endLine })),
          !hasResidueHere && sec.ensureImports.length > 0,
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
      const globArg = hasGlob ? selector : undefined;
      const pathsArg = !hasGlob && absTarget ? absTarget : undefined;

      const matchesByCanon = new Map<string, Array<{ startByte: number; endByte: number; startLine: number; endLine: number; replacement: string }>>();
      const metaByCanon = new Map<string, { display: string; canonicalPath: string; normalized: string; lines: string[]; hash: string; digest: string }>();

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
          let canonFile: string;
          try {
            canonFile = canonicalExistingPath(absFile);
          } catch {
            continue;
          }
          if (!metaByCanon.has(canonFile)) {
            try {
              const raw = readFileSync(canonFile, "utf8");
              const normalized = normalizeToLF(stripBom(raw).text);
              const lines = splitLogicalLines(normalized).lines;
              metaByCanon.set(canonFile, {
                display: displayPath(params.cwd, canonFile),
                canonicalPath: canonFile,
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
          const overlaps = existing.some(e => hit.startByte < e.endByte && hit.endByte > e.startByte);
          if (overlaps) continue;
          const rendered = renderRewriteTemplate(arm.replacement, hit.captures ?? {});
          existing.push({
            startByte: hit.startByte,
            endByte: hit.endByte,
            startLine: hit.startLine,
            endLine: hit.endLine,
            replacement: rendered,
          });
          matchesByCanon.set(canonFile, existing);
        }
      }

      for (const [canonFile, rewrites] of matchesByCanon.entries()) {
        if (rewrites.length === 0) continue;
        const fMeta = metaByCanon.get(canonFile)!;
        let after = applyNonOverlappingByteRewrites(fMeta.normalized, rewrites);
        after = applyEnsureImports(after, sec.ensureImports);
        if (after === fMeta.normalized) continue;

        snapshots.record(fMeta.canonicalPath, fMeta.normalized);
        const rawSectionText = buildMinimalSectionText(
          fMeta.display,
          fMeta.hash,
          fMeta.normalized,
          after,
          rewrites.map(r => ({ startLine: r.startLine, endLine: r.endLine })),
          sec.ensureImports.length > 0,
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
      try {
        const abs = resolve(params.cwd, expandTilde(std.path));
        const canon = canonicalMutationPath(abs);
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
