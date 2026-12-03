// Ambient `[Edges]` / `[ADR]` / `[Boundary]` resolver, formatter, and session-dedupe owner.
// Delegates warm code-graph queries to `pi-nav` `graph.sqlite` (`graphQueryWithPiNav`),
// workspace imports to `resolveImportsWithPiNav`, and Markdown/ADR/boundary docs to `doc-code-index.ts`.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  areCompatibleCodeLanguages, CODE_EDGE_EXTS, codeLanguageFamily, directoryScanTier, escapeRegExp,
  extractPrimaryExportedSymbols, findOwningBoundaryDocs, findReverseMarkdownDocs,
  GENERIC_STEMS, getMarkdownDocIndex, HIGH_PRIORITY_CODE_DIRS, invalidateMarkdownDocIndex, isInsideRoot,
  isTestLikePath, isVaultDocPath, JS_TS_EXTS, LOW_PRIORITY_DIRS, PI_NAV_RESOLVE_EXTS, resolveMarkdownDocEdges,
  resolveMarkdownVaultContext, selectorForDocLine, SKIP_DIRS, stripKnownCodeExt, toDisplayRel, VAULT_DOC_EXTS,
  type BrokenCodeRef, type DocAuthorityRole, type IndexedCodeAnchor, type IndexedDocHeading, type IndexedDocLink,
  type IndexedMarkdownDoc, type MarkdownVaultContext, type ReverseDocMatch,
  type VaultBacklinkDetail, type VaultOutgoingDetail,
} from "./doc-code-index.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { callPiNav, graphQueryWithPiNav, resolveImportsWithPiNav, scheduleBackgroundGraphWarmup, type PiNavCaller } from "./pi-nav-native.ts";
import { detectNearestPackageRoot, isUnsafePreparationRoot } from "./project-root.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

export {
  areCompatibleCodeLanguages, CODE_EDGE_EXTS, codeLanguageFamily, directoryScanTier, escapeRegExp,
  extractPrimaryExportedSymbols, findOwningBoundaryDocs, findReverseMarkdownDocs, getMarkdownDocIndex,
  HIGH_PRIORITY_CODE_DIRS, isTestLikePath, isVaultDocPath, JS_TS_EXTS, LOW_PRIORITY_DIRS, PI_NAV_RESOLVE_EXTS,
  resolveImportsWithPiNav, resolveMarkdownVaultContext, selectorForDocLine, toDisplayRel, VAULT_DOC_EXTS,
  type BrokenCodeRef, type DocAuthorityRole, type IndexedCodeAnchor, type IndexedDocHeading, type IndexedDocLink,
  type IndexedMarkdownDoc, type MarkdownVaultContext, type ReverseDocMatch,
  type VaultBacklinkDetail, type VaultOutgoingDetail,
};

export interface GoModuleInfo { modDir: string; modulePath: string; pkgImportPath: string; pkgName: string; }
export interface ReadEdgesData {
  imports: string[]; importers: string[]; totalImporters?: number; test?: string; stories?: string; docs: string[];
  resolvedTypes?: string[]; coupled?: string[]; embeddedBy?: string[]; boundaryDocs?: string[];
  implementers?: string[]; siblingOutlier?: string;
  isMarkdown?: boolean;
  outgoingDocs?: string[]; referencedBy?: string[]; supersededBy?: string[]; docStatus?: string; brokenCodeRefs?: string[]; historicalCodeRefs?: string[];
}
export interface OutgoingImportSymbolSpan { name: string; localName?: string; startLine?: number; endLine?: number; typeOnly?: boolean; }
export interface OutgoingImportItem {
  canonicalPath: string; displayPath: string; specifier: string; line: number; symbols: string[];
  symbolSpans?: OutgoingImportSymbolSpan[];
}
export interface ResolvedLocalTypeDef {
  typeName: string; canonicalPath: string; startLine: number; endLine: number; lines: string[]; priority: number;
}

const INDEX_DIR_STEMS = new Set(["index", "mod", "__init__"]);
const GENERIC_DIRS = new Set(["", ".", "src", "lib", "core", "app", "pkg", "packages", "extensions", "tools"]);
const EDGES_CACHE_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 256;
const JS_SPECIFIER_RE = /(?:(?:import|export)\s+(?:[^'";]*?\s+from\s+)?|require\s*\(\s*|import\s*\(\s*)['"]([^'"\n]+)['"]/g;
export const PRIMITIVE_TYPES = new Set(
  "string number boolean void any unknown never null undefined object int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr float32 float64 byte rune bool error usize isize f32 f64 i32 i64 u8 u16 u32 u64 str String Vec Option Result Box Arc Rc Promise Array Record Map Set Partial Readonly Pick Omit Duration Time".split(" "),
);

const goModuleInfoCache = new Map<string, { at: number; info: GoModuleInfo | undefined }>();
const importerCache = new Map<string, { at: number; importers: string[]; scanned: number; capped: boolean; maxFiles: number }>();
const outgoingImportCache = new Map<string, { mtimeMs: number; at: number; items: OutgoingImportItem[] }>();
const edgesShownBySession = new Map<string, Set<string>>();
const codemodeEdgesShownBySession = new Map<string, Set<string>>();
const boundaryShownBySession = new Map<string, Set<string>>();

function fifoSet<K, V>(map: Map<K, V>, key: K, val: V, max: number): void {
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, val);
}
function getSessionKeySet(map: Map<string, Set<string>>, sessionId: string): Set<string> {
  const key = sessionId || "__default__";
  let set = map.get(key);
  if (!set) { set = new Set<string>(); fifoSet(map, key, set, 32); }
  return set;
}

export function isAmbientEdgesEnabled(): boolean { return process.env.JEITO_AMBIENT_EDGES !== "0"; }
export function hasShownEdgesFooter(sessionId: string, canonicalPath: string, symbolHint?: string): boolean {
  const key = `${canonicalPath}::${symbolHint ?? "*"}`;
  return Boolean(canonicalPath && edgesShownBySession.get(sessionId || "__default__")?.has(key));
}
export function markEdgesFooterShown(sessionId: string, canonicalPath: string, symbolHint?: string): void {
  if (canonicalPath) getSessionKeySet(edgesShownBySession, sessionId).add(`${canonicalPath}::${symbolHint ?? "*"}`);
}
export function hasShownCodemodeEdges(sessionId: string, canonicalPath: string, hash?: string, scopeKey?: string): boolean {
  if (!canonicalPath || !hash) return false;
  return codemodeEdgesShownBySession.get(sessionId || "__default__")?.has(scopeKey ? `${canonicalPath}#${hash}::${scopeKey}` : `${canonicalPath}#${hash}`) ?? false;
}
export function markCodemodeEdgesShown(sessionId: string, canonicalPath: string, hash?: string, scopeKey?: string): void {
  if (canonicalPath && hash) getSessionKeySet(codemodeEdgesShownBySession, sessionId).add(scopeKey ? `${canonicalPath}#${hash}::${scopeKey}` : `${canonicalPath}#${hash}`);
}
export function clearEdgesFooterShown(canonicalPath?: string, sessionId?: string): void {
  if (!canonicalPath && !sessionId) {
    edgesShownBySession.clear(); codemodeEdgesShownBySession.clear();
    boundaryShownBySession.clear();
    return;
  }
  if (sessionId !== undefined) {
    const key = sessionId || "__default__";
    if (!canonicalPath) {
      edgesShownBySession.delete(key); codemodeEdgesShownBySession.delete(key);
      boundaryShownBySession.delete(key);
    } else {
      const ef = edgesShownBySession.get(key);
      if (ef) for (const e of ef) if (e === canonicalPath || e.startsWith(`${canonicalPath}::`)) ef.delete(e);
      const cm = codemodeEdgesShownBySession.get(key);
      if (cm) for (const e of cm) if (e.startsWith(`${canonicalPath}#`)) cm.delete(e);
    }
    return;
  }
  if (canonicalPath) {
    const norm = canonicalPath.replace(/\\/g, "/");
    for (const set of edgesShownBySession.values()) {
      for (const e of set) {
        const eNorm = e.replace(/\\/g, "/");
        if (eNorm === norm || eNorm.startsWith(`${norm}::`)) set.delete(e);
      }
    }
    for (const set of codemodeEdgesShownBySession.values()) for (const e of set) if (e.replace(/\\/g, "/").startsWith(`${norm}#`)) set.delete(e);
  }
}
export function invalidateEdgesCache(pathHint?: string): void {
  invalidateMarkdownDocIndex(pathHint);
  if (!pathHint) { importerCache.clear(); outgoingImportCache.clear(); goModuleInfoCache.clear(); clearEdgesFooterShown(); return; }
  const norm = pathHint.replace(/\\/g, "/");
  for (const cache of [importerCache, outgoingImportCache] as const) {
    for (const key of cache.keys()) if (key.includes(norm) || norm.includes(key.split("\0")[0] ?? "")) cache.delete(key);
  }
}

export function findGoModuleInfo(canonicalPath: string, projectRoot: string): GoModuleInfo | undefined {
  if (extname(canonicalPath).toLowerCase() !== ".go") return undefined;
  const dir = dirname(canonicalPath);
  const cacheKey = `${projectRoot}\0${dir}`;
  const now = Date.now();
  const cached = goModuleInfoCache.get(cacheKey);
  if (cached && now - cached.at <= EDGES_CACHE_TTL_MS) return cached.info;
  let cur = dir;
  let modDir: string | undefined;
  let modulePath = "";
  for (let d = 0; d < 12; d++) {
    const modFile = join(cur, "go.mod");
    if (existsSync(modFile)) {
      modDir = cur;
      try { modulePath = readFileSync(modFile, "utf8").match(/^\s*module\s+([^\s/][^ \t\r\n]*)/m)?.[1]?.trim().replace(/^"|"$/g, "") ?? ""; } catch {}
      break;
    }
    if (cur === projectRoot || dirname(cur) === cur) break;
    cur = dirname(cur);
  }
  let info: GoModuleInfo | undefined;
  if (modDir && modulePath) {
    const relDir = relative(modDir, dir).replace(/\\/g, "/");
    const pkgImportPath = !relDir || relDir === "." ? modulePath : `${modulePath}/${relDir}`;
    let pkgName = pkgImportPath.split("/").pop() ?? "";
    try {
      const m = /^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)/m.exec(readFileSync(canonicalPath, "utf8").slice(0, 2048));
      if (m?.[1]) pkgName = m[1].replace(/_test$/, "");
    } catch {}
    info = { modDir, modulePath, pkgImportPath, pkgName };
  }
  fifoSet(goModuleInfoCache, cacheKey, { at: now, info }, 2_048);
  return info;
}

