// Unified Markdown/ADR/Boundary Doc-Code Index for Zone B (`edges-footer` + `connected-slice`).
// Owns language/path primitives, frontmatter (`code:`, `owns:`, `related:`) & backtick indexing,
// reverse doc lookup, folder boundary docs, governing ADR excerpts, and DF-10 normative clauses.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { extractMarkdownFrontmatterRelationships } from "./markdown-frontmatter.ts";
import { parseDocument } from "yaml";
import { detectProjectRoot } from "./project-root.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { callPiNav } from "./pi-nav-native.ts";
import { detectNearestPackageRoot, isUnsafePreparationRoot } from "./project-root.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";
export const CODE_EDGE_EXTS = new Set(".ts .tsx .mts .cts .js .jsx .mjs .cjs .rs .py .pyi .go .java .kt .kts .scala .c .h .cpp .hpp .cc .cxx .rb .php .swift .zig .lua .ex .exs .cs".split(" "));
export const JS_TS_EXTS = new Set(".ts .tsx .mts .cts .js .jsx .mjs .cjs".split(" "));
export const PI_NAV_RESOLVE_EXTS = new Set(".ts .tsx .mts .cts .js .jsx .mjs .cjs .go .rs .py .pyi .c .h .cpp .hpp .cc .cxx .java .kt .kts .scala".split(" "));
export const SKIP_DIRS = new Set(".git node_modules target dist build .next .nuxt .venv venv .pi .cache vendor fixtures coverage".split(" "));
export const HIGH_PRIORITY_CODE_DIRS = new Set("internal src cmd pkg app packages lib server ui".split(" "));
export const LOW_PRIORITY_DIRS = new Set("examples example docs doc benchmarks benchmark bench scripts script testdata demos samples".split(" "));
export const GENERIC_STEMS = new Set(["index", "mod", "__init__", "main", "lib", "types", "utils", "config"]);
export const VAULT_DOC_EXTS = new Set([".md", ".mdx", ".txt"]);
const VAULT_ROOT_DIRS = ["docs", "doc", "adr", "adrs", "decisions", "rfcs", "vault", "notes", "knowledge", "wiki", "icm"];
const CODE_HEAVY_TOP_DIRS = new Set(["src", "lib", "app", "cmd", "internal", "pkg", "packages", "extensions", "tests", "test", "native", "scripts", "shared", "containers", "benchmarks", "examples"]);
const HISTORICAL_STATUSES = new Set(["superseded", "deprecated", "historical", "archived", "retired"]);
const WIKILINK_RE = /\[\[([^\]\n]{1,200})\]\]/g;
const MD_LINK_RE = /(?<!!)\[[^\]\n]*\]\(([^)\n]{1,240})\)/g;
const PLACEHOLDER_PATH_RE = /^(?:path\/to\/|example\/)/i;
const DISALLOWED_ANCHOR_CHARS_RE = /[*?<>{}$[\]\s]/;

export function isVaultDocPath(filePath: string): boolean {
  return VAULT_DOC_EXTS.has(extname(filePath).toLowerCase());
}

const MAX_MD_FILE_BYTES = 256 * 1024;
const MD_INDEX_RESCAN_MS = 2_000;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/.*|(?:tests?\.rs)|(?:test_[^/]+\.py)|(?:[^/]+(?:\.(?:test|spec)|_test)\.[^/.]+))$/i;
const BACKTICK_RE = /`([^`\n]{2,140})`/g;
const GENERIC_DOC_BASENAMES = new Set(["readme.md", "agents.md", "contributing.md", "changelog.md"]);
const BOUNDARY_CONTRACT_EXACT = new Set("architecture.md development.md design.md contract.md openapi.yaml openapi.yml openapi.json swagger.yaml swagger.yml".split(" "));
const SUBFOLDER_BOUNDARY_DOCS = new Set(["agents.md", "claude.md", "testing.md"]);

export type DocAuthorityRole = "adr" | "reference" | "historical";
export interface IndexedDocLink { raw: string; target?: string; resolvedCanonical?: string; line: number; }
export interface IndexedDocHeading { line: number; level: number; text: string; selector: string; }
export interface IndexedCodeAnchor { raw: string; filePath: string; symbol?: string; line: number; }
export interface BrokenCodeRef { raw: string; filePath: string; symbol?: string; line: number; reason: "missing_file" | "missing_symbol"; }
export interface VaultBacklinkDetail {
  canonicalPath: string; displayPath: string; line: number; selector: string;
  kind: "wikilink" | "markdown_link" | "frontmatter_related" | "frontmatter_supersedes" | "frontmatter_superseded_by" | "backtick_citation";
  matchedBy: string; preview: string;
}
export interface VaultOutgoingDetail {
  raw: string; displayPath: string; canonicalPath?: string; line: number;
  kind: "wikilink" | "markdown_link" | "frontmatter_related" | "frontmatter_code" | "frontmatter_supersedes" | "frontmatter_superseded_by";
}
export interface MarkdownVaultContext {
  canonicalPath: string;
  displayPath: string;
  imports: string[];
  docs: string[];
  outgoingDocs: string[];
  outgoingDocDetails: VaultOutgoingDetail[];
  referencedBy: string[];
  referencedByDetails: VaultBacklinkDetail[];
  supersededBy: string[];
  supersedes: string[];
  status?: string;
  brokenCodeRefs: string[];
  brokenCodeRefDetails: BrokenCodeRef[];
  // Stale anchors on a superseded/historical/deprecated doc are frozen history
  // (AGENTS.md: "do not rewrite history to look current"), not defects of an
  // active doc, so they are classified separately from active-doc breakage.
  historicalCodeRefs: string[];
  historicalCodeRefDetails: BrokenCodeRef[];
}
export interface IndexedMarkdownDoc {
  canonicalPath: string; relFromRoot: string; mtimeMs: number;
  authorityRole: DocAuthorityRole; isDecisionDoc: boolean; owns?: string; frontmatterStatus?: string;
  codeLinks: IndexedDocLink[]; relatedLinks: IndexedDocLink[];
  supersedesLinks: IndexedDocLink[]; supersededByLinks: IndexedDocLink[];
  markdownLinks: IndexedDocLink[]; wikiLinks: IndexedDocLink[];
  codeAnchors: IndexedCodeAnchor[];
  backtickLines: Map<string, number>; backtickLowerLines: Map<string, number>;
  headings: IndexedDocHeading[]; lines: string[];
}
export interface ReverseDocMatch {
  canonicalPath: string; displayPath: string; authorityRole: DocAuthorityRole;
  linkKind: "frontmatter_code" | "frontmatter_related" | "decision_citation" | "backtick_citation";
  vaultLinkKind?: "wikilink" | "markdown_link" | "frontmatter_related" | "frontmatter_supersedes" | "frontmatter_superseded_by";
  line: number; selector: string; matchedBy: string; preview: string; score: number;
}

const markdownIndexCache = new Map<string, { scannedAt: number; docs: Map<string, IndexedMarkdownDoc>; extraRoots: Set<string>; extraDirs: Set<string> }>();
const exportedSymbolsCache = new Map<string, { mtimeMs: number; symbols: string[] }>();
const symbolVerifyCache = new Map<string, boolean>();
export function codeLanguageFamily(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (JS_TS_EXTS.has(ext)) return "js_ts";
  if (ext === ".go") return "go";
  if (ext === ".rs") return "rust";
  if (ext === ".py" || ext === ".pyi") return "python";
  if ([".c", ".h", ".cpp", ".hpp", ".cc", ".cxx"].includes(ext)) return "c_cpp";
  if ([".java", ".kt", ".kts", ".scala"].includes(ext)) return "jvm";
  return ext.slice(1) || "other";
}
export function areCompatibleCodeLanguages(pathA: string, pathB: string): boolean {
  const famA = codeLanguageFamily(pathA);
  const famB = codeLanguageFamily(pathB);
  return famA === famB || famA === "other" || famB === "other";
}
export function directoryScanTier(dirName: string, parentTier = 1): 0 | 1 | 2 {
  const lower = dirName.toLowerCase();
  return LOW_PRIORITY_DIRS.has(lower) ? 2 : HIGH_PRIORITY_CODE_DIRS.has(lower) ? 0 : parentTier === 0 ? 0 : 1;
}
export function isTestLikePath(filePath: string): boolean { return TEST_FILE_RE.test(filePath.replace(/\\/g, "/")); }
export function escapeRegExp(value: string): string { return String(value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
export function stripKnownCodeExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return CODE_EDGE_EXTS.has(ext) ? filePath.slice(0, -ext.length) : filePath;
}
export function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate).replace(/\\/g, "/");
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}
export function toDisplayRel(cwd: string, fullPath: string): string {
  const rel = relative(cwd, fullPath).replace(/\\/g, "/");
  if (rel && !rel.startsWith("../") && !isAbsolute(rel)) return rel;
  try {
    const canonRel = relative(realpathSync(cwd), fullPath).replace(/\\/g, "/");
    if (canonRel && !canonRel.startsWith("../") && !isAbsolute(canonRel)) return canonRel;
  } catch {}
  return basename(fullPath);
}
export function invalidateMarkdownDocIndex(pathHint?: string): void {
  if (!pathHint) { markdownIndexCache.clear(); exportedSymbolsCache.clear(); symbolVerifyCache.clear(); return; }
  const norm = pathHint.replace(/\\/g, "/");
  for (const [rootKey, idx] of markdownIndexCache.entries()) {
    const rk = rootKey.replace(/\\/g, "/");
    if (norm.startsWith(rk) || rk.startsWith(norm)) idx.scannedAt = 0;
  }
  for (const key of symbolVerifyCache.keys()) {
    if (key.replace(/\\/g, "/").startsWith(norm)) symbolVerifyCache.delete(key);
  }
}

function parseMarkdownHeadings(lines: string[]): IndexedDocHeading[] {
  const headings: IndexedDocHeading[] = [];
  const stack: Array<{ level: number; slug: string }> = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const level = match[1]!.length;
    const text = match[2]!.trim();
    const slug = text.toLowerCase().replace(/[`*_~[\]()]/g, "").replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-").replace(/-+/g, "-");
    if (!slug) continue;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
    const prefix = stack.map(item => item.slug).join("/");
    stack.push({ level, slug });
    headings.push({ line: i + 1, level, text, selector: `${prefix ? `${prefix}/` : ""}${slug}#${level}` });
  }
  return headings;
}

