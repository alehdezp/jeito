// 3-Tier Deterministic Dead Rule/Config Reachability Audit (Wave I2 — solves `01a2235` T22).
// Tier 0: Partition edited non-code files into CONVENTION_HOST_LOADED, HUMAN_OR_FIXTURE, RUNTIME_RULE_OR_CONFIG.
// Tier 1A: Find comment-stripped non-test prod code readers (direct path, basename in IO/path call, or dir-scan).
// Tier 1B: Inspect each prod reader's enclosing function for unconditional or flag-guarded early `return`/`throw`
//          preceding the file-read line (catches `apply/values.mjs:215` skipping `answers-guide.md`).

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { CODE_EDGE_EXTS, SKIP_DIRS, isTestLikePath } from "./doc-code-index.ts";
import { stripCommentsPreserveLines } from "./state-map.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";

export type NonCodeFileRole = "CONVENTION_HOST_LOADED" | "HUMAN_OR_FIXTURE" | "RUNTIME_RULE_OR_CONFIG";

export interface RuleConfigFinding {
  kind: "unreferenced-rule-config" | "rule-reader-guarded";
  severity: "warning";
  role: NonCodeFileRole;
  ruleFile: string;
  readerFile?: string;
  readLine?: number;
  returnLine?: number;
  guard?: string;
  message: string;
  paths: string[];
}

const NON_CODE_RULE_EXTS = new Set([".md", ".mdx", ".txt", ".json", ".yaml", ".yml", ".toml"]);

const CONVENTION_EXACT_BASENAMES = new Set([
  "skill.md",
  "agents.md",
  "claude.md",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "pnpm-workspace.yml",
  "yarn.lock",
  "cargo.toml",
  "pyproject.toml",
  "go.mod",
  ".gitignore",
  ".npmignore",
  ".dockerignore",
  ".editorconfig",
  ".mcp.json",
  "tool.yaml",
  "append_system.md",
  "biome.json",
  "biome.jsonc",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yaml",
  ".prettierrc.yml",
  ".prettierrc.toml",
  ".eslintrc.json",
  ".eslintrc.yml",
  ".eslintrc.yaml",
  "manifest.json",
  "deno.json",
  "deno.jsonc",
  "jsconfig.json",
  "turbo.json",
  "nx.json",
  "lerna.json",
  "renovate.json",
  "renovate.json5",
  "vercel.json",
  "netlify.toml",
  "fly.toml",
  "wrangler.toml",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
]);

const CONVENTION_BASENAME_RES = [
  /^tsconfig(?:\.[^.]+)?\.json$/i,
  /^\.eslintrc(?:\.[^.]+)*$/i,
  /^eslint\.config\.[^.]+$/i,
  /^\.prettierrc(?:\.[^.]+)*$/i,
  /^prettier\.config\.[^.]+$/i,
  /^biome\.jsonc?$/i,
  /^renovate\.json5?$/i,
  /^\.renovaterc(?:\.[^.]+)*$/i,
  /^(?:vitest|jest)\.config\.[^.]+$/i,
  /^(?:docker-)?compose(?:[.-][^./]+)?\.ya?ml$/i,
];

const CONVENTION_PATH_RES = [
  /^\.github\/.+/i,
  /^\.pi\/(?:nav|navigation)\.json$/i,
  /^\.vscode\/.+/i,
  /^\.husky\/.+/i,
  /(?:^|\/)skills\/[^/]+\/skill\.md$/i,
];
const HUMAN_BASENAME_RE = /^(?:readme|changelog|changes|history|contributing|license|licence|security|code_of_conduct|third_party_notices|authors)(?:\.[^.]+)?$/i;
const HUMAN_OR_FIXTURE_DIR_RE = /(?:^|\/)(?:\.pi\/goals|fixtures|testdata|__snapshots__|__fixtures__|tests?|specs?|benchmarks?|examples?)\//i;
const DOCS_DIR_RE = /^(?:docs|doc|adr|adrs|decisions|rfcs)\//i;
const RUNTIME_RULE_DIR_RE = /(?:^|\/)(?:prompts|rules|writing|me|templates|personas|policies)\//i;
const RUNTIME_CONFIG_DIR_RE = /(?:^|\/)(?:config|configs|rules|prompts|policies|settings)\//i;
const STRUCTURED_CONFIG_EXTS = new Set([".json", ".yaml", ".yml", ".toml"]);
const MAX_SCAN_FILES = 1_500;
const MAX_FILE_BYTES = 512 * 1024;

function normRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isAuditableNonCodePath(relPath: string): boolean {
  const rel = normRel(relPath);
  const base = basename(rel).toLowerCase();
  if (base === ".gitignore" || base === "go.mod") return true;
  return NON_CODE_RULE_EXTS.has(extname(base));
}