export function extractGoPackageDirs(source: string, canonicalPath: string, projectRoot: string): Map<string, string> {
  const pkgDirs = new Map<string, string>();
  const goInfo = findGoModuleInfo(canonicalPath, projectRoot);
  if (!goInfo) return pkgDirs;
  for (const m of source.matchAll(/^\s*(?:import\s+)?(?:([A-Za-z_]\w*)\s+)?"([^"\n]+)"/gm)) {
    const imp = m[2]!;
    if (!imp.startsWith(`${goInfo.modulePath}/`)) continue;
    const absDir = join(goInfo.modDir, imp.slice(goInfo.modulePath.length + 1));
    if (existsSync(absDir)) {
      const alias = m[1] || imp.split("/").at(-1)!;
      if (alias && alias !== "_") pkgDirs.set(alias, absDir);
    }
  }
  return pkgDirs;
}

export function findSiblingTestFile(cwd: string, canonicalPath: string, projectRoot: string): string | undefined {
  if (isTestLikePath(canonicalPath)) return undefined;
  const dir = dirname(canonicalPath);
  const ext = extname(canonicalPath).toLowerCase();
  const stem = basename(canonicalPath, extname(canonicalPath));
  if (!stem || GENERIC_STEMS.has(stem.toLowerCase())) return undefined;
  const cands = new Set<string>();
  const add = (p: string) => { if (p !== canonicalPath) cands.add(p); };
  const pkgRoot = detectNearestPackageRoot(canonicalPath, projectRoot);
  const roots = pkgRoot !== projectRoot ? [pkgRoot, projectRoot] : [projectRoot];

  if (JS_TS_EXTS.has(ext)) {
    const suffixes = [...new Set([`.test${ext}`, `.spec${ext}`, ".test.ts", ".test.tsx", ".test.mjs", ".test.js", ".spec.ts", ".spec.tsx", ".spec.mjs", ".spec.js"])];
    for (const suf of suffixes) { add(join(dir, `${stem}${suf}`)); add(join(dir, "__tests__", `${stem}${suf}`)); }
    for (const root of roots) {
      const rel = relative(root, canonicalPath).replace(/\\/g, "/");
      if (!rel || rel.startsWith("../") || isAbsolute(rel)) continue;
      const subDir = dirname(rel.replace(/^src\//, ""));
      for (const td of ["tests", "test", "__tests__"]) {
        for (const suf of suffixes) {
          if (subDir && subDir !== ".") add(join(root, td, subDir, `${stem}${suf}`));
          add(join(root, td, `${stem}${suf}`));
        }
      }
    }
  } else if (ext === ".py" || ext === ".pyi") {
    add(join(dir, `test_${stem}.py`)); add(join(dir, `${stem}_test.py`));
    for (const root of roots) { add(join(root, "tests", `test_${stem}.py`)); add(join(root, "tests", `${stem}_test.py`)); add(join(root, "test", `test_${stem}.py`)); }
  } else if (ext === ".go") {
    add(join(dir, `${stem}_test.go`));
  } else if (ext === ".rs") {
    for (const root of roots) { add(join(root, "tests", `${stem}.rs`)); add(join(root, "tests", `${stem}_test.rs`)); }
  } else {
    for (const suf of [`.test${ext}`, `.spec${ext}`, `_test${ext}`]) add(join(dir, `${stem}${suf}`));
  }
  for (const c of cands) { try { if (existsSync(c)) return toDisplayRel(cwd, c); } catch {} }
  return undefined;
}

const STORY_FILE_RE = /\.stories\.(?:tsx|ts|jsx|js|mdx)$/i;

export function findSiblingStoryFile(cwd: string, canonicalPath: string, projectRoot: string): string | undefined {
  if (isTestLikePath(canonicalPath) || STORY_FILE_RE.test(canonicalPath)) return undefined;
  const ext = extname(canonicalPath).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return undefined;
  const dir = dirname(canonicalPath);
  const stem = basename(canonicalPath, extname(canonicalPath));
  const isGenericIndex = Boolean(stem && GENERIC_STEMS.has(stem.toLowerCase()));
  const dirStem = basename(dir);
  const candidateStems = isGenericIndex
    ? [...new Set([stem, ...(dirStem && !GENERIC_STEMS.has(dirStem.toLowerCase()) ? [dirStem] : [])])]
    : stem ? [stem] : [];
  if (candidateStems.length === 0) return undefined;
  const suffixes = [...new Set([`.stories${ext}`, ".stories.tsx", ".stories.ts", ".stories.jsx", ".stories.js", ".stories.mdx"])];
  const cands = new Set<string>();
  const add = (p: string) => { if (p !== canonicalPath) cands.add(p); };
  for (const s of candidateStems) {
    for (const suf of suffixes) {
      add(join(dir, `${s}${suf}`));
      add(join(dir, "__stories__", `${s}${suf}`));
      add(join(dir, "stories", `${s}${suf}`));
    }
  }
  const pkgRoot = detectNearestPackageRoot(canonicalPath, projectRoot);
  const roots = pkgRoot !== projectRoot ? [pkgRoot, projectRoot] : [projectRoot];
  for (const root of roots) {
    const rel = relative(root, canonicalPath).replace(/\\/g, "/");
    if (!rel || rel.startsWith("../") || isAbsolute(rel)) continue;
    const subDir = dirname(rel.replace(/^src\//, ""));
    for (const sd of ["stories", "__stories__"]) {
      for (const s of candidateStems) {
        if (GENERIC_STEMS.has(s.toLowerCase())) continue;
        for (const suf of suffixes) {
          if (subDir && subDir !== ".") add(join(root, sd, subDir, `${s}${suf}`));
          add(join(root, sd, `${s}${suf}`));
        }
      }
    }
  }
  for (const c of cands) { try { if (existsSync(c)) return toDisplayRel(cwd, c); } catch {} }
  return undefined;
}
function walkPriorityCodeFiles(
  seedDirs: string[], scanRoot: string, limits: { deadlineMs: number; maxFiles: number },
  onFile: (full: string, dir: string, name: string) => boolean,
): { scanned: number; capped: boolean } {
  const start = performance.now();
  const visited = new Set<string>();
  const queues: [Array<{ dir: string; tier: 0 | 1 | 2 }>, Array<{ dir: string; tier: 0 | 1 | 2 }>, Array<{ dir: string; tier: 0 | 1 | 2 }>] = [[], [], []];
  const enqueue = (dir: string, tier: 0 | 1 | 2) => { if (!visited.has(dir)) { visited.add(dir); queues[tier].push({ dir, tier }); } };
  for (const d of seedDirs) enqueue(d, 0);
  let scanned = 0;
  let capped = false;
  const hitLimit = () => scanned >= limits.maxFiles || (scanned > 0 && (performance.now() - start) >= limits.deadlineMs);
  while (queues[0].length > 0 || queues[1].length > 0 || queues[2].length > 0) {
    if (hitLimit()) { capped = true; break; }
    const { dir, tier } = (queues[0].shift() ?? queues[1].shift() ?? queues[2].shift())!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) { enqueue(full, directoryScanTier(ent.name, dir === scanRoot ? 1 : tier)); continue; }
      if (!ent.isFile()) continue;
      if (hitLimit()) { capped = true; break; }
      if (onFile(full, dir, ent.name)) scanned++;
    }
    if (capped) break;
  }
  return { scanned, capped };
}

function sortNonTestsFirst(cwd: string, fullPaths: string[], excludeCanonical?: string): string[] {
  const excl = excludeCanonical ? resolve(excludeCanonical) : undefined;
  const prod: string[] = [];
  const tests: string[] = [];
  for (const full of fullPaths) {
    if (excl && resolve(full) === excl) continue;
    const rel = toDisplayRel(cwd, full);
    (isTestLikePath(rel) ? tests : prod).push(rel);
  }
  return [...prod.sort(), ...tests.sort()];
}

/** Pure direct-importer header check shared by `findDirectImportersWithStats` and `proof-carrying-negatives`. */
export function matchesDirectImporterHeader(params: {
  canonicalPath: string;
  projectRoot: string;
  candPath: string;
  header: string;
  targetSymbol?: string;
}): boolean {
  const { canonicalPath, projectRoot, candPath, header, targetSymbol } = params;
  const ext = extname(canonicalPath).toLowerCase();
  if (!CODE_EDGE_EXTS.has(ext)) return false;
  const candExt = extname(candPath).toLowerCase();
  if (!CODE_EDGE_EXTS.has(candExt) || !areCompatibleCodeLanguages(canonicalPath, candPath)) return false;
  const isGo = ext === ".go";
  const goInfo = isGo ? findGoModuleInfo(canonicalPath, projectRoot) : undefined;
  const rawStem = basename(canonicalPath, extname(canonicalPath));
  const isIndexTarget = INDEX_DIR_STEMS.has(rawStem.toLowerCase());
  const parentName = basename(dirname(canonicalPath));
  const token = isGo ? (goInfo?.pkgImportPath ?? parentName) : (isIndexTarget ? parentName : rawStem);
  if (!token || token.length < 2 || (!isGo && isIndexTarget && GENERIC_DIRS.has(token.toLowerCase()))) return false;
  const targetDir = dirname(canonicalPath);
  const dir = dirname(candPath);
  if (isGo && dir === targetDir) {
    const goSymbols = targetSymbol
      ? [targetSymbol, ...extractPrimaryExportedSymbols(canonicalPath)]
      : extractPrimaryExportedSymbols(canonicalPath);
    if (goSymbols.some(sym => sym && new RegExp(`(?<![.\\w])${escapeRegExp(sym)}\\b`).test(header))) return true;
  }
  if (ext === ".rs" && (rawStem === "lib" || rawStem === "main")) {
    const rsSymbols = targetSymbol
      ? [targetSymbol, ...extractPrimaryExportedSymbols(canonicalPath)]
      : extractPrimaryExportedSymbols(canonicalPath);
    if (
      rsSymbols.some(sym =>
        sym && new RegExp(`(?:^|\\n)\\s*(?:pub(?:\\([^)]*\\))?\\s+)?use\\s+crate::(?:\\{[^}\\n]*\\b${escapeRegExp(sym)}\\b|${escapeRegExp(sym)}\\b)`).test(header),
      )
    ) {
      return true;
    }
    if (/(?:^|\n)\s*(?:pub(?:\([^)]*\))?\s+)?use\s+crate::\*/.test(header)) {
      return true;
    }
  }
  if (!header.includes(token)) return false;
  const escaped = escapeRegExp(token);
  if (JS_TS_EXTS.has(candExt)) {
    const targetNoExt = stripKnownCodeExt(canonicalPath);
    const targetDirNoSlash = targetDir.replace(/\/+$/, "");
    JS_SPECIFIER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = JS_SPECIFIER_RE.exec(header)) !== null) {
      const spec = m[1]!;
      if (!spec.includes(token)) continue;
      if (spec.startsWith(".")) {
        const resolved = resolve(dir, spec);
        if (stripKnownCodeExt(resolved) === targetNoExt || (isIndexTarget && resolved.replace(/\/+$/, "") === targetDirNoSlash)) {
          return true;
        }
      } else if (new RegExp(`(?:^|/)${escaped}(?:\\.[a-z0-9]+)?$`).test(spec)) {
        return true;
      }
    }
    return false;
  }
  const nonJsRe = isGo
    ? new RegExp(`"${escaped}"`)
    : new RegExp(`(?:^|\\n)\\s*(?:from\\s+[\\w.]*\\b${escaped}\\b[^\\n]*import|import\\s+[^\\n]*\\b${escaped}\\b|use\\s+[^\\n;]*::${escaped}\\b|mod\\s+${escaped}\\b|#include\\s+["<][^">\\n]*${escaped}[^">\\n]*[">]|"[^"\\n]*\\/${escaped}")`);
  return nonJsRe.test(header);
}

