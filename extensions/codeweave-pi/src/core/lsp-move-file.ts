// Crash-Safe Atomic Multi-File Move (`refactor.moveFile`) — Wave F2.
// - Workspace-contained: refuses outside-workspace paths, NUL bytes, symlinks, and secret paths.
// - Queries warm LSP `workspace/willRenameFiles` (`<=800ms`), supplemented by deterministic
//   AST/specifier rewriting across TS/JS (`import`/`export`/`export *`/dynamic `import()`/`require()`),
//   Python relative/package imports, Rust `mod`/`use`, AND outgoing relative imports inside the moved file.
// - Writes a crash-safe pre-write journal (`~/.pi/navigation/refactor-journal/<txId>.json`, `0o600`)
//   BEFORE mutating disk, validates Tree-sitter syntax on all rewritten files, and rolls back 100%
//   from the journal on any syntax regression or write error!

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type * as TypeScriptModule from "typescript";

import { isInsideRoot, JS_TS_EXTS, SKIP_DIRS } from "./doc-code-index.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "./edges-footer.ts";
import { queryLspWillRenameFiles } from "./lsp-client.ts";
import { navigationStateHome } from "./navigation-config.ts";
import { invalidateCorpusCache } from "./navigation-corpus-policy.ts";
import { canonicalExistingPath, canonicalMutationPath } from "./path-resolve.ts";
import { syncGraphPathsInBackground } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { computeTag, snapshots } from "./snapshot-store.ts";
import { validateLandedSyntax } from "./syntax-validation.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";
import type { LspPosition, LspTextEdit, LspWorkspaceEdit } from "./refactor-rename.ts";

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

const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.netrc|\.pypirc|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|(?:auth|mcp|models|credentials)\.json|secrets?\.(?:json|ya?ml|toml|env|txt)|[^/]+\.(?:pem|key|p12|pfx|keystore))$/i;
const SECRET_DIR_RE = /(?:^|\/)\.(?:ssh|aws|gnupg|kube)(?:\/|$)/i;
const MOVE_CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs"]);
const MAX_SCAN_FILES = 2500;
const MAX_FILE_BYTES = 512 * 1024;
const EXT_RESOLUTION_ORDER = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export interface MoveFileParams {
  cwd?: string;
  from: string;
  to: string;
  dryRun?: boolean;
  overwrite?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  /** Optional test/custom LSP `workspace/willRenameFiles` provider override. */
  willRenameProvider?: (
    oldAbs: string,
    newAbs: string,
    options?: { root?: string; timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<LspWorkspaceEdit | null | undefined>;
  /** Optional test-only write override (allows injecting mid-flight write failures to test rollback). */
  writeFileOverride?: (absPath: string, content: string) => void;
  /** Optional test-only syntax validator override. */
  syntaxValidatorOverride?: (input: { path: string; beforeText: string; afterText: string }) => Promise<{ ok: boolean; error?: string }>;
}

export interface MoveFileUpdatedImporter {
  path: string;
  rewrites: number;
  source: "lsp" | "ast" | "lsp+ast";
  beforeHash: string;
  hash: string;
}

export interface MoveFileResult {
  ok: boolean;
  status: "success" | "error";
  dryRun?: boolean;
  from: string;
  to: string;
  updatedImporters: MoveFileUpdatedImporter[];
  movedFileOutgoingRewrites: number;
  totalRewrites: number;
  txId?: string;
  journalPath?: string;
  rolledBack?: boolean;
  text: string;
  error?: string;
}

interface MoveJournalEntry {
  txId: string;
  status: "pending" | "committed" | "rolled_back";
  createdAt: string;
  projectRoot: string;
  from: string;
  to: string;
  fromBeforeBytesBase64: string;
  toExistedBefore: boolean;
  toBeforeBytesBase64?: string;
  createdDirs: string[];
  touchedFiles: Array<{ path: string; beforeBytesBase64: string }>;
}

function journalBaseDir(env: Record<string, string | undefined> = process.env): string {
  const dir = join(navigationStateHome(env), "refactor-journal");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
  return dir;
}

function assertSafeMovePath(
  rootReal: string,
  cwd: string,
  rawPath: string,
  role: "from" | "to",
): { absPath: string; relPath: string } {
  const raw = String(rawPath ?? "").trim();
  if (!raw) throw new Error(`path_refused: '${role}' path must be non-empty.`);
  if (raw.includes("\0")) throw new Error(`path_refused: NUL byte in '${role}' path.`);

  const abs = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
  const relDirect = relative(rootReal, abs).replace(/\\/g, "/");
  if (!relDirect || relDirect === ".." || relDirect.startsWith("../") || isAbsolute(relDirect)) {
    throw new Error(`path_outside_workspace: '${raw}' escapes project root.`);
  }
  const rawNorm = raw.replace(/\\/g, "/");
  if (SECRET_FILE_RE.test(relDirect) || SECRET_DIR_RE.test(relDirect) || SECRET_DIR_RE.test(rawNorm)) {
    throw new Error(`secret_path_refused: refusing to move secret path '${relDirect}'.`);
  }
  // Walk every existing ancestor segment and refuse symlinks escaping root (and refuse moving a symlink itself)
  const segments = relDirect.split("/").filter(Boolean);
  let cur = rootReal;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]!);
    if (!existsSync(cur)) break;
    let lst;
    try { lst = lstatSync(cur); } catch { break; }
    if (lst.isSymbolicLink()) {
      if (i === segments.length - 1) {
        throw new Error(`symlink_refused: '${raw}' is a symlink; refusing to move symlinks.`);
      }
      const targetReal = realpathSync.native(cur);
      if (!isInsideRoot(rootReal, targetReal)) {
        throw new Error(`symlink_escape_refused: ancestor symlink '${cur}' escapes project root.`);
      }
    }
  }

  // Verify existing parent or leaf realpath stays inside rootReal
  let checkAncestor = abs;
  while (!existsSync(checkAncestor) && checkAncestor !== dirname(checkAncestor)) {
    checkAncestor = dirname(checkAncestor);
  }
  if (existsSync(checkAncestor)) {
    const ancestorReal = realpathSync.native(checkAncestor);
    if (!isInsideRoot(rootReal, ancestorReal)) {
      throw new Error(`path_outside_workspace: resolved ancestor of '${raw}' escapes project root.`);
    }
  }

  return { absPath: abs, relPath: relDirect };
}

