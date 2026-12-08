import { execFile, execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
import {
  areCompatibleCodeLanguages,
  CODE_EDGE_EXTS,
  codeLanguageFamily,
  directoryScanTier,
  escapeRegExp,
  extractPrimaryExportedSymbols,
  findDirectImportersFast,
  findDirectImportersWithStats,
  findGoModuleInfo,
  findReverseMarkdownDocs,
  getMarkdownDocIndex,
  HIGH_PRIORITY_CODE_DIRS,
  isTestLikePath,
  JS_TS_EXTS,
  LOW_PRIORITY_DIRS,
  resolveOutgoingWorkspaceImports,
  selectorForDocLine,
  toDisplayRel,
  type DocAuthorityRole,
  type IndexedMarkdownDoc,
} from "./edges-footer.ts";
import {
  callPiNav,
  graphQueryWithPiNav,
  graphSyncWithPiNav,
  scheduleBackgroundGraphWarmup,
} from "./pi-nav-native.ts";
import { canonicalExistingPath, resolvePath } from "./path-resolve.ts";
import { projectNavigationGraphDbPath } from "./navigation-config.ts";
import { detectNearestPackageRoot, detectProjectRoot, isUnsafePreparationRoot } from "./project-root.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";
import { blankOutStringsAndComments } from "./source-mask.ts";

const SKIP_DIRS = new Set([
  ".git", "node_modules", "target", "dist", "build", ".next", ".nuxt",
  ".venv", "venv", ".pi", ".cache", "vendor", "fixtures", "coverage",
]);

const NOISY_HUB_RE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|Pipfile\.lock|go\.sum|CHANGELOG\.md|CHANGES\.md|HISTORY\.md|LICENSE(?:\.[^/]+)?|\.gitignore|\.eslintrc[^/]*|tsconfig(?:\.[^/]+)?\.json)$/i;
const MAX_SCAN_FILE_BYTES = 512 * 1024;

export interface GraphImportItem {
  path: string;
  symbol?: string;
  localName?: string;
  specifier: string;
  line: number;
}

export type GraphCompleteness = "exact" | "conventional" | "heuristic" | "unsupported";

const EXACT_COMPLETENESS_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".go", ".rs", ".py", ".pyi",
]);
const CONVENTIONAL_COMPLETENESS_EXTS = new Set([
  ".java", ".kt", ".kts", ".scala",
  ".c", ".h", ".cpp", ".hpp", ".cc", ".cxx",
]);
const HEURISTIC_COMPLETENESS_EXTS = new Set([
  ".rb", ".php", ".swift", ".zig", ".lua", ".ex", ".exs", ".cs",
  ".sh", ".bash", ".zsh", ".proto", ".sql",
]);
const WIRE_SCAN_EXTS = new Set([...CODE_EDGE_EXTS, ".proto", ".sql"]);
const GENERATED_PATH_RE = /(?:\.pb\.go$|_grpc\.pb\.go$|\.pb\.ts$|\.gen\.ts$|\.gen\.go$)/i;

export function graphCompletenessForPath(filePath: string): GraphCompleteness {
  const ext = extname(filePath).toLowerCase();
  if (EXACT_COMPLETENESS_EXTS.has(ext)) return "exact";
  if (CONVENTIONAL_COMPLETENESS_EXTS.has(ext)) return "conventional";
  if (HEURISTIC_COMPLETENESS_EXTS.has(ext)) return "heuristic";
  return "unsupported";
}

/**
 * Scan same-file call/usage sites of `symbol` outside its own definition span (strings/comments/imports masked).
 * Used when external callers === 0 so `refs` never falsely reports `Callers: none` on a symbol with local callers.
 */
export async function findSameFileSymbolCallers(
  canonicalPath: string,
  symbol: string,
  options?: { projectRoot?: string; signal?: AbortSignal; limit?: number } | number,
): Promise<Array<{ line: number; preview: string }>> {
  const limit = typeof options === "number" ? options : (options?.limit ?? 20);
  const projectRoot = typeof options === "object" && options?.projectRoot
    ? options.projectRoot
    : detectProjectRoot(canonicalPath).root;
  const signal = typeof options === "object" ? options?.signal : undefined;
  const trimmedSym = symbol.trim();
  const rustParts = trimmedSym.includes("::") ? trimmedSym.split("::").map(p => p.trim()).filter(Boolean) : null;
  const dotParts = !rustParts && trimmedSym.includes(".") ? trimmedSym.split(".").map(p => p.trim()).filter(Boolean) : null;
  const leafSym = (rustParts ? rustParts[rustParts.length - 1] : dotParts ? dotParts[dotParts.length - 1] : trimmedSym) ?? "";
  const rawRustParent = rustParts && rustParts.length >= 2 ? rustParts[rustParts.length - 2]! : "";
  const rawDotParent = dotParts && dotParts.length >= 2 ? dotParts[dotParts.length - 2]! : "";
  const rustParent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawRustParent) ? rawRustParent : "";
  const dotParent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawDotParent) ? rawDotParent : "";
  if (!leafSym || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(leafSym)) return [];
  let raw = "";
  try {
    if (!existsSync(canonicalPath) || statSync(canonicalPath).size > 2 * 1024 * 1024) return [];
    raw = normalizeToLF(stripBom(readFileSync(canonicalPath, "utf8")).text);
  } catch {
    return [];
  }
  const ext = extname(canonicalPath).toLowerCase();
  const origLines = raw.split("\n");
  const maskedLines = blankOutStringsAndComments(raw, ext).split("\n");
  const esc = escapeRegExp(leafSym);
  const defSpans: Array<[number, number]> = [];

  // 1. Primary AST / graph.sqlite node spans (`start_line..end_line`) for exact definition & body masking
  //    (covers functions, methods, classes, const/static, enum_variant, enum_member, etc.).
  const relPath = relative(projectRoot, canonicalPath).replace(/\\/g, "/");
  if (relPath && !relPath.startsWith("..") && !isAbsolute(relPath)) {
    try {
      const res = await graphQueryWithPiNav<{ spans?: Array<[number, number]> }>({
        root: projectRoot,
        op: "file_symbol_spans",
        extraArgs: { path: relPath, symbol: symbol.trim(), leafSymbol: leafSym },
        timeoutMs: 300,
        signal,
      });
      if (res?.ready && Array.isArray(res.spans)) {
        for (const row of res.spans) {
          if (!Array.isArray(row) || row.length < 2) continue;
          const s = Number(row[0] ?? 0);
          const e = Math.max(s, Number(row[1] ?? s));
          if (s >= 1) defSpans.push([s, e]);
        }
      }
    } catch {}
  }
  if (defSpans.length === 0 && !signal?.aborted) {
    try {
      const outline = await callPiNav({
        root: projectRoot,
        operation: "pi_nav_outline",
        args: { path: canonicalPath, mode: "blocks" },
        timeoutMs: 300,
        signal,
      });
      const blocks = (outline?.structured?.data as Record<string, unknown> | undefined)?.blocks;
      if (Array.isArray(blocks)) {
        const matchSym = (label: string): boolean => {
          const norm = label.trim();
          if (!norm) return false;
          if (norm === symbol.trim() || norm === leafSym) return true;
          return new RegExp(`(?:^|[\\s.:])${esc}(?:$|[\\s(<{:,=])`).test(norm);
        };
        for (const item of blocks) {
          const rec = item as Record<string, unknown> | undefined;
          if (typeof rec?.start === "number" && typeof rec?.end === "number" && typeof rec?.label === "string" && matchSym(rec.label)) {
            defSpans.push([rec.start, Math.max(rec.start, rec.end)]);
          }
        }
      }
    } catch {}
  }

  // 2. Hardened fallback scanner for multi-line TS methods, multi-line Python def headers,
  //    Rust const/static/enum variants, and TS enum members.
  const defRe = ext === ".py" || ext === ".pyi"
    ? new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${esc}\\b`)
    : ext === ".rs"
      ? new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:(?:async\\s+)?(?:unsafe\\s+)?(?:const\\s+)?(?:fn|struct|enum|trait|type)|(?:const|static)(?:\\s+mut)?)\\s+${esc}\\b`)
      : ext === ".go"
        ? new RegExp(`^\\s*(?:func\\s*(?:\\([^)]*\\)\\s*)?${esc}\\b|type\\s+${esc}\\b)`)
        : new RegExp(
            `^\\s*(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:async\\s+)?(?:`
            + `(?:function\\s*\\*?|class|interface|type|enum)\\s+${esc}\\b`
            + `|(?:const|let|var)\\s+${esc}\\b\\s*(?::[^=]+)?=`
            + `|(?:(?:public|private|protected|static|readonly|override|async|get|set)\\s+)*${esc}\\s*(?:<[^>]*>)?\\s*\\(`
            + `)`,
          );
  const tsMethodNonDefPrefixRe = /^\s*(?:return|await|yield|new|throw|if|while|for|switch|catch|case)\b/;
  if (defSpans.length === 0) {
  for (let i = 0; i < maskedLines.length; i++) {
    if (!defRe.test(maskedLines[i]!)) continue;
    if (JS_TS_EXTS.has(ext) && tsMethodNonDefPrefixRe.test(maskedLines[i]!)) continue;
    const startIdx = i;
    let endIdx = i;
    if (ext === ".py" || ext === ".pyi") {
      const baseIndent = maskedLines[i]!.match(/^(\s*)/)?.[1]?.length ?? 0;
      // Track paren/bracket depth across multi-line `def foo(\n  a: int,\n) -> int:` headers
      // before applying indentation-based body termination.
      let parenDepth = 0;
      let headerEndIdx = i;
      for (let j = i; j < maskedLines.length; j++) {
        const line = maskedLines[j]!;
        for (const ch of line) {
          if (ch === "(" || ch === "[" || ch === "{") parenDepth++;
          else if (ch === ")" || ch === "]" || ch === "}") parenDepth = Math.max(0, parenDepth - 1);
        }
        headerEndIdx = j;
        if (parenDepth === 0 && line.trimEnd().endsWith(":")) break;
      }
      endIdx = headerEndIdx;
      for (let j = headerEndIdx + 1; j < maskedLines.length; j++) {
        const t = maskedLines[j]!.trim();
        if (!t) continue;
        const ind = maskedLines[j]!.match(/^(\s*)/)?.[1]?.length ?? 0;
        if (ind <= baseIndent) break;
        endIdx = j;
      }
    } else {
      // For JS/TS multi-line method signatures, confirm balanced `(...)` is followed by `{` (not a bare call statement).
      if (
        JS_TS_EXTS.has(ext)
        && !/^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(?:function\s*\*?|class|interface|type|enum|const|let|var)\b/.test(maskedLines[i]!)
      ) {
        let pDepth = 0;
        let sawParen = false;
        let looksLikeMethodDef = false;
        for (let j = i; j < Math.min(maskedLines.length, i + 20); j++) {
          const ln = maskedLines[j]!;
          for (let k = 0; k < ln.length; k++) {
            const ch = ln[k]!;
            if (ch === "(") { pDepth++; sawParen = true; }
            else if (ch === ")") pDepth = Math.max(0, pDepth - 1);
            else if (sawParen && pDepth === 0 && ch === "{") { looksLikeMethodDef = true; break; }
            else if (sawParen && pDepth === 0 && ch === ";") { break; }
          }
          if (looksLikeMethodDef) break;
          if (sawParen && pDepth === 0 && ln.includes(";")) break;
        }
        if (!looksLikeMethodDef) continue;
      }
      let depth = 0;
      let sawOpen = false;
      for (let j = i; j < maskedLines.length; j++) {
        const line = maskedLines[j]!;
        for (const ch of line) {
          if (ch === "{") { depth++; sawOpen = true; }
          else if (ch === "}") depth = Math.max(0, depth - 1);
        }
        endIdx = j;
        if (sawOpen && depth === 0) break;
        if (!sawOpen && j === i && line.includes(";")) break;
        if (!sawOpen && j > i && line.trim() === "") { endIdx = j - 1; break; }
      }
    }
    defSpans.push([startIdx + 1, endIdx + 1]);
    i = Math.max(i, endIdx);
  }
  // Also mask enum variant / enum member declaration lines inside `enum { ... }` bodies (Rust & TS)
  if (defSpans.length === 0 && (ext === ".rs" || JS_TS_EXTS.has(ext))) {
    const enumHeaderRe = ext === ".rs"
      ? /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+[A-Za-z_][A-Za-z0-9_]*/
      : /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+[A-Za-z_$][A-Za-z0-9_$]*/;
    const variantLineRe = new RegExp(`^\\s*(?:#\\[[^\\]]*\\]\\s*)*${esc}\\b\\s*(?:=|\\(|\\{|,|\\}|$)`);
    const inlineVariantRe = new RegExp(`(?:^|,)\\s*(?:#\\[[^\\]]*\\]\\s*)*${esc}\\b\\s*(?:=|\\(|\\{|,|\\}|$)`);
    for (let i = 0; i < maskedLines.length; i++) {
      if (!enumHeaderRe.test(maskedLines[i]!)) continue;
      let depth = 0;
      let sawOpen = false;
      for (let j = i; j < maskedLines.length; j++) {
        const ln = maskedLines[j]!;
        if (j === i && ln.includes("{")) {
          const braceBody = ln.slice(ln.indexOf("{") + 1);
          if (inlineVariantRe.test(braceBody)) {
            defSpans.push([j + 1, j + 1]);
          }
        } else if (sawOpen && depth === 1 && variantLineRe.test(ln)) {
          let vDepth = 0;
          let vEnd = j;
          for (let k = j; k < maskedLines.length; k++) {
            for (const ch of maskedLines[k]!) {
              if (ch === "{" || ch === "(") vDepth++;
              else if (ch === "}" || ch === ")") vDepth = Math.max(0, vDepth - 1);
            }
            vEnd = k;
            if (vDepth === 0) break;
          }
          defSpans.push([j + 1, vEnd + 1]);
        }
        for (const ch of ln) {
          if (ch === "{") { depth++; sawOpen = true; }
          else if (ch === "}") depth = Math.max(0, depth - 1);
        }
        if (sawOpen && depth === 0) { i = j; break; }
      }
    }
  }
  }
  const inDefSpan = (lineNo: number) => defSpans.some(([s, e]) => lineNo >= s && lineNo <= e);
  const identRe = new RegExp(`\\b${esc}\\b`);
  const rustEscParent = rustParent ? escapeRegExp(rustParent) : "";
  const rustQualifiedRe = rustParent ? new RegExp(`\\b(?:${rustEscParent}|Self)::${esc}\\b`) : null;
  const rustUnqualifiedImportRe = rustParent
    ? new RegExp(`\\buse\\b[^;]*(?:::|\\s)${rustEscParent}::(?:\\{[^}]*\\b${esc}\\b[^}]*\\}|${esc}\\b|\\*)`)
    : null;
  const rustUnqualifiedImported = rustUnqualifiedImportRe ? rustUnqualifiedImportRe.test(maskedLines.join("\n")) : false;
  const rustOtherQualRe = rustParent && rustUnqualifiedImported
    ? new RegExp(`(?:([A-Za-z_$][A-Za-z0-9_$]*)\\s*::\\s*)?\\b${esc}\\b`, "g")
    : null;
  const dotAllowedParents = dotParent ? new Set([dotParent, "this", "super", "self", "cls"]) : null;
  const dotMatchRe = dotParent ? new RegExp(`(?:([A-Za-z_$][A-Za-z0-9_$]*)\\s*\\??\\.\\s*)?\\b${esc}\\b`, "g") : null;
  const out: Array<{ line: number; preview: string }> = [];
  for (let i = 0; i < maskedLines.length; i++) {
    const lineNo = i + 1;
    if (inDefSpan(lineNo)) continue;
    const masked = maskedLines[i]!;
    if (!masked.trim() || isImportOrExportFromLine(masked.trim(), ext)) continue;
    if (!identRe.test(masked)) continue;
    if (rustQualifiedRe) {
      if (!rustQualifiedRe.test(masked)) {
        if (!rustUnqualifiedImported) continue;
        const matches = [...masked.matchAll(rustOtherQualRe!)];
        if (matches.length === 0 || matches.every(m => Boolean(m[1]) && m[1] !== rustParent && m[1] !== "Self")) continue;
      }
    } else if (dotMatchRe && dotAllowedParents) {
      const matches = [...masked.matchAll(dotMatchRe)];
      if (matches.length === 0 || matches.every(m => Boolean(m[1]) && !dotAllowedParents.has(m[1]!))) continue;
    }
    // Exclude pure type-export / bare export list lines like `export { foo };`
    if (/^\s*export\s+(?:type\s+)?\{[^}]*\}\s*;?\s*$/.test(masked)) continue;
    out.push({ line: lineNo, preview: (origLines[i] ?? "").trim().slice(0, 140) });
    if (out.length >= limit) break;
  }
  return out;
}

export interface GraphImportsResult {
  ok: boolean;
  path?: string;
  items: GraphImportItem[];
  total: number;
  complete: boolean;
  completeness?: GraphCompleteness;
  error?: string;
}

export interface GraphCallerItem {
  path: string;
  line: number;
  symbol?: string;
  preview: string;
}

export interface GraphCallersResult {
  ok: boolean;
  target: string;
  path?: string;
  symbol?: string;
  items: GraphCallerItem[];
  overflowItems?: GraphCallerItem[];
  total: number;
  sameFileCallers?: Array<{ line: number; preview: string }>;
  scanned?: number;
  capped?: boolean;
  complete: boolean;
  completeness?: GraphCompleteness;
  negativeProof?: Record<string, unknown>;
  error?: string;
}

export interface GraphDocItem {
  path: string;
  authorityRole: DocAuthorityRole;
  line: number;
  selector: string;
  linkKind: "frontmatter_code" | "frontmatter_related" | "decision_citation" | "backtick_citation";
  matchedBy: string;
  preview: string;
}

export interface GraphDocsResult {
  ok: boolean;
  target: string;
  items: GraphDocItem[];
  total: number;
  complete: boolean;
  error?: string;
}

export interface GraphBridgeNode {
  path: string;
  line?: number;
  edgeKind: "start" | "imports" | "called_by" | "same_package" | "doc_link";
  symbol?: string;
  adr?: string;
}

export interface GraphBridgePath {
  hops: number;
  nodes: GraphBridgeNode[];
}

export interface GraphBridgeResult {
  ok: boolean;
  from: string;
  to: string;
  paths: GraphBridgePath[];
  total: number;
  complete: boolean;
  error?: string;
}

export interface GraphCoupledItem {
  path: string;
  kind: "git_cochange" | "ffi_wire" | "doc_citation" | "go_impl" | "codegen_twin";
  evidence: string;
  score: number;
  line?: number;
  symbol?: string;
}

export interface GraphCoupledResult {
  ok: boolean;
  path?: string;
  items: GraphCoupledItem[];
  total: number;
  complete: boolean;
  completeness?: GraphCompleteness;
  error?: string;
}