export function findDirectImportersWithStats(
  cwd: string, canonicalPath: string, projectRoot: string,
  options: { deadlineMs?: number; maxFiles?: number; excludeCanonical?: string } = {},
): DirectImportersScanResult {
  const ext = extname(canonicalPath).toLowerCase();
  if (!CODE_EDGE_EXTS.has(ext)) return { importers: [], scanned: 0, capped: false };
  const isGo = ext === ".go";
  const goInfo = isGo ? findGoModuleInfo(canonicalPath, projectRoot) : undefined;
  const rawStem = basename(canonicalPath, extname(canonicalPath));
  const isIndexTarget = INDEX_DIR_STEMS.has(rawStem.toLowerCase());
  const parentName = basename(dirname(canonicalPath));
  const token = isGo ? (goInfo?.pkgImportPath ?? parentName) : (isIndexTarget ? parentName : rawStem);
  if (!token || token.length < 2 || (!isGo && isIndexTarget && GENERIC_DIRS.has(token.toLowerCase()))) return { importers: [], scanned: 0, capped: false };
  const pkgRoot = isGo && goInfo ? goInfo.modDir : detectNearestPackageRoot(canonicalPath, projectRoot);
  const scanRoot = pkgRoot && !isUnsafePreparationRoot(pkgRoot) ? pkgRoot : projectRoot;
  if (!scanRoot || isUnsafePreparationRoot(scanRoot)) return { importers: [], scanned: 0, capped: false };

  const deadlineMs = Math.max(2, options.deadlineMs ?? 25);
  const maxFiles = Math.max(1, options.maxFiles ?? 400);
  const cacheKey = `${scanRoot}\0${canonicalPath}`;
  const now = Date.now();
  const cached = importerCache.get(cacheKey);
  if (cached && now - cached.at <= EDGES_CACHE_TTL_MS && (!cached.capped || cached.maxFiles >= maxFiles)) {
    return { importers: sortNonTestsFirst(cwd, cached.importers, options.excludeCanonical), scanned: cached.scanned, capped: cached.capped };
  }

  const escaped = escapeRegExp(token);
  const nonJsRe = isGo
    ? new RegExp(`"${escaped}"`)
    : new RegExp(`(?:^|\\n)\\s*(?:from\\s+[\\w.]*\\b${escaped}\\b[^\\n]*import|import\\s+[^\\n]*\\b${escaped}\\b|use\\s+[^\\n;]*::${escaped}\\b|mod\\s+${escaped}\\b|#include\\s+["<][^">\\n]*${escaped}[^">\\n]*[">]|"[^"\\n]*\\/${escaped}")`);
  const targetNoExt = stripKnownCodeExt(canonicalPath);
  const targetDir = dirname(canonicalPath);
  const targetDirNoSlash = targetDir.replace(/\/+$/, "");
  const readBytes = isGo ? 8192 : 4096;
  const buf = Buffer.allocUnsafe(readBytes);
  const goSymbols = isGo ? extractPrimaryExportedSymbols(canonicalPath) : [];
  const found: string[] = [];
  const parentDir = dirname(targetDir);
  const seeds = [targetDir, ...(parentDir.startsWith(scanRoot) ? [parentDir] : []), scanRoot];

  const { scanned, capped } = walkPriorityCodeFiles(seeds, scanRoot, { deadlineMs, maxFiles }, (full, dir, name) => {
    if (full === canonicalPath) return false;
    const candExt = extname(name).toLowerCase();
    if (!CODE_EDGE_EXTS.has(candExt) || !areCompatibleCodeLanguages(canonicalPath, full)) return false;
    let header = "";
    let fd = -1;
    try { fd = openSync(full, "r"); header = buf.toString("utf8", 0, readSync(fd, buf, 0, readBytes, 0)); } catch { return true; } finally { if (fd >= 0) try { closeSync(fd); } catch {} }
    if (isGo && dir === targetDir && goSymbols.some(sym => new RegExp(`(?<![.\\w])${escapeRegExp(sym)}\\b`).test(header))) { found.push(full); return true; }
    if (!header.includes(token)) return true;
    if (JS_TS_EXTS.has(candExt)) {
      JS_SPECIFIER_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = JS_SPECIFIER_RE.exec(header)) !== null) {
        const spec = m[1]!;
        if (!spec.includes(token)) continue;
        if (spec.startsWith(".")) {
          const resolved = resolve(dir, spec);
          if (stripKnownCodeExt(resolved) === targetNoExt || (isIndexTarget && resolved.replace(/\/+$/, "") === targetDirNoSlash)) { found.push(full); break; }
        } else if (new RegExp(`(?:^|/)${escaped}(?:\\.[a-z0-9]+)?$`).test(spec)) { found.push(full); break; }
      }
    } else if (nonJsRe.test(header)) found.push(full);
    return true;
  });

  fifoSet(importerCache, cacheKey, { at: now, importers: found, scanned, capped, maxFiles }, MAX_CACHE_ENTRIES);
  return { importers: sortNonTestsFirst(cwd, found, options.excludeCanonical), scanned, capped };
}

export function findDirectImportersFast(cwd: string, canonicalPath: string, projectRoot: string, options: { deadlineMs?: number; maxFiles?: number; excludeCanonical?: string } = {}): string[] {
  return findDirectImportersWithStats(cwd, canonicalPath, projectRoot, options).importers;
}