export function selectorForDocLine(doc: IndexedMarkdownDoc, displayRel: string, line: number): string {
  let active: IndexedDocHeading | undefined;
  for (const h of doc.headings) { if (h.line <= line) active = h; else break; }
  return active ? `${displayRel}::${active.selector}` : `${displayRel}:${Math.max(1, line - 2)}..${Math.min(doc.lines.length || line + 4, line + 6)}`;
}

function classifyDocRole(relFromRoot: string, rawContent: string): { authorityRole: DocAuthorityRole; isDecisionDoc: boolean } {
  const lower = relFromRoot.replace(/\\/g, "/").toLowerCase();
  const base = basename(lower);
  const head = rawContent.slice(0, 1200).toLowerCase();
  const isHistorical = /\bstatus:\s*['"]?(?:superseded|historical|archived|deprecated|retired)['"]?/.test(head)
    || /(?:^|\/)(?:archive|archived|historical|deprecated|legacy)\//.test(lower);
  const isDecisionDoc = /(?:^|\/)docs\/(?:decisions|adrs?)\//.test(lower) || /(?:^|\/)(?:adr|adrs)\//.test(lower)
    || /^(?:adr[-_]|0*\d{3,4}-)/.test(base) || /\btags:\s*\[[^\]]*\b(?:adr|decision)\b/.test(head);
  return isHistorical ? { authorityRole: "historical", isDecisionDoc } : isDecisionDoc ? { authorityRole: "adr", isDecisionDoc: true } : { authorityRole: "reference", isDecisionDoc: false };
}

function cleanVaultLinkTarget(rawValue: string): string {
  let cleaned = rawValue.trim().replace(/^`|`$/g, "").trim();
  if (cleaned.startsWith("[[") && cleaned.endsWith("]]")) {
    cleaned = cleaned.slice(2, -2).trim();
  }
  const pipeIdx = cleaned.indexOf("|");
  if (pipeIdx >= 0) cleaned = cleaned.slice(0, pipeIdx).trim();
  if (cleaned.startsWith("<") && cleaned.endsWith(">")) cleaned = cleaned.slice(1, -1).trim();
  cleaned = cleaned.replace(/#.*$/, "").replace(/\^[^\s]+$/, "").replace(/\?.*$/, "").trim();
  cleaned = cleaned.replace(/:(?:\d.*|full$|raw$|:.*)$/, "").trim();
  return cleaned;
}

function resolveDocLinkTarget(rawValue: string, mdCanonical: string, projectRoot: string): string | undefined {
  const cleaned = cleanVaultLinkTarget(rawValue);
  if (!cleaned || /^(?:https?:|mailto:|tel:|data:|javascript:)/i.test(cleaned)) return undefined;
  const candidates = [cleaned];
  if (!extname(cleaned)) {
    candidates.push(`${cleaned}.md`, `${cleaned}.mdx`, `${cleaned}.txt`);
  }
  for (const base of new Set([dirname(mdCanonical), detectNearestPackageRoot(mdCanonical, projectRoot), projectRoot])) {
    if (!base) continue;
    for (const item of candidates) {
      const candidate = isAbsolute(item) ? item : resolve(base, item);
      try { if (existsSync(candidate) && statSync(candidate).isFile()) return canonicalExistingPath(candidate); } catch {}
    }
  }
  return undefined;
}

function parseYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseFrontmatterVaultFields(lines: string[]): {
  owns?: string;
  frontmatterStatus?: string;
  supersedes: Array<{ raw: string; line: number }>;
  supersededBy: Array<{ raw: string; line: number }>;
  extraRelated: Array<{ raw: string; line: number }>;
  endLine: number;
} {
  const supersedes: Array<{ raw: string; line: number }> = [];
  const supersededBy: Array<{ raw: string; line: number }> = [];
  const extraRelated: Array<{ raw: string; line: number }> = [];
  if (lines[0]?.trim() !== "---") return { supersedes, supersededBy, extraRelated, endLine: 0 };
  let owns: string | undefined;
  let frontmatterStatus: string | undefined;
  let activeList: "supersedes" | "supersededBy" | "related" | undefined;
  let endLine = 0;
  const pushValues = (bucket: Array<{ raw: string; line: number }>, rawVal: string, lineNo: number) => {
    const trimmed = rawVal.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1);
      for (const part of inner.split(",")) {
        const v = parseYamlScalar(part);
        if (v) bucket.push({ raw: v, line: lineNo });
      }
      return;
    }
    const v = parseYamlScalar(trimmed);
    if (v) bucket.push({ raw: v, line: lineNo });
  };
  for (let i = 1; i < Math.min(lines.length, 120); i++) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed === "---" || trimmed === "...") { endLine = i + 1; break; }
    if (!trimmed || trimmed.startsWith("#")) continue;
    const listItem = /^\s+-\s+(.+?)\s*$/.exec(rawLine);
    if (listItem && activeList) {
      const bucket = activeList === "supersedes" ? supersedes : activeList === "supersededBy" ? supersededBy : extraRelated;
      pushValues(bucket, listItem[1]!, i + 1);
      continue;
    }
    activeList = undefined;
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim();
    if (key === "owns" && val) {
      owns = parseYamlScalar(val);
    } else if (key === "status" && val) {
      frontmatterStatus = parseYamlScalar(val).toLowerCase();
    } else if (key === "supersedes") {
      if (val) pushValues(supersedes, val, i + 1);
      else activeList = "supersedes";
    } else if (key === "superseded_by" || key === "supersededby") {
      if (val) pushValues(supersededBy, val, i + 1);
      else activeList = "supersededBy";
    } else if (key === "related") {
      if (val) pushValues(extraRelated, val, i + 1);
      else activeList = "related";
    }
  }
  return { ...(owns ? { owns } : {}), ...(frontmatterStatus ? { frontmatterStatus } : {}), supersedes, supersededBy, extraRelated, endLine };
}

function parseBacktickCodeAnchor(token: string, lineNo: number): IndexedCodeAnchor | undefined {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 140 || /^(?:https?:|mailto:)/i.test(trimmed)) return undefined;
  const dblIdx = trimmed.indexOf("::");
  if (dblIdx > 0) {
    const filePart = trimmed.slice(0, dblIdx).trim().replace(/^`|`$/g, "");
    const rawSym = trimmed.slice(dblIdx + 2).trim().replace(/\(\)$/, "");
    if (!filePart || !rawSym || DISALLOWED_ANCHOR_CHARS_RE.test(filePart) || filePart.includes("...")) return undefined;
    if (PLACEHOLDER_PATH_RE.test(filePart)) return undefined;
    const ext = extname(filePart).toLowerCase();
    if (!CODE_EDGE_EXTS.has(ext)) return undefined;
    if (!/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(rawSym)) return undefined;
    return { raw: `${filePart}::${rawSym}`, filePath: filePart, symbol: rawSym, line: lineNo };
  }
  if (!trimmed.includes("/")) return undefined;
  const cleaned = trimmed.replace(/#.*$/, "").replace(/:(?:\d+(?:\.\.\d+)?|full|raw)$/, "").trim();
  if (!cleaned || DISALLOWED_ANCHOR_CHARS_RE.test(cleaned) || cleaned.includes("...")) return undefined;
  if (PLACEHOLDER_PATH_RE.test(cleaned)) return undefined;
  const ext = extname(cleaned).toLowerCase();
  if (!CODE_EDGE_EXTS.has(ext)) return undefined;
  return { raw: cleaned, filePath: cleaned, line: lineNo };
}