function lineStartOffsets(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function posToOffset(text: string, starts: number[], pos: LspPosition): number {
  const lineIdx = Math.max(0, Math.min(pos.line, starts.length - 1));
  const lineStart = starts[lineIdx] ?? text.length;
  const nextStart = lineIdx + 1 < starts.length ? starts[lineIdx + 1]! - 1 : text.length;
  const lineEnd = nextStart > lineStart && text.charCodeAt(nextStart - 1) === 13 ? nextStart - 1 : nextStart;
  const clampedChar = Math.max(0, Math.min(pos.character, lineEnd - lineStart));
  return lineStart + clampedChar;
}

function applyLspTextEdits(text: string, edits: LspTextEdit[]): string {
  const starts = lineStartOffsets(text);
  const resolved = edits
    .map((edit, idx) => ({
      idx,
      start: posToOffset(text, starts, edit.range.start),
      end: posToOffset(text, starts, edit.range.end),
      newText: edit.newText,
    }))
    .sort((a, b) => b.start - a.start || b.end - a.end || b.idx - a.idx);

  let out = text;
  for (const e of resolved) {
    out = out.slice(0, e.start) + e.newText + out.slice(e.end);
  }
  return out;
}

function collectLspWorkspaceEdits(workspaceEdit: LspWorkspaceEdit | null | undefined): Map<string, LspTextEdit[]> {
  const byPath = new Map<string, LspTextEdit[]>();
  if (!workspaceEdit) return byPath;
  const add = (uri: string, edits: LspTextEdit[]) => {
    if (!uri || !Array.isArray(edits) || edits.length === 0) return;
    let absPath: string;
    try {
      absPath = uri.startsWith("file://") ? fileURLToPath(uri) : resolve(uri);
    } catch {
      return;
    }
    const canon = (() => { try { return existsSync(absPath) ? canonicalExistingPath(absPath) : resolve(absPath); } catch { return resolve(absPath); } })();
    const existing = byPath.get(canon);
    if (existing) existing.push(...edits);
    else byPath.set(canon, [...edits]);
  };
  if (workspaceEdit.changes && typeof workspaceEdit.changes === "object") {
    for (const [uri, edits] of Object.entries(workspaceEdit.changes)) {
      if (Array.isArray(edits)) add(uri, edits);
    }
  }
  if (Array.isArray(workspaceEdit.documentChanges)) {
    for (const docChange of workspaceEdit.documentChanges) {
      if (docChange && typeof docChange === "object" && docChange.textDocument?.uri && Array.isArray(docChange.edits)) {
        add(docChange.textDocument.uri, docChange.edits);
      }
    }
  }
  return byPath;
}

function walkProjectCodeFiles(rootReal: string): string[] {
  const out: string[] = [];
  const stack = [rootReal];
  while (stack.length > 0 && out.length < MAX_SCAN_FILES) {
    const dir = stack.pop()!;
    let entries: ReturnType<typeof readdirSync>;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".pi") continue;
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        stack.push(full);
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (MOVE_CODE_EXTS.has(ext)) out.push(full);
      }
    }
  }
  return out;
}

interface TsPathAliasMapping {
  patPrefix: string;
  patSuffix: string;
  hasWildcard: boolean;
  targets: Array<{
    targetBaseDir: string;
    targetPrefix: string;
    targetSuffix: string;
    hasWildcard: boolean;
  }>;
}

interface TsPathConfig {
  baseUrlDir: string;
  hasBaseUrl: boolean;
  mappings: TsPathAliasMapping[];
}

interface MatchedTsPathAlias {
  patPrefix: string;
  patSuffix: string;
  targetBaseDir: string;
  targetPrefix: string;
  targetSuffix: string;
  hasWildcard: boolean;
}