export function extractGoExportedStructs(content: string): string[] {
  return [...new Set([...content.matchAll(/^\s*type\s+([A-Z][A-Za-z0-9_]*)\s+struct\s*\{/gm)].map(m => m[1]!))];
}

export function findGoStructEmbedders(cwd: string, canonicalPath: string, projectRoot: string, options: { deadlineMs?: number; maxFiles?: number } = {}): string[] {
  if (extname(canonicalPath).toLowerCase() !== ".go" || isTestLikePath(canonicalPath)) return [];
  let targetContent = "";
  try { if (statSync(canonicalPath).size > 256 * 1024) return []; targetContent = readFileSync(canonicalPath, "utf8"); } catch { return []; }
  const structs = extractGoExportedStructs(targetContent);
  if (structs.length === 0) return [];
  const goInfo = findGoModuleInfo(canonicalPath, projectRoot);
  const scanRoot = goInfo?.modDir ?? projectRoot;
  if (!scanRoot || isUnsafePreparationRoot(scanRoot)) return [];

  const targetDir = dirname(canonicalPath);
  const pkgAliasRe = goInfo ? new RegExp(`(?:^|[\\r\\n(])\\s*(?:import\\s+)?(?:([A-Za-z_][A-Za-z0-9_]*|\\.|_)\\s+)?"${escapeRegExp(goInfo.pkgImportPath)}"`, "m") : undefined;
  const structUnion = structs.map(escapeRegExp).join("|");
  const parentDir = dirname(targetDir);
  const found: string[] = [];
  walkPriorityCodeFiles([...(parentDir.startsWith(scanRoot) ? [parentDir] : []), targetDir, scanRoot], scanRoot, { deadlineMs: Math.max(4, options.deadlineMs ?? 25), maxFiles: Math.max(1, options.maxFiles ?? 400) }, (full, dir, name) => {
    if (!name.endsWith(".go") || full === canonicalPath) return false;
    let content = "";
    try { if (statSync(full).size > 256 * 1024) return true; content = readFileSync(full, "utf8"); } catch { return true; }
    let qual: string | undefined;
    if (dir === targetDir) qual = "";
    else if (goInfo && pkgAliasRe && content.includes(`"${goInfo.pkgImportPath}"`)) {
      const m = pkgAliasRe.exec(content);
      if (!m || m[1] === "_") return true;
      qual = m[1] === "." ? "" : (m[1] ?? goInfo.pkgName);
    } else return true;
    const embedRe = new RegExp(`^\\s*\\*?${qual ? `${escapeRegExp(qual)}\\.` : ""}(?:${structUnion})(?:\\[[^\\]]+\\])?(?:\\s+\`[^\`]*\`)?\\s*(?:\\/\\/.*)?$`);
    let depth = 0;
    for (const row of content.split(/\r?\n/)) {
      if (depth === 0) {
        if (/^\s*type\s+[A-Za-z_][A-Za-z0-9_]*\s+struct\s*\{/.test(row)) for (const ch of row) depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
        continue;
      }
      if (depth === 1 && embedRe.test(row)) { found.push(full); break; }
      for (const ch of row) depth = ch === "{" ? depth + 1 : ch === "}" ? Math.max(0, depth - 1) : depth;
    }
    return true;
  });
  return sortNonTestsFirst(cwd, found);
}

export function resolveFallbackLocalImports(cwd: string, canonicalPath: string, projectRoot: string): OutgoingImportItem[] {
  let source = "";
  try { const st = statSync(canonicalPath); if (!st.isFile() || st.size > 512 * 1024) return []; source = readFileSync(canonicalPath, "utf8"); } catch { return []; }
  const lines = normalizeToLF(stripBom(source).text).split("\n");
  const ext = extname(canonicalPath).toLowerCase();
  const byKey = new Map<string, OutgoingImportItem>();
  const add = (candidatePath: string, specifier: string, line: number, symbol?: string) => {
    try {
      if (!existsSync(candidatePath) || !statSync(candidatePath).isFile()) return;
      const canon = canonicalExistingPath(candidatePath);
      if (canon === canonicalPath || canon.includes("/node_modules/") || !isInsideRoot(projectRoot, canon)) return;
      const key = `${canon}\0${specifier}`;
      let item = byKey.get(key);
      if (!item) { item = { canonicalPath: canon, displayPath: toDisplayRel(cwd, canon), specifier, line, symbols: [] }; byKey.set(key, item); }
      if (symbol && !item.symbols.includes(symbol)) item.symbols.push(symbol);
    } catch {}
  };

  if (JS_TS_EXTS.has(ext)) {
    const resolveJs = (spec: string) => {
      if (!spec.startsWith(".")) return undefined;
      const base = resolve(dirname(canonicalPath), spec);
      const probes = extname(base)
        ? [base, ...(/\.m?js$/i.test(base) ? [base.replace(/\.js$/i, ".ts"), base.replace(/\.js$/i, ".tsx"), base.replace(/\.mjs$/i, ".mts")] : [])]
        : [`${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.js`, `${base}.jsx`, `${base}.mjs`, join(base, "index.ts"), join(base, "index.tsx"), join(base, "index.js"), join(base, "index.mjs")];
      return probes.find(p => { try { return existsSync(p) && statSync(p).isFile(); } catch { return false; } });
    };
    const full = lines.join("\n");
    for (const sm of full.matchAll(/(?:import|export)\s+(?:type\s+)?([\s\S]{0,400}?)\s+from\s+['"]([^'"\n]+)['"]/g)) {
      const target = resolveJs(sm[2]!);
      if (!target) continue;
      const lineNum = full.slice(0, sm.index).split("\n").length;
      const syms = (/\{([^}]*)\}/.exec(sm[1] ?? "")?.[1]?.split(",").map(s => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim()).filter((s): s is string => Boolean(s && /^[A-Za-z_$]\w*$/.test(s)))) ?? [];
      const defSym = (sm[1] ?? "").split("{")[0]?.replace(/,\s*$/, "").trim() ?? "";
      if (defSym && /^[A-Za-z_$]\w*$/.test(defSym) && defSym !== "*") syms.push(defSym);
      if (syms.length) for (const s of syms) add(target, sm[2]!, lineNum, s); else add(target, sm[2]!, lineNum);
    }
    for (let i = 0; i < lines.length; i++) {
      JS_SPECIFIER_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = JS_SPECIFIER_RE.exec(lines[i]!)) !== null) { const t = resolveJs(m[1]!); if (t) add(t, m[1]!, i + 1); }
    }
  } else if (ext === ".rs") {
    let crateSrc = dirname(canonicalPath);
    for (let cur = crateSrc, d = 0; d < 8; d++, cur = dirname(cur)) {
      if (existsSync(join(cur, "Cargo.toml")) && existsSync(join(cur, "src"))) { crateSrc = join(cur, "src"); break; }
      if (dirname(cur) === cur) break;
    }
    for (let i = 0; i < lines.length; i++) {
      const modM = /^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*;/.exec(lines[i]!);
      if (modM) { add(join(dirname(canonicalPath), `${modM[1]}.rs`), `mod ${modM[1]}`, i + 1); add(join(dirname(canonicalPath), modM[1]!, "mod.rs"), `mod ${modM[1]}`, i + 1); }
      const useM = /^\s*(?:pub\s+)?use\s+(crate|super|self)::([A-Za-z0-9_:{}*,\s]+);/.exec(lines[i]!);
      if (useM) {
        const base = useM[1] === "crate" ? crateSrc : useM[1] === "super" ? dirname(dirname(canonicalPath)) : dirname(canonicalPath);
        const parts = useM[2]!.trim().split("::").map(s => s.trim()).filter(Boolean);
        const modParts = parts.slice(0, -1).filter(p => !p.includes("{"));
        const sym = parts.at(-1)?.replace(/[{}\s*]/g, "");
        for (let len = modParts.length; len >= 1; len--) {
          add(join(base, ...modParts.slice(0, len)) + ".rs", `${useM[1]}::${useM[2]!.trim()}`, i + 1, sym);
          add(join(base, ...modParts.slice(0, len), "mod.rs"), `${useM[1]}::${useM[2]!.trim()}`, i + 1, sym);
        }
      }
    }
  } else if (ext === ".py" || ext === ".pyi") {
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*from\s+(\.{0,3}[A-Za-z0-9_.]*)\s+import\s+([^\n#]+)/.exec(lines[i]!);
      if (!m) continue;
      const imported = m[2]!.replace(/[()]/g, "").split(",").map(s => s.trim().split(/\s+as\s+/)[0]?.trim()).filter((s): s is string => Boolean(s && s !== "*"));
      const dots = m[1]!.match(/^\.+/)?.[0]?.length ?? 0;
      const rest = m[1]!.slice(dots).split(".").filter(Boolean);
      let baseDir = dots > 0 ? dirname(canonicalPath) : projectRoot;
      for (let d = 1; d < dots; d++) baseDir = dirname(baseDir);
      if (rest.length > 0) for (const sym of imported.length ? imported : [undefined]) { add(join(baseDir, ...rest) + ".py", m[1]!, i + 1, sym); add(join(baseDir, ...rest, "__init__.py"), m[1]!, i + 1, sym); }
      else if (dots > 0) for (const sym of imported) { add(join(baseDir, `${sym}.py`), m[1]!, i + 1); add(join(baseDir, sym, "__init__.py"), m[1]!, i + 1); }
    }
  } else if (ext === ".go") {
    const goInfo = findGoModuleInfo(canonicalPath, projectRoot);
    if (goInfo) {
      const full = lines.join("\n");
      for (let i = 0; i < lines.length; i++) {
        const m = /^\s*(?:([A-Za-z_][A-Za-z0-9_]*|\.|_)\s+)?"([^"\n]+)"/.exec(lines[i]!);
        if (!m || (m[2] !== goInfo.modulePath && !m[2]!.startsWith(`${goInfo.modulePath}/`))) continue;
        const absDir = m[2] === goInfo.modulePath ? goInfo.modDir : join(goInfo.modDir, m[2]!.slice(goInfo.modulePath.length + 1));
        try {
          const goFiles = readdirSync(absDir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith(".go") && !e.name.endsWith("_test.go")).map(e => join(absDir, e.name)).sort();
          if (!goFiles.length) continue;
          const pkgDef = m[2]!.split("/").pop() ?? "";
          const qual = m[1] === "_" ? "" : (m[1] === "." ? "." : (m[1] ?? pkgDef));
          const refs = new Set(qual && qual !== "." ? [...full.matchAll(new RegExp(`\\b${escapeRegExp(qual)}\\.([A-Z][A-Za-z0-9_]*)\\b`, "g"))].map(x => x[1]!) : []);
          let hit = false;
          for (const gf of goFiles) {
            const matched = extractPrimaryExportedSymbols(gf).filter(s => refs.has(s));
            if (matched.length) { hit = true; for (const h of matched) add(gf, m[2]!, i + 1, h); }
          }
          if (!hit) add(goFiles.find(f => basename(f) === `${pkgDef}.go`) ?? goFiles.find(f => basename(f) === "doc.go") ?? goFiles[0]!, m[2]!, i + 1);
        } catch {}
      }
    }
  }
  return [...byKey.values()];
}