export function indexSingleMarkdownFile(canonicalPath: string, projectRoot: string, mtimeMs: number): IndexedMarkdownDoc | undefined {
  let raw = "";
  try {
    const st = statSync(canonicalPath);
    if (!st.isFile() || st.size > MAX_MD_FILE_BYTES) return undefined;
    raw = readFileSync(canonicalPath, "utf8");
  } catch { return undefined; }

  const normalized = normalizeToLF(stripBom(raw).text);
  const { lines } = splitLogicalLines(normalized);
  const relFromRoot = relative(projectRoot, canonicalPath).replace(/\\/g, "/");
  const { authorityRole, isDecisionDoc } = classifyDocRole(relFromRoot, normalized);
  const fm = parseFrontmatterVaultFields(lines);

  const codeLinks: IndexedDocLink[] = [];
  const relatedLinks: IndexedDocLink[] = [];
  const seenRelated = new Set<string>();
  for (const ref of extractMarkdownFrontmatterRelationships(lines, canonicalPath)) {
    const rawVal = ref.value.trim();
    const target = cleanVaultLinkTarget(rawVal);
    const resolvedCanonical = resolveDocLinkTarget(rawVal, canonicalPath, projectRoot);
    const entry: IndexedDocLink = { raw: rawVal, ...(target ? { target } : {}), ...(resolvedCanonical ? { resolvedCanonical } : {}), line: ref.interval.start };
    if (ref.field === "code") {
      codeLinks.push(entry);
    } else {
      seenRelated.add(`${rawVal}\0${ref.interval.start}`);
      relatedLinks.push(entry);
    }
  }
  for (const relItem of fm.extraRelated) {
    const key = `${relItem.raw}\0${relItem.line}`;
    if (seenRelated.has(key)) continue;
    seenRelated.add(key);
    const target = cleanVaultLinkTarget(relItem.raw);
    const resolvedCanonical = resolveDocLinkTarget(relItem.raw, canonicalPath, projectRoot);
    relatedLinks.push({ raw: relItem.raw, ...(target ? { target } : {}), ...(resolvedCanonical ? { resolvedCanonical } : {}), line: relItem.line });
  }
  const supersedesLinks: IndexedDocLink[] = fm.supersedes.map(item => {
    const target = cleanVaultLinkTarget(item.raw);
    const resolvedCanonical = resolveDocLinkTarget(item.raw, canonicalPath, projectRoot);
    return { raw: item.raw, ...(target ? { target } : {}), ...(resolvedCanonical ? { resolvedCanonical } : {}), line: item.line };
  });
  const supersededByLinks: IndexedDocLink[] = fm.supersededBy.map(item => {
    const target = cleanVaultLinkTarget(item.raw);
    const resolvedCanonical = resolveDocLinkTarget(item.raw, canonicalPath, projectRoot);
    return { raw: item.raw, ...(target ? { target } : {}), ...(resolvedCanonical ? { resolvedCanonical } : {}), line: item.line };
  });

  const markdownLinks: IndexedDocLink[] = [];
  const wikiLinks: IndexedDocLink[] = [];
  const codeAnchors: IndexedCodeAnchor[] = [];
  const seenAnchorRaw = new Set<string>();
  const backtickLines = new Map<string, number>();
  const backtickLowerLines = new Map<string, number>();
  const rec = (tok: string, lineNo: number) => {
    if (!tok) return;
    if (!backtickLines.has(tok)) backtickLines.set(tok, lineNo);
    const low = tok.toLowerCase();
    if (!backtickLowerLines.has(low)) backtickLowerLines.set(low, lineNo);
  };
  let inFence = false;
  const bodyStartIdx = fm.endLine > 0 ? fm.endLine : 0;
  for (let i = bodyStartIdx; i < lines.length; i++) {
    const lineText = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(lineText)) { inFence = !inFence; continue; }
    if (inFence) continue;

    BACKTICK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BACKTICK_RE.exec(lineText)) !== null) {
      const token = m[1]!.trim();
      if (!token) continue;
      rec(token, i + 1);
      const stripped = token.replace(/#.*$/, "").replace(/:(?:\d.*|full$|raw$|:.*)$/, "").replace(/\(\)$/, "").trim();
      if (stripped && stripped !== token) rec(stripped, i + 1);
      if (stripped.includes("/")) {
        const b = basename(stripped);
        const bStem = b ? basename(b, extname(b)).toLowerCase() : "";
        if (b && b.includes(".") && !GENERIC_STEMS.has(bStem)) rec(b, i + 1);
      }
      const anchor = parseBacktickCodeAnchor(token, i + 1);
      if (anchor && !seenAnchorRaw.has(anchor.raw)) {
        seenAnchorRaw.add(anchor.raw);
        codeAnchors.push(anchor);
      }
    }

    // Strip inline code spans before extracting prose Markdown links & Obsidian [[wikilinks]].
    const proseOnly = lineText.replace(/`[^`\n]*`/g, "");
    WIKILINK_RE.lastIndex = 0;
    while ((m = WIKILINK_RE.exec(proseOnly)) !== null) {
      const rawInner = m[1]!.trim();
      const target = cleanVaultLinkTarget(rawInner);
      if (!target) continue;
      const resolvedCanonical = resolveDocLinkTarget(target, canonicalPath, projectRoot);
      wikiLinks.push({ raw: rawInner, target, ...(resolvedCanonical ? { resolvedCanonical } : {}), line: i + 1 });
    }

    MD_LINK_RE.lastIndex = 0;
    while ((m = MD_LINK_RE.exec(proseOnly)) !== null) {
      const rawHref = m[1]!.trim().split(/\s+/)[0] ?? "";
      if (!rawHref || rawHref.startsWith("#") || /^(?:https?:|mailto:|tel:|data:|javascript:)/i.test(rawHref)) continue;
      const target = cleanVaultLinkTarget(rawHref);
      if (!target) continue;
      const resolvedCanonical = resolveDocLinkTarget(target, canonicalPath, projectRoot);
      markdownLinks.push({ raw: rawHref, target, ...(resolvedCanonical ? { resolvedCanonical } : {}), line: i + 1 });
    }
  }
  return {
    canonicalPath, relFromRoot, mtimeMs, authorityRole, isDecisionDoc,
    ...(fm.owns ? { owns: fm.owns } : {}),
    ...(fm.frontmatterStatus ? { frontmatterStatus: fm.frontmatterStatus } : {}),
    codeLinks, relatedLinks, supersedesLinks, supersededByLinks, markdownLinks, wikiLinks, codeAnchors,
    backtickLines, backtickLowerLines, headings: parseMarkdownHeadings(lines), lines,
  };
}

function collectMarkdownFiles(dir: string, out: string[], recursive: boolean, maxFiles: number, depth = 0): void {
  if (out.length >= maxFiles || depth > 6) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (out.length >= maxFiles) break;
    if (ent.isDirectory()) { if (recursive && !SKIP_DIRS.has(ent.name)) collectMarkdownFiles(join(dir, ent.name), out, true, maxFiles, depth + 1); }
    else if (ent.isFile() && isVaultDocPath(ent.name)) out.push(join(dir, ent.name));
  }
}

function resolveFocusVaultSubdir(canonRoot: string, focusPath?: string): string | undefined {
  if (!focusPath) return undefined;
  try {
    const abs = isAbsolute(focusPath) ? focusPath : resolve(canonRoot, focusPath);
    const dir = existsSync(abs) && statSync(abs).isDirectory() ? abs : dirname(abs);
    const canonDir = canonicalExistingPath(dir);
    if (!isInsideRoot(canonRoot, canonDir)) return undefined;
    const rel = relative(canonRoot, canonDir).replace(/\\/g, "/");
    const top = rel.split("/")[0];
    if (!top || SKIP_DIRS.has(top)) return undefined;
    if (CODE_HEAVY_TOP_DIRS.has(top.toLowerCase())) return canonDir;
    return join(canonRoot, top);
  } catch {
    return undefined;
  }
}

export function getMarkdownDocIndex(projectRoot: string, focusPath?: string): Map<string, IndexedMarkdownDoc> {
  if (!projectRoot || isUnsafePreparationRoot(projectRoot)) return new Map();
  let canonRoot = projectRoot;
  try { canonRoot = canonicalExistingPath(projectRoot); } catch {}
  const now = Date.now();
  let entry = markdownIndexCache.get(canonRoot);
  const pkgRoot = focusPath ? detectNearestPackageRoot(focusPath, canonRoot) : canonRoot;
  const focusSubdir = resolveFocusVaultSubdir(canonRoot, focusPath);
  const needExtra = Boolean(
    (pkgRoot && pkgRoot !== canonRoot && (!entry || !entry.extraRoots.has(pkgRoot)))
    || (focusSubdir && (!entry || !entry.extraDirs.has(focusSubdir))),
  );

  if (!entry) {
    entry = { scannedAt: 0, docs: new Map(), extraRoots: new Set(), extraDirs: new Set() };
    if (markdownIndexCache.size >= 16) markdownIndexCache.delete(markdownIndexCache.keys().next().value!);
    markdownIndexCache.set(canonRoot, entry);
  }
  if (pkgRoot && pkgRoot !== canonRoot) entry.extraRoots.add(pkgRoot);
  if (focusSubdir) entry.extraDirs.add(focusSubdir);

  if (entry.scannedAt === 0 || (now - entry.scannedAt) > MD_INDEX_RESCAN_MS || needExtra) {
    const discovered: string[] = [];
    const maxDocs = 500;
    collectMarkdownFiles(canonRoot, discovered, false, maxDocs);
    for (const subName of VAULT_ROOT_DIRS) {
      const sub = join(canonRoot, subName);
      if (existsSync(sub)) collectMarkdownFiles(sub, discovered, true, maxDocs);
    }
    if (existsSync(join(canonRoot, ".pi", "goals"))) {
      collectMarkdownFiles(join(canonRoot, ".pi", "goals"), discovered, true, maxDocs);
    }
    for (const extraDir of entry.extraDirs) {
      if (existsSync(extraDir)) collectMarkdownFiles(extraDir, discovered, true, maxDocs);
    }
    for (const extra of entry.extraRoots) {
      collectMarkdownFiles(extra, discovered, false, maxDocs);
      if (existsSync(join(extra, "docs"))) collectMarkdownFiles(join(extra, "docs"), discovered, true, maxDocs);
    }
    for (const wsDir of ["extensions", "packages"]) {
      const wsPath = join(canonRoot, wsDir);
      if (!existsSync(wsPath)) continue;
      try {
        for (const kid of readdirSync(wsPath, { withFileTypes: true })) {
          if (kid.isDirectory() && !SKIP_DIRS.has(kid.name) && existsSync(join(wsPath, kid.name, "docs"))) {
            collectMarkdownFiles(join(wsPath, kid.name, "docs"), discovered, true, maxDocs);
          }
        }
      } catch {}
    }
    // Discover custom top-level vault/knowledge folders (non-code-heavy, non-skipped) within budget.
    if (discovered.length < maxDocs) {
      const knownVaultSet = new Set(VAULT_ROOT_DIRS);
      try {
        for (const topEnt of readdirSync(canonRoot, { withFileTypes: true })) {
          if (discovered.length >= maxDocs) break;
          if (!topEnt.isDirectory()) continue;
          if (topEnt.name.startsWith(".") || SKIP_DIRS.has(topEnt.name)) continue;
          const lower = topEnt.name.toLowerCase();
          if (knownVaultSet.has(lower) || CODE_HEAVY_TOP_DIRS.has(lower)) continue;
          collectMarkdownFiles(join(canonRoot, topEnt.name), discovered, true, maxDocs, 2);
        }
      } catch {}
    }
    const active = new Set<string>();
    for (const rawPath of discovered) {
      try {
        const canon = canonicalExistingPath(rawPath);
        const mtimeMs = statSync(canon).mtimeMs;
        active.add(canon);
        if (entry.docs.get(canon)?.mtimeMs === mtimeMs) continue;
        const parsed = indexSingleMarkdownFile(canon, canonRoot, mtimeMs);
        if (parsed) entry.docs.set(canon, parsed); else entry.docs.delete(canon);
      } catch {}
    }
    for (const k of entry.docs.keys()) if (!active.has(k)) entry.docs.delete(k);
    entry.scannedAt = now;
  } else {
    for (const [canon, doc] of entry.docs.entries()) {
      try {
        const mtimeMs = statSync(canon).mtimeMs;
        if (mtimeMs !== doc.mtimeMs) {
          const refreshed = indexSingleMarkdownFile(canon, canonRoot, mtimeMs);
          if (refreshed) entry.docs.set(canon, refreshed); else entry.docs.delete(canon);
        }
      } catch { entry.docs.delete(canon); }
    }
  }
  return entry.docs;
}

export function resolveVaultLinkCanonical(
  link: IndexedDocLink,
  fromDoc: IndexedMarkdownDoc,
  docsIndex: Map<string, IndexedMarkdownDoc>,
  projectRoot: string,
): string | undefined {
  if (link.resolvedCanonical && existsSync(link.resolvedCanonical)) return link.resolvedCanonical;
  const target = (link.target ?? cleanVaultLinkTarget(link.raw)).trim();
  if (!target || /^(?:https?:|mailto:|tel:|data:|javascript:)/i.test(target)) return undefined;
  const direct = resolveDocLinkTarget(target, fromDoc.canonicalPath, projectRoot);
  if (direct) return direct;

  const normTarget = target.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  const normTargetNoExt = normTarget.replace(/\.(?:md|mdx|txt)$/i, "");
  if (!normTargetNoExt) return undefined;

  if (normTarget.includes("/")) {
    const pathMatches: string[] = [];
    for (const candidate of docsIndex.values()) {
      const relLow = candidate.relFromRoot.toLowerCase();
      const relNoExt = relLow.replace(/\.(?:md|mdx|txt)$/i, "");
      if (relLow === normTarget || relNoExt === normTargetNoExt || relLow.endsWith(`/${normTarget}`) || relNoExt.endsWith(`/${normTargetNoExt}`)) {
        pathMatches.push(candidate.canonicalPath);
      }
    }
    return pathMatches.length === 1 ? pathMatches[0] : undefined;
  }

  // Basename resolution: prefer same-directory exact match, then unique basename across the entire vault.
  const fromDir = dirname(fromDoc.canonicalPath);
  const sameDirMatches: string[] = [];
  const vaultMatches: string[] = [];
  for (const candidate of docsIndex.values()) {
    const baseLow = basename(candidate.canonicalPath).toLowerCase();
    const stemLow = baseLow.replace(/\.(?:md|mdx|txt)$/i, "");
    if (baseLow === normTarget || stemLow === normTargetNoExt) {
      vaultMatches.push(candidate.canonicalPath);
      if (dirname(candidate.canonicalPath) === fromDir) sameDirMatches.push(candidate.canonicalPath);
    }
  }
  if (sameDirMatches.length === 1) return sameDirMatches[0];
  return vaultMatches.length === 1 ? vaultMatches[0] : undefined;
}

export function extractPrimaryExportedSymbols(canonicalPath: string): string[] {
  let mtimeMs = 0;
  try { mtimeMs = statSync(canonicalPath).mtimeMs; } catch { return []; }
  const cached = exportedSymbolsCache.get(canonicalPath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.symbols;
  let sample = "";
  let fd = -1;
  try {
    const buf = Buffer.allocUnsafe(16_384);
    fd = openSync(canonicalPath, "r");
    sample = buf.toString("utf8", 0, readSync(fd, buf, 0, 16_384, 0));
  } catch { return []; } finally { if (fd >= 0) try { closeSync(fd); } catch {} }

  const symbols: string[] = [];
  const seen = new Set<string>();
  const patterns = [
    /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm,
    /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
    /^\s*func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)/gm,
    /^\s*type\s+([A-Z][A-Za-z0-9_]*)\b/gm,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(sample)) !== null && symbols.length < 16) {
      const name = m[1];
      if (!name || name.length < 4 || seen.has(name) || /^(?:default|index|main|init|type|data|item|args|opts|props|state|value|error|result|config)$/i.test(name)) continue;
      seen.add(name);
      symbols.push(name);
    }
    if (symbols.length >= 16) break;
  }
  if (exportedSymbolsCache.size >= 2_048) exportedSymbolsCache.delete(exportedSymbolsCache.keys().next().value!);
  exportedSymbolsCache.set(canonicalPath, { mtimeMs, symbols });
  return symbols;
}

export function findReverseMarkdownDocs(params: {
  cwd: string; canonicalPath: string; projectRoot: string; symbolHint?: string; includeBacktickCitations?: boolean;
}): ReverseDocMatch[] {
  const { cwd, canonicalPath, projectRoot } = params;
  const docs = getMarkdownDocIndex(projectRoot, canonicalPath);
  if (docs.size === 0) return [];
  const relFromRoot = relative(projectRoot, canonicalPath).replace(/\\/g, "/");
  const pkgRoot = detectNearestPackageRoot(canonicalPath, projectRoot);
  const relFromPkg = pkgRoot !== projectRoot ? relative(pkgRoot, canonicalPath).replace(/\\/g, "/") : relFromRoot;
  const baseName = basename(canonicalPath);
  const stem = basename(canonicalPath, extname(canonicalPath));
  const nonGenericBase = !GENERIC_STEMS.has(stem.toLowerCase()) && baseName.length >= 4 ? baseName : undefined;
  const exported = CODE_EDGE_EXTS.has(extname(canonicalPath).toLowerCase()) ? extractPrimaryExportedSymbols(canonicalPath) : [];
  const targetSymbols = params.symbolHint ? [params.symbolHint, ...exported.filter(s => s !== params.symbolHint)] : exported;
  const matches: ReverseDocMatch[] = [];

  for (const doc of docs.values()) {
    if (doc.canonicalPath === canonicalPath) continue;
    const docPkgRoot = detectNearestPackageRoot(doc.canonicalPath, projectRoot);
    const samePkg = pkgRoot !== projectRoot && docPkgRoot === pkgRoot;
    const allowUnqualifiedMatch = pkgRoot === projectRoot ? docPkgRoot === projectRoot : samePkg;
    let best: ReverseDocMatch | undefined;
    const consider = (
      linkKind: ReverseDocMatch["linkKind"],
      line: number,
      matchedBy: string,
      score: number,
      vaultLinkKind?: ReverseDocMatch["vaultLinkKind"],
    ) => {
      if (best && best.score >= score) return;
      const display = toDisplayRel(cwd, doc.canonicalPath);
      best = {
        canonicalPath: doc.canonicalPath, displayPath: display, authorityRole: doc.authorityRole, linkKind,
        ...(vaultLinkKind ? { vaultLinkKind } : {}),
        line, selector: selectorForDocLine(doc, display, line), matchedBy,
        preview: (doc.lines[line - 1] ?? "").trim().slice(0, 160), score,
      };
    };
    for (const l of doc.codeLinks) {
      if (l.resolvedCanonical === canonicalPath || l.raw === relFromRoot || (samePkg && (l.raw === relFromPkg || l.raw.endsWith(`/${relFromPkg}`)))) {
        consider("frontmatter_code", l.line, `code: ${l.raw}`, doc.isDecisionDoc ? 120 : 100);
      }
    }
    for (const l of doc.supersedesLinks) {
      if (resolveVaultLinkCanonical(l, doc, docs, projectRoot) === canonicalPath) {
        consider("frontmatter_related", l.line, `supersedes: ${l.raw}`, 115, "frontmatter_supersedes");
      }
    }
    for (const l of doc.supersededByLinks) {
      if (resolveVaultLinkCanonical(l, doc, docs, projectRoot) === canonicalPath) {
        consider("frontmatter_related", l.line, `superseded_by: ${l.raw}`, 105, "frontmatter_superseded_by");
      }
    }
    for (const l of doc.relatedLinks) {
      const resolved = resolveVaultLinkCanonical(l, doc, docs, projectRoot);
      if (resolved === canonicalPath || l.raw === relFromRoot || (samePkg && l.raw === relFromPkg)) {
        consider("frontmatter_related", l.line, `related: ${l.raw}`, doc.isDecisionDoc ? 95 : 82, "frontmatter_related");
      }
    }
    for (const l of doc.wikiLinks) {
      if (resolveVaultLinkCanonical(l, doc, docs, projectRoot) === canonicalPath) {
        consider("frontmatter_related", l.line, `[[${l.raw}]]`, doc.isDecisionDoc ? 92 : 85, "wikilink");
      }
    }
    for (const l of doc.markdownLinks) {
      if (resolveVaultLinkCanonical(l, doc, docs, projectRoot) === canonicalPath) {
        consider("frontmatter_related", l.line, `md:${l.raw}`, doc.isDecisionDoc ? 90 : 80, "markdown_link");
      }
    }
    if (doc.isDecisionDoc || params.includeBacktickCitations) {
      const kind = doc.isDecisionDoc ? "decision_citation" : "backtick_citation";
      const relLine = doc.backtickLines.get(relFromRoot) ?? (samePkg ? doc.backtickLines.get(relFromPkg) : undefined);
      if (relLine !== undefined) consider(kind, relLine, samePkg ? relFromPkg : relFromRoot, doc.isDecisionDoc ? 85 : 65);
      else if (nonGenericBase && allowUnqualifiedMatch) {
        const baseLine = doc.backtickLines.get(nonGenericBase) ?? doc.backtickLowerLines.get(nonGenericBase.toLowerCase());
        if (baseLine !== undefined) consider(kind, baseLine, nonGenericBase, doc.isDecisionDoc ? 80 : 55);
        else if (doc.isDecisionDoc) {
          const idx = doc.lines.findIndex(l => new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegExp(nonGenericBase)}(?![A-Za-z0-9_./-])`).test(l));
          if (idx >= 0) consider("decision_citation", idx + 1, nonGenericBase, 72);
        }
      }
      if (allowUnqualifiedMatch) {
        for (const sym of targetSymbols.slice(0, 8)) {
          if (sym.length < 6) continue;
          const symLine = doc.backtickLines.get(sym);
          if (symLine !== undefined) { consider(kind, symLine, sym, doc.isDecisionDoc ? 78 : 50); break; }
        }
      }
    }
    if (best) matches.push(best);
  }
  return matches.sort((a, b) => b.score - a.score || a.displayPath.localeCompare(b.displayPath));
}