/** Tier 0: Deterministically classify an edited non-code file into 1 of 3 reachability tiers. */
export function classifyNonCodeFileRole(relPath: string, hasProdReader = false): NonCodeFileRole {
  const rel = normRel(relPath);
  const base = basename(rel).toLowerCase();
  const ext = extname(base);

  if (
    CONVENTION_EXACT_BASENAMES.has(base)
    || CONVENTION_BASENAME_RES.some(re => re.test(base))
    || CONVENTION_PATH_RES.some(re => re.test(rel))
  ) {
    return "CONVENTION_HOST_LOADED";
  }

  // Runtime rule/prompt directories take precedence even if nested under a docs-like path
  if (RUNTIME_RULE_DIR_RE.test(rel) && !HUMAN_OR_FIXTURE_DIR_RE.test(rel)) {
    return "RUNTIME_RULE_OR_CONFIG";
  }

  const isHumanOrFixture = HUMAN_BASENAME_RE.test(base)
    || HUMAN_OR_FIXTURE_DIR_RE.test(rel)
    || DOCS_DIR_RE.test(rel);

  if (isHumanOrFixture) {
    // Promote HUMAN_OR_FIXTURE to RUNTIME_RULE_OR_CONFIG if non-test prod code references it!
    return hasProdReader ? "RUNTIME_RULE_OR_CONFIG" : "HUMAN_OR_FIXTURE";
  }

  if (STRUCTURED_CONFIG_EXTS.has(ext)) {
    if (RUNTIME_CONFIG_DIR_RE.test(rel)) return "RUNTIME_RULE_OR_CONFIG";
    // Arbitrary `.json`/`.yaml`/`.toml` outside config/rules/prompts (e.g. output deliverables like `vault/vault_resolution.json`)
    // are only runtime config if production code actually references them.
    return hasProdReader ? "RUNTIME_RULE_OR_CONFIG" : "HUMAN_OR_FIXTURE";
  }

  // Plain `.md`/`.mdx`/`.txt` outside runtime rule dirs: promote only if prod code references it
  return hasProdReader ? "RUNTIME_RULE_OR_CONFIG" : "HUMAN_OR_FIXTURE";
}

function collectProdCodeFiles(root: string, maxFiles = MAX_SCAN_FILES): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= maxFiles || depth > 10) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(name) || name === ".git" || name === "node_modules") continue;
        walk(join(dir, name), depth + 1);
      } else if (ent.isFile()) {
        if (!CODE_EDGE_EXTS.has(extname(name).toLowerCase())) continue;
        const abs = join(dir, name);
        const rel = normRel(relative(root, abs));
        if (isTestLikePath(rel)) continue;
        out.push(abs);
      }
    }
  };
  walk(root, 0);
  return out;
}

interface EarlyReturnMatch {
  returnLine: number;
  guard: string;
}

function countBraces(line: string): { open: number; close: number } {
  // Strip quoted strings so braces inside strings don't skew brace depth
  const noStr = line.replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, "");
  let open = 0;
  let close = 0;
  for (const ch of noStr) {
    if (ch === "{") open++;
    else if (ch === "}") close++;
  }
  return { open, close };
}

