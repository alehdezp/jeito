// Whole-System Shared-State Lens (`refs(target, { view: "state" })` + ambient `diff(seams)`).
// Projects a compact (<=18-line) cross-file writers/readers/timers/sync-IO matrix for a shared
// DB, config file, lock path, storage key, SQLite table, or module-level state identifier.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { CODE_EDGE_EXTS, SKIP_DIRS, isTestLikePath } from "./doc-code-index.ts";
import { detectProjectRoot } from "./project-root.ts";
import { callPiNav, graphSyncWithPiNav, isSafeGraphSyncRoot, scheduleBackgroundGraphWarmup } from "./pi-nav-native.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";

export type StateContextTag = "timer/interval" | "sync-sqlite" | "http-handler" | "unlocked-write";

export interface StateAccessSite {
  path: string;
  line: number;
  role: "WRITER" | "READER";
  contexts: StateContextTag[];
  preview: string;
  isTest: boolean;
  symbol?: string;
}

export interface StateMapResult {
  ok: boolean;
  target: string;
  complete: boolean;
  writers: StateAccessSite[];
  readers: StateAccessSite[];
  risks: string[];
  unresolvedAccessors?: string[];
  excludedCfgTestFiles?: number;
  source?: "native-contract-graph" | "fallback-scan";
  canonicalContract?: string;
  text: string;
  error?: string;
}

const GENERIC_STATE_TARGETS = new Set([
  "id", "data", "key", "state", "value", "config", "options", "result", "item", "items",
  "name", "type", "error", "status", "index", "count", "path", "text", "node", "file",
  "list", "info", "args", "meta", "opts", "ctx", "req", "res", "err", "val", "obj",
  "arr", "str", "num", "fn", "cb", "map", "set", "get", "run", "log", "true", "false",
  "null", "undefined", "this", "self", "root", "cwd", "line", "lines", "code", "out",
]);

const MAX_SCAN_FILES = 1_500;
const MAX_FILE_BYTES = 1_024 * 1024;
const MAX_OUTPUT_LINES = 18;
const JS_TS_EXTS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const RUST_INNER_CFG_TEST_RE = /^\s*#!\s*\[\s*cfg\s*\(\s*(?:test\b|all\s*\(\s*test\b)/;
const RUST_OUTER_CFG_TEST_RE = /^\s*#\s*\[\s*cfg\s*\(\s*(?:test\b|all\s*\(\s*test\b)/;

function isJsTsPath(filePath: string): boolean {
  return JS_TS_EXTS.has(extname(filePath).toLowerCase());
}

/**
 * Mask lines inside Rust `#[cfg(test)]` / `#![cfg(test)]` items while preserving 1:1 line numbers.
 * Handles nested braces, lifetimes (`'a`), char literals (`'{'`), and Rust raw strings (`r#"..."#`).
 */