export function findOwningBoundaryDocs(cwd: string, canonicalPath: string, projectRoot: string): { boundaryDir: string; docs: string[] } {
  const found: string[] = [];
  const seen = new Set<string>();
  let cur = dirname(canonicalPath);
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return projectRoot; } })();
  const pkgRoot = detectNearestPackageRoot(canonicalPath, canonRoot);
  let boundaryDir = pkgRoot || dirname(canonicalPath);
  let foundDedicated = false;
  const add = (candidate: string) => {
    if (candidate === canonicalPath) return;
    try {
      const canon = canonicalExistingPath(candidate);
      if (canon === canonicalPath || seen.has(canon) || !statSync(canon).isFile()) return;
      seen.add(canon);
      found.push(toDisplayRel(cwd, canon));
    } catch {}
  };
  for (let depth = 0; depth < 8; depth++) {
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { break; }
    const isRepoRoot = cur === canonRoot || cur === projectRoot;
    let dirHasArch = false;
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const lower = ent.name.toLowerCase();
      if (BOUNDARY_CONTRACT_EXACT.has(lower) || (!isRepoRoot && SUBFOLDER_BOUNDARY_DOCS.has(lower)) || (lower.endsWith(".proto") && (depth <= 2 || cur === pkgRoot))) {
        add(join(cur, ent.name));
        dirHasArch = true;
      }
    }
    if (depth <= 2 || cur === pkgRoot) {
      for (const sub of ["proto", "rpc"]) {
        const subDir = join(cur, sub);
        if (!existsSync(subDir)) continue;
        try {
          for (const ent of readdirSync(subDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (ent.isFile() && ent.name.toLowerCase().endsWith(".proto")) { add(join(subDir, ent.name)); if (found.length >= 6) break; }
          }
        } catch {}
      }
    }
    if (dirHasArch && !foundDedicated) { boundaryDir = cur; foundDedicated = true; }
    if (isRepoRoot || dirname(cur) === cur) break;
    cur = dirname(cur);
  }
  return { boundaryDir, docs: found.slice(0, 4) };
}
interface SymbolRangeCandidate {
  defLine: number;
  bodyStart: number;
  bodyEnd: number;
}