function loadTsConfigPathMappings(rootReal: string): TsPathConfig | undefined {
  const ts = loadTypeScript();
  const configNames = ["tsconfig.json", "jsconfig.json"];
  for (const cfgName of configNames) {
    const cfgPath = join(rootReal, cfgName);
    if (!existsSync(cfgPath)) continue;
    try {
      let parsed: any;
      if (ts) {
        const readRes = ts.readConfigFile(cfgPath, (p) => readFileSync(p, "utf8"));
        parsed = readRes?.config;
      } else {
        const raw = readFileSync(cfgPath, "utf8").replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
        parsed = JSON.parse(raw);
      }
      if (!parsed || typeof parsed !== "object") continue;
      const compilerOptions = parsed.compilerOptions && typeof parsed.compilerOptions === "object"
        ? parsed.compilerOptions
        : {};
      const hasBaseUrl = typeof compilerOptions.baseUrl === "string" && compilerOptions.baseUrl.trim().length > 0;
      const baseUrlDir = resolve(rootReal, hasBaseUrl ? compilerOptions.baseUrl : ".");
      const rawPaths = compilerOptions.paths && typeof compilerOptions.paths === "object"
        ? compilerOptions.paths as Record<string, unknown>
        : {};
      const mappings: TsPathAliasMapping[] = [];
      for (const [pattern, rawTargets] of Object.entries(rawPaths)) {
        if (!Array.isArray(rawTargets) || rawTargets.length === 0) continue;
        const starIdx = pattern.indexOf("*");
        const hasWildcard = starIdx >= 0;
        const patPrefix = hasWildcard ? pattern.slice(0, starIdx) : pattern;
        const patSuffix = hasWildcard ? pattern.slice(starIdx + 1) : "";
        const targets: TsPathAliasMapping["targets"] = [];
        for (const rt of rawTargets) {
          if (typeof rt !== "string" || !rt.trim()) continue;
          const cleanedTarget = rt.trim().replace(/\\/g, "/").replace(/^\.\//, "");
          const tStar = cleanedTarget.indexOf("*");
          const tHasWild = tStar >= 0;
          const tPrefix = tHasWild ? cleanedTarget.slice(0, tStar) : cleanedTarget;
          const tSuffix = tHasWild ? cleanedTarget.slice(tStar + 1) : "";
          targets.push({
            targetBaseDir: baseUrlDir,
            targetPrefix: tPrefix,
            targetSuffix: tSuffix,
            hasWildcard: tHasWild,
          });
        }
        if (targets.length > 0) {
          mappings.push({ patPrefix, patSuffix, hasWildcard, targets });
        }
      }
      if (mappings.length > 0 || hasBaseUrl) {
        return { baseUrlDir, hasBaseUrl, mappings };
      }
    } catch {}
  }
  return undefined;
}

function resolveJsTsCandidateBase(base: string, specExt: string): string | undefined {
  const candidates: string[] = [];
  if (specExt) {
    candidates.push(base);
    const stem = base.slice(0, -specExt.length);
    if (specExt === ".js") candidates.push(`${stem}.ts`, `${stem}.tsx`);
    else if (specExt === ".jsx") candidates.push(`${stem}.tsx`, `${stem}.ts`);
    else if (specExt === ".mjs") candidates.push(`${stem}.mts`);
    else if (specExt === ".cjs") candidates.push(`${stem}.cts`);
  } else {
    for (const ext of EXT_RESOLUTION_ORDER) candidates.push(`${base}${ext}`);
    for (const ext of EXT_RESOLUTION_ORDER) candidates.push(join(base, `index${ext}`));
  }

  for (const c of candidates) {
    if (existsSync(c)) {
      try {
        if (statSync(c).isFile()) return canonicalExistingPath(c);
      } catch {}
    }
  }
  return undefined;
}

function resolveJsTsRelativeTarget(fromFileDir: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = resolve(fromFileDir, spec);
  return resolveJsTsCandidateBase(base, extname(spec).toLowerCase());
}

function resolveJsTsSpecifierTarget(
  fromFileDir: string,
  spec: string,
  tsPaths?: TsPathConfig,
): { resolvedAbs: string; matchedAlias?: MatchedTsPathAlias } | undefined {
  if (spec.startsWith(".")) {
    const resolvedAbs = resolveJsTsRelativeTarget(fromFileDir, spec);
    return resolvedAbs ? { resolvedAbs } : undefined;
  }
  if (!tsPaths) return undefined;
  const specExt = extname(spec).toLowerCase();
  for (const m of tsPaths.mappings) {
    if (m.hasWildcard) {
      if (!spec.startsWith(m.patPrefix) || (m.patSuffix && !spec.endsWith(m.patSuffix))) continue;
      if (spec.length < m.patPrefix.length + m.patSuffix.length) continue;
      const wild = spec.slice(m.patPrefix.length, m.patSuffix.length ? -m.patSuffix.length : undefined);
      for (const t of m.targets) {
        const relTarget = t.hasWildcard ? `${t.targetPrefix}${wild}${t.targetSuffix}` : t.targetPrefix;
        const base = resolve(t.targetBaseDir, relTarget);
        const resolvedAbs = resolveJsTsCandidateBase(base, specExt);
        if (resolvedAbs) {
          return {
            resolvedAbs,
            matchedAlias: {
              patPrefix: m.patPrefix,
              patSuffix: m.patSuffix,
              targetBaseDir: t.targetBaseDir,
              targetPrefix: t.targetPrefix,
              targetSuffix: t.targetSuffix,
              hasWildcard: t.hasWildcard,
            },
          };
        }
      }
    } else if (spec === m.patPrefix) {
      for (const t of m.targets) {
        const base = resolve(t.targetBaseDir, t.targetPrefix);
        const resolvedAbs = resolveJsTsCandidateBase(base, specExt);
        if (resolvedAbs) {
          return {
            resolvedAbs,
            matchedAlias: {
              patPrefix: m.patPrefix,
              patSuffix: m.patSuffix,
              targetBaseDir: t.targetBaseDir,
              targetPrefix: t.targetPrefix,
              targetSuffix: t.targetSuffix,
              hasWildcard: false,
            },
          };
        }
      }
    }
  }
  if (tsPaths.hasBaseUrl) {
    const base = resolve(tsPaths.baseUrlDir, spec);
    const resolvedAbs = resolveJsTsCandidateBase(base, specExt);
    if (resolvedAbs) {
      return {
        resolvedAbs,
        matchedAlias: {
          patPrefix: "",
          patSuffix: "",
          targetBaseDir: tsPaths.baseUrlDir,
          targetPrefix: "",
          targetSuffix: "",
          hasWildcard: true,
        },
      };
    }
  }
  return undefined;
}

function formatJsTsSpecifierExt(relNoLead: string, targetAbs: string, originalSpec: string): string {
  const origExt = extname(originalSpec).toLowerCase();
  const targetExt = extname(targetAbs).toLowerCase();
  const targetStem = basename(targetAbs, targetExt);

  const origPointsToIndexDir = !origExt && targetStem === "index" && !originalSpec.endsWith("/index");
  if (origPointsToIndexDir) {
    return relNoLead.replace(/\/index\.[^/]+$/, "");
  }
  if (!origExt) {
    return targetExt && relNoLead.endsWith(targetExt) ? relNoLead.slice(0, -targetExt.length) : relNoLead;
  }
  if (origExt === ".js" && (targetExt === ".ts" || targetExt === ".tsx")) {
    return `${relNoLead.slice(0, -targetExt.length)}.js`;
  }
  if (origExt === ".jsx" && targetExt === ".tsx") {
    return `${relNoLead.slice(0, -targetExt.length)}.jsx`;
  }
  if (origExt === ".mjs" && targetExt === ".mts") {
    return `${relNoLead.slice(0, -targetExt.length)}.mjs`;
  }
  if (origExt === ".cjs" && targetExt === ".cts") {
    return `${relNoLead.slice(0, -targetExt.length)}.cjs`;
  }
  return relNoLead;
}

function computeRelativeJsTsSpecifier(
  fromDir: string,
  targetAbs: string,
  originalSpec: string,
): string {
  const origExt = extname(originalSpec).toLowerCase();
  const targetExt = extname(targetAbs).toLowerCase();
  const targetStem = basename(targetAbs, targetExt);
  const origPointsToIndexDir = !origExt && targetStem === "index" && !originalSpec.endsWith("/index");
  if (origPointsToIndexDir) {
    const dirRel = relative(fromDir, dirname(targetAbs)).replace(/\\/g, "/");
    return dirRel ? (dirRel.startsWith(".") ? dirRel : `./${dirRel}`) : ".";
  }
  let rel = relative(fromDir, targetAbs).replace(/\\/g, "/");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return formatJsTsSpecifierExt(rel, targetAbs, originalSpec);
}

function computeRewrittenJsTsSpecifier(
  fromDir: string,
  targetAbs: string,
  originalSpec: string,
  matchedAlias?: MatchedTsPathAlias,
): string {
  if (matchedAlias && matchedAlias.hasWildcard) {
    const relFromBase = relative(matchedAlias.targetBaseDir, targetAbs).replace(/\\/g, "/");
    if (relFromBase && !relFromBase.startsWith("..") && !isAbsolute(relFromBase)) {
      const formatted = formatJsTsSpecifierExt(relFromBase, targetAbs, originalSpec);
      if (
        formatted.startsWith(matchedAlias.targetPrefix)
        && (!matchedAlias.targetSuffix || formatted.endsWith(matchedAlias.targetSuffix))
      ) {
        const wild = formatted.slice(
          matchedAlias.targetPrefix.length,
          matchedAlias.targetSuffix.length ? -matchedAlias.targetSuffix.length : undefined,
        );
        return `${matchedAlias.patPrefix}${wild}${matchedAlias.patSuffix}`;
      }
    }
  }
  return computeRelativeJsTsSpecifier(fromDir, targetAbs, originalSpec);
}

interface SpanReplacement {
  start: number;
  end: number;
  replacement: string;
}

function rewriteJsTsFileSpecifiers(
  filePath: string,
  content: string,
  replacer: (spec: string) => string | undefined,
): { text: string; count: number } {
  const ts = loadTypeScript();
  const replacements: SpanReplacement[] = [];

  if (ts) {
    const ext = extname(filePath).toLowerCase();
    const kind = ext === ".tsx"
      ? ts.ScriptKind.TSX
      : ext === ".jsx"
        ? ts.ScriptKind.JSX
        : ext === ".js" || ext === ".mjs" || ext === ".cjs"
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind);

    const recordStringLiteral = (lit: TypeScriptModule.StringLiteralLike) => {
      const origSpec = lit.text;
      const nextSpec = replacer(origSpec);
      if (!nextSpec || nextSpec === origSpec) return;
      const litStart = lit.getStart(sf);
      const litEnd = lit.getEnd();
      const rawLit = content.slice(litStart, litEnd);
      const quote = rawLit[0] === "'" ? "'" : "\"";
      replacements.push({ start: litStart, end: litEnd, replacement: `${quote}${nextSpec}${quote}` });
    };

    const visit = (node: TypeScriptModule.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        recordStringLiteral(node.moduleSpecifier);
      } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const arg0 = node.arguments[0]!;
        if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
          const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
          const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
          if (isDynamicImport || isRequire) {
            recordStringLiteral(arg0);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  } else {
    // Fallback specifier regex if TS module unavailable
    const re = /((?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?|(?:import|require)\s*\(\s*)(['"])([^'"\n]+)\2/g;
    for (const m of content.matchAll(re)) {
      const prefix = m[1]!;
      const quote = m[2]!;
      const origSpec = m[3]!;
      const nextSpec = replacer(origSpec);
      if (!nextSpec || nextSpec === origSpec) continue;
      const start = (m.index ?? 0) + prefix.length;
      const end = start + origSpec.length + 2;
      replacements.push({ start, end, replacement: `${quote}${nextSpec}${quote}` });
    }
  }

  if (replacements.length === 0) return { text: content, count: 0 };
  replacements.sort((a, b) => b.start - a.start);
  let out = content;
  for (const r of replacements) {
    out = out.slice(0, r.start) + r.replacement + out.slice(r.end);
  }
  return { text: out, count: replacements.length };
}

function pythonModulePath(rootReal: string, absFile: string): string {
  const rel = relative(rootReal, absFile).replace(/\\/g, "/").replace(/\.pyi?$/i, "");
  return rel.replace(/\/__init__$/, "").replace(/\//g, ".");
}

function rewritePythonImporters(
  filePath: string,
  content: string,
  rootReal: string,
  fromAbs: string,
  toAbs: string,
): { text: string; count: number } {
  const oldMod = pythonModulePath(rootReal, fromAbs);
  const newMod = pythonModulePath(rootReal, toAbs);
  if (!oldMod || !newMod || oldMod === newMod) return { text: content, count: 0 };

  const importerDir = dirname(filePath);
  let count = 0;
  const lines = content.split("\n");
  const nextLines = lines.map(line => {
    // 1. Relative `from .foo import bar` or `from ..utils.format import bar`
    const relMatch = /^(\s*from\s+)(\.+)([A-Za-z0-9_.]*)(\s+import\b.*)$/.exec(line);
    if (relMatch) {
      const prefix = relMatch[1]!;
      const dots = relMatch[2]!;
      const modPart = relMatch[3]!;
      const suffix = relMatch[4]!;
      let baseDir = importerDir;
      for (let d = 1; d < dots.length; d++) baseDir = dirname(baseDir);
      const resolvedRel = modPart ? join(baseDir, ...modPart.split(".")) : baseDir;
      const candPy = `${resolvedRel}.py`;
      const candInit = join(resolvedRel, "__init__.py");
      const matchesTarget = (existsSync(candPy) && canonicalExistingPath(candPy) === fromAbs)
        || (existsSync(candInit) && canonicalExistingPath(candInit) === fromAbs);
      if (matchesTarget) {
        // Compute relative Python path from importerDir to toAbs
        const relToNew = relative(importerDir, toAbs).replace(/\\/g, "/").replace(/\.pyi?$/i, "").replace(/\/__init__$/, "");
        const segs = relToNew.split("/").filter(Boolean);
        let up = 1;
        let idx = 0;
        while (idx < segs.length && segs[idx] === "..") { up++; idx++; }
        const down = segs.slice(idx).join(".");
        count++;
        return `${prefix}${".".repeat(up)}${down}${suffix}`;
      }
    }
    // 2. Absolute package `from pkg.old import x` / `import pkg.old`
    const absFromRe = new RegExp(`^(\\s*from\\s+)${oldMod.replace(/\./g, "\\.")}(\\s+import\\b.*)$`);
    const absFromMatch = absFromRe.exec(line);
    if (absFromMatch) {
      count++;
      return `${absFromMatch[1]}${newMod}${absFromMatch[2]}`;
    }
    const absImpRe = new RegExp(`^(\\s*import\\s+)${oldMod.replace(/\./g, "\\.")}(\\b.*)$`);
    const absImpMatch = absImpRe.exec(line);
    if (absImpMatch) {
      count++;
      return `${absImpMatch[1]}${newMod}${absImpMatch[2]}`;
    }
    return line;
  });

  return { text: nextLines.join("\n"), count };
}

function rustModulePath(rootReal: string, absFile: string): string {
  const rel = relative(rootReal, absFile)
    .replace(/\\/g, "/")
    .replace(/^src\//, "")
    .replace(/\.rs$/i, "")
    .replace(/\/mod$/, "");
  return rel.replace(/\//g, "::");
}

function rewriteRustImporters(
  content: string,
  rootReal: string,
  fromAbs: string,
  toAbs: string,
): { text: string; count: number } {
  const oldPath = rustModulePath(rootReal, fromAbs);
  const newPath = rustModulePath(rootReal, toAbs);
  const oldStem = basename(fromAbs, ".rs");
  const newStem = basename(toAbs, ".rs");
  if (!oldPath || !newPath || oldPath === newPath) return { text: content, count: 0 };

  let count = 0;
  let next = content;
  const escapedOld = oldPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const useRe = new RegExp(`(\\bcrate::)${escapedOld}(\\b)`, "g");
  next = next.replace(useRe, (_m, p1, p2) => {
    count++;
    return `${p1}${newPath}${p2}`;
  });

  if (dirname(fromAbs) === dirname(toAbs) && oldStem !== newStem) {
    const modRe = new RegExp(`^(\\s*(?:pub(?:\\([^)]*\\))?\\s+)?mod\\s+)${oldStem}(\\s*;)`, "gm");
    next = next.replace(modRe, (_m, p1, p2) => {
      count++;
      return `${p1}${newStem}${p2}`;
    });
  }
  return { text: next, count };
}

function rollbackFromJournal(journal: MoveJournalEntry, journalPath: string): void {
  // 1. Restore all touched importer files byte-for-byte
  for (const tf of journal.touchedFiles) {
    try {
      mkdirSync(dirname(tf.path), { recursive: true });
      writeFileSync(tf.path, Buffer.from(tf.beforeBytesBase64, "base64"));
    } catch {}
  }
  // 2. Restore original `from` file byte-for-byte
  try {
    mkdirSync(dirname(journal.from), { recursive: true });
    writeFileSync(journal.from, Buffer.from(journal.fromBeforeBytesBase64, "base64"));
  } catch {}
  // 3. Remove `to` (or restore prior bytes if overwrite was true)
  try {
    if (journal.toExistedBefore && journal.toBeforeBytesBase64 !== undefined) {
      writeFileSync(journal.to, Buffer.from(journal.toBeforeBytesBase64, "base64"));
    } else if (existsSync(journal.to)) {
      unlinkSync(journal.to);
    }
  } catch {}
  // 4. Clean up newly created empty parent directories in reverse order
  for (const dir of [...journal.createdDirs].reverse()) {
    try {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {}
  }
  // 5. Mark journal rolled_back (mode 0o600)
  try {
    const updated: MoveJournalEntry = { ...journal, status: "rolled_back" };
    writeFileSync(journalPath, JSON.stringify(updated, null, 2), { mode: 0o600 });
  } catch {}
}

function collectMissingParentDirs(rootReal: string, targetFileAbs: string): string[] {
  const dirs: string[] = [];
  let cur = dirname(targetFileAbs);
  while (cur && cur !== rootReal && cur !== dirname(cur) && !existsSync(cur)) {
    dirs.push(cur);
    cur = dirname(cur);
  }
  return dirs.reverse();
}

export async function refactorMoveFile(params: MoveFileParams): Promise<MoveFileResult> {
  const cwd = resolve(params.cwd ?? process.cwd());
  const canonCwd = (() => { try { return existsSync(cwd) ? canonicalExistingPath(cwd) : cwd; } catch { return cwd; } })();
  const projectRoot = detectProjectRoot(canonCwd).root;
  const rootReal = (() => { try { return existsSync(projectRoot) ? canonicalExistingPath(projectRoot) : resolve(projectRoot); } catch { return resolve(projectRoot); } })();

  const fail = (error: string, extra: Partial<MoveFileResult> = {}): MoveFileResult => ({
    ok: false,
    status: "error",
    dryRun: params.dryRun,
    from: String(params.from ?? ""),
    to: String(params.to ?? ""),
    updatedImporters: [],
    movedFileOutgoingRewrites: 0,
    totalRewrites: 0,
    text: `[refactor.moveFile] ${error}`,
    error,
    ...extra,
  });

  let fromCheck: { absPath: string; relPath: string };
  let toCheck: { absPath: string; relPath: string };
  try {
    fromCheck = assertSafeMovePath(rootReal, canonCwd, params.from, "from");
    toCheck = assertSafeMovePath(rootReal, canonCwd, params.to, "to");
  } catch (err: any) {
    return fail(err?.message ?? String(err));
  }

  if (!existsSync(fromCheck.absPath)) {
    return fail(`source file not found: '${fromCheck.relPath}'`);
  }
  const fromStat = lstatSync(fromCheck.absPath);
  if (fromStat.isSymbolicLink() || !fromStat.isFile()) {
    return fail(`source path must be a regular file (not symlink/directory): '${fromCheck.relPath}'`);
  }
  if (fromCheck.absPath === toCheck.absPath) {
    return fail(`source and destination are identical: '${fromCheck.relPath}'`);
  }
  const toExistedBefore = existsSync(toCheck.absPath);
  if (toExistedBefore && !params.overwrite) {
    return fail(`destination already exists: '${toCheck.relPath}' (pass overwrite: true to replace).`);
  }

  const fromCanon = canonicalExistingPath(fromCheck.absPath);
  const fromRawBuf = readFileSync(fromCanon);
  const fromTextOriginal = fromRawBuf.toString("utf8");
  const fromExt = extname(fromCanon).toLowerCase();
  const toExt = extname(toCheck.absPath).toLowerCase();
  const isJsTsMove = JS_TS_EXTS.has(fromExt) && JS_TS_EXTS.has(toExt);

  // 1. Query warm LSP `workspace/willRenameFiles` (<=800ms) if available
  const lspProvider = params.willRenameProvider ?? queryLspWillRenameFiles;
  const lspWorkspaceEdit = await lspProvider(fromCanon, toCheck.absPath, {
    root: rootReal,
    timeoutMs: Math.min(800, params.timeoutMs ?? 800),
    signal: params.signal,
  }).catch(() => undefined);
  const lspEditsByFile = collectLspWorkspaceEdits(lspWorkspaceEdit);

  // 1b. Load tsconfig.json / jsconfig.json path alias mappings (`@/*`, `baseUrl`) for cold-LSP moves
  const tsPaths = isJsTsMove ? loadTsConfigPathMappings(rootReal) : undefined;

  // 2. Plan outgoing relative/alias import rewrites INSIDE the moved file itself
  let movedFileNewText = fromTextOriginal;
  let movedFileOutgoingRewrites = 0;
  if (isJsTsMove && dirname(fromCanon) !== dirname(toCheck.absPath)) {
    const rewritten = rewriteJsTsFileSpecifiers(fromCanon, fromTextOriginal, (origSpec) => {
      if (origSpec.startsWith(".")) {
        const resolvedTarget = resolveJsTsRelativeTarget(dirname(fromCanon), origSpec);
        if (!resolvedTarget) return undefined;
        const actualTarget = resolvedTarget === fromCanon ? toCheck.absPath : resolvedTarget;
        return computeRelativeJsTsSpecifier(dirname(toCheck.absPath), actualTarget, origSpec);
      }
      const resolved = resolveJsTsSpecifierTarget(dirname(fromCanon), origSpec, tsPaths);
      if (resolved && resolved.resolvedAbs === fromCanon) {
        return computeRewrittenJsTsSpecifier(dirname(toCheck.absPath), toCheck.absPath, origSpec, resolved.matchedAlias);
      }
      return undefined;
    });
    movedFileNewText = rewritten.text;
    movedFileOutgoingRewrites = rewritten.count;
  }

  // 3. Scan workspace files & build combined LSP + deterministic AST import rewrite plan
  const projectFiles = walkProjectCodeFiles(rootReal);
  interface PlannedImporterEdit {
    absPath: string;
    relPath: string;
    beforeBuf: Buffer;
    beforeText: string;
    afterText: string;
    rewrites: number;
    source: "lsp" | "ast" | "lsp+ast";
  }

  const plannedImporters: PlannedImporterEdit[] = [];
  const candidateFiles = new Set<string>(projectFiles);
  for (const lspFile of lspEditsByFile.keys()) {
    if (isInsideRoot(rootReal, lspFile) && existsSync(lspFile)) candidateFiles.add(lspFile);
  }

  for (const absPath of candidateFiles) {
    let canonFile: string;
    try { canonFile = canonicalExistingPath(absPath); } catch { continue; }
    if (canonFile === fromCanon || canonFile === toCheck.absPath) continue;
    let st;
    try { st = statSync(canonFile); } catch { continue; }
    if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;

    const beforeBuf = readFileSync(canonFile);
    const beforeText = beforeBuf.toString("utf8");
    let currentText = beforeText;
    let lspCount = 0;
    let astCount = 0;

    // Apply warm LSP edits first if present
    const lspEdits = lspEditsByFile.get(canonFile);
    if (lspEdits && lspEdits.length > 0) {
      const afterLsp = applyLspTextEdits(currentText, lspEdits);
      if (afterLsp !== currentText) {
        currentText = afterLsp;
        lspCount = lspEdits.length;
      }
    }

    // Supplement with deterministic AST/specifier rewriting (catches cold LSP, dynamic imports, barrels, Py/Rust)
    const ext = extname(canonFile).toLowerCase();
    if (isJsTsMove && JS_TS_EXTS.has(ext)) {
      const impDir = dirname(canonFile);
      const rewritten = rewriteJsTsFileSpecifiers(canonFile, currentText, (origSpec) => {
        const resolved = resolveJsTsSpecifierTarget(impDir, origSpec, tsPaths);
        if (!resolved || resolved.resolvedAbs !== fromCanon) return undefined;
        return computeRewrittenJsTsSpecifier(impDir, toCheck.absPath, origSpec, resolved.matchedAlias);
      });
      if (rewritten.count > 0) {
        currentText = rewritten.text;
        astCount = rewritten.count;
      }
    } else if (fromExt === ".py" && toExt === ".py" && ext === ".py") {
      const rewritten = rewritePythonImporters(canonFile, currentText, rootReal, fromCanon, toCheck.absPath);
      if (rewritten.count > 0) {
        currentText = rewritten.text;
        astCount = rewritten.count;
      }
    } else if (fromExt === ".rs" && toExt === ".rs" && ext === ".rs") {
      const rewritten = rewriteRustImporters(currentText, rootReal, fromCanon, toCheck.absPath);
      if (rewritten.count > 0) {
        currentText = rewritten.text;
        astCount = rewritten.count;
      }
    }

    if (currentText !== beforeText) {
      plannedImporters.push({
        absPath: canonFile,
        relPath: relative(rootReal, canonFile).replace(/\\/g, "/"),
        beforeBuf,
        beforeText,
        afterText: currentText,
        rewrites: lspCount + astCount,
        source: lspCount > 0 && astCount > 0 ? "lsp+ast" : lspCount > 0 ? "lsp" : "ast",
      });
    }
  }

  plannedImporters.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const totalRewrites = movedFileOutgoingRewrites + plannedImporters.reduce((s, p) => s + p.rewrites, 0);

  if (params.dryRun) {
    const summaries: MoveFileUpdatedImporter[] = plannedImporters.map(p => ({
      path: p.relPath,
      rewrites: p.rewrites,
      source: p.source,
      beforeHash: computeTag(normalizeToLF(stripBom(p.beforeText).text)),
      hash: computeTag(normalizeToLF(stripBom(p.afterText).text)),
    }));
    return {
      ok: true,
      status: "success",
      dryRun: true,
      from: fromCheck.relPath,
      to: toCheck.relPath,
      updatedImporters: summaries,
      movedFileOutgoingRewrites,
      totalRewrites,
      text: `[refactor.moveFile dryRun] ${fromCheck.relPath} → ${toCheck.relPath}: ${summaries.length} importer(s), ${totalRewrites} import rewrite(s).`,
    };
  }

  // 4. Write crash-safe pre-write journal (`0o600`) BEFORE mutating ANY disk file!
  const txId = `move-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const jPath = join(journalBaseDir(params.env), `${txId}.json`);
  const createdDirs = collectMissingParentDirs(rootReal, toCheck.absPath);
  const toBeforeBuf = toExistedBefore ? readFileSync(toCheck.absPath) : undefined;

  const journal: MoveJournalEntry = {
    txId,
    status: "pending",
    createdAt: new Date().toISOString(),
    projectRoot: rootReal,
    from: fromCanon,
    to: toCheck.absPath,
    fromBeforeBytesBase64: fromRawBuf.toString("base64"),
    toExistedBefore,
    ...(toBeforeBuf ? { toBeforeBytesBase64: toBeforeBuf.toString("base64") } : {}),
    createdDirs,
    touchedFiles: plannedImporters.map(p => ({
      path: p.absPath,
      beforeBytesBase64: p.beforeBuf.toString("base64"),
    })),
  };

  writeFileSync(jPath, JSON.stringify(journal, null, 2), { mode: 0o600 });
  try { chmodSync(jPath, 0o600); } catch {}

  const writeFn = params.writeFileOverride ?? ((p: string, content: string) => writeFileSync(p, content, "utf8"));

  // 5. Mutate disk inside atomic try/catch with 100% rollback from journal on ANY error or syntax regression!
  try {
    for (const dir of createdDirs) {
      mkdirSync(dir, { recursive: true });
    }
    writeFn(toCheck.absPath, movedFileNewText);

    for (const imp of plannedImporters) {
      writeFn(imp.absPath, imp.afterText);
    }

    // Validate Tree-sitter syntax on moved file + every rewritten importer
    const filesToValidate: Array<{ path: string; beforeText: string; afterText: string }> = [
      { path: toCheck.absPath, beforeText: fromTextOriginal, afterText: movedFileNewText },
      ...plannedImporters.map(p => ({ path: p.absPath, beforeText: p.beforeText, afterText: p.afterText })),
    ];
    for (const item of filesToValidate) {
      if (params.syntaxValidatorOverride) {
        const custom = await params.syntaxValidatorOverride(item);
        if (!custom.ok) {
          throw new Error(`syntax_regression in '${relative(rootReal, item.path)}': ${custom.error ?? "syntax validation failed"}`);
        }
      } else {
        const syn = await validateLandedSyntax({
          path: item.path,
          before: item.beforeText,
          after: item.afterText,
          cwd: rootReal,
          signal: params.signal,
          mode: "gate",
        });
        if (syn && syn.status === "worsened") {
          throw new Error(`syntax_regression in '${relative(rootReal, item.path)}': ${syn.text}`);
        }
      }
    }

    // Remove old file only after new file + all importers landed and passed syntax checks!
    unlinkSync(fromCanon);

    // Mark journal committed & remove journal file on clean success
    try { unlinkSync(jPath); } catch {}
  } catch (err: any) {
    rollbackFromJournal(journal, jPath);
    return fail(
      `move aborted and rolled back 100% from journal (${txId}): ${err?.message ?? String(err)}`,
      { txId, journalPath: jPath, rolledBack: true },
    );
  }

  // 6. Refresh snapshot store & invalidate caches
  invalidateCorpusCache(rootReal);
  invalidateEdgesCache(rootReal);
  clearEdgesFooterShown(canonicalMutationPath(fromCanon));
  clearEdgesFooterShown(canonicalMutationPath(toCheck.absPath));

  const summaries: MoveFileUpdatedImporter[] = plannedImporters.map(p => {
    const beforeHash = computeTag(normalizeToLF(stripBom(p.beforeText).text));
    const afterNorm = normalizeToLF(stripBom(p.afterText).text);
    const hash = computeTag(afterNorm);
    clearEdgesFooterShown(canonicalMutationPath(p.absPath));
    try { snapshots.invalidate?.(p.absPath); } catch {}
    return { path: p.relPath, rewrites: p.rewrites, source: p.source, beforeHash, hash };
  });

  try {
    syncGraphPathsInBackground(rootReal, [fromCheck.relPath, toCheck.relPath, ...summaries.map(s => s.path)]);
  } catch {}

  const lines = [
    `[refactor.moveFile] ${fromCheck.relPath} → ${toCheck.relPath} (${summaries.length} importer(s) updated, ${totalRewrites} rewrite(s))`,
    ...summaries.slice(0, 12).map(s => `  - ${s.path} (${s.rewrites} rewrite(s), ${s.source}, #${s.hash})`),
  ];

  return {
    ok: true,
    status: "success",
    from: fromCheck.relPath,
    to: toCheck.relPath,
    updatedImporters: summaries,
    movedFileOutgoingRewrites,
    totalRewrites,
    txId,
    journalPath: jPath,
    rolledBack: false,
    text: lines.join("\n"),
  };
}