const FN_HEADER_RE = /\b(?:function\*?\s+[A-Za-z_$]|function\*?\s*\(|func\s+(?:\([^)]*\)\s*)?[A-Za-z_]|fn\s+[A-Za-z_])|=>\s*\{|(?:async\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*\([^)]*\)\s*(?::\s*[^{=]+)?\{\s*$/;
const CONTROL_HEADER_RE = /^\s*(?:if|else|for|while|switch|try|catch|finally|with)\b/;
const NESTED_FN_OPEN_RE = /(?:=>\s*\{|\bfunction\*?\s*(?:[A-Za-z_$][A-Za-z0-9_$]*)?\s*\([^)]*\)\s*\{)/;

interface BalancedIfCondition {
  cond: string;
  endLineIdx: number;
  afterParen: string;
}

/** Extract the balanced `if (...)` condition across single- or multi-line statements without `[^)]+` truncation. */
function extractBalancedIfCondition(
  lines: string[],
  startLineIdx: number,
  maxSpanLines = 14,
): BalancedIfCondition | undefined {
  const first = lines[startLineIdx];
  if (!first) return undefined;
  const m = /\b(?:else\s+)?if\s*\(/.exec(first);
  if (!m) return undefined;
  const openParenCol = m.index + m[0].length - 1;

  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  let cond = "";
  const lastAllowed = Math.min(lines.length - 1, startLineIdx + maxSpanLines);

  for (let li = startLineIdx; li <= lastAllowed; li++) {
    const ln = lines[li]!;
    const startCol = li === startLineIdx ? openParenCol : 0;
    if (li > startLineIdx) cond += " ";
    for (let ci = startCol; ci < ln.length; ci++) {
      const ch = ln[ci]!;
      if (quote) {
        cond += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        if (depth >= 1) cond += ch;
        continue;
      }
      if (ch === "(") {
        depth++;
        if (depth > 1) cond += ch;
      } else if (ch === ")") {
        depth--;
        if (depth === 0) {
          return {
            cond: cond.replace(/\s+/g, " ").trim(),
            endLineIdx: li,
            afterParen: ln.slice(ci + 1),
          };
        }
        cond += ch;
      } else if (depth >= 1) {
        cond += ch;
      }
    }
  }
  return undefined;
}

const FS_EXISTENCE_GUARD_RE = /(?:^|[^\w$])(?:existsSync|exists|accessSync|statSync|lstatSync|isFile|isDirectory|is_file|is_dir|isfile|isdir|IsNotExist|os\.path\.exists|os\.path\.isfile|os\.path\.isdir)\s*\(/i;
const TYPEOF_GUARD_RE = /^typeof\s+.+\s*(?:===?|!==?)\s*['"`](?:string|object|undefined|number|boolean|function|symbol|bigint)['"`]$/;
const INSTANCE_GUARD_RE = /^(?:!|not\s+)?(?:isinstance|Array\.isArray)\s*\(/;
const FEATURE_OR_FLAG_IDENT_RE = /(?:skip|disable|enable|flag|mode|progressive|fast|dry|debug|mock|feature|include|exclude|allow|force|quiet|verbose|silent|lazy|cache|cached|bypass|ignore|^(?:no|is|has|should|use|with)[A-Z_])/i;
const DEFENSIVE_EXACT_IDENTS = new Set([
  "dir", "root", "cwd", "path", "file", "filepath", "file_path", "filename", "file_name",
  "basedir", "base_dir", "rootdir", "root_dir", "projectroot", "project_root", "worktree",
  "target", "src", "source", "input", "raw", "text", "content", "contents", "buf", "buffer",
  "str", "name", "err", "error", "e", "st", "stat", "stats", "info", "entry", "entries",
  "fd", "handle", "fp", "p", "f", "d", "s",
]);
const DEFENSIVE_SUFFIX_RE = /(?:Path|Dir|Root|File|Name|Cwd|Err|Error|Stat|Stats|Text|Raw|Content|Str|Input)$|_(?:path|dir|root|file|name|cwd|err|error|stat|stats|text|raw|content|str|input)$/i;
const ERROR_IDENT_RE = /^(?:err|error|e)$|(?:Err|Error)$|_(?:err|error)$/i;

function stripOuterParens(expr: string): string {
  let cur = expr.trim();
  while (cur.startsWith("(") && cur.endsWith(")")) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < cur.length; i++) {
      const ch = cur[i]!;
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < cur.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    cur = cur.slice(1, -1).trim();
  }
  return cur;
}

function splitTopLevelLogicalClauses(expr: string): string[] {
  const clauses: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  let cur = "";
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (quote) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
      cur += ch;
      continue;
    }
    if (depth === 0) {
      const two = expr.slice(i, i + 2);
      if (two === "||" || two === "&&") {
        if (cur.trim()) clauses.push(cur.trim());
        cur = "";
        i += 1;
        continue;
      }
      const pyOp = /^(?:and|or)\b/.exec(expr.slice(i));
      if (pyOp && (i === 0 || /\s|\)/.test(expr[i - 1]!))) {
        if (cur.trim()) clauses.push(cur.trim());
        cur = "";
        i += pyOp[0].length - 1;
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) clauses.push(cur.trim());
  return clauses;
}

function isDefensiveIdentExpr(rawIdent: string): boolean {
  const cleaned = rawIdent.trim().replace(/\?\./g, ".");
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(cleaned)) return false;
  const parts = cleaned.split(".");
  const leaf = parts[parts.length - 1]!;
  if (FEATURE_OR_FLAG_IDENT_RE.test(leaf)) return false;
  return DEFENSIVE_EXACT_IDENTS.has(leaf.toLowerCase()) || DEFENSIVE_SUFFIX_RE.test(leaf);
}

function isDefensiveClause(rawClause: string): boolean {
  const clause = stripOuterParens(rawClause);
  if (!clause || clause === "unconditional" || clause === "guarded") return false;
  if (FS_EXISTENCE_GUARD_RE.test(clause)) return true;
  if (TYPEOF_GUARD_RE.test(clause)) return true;
  if (INSTANCE_GUARD_RE.test(clause)) return true;

  // Negated path/dir/root/file/input guard: `!dir`, `!root.trim()`, `not root`, `!filePath.length`
  const negM = /^(?:!\s*|not\s+)([A-Za-z_$][A-Za-z0-9_$.?]*)(?:\.trim\(\)|\.length)?$/.exec(clause);
  if (negM?.[1] && isDefensiveIdentExpr(negM[1])) return true;

  // Nullish / empty equality checks: `root === null`, `dir == undefined`, `filePath === ""`, `root is None`, `len(root) == 0`
  const nullishM = /^([A-Za-z_$][A-Za-z0-9_$.?]*)(?:\.trim\(\)|\.length)?\s*(?:===?|is)\s*(?:null|undefined|None|nil|""|''|``|0)$/.exec(clause);
  if (nullishM?.[1] && isDefensiveIdentExpr(nullishM[1])) return true;

  const lenM = /^len\(\s*([A-Za-z_$][A-Za-z0-9_$.?]*)\s*\)\s*(?:==|<=)\s*0$/.exec(clause);
  if (lenM?.[1] && isDefensiveIdentExpr(lenM[1])) return true;

  // Error checks: `err != nil`, `err !== null`, `if (err)`
  const errNotNullM = /^([A-Za-z_$][A-Za-z0-9_$.?]*)\s*(?:!==?|is\s+not)\s*(?:null|undefined|None|nil)$/.exec(clause);
  if (errNotNullM?.[1]) {
    const leaf = errNotNullM[1].split(".").pop() ?? "";
    if (ERROR_IDENT_RE.test(leaf)) return true;
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clause) && ERROR_IDENT_RE.test(clause)) return true;

  return false;
}

/** Distinguish defensive input/path/existence sanity guards from mode/feature/option short-circuits. */
export function isDefensiveInputOrExistenceGuard(guard: string): boolean {
  const trimmed = stripOuterParens(guard);
  if (!trimmed || trimmed === "unconditional" || trimmed === "guarded") return false;
  const clauses = splitTopLevelLogicalClauses(trimmed);
  if (clauses.length === 0) return false;
  return clauses.every(c => isDefensiveClause(c));
}

function findEarlyReturnBeforeRead(strippedLines: string[], readerLine: number, ext: string): EarlyReturnMatch | undefined {
  const readerIdx = readerLine - 1;
  if (readerIdx <= 0 || readerIdx >= strippedLines.length) return undefined;

  if (ext === ".py" || ext === ".pyi") {
    const indentOf = (s: string) => s.length - s.trimStart().length;
    const readerIndent = indentOf(strippedLines[readerIdx]!);
    let fnStartIdx = -1;
    let fnIndent = -1;
    for (let i = readerIdx - 1; i >= 0; i--) {
      const ln = strippedLines[i]!;
      if (!ln.trim()) continue;
      const ind = indentOf(ln);
      if (ind < readerIndent && /^\s*(?:async\s+)?def\s+/.test(ln)) {
        fnStartIdx = i;
        fnIndent = ind;
        break;
      }
    }
    if (fnStartIdx < 0) return undefined;
    let nestedDefIndent: number | null = null;
    for (let i = fnStartIdx + 1; i < readerIdx; i++) {
      const ln = strippedLines[i]!;
      const trimmed = ln.trim();
      if (!trimmed) continue;
      const ind = indentOf(ln);
      if (nestedDefIndent !== null) {
        if (ind > nestedDefIndent) continue;
        nestedDefIndent = null;
      }
      if (/^(?:async\s+)?def\s+/.test(trimmed)) {
        nestedDefIndent = ind;
        continue;
      }
      // Inline Python guard: `if cond: return ...`
      const inlinePyM = /^(?:el)?if\s+(.+?)\s*:\s*(?:return|raise)\b/.exec(trimmed);
      if (inlinePyM?.[1]) {
        const guard = inlinePyM[1].trim();
        if (isDefensiveInputOrExistenceGuard(guard)) continue;
        return { returnLine: i + 1, guard };
      }
      if (/^(?:return\b|raise\b)/.test(trimmed)) {
        let guard = ind <= fnIndent + 4 ? "unconditional" : "guarded";
        if (ind > fnIndent + 4) {
          for (let back = i - 1; back > fnStartIdx; back--) {
            const bRaw = strippedLines[back]!;
            const bTrim = bRaw.trim();
            if (!bTrim) continue;
            const bInd = indentOf(bRaw);
            if (bInd < ind) {
              const ifM = /^(?:el)?if\s+(.+):\s*$/.exec(bTrim);
              if (ifM?.[1]) guard = ifM[1].trim();
              break;
            }
          }
        }
        if (isDefensiveInputOrExistenceGuard(guard)) continue;
        return { returnLine: i + 1, guard };
      }
    }
    return undefined;
  }

  // Brace-delimited languages (JS/TS/MJS/Go/Rust/Java/C/C++)
  // 1. Walk backward from readerIdx to find the innermost enclosing function header
  let upDepth = 0;
  let fnStartIdx = -1;
  for (let i = readerIdx; i >= 0; i--) {
    const ln = strippedLines[i]!;
    const { open, close } = countBraces(ln);
    if (i < readerIdx) {
      upDepth += close - open;
      if (upDepth < 0) {
        const combined = i > 0 ? `${strippedLines[i - 1]!} ${ln}` : ln;
        if (!CONTROL_HEADER_RE.test(ln) && FN_HEADER_RE.test(combined)) {
          fnStartIdx = i;
          break;
        }
        // Reset crossing of an enclosing non-function block (`if`/`try`) and continue walking outward
        upDepth = 0;
      }
    }
  }
  if (fnStartIdx < 0) return undefined;

  // 2. Walk forward from fnStartIdx to readerIdx, tracking brace depth and skipping nested inner functions
  let depth = 0;
  let innerFnBaseDepth: number | null = null;
  let readerDepth = 1;
  {
    let d = 0;
    for (let i = fnStartIdx; i <= readerIdx; i++) {
      const { open, close } = countBraces(strippedLines[i]!);
      if (i === readerIdx) { readerDepth = Math.max(1, d); break; }
      d += open - close;
    }
  }

  const findEnclosingIfGuard = (retIdx: number, requireBraceOrImmediate: boolean): string | undefined => {
    let prevNonEmptyIdx = -1;
    for (let k = retIdx - 1; k > fnStartIdx; k--) {
      if (strippedLines[k]!.trim()) {
        prevNonEmptyIdx = k;
        break;
      }
    }
    const searchMin = Math.max(fnStartIdx + 1, retIdx - 14);
    for (let back = retIdx - 1; back >= searchMin; back--) {
      const bLine = strippedLines[back]!;
      if (!/\b(?:else\s+)?if\s*\(/.test(bLine)) continue;
      const extracted = extractBalancedIfCondition(strippedLines, back);
      if (!extracted || extracted.endLineIdx >= retIdx) continue;
      if (requireBraceOrImmediate) {
        const after = extracted.afterParen.trim();
        // Brace-less multi-line `if (cond)\n  return ...;`
        if (extracted.endLineIdx === prevNonEmptyIdx && after === "") {
          return extracted.cond;
        }
        continue;
      }
      return extracted.cond;
    }
    return undefined;
  };

  for (let i = fnStartIdx; i < readerIdx; i++) {
    const ln = strippedLines[i]!;
    const trimmed = ln.trim();
    const { open, close } = countBraces(ln);

    if (i === fnStartIdx) {
      depth += open - close;
      continue;
    }

    if (innerFnBaseDepth !== null) {
      depth += open - close;
      if (depth <= innerFnBaseDepth) innerFnBaseDepth = null;
      continue;
    }

    if (open > close && !CONTROL_HEADER_RE.test(ln) && NESTED_FN_OPEN_RE.test(ln)) {
      innerFnBaseDepth = depth;
      depth += open - close;
      continue;
    }

    // Check for inline `if (<balanced>) return|throw` (single-line or multi-line condition ending with inline return/throw)
    if (/\b(?:else\s+)?if\s*\(/.test(trimmed) && depth <= readerDepth + 1) {
      const extracted = extractBalancedIfCondition(strippedLines, i);
      if (extracted && extracted.endLineIdx < readerIdx && /^(?:\{\s*)?(?:return|throw)\b/.test(extracted.afterParen.trim())) {
        if (!isDefensiveInputOrExistenceGuard(extracted.cond)) {
          return { returnLine: extracted.endLineIdx + 1, guard: extracted.cond };
        }
        // Skip defensive inline guard and advance past its span
        for (let step = i; step <= extracted.endLineIdx; step++) {
          const bc = countBraces(strippedLines[step]!);
          depth += bc.open - bc.close;
        }
        i = extracted.endLineIdx;
        continue;
      }
    }

    // Check for block or brace-less `return` / `throw` at enclosing or direct-guard depth
    if (/^(?:return|throw)\b/.test(trimmed) && depth <= readerDepth + 1) {
      let guard: string;
      if (depth > readerDepth) {
        guard = findEnclosingIfGuard(i, false) ?? "guarded";
      } else {
        guard = findEnclosingIfGuard(i, true) ?? "unconditional";
      }
      if (!isDefensiveInputOrExistenceGuard(guard)) {
        return { returnLine: i + 1, guard };
      }
    }

    depth += open - close;
  }

  return undefined;
}
/** Run 3-tier dead rule/config reachability audit across edited non-code files. */
export function auditRuleConfigReachability(
  root: string,
  editedRelPaths: string[],
): RuleConfigFinding[] {
  let canonRoot = root;
  try { canonRoot = realpathSync(root); } catch { canonRoot = resolve(root); }

  const candidateFiles = editedRelPaths
    .map(normRel)
    .filter(rel => rel && isAuditableNonCodePath(rel) && existsSync(resolve(canonRoot, rel)));
  if (candidateFiles.length === 0) return [];

  // Filter out CONVENTION_HOST_LOADED immediately before scanning workspace
  const nonConvention = candidateFiles.filter(rel => classifyNonCodeFileRole(rel, false) !== "CONVENTION_HOST_LOADED");
  if (nonConvention.length === 0) return [];

  const prodFiles = collectProdCodeFiles(canonRoot);
  const prodCache: Array<{ rel: string; ext: string; stripped: string; strippedLines: string[] }> = [];
  for (const abs of prodFiles) {
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      const raw = readFileSync(abs, "utf8");
      const ext = extname(abs).toLowerCase();
      const norm = normalizeToLF(stripBom(raw).text);
      const stripped = stripCommentsPreserveLines(norm, ext);
      prodCache.push({
        rel: normRel(relative(canonRoot, abs)),
        ext,
        stripped,
        strippedLines: stripped.split("\n"),
      });
    } catch {}
  }

  const findings: RuleConfigFinding[] = [];
  const DIR_LOADER_RE = /\b(?:readdirSync|readdir|globSync|glob|walk|scandir|ReadDir|read_dir|listdir)\b/;

  for (const ruleRel of nonConvention) {
    const base = basename(ruleRel);
    const dir = normRel(dirname(ruleRel));
    const tailParts = ruleRel.split("/");
    const tail2 = tailParts.length >= 2 ? tailParts.slice(-2).join("/") : ruleRel;

    const exactPathRe = new RegExp(`['"\`][^'"\`\\n]*${escapeRe(ruleRel)}['"\`]|['"\`][^'"\`\\n]*${escapeRe(tail2)}['"\`]`);
    const baseStringRe = new RegExp(`['"\`]${escapeRe(base)}['"\`]|[/\\\\]${escapeRe(base)}['"\`]`);
    const dirStringRe = dir && dir !== "."
      ? new RegExp(`['"\`][^'"\`\\n]*${escapeRe(dir)}['"\`]`)
      : null;

    const directReaders: Array<{ readerFile: string; readLine: number; ext: string; strippedLines: string[]; isHoistedDecl?: boolean }> = [];
    let hasDirScanReader = false;
    const PURE_IMPORT_RE = /^\s*(?:import\b|export\s+type\b|type\s+[A-Za-z_$]|interface\s+[A-Za-z_$]|from\s+\S+\s+import\b|use\s+)/;
    const HOISTED_CONST_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{1,50})\s*=/;
    const PY_OR_RUST_BIND_RE = /^\s*(?:pub\s+)?(?:const|let|static)?\s*([A-Za-z_][A-Za-z0-9_]{1,50})\s*(?::[^=]+)?\s*:?=\s*/;
    const FIELD_BIND_RE = /^\s*(?:this|self)\.([A-Za-z_$][A-Za-z0-9_$]{1,50})\s*=/;
    const SKIP_ALIAS_NAMES = new Set(["path", "file", "dir", "root", "name", "text", "data", "raw", "str", "out", "res"]);

    for (const pf of prodCache) {
      if (pf.stripped.includes(base)) {
        const literalLines = new Set<number>();
        const boundAliases = new Set<string>();
        for (let i = 0; i < pf.strippedLines.length; i++) {
          const sl = pf.strippedLines[i]!;
          if (!exactPathRe.test(sl) && !baseStringRe.test(sl)) continue;
          literalLines.add(i);
          const fieldM = FIELD_BIND_RE.exec(sl);
          if (fieldM?.[1]) {
            const prefix = sl.trimStart().startsWith("self.") ? "self" : "this";
            boundAliases.add(`${prefix}.${fieldM[1]}`);
          } else {
            const bm = HOISTED_CONST_RE.exec(sl) ?? PY_OR_RUST_BIND_RE.exec(sl);
            if (bm?.[1] && !SKIP_ALIAS_NAMES.has(bm[1].toLowerCase())) {
              boundAliases.add(bm[1]);
            }
          }
        }
        let addedForFile = 0;
        // First include direct literal sites (keeps exact line number for inline function reads)
        for (const li of literalLines) {
          if (addedForFile >= 6) break;
          directReaders.push({
            readerFile: pf.rel,
            readLine: li + 1,
            ext: pf.ext,
            strippedLines: pf.strippedLines,
          });
          addedForFile++;
        }
        // Also follow usages of hoisted module-level constants / bound field aliases inside functions
        if (boundAliases.size > 0) {
          const aliasRes = [...boundAliases].map(alias => new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(alias)}(?![A-Za-z0-9_$])`));
          for (let i = 0; i < pf.strippedLines.length; i++) {
            if (literalLines.has(i)) continue;
            const sl = pf.strippedLines[i]!;
            if (!sl.trim() || PURE_IMPORT_RE.test(sl)) continue;
            if (aliasRes.some(re => re.test(sl))) {
              directReaders.push({
                readerFile: pf.rel,
                readLine: i + 1,
                ext: pf.ext,
                strippedLines: pf.strippedLines,
              });
              addedForFile++;
              if (addedForFile >= 12) break;
            }
          }
        }
      } else if (dirStringRe && dirStringRe.test(pf.stripped) && DIR_LOADER_RE.test(pf.stripped)) {
        hasDirScanReader = true;
      }
    }

    const hasProdReader = directReaders.length > 0 || hasDirScanReader;
    const role = classifyNonCodeFileRole(ruleRel, hasProdReader);
    if (role !== "RUNTIME_RULE_OR_CONFIG") continue;

    if (!hasProdReader) {
      findings.push({
        kind: "unreferenced-rule-config",
        severity: "warning",
        role,
        ruleFile: ruleRel,
        message: `[UNREFERENCED RULE/CONFIG] ${ruleRel} has 0 non-test prod readers (edited rule/config may be dead at runtime)`,
        paths: [ruleRel],
      });
      continue;
    }

    // Tier 1B: Check each direct prod reader's enclosing function for preceding early return/throw!
    const seenEarlyRet = new Set<string>();
    for (const reader of directReaders.slice(0, 16)) {
      const earlyRet = findEarlyReturnBeforeRead(reader.strippedLines, reader.readLine, reader.ext);
      if (earlyRet) {
        const dedupeKey = `${reader.readerFile}:${earlyRet.returnLine}`;
        if (seenEarlyRet.has(dedupeKey)) continue;
        seenEarlyRet.add(dedupeKey);
        findings.push({
          kind: "rule-reader-guarded",
          severity: "warning",
          role,
          ruleFile: ruleRel,
          readerFile: reader.readerFile,
          readLine: reader.readLine,
          returnLine: earlyRet.returnLine,
          guard: earlyRet.guard,
          message: `[RULE READER GUARDED BY EARLY RETURN: ${reader.readerFile}:${earlyRet.returnLine} before reading ${ruleRel}:${reader.readLine}] (guard: ${earlyRet.guard})`,
          paths: [reader.readerFile, ruleRel],
        });
      }
    }
  }

  return findings;
}

export interface OrphanConfigKeyFinding {
  kind: "orphan-config-key";
  severity: "warning";
  configFile: string;
  line: number;
  key: string;
  message: string;
  paths: string[];
}

const ORPHAN_CONFIG_FILE_RE = /(?:^|\/)(?:(?:docker-)?compose(?:[.-][^./]+)?\.ya?ml|\.env(?:\.[^/]+)?|[^/]+\.(?:toml|ya?ml))$/i;
const IGNORED_CONFIG_KEY_NAMES = new Set([
  "PATH", "HOME", "USER", "SHELL", "PWD", "TERM", "LANG", "LC_ALL", "TZ", "TMPDIR",
  "NODE_ENV", "NODE_OPTIONS", "NPM_CONFIG_LOGLEVEL", "PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE",
  "RUST_LOG", "RUST_BACKTRACE", "RUSTFLAGS", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOROOT", "CGO_ENABLED",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "POSTGRES_HOST_AUTH_METHOD", "PGDATA",
  "MYSQL_ROOT_PASSWORD", "MYSQL_DATABASE", "MYSQL_USER", "MYSQL_PASSWORD",
  "MARIADB_ROOT_PASSWORD", "MARIADB_DATABASE", "REDIS_PASSWORD", "MONGO_INITDB_ROOT_USERNAME", "MONGO_INITDB_ROOT_PASSWORD",
  "DOCKER_BUILDKIT", "COMPOSE_PROJECT_NAME", "CI", "GITHUB_ACTIONS",
]);
const UPPER_SNAKE_KEY_RE = /^[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]+)+$/;
const SHELL_SOURCE_EXTS = new Set([".sh", ".bash", ".zsh", ".fish"]);

function extractUpperSnakeKeyFromConfigLine(line: string, relPath: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  const base = basename(relPath).toLowerCase();
  const ext = extname(base);
  let m: RegExpExecArray | null = null;
  if (base.startsWith(".env")) {
    m = /^(?:export\s+)?([A-Z][A-Z0-9_]{4,})\s*=/.exec(trimmed);
  } else if (ext === ".toml") {
    m = /^([A-Z][A-Z0-9_]{4,})\s*=/.exec(trimmed);
  } else {
    // YAML / docker-compose (`- KEY=val`, `- KEY`, `KEY: val`, `KEY=val`)
    m = /^(?:-\s*)?['"]?([A-Z][A-Z0-9_]{4,})['"]?\s*(?:=|:|$)/.exec(trimmed);
  }
  const key = m?.[1];
  if (!key) return undefined;
  if (!UPPER_SNAKE_KEY_RE.test(key)) return undefined;
  if (IGNORED_CONFIG_KEY_NAMES.has(key)) return undefined;
  return key;
}

function collectAllSourceFilesForConfigScan(canonRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= MAX_SCAN_FILES || depth > 12) return;
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.length >= MAX_SCAN_FILES) return;
      if (ent.name.startsWith(".") && ent.name !== ".github") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (CODE_EDGE_EXTS.has(ext) || SHELL_SOURCE_EXTS.has(ext)) {
          out.push(full);
        }
      }
    }
  };
  walk(canonRoot, 0);
  return out;
}

/**
 * Deterministically detect newly added `UPPER_SNAKE_CASE` env/config keys in
 * `docker-compose*.yml`, `.env*`, `*.toml`, or `*.yaml` diffs that have `0`
 * occurrences across repository source files.
 */
export function auditOrphanAddedConfigKeys(
  root: string,
  changedConfigFiles: ReadonlyArray<{
    path: string;
    status: string;
    addedRanges?: ReadonlyArray<{ start: number; end: number }>;
    content?: string;
  }>,
): OrphanConfigKeyFinding[] {
  let canonRoot = root;
  try { canonRoot = realpathSync(root); } catch { canonRoot = resolve(root); }

  const candidates: Array<{ configFile: string; line: number; key: string }> = [];
  const seenKeys = new Set<string>();

  for (const item of changedConfigFiles) {
    if (item.status === "D") continue;
    const rel = normRel(item.path);
    if (!ORPHAN_CONFIG_FILE_RE.test(rel)) continue;
    let raw = item.content;
    if (raw === undefined) {
      const abs = resolve(canonRoot, rel);
      if (!existsSync(abs)) continue;
      try {
        const st = statSync(abs);
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
        raw = readFileSync(abs, "utf8");
      } catch {
        continue;
      }
    }
    const lines = normalizeToLF(stripBom(raw).text).split("\n");
    const isWholeNew = item.status === "?" || item.status === "A" || !item.addedRanges || item.addedRanges.length === 0;
    const ranges = isWholeNew ? [{ start: 1, end: lines.length }] : item.addedRanges!;
    for (const r of ranges) {
      const s = Math.max(1, r.start);
      const e = Math.min(lines.length, r.end);
      for (let ln = s; ln <= e; ln++) {
        const key = extractUpperSnakeKeyFromConfigLine(lines[ln - 1] ?? "", rel);
        if (!key) continue;
        const dedupe = `${rel}:${key}`;
        if (seenKeys.has(dedupe)) continue;
        seenKeys.add(dedupe);
        candidates.push({ configFile: rel, line: ln, key });
      }
    }
  }

  if (candidates.length === 0) return [];

  const sourceFiles = collectAllSourceFilesForConfigScan(canonRoot);
  const uniqueKeys = [...new Set(candidates.map(c => c.key))];
  const remainingKeys = new Set(uniqueKeys);
  const keyRegexByName = new Map<string, RegExp>();
  for (const k of uniqueKeys) {
    keyRegexByName.set(k, new RegExp(`(?<![A-Za-z0-9_])${escapeRe(k)}(?![A-Za-z0-9_])`));
  }

  for (const abs of sourceFiles) {
    if (remainingKeys.size === 0) break;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      const text = readFileSync(abs, "utf8");
      for (const key of [...remainingKeys]) {
        if (text.includes(key) && keyRegexByName.get(key)!.test(text)) {
          remainingKeys.delete(key);
        }
      }
    } catch {}
  }

  if (remainingKeys.size === 0) return [];

  const findings: OrphanConfigKeyFinding[] = [];
  for (const c of candidates) {
    if (!remainingKeys.has(c.key)) continue;
    findings.push({
      kind: "orphan-config-key",
      severity: "warning",
      configFile: c.configFile,
      line: c.line,
      key: c.key,
      message: `[ORPHAN CONFIG KEY] ${c.key} added in ${c.configFile}:${c.line} has 0 references across repository source files — verify it is wired at runtime`,
      paths: [c.configFile],
    });
  }
  return findings;
}