export interface CollectWorkspaceCodeFilesOptions {
  maxDirs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface GoInterfaceDef {
  name: string;
  methods: string[];
  methodArities?: Record<string, number | undefined>;
}

export interface GraphSiblingCowiringResult {
  ok: boolean;
  ready: boolean;
  target: string;
  projectRoot?: string;
  interfaces: Array<{ id: string; name: string }>;
  siblings: Array<{ path: string; symbol: string; line: number }>;
  cowiredFiles: Array<{ path: string; referencedSiblings: number; siblings: string[]; lines: number[]; edgeCount: number }>;
  discoveryMode?: "interface" | "cowired-siblings";
  peerDirectory?: string;
  error?: string;
}

export interface PeerContractSignature {
  importedSymbols: string[];
  contractProps: string[];
}

export interface GraphReachNode {
  path: string;
  line?: number;
  edgeKind: string;
  symbol?: string;
}

export interface GraphReachPath {
  hops: number;
  nodes: GraphReachNode[];
}

export interface GraphReachFile {
  path: string;
  hops: number;
  via: string;
  edgeKind: string;
  line: number;
}

export interface GraphReachCutPoint {
  path: string;
  reason: "barrel_reexport" | "high_degree_hub";
  inScc: number;
  outScc: number;
}

export interface GraphReachCycle {
  size: number;
  spansFromTo: boolean;
  files: string[];
  cutPoints: GraphReachCutPoint[];
  witness: string[];
  edges: Array<{ from: string; to: string; kind: string; line: number; symbol?: string | null }>;
}

export interface GraphReachResult {
  ok: boolean;
  ready: boolean;
  from: string;
  fromKind?: "file" | "directory" | "missing";
  fromCount?: number;
  to?: string;
  toKind?: "file" | "directory" | "missing";
  toCount?: number;
  runtimeOnly: boolean;
  reachable: boolean;
  paths: GraphReachPath[];
  reachableFiles: GraphReachFile[];
  totalReachable: number;
  cycles: GraphReachCycle[];
  complete: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Shared Path, Target, & Native Graph Sync Helpers
// ---------------------------------------------------------------------------
const BRACKETED_GRAPH_TARGET_RE = /^\[([^\]#]+)(?:#[0-9A-Fa-f]{4,16})?\](.*)$/;
const BARE_GRAPH_HASH_RE = /^([^:\[\]#]+?)#[0-9A-Fa-f]{4,16}(?=(?::|$))/;
const GO_RECEIVER_METHOD_RE = /^\(\*?([A-Za-z_][A-Za-z0-9_]*)\)\.([A-Za-z_][A-Za-z0-9_]*)$/;
const GRAPH_SYMBOL_TARGET_RE = /^(.+?)(::|:)((?:\(\*?[A-Za-z_][A-Za-z0-9_]*\)\.)?[A-Za-z_$][A-Za-z0-9_$.]*(?:::[A-Za-z_$][A-Za-z0-9_$.]*)*)$/;

function unwrapGraphTargetSpec(raw: string): string {
  let cur = String(raw ?? "").trim();
  const bracketed = BRACKETED_GRAPH_TARGET_RE.exec(cur);
  if (bracketed) {
    cur = `${bracketed[1]!.trim()}${bracketed[2]!}`;
  }
  const bareHash = BARE_GRAPH_HASH_RE.exec(cur);
  if (bareHash) {
    cur = `${bareHash[1]!}${cur.slice(bareHash[0].length)}`;
  }
  return cur;
}

export function normalizeGraphTargetSpec(raw: string): string {
  const trimmed = unwrapGraphTargetSpec(raw);
  if (!trimmed) return "";
  const m = GRAPH_SYMBOL_TARGET_RE.exec(trimmed);
  if (m && m[2] === "::") {
    const filePart = m[1]!.trim();
    const symbolPart = m[3]!.trim();
    if (filePart && symbolPart && !/\.mdx?$/i.test(filePart)) {
      return `${filePart}:${symbolPart}`;
    }
  }
  return trimmed;
}

export function parseTargetSpec(raw: string): { filePart: string; symbol?: string } {
  const trimmed = unwrapGraphTargetSpec(raw);
  const m = GRAPH_SYMBOL_TARGET_RE.exec(trimmed);
  if (m) {
    const filePart = m[1]!.trim();
    const sep = m[2]!;
    const symbol = m[3]!.trim();
    // Exclude Windows drive-letter prefix (e.g. C:\...)
    if (!(filePart.length === 1 && sep === ":" && /^[A-Za-z]$/.test(filePart))) {
      return { filePart, symbol };
    }
  }
  const dblIdx = trimmed.indexOf("::");
  if (dblIdx > 0) {
    return {
      filePart: trimmed.slice(0, dblIdx).trim(),
      symbol: trimmed.slice(dblIdx + 2).trim() || undefined,
    };
  }
  return { filePart: trimmed };
}

function tryResolveExistingFile(cwd: string, rawPath: string): string | undefined {
  if (!rawPath) return undefined;
  const direct = resolvePath(cwd, rawPath);
  try {
    if (existsSync(direct) && statSync(direct).isFile()) return canonicalExistingPath(direct);
  } catch {}
  const root = detectProjectRoot(cwd).root;
  if (root && root !== cwd) {
    const fromRoot = resolve(root, rawPath);
    try {
      if (existsSync(fromRoot) && statSync(fromRoot).isFile()) return canonicalExistingPath(fromRoot);
    } catch {}
  }
  return undefined;
}

export function resolveEffectiveProjectRoot(cwd: string, anchorPath: string): string {
  const detected = detectProjectRoot(anchorPath).root;
  let canonCwd = cwd;
  try { canonCwd = canonicalExistingPath(cwd); } catch {}
  let canonDetected = detected;
  try { canonDetected = canonicalExistingPath(detected); } catch {}
  const rel = relative(canonCwd, canonDetected).replace(/\\/g, "/");
  const detectedIsInsideCwd = rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
  if (detectedIsInsideCwd && !isUnsafePreparationRoot(canonCwd)) {
    // In monorepos where `cwd` is the workspace root (has workspaces / pnpm-workspace.yaml / .git),
    // keep `canonCwd` as the project root so cross-package imports stay contained inside the workspace.
    const cwdHasWorkspaceRoot = existsSync(join(canonCwd, "pnpm-workspace.yaml"))
      || existsSync(join(canonCwd, ".git"))
      || (() => {
        try {
          const pkgPath = join(canonCwd, "package.json");
          if (!existsSync(pkgPath)) return false;
          const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
          return Boolean(parsed?.workspaces);
        } catch { return false; }
      })();
    if (cwdHasWorkspaceRoot && !existsSync(join(canonDetected, ".git"))) {
      return canonCwd;
    }
  }
  if (
    detectedIsInsideCwd
    && !isUnsafePreparationRoot(canonCwd)
    && !existsSync(join(canonDetected, ".git"))
    && !existsSync(join(canonDetected, "package.json"))
    && !existsSync(join(canonDetected, "Cargo.toml"))
    && !existsSync(join(canonDetected, "go.mod"))
    && !existsSync(join(canonDetected, "pyproject.toml"))
  ) {
    return canonCwd;
  }
  return canonDetected;
}

function resolveDisplayBase(cwd: string, targetCanonical: string, projectRoot: string): string {
  let canonCwd = cwd;
  try { canonCwd = canonicalExistingPath(cwd); } catch {}
  const rel = relative(canonCwd, targetCanonical).replace(/\\/g, "/");
  const insideCwd = rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
  return insideCwd ? canonCwd : projectRoot;
}

function toGraphDisplayRel(displayBase: string, projectRoot: string, fullPath: string): string {
  const primary = relative(displayBase, fullPath).replace(/\\/g, "/");
  if (primary && !primary.startsWith("../") && !isAbsolute(primary)) return primary;
  if (projectRoot !== displayBase) {
    const fromRoot = relative(projectRoot, fullPath).replace(/\\/g, "/");
    if (fromRoot && !fromRoot.startsWith("../") && !isAbsolute(fromRoot)) return fromRoot;
  }
  return toDisplayRel(displayBase, fullPath);
}

function readSmallText(filePath: string): string | undefined {
  try {
    if (statSync(filePath).size > MAX_SCAN_FILE_BYTES) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

const activeGraphSyncs = new Map<string, Promise<boolean>>();
const graphFileCountByRoot = new Map<string, number>();

async function syncGraphOnColdRepo(projectRoot: string, signal?: AbortSignal): Promise<boolean> {
  if (process.env.PI_NAV_DISABLE_AUTO_GRAPH === "1" || isUnsafePreparationRoot(projectRoot)) return false;
  const inflight = activeGraphSyncs.get(projectRoot);
  if (inflight) return inflight;
  const task = graphSyncWithPiNav({ root: projectRoot, timeoutMs: 8_000, signal })
    .then(res => {
      if (res && "totalFiles" in res && typeof res.totalFiles === "number") {
        graphFileCountByRoot.set(projectRoot, res.totalFiles);
      } else if (res && "files" in res && typeof res.files === "number") {
        graphFileCountByRoot.set(projectRoot, res.files);
      }
      return Boolean(res && ("ok" in res ? res.ok : res.ready));
    })
    .catch(() => false)
    .finally(() => activeGraphSyncs.delete(projectRoot));
  activeGraphSyncs.set(projectRoot, task);
  return task;
}

async function queryPiNavGraphWithSync<T extends Record<string, unknown>>(
  request: Parameters<typeof graphQueryWithPiNav<T>>[0],
  ensurePaths?: string[],
): Promise<(T & { ready: boolean }) | undefined> {
  let res = await graphQueryWithPiNav<T>(request);
  if (res?.ready === false) {
    const synced = await syncGraphOnColdRepo(request.root, request.signal);
    if (!synced) {
      scheduleBackgroundGraphWarmup(request.root);
      return res;
    }
    res = await graphQueryWithPiNav<T>(request);
  }
  if (
    res?.ready === true
    && (res as Record<string, unknown>).found === false
    && ensurePaths && ensurePaths.length > 0
    && process.env.PI_NAV_DISABLE_AUTO_GRAPH !== "1"
    && !isUnsafePreparationRoot(request.root)
  ) {
    // Incremental sync without `paths` picks up newly added sibling/re-exported files in ~5ms.
    await syncGraphOnColdRepo(request.root, request.signal);
    res = await graphQueryWithPiNav<T>(request);
  }
  return res;
}

export function collectWorkspaceCodeFiles(
  scanRoot: string,
  maxFiles = 2500,
  allowedExts: Set<string> = CODE_EDGE_EXTS,
  options: CollectWorkspaceCodeFilesOptions = {},
): { files: string[]; scanned: number; capped: boolean; timedOut: boolean } {
  if (isUnsafePreparationRoot(scanRoot)) {
    return { files: [], scanned: 0, capped: true, timedOut: false };
  }
  const files: string[] = [];
  const maxDirs = Math.max(1, Math.trunc(options.maxDirs ?? 1500));
  const deadline = options.deadlineMs !== undefined && options.deadlineMs > 0
    ? performance.now() + options.deadlineMs
    : Number.POSITIVE_INFINITY;
  let visitedDirs = 0;
  let capped = false;
  let timedOut = false;

  const primaryQueue: string[] = [scanRoot];
  const secondaryQueue: string[] = [];
  const queued = new Set<string>([scanRoot]);

  while (primaryQueue.length > 0 || secondaryQueue.length > 0) {
    if (options.signal?.aborted || performance.now() >= deadline) {
      timedOut = true;
      break;
    }
    if (files.length >= maxFiles || visitedDirs >= maxDirs) {
      capped = true;
      break;
    }
    const dir = primaryQueue.length > 0 ? primaryQueue.shift()! : secondaryQueue.shift()!;
    visitedDirs++;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".github") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || queued.has(full)) continue;
        queued.add(full);
        if (directoryScanTier(ent.name) === 0) primaryQueue.push(full);
        else secondaryQueue.push(full);
      } else if (ent.isFile() && allowedExts.has(extname(ent.name).toLowerCase())) {
        try { files.push(canonicalExistingPath(full)); } catch {}
        if (files.length >= maxFiles) {
          capped = true;
          break;
        }
      }
    }
  }
  if (!capped && (primaryQueue.length > 0 || secondaryQueue.length > 0)) {
    capped = true;
  }
  return { files, scanned: files.length, capped, timedOut };
}

// ---------------------------------------------------------------------------
// 1. graph.imports (delegates directly to Rust `pi_nav_resolve_imports`)
// ---------------------------------------------------------------------------
async function extractSymbolSpanIdents(
  canonicalPath: string,
  symbol: string,
  projectRoot: string,
  signal?: AbortSignal,
): Promise<{ idents: Set<string>; fileLines: string[] } | undefined> {
  const raw = readSmallText(canonicalPath);
  if (!raw) return undefined;
  const fileLines = normalizeToLF(stripBom(raw).text).split("\n");
  const ext = extname(canonicalPath).toLowerCase();
  let body: string | undefined;
  try {
    const out = await callPiNav({
      root: projectRoot,
      operation: "pi_nav_symbol_range",
      args: { path: canonicalPath, symbol },
      timeoutMs: 600,
      signal,
    });
    const data = out?.structured?.data as any;
    const start = Number(data?.start ?? data?.startLine ?? data?.ranges?.[0]?.start);
    const end = Number(data?.end ?? data?.endLine ?? data?.ranges?.[0]?.end ?? start);
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start) {
      body = fileLines.slice(start - 1, Math.min(fileLines.length, end)).join("\n");
    }
  } catch {}
  if (!body) {
    const declRe = new RegExp(`(?:^|\\b)(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:function\\*?\\s+|class\\s+|interface\\s+|type\\s+|const\\s+|let\\s+|var\\s+|fn\\s+|def\\s+|func\\s+(?:\\([^)]*\\)\\s*)?)${escapeRegExp(symbol)}\\b`);
    const startIdx = fileLines.findIndex(l => declRe.test(l));
    if (startIdx >= 0) {
      let depth = 0;
      let sawBrace = false;
      let endIdx = Math.min(fileLines.length - 1, startIdx + 30);
      for (let i = startIdx; i < Math.min(fileLines.length, startIdx + 240); i++) {
        for (const ch of fileLines[i]!) {
          if (ch === "{") { depth++; sawBrace = true; }
          else if (ch === "}") depth--;
        }
        if (sawBrace && depth <= 0) { endIdx = i; break; }
      }
      body = fileLines.slice(startIdx, endIdx + 1).join("\n");
    }
  }
  if (!body) return undefined;
  const masked = blankOutStringsAndComments(body, ext);
  const idents = new Set<string>();
  for (const m of masked.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    if (m[1]) idents.add(m[1]);
  }
  return { idents, fileLines };
}

function filterImportsForSymbolSpan(
  items: GraphImportItem[],
  idents: Set<string>,
  fileLines: string[],
): GraphImportItem[] {
  return items.filter(item => {
    if (item.localName && idents.has(item.localName)) return true;
    if (item.symbol) {
      if (idents.has(item.symbol)) return true;
      if (item.line >= 1 && item.line <= fileLines.length) {
        const impWindow = fileLines.slice(Math.max(0, item.line - 1), Math.min(fileLines.length, item.line + 4)).join(" ");
        const aliasM = new RegExp(`\\b${escapeRegExp(item.symbol)}\\s+as\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\b`).exec(impWindow);
        if (aliasM?.[1] && idents.has(aliasM[1])) return true;
        if (item.symbol === "default" || item.symbol === "*") {
          const defM = /\bimport\s+(?:type\s+)?(?:([A-Za-z_$][A-Za-z0-9_$]*)|\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))\s*(?:,|from\b)/.exec(impWindow);
          const localId = defM?.[1] ?? defM?.[2];
          if (localId && idents.has(localId)) return true;
        }
      }
      return false;
    }
    if (item.line >= 1 && item.line <= fileLines.length) {
      const line = fileLines[item.line - 1] ?? "";
      const nsM = /\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(line)
        ?? /^\s*import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\b/.exec(line)
        ?? /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+"[^"]+"/.exec(line);
      if (nsM?.[1] && idents.has(nsM[1])) return true;
    }
    const stem = basename(item.path, extname(item.path));
    return stem.length >= 2 && idents.has(stem);
  });
}

export async function graphImports(
  targetPath: string,
  options: { cwd?: string; limit?: number; runtimeOnly?: boolean; signal?: AbortSignal } = {},
): Promise<GraphImportsResult> {
  const cwd = options.cwd ?? process.cwd();
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
  const { filePart, symbol } = parseTargetSpec(targetPath);
  const canonicalPath = tryResolveExistingFile(cwd, filePart);
  if (!canonicalPath) {
    return { ok: false, items: [], total: 0, complete: false, error: `File not found: ${filePart}` };
  }
  const projectRoot = resolveEffectiveProjectRoot(cwd, canonicalPath);
  const displayBase = resolveDisplayBase(cwd, canonicalPath, projectRoot);
  const symbolSpan = symbol
    ? await extractSymbolSpanIdents(canonicalPath, symbol, projectRoot, options.signal)
    : undefined;

  if (options.runtimeOnly) {
    const relTarget = relative(projectRoot, canonicalPath).replace(/\\/g, "/");
    const nativeRefs = await queryPiNavGraphWithSync<{
      found?: boolean;
      imports?: Array<{ path: string; symbol?: string | null; specifier?: string; line?: number }>;
      totalImports?: number;
    }>({
      root: projectRoot,
      op: "refs",
      target: relTarget,
      runtimeOnly: true,
      limit: symbolSpan ? 200 : limit,
      signal: options.signal,
      timeoutMs: 2_000,
    }, [relTarget]);
    if (nativeRefs?.ready === true && nativeRefs.found && Array.isArray(nativeRefs.imports)) {
      const rawItems: GraphImportItem[] = nativeRefs.imports.map(imp => ({
        path: toGraphDisplayRel(displayBase, projectRoot, resolve(projectRoot, imp.path)),
        ...(imp.symbol ? { symbol: imp.symbol } : {}),
        specifier: imp.specifier ?? imp.path,
        line: Number(imp.line ?? 0),
      }));
      const scoped = symbolSpan ? filterImportsForSymbolSpan(rawItems, symbolSpan.idents, symbolSpan.fileLines) : rawItems;
      const items = scoped.slice(0, limit);
      const total = symbolSpan ? scoped.length : (typeof nativeRefs.totalImports === "number" ? nativeRefs.totalImports : items.length);
      const completeness = graphCompletenessForPath(canonicalPath);
      return {
        ok: true,
        path: toGraphDisplayRel(displayBase, projectRoot, canonicalPath),
        items,
        total,
        complete: completeness === "unsupported" ? false : items.length >= total,
        completeness,
      };
    }
  }
  const resolved = await resolveOutgoingWorkspaceImports({
    cwd: displayBase,
    canonicalPath,
    projectRoot,
    signal: options.signal,
    timeoutMs: 5_000,
  });

  const expanded: GraphImportItem[] = [];
  const seen = new Set<string>();
  for (const entry of resolved) {
    const itemPath = toGraphDisplayRel(displayBase, projectRoot, entry.canonicalPath);
    const spanList = entry.symbolSpans?.length
      ? entry.symbolSpans.filter(s => s.name && s.name !== "_")
      : entry.symbols.filter(s => s && s !== "_").map(name => ({ name, localName: undefined }));
    if ((entry.symbolSpans?.length || entry.symbols.length) > 0 && spanList.length === 0) continue;
    if (spanList.length > 0) {
      for (const sp of spanList) {
        const sym = (sp.name === "default" || sp.name === "*") && sp.localName ? sp.localName : sp.name;
        const key = `${itemPath}\0${sym}\0${entry.specifier}\0${entry.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        expanded.push({
          path: itemPath,
          symbol: sym,
          ...(sp.localName && sp.localName !== sym ? { localName: sp.localName } : {}),
          specifier: entry.specifier,
          line: entry.line,
        });
      }
    } else {
      const key = `${itemPath}\0\0${entry.specifier}\0${entry.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      expanded.push({ path: itemPath, specifier: entry.specifier, line: entry.line });
    }
  }

  const scopedExpanded = symbolSpan
    ? filterImportsForSymbolSpan(expanded, symbolSpan.idents, symbolSpan.fileLines)
    : expanded;
  const completeness = graphCompletenessForPath(canonicalPath);
  const total = scopedExpanded.length;
  const items = scopedExpanded.slice(0, limit);
  return {
    ok: true,
    path: toGraphDisplayRel(displayBase, projectRoot, canonicalPath),
    items,
    total,
    complete: completeness === "unsupported" ? false : items.length >= total,
    completeness,
  };
}

// ---------------------------------------------------------------------------
// 2. graph.callers (Native `graph.sqlite` + compact masked fallback)
// ---------------------------------------------------------------------------
const DECL_ENCLOSING_RE = /^\s*(?:export\s+(?:default\s+)?(?:declare\s+)?|pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|function\*?|class|interface|type|def|func)\s+(?:\([^)]+\)\s*)?([A-Za-z_$][A-Za-z0-9_$]*)/;

function findEnclosingSymbolName(lines: readonly string[], lineIdx: number): string | undefined {
  for (let i = lineIdx; i >= Math.max(0, lineIdx - 60); i--) {
    const m = DECL_ENCLOSING_RE.exec(lines[i] ?? "");
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function isImportOrExportFromLine(trimmed: string, ext: string): boolean {
  if (JS_TS_EXTS.has(ext)) {
    return /^(?:import|export)\s+(?:type\s+)?[\w*{]/.test(trimmed) && /\bfrom\s+['"]/.test(trimmed)
      || /^import\s+['"]/.test(trimmed);
  }
  if (ext === ".py" || ext === ".pyi") return /^(?:from\s+\S+\s+import|import\s+)/.test(trimmed);
  if (ext === ".rs") return /^(?:pub(?:\([^)]*\))?\s+)?use\s+/.test(trimmed);
  if (ext === ".go") return /^import\s+/.test(trimmed) || /^\s*(?:[A-Za-z_.]+\s+)?"[^"]+"\s*$/.test(trimmed);
  return false;
}

export function extractGoPackageAlias(
  content: string,
  pkgImportPath: string,
  defaultPkgName: string,
): { kind: "none" | "blank" | "dot" | "alias"; alias?: string } {
  const escapedPkg = escapeRegExp(pkgImportPath);
  const re = new RegExp(`(?:^|[\\r\\n(])\\s*(?:import\\s+)?(?:([A-Za-z_][A-Za-z0-9_]*|\\.|_)\\s+)?"${escapedPkg}"`, "m");
  const m = re.exec(content);
  if (!m) return { kind: "none" };
  const explicit = m[1];
  if (explicit === "_") return { kind: "blank" };
  if (explicit === ".") return { kind: "dot" };
  return { kind: "alias", alias: explicit ?? defaultPkgName };
}

function buildFallbackSymbolMatcher(params: {
  candPath: string;
  candContent: string;
  targetPath: string;
  symbol: string;
  goInfo?: ReturnType<typeof findGoModuleInfo>;
  targetIsGoMethod: boolean;
}): RegExp | null {
  const { candPath, candContent, targetPath, symbol, goInfo, targetIsGoMethod } = params;
  const candExt = extname(candPath).toLowerCase();
  const escSym = escapeRegExp(symbol);

  if (candExt === ".go" && extname(targetPath).toLowerCase() === ".go") {
    if (dirname(candPath) === dirname(targetPath)) {
      return targetIsGoMethod ? new RegExp(`(?:\\.|\\b)${escSym}\\b`) : new RegExp(`(?<![.\\w$])${escSym}\\b`);
    }
    if (goInfo) {
      const imp = extractGoPackageAlias(candContent, goInfo.pkgImportPath, goInfo.pkgName);
      if (imp.kind === "none" || imp.kind === "blank") return null;
      if (targetIsGoMethod) return new RegExp(`\\.${escSym}\\b`);
      if (imp.kind === "dot") return new RegExp(`(?<![.\\w$])${escSym}\\b`);
      if (imp.alias) return new RegExp(`(?<![.\\w$])${escapeRegExp(imp.alias)}\\.${escSym}\\b`);
    }
    return null;
  }

  if (JS_TS_EXTS.has(candExt)) {
    const escStem = escapeRegExp(basename(targetPath, extname(targetPath)));
    const namedRe = new RegExp(`import\\s+(?:type\\s+)?\\{[^}]*\\b${escSym}(?:\\s+as\\s+([A-Za-z_$][A-Za-z0-9_$]*))?\\b[^}]*\\}\\s+from\\s+['"][^'"]*${escStem}`);
    const named = namedRe.exec(candContent);
    if (named?.[1]) return new RegExp(`(?<![.\\w$])${escapeRegExp(named[1])}\\b`);
    // Also match barrel-imported alias (`import { Sym as alias } from "./index"`)
    const anyNamedAlias = new RegExp(`import\\s+(?:type\\s+)?\\{[^}]*\\b${escSym}\\s+as\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\b[^}]*\\}\\s+from\\s+['"]`).exec(candContent);
    if (anyNamedAlias?.[1]) return new RegExp(`(?<![.\\w$])${escapeRegExp(anyNamedAlias[1])}\\b`);
    const nsRe = new RegExp(`import\\s+\\*\\s+as\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s+from\\s+['"][^'"]*${escStem}(?:\\.[a-z0-9]+)?['"]`);
    const ns = nsRe.exec(candContent);
    if (ns?.[1] && !named) return new RegExp(`\\b${escapeRegExp(ns[1])}\\.${escSym}\\b`);
    if (!named && isTargetDefaultExportSymbol(targetPath, symbol)) {
      const defRe = new RegExp(`import\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s+from\\s+['"][^'"]*${escStem}(?:\\.[a-z0-9]+)?['"]`);
      const defM = defRe.exec(candContent);
      if (defM?.[1] && defM[1] !== "type") return new RegExp(`(?<![.\\w$])${escapeRegExp(defM[1])}\\b`);
    }
  }

  if (candExt === ".rs") {
    if (candPath === targetPath) return new RegExp(`\\b${escSym}\\b`);
    const rawStem = basename(targetPath, extname(targetPath));
    const targetStem = rawStem === "mod" ? basename(dirname(targetPath)) : rawStem;
    const escStem = escapeRegExp(targetStem);
    const symAlias = new RegExp(`use\\s+[^;\\n]*\\b${escSym}\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*)`).exec(candContent);
    if (symAlias?.[1]) return new RegExp(`\\b${escapeRegExp(symAlias[1])}\\b`);
    if (new RegExp(`use\\s+[^;\\n]*(?:::\\{[^}]*\\b${escSym}\\b|::${escSym}\\b|::\\*)`).test(candContent)) {
      return new RegExp(`\\b${escSym}\\b`);
    }
    if (rawStem === "lib" || rawStem === "main") {
      if (new RegExp(`\\b(?:crate|super)::${escSym}\\b`).test(candContent)) {
        return new RegExp(`\\b(?:crate|super)::${escSym}\\b`);
      }
      return null;
    }
    const modMatch = new RegExp(`use\\s+[^;\\n]*::${escStem}(?:\\s+as\\s+([A-Za-z_][A-Za-z0-9_]*))?\\s*;`).exec(candContent);
    if (modMatch) return new RegExp(`\\b${escapeRegExp(modMatch[1] ?? targetStem)}::${escSym}\\b`);
    if (new RegExp(`\\b${escStem}::${escSym}\\b`).test(candContent)) {
      return new RegExp(`\\b${escStem}::${escSym}\\b`);
    }
    return null;
  }
  return new RegExp(`\\b${escSym}\\b`);
}

/** Pure caller line matcher shared between `graphCallers` and `proof-carrying-negatives` canary probe. */
const defaultExportCache = new Map<string, boolean>();

function isTargetDefaultExportSymbol(targetPath: string, symbol: string): boolean {
  const key = `${targetPath}::${symbol}`;
  const cached = defaultExportCache.get(key);
  if (cached !== undefined) return cached;
  const src = readSmallText(targetPath);
  let matched = false;
  if (src) {
    const esc = escapeRegExp(symbol);
    matched = new RegExp(
      `(?:^|\\n)\\s*export\\s+default\\s+(?:(?:async\\s+)?(?:function\\*?|class)\\s+${esc}\\b|${esc}\\b\\s*(?:;|\\n|$))`
      + `|(?:^|\\n)\\s*export\\s*\\{[^}]*\\b${esc}\\s+as\\s+default\\b`,
    ).test(src);
  }
  if (defaultExportCache.size > 256) defaultExportCache.clear();
  defaultExportCache.set(key, matched);
  return matched;
}

const DYNAMIC_IMPORT_RE = /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function dynamicImportTargetsFile(candPath: string, targetPath: string, specifier: string): boolean {
  const spec = specifier.trim();
  if (!spec) return false;
  const targetNorm = targetPath.replace(/\\/g, "/");
  const targetExt = extname(targetNorm);
  const targetNoExt = targetExt ? targetNorm.slice(0, -targetExt.length) : targetNorm;
  const targetStem = basename(targetNoExt);
  if (spec.startsWith(".")) {
    const rawAbs = resolve(dirname(candPath), spec).replace(/\\/g, "/");
    const rawExt = extname(rawAbs);
    const rawNoExt = rawExt && JS_TS_EXTS.has(rawExt.toLowerCase()) ? rawAbs.slice(0, -rawExt.length) : rawAbs;
    if (rawAbs === targetNorm || rawNoExt === targetNoExt) return true;
    if (targetStem.toLowerCase() === "index" && rawNoExt === dirname(targetNorm).replace(/\\/g, "/")) return true;
    return false;
  }
  const cleanSpec = spec.replace(/^(?:@\/|~\/|#)/, "").replace(/\.[a-z0-9]+$/i, "");
  if (!cleanSpec || basename(cleanSpec) !== targetStem) return false;
  return targetNoExt.endsWith(`/${cleanSpec}`) || targetNoExt === cleanSpec;
}

function matchDynamicImportCallers(params: {
  candPath: string;
  dispPath: string;
  targetPath: string;
  rawLines: readonly string[];
  maskedLines: readonly string[];
  maskedFull: string;
  symbol?: string;
  seenLines: Set<number>;
}): GraphCallerItem[] {
  const { candPath, dispPath, targetPath, rawLines, maskedLines, maskedFull, symbol, seenLines } = params;
  if (candPath === targetPath || !JS_TS_EXTS.has(extname(candPath).toLowerCase())) return [];
  const allowSymbolMatch = !symbol
    || isTargetDefaultExportSymbol(targetPath, symbol)
    || new RegExp(`\\b${escapeRegExp(symbol)}\\b`).test(maskedFull);
  if (!allowSymbolMatch) return [];
  const out: GraphCallerItem[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    if (seenLines.has(i + 1)) continue;
    const ml = maskedLines[i] ?? "";
    if (!/\b(?:import|require)\s*\(/.test(ml)) continue;
    const raw = rawLines[i] ?? "";
    DYNAMIC_IMPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DYNAMIC_IMPORT_RE.exec(raw)) !== null) {
      const spec = m[1];
      if (spec && dynamicImportTargetsFile(candPath, targetPath, spec)) {
        seenLines.add(i + 1);
        const enc = findEnclosingSymbolName(rawLines, i);
        out.push({
          path: dispPath,
          line: i + 1,
          ...(enc ? { symbol: enc } : {}),
          preview: raw.trim().slice(0, 160),
        });
        break;
      }
    }
  }
  return out;
}

function languageCodeGlobForPath(filePath: string): string | undefined {
  const ext = extname(filePath).toLowerCase();
  if (JS_TS_EXTS.has(ext)) return "*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
  if (ext === ".py" || ext === ".pyi") return "*.{py,pyi}";
  if (ext === ".go") return "*.go";
  if (ext === ".rs") return "*.rs";
  if (CODE_EDGE_EXTS.has(ext)) return `*${ext}`;
  return undefined;
}

async function prefilterCallerCandidatesWithRg(params: {
  projectRoot: string;
  needles: readonly string[];
  langGlob?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ ok: boolean; files: string[] }> {
  const needles = [...new Set(params.needles.filter(n => n && n.length >= 2))];
  if (needles.length === 0) return { ok: false, files: [] };
  const args = [
    "--files-with-matches",
    "--fixed-strings",
    "--color=never",
    "--no-messages",
    "--glob",
    "!**/{node_modules,.git,dist,build,.next,.nuxt,out,coverage,target,.venv,venv,__pycache__,.turbo,.cache}/**",
  ];
  if (params.langGlob) args.push("--glob", params.langGlob);
  for (const n of needles) args.push("-e", n);
  args.push("--", params.projectRoot);
  try {
    const { stdout } = await execFileP("rg", args, {
      timeout: params.timeoutMs ?? 1_500,
      maxBuffer: 4 * 1024 * 1024,
      signal: params.signal,
    });
    const files = String(stdout ?? "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    return { ok: true, files };
  } catch (err: any) {
    if (err?.code === 1 && !err?.killed && !err?.signal) {
      return { ok: true, files: [] };
    }
    return { ok: false, files: [] };
  }
}

export function matchCallerInContent(params: {
  candPath: string;
  candContent: string;
  dispPath: string;
  targetPath: string;
  symbol?: string;
  targetSymbols: readonly string[];
  goInfo?: ReturnType<typeof findGoModuleInfo>;
  targetIsGoMethod?: boolean;
}): GraphCallerItem[] {
  const { candPath, candContent, dispPath, targetPath, symbol, targetSymbols, goInfo, targetIsGoMethod = false } = params;
  const candExt = extname(candPath).toLowerCase();
  const normalized = normalizeToLF(stripBom(candContent).text);
  const masked = blankOutStringsAndComments(normalized, candExt);
  const rawLines = normalized.split("\n");
  const maskedLines = masked.split("\n");
  const hits: GraphCallerItem[] = [];

  if (symbol) {
    const escSym = escapeRegExp(symbol.includes(".") ? symbol.split(".").pop()! : symbol);
    const independentDeclRe = new RegExp(
      `^(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|enum|def|fn|pub(?:\\([^)]*\\))?\\s+(?:async\\s+)?(?:fn|struct|trait|enum|type)|struct|trait|func(?:\\s*\\([^)]*\\))?)\\s+${escSym}\\b`,
    );
    const candImportsTarget = (() => {
      if (!JS_TS_EXTS.has(candExt)) return true;
      const targetStem = basename(targetPath, extname(targetPath));
      if (targetStem === "index") {
        const parentDir = basename(dirname(targetPath));
        if (new RegExp(`['"][^'"\\n]*\\b${escapeRegExp(parentDir)}(?:/index)?(?:\\.[cm]?[jt]sx?)?['"]`).test(candContent)) return true;
      } else if (new RegExp(`['"][^'"\\n]*\\b${escapeRegExp(targetStem)}(?:\\.[cm]?[jt]sx?)?['"]`).test(candContent)) {
        return true;
      }
      // Also allow barrel imports (e.g. `import { sym } from "./index"` or `"@pkg/..."`)
      return new RegExp(`import\\s+(?:type\\s+)?(?:\\{[^}]*\\b${escSym}\\b|${escSym}\\b|\\*\\s+as\\s+)`).test(candContent);
    })();
    const hasIndependentDecl = rawLines.some(l => independentDeclRe.test(l.trim()));
    if (hasIndependentDecl && !candImportsTarget) {
      return hits;
    }
    const matcher = buildFallbackSymbolMatcher({
      candPath,
      candContent,
      targetPath,
      symbol,
      goInfo,
      targetIsGoMethod,
    });
    const seenLines = new Set<number>();
    if (matcher) {
      for (let i = 0; i < maskedLines.length; i++) {
        const ml = maskedLines[i]!;
        if (!matcher.test(ml)) continue;
        const trimmed = (rawLines[i] ?? "").trim();
        if (isImportOrExportFromLine(trimmed, candExt)) continue;
        if (independentDeclRe.test(trimmed)) continue;
        seenLines.add(i + 1);
        const enc = findEnclosingSymbolName(rawLines, i);
        hits.push({
          path: dispPath,
          line: i + 1,
          ...(enc ? { symbol: enc } : {}),
          preview: trimmed.slice(0, 160),
        });
      }
    }
    hits.push(...matchDynamicImportCallers({
      candPath,
      dispPath,
      targetPath,
      rawLines,
      maskedLines,
      maskedFull: masked,
      symbol,
      seenLines,
    }));
    return hits;
  }

  let bestLine: number | undefined;
  for (let i = 0; i < maskedLines.length; i++) {
    const trimmed = (rawLines[i] ?? "").trim();
    if (!trimmed || isImportOrExportFromLine(trimmed, candExt)) continue;
    if (targetSymbols.some(s => new RegExp(`\\b${escapeRegExp(s)}\\b`).test(maskedLines[i]!))) {
      bestLine = i + 1;
      break;
    }
  }
  if (bestLine === undefined) {
    for (let i = 0; i < rawLines.length; i++) {
      if (isImportOrExportFromLine((rawLines[i] ?? "").trim(), candExt)) {
        bestLine = i + 1;
        break;
      }
    }
  }
  if (bestLine !== undefined) {
    const enc = findEnclosingSymbolName(rawLines, bestLine - 1);
    hits.push({
      path: dispPath,
      line: bestLine,
      ...(enc ? { symbol: enc } : {}),
      preview: (rawLines[bestLine - 1] ?? "").trim().slice(0, 160),
    });
  } else {
    hits.push(...matchDynamicImportCallers({
      candPath,
      dispPath,
      targetPath,
      rawLines,
      maskedLines,
      maskedFull: masked,
      seenLines: new Set<number>(),
    }));
  }
  return hits;
}

const CALLER_LOW_PRIORITY_DIRS = new Set([...LOW_PRIORITY_DIRS, "eval", "evals", "fixtures"]);

function callerDirRank(relPath: string): number {
  if (isTestLikePath(relPath)) return 3;
  const segs = relPath.replace(/\\/g, "/").toLowerCase().split("/").filter(Boolean);
  const dirSegs = segs.slice(0, -1);
  if (dirSegs.some(s => CALLER_LOW_PRIORITY_DIRS.has(s))) return 2;
  if (dirSegs.some(s => HIGH_PRIORITY_CODE_DIRS.has(s))) return 0;
  return 1;
}

function sortCallersProdFirst(items: GraphCallerItem[]): GraphCallerItem[] {
  return items.sort((a, b) => {
    const ar = callerDirRank(a.path);
    const br = callerDirRank(b.path);
    if (ar !== br) return ar - br;
    return a.path.localeCompare(b.path) || a.line - b.line;
  });
}

export async function graphCallers(
  target: string,
  options: { cwd?: string; limit?: number; runtimeOnly?: boolean; includeTypeFamily?: boolean; signal?: AbortSignal } = {},
): Promise<GraphCallersResult> {
  const cwd = options.cwd ?? process.cwd();
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 30)));
  const { filePart, symbol } = parseTargetSpec(target);
  const canonicalPath = tryResolveExistingFile(cwd, filePart);
  if (!canonicalPath) {
    return { ok: false, target, items: [], total: 0, complete: false, completeness: "unsupported", error: `File not found: ${filePart}` };
  }
  const completeness = graphCompletenessForPath(canonicalPath);
  const projectRoot = resolveEffectiveProjectRoot(cwd, canonicalPath);
  const displayBase = resolveDisplayBase(cwd, canonicalPath, projectRoot);
  const displayTarget = toGraphDisplayRel(displayBase, projectRoot, canonicalPath);
  if (completeness === "unsupported") {
    return {
      ok: true,
      target,
      path: displayTarget,
      ...(symbol ? { symbol } : {}),
      items: [],
      total: 0,
      complete: false,
      completeness: "unsupported",
    };
  }

  const targetExtLower = extname(canonicalPath).toLowerCase();
  const isGoTarget = targetExtLower === ".go";
  const isRustTarget = targetExtLower === ".rs";
  const goInfo = isGoTarget ? findGoModuleInfo(canonicalPath, projectRoot) : undefined;
  const goReceiverMethodMatch = symbol ? GO_RECEIVER_METHOD_RE.exec(symbol) : null;
  const lookupSymbol = goReceiverMethodMatch ? goReceiverMethodMatch[2]! : symbol;
  let targetIsGoMethod = false;
  if (isGoTarget && symbol) {
    if (symbol.includes(".") || Boolean(goReceiverMethodMatch)) {
      targetIsGoMethod = true;
    } else {
      const src = readSmallText(canonicalPath);
      if (src) targetIsGoMethod = new RegExp(`^\\s*func\\s*\\([^)]+\\)\\s*${escapeRegExp(symbol)}\\s*\\(`, "m").test(src);
    }
  }

  // Primary path: Rust `pi-nav` `graph.sqlite` (`op: "refs"`).
  const relTargetForGraph = relative(projectRoot, canonicalPath).replace(/\\/g, "/");
  if (completeness === "exact" && relTargetForGraph && !relTargetForGraph.startsWith("..")) {
    const nativeCandidates = symbol
      ? (goReceiverMethodMatch
          ? [
              `${relTargetForGraph}:${goReceiverMethodMatch[1]!}.${goReceiverMethodMatch[2]!}`,
              `${relTargetForGraph}:${symbol}`,
              `${relTargetForGraph}:${goReceiverMethodMatch[2]!}`,
            ]
          : isRustTarget && symbol.includes("::")
            ? [
                `${relTargetForGraph}:${symbol}`,
                `${relTargetForGraph}:${symbol.split("::").pop()!}`,
              ]
          : symbol.includes(".")
            ? [
                `${relTargetForGraph}:${symbol}`,
                `${relTargetForGraph}:${symbol.slice(symbol.lastIndexOf(".") + 1)}`,
              ]
            : [`${relTargetForGraph}:${symbol}`])
      : [relTargetForGraph];
    let nativeRefs: {
      ready?: boolean;
      found?: boolean;
      symbolFound?: boolean;
      callers?: Array<{ path: string; line: number; symbol?: string | null; preview?: string; edgeKind?: string }>;
      totalCallers?: number;
    } | undefined;
    const isRustQualifiedSymbol = Boolean(isRustTarget && symbol && symbol.includes("::"));
    for (const nativeTarget of nativeCandidates) {
      const candidateRefs = await queryPiNavGraphWithSync<{
        found?: boolean;
        symbolFound?: boolean;
        callers?: Array<{ path: string; line: number; symbol?: string | null; preview?: string; edgeKind?: string }>;
        totalCallers?: number;
      }>({
        root: projectRoot,
        op: "refs",
        target: nativeTarget,
        ...(options.runtimeOnly ? { runtimeOnly: true } : {}),
        ...(options.includeTypeFamily ? { includeTypeFamily: true } : {}),
        limit: Math.max(limit * 2, 60),
        signal: options.signal,
        timeoutMs: 2_000,
      }, [relTargetForGraph]);
      // When the caller explicitly queried a qualified Rust symbol (`Alpha::None`) and that exact
      // symbol exists in `nodes` (`symbolFound === true`), NEVER fall back to unqualified `None`
      // even when it has 0 callers (preventing sibling `Beta::None` collisions in the same file).
      if (
        isRustQualifiedSymbol
        && nativeTarget === `${relTargetForGraph}:${symbol}`
        && candidateRefs?.ready === true
        && candidateRefs.found
        && candidateRefs.symbolFound === true
      ) {
        nativeRefs = candidateRefs;
        break;
      }
      if (!nativeRefs || (candidateRefs?.ready === true && candidateRefs.found && (candidateRefs.callers?.length ?? 0) > 0)) {
        nativeRefs = candidateRefs;
      } else if (!nativeRefs.found && candidateRefs?.ready === true && candidateRefs.found) {
        nativeRefs = candidateRefs;
      }
      if (candidateRefs?.ready === true && candidateRefs.found && (candidateRefs.callers?.length ?? 0) > 0) break;
    }
    if (nativeRefs?.ready === true && nativeRefs.found && Array.isArray(nativeRefs.callers)) {
      const seenFiles = new Set<string>();
      const filtered: GraphCallerItem[] = [];
      let droppedGoAliasMismatch = 0;
      const goAliasByCand = new Map<string, ReturnType<typeof extractGoPackageAlias> | null>();
      const classMemberName = symbol && symbol.includes(".")
        ? symbol.slice(symbol.lastIndexOf(".") + 1)
        : undefined;
      const classMemberAccessRe = classMemberName
        ? new RegExp(`(?:\\.|\\?\\.|::|->)\\s*${escapeRegExp(classMemberName)}(?![A-Za-z0-9_$])`)
        : undefined;
      for (const hit of nativeRefs.callers) {
        const hitRel = String(hit.path ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
        if (!hitRel || hitRel === relTargetForGraph) continue;
        const absHit = resolve(projectRoot, hitRel);
        if (!areCompatibleCodeLanguages(canonicalPath, absHit)) continue;
        const preview = String(hit.preview ?? "").trim().slice(0, 160);
        // For `Class.method` queries (e.g. `SnapshotStore.record`), drop bare local-variable `value_ref`
        // edges lacking member access (`.record` / `?.record` / `::record` / `->record`).
        if (classMemberAccessRe && hit.edgeKind === "value_ref" && preview && !classMemberAccessRe.test(preview)) {
          droppedGoAliasMismatch++;
          continue;
        }
        // Guard Go package-level symbol callers against cross-package stdlib collisions (e.g. `errors.New` vs `evaluation.New`)
        if (isGoTarget && symbol && !targetIsGoMethod && goInfo && dirname(absHit) !== dirname(canonicalPath)) {
          let imp = goAliasByCand.get(absHit);
          if (imp === undefined) {
            const candText = readSmallText(absHit);
            imp = candText ? extractGoPackageAlias(candText, goInfo.pkgImportPath, goInfo.pkgName) : null;
            goAliasByCand.set(absHit, imp);
          }
          if (imp) {
            if (imp.kind === "none" || imp.kind === "blank") {
              droppedGoAliasMismatch++;
              continue;
            }
            if (!options.includeTypeFamily) {
              const re = imp.kind === "dot"
                ? new RegExp(`(?<![.\\w$])${escapeRegExp(symbol)}\\b`)
                : imp.alias
                  ? new RegExp(`(?<![.\\w$])${escapeRegExp(imp.alias)}\\.${escapeRegExp(symbol)}\\b`)
                  : null;
              if (re && preview && !re.test(preview)) {
                droppedGoAliasMismatch++;
                continue;
              }
            }
          }
        }
        const disp = toGraphDisplayRel(displayBase, projectRoot, absHit);
        if (!symbol) {
          if (seenFiles.has(disp)) continue;
          seenFiles.add(disp);
        }
        filtered.push({
          path: disp,
          line: hit.line,
          ...(hit.symbol ? { symbol: hit.symbol } : {}),
          preview,
        });
      }
      if (filtered.length > 0 || ((isGoTarget || isRustTarget) && Boolean(nativeRefs.found))) {
        sortCallersProdFirst(filtered);
        const rawTotal = typeof nativeRefs.totalCallers === "number"
          ? Math.max(0, nativeRefs.totalCallers - droppedGoAliasMismatch)
          : filtered.length;
        const total = Math.max(filtered.length, symbol ? rawTotal : filtered.length);
        const items = filtered.slice(0, limit);
        const overflowItems = filtered.length > limit ? filtered.slice(limit, limit + 40) : undefined;
        let scannedCount = graphFileCountByRoot.get(projectRoot);
        if (scannedCount === undefined) {
          const st = await graphSyncWithPiNav({ root: projectRoot, statusOnly: true, timeoutMs: 500, signal: options.signal }).catch(() => undefined);
          if (st && "files" in st && typeof st.files === "number") {
            scannedCount = st.files;
            graphFileCountByRoot.set(projectRoot, scannedCount);
          }
        }
        return {
          ok: true,
          target,
          path: displayTarget,
          ...(symbol ? { symbol } : {}),
          items,
          ...(overflowItems && overflowItems.length > 0 ? { overflowItems } : {}),
          total,
          ...(scannedCount !== undefined ? { scanned: scannedCount, capped: false } : {}),
          complete: items.length >= total,
          completeness,
        };
      }
    }
  }

  // Bounded fallback for non-exact langs, value/callback refs, or cold/barrel gaps.
  const envMaxFiles = Number(process.env.PI_NAV_REFS_MAX_FILES);
  const hasExplicitMaxFiles = Number.isFinite(envMaxFiles) && envMaxFiles > 0;
  const directMaxFiles = hasExplicitMaxFiles ? Math.min(2500, Math.trunc(envMaxFiles)) : 2500;
  const candidateCanonicals = new Set<string>();
  const addRel = (rel: string) => {
    const resolved = tryResolveExistingFile(displayBase, rel) ?? tryResolveExistingFile(projectRoot, rel);
    if (resolved && resolved !== canonicalPath) candidateCanonicals.add(resolved);
  };
  const targetStem = basename(canonicalPath, extname(canonicalPath));
  const isGenericStem = ["index", "mod", "__init__", "main"].includes(targetStem.toLowerCase());
  const exportedForNeedles = lookupSymbol ? [] : extractPrimaryExportedSymbols(canonicalPath).filter(s => s.length >= 3);
  const prefilterNeedles: string[] = [];
  if (lookupSymbol) {
    prefilterNeedles.push(lookupSymbol);
    if (!isGenericStem && targetStem !== lookupSymbol) prefilterNeedles.push(targetStem);
  } else {
    if (!isGenericStem) prefilterNeedles.push(targetStem);
    for (const s of exportedForNeedles.slice(0, 3)) {
      if (!prefilterNeedles.includes(s)) prefilterNeedles.push(s);
    }
  }
  const langGlob = languageCodeGlobForPath(canonicalPath);

  // Fast native ripgrep literal pre-filter: narrows 10,000+ repo files to exact literal
  // candidates in <70ms before AST/line caller verification, eliminating scan_capped on large repos.
  // Respects explicit PI_NAV_REFS_MAX_FILES overrides so cap-soundness tests remain deterministic.
  let nativePrefilterComplete = false;
  let nativePrefilterScanned: number | undefined;
  let directScan: { importers: string[]; scanned: number; capped: boolean } = {
    importers: [],
    scanned: 0,
    capped: false,
  };
  if (!hasExplicitMaxFiles && prefilterNeedles.length > 0 && !options.signal?.aborted) {
    const rgRes = await prefilterCallerCandidatesWithRg({
      projectRoot,
      needles: prefilterNeedles,
      langGlob,
      signal: options.signal,
      timeoutMs: 1_500,
    });
    if (rgRes.ok) {
      nativePrefilterComplete = true;
      for (const f of rgRes.files) addRel(f);
      const cachedCount = graphFileCountByRoot.get(projectRoot);
      if (cachedCount !== undefined) nativePrefilterScanned = cachedCount;
    }
  }

  if (!nativePrefilterComplete) {
    directScan = findDirectImportersWithStats(displayBase, canonicalPath, projectRoot, {
      deadlineMs: 150,
      maxFiles: directMaxFiles,
    });
    for (const rel of directScan.importers) addRel(rel);
  }
  if (isGoTarget) {
    const targetDir = dirname(canonicalPath);
    try {
      for (const ent of readdirSync(targetDir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith(".go")) {
          const sib = canonicalExistingPath(join(targetDir, ent.name));
          if (sib !== canonicalPath) candidateCanonicals.add(sib);
        }
      }
    } catch {}
  }

  // Fallback to language-globbed native `pi_nav_search` when `rg` was unavailable
  if (!nativePrefilterComplete && !hasExplicitMaxFiles && prefilterNeedles.length > 0 && (symbol || directScan.capped) && !options.signal?.aborted) {
    try {
      const nav = await callPiNav({
        root: projectRoot,
        operation: "pi_nav_search",
        args: {
          pattern: prefilterNeedles[0]!,
          paths: [projectRoot],
          ...(langGlob ? { glob: `**/${langGlob}` } : {}),
          syntax: "literal",
          output: "matches",
          case: "sensitive",
          visibility: "project",
        },
        timeoutMs: 1_500,
        signal: options.signal,
      });
      const navData = ((nav?.structured?.data ?? {}) as Record<string, any>);
      const groups = Array.isArray(navData.groups) ? navData.groups : [];
      for (const g of groups) {
        if (typeof g?.path === "string" && g.path) addRel(g.path);
      }
      const rows = Array.isArray(navData.matches) ? navData.matches : [];
      for (const m of rows) {
        if (typeof m?.path === "string" && m.path) addRel(m.path);
      }
      const targets = Array.isArray(navData.targets) ? navData.targets : [];
      let searchedSum = 0;
      for (const t of targets) {
        const s = Number(t?.searched);
        if (Number.isFinite(s) && s > 0) searchedSum += s;
      }
      if (searchedSum > 0) nativePrefilterScanned = searchedSum;
      const cov = navData.coverage as Record<string, unknown> | undefined;
      if (nav?.structured?.completeness?.complete !== false && cov?.complete !== false && !cov?.more) {
        nativePrefilterComplete = true;
      }
    } catch {
      // Best-effort native literal pre-filter; fall back to directScan candidates on error.
    }
  }

  const targetSymbols = lookupSymbol
    ? [lookupSymbol]
    : extractPrimaryExportedSymbols(canonicalPath).filter(s => s.length >= 2);
  const hits: GraphCallerItem[] = [];
  for (const cand of candidateCanonicals) {
    if (options.signal?.aborted) break;
    if (!areCompatibleCodeLanguages(canonicalPath, cand)) continue;
    const raw = readSmallText(cand);
    if (!raw) continue;
    const disp = toGraphDisplayRel(displayBase, projectRoot, cand);
    hits.push(...matchCallerInContent({
      candPath: cand,
      candContent: raw,
      dispPath: disp,
      targetPath: canonicalPath,
      symbol: lookupSymbol,
      targetSymbols,
      goInfo,
      targetIsGoMethod,
    }));
  }

  sortCallersProdFirst(hits);
  const total = hits.length;
  const items = hits.slice(0, limit);
  const overflowItems = hits.length > limit ? hits.slice(limit, limit + 40) : undefined;
  const effectiveCapped = directScan.capped && !nativePrefilterComplete;
  const effectiveScanned = nativePrefilterScanned !== undefined
    ? Math.max(directScan.scanned, nativePrefilterScanned)
    : (directScan.scanned > 0 ? directScan.scanned : undefined);
  return {
    ok: true,
    target,
    path: displayTarget,
    ...(symbol ? { symbol } : {}),
    items,
    ...(overflowItems && overflowItems.length > 0 ? { overflowItems } : {}),
    total,
    ...(effectiveScanned !== undefined ? { scanned: effectiveScanned } : {}),
    capped: effectiveCapped,
    complete: !effectiveCapped && items.length >= total,
    completeness,
  };
}

// ---------------------------------------------------------------------------
// 3. graph.docs (Markdown frontmatter + backtick citations)
// ---------------------------------------------------------------------------
export async function graphDocs(
  target: string,
  options: { cwd?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<GraphDocsResult> {
  const cwd = options.cwd ?? process.cwd();
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 20)));
  const { filePart, symbol } = parseTargetSpec(target);
  const canonicalPath = tryResolveExistingFile(cwd, filePart);

  if (canonicalPath) {
    const projectRoot = resolveEffectiveProjectRoot(cwd, canonicalPath);
    const displayBase = resolveDisplayBase(cwd, canonicalPath, projectRoot);
    const matches = findReverseMarkdownDocs({
      cwd: displayBase,
      canonicalPath,
      projectRoot,
      symbolHint: symbol,
      includeBacktickCitations: true,
    });
    const total = matches.length;
    const items: GraphDocItem[] = matches.slice(0, limit).map(m => {
      const docDisplay = toGraphDisplayRel(displayBase, projectRoot, m.canonicalPath);
      const selector = m.displayPath && docDisplay !== m.displayPath && m.selector.startsWith(m.displayPath)
        ? `${docDisplay}${m.selector.slice(m.displayPath.length)}`
        : m.selector;
      return {
        path: docDisplay,
        authorityRole: m.authorityRole,
        line: m.line,
        selector,
        linkKind: m.linkKind,
        matchedBy: m.matchedBy,
        preview: m.preview,
      };
    });
    return { ok: true, target, items, total, complete: items.length >= total };
  }

  const projectRoot = detectProjectRoot(cwd).root;
  const docs = getMarkdownDocIndex(projectRoot, cwd);
  const needle = (symbol ?? filePart).trim();
  const needleLower = needle.toLowerCase();
  if (!needle) {
    return { ok: false, target, items: [], total: 0, complete: false, error: "Target is required." };
  }

  const hits: Array<GraphDocItem & { score: number }> = [];
  for (const doc of docs.values()) {
    const display = toDisplayRel(cwd, doc.canonicalPath);
    const exactLine = doc.backtickLines.get(needle) ?? doc.backtickLowerLines.get(needleLower);
    if (exactLine !== undefined) {
      hits.push({
        path: display,
        authorityRole: doc.authorityRole,
        line: exactLine,
        selector: selectorForDocLine(doc, display, exactLine),
        linkKind: doc.isDecisionDoc ? "decision_citation" : "backtick_citation",
        matchedBy: needle,
        preview: (doc.lines[exactLine - 1] ?? "").trim().slice(0, 160),
        score: doc.isDecisionDoc ? 90 : 70,
      });
      continue;
    }
    const lineIdx = doc.lines.findIndex(l => l.toLowerCase().includes(needleLower));
    if (lineIdx >= 0) {
      const lineNo = lineIdx + 1;
      hits.push({
        path: display,
        authorityRole: doc.authorityRole,
        line: lineNo,
        selector: selectorForDocLine(doc, display, lineNo),
        linkKind: doc.isDecisionDoc ? "decision_citation" : "backtick_citation",
        matchedBy: needle,
        preview: (doc.lines[lineIdx] ?? "").trim().slice(0, 160),
        score: doc.isDecisionDoc ? 60 : 40,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const total = hits.length;
  const items: GraphDocItem[] = hits.slice(0, limit).map(({ score: _score, ...rest }) => rest);
  return { ok: true, target, items, total, complete: items.length >= total };
}

// ---------------------------------------------------------------------------
// 4. graph.bridge (Native Rust weighted Dijkstra + thin Markdown/ADR overlay)
// ---------------------------------------------------------------------------
function buildAdrByCanonicalMap(
  projectRoot: string,
  displayBase: string,
): { adrByCanon: Map<string, string>; docs: Map<string, IndexedMarkdownDoc> } {
  const docs = getMarkdownDocIndex(projectRoot, displayBase);
  const adrByCanon = new Map<string, string>();
  for (const doc of docs.values()) {
    if (!doc.isDecisionDoc) continue;
    const docDisp = toGraphDisplayRel(displayBase, projectRoot, doc.canonicalPath);
    for (const link of doc.codeLinks) {
      if (link.resolvedCanonical && !adrByCanon.has(link.resolvedCanonical)) {
        adrByCanon.set(link.resolvedCanonical, docDisp);
      }
    }
  }
  return { adrByCanon, docs };
}

function docLinkedCodeCanonicals(doc: IndexedMarkdownDoc): string[] {
  const out: string[] = [];
  for (const link of doc.codeLinks) {
    if (link.resolvedCanonical && !out.includes(link.resolvedCanonical)) {
      out.push(link.resolvedCanonical);
    }
  }
  return out;
}

function resolveFlexibleBridgeFile(
  rawSpec: string,
  cwd: string,
  projectRoot: string,
  docs: Map<string, IndexedMarkdownDoc>,
): { canonical?: string; symbol?: string; isDoc?: boolean } {
  const { filePart, symbol } = parseTargetSpec(rawSpec);
  const direct = tryResolveExistingFile(cwd, filePart);
  if (direct) {
    const ext = extname(direct).toLowerCase();
    return { canonical: direct, symbol, isDoc: ext === ".md" || ext === ".mdx" };
  }
  // Check Markdown doc suffix/basename match
  const norm = filePart.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const doc of docs.values()) {
    if (doc.relFromRoot === norm || doc.relFromRoot.endsWith(`/${norm}`) || basename(doc.relFromRoot) === norm) {
      return { canonical: doc.canonicalPath, symbol, isDoc: true };
    }
  }
  // Suffix / basename match among workspace code files
  const { files } = collectWorkspaceCodeFiles(projectRoot, 1500);
  const match = files.find(f => {
    const rel = relative(projectRoot, f).replace(/\\/g, "/");
    return rel === norm || rel.endsWith(`/${norm}`) || basename(rel) === norm;
  });
  return match ? { canonical: match, symbol, isDoc: false } : {};
}

function pathHasNoisyIntermediary(path: GraphBridgePath): boolean {
  for (let i = 1; i < path.nodes.length - 1; i++) {
    const p = path.nodes[i]!.path;
    if (GENERATED_PATH_RE.test(p) || isTestLikePath(p) || /\.(?:md|mdx)$/i.test(p)) return true;
  }
  return false;
}

function annotateBridgeAdrs(
  paths: GraphBridgePath[],
  projectRoot: string,
  displayBase: string,
  adrByCanon: Map<string, string>,
): GraphBridgePath[] {
  return paths.map(p => ({
    hops: p.hops,
    nodes: p.nodes.map(n => {
      const abs = resolve(projectRoot, n.path);
      const disp = toGraphDisplayRel(displayBase, projectRoot, abs);
      let canon = abs;
      try { canon = canonicalExistingPath(abs); } catch {}
      const adr = n.adr ?? adrByCanon.get(canon);
      return {
        path: disp,
        ...(typeof n.line === "number" ? { line: n.line } : {}),
        edgeKind: n.edgeKind,
        ...(n.symbol ? { symbol: n.symbol } : {}),
        ...(adr ? { adr } : {}),
      };
    }),
  }));
}

export async function graphBridge(
  from: string,
  to: string,
  options: { cwd?: string; maxPaths?: number; maxDepth?: number; signal?: AbortSignal } = {},
): Promise<GraphBridgeResult> {
  const cwd = options.cwd ?? process.cwd();
  const maxPaths = Math.max(1, Math.min(10, Math.trunc(options.maxPaths ?? 3)));
  const maxDepth = Math.max(1, Math.min(10, Math.trunc(options.maxDepth ?? 6)));

  const fromDirect = tryResolveExistingFile(cwd, parseTargetSpec(from).filePart);
  const toDirect = tryResolveExistingFile(cwd, parseTargetSpec(to).filePart);
  const anchorPath = fromDirect ?? toDirect ?? cwd;
  const projectRoot = resolveEffectiveProjectRoot(cwd, anchorPath);
  const displayBase = fromDirect
    ? resolveDisplayBase(cwd, fromDirect, projectRoot)
    : toDirect
      ? resolveDisplayBase(cwd, toDirect, projectRoot)
      : cwd;

  const { adrByCanon, docs } = buildAdrByCanonicalMap(projectRoot, displayBase);
  const fromRes = resolveFlexibleBridgeFile(from, cwd, projectRoot, docs);
  const toRes = resolveFlexibleBridgeFile(to, cwd, projectRoot, docs);
  if (!fromRes.canonical) {
    return { ok: false, from, to, paths: [], total: 0, complete: false, error: `Could not resolve start endpoint: ${from}` };
  }
  if (!toRes.canonical) {
    return { ok: false, from, to, paths: [], total: 0, complete: false, error: `Could not resolve target endpoint: ${to}` };
  }

  // Handle direct doc <-> code or doc <-> doc endpoints via 1-hop `doc_link` overlay
  const fromDoc = fromRes.isDoc ? docs.get(fromRes.canonical) : undefined;
  const toDoc = toRes.isDoc ? docs.get(toRes.canonical) : undefined;
  const startCodePairs: Array<{ canon: string; symbol?: string; prefix?: GraphBridgeNode }> = fromDoc
    ? docLinkedCodeCanonicals(fromDoc).slice(0, 6).map(c => ({
        canon: c,
        prefix: { path: toGraphDisplayRel(displayBase, projectRoot, fromDoc.canonicalPath), edgeKind: "start" as const },
      }))
    : [{ canon: fromRes.canonical, symbol: fromRes.symbol }];
  const endCodePairs: Array<{ canon: string; symbol?: string; suffix?: GraphBridgeNode }> = toDoc
    ? docLinkedCodeCanonicals(toDoc).slice(0, 6).map(c => ({
        canon: c,
        suffix: { path: toGraphDisplayRel(displayBase, projectRoot, toDoc.canonicalPath), edgeKind: "doc_link" as const },
      }))
    : [{ canon: toRes.canonical, symbol: toRes.symbol }];

  const collected: GraphBridgePath[] = [];
  const seenKeys = new Set<string>();

  for (const startEntry of startCodePairs) {
    for (const endEntry of endCodePairs) {
      if (options.signal?.aborted) break;
      const fromRel = relative(projectRoot, startEntry.canon).replace(/\\/g, "/");
      const toRel = relative(projectRoot, endEntry.canon).replace(/\\/g, "/");
      if (!fromRel || fromRel.startsWith("..") || !toRel || toRel.startsWith("..")) continue;

      const nativeFrom = startEntry.symbol ? `${fromRel}:${startEntry.symbol}` : fromRel;
      const nativeTo = endEntry.symbol ? `${toRel}:${endEntry.symbol}` : toRel;
      const extraHops = (startEntry.prefix ? 1 : 0) + (endEntry.suffix ? 1 : 0);
      const innerMaxDepth = Math.max(0, maxDepth - extraHops);

      let nativeBridge = await queryPiNavGraphWithSync<{
        found?: boolean;
        paths?: Array<{
          hops: number;
          nodes: Array<{ path: string; line?: number; edgeKind: GraphBridgeNode["edgeKind"]; symbol?: string }>;
        }>;
      }>({
        root: projectRoot,
        op: "bridge",
        target: nativeFrom,
        bridgeTo: nativeTo,
        maxPaths,
        maxDepth: Math.max(1, innerMaxDepth),
        signal: options.signal,
        timeoutMs: 3_000,
      }, [fromRel, toRel]);

      // Parity fix for same-file reverse call (`A` called_by `B` when `bridge(A, B)` checked only A->B)
      if (
        nativeBridge?.ready === true
        && (!nativeBridge.paths || nativeBridge.paths.length === 0)
        && fromRel === toRel
        && startEntry.symbol && endEntry.symbol
        && startEntry.symbol !== endEntry.symbol
      ) {
        const rev = await graphQueryWithPiNav<{
          found?: boolean;
          paths?: Array<{
            hops: number;
            nodes: Array<{ path: string; line?: number; edgeKind: GraphBridgeNode["edgeKind"]; symbol?: string }>;
          }>;
        }>({
          root: projectRoot,
          op: "bridge",
          target: nativeTo,
          bridgeTo: nativeFrom,
          maxPaths: 1,
          maxDepth: 1,
          signal: options.signal,
          timeoutMs: 1_500,
        });
        if (rev?.ready === true && rev.paths && rev.paths.length > 0 && rev.paths[0]!.nodes.length === 2) {
          const [n0, n1] = rev.paths[0]!.nodes;
          nativeBridge = {
            ready: true,
            found: true,
            paths: [{
              hops: 1,
              nodes: [
                { ...n1!, edgeKind: "start" },
                { ...n0!, edgeKind: "called_by" },
              ],
            }],
          };
        }
      }

      if (nativeBridge?.ready === true && nativeBridge.found && Array.isArray(nativeBridge.paths)) {
        const annotated = annotateBridgeAdrs(nativeBridge.paths, projectRoot, displayBase, adrByCanon);
        for (const p of annotated) {
          const nodes: GraphBridgeNode[] = [];
          if (startEntry.prefix) {
            nodes.push(startEntry.prefix);
            const first = p.nodes[0];
            if (first) nodes.push({ ...first, edgeKind: "doc_link" });
            nodes.push(...p.nodes.slice(1));
          } else {
            nodes.push(...p.nodes);
          }
          if (endEntry.suffix) nodes.push(endEntry.suffix);
          const hops = Math.max(0, nodes.length - 1);
          if (hops > maxDepth) continue;
          const key = nodes.map(n => `${n.path}:${n.symbol ?? ""}`).join("->");
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          collected.push({ hops, nodes });
        }
      }
    }
  }

  // Prefer clean production paths over generated/test/doc short-circuits when a clean path exists.
  const hasCleanProd = collected.some(p => !pathHasNoisyIntermediary(p));
  const filtered = hasCleanProd ? collected.filter(p => !pathHasNoisyIntermediary(p)) : collected;
  filtered.sort((a, b) => a.hops - b.hops);
  const paths = filtered.slice(0, maxPaths);
  return {
    ok: true,
    from,
    to,
    paths,
    total: paths.length,
    complete: true,
  };
}

// ---------------------------------------------------------------------------
// 5. graph.coupled (Non-AST Coupling: git_cochange, ffi_wire, codegen_twin, doc_citation, go_impl)
// ---------------------------------------------------------------------------
function isCodeGeneratedContent(content: string): boolean {
  const head = content.slice(0, 1024);
  return /(?:\/\/|#)\s*Code generated\b[^\n]*DO NOT EDIT/i.test(head) || /@generated\b/i.test(head);
}

function toCanonicalSnake(ident: string): string {
  return ident
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

const GENERIC_WIRE_STOPWORDS = new Set([
  "default_value", "error_message", "file_path", "line_number", "start_line", "end_line",
  "project_root", "source_text", "created_at", "updated_at", "total_count", "max_length",
  "min_length", "input_data", "output_data", "status_code", "content_type", "user_agent",
  "read_only", "write_only", "is_enabled", "is_active", "is_valid", "has_error",
  "to_string", "from_str", "into_iter", "hash_map", "hash_set", "vec_deque",
  "structured_content", "abort_signal", "timeout_ms", "max_bytes", "max_files",
  "is_absolute", "canonical_path", "by_canonical", "target_path", "resolved_path",
  "display_path", "relative_path", "source_path", "source_root", "raw_text",
  "content_hash", "source_hash", "line_count", "session_id", "user_id", "request_id",
  "trace_id", "tool_id", "call_id", "file_name", "dir_path", "exit_code", "log_path",
  "max_tokens", "min_tokens", "max_items", "max_depth", "max_lines", "output_text",
  "input_text", "error_code", "path", "root", "cwd", "name", "id", "type", "kind",
  "status", "result", "error", "data", "text", "value", "options", "args", "config",
  "lines", "state", "key", "item", "items", "index", "count", "total", "length",
  "size", "start", "end", "limit", "offset", "token", "tokens", "message", "payload",
  "response", "request", "context", "metadata", "version", "format", "source", "target",
  "output", "input", "content", "label", "title", "description", "enabled", "disabled",
  "timeout", "signal", "buffer", "stream", "cache", "store",
]);

function extractWireSymbols(content: string, ext = ""): { exactSnake: Set<string>; normalized: Map<string, string> } {
  const exactSnake = new Set<string>();
  const normalized = new Map<string, string>();
  const sample = content.length > 200_000 ? content.slice(0, 200_000) : content;
  const minLen = ext === ".proto" || ext === ".sql" ? 7 : 10;

  for (const m of sample.matchAll(/["']([a-z][a-z0-9]*(?:_[a-z0-9]+){1,6})["']/g)) {
    const raw = m[1]!;
    if (raw.length < 8 || GENERIC_WIRE_STOPWORDS.has(raw)) continue;
    exactSnake.add(raw);
    normalized.set(raw, raw);
  }
  if (ext === ".proto") {
    for (const m of sample.matchAll(/^\s*(?:message|rpc|enum|service)\s+([A-Za-z][A-Za-z0-9_]{5,64})\b/gm)) {
      const snake = toCanonicalSnake(m[1]!);
      if (snake.length >= 6 && !GENERIC_WIRE_STOPWORDS.has(snake)) normalized.set(snake, m[1]!);
    }
    for (const m of sample.matchAll(/\b([a-z][a-z0-9]*_[a-z0-9_]{3,60})\s*=\s*\d+/g)) {
      if (m[1]!.length >= 7 && !GENERIC_WIRE_STOPWORDS.has(m[1]!)) {
        exactSnake.add(m[1]!);
        normalized.set(m[1]!, m[1]!);
      }
    }
  } else if (ext === ".sql") {
    for (const m of sample.matchAll(/\b([a-z][a-z0-9]*_[a-z0-9_]{3,60})\b/g)) {
      if (m[1]!.length >= 7 && !GENERIC_WIRE_STOPWORDS.has(m[1]!)) {
        exactSnake.add(m[1]!);
        normalized.set(m[1]!, m[1]!);
      }
    }
  }
  for (const m of sample.matchAll(/\b([A-Za-z][A-Za-z0-9_]{6,64})\b/g)) {
    const raw = m[1]!;
    const hasUnderscore = raw.includes("_") && /[a-z]/.test(raw);
    const hasCamel = /[a-z][A-Z]/.test(raw);
    if (!hasUnderscore && !hasCamel) continue;
    const snake = toCanonicalSnake(raw);
    if (snake.length < minLen || !snake.includes("_") || GENERIC_WIRE_STOPWORDS.has(snake)) continue;
    if (hasUnderscore && raw === raw.toLowerCase()) exactSnake.add(raw);
    if (!normalized.has(snake)) normalized.set(snake, raw);
  }
  return { exactSnake, normalized };
}

function collectGitCochange(
  projectRoot: string,
  targetCanonical: string,
  cwd: string,
  directImportCanonicals: Set<string>,
): GraphCoupledItem[] {
  const relTarget = relative(projectRoot, targetCanonical).replace(/\\/g, "/");
  if (!relTarget || relTarget.startsWith("../")) return [];
  let stdout = "";
  try {
    stdout = execFileSync(
      "git",
      ["log", "--name-only", "--pretty=format:---COMMIT---", "-n", "250"],
      { cwd: projectRoot, encoding: "utf8", timeout: 4_000, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return [];
  }

  let totalCommits = 0;
  let targetCommits = 0;
  const fileCommitCounts = new Map<string, number>();
  const cochangeCounts = new Map<string, number>();

  for (const block of stdout.split("---COMMIT---")) {
    const files = [...new Set(block.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    if (files.length === 0 || files.length > 40) continue;
    totalCommits++;
    const hasTarget = files.includes(relTarget);
    if (hasTarget) targetCommits++;
    for (const f of files) {
      fileCommitCounts.set(f, (fileCommitCounts.get(f) ?? 0) + 1);
      if (hasTarget && f !== relTarget) cochangeCounts.set(f, (cochangeCounts.get(f) ?? 0) + 1);
    }
  }
  if (targetCommits < 2 || totalCommits < 2) return [];

  const items: GraphCoupledItem[] = [];
  for (const [otherRel, coAB] of cochangeCounts.entries()) {
    if (coAB < 2 || NOISY_HUB_RE.test(otherRel)) continue;
    if (/\.(?:node|so|dylib|dll|exe|wasm|png|jpg|jpeg|gif|pdf|zip|tar|gz)$/i.test(otherRel) || /(?:^|\/)bin\/[^/]+\/[^/.]+$/.test(otherRel)) continue;
    const absOther = join(projectRoot, otherRel);
    let canonOther: string;
    try {
      if (!existsSync(absOther) || !statSync(absOther).isFile()) continue;
      canonOther = canonicalExistingPath(absOther);
    } catch { continue; }
    if (canonOther === targetCanonical || directImportCanonicals.has(canonOther)) continue;
    const countB = fileCommitCounts.get(otherRel) ?? coAB;
    const pBgivenA = coAB / targetCommits;
    const lift = (coAB * totalCommits) / (targetCommits * countB);
    if (lift < 2.5) continue;
    items.push({
      path: toGraphDisplayRel(cwd, projectRoot, canonOther),
      kind: "git_cochange",
      evidence: `co-changed ${coAB}/${targetCommits} commits (P(B|A)=${Math.round(pBgivenA * 100)}%, lift=${lift.toFixed(1)}x)`,
      score: Math.round(lift * (0.5 + pBgivenA) * Math.log2(coAB + 1) * 100) / 100,
    });
  }
  return items;
}

interface SymbolCouplingScope {
  symbolName: string;
  exactWire: Set<string>;
  tokens: Set<string>;
  stemTokens: Set<string>;
}

async function resolveSymbolCouplingScope(
  targetCanonical: string,
  symbolName: string,
  projectRoot: string,
  signal?: AbortSignal,
): Promise<SymbolCouplingScope | undefined> {
  const content = readSmallText(targetCanonical);
  if (!content) return undefined;

  let body: string | undefined;
  try {
    const out = await callPiNav({
      root: projectRoot,
      operation: "pi_nav_symbol_range",
      args: { path: targetCanonical, symbol: symbolName },
      timeoutMs: 1_500,
      signal,
    });
    const data = out?.structured?.data as any;
    const start = Number(data?.start ?? data?.startLine ?? data?.ranges?.[0]?.start);
    const end = Number(data?.end ?? data?.endLine ?? data?.ranges?.[0]?.end ?? start);
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start) {
      const lines = content.split(/\r?\n/);
      body = lines.slice(start - 1, Math.min(lines.length, end)).join("\n");
    }
  } catch {}

  if (!body) {
    const lines = content.split(/\r?\n/);
    const declRe = new RegExp(`(?:^|\\b)(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:function\\*?\\s+|class\\s+|const\\s+|let\\s+|var\\s+|fn\\s+|def\\s+|func\\s+(?:\\([^)]*\\)\\s*)?)${escapeRegExp(symbolName)}\\b`);
    const startIdx = lines.findIndex(l => declRe.test(l));
    if (startIdx >= 0) {
      let depth = 0;
      let sawBrace = false;
      let endIdx = Math.min(lines.length - 1, startIdx + 30);
      for (let i = startIdx; i < Math.min(lines.length, startIdx + 140); i++) {
        for (const ch of lines[i]!) {
          if (ch === "{") { depth++; sawBrace = true; }
          else if (ch === "}") depth--;
        }
        if (sawBrace && depth <= 0) { endIdx = i; break; }
      }
      body = lines.slice(startIdx, endIdx + 1).join("\n");
    }
  }

  const exactWire = new Set<string>();
  const tokens = new Set<string>();
  const stemTokens = new Set<string>();
  const addStemParts = (snake: string) => {
    const clean = snake.toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (clean.length < 5 || GENERIC_WIRE_STOPWORDS.has(clean)) return;
    stemTokens.add(clean);
    const stripped = clean.replace(/^(?:pi_nav|nav|mcp|rpc|ffi|api|op|tool)_/, "");
    if (stripped && stripped !== clean && stripped.length >= 5 && !GENERIC_WIRE_STOPWORDS.has(stripped)) {
      stemTokens.add(stripped);
      tokens.add(stripped);
    }
    const segs = stripped.split("_").filter(Boolean);
    if (segs.length >= 2) {
      for (const pair of [segs.slice(-2).join("_"), segs.slice(0, 2).join("_")]) {
        if (pair.length >= 6 && !GENERIC_WIRE_STOPWORDS.has(pair)) {
          stemTokens.add(pair);
          tokens.add(pair);
        }
      }
    }
  };

  const symSnake = toCanonicalSnake(symbolName);
  if (symSnake.length >= 5 && !GENERIC_WIRE_STOPWORDS.has(symSnake)) {
    tokens.add(symSnake);
    addStemParts(symSnake);
    const beforePrep = symSnake.split(/_(?:with|from|for|by|in|to)_/)[0];
    if (beforePrep && beforePrep.length >= 6) addStemParts(beforePrep);
  }
  if (body) {
    const extracted = extractWireSymbols(body);
    for (const exact of extracted.exactSnake) { exactWire.add(exact); tokens.add(exact); addStemParts(exact); }
    for (const snake of extracted.normalized.keys()) { tokens.add(snake); addStemParts(snake); }
    for (const m of body.matchAll(/["']([a-z][a-z0-9]*(?:[_-][a-z0-9]+)+)["']/g)) {
      const norm = m[1]!.replace(/-/g, "_").toLowerCase();
      if (norm.length >= 6 && !GENERIC_WIRE_STOPWORDS.has(norm)) {
        exactWire.add(norm);
        tokens.add(norm);
        addStemParts(norm);
      }
    }
  }
  return exactWire.size === 0 && tokens.size === 0 ? undefined : { symbolName, exactWire, tokens, stemTokens };
}

function normalizedFileStem(filePath: string): string {
  return toCanonicalSnake(basename(filePath, extname(filePath)).replace(/-/g, "_"));
}

export async function symbolHasFfiWireSignal(
  targetSpec: string,
  options: { cwd?: string; signal?: AbortSignal } = {},
): Promise<boolean> {
  const cwd = options.cwd ?? process.cwd();
  const { filePart, symbol } = parseTargetSpec(targetSpec);
  if (!symbol) return false;
  const canonicalPath = tryResolveExistingFile(cwd, filePart);
  if (!canonicalPath) return false;
  const projectRoot = resolveEffectiveProjectRoot(cwd, canonicalPath);
  const scope = await resolveSymbolCouplingScope(canonicalPath, symbol, projectRoot, options.signal);
  if (!scope) return false;
  if (scope.exactWire.size > 0) return true;
  for (const tok of scope.tokens) {
    if (/^(?:pi_nav_|napi_|ffi_|wasm_|ipc_|rpc_)/.test(tok)) return true;
  }
  return false;
}

function collectFfiWireCouplings(
  targetCanonical: string,
  cwd: string,
  projectRoot: string,
  directImportCanonicals: Set<string>,
  symbolScope?: SymbolCouplingScope,
): GraphCoupledItem[] {
  const targetText = readSmallText(targetCanonical);
  if (!targetText) return [];
  const targetLang = codeLanguageFamily(targetCanonical);
  const { exactSnake, normalized } = extractWireSymbols(targetText, extname(targetCanonical).toLowerCase());
  if (symbolScope) {
    for (const tok of symbolScope.exactWire) { exactSnake.add(tok); if (!normalized.has(tok)) normalized.set(tok, tok); }
    for (const tok of symbolScope.tokens) { if (!normalized.has(tok)) normalized.set(tok, tok); }
  }
  if (normalized.size === 0) return [];

  const pkgRoot = detectNearestPackageRoot(targetCanonical, projectRoot);
  const scanRoots = pkgRoot !== projectRoot ? [pkgRoot, projectRoot] : [projectRoot];
  const candidateFiles = new Set<string>();
  for (const root of scanRoots) {
    for (const f of collectWorkspaceCodeFiles(root, 1200, WIRE_SCAN_EXTS).files) {
      if (f === targetCanonical || directImportCanonicals.has(f) || codeLanguageFamily(f) === targetLang || NOISY_HUB_RE.test(f)) continue;
      candidateFiles.add(f);
    }
    if (candidateFiles.size >= 400) break;
  }
  if (candidateFiles.size === 0) return [];

  const fileHits = new Map<string, Array<{ snake: string; label: string; isExactWire: boolean; inSymbolScope: boolean }>>();
  const fileContents = new Map<string, string>();
  const docFreq = new Map<string, number>();

  for (const file of candidateFiles) {
    const content = readSmallText(file);
    if (!content) continue;
    const other = extractWireSymbols(content, extname(file).toLowerCase());
    if (other.normalized.size === 0) continue;
    const shared: Array<{ snake: string; label: string; isExactWire: boolean; inSymbolScope: boolean }> = [];
    for (const [snake, label] of normalized.entries()) {
      if (!other.normalized.has(snake)) continue;
      const isExactWire = exactSnake.has(snake) && other.exactSnake.has(snake);
      const inSymbolScope = Boolean(symbolScope && (symbolScope.exactWire.has(snake) || symbolScope.tokens.has(snake)));
      shared.push({ snake, label: isExactWire ? snake : label, isExactWire, inSymbolScope });
      docFreq.set(snake, (docFreq.get(snake) ?? 0) + 1);
    }
    if (shared.length > 0) {
      fileHits.set(file, shared);
      fileContents.set(file, content);
    }
  }

  const totalCrossLang = Math.max(1, candidateFiles.size);
  const maxDf = Math.max(3, Math.floor(totalCrossLang * 0.25));
  const items: GraphCoupledItem[] = [];

  for (const [file, hits] of fileHits.entries()) {
    const rare = hits.filter(h => (docFreq.get(h.snake) ?? 1) <= maxDf && !GENERIC_WIRE_STOPWORDS.has(h.snake));
    const symbolHits = rare.filter(h => h.inSymbolScope);
    const strongExact = rare.filter(h => h.isExactWire && (h.snake.split("_").length >= 3 || h.snake.length >= 16));
    const isGeneratedCand = isCodeGeneratedContent(fileContents.get(file) ?? "");
    if (rare.length < 2 && strongExact.length === 0 && !isGeneratedCand) continue;

    rare.sort((a, b) => {
      const aPri = (a.inSymbolScope ? 100 : 0) + (a.isExactWire ? 10 : 0) + a.snake.length / 10 - (docFreq.get(a.snake) ?? 1);
      const bPri = (b.inSymbolScope ? 100 : 0) + (b.isExactWire ? 10 : 0) + b.snake.length / 10 - (docFreq.get(b.snake) ?? 1);
      return bPri - aPri;
    });

    const baseScore = rare.reduce((sum, h) => {
      const idf = Math.log2((totalCrossLang + 1) / ((docFreq.get(h.snake) ?? 1) + 0.5));
      return sum + (h.isExactWire ? 3.0 : 1.5) * Math.max(1, idf);
    }, 0);
    let rawScore = baseScore;
    if (symbolScope) {
      if (symbolHits.length > 0) {
        let boost = 0;
        for (const h of symbolHits) {
          const idf = Math.log2((totalCrossLang + 1) / ((docFreq.get(h.snake) ?? 1) + 0.5));
          boost += (symbolScope.exactWire.has(h.snake) ? 120 : 40) * Math.max(1, idf);
        }
        const stem = normalizedFileStem(file);
        if (stem && (symbolScope.stemTokens.has(stem) || symbolScope.exactWire.has(stem))) boost += 150;
        rawScore = baseScore * 0.05 + boost;
      } else {
        rawScore = baseScore * 0.15;
      }
    }
    const score = Math.round((isTestLikePath(file) ? rawScore * 0.25 : rawScore) * 100) / 100;
    const fileContent = fileContents.get(file) ?? "";
    const isGenerated = isCodeGeneratedContent(fileContent);

    // Locate first wire token line & enclosing symbol
    const lines = fileContent.split(/\r?\n/);
    let matchLine: number | undefined;
    let matchedTok: string | undefined;
    const searchToks: string[] = [];
    for (const h of rare.slice(0, 6)) {
      for (const c of [h.label, h.snake, h.snake.replace(/^(?:pi_nav|nav|mcp|rpc|ffi|api|op|tool)_/, "")]) {
        if (c && c.length >= 5 && !searchToks.includes(c)) searchToks.push(c);
      }
    }
    for (const tok of searchToks) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(tok)}(?![A-Za-z0-9_])`, "i");
      const idx = lines.findIndex(l => re.test(l));
      if (idx >= 0) { matchLine = idx + 1; matchedTok = tok; break; }
    }
    const enclosing = matchLine !== undefined ? findEnclosingSymbolName(lines, matchLine - 1) ?? matchedTok : undefined;
    const scopeTag = symbolScope && symbolHits.length > 0 ? ` [symbol: ${symbolScope.symbolName}]` : "";
    items.push({
      path: toGraphDisplayRel(cwd, projectRoot, file),
      kind: isGenerated ? "codegen_twin" : "ffi_wire",
      evidence: `${isGenerated ? "generated codegen twin" : "shared FFI/wire symbols"} (${targetLang}↔${codeLanguageFamily(file)})${scopeTag}: ${rare.slice(0, 4).map(h => h.label).join(", ")}`,
      score,
      ...(matchLine !== undefined ? { line: matchLine } : {}),
      ...(enclosing ? { symbol: enclosing } : {}),
    });
  }
  return items;
}

function collectProseDocCouplings(
  targetCanonical: string,
  cwd: string,
  projectRoot: string,
  symbolScope?: SymbolCouplingScope,
): GraphCoupledItem[] {
  const docs = getMarkdownDocIndex(projectRoot, targetCanonical);
  if (docs.size === 0) return [];
  const relFromRoot = relative(projectRoot, targetCanonical).replace(/\\/g, "/");
  const pkgRoot = detectNearestPackageRoot(targetCanonical, projectRoot);
  const relFromPkg = pkgRoot !== projectRoot ? relative(pkgRoot, targetCanonical).replace(/\\/g, "/") : relFromRoot;
  const baseName = basename(targetCanonical);
  const stem = basename(targetCanonical, extname(targetCanonical));
  const nonGenericBase = !["index", "mod", "main", "lib"].includes(stem.toLowerCase()) && baseName.length >= 5 ? baseName : undefined;
  const exported = extractPrimaryExportedSymbols(targetCanonical).filter(s => s.length >= 7);

  const items: GraphCoupledItem[] = [];
  for (const doc of docs.values()) {
    if (doc.canonicalPath === targetCanonical || NOISY_HUB_RE.test(doc.relFromRoot)) continue;
    if (doc.codeLinks.some(l => l.resolvedCanonical === targetCanonical || l.raw === relFromRoot || l.raw === relFromPkg)) continue;

    const matchedTokens: string[] = [];
    let bestLine: number | undefined;
    const rec = (line: number | undefined) => {
      if (bestLine === undefined && typeof line === "number" && Number.isInteger(line) && line >= 1) bestLine = line;
    };
    let score = 0;
    if (symbolScope) {
      if (doc.backtickLines.has(symbolScope.symbolName)) {
        matchedTokens.push(symbolScope.symbolName);
        rec(doc.backtickLines.get(symbolScope.symbolName));
        score += 24;
      }
      for (const wire of symbolScope.exactWire) {
        if (doc.backtickLines.has(wire) || doc.backtickLowerLines.has(wire)) {
          matchedTokens.push(wire);
          rec(doc.backtickLines.get(wire) ?? doc.backtickLowerLines.get(wire));
          score += 18;
          if (matchedTokens.length >= 3) break;
        }
      }
    }
    if (doc.backtickLines.has(relFromRoot) || doc.backtickLines.has(relFromPkg)) {
      matchedTokens.push(relFromPkg);
      rec(doc.backtickLines.get(relFromRoot) ?? doc.backtickLines.get(relFromPkg));
      score += 6;
    } else if (nonGenericBase && (doc.backtickLines.has(nonGenericBase) || doc.backtickLowerLines.has(nonGenericBase.toLowerCase()))) {
      matchedTokens.push(nonGenericBase);
      rec(doc.backtickLines.get(nonGenericBase) ?? doc.backtickLowerLines.get(nonGenericBase.toLowerCase()));
      score += 4.5;
    }
    for (const sym of exported.slice(0, 10)) {
      if (matchedTokens.includes(sym) || !doc.backtickLines.has(sym)) continue;
      matchedTokens.push(sym);
      rec(doc.backtickLines.get(sym));
      score += 3.5;
      if (matchedTokens.length >= 4) break;
    }
    if (matchedTokens.length === 0) continue;
    if (doc.isDecisionDoc) score += 2;

    let docSymbol: string | undefined;
    if (bestLine !== undefined && doc.headings.length > 0) {
      for (const h of doc.headings) {
        if (h.line <= bestLine) docSymbol = h.text;
        else break;
      }
    }
    items.push({
      path: toGraphDisplayRel(cwd, projectRoot, doc.canonicalPath),
      kind: "doc_citation",
      evidence: `backtick citation without frontmatter code:: ${matchedTokens.slice(0, 3).map(t => `\`${t}\``).join(", ")}`,
      score: Math.round(score * 100) / 100,
      ...(bestLine !== undefined ? { line: bestLine } : {}),
      symbol: docSymbol ?? matchedTokens[0],
    });
  }
  return items;
}

export function extractGoParamArityFromLines(
  lines: readonly string[],
  startIdx: number,
  openParenIndex: number,
): number | undefined {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let sawOpen = false;
  let hasToken = false;
  let count = 0;
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 12); i++) {
    const row = lines[i]!;
    for (let c = i === startIdx ? openParenIndex : 0; c < row.length; c++) {
      const ch = row[c]!;
      if (!sawOpen) {
        if (ch === "(") { sawOpen = true; parenDepth = 1; }
        continue;
      }
      if (ch === "(") {
        parenDepth++;
        if (parenDepth === 2 && bracketDepth === 0 && braceDepth === 0) hasToken = true;
      } else if (ch === ")") {
        parenDepth--;
        if (parenDepth === 0) return hasToken ? count + 1 : count;
      } else if (ch === "[") {
        bracketDepth++;
        if (parenDepth === 1 && braceDepth === 0) hasToken = true;
      } else if (ch === "]") {
        if (bracketDepth > 0) bracketDepth--;
      } else if (ch === "{") {
        braceDepth++;
        if (parenDepth === 1 && bracketDepth === 0) hasToken = true;
      } else if (ch === "}") {
        if (braceDepth > 0) braceDepth--;
      } else if (ch === "," && parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
        if (hasToken) count++;
        hasToken = false;
      } else if (parenDepth === 1 && bracketDepth === 0 && braceDepth === 0 && !/\s/.test(ch)) {
        hasToken = true;
      }
    }
  }
  return undefined;
}

export function extractGoInterfaces(content: string, ifaceName?: string): GoInterfaceDef[] {
  const lines = blankOutStringsAndComments(normalizeToLF(stripBom(content).text), ".go").split("\n");
  const out: GoInterfaceDef[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s+interface\s*\{/.exec(lines[i]!);
    if (!m) continue;
    const name = m[1]!;
    if (ifaceName && name !== ifaceName) continue;
    const methods: string[] = [];
    const methodArities: Record<string, number | undefined> = {};
    let depth = 0;
    for (let j = i; j < Math.min(lines.length, i + 120); j++) {
      const row = lines[j]!;
      for (const ch of row) {
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
      }
      if (j > i && depth >= 1) {
        const meth = /^\s*([A-Z][A-Za-z0-9_]*)\s*\(/.exec(row);
        if (meth?.[1] && !methods.includes(meth[1])) {
          methods.push(meth[1]);
          const openParen = row.indexOf("(", meth.index);
          methodArities[meth[1]] = openParen >= 0 ? extractGoParamArityFromLines(lines, j, openParen) : undefined;
        }
      }
      if (depth <= 0) break;
    }
    if (methods.length > 0) out.push({ name, methods, methodArities });
  }
  return out;
}

export function targetHasGoInterface(targetSpec: string, options: { cwd?: string } = {}): boolean {
  const cwd = options.cwd ?? process.cwd();
  const { filePart, symbol } = parseTargetSpec(targetSpec);
  const canonicalPath = tryResolveExistingFile(cwd, filePart);
  if (!canonicalPath || extname(canonicalPath).toLowerCase() !== ".go") return false;
  const content = readSmallText(canonicalPath);
  return content ? extractGoInterfaces(content, symbol).length > 0 : false;
}

async function collectGoInterfaceImplementations(
  targetCanonical: string,
  cwd: string,
  projectRoot: string,
  ifaceName?: string,
  signal?: AbortSignal,
): Promise<GraphCoupledItem[]> {
  if (extname(targetCanonical).toLowerCase() !== ".go") return [];
  const targetText = readSmallText(targetCanonical);
  if (!targetText) return [];
  const ifaces = extractGoInterfaces(targetText, ifaceName);
  if (ifaces.length === 0) return [];

  // Prefer native `graph.sqlite` `implements` when available, supplementing with >=75% partial matches.
  const byKey = new Map<string, GraphCoupledItem>();
  const rel = relative(projectRoot, targetCanonical).replace(/\\/g, "/");
  if (rel && !rel.startsWith("..")) {
    const nativeTarget = ifaceName ? `${rel}:${ifaceName}` : rel;
    const native = await queryPiNavGraphWithSync<{
      implements?: Array<{ path: string; line: number; symbol?: string; targetSymbol?: string }>;
    }>({ root: projectRoot, op: "refs", target: nativeTarget, limit: 50, signal, timeoutMs: 1_500 }, [rel]);
    if (native?.ready === true && Array.isArray(native.implements) && native.implements.length > 0) {
      for (const imp of native.implements) {
        if (!imp.path || !imp.symbol) continue;
        const abs = resolve(projectRoot, imp.path);
        const disp = toGraphDisplayRel(cwd, projectRoot, abs);
        const iName = imp.targetSymbol ?? ifaceName ?? ifaces[0]!.name;
        const iface = ifaces.find(i => i.name === iName) ?? ifaces[0]!;
        const score = Math.round((85 + iface.methods.length * 4) * (isTestLikePath(abs) ? 0.65 : 1) * 100) / 100;
        byKey.set(`${disp}\0${imp.symbol}`, {
          path: disp,
          kind: "go_impl",
          symbol: imp.symbol,
          line: imp.line,
          evidence: `implements Go interface ${iface.name} (${iface.methods.length}/${iface.methods.length} methods: ${iface.methods.slice(0, 4).join(", ")})`,
          score,
        });
      }
      if (byKey.size > 0 && ifaces.every(i => i.methods.length <= 2)) {
        return [...byKey.values()];
      }
    }
  }

  const goInfo = findGoModuleInfo(targetCanonical, projectRoot);
  const { files } = collectWorkspaceCodeFiles(goInfo?.modDir ?? projectRoot, 1500, new Set([".go"]), { signal });
  const structMethods = new Map<string, { file: string; line: number; structType: string; methods: Set<string> }>();
  const recvRe = /^\s*func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]+\])?\s*\)\s*([A-Z][A-Za-z0-9_]*)\s*\(/;

  for (const file of files) {
    if (file === targetCanonical) continue;
    const content = readSmallText(file);
    if (!content) continue;
    const lines = content.split(/\r?\n/);
    const dir = dirname(file);
    for (let i = 0; i < lines.length; i++) {
      const m = recvRe.exec(lines[i]!);
      if (!m) continue;
      const key = `${dir}\0${m[1]!}`;
      let entry = structMethods.get(key);
      if (!entry) {
        entry = { file, line: i + 1, structType: m[1]!, methods: new Set() };
        structMethods.set(key, entry);
      }
      entry.methods.add(m[2]!);
    }
  }

  for (const iface of ifaces) {
    const minRequired = iface.methods.length <= 2 ? iface.methods.length : Math.ceil(iface.methods.length * 0.75);
    for (const entry of structMethods.values()) {
      const matched = iface.methods.filter(m => entry.methods.has(m));
      if (matched.length < minRequired) continue;
      const disp = toGraphDisplayRel(cwd, projectRoot, entry.file);
      const dedupeKey = `${disp}\0${entry.structType}`;
      if (byKey.has(dedupeKey)) continue;
      const ratio = matched.length / iface.methods.length;
      const score = Math.round(((ratio >= 1 ? 85 : 55 * ratio) + matched.length * 4) * (isTestLikePath(entry.file) ? 0.65 : 1) * 100) / 100;
      byKey.set(dedupeKey, {
        path: disp,
        kind: "go_impl",
        symbol: entry.structType,
        line: entry.line,
        evidence: `implements Go interface ${iface.name} (${matched.length}/${iface.methods.length} methods: ${matched.slice(0, 4).join(", ")})`,
        score,
      });
    }
  }
  return [...byKey.values()];
}

const VALID_COUPLED_KINDS = new Set<GraphCoupledItem["kind"]>(["git_cochange", "ffi_wire", "doc_citation", "go_impl", "codegen_twin"]);

export async function graphCoupled(
  targetPath: string,
  options: { cwd?: string; kind?: GraphCoupledItem["kind"] | GraphCoupledItem["kind"][]; limit?: number; signal?: AbortSignal } = {},
): Promise<GraphCoupledResult> {
  const cwd = options.cwd ?? process.cwd();
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 15)));
  let kindFilter: Set<GraphCoupledItem["kind"]> | undefined;
  if (options.kind !== undefined) {
    const rawKinds = Array.isArray(options.kind) ? options.kind : [options.kind];
    kindFilter = new Set(
      rawKinds
        .map(k => String(k ?? "").trim().toLowerCase() as GraphCoupledItem["kind"])
        .filter(k => VALID_COUPLED_KINDS.has(k)),
    );
  }
  const { filePart, symbol } = parseTargetSpec(targetPath);
  const canonicalPath = tryResolveExistingFile(cwd, filePart);
  if (!canonicalPath) {
    return { ok: false, items: [], total: 0, complete: false, completeness: "unsupported", error: `File not found: ${filePart}` };
  }
  const completeness = graphCompletenessForPath(canonicalPath);
  const projectRoot = resolveEffectiveProjectRoot(cwd, canonicalPath);
  const displayBase = resolveDisplayBase(cwd, canonicalPath, projectRoot);
  const symbolScope = symbol
    ? await resolveSymbolCouplingScope(canonicalPath, symbol, projectRoot, options.signal)
    : undefined;

  const directCanonicals = new Set<string>([canonicalPath]);
  const outgoing = await resolveOutgoingWorkspaceImports({
    cwd: displayBase,
    canonicalPath,
    projectRoot,
    signal: options.signal,
    timeoutMs: 2_000,
  });
  for (const imp of outgoing) directCanonicals.add(imp.canonicalPath);
  const importers = findDirectImportersFast(displayBase, canonicalPath, projectRoot, { deadlineMs: 40 });
  for (const rel of importers) {
    const canon = tryResolveExistingFile(displayBase, rel) ?? tryResolveExistingFile(projectRoot, rel);
    if (canon) directCanonicals.add(canon);
  }

  const cochange = !kindFilter || kindFilter.has("git_cochange")
    ? collectGitCochange(projectRoot, canonicalPath, displayBase, directCanonicals)
    : [];
  if (symbolScope && cochange.length > 0) {
    for (const item of cochange) {
      const stem = normalizedFileStem(item.path);
      if (stem && (symbolScope.stemTokens.has(stem) || symbolScope.exactWire.has(stem))) {
        item.score = Math.round((item.score + 20) * 100) / 100;
      }
    }
  }
  const ffi = !kindFilter || kindFilter.has("ffi_wire") || kindFilter.has("codegen_twin")
    ? collectFfiWireCouplings(canonicalPath, displayBase, projectRoot, directCanonicals, symbolScope)
        .filter(it => !kindFilter || kindFilter.has(it.kind))
    : [];
  const goImpls = !kindFilter || kindFilter.has("go_impl")
    ? await collectGoInterfaceImplementations(canonicalPath, displayBase, projectRoot, symbol, options.signal)
    : [];
  const proseDocs = !kindFilter || kindFilter.has("doc_citation")
    ? collectProseDocCouplings(canonicalPath, displayBase, projectRoot, symbolScope)
    : [];

  const byPath = new Map<string, GraphCoupledItem>();
  for (const item of [...goImpls, ...ffi, ...cochange, ...proseDocs]) {
    const prev = byPath.get(item.path);
    if (!prev) {
      byPath.set(item.path, item);
    } else if (item.score > prev.score) {
      byPath.set(item.path, {
        ...item,
        ...(item.line === undefined && prev.line !== undefined ? { line: prev.line } : {}),
        ...(item.symbol === undefined && prev.symbol !== undefined ? { symbol: prev.symbol } : {}),
        evidence: `${item.evidence}; ${prev.evidence}`,
        score: Math.round((item.score + prev.score * 0.35) * 100) / 100,
      });
    } else {
      byPath.set(item.path, {
        ...prev,
        ...(prev.line === undefined && item.line !== undefined ? { line: item.line } : {}),
        ...(prev.symbol === undefined && item.symbol !== undefined ? { symbol: item.symbol } : {}),
        evidence: `${prev.evidence}; ${item.evidence}`,
        score: Math.round((prev.score + item.score * 0.35) * 100) / 100,
      });
    }
  }

  const sorted = [...byPath.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const topFfiScore = sorted.find(it => it.kind === "ffi_wire" || it.kind === "codegen_twin")?.score ?? 0;
  const allItems = symbolScope && topFfiScore > 0
    ? sorted.filter(it => (it.kind !== "ffi_wire" && it.kind !== "codegen_twin") || it.score >= topFfiScore * 0.08)
    : sorted;
  const items = allItems.slice(0, limit);
  const total = allItems.length;
  return {
    ok: true,
    path: toGraphDisplayRel(displayBase, projectRoot, canonicalPath),
    items,
    total,
    complete: completeness === "unsupported" ? false : items.length >= total,
    completeness,
  };
}

// ---------------------------------------------------------------------------
// 6. graph.sibling_cowiring (Native `pi-nav` `graph.sqlite`)
// ---------------------------------------------------------------------------
const CONTRACT_KEYWORD_STOPWORDS = new Set([
  "return", "const", "let", "var", "function", "class", "if", "else", "for", "while",
  "switch", "case", "default", "type", "interface", "export", "import", "async", "await",
  "true", "false", "null", "undefined", "this", "super", "new", "void", "never", "any",
  "unknown", "string", "number", "boolean", "object", "symbol", "bigint", "readonly",
]);

function extractBalancedBlock(text: string, openIdx: number, openChar: string, closeChar: string): { content: string; endIdx: number } | undefined {
  if (text[openIdx] !== openChar) return undefined;
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return { content: text.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return undefined;
}

function extractBalancedAngle(text: string, openIdx: number): { content: string; endIdx: number } | undefined {
  if (text[openIdx] !== "<") return undefined;
  let angleDepth = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "=" && text[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === "<") angleDepth++;
      else if (ch === ">") {
        angleDepth--;
        if (angleDepth === 0) return { content: text.slice(openIdx + 1, i), endIdx: i };
      }
    }
  }
  return undefined;
}

function findTopLevelAssignEq(text: string, startIdx: number): number {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "=" && text[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (ch === "<") angleDepth++;
      else if (ch === ">") angleDepth = Math.max(0, angleDepth - 1);
      else if (
        ch === "="
        && angleDepth === 0
        && text[i + 1] !== "="
        && text[i - 1] !== "!"
        && text[i - 1] !== "="
        && text[i - 1] !== "<"
        && text[i - 1] !== ">"
      ) {
        return i;
      } else if (ch === ";" && angleDepth === 0) {
        return -1;
      }
    }
  }
  return -1;
}

function collectTopLevelObjectProps(blockBody: string, out: Set<string>): void {
  let depth = 0;
  let i = 0;
  while (i < blockBody.length) {
    const ch = blockBody[i]!;
    if (ch === "=" && blockBody[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[" || ch === "<") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]" || ch === ">") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0 && /[A-Za-z_$]/.test(ch)) {
      const prev = i > 0 ? blockBody[i - 1]! : "\n";
      if (prev === "\n" || prev === ";" || prev === "," || prev === " " || prev === "\t") {
        const m = /^(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\??\s*:/.exec(blockBody.slice(i));
        if (m && m[1] && !CONTRACT_KEYWORD_STOPWORDS.has(m[1])) {
          // Ensure this property starts a member entry (preceded only by whitespace/delimiters since line start/separator)
          const lineStart = Math.max(blockBody.lastIndexOf("\n", i - 1), blockBody.lastIndexOf(";", i - 1), blockBody.lastIndexOf(",", i - 1));
          const lead = blockBody.slice(lineStart + 1, i).trim();
          if (!lead || lead === "readonly") {
            out.add(m[1]);
            i += m[0].length;
            continue;
          }
        }
      }
    }
    i++;
  }
}

function collectObjectTypesInTypeExpr(typeExpr: string, out: Set<string>): void {
  let i = 0;
  while (i < typeExpr.length) {
    if (typeExpr[i] === "{") {
      const blk = extractBalancedBlock(typeExpr, i, "{", "}");
      if (blk) {
        collectTopLevelObjectProps(blk.content, out);
        i = blk.endIdx + 1;
        continue;
      }
    }
    i++;
  }
}

function collectDestructuredKeys(blockBody: string, out: Set<string>): void {
  let depth = 0;
  let start = 0;
  const pushPart = (part: string) => {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("...")) return;
    const m = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*[:=]|$)/.exec(trimmed);
    if (m && m[1] && !CONTRACT_KEYWORD_STOPWORDS.has(m[1])) out.add(m[1]);
  };
  for (let i = 0; i < blockBody.length; i++) {
    const ch = blockBody[i]!;
    if (ch === "=" && blockBody[i + 1] === ">") {
      i++;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[" || ch === "<") depth++;
    else if (ch === "}" || ch === ")" || ch === "]" || ch === ">") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      pushPart(blockBody.slice(start, i));
      start = i + 1;
    }
  }
  pushPart(blockBody.slice(start));
}

function extractPropsFromParamList(paramContent: string, out: Set<string>): void {
  const ptext = paramContent.trim();
  if (!ptext) return;
  if (ptext.startsWith("{")) {
    const dblk = extractBalancedBlock(ptext, 0, "{", "}");
    if (dblk) collectDestructuredKeys(dblk.content, out);
    const afterDestr = dblk ? ptext.slice(dblk.endIdx + 1).trim() : "";
    if (afterDestr.startsWith(":")) {
      const typeBrace = afterDestr.indexOf("{");
      if (typeBrace >= 0) {
        const tblk = extractBalancedBlock(afterDestr, typeBrace, "{", "}");
        if (tblk) collectTopLevelObjectProps(tblk.content, out);
      }
    }
  } else {
    const colonIdx = ptext.indexOf(":");
    if (colonIdx > 0) {
      const afterColon = ptext.slice(colonIdx + 1).trim();
      if (afterColon.startsWith("{")) {
        const tblk = extractBalancedBlock(afterColon, 0, "{", "}");
        if (tblk) collectTopLevelObjectProps(tblk.content, out);
      }
    }
  }
}

function extractComponentRhsProps(masked: string, rhsStart: number, out: Set<string>): void {
  let pos = rhsStart;
  const skipWs = () => {
    while (pos < masked.length && /\s/.test(masked[pos]!)) pos++;
  };
  skipWs();

  // Unwrap zero or more React.memo / React.forwardRef / memo / forwardRef wrappers, capturing inline generic props.
  for (let guard = 0; guard < 4; guard++) {
    const wrapMatch = /^(?:React\s*\.\s*)?(?:memo|forwardRef)\b/.exec(masked.slice(pos));
    if (!wrapMatch) break;
    pos += wrapMatch[0].length;
    skipWs();
    if (masked[pos] === "<") {
      const angle = extractBalancedAngle(masked, pos);
      if (!angle) return;
      collectObjectTypesInTypeExpr(angle.content, out);
      pos = angle.endIdx + 1;
      skipWs();
    }
    if (masked[pos] === "(") {
      pos++;
      skipWs();
    } else {
      return;
    }
  }

  // Optional `async` / `function [Name]`
  const asyncMatch = /^async\b/.exec(masked.slice(pos));
  if (asyncMatch) {
    pos += asyncMatch[0].length;
    skipWs();
  }
  const fnKwMatch = /^function\b(?:\s+[A-Za-z_$][A-Za-z0-9_$]*)?/.exec(masked.slice(pos));
  if (fnKwMatch) {
    pos += fnKwMatch[0].length;
    skipWs();
  }
  // Optional generic type parameters `<T, ...>` before `(`
  if (masked[pos] === "<") {
    const angle = extractBalancedAngle(masked, pos);
    if (!angle) return;
    pos = angle.endIdx + 1;
    skipWs();
  }
  if (masked[pos] === "(") {
    const parenBlk = extractBalancedBlock(masked, pos, "(", ")");
    if (parenBlk) extractPropsFromParamList(parenBlk.content, out);
  }
}

/** Extract local imported symbol names and prop/contract identifiers from a source file for `refs(view:"compare")`. */
export function extractPeerContractSignature(absPath: string): PeerContractSignature {
  const importedSymbols = new Set<string>();
  const contractProps = new Set<string>();
  let raw = "";
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return { importedSymbols: [], contractProps: [] };
    raw = normalizeToLF(stripBom(readFileSync(absPath, "utf8")).text);
  } catch {
    return { importedSymbols: [], contractProps: [] };
  }
  const ext = extname(absPath).toLowerCase();
  const masked = blankOutStringsAndComments(raw, ext);

  if (JS_TS_EXTS.has(ext)) {
    // 1. Local workspace named imports: `import [type] { a, b as c } from "./..."`
    const impRe = /\bimport\s+(?:type\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*\s*,\s*)?\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
    let im: RegExpExecArray | null;
    while ((im = impRe.exec(raw)) !== null) {
      const spec = im[2]!.trim();
      if (!spec.startsWith(".")) continue;
      for (const piece of im[1]!.split(",")) {
        const clean = piece.replace(/^\s*type\s+/, "").trim();
        if (!clean) continue;
        const orig = clean.split(/\s+as\s+/)[0]?.trim();
        if (orig && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(orig)) importedSymbols.add(orig);
      }
    }

    // 2. Interfaces & object type aliases (e.g. `interface AmountInputProps { ... }`, `type Props = { ... }`)
    const ifaceRe = /\b(?:interface\s+[A-Za-z_$][A-Za-z0-9_$]*(?:\s*<[^>]*>)?(?:\s+extends\s+[^{]+)?\s*|type\s+[A-Za-z_$][A-Za-z0-9_$]*(?:\s*<[^>]*>)?\s*=\s*(?:[A-Za-z_$][A-Za-z0-9_$.<>,\s]*&\s*)?)\{/g;
    let ifm: RegExpExecArray | null;
    while ((ifm = ifaceRe.exec(masked)) !== null) {
      const braceIdx = ifm.index + ifm[0].length - 1;
      const blk = extractBalancedBlock(masked, braceIdx, "{", "}");
      if (blk) collectTopLevelObjectProps(blk.content, contractProps);
    }

    // 3. Exported (including bottom `export default Ident` / `export { Ident }`) functions, React.FC arrows, and React.memo/forwardRef components
    const reExportedLocals = new Set<string>();
    const expDefIdentRe = /\bexport\s+default\s+(?:(?:React\s*\.\s*)?(?:memo|forwardRef)\s*\(\s*)*([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    let edm: RegExpExecArray | null;
    while ((edm = expDefIdentRe.exec(masked)) !== null) {
      const id = edm[1];
      if (id && !CONTRACT_KEYWORD_STOPWORDS.has(id)) reExportedLocals.add(id);
    }
    const expNamedRe = /\bexport\s+(?!type\b)\{([^}]+)\}(?!\s*from\b)/g;
    let enm: RegExpExecArray | null;
    while ((enm = expNamedRe.exec(masked)) !== null) {
      for (const piece of enm[1]!.split(",")) {
        const clean = piece.replace(/^\s*type\s+/, "").trim();
        if (!clean) continue;
        const localName = clean.split(/\s+as\s+/)[0]?.trim();
        if (localName && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(localName) && !CONTRACT_KEYWORD_STOPWORDS.has(localName)) {
          reExportedLocals.add(localName);
        }
      }
    }

    // 3a. Function declarations (`export [default] [async] function Foo(...)` or local `function Foo(...)` re-exported at bottom)
    const fnDeclRe = /\b(export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)?/g;
    let fdm: RegExpExecArray | null;
    while ((fdm = fnDeclRe.exec(masked)) !== null) {
      const isExported = Boolean(fdm[1]) || (Boolean(fdm[2]) && reExportedLocals.has(fdm[2]!));
      if (!isExported) continue;
      let pos = fdm.index + fdm[0].length;
      while (pos < masked.length && /\s/.test(masked[pos]!)) pos++;
      if (masked[pos] === "<") {
        const angle = extractBalancedAngle(masked, pos);
        if (!angle) continue;
        pos = angle.endIdx + 1;
        while (pos < masked.length && /\s/.test(masked[pos]!)) pos++;
      }
      if (masked[pos] === "(") {
        const parenBlk = extractBalancedBlock(masked, pos, "(", ")");
        if (parenBlk) extractPropsFromParamList(parenBlk.content, contractProps);
      }
    }

    // 3b. Const arrow / React.FC / React.forwardRef / React.memo components (direct `export const` or bottom-exported local `const`)
    const constDeclRe = /\b(export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    let cdm: RegExpExecArray | null;
    while ((cdm = constDeclRe.exec(masked)) !== null) {
      const isExported = Boolean(cdm[1]) || reExportedLocals.has(cdm[2]!);
      if (!isExported) continue;
      let pos = cdm.index + cdm[0].length;
      while (pos < masked.length && /\s/.test(masked[pos]!)) pos++;
      let rhsStart = -1;
      if (masked[pos] === ":") {
        const assignEq = findTopLevelAssignEq(masked, pos + 1);
        if (assignEq < 0) continue;
        const typeAnn = masked.slice(pos + 1, assignEq);
        // Extract inline object props from `React.FC<{ value: number; onCurrencyReset?: () => void }>` type annotations.
        const angleIdx = typeAnn.indexOf("<");
        if (angleIdx >= 0) {
          const angle = extractBalancedAngle(typeAnn, angleIdx);
          if (angle) collectObjectTypesInTypeExpr(angle.content, contractProps);
        }
        rhsStart = assignEq + 1;
      } else if (masked[pos] === "=" && masked[pos + 1] !== "=" && masked[pos + 1] !== ">") {
        rhsStart = pos + 1;
      } else {
        continue;
      }
      extractComponentRhsProps(masked, rhsStart, contractProps);
    }

    // 3c. Anonymous `export default React.forwardRef<...>(...)` / `export default React.memo(...)` / `export default ({ ... }) => ...`
    const expDefExprRe = /\bexport\s+default\s+(?=(?:React\s*\.\s*)?(?:memo|forwardRef)\b|(?:async\s+)?\()/g;
    let edx: RegExpExecArray | null;
    while ((edx = expDefExprRe.exec(masked)) !== null) {
      extractComponentRhsProps(masked, edx.index + edx[0].length, contractProps);
    }
    // 4. Direct `props.<ident>` reads
    const propsAccessRe = /\bprops\.([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = propsAccessRe.exec(masked)) !== null) {
      if (pm[1] && !CONTRACT_KEYWORD_STOPWORDS.has(pm[1])) contractProps.add(pm[1]);
    }
  } else if (ext === ".go") {
    const methodRe = /\bfunc\s*\([^)]+\)\s*([A-Z][A-Za-z0-9_]*)\s*\(/g;
    let gm: RegExpExecArray | null;
    while ((gm = methodRe.exec(masked)) !== null) {
      if (gm[1]) contractProps.add(gm[1]);
    }
  } else if (ext === ".py" || ext === ".pyi") {
    const pyImpRe = /^\s*from\s+(\.[^\s]*)\s+import\s+([^\n]+)/gm;
    let pim: RegExpExecArray | null;
    while ((pim = pyImpRe.exec(raw)) !== null) {
      for (const piece of pim[2]!.replace(/[()]/g, "").split(",")) {
        const orig = piece.trim().split(/\s+as\s+/)[0]?.trim();
        if (orig && /^[A-Za-z_][A-Za-z0-9_]*$/.test(orig)) importedSymbols.add(orig);
      }
    }
    const defRe = /^\s*(?:async\s+)?def\s+([A-Za-z][A-Za-z0-9_]*)\s*\(\s*self\b/gm;
    let dm: RegExpExecArray | null;
    while ((dm = defRe.exec(masked)) !== null) {
      if (dm[1]) contractProps.add(dm[1]);
    }
  } else if (ext === ".rs") {
    const fnRe = /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-z_][A-Za-z0-9_]*)\s*[<(]/g;
    let rm: RegExpExecArray | null;
    while ((rm = fnRe.exec(masked)) !== null) {
      if (rm[1] && rm[1] !== "new" && rm[1] !== "fmt") contractProps.add(rm[1]);
    }
  }

  return {
    importedSymbols: [...importedSymbols].sort(),
    contractProps: [...contractProps].sort(),
  };
}

function primaryExportedSymbolForFile(absPath: string, fallbackSymbol?: string): { symbol: string; line: number } {
  const ext = extname(absPath).toLowerCase();
  const stem = basename(absPath, ext);
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return { symbol: fallbackSymbol ?? "", line: 1 };
    const text = normalizeToLF(stripBom(readFileSync(absPath, "utf8")).text);
    const syms = extractPrimaryExportedSymbols(absPath);
    const picked = (fallbackSymbol && syms.includes(fallbackSymbol) ? fallbackSymbol : undefined)
      ?? syms.find(s => s === stem)
      ?? syms[0]
      ?? fallbackSymbol
      ?? "";
    if (!picked) return { symbol: "", line: 1 };
    const declRe = new RegExp(`\\b(?:function|class|const|let|var|struct|enum|trait|def|func)\\s+${escapeRegExp(picked)}\\b`);
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (declRe.test(lines[i]!)) return { symbol: picked, line: i + 1 };
    }
    return { symbol: picked, line: 1 };
  } catch {
    return { symbol: fallbackSymbol ?? "", line: 1 };
  }
}

const BARREL_BASENAME_RE = /^index\.[a-z]+$/i;
const NON_PEER_FILE_RE = /\.(?:d\.ts|stories\.[a-z]+|story\.[a-z]+|test\.[a-z]+|spec\.[a-z]+)$/i;

async function discoverCowiredDirectorySiblings(params: {
  canonicalPath: string;
  rel: string;
  projectRoot: string;
  targetSymbol?: string;
  limit: number;
  signal?: AbortSignal;
}): Promise<{
  siblings: Array<{ path: string; symbol: string; line: number }>;
  cowiredFiles: Array<{ path: string; referencedSiblings: number; siblings: string[]; lines: number[]; edgeCount: number }>;
  peerDirectory: string;
} | undefined> {
  const { canonicalPath, rel, projectRoot, targetSymbol, limit, signal } = params;
  const ext = extname(canonicalPath).toLowerCase();
  if (!CODE_EDGE_EXTS.has(ext) || isTestLikePath(rel)) return undefined;
  const dirAbs = dirname(canonicalPath);
  const peerDirectory = relative(projectRoot, dirAbs).replace(/\\/g, "/") || ".";

  let dirEntries;
  try {
    dirEntries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const candidateRels: Array<{ abs: string; rel: string }> = [];
  for (const ent of dirEntries) {
    if (!ent.isFile()) continue;
    const name = ent.name;
    if (extname(name).toLowerCase() !== ext) continue;
    if (BARREL_BASENAME_RE.test(name) || NON_PEER_FILE_RE.test(name)) continue;
    const abs = join(dirAbs, name);
    const cRel = relative(projectRoot, abs).replace(/\\/g, "/");
    if (isTestLikePath(cRel)) continue;
    candidateRels.push({ abs, rel: cRel });
  }
  if (candidateRels.length < 2) return undefined;
  candidateRels.sort((a, b) => a.rel.localeCompare(b.rel));
  const boundedCandidates = candidateRels.slice(0, 40);
  if (!boundedCandidates.some(c => c.rel === rel)) {
    boundedCandidates.unshift({ abs: canonicalPath, rel });
  }

  const analyzed = await Promise.all(
    boundedCandidates.map(async cand => {
      const primary = primaryExportedSymbolForFile(cand.abs, cand.rel === rel ? targetSymbol : undefined);
      const contract = extractPeerContractSignature(cand.abs);
      const [impRes, fileCallRes, symCallRes] = await Promise.all([
        graphImports(cand.rel, { cwd: projectRoot, limit: 40, signal }),
        graphCallers(cand.rel, { cwd: projectRoot, limit: 40, signal }),
        primary.symbol
          ? graphCallers(`${cand.rel}:${primary.symbol}`, { cwd: projectRoot, limit: 40, signal })
          : Promise.resolve(undefined),
      ]);
      const importSet = new Set<string>(
        (impRes.ok ? impRes.items : []).map(i => i.path).filter(p => p && p !== cand.rel),
      );
      const prodCallerLines = new Map<string, number[]>();
      const addCallers = (items: GraphCallerItem[] | undefined) => {
        for (const item of items ?? []) {
          if (!item.path || item.path === cand.rel || isTestLikePath(item.path)) continue;
          let lines = prodCallerLines.get(item.path);
          if (!lines) {
            lines = [];
            prodCallerLines.set(item.path, lines);
          }
          if (item.line && !lines.includes(item.line) && lines.length < 8) lines.push(item.line);
        }
      };
      if (fileCallRes.ok) addCallers(fileCallRes.items);
      if (symCallRes?.ok) addCallers(symCallRes.items);
      return {
        rel: cand.rel,
        symbol: primary.symbol,
        line: primary.line,
        stem: basename(cand.rel, extname(cand.rel)),
        propSet: new Set(contract.contractProps),
        importSet,
        prodCallerLines,
      };
    }),
  );

  const targetInfo = analyzed.find(a => a.rel === rel);
  if (!targetInfo) return undefined;
  const candidateRelSet = new Set(analyzed.map(a => a.rel));

  const sharesNamingFamily = (a: string, b: string): boolean => {
    if (a === b) return true;
    // Common PascalCase/camelCase prefix >= 3 chars (e.g. CardA vs CardB, UserCard vs UserList)
    let prefixLen = 0;
    const maxLen = Math.min(a.length, b.length);
    while (prefixLen < maxLen && a[prefixLen] === b[prefixLen]) prefixLen++;
    const minPrefix = /^(?:use|get|set)[A-Z]/.test(a) ? 4 : 3;
    if (prefixLen >= minPrefix) return true;
    // Common PascalCase suffix >= 4 chars (e.g. BillingPanel vs MembersPanel, AuthHandler vs BillingHandler)
    const suffixA = /[A-Z][a-z]{3,}$/.exec(a)?.[0];
    const suffixB = /[A-Z][a-z]{3,}$/.exec(b)?.[0];
    if (suffixA && suffixA === suffixB) return true;
    return false;
  };

  const isRelatedToTarget = (cand: typeof targetInfo): boolean => {
    if (cand.rel === targetInfo.rel) return true;
    for (const imp of cand.importSet) {
      if (targetInfo.importSet.has(imp)) return true;
    }
    for (const callerPath of cand.prodCallerLines.keys()) {
      if (!candidateRelSet.has(callerPath) && targetInfo.prodCallerLines.has(callerPath)) return true;
    }
    // Unified component/adapter peer-family heuristic (matches edges-footer siblingOutlier):
    // peers in the same directory sharing >=2 contract props, OR sharing >=1 prop + naming family
    // (e.g. CardA.tsx / CardB.tsx / CardC.tsx / CardD.tsx with CardAProps..CardDProps).
    if (targetInfo.propSet.size > 0 && cand.propSet.size > 0) {
      let sharedProps = 0;
      for (const prop of targetInfo.propSet) {
        if (cand.propSet.has(prop)) sharedProps++;
      }
      if (sharedProps >= 2) return true;
      if (sharedProps >= 1 && sharesNamingFamily(targetInfo.stem, cand.stem)) return true;
    }
    return false;
  };

  const related = analyzed.filter(isRelatedToTarget);
  if (related.length < 2) return undefined;

  const relatedRelSet = new Set(related.map(r => r.rel));
  const cowiredMap = new Map<string, { siblings: Set<string>; lines: Set<number>; edgeCount: number }>();
  for (const sib of related) {
    for (const [callerPath, lines] of sib.prodCallerLines.entries()) {
      if (relatedRelSet.has(callerPath)) continue;
      let entry = cowiredMap.get(callerPath);
      if (!entry) {
        entry = { siblings: new Set(), lines: new Set(), edgeCount: 0 };
        cowiredMap.set(callerPath, entry);
      }
      entry.siblings.add(sib.rel);
      for (const ln of lines) entry.lines.add(ln);
      entry.edgeCount += Math.max(1, lines.length);
    }
  }

  const cowiredFiles = [...cowiredMap.entries()]
    .filter(([, v]) => v.siblings.size >= 2)
    .map(([path, v]) => ({
      path,
      referencedSiblings: v.siblings.size,
      siblings: [...v.siblings].sort(),
      lines: [...v.lines].sort((a, b) => a - b).slice(0, 8),
      edgeCount: v.edgeCount,
    }))
    .sort((a, b) => b.referencedSiblings - a.referencedSiblings || b.edgeCount - a.edgeCount || a.path.localeCompare(b.path))
    .slice(0, limit);

  const siblings = related
    .slice(0, limit)
    .map(r => ({ path: r.rel, symbol: r.symbol, line: r.line }));

  return { siblings, cowiredFiles, peerDirectory };
}

export async function graphSiblingCowiring(
  target: string,
  options: { cwd?: string; limit?: number; signal?: AbortSignal } = {},
): Promise<GraphSiblingCowiringResult> {
  const cwd = options.cwd ?? process.cwd();
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 15)));
  const { filePart, symbol } = parseTargetSpec(target);
  const canonicalPath = tryResolveExistingFile(cwd, filePart);
  if (!canonicalPath) {
    return { ok: false, ready: false, target, interfaces: [], siblings: [], cowiredFiles: [], error: `File not found: ${filePart}` };
  }
  const projectRoot = resolveEffectiveProjectRoot(cwd, canonicalPath);
  const rel = relative(projectRoot, canonicalPath).replace(/\\/g, "/");
  const nativeTarget = symbol ? `${rel}:${symbol}` : rel;
  const res = await queryPiNavGraphWithSync<{
    interfaces?: Array<{ id: string; name: string }>;
    siblings?: Array<{ path: string; symbol: string; line: number }>;
    cowiredFiles?: Array<{ path: string; referencedSiblings: number; siblings: string[]; lines: number[]; edgeCount: number }>;
  }>({
    root: projectRoot,
    op: "sibling_cowiring",
    target: nativeTarget,
    limit,
    signal: options.signal,
    timeoutMs: 2_000,
  }, [rel]);
  if (!res || res.ready === false) {
    scheduleBackgroundGraphWarmup(projectRoot);
    return { ok: true, ready: false, target, projectRoot, interfaces: [], siblings: [], cowiredFiles: [] };
  }
  const nativeInterfaces = Array.isArray(res.interfaces) ? res.interfaces : [];
  const nativeSiblings = Array.isArray(res.siblings) ? res.siblings : [];
  const nativeCowired = Array.isArray(res.cowiredFiles) ? res.cowiredFiles : [];
  if (nativeSiblings.length >= 2) {
    return {
      ok: true,
      ready: true,
      target,
      projectRoot,
      interfaces: nativeInterfaces,
      siblings: nativeSiblings,
      cowiredFiles: nativeCowired,
      discoveryMode: "interface",
    };
  }
  // Concrete component/module fallback: discover co-wired directory siblings sharing local imports or parent composition callers.
  const peerFamily = await discoverCowiredDirectorySiblings({
    canonicalPath,
    rel,
    projectRoot,
    targetSymbol: symbol,
    limit,
    signal: options.signal,
  });
  if (peerFamily && peerFamily.siblings.length >= 2) {
    return {
      ok: true,
      ready: true,
      target,
      projectRoot,
      interfaces: nativeInterfaces,
      siblings: peerFamily.siblings,
      cowiredFiles: peerFamily.cowiredFiles,
      discoveryMode: "cowired-siblings",
      peerDirectory: peerFamily.peerDirectory,
    };
  }
  return {
    ok: true,
    ready: true,
    target,
    projectRoot,
    interfaces: nativeInterfaces,
    siblings: nativeSiblings,
    cowiredFiles: nativeCowired,
  };
}

// ---------------------------------------------------------------------------
// 7. graph.reach (Native `pi-nav` `op: "reach"` — files/dirs, runtimeOnly, Tarjan SCC cycles)
// ---------------------------------------------------------------------------
function tryResolveExistingFileOrDir(cwd: string, rawPath: string): string | undefined {
  if (!rawPath) return undefined;
  const direct = resolvePath(cwd, rawPath);
  try {
    if (existsSync(direct)) return canonicalExistingPath(direct);
  } catch {}
  const root = detectProjectRoot(cwd).root;
  if (root && root !== cwd) {
    const fromRoot = resolve(root, rawPath);
    try {
      if (existsSync(fromRoot)) return canonicalExistingPath(fromRoot);
    } catch {}
  }
  return undefined;
}

export async function graphReach(
  from: string,
  options: {
    to?: string;
    runtimeOnly?: boolean;
    cycles?: boolean;
    maxDepth?: number;
    maxPaths?: number;
    limit?: number;
    cwd?: string;
    signal?: AbortSignal;
  } = {},
): Promise<GraphReachResult> {
  const cwd = options.cwd ?? process.cwd();
  const runtimeOnly = options.runtimeOnly === true;
  const cycles = options.cycles === true;
  const fromSpec = parseTargetSpec(from);
  const fromCanon = tryResolveExistingFileOrDir(cwd, fromSpec.filePart);
  if (!fromCanon) {
    return {
      ok: false,
      ready: false,
      from,
      ...(options.to ? { to: options.to } : {}),
      runtimeOnly,
      reachable: false,
      paths: [],
      reachableFiles: [],
      totalReachable: 0,
      cycles: [],
      complete: false,
      error: `Target not found: ${fromSpec.filePart}`,
    };
  }
  const projectRoot = resolveEffectiveProjectRoot(cwd, fromCanon);
  const fromRel = relative(projectRoot, fromCanon).replace(/\\/g, "/") || ".";
  const nativeFrom = fromSpec.symbol ? `${fromRel}:${fromSpec.symbol}` : fromRel;
  let nativeTo: string | undefined;
  if (options.to && options.to.trim()) {
    const toSpec = parseTargetSpec(options.to.trim());
    const toCanon = tryResolveExistingFileOrDir(cwd, toSpec.filePart);
    if (!toCanon) {
      return {
        ok: false,
        ready: false,
        from,
        to: options.to,
        runtimeOnly,
        reachable: false,
        paths: [],
        reachableFiles: [],
        totalReachable: 0,
        cycles: [],
        complete: false,
        error: `Target not found: ${toSpec.filePart}`,
      };
    }
    const toRel = relative(projectRoot, toCanon).replace(/\\/g, "/") || ".";
    nativeTo = toSpec.symbol ? `${toRel}:${toSpec.symbol}` : toRel;
  }

  const res = await queryPiNavGraphWithSync<{
    from?: string;
    fromKind?: "file" | "directory" | "missing";
    fromCount?: number;
    to?: string | null;
    toKind?: "file" | "directory" | "missing" | null;
    toCount?: number | null;
    runtimeOnly?: boolean;
    reachable?: boolean;
    paths?: GraphReachPath[];
    reachableFiles?: GraphReachFile[];
    totalReachable?: number;
    cycles?: GraphReachCycle[];
  }>({
    root: projectRoot,
    op: "reach",
    from: nativeFrom,
    ...(nativeTo !== undefined ? { to: nativeTo } : {}),
    runtimeOnly,
    cycles,
    ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
    ...(options.maxPaths !== undefined ? { maxPaths: options.maxPaths } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    signal: options.signal,
    timeoutMs: 3_000,
  });
  if (!res || res.ready === false) {
    scheduleBackgroundGraphWarmup(projectRoot);
    return {
      ok: true,
      ready: false,
      from: fromRel,
      ...(nativeTo ? { to: nativeTo } : {}),
      runtimeOnly,
      reachable: false,
      paths: [],
      reachableFiles: [],
      totalReachable: 0,
      cycles: [],
      complete: false,
    };
  }
  return {
    ok: true,
    ready: true,
    from: res.from ?? fromRel,
    fromKind: res.fromKind,
    fromCount: res.fromCount,
    ...(res.to ? { to: res.to } : {}),
    ...(res.toKind ? { toKind: res.toKind } : {}),
    ...(typeof res.toCount === "number" ? { toCount: res.toCount } : {}),
    runtimeOnly: res.runtimeOnly ?? runtimeOnly,
    reachable: res.reachable === true,
    paths: Array.isArray(res.paths) ? res.paths : [],
    reachableFiles: Array.isArray(res.reachableFiles) ? res.reachableFiles : [],
    totalReachable: typeof res.totalReachable === "number" ? res.totalReachable : 0,
    cycles: Array.isArray(res.cycles) ? res.cycles : [],
    complete: true,
  };
}