export async function resolveOutgoingWorkspaceImports(params: {
  cwd: string; canonicalPath: string; projectRoot: string; signal?: AbortSignal; timeoutMs?: number; callNative?: PiNavCaller;
}): Promise<OutgoingImportItem[]> {
  const { cwd, canonicalPath, projectRoot } = params;
  const ext = extname(canonicalPath).toLowerCase();
  if (!CODE_EDGE_EXTS.has(ext)) return [];
  let mtimeMs = 0;
  try { mtimeMs = statSync(canonicalPath).mtimeMs; } catch { return []; }
  const cacheKey = `${projectRoot}\0${canonicalPath}`;
  const now = Date.now();
  const cached = outgoingImportCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs && now - cached.at <= EDGES_CACHE_TTL_MS) {
    return cached.items.map(item => ({ ...item, displayPath: toDisplayRel(cwd, item.canonicalPath) }));
  }

  let items: OutgoingImportItem[] = [];
  if (PI_NAV_RESOLVE_EXTS.has(ext)) {
    try {
      const resolved = await resolveImportsWithPiNav({
        root: projectRoot, path: canonicalPath, timeoutMs: params.timeoutMs ?? 2_000, signal: params.signal, callNative: params.callNative ?? callPiNav,
      });
      const byTarget = new Map<string, OutgoingImportItem>();
      const push = (rawTarget: string | undefined, specifier: string, line: number, span?: OutgoingImportSymbolSpan) => {
        if (!rawTarget) return;
        let canon: string;
        try { canon = canonicalExistingPath(isAbsolute(rawTarget) ? rawTarget : resolve(projectRoot, rawTarget)); } catch { return; }
        if (canon === canonicalPath || canon.replace(/\\/g, "/").includes("/node_modules/")) return;
        const key = `${canon}\0${specifier}`;
        let item = byTarget.get(key);
        if (!item) { item = { canonicalPath: canon, displayPath: toDisplayRel(cwd, canon), specifier, line: Math.max(1, line), symbols: [], symbolSpans: [] }; byTarget.set(key, item); }
        const displaySym = span?.name === "default" || span?.name === "*"
          ? (span.localName || span.name)
          : span?.name;
        if (span?.name && displaySym) {
          if (!item.symbols.includes(displaySym)) item.symbols.push(displaySym);
          if (!item.symbolSpans!.some(s => s.name === span.name && s.localName === span.localName)) {
            item.symbolSpans!.push(span);
          }
        }
      };
      const isInProj = (p: string | undefined) => Boolean(p && !p.replace(/\\/g, "/").includes("/node_modules/") && isInsideRoot(projectRoot, isAbsolute(p) ? p : resolve(projectRoot, p)));
      for (const entry of resolved.imports) {
        const line = entry.startLine ?? 1;
        const entryTarget = entry.canonicalPath ?? entry.resolvedPath;
        if (entry.kind !== "workspace" && !isInProj(entryTarget)) {
          for (const sym of entry.symbols ?? []) {
            const p = sym.canonicalPath ?? sym.definedIn ?? sym.resolvedPath;
            const localName = sym.localName ?? (sym as any).local_name;
            if (isInProj(p)) push(p, entry.specifier, line, { name: sym.name, ...(localName ? { localName } : {}), startLine: sym.startLine, endLine: sym.endLine, typeOnly: sym.typeOnly ?? entry.typeOnly });
          }
          continue;
        }
        let pushed = false;
        for (const sym of entry.symbols ?? []) {
          const tp = sym.canonicalPath ?? sym.definedIn ?? sym.resolvedPath ?? entryTarget;
          const localName = sym.localName ?? (sym as any).local_name;
          if (tp) { push(tp, entry.specifier, line, { name: sym.name, ...(localName ? { localName } : {}), startLine: sym.startLine, endLine: sym.endLine, typeOnly: sym.typeOnly ?? entry.typeOnly }); pushed = true; }
        }
        if (!pushed) push(entryTarget, entry.specifier, line);
      }
      items = [...byTarget.values()];
    } catch { items = resolveFallbackLocalImports(cwd, canonicalPath, projectRoot); }
  } else items = resolveFallbackLocalImports(cwd, canonicalPath, projectRoot);
  fifoSet(outgoingImportCache, cacheKey, { mtimeMs, at: now, items }, MAX_CACHE_ENTRIES);
  return items;
}

export function findBalancedTypeLines(lines: string[], startIdx: number, maxSpan = 120): { startLine: number; endLine: number } {
  let depth = 0, sawOpen = false, endIdx = startIdx;
  for (let i = startIdx; i < Math.min(lines.length, startIdx + maxSpan); i++) {
    endIdx = i;
    for (const ch of lines[i]!) { if (ch === "{") { depth++; sawOpen = true; } else if (ch === "}") depth = Math.max(0, depth - 1); }
    if (sawOpen && depth === 0) break;
    if (!sawOpen && i > startIdx && lines[i]!.trim() === "") { endIdx = i - 1; break; }
  }
  return { startLine: startIdx + 1, endLine: Math.max(startIdx + 1, endIdx + 1) };
}

