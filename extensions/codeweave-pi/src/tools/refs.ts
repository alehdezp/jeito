import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const RG_CODE_GLOB = "*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py,pyi,rs,go,rb,java,kt,swift,c,cc,cpp,h,hpp,cs,php,vue,svelte}";
import { buildFactualBoundaryInventory } from "../core/boundary-inventory.ts";
import { analyzeMonolithOwnershipIslands, type MonolithOwnershipReport } from "../core/contested-boundaries.ts";
import { queryHumanWhyArcs } from "../core/human-why-arcs.ts";
import { isTestLikePath } from "../core/edges-footer.ts";
import { isVaultDocPath, resolveMarkdownVaultContext, type MarkdownVaultContext } from "../core/doc-code-index.ts";
import { canonicalExistingPath, expandTilde } from "../core/path-resolve.ts";
import { resolveToolCwd } from "../core/path-resolve.ts";
import { astShapesWithPiNav, callPiNav, graphQueryWithPiNav, type PiNavAstShapeCluster } from "../core/pi-nav-native.ts";
import { extractImportAliasesForSymbol } from "../core/ast-relational-edit.ts";
import { computeTag, snapshots } from "../core/snapshot-store.ts";
import { normalizeToLF, stripBom } from "../core/text-normalize.ts";
import { detectProjectRoot } from "../core/project-root.ts";
import { S } from "../core/schema.ts";
import {
  extractPeerContractSignature,
  findSameFileSymbolCallers,
  graphBridge,
  graphCallers,
  graphCoupled,
  graphDocs,
  graphImports,
  graphReach,
  graphSiblingCowiring,
  normalizeGraphTargetSpec,
  parseTargetSpec,
  resolveEffectiveProjectRoot,
  symbolHasFfiWireSignal,
  targetHasGoInterface,
  type GraphBridgeResult,
  type GraphCallersResult,
  type GraphCompleteness,
  type GraphCoupledResult,
  type GraphDocsResult,
  type GraphImportsResult,
  type GraphReachResult,
  type GraphSiblingCowiringResult,
} from "../core/graph-primitives.ts";
import { renderRefsCall, renderRefsResult } from "../core/tui-render.ts";
import { recordLastStructuredResult } from "../core/structured-output.ts";
import { evaluateExpectation } from "../core/expect-check.ts";
import { buildStateMap, isGenericStateTarget } from "../core/state-map.ts";
import { normalizeRefsArgs } from "../core/intent-normalizer.ts";
import { buildCausalNeighborhood, type CausalNeighborhoodResult } from "../core/connected-slice.ts";
import { resolveSeenSessionId } from "../core/session-seen-ledger.ts";
import {
  buildClueSpineTrace,
  buildImplicitContractTrace,
  buildValueTrace,
  findLocalBindingOwnerFile,
  isTopLevelStructuralSymbol,
  parseImplicitContractQuery,
  type ImplicitContractSpec,
  type SpineTraceResult,
} from "../core/spine-trace.ts";
import {
  UNPROVEN_NEGATIVE_BADGE,
  verifyZeroCallersWithCanary,
  type NegativeProofResult,
} from "../core/proof-carrying-negatives.ts";
import { isDangerousScanRoot, projectNavigationGraphDbPath } from "../core/navigation-config.ts";
import {
  buildConceptClusterReport,
  buildDirTopologyReport,
  buildMultiQuerySubgraphFusion,
} from "../core/refs-superpowers.ts";

const VALID_INCLUDES = new Set(["imports", "callers", "docs", "coupled"]);
const DEFAULT_INCLUDES = ["imports", "callers", "docs"] as const;
const VALID_VIEWS = new Set(["default", "flat", "compare", "state", "neighborhood"]);
const STATIC_MANIFEST_DENYLIST = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "tsconfig.json",
  "jsconfig.json",
  "biome.json",
  "biome.jsonc",
  "cargo.toml",
  "cargo.lock",
  "pyproject.toml",
  "poetry.lock",
  "uv.lock",
  "go.mod",
  "go.sum",
]);
const STATIC_MANIFEST_PATTERN_RE = /^tsconfig\.[^/]+\.json$/i;
const AUTO_STATE_DATA_EXT_RE = /\.(?:json|db|sqlite|sqlite3|yaml|yml|toml|lock)$/i;
const AUTO_STATE_STORAGE_KEY_RE = /^(?:(?:localStorage|sessionStorage)\.[A-Za-z0-9_.-]+|(?:process\.)?env\.[A-Z][A-Z0-9_]*)$/i;
const AUTO_STATE_ENV_VAR_RE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;
const AUTO_STATE_CONTRACT_RE = /^(?:(?:qp|storage|ctx|env|http|sql|sym):(?:\*|[A-Za-z0-9_$./:{}\[\]<>-]+)|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S+|Symbol\.for\(\s*['"`][^'"`]+['"`]\s*\))$/i;
const AUTO_STATE_HTTP_ROUTE_RE = /^\/[A-Za-z0-9._:@{}<>\[\]$*-]+(?:\/[A-Za-z0-9._:@{}<>\[\]$*-]+)+$/;
const FILE_EXTENSION_SUFFIX_RE = /\.[A-Za-z0-9]{1,8}$/;

function isStaticManifestPath(target: string): boolean {
  const base = basename(target.replace(/\\/g, "/")).toLowerCase();
  return STATIC_MANIFEST_DENYLIST.has(base) || STATIC_MANIFEST_PATTERN_RE.test(base);
}

function pathExistsInWorkspace(target: string, cwd: string): boolean {
  try {
    const abs = resolve(cwd, expandTilde(target));
    if (existsSync(abs)) return true;
  } catch {}
  try {
    const root = detectProjectRoot(cwd).root;
    if (root && root !== cwd && existsSync(resolve(root, target))) return true;
  } catch {}
  return false;
}

function isAutoStateTarget(target: string, cwd: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (AUTO_STATE_CONTRACT_RE.test(trimmed)) return true;
  if (AUTO_STATE_HTTP_ROUTE_RE.test(trimmed) && !pathExistsInWorkspace(trimmed, cwd)) return true;
  if (trimmed.includes(":")) return false;
  if (isStaticManifestPath(trimmed)) return false;
  if (AUTO_STATE_DATA_EXT_RE.test(trimmed)) return true;
  if (AUTO_STATE_STORAGE_KEY_RE.test(trimmed)) return true;
  if (AUTO_STATE_ENV_VAR_RE.test(trimmed)) {
    return !pathExistsInWorkspace(trimmed, cwd);
  }
  return false;
}

const SCRIPT_OR_BENCH_PATH_RE = /(?:^|\/)(?:scripts?|bench(?:marks?)?|evals?|fixtures?|examples?)(?:\/|$)/i;
function isScriptOrBenchPath(p: string): boolean {
  return SCRIPT_OR_BENCH_PATH_RE.test(p.replace(/\\/g, "/"));
}

const BARE_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const QUALIFIED_MEMBER_RE = /^([A-Za-z_$][A-Za-z0-9_$]*)\.([A-Za-z_$][A-Za-z0-9_$]*)$/;
const CODE_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|vue|svelte)$/i;
const LAZY_IMPORT_WRAPPER_RE = /=\s*(?:React\.)?(?:lazy|lazyWithChunkRetry|dynamic|loadable)\s*\(/;

function levenshteinSmall(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 3) return 4;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr.push(Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost));
    }
    prev = curr;
  }
  return prev[n]!;
}

async function findFuzzySymbolDidYouMean(
  query: string,
  projectRoot: string,
  canonicalCwd: string,
  signal?: AbortSignal,
): Promise<Array<{ path: string; line: number; symbol: string; preview: string }>> {
  const clean = query.trim();
  if (!clean || clean.length < 3 || /\s/.test(clean)) return [];
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  try {
    const res = await graphQueryWithPiNav<{ items?: Array<{ path?: string; line?: number; symbol?: string; preview?: string }> }>({
      root: canonRoot,
      op: "did_you_mean",
      query: clean,
      limit: 5,
      timeoutMs: 800,
      signal,
    });
    if (res?.ready && Array.isArray(res.items) && res.items.length > 0) {
      return res.items.slice(0, 5).map(item => {
        const rawPath = String(item.path ?? "");
        const abs = resolve(canonRoot, rawPath);
        const rel = relative(canonicalCwd, abs).replace(/\\/g, "/");
        const disp = rel && !rel.startsWith("..") ? rel : rawPath;
        return {
          path: disp,
          line: Math.max(1, Number(item.line ?? 1)),
          symbol: String(item.symbol ?? ""),
          preview: String(item.preview ?? "").trim(),
        };
      }).filter(item => item.path && item.symbol);
    }
    if (res?.ready && Array.isArray(res.items)) return [];
  } catch {
    // Fall through to fast rg symbol scan when graph.sqlite is completely cold or unavailable.
  }
  try {
    const p3 = clean.slice(0, 3);
    const pat = `(?:function\\*?|class|interface|type|enum|const|let|def|fn|struct|trait|func)\\s+(?:${escapeRe(p3)}[A-Za-z0-9_$]*)|\\b${escapeRe(clean)}\\s*[?:(]`;
    const rgHits = await searchCodeDefsWithRg({ projectRoot: canonRoot, pattern: pat, signal, timeoutMs: 800 });
    if (!rgHits || rgHits.length === 0) return [];
    const qLow = clean.toLowerCase();
    const maxDist = qLow.length >= 8 ? 3 : 2;
    const scored: Array<{ path: string; line: number; symbol: string; preview: string; rank: number }> = [];
    const seen = new Set<string>();
    for (const h of rgHits) {
      const txt = h.text.trim();
      const m = /(?:(?:function\*?|class|interface|type|enum|const|let|def|fn|struct|trait|func)\s+|^\s*(?:readonly\s+|public\s+|private\s+|protected\s+)?)([A-Za-z_$][A-Za-z0-9_$]{2,})/.exec(txt);
      const sym = m?.[1];
      if (!sym) continue;
      const sLow = sym.toLowerCase();
      const dist = levenshteinSmall(qLow, sLow);
      const minLen = Math.min(qLow.length, sLow.length);
      const maxLen = Math.max(qLow.length, sLow.length, 1);
      const ratioOk = minLen * 10 >= maxLen * 6;
      if (dist > maxDist && !sLow.startsWith(qLow)) continue;
      if (dist > 2 && !ratioOk && !sLow.startsWith(qLow)) continue;
      const abs = isAbsolute(h.path) ? h.path : resolve(canonRoot, h.path);
      const rel = relative(canonicalCwd, abs).replace(/\\/g, "/");
      const disp = rel && !rel.startsWith("..") ? rel : h.path;
      const k = `${disp}:${sym}`;
      if (seen.has(k)) continue;
      seen.add(k);
      scored.push({ path: disp, line: Math.max(1, h.line), symbol: sym, preview: txt.slice(0, 120), rank: dist * 10 + (maxLen - minLen) });
    }
    scored.sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path));
    return scored.slice(0, 5).map(({ path, line, symbol, preview }) => ({ path, line, symbol, preview }));
  } catch {
    return [];
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const UNION_LITERAL_STOP_WORDS = new Set([
  "true", "false", "null", "undefined", "none", "default", "error", "data",
  "text", "json", "string", "number", "boolean", "object", "auto", "all",
  "get", "post", "put", "patch", "delete", "head", "options",
]);

/**
 * Extract `2..8` distinct non-trivial string literals (`length >= 3`) when a TS/JS
 * `type` alias, `enum`, or `as const` array declares a closed string-literal union.
 */
/**
 * Strip JS/TS `//` and `/* ... *\/` comments while preserving string/template/regex literals
 * and 1:1 newline offsets.
 */
function stripJsTsCommentsPreservingStrings(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let prevSig = "";
  const templateExprBraces: number[] = [];
  const canStartRegex = (ch: string): boolean =>
    !ch || "=([,:;!&|?{}\n\r~^+-*%<>".includes(ch);

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    // Single or double quoted string literal
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < len) {
        const c = source[i]!;
        out.push(c);
        i++;
        if (c === "\\" && i < len) {
          out.push(source[i]!);
          i++;
          continue;
        }
        if (c === quote || c === "\n") break;
      }
      prevSig = quote;
      continue;
    }

    // Template literal (handling nested `${ ... }` expressions)
    if (ch === "`") {
      out.push(ch);
      i++;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < len) {
          out.push(c, source[i + 1]!);
          i += 2;
          continue;
        }
        if (c === "$" && i + 1 < len && source[i + 1] === "{") {
          out.push("${");
          i += 2;
          templateExprBraces.push(1);
          prevSig = "{";
          break;
        }
        out.push(c);
        i++;
        if (c === "`") {
          prevSig = "`";
          break;
        }
      }
      continue;
    }

    // Resume template literal when closing `${ ... }`
    if (templateExprBraces.length > 0) {
      if (ch === "{") {
        templateExprBraces[templateExprBraces.length - 1]!++;
        out.push(ch);
        i++;
        prevSig = "{";
        continue;
      }
      if (ch === "}") {
        templateExprBraces[templateExprBraces.length - 1]!--;
        out.push(ch);
        i++;
        if (templateExprBraces[templateExprBraces.length - 1] === 0) {
          templateExprBraces.pop();
          while (i < len) {
            const c = source[i]!;
            if (c === "\\" && i + 1 < len) {
              out.push(c, source[i + 1]!);
              i += 2;
              continue;
            }
            if (c === "$" && i + 1 < len && source[i + 1] === "{") {
              out.push("${");
              i += 2;
              templateExprBraces.push(1);
              prevSig = "{";
              break;
            }
            out.push(c);
            i++;
            if (c === "`") {
              prevSig = "`";
              break;
            }
          }
          continue;
        }
        prevSig = "}";
        continue;
      }
    }

    // Line comment `// ...`
    if (ch === "/" && next === "/") {
      out.push(" ", " ");
      i += 2;
      while (i < len && source[i] !== "\n" && source[i] !== "\r") {
        out.push(" ");
        i++;
      }
      continue;
    }

    // Block comment `/* ... */`
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < len) {
        if (source[i] === "*" && i + 1 < len && source[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(source[i] === "\n" || source[i] === "\r" ? source[i]! : " ");
        i++;
      }
      continue;
    }

    // Regex literal `/pattern/flags` (avoid treating `//` inside `/https?:\/\//` as comment)
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevSig)) {
      out.push(ch);
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i]!;
        out.push(c);
        i++;
        if (c === "\\" && i < len) {
          out.push(source[i]!);
          i++;
          continue;
        }
        if (c === "[") { inClass = true; continue; }
        if (c === "]") { inClass = false; continue; }
        if (c === "\n") break;
        if (c === "/" && !inClass) break;
      }
      prevSig = "/";
      continue;
    }

    out.push(ch);
    if (ch !== " " && ch !== "\t") prevSig = ch;
    i++;
  }
  return out.join("");
}

function scanBalancedBracketBody(
  text: string,
  openIdx: number,
  openChar: "[" | "{",
  closeChar: "]" | "}",
): { body: string; endIdx: number } | undefined {
  if (text[openIdx] !== openChar) return undefined;
  let depth = 1;
  let i = openIdx + 1;
  const len = text.length;
  while (i < len && depth > 0) {
    const ch = text[i]!;
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      i++;
      while (i < len) {
        const c = text[i]!;
        i++;
        if (c === "\\" && i < len) { i++; continue; }
        if (c === quote || (quote !== "`" && c === "\n")) break;
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return { body: text.slice(openIdx + 1, i), endIdx: i };
      }
    }
    i++;
  }
  return undefined;
}

function splitTopLevelPipes(text: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      cur += ch;
      i++;
      while (i < text.length) {
        const c = text[i]!;
        cur += c;
        i++;
        if (c === "\\" && i < text.length) { cur += text[i]!; i++; continue; }
        if (c === quote || (quote !== "`" && c === "\n")) break;
      }
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")" && depthParen > 0) depthParen--;
    else if (ch === "{") depthBrace++;
    else if (ch === "}" && depthBrace > 0) depthBrace--;
    else if (ch === "[") depthBracket++;
    else if (ch === "]" && depthBracket > 0) depthBracket--;
    else if (ch === "|" && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      parts.push(cur);
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  parts.push(cur);
  return parts;
}