interface ContainerSpan {
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  braceBody: boolean;
}

function extractSymbolRangeCandidates(data: Record<string, unknown> | undefined): SymbolRangeCandidate[] {
  if (data?.found !== true) return [];
  const out: SymbolRangeCandidate[] = [];
  if (Array.isArray(data.all) && data.all.length > 0) {
    for (const item of data.all) {
      const rec = item as Record<string, unknown> | undefined;
      const bodyStart = typeof rec?.bodyStart === "number" ? rec.bodyStart : undefined;
      const bodyEnd = typeof rec?.bodyEnd === "number" ? rec.bodyEnd : undefined;
      const defLine = typeof rec?.defLine === "number" ? rec.defLine : bodyStart;
      if (defLine !== undefined && bodyStart !== undefined && bodyEnd !== undefined) {
        out.push({ defLine, bodyStart, bodyEnd });
      }
    }
    if (out.length > 0) return out;
  }
  const bodyStart = typeof data.bodyStart === "number" ? data.bodyStart : undefined;
  const bodyEnd = typeof data.bodyEnd === "number" ? data.bodyEnd : undefined;
  const defLine = typeof data.defLine === "number" ? data.defLine : bodyStart;
  if (defLine !== undefined && bodyStart !== undefined && bodyEnd !== undefined) {
    out.push({ defLine, bodyStart, bodyEnd });
  }
  return out;
}

function buildLineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function lineRangeOffsets(lineStarts: number[], srcLength: number, startLine: number, endLine: number): { startOffset: number; endOffset: number } {
  const clampedStart = Math.max(1, Math.min(lineStarts.length, startLine));
  const clampedEnd = Math.max(clampedStart, Math.min(lineStarts.length, endLine));
  const startOffset = lineStarts[clampedStart - 1] ?? 0;
  const endOffset = clampedEnd < lineStarts.length ? lineStarts[clampedEnd]! : srcLength;
  return { startOffset, endOffset };
}

function findMatchingCloseBrace(src: string, openBraceIdx: number): number {
  let depth = 0;
  let i = openBraceIdx;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * Replace comments, string literals, and nested `{...}` interiors with spaces
 * (preserving newlines and string length). When `keepOuterBraces` is true, the
 * depth-0 `{` and `}` characters themselves stay visible so container headers
 * ending in `{` remain matchable at exact indices.
 */
function maskToDepthZero(src: string, keepOuterBraces: boolean): string {
  const chars: string[] = [];
  let depth = 0;
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      chars.push(" ", " ");
      i += 2;
      while (i < src.length && src[i] !== "\n") { chars.push(" "); i++; }
      continue;
    }
    if (ch === "/" && next === "*") {
      chars.push(" ", " ");
      i += 2;
      while (i < src.length) {
        if (src[i] === "*" && src[i + 1] === "/") { chars.push(" ", " "); i += 2; break; }
        chars.push(src[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      chars.push(" ");
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          chars.push(" ");
          if (i + 1 < src.length) chars.push(src[i + 1] === "\n" ? "\n" : " ");
          i += 2;
          continue;
        }
        if (src[i] === quote) { chars.push(" "); i++; break; }
        chars.push(src[i] === "\n" ? "\n" : " ");
        i++;
      }
      continue;
    }
    if (ch === "{") {
      chars.push(depth === 0 && keepOuterBraces ? "{" : " ");
      depth++;
      i++;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth--;
      chars.push(depth === 0 && keepOuterBraces ? "}" : " ");
      i++;
      continue;
    }
    chars.push(depth === 0 ? ch : (ch === "\n" ? "\n" : " "));
    i++;
  }
  return chars.join("");
}

function findSourceContainerSpans(
  rawSource: string,
  lineStarts: number[],
  parentName: string,
  outer: ContainerSpan,
): ContainerSpan[] {
  const slice = rawSource.slice(outer.startOffset, outer.endOffset);
  const masked = maskToDepthZero(slice, true);
  const escaped = escapeRegExp(parentName);
  const containerRe = new RegExp(
    `\\b(?:(?:namespace|module|class|interface|enum|struct|trait|mod|object)\\s+${escaped}\\b[^{;\\n]*\\{|impl(?:\\s*<[^>{;\\n]*>)?\\s+(?:[A-Za-z0-9_:<>,\\s]+\\s+for\\s+)?${escaped}\\b[^{;\\n]*\\{|(?:const|let|var)\\s+${escaped}\\b[^=\\n]*=\\s*\\{)`,
    "g",
  );
  const spans: ContainerSpan[] = [];
  let m: RegExpExecArray | null;
  while ((m = containerRe.exec(masked)) !== null) {
    const openIdx = outer.startOffset + m.index + m[0].length - 1;
    if (rawSource[openIdx] !== "{") continue;
    const closeIdx = findMatchingCloseBrace(rawSource, openIdx);
    if (closeIdx <= openIdx || closeIdx > outer.endOffset) continue;
    const startLine = lineNumberAt(lineStarts, outer.startOffset + m.index);
    const endLine = lineNumberAt(lineStarts, closeIdx);
    spans.push({ startLine, endLine, startOffset: openIdx + 1, endOffset: closeIdx, braceBody: true });
  }
  return spans;
}

function blockLabelMatchesSymbol(label: string, name: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  if (trimmed === name || trimmed.endsWith(` ${name}`)) return true;
  return new RegExp(`\\b${escapeRegExp(name)}$`).test(trimmed);
}

function hasDirectMemberDeclaration(bodyText: string, member: string, braceDelimited: boolean): boolean {
  const esc = escapeRegExp(member);
  if (braceDelimited) {
    const top = maskToDepthZero(bodyText, true);
    const declRe = new RegExp(
      `\\b(?:function\\*?|class|interface|type|const|let|var|enum|namespace|module|fn|struct|trait|def|func|mod)\\s+${esc}\\b`
      + `|(?:^|[;{},\\n])\\s*(?:(?:export|public|private|protected|static|readonly|abstract|override|async|declare|get|set|pub|mut)\\s+)*\\*?${esc}\\s*(?:<[^>;\\n]*>)?\\s*(?:\\([^)]*\\)\\s*(?::[^{;\\n]+)?\\{|\\??\\s*[:=]|,)`
      + `|(?:^|[;{},\\n])\\s*(?:public|private|protected|static|readonly|abstract|override|async|declare|get|set)\\s+\\*?${esc}\\s*(?:<[^>;\\n]*>)?\\s*\\(`,
    );
    return declRe.test(top);
  }
  const declRe = new RegExp(
    `\\b(?:def|async\\s+def|class|function\\*?|fn|func|const|let|var|type|interface|enum|struct|trait|mod)\\s+${esc}\\b`
    + `|(?:^|\\n)[ \\t]+${esc}\\s*(?::[^=\\n]+)?=`,
  );
  return declRe.test(bodyText);
}