export function locateTypeDefInDir(dir: string, typeName: string, ext: string): { canonicalPath: string; startLine: number; endLine: number; lines: string[] } | undefined {
  if (!existsSync(dir)) return undefined;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
  const esc = escapeRegExp(typeName);
  const defRe = ext === ".go" ? new RegExp(`^\\s*type\\s+${esc}\\b`)
    : ext === ".rs" ? new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:struct|enum|trait|type)\\s+${esc}\\b`)
      : new RegExp(`^\\s*(?:export\\s+)?(?:interface|type|class|enum)\\s+${esc}\\b`);
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith(ext) || isTestLikePath(ent.name) || ent.name.endsWith(".pb.go")) continue;
    const full = join(dir, ent.name);
    try {
      if (statSync(full).size > 256 * 1024) continue;
      const canon = canonicalExistingPath(full);
      const lines = splitLogicalLines(normalizeToLF(stripBom(readFileSync(canon, "utf8")).text)).lines;
      const idx = lines.findIndex(l => defRe.test(l));
      if (idx >= 0) return { canonicalPath: canon, ...findBalancedTypeLines(lines, idx, 25), lines };
    } catch {}
  }
  return undefined;
}

export function resolveStructFieldTypeName(lines: string[], startLine: number, endLine: number, fieldName: string, ext: string): string | undefined {
  const esc = escapeRegExp(fieldName);
  const re = ext === ".go"
    ? new RegExp(`^${esc}\\s+(?:\\[\\])?\\*?(?:[A-Za-z_]\\w*\\.)?([A-Z][A-Za-z0-9_]*)\\b`)
    : new RegExp(`^(?:readonly\\s+|pub(?:\\([^)]*\\))?\\s+)?${esc}\\??\\s*:\\s*(?:&(?:'[A-Za-z_]\\w*\\s+)?(?:mut\\s+)?)?(?:(?:[A-Za-z_]\\w*(?:\\.|::))*)?([A-Z][A-Za-z0-9_]*)\\b`);
  for (const raw of lines.slice(startLine - 1, Math.min(lines.length, Math.max(endLine, startLine + 80)))) {
    const line = raw.trim();
    if (!line || line.startsWith("//") || line.startsWith("*")) continue;
    const m = re.exec(line);
    if (m?.[1] && !PRIMITIVE_TYPES.has(m[1])) return m[1];
  }
  return undefined;
}

/** Shared 1-hop parameter field-type & Go same-package sibling type resolver for edges & connected-slice. */
export function resolveLocalTypeDefs(params: {
  canonicalPath: string; projectRoot: string; ext?: string;
  paramTypes?: Map<string, { pkg?: string; typeName: string }>;
  memberAccesses?: Array<{ base: string; member: string }>;
  idents?: Set<string>;
  outgoingItems?: OutgoingImportItem[];
  includeGoSiblings?: boolean;
  maxTypes?: number;
}): ResolvedLocalTypeDef[] {
  const { canonicalPath, projectRoot, outgoingItems = [], includeGoSiblings = false, maxTypes = 12 } = params;
  const ext = (params.ext ?? extname(canonicalPath)).toLowerCase();
  if (ext !== ".go" && !JS_TS_EXTS.has(ext) && ext !== ".rs") return [];
  let source = "";
  try { if (statSync(canonicalPath).size > 128 * 1024) return []; source = normalizeToLF(stripBom(readFileSync(canonicalPath, "utf8")).text); } catch { return []; }

  const paramTypes = params.paramTypes ?? new Map<string, { pkg?: string; typeName: string }>();
  if (!params.paramTypes) {
    const sigRe = ext === ".go"
      ? /\bfunc\s*(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(([^)]{1,400})\)/g
      : ext === ".rs"
        ? /\bfn\s+[A-Za-z_]\w*(?:<[^>]*>)?\s*\(([^)]{1,400})\)/g
        : /\bfunction\s+[A-Za-z_$]\w*\s*\(([^)]{1,400})\)/g;
    const partRe = ext === ".go"
      ? /\b([a-zA-Z_]\w*)\s+\*?(?:([a-zA-Z_]\w*)\.)?([A-Z][A-Za-z0-9_]*)\b/
      : ext === ".rs"
        ? /\b(?:mut\s+)?([a-zA-Z_]\w*)\s*:\s*(?:&(?:'[a-zA-Z_]\w*\s+)?(?:mut\s+)?)?(?:(?:[a-zA-Z_]\w*::)*([a-zA-Z_]\w*)::)?([A-Z][A-Za-z0-9_]*)\b/
        : /\b([a-zA-Z_$]\w*)\??\s*:\s*(?:readonly\s+)?(?:([a-zA-Z_$]\w*)\.)?([A-Z][A-Za-z0-9_]*)\b/;
    for (const sm of source.matchAll(sigRe)) {
      for (const part of sm[1]!.split(",")) {
        const pm = partRe.exec(part.trim());
        if (pm?.[1] && pm[3] && !PRIMITIVE_TYPES.has(pm[3]) && !(ext === ".go" && pm[2] === "context" && pm[3] === "Context") && !paramTypes.has(pm[1])) {
          paramTypes.set(pm[1], { ...(pm[2] ? { pkg: pm[2] } : {}), typeName: pm[3] });
        }
      }
    }
  }
  const fieldsFor = (base: string): string[] => params.memberAccesses
    ? [...new Set(params.memberAccesses.filter(ma => ma.base === base).map(ma => ma.member))]
    : [...new Set([...source.matchAll(new RegExp(`\\b${escapeRegExp(base)}\\.(${ext === ".go" ? "[A-Z][A-Za-z0-9_]*" : "[A-Za-z_$][A-Za-z0-9_$]*"})\\b`, "g"))].map(m => m[1]!))];

  const results: ResolvedLocalTypeDef[] = [];
  const seen = new Set<string>();
  const push = (typeName: string, def: { canonicalPath: string; startLine: number; endLine: number; lines: string[] } | undefined, priority: number) => {
    if (!def || def.canonicalPath === canonicalPath || !isInsideRoot(projectRoot, def.canonicalPath)) return;
    const key = `${def.canonicalPath}::${typeName}`;
    if (seen.has(key) || results.length >= maxTypes) return;
    seen.add(key);
    results.push({ typeName, ...def, priority });
  };
  const primaryDir = dirname(canonicalPath);

  if (ext === ".go") {
    const pkgDirs = extractGoPackageDirs(source, canonicalPath, projectRoot);
    for (const [pName, info] of paramTypes.entries()) {
      const pkgDir = info.pkg ? pkgDirs.get(info.pkg) : primaryDir;
      const fields = fieldsFor(pName);
      if (!pkgDir || fields.length === 0) continue;
      const parentDef = locateTypeDefInDir(pkgDir, info.typeName, ".go");
      if (!parentDef) continue;
      const fullRange = findBalancedTypeLines(parentDef.lines, parentDef.startLine - 1, 200);
      for (const f of fields) {
        const ft = resolveStructFieldTypeName(parentDef.lines, fullRange.startLine, fullRange.endLine, f, ".go");
        if (ft) push(ft, locateTypeDefInDir(pkgDir, ft, ".go"), 10);
      }
    }
    if (includeGoSiblings) {
      const sibNames = new Set<string>();
      for (const info of paramTypes.values()) if (!info.pkg && !PRIMITIVE_TYPES.has(info.typeName)) sibNames.add(info.typeName);
      for (const id of params.idents ?? []) if (/^[A-Z][A-Za-z0-9_]{2,}$/.test(id) && !PRIMITIVE_TYPES.has(id)) sibNames.add(id);
      for (const tn of sibNames) push(tn, locateTypeDefInDir(primaryDir, tn, ".go"), [...paramTypes.values()].some(p => !p.pkg && p.typeName === tn) ? 9 : 7);
      for (const ma of params.memberAccesses ?? []) {
        const pkgDir = pkgDirs.get(ma.base);
        if (pkgDir && /^[A-Z]/.test(ma.member)) push(ma.member, locateTypeDefInDir(pkgDir, ma.member, ".go"), 6);
      }
    }
  } else {
    const selfLines = splitLogicalLines(source).lines;
    const selfDeclaresType = (typeName: string): boolean => {
      const esc = escapeRegExp(typeName);
      const re = ext === ".rs"
        ? new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:struct|enum|trait|type)\\s+${esc}\\b`)
        : new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:interface|type|class|enum)\\s+${esc}\\b`);
      return selfLines.some(l => re.test(l));
    };
    for (const [pName, info] of paramTypes.entries()) {
      const fields = fieldsFor(pName);
      let matchedSpan: OutgoingImportSymbolSpan | undefined;
      const owner = outgoingItems.find(it => {
        if (it.symbolSpans && it.symbolSpans.length > 0) {
          const sp = it.symbolSpans.find(s => (s.localName ?? s.name) === info.typeName);
          if (sp) {
            matchedSpan = sp;
            return true;
          }
          return false;
        }
        return it.symbols.includes(info.typeName);
      });
      // Same-file type declaration precedence: if this file declares `interface Props` / `type Props`
      // and did NOT explicitly import it from another file, never shadow it with an unrelated sibling file's `Props`!
      if (!owner && selfDeclaresType(info.typeName)) {
        const esc = escapeRegExp(info.typeName);
        const re = ext === ".rs"
          ? new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:struct|enum|trait|type)\\s+${esc}\\b`)
          : new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:interface|type|class|enum)\\s+${esc}\\b`);
        const selfIdx = selfLines.findIndex(l => re.test(l));
        if (selfIdx >= 0) {
          const fullRange = findBalancedTypeLines(selfLines, selfIdx, 120);
          for (const f of fields) {
            const ft = resolveStructFieldTypeName(selfLines, fullRange.startLine, fullRange.endLine, f, ext);
            if (ft && !selfDeclaresType(ft)) {
              const ftOwner = outgoingItems.find(it =>
                it.symbolSpans && it.symbolSpans.length > 0
                  ? it.symbolSpans.some(s => (s.localName ?? s.name) === ft)
                  : it.symbols.includes(ft),
              );
              const ftDir = ftOwner ? dirname(ftOwner.canonicalPath) : primaryDir;
              const ftExt = ftOwner ? extname(ftOwner.canonicalPath).toLowerCase() : ext;
              push(ft, locateTypeDefInDir(ftDir, ft, ftExt), 10);
            }
          }
        }
        continue;
      }
      if (owner) {
        // Type is explicitly owned by an imported module (including aliased `import type { SharedProps as Props }`):
        // inspect ONLY `owner.canonicalPath` for the original exported type name, never unimported sibling files!
        const targetTypeName = matchedSpan?.name ?? info.typeName;
        const ownerDir = dirname(owner.canonicalPath);
        const targetExt = extname(owner.canonicalPath).toLowerCase();
        let ownerDef: { canonicalPath: string; startLine: number; endLine: number; lines: string[] } | undefined;
        try {
          if (existsSync(owner.canonicalPath) && statSync(owner.canonicalPath).size <= 256 * 1024) {
            const ownerLines = splitLogicalLines(normalizeToLF(stripBom(readFileSync(owner.canonicalPath, "utf8")).text)).lines;
            const esc = escapeRegExp(targetTypeName);
            const defRe = targetExt === ".rs"
              ? new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:struct|enum|trait|type)\\s+${esc}\\b`)
              : new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:interface|type|class|enum)\\s+${esc}\\b`);
            const idx = ownerLines.findIndex(l => defRe.test(l));
            if (idx >= 0) {
              ownerDef = { canonicalPath: owner.canonicalPath, ...findBalancedTypeLines(ownerLines, idx, 25), lines: ownerLines };
            }
          }
        } catch {}
        if (!ownerDef) continue;
        const fullRange = findBalancedTypeLines(ownerDef.lines, ownerDef.startLine - 1, 120);
        for (const f of fields) {
          const ft = resolveStructFieldTypeName(ownerDef.lines, fullRange.startLine, fullRange.endLine, f, ext);
          if (ft && !selfDeclaresType(ft)) push(ft, locateTypeDefInDir(ownerDir, ft, targetExt), 10);
        }
        continue;
      }
      // In JS/TS/TSX, never scan unimported sibling files for generic `Props` or explicitly imported local bindings.
      if (JS_TS_EXTS.has(ext) && (info.typeName === "Props" || new RegExp(`\\bimport\\s+(?:type\\s+)?\\{[^}]*\\b(?:as\\s+)?${escapeRegExp(info.typeName)}\\b`).test(source))) {
        continue;
      }
      const parentDef = locateTypeDefInDir(primaryDir, info.typeName, ext);
      if (!parentDef) continue;
      push(info.typeName, parentDef, 8);
      const fullRange = findBalancedTypeLines(parentDef.lines, parentDef.startLine - 1, 120);
      for (const f of fields) {
        const ft = resolveStructFieldTypeName(parentDef.lines, fullRange.startLine, fullRange.endLine, f, ext);
        if (ft && !selfDeclaresType(ft)) push(ft, locateTypeDefInDir(primaryDir, ft, ext), 10);
      }
    }
  }
  return results;
}