function extractCodeStringLiteralTokens(
  source: string,
  ext: string,
): Array<{ value: string; line: number }> {
  const tokens: Array<{ value: string; line: number }> = [];
  const len = source.length;
  const isHashCommentLang = ext === ".py" || ext === ".pyi" || ext === ".rb";
  const isRust = ext === ".rs";
  const isJsTs = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(ext);
  let i = 0;
  let line = 1;
  let prevSig = "";
  const templateExprBraces: number[] = [];
  const canStartRegex = (ch: string): boolean =>
    !ch || "=([,:;!&|?{}\n\r~^+-*%<>".includes(ch);

  const readTemplateSegment = () => {
    const startLine = line;
    let buf = "";
    let hasInterp = false;
    while (i < len) {
      const c = source[i]!;
      if (c === "\\" && i + 1 < len) {
        const nx = source[i + 1]!;
        if (nx === "\n") line++;
        buf += nx;
        i += 2;
        continue;
      }
      if (isJsTs && c === "$" && i + 1 < len && source[i + 1] === "{") {
        hasInterp = true;
        i += 2;
        templateExprBraces.push(1);
        prevSig = "{";
        return;
      }
      if (c === "\n") line++;
      if (c === "`") {
        i++;
        if (!hasInterp) tokens.push({ value: buf, line: startLine });
        prevSig = "`";
        return;
      }
      buf += c;
      i++;
    }
  };

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    if (ch === "\n") {
      line++;
      prevSig = "\n";
      i++;
      continue;
    }

    if (isHashCommentLang) {
      if (ch === "#") {
        while (i < len && source[i] !== "\n") i++;
        continue;
      }
      if ((ch === "'" || ch === "\"") && source[i + 1] === ch && source[i + 2] === ch) {
        const q = ch;
        const startLine = line;
        i += 3;
        let buf = "";
        while (i < len) {
          if (source[i] === "\\" && i + 1 < len) {
            if (source[i + 1] === "\n") line++;
            buf += source[i + 1]!;
            i += 2;
            continue;
          }
          if (source[i] === q && source[i + 1] === q && source[i + 2] === q) {
            i += 3;
            break;
          }
          if (source[i] === "\n") line++;
          buf += source[i]!;
          i++;
        }
        tokens.push({ value: buf, line: startLine });
        continue;
      }
      if (ch === "'" || ch === "\"") {
        const q = ch;
        const startLine = line;
        i++;
        let buf = "";
        while (i < len) {
          const c = source[i]!;
          if (c === "\\" && i + 1 < len) {
            buf += source[i + 1]!;
            i += 2;
            continue;
          }
          if (c === q) { i++; break; }
          if (c === "\n") break;
          buf += c;
          i++;
        }
        tokens.push({ value: buf, line: startLine });
        continue;
      }
      i++;
      continue;
    }

    // Slash-comment languages
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len) {
        if (source[i] === "*" && i + 1 < len && source[i + 1] === "/") {
          i += 2;
          break;
        }
        if (source[i] === "\n") line++;
        i++;
      }
      continue;
    }
    if (isJsTs && ch === "/" && next !== "/" && next !== "*" && canStartRegex(prevSig)) {
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < len) { i += 2; continue; }
        if (c === "[") { inClass = true; i++; continue; }
        if (c === "]") { inClass = false; i++; continue; }
        if (c === "\n") break;
        i++;
        if (c === "/" && !inClass) break;
      }
      prevSig = "/";
      continue;
    }

    if (templateExprBraces.length > 0) {
      if (ch === "{") {
        templateExprBraces[templateExprBraces.length - 1]!++;
        prevSig = "{";
        i++;
        continue;
      }
      if (ch === "}") {
        templateExprBraces[templateExprBraces.length - 1]!--;
        i++;
        if (templateExprBraces[templateExprBraces.length - 1] === 0) {
          templateExprBraces.pop();
          readTemplateSegment();
          continue;
        }
        prevSig = "}";
        continue;
      }
    }

    if (ch === "\"" || (!isRust && ch === "'")) {
      const q = ch;
      const startLine = line;
      i++;
      let buf = "";
      let closed = false;
      while (i < len) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < len) {
          buf += source[i + 1]!;
          i += 2;
          continue;
        }
        if (c === q) {
          i++;
          closed = true;
          break;
        }
        if (c === "\n") break;
        buf += c;
        i++;
      }
      if (closed) tokens.push({ value: buf, line: startLine });
      prevSig = q;
      continue;
    }

    if ((isJsTs || ext === ".go") && ch === "`") {
      i++;
      readTemplateSegment();
      continue;
    }

    if (ch !== " " && ch !== "\t" && ch !== "\r") prevSig = ch;
    i++;
  }
  return tokens;
}