async function querySymbolRange(
  projectRoot: string,
  canonicalFile: string,
  name: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  try {
    const out = await callPiNav({
      root: projectRoot,
      operation: "pi_nav_symbol_range",
      args: { path: canonicalFile, name },
      timeoutMs: 800,
      signal,
    });
    return out?.structured?.data as Record<string, unknown> | undefined;
  } catch {
    return undefined;
  }
}

async function queryOutlineBlocks(
  projectRoot: string,
  canonicalFile: string,
  signal?: AbortSignal,
): Promise<Array<{ start: number; end: number; label: string }>> {
  try {
    const out = await callPiNav({
      root: projectRoot,
      operation: "pi_nav_outline",
      args: { path: canonicalFile, mode: "blocks" },
      timeoutMs: 800,
      signal,
    });
    const raw = (out?.structured?.data as Record<string, unknown> | undefined)?.blocks;
    if (!Array.isArray(raw)) return [];
    const blocks: Array<{ start: number; end: number; label: string }> = [];
    for (const item of raw) {
      const rec = item as Record<string, unknown> | undefined;
      if (typeof rec?.start === "number" && typeof rec?.end === "number" && typeof rec?.label === "string") {
        blocks.push({ start: rec.start, end: rec.end, label: rec.label });
      }
    }
    return blocks;
  } catch {
    return [];
  }
}

async function verifyQualifiedSymbolInFile(
  projectRoot: string,
  canonicalFile: string,
  symbol: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return true;
  // 1. Exact qualified symbol match via pi-nav (if the grammar indexes qualified names directly).
  const exactData = await querySymbolRange(projectRoot, canonicalFile, symbol, signal);
  if (exactData?.found === true) return true;

  const parts = symbol.split(".").filter(Boolean);
  if (parts.length < 2) return false;
  const parentParts = parts.slice(0, -1);
  const member = parts[parts.length - 1]!;

  let rawSource: string;
  try {
    rawSource = normalizeToLF(stripBom(readFileSync(canonicalFile, "utf8")).text);
  } catch {
    return false;
  }
  const lineStarts = buildLineStarts(rawSource);
  const totalLines = lineStarts.length;

  let outlineBlocksPromise: Promise<Array<{ start: number; end: number; label: string }>> | undefined;
  const getOutlineBlocks = () => {
    outlineBlocksPromise ??= queryOutlineBlocks(projectRoot, canonicalFile, signal);
    return outlineBlocksPromise;
  };

  const dedupeSpans = (spans: ContainerSpan[]): ContainerSpan[] => {
    const byKey = new Map<string, ContainerSpan>();
    for (const span of spans) {
      const key = `${span.startLine}:${span.endLine}`;
      const prev = byKey.get(key);
      if (!prev || (span.braceBody && !prev.braceBody)) {
        byKey.set(key, span);
      }
    }
    return [...byKey.values()];
  };

  // 2. Narrow parent spans segment-by-segment (`Parent` or `A` -> `B`).
  let currentSpans: ContainerSpan[] = [{
    startLine: 1,
    endLine: totalLines,
    startOffset: 0,
    endOffset: rawSource.length,
    braceBody: false,
  }];

  // Also support TypeScript dotted namespace declarations (`namespace A.B { ... }`).
  if (parentParts.length >= 2) {
    const joinedParent = parentParts.join(".");
    const dottedSpans = findSourceContainerSpans(rawSource, lineStarts, joinedParent, currentSpans[0]!);
    if (dottedSpans.length > 0) {
      currentSpans = dedupeSpans(dottedSpans);
    } else {
      currentSpans = await resolveParentChain(currentSpans);
    }
  } else {
    currentSpans = await resolveParentChain(currentSpans);
  }

  async function resolveParentChain(initial: ContainerSpan[]): Promise<ContainerSpan[]> {
    let spans = initial;
    for (const parentName of parentParts) {
      if (signal?.aborted) return spans;
      const nextSpans: ContainerSpan[] = [];
      const parentData = await querySymbolRange(projectRoot, canonicalFile, parentName, signal);
      const astCandidates = extractSymbolRangeCandidates(parentData);
      for (const outer of spans) {
        for (const cand of astCandidates) {
          if (cand.bodyStart >= outer.startLine && cand.bodyEnd <= outer.endLine) {
            const { startOffset, endOffset } = lineRangeOffsets(lineStarts, rawSource.length, cand.bodyStart, cand.bodyEnd);
            nextSpans.push({
              startLine: cand.bodyStart,
              endLine: cand.bodyEnd,
              startOffset,
              endOffset,
              braceBody: false,
            });
          }
        }
        for (const srcSpan of findSourceContainerSpans(rawSource, lineStarts, parentName, outer)) {
          nextSpans.push(srcSpan);
        }
      }
      if (nextSpans.length === 0) {
        const blocks = await getOutlineBlocks();
        for (const outer of spans) {
          for (const block of blocks) {
            if (block.start >= outer.startLine && block.end <= outer.endLine && blockLabelMatchesSymbol(block.label, parentName)) {
              const { startOffset, endOffset } = lineRangeOffsets(lineStarts, rawSource.length, block.start, block.end);
              nextSpans.push({
                startLine: block.start,
                endLine: block.end,
                startOffset,
                endOffset,
                braceBody: false,
              });
            }
          }
        }
      }
      spans = dedupeSpans(nextSpans);
      if (spans.length === 0) return [];
    }
    return spans;
  }

  // Parent container does not exist in this file — NEVER match an unrelated top-level symbol!
  if (currentSpans.length === 0) return false;
  if (signal?.aborted) return true;

  const lastParentName = parentParts[parentParts.length - 1]!;

  // 3a. Verify `member` via `pi_nav_symbol_range` strictly inside a resolved parent span.
  const memberData = await querySymbolRange(projectRoot, canonicalFile, member, signal);
  const memberCandidates = extractSymbolRangeCandidates(memberData);
  for (const cand of memberCandidates) {
    for (const span of currentSpans) {
      if (span.startLine === span.endLine && span.braceBody) {
        // Single-line brace container (e.g. `namespace Auth { ... } export function missing() {}`):
        // defer to exact brace-slice check below so a same-line sibling outside `}` cannot match.
        continue;
      }
      const isSameSpanAsParent = cand.bodyStart === span.startLine && cand.bodyEnd === span.endLine && member === lastParentName;
      if (isSameSpanAsParent) continue;
      if (cand.defLine >= span.startLine && cand.defLine <= span.endLine && cand.bodyEnd <= span.endLine) {
        return true;
      }
    }
  }

  // 3b. Verify `member` via `pi_nav_outline` blocks strictly inside a resolved parent span.
  if (currentSpans.some(span => span.endLine > span.startLine)) {
    const blocks = await getOutlineBlocks();
    for (const block of blocks) {
      if (!blockLabelMatchesSymbol(block.label, member)) continue;
      for (const span of currentSpans) {
        const isSameBlockAsParent = block.start === span.startLine && block.end === span.endLine && member === lastParentName;
        if (isSameBlockAsParent) continue;
        if (block.start >= span.startLine && block.end <= span.endLine) {
          return true;
        }
      }
    }
  }

  // 3c. Verify direct member declaration strictly inside the parent's scoped body text
  // (handles TS `namespace`, object literals, enum/interface members, single-line blocks).
  for (const span of currentSpans) {
    if (span.braceBody) {
      if (hasDirectMemberDeclaration(rawSource.slice(span.startOffset, span.endOffset), member, true)) {
        return true;
      }
      continue;
    }
    const spanText = rawSource.slice(span.startOffset, span.endOffset);
    const openRel = spanText.indexOf("{");
    if (openRel >= 0) {
      const openAbs = span.startOffset + openRel;
      const closeAbs = findMatchingCloseBrace(rawSource, openAbs);
      if (closeAbs > openAbs && closeAbs <= span.endOffset) {
        if (hasDirectMemberDeclaration(rawSource.slice(openAbs + 1, closeAbs), member, true)) {
          return true;
        }
        continue;
      }
    }
    if (span.endLine > span.startLine) {
      const innerOffsets = lineRangeOffsets(lineStarts, rawSource.length, span.startLine + 1, span.endLine);
      if (hasDirectMemberDeclaration(rawSource.slice(innerOffsets.startOffset, innerOffsets.endOffset), member, false)) {
        return true;
      }
    }
  }

  // 3d. Go receiver methods (`func (s *Server) Handle() {}` / `func (Server) Handle() {}`)
  // live at package scope outside the struct's `{...}` span.
  if (extname(canonicalFile).toLowerCase() === ".go" && parentParts.length === 1) {
    const escParent = escapeRegExp(lastParentName);
    const escMember = escapeRegExp(member);
    const goReceiverRe = new RegExp(
      `\\bfunc\\s*\\(\\s*(?:[A-Za-z_]\\w*\\s+)?\\*?\\s*${escParent}(?:\\[[^\\]]+\\])?\\s*\\)\\s*${escMember}\\b`,
    );
    if (goReceiverRe.test(maskToDepthZero(rawSource, false))) {
      return true;
    }
  }

  return false;
}