export function maskRustCfgTestLines(strippedLines: string[]): {
  lines: string[];
  maskedLines: string[];
  excludedLines: number;
  excludedBlocks: number;
} {
  const out = [...strippedLines];
  const maskedLines: string[] = [];
  let excludedLines = 0;
  let excludedBlocks = 0;

  const maskLine = (idx: number) => {
    if (out[idx] !== "") {
      maskedLines.push(out[idx]!);
      out[idx] = "";
      excludedLines++;
    }
  };

  for (let i = 0; i < out.length; i++) {
    const line = out[i] ?? "";
    if (RUST_INNER_CFG_TEST_RE.test(line)) {
      excludedBlocks++;
      for (let j = i; j < out.length; j++) maskLine(j);
      break;
    }
    if (!RUST_OUTER_CFG_TEST_RE.test(line)) continue;

    excludedBlocks++;
    let braceDepth = 0;
    let sawOpenBrace = false;
    let inDoubleQuote = false;
    let rawStringHashes = -1;
    let j = i;

    for (; j < out.length; j++) {
      const cur = out[j] ?? "";
      maskLine(j);
      let terminatedBySemi = false;
      for (let k = 0; k < cur.length; k++) {
        const ch = cur[k]!;
        if (rawStringHashes >= 0) {
          if (ch === '"') {
            let h = 0;
            while (h < rawStringHashes && cur[k + 1 + h] === "#") h++;
            if (h === rawStringHashes) {
              k += h;
              rawStringHashes = -1;
            }
          }
          continue;
        }
        if (inDoubleQuote) {
          if (ch === "\\") {
            k++;
          } else if (ch === '"') {
            inDoubleQuote = false;
          }
          continue;
        }
        if (ch === "r" && (k === 0 || !/[A-Za-z0-9_]/.test(cur[k - 1]!))) {
          let h = 0;
          while (cur[k + 1 + h] === "#") h++;
          if (cur[k + 1 + h] === '"') {
            k += 1 + h;
            rawStringHashes = h;
            continue;
          }
        }
        if (ch === '"') {
          inDoubleQuote = true;
          continue;
        }
        if (ch === "'") {
          // Skip Rust char literals like `'{'`, `'}'`, `'\''`, `'\n'`, `'\u{7b}'`, but NOT lifetimes like `'a`
          if (cur[k + 1] === "\\") {
            const closeIdx = cur.indexOf("'", k + 2);
            if (closeIdx > k && closeIdx - k <= 12) {
              k = closeIdx;
              continue;
            }
          } else if (cur[k + 2] === "'") {
            k += 2;
            continue;
          }
          continue;
        }
        if (ch === "{") {
          braceDepth++;
          sawOpenBrace = true;
        } else if (ch === "}") {
          braceDepth--;
          if (sawOpenBrace && braceDepth <= 0) break;
        } else if (ch === ";" && !sawOpenBrace) {
          // Semicolon-terminated item such as `#[cfg(test)] mod tests;` or `#[cfg(test)] use ...;`
          if (j > i || cur.indexOf("]") < k) {
            terminatedBySemi = true;
            break;
          }
        }
      }
      if (terminatedBySemi || (sawOpenBrace && braceDepth <= 0)) break;
    }
    i = j;
  }

  return { lines: out, maskedLines, excludedLines, excludedBlocks };
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Strip comments while preserving exact line breaks so line numbers remain 1:1. */
export function stripCommentsPreserveLines(src: string, ext: string): string {
  const preserveNewlines = (match: string) => match.replace(/[^\n]/g, " ");
  if (ext === ".py" || ext === ".pyi" || ext === ".rb" || ext === ".sh" || ext === ".yaml" || ext === ".yml" || ext === ".toml") {
    return src.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1|#[^\n]*/g, (m) => (m.startsWith("#") ? preserveNewlines(m) : m));
  }
  return src.replace(
    /`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (m) => (m.startsWith("//") || m.startsWith("/*") ? preserveNewlines(m) : m),
  );
}

function collectWorkspaceCodeFiles(root: string, maxFiles = MAX_SCAN_FILES): string[] {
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
        if (CODE_EDGE_EXTS.has(extname(name).toLowerCase())) {
          out.push(join(dir, name));
        }
      }
    }
  };
  walk(root, 0);
  return out;
}

function blankQuotedStrings(line: string): string {
  return line.replace(/`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
}

const FILE_WRITE_RE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|renameSync|rename|unlinkSync|unlink|rmSync|truncateSync|createWriteStream|WriteFile|Rename|Remove|fs::write|write_all|dump|save)\s*\(/;
const OPEN_WRITE_CALL_RE = /\bopen(?:Sync)?\s*\(/;
const OPEN_WRITE_MODE_RE = /\bopen(?:Sync)?\s*\([^)]*['"`][wa][^'"`]*['"`]/;
const SQL_WRITE_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE\s+[A-Za-z_"`[]+\s+SET|DELETE\s+FROM|REPLACE\s+INTO|VACUUM|DROP\s+TABLE|ALTER\s+TABLE|CREATE\s+TABLE)\b/i;
const SQL_READ_RE = /\bSELECT\b[\s\S]*?\bFROM\b|\bPRAGMA\b/i;
const SQL_TX_CONTROL_RE = /^\s*(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const SQL_CALLER_RE = /\b(?:prepare|prepare_cached|exec|execute|execute_batch|query|query_row|query_map|run|all|get|sql|sqlite|rusqlite|Connection|DatabaseSync|Database|db|conn|cursor|tx|stmt)\b/i;
const STORAGE_WRITE_RE = /\b(?:localStorage|sessionStorage)\.(?:setItem|removeItem|clear)\s*\(/;
const STORAGE_READ_RE = /\b(?:localStorage|sessionStorage)\.(?:getItem|key)\s*\(/;
const FILE_READ_OR_LOCK_RE = /\b(?:readFileSync|readFile|existsSync|statSync|stat|lstatSync|accessSync|openSync|open|createReadStream|ReadFile|fs::read|read_to_string|withFileLock|acquireLock|flock|lockfile)\s*\(/;
const DB_HANDLE_RE = /\b(?:DatabaseSync|better-sqlite3|sqlite3?|new\s+Database|sql\.Open|rusqlite::Connection|Connection::open(?:_with_flags|_in_memory)?|SqliteConnection::open|SqlitePool::connect)\b/i;
const DB_OP_RE = /\b(?:DatabaseSync|Database|sqlite3?|prepare|prepare_cached|exec|execute|execute_batch|query|query_row|query_map|open_with_flags)\s*\(/i;
const PATH_CONSTRUCT_RE = /\b(?:join|resolve|fromFileUrl|filepath\.Join|Path|PathBuf::from)\s*\(/;
const MUTATION_METHOD_RE = /\.(?:set|delete|clear|push|splice|pop|shift|unshift|add|put|write|exec|run|commit|save|remove|unlink)\s*\(/;
const TIMER_CONTEXT_RE = /\b(?:setInterval|setTimeout|cron|schedule|watchdog|ticker|newTicker|time\.Tick|threading\.Timer)\b/i;
const SYNC_SQLITE_RE = /\b(?:DatabaseSync|better-sqlite3|sqlite3|rusqlite|Connection::open(?:_with_flags)?|new\s+Database\b|PRAGMA\b|VACUUM\b|db\.exec\s*\(|db\.prepare\s*\(|\.(?:execute|execute_batch|prepare_cached)\s*\()/i;
const HTTP_HANDLER_RE = /\b(?:createServer|http\.Server|app\.(?:get|post|put|patch|delete|use|all)|router\.(?:get|post|put|patch|delete)|handleRequest|serveHttp|ServeHTTP|@app\.route|FastAPI|IncomingMessage|ServerResponse)\b/;
const LOCK_OR_ATOMIC_RE = /\b(?:lock|mutex|flock|proper-lockfile|acquireLock|withLock|withFileLock|BEGIN\s+IMMEDIATE|BEGIN\s+EXCLUSIVE|transaction|\.tmp\b|atomicWrite|renameSync)\b/i;
const PURE_IMPORT_OR_TYPE_RE = /^\s*(?:import\b|export\s+type\b|type\s+[A-Za-z_$]|interface\s+[A-Za-z_$]|from\s+\S+\s+import\b|use\s+)/;

function hasRealIoOrPathOp(combined: string, outsideStrings: string): boolean {
  if (
    FILE_WRITE_RE.test(outsideStrings)
    || FILE_READ_OR_LOCK_RE.test(outsideStrings)
    || STORAGE_WRITE_RE.test(outsideStrings)
    || STORAGE_READ_RE.test(outsideStrings)
    || DB_OP_RE.test(outsideStrings)
    || PATH_CONSTRUCT_RE.test(outsideStrings)
  ) {
    return true;
  }
  if ((SQL_WRITE_RE.test(combined) || SQL_READ_RE.test(combined)) && SQL_CALLER_RE.test(outsideStrings)) {
    return true;
  }
  return false;
}

/**
 * Single structural owner for detecting whether a code line performs a shared
 * DB, file, or browser-storage write (used by `unread-dependents.ts` Net 1).
 */
export function hasStateWriteSignal(rawLine: string, ext = ".ts"): boolean {
  const stripped = stripCommentsPreserveLines(String(rawLine ?? ""), ext);
  if (!stripped.trim() || PURE_IMPORT_OR_TYPE_RE.test(stripped)) return false;
  const outside = blankQuotedStrings(stripped);
  if (FILE_WRITE_RE.test(outside) || STORAGE_WRITE_RE.test(outside) || OPEN_WRITE_MODE_RE.test(stripped)) {
    return true;
  }
  if (SQL_WRITE_RE.test(stripped) && (SQL_CALLER_RE.test(outside) || DB_OP_RE.test(outside))) {
    return true;
  }
  return false;
}

function hasRealReadOp(combined: string, outsideStrings: string, isPathOrLiteral = false): boolean {
  if (
    FILE_READ_OR_LOCK_RE.test(outsideStrings)
    || STORAGE_READ_RE.test(outsideStrings)
    || /\b(?:prepare|query|getItem)\s*\(/i.test(outsideStrings)
    || (!isPathOrLiteral && /\.(?:get|has|all)\s*\(/.test(outsideStrings))
  ) {
    return true;
  }
  if (SQL_READ_RE.test(combined) && SQL_CALLER_RE.test(outsideStrings)) return true;
  return false;
}

function isWriteLine(
  combined: string,
  outsideStrings: string,
  targetTokens: string[],
  isPathOrLiteral: boolean,
  isBindingLine: boolean,
): boolean {
  if (FILE_WRITE_RE.test(outsideStrings) || STORAGE_WRITE_RE.test(outsideStrings)) return true;
  if (OPEN_WRITE_CALL_RE.test(outsideStrings) && OPEN_WRITE_MODE_RE.test(combined)) return true;
  if (SQL_WRITE_RE.test(combined) && SQL_CALLER_RE.test(outsideStrings)) return true;
  if (isBindingLine) return false;
  for (const tok of targetTokens) {
    if (!/^(?:(?:this|self)\.)?[A-Za-z_$][A-Za-z0-9_$]*$/.test(tok)) continue;
    const esc = escapeRe(tok);
    if (!isPathOrLiteral) {
      // Direct assignment on identifier state: `tok = ...` (not `==`, `===`, `!=`, `<=`, `>=`, `=>`), or `tok +=`, `tok++`
      const withoutDecl = outsideStrings.replace(
        new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=(?![=>])`, "g"),
        "",
      );
      if (new RegExp(`(?<![A-Za-z0-9_$.])${esc}\\s*(?:=(?![=>])|\\+=|-=|\\*=|\\/=|\\|\\|=|&&=|\\?\\?=|\\+\\+|--)`).test(withoutDecl)) {
        return true;
      }
      if (new RegExp(`(?<![A-Za-z0-9_$.])${esc}\\s*\\[[^\\]]+\\]\\s*=(?![=>])`).test(outsideStrings)) return true;
    }
    if (/\b(?:prepare|prepare_cached|exec|execute|execute_batch|query|query_row|query_map)\s*\(/i.test(outsideStrings)) {
      const sqlLit = /['"`]([^'"`]{3,200})['"`]/.exec(combined)?.[1];
      if (sqlLit && (SQL_READ_RE.test(sqlLit) || SQL_TX_CONTROL_RE.test(sqlLit)) && !SQL_WRITE_RE.test(combined)) continue;
      if (/\b(?:prepare|prepare_cached)\s*\(/i.test(outsideStrings) && !SQL_WRITE_RE.test(combined)) continue;
      if (/\b(?:exec|execute|execute_batch)\s*\(/i.test(outsideStrings) && !SQL_WRITE_RE.test(combined)) continue;
    }
    if (new RegExp(`(?<![A-Za-z0-9_$.])${esc}${MUTATION_METHOD_RE.source}`).test(outsideStrings)) return true;
  }
  return false;
}

function findEnclosingClassSpan(lines: string[], lineIdx: number, ext: string): { minLine: number; maxLine: number } {
  if (ext === ".py" || ext === ".pyi") {
    const indentOf = (s: string) => s.length - s.trimStart().length;
    const curInd = indentOf(lines[lineIdx] ?? "");
    let classStart = -1;
    let classInd = -1;
    for (let i = lineIdx - 1; i >= 0; i--) {
      const ln = lines[i]!;
      if (!ln.trim()) continue;
      const ind = indentOf(ln);
      if (ind < curInd && /^\s*class\s+[A-Za-z_]/.test(ln)) {
        classStart = i;
        classInd = ind;
        break;
      }
    }
    if (classStart < 0) return { minLine: 0, maxLine: lines.length - 1 };
    let classEnd = lines.length - 1;
    for (let i = classStart + 1; i < lines.length; i++) {
      const ln = lines[i]!;
      if (!ln.trim()) continue;
      if (indentOf(ln) <= classInd) {
        classEnd = i - 1;
        break;
      }
    }
    return { minLine: classStart, maxLine: classEnd };
  }

  const countB = (s: string) => {
    const noStr = blankQuotedStrings(s);
    let open = 0;
    let close = 0;
    for (const ch of noStr) {
      if (ch === "{") open++;
      else if (ch === "}") close++;
    }
    return { open, close };
  };

  let upDepth = 0;
  let classStart = -1;
  for (let i = lineIdx - 1; i >= 0; i--) {
    const ln = lines[i]!;
    const { open, close } = countB(ln);
    upDepth += close - open;
    if (upDepth < 0) {
      if (/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+[A-Za-z_$]/.test(ln)) {
        classStart = i;
        break;
      }
      upDepth = 0;
    }
  }
  if (classStart < 0) return { minLine: 0, maxLine: lines.length - 1 };
  let depth = 0;
  let started = false;
  for (let i = classStart; i < lines.length; i++) {
    const { open, close } = countB(lines[i]!);
    if (open > 0) started = true;
    depth += open - close;
    if (started && depth <= 0) return { minLine: classStart, maxLine: i };
  }
  return { minLine: classStart, maxLine: lines.length - 1 };
}

function detectContexts(
  lines: string[],
  idx: number,
  opts: {
    fileHasSyncSqlite: boolean;
    isWriter: boolean;
    targetIsSqlite: boolean;
    siteIsSqlite: boolean;
    outsideStrings: string;
  },
): StateContextTag[] {
  const tags: StateContextTag[] = [];
  const winStart = Math.max(0, idx - 14);
  const winEnd = Math.min(lines.length, idx + 8);
  const windowText = lines.slice(winStart, winEnd).join("\n");
  const curLine = lines[idx] ?? "";

  if (TIMER_CONTEXT_RE.test(windowText)) tags.push("timer/interval");
  const isSqliteContext = (opts.targetIsSqlite || opts.siteIsSqlite)
    && (opts.siteIsSqlite || SYNC_SQLITE_RE.test(curLine) || (opts.targetIsSqlite && opts.fileHasSyncSqlite && SYNC_SQLITE_RE.test(windowText)));
  if (isSqliteContext) tags.push("sync-sqlite");
  if (HTTP_HANDLER_RE.test(windowText)) tags.push("http-handler");
  if (
    opts.isWriter
    && (FILE_WRITE_RE.test(opts.outsideStrings) || (SQL_WRITE_RE.test(curLine) && SQL_CALLER_RE.test(opts.outsideStrings)))
    && !LOCK_OR_ATOMIC_RE.test(windowText)
  ) {
    tags.push("unlocked-write");
  }
  return tags;
}

/** Validate whether a target string is specific enough for `view: "state"`. */
export function isGenericStateTarget(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (/^\?[A-Za-z0-9_.-]+/.test(trimmed)) return false;
  if (!trimmed || trimmed.length < 3) return true;
  if (/[./\\:-]/.test(trimmed)) return false;
  return GENERIC_STATE_TARGETS.has(trimmed.toLowerCase());
}

const EXPLICIT_CONTRACT_TARGET_RE = /^(?:(?:qp|storage|ctx|env|http|sql|sym):.+|\?[A-Za-z0-9_.-]+|(?:localStorage|sessionStorage)\.[A-Za-z0-9_.-]+|(?:process\.env|import\.meta\.env|Bun\.env|env)\.[A-Za-z_][A-Za-z0-9_]*|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S+|Symbol\.for\(\s*['"`][^'"`]+['"`]\s*\))$/i;
const BARE_HTTP_ROUTE_CONTRACT_RE = /^\/[A-Za-z0-9._:@{}<>\[\]$*-]+(?:\/[A-Za-z0-9._:@{}<>\[\]$*-]+)+$/;
const ENV_CONST_CONTRACT_RE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/;
const CONTEXT_NAME_CONTRACT_RE = /^[A-Za-z_$][A-Za-z0-9_$]+Context$/;
const BARE_SQL_TABLE_CANDIDATE_RE = /^[a-z][a-z0-9_]{2,63}$/;

function isExplicitContractTarget(target: string): boolean {
  const t = target.trim();
  return EXPLICIT_CONTRACT_TARGET_RE.test(t) || BARE_HTTP_ROUTE_CONTRACT_RE.test(t);
}

function isCandidateContractTarget(target: string): boolean {
  const t = target.trim();
  return isExplicitContractTarget(t) || ENV_CONST_CONTRACT_RE.test(t) || CONTEXT_NAME_CONTRACT_RE.test(t) || BARE_SQL_TABLE_CANDIDATE_RE.test(t);
}

interface NativeContractRow {
  path?: string;
  line?: number;
  col?: number;
  symbol?: string | null;
  role?: string;
  isTest?: boolean;
  preview?: string;
}

interface NativeContractsResponse {
  ready?: boolean;
  contractsIndexed?: boolean;
  canonicalContract?: string | null;
  writers?: NativeContractRow[];
  readers?: NativeContractRow[];
}

function formatStateMapOutput(params: {
  target: string;
  effectiveWriters: StateAccessSite[];
  effectiveReaders: StateAccessSite[];
  risks: string[];
  unresolvedAccessors?: string[];
  excludedCfgTestFiles?: number;
  complete: boolean;
  source: "native-contract-graph" | "fallback-scan";
  canonicalContract?: string;
}): StateMapResult {
  const { target, effectiveWriters, effectiveReaders, risks, complete, source, canonicalContract } = params;
  const unresolvedAccessors = params.unresolvedAccessors ?? [];
  const excludedCfgTestFiles = params.excludedCfgTestFiles ?? 0;
  const writerFiles = new Set(effectiveWriters.map(w => w.path));
  const readerFiles = new Set(effectiveReaders.map(r => r.path));
  const methodLabel = source === "native-contract-graph" ? "native contract graph" : "lexical scan";
  const cfgTestNote = excludedCfgTestFiles > 0 ? ` (+${excludedCfgTestFiles} #[cfg(test)] excluded)` : "";
  const lines: string[] = [
    `[STATE MAP: ${target}] writers=${effectiveWriters.length} (${writerFiles.size} files) · readers=${effectiveReaders.length} (${readerFiles.size} files)${cfgTestNote} · method: ${methodLabel}${!complete ? " · INCOMPLETE (unresolved accessors)" : ""}`,
  ];
  const fmtSite = (s: StateAccessSite) => {
    const tagStr = s.contexts.length > 0 ? ` [${s.contexts.join(", ")}]` : "";
    const symStr = s.symbol ? ` (${s.symbol})` : "";
    return `  - ${s.path}:${s.line}${symStr}${tagStr} ${s.preview}`;
  };
  if (effectiveWriters.length === 0 && effectiveReaders.length === 0 && unresolvedAccessors.length === 0) {
    lines.push("  No non-comment writers or readers found in workspace.");
  } else {
    if (effectiveWriters.length > 0) {
      lines.push("Writers:");
      const shown = effectiveWriters.slice(0, 6);
      for (const w of shown) lines.push(fmtSite(w));
      if (effectiveWriters.length > shown.length) lines.push(`  … (+${effectiveWriters.length - shown.length} more writer(s))`);
    }
    if (effectiveReaders.length > 0 && lines.length < MAX_OUTPUT_LINES - 3) {
      lines.push("Readers:");
      const readerBudget = Math.max(1, Math.min(4, MAX_OUTPUT_LINES - lines.length - (risks.length > 0 ? Math.min(risks.length, 3) + 1 : 0)));
      const shown = effectiveReaders.slice(0, readerBudget);
      for (const r of shown) lines.push(fmtSite(r));
      if (effectiveReaders.length > shown.length && lines.length < MAX_OUTPUT_LINES - 1) {
        lines.push(`  … (+${effectiveReaders.length - shown.length} more reader(s))`);
      }
    }
    if (risks.length > 0 && lines.length < MAX_OUTPUT_LINES) {
      lines.push("Risks:");
      for (const risk of risks) {
        if (lines.length >= MAX_OUTPUT_LINES) break;
        lines.push(`  - ${risk}`);
      }
    }
    if (unresolvedAccessors.length > 0 && lines.length < MAX_OUTPUT_LINES) {
      lines.push(`Unresolved accessors (complete: false): ${unresolvedAccessors.slice(0, 4).join(", ")}${unresolvedAccessors.length > 4 ? ` (+${unresolvedAccessors.length - 4})` : ""}`);
    }
  }
  return {
    ok: true,
    target,
    complete,
    writers: effectiveWriters,
    readers: effectiveReaders,
    risks,
    source,
    ...(canonicalContract ? { canonicalContract } : {}),
    ...(unresolvedAccessors.length > 0 ? { unresolvedAccessors } : {}),
    ...(excludedCfgTestFiles > 0 ? { excludedCfgTestFiles } : {}),
    text: lines.slice(0, MAX_OUTPUT_LINES).join("\n"),
  };
}

async function tryNativeContractStateMap(
  target: string,
  candidateRoots: string[],
  includeTests: boolean,
  signal?: AbortSignal,
  includeExternalRepos = false,
): Promise<StateMapResult | undefined> {
  if (!isCandidateContractTarget(target)) return undefined;
  const isBareSqlCandidate = !isExplicitContractTarget(target)
    && !ENV_CONST_CONTRACT_RE.test(target.trim())
    && !CONTEXT_NAME_CONTRACT_RE.test(target.trim())
    && BARE_SQL_TABLE_CANDIDATE_RE.test(target.trim());
  const effectiveContractQuery = isBareSqlCandidate ? `sql:${target.trim()}` : target;
  let matchedRoot: string | undefined;
  let data: NativeContractsResponse | undefined;
  let sawCold = false;
  const queryOnce = async (root: string): Promise<NativeContractsResponse | undefined> => {
    const output = await callPiNav({
      root,
      operation: "pi_nav_graph_query",
      args: {
        op: "contracts",
        target: effectiveContractQuery,
        limit: 100,
        includeTests,
        ...(includeExternalRepos ? { includeExternalRepos: true } : {}),
      },
      timeoutMs: 1_500,
      signal,
    });
    return output?.structured?.data as NativeContractsResponse | undefined;
  };
  for (const root of candidateRoots) {
    try {
      let cand = await queryOnce(root);
      if ((!cand || cand.ready !== true || cand.contractsIndexed !== true) && (isExplicitContractTarget(target) || isBareSqlCandidate) && isSafeGraphSyncRoot(root)) {
        // Synchronous bounded warmup on cold/stale schema for explicit cross-stack protocol queries
        // (`POST /api/...`, `sql:orders`, `Symbol.for(...)`, `qp:*`, etc.) so Turn-1 hits immediately.
        try {
          await graphSyncWithPiNav({ root, timeoutMs: 2_500, signal });
          cand = await queryOnce(root);
        } catch {}
      }
      if (cand?.ready === true && cand?.contractsIndexed === true) {
        const hasHits = (cand.writers?.length ?? 0) + (cand.readers?.length ?? 0) > 0;
        if (!data || hasHits) {
          data = cand;
          matchedRoot = root;
          if (hasHits) break;
        }
      } else {
        sawCold = true;
      }
    } catch {
      // Try next candidate root
    }
  }
  if (!data || !matchedRoot || data.ready !== true || data.contractsIndexed !== true) {
    if (sawCold && candidateRoots[0]) scheduleBackgroundGraphWarmup(candidateRoots[0]);
    return undefined;
  }
  const scanRoot = matchedRoot;
  const rawWriters = Array.isArray(data.writers) ? data.writers : [];
  const rawReaders = Array.isArray(data.readers) ? data.readers : [];
  if (!isExplicitContractTarget(target) && rawWriters.length === 0 && rawReaders.length === 0) {
    return undefined;
  }

  // Lightweight context check ONLY on the few matched files (zero workspace walk!).
  const fileLinesCache = new Map<string, string[] | null>();
  const getMatchedLines = (rel: string): string[] | null => {
    if (fileLinesCache.has(rel)) return fileLinesCache.get(rel)!;
    try {
      const abs = resolve(scanRoot, rel);
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) {
        fileLinesCache.set(rel, null);
        return null;
      }
      const lines = normalizeToLF(stripBom(readFileSync(abs, "utf8")).text).split("\n");
      fileLinesCache.set(rel, lines);
      return lines;
    } catch {
      fileLinesCache.set(rel, null);
      return null;
    }
  };

  const toSite = (row: NativeContractRow, role: "WRITER" | "READER"): StateAccessSite | undefined => {
    const rel = normRel(String(row.path ?? ""));
    const line = Math.max(1, Number(row.line ?? 1));
    if (!rel) return undefined;
    const contexts: StateContextTag[] = [];
    const lines = getMatchedLines(rel);
    if (lines) {
      const win = lines.slice(Math.max(0, line - 15), Math.min(lines.length, line + 7)).join("\n");
      if (TIMER_CONTEXT_RE.test(win)) contexts.push("timer/interval");
      if (HTTP_HANDLER_RE.test(win)) contexts.push("http-handler");
    }
    return {
      path: rel,
      line,
      role,
      contexts,
      preview: String(row.preview ?? "").trim().replace(/\s+/g, " ").slice(0, 96),
      isTest: Boolean(row.isTest || row.role === "test" || row.role === "mock" || isTestLikePath(rel)),
      ...(typeof row.symbol === "string" && row.symbol ? { symbol: row.symbol } : {}),
    };
  };

  const writers = rawWriters.map(r => toSite(r, "WRITER")).filter((s): s is StateAccessSite => Boolean(s));
  const readers = rawReaders.map(r => toSite(r, "READER")).filter((s): s is StateAccessSite => Boolean(s));
  const writerFiles = new Set(writers.map(w => w.path));
  const risks: string[] = [];
  if (writerFiles.size >= 2) {
    risks.push(`multi-writer: ${writerFiles.size} distinct files mutate ${target}`);
  }
  const timerWriters = writers.filter(w => w.contexts.includes("timer/interval"));
  if (timerWriters.length > 0 && (writerFiles.size >= 2 || readers.length > 0)) {
    const first = timerWriters[0]!;
    risks.push(`timer/interval writer (${first.path}:${first.line}) can interleave with concurrent access`);
  }
  return formatStateMapOutput({
    target,
    effectiveWriters: writers,
    effectiveReaders: readers,
    risks,
    complete: true,
    source: "native-contract-graph",
    canonicalContract: typeof data.canonicalContract === "string" ? data.canonicalContract : undefined,
  });
}

interface BoundAlias {
  token: string;
  re: RegExp;
  minLine: number;
  maxLine: number;
  isSqlite: boolean;
}

/** Discovered cross-file accessor (path constant, path getter, handle factory, or mutator helper). */
interface StateAccessor {
  name: string;
  kind: "path_const" | "path_getter" | "handle_factory" | "writer_helper";
  path: string;
  line: number;
  isSqlite: boolean;
  resolvedSites: number;
}

interface EnclosingFunctionSpan {
  name: string;
  isExported: boolean;
  isAsync: boolean;
  startLine: number; // 0-based
  endLine: number;   // 0-based
}

const GENERIC_ACCESSOR_NAMES = new Set([
  ...GENERIC_STATE_TARGETS,
  "open", "close", "init", "load", "save", "read", "write", "create", "update", "delete",
  "reset", "clear", "start", "stop", "check", "parse", "format", "render", "handle", "process",
  "execute", "build", "fetch", "query", "getpath", "getfile", "getconfig", "getdata", "getdir",
  "constructor", "tostring", "valueof", "main", "setup", "teardown",
]);

function findEnclosingFunctionSpan(lines: string[], lineIdx: number, ext: string): EnclosingFunctionSpan | undefined {
  if (ext === ".py" || ext === ".pyi") {
    const indentOf = (s: string) => s.length - s.trimStart().length;
    const curInd = indentOf(lines[lineIdx] ?? "");
    for (let i = lineIdx; i >= 0; i--) {
      const ln = lines[i]!;
      if (!ln.trim()) continue;
      const ind = indentOf(ln);
      const m = /^\s*(async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(ln);
      if (m && (i === lineIdx || ind < curInd)) {
        let endLine = lines.length - 1;
        for (let j = i + 1; j < lines.length; j++) {
          if (!lines[j]!.trim()) continue;
          if (indentOf(lines[j]!) <= ind) { endLine = j - 1; break; }
        }
        return {
          name: m[2]!,
          isExported: !m[2]!.startsWith("_"),
          isAsync: Boolean(m[1]),
          startLine: i,
          endLine,
        };
      }
    }
    return undefined;
  }

  const countB = (s: string) => {
    const noStr = blankQuotedStrings(s);
    let open = 0;
    let close = 0;
    for (const ch of noStr) {
      if (ch === "{") open++;
      else if (ch === "}") close++;
    }
    return { open, close };
  };

  const matchFnHeader = (ln: string): { name: string; isExported: boolean; isAsync: boolean } | undefined => {
    let m = /^\s*(export\s+(?:default\s+)?)?(async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(ln);
    if (m?.[3]) return { name: m[3], isExported: Boolean(m[1]), isAsync: Boolean(m[2]) };
    m = /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=>/.exec(ln);
    if (m?.[2]) return { name: m[2], isExported: Boolean(m[1]), isAsync: Boolean(m[3]) };
    m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/.exec(ln);
    if (m?.[1]) return { name: m[1], isExported: /^\s*pub\b/.test(ln), isAsync: /\basync\b/.test(ln) };
    m = /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(ln);
    if (m?.[1]) return { name: m[1], isExported: /^[A-Z]/.test(m[1]), isAsync: false };
    return undefined;
  };

  const curHdr = matchFnHeader(lines[lineIdx] ?? "");
  if (curHdr) {
    let depth = 0;
    let started = false;
    let endLine = lineIdx;
    for (let j = lineIdx; j < lines.length; j++) {
      const { open, close } = countB(lines[j]!);
      if (open > 0) started = true;
      depth += open - close;
      endLine = j;
      if (started && depth <= 0) break;
      if (!started && j > lineIdx + 3) break;
    }
    return { ...curHdr, startLine: lineIdx, endLine };
  }

  let upDepth = 0;
  for (let i = lineIdx - 1; i >= 0; i--) {
    const ln = lines[i]!;
    const { open, close } = countB(ln);
    upDepth += close - open;
    if (upDepth < 0) {
      for (let h = i; h >= Math.max(0, i - 3); h--) {
        const hdr = matchFnHeader(lines[h]!);
        if (hdr) {
          let depth = 0;
          let started = false;
          let endLine = lines.length - 1;
          for (let j = h; j < lines.length; j++) {
            const b = countB(lines[j]!);
            if (b.open > 0) started = true;
            depth += b.open - b.close;
            if (started && depth <= 0) { endLine = j; break; }
          }
          return { ...hdr, startLine: h, endLine };
        }
      }
      upDepth = 0;
    }
  }
  return undefined;
}

function buildMultiLineStatementWindow(lines: string[], idx: number, maxExtraLines = 5): string {
  let acc = lines[idx] ?? "";
  const trimmed = acc.trim();
  let openParens = 0;
  let backticks = 0;
  const scanChars = (s: string) => {
    const noQuotes = s.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
    for (const ch of noQuotes) {
      if (ch === "(") openParens++;
      else if (ch === ")") openParens--;
      else if (ch === "`") backticks++;
    }
  };
  scanChars(acc);
  const needsMore = (cur: string, nextLine?: string): boolean => {
    if (openParens > 0 || backticks % 2 === 1) return true;
    const t = cur.trimEnd();
    if (/[=(,?:]$/.test(t)) return true;
    if (nextLine && /^\s*\.(?:prepare|exec|execute|query|run|get|all|then)\b/.test(nextLine)) return true;
    return false;
  };
  if (!needsMore(trimmed, lines[idx + 1])) return acc;
  for (let off = 1; off <= maxExtraLines && idx + off < lines.length; off++) {
    const next = lines[idx + off]!;
    acc += " " + next.trim();
    scanChars(next);
    if (!needsMore(next, lines[idx + off + 1]) && /;\s*$/.test(next.trim())) break;
    if (openParens <= 0 && backticks % 2 === 0 && !needsMore(next, lines[idx + off + 1])) break;
  }
  return acc;
}

/** Build a compact (`<=18`-line) cross-file shared-state matrix for a DB, config, lock, table, or store. */
export async function buildStateMap(
  rawTarget: string,
  options: { cwd?: string; limit?: number; signal?: AbortSignal; includeExternalRepos?: boolean; includeTests?: boolean } = {},
): Promise<StateMapResult> {
  const target = String(rawTarget ?? "").trim();
  if (!target || isGenericStateTarget(target)) {
    const error = `Target '${target}' is too generic for view:'state'; pass a specific DB/config/lock/table/store identifier (e.g. 'index.db', 'settings.json', 'cm-store.json', 'thinkingLevel').`;
    return {
      ok: false,
      target,
      complete: false,
      writers: [],
      readers: [],
      risks: [],
      text: `[STATE MAP: ${target || "(empty)"}]\nError: ${error}`,
      error,
    };
  }

  const baseCwd = options.cwd ?? process.cwd();
  let scanRoot = detectProjectRoot(baseCwd).root;
  try {
    scanRoot = realpathSync(scanRoot);
  } catch {
    scanRoot = resolve(scanRoot);
  }
  let canonBaseCwd = scanRoot;
  try {
    canonBaseCwd = realpathSync(baseCwd);
  } catch {
    canonBaseCwd = resolve(baseCwd);
  }
  if (!existsSync(scanRoot)) {
    const error = `Workspace root does not exist: ${scanRoot}`;
    return { ok: false, target, complete: false, writers: [], readers: [], risks: [], text: `[STATE MAP: ${target}]\nError: ${error}`, error };
  }

  const targetIsInTests = options.includeTests === true || isTestLikePath(target) || /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(target);
  // Native `<3ms` `pi-nav` `@contract` fast path (`qp:*`, `storage:*`, `ctx:*`, `env:*`).
  // Checks both the detected project root and explicit `cwd` (handles monorepo subpackages like `frontend/`).
  const contractCandidateRoots = canonBaseCwd !== scanRoot ? [canonBaseCwd, scanRoot] : [scanRoot];
  const nativeResult = await tryNativeContractStateMap(
    target,
    contractCandidateRoots,
    targetIsInTests,
    options.signal,
    Boolean(options.includeExternalRepos),
  );
  if (nativeResult) return nativeResult;

  const contractPrefixMatch = /^(?:(qp|storage|ctx|env):|\?)(.+)$/i.exec(target);
  const effectiveTarget = contractPrefixMatch ? contractPrefixMatch[2]!.trim() : target;
  const isPathOrLiteral = !contractPrefixMatch && /[./\\-]/.test(effectiveTarget);
  const targetIsSqlite = /\.(?:db|sqlite\d*)$/i.test(effectiveTarget);
  const baseName = isPathOrLiteral ? basename(effectiveTarget.replace(/^~[\\/]/, "")) : effectiveTarget;
  const storageKeyMatch = /^(localStorage|sessionStorage)\.([A-Za-z0-9_.-]+)$/i.exec(effectiveTarget);
  const primaryRe = storageKeyMatch
    ? new RegExp(
        `(?:${escapeRe(effectiveTarget)}|${escapeRe(storageKeyMatch[1]!)}\\.(?:getItem|setItem|removeItem)\\s*\\(\\s*['"\`]${escapeRe(storageKeyMatch[2]!)}['"\`])`,
        "i",
      )
    : isPathOrLiteral
      ? new RegExp(`(?:${escapeRe(effectiveTarget)}|${escapeRe(baseName)})`, "i")
      : new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(effectiveTarget)}(?![A-Za-z0-9_$])`);
  const purePathConstRhsRe = isPathOrLiteral
    ? new RegExp(`=\\s*['"\`][^'"\`\\n]*?(?:${escapeRe(effectiveTarget)}|${escapeRe(baseName)})['"\`]\\s*;?\\s*$`, "i")
    : null;

  const files = collectWorkspaceCodeFiles(scanRoot);
  const writers: StateAccessSite[] = [];
  const readers: StateAccessSite[] = [];
  const seenSite = new Set<string>();

  const accessorsByName = new Map<string, StateAccessor>();
  const fileCache = new Map<string, {
    rel: string;
    ext: string;
    isTest: boolean;
    raw: string;
    origLines: string[];
    stripped: string;
    strippedLines: string[];
    fileHasSyncSqlite: boolean;
    maskedCfgTestText: string;
  }>();
  const excludedCfgTestFiles = new Set<string>();
  let cachedRawBytes = 0;
  const MAX_CACHED_RAW_BYTES = 48 * 1024 * 1024;

  const eligibleFiles: Array<{ abs: string; rel: string; ext: string; isTest: boolean }> = [];
  for (const abs of files) {
    const rel = normRel(relative(scanRoot, abs));
    const isTest = isTestLikePath(rel);
    if (isTest && !targetIsInTests) continue;
    eligibleFiles.push({ abs, rel, ext: extname(abs).toLowerCase(), isTest });
  }

  const getFileRaw = (abs: string): string | undefined => {
    const existing = fileCache.get(abs);
    if (existing) return existing.raw;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
      return readFileSync(abs, "utf8");
    } catch {
      return undefined;
    }
  };

  const loadParsedFile = (entry: { abs: string; rel: string; ext: string; isTest: boolean }, rawOverride?: string) => {
    const cached = fileCache.get(entry.abs);
    if (cached) return cached;
    const raw = rawOverride ?? getFileRaw(entry.abs);
    if (raw === undefined) return undefined;
    const normalized = normalizeToLF(stripBom(raw).text);
    const commentStripped = stripCommentsPreserveLines(normalized, entry.ext);
    let strippedLines = commentStripped.split("\n");
    let maskedCfgTestText = "";
    if (entry.ext === ".rs" && !targetIsInTests) {
      const masked = maskRustCfgTestLines(strippedLines);
      if (masked.excludedBlocks > 0) {
        strippedLines = masked.lines;
        maskedCfgTestText = masked.maskedLines.join("\n");
      }
    }
    const stripped = strippedLines.join("\n");
    const parsed = {
      rel: entry.rel,
      ext: entry.ext,
      isTest: entry.isTest,
      raw,
      origLines: normalized.split("\n"),
      stripped,
      strippedLines,
      fileHasSyncSqlite: /\b(?:DatabaseSync|better-sqlite3|node:sqlite|sqlite3|rusqlite|Connection::open)\b/.test(stripped),
      maskedCfgTestText,
    };
    if (cachedRawBytes + raw.length <= MAX_CACHED_RAW_BYTES) {
      fileCache.set(entry.abs, parsed);
      cachedRawBytes += raw.length;
    }
    return parsed;
  };

  const NON_ALIAS_VARS = new Set([
    ...GENERIC_STATE_TARGETS,
    "content", "contents", "raw", "buf", "buffer", "json", "parsed", "body", "payload",
    "src", "source", "entry", "entries", "st", "stat", "stats", "ok", "exists", "found",
  ]);
  const DIRECT_CONTENT_READ_RE = /\b(?:readFileSync|readFile|read_to_string|ReadFile|existsSync|statSync|lstatSync|getItem)\s*\(/;

  const registerAccessor = (acc: Omit<StateAccessor, "resolvedSites">) => {
    if (acc.name.length < 4 || GENERIC_ACCESSOR_NAMES.has(acc.name.toLowerCase())) return;
    if (!accessorsByName.has(acc.name) && accessorsByName.size < 32) {
      accessorsByName.set(acc.name, { ...acc, resolvedSites: 0 });
    }
  };

  const recordSiteGlobal = (
    parsed: { rel: string; origLines: string[]; strippedLines: string[]; fileHasSyncSqlite: boolean; isTest: boolean },
    lineIdx: number,
    role: "WRITER" | "READER",
    outsideStrings: string,
    siteIsSqlite: boolean,
    attribution?: StateAccessor[],
  ): boolean => {
    const lineNo = lineIdx + 1;
    const key = `${parsed.rel}:${lineNo}`;
    if (seenSite.has(key)) return false;
    seenSite.add(key);
    const contexts = detectContexts(parsed.strippedLines, lineIdx, {
      fileHasSyncSqlite: parsed.fileHasSyncSqlite,
      isWriter: role === "WRITER",
      targetIsSqlite,
      siteIsSqlite,
      outsideStrings,
    });
    const preview = (parsed.origLines[lineIdx] ?? "").trim().replace(/\s+/g, " ").slice(0, 96);
    const site: StateAccessSite = { path: parsed.rel, line: lineNo, role, contexts, preview, isTest: parsed.isTest };
    if (role === "WRITER") writers.push(site);
    else readers.push(site);
    if (attribution) {
      for (const acc of attribution) acc.resolvedSites++;
    }
    return true;
  };

  const scanFileWithTriggers = (
    entry: { abs: string; rel: string; ext: string; isTest: boolean },
    raw: string,
    opts: {
      triggerRe: RegExp;
      isPrimaryPass: boolean;
      hopLevel: number;
      matchedAccessors?: StateAccessor[];
    },
  ) => {
    const parsed = loadParsedFile(entry, raw);
    if (!parsed) return;
    if (parsed.maskedCfgTestText && opts.triggerRe.test(parsed.maskedCfgTestText)) {
      excludedCfgTestFiles.add(parsed.rel);
    }
    const { rel, ext, strippedLines, fileHasSyncSqlite } = parsed;
    const triggerIsPathOrLiteral = opts.isPrimaryPass ? isPathOrLiteral : false;
    const anyMatchedSqlite = Boolean(opts.matchedAccessors?.some(a => a.isSqlite));
    const writerHelperAccessors = (opts.matchedAccessors ?? []).filter(a => a.kind === "writer_helper");

    const boundAliases: BoundAlias[] = [];
    const aliasTokensSet = new Set<string>();
    const targetBindingLines = new Set<number>();
    if (opts.isPrimaryPass && !isPathOrLiteral) aliasTokensSet.add(target);
    const addAlias = (tok: string, minLine: number, maxLine: number, isSqlite: boolean, lineIdx: number) => {
      const existing = boundAliases.find(a => a.token === tok && a.minLine === minLine && a.maxLine === maxLine);
      if (existing) {
        if (isSqlite) existing.isSqlite = true;
        targetBindingLines.add(lineIdx);
        return;
      }
      boundAliases.push({
        token: tok,
        re: new RegExp(`(?<![A-Za-z0-9_$.])${escapeRe(tok)}(?![A-Za-z0-9_$])`),
        minLine,
        maxLine,
        isSqlite,
      });
      aliasTokensSet.add(tok);
      targetBindingLines.add(lineIdx);
    };

    // Pass A: Direct trigger bindings + exported accessor discovery
    for (let i = 0; i < strippedLines.length; i++) {
      const sl = strippedLines[i]!;
      if (!sl.trim() || PURE_IMPORT_OR_TYPE_RE.test(sl)) continue;
      if (!opts.triggerRe.test(sl)) continue;
      const outside = blankQuotedStrings(sl);
      if (DIRECT_CONTENT_READ_RE.test(outside) && !DB_HANDLE_RE.test(outside)) continue;

      const validBindingRhs = opts.isPrimaryPass
        ? (isPathOrLiteral
            ? (hasRealIoOrPathOp(sl, outside) || Boolean(purePathConstRhsRe?.test(sl)))
            : (opts.triggerRe.test(outside) || hasRealIoOrPathOp(sl, outside)))
        : opts.triggerRe.test(outside);

      const isSqliteBinding = DB_HANDLE_RE.test(outside)
        || anyMatchedSqlite
        || (targetIsSqlite && (PATH_CONSTRUCT_RE.test(outside) || Boolean(purePathConstRhsRe?.test(sl))) && (fileHasSyncSqlite || opts.isPrimaryPass));

      if (validBindingRhs) {
        const memberM = /^\s*(this|self)\.([A-Za-z_$][A-Za-z0-9_$]{1,40})\s*=(?![=>])/.exec(outside);
        if (memberM?.[1] && memberM[2]) {
          const tok = `${memberM[1]}.${memberM[2]}`;
          const span = findEnclosingClassSpan(strippedLines, i, ext);
          addAlias(tok, span.minLine, span.maxLine, isSqliteBinding, i);
        } else {
          const bindM = /^\s*(export\s+|pub(?:\([^)]*\))?\s+)?(?:const|let(?:\s+mut)?|var|static)\s+([A-Za-z_$][A-Za-z0-9_$]{0,40})\s*(?::[^=]+)?=(?![=>])/.exec(outside)
            ?? /^\s*([A-Za-z_][A-Za-z0-9_]{0,40})\s*:?=\s*/.exec(outside);
          if (bindM?.[2] || bindM?.[1]) {
            const isExp = Boolean(bindM[2] ? bindM[1] : false);
            const tok = (bindM[2] ?? bindM[1])!;
            const fnSpan = findEnclosingFunctionSpan(strippedLines, i, ext);
            if (fnSpan) {
              if (tok.length >= 1 && !NON_ALIAS_VARS.has(tok.toLowerCase())) {
                addAlias(tok, fnSpan.startLine, fnSpan.endLine, isSqliteBinding, i);
              }
            } else if (tok.length >= 2 && !NON_ALIAS_VARS.has(tok.toLowerCase())) {
              addAlias(tok, 0, strippedLines.length - 1, isSqliteBinding, i);
            }
            if (opts.hopLevel === 0 && isExp && (PATH_CONSTRUCT_RE.test(outside) || Boolean(purePathConstRhsRe?.test(sl)))) {
              registerAccessor({
                name: tok,
                kind: "path_const",
                path: rel,
                line: i + 1,
                isSqlite: targetIsSqlite || isSqliteBinding,
              });
            }
          } else {
            // Single-line function inline binding, e.g. `export function writeProd() { const db = getDb(); db.exec(...); }`
            const inlineBindM = /[{;]\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{1,40})\s*(?::[^=]+)?=(?![=>])([^;]*)/.exec(outside);
            if (inlineBindM?.[1] && inlineBindM[2] && opts.triggerRe.test(inlineBindM[2]) && !NON_ALIAS_VARS.has(inlineBindM[1].toLowerCase())) {
              const fnSpan = findEnclosingFunctionSpan(strippedLines, i, ext);
              boundAliases.push({
                token: inlineBindM[1],
                re: new RegExp(`(?<![A-Za-z0-9_$.])${escapeRe(inlineBindM[1])}(?![A-Za-z0-9_$])`),
                minLine: fnSpan ? fnSpan.startLine : i,
                maxLine: fnSpan ? fnSpan.endLine : i,
                isSqlite: isSqliteBinding,
              });
              aliasTokensSet.add(inlineBindM[1]);
            }
          }
        }
      }

      // Hop 1 discovery: exported path getter function returning the literal/path
      if (opts.hopLevel === 0 && (PATH_CONSTRUCT_RE.test(outside) || Boolean(purePathConstRhsRe?.test(sl)) || /\breturn\b/.test(outside))) {
        if (!FILE_WRITE_RE.test(outside) && !FILE_READ_OR_LOCK_RE.test(outside) && !DB_HANDLE_RE.test(outside)) {
          const fnSpan = findEnclosingFunctionSpan(strippedLines, i, ext);
          if (fnSpan && fnSpan.isExported) {
            registerAccessor({
              name: fnSpan.name,
              kind: "path_getter",
              path: rel,
              line: fnSpan.startLine + 1,
              isSqlite: targetIsSqlite,
            });
          }
        }
      }

      // Hop 1/2 discovery: exported DB/handle factory
      if (opts.hopLevel <= 1 && DB_HANDLE_RE.test(outside)) {
        const fnSpan = findEnclosingFunctionSpan(strippedLines, i, ext);
        if (fnSpan && fnSpan.isExported) {
          registerAccessor({
            name: fnSpan.name,
            kind: "handle_factory",
            path: rel,
            line: fnSpan.startLine + 1,
            isSqlite: true,
          });
        }
      }
    }

    // Pass A2: Local derived aliases (`const db = new DatabaseSync(dbPath)` or ``const tmpPath = `${journalPath}.tmp` ``)
    if (boundAliases.length > 0) {
      const snapshotAliases = [...boundAliases];
      for (let i = 0; i < strippedLines.length; i++) {
        const sl = strippedLines[i]!;
        if (!sl.trim() || PURE_IMPORT_OR_TYPE_RE.test(sl)) continue;
        const outside = blankQuotedStrings(sl);
        const hitAlias = snapshotAliases.find(a => i >= a.minLine && i <= a.maxLine && (a.re.test(outside) || a.re.test(sl)));
        if (!hitAlias) continue;
        if (DIRECT_CONTENT_READ_RE.test(outside) && !DB_HANDLE_RE.test(outside)) continue;
        const derivesHandle = DB_HANDLE_RE.test(outside);
        const derivesPath = PATH_CONSTRUCT_RE.test(outside) || sl.includes("${" + hitAlias.token);
        if (!derivesHandle && !derivesPath) continue;
        const fnSpan = findEnclosingFunctionSpan(strippedLines, i, ext);
        const bindM = /^\s*(?:export\s+|pub(?:\([^)]*\))?\s+)?(?:const|let(?:\s+mut)?|var|static)\s+([A-Za-z_$][A-Za-z0-9_$]{0,40})\s*(?::[^=]+)?=(?![=>])/.exec(outside);
        if (bindM?.[1] && !NON_ALIAS_VARS.has(bindM[1].toLowerCase())) {
          if (fnSpan) {
            if (bindM[1].length >= 1) {
              addAlias(bindM[1], fnSpan.startLine, fnSpan.endLine, hitAlias.isSqlite || derivesHandle, i);
            }
          } else if (bindM[1].length >= 2) {
            addAlias(bindM[1], 0, strippedLines.length - 1, hitAlias.isSqlite || derivesHandle, i);
          }
        }
        if (opts.hopLevel <= 1 && derivesHandle) {
          if (fnSpan && fnSpan.isExported) {
            registerAccessor({
              name: fnSpan.name,
              kind: "handle_factory",
              path: rel,
              line: fnSpan.startLine + 1,
              isSqlite: true,
            });
          }
        }
      }
    }

    const aliasTokens = [...aliasTokensSet];
    const fileWritersBefore = writers.length;
    const fileWriterLineIdxs: number[] = [];

    // Pass B: Classify actual WRITER / READER sites across the file
    for (let i = 0; i < strippedLines.length; i++) {
      const sl = strippedLines[i]!;
      if (!sl.trim() || PURE_IMPORT_OR_TYPE_RE.test(sl)) continue;

      const combined = buildMultiLineStatementWindow(strippedLines, i, 5);
      const outsideStrings = blankQuotedStrings(combined);

      const directHit = opts.triggerRe.test(sl);
      const matchedAlias = !directHit
        ? boundAliases.find(a => i >= a.minLine && i <= a.maxLine && a.re.test(outsideStrings))
        : undefined;
      if (!directHit && !matchedAlias) continue;

      if (!opts.isPrimaryPass && /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+/.test(sl)) {
        const braceIdx = sl.indexOf("{");
        const inlineBody = braceIdx >= 0 ? sl.slice(braceIdx + 1).trim() : "";
        if (!inlineBody) continue;
        const bodyDirectHit = opts.triggerRe.test(inlineBody);
        const bodyAliasHit = boundAliases.some(a => i >= a.minLine && i <= a.maxLine && a.re.test(blankQuotedStrings(inlineBody)));
        if (!bodyDirectHit && !bodyAliasHit) continue;
      }

      const isBindingLine = targetBindingLines.has(i);
      const siteIsSqlite = Boolean(matchedAlias?.isSqlite)
        || anyMatchedSqlite
        || DB_HANDLE_RE.test(outsideStrings)
        || ((SQL_WRITE_RE.test(combined) || SQL_READ_RE.test(combined)) && SQL_CALLER_RE.test(outsideStrings));

      const matchedWriterHelper = writerHelperAccessors.find(wh =>
        new RegExp(`(?<![A-Za-z0-9_$.])${escapeRe(wh.name)}\\s*\\(`).test(outsideStrings),
      );
      if (matchedWriterHelper) {
        if (recordSiteGlobal(parsed, i, "WRITER", outsideStrings, siteIsSqlite, opts.matchedAccessors)) {
          fileWriterLineIdxs.push(i);
        }
        continue;
      }

      if (directHit) {
        if (opts.isPrimaryPass && isPathOrLiteral) {
          if (!hasRealIoOrPathOp(combined, outsideStrings)) continue;
        } else if (opts.isPrimaryPass) {
          const codeHit = opts.triggerRe.test(outsideStrings);
          if (!codeHit && !hasRealIoOrPathOp(combined, outsideStrings)) continue;
        } else {
          if (!opts.triggerRe.test(outsideStrings)) continue;
          const hasInlineIo = FILE_WRITE_RE.test(outsideStrings)
            || FILE_READ_OR_LOCK_RE.test(outsideStrings)
            || STORAGE_WRITE_RE.test(outsideStrings)
            || STORAGE_READ_RE.test(outsideStrings)
            || /\.(?:prepare|prepare_cached|exec|execute|execute_batch|query)\s*\(/i.test(outsideStrings)
            || ((SQL_WRITE_RE.test(combined) || SQL_READ_RE.test(combined)) && SQL_CALLER_RE.test(outsideStrings));
          if (!hasInlineIo) continue;
        }
      }

      const activeTokens = matchedAlias ? [matchedAlias.token] : aliasTokens;
      const writer = isWriteLine(combined, outsideStrings, activeTokens, triggerIsPathOrLiteral, isBindingLine);
      if (writer) {
        if (recordSiteGlobal(parsed, i, "WRITER", outsideStrings, siteIsSqlite, opts.matchedAccessors)) {
          fileWriterLineIdxs.push(i);
        }
      } else if (directHit) {
        const isPurePathOnly = PATH_CONSTRUCT_RE.test(outsideStrings) && !hasRealReadOp(combined, outsideStrings, isPathOrLiteral) && !DB_HANDLE_RE.test(outsideStrings);
        const isPureBinding = isBindingLine && !hasRealReadOp(combined, outsideStrings, isPathOrLiteral);
        if (!isPureBinding && !isPurePathOnly) {
          recordSiteGlobal(parsed, i, "READER", outsideStrings, siteIsSqlite, opts.matchedAccessors);
        }
      } else if (hasRealReadOp(combined, outsideStrings, isPathOrLiteral)) {
        recordSiteGlobal(parsed, i, "READER", outsideStrings, siteIsSqlite, opts.matchedAccessors);
      }
    }

    // Pass C: Exported writer helpers (e.g. `compactAuditJournal`) -> Hop 3 timer callers
    // Rust SQLite module pass: when a `.rs` file references a SQLite DB target (or its stem alongside
    // `Connection::open` / `rusqlite`) and holds methods writing via `conn.execute` / `execute_batch` / `prepare`,
    // surface all SQLite writer/reader sites inside that Rust DB owner file cleanly!
    if (
      targetIsSqlite
      && ext === ".rs"
      && opts.hopLevel <= 1
      && fileHasSyncSqlite
      && (
        opts.triggerRe.test(parsed.stripped)
        || (baseName && basename(rel, ".rs").toLowerCase() === basename(baseName, extname(baseName)).toLowerCase())
      )
    ) {
      for (let i = 0; i < strippedLines.length; i++) {
        const sl = strippedLines[i]!;
        if (!sl.trim() || PURE_IMPORT_OR_TYPE_RE.test(sl)) continue;
        const outsideSingle = blankQuotedStrings(sl);
        if (!/\b(?:execute_batch|execute|prepare|prepare_cached|query_row|query_map|Connection::open(?:_with_flags)?)\s*\(/.test(outsideSingle)) {
          continue;
        }
        const rustWindow = buildMultiLineStatementWindow(strippedLines, i, 12);
        const rustOutside = blankQuotedStrings(rustWindow);
        if (SQL_WRITE_RE.test(rustWindow)) {
          if (recordSiteGlobal(parsed, i, "WRITER", rustOutside, true, opts.matchedAccessors)) {
            fileWriterLineIdxs.push(i);
          }
        } else if (SQL_READ_RE.test(rustWindow)) {
          recordSiteGlobal(parsed, i, "READER", rustOutside, true, opts.matchedAccessors);
        }
      }
    }

    if (opts.hopLevel <= 1 && writers.length > fileWritersBefore) {
      const internalWriterFnNames = new Set<string>();
      for (const wIdx of fileWriterLineIdxs) {
        const fnSpan = findEnclosingFunctionSpan(strippedLines, wIdx, ext);
        if (!fnSpan) continue;
        internalWriterFnNames.add(fnSpan.name);
        if (fnSpan.isExported) {
          registerAccessor({
            name: fnSpan.name,
            kind: "writer_helper",
            path: rel,
            line: fnSpan.startLine + 1,
            isSqlite: anyMatchedSqlite || targetIsSqlite,
          });
        }
      }
      if (internalWriterFnNames.size > 0) {
        const internalRe = new RegExp(`(?<![A-Za-z0-9_$.])(?:${[...internalWriterFnNames].map(escapeRe).join("|")})\\s*\\(`);
        for (let i = 0; i < strippedLines.length; i++) {
          const outside = blankQuotedStrings(strippedLines[i]!);
          if (!internalRe.test(outside)) continue;
          const fnSpan = findEnclosingFunctionSpan(strippedLines, i, ext);
          if (fnSpan && fnSpan.isExported) {
            registerAccessor({
              name: fnSpan.name,
              kind: "writer_helper",
              path: rel,
              line: fnSpan.startLine + 1,
              isSqlite: anyMatchedSqlite || targetIsSqlite,
            });
          }
        }
      }
      // Also register sibling exported mutators in the same writer file (e.g. `compactAuditJournal(journalPath, max)`)
      for (let i = 0; i < strippedLines.length; i++) {
        const sl = strippedLines[i]!;
        const outside = blankQuotedStrings(sl);
        if (!FILE_WRITE_RE.test(outside) && !STORAGE_WRITE_RE.test(outside) && !(SQL_WRITE_RE.test(sl) && SQL_CALLER_RE.test(outside))) continue;
        const fnSpan = findEnclosingFunctionSpan(strippedLines, i, ext);
        if (fnSpan && fnSpan.isExported) {
          registerAccessor({
            name: fnSpan.name,
            kind: "writer_helper",
            path: rel,
            line: fnSpan.startLine + 1,
            isSqlite: anyMatchedSqlite || targetIsSqlite,
          });
        }
      }
    }
  };

  // Hop 0: Direct literal/identifier scan
  for (const entry of eligibleFiles) {
    if (options.signal?.aborted) break;
    const raw = getFileRaw(entry.abs);
    if (!raw || !primaryRe.test(raw)) continue;
    scanFileWithTriggers(entry, raw, { triggerRe: primaryRe, isPrimaryPass: true, hopLevel: 0 });
  }

  // Hops 1..2: Follow discovered exported path getters, path constants, handle factories, and writer helpers
  const tracedAccessorNames = new Set<string>();
  for (let hop = 1; hop <= 2; hop++) {
    if (options.signal?.aborted) break;
    const pending = [...accessorsByName.values()].filter(a => !tracedAccessorNames.has(a.name));
    if (pending.length === 0) break;
    for (const acc of pending) tracedAccessorNames.add(acc.name);

    const hopPattern = pending.map(a => escapeRe(a.name)).join("|");
    const hopRe = new RegExp(`(?<![A-Za-z0-9_$])(?:${hopPattern})(?![A-Za-z0-9_$])`);
    for (const entry of eligibleFiles) {
      if (options.signal?.aborted) break;
      const raw = getFileRaw(entry.abs);
      if (!raw || !hopRe.test(raw)) continue;
      const matchedAccs = pending.filter(a =>
        a.path !== entry.rel && new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(a.name)}(?![A-Za-z0-9_$])`).test(raw),
      );
      if (matchedAccs.length === 0) continue;
      const fileTriggerRe = new RegExp(`(?<![A-Za-z0-9_$])(?:${matchedAccs.map(a => escapeRe(a.name)).join("|")})(?![A-Za-z0-9_$])`);
      scanFileWithTriggers(entry, raw, {
        triggerRe: fileTriggerRe,
        isPrimaryPass: false,
        hopLevel: hop,
        matchedAccessors: matchedAccs,
      });
    }
  }

  // Sort prod sites first, then path + line
  const sortSites = (a: StateAccessSite, b: StateAccessSite) =>
    (a.isTest ? 1 : 0) - (b.isTest ? 1 : 0) || a.path.localeCompare(b.path) || a.line - b.line;
  writers.sort(sortSites);
  readers.sort(sortSites);

  const effectiveWriters = targetIsInTests ? writers : writers.filter(w => !w.isTest);
  const effectiveReaders = targetIsInTests ? readers : readers.filter(r => !r.isTest);

  const writerFiles = new Set(effectiveWriters.map(w => w.path));
  const readerFiles = new Set(effectiveReaders.map(r => r.path));
  const risks: string[] = [];

  if (writerFiles.size >= 2) {
    risks.push(`multi-writer: ${writerFiles.size} distinct files mutate ${target}`);
  }
  const timerWriters = effectiveWriters.filter(w => w.contexts.includes("timer/interval"));
  if (timerWriters.length > 0 && (writerFiles.size >= 2 || effectiveReaders.length > 0)) {
    const first = timerWriters[0]!;
    risks.push(`timer/interval writer (${first.path}:${first.line}) can interleave with concurrent access`);
  }
  const syncSqliteSites = [...effectiveWriters, ...effectiveReaders].filter(s => s.contexts.includes("sync-sqlite"));
  const jsTsSyncSqliteSites = syncSqliteSites.filter(s => isJsTsPath(s.path));
  const jsTsSyncSqliteFiles = new Set(jsTsSyncSqliteSites.map(s => s.path));
  const jsTsWriterFiles = new Set(effectiveWriters.filter(w => isJsTsPath(w.path)).map(w => w.path));
  const jsTsHttpSyncSqlite = jsTsSyncSqliteSites.filter(s => s.contexts.includes("http-handler"));
  if (jsTsHttpSyncSqlite.length > 0) {
    const first = jsTsHttpSyncSqlite[0]!;
    risks.push(`sync-sqlite calls inside HTTP handler (${first.path}:${first.line})`);
  } else if (jsTsSyncSqliteSites.length > 0 && jsTsWriterFiles.size >= 2) {
    risks.push(`sync-sqlite calls in ${jsTsSyncSqliteFiles.size} JS/TS files (${jsTsWriterFiles.size} writer files)`);
  }
  const unlockedWriters = effectiveWriters.filter(w => w.contexts.includes("unlocked-write"));
  if (unlockedWriters.length >= 2 && writerFiles.size >= 2) {
    risks.push(`unlocked-write: ${unlockedWriters.length} write sites lack lock or atomic-rename guard`);
  }

  // Detect READ -> await -> WRITE TOCTOU hazards inside the same async function
  const readAwaitWriteSeen = new Set<string>();
  const sitesByFile = new Map<string, { writers: StateAccessSite[]; readers: StateAccessSite[] }>();
  for (const w of effectiveWriters) {
    const bucket = sitesByFile.get(w.path) ?? { writers: [], readers: [] };
    bucket.writers.push(w);
    sitesByFile.set(w.path, bucket);
  }
  for (const r of effectiveReaders) {
    const bucket = sitesByFile.get(r.path) ?? { writers: [], readers: [] };
    bucket.readers.push(r);
    sitesByFile.set(r.path, bucket);
  }
  for (const [relPath, bucket] of sitesByFile.entries()) {
    if (bucket.writers.length === 0 || bucket.readers.length === 0) continue;
    const absPath = resolve(scanRoot, relPath);
    const parsed = fileCache.get(absPath);
    if (!parsed) continue;
    for (const r of bucket.readers) {
      const fnSpan = findEnclosingFunctionSpan(parsed.strippedLines, r.line - 1, parsed.ext);
      if (!fnSpan || !fnSpan.isAsync) continue;
      const fnKey = `${relPath}:${fnSpan.startLine}`;
      if (readAwaitWriteSeen.has(fnKey)) continue;
      const fnText = parsed.strippedLines.slice(fnSpan.startLine, fnSpan.endLine + 1).join("\n");
      if (LOCK_OR_ATOMIC_RE.test(fnText)) continue;
      for (const w of bucket.writers) {
        if (w.line <= r.line || w.line - 1 > fnSpan.endLine) continue;
        let awaitLine = -1;
        for (let lnIdx = r.line - 1; lnIdx <= w.line - 1; lnIdx++) {
          if (/\bawait\b/.test(blankQuotedStrings(parsed.strippedLines[lnIdx] ?? ""))) {
            awaitLine = lnIdx + 1;
            break;
          }
        }
        if (awaitLine > 0) {
          readAwaitWriteSeen.add(fnKey);
          risks.push(`READ_AWAIT_WRITE: ${relPath}:${r.line} -> await L${awaitLine} -> write L${w.line} in ${fnSpan.name}() (TOCTOU risk)`);
          break;
        }
      }
    }
  }

  // Honesty Law: track accessors (getters/factories/consts) whose downstream callers couldn't be resolved
  const accessors = [...accessorsByName.values()];
  if (effectiveWriters.length > 0 || effectiveReaders.length > 0) {
    for (const acc of accessors) {
      if (acc.resolvedSites > 0) continue;
      const accRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(acc.name)}(?![A-Za-z0-9_$])`);
      for (const downstream of accessors) {
        if (downstream.resolvedSites <= 0 || downstream.path === acc.path) continue;
        const parsedDown = fileCache.get(resolve(scanRoot, downstream.path));
        if (parsedDown && accRe.test(parsedDown.stripped)) {
          acc.resolvedSites += downstream.resolvedSites;
          break;
        }
      }
    }
  }
  const unresolvedAccessors = accessors
    .filter(a => a.kind !== "writer_helper" && a.resolvedSites === 0)
    .map(a => `${a.path}:${a.line} (${a.name})`);
  const complete = unresolvedAccessors.length === 0
    && !(effectiveWriters.length === 0 && effectiveReaders.length === 0 && accessors.length > 0);

  // Format strictly <= 18 lines
  return formatStateMapOutput({
    target,
    effectiveWriters,
    effectiveReaders,
    risks,
    unresolvedAccessors,
    excludedCfgTestFiles: excludedCfgTestFiles.size,
    complete,
    source: "fallback-scan",
  });
}