export function extractUnionOrEnumStringLiterals(sourceText: string, symbolName: string): string[] {
  if (!sourceText || !symbolName) return [];
  const cleanedSource = stripJsTsCommentsPreservingStrings(sourceText);
  const esc = escapeRe(symbolName);
  const literals: string[] = [];
  const seen = new Set<string>();
  const pushLiteral = (rawVal: string) => {
    const val = rawVal.trim();
    if (val.length < 3 || UNION_LITERAL_STOP_WORDS.has(val.toLowerCase())) return;
    if (!seen.has(val)) {
      seen.add(val);
      literals.push(val);
    }
  };

  // 1. `type Reviewer = 'alejandro' | 'adrian'` (comment-stripped, declaration-bounded, requires `|` union)
  const typeHeaderRe = new RegExp(
    `(?:^|[\\r\\n])\\s*(?:export\\s+(?:declare\\s+)?)?type\\s+${esc}(?:\\s*<[^>{}\\r\\n]*>)?\\s*=\\s*`,
    "g",
  );
  let hm: RegExpExecArray | null;
  while ((hm = typeHeaderRe.exec(cleanedSource)) !== null) {
    const startIdx = hm.index + hm[0].length;
    const slice = cleanedSource.slice(startIdx, startIdx + 1200);
    const stopRe = /;|\r?\n\s*\r?\n|\r?\n\s*(?:export|import|const|let|var|async|function|class|interface|type|enum|default|declare|abstract|namespace|module|return|if|for|while|switch|try)\b/;
    const stopMatch = stopRe.exec(slice);
    const rawBody = (stopMatch ? slice.slice(0, stopMatch.index) : slice).trim();
    if (!rawBody || !rawBody.includes("|")) continue;
    const arms = splitTopLevelPipes(rawBody).map(a => a.trim()).filter(Boolean);
    if (arms.length < 2) continue;
    const exactLitRe = /^(['"`])([A-Za-z0-9_.:/-]{3,48})\1$/;
    const stmtGuardRe = /^(?:async\s+)?(?:function|const|let|var|class|import|export|return)\b/;
    let invalidBody = false;
    const candidateVals: string[] = [];
    for (const arm of arms) {
      const strippedArm = arm.replace(/^\(([\s\S]*)\)$/, "$1").trim();
      if (stmtGuardRe.test(strippedArm)) {
        invalidBody = true;
        break;
      }
      const lm = exactLitRe.exec(strippedArm);
      if (lm?.[2]) {
        candidateVals.push(lm[2]);
      } else if (strippedArm.includes("{") && !/^string\s*&\s*\{\s*\}$/.test(strippedArm)) {
        invalidBody = true;
        break;
      }
    }
    if (!invalidBody && candidateVals.length >= 2) {
      for (const v of candidateVals) pushLiteral(v);
      break;
    }
  }

  // 2. `enum Reviewer { Alejandro = 'alejandro', Adrian = 'adrian' }` (balanced `{ ... }`)
  if (literals.length === 0) {
    const enumHeaderRe = new RegExp(
      `(?:^|[\\r\\n])\\s*(?:export\\s+(?:declare\\s+)?)?(?:const\\s+)?enum\\s+${esc}\\s*\\{`,
      "g",
    );
    const em = enumHeaderRe.exec(cleanedSource);
    if (em) {
      const openBrace = em.index + em[0].length - 1;
      const balanced = scanBalancedBracketBody(cleanedSource, openBrace, "{", "}");
      if (balanced) {
        const litRe = /(['"`])([A-Za-z0-9_.:/-]{3,48})\1/g;
        let m: RegExpExecArray | null;
        while ((m = litRe.exec(balanced.body)) !== null) {
          if (m[2]) pushLiteral(m[2]);
        }
      }
    }
  }

  // 3. `const REVIEWERS = ['alejandro', 'adrian'] as const` (strictly balanced `[ ... ]` followed by `as const`)
  if (literals.length === 0) {
    const constHeaderRe = new RegExp(
      `(?:^|[\\r\\n])\\s*(?:export\\s+)?const\\s+${esc}(?:\\s*:[^=\\r\\n]+)?\\s*=\\s*\\[`,
      "g",
    );
    let cm: RegExpExecArray | null;
    while ((cm = constHeaderRe.exec(cleanedSource)) !== null) {
      const openBracket = cm.index + cm[0].length - 1;
      const balanced = scanBalancedBracketBody(cleanedSource, openBracket, "[", "]");
      if (!balanced) continue;
      const afterBracket = cleanedSource.slice(balanced.endIdx + 1, balanced.endIdx + 48);
      if (!/^\s*(?:as\s+const|satisfies\s+readonly)\b/.test(afterBracket)) continue;
      const litRe = /(['"`])([A-Za-z0-9_.:/-]{3,48})\1/g;
      let m: RegExpExecArray | null;
      while ((m = litRe.exec(balanced.body)) !== null) {
        if (m[2]) pushLiteral(m[2]);
      }
      if (literals.length > 0) break;
    }
  }

  if (literals.length < 2 || literals.length > 8) return [];
  return literals;
}

interface UnionFootprintFile {
  path: string;
  members: string[];
  lines: number[];
  isTest: boolean;
  isDefinition: boolean;
}

interface UnionFootprintResult {
  symbol: string;
  members: string[];
  coOccurringFiles: UnionFootprintFile[];
  singleMemberFileCount: number;
}

async function scanUnionLiteralFootprint(params: {
  projectRoot: string;
  cwd: string;
  targetCanon: string;
  symbol: string;
  members: string[];
  signal?: AbortSignal;
}): Promise<UnionFootprintResult | undefined> {
  const { projectRoot, cwd, targetCanon, symbol, members, signal } = params;
  if (members.length < 2 || signal?.aborted) return undefined;
  const alt = members.map(escapeRe).join("|");
  const pattern = `['"\`](?:${alt})['"\`]`;
  let stdout = "";
  try {
    const res = await execFileP(
      "rg",
      [
        "-n",
        "--no-heading",
        "--color=never",
        "-S",
        "-g", RG_CODE_GLOB,
        "-g", "!node_modules/**",
        "-g", "!.git/**",
        "-g", "!dist/**",
        "-g", "!target/**",
        "-g", "!.runtime/**",
        "-g", "!.cache/**",
        "-g", "!*.lock",
        "-g", "!package-lock.json",
        "-g", "!*.min.*",
        pattern,
        projectRoot,
      ],
      { maxBuffer: 4 * 1024 * 1024, timeout: 250, signal },
    );
    stdout = res.stdout ?? "";
  } catch (err: any) {
    if (err?.code === 1) stdout = "";
    else if (typeof err?.stdout === "string") stdout = err.stdout;
    else return undefined;
  }
  if (!stdout) {
    return { symbol, members, coOccurringFiles: [], singleMemberFileCount: 0 };
  }
  const memberSet = new Set(members);
  const candidateCanonFiles = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const m = /^(.+?):(\d+):(.*)$/.exec(rawLine);
    if (!m) continue;
    const absFile = resolve(projectRoot, m[1]!);
    let canonFile = absFile;
    try { canonFile = canonicalExistingPath(absFile); } catch {}
    if (!CODE_SOURCE_EXT_RE.test(canonFile)) continue;
    if (!candidateCanonFiles.has(canonFile)) {
      const rel = relative(cwd, canonFile).replace(/\\/g, "/");
      const display = rel && !rel.startsWith("..") ? rel : relative(projectRoot, canonFile).replace(/\\/g, "/");
      candidateCanonFiles.set(canonFile, display);
    }
  }
  const byCanon = new Map<string, { display: string; members: Set<string>; lines: Set<number> }>();
  let scannedCandidates = 0;
  for (const [canonFile, display] of candidateCanonFiles) {
    if (scannedCandidates >= 250 || signal?.aborted) break;
    scannedCandidates++;
    let text: string;
    try {
      const st = statSync(canonFile);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      text = readFileSync(canonFile, "utf8");
    } catch {
      continue;
    }
    const extDotIdx = canonFile.lastIndexOf(".");
    const ext = extDotIdx >= 0 ? canonFile.slice(extDotIdx).toLowerCase() : "";
    const tokens = extractCodeStringLiteralTokens(text, ext);
    let entry: { display: string; members: Set<string>; lines: Set<number> } | undefined;
    for (const tok of tokens) {
      if (!memberSet.has(tok.value)) continue;
      if (!entry) {
        entry = { display, members: new Set(), lines: new Set() };
        byCanon.set(canonFile, entry);
      }
      entry.members.add(tok.value);
      if (entry.lines.size < 8) entry.lines.add(tok.line);
    }
  }
  const coOccurringFiles: UnionFootprintFile[] = [];
  let singleMemberFileCount = 0;
  for (const [canonFile, entry] of byCanon) {
    if (entry.members.size >= 2) {
      coOccurringFiles.push({
        path: entry.display,
        members: members.filter(mem => entry.members.has(mem)),
        lines: [...entry.lines].sort((a, b) => a - b),
        isTest: isTestLikePath(entry.display),
        isDefinition: canonFile === targetCanon,
      });
    } else if (entry.members.size === 1 && canonFile !== targetCanon) {
      singleMemberFileCount++;
    }
  }
  coOccurringFiles.sort((a, b) =>
    Number(a.isDefinition) - Number(b.isDefinition)
    || Number(a.isTest) - Number(b.isTest)
    || b.members.length - a.members.length
    || a.path.localeCompare(b.path),
  );
  return { symbol, members, coOccurringFiles, singleMemberFileCount };
}

interface TextMentionsOutsideAstResult {
  count: number;
  samples: Array<{ path: string; line: number; preview: string }>;
  totalMemberCallSites: number;
  memberCallSites: Array<{ path: string; line: number; preview: string }>;
}

async function countTextMentionsOutsideAst(params: {
  projectRoot: string;
  cwd: string;
  targetCanon?: string;
  symbol: string;
  callerItems: ReadonlyArray<{ path: string; line: number }>;
  astSites: ReadonlyArray<{ path: string; line: number; endLine?: number }>;
  signal?: AbortSignal;
}): Promise<TextMentionsOutsideAstResult | undefined> {
  const { projectRoot, cwd, targetCanon, symbol, callerItems, astSites, signal } = params;
  if (!symbol || symbol.length < 3 || signal?.aborted) return undefined;
  const knownLinesByCanon = new Map<string, Set<number>>();
  const knownCallerFiles = new Set<string>();
  const addKnown = (rawPath: string, line: number, endLine?: number) => {
    if (!rawPath || !Number.isFinite(line)) return;
    const abs = resolve(cwd, expandTilde(rawPath));
    let canon = abs;
    try { canon = canonicalExistingPath(abs); } catch {}
    knownCallerFiles.add(canon);
    let set = knownLinesByCanon.get(canon);
    if (!set) {
      set = new Set();
      knownLinesByCanon.set(canon, set);
    }
    const last = typeof endLine === "number" && Number.isFinite(endLine) && endLine >= line ? endLine : line;
    for (let ln = Math.max(1, line - 1); ln <= last + 1; ln++) {
      set.add(ln);
    }
  };
  for (const c of callerItems) addKnown(c.path, c.line);
  for (const s of astSites) addKnown(s.path, s.line, s.endLine);

  let stdout = "";
  try {
    const res = await execFileP(
      "rg",
      [
        "-n",
        "--no-heading",
        "--color=never",
        "-w",
        "-F",
        "-g", "!node_modules/**",
        "-g", "!.git/**",
        "-g", "!dist/**",
        "-g", "!target/**",
        "-g", "!.runtime/**",
        "-g", "!.cache/**",
        "-g", "!*.lock",
        "-g", "!package-lock.json",
        symbol,
        projectRoot,
      ],
      { maxBuffer: 4 * 1024 * 1024, timeout: 150, signal },
    );
    stdout = res.stdout ?? "";
  } catch (err: any) {
    if (err?.code === 1) stdout = "";
    else if (typeof err?.stdout === "string") stdout = err.stdout;
    else return undefined;
  }
  if (!stdout) return { count: 0, samples: [], totalMemberCallSites: 0, memberCallSites: [] };

  let count = 0;
  const samples: Array<{ path: string; line: number; preview: string }> = [];
  let totalMemberCallSites = 0;
  const memberCallSites: Array<{ path: string; line: number; preview: string }> = [];
  const escapedSym = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const memberDispatchRe = new RegExp(`(?:\\.|\\?\\.|->|::)\\s*${escapedSym}\\s*\\(`);
  const codeExtRe = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|swift|c|cc|cpp|h|hpp)$/i;
  const lineCommentRe = /^\s*(?:\/\/|\/\*|\*|#|--)/;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const m = /^(.+?):(\d+):(.*)$/.exec(rawLine);
    if (!m) continue;
    const absFile = resolve(projectRoot, m[1]!);
    const lineNum = Number(m[2]);
    const lineText = (m[3] ?? "").trim();
    if (!Number.isFinite(lineNum)) continue;
    let canonFile = absFile;
    try { canonFile = canonicalExistingPath(absFile); } catch {}
    if (targetCanon && canonFile === targetCanon) continue;
    if (knownLinesByCanon.get(canonFile)?.has(lineNum)) continue;
    if (knownCallerFiles.has(canonFile) && /^(?:import|export)\b/.test(lineText)) continue;
    count++;
    const rel = relative(cwd, canonFile).replace(/\\/g, "/");
    const display = rel && !rel.startsWith("..") ? rel : relative(projectRoot, canonFile).replace(/\\/g, "/");
    if (
      codeExtRe.test(display) &&
      !isTestLikePath(display) &&
      !lineCommentRe.test(lineText) &&
      memberDispatchRe.test(lineText)
    ) {
      totalMemberCallSites++;
      if (memberCallSites.length < 6) {
        memberCallSites.push({ path: display, line: lineNum, preview: lineText.slice(0, 100) });
      }
    }
    if (samples.length < 5) {
      samples.push({ path: display, line: lineNum, preview: lineText.slice(0, 100) });
    }
  }
  return { count, samples, totalMemberCallSites, memberCallSites };
}

async function searchCodeDefsWithRg(params: {
  projectRoot: string;
  pattern: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<Array<{ path: string; line: number; text: string }> | undefined> {
  const args = [
    "-n",
    "--no-heading",
    "--color=never",
    "--no-messages",
    "--glob",
    RG_CODE_GLOB,
    "--glob",
    "!**/{node_modules,.git,dist,build,.next,.nuxt,out,coverage,target,.venv,venv,__pycache__,.turbo,.cache}/**",
    "-e",
    params.pattern,
    "--",
    params.projectRoot,
  ];
  try {
    const { stdout } = await execFileP("rg", args, {
      timeout: params.timeoutMs ?? 1_500,
      maxBuffer: 2 * 1024 * 1024,
      signal: params.signal,
    });
    const rows: Array<{ path: string; line: number; text: string }> = [];
    for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
      if (!rawLine) continue;
      const m = /^(.+?):(\d+):(.*)$/.exec(rawLine);
      if (!m) continue;
      rows.push({ path: m[1]!, line: Number(m[2]!), text: m[3]! });
    }
    return rows;
  } catch (err: any) {
    if (err?.code === 1 && !err?.killed && !err?.signal) return [];
    return undefined;
  }
}

interface ResolvedRefsTarget {
  resolved: string;
  line?: number;
  note?: string;
  ambiguous?: Array<{ path: string; line: number; symbol: string; preview: string; isModuleStem?: boolean }>;
  didYouMean?: Array<{ path: string; line: number; symbol: string; preview: string }>;
  notFound?: boolean;
  clueSpineQuery?: string;
  implicitContract?: ImplicitContractSpec;
  valueTrace?: {
    canonicalPath: string;
    displayPath: string;
    varName: string;
    ownerName?: string;
    fallbackResolved?: string;
    fallbackNote?: string;
  };
}

async function resolveFuzzyFilePath(filePart: string, cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const cleanRel = filePart.replace(/^\.\//, "").replace(/\\/g, "/");
  if (!cleanRel || cleanRel.startsWith("..") || isAbsolute(cleanRel) || cleanRel.startsWith("~")) return undefined;
  const base = basename(cleanRel);
  if (!base || base.length < 2) return undefined;
  const projectRoot = detectProjectRoot(cwd).root;
  try {
    const found = await callPiNav({
      root: projectRoot,
      operation: "pi_nav_files",
      args: { pattern: base, scope: projectRoot, type: "file", visibility: "project", budget: 2_000 },
      timeoutMs: 1_500,
      signal,
    });
    const rawEntries = Array.isArray(found?.structured?.data?.entries)
      ? (found.structured.data.entries as Array<string | { path?: string }>)
      : [];
    const paths = [...new Set(
      rawEntries
        .map(e => (typeof e === "string" ? e : String(e?.path ?? "")))
        .map(p => p.trim())
        .filter(Boolean)
        .map(p => {
          const abs = isAbsolute(p) ? p : resolve(projectRoot, p);
          const rel = relative(cwd, abs).replace(/\\/g, "/");
          return rel && !rel.startsWith("..") ? rel : p.replace(/\\/g, "/");
        }),
    )];
    const suffixMatches = paths.filter(p => p === cleanRel || p.endsWith(`/${cleanRel}`));
    if (suffixMatches.length === 1) return suffixMatches[0];
    const nonTestSuffix = suffixMatches.filter(p => !isTestLikePath(p));
    if (nonTestSuffix.length === 1) return nonTestSuffix[0];
    if (paths.length === 1) return paths[0];
  } catch {}
  return undefined;
}

const DTS_FILE_RE = /\.d\.[cm]?ts$/i;

async function resolveBareFileStem(
  stem: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ path?: string; ambiguous?: Array<{ path: string; line: number; symbol: string; preview: string; isModuleStem?: boolean }> }> {
  const clean = stem.trim();
  if (!clean || clean.length < 2 || /[/\\.]/.test(clean) || !BARE_IDENT_RE.test(clean)) return {};
  const projectRoot = detectProjectRoot(cwd).root;
  const canonicalCwd = (() => { try { return canonicalExistingPath(cwd); } catch { return cwd; } })();
  try {
    const found = await callPiNav({
      root: projectRoot,
      operation: "pi_nav_files",
      args: { pattern: `${clean}.*`, scope: projectRoot, type: "file", visibility: "project", budget: 2_000 },
      timeoutMs: 1_500,
      signal,
    });
    const rawEntries = Array.isArray(found?.structured?.data?.entries)
      ? (found.structured.data.entries as Array<string | { path?: string }>)
      : [];
    const paths = [...new Set(
      rawEntries
        .map(e => (typeof e === "string" ? e : String(e?.path ?? "")))
        .map(p => p.trim())
        .filter(p => Boolean(p) && CODE_SOURCE_EXT_RE.test(p))
        .map(p => {
          const abs = isAbsolute(p) ? p : resolve(projectRoot, p);
          const rel = relative(canonicalCwd, abs).replace(/\\/g, "/");
          return rel && !rel.startsWith("..") ? rel : p.replace(/\\/g, "/");
        }),
    )];
    const stemOf = (p: string): string => {
      const base = basename(p);
      const dot = base.indexOf(".");
      return dot > 0 ? base.slice(0, dot) : base;
    };
    const exact = paths.filter(p => stemOf(p) === clean);
    const matched = exact.length > 0 ? exact : paths.filter(p => stemOf(p).toLowerCase() === clean.toLowerCase());
    if (matched.length === 0) return {};
    const nonDts = matched.filter(p => !DTS_FILE_RE.test(p));
    const sourcePool = nonDts.length > 0 ? nonDts : matched;
    const prodPool = sourcePool.filter(p => !isTestLikePath(p) && !isScriptOrBenchPath(p));
    const pool = (prodPool.length > 0 ? prodPool : sourcePool).sort((a, b) => a.localeCompare(b));
    if (pool.length === 1) {
      return { path: pool[0]! };
    }
    return {
      ambiguous: pool.slice(0, 25).map(p => ({ path: p, line: 1, symbol: clean, preview: `module file (${p})`, isModuleStem: true })),
    };
  } catch {
    return {};
  }
}

async function resolveBareOrFuzzyRefsTarget(
  rawTarget: string,
  cwd: string,
  rawView: string,
  signal?: AbortSignal,
): Promise<ResolvedRefsTarget> {
  const trimmed = rawTarget.trim();
  if (!trimmed || rawView === "state" || isAutoStateTarget(trimmed, cwd)) {
    return { resolved: trimmed };
  }
  if (pathExistsInWorkspace(trimmed, cwd)) {
    return { resolved: trimmed };
  }
  // Case 0a: Implicit query-param / browser-global / storage contract (`?option=`, `useQueryState('option')`, `history.replaceState`)
  const implicitContract = parseImplicitContractQuery(trimmed);
  if (implicitContract && rawView === "default") {
    if (implicitContract.kind === "testid_literal") {
      const stemMatch = await resolveBareFileStem(trimmed, cwd, signal).catch(() => ({} as { path?: string; ambiguous?: Array<{ path: string; line: number; symbol: string; preview: string; isModuleStem?: boolean }> }));
      if (stemMatch.path) {
        return { resolved: stemMatch.path, note: `[STEM-RESOLVED: "${trimmed}" → ${stemMatch.path}]` };
      }
    }
    return { resolved: trimmed, implicitContract };
  }
  // Case 0: Multi-word clue / error message / feature phrase -> Clue -> Execution Spine
  if (/\s/.test(trimmed) && !trimmed.includes("::")) {
    return { resolved: trimmed, clueSpineQuery: trimmed };
  }
  const parsed = parseTargetSpec(trimmed);
  // Case 1: file::symbol or file:symbol where file is a short/fuzzy relative name like "patch-apply.ts::applyPatch"
  if (parsed.symbol && parsed.filePart) {
    let resolvedFile: string | undefined;
    let note: string | undefined;
    if (pathExistsInWorkspace(parsed.filePart, cwd)) {
      resolvedFile = parsed.filePart;
    } else {
      const fuzzyFile = await resolveFuzzyFilePath(parsed.filePart, cwd, signal);
      if (fuzzyFile) {
        resolvedFile = fuzzyFile;
        note = `[FUZZY-RESOLVED: "${trimmed}" → ${fuzzyFile}::${parsed.symbol}]`;
      }
    }
    if (resolvedFile) {
      const resolved = normalizeGraphTargetSpec(`${resolvedFile}::${parsed.symbol}`);
      if (rawView === "default" && BARE_IDENT_RE.test(parsed.symbol)) {
        try {
          const abs = resolve(cwd, expandTilde(resolvedFile));
          if (existsSync(abs) && statSync(abs).isFile()) {
            const canon = canonicalExistingPath(abs);
            const isTopSym = await isTopLevelStructuralSymbol(canon, parsed.symbol, signal);
            if (!isTopSym) {
              return {
                resolved,
                ...(note ? { note } : {}),
                valueTrace: {
                  canonicalPath: canon,
                  displayPath: resolvedFile,
                  varName: parsed.symbol,
                  fallbackResolved: resolved,
                  ...(note ? { fallbackNote: note } : {}),
                },
              };
            }
          }
        } catch {}
      }
      return { resolved, ...(note ? { note } : {}) };
    }
    return { resolved: trimmed };
  }

  // Case 2: Bare filename with extension (e.g. "patch-apply.ts") not at cwd root
  if (!/[/\\]/.test(trimmed) && FILE_EXTENSION_SUFFIX_RE.test(trimmed)) {
    const qm = QUALIFIED_MEMBER_RE.exec(trimmed);
    const fuzzyFile = await resolveFuzzyFilePath(trimmed, cwd, signal);
    if (fuzzyFile) {
      return { resolved: fuzzyFile, note: `[FUZZY-RESOLVED: "${trimmed}" → ${fuzzyFile}]` };
    }
    if (!qm) return { resolved: trimmed };
  }

  // Case 3: Bare code symbol ("applyPatch", "PatchSection", "NonExistentXyz") or Class.method ("SnapshotStore.record")
  if (/[/\\]/.test(trimmed)) return { resolved: trimmed };
  const projectRoot = detectProjectRoot(cwd).root;
  const canonicalCwd = (() => { try { return canonicalExistingPath(cwd); } catch { return cwd; } })();
  const qm = QUALIFIED_MEMBER_RE.exec(trimmed);
  if (qm) {
    const ownerName = qm[1]!;
    const memberName = qm[2]!;
    try {
      const ownerPattern = `(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:class|interface|struct|trait|type|function\\*?)\\s+${escapeRe(ownerName)}\\b|(?:export\\s+)?(?:const|let)\\s+${escapeRe(ownerName)}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:\\(|function)`;
      const rgMatches = await searchCodeDefsWithRg({ projectRoot, pattern: ownerPattern, signal, timeoutMs: 1_500 });
      let rawMatches: any[] = rgMatches ?? [];
      if (rgMatches === undefined) {
        const res = await callPiNav({
          root: projectRoot,
          operation: "pi_nav_search",
          args: {
            pattern: ownerPattern,
            glob: `**/${RG_CODE_GLOB}`,
            syntax: "regex",
            output: "matches",
            visibility: "project",
          },
          timeoutMs: 1_800,
          signal,
        });
        const rawGroups = Array.isArray(res?.structured?.data?.groups) ? res.structured.data.groups : [];
        rawMatches = Array.isArray(res?.structured?.data?.matches)
          ? res.structured.data.matches
          : rawGroups.flatMap((g: any) => (Array.isArray(g?.matches) ? g.matches.map((m: any) => ({ ...m, path: m?.path ?? g?.path })) : []));
      }
      const byFile = new Map<string, { path: string; line: number; preview: string }>();
      for (const m of rawMatches as any[]) {
        const p = String(m?.path ?? "").trim();
        if (!p || !CODE_SOURCE_EXT_RE.test(p)) continue;
        const previewTxt = String(m?.text ?? "").trim();
        if (LAZY_IMPORT_WRAPPER_RE.test(previewTxt)) continue;
        const abs = isAbsolute(p) ? p : resolve(projectRoot, p);
        const rel = relative(canonicalCwd, abs).replace(/\\/g, "/");
        const display = rel && !rel.startsWith("..") ? rel : p;
        if (!byFile.has(display)) {
          byFile.set(display, { path: display, line: Number(m?.line ?? 1), preview: previewTxt });
        }
      }
      const candidates = [...byFile.values()];
      const prodCands = candidates.filter(c => !isTestLikePath(c.path) && !isScriptOrBenchPath(c.path));
      const pool = prodCands.length > 0 ? prodCands : candidates;
      if (pool.length === 1) {
        const resolved = normalizeGraphTargetSpec(`${pool[0]!.path}::${ownerName}.${memberName}`);
        const note = `[SYMBOL-RESOLVED: "${trimmed}" → ${pool[0]!.path}::${ownerName}.${memberName}]`;
        if (rawView === "default") {
          try {
            const abs = resolve(cwd, expandTilde(pool[0]!.path));
            if (existsSync(abs) && statSync(abs).isFile()) {
              return {
                resolved,
                note,
                valueTrace: {
                  canonicalPath: canonicalExistingPath(abs),
                  displayPath: pool[0]!.path,
                  varName: memberName,
                  ownerName,
                  fallbackResolved: resolved,
                  fallbackNote: note,
                },
              };
            }
          } catch {}
        }
        return { resolved, note };
      }
      if (pool.length > 1) {
        return {
          resolved: trimmed,
          ambiguous: pool.slice(0, 10).map(c => ({ ...c, symbol: `${ownerName}.${memberName}` })),
        };
      }
    } catch {}
    return { resolved: trimmed, notFound: true };
  }

  if (BARE_IDENT_RE.test(trimmed)) {
    try {
      const escaped = escapeRe(trimmed);
      const defPattern = `(?:^|\\s)(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|enum|const|let|var|def|fn|pub\\s+(?:async\\s+)?fn|struct|trait|func(?:\\s*\\([^)]*\\))?)\\s+${escaped}\\b`;
      const rgMatches = await searchCodeDefsWithRg({ projectRoot, pattern: defPattern, signal, timeoutMs: 1_500 });
      let rawMatches: any[] = rgMatches ?? [];
      if (rgMatches === undefined) {
        const res = await callPiNav({
          root: projectRoot,
          operation: "pi_nav_search",
          args: {
            pattern: defPattern,
            glob: `**/${RG_CODE_GLOB}`,
            syntax: "regex",
            output: "matches",
            visibility: "project",
          },
          timeoutMs: 1_800,
          signal,
        });
        const rawGroups = Array.isArray(res?.structured?.data?.groups) ? res.structured.data.groups : [];
        rawMatches = Array.isArray(res?.structured?.data?.matches)
          ? res.structured.data.matches
          : rawGroups.flatMap((g: any) => (Array.isArray(g?.matches) ? g.matches.map((m: any) => ({ ...m, path: m?.path ?? g?.path })) : []));
      }
      const strongDeclRe = new RegExp(
        `\\b(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|enum|def|fn|struct|trait|func)\\s+${escaped}\\b|\\bexport\\s+(?:default\\s+)?const\\s+${escaped}\\b[^=]*=\\s*(?:(?:async\\s*)?(?:<[^>]*>\\s*)?\\(|(?:async\\s+)?[A-Za-z_$][A-Za-z0-9_$]*\\s*=>|(?:async\\s+)?function\\b|(?:React\\.)?(?:memo|forwardRef)\\b)`,
      );
      const exportedDeclRe = new RegExp(`\\bexport\\s+(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|interface|type|enum|const|let|var)\\s+${escaped}\\b`);
      const byFile = new Map<string, { path: string; line: number; symbol: string; preview: string; score: number }>();
      for (const m of rawMatches as any[]) {
        const p = String(m?.path ?? "").trim();
        if (!p || !CODE_SOURCE_EXT_RE.test(p)) continue;
        const txt = String(m?.text ?? "").trim();
        // Exclude caller-site lazy/dynamic import wrappers (`const X = lazy(() => import('./X'))`, `lazyWithChunkRetry(...)`)
        if (LAZY_IMPORT_WRAPPER_RE.test(txt)) continue;
        const abs = isAbsolute(p) ? p : resolve(projectRoot, p);
        const rel = relative(canonicalCwd, abs).replace(/\\/g, "/");
        const display = rel && !rel.startsWith("..") ? rel : p;
        let score = 1;
        if (strongDeclRe.test(txt)) score += 4;
        if (exportedDeclRe.test(txt)) score += 3;
        if (!isTestLikePath(display) && !isScriptOrBenchPath(display)) score += 5;
        const prev = byFile.get(display);
        if (!prev || score > prev.score) {
          byFile.set(display, { path: display, line: Number(m?.line ?? 1), symbol: trimmed, preview: txt, score });
        }
      }
      const all = [...byFile.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      const prod = all.filter(c => !isTestLikePath(c.path) && !isScriptOrBenchPath(c.path));
      const pool = prod.length > 0 ? prod : all;
      if (pool.length === 1) {
        if (pool[0]!.score < 10) {
          // Weak local binding (`const copy = ...` inside a function) must not shadow real module stems (`copy.ts`).
          const stemMatch = await resolveBareFileStem(trimmed, cwd, signal);
          const stemCands: Array<{ path: string; line: number; symbol: string; preview: string; isModuleStem?: boolean }> =
            stemMatch.path
              ? [{ path: stemMatch.path, line: 1, symbol: trimmed, preview: `module file (${stemMatch.path})`, isModuleStem: true }]
              : (stemMatch.ambiguous ?? []);
          if (stemCands.length === 1) {
            return {
              resolved: stemCands[0]!.path,
              line: 1,
              note: `[STEM-RESOLVED: "${trimmed}" → ${stemCands[0]!.path}]`,
            };
          }
          if (stemCands.length > 1) {
            const merged = [...stemCands];
            if (!merged.some(c => c.path === pool[0]!.path)) {
              merged.push({ path: pool[0]!.path, line: pool[0]!.line, symbol: pool[0]!.symbol, preview: pool[0]!.preview });
            }
            return {
              resolved: trimmed,
              ambiguous: merged.slice(0, 25),
            };
          }
        }
        const resolved = normalizeGraphTargetSpec(`${pool[0]!.path}::${trimmed}`);
        return { resolved, line: pool[0]!.line, note: `[SYMBOL-RESOLVED: "${trimmed}" → ${pool[0]!.path}::${trimmed}]` };
      }
      if (pool.length > 1) {
        const topScore = pool[0]!.score;
        const topTier = pool.filter(c => c.score === topScore);
        if (topTier.length === 1 && topScore >= 13) {
          const resolved = normalizeGraphTargetSpec(`${topTier[0]!.path}::${trimmed}`);
          const otherStrong = pool
            .slice(1)
            .filter(c => strongDeclRe.test(c.preview))
            .slice(0, 4);
          const otherNote = otherStrong.length > 0
            ? `\n[Competing definitions (${otherStrong.length}): ${otherStrong.map(c => `${c.path}:${c.line}`).join(", ")} — independent declarations, not callers]`
            : "";
          return {
            resolved,
            line: topTier[0]!.line,
            note: `[SYMBOL-RESOLVED: "${trimmed}" → ${topTier[0]!.path}::${trimmed}]${otherNote}`,
          };
        }
        // Also include matching module file stems (e.g. `copy.ts` when `const copy = ...` exists in many files)
        // so both single-target `refs("copy")` and co-localized `refs({ queries: [...] })` see real module stems!
        const stemMatch = await resolveBareFileStem(trimmed, cwd, signal);
        const stemCands: Array<{ path: string; line: number; symbol: string; preview: string; isModuleStem?: boolean }> =
          stemMatch.path
            ? [{ path: stemMatch.path, line: 1, symbol: trimmed, preview: `module file (${stemMatch.path})`, isModuleStem: true }]
            : (stemMatch.ambiguous ?? []);
        const hasStrongOrExportedDef = pool.some(c => c.score >= 10);
        if (stemCands.length === 1 && !hasStrongOrExportedDef) {
          return {
            resolved: stemCands[0]!.path,
            line: 1,
            note: `[STEM-RESOLVED: "${trimmed}" → ${stemCands[0]!.path}]`,
          };
        }
        const strongDefs = pool
          .filter(c => c.score >= 10)
          .map(({ path, line, symbol, preview }) => ({ path, line, symbol, preview }));
        const weakDefs = pool
          .filter(c => c.score < 10)
          .map(({ path, line, symbol, preview }) => ({ path, line, symbol, preview }));
        const seenPaths = new Set<string>();
        const mergedCands: Array<{ path: string; line: number; symbol: string; preview: string; isModuleStem?: boolean }> = [];
        for (const c of [...strongDefs, ...stemCands, ...weakDefs]) {
          if (seenPaths.has(c.path)) continue;
          seenPaths.add(c.path);
          mergedCands.push(c);
          if (mergedCands.length >= 25) break;
        }
        return {
          resolved: trimmed,
          ambiguous: mergedCands,
        };
      }
      // Fallback for bare local state/variable bindings (`const [showEliminated, setShowEliminated] = useState(false)`)
      if (rawView === "default") {
        const localOwner = await findLocalBindingOwnerFile({ varName: trimmed, cwd, signal });
        if (localOwner && "canonicalPath" in localOwner) {
          const resolved = normalizeGraphTargetSpec(`${localOwner.displayPath}::${trimmed}`);
          return {
            resolved,
            valueTrace: {
              canonicalPath: localOwner.canonicalPath,
              displayPath: localOwner.displayPath,
              varName: trimmed,
            },
          };
        }
        if (localOwner && "ambiguous" in localOwner) {
          return { resolved: trimmed, ambiguous: localOwner.ambiguous };
        }
      }
      // Fallback for extensionless module file stems (e.g. "studioUrl" -> "frontend/src/workbench/studioUrl.ts")
      const stemMatch = await resolveBareFileStem(trimmed, cwd, signal);
      if (stemMatch.path) {
        return {
          resolved: stemMatch.path,
          note: `[STEM-RESOLVED: "${trimmed}" → ${stemMatch.path}]`,
        };
      }
      if (stemMatch.ambiguous && stemMatch.ambiguous.length > 0) {
        return { resolved: trimmed, ambiguous: stemMatch.ambiguous };
      }
    } catch {}
    const didYouMean = await findFuzzySymbolDidYouMean(trimmed, projectRoot, canonicalCwd, signal);
    // Auto-follow unique exact interface/class member match (e.g. bare `refs("onEliminateOption")`
    // matching single `StudioOptionDecisionContextValue.onEliminateOption` in `didYouMean`)!
    if (didYouMean.length > 0) {
      const exactMemberMatches = didYouMean.filter(item =>
        item.symbol === trimmed
        || item.symbol.endsWith(`.${trimmed}`)
        || item.symbol.endsWith(`::${trimmed}`),
      );
      const prodMemberMatches = exactMemberMatches.filter(item => !isTestLikePath(item.path) && !isScriptOrBenchPath(item.path));
      const memberPool = prodMemberMatches.length > 0 ? prodMemberMatches : exactMemberMatches;
      if (memberPool.length === 1) {
        const hit = memberPool[0]!;
        const resolved = normalizeGraphTargetSpec(`${hit.path}::${hit.symbol}`);
        return {
          resolved,
          line: hit.line,
          note: `[SYMBOL-RESOLVED: "${trimmed}" → ${hit.path}::${hit.symbol} (L${hit.line})]`,
        };
      }
      if (memberPool.length > 1) {
        return { resolved: trimmed, ambiguous: memberPool };
      }
    }
    return { resolved: trimmed, notFound: true, ...(didYouMean.length > 0 ? { didYouMean } : {}) };
  }

  return { resolved: trimmed };
}
const LEGACY_REFS_ARGS = Symbol.for("jeito.refs.legacyArgs.v1");

export const refsParams = S.object({
  target: S.string("Target to inspect across TS/JS, Go, Rust, and Python: 'path::Symbol' (e.g. 'src/a.ts::fn', 'pkg/engine.go::Run', 'src/graph.rs::GraphStore', 'app/svc.py::handle') for symbol callers + causal neighborhood, 'dir/' for subsystem topology, 'Component.prop' for AST value-trace, plain-English clue for concept cluster + spine, or DB/file/storage/query-param target (e.g. 'graph.sqlite', 'index.db', 'cm-store.json', '?tab') for shared-state Writers/Readers/Timers."),
  queries: S.array(S.string(), "Optional 2..10 symbols, files, or clues to fuse into one co-connected subgraph (Bridge/Intersection Junctions + deduplicated [path#HASH] islands). Omit 'target' when using 'queries'."),
  include: S.array(S.string(), "Optional relationship categories: any subset of ['imports','callers','docs','coupled']. Defaults to ['imports','callers','docs']."),
  bridgeTo: S.string("Optional second endpoint (path, 'path:Symbol' / 'path::Symbol', or directory prefix) to find shortest causal paths."),
  runtimeOnly: S.boolean("When true, exclude TypeScript 'import type'/'export type' edges, type-only references, and test files."),
  includeTests: S.boolean("When true, show test-file callers/writers inline without collapsing them; when false, exclude test files from callers."),
  cycles: S.boolean("When true, run Tarjan SCC cycle detection across files/subtrees and pinpoint barrel cut-points."),
  cwd: S.string("Optional working directory to resolve relative paths against (defaults to session cwd)."),
  view: {
    type: "string",
    enum: ["default", "flat", "compare", "state", "neighborhood"],
    description: "Optional view mode: 'default' (auto-enriches 'path:Symbol'/'path::Symbol' with edit-ready causal neighborhood + auto-routes data/DB/lock/storage targets to shared-state map, keeping imports/callers/docs intact), 'flat' (flat graph edges only without causal neighborhood), 'neighborhood' (1-call edit-ready causal packet), 'compare' (sibling peer outlier matrix), or 'state' (cross-file writers, readers, timers & sync-IO map).",
  },
  limit: S.number("Optional max items per section (1-100, default 15)."),
  includeExternalRepos: S.boolean("When true on cross-stack protocol/contract queries (`http:`, `sql:`, `sym:`, `env:`), also query read-only sibling repos indexed under `~/.pi/navigation/projects/`."),
}, []);

export const REFS_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "status", "target", "complete"],
  properties: {
    ok: { type: "boolean" },
    status: { type: "string", enum: ["success", "warning", "error"] },
    target: { type: "string" },
    completeness: { type: "string", enum: ["exact", "conventional", "heuristic", "unsupported"] },
    imports: { type: "object" },
    callers: { type: "object" },
    docs: { type: "object" },
    coupled: { type: "object" },
    bridge: { type: "object" },
    reach: { type: "object" },
    comparison: { type: "object" },
    state: { type: "object" },
    neighborhood: { type: "object" },
    ownership: { type: "object" },
    vault: { type: "object" },
    expectation: { type: "object" },
    negativeProof: { type: "object" },
    trace: { type: "object" },
    topology: { type: "object" },
    fusion: { type: "object" },
    conceptCluster: { type: "object" },
    candidates: { type: "array" },
    sites: { type: "array" },
    shapes: { type: "array" },
    complete: { type: "boolean" },
    error: { type: "string" },
  },
} as const;
function normalizeIncludes(raw: unknown): Array<"imports" | "callers" | "docs" | "coupled"> {
  return normalizeIncludesInner(raw);
}

function inferExternalRefsRoot(baseCwd: string, rawTargets: readonly string[]): string | undefined {
  const canonBase = (() => { try { return canonicalExistingPath(baseCwd); } catch { return resolve(baseCwd); } })();
  const baseProjRoot = (() => { try { return canonicalExistingPath(detectProjectRoot(canonBase).root); } catch { return canonBase; } })();
  const isInside = (parent: string, child: string): boolean => {
    const rel = relative(parent, child);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  for (const raw of rawTargets) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) continue;
    const spec = parseTargetSpec(normalizeGraphTargetSpec(trimmed));
    const fileCandidate = spec.filePart || trimmed;
    if (!fileCandidate.startsWith("/") && !fileCandidate.startsWith("~")) continue;
    const expanded = expandTilde(fileCandidate);
    if (!isAbsolute(expanded)) continue;
    let absPath = expanded;
    if (!existsSync(absPath)) continue;
    try { absPath = canonicalExistingPath(absPath); } catch {}
    if (isInside(canonBase, absPath) || isInside(baseProjRoot, absPath)) continue;
    let anchorDir = absPath;
    try {
      if (!statSync(absPath).isDirectory()) anchorDir = dirname(absPath);
    } catch {
      anchorDir = dirname(absPath);
    }
    const detected = detectProjectRoot(anchorDir);
    return isDangerousScanRoot(detected.root) && !isDangerousScanRoot(anchorDir)
      ? anchorDir
      : detected.root;
  }
  return undefined;
}

function normalizeIncludesInner(raw: unknown): Array<"imports" | "callers" | "docs" | "coupled"> {
  if (!Array.isArray(raw) || raw.length === 0) return [...DEFAULT_INCLUDES];
  const out: Array<"imports" | "callers" | "docs" | "coupled"> = [];
  for (const item of raw) {
    const v = String(item ?? "").trim().toLowerCase();
    if (VALID_INCLUDES.has(v) && !out.includes(v as any)) {
      out.push(v as "imports" | "callers" | "docs" | "coupled");
    }
  }
  return out.length > 0 ? out : [...DEFAULT_INCLUDES];
}

export function registerRefsTool(
  pi: ExtensionAPI,
  options: { isCodemodeCall?: (toolCallId: string) => boolean } = {},
): void {
  pi.registerTool({
    name: "refs",
    label: "refs",
    renderShell: "self",
    renderCall: renderRefsCall as any,
    renderResult: renderRefsResult as any,
    description: "Polyglot structural graph (TypeScript/JS, Go, Rust, Python), shape clustering, cross-stack contracts, subsystem topology, subgraph fusion, execution spine & AST value-trace: (1) refs('pkg/engine.go::Run' | 'src/graph.rs::GraphStore' | 'app/svc.py::handle' | 'src/a.ts::fn') -> direct symbol callers/imports/docs + AST shape clusters + causal neighborhood [caller#HASH]; (2) refs('graph.sqlite' | 'POST /api/...' | 'sql:table' | '?param', { view: 'state' }) -> cross-stack DB/protocol/storage Writers/Readers/Timers; (3) refs('pkg/engine/') -> dir/ subsystem topology; (4) refs({ queries: ['a.rs', 'b.rs', ...] }) (up to 10) -> multi-hop cross-file bridges/subgraph fusion (use path::Symbol for direct callers); (5) refs('Component.prop') -> AST def-use value-trace; (6) refs('plain-English clue') -> concept cluster + spine (plus includeTests, view:'compare', bridgeTo, cycles).",
    promptGuidelines: ["Polyglot across Go, Rust, Python, and TS/JS: use refs({ target: 'pkg/engine.go::Run' }) or refs({ target: 'src/graph.rs::GraphStore' }) for direct symbol callers + [caller#HASH] neighborhood, refs({ target: 'pkg/' }) for dir/ subsystem topology, refs({ queries: ['a.rs', 'b.rs', ...] }) (up to 10) for multi-hop cross-file bridges/subgraph fusion (not direct caller lists), refs({ target: 'graph.sqlite' | '?param' }) for shared-state Writers/Readers/Timers, pass includeTests:true to expand test callers inline, or bridgeTo:'...' for shortest causal chains."],
    parameters: refsParams,
    outputSchema: REFS_OUTPUT_SCHEMA as any,
    prepareArguments(args: unknown) {
      const normalized = normalizeRefsArgs(args);
      if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) return normalized as any;
      if (!("expect" in (normalized as Record<string, unknown>))) return normalized as any;
      const out = { ...(normalized as Record<string, unknown>) };
      const legacy = { expect: out.expect };
      delete out.expect;
      Object.defineProperty(out, LEGACY_REFS_ARGS, {
        value: legacy,
        enumerable: false,
        configurable: true,
      });
      return out;
    },
    async execute(toolCallId: string, rawParamsInput: any, signal: AbortSignal | undefined, _onUpdate: any, ctx: any) {
      const stashedLegacy = rawParamsInput && typeof rawParamsInput === "object" ? (rawParamsInput as any)[LEGACY_REFS_ARGS] : undefined;
      const mergedParams = stashedLegacy && typeof stashedLegacy === "object"
        ? { ...stashedLegacy, ...rawParamsInput }
        : rawParamsInput;
      let rawParams: any;
      try {
        rawParams = normalizeRefsArgs(mergedParams);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text" as const, text: `INVALID CALL: refs — ${message}` }],
          isError: true,
          details: { target: "", complete: false },
          structuredContent: { ok: false, status: "error" as const, target: "", complete: false, error: message },
        };
      }
      const rawTarget = typeof rawParams?.target === "string" ? rawParams.target.trim() : "";
      const initialTarget = normalizeGraphTargetSpec(rawTarget);
      const rawQueries: string[] = Array.isArray(rawParams?.queries)
        ? rawParams.queries.filter((q: unknown): q is string => typeof q === "string").map((q: string) => q.trim()).filter(Boolean)
        : [];
      if (!initialTarget && rawQueries.length === 0) {
        const error = "refs requires a non-empty target (file path, directory, symbol, or concept) or queries[] (2..10 targets).";
        return {
          content: [{ type: "text" as const, text: `INVALID CALL: refs — ${error}` }],
          isError: true,
          details: { target: "", complete: false },
          structuredContent: { ok: false, status: "error" as const, target: "", complete: false, error },
        };
      }
      const baseCwdEarly = ctx?.cwd ?? process.cwd();
      const hasExplicitCwd = typeof rawParams?.cwd === "string" && rawParams.cwd.trim().length > 0;
      const inferredExternalCwd = hasExplicitCwd
        ? undefined
        : inferExternalRefsRoot(baseCwdEarly, rawTarget ? [rawTarget, ...rawQueries] : rawQueries);
      const cwdEarly = hasExplicitCwd
        ? resolveToolCwd(baseCwdEarly, rawParams.cwd.trim(), ctx).effectiveCwd
        : (inferredExternalCwd ?? baseCwdEarly);
      // Wave 3A Superpower #2: Multi-Query Co-Connected Subgraph Fusion (`refs({ queries: [...] })`)
      if (rawQueries.length >= 2) {
        const sessionId = resolveSeenSessionId(ctx);
        const branchEntries = ctx?.sessionManager?.getBranch?.();
        const fusion = await buildMultiQuerySubgraphFusion({
          queries: rawQueries.slice(0, 10),
          cwd: cwdEarly,
          sessionId,
          branchEntries,
          signal,
          resolveSingleSeed: async (seedQuery: string) => {
            const resInfo = await resolveBareOrFuzzyRefsTarget(normalizeGraphTargetSpec(seedQuery), cwdEarly, "default", signal);
            if (resInfo.notFound) return {};
            if (resInfo.ambiguous && resInfo.ambiguous.length > 0) {
              const candidates = resInfo.ambiguous
                .map(c => {
                  const abs = resolve(cwdEarly, expandTilde(c.path));
                  if (!existsSync(abs)) return undefined;
                  const isStem = Boolean(c.isModuleStem || c.preview?.startsWith("module file ("));
                  return {
                    path: c.path,
                    canonicalPath: canonicalExistingPath(abs),
                    ...(isStem ? {} : { symbol: c.symbol }),
                    line: c.line,
                    preview: c.preview,
                    ...(isStem ? { isModuleStem: true } : {}),
                  };
                })
                .filter((c): c is NonNullable<typeof c> => Boolean(c));
              const top = candidates[0];
              if (!top) return {};
              return {
                path: top.path,
                canonicalPath: top.canonicalPath,
                ...(top.symbol ? { symbol: top.symbol } : {}),
                line: top.line,
                ...(candidates.length > 1 ? { candidates } : {}),
              };
            }
            if (resInfo.valueTrace) {
              return {
                path: resInfo.valueTrace.displayPath,
                canonicalPath: resInfo.valueTrace.canonicalPath,
                symbol: resInfo.valueTrace.ownerName ? `${resInfo.valueTrace.ownerName}.${resInfo.valueTrace.varName}` : resInfo.valueTrace.varName,
                ...(resInfo.line ? { line: resInfo.line } : {}),
              };
            }
            const spec = parseTargetSpec(resInfo.resolved);
            if (spec.filePart) {
              const abs = resolve(cwdEarly, expandTilde(spec.filePart));
              if (existsSync(abs) && statSync(abs).isFile()) {
                return {
                  path: spec.filePart,
                  canonicalPath: canonicalExistingPath(abs),
                  ...(spec.symbol ? { symbol: spec.symbol } : {}),
                  ...(resInfo.line ? { line: resInfo.line } : {}),
                  ...(resInfo.note ? { note: resInfo.note } : {}),
                };
              }
            }
            // Multi-word phrase fallback (e.g. "hold adjustment", "store credit") so
            // `refs({ queries: [...] })` resolves domain phrases cleanly instead of `[DISJOINT]`.
            if (/\s/.test(seedQuery) || /[-_]/.test(seedQuery)) {
              const words = seedQuery
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .filter(w => w.length >= 2 && !new Set(["the", "and", "for", "with", "from", "into", "that", "this", "how", "when", "where"]).has(w));
              if (words.length >= 2) {
                const camel = words[0]! + words.slice(1).map(w => w[0]!.toUpperCase() + w.slice(1)).join("");
                const pascal = words.map(w => w[0]!.toUpperCase() + w.slice(1)).join("");
                const snake = words.join("_");
                for (const ident of [camel, pascal, snake]) {
                  const identRes = await resolveBareOrFuzzyRefsTarget(ident, cwdEarly, "default", signal).catch(() => undefined);
                  if (!identRes || identRes.notFound) continue;
                  if (identRes.ambiguous && identRes.ambiguous.length > 0) {
                    const cands = identRes.ambiguous
                      .map(c => {
                        const abs = resolve(cwdEarly, expandTilde(c.path));
                        if (!existsSync(abs)) return undefined;
                        return { path: c.path, canonicalPath: canonicalExistingPath(abs), symbol: c.symbol, line: c.line, preview: c.preview };
                      })
                      .filter((c): c is NonNullable<typeof c> => Boolean(c));
                    if (cands.length > 0) {
                      const top = cands[0]!;
                      return { path: top.path, canonicalPath: top.canonicalPath, symbol: top.symbol, line: top.line, ...(cands.length > 1 ? { candidates: cands } : {}) };
                    }
                  }
                  const iSpec = parseTargetSpec(identRes.resolved);
                  if (iSpec.filePart) {
                    const abs = resolve(cwdEarly, expandTilde(iSpec.filePart));
                    if (existsSync(abs) && statSync(abs).isFile()) {
                      return {
                        path: iSpec.filePart,
                        canonicalPath: canonicalExistingPath(abs),
                        ...(iSpec.symbol ? { symbol: iSpec.symbol } : {}),
                        ...(identRes.line ? { line: identRes.line } : {}),
                        note: `[PHRASE-RESOLVED: "${seedQuery}" → ${iSpec.filePart}${iSpec.symbol ? `::${iSpec.symbol}` : ""}]`,
                      };
                    }
                  }
                }
                // Concept cluster fallback via graph index
                const cluster = await buildConceptClusterReport({
                  query: seedQuery,
                  cwd: cwdEarly,
                  limit: 3,
                  sessionId,
                  branchEntries,
                  signal,
                }).catch(() => undefined);
                const clusterNodes = cluster?.clusters?.flatMap(cl => cl.nodes) ?? [];
                if (clusterNodes.length > 0) {
                  const cands = clusterNodes
                    .map(n => {
                      const abs = n.canonicalPath ?? resolve(cwdEarly, expandTilde(n.path));
                      if (!existsSync(abs)) return undefined;
                      return {
                        path: n.path,
                        canonicalPath: canonicalExistingPath(abs),
                        symbol: n.name || n.qualifiedName,
                        line: n.startLine,
                        preview: n.signature,
                      };
                    })
                    .filter((c): c is NonNullable<typeof c> => Boolean(c));
                  if (cands.length > 0) {
                    const top = cands[0]!;
                    return {
                      path: top.path,
                      canonicalPath: top.canonicalPath,
                      ...(top.symbol ? { symbol: top.symbol } : {}),
                      line: top.line,
                      note: `[CONCEPT-RESOLVED: "${seedQuery}" → ${top.path}${top.symbol ? `::${top.symbol}` : ""}]`,
                      ...(cands.length > 1 ? { candidates: cands } : {}),
                    };
                  }
                }
                // Tokenized multi-word grep fallback (works even on cold/unindexed workspaces)
                try {
                  const projectRoot = detectProjectRoot(cwdEarly).root;
                  const tokenPattern = words.map(w => escapeRe(w)).join("|");
                  const rgHits = await searchCodeDefsWithRg({
                    projectRoot,
                    pattern: tokenPattern,
                    signal,
                    timeoutMs: 1_500,
                  });
                  const rawHits = rgHits ?? [];
                  const byFile = new Map<string, { path: string; abs: string; tokens: Set<string>; line: number; preview: string; hits: number }>();
                  for (const m of rawHits as any[]) {
                    const p = String(m?.path ?? "").trim();
                    if (!p || !CODE_SOURCE_EXT_RE.test(p)) continue;
                    const abs = isAbsolute(p) ? p : resolve(projectRoot, p);
                    if (!existsSync(abs)) continue;
                    const rel = relative(canonicalExistingPath(cwdEarly), abs).replace(/\\/g, "/");
                    const disp = rel && !rel.startsWith("..") ? rel : p;
                    const txt = String(m?.text ?? "");
                    const lowerTxt = `${disp} ${txt}`.toLowerCase();
                    let rec = byFile.get(disp);
                    if (!rec) {
                      rec = { path: disp, abs: canonicalExistingPath(abs), tokens: new Set(), line: Number(m?.line ?? 1), preview: txt.trim(), hits: 0 };
                      byFile.set(disp, rec);
                    }
                    rec.hits++;
                    for (const w of words) {
                      if (lowerTxt.includes(w)) rec.tokens.add(w);
                    }
                    if (words.every(w => txt.toLowerCase().includes(w))) {
                      rec.line = Number(m?.line ?? rec.line);
                      rec.preview = txt.trim();
                    }
                  }
                  const ranked = [...byFile.values()]
                    .filter(r => r.tokens.size >= Math.min(2, words.length))
                    .sort((a, b) => {
                      const aProd = !isTestLikePath(a.path) && !isScriptOrBenchPath(a.path) ? 1 : 0;
                      const bProd = !isTestLikePath(b.path) && !isScriptOrBenchPath(b.path) ? 1 : 0;
                      return (b.tokens.size - a.tokens.size) || (bProd - aProd) || (b.hits - a.hits) || a.path.localeCompare(b.path);
                    });
                  if (ranked.length > 0) {
                    const cands = ranked.slice(0, 10).map(r => ({
                      path: r.path,
                      canonicalPath: r.abs,
                      line: r.line,
                      preview: r.preview,
                    }));
                    const top = cands[0]!;
                    return {
                      path: top.path,
                      canonicalPath: top.canonicalPath,
                      line: top.line,
                      note: `[TOKEN-RESOLVED: "${seedQuery}" → ${top.path}:${top.line}]`,
                      ...(cands.length > 1 ? { candidates: cands } : {}),
                    };
                  }
                } catch {}
              }
            }
            return {};
          },
        });
        const targetLabel = rawQueries.slice(0, 10).join(" + ");
        const structuredContent = {
          ok: fusion.ok,
          status: fusion.ok ? ("success" as const) : ("warning" as const),
          target: targetLabel,
          fusion,
          complete: fusion.complete,
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: fusion.text }],
          details: { target: targetLabel, mode: "subgraph_fusion", complete: fusion.complete, ...(fusion.seen.length > 0 ? { seen: fusion.seen } : {}) },
          structuredContent,
        };
      }
      const effectiveInitialTarget = initialTarget || normalizeGraphTargetSpec(rawQueries[0] ?? "");

      const viewOmitted = rawParams?.view === undefined;
      const rawView = viewOmitted ? "default" : String(rawParams.view).trim().toLowerCase();
      if (!VALID_VIEWS.has(rawView)) {
        const error = `refs view must be 'default', 'flat', 'neighborhood', 'compare', or 'state' (received '${rawView}').`;
        return {
          content: [{ type: "text" as const, text: `INVALID CALL: refs — ${error}` }],
          isError: true,
          details: { target: initialTarget, complete: false },
          structuredContent: { ok: false, status: "error" as const, target: initialTarget, complete: false, error },
        };
      }

      const baseCwd = ctx?.cwd ?? process.cwd();
      const cwd = hasExplicitCwd
        ? resolveToolCwd(baseCwd, rawParams.cwd.trim(), ctx).effectiveCwd
        : (inferredExternalCwd ?? baseCwd);
      const limit = typeof rawParams?.limit === "number" && Number.isFinite(rawParams.limit)
        ? Math.max(1, Math.min(100, Math.trunc(rawParams.limit)))
        : 15;

      // Resolve bare symbols ("applyPatch", "SnapshotStore.record", "PatchSection") and fuzzy file::symbol targets BEFORE view dispatch!
      const resolvedTargetInfo = await resolveBareOrFuzzyRefsTarget(effectiveInitialTarget, cwd, rawView, signal);
      if (resolvedTargetInfo.notFound) {
        const displayReq = rawTarget || effectiveInitialTarget;
        const dym = resolvedTargetInfo.didYouMean ?? [];
        const dymLines = dym.length > 0
          ? `\nDid you mean:\n${dym.map(c => `  - ${c.symbol} (${c.path}:${c.line})`).join("\n")}`
          : "";
        const error = `Symbol or file not found: '${displayReq}'. Pass an existing file path, 'path::Symbol', or view: 'state' for shared-state keys.`;
        const structuredContent = {
          ok: false,
          status: "error" as const,
          target: displayReq,
          ...(dym.length > 0 ? { candidates: dym } : {}),
          complete: true,
          error,
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: `[refs: ${displayReq}]\n${error}${dymLines}` }],
          isError: true,
          details: { target: displayReq, complete: true },
          structuredContent,
        };
      }
      if (resolvedTargetInfo.ambiguous && resolvedTargetInfo.ambiguous.length > 0) {
        const lines = [
          `[refs: ${rawTarget} · ${resolvedTargetInfo.ambiguous.length} matching definitions]`,
          ...resolvedTargetInfo.ambiguous.map(c => `  - ${c.path}:${c.line} (${c.symbol}) — ${c.preview.slice(0, 100)}`),
          `Pass an explicit target like refs({ target: "${resolvedTargetInfo.ambiguous[0]!.path}::${resolvedTargetInfo.ambiguous[0]!.symbol}" }) to inspect callers and neighborhood.`,
        ];
        const structuredContent = {
          ok: true,
          status: "warning" as const,
          target: rawTarget,
          complete: true,
          candidates: resolvedTargetInfo.ambiguous,
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          details: { target: rawTarget, ambiguous: true, complete: true },
          structuredContent,
        };
      }
      const target = resolvedTargetInfo.resolved;
      const targetResolveNote = resolvedTargetInfo.note;

      // Implicit Query-Param / Browser-Global Contract Trace (`?option=`, `useQueryState('option')`, `history.replaceState`)
      if (resolvedTargetInfo.implicitContract && rawView === "default" && !rawParams?.bridgeTo && !rawParams?.to && !rawParams?.cycles) {
        const sessionId = resolveSeenSessionId(ctx);
        const branchEntries = ctx?.sessionManager?.getBranch?.();
        const contractRes = await buildImplicitContractTrace({
          contract: resolvedTargetInfo.implicitContract,
          cwd,
          limit,
          sessionId,
          branchEntries,
          signal,
        });
        const structuredContent = {
          ok: contractRes.ok,
          status: contractRes.ok ? ("success" as const) : ("warning" as const),
          target: rawTarget,
          implicitContract: contractRes,
          complete: contractRes.complete,
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: contractRes.text }],
          details: { target: rawTarget, mode: "implicit_contract", complete: contractRes.complete, ...(contractRes.seen.length > 0 ? { seen: contractRes.seen } : {}) },
          structuredContent,
        };
      }

      // Clue -> Execution Spine for multi-word clues / error messages / feature phrases
      // Wave 3A Superpower #3: Plain-English Concept -> Connected Cluster Pinning (`potion-code-16M-v2` + BM25F + graph)
      if (resolvedTargetInfo.clueSpineQuery && rawView === "default" && !rawParams?.bridgeTo && !rawParams?.to && !rawParams?.cycles) {
        const sessionId = resolveSeenSessionId(ctx);
        const branchEntries = ctx?.sessionManager?.getBranch?.();
        const clueQ = resolvedTargetInfo.clueSpineQuery;
        const words = clueQ.trim().split(/\s+/).filter(Boolean);
        const looksLikeConceptQuestion = words.length >= 4
          || /^(?:how|where|what|why|when|which)\b/i.test(clueQ.trim());
        const spine = await buildClueSpineTrace({
          query: clueQ,
          cwd,
          limit,
          sessionId,
          branchEntries,
          signal,
        });
        const spineHasExactPhrase = spine.ok && /exact phrase/i.test(spine.flowHeader);
        const conceptQueryTerms = [...new Set(
          clueQ
            .toLowerCase()
            .split(/[^a-z0-9_]+/)
            .filter(t => t.length >= 3 && !/^(?:how|where|what|why|when|which|does|with|from|into|that|this|they|them|have|been|will|were|your|about|there|their|would|could|should)$/.test(t)),
        )];
        const spineTextCorpus = spine.ok
          ? `${spine.anchor?.path ?? ""} ${spine.anchor?.symbol ?? ""} ${String(spine.text ?? "").split("\n").slice(1).join("\n")}`.toLowerCase()
          : "";
        const spineMatchedTermCount = spine.ok
          ? conceptQueryTerms.filter(t => spineTextCorpus.includes(t)).length
          : 0;
        const needsConceptFallback = !spine.ok
          || (looksLikeConceptQuestion && !spineHasExactPhrase && !spine.rareAnchorMatched && spineMatchedTermCount < 2);
        const conceptRes = needsConceptFallback
          ? await buildConceptClusterReport({
              query: clueQ,
              cwd,
              limit: Math.min(4, limit),
              sessionId,
              branchEntries,
              signal,
            }).catch(() => undefined)
          : undefined;
        const spineMeetsConceptBar = spine.ok
          && (
            spineHasExactPhrase
            || !looksLikeConceptQuestion
            || !conceptRes?.lowConfidence
            || conceptQueryTerms.length < 2
            || spineMatchedTermCount >= 2
          );
        const useConcept = Boolean(
          conceptRes
          && conceptRes.ready
          && (
            (conceptRes.ok && (!spine.ok || (looksLikeConceptQuestion && !spineHasExactPhrase && !spine.rareAnchorMatched && spineMatchedTermCount < 2)))
            || (!spineMeetsConceptBar && conceptRes.lowConfidence)
          ),
        );
        if (useConcept && conceptRes) {
          const structuredContent = {
            ok: conceptRes.ok,
            status: conceptRes.lowConfidence ? ("warning" as const) : ("success" as const),
            target: rawTarget || effectiveInitialTarget,
            conceptCluster: conceptRes,
            ...(spine.ok ? { trace: spine } : {}),
            ...(spine.candidates ? { candidates: spine.candidates } : {}),
            complete: conceptRes.complete,
          };
          recordLastStructuredResult("refs", rawParams, structuredContent);
          return {
            content: [{ type: "text" as const, text: conceptRes.text }],
            details: {
              target: rawTarget || effectiveInitialTarget,
              mode: "concept_cluster",
              complete: conceptRes.complete,
              ...(conceptRes.seen.length > 0 ? { seen: conceptRes.seen } : {}),
            },
            structuredContent,
          };
        }
        const structuredContent = {
          ok: spine.ok,
          status: spine.ok ? ("success" as const) : ("error" as const),
          target: rawTarget,
          trace: spine,
          ...(spine.candidates ? { candidates: spine.candidates } : {}),
          complete: spine.complete,
          ...(spine.error ? { error: spine.error } : {}),
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: spine.text }],
          ...(spine.ok ? {} : { isError: true }),
          details: { target: rawTarget, mode: "clue_spine", complete: spine.complete, ...(spine.seen.length > 0 ? { seen: spine.seen } : {}) },
          structuredContent,
        };
      }

      // AST Variable / State / Prop Value-Trace (`showEliminated`, `OptionSwitcher.config`, `OptionSwitcher.tsx::showEliminated`)
      if (resolvedTargetInfo.valueTrace && rawView === "default" && !rawParams?.bridgeTo && !rawParams?.to && !rawParams?.cycles) {
        const vtSpec = resolvedTargetInfo.valueTrace;
        const sessionId = resolveSeenSessionId(ctx);
        const branchEntries = ctx?.sessionManager?.getBranch?.();
        const vtRes = await buildValueTrace({
          rawTarget,
          canonicalPath: vtSpec.canonicalPath,
          displayPath: vtSpec.displayPath,
          varName: vtSpec.varName,
          ownerName: vtSpec.ownerName,
          cwd,
          limit,
          sessionId,
          branchEntries,
          signal,
        });
        if (!("isCallableMethod" in vtRes) && vtRes.ok) {
          const structuredContent = {
            ok: true,
            status: "success" as const,
            target: rawTarget,
            trace: vtRes,
            complete: vtRes.complete,
          };
          recordLastStructuredResult("refs", rawParams, structuredContent);
          return {
            content: [{ type: "text" as const, text: vtRes.text }],
            details: { target: rawTarget, mode: "value_trace", complete: vtRes.complete, ...(vtRes.seen.length > 0 ? { seen: vtRes.seen } : {}) },
            structuredContent,
          };
        }
        // If callable class method (e.g. SnapshotStore.record) or fallback available, continue seamlessly to symbol graph!
        if (!("isCallableMethod" in vtRes) && !vtRes.ok && !vtSpec.fallbackResolved) {
          const structuredContent = {
            ok: false,
            status: "error" as const,
            target: rawTarget,
            complete: true,
            error: vtRes.error ?? `Variable/prop not found: '${rawTarget}'`,
          };
          recordLastStructuredResult("refs", rawParams, structuredContent);
          return {
            content: [{ type: "text" as const, text: vtRes.text }],
            isError: true,
            details: { target: rawTarget, mode: "value_trace", complete: true },
            structuredContent,
          };
        }
      }
      if (rawView === "neighborhood") {
        const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
        const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
        const sessionId = resolveSeenSessionId(ctx);
        const branchEntries = ctx?.sessionManager?.getBranch?.();
        const nb = await buildCausalNeighborhood({
          cwd,
          target,
          limit: typeof rawParams?.limit === "number" ? Math.max(1, Math.min(8, Math.trunc(rawParams.limit))) : 5,
          sessionId,
          branchEntries,
          signal,
          inCodemode,
        });
        const structuredContent = {
          ok: nb.ok,
          status: nb.ok ? ("success" as const) : ("error" as const),
          target,
          neighborhood: nb,
          complete: nb.complete,
          ...(nb.error ? { error: nb.error } : {}),
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        const seededNbCallers = new Set(
          (nb.callers ?? [])
            .filter(c => Boolean(c.hash))
            .map(c => c.canonicalPath || c.path),
        ).size;
        const nbText = seededNbCallers > 0
          ? `${nb.text}\n[SnapshotStore: ${seededNbCallers} caller #HASH${seededNbCallers === 1 ? "" : "es"} ready]`
          : nb.text;
        return {
          content: [{ type: "text" as const, text: nbText }],
          ...(nb.ok ? {} : { isError: true }),
          details: { target, view: "neighborhood", complete: nb.complete, seen: nb.seen },
          structuredContent,
        };
      }

      if (rawView === "state") {
        const includeExternalRepos = Boolean(mergedParams?.includeExternalRepos ?? rawParams?.includeExternalRepos);
        const includeTests = rawParams?.includeTests === true;
        const stateRes = await buildStateMap(target, { cwd, limit, signal, includeExternalRepos, includeTests });
        const structuredContent = {
          ok: stateRes.ok,
          status: !stateRes.ok ? ("error" as const) : (stateRes.complete ? ("success" as const) : ("warning" as const)),
          target,
          state: stateRes,
          complete: stateRes.ok && stateRes.complete,
          ...(stateRes.error ? { error: stateRes.error } : {}),
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: stateRes.text }],
          ...(stateRes.ok ? {} : { isError: true }),
          details: { target, view: "state", complete: stateRes.ok && stateRes.complete },
          structuredContent,
        };
      }

      if (rawView === "compare") {
        const cowiring: GraphSiblingCowiringResult = await graphSiblingCowiring(target, { cwd, limit, signal });
        if (!cowiring.ok) {
          const error = cowiring.error ?? "sibling comparison unavailable";
          const structuredContent = { ok: false, status: "error" as const, target, complete: false, error };
          recordLastStructuredResult("refs", rawParams, structuredContent);
          return {
            content: [{ type: "text" as const, text: `[refs: ${target} | view: compare]\nComparison unavailable: ${error}` }],
            isError: true,
            details: { target, view: "compare", complete: false },
            structuredContent,
          };
        }

        const targetFile = parseTargetSpec(target).filePart;
        const compareRoot = cowiring.projectRoot || resolveEffectiveProjectRoot(cwd, resolve(cwd, targetFile));
        const resolveSiblingAbs = (relPath: string): string => {
          const fromRoot = resolve(compareRoot, relPath);
          if (existsSync(fromRoot)) return fromRoot;
          return resolve(cwd, relPath);
        };
        const cappedSiblings = cowiring.siblings.slice(0, Math.min(limit, 15));
        const peerStats = await Promise.all(
          cappedSiblings.map(async sib => {
            const sibTarget = sib.symbol ? `${sib.path}:${sib.symbol}` : sib.path;
            const [impRes, callRes] = await Promise.all([
              graphImports(sib.path, { cwd: compareRoot, limit: 40, signal }),
              graphCallers(sibTarget, { cwd: compareRoot, limit: 40, includeTypeFamily: true, signal }),
            ]);
            const contract = extractPeerContractSignature(resolveSiblingAbs(sib.path));
            const importPaths = [...new Set((impRes.ok ? impRes.items : []).map(i => i.path))];
            const seenProd = new Set<string>();
            const seenTest = new Set<string>();
            for (const c of (callRes.ok ? callRes.items : [])) {
              if (isTestLikePath(c.path)) seenTest.add(c.path);
              else seenProd.add(c.path);
            }
            return {
              path: sib.path,
              symbol: sib.symbol,
              line: sib.line,
              importPaths,
              importCount: importPaths.length,
              importedSymbols: contract.importedSymbols,
              contractProps: contract.contractProps,
              prodCallers: seenProd.size,
              testCallers: seenTest.size,
            };
          }),
        );

        const commonThreshold = Math.max(2, Math.ceil(peerStats.length / 2));
        const computeCommon = (extract: (p: (typeof peerStats)[number]) => string[]): string[] => {
          const freq = new Map<string, number>();
          for (const p of peerStats) {
            for (const item of new Set(extract(p))) {
              freq.set(item, (freq.get(item) ?? 0) + 1);
            }
          }
          return [...freq.entries()]
            .filter(([, count]) => count >= commonThreshold)
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([item]) => item);
        };

        const commonImports = computeCommon(p => p.importPaths);
        const commonImportedSymbols = computeCommon(p => p.importedSymbols);
        const commonProps = computeCommon(p => p.contractProps);

        const anyProdWired = peerStats.some(p => p.prodCallers > 0);
        const totalCowiredFiles = cowiring.cowiredFiles.length;

        const comparisonSiblings = peerStats.map(p => {
          const impSet = new Set(p.importPaths);
          const symSet = new Set(p.importedSymbols);
          const propSet = new Set(p.contractProps);
          const missingCommonImports = commonImports.filter(ci => !impSet.has(ci));
          const missingCommonImportedSymbols = commonImportedSymbols.filter(cs => !symSet.has(cs));
          const missingCommonProps = commonProps.filter(cp => !propSet.has(cp));
          const cowiredIn = cowiring.cowiredFiles.filter(cf => cf.siblings.includes(p.path)).map(cf => cf.path);
          const missingCowiring = cowiring.cowiredFiles
            .filter(cf => cf.referencedSiblings >= 2 && !cf.siblings.includes(p.path))
            .map(cf => cf.path);
          const outliers: string[] = [];
          if (anyProdWired && p.prodCallers === 0 && p.testCallers > 0) {
            outliers.push("test-only (0 prod callers)");
          } else if (anyProdWired && p.prodCallers === 0 && p.testCallers === 0) {
            outliers.push("unreferenced (0 callers)");
          }
          if (missingCommonProps.length > 0) {
            outliers.push(`missing common prop: ${missingCommonProps.slice(0, 3).join(", ")}${missingCommonProps.length > 3 ? ` (+${missingCommonProps.length - 3})` : ""}`);
          }
          if (missingCommonImports.length > 0) {
            outliers.push(`missing common import: ${missingCommonImports.slice(0, 2).join(", ")}${missingCommonImports.length > 2 ? ` (+${missingCommonImports.length - 2})` : ""}`);
          }
          if (missingCommonImportedSymbols.length > 0) {
            outliers.push(`missing imported symbol: ${missingCommonImportedSymbols.slice(0, 3).join(", ")}${missingCommonImportedSymbols.length > 3 ? ` (+${missingCommonImportedSymbols.length - 3})` : ""}`);
          }
          if (missingCowiring.length > 0) {
            outliers.push(`not co-wired in: ${missingCowiring.slice(0, 2).join(", ")}${missingCowiring.length > 2 ? ` (+${missingCowiring.length - 2})` : ""}`);
          }
          return {
            path: p.path,
            symbol: p.symbol,
            line: p.line,
            prodCallers: p.prodCallers,
            testCallers: p.testCallers,
            importCount: p.importCount,
            cowiredCount: cowiredIn.length,
            missingCommonImports,
            missingCommonImportedSymbols,
            missingCommonProps,
            outliers,
          };
        });

        const outlierEntries = comparisonSiblings
          .filter(s => s.outliers.length > 0)
          .map(s => ({ path: s.path, symbol: s.symbol, reasons: s.outliers }));

        const sections: string[] = [`[refs: ${target} | view: compare]`];
        if (!cowiring.ready) {
          sections.push("Graph index warming in background; retry shortly for peer comparison.");
        } else if (comparisonSiblings.length === 0) {
          if (cowiring.interfaces.length > 0) {
            sections.push(`Interfaces: ${cowiring.interfaces.map(i => i.name).join(", ")}`);
          } else {
            sections.push("Interfaces: none");
          }
          sections.push("Peer Matrix: no sibling implementations found for target.");
        } else {
          if (cowiring.interfaces.length > 0) {
            sections.push(`Interfaces: ${cowiring.interfaces.map(i => i.name).join(", ")}`);
          } else if (cowiring.discoveryMode === "cowired-siblings") {
            sections.push(`Peer Family: co-wired siblings in ${cowiring.peerDirectory ?? "."}`);
          } else {
            sections.push("Interfaces: none");
          }
          if (commonProps.length > 0) {
            sections.push(`Common Props/Contracts: ${commonProps.slice(0, 10).join(", ")}${commonProps.length > 10 ? ` (+${commonProps.length - 10})` : ""}`);
          }
          if (commonImportedSymbols.length > 0) {
            sections.push(`Common Imported Symbols: ${commonImportedSymbols.slice(0, 10).join(", ")}${commonImportedSymbols.length > 10 ? ` (+${commonImportedSymbols.length - 10})` : ""}`);
          }
          sections.push(`Peer Matrix (${comparisonSiblings.length} sibling${comparisonSiblings.length === 1 ? "" : "s"}):`);
          const labelOf = (s: { path: string; symbol: string }) => s.symbol ? `${s.symbol} (${s.path})` : s.path;
          const colWidth = Math.min(48, Math.max(12, ...comparisonSiblings.map(s => labelOf(s).length)));
          sections.push(`  ${"Sibling".padEnd(colWidth)} | Prod | Test | Imports | Co-wired | Outliers`);
          sections.push(`  ${"-".repeat(colWidth)}-+------+------+---------+----------+---------`);
          for (const s of comparisonSiblings) {
            const lbl = labelOf(s).slice(0, colWidth).padEnd(colWidth);
            const prod = String(s.prodCallers).padStart(4);
            const test = String(s.testCallers).padStart(4);
            const imps = String(s.importCount).padStart(7);
            const cow = `${s.cowiredCount}/${totalCowiredFiles}`.padStart(8);
            const out = s.outliers.length > 0 ? s.outliers.join("; ") : "-";
            sections.push(`  ${lbl} | ${prod} | ${test} | ${imps} | ${cow} | ${out}`);
          }
          if (cowiring.cowiredFiles.length > 0) {
            sections.push(`Co-wired Peers (${cowiring.cowiredFiles.length} file${cowiring.cowiredFiles.length === 1 ? "" : "s"} referencing >=2 siblings):`);
            for (const cf of cowiring.cowiredFiles) {
              const lineTag = cf.lines.length > 0 ? ` · lines ${cf.lines.join(", ")}` : "";
              sections.push(`  - ${cf.path} (${cf.referencedSiblings} siblings: ${cf.siblings.join(", ")}${lineTag})`);
            }
          } else {
            sections.push("Co-wired Peers: none");
          }
        }

        const comparison = {
          ready: cowiring.ready,
          ...(cowiring.discoveryMode ? { discoveryMode: cowiring.discoveryMode } : {}),
          ...(cowiring.peerDirectory ? { peerDirectory: cowiring.peerDirectory } : {}),
          interfaces: cowiring.interfaces,
          siblings: comparisonSiblings,
          cowiredFiles: cowiring.cowiredFiles,
          commonImports,
          commonImportedSymbols,
          commonProps,
          outliers: outlierEntries,
        };
        const structuredContent = {
          ok: true,
          status: cowiring.ready ? ("success" as const) : ("warning" as const),
          target,
          comparison,
          complete: cowiring.ready && comparisonSiblings.length >= cowiring.siblings.length,
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: sections.join("\n") }],
          details: { target, view: "compare", complete: structuredContent.complete },
          structuredContent,
        };
      }

      const rawBridgeTo = typeof rawParams?.bridgeTo === "string" && rawParams.bridgeTo.trim()
        ? rawParams.bridgeTo.trim()
        : (typeof rawParams?.to === "string" ? rawParams.to.trim() : "");
      let bridgeTo = normalizeGraphTargetSpec(rawBridgeTo);
      if (bridgeTo && !pathExistsInWorkspace(bridgeTo, cwd)) {
        const resolvedBridge = await resolveBareOrFuzzyRefsTarget(bridgeTo, cwd, "default", signal);
        if (!resolvedBridge.notFound && !resolvedBridge.ambiguous && resolvedBridge.resolved) {
          bridgeTo = resolvedBridge.resolved;
        }
      }
      const expectExpr = typeof rawParams?.expect === "string" && rawParams.expect.trim() ? rawParams.expect.trim() : undefined;
      const runtimeOnly = rawParams?.runtimeOnly === true;
      const cycles = rawParams?.cycles === true || Boolean(expectExpr && /\bcycles?\b/i.test(expectExpr));
      const isDirPath = (raw: string): boolean => {
        if (!raw) return false;
        try {
          const p = resolve(cwd, expandTilde(raw));
          return existsSync(p) && statSync(p).isDirectory();
        } catch {
          return false;
        }
      };
      const targetIsDir = isDirPath(target);
      const toIsDir = isDirPath(bridgeTo);
      // Wave 3A Superpower #1: 1-Screen Subsystem Architecture Topology on Directory Targets (`refs("frontend/src/workbench")`)
      if (targetIsDir && !bridgeTo && !cycles && !expectExpr && rawView !== "flat") {
        const topo = await buildDirTopologyReport({ target, cwd, limit, signal });
        const structuredContent = {
          ok: topo.ok,
          status: topo.ok ? ("success" as const) : ("warning" as const),
          target,
          topology: topo,
          complete: topo.complete,
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: topo.text }],
          details: { target, mode: "dir_topology", complete: topo.complete },
          structuredContent,
        };
      }
      const useReach = cycles || targetIsDir || toIsDir || (Boolean(bridgeTo) && runtimeOnly);
      const hasExplicitInclude = Array.isArray(rawParams?.include) && rawParams.include.length > 0;
      const vaultTargetCanonical = (() => {
        if (targetIsDir || bridgeTo || useReach) return undefined;
        const rawFile = target.split("::")[0]?.replace(/#.*$/, "").trim() ?? "";
        if (!rawFile || !isVaultDocPath(rawFile)) return undefined;
        try {
          const abs = resolve(cwd, expandTilde(rawFile));
          if (existsSync(abs) && statSync(abs).isFile()) return canonicalExistingPath(abs);
        } catch {}
        return undefined;
      })();
      const isVaultDocTarget = Boolean(vaultTargetCanonical);
      const baseInclude = (bridgeTo || useReach) && !hasExplicitInclude
        ? []
        : isVaultDocTarget && !hasExplicitInclude
          ? (["docs"] as Array<"imports" | "callers" | "docs" | "coupled">)
          : normalizeIncludes(rawParams?.include);
      const needsCallersForExpect = Boolean(expectExpr && /\bcallers?\b/i.test(expectExpr));
      const include = needsCallersForExpect && !baseInclude.includes("callers")
        ? [...baseInclude, "callers" as const]
        : baseInclude;
      const autoStateTarget = isAutoStateTarget(target, cwd);
      const parsedTarget = parseTargetSpec(target);
      const hasSymbolTarget = !isVaultDocTarget && !autoStateTarget && Boolean(parsedTarget.symbol);

      // Auto-route data/DB/lock/storage/env/@contract targets to shared-state map in default view
      if (
        (viewOmitted || (rawView === "default" && (AUTO_STATE_CONTRACT_RE.test(target.trim()) || (AUTO_STATE_HTTP_ROUTE_RE.test(target.trim()) && !pathExistsInWorkspace(target.trim(), cwd)))))
        && !hasExplicitInclude
        && !cycles
        && !bridgeTo
        && !targetIsDir
        && !isVaultDocTarget
        && !hasSymbolTarget
        && autoStateTarget
      ) {
        const includeExternalRepos = Boolean(mergedParams?.includeExternalRepos ?? rawParams?.includeExternalRepos);
        const stateRes = await buildStateMap(target, { cwd, limit, signal, includeExternalRepos });
        const structuredContent = {
          ok: stateRes.ok,
          status: !stateRes.ok ? ("error" as const) : (stateRes.complete ? ("success" as const) : ("warning" as const)),
          target,
          state: stateRes,
          complete: stateRes.ok && stateRes.complete,
          ...(stateRes.error ? { error: stateRes.error } : {}),
        };
        recordLastStructuredResult("refs", rawParams, structuredContent);
        return {
          content: [{ type: "text" as const, text: stateRes.text }],
          ...(stateRes.ok ? {} : { isError: true }),
          details: { target, view: "state", autoState: true, complete: stateRes.ok && stateRes.complete },
          structuredContent,
        };
      }

      const shouldAutoEnrichNeighborhood = rawView === "default"
        && !cycles
        && !bridgeTo
        && !targetIsDir
        && !isVaultDocTarget
        && !hasExplicitInclude
        && hasSymbolTarget;

      const tasks: Promise<void>[] = [];
      let importsRes: GraphImportsResult | undefined;
      let callersRes: GraphCallersResult | undefined;
      let docsRes: GraphDocsResult | undefined;
      let coupledRes: GraphCoupledResult | undefined;
      let bridgeRes: GraphBridgeResult | undefined;
      let reachRes: GraphReachResult | undefined;
      let vaultRes: MarkdownVaultContext | undefined;
      let neighborhoodRes: CausalNeighborhoodResult | undefined;

      const callersPromise = include.includes("callers")
        ? graphCallers(target, { cwd, limit, runtimeOnly, signal }).then(r => { callersRes = r; return r; })
        : undefined;
      if (callersPromise) {
        tasks.push(callersPromise.then(() => undefined));
      }

      if (shouldAutoEnrichNeighborhood) {
        const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
        const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
        const sessionId = resolveSeenSessionId(ctx);
        const branchEntries = ctx?.sessionManager?.getBranch?.();
        tasks.push(
          buildCausalNeighborhood({
            cwd,
            target,
            limit: Math.min(limit, 5),
            sessionId,
            branchEntries,
            signal,
            inCodemode,
            ...(callersPromise ? { callersPromise } : {}),
          }).then(nb => { neighborhoodRes = nb; }).catch(() => undefined),
        );
      }

      if (vaultTargetCanonical) {
        const vaultRoot = detectProjectRoot(vaultTargetCanonical).root;
        tasks.push(
          resolveMarkdownVaultContext({
            cwd,
            canonicalPath: vaultTargetCanonical,
            projectRoot: vaultRoot,
            signal,
          }).then(v => { vaultRes = v; }),
        );
      }
      if (include.includes("imports")) {
        tasks.push(graphImports(target, { cwd, limit, runtimeOnly, signal }).then(r => { importsRes = r; }));
      }
      if (include.includes("docs")) {
        tasks.push(graphDocs(target, { cwd, limit, signal }).then(r => { docsRes = r; }));
      }
      if (include.includes("coupled")) {
        tasks.push(graphCoupled(target, { cwd, limit, signal }).then(r => { coupledRes = r; }));
      } else if (!hasExplicitInclude && !bridgeTo && !useReach && !isVaultDocTarget) {
        tasks.push((async () => {
          const kinds: Array<"ffi_wire" | "go_impl" | "codegen_twin"> = [];
          if (hasSymbolTarget && await symbolHasFfiWireSignal(target, { cwd, signal })) {
            kinds.push("ffi_wire", "codegen_twin");
          }
          if (targetHasGoInterface(target, { cwd })) {
            kinds.push("go_impl");
          }
          if (kinds.length > 0) {
            const autoCoupled = await graphCoupled(target, { cwd, kind: kinds, limit, signal });
            if (autoCoupled.ok && autoCoupled.items.length > 0) {
              coupledRes = autoCoupled;
            }
          }
        })());
      }
      if (useReach) {
        tasks.push(
          graphReach(target, {
            to: bridgeTo || undefined,
            runtimeOnly,
            cycles,
            cwd,
            limit,
            maxPaths: 5,
            maxDepth: 6,
            signal,
          }).then(r => { reachRes = r; }),
        );
      } else if (bridgeTo) {
        tasks.push(graphBridge(target, bridgeTo, { cwd, maxPaths: 3, maxDepth: 6, signal }).then(r => { bridgeRes = r; }));
      }
      await Promise.all(tasks);
      // Stage 2A: Native AST Call / JSX Shape Clustering (zero-nerf: silent text for 1-4 callers,
      // crisp 3-5 line Shape Summary for >=5 callers, full `sites[]` & `shapes[]` in structuredContent!)
      interface EnrichedAstSite {
        path: string;
        hash: string;
        line: number;
        endLine: number;
        startByte: number;
        endByte: number;
        kind: "call" | "jsx" | "callback" | "reference";
        shape: string;
        args: Array<{ text: string; startByte: number; endByte: number; isSpread: boolean; isObjectLiteral?: boolean; keys?: string[]; kwarg?: string }>;
        hasSpread: boolean;
        isCallback: boolean;
        isResidue: boolean;
        isTest: boolean;
        callText: string;
      }
      let astSites: EnrichedAstSite[] = [];
      let astShapes: PiNavAstShapeCluster[] = [];
      if (
        hasSymbolTarget
        && parsedTarget.symbol
        && callersRes?.ok
        && callersRes.items.length > 0
        && !signal?.aborted
      ) {
        try {
          const uniqueCallerFiles = new Map<string, { abs: string; display: string }>();
          const allCallerRefs = [
            ...callersRes.items,
            ...(callersRes.overflowItems ?? []),
          ];
          for (const item of allCallerRefs) {
            if (uniqueCallerFiles.size >= 80) break;
            if (!item.path) continue;
            try {
              const abs = canonicalExistingPath(resolve(cwd, expandTilde(item.path)));
              if (!uniqueCallerFiles.has(abs)) {
                uniqueCallerFiles.set(abs, { abs, display: item.path });
              }
            } catch {}
          }
          if (uniqueCallerFiles.size > 0) {
            const shapeRoot = resolveEffectiveProjectRoot(cwd, [...uniqueCallerFiles.keys()][0]!);
            const shapeFilesInput = [...uniqueCallerFiles.values()].map(f => {
              let localNames: string[] | undefined;
              try {
                const aliases = extractImportAliasesForSymbol(readFileSync(f.abs, "utf8"), parsedTarget.symbol!);
                if (aliases.length > 0) localNames = aliases;
              } catch {}
              return { path: f.abs, display: f.display, ...(localNames ? { localNames } : {}) };
            });
            const shapesRes = await astShapesWithPiNav({
              root: shapeRoot,
              symbol: parsedTarget.symbol,
              files: shapeFilesInput,
              signal,
            });
            if (shapesRes?.ok && Array.isArray(shapesRes.sites) && shapesRes.sites.length > 0) {
              const hashByDisplay = new Map<string, string>();
              for (const f of uniqueCallerFiles.values()) {
                try {
                  const raw = readFileSync(f.abs, "utf8");
                  const norm = normalizeToLF(stripBom(raw).text);
                  const tag = computeTag(norm);
                  hashByDisplay.set(f.display, tag);
                  const matchedSiteLines = shapesRes.sites
                    .filter(s => s.path === f.display)
                    .map(s => s.line);
                  if (matchedSiteLines.length > 0) {
                    snapshots.record(f.abs, norm, matchedSiteLines);
                  }
                } catch {}
              }
              astSites = shapesRes.sites.map(s => ({
                path: s.path,
                hash: hashByDisplay.get(s.path) ?? "",
                line: s.line,
                endLine: s.endLine,
                startByte: s.startByte,
                endByte: s.endByte,
                kind: s.kind,
                shape: s.shape,
                args: s.args,
                hasSpread: s.hasSpread,
                isCallback: s.isCallback,
                isResidue: s.isResidue,
                isTest: isTestLikePath(s.path),
                callText: s.callText,
              }));
              astShapes = shapesRes.shapes ?? [];
            }
          }
        } catch {
          // Best-effort shape clustering never degrades refs results.
        }
      }
      let negativeProof: NegativeProofResult | undefined;
      let sameFileCallers: Array<{ line: number; preview: string }> = [];
      let textMentionsOutsideAst: TextMentionsOutsideAstResult | undefined;
      let unionFootprint: UnionFootprintResult | undefined;
      let resolvedTargetCanonForExtras: string | undefined;
      if (!isVaultDocTarget && !targetIsDir && !bridgeTo && !useReach) {
        const rawFilePart = parsedTarget.filePart;
        for (const candidate of [rawFilePart, callersRes?.path ?? "", importsRes?.path ?? ""]) {
          if (!candidate) continue;
          try {
            const abs = resolve(cwd, expandTilde(candidate));
            if (existsSync(abs) && statSync(abs).isFile()) {
              resolvedTargetCanonForExtras = canonicalExistingPath(abs);
              break;
            }
          } catch {}
        }
      }
      if (hasSymbolTarget && parsedTarget.symbol && !isVaultDocTarget && !targetIsDir && !signal?.aborted) {
        const extraRoot = resolvedTargetCanonForExtras
          ? resolveEffectiveProjectRoot(cwd, resolvedTargetCanonForExtras)
          : detectProjectRoot(cwd).root;
        const extraTasks: Array<Promise<void>> = [];
        if (callersRes?.ok && parsedTarget.symbol.length >= 3) {
          const allCallerRefs = [...callersRes.items, ...(callersRes.overflowItems ?? [])];
          extraTasks.push(
            countTextMentionsOutsideAst({
              projectRoot: extraRoot,
              cwd,
              targetCanon: resolvedTargetCanonForExtras,
              symbol: parsedTarget.symbol,
              callerItems: allCallerRefs,
              astSites,
              signal,
            }).then(res => { textMentionsOutsideAst = res; }).catch(() => {}),
          );
        }
        if (resolvedTargetCanonForExtras && /\.(?:[cm]?[jt]sx?)$/i.test(resolvedTargetCanonForExtras)) {
          try {
            const st = statSync(resolvedTargetCanonForExtras);
            if (st.size <= 256 * 1024) {
              const src = readFileSync(resolvedTargetCanonForExtras, "utf8");
              const unionMembers = extractUnionOrEnumStringLiterals(src, parsedTarget.symbol);
              if (unionMembers.length >= 2) {
                extraTasks.push(
                  scanUnionLiteralFootprint({
                    projectRoot: extraRoot,
                    cwd,
                    targetCanon: resolvedTargetCanonForExtras,
                    symbol: parsedTarget.symbol,
                    members: unionMembers,
                    signal,
                  }).then(res => { unionFootprint = res; }).catch(() => {}),
                );
              }
            }
          } catch {}
        }
        if (extraTasks.length > 0) await Promise.all(extraTasks);
      }
      if (callersRes && callersRes.ok && (hasSymbolTarget || callersRes.items.length === 0) && !isVaultDocTarget && !targetIsDir) {
        const rawFilePart = target.split("::")[0]?.replace(/:[A-Za-z_$][A-Za-z0-9_$.]*$/, "").trim() ?? "";
        let targetCanon: string | undefined;
        for (const candidate of [rawFilePart, callersRes.path ?? ""]) {
          if (!candidate) continue;
          try {
            const abs = resolve(cwd, expandTilde(candidate));
            if (existsSync(abs) && statSync(abs).isFile()) {
              targetCanon = canonicalExistingPath(abs);
              break;
            }
          } catch {}
        }
        if (targetCanon) {
          const proofRoot = resolveEffectiveProjectRoot(cwd, targetCanon);
          if (callersRes.symbol) {
            sameFileCallers = await findSameFileSymbolCallers(targetCanon, callersRes.symbol, { projectRoot: proofRoot, signal });
            if (sameFileCallers.length > 0) {
              callersRes = { ...callersRes, sameFileCallers };
            }
          }
          if (callersRes.items.length === 0) {
            negativeProof = await verifyZeroCallersWithCanary({
              target,
              canonicalPath: targetCanon,
              projectRoot: proofRoot,
              displayBase: cwd,
              symbol: callersRes.symbol,
              capped: callersRes.capped,
              complete: callersRes.complete,
              completeness: callersRes.completeness,
              signal,
            });
            callersRes.negativeProof = negativeProof as unknown as Record<string, unknown>;
          }
        }
      }
      const headerFlags = [
        ...(runtimeOnly ? ["runtimeOnly"] : []),
        ...(cycles ? ["cycles"] : []),
      ];
      const flagSuffix = headerFlags.length > 0 ? ` | ${headerFlags.join(", ")}` : "";
      const sections: string[] = [
        ...(targetResolveNote ? [targetResolveNote] : []),
        `[refs: ${target}${bridgeTo ? ` → ${bridgeTo}` : ""}${flagSuffix}]`,
      ];
      if (vaultRes) {
        if (vaultRes.supersededBy.length > 0) {
          sections.push(`[SUPERSEDED BY ${vaultRes.supersededBy.join(", ")}]`);
        } else if (vaultRes.status) {
          sections.push(`[STATUS: ${vaultRes.status}]`);
        }
        if (vaultRes.referencedByDetails.length > 0) {
          const cappedRefs = vaultRes.referencedByDetails.slice(0, limit);
          sections.push(`Referenced By (${cappedRefs.length}/${vaultRes.referencedByDetails.length}):`);
          for (const item of cappedRefs) {
            sections.push(`  - ${item.displayPath}:${item.line} (${item.kind} · ${item.matchedBy})`);
          }
        } else {
          sections.push("Referenced By: none");
        }
        if (vaultRes.outgoingDocs.length > 0) {
          const cappedOut = vaultRes.outgoingDocs.slice(0, limit);
          sections.push(`Outgoing Docs (${cappedOut.length}/${vaultRes.outgoingDocs.length}):`);
          for (const d of cappedOut) sections.push(`  - ${d}`);
        }
        if (vaultRes.imports.length > 0) {
          const cappedCode = vaultRes.imports.slice(0, limit);
          sections.push(`Linked Code (${cappedCode.length}/${vaultRes.imports.length}):`);
          for (const c of cappedCode) sections.push(`  - ${c}`);
        }
        if (vaultRes.brokenCodeRefs.length > 0) {
          sections.push(`[broken code refs: ${vaultRes.brokenCodeRefs.slice(0, limit).join(", ")}]`);
        }
        if (vaultRes.historicalCodeRefs.length > 0) {
          sections.push(`[historical code refs (superseded doc — do not rewrite history): ${vaultRes.historicalCodeRefs.slice(0, limit).join(", ")}]`);
        }
      }
      if (importsRes) {
        const visibleItems = importsRes.items.filter(item => item.symbol !== "_");
        if (!importsRes.ok) {
          sections.push(`Imports: unavailable (${importsRes.error ?? "error"})`);
        } else if (visibleItems.length === 0) {
          sections.push("Imports: none");
        } else {
          // Group Imports 1 line per target file: `path (@ L16): symA, symB, ...`
          const grouped = new Map<string, { path: string; lines: number[]; symbols: string[] }>();
          for (const item of visibleItems) {
            let entry = grouped.get(item.path);
            if (!entry) {
              entry = { path: item.path, lines: [], symbols: [] };
              grouped.set(item.path, entry);
            }
            if (item.line && !entry.lines.includes(item.line)) entry.lines.push(item.line);
            if (item.symbol && item.symbol !== "_" && !entry.symbols.includes(item.symbol)) entry.symbols.push(item.symbol);
          }
          sections.push(`Imports (${visibleItems.length}/${importsRes.total}):`);
          for (const group of grouped.values()) {
            const lineTag = group.lines.length > 0 ? ` (@ L${group.lines.join(",")})` : "";
            const symTag = group.symbols.length > 0 ? `: ${group.symbols.join(", ")}` : "";
            sections.push(`  - ${group.path}${lineTag}${symTag}`);
          }
        }
      }
      if (callersRes) {
        const scanMeta = callersRes.scanned !== undefined
          ? ` · scanned ${callersRes.scanned}${callersRes.capped ? ", capped" : ""}`
          : callersRes.capped
            ? " · capped"
            : "";
        if (!callersRes.ok) {
          sections.push(`Callers: unavailable (${callersRes.error ?? "error"})`);
        } else if (callersRes.items.length === 0) {
          if (sameFileCallers.length > 0) {
            const lineSummary = sameFileCallers.slice(0, 8).map(c => `L${c.line}`).join(", ");
            const more = sameFileCallers.length > 8 ? ` (+${sameFileCallers.length - 8} more)` : "";
            sections.push(`External callers: none${scanMeta} · Same-file callers (${sameFileCallers.length}): ${lineSummary}${more}`);
            for (const c of sameFileCallers.slice(0, 5)) {
              sections.push(`  - ${callersRes.path ?? parsedTarget.filePart}:${c.line} — ${c.preview}`);
            }
          } else if (negativeProof && !negativeProof.verified) {
            sections.push(`Callers: ${UNPROVEN_NEGATIVE_BADGE}${negativeProof.reason ? ` (${negativeProof.reason})` : ""}${scanMeta}`);
          } else if (negativeProof?.verified) {
            sections.push(`Callers: none${scanMeta} [verified: planted_canary]`);
          } else {
            sections.push(`Callers: none${scanMeta}`);
          }
          if (textMentionsOutsideAst !== undefined) {
            if (textMentionsOutsideAst.count === 0) {
              sections.push("  Text/comment mentions outside AST: 0");
            } else {
              const sampleStr = textMentionsOutsideAst.samples.map(s => `${s.path}:${s.line}`).join(", ");
              const moreStr = textMentionsOutsideAst.count > textMentionsOutsideAst.samples.length
                ? `, +${textMentionsOutsideAst.count - textMentionsOutsideAst.samples.length} more`
                : "";
              sections.push(`  Text/comment mentions outside AST: ${textMentionsOutsideAst.count} (${sampleStr}${moreStr})`);
            }
            if (textMentionsOutsideAst.memberCallSites.length > 0) {
              const mMore = textMentionsOutsideAst.totalMemberCallSites > textMentionsOutsideAst.memberCallSites.length
                ? ` (+${textMentionsOutsideAst.totalMemberCallSites - textMentionsOutsideAst.memberCallSites.length} more)`
                : "";
              sections.push(`  Member / delegated prod call sites (${textMentionsOutsideAst.totalMemberCallSites})${mMore}:`);
              for (const mc of textMentionsOutsideAst.memberCallSites) {
                sections.push(`    - ${mc.path}:${mc.line} — ${mc.preview}`);
              }
            }
          }
        } else {
          const includeTestsParam = typeof rawParams?.includeTests === "boolean" ? rawParams.includeTests : undefined;
          const prodItems = callersRes.items.filter(c => !isTestLikePath(c.path) && !isScriptOrBenchPath(c.path));
          const scriptItems = callersRes.items.filter(c => !isTestLikePath(c.path) && isScriptOrBenchPath(c.path));
          const testItems = includeTestsParam === false ? [] : callersRes.items.filter(c => isTestLikePath(c.path));
          const orderedItems = [...prodItems, ...scriptItems, ...testItems];
          callersRes = { ...callersRes, items: orderedItems };
          const memberProdCount = textMentionsOutsideAst?.totalMemberCallSites ?? 0;
          const hasUnindexedSameOrMemberProd = prodItems.length === 0 && (sameFileCallers.length > 0 || memberProdCount > 0);
          const sameFileTag = prodItems.length > 0 && sameFileCallers.length > 0 ? ` + ${sameFileCallers.length} same-file` : "";
          const exhaustiveBadge = callersRes.complete && !callersRes.capped && orderedItems.length >= callersRes.total
            ? hasUnindexedSameOrMemberProd
              ? ` [0 direct-import prod callers · ${sameFileCallers.length} same-file + ${memberProdCount} member/delegated site(s) below]`
              : ` [EXHAUSTIVE · ${prodItems.length}/${prodItems.length} prod callers${sameFileTag}]`
            : ` [TRUNCATED · showing ${orderedItems.length}/${callersRes.total}]`;
          const scriptTag = scriptItems.length > 0 ? `, ${scriptItems.length} script/bench` : "";
          sections.push(`Callers (${orderedItems.length}/${callersRes.total} · ${prodItems.length} prod${scriptTag}, ${testItems.length} test${scanMeta}):${exhaustiveBadge}`);
          if (sameFileCallers.length > 0) {
            const lineSummary = sameFileCallers.slice(0, 8).map(c => `L${c.line}`).join(", ");
            const more = sameFileCallers.length > 8 ? ` (+${sameFileCallers.length - 8} more)` : "";
            sections.push(`  Same-file callers (${sameFileCallers.length}): ${lineSummary}${more}`);
            for (const c of sameFileCallers.slice(0, prodItems.length === 0 ? 5 : 4)) {
              sections.push(`    - ${callersRes.path ?? parsedTarget.filePart}:${c.line} — ${c.preview}`);
            }
          }
          if (textMentionsOutsideAst !== undefined) {
            if (textMentionsOutsideAst.count === 0) {
              sections.push("  Text/comment mentions outside AST: 0");
            } else {
              const sampleStr = textMentionsOutsideAst.samples.map(s => `${s.path}:${s.line}`).join(", ");
              const moreStr = textMentionsOutsideAst.count > textMentionsOutsideAst.samples.length
                ? `, +${textMentionsOutsideAst.count - textMentionsOutsideAst.samples.length} more`
                : "";
              sections.push(`  Text/comment mentions outside AST: ${textMentionsOutsideAst.count} (${sampleStr}${moreStr})`);
            }
            if (prodItems.length === 0 && textMentionsOutsideAst.memberCallSites.length > 0) {
              const mMore = textMentionsOutsideAst.totalMemberCallSites > textMentionsOutsideAst.memberCallSites.length
                ? ` (+${textMentionsOutsideAst.totalMemberCallSites - textMentionsOutsideAst.memberCallSites.length} more)`
                : "";
              sections.push(`  Member / delegated prod call sites (${textMentionsOutsideAst.totalMemberCallSites})${mMore}:`);
              for (const mc of textMentionsOutsideAst.memberCallSites) {
                sections.push(`    - ${mc.path}:${mc.line} — ${mc.preview}`);
              }
            }
          }
          // Zero-Nerf Rule: ONLY print crisp 3-5 line Shape Summary when >= 5 callers/sites exist
          // (1-4 caller results stay 100% compact with zero extra text bloat!).
          const totalShapeSites = astSites.length;
          if ((totalShapeSites >= 5 || callersRes.total >= 5) && astShapes.length > 0) {
            const normalShapes = astShapes.filter(s => !s.isResidue);
            const residueShape = astShapes.find(s => s.isResidue);
            const shapeSummaryParts: string[] = [];
            if (normalShapes.length > 0) shapeSummaryParts.push(`${normalShapes.length} shape${normalShapes.length === 1 ? "" : "s"}`);
            if (residueShape) shapeSummaryParts.push(`${residueShape.count} residue`);
            sections.push(`Call Shapes (${totalShapeSites} sites · ${shapeSummaryParts.join(", ")}):`);
            for (const sh of normalShapes.slice(0, 4)) {
              const keySuffix = Array.isArray(sh.commonKeys) && sh.commonKeys.length > 0
                ? ` [common keys: ${sh.commonKeys.join(", ")}]`
                : "";
              sections.push(`  · ${sh.id} (${sh.count}×): ${sh.signature}${keySuffix}`);
            }
            if (normalShapes.length > 4) {
              sections.push(`  · (+${normalShapes.length - 4} more shape class${normalShapes.length - 4 === 1 ? "" : "es"})`);
            }
            if (residueShape) {
              const locs = residueShape.sampleLocations.slice(0, 4).join(", ");
              sections.push(`  · Residue (${residueShape.count}×): ${residueShape.signature}${locs ? ` [${locs}]` : ""}`);
            }
          }
          const nbCallerPaths = new Set(
            (neighborhoodRes?.ok ? (neighborhoodRes.callers ?? []) : []).map(c => c.path),
          );
          const nonProdCount = scriptItems.length + testItems.length;
          const collapseNonProd = includeTestsParam !== true && rawView !== "flat" && prodItems.length > 0 && nonProdCount > 3;
          if (prodItems.length > 0) {
            const unshownProd = nbCallerPaths.size > 0
              ? prodItems.filter(c => !nbCallerPaths.has(c.path))
              : prodItems;
            const shownInNbProd = prodItems.length - unshownProd.length;
            for (const item of unshownProd) {
              sections.push(`  - ${item.path}:${item.line}${item.symbol ? ` (${item.symbol})` : ""} — ${item.preview}`);
            }
            if (shownInNbProd > 0) {
              sections.push(`  (${shownInNbProd} prod caller${shownInNbProd === 1 ? "" : "s"} shown edit-ready in Causal Neighborhood below)`);
            }
          }
          if (collapseNonProd) {
            const parts: string[] = [];
            if (scriptItems.length > 0) parts.push(`${scriptItems.length} script/bench`);
            if (testItems.length > 0) parts.push(`${testItems.length} test`);
            const moreNote = callersRes.total > orderedItems.length
              ? ` (+${callersRes.total - orderedItems.length} more beyond limit)`
              : "";
            sections.push(`  + ${parts.join(", ")} callers${moreNote}`);
          } else {
            const nonProdItems = [...scriptItems, ...testItems];
            for (const item of nonProdItems) {
              sections.push(`  - ${item.path}:${item.line}${item.symbol ? ` (${item.symbol})` : ""} — ${item.preview}`);
            }
          }
          if (callersRes.total > orderedItems.length && callersRes.overflowItems && callersRes.overflowItems.length > 0) {
            const remainingCount = callersRes.total - orderedItems.length;
            const overflowShown = callersRes.overflowItems.slice(0, 30);
            const compactTail = overflowShown.map(c => `${c.path}:${c.line}`).join(", ");
            const extraAfterOverflow = remainingCount > overflowShown.length
              ? ` (+${remainingCount - overflowShown.length} more)`
              : "";
            sections.push(`  Overflow callers (${remainingCount}): ${compactTail}${extraAfterOverflow}`);
          }
        }
      }
      if (unionFootprint && unionFootprint.members.length >= 2) {
        const nonDefCo = unionFootprint.coOccurringFiles.filter(f => !f.isDefinition);
        const memberPreview = unionFootprint.members.map(m => `'${m}'`).join(" | ");
        sections.push(`Union Literal Footprint (${unionFootprint.symbol} = ${memberPreview} · ${nonDefCo.length} co-occurring file${nonDefCo.length === 1 ? "" : "s"}):`);
        for (const f of nonDefCo.slice(0, 12)) {
          const lineStr = f.lines.slice(0, 4).map(l => `L${l}`).join(", ");
          const memStr = f.members.map(m => `'${m}'`).join(", ");
          const testTag = f.isTest ? " [test]" : "";
          sections.push(`  - ${f.path}${testTag} (${f.members.length}/${unionFootprint.members.length}: ${memStr}${lineStr ? ` · ${lineStr}` : ""})`);
        }
        if (nonDefCo.length > 12) {
          sections.push(`  - (+${nonDefCo.length - 12} more co-occurring file(s))`);
        }
        if (unionFootprint.singleMemberFileCount > 0) {
          sections.push(`  (+${unionFootprint.singleMemberFileCount} file(s) with 1 member only — omitted to preserve >=95% signal)`);
        }
      }
      // Wave E1: Neutral Factual Boundary & Side-Effect Inventory on default refs (NEVER emits "safe to delete")
      const emittedBoundaryLines = new Set<string>();
      let monolithOwnership: MonolithOwnershipReport | undefined;
      if (!isVaultDocTarget && !targetIsDir && !bridgeTo && !useReach && !signal?.aborted) {
        const rawFilePart = parsedTarget.filePart;
        const symPart = parsedTarget.symbol;
        let targetCanon: string | undefined;
        for (const candidate of [rawFilePart, callersRes?.path ?? "", importsRes?.path ?? ""]) {
          if (!candidate) continue;
          try {
            const abs = resolve(cwd, expandTilde(candidate));
            if (existsSync(abs) && statSync(abs).isFile()) {
              targetCanon = canonicalExistingPath(abs);
              break;
            }
          } catch {}
        }
        if (targetCanon) {
          try {
            const st = statSync(targetCanon);
            if (st.size <= 512 * 1024) {
              const src = readFileSync(targetCanon, "utf8");
              const bRoot = resolveEffectiveProjectRoot(cwd, targetCanon);
              const prodCount = callersRes?.ok
                ? callersRes.items.filter(c => !isTestLikePath(c.path)).length
                : undefined;
              const testCount = callersRes?.ok
                ? callersRes.items.filter(c => isTestLikePath(c.path)).length
                : undefined;
              const inv = await buildFactualBoundaryInventory({
                cwd,
                canonicalPath: targetCanon,
                projectRoot: bRoot,
                symbolHint: symPart,
                sourceText: src,
                callerCount: prodCount,
                testCallerCount: testCount,
                negativeVerified: negativeProof?.verified,
                includeGitPins: true,
                signal,
              });
              for (const line of inv.lines) {
                sections.push(line);
                emittedBoundaryLines.add(line);
              }
              try {
                const whyRes = queryHumanWhyArcs({
                  cwd,
                  path: targetCanon,
                  symbol: symPart,
                  limit: 2,
                });
                for (const line of whyRes.lines) sections.push(line);
              } catch {}
              try {
                if (rawView !== "flat") {
                  const relDisp = relative(cwd, targetCanon) || basename(targetCanon);
                  monolithOwnership = analyzeMonolithOwnershipIslands({
                    path: relDisp,
                    rawText: src,
                    symbol: symPart,
                  });
                }
              } catch {}
            }
          } catch {}
        }
      }
      if (docsRes && !vaultRes) {
        if (!docsRes.ok) {
          sections.push(`Docs: unavailable (${docsRes.error ?? "error"})`);
        } else if (docsRes.items.length === 0) {
          sections.push("Docs: none");
        } else {
          sections.push(`Docs (${docsRes.items.length}/${docsRes.total}):`);
          for (const item of docsRes.items) {
            sections.push(`  - [${item.authorityRole}] ${item.selector} (L${item.line}, ${item.linkKind})`);
          }
        }
      }
      if (coupledRes) {
        if (!coupledRes.ok) {
          sections.push(`Coupled: unavailable (${coupledRes.error ?? "error"})`);
        } else if (coupledRes.items.length === 0) {
          sections.push("Coupled: none");
        } else {
          sections.push(`Coupled (${coupledRes.items.length}/${coupledRes.total}):`);
          for (const item of coupledRes.items) {
            const loc = item.line ? `:${item.line}` : "";
            const sym = item.symbol ? ` (${item.symbol})` : "";
            sections.push(`  - [${item.kind}] ${item.path}${loc}${sym} — ${item.evidence}`);
          }
        }
      }
      if (bridgeRes) {
        if (!bridgeRes.ok) {
          sections.push(`Bridge: unavailable (${bridgeRes.error ?? "error"})`);
        } else if (bridgeRes.paths.length === 0) {
          sections.push(`Bridge (${bridgeRes.from} → ${bridgeRes.to}): no path within maxDepth`);
        } else {
          sections.push(`Bridge (${bridgeRes.paths.length} path${bridgeRes.paths.length === 1 ? "" : "s"}): [SELECTED · verified causal bridge]`);
          for (const path of bridgeRes.paths) {
            const chain = path.nodes.map(n => {
              const loc = n.line ? `:${n.line}` : "";
              const sym = n.symbol ? ` (${n.symbol})` : "";
              const adr = n.adr ? ` [ADR: ${n.adr}]` : "";
              return `${n.path}${loc}${sym}${adr}`;
            }).join(" → ");
            sections.push(`  - (${path.hops} hops) ${chain}`);
          }
        }
      }
      if (reachRes) {
        if (!reachRes.ok) {
          sections.push(`Reach: unavailable (${reachRes.error ?? "error"})`);
        } else if (!reachRes.ready) {
          sections.push("Reach: graph index warming in background; retry shortly.");
        } else {
          const scopeTag = reachRes.runtimeOnly ? "runtime-only" : "all edges";
          if (reachRes.to) {
            if (reachRes.paths.length === 0) {
              sections.push(`Reach (${reachRes.from} → ${reachRes.to} · ${scopeTag}): unreachable (0 paths within maxDepth)`);
            } else {
              sections.push(`Reach (${reachRes.from} → ${reachRes.to} · ${scopeTag}): ${reachRes.paths.length} path${reachRes.paths.length === 1 ? "" : "s"}`);
              for (const p of reachRes.paths) {
                const chain = p.nodes.map(n => {
                  const loc = n.line ? `:${n.line}` : "";
                  const kindTag = n.edgeKind && n.edgeKind !== "start" ? ` [${n.edgeKind}]` : "";
                  return `${n.path}${loc}${kindTag}`;
                }).join(" → ");
                sections.push(`  - (${p.hops} hops) ${chain}`);
              }
            }
          } else {
            sections.push(`Reach (${reachRes.from} · ${scopeTag}): ${reachRes.totalReachable} reachable file${reachRes.totalReachable === 1 ? "" : "s"}`);
            for (const rf of reachRes.reachableFiles.slice(0, limit)) {
              sections.push(`  - [${rf.hops}h] ${rf.path} (via ${rf.via}:${rf.line} · ${rf.edgeKind})`);
            }
          }
          if (cycles) {
            if (reachRes.cycles.length === 0) {
              sections.push(`Cycles (${scopeTag}): none`);
            } else {
              sections.push(`Cycles (${reachRes.cycles.length} SCC${reachRes.cycles.length === 1 ? "" : "s"} · ${scopeTag}):`);
              for (const cyc of reachRes.cycles) {
                const cuts = cyc.cutPoints.map(cp => `${cp.path} [${cp.reason}, in=${cp.inScc}/out=${cp.outScc}]`).join(", ");
                const wit = cyc.witness.length > 0 ? cyc.witness.join(" → ") : cyc.files.join(", ");
                sections.push(`  - SCC(${cyc.size} files${cyc.spansFromTo ? ", spans from→to" : ""}): ${wit}`);
                if (cuts) sections.push(`    cut-points: ${cuts}`);
              }
            }
          }
        }
      }

      if (neighborhoodRes?.ok && neighborhoodRes.text) {
        const hasTopBoundary = [...emittedBoundaryLines].some(l => l.startsWith("[Boundary:"));
        const hasTopCallers = Boolean(callersRes && callersRes.ok && callersRes.items.length > 0);
        const strippedNb = neighborhoodRes.text
          .replace(/^\[refs:[^\n]*\]\n+/, "")
          .split("\n")
          .filter(line => {
            if (emittedBoundaryLines.has(line)) return false;
            if (hasTopBoundary && line.startsWith("[Boundary:")) return false;
            if (hasTopCallers && /^Callers \((?:\d+\/\d+|showing \d+ of \d+)\):/.test(line)) return false;
            return true;
          })
          .join("\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        if (strippedNb) {
          sections.push("", "=== Causal Neighborhood (edit-ready) ===", strippedNb);
        }
        const seededCallers = new Set(
          (neighborhoodRes.callers ?? [])
            .filter(c => Boolean(c.hash))
            .map(c => c.canonicalPath || c.path),
        ).size;
        if (seededCallers > 0) {
          sections.push(`[SnapshotStore: ${seededCallers} caller #HASH${seededCallers === 1 ? "" : "es"} ready]`);
        }
      }
      if (monolithOwnership) {
        sections.push("", monolithOwnership.text);
      }

      const subResults = [importsRes, callersRes, docsRes, coupledRes, bridgeRes, reachRes].filter(Boolean);
      const primaryResults = [importsRes, callersRes, docsRes, bridgeRes, reachRes].filter(Boolean);
      const anyOk = Boolean(vaultRes) || subResults.some(r => r!.ok);
      const allOk = (Boolean(vaultRes) || subResults.length > 0) && subResults.every(r => r!.ok);
      // Keep coupled.complete scoped inside `coupled` so broad coupling counts (>limit)
      // do not downgrade top-level complete when primary sections are complete.
      const negativeUnproven = Boolean(negativeProof && !negativeProof.verified);
      const allComplete = !negativeUnproven && (
        primaryResults.length > 0
          ? primaryResults.every(r => r!.ok && r!.complete) && (!coupledRes || coupledRes.ok)
          : Boolean(vaultRes) || Boolean(coupledRes && coupledRes.ok && coupledRes.complete)
      );
      const firstError = subResults.find(r => !r!.ok)?.error;
      const completeness: GraphCompleteness | undefined = vaultRes
        ? "exact"
        : callersRes?.completeness ?? importsRes?.completeness ?? coupledRes?.completeness;
      // Normal per-section limit capping carries its own { items, total, complete } per section;
      // reserve top-level "warning" for partial sub-query failures or unproven negatives, and "error" for total failure.
      const status = !anyOk ? "error" : (allOk && !negativeUnproven) ? "success" : "warning";
      if (completeness && completeness !== "exact") {
        sections[0] = `[refs: ${target}${bridgeTo ? ` → ${bridgeTo}` : ""}${flagSuffix} | completeness: ${completeness}]`;
      }
      const rawText = sections.join("\n");
      let expectation: ReturnType<typeof evaluateExpectation> | undefined;
      if (expectExpr) {
        const hasCallerData = Boolean(callersRes?.ok && !negativeUnproven);
        const callerItems = callersRes?.items ?? [];
        let prodCallers: number | undefined;
        let testCallers: number | undefined;
        if (hasCallerData) {
          prodCallers = 0;
          testCallers = 0;
          for (const c of callerItems) {
            if (isTestLikePath(c.path)) testCallers++;
            else prodCallers++;
          }
        }
        const totalCallers = hasCallerData ? (callersRes?.total ?? callerItems.length) : undefined;
        const hasCycleData = Boolean(reachRes?.ok && reachRes?.ready);
        const cycleCount = hasCycleData ? (reachRes?.cycles?.length ?? 0) : undefined;
        expectation = evaluateExpectation(expectExpr, {
          tool: "refs",
          text: rawText,
          totalCallers,
          prodCallers,
          testCallers,
          hasCallerData,
          cycleCount,
          hasCycleData,
        });
      }
      const text = expectation ? `${expectation.badge}\n${rawText}` : rawText;

      const structuredContent = {
        ok: anyOk,
        status: status as "success" | "warning" | "error",
        target,
        ...(completeness ? { completeness } : {}),
        ...(importsRes ? { imports: importsRes } : {}),
        ...(callersRes ? { callers: callersRes } : {}),
        ...(docsRes ? { docs: docsRes } : {}),
        ...(coupledRes ? { coupled: coupledRes } : {}),
        ...(bridgeRes ? { bridge: bridgeRes } : {}),
        ...(reachRes ? { reach: reachRes } : {}),
        ...(neighborhoodRes?.ok ? { neighborhood: neighborhoodRes } : {}),
        ...(monolithOwnership ? { ownership: monolithOwnership } : {}),
        ...(vaultRes ? { vault: vaultRes } : {}),
        ...(astSites.length > 0 ? { sites: astSites } : {}),
        ...(astShapes.length > 0 ? { shapes: astShapes } : {}),
        ...(unionFootprint ? { unionFootprint } : {}),
        ...(textMentionsOutsideAst ? { textMentionsOutsideAst } : {}),
        ...(expectation ? { expectation: { expr: expectation.expr, matched: expectation.matched, ...(expectation.unverified ? { unverified: true } : {}), summary: expectation.summary } } : {}),
        ...(negativeProof ? { negativeProof } : {}),
        complete: allComplete,
        ...(!anyOk && firstError ? { error: firstError } : {}),
      };
      recordLastStructuredResult("refs", rawParams, structuredContent);
      return {
        content: [{ type: "text" as const, text }],
        ...(!anyOk ? { isError: true } : {}),
        details: {
          target,
          ...(bridgeTo ? { bridgeTo } : {}),
          include,
          ...(neighborhoodRes?.ok && neighborhoodRes.seen.length > 0 ? { seen: neighborhoodRes.seen } : {}),
          ...(expectation ? { expectation } : {}),
          complete: allComplete,
        },
        structuredContent,
      };
    },
  } as any);
}