async function verifySymbolExistsInFile(
  projectRoot: string,
  canonicalFile: string,
  symbol: string,
  signal?: AbortSignal,
): Promise<boolean> {
  let mtimeMs = 0;
  try { mtimeMs = statSync(canonicalFile).mtimeMs; } catch { return false; }
  const cacheKey = `${canonicalFile}\0${mtimeMs}\0${symbol}`;
  const cached = symbolVerifyCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let verifiedResult: boolean | undefined;
  if (symbol.includes(".")) {
    verifiedResult = await verifyQualifiedSymbolInFile(projectRoot, canonicalFile, symbol, signal);
  } else {
    if (signal?.aborted) return true;
    const data = await querySymbolRange(projectRoot, canonicalFile, symbol, signal);
    if (data?.found === true) {
      verifiedResult = true;
    } else if (data?.found === false && data?.verified === true) {
      verifiedResult = false;
    }
    if (verifiedResult === undefined) {
      try {
        const raw = readFileSync(canonicalFile, "utf8");
        const re = new RegExp(`\\b(?:function\\*?|class|interface|type|const|let|var|enum|namespace|fn|struct|trait|def|func|module|mod)\\s+${escapeRegExp(symbol)}\\b|\\b${escapeRegExp(symbol)}\\s*[:=]\\s*(?:async\\s+)?(?:function|\\()`);
        verifiedResult = re.test(raw);
      } catch {
        verifiedResult = true;
      }
    }
  }
  if (symbolVerifyCache.size >= 4_096) symbolVerifyCache.delete(symbolVerifyCache.keys().next().value!);
  symbolVerifyCache.set(cacheKey, verifiedResult);
  return verifiedResult;
}

export async function verifyDocCodeAnchors(
  doc: IndexedMarkdownDoc,
  projectRoot: string,
  options: { signal?: AbortSignal; maxChecks?: number } = {},
): Promise<BrokenCodeRef[]> {
  const broken: BrokenCodeRef[] = [];
  const seen = new Set<string>();
  const maxChecks = Math.max(1, Math.min(40, options.maxChecks ?? 24));
  let checks = 0;

  for (const l of doc.codeLinks) {
    if (checks >= maxChecks || options.signal?.aborted) break;
    const clean = cleanVaultLinkTarget(l.raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    checks++;
    const resolved = l.resolvedCanonical && existsSync(l.resolvedCanonical)
      ? l.resolvedCanonical
      : resolveDocLinkTarget(clean, doc.canonicalPath, projectRoot);
    if (!resolved) {
      broken.push({ raw: clean, filePath: clean, line: l.line, reason: "missing_file" });
    }
  }

  for (const anchor of doc.codeAnchors) {
    if (checks >= maxChecks || options.signal?.aborted) break;
    if (seen.has(anchor.raw)) continue;
    seen.add(anchor.raw);
    checks++;
    const resolved = resolveDocLinkTarget(anchor.filePath, doc.canonicalPath, projectRoot);
    if (!resolved) {
      broken.push({ raw: anchor.raw, filePath: anchor.filePath, ...(anchor.symbol ? { symbol: anchor.symbol } : {}), line: anchor.line, reason: "missing_file" });
      continue;
    }
    if (anchor.symbol) {
      const exists = await verifySymbolExistsInFile(projectRoot, resolved, anchor.symbol, options.signal);
      if (!exists) {
        broken.push({ raw: anchor.raw, filePath: anchor.filePath, symbol: anchor.symbol, line: anchor.line, reason: "missing_symbol" });
      }
    }
  }
  return broken;
}

export async function resolveMarkdownVaultContext(params: {
  cwd: string; canonicalPath: string; projectRoot: string; signal?: AbortSignal; verifyCodeAnchors?: boolean;
}): Promise<MarkdownVaultContext> {
  const { cwd, canonicalPath, projectRoot } = params;
  const docsIndex = getMarkdownDocIndex(projectRoot, canonicalPath);
  let doc = docsIndex.get(canonicalPath);
  if (!doc) {
    try {
      doc = indexSingleMarkdownFile(canonicalPath, projectRoot, statSync(canonicalPath).mtimeMs);
      if (doc) docsIndex.set(canonicalPath, doc);
    } catch {}
  }

  const displayPath = toDisplayRel(cwd, canonicalPath);
  const imports: string[] = [];
  const seenCode = new Set<string>();
  const outgoingDocs: string[] = [];
  const seenOutDocs = new Set<string>();
  const outgoingDocDetails: VaultOutgoingDetail[] = [];
  const supersedes: string[] = [];
  const seenSupersedes = new Set<string>();
  const supersededBy: string[] = [];
  const seenSupersededBy = new Set<string>();
  const push = (list: string[], seen: Set<string>, val: string) => { if (val && !seen.has(val)) { seen.add(val); list.push(val); } };

  const recordOutgoing = (
    link: IndexedDocLink,
    kind: VaultOutgoingDetail["kind"],
    forceDoc = false,
  ) => {
    const resolved = resolveVaultLinkCanonical(link, doc!, docsIndex, projectRoot);
    if (resolved === canonicalPath) return;
    const disp = resolved ? toDisplayRel(cwd, resolved) : (link.target ?? link.raw);
    const ext = extname(resolved ?? disp).toLowerCase();
    if (!forceDoc && CODE_EDGE_EXTS.has(ext)) {
      push(imports, seenCode, disp);
    } else if (resolved || isVaultDocPath(disp) || kind === "wikilink" || kind === "frontmatter_related" || kind === "frontmatter_supersedes" || kind === "frontmatter_superseded_by") {
      push(outgoingDocs, seenOutDocs, disp);
    }
    outgoingDocDetails.push({ raw: link.raw, displayPath: disp, ...(resolved ? { canonicalPath: resolved } : {}), line: link.line, kind });
  };

  if (doc) {
    for (const l of doc.codeLinks) recordOutgoing(l, "frontmatter_code");
    for (const l of doc.relatedLinks) recordOutgoing(l, "frontmatter_related");
    for (const l of doc.wikiLinks) recordOutgoing(l, "wikilink");
    for (const l of doc.markdownLinks) recordOutgoing(l, "markdown_link");
    for (const l of doc.supersedesLinks) {
      const resolved = resolveVaultLinkCanonical(l, doc, docsIndex, projectRoot);
      const disp = resolved ? toDisplayRel(cwd, resolved) : (l.target ?? l.raw);
      push(supersedes, seenSupersedes, disp);
      recordOutgoing(l, "frontmatter_supersedes", true);
    }
    for (const l of doc.supersededByLinks) {
      const resolved = resolveVaultLinkCanonical(l, doc, docsIndex, projectRoot);
      const disp = resolved ? toDisplayRel(cwd, resolved) : (l.target ?? l.raw);
      push(supersededBy, seenSupersededBy, disp);
      recordOutgoing(l, "frontmatter_superseded_by", true);
    }
    // Also include valid resolved code anchors in outgoing code links.
    for (const anchor of doc.codeAnchors) {
      const resolved = resolveDocLinkTarget(anchor.filePath, doc.canonicalPath, projectRoot);
      if (resolved) push(imports, seenCode, toDisplayRel(cwd, resolved));
    }
  }

  // Incoming backlinks & reverse supersedes across the entire indexed vault.
  const referencedBy: string[] = [];
  const seenRefBy = new Set<string>();
  const referencedByDetails: VaultBacklinkDetail[] = [];
  const reverseMatches = findReverseMarkdownDocs({ cwd, canonicalPath, projectRoot, includeBacktickCitations: false });
  for (const rev of reverseMatches) {
    push(referencedBy, seenRefBy, rev.displayPath);
    referencedByDetails.push({
      canonicalPath: rev.canonicalPath,
      displayPath: rev.displayPath,
      line: rev.line,
      selector: rev.selector,
      kind: rev.vaultLinkKind ?? "frontmatter_related",
      matchedBy: rev.matchedBy,
      preview: rev.preview,
    });
  }
  // Explicitly detect any other vault note declaring `supersedes: <this-note>`.
  for (const other of docsIndex.values()) {
    if (other.canonicalPath === canonicalPath) continue;
    for (const l of other.supersedesLinks) {
      if (resolveVaultLinkCanonical(l, other, docsIndex, projectRoot) === canonicalPath) {
        push(supersededBy, seenSupersededBy, toDisplayRel(cwd, other.canonicalPath));
      }
    }
  }

  const status = doc?.frontmatterStatus && HISTORICAL_STATUSES.has(doc.frontmatterStatus)
    ? doc.frontmatterStatus
    : supersededBy.length > 0
      ? "superseded"
      : undefined;

  const verifiedCodeRefDetails = doc && params.verifyCodeAnchors !== false
    ? await verifyDocCodeAnchors(doc, projectRoot, { signal: params.signal })
    : [];
  // A superseded/historical/deprecated doc is frozen history: its stale code anchors
  // are expected and must not pressure the agent into rewriting the ADR (AGENTS.md:
  // "Preserve useful superseded ADRs and label them historical... do not rewrite
  // history"). Active docs keep the hard `[broken code refs: ...]` defect signal.
  const historicalCodeRefDetails = status ? verifiedCodeRefDetails : [];
  const brokenCodeRefDetails = status ? [] : verifiedCodeRefDetails;
  const brokenCodeRefs = brokenCodeRefDetails.map(b => b.raw);
  const historicalCodeRefs = historicalCodeRefDetails.map(b => b.raw);

  const docs: string[] = [];
  const seenAllDocs = new Set<string>();
  for (const d of outgoingDocs) push(docs, seenAllDocs, d);
  for (const d of referencedBy) push(docs, seenAllDocs, d);

  return {
    canonicalPath,
    displayPath,
    imports,
    docs,
    outgoingDocs,
    outgoingDocDetails,
    referencedBy,
    referencedByDetails,
    supersededBy,
    supersedes,
    ...(status ? { status } : {}),
    brokenCodeRefs,
    brokenCodeRefDetails,
    historicalCodeRefs,
    historicalCodeRefDetails,
  };
}

export function resolveMarkdownDocEdges(cwd: string, canonicalPath: string, projectRoot: string): { imports: string[]; docs: string[] } | undefined {
  const docsIndex = getMarkdownDocIndex(projectRoot, canonicalPath);
  let doc = docsIndex.get(canonicalPath);
  if (!doc) { try { doc = indexSingleMarkdownFile(canonicalPath, projectRoot, statSync(canonicalPath).mtimeMs); } catch {} }
  const linkedCode: string[] = [];
  const linkedDocs: string[] = [];
  const seenCode = new Set<string>();
  const seenDocs = new Set<string>();
  const push = (list: string[], seen: Set<string>, val: string) => { if (val && !seen.has(val)) { seen.add(val); list.push(val); } };
  if (doc) {
    for (const l of doc.codeLinks) push(linkedCode, seenCode, l.resolvedCanonical ? toDisplayRel(cwd, l.resolvedCanonical) : l.raw);
    for (const l of [...doc.relatedLinks, ...doc.wikiLinks, ...doc.markdownLinks]) {
      const resolved = resolveVaultLinkCanonical(l, doc, docsIndex, projectRoot);
      const disp = resolved ? toDisplayRel(cwd, resolved) : (l.target ?? l.raw);
      if (CODE_EDGE_EXTS.has(extname(resolved ?? disp).toLowerCase())) push(linkedCode, seenCode, disp);
      else push(linkedDocs, seenDocs, disp);
    }
  }
  for (const rev of findReverseMarkdownDocs({ cwd, canonicalPath, projectRoot, includeBacktickCitations: false })) push(linkedDocs, seenDocs, rev.displayPath);
  return linkedCode.length > 0 || linkedDocs.length > 0 ? { imports: linkedCode, docs: linkedDocs } : undefined;
}

export interface DocsFrontmatterEntry {
  path: string;
  authorityRole: DocAuthorityRole;
  frontmatter: Record<string, unknown> | null;
  title?: string;
  status?: string;
  owns?: string;
  headings: IndexedDocHeading[];
  lineCount: number;
}

export interface DocsFrontmatterResult {
  ok: boolean;
  root: string;
  total: number;
  docs: DocsFrontmatterEntry[];
}

export interface DocsLinksEntry {
  path: string;
  status?: string;
  outgoing: VaultOutgoingDetail[];
  incoming: VaultBacklinkDetail[];
  supersedes: string[];
  supersededBy: string[];
  linkedCode: string[];
  brokenCodeRefs: BrokenCodeRef[];
  historicalCodeRefs: BrokenCodeRef[];
}

export interface DocsLinksResult {
  ok: boolean;
  root: string;
  target?: string;
  total: number;
  docs: DocsLinksEntry[];
  summary: {
    totalDocs: number;
    totalIncoming: number;
    totalOutgoing: number;
    totalBrokenCodeRefs: number;
    totalSuperseded: number;
  };
  error?: string;
}

function parseRawYamlFrontmatter(lines: readonly string[]): Record<string, unknown> | null {
  if (lines.length < 3 || lines[0]?.trim() !== "---") return null;
  let endIdx = -1;
  const limit = Math.min(lines.length, 160);
  for (let i = 1; i < limit; i++) {
    const t = lines[i]?.trim();
    if (t === "---" || t === "...") { endIdx = i; break; }
  }
  if (endIdx < 1) return null;
  const yamlBody = lines.slice(1, endIdx).join("\n");
  if (!yamlBody.trim()) return null;
  try {
    const doc = parseDocument(yamlBody);
    const js = doc.toJSON();
    if (js && typeof js === "object" && !Array.isArray(js)) return js as Record<string, unknown>;
  } catch {}
  return null;
}

function globToRegExp(glob: string): RegExp {
  const esc = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0GLOBSTAR\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\0GLOBSTAR\0/g, ".*");
  return new RegExp(`^${esc}$`, "i");
}