export async function resolveReadEdges(params: {
  cwd: string; canonicalPath: string; projectRoot: string; symbolHint?: string;
  rangeScoped?: boolean; readSliceText?: string; fileLineCount?: number;
  sessionId?: string; deadlineMs?: number; signal?: AbortSignal;
}): Promise<ReadEdgesData | undefined> {
  if (!isAmbientEdgesEnabled()) return undefined;
  const { cwd, canonicalPath, projectRoot } = params;
  const ext = extname(canonicalPath).toLowerCase();
  if (isVaultDocPath(canonicalPath)) {
    const vault = await resolveMarkdownVaultContext({
      cwd,
      canonicalPath,
      projectRoot,
      signal: params.signal,
    });
    const hasAny = vault.imports.length > 0
      || vault.outgoingDocs.length > 0
      || vault.referencedBy.length > 0
      || vault.supersededBy.length > 0
      || Boolean(vault.status)
      || vault.brokenCodeRefs.length > 0
      || vault.historicalCodeRefs.length > 0;
    if (!hasAny) return undefined;
    return {
      imports: vault.imports,
      importers: [],
      docs: vault.docs,
      outgoingDocs: vault.outgoingDocs,
      isMarkdown: true,
      ...(vault.referencedBy.length ? { referencedBy: vault.referencedBy } : {}),
      ...(vault.supersededBy.length ? { supersededBy: vault.supersededBy } : {}),
      ...(vault.status ? { docStatus: vault.status } : {}),
      ...(vault.brokenCodeRefs.length ? { brokenCodeRefs: vault.brokenCodeRefs } : {}),
      ...(vault.historicalCodeRefs.length ? { historicalCodeRefs: vault.historicalCodeRefs } : {}),
    };
  }
  if (!CODE_EDGE_EXTS.has(ext)) return undefined;

  const start = performance.now();
  const totalBudgetMs = Math.max(10, Math.min(250, params.deadlineMs ?? 60));
  const cleanSymbolHint = params.symbolHint?.trim();
  const validSym = Boolean(cleanSymbolHint && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(cleanSymbolHint));
  let siblingTest = findSiblingTestFile(cwd, canonicalPath, projectRoot);
  const siblingStories = findSiblingStoryFile(cwd, canonicalPath, projectRoot);
  const siblingCanon = siblingTest ? (() => { try { return canonicalExistingPath(resolve(cwd, siblingTest)); } catch { return resolve(cwd, siblingTest); } })() : undefined;
  let canonRoot = projectRoot;
  try { canonRoot = canonicalExistingPath(projectRoot); } catch {}
  const relFromRoot = relative(canonRoot, canonicalPath).replace(/\\/g, "/");
  let imports: string[] = [];
  let importers: string[] = [];
  let warmEmbeddedBy: string[] | undefined;
  let resolvedTypes: string[] = [];
  let implementers: string[] = [];
  let siblingOutlier: string | undefined;

  if (relFromRoot && !relFromRoot.startsWith("..") && !params.signal?.aborted) {
    const warm = await graphQueryWithPiNav<{
      found?: boolean; imports?: Array<{ path: string }>; callers?: Array<{ path: string }>;
      importers?: Array<{ path: string } | string>; embeddedBy?: Array<{ path: string } | string>;
      implementers?: Array<{ path?: string; name?: string } | string>;
      fieldAccesses?: Array<{
        targetFile?: string;
        targetSymbol?: string;
        targetKind?: string;
        targetStartLine?: number | null;
        line?: number;
      }>;
    }>({ root: canonRoot, op: "refs", target: validSym ? `${relFromRoot}:${cleanSymbolHint}` : relFromRoot, limit: 20, timeoutMs: Math.min(30, totalBudgetMs), signal: params.signal });
    if (warm?.ready === false) scheduleBackgroundGraphWarmup(canonRoot);
    else if (warm?.ready === true && warm.found) {
      imports = [...new Set((warm.imports ?? []).map(i => i?.path ? resolve(canonRoot, i.path) : "").filter(p => p && p !== canonicalPath).map(p => toDisplayRel(cwd, p)))];
      const rawWarm = [...(warm.importers ?? []).map(x => typeof x === "string" ? x : x?.path), ...(warm.callers ?? []).map(x => x?.path)].filter((p): p is string => Boolean(p));
      if (rawWarm.length) importers = sortNonTestsFirst(cwd, [...new Set(rawWarm.map(p => resolve(canonRoot, p)).filter(p => p !== canonicalPath))], siblingCanon);
      if (Array.isArray(warm.embeddedBy)) warmEmbeddedBy = sortNonTestsFirst(cwd, [...new Set(warm.embeddedBy.map(x => typeof x === "string" ? x : x?.path).filter((p): p is string => Boolean(p)).map(p => resolve(canonRoot, p)))]);
      if (Array.isArray(warm.implementers)) {
        implementers = [...new Set(warm.implementers.map(x => typeof x === "string" ? x : (x?.path ? `${toDisplayRel(cwd, resolve(canonRoot, x.path))}${x.name ? `:${x.name}` : ""}` : "")).filter(Boolean))];
      }
      const RESOLVED_TYPE_KINDS = new Set(["struct", "interface", "trait", "class", "type", "enum"]);
      const seenFt = new Set<string>();
      for (const fa of warm.fieldAccesses ?? []) {
        if (!fa?.targetFile || !fa.targetSymbol || fa.targetFile === relFromRoot || seenFt.has(fa.targetSymbol)) continue;
        if (!fa.targetKind || !RESOLVED_TYPE_KINDS.has(fa.targetKind)) continue;
        if (typeof fa.targetStartLine !== "number" || fa.targetStartLine <= 0) continue;
        seenFt.add(fa.targetSymbol);
        resolvedTypes.push(`${fa.targetSymbol} (${toDisplayRel(cwd, resolve(canonRoot, fa.targetFile))}:${fa.targetStartLine})`);
        if (resolvedTypes.length >= 3) break;
      }
      // Tier-1 affected test from reverse graph when filename-stem siblingTest was absent
      if (!siblingTest && !isTestLikePath(canonicalPath) && totalBudgetMs - (performance.now() - start) >= 8) {
        const aff = await graphQueryWithPiNav<{ tier1?: Array<{ path?: string }> }>({
          root: canonRoot,
          op: "affected_tests",
          targets: [{ path: relFromRoot }],
          limit: 3,
          timeoutMs: 15,
          signal: params.signal,
        }).catch(() => undefined);
        const t1Path = aff?.tier1?.find(t => t?.path && t.path !== relFromRoot)?.path;
        if (t1Path) {
          siblingTest = toDisplayRel(cwd, resolve(canonRoot, t1Path));
        }
      }
    }
  }
  let outgoingItems: OutgoingImportItem[] = [];
  if (imports.length === 0 || PI_NAV_RESOLVE_EXTS.has(ext)) {
    outgoingItems = await resolveOutgoingWorkspaceImports({ cwd, canonicalPath, projectRoot, signal: params.signal, timeoutMs: Math.max(200, totalBudgetMs * 4) });
    if (outgoingItems.length > 0) {
      imports = [...new Set(outgoingItems.map(i => i.displayPath))];
    }
  }
  if (importers.length === 0) {
    const rawImporters = findDirectImportersFast(cwd, canonicalPath, projectRoot, {
      maxFiles: 400, deadlineMs: Math.min(25, Math.max(12, totalBudgetMs - (performance.now() - start))), excludeCanonical: siblingCanon,
    });
    if (validSym) {
      const symRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(cleanSymbolHint!)}(?![A-Za-z0-9_$])`);
      importers = rawImporters.filter(rel => {
        try { const abs = isAbsolute(rel) ? rel : resolve(cwd, rel); const st = statSync(abs); return !st.isFile() || st.size > 512 * 1024 ? true : symRe.test(readFileSync(abs, "utf8")); } catch { return true; }
      });
    } else importers = rawImporters;
  }

  const reverseDocs = findReverseMarkdownDocs({ cwd, canonicalPath, projectRoot, ...(cleanSymbolHint ? { symbolHint: cleanSymbolHint } : {}), includeBacktickCitations: false });
  const docs = reverseDocs.map(d => d.displayPath);
  let embeddedBy: string[] = [];
  let boundaryDocs: string[] = [];
  const boundaryInfo = findOwningBoundaryDocs(cwd, canonicalPath, projectRoot);
  const boundaryKey = ext === ".go" ? `${dirname(canonicalPath)}\0${boundaryInfo.boundaryDir}` : boundaryInfo.boundaryDir;
  const boundarySeen = params.sessionId ? getSessionKeySet(boundaryShownBySession, params.sessionId) : undefined;
  if (!boundarySeen?.has(boundaryKey)) {
    if (ext === ".go") embeddedBy = warmEmbeddedBy ?? findGoStructEmbedders(cwd, canonicalPath, projectRoot, { maxFiles: 400, deadlineMs: Math.max(6, Math.min(25, totalBudgetMs - (performance.now() - start))) });
    const existingDocSet = new Set(docs);
    boundaryDocs = boundaryInfo.docs.filter(d => !existingDocSet.has(d));
    if (embeddedBy.length > 0 || boundaryDocs.length > 0) boundarySeen?.add(boundaryKey);
  }

  if (resolvedTypes.length === 0 && totalBudgetMs - (performance.now() - start) >= 4) {
    try {
      if (outgoingItems.length === 0 && (JS_TS_EXTS.has(ext) || ext === ".rs")) outgoingItems = await resolveOutgoingWorkspaceImports({ cwd, canonicalPath, projectRoot, signal: params.signal, timeoutMs: 200 });
      resolvedTypes = resolveLocalTypeDefs({ canonicalPath, projectRoot, outgoingItems, maxTypes: 3 })
        .sort((a, b) => b.priority - a.priority)
        .map(t => `${t.typeName} (${toDisplayRel(cwd, t.canonicalPath)}:${t.startLine})`);
    } catch {}
  }
  // Ambient interface/trait implementers + 1-line co-wired sibling prop outlier alert (UI components ONLY for prop-outlier!)
  const UI_COMPONENT_EXTS = new Set([".tsx", ".jsx", ".vue", ".svelte"]);
  const isUiComponentFile = UI_COMPONENT_EXTS.has(ext);
  const needsInterfaceImplementers = implementers.length === 0 && (ext === ".go" || ext === ".rs");
  if (!isTestLikePath(canonicalPath) && !params.signal?.aborted && (isUiComponentFile || needsInterfaceImplementers)) {
    try {
      const { extractPeerContractSignature, graphSiblingCowiring } = await import("./graph-primitives.ts");
      let peerPaths: string[] = [];
      if (totalBudgetMs - (performance.now() - start) >= 4) {
        const cowiring = await graphSiblingCowiring(relFromRoot, { cwd: canonRoot, limit: 8, signal: params.signal }).catch(() => undefined);
        if (cowiring?.ok && cowiring.siblings.length >= 2) {
          if (implementers.length === 0 && cowiring.discoveryMode === "interface" && cowiring.interfaces.length > 0) {
            implementers = [...new Set(
              cowiring.siblings
                .filter(s => s.path !== relFromRoot)
                .map(s => `${toDisplayRel(cwd, resolve(canonRoot, s.path))}${s.symbol ? `:${s.symbol}` : ""}`),
            )];
          }
          peerPaths = cowiring.siblings.slice(0, 8).map(s => resolve(canonRoot, s.path));
        }
      }
      // Fast <2ms same-directory peer fallback strictly on UI component files (.tsx/.jsx/.vue/.svelte)
      if (isUiComponentFile && peerPaths.length < 3) {
        try {
          const dirAbs = dirname(canonicalPath);
          const dirPeers = readdirSync(dirAbs, { withFileTypes: true })
            .filter(ent => ent.isFile() && extname(ent.name).toLowerCase() === ext && !isTestLikePath(ent.name) && !/^index\./i.test(ent.name))
            .map(ent => join(dirAbs, ent.name))
            .slice(0, 12);
          if (dirPeers.length >= 3) peerPaths = dirPeers;
        } catch {}
      }
      if (isUiComponentFile && peerPaths.length >= 3) {
        const peerContracts = peerPaths.map(absP => ({
          absPath: absP,
          props: new Set(extractPeerContractSignature(absP).contractProps),
        }));
        const targetPeer = peerContracts.find(p => p.absPath === canonicalPath || relative(canonRoot, p.absPath).replace(/\\/g, "/") === relFromRoot);
        if (targetPeer && targetPeer.props.size > 0) {
          const propCounts = new Map<string, number>();
          for (const p of peerContracts) {
            for (const prop of p.props) propCounts.set(prop, (propCounts.get(prop) ?? 0) + 1);
          }
          const threshold = Math.max(2, Math.ceil(peerContracts.length / 2));
          // Require at least one shared common prop so unrelated sibling files never trigger false outlier alerts
          const sharesCommonProp = [...targetPeer.props].some(prop => (propCounts.get(prop) ?? 0) >= threshold);
          if (sharesCommonProp) {
            const missingProps = [...propCounts.entries()]
              .filter(([prop, count]) => count >= threshold && !targetPeer.props.has(prop))
              .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
              .map(([prop]) => prop);
            if (missingProps.length > 0) {
              const missingLabel = missingProps.length === 1
                ? `common prop ${missingProps[0]}`
                : `common props ${missingProps.slice(0, 3).join(", ")}`;
              siblingOutlier = `${basename(canonicalPath)} lacks ${missingLabel}`;
            }
          }
        }
      }
    } catch {
      // Best-effort ambient sibling check never blocks or fails read.
    }
  }
  if (!imports.length && !importers.length && !siblingTest && !siblingStories && !docs.length && !resolvedTypes.length && !implementers.length && !siblingOutlier && !embeddedBy.length && !boundaryDocs.length) return undefined;
  return {
    imports, importers, totalImporters: importers.length, ...(siblingTest ? { test: siblingTest } : {}), ...(siblingStories ? { stories: siblingStories } : {}), docs,
    ...(resolvedTypes.length ? { resolvedTypes } : {}), ...(implementers.length ? { implementers } : {}),
    ...(siblingOutlier ? { siblingOutlier } : {}), ...(embeddedBy.length ? { embeddedBy } : {}),
    ...(boundaryDocs.length ? { boundaryDocs } : {}),
  };
}
function capList(items: string[], max: number): string {
  return items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} (+${items.length - max} more)`;
}

export function formatReadEdgesFooter(edges: ReadEdgesData | undefined): string | undefined {
  if (!edges) return undefined;
  if (edges.isMarkdown) {
    const out: string[] = [];
    if (edges.supersededBy?.length) {
      out.push(`[SUPERSEDED BY ${edges.supersededBy.join(", ")}]`);
    } else if (edges.docStatus) {
      out.push(`[STATUS: ${edges.docStatus}]`);
    }
    const mdLines: string[] = [];
    if (edges.referencedBy?.length) mdLines.push(`referencedBy: ${capList(edges.referencedBy, 4)}`);
    if (edges.imports.length) mdLines.push(`code: ${capList(edges.imports, 3)}`);
    const relatedList = edges.outgoingDocs ?? edges.docs;
    if (relatedList.length) mdLines.push(`related: ${capList(relatedList, 3)}`);
    if (mdLines.length) {
      mdLines[0] = `[Edges] ${mdLines[0]}`;
      out.push(...mdLines.slice(0, 3));
    }
    if (edges.brokenCodeRefs?.length) {
      out.push(`[broken code refs: ${capList(edges.brokenCodeRefs, 4)}]`);
    }
    if (edges.historicalCodeRefs?.length) {
      out.push(`[historical code refs (superseded doc — do not rewrite history): ${capList(edges.historicalCodeRefs, 4)}]`);
    }
    return out.length ? out.join("\n") : undefined;
  }
  const lines: string[] = [];
  const l1 = [...(edges.imports.length ? [`imports: ${capList(edges.imports, 3)}`] : []), ...(edges.resolvedTypes?.length ? [`types: ${capList(edges.resolvedTypes, 3)}`] : [])];
  if (l1.length) lines.push(l1.join(" · "));
  const l2 = [
    ...(edges.importers.length ? [`imported by: ${capList(edges.importers, 3)}`] : []),
    ...(edges.test ? [`test: ${edges.test}`] : []),
    ...(edges.stories ? [`stories: ${edges.stories}`] : []),
  ];
  if (l2.length) lines.push(l2.join(" · "));
  if (edges.implementers?.length) lines.push(`implementers: ${capList(edges.implementers, 3)}`);
  if (edges.docs.length) lines.push(`docs: ${capList(edges.docs, 3)}`);
  if (!lines.length && !edges.siblingOutlier && !edges.embeddedBy?.length && !edges.boundaryDocs?.length) return undefined;
  const bounded = lines.slice(0, 4);
  if (bounded.length) bounded[0] = `[Edges] ${bounded[0]}`;
  if (edges.siblingOutlier) bounded.push(`[Sibling outlier: ${edges.siblingOutlier}]`);
  const bLines = [...(edges.embeddedBy?.length ? [`embedded by: ${capList(edges.embeddedBy, 4)}`] : []), ...(edges.boundaryDocs?.length ? [`boundary docs: ${capList(edges.boundaryDocs, 4)}`] : [])];
  if (bLines.length) { bLines[0] = `[Boundary] ${bLines[0]}`; bounded.push(...bLines.slice(0, 4)); }
  return bounded.join("\n");
}

export function buildReadEdgesFooter(params: { cwd: string; canonicalPath: string; projectRoot: string; deadlineMs?: number }): string | undefined {
  if (!isAmbientEdgesEnabled() || !CODE_EDGE_EXTS.has(extname(params.canonicalPath).toLowerCase())) return undefined;
  const start = performance.now();
  const budget = Math.max(4, Math.min(24, params.deadlineMs ?? 20));
  const siblingTest = findSiblingTestFile(params.cwd, params.canonicalPath, params.projectRoot);
  const siblingStories = findSiblingStoryFile(params.cwd, params.canonicalPath, params.projectRoot);
  const remaining = budget - (performance.now() - start);
  const importers = remaining >= 2
    ? findDirectImportersFast(params.cwd, params.canonicalPath, params.projectRoot, { deadlineMs: remaining, excludeCanonical: siblingTest ? resolve(params.cwd, siblingTest) : undefined })
    : [];
  const reverseDocs = findReverseMarkdownDocs({ cwd: params.cwd, canonicalPath: params.canonicalPath, projectRoot: params.projectRoot, includeBacktickCitations: false });
  if (!importers.length && !siblingTest && !siblingStories && !reverseDocs.length) return undefined;
  const parts = [
    ...(importers.length ? [`imported by ${importers.slice(0, 4).join(", ")}${importers.length > 4 ? ` (+${importers.length - 4})` : ""}`] : []),
    ...(siblingTest ? [`test: ${siblingTest}`] : []),
    ...(siblingStories ? [`stories: ${siblingStories}`] : []),
    ...(reverseDocs.length ? [`docs: ${capList(reverseDocs.map(d => d.displayPath), 3)}`] : []),
  ];
  return `Edges: ${parts.join(" · ")}`;
}