export function queryDocsFrontmatter(options: {
  cwd: string;
  path?: string;
  glob?: string;
  status?: string;
  limit?: number;
}): DocsFrontmatterResult {
  const cwd = resolve(options.cwd);
  const focusRaw = options.path ? resolve(cwd, options.path) : undefined;
  const focusCanon = focusRaw && existsSync(focusRaw)
    ? (() => { try { return canonicalExistingPath(focusRaw); } catch { return focusRaw; } })()
    : undefined;
  const projectRoot = detectProjectRoot(focusCanon ?? cwd).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  const docsIndex = getMarkdownDocIndex(canonRoot, focusCanon);
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 200)));
  const globRe = options.glob ? globToRegExp(options.glob.replace(/\\/g, "/")) : undefined;
  const statusFilter = options.status?.trim().toLowerCase();

  let focusIsFile = false;
  let focusIsDir = false;
  if (focusCanon) {
    try {
      const st = statSync(focusCanon);
      focusIsFile = st.isFile();
      focusIsDir = st.isDirectory();
    } catch {}
  }
  if (focusIsFile && focusCanon && isVaultDocPath(focusCanon) && !docsIndex.has(focusCanon)) {
    try {
      const single = indexSingleMarkdownFile(focusCanon, canonRoot, statSync(focusCanon).mtimeMs);
      if (single) docsIndex.set(focusCanon, single);
    } catch {}
  }

  const matched: DocsFrontmatterEntry[] = [];
  for (const doc of docsIndex.values()) {
    if (focusIsFile && doc.canonicalPath !== focusCanon) continue;
    if (focusIsDir && focusCanon && !isInsideRoot(focusCanon, doc.canonicalPath)) continue;
    const displayPath = toDisplayRel(cwd, doc.canonicalPath);
    if (globRe && !globRe.test(displayPath) && !globRe.test(doc.relFromRoot)) continue;
    const fm = parseRawYamlFrontmatter(doc.lines);
    const status = doc.frontmatterStatus ?? (typeof fm?.status === "string" ? fm.status : undefined);
    if (statusFilter && (status ?? "").toLowerCase() !== statusFilter) continue;
    const title = typeof fm?.title === "string"
      ? fm.title
      : doc.headings.find(h => h.level === 1)?.text;
    matched.push({
      path: displayPath,
      authorityRole: doc.authorityRole,
      frontmatter: fm,
      ...(title ? { title } : {}),
      ...(status ? { status } : {}),
      ...(doc.owns ? { owns: doc.owns } : {}),
      headings: doc.headings,
      lineCount: doc.lines.length,
    });
  }
  matched.sort((a, b) => a.path.localeCompare(b.path));
  return {
    ok: true,
    root: canonRoot,
    total: matched.length,
    docs: matched.slice(0, limit),
  };
}

export async function queryDocsLinks(options: {
  cwd: string;
  target?: string;
  path?: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<DocsLinksResult> {
  const cwd = resolve(options.cwd);
  const rawTarget = (options.target ?? options.path ?? "").trim();
  const focusRaw = rawTarget ? resolve(cwd, rawTarget) : undefined;
  if (focusRaw && !existsSync(focusRaw)) {
    return {
      ok: false,
      root: cwd,
      target: rawTarget,
      total: 0,
      docs: [],
      summary: { totalDocs: 0, totalIncoming: 0, totalOutgoing: 0, totalBrokenCodeRefs: 0, totalSuperseded: 0 },
      error: `Path not found: ${rawTarget}`,
    };
  }
  const focusCanon = focusRaw
    ? (() => { try { return canonicalExistingPath(focusRaw); } catch { return focusRaw; } })()
    : undefined;
  const projectRoot = detectProjectRoot(focusCanon ?? cwd).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));

  const targetCanonicals: string[] = [];
  if (focusCanon && statSync(focusCanon).isFile()) {
    targetCanonicals.push(focusCanon);
  } else {
    const docsIndex = getMarkdownDocIndex(canonRoot, focusCanon);
    for (const doc of docsIndex.values()) {
      if (focusCanon && !isInsideRoot(focusCanon, doc.canonicalPath)) continue;
      targetCanonicals.push(doc.canonicalPath);
    }
    targetCanonicals.sort();
  }

  const entries: DocsLinksEntry[] = [];
  for (const canonPath of targetCanonicals.slice(0, limit)) {
    if (options.signal?.aborted) break;
    const ctx = await resolveMarkdownVaultContext({
      cwd,
      canonicalPath: canonPath,
      projectRoot: canonRoot,
      signal: options.signal,
    });
    entries.push({
      path: ctx.displayPath,
      ...(ctx.status ? { status: ctx.status } : {}),
      outgoing: ctx.outgoingDocDetails,
      incoming: ctx.referencedByDetails,
      supersedes: ctx.supersedes,
      supersededBy: ctx.supersededBy,
      linkedCode: ctx.imports,
      brokenCodeRefs: ctx.brokenCodeRefDetails,
      historicalCodeRefs: ctx.historicalCodeRefDetails,
    });
  }

  const summary = {
    totalDocs: entries.length,
    totalIncoming: entries.reduce((s, d) => s + d.incoming.length, 0),
    totalOutgoing: entries.reduce((s, d) => s + d.outgoing.length, 0),
    totalBrokenCodeRefs: entries.reduce((s, d) => s + d.brokenCodeRefs.length, 0),
    totalSuperseded: entries.filter(d => d.supersededBy.length > 0 || (d.status && HISTORICAL_STATUSES.has(d.status.toLowerCase()))).length,
  };
  return {
    ok: true,
    root: canonRoot,
    ...(rawTarget ? { target: rawTarget } : {}),
    total: targetCanonicals.length,
    docs: entries,
    summary,
  };
}
