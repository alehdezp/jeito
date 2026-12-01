#!/usr/bin/env node
// Post-Session Transcript Flight Recorder & Outcome Observatory ($0, <300-500ms)
// Scans Pi `.jsonl` session transcripts, stratifies by `(jeito_rev, model, project)`,
// and tracks 6 outcome & canary metrics (never raw token/turn vanity counts):
//   1. Canary 1 — Empty/Degenerate Return Detector (codemode node/python3, grep, read)
//   2. Canary 2 — First-Try `edit` Land Rate (overall + .tsx), 5-Turn Same-Region Re-Edit Rate,
//                 & Withheld Syntax Diagnostic Count (hard 0 invariant)
//   3. Canary 3 — Causal Escape Pair Extractor (`T_jeito -> T_bash_escape` within <=2 turns)
//   4. Canary 4 — `read` Not-Found -> [FUZZY-RESOLVED] Recovery Rate & Cross-Worktree `cd` Share
//   5. Canary 5 — `jobs(wait: 0)` Unsettled Zero-Delta Spin-Poll Detector (>=3 consecutive polls)
//   6. Need-Normalized Denominator (`locate_owner | trace_callers_or_deps | read_logic |
//      check_doc_or_adr | external_spec | mutate_code | run_tests_or_qa`)

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const DEFAULT_SESSIONS_DIR = join(homedir(), ".pi", "agent", "sessions");

const NL_BYTE = 10;
const BUF_TYPE_SESSION = Buffer.from('"type":"session"');
const BUF_TYPE_MODEL = Buffer.from('"type":"model_change"');
const BUF_ROLE_SYSTEM = Buffer.from('"role":"system"');
const BUF_ROLE_ASSISTANT = Buffer.from('"role":"assistant"');
const BUF_ROLE_TOOL = Buffer.from('"role":"toolResult"');
const BUF_IMAGE_TYPE = Buffer.from('"type":"image"');
const BUF_WITHHELD = Buffer.from("Supplemental detail withheld");
const BUF_SYNTAX_REFUSED = Buffer.from("syntax_regression_refused");
const BUF_FUZZY_RESOLVED = Buffer.from("[FUZZY-RESOLVED]");
const BUF_READ_REFUSED = Buffer.from("Read refused");
const BUF_JEITO_REV_MARKER = Buffer.from("jeito_rev");

const JEITO_TOOLS = new Set([
  "grep",
  "read",
  "refs",
  "edit",
  "write",
  "find",
  "ls",
  "diff",
  "codemode",
  "docs_search",
  "web_search",
  "web_fetch",
]);

const WATCHED_EMPTY_TOOLS = new Set(["codemode", "grep", "read", "refs", "docs_search"]);

const ESCAPE_JEITO_TOOLS = new Set([
  "grep",
  "read",
  "refs",
  "edit",
  "codemode",
  "docs_search",
  "find",
  "ls",
]);

export const NEED_CLASSES = [
  "locate_owner",
  "trace_callers_or_deps",
  "read_logic",
  "check_doc_or_adr",
  "external_spec",
  "mutate_code",
  "run_tests_or_qa",
];

// ---------------------------------------------------------------------------
// Extraction & Normalization Helpers
// ---------------------------------------------------------------------------

export function extractJeitoRev(text) {
  if (!text) return null;
  const m = /(?:^|[\s"'`]|\\n)jeito_rev\s*:\s*(?:\\?["'])?([A-Fa-f0-9]{6,16})(?:\\?["'])?/i.exec(String(text));
  return m ? m[1].toUpperCase() : null;
}

export function extractProjectInfo(cwd, filePath = "") {
  const rawCwd = String(cwd ?? "").trim();
  const normalized = rawCwd.replace(/\\/g, "/").replace(/\/+$/, "");

  let hostKind = "local";
  let project = "unknown";

  if (normalized) {
    if (normalized.includes("/.t3/worktrees/")) {
      hostKind = "t3";
      const m = /\/\.t3\/worktrees\/([^/]+)/.exec(normalized);
      project = m ? m[1] : basename(normalized);
    } else if (normalized.includes("/.herdr/worktrees/")) {
      hostKind = "herdr";
      const m = /\/\.herdr\/worktrees\/([^/]+)/.exec(normalized);
      project = m ? m[1] : basename(normalized);
    } else if (normalized.includes("-worktrees/")) {
      hostKind = "worktree";
      const m = /\/([^/]+)-worktrees\//.exec(normalized);
      project = m ? m[1] : basename(normalized);
    } else if (normalized.startsWith("/tmp/") || normalized.startsWith("/private/tmp/")) {
      hostKind = "tmp";
      const parts = normalized.split("/").filter(Boolean);
      const idx = parts.indexOf("tmp");
      project = parts[idx + 1] ?? basename(normalized);
    } else {
      project = basename(normalized) || "unknown";
    }
  } else if (filePath) {
    const dir = basename(dirname(filePath));
    const cleaned = dir.replace(/^--+|--+$/g, "");
    const parts = cleaned.split("-").filter(Boolean);
    project = parts.slice(-2).join("-") || "unknown";
  }

  return { project, hostKind, cwd: normalized };
}

function parseSinceMs(since) {
  if (!since) return null;
  if (typeof since === "number" && Number.isFinite(since)) return since;
  const raw = String(since).trim();
  if (!raw) return null;
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : raw;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    throw new Error(`Invalid --since value "${since}" (expected YYYY-MM-DD or ISO timestamp)`);
  }
  return ts;
}

function extractFilenameDateMs(fileName) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(fileName);
  if (!m) return null;
  const ts = Date.parse(`${m[1]}T00:00:00Z`);
  return Number.isNaN(ts) ? null : ts;
}

function isPiEncodedDir(name) {
  return name.startsWith("--") && name.endsWith("--") && name.length > 6;
}

function normalizeFilterToken(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function dirMayMatchProject(dirName, projectFilter) {
  if (!projectFilter) return true;
  if (!isPiEncodedDir(dirName)) return true; // non-encoded (e.g. fixture dirs): inspect header cwd
  const lcDir = dirName.toLowerCase();
  const lcFilter = projectFilter.toLowerCase();
  if (lcDir.includes(lcFilter)) return true;
  const normFilter = normalizeFilterToken(projectFilter);
  if (normFilter && normalizeFilterToken(dirName).includes(normFilter)) return true;
  return false;
}

function readHeaderLine(filePath) {
  try {
    // Only need the first line for header cwd & session id
    const text = readFileSync(filePath, { encoding: "utf8", flag: "r" });
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : text;
  } catch {
    return "";
  }
}

export function discoverSessionFiles(options = {}) {
  const sessionsDir = resolve(options.sessionsDir ?? DEFAULT_SESSIONS_DIR);
  const projectFilter = options.projectFilter ? String(options.projectFilter).trim() : "";
  const sinceMs = parseSinceMs(options.since);
  const limit = options.limit ? Number(options.limit) : null;

  if (!existsSync(sessionsDir)) return [];

  const candidates = [];

  function walk(dir, depth) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth === 0 && projectFilter && !dirMayMatchProject(ent.name, projectFilter)) {
          continue;
        }
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        if (sinceMs !== null) {
          const fnMs = extractFilenameDateMs(ent.name);
          if (fnMs !== null) {
            if (fnMs < sinceMs) continue;
          } else {
            try {
              if (statSync(full).mtimeMs < sinceMs) continue;
            } catch {
              continue;
            }
          }
        }
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        candidates.push({
          path: full,
          name: ent.name,
          dirName: basename(dir),
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      }
    }
  }

  walk(sessionsDir, 0);

  // Deduplicate by session UUID suffix in filename when present (keeps largest/newest copy)
  const deduped = new Map();
  for (const item of candidates) {
    const uuidMatch = /_([0-9a-f-]{16,})\.jsonl$/i.exec(item.name);
    const key = uuidMatch ? uuidMatch[1] : item.path;
    const prev = deduped.get(key);
    if (!prev || item.size > prev.size || (item.size === prev.size && item.mtimeMs > prev.mtimeMs)) {
      deduped.set(key, item);
    }
  }

  let list = [...deduped.values()].sort((a, b) => b.mtimeMs - a.mtimeMs || b.size - a.size);

  // If projectFilter is set and any files came from non-encoded dirs, check header cwd
  if (projectFilter) {
    const lcFilter = projectFilter.toLowerCase();
    const normFilter = normalizeFilterToken(projectFilter);
    list = list.filter(item => {
      if (isPiEncodedDir(item.dirName)) return true; // already matched by dirMayMatchProject
      if (item.path.toLowerCase().includes(lcFilter)) return true;
      const first = readHeaderLine(item.path);
      if (first.toLowerCase().includes(lcFilter)) return true;
      if (normFilter && normalizeFilterToken(first).includes(normFilter)) return true;
      return false;
    });
  }

  if (limit && limit > 0 && list.length > limit) {
    list = list.slice(0, limit);
  }
  return list;
}

// ---------------------------------------------------------------------------
// Edit DSL & Tool Result Parsers
// ---------------------------------------------------------------------------

export function parseEditOps(inputText) {
  const ops = [];
  const text = String(inputText ?? "");
  let currentFile = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const hdr = /^\[([^\]#]+)#([0-9A-Fa-f]{4,16})\]/.exec(line);
    if (hdr) {
      currentFile = hdr[1].trim();
      continue;
    }
    const rep = /^(REPLACE|DELETE)\s+(\d+)(?:\.\.(\d+))?\s*:?/.exec(line);
    if (rep) {
      ops.push({
        file: currentFile,
        kind: rep[1],
        start: Number(rep[2]),
        end: rep[3] ? Number(rep[3]) : Number(rep[2]),
      });
      continue;
    }
    const ins = /^INSERT\s+(BEFORE|AFTER)\s+(\d+)\s*:?/.exec(line);
    if (ins) {
      const ln = Number(ins[2]);
      ops.push({ file: currentFile, kind: `INSERT_${ins[1]}`, start: ln, end: ln });
      continue;
    }
    const sym = /^(?:REPLACE|DELETE|INSERT\s+(?:BEFORE|AFTER))\s+(?:SYMBOL|BLOCK)\s+([^\s:]+)/.exec(line);
    if (sym) {
      ops.push({ file: currentFile, kind: "AST_OP", symbol: sym[1], start: null, end: null });
      continue;
    }
    if (/^(?:REPLACE\s+MATCH|MATCH)\s*:/.test(line)) {
      ops.push({ file: currentFile, kind: "MATCH", start: null, end: null });
    }
  }
  // If header existed with no parsed ops, still track file
  if (ops.length === 0 && currentFile) {
    ops.push({ file: currentFile, kind: "UNKNOWN", start: null, end: null });
  }
  return ops;
}

function extractEditFiles(args, resultText) {
  const files = new Set();
  if (typeof args?.input === "string") {
    for (const op of parseEditOps(args.input)) {
      if (op.file) files.add(op.file);
    }
  }
  if (Array.isArray(args?.edits)) {
    for (const e of args.edits) {
      if (e?.file) files.add(String(e.file));
    }
  }
  if (files.size === 0 && resultText) {
    const m = /\[([^\]#]+)#([0-9A-Fa-f]{4,16})\]/.exec(resultText);
    if (m) files.add(m[1].trim());
    const fm = /^failed\s+([^\s:]+):/m.exec(resultText);
    if (fm) files.add(fm[1].trim());
  }
  return [...files];
}

function isTsxFile(filePath) {
  const ext = extname(String(filePath ?? "")).toLowerCase();
  return ext === ".tsx";
}

function isEditFailure(resultText, isError) {
  if (isError) return true;
  const t = String(resultText ?? "");
  return (
    /^failed\s+/m.test(t) ||
    /syntax_regression_refused|Syntax check refused edit|Edit rejected:|HELD:\s*(?:stale|unseen)|unknown_hash|stale_hash|Validation failed for tool "edit"|no_retry_available|file_not_found/i.test(t)
  );
}

function isWithheldSyntaxDiagnostic(resultText) {
  const t = String(resultText ?? "");
  return (
    /syntax_regression_refused/i.test(t) &&
    /Supplemental detail withheld(?::\s*text budget)?/i.test(t)
  );
}

function rangesOverlap(a, b, margin = 2) {
  if (a.start !== null && a.end !== null && b.start !== null && b.end !== null) {
    return a.start - margin <= b.end && b.start - margin <= a.end;
  }
  if (a.symbol && b.symbol && a.symbol === b.symbol) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Canary 1: Empty / Degenerate Return Detector
// ---------------------------------------------------------------------------

export function isDegenerateEmptyReturn(toolName, args, resultText, isError, hasImage = false) {
  if (isError || hasImage) return false;
  if (!WATCHED_EMPTY_TOOLS.has(toolName)) return false;

  const trimmed = String(resultText ?? "").trim();
  if (
    trimmed === "" ||
    trimmed === "[]" ||
    trimmed === "{}" ||
    trimmed === '""' ||
    trimmed === "''" ||
    trimmed === "null" ||
    trimmed === "undefined"
  ) {
    return true;
  }

  if (toolName === "codemode") {
    // Native node/python3 often wraps output as "bash | <payload>"
    if (/^bash\s*\|\s*(?:\[\]|""|''|\{\}|null|undefined)?\s*$/i.test(trimmed)) {
      return true;
    }
    // QuickJS / wrapped codemode completion with empty Output block
    const m = /^Script completed[\s\S]*?Output:\s*([\s\S]*)$/i.exec(trimmed);
    if (m) {
      const body = m[1].trim();
      if (
        body === "" ||
        body === "[]" ||
        body === "{}" ||
        body === '""' ||
        body === "''" ||
        body === "null" ||
        body === "undefined"
      ) {
        return true;
      }
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Canary 3: Causal Escape Pair Extractor (`T_jeito -> T_bash_escape`)
// ---------------------------------------------------------------------------

const BASH_ESCAPE_RE =
  /(?:^|[\s;&|(`])(rg|grep|egrep|fgrep|sed|cat|head|tail|awk|perl|nl)\b|\bnode\s+-e\b|\bpython3?\s+-c\b/;

const STOP_TOKENS = new Set([
  "src",
  "lib",
  "app",
  "test",
  "tests",
  "index",
  "main",
  "file",
  "files",
  "path",
  "code",
  "true",
  "false",
  "null",
  "const",
  "function",
  "return",
  "import",
  "export",
  "frontend",
  "backend",
  "scripts",
  "utils",
  "types",
  "components",
  "json",
  "yaml",
]);

function extractTargetTokensFromJeitoCall(toolName, args) {
  const tokens = new Set();
  const paths = [];

  const addPath = raw => {
    if (!raw || typeof raw !== "string") return;
    const cleaned = raw.split(/[:#]/)[0].trim();
    if (!cleaned) return;
    paths.push(cleaned);
    const base = basename(cleaned);
    if (base && base.length >= 3) tokens.add(base.toLowerCase());
    const stem = base.replace(/\.[^.]+$/, "");
    if (stem && stem.length >= 3 && !STOP_TOKENS.has(stem.toLowerCase())) {
      tokens.add(stem.toLowerCase());
    }
    const segs = cleaned.split("/").filter(Boolean);
    if (segs.length >= 2) {
      tokens.add(segs.slice(-2).join("/").toLowerCase());
    }
  };

  const addQueryTokens = raw => {
    if (!raw || typeof raw !== "string") return;
    // Split on regex/whitespace separators to get concrete query anchors
    const parts = raw.split(/[^A-Za-z0-9_.-]+/).filter(p => p.length >= 3);
    for (const p of parts) {
      const lp = p.toLowerCase();
      if (!STOP_TOKENS.has(lp)) tokens.add(lp);
    }
  };

  if (args && typeof args === "object") {
    addPath(args.path);
    if (Array.isArray(args.paths)) args.paths.forEach(addPath);
    if (typeof args.paths === "string") addPath(args.paths);
    if (args.target) {
      const [p, sym] = String(args.target).split(":");
      addPath(p);
      if (sym) addQueryTokens(sym);
    }
    if (args.pattern) addQueryTokens(args.pattern);
    if (args.query) addQueryTokens(args.query);
    if (args.symbol) addQueryTokens(args.symbol);
    if (toolName === "edit" && typeof args.input === "string") {
      for (const f of extractEditFiles(args, "")) addPath(f);
    }
    if (toolName === "codemode" && typeof args.code === "string") {
      const strMatches = args.code.match(/["'`]([^"'`\n]{3,120})["'`]/g) ?? [];
      for (const sm of strMatches.slice(0, 12)) {
        const inner = sm.slice(1, -1);
        if (inner.includes("/") || /\.[a-z]{1,4}$/i.test(inner)) addPath(inner);
        else addQueryTokens(inner);
      }
    }
  }

  return { tokens: [...tokens], paths };
}

function classifyJeitoFailureForEscape(toolName, args, resultText, isError) {
  const t = String(resultText ?? "");
  if (isError) return "tool_error";
  if (isDegenerateEmptyReturn(toolName, args, t, false, false)) return "empty_return";
  if (/Read refused|Edit rejected|syntax_regression_refused|^failed\s+/im.test(t)) return "refused";
  if (/timed?\s*out|ETIMEDOUT|timeout/i.test(t)) return "timeout";
  if (toolName === "grep" && /\b0\s+(?:occurrences|matches)\b|No matches/i.test(t)) return "zero_matches";
  if (toolName === "docs_search" && /\b0\s+(?:hits|results)\b|No matching/i.test(t)) return "zero_matches";
  if (toolName === "refs" && /not found|0\s+callers|unresolved/i.test(t)) return "unresolved";
  return null;
}

function matchBashEscape(bashCommand, failedEvent) {
  const cmd = String(bashCommand ?? "");
  if (!BASH_ESCAPE_RE.test(cmd)) return null;
  const lcCmd = cmd.toLowerCase();
  const matched = [];
  for (const tok of failedEvent.tokens) {
    if (tok.length >= 3 && lcCmd.includes(tok)) {
      matched.push(tok);
    }
  }
  return matched.length > 0 ? matched : null;
}

// ---------------------------------------------------------------------------
// Canary 4: Cross-Worktree `cd` Detector
// ---------------------------------------------------------------------------

function isCrossWorktreeCd(bashCommand, sessionCwd) {
  const cmd = String(bashCommand ?? "").trim();
  const m = /^(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*cd\s+["']?(\/[^\s"'&;|]+)/.exec(cmd);
  if (!m) return false;
  const targetDir = m[1].replace(/\/+$/, "");
  const curCwd = String(sessionCwd ?? "").replace(/\/+$/, "");
  if (!curCwd) return true;
  if (targetDir === curCwd || targetDir.startsWith(`${curCwd}/`)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Canary 5: `jobs(wait: 0)` Spin-Poll Helpers
// ---------------------------------------------------------------------------

function parseJobStatus(resultText) {
  const text = String(resultText ?? "");
  const firstLineEnd = text.indexOf("\n");
  const header = firstLineEnd >= 0 ? text.slice(0, firstLineEnd) : text;
  const body = firstLineEnd >= 0 ? text.slice(firstLineEnd + 1).trim() : "";

  const m = /^(job-\d+)\s+\[([^\]]+)\]/i.exec(header.trim());
  const jobId = m ? m[1] : null;
  const state = m ? m[2].toLowerCase() : null;
  const settled = state
    ? /^(completed|failed|cancelled|canceled|killed|exited|done|stopped|error)$/.test(state)
    : /sent SIG(?:KILL|TERM)/i.test(header);
  const unsettled = state ? /^(running|pending|starting|queued|in_progress)$/.test(state) : false;

  const isExplicitNoDelta =
    body === "" ||
    /^\(no\s+(?:new\s+)?output\)$/i.test(body) ||
    /^no\s+new\s+output$/i.test(body);

  return { jobId, state, settled, unsettled, body, isExplicitNoDelta };
}

// ---------------------------------------------------------------------------
// Need-Normalized Turn Intent Classifier (Heuristic + Optional S1 Hook)
// ---------------------------------------------------------------------------

export function classifyTurnNeedHeuristic(preCallText, toolCalls = []) {
  const text = String(preCallText ?? "").trim();
  const lc = text.toLowerCase();

  // 1. Check pre-call assistant intent text FIRST (independent of tool choice!)
  if (text.length >= 6) {
    if (
      /\b(adr|architecture doc|readme|design doc|living doc|documentation|policy doc|docs_search|protocol|AGENTS\.md|ATLAS\.md)\b/i.test(text) &&
      !/\b(edit|write|patch|update|fix)\b.*\b(code|tsx|ts|py|rs|go)\b/i.test(text)
    ) {
      return "check_doc_or_adr";
    }
    if (
      /\b(external|openapi|rfc|spec|web_search|web_fetch|upstream|official docs|library docs|changelog|release notes|npm|github repo|documentation online)\b/i.test(text)
    ) {
      return "external_spec";
    }
    if (
      /\b(callers?|importers?|references?|usages?|who calls|depends on|dependency|dependencies|wired|wiring|downstream|blast radius|ripple|coupled|bridge)\b/i.test(text)
    ) {
      return "trace_callers_or_deps";
    }
    if (
      /\b(run tests?|test suite|vitest|jest|pytest|cargo test|typecheck|lint|architecture:check|verify|build|compile|e2e|check if .* pass|healthcheck|qa)\b/i.test(text)
    ) {
      return "run_tests_or_qa";
    }
    if (
      /\b(edit|patch|modify|update|refactor|implement|fix the|add a|remove|delete|rewrite|apply|write the)\b/i.test(text) &&
      !/\b(find where|locate|search for|check how|inspect|read)\b/i.test(text)
    ) {
      return "mutate_code";
    }
    if (
      /\b(locate|where is|find where|search for|which file|owner of|defined in|grep for|look for)\b/i.test(text)
    ) {
      return "locate_owner";
    }
    if (
      /\b(read|inspect|examine|understand|trace how|check the implementation|look at lines?|open)\b/i.test(text)
    ) {
      return "read_logic";
    }
  }

  // 2. Fallback to tool-call semantics when assistant emitted zero pre-call prose
  const first = toolCalls[0];
  if (!first) return "read_logic";
  const name = first.name;
  const args = first.args ?? {};

  if (name === "edit" || name === "write") return "mutate_code";
  if (name === "refs") return "trace_callers_or_deps";
  if (name === "docs_search") return "check_doc_or_adr";
  if (name === "web_search" || name === "web_fetch") return "external_spec";
  if (name === "grep" || name === "find" || name === "ls") {
    const p = String(args.path ?? args.pattern ?? "");
    if (/\.md\b|docs\//i.test(p)) return "check_doc_or_adr";
    return "locate_owner";
  }
  if (name === "read") {
    const p = String(args.path ?? (Array.isArray(args.paths) ? args.paths[0] : "") ?? "");
    if (/\.md\b|docs\/|AGENTS\.md|README/i.test(p)) return "check_doc_or_adr";
    return "read_logic";
  }
  if (name === "bash" || name === "jobs") {
    const cmd = String(args.command ?? "");
    if (/\b(rg|grep|egrep|fgrep|find)\b/.test(cmd)) return "locate_owner";
    if (/\b(cat|head|tail|sed\s+-n|nl)\b/.test(cmd)) return "read_logic";
    if (/\b(sed\s+-i|perl\s+-pi|tee\b)/.test(cmd)) return "mutate_code";
    return "run_tests_or_qa";
  }
  if (name === "codemode") {
    const code = String(args.code ?? "");
    if (/tools\.edit|tools\.write|fs\.write/.test(code)) return "mutate_code";
    if (/refs\(|graph\./.test(code)) return "trace_callers_or_deps";
    if (/web_search|web_fetch/.test(code)) return "external_spec";
    if (/docs_search|docs\./.test(code)) return "check_doc_or_adr";
    if (/grep\(|find\(/.test(code)) return "locate_owner";
    if (/sh\(|tools\.bash/.test(code)) return "run_tests_or_qa";
    return "read_logic";
  }

  return lc.includes("test") ? "run_tests_or_qa" : "read_logic";
}

function classifyToolFamily(toolName) {
  if (toolName === "bash" || toolName === "jobs") return "bash";
  if (toolName === "codemode") return "codemode";
  if (JEITO_TOOLS.has(toolName)) return "jeito";
  return "other";
}

// ---------------------------------------------------------------------------
// Fast Single-Session JSONL Analyzer
// ---------------------------------------------------------------------------

function extractResultText(msg) {
  if (Array.isArray(msg.content)) {
    let hasImage = false;
    const parts = [];
    for (const block of msg.content) {
      if (block?.type === "image") hasImage = true;
      else if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
    return { text: parts.join("\n"), hasImage };
  }
  return { text: String(msg.content ?? ""), hasImage: false };
}

function countBufOccurrences(buf, needle) {
  let count = 0;
  let pos = 0;
  while ((pos = buf.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function fastParseLargeToolResult(sub) {
  const head = sub.subarray(0, Math.min(sub.length, 900)).toString("utf8");
  const idM = /"toolCallId"\s*:\s*"([^"]+)"/.exec(head);
  const nameM = /"toolName"\s*:\s*"([^"]+)"/.exec(head);
  const errM = /"isError"\s*:\s*(true|false)/.exec(head);
  const toolName = nameM ? nameM[1] : null;
  const hasImage = sub.indexOf(BUF_IMAGE_TYPE) !== -1;
  const hasSyntaxRefused = sub.indexOf(BUF_SYNTAX_REFUSED) !== -1;
  const hasWithheld = hasSyntaxRefused && sub.indexOf(BUF_WITHHELD) !== -1;
  const readRefusedCount = toolName === "read" ? countBufOccurrences(sub, BUF_READ_REFUSED) : 0;
  const fuzzyCount = toolName === "read" ? countBufOccurrences(sub, BUF_FUZZY_RESOLVED) : 0;
  return {
    toolCallId: idM ? idM[1] : null,
    toolName,
    isError: errM ? errM[1] === "true" : false,
    hasImage,
    headText: head,
    hasWithheld,
    hasSyntaxRefused,
    readRefusedCount,
    fuzzyCount,
  };
}

export function analyzeSessionBuffer(buf, meta = {}, options = {}) {
  const classifyNeeds = Boolean(options.classifyNeeds || options.withS1Needs);
  const filePath = meta.path ?? "";

  let sessionId = meta.sessionId ?? basename(filePath, ".jsonl");
  let sessionCwd = "";
  let sessionTimestamp = null;
  let jeitoRev = null;
  const modelCounts = new Map();
  let lastModel = null;

  let assistantTurn = 0;
  let seenSystemRev = false;

  // Call tracking
  const callById = new Map();

  // Metric accumulators
  const toolCounts = {};
  const emptyReturnsByTool = {};
  let totalWatchedCalls = 0;
  let emptyReturnCount = 0;
  let codemodeNativeCalls = 0;
  let codemodeNativeEmptyReturns = 0;

  // Canary 2: Edit tracking
  let totalEditCalls = 0;
  let totalEditLanded = 0;
  let firstTryEditAttempts = 0;
  let firstTryEditLanded = 0;
  let tsxFirstTryEditAttempts = 0;
  let tsxFirstTryEditLanded = 0;
  let sameRegionReEditWithin5Turns = 0;
  let tsxSameRegionReEditWithin5Turns = 0;
  let totalEditOpsTracked = 0;
  let withheldSyntaxDiagnosticCount = 0;
  let syntaxRegressionRefusedCount = 0;

  // Map<file, lastFailedTurn> for first-try vs retry discrimination
  const lastEditFailByFile = new Map();
  // Map<file, Array<{ start, end, symbol, turn }>> for 5-turn same-region re-edit detection
  const recentEditsByFile = new Map();

  // Canary 3: Causal escape pairs
  const recentJeitoFailures = [];
  const frictionPairs = [];
  const emittedEscapeKeys = new Set();

  // Canary 4: Read not-found vs fuzzy recovery & cross-worktree cd
  let readCalls = 0;
  let readNotFoundCount = 0;
  let readFuzzyRecoveredCount = 0;
  let bashTotalCalls = 0;
  let bashCrossWorktreeCdCalls = 0;

  // Canary 5: jobs(wait: 0) spin-poll tracking
  let jobsTotalCalls = 0;
  let jobsWaitZeroCalls = 0;
  // Map<jobId, { streak, waitZeroCount, lastBody, startTurn, lastTurn, reported }>
  const jobPollState = new Map();
  const spinPollEpisodes = [];

  // Need-normalized turns (optional)
  const needEvents = [];

  function finalizeJobEpisode(jobId, st) {
    if (st && st.streak >= 3 && !st.reported) {
      st.reported = true;
      spinPollEpisodes.push({
        sessionId,
        jobId,
        streakLength: st.streak,
        waitZeroCount: st.waitZeroCount,
        startTurn: st.startTurn,
        endTurn: st.lastTurn,
      });
    }
  }

  let start = 0;
  const bufLen = buf.length;
  while (start < bufLen) {
    let end = buf.indexOf(NL_BYTE, start);
    if (end === -1) end = bufLen;
    const len = end - start;
    const sub = buf.subarray(start, end);
    start = end + 1;
    if (len < 10) continue;

    const head = sub.subarray(0, Math.min(len, 340));

    // 1. Session header
    if (head.indexOf(BUF_TYPE_SESSION) !== -1) {
      try {
        const obj = JSON.parse(sub.toString("utf8"));
        if (obj.id) sessionId = String(obj.id);
        if (obj.cwd) sessionCwd = String(obj.cwd);
        if (obj.timestamp) sessionTimestamp = String(obj.timestamp);
      } catch {}
      continue;
    }

    // 2. Model change
    if (head.indexOf(BUF_TYPE_MODEL) !== -1) {
      try {
        const obj = JSON.parse(sub.toString("utf8"));
        if (obj.provider && obj.modelId) {
          lastModel = `${obj.provider}/${obj.modelId}`;
        }
      } catch {}
      continue;
    }

    // 3. System message (jeito_rev extraction — only scan until found)
    if (head.indexOf(BUF_ROLE_SYSTEM) !== -1) {
      if (!seenSystemRev) {
        // Pi 1.6.0 system entries are ~85 KB with `jeito_rev` deep inside the
        // addendum frontmatter (byte ~10K), far past any fixed head window, so
        // scan every occurrence of the marker until extractJeitoRev returns
        // non-null (earlier prose mentions of "jeito_rev" must not shadow it).
        let searchFrom = 0;
        while (searchFrom < len) {
          const markerIdx = sub.indexOf(BUF_JEITO_REV_MARKER, searchFrom);
          if (markerIdx === -1) break;
          const snippet = sub.subarray(markerIdx, Math.min(len, markerIdx + 160)).toString("utf8");
          const rev = extractJeitoRev(snippet);
          if (rev) {
            jeitoRev = rev;
            seenSystemRev = true;
            break;
          }
          searchFrom = markerIdx + BUF_JEITO_REV_MARKER.length;
        }
      }
      continue;
    }

    // 4. Assistant message (tool calls + pre-call intent)
    if (head.indexOf(BUF_ROLE_ASSISTANT) !== -1) {
      let obj;
      try {
        obj = JSON.parse(sub.toString("utf8"));
      } catch {
        continue;
      }
      const msg = obj.message;
      if (!msg || msg.role !== "assistant") continue;

      assistantTurn++;
      if (msg.provider && msg.model) {
        const mKey = `${msg.provider}/${msg.model}`;
        lastModel = mKey;
        modelCounts.set(mKey, (modelCounts.get(mKey) ?? 0) + 1);
      }

      if (!Array.isArray(msg.content)) continue;

      const preCallTexts = [];
      const turnToolCalls = [];
      let turnHasNonJobsCall = false;

      for (const b of msg.content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          preCallTexts.push(b.text.trim());
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          preCallTexts.push(b.thinking.trim().slice(0, 400));
        } else if (b.type === "toolCall" || b.type === "tool_use") {
          const name = String(b.name ?? "");
          const args = b.arguments ?? b.input ?? {};
          const callRecord = { id: b.id, name, args, turn: assistantTurn };
          if (b.id) callById.set(b.id, callRecord);
          turnToolCalls.push(callRecord);

          toolCounts[name] = (toolCounts[name] ?? 0) + 1;
          if (name !== "jobs") turnHasNonJobsCall = true;

          if (name === "read") readCalls++;
          if (name === "jobs") {
            jobsTotalCalls++;
            if (args && Number(args.wait) === 0) jobsWaitZeroCalls++;
          }
          if (name === "codemode") {
            const interp = args?.interpreter;
            if (interp === "node" || interp === "python3") {
              codemodeNativeCalls++;
            }
          }
          if (name === "bash") {
            bashTotalCalls++;
            const cmd = String(args?.command ?? "");
            if (isCrossWorktreeCd(cmd, sessionCwd)) {
              bashCrossWorktreeCdCalls++;
            }
            // Check Canary 3 causal escape pairs within <=2 turns
            for (let k = recentJeitoFailures.length - 1; k >= 0; k--) {
              const fail = recentJeitoFailures[k];
              const delta = assistantTurn - fail.turn;
              if (delta > 2) continue;
              const matchedTokens = matchBashEscape(cmd, fail);
              if (matchedTokens) {
                const pairKey = `${fail.turn}:${fail.tool}:${assistantTurn}:${cmd.slice(0, 80)}`;
                if (!emittedEscapeKeys.has(pairKey)) {
                  emittedEscapeKeys.add(pairKey);
                  frictionPairs.push({
                    sessionId,
                    sessionFile: filePath,
                    turnJeito: fail.turn,
                    turnBash: assistantTurn,
                    turnDelta: delta,
                    jeitoTool: fail.tool,
                    jeitoArgsSummary: fail.argsSummary,
                    jeitoFailureReason: fail.reason,
                    matchedTokens,
                    bashCommand: cmd.slice(0, 300),
                  });
                }
              }
            }
          }
        }
      }

      // If this turn did substantive non-jobs work, close any active spin streaks
      if (turnHasNonJobsCall && jobPollState.size > 0) {
        for (const [jid, st] of jobPollState.entries()) {
          finalizeJobEpisode(jid, st);
          jobPollState.delete(jid);
        }
      }

      if (classifyNeeds && turnToolCalls.length > 0) {
        const preText = preCallTexts.join(" ").slice(0, 600);
        const heuristicNeed = classifyTurnNeedHeuristic(preText, turnToolCalls);
        const families = [...new Set(turnToolCalls.map(c => classifyToolFamily(c.name)))];
        needEvents.push({
          turn: assistantTurn,
          preText,
          tools: turnToolCalls.map(c => c.name),
          families,
          need: heuristicNeed,
        });
      }
      continue;
    }

    // 5. Tool result
    if (head.indexOf(BUF_ROLE_TOOL) !== -1) {
      let toolCallId = null;
      let toolName = null;
      let isError = false;
      let resultText = "";
      let hasImage = false;
      let fastMeta = null;

      if (len > 16_384) {
        fastMeta = fastParseLargeToolResult(sub);
        if (fastMeta.toolName === "jobs" && !fastMeta.hasImage) {
          fastMeta = null;
        } else {
          toolCallId = fastMeta.toolCallId;
          toolName = fastMeta.toolName;
          isError = fastMeta.isError;
          hasImage = fastMeta.hasImage;
          resultText = fastMeta.headText;
        }
      }
      if (!fastMeta) {
        let obj;
        try {
          obj = JSON.parse(sub.toString("utf8"));
        } catch {
          continue;
        }
        const msg = obj.message;
        if (!msg || msg.role !== "toolResult") continue;
        toolCallId = msg.toolCallId ?? null;
        toolName = msg.toolName ?? null;
        isError = Boolean(msg.isError);
        const extracted = extractResultText(msg);
        resultText = extracted.text;
        hasImage = extracted.hasImage;
      }

      const call = toolCallId ? callById.get(toolCallId) : null;
      const resolvedTool = toolName || call?.name || "";
      const callArgs = call?.args ?? {};
      const callTurn = call?.turn ?? assistantTurn;

      // Canary 1: Empty / Degenerate Returns
      if (WATCHED_EMPTY_TOOLS.has(resolvedTool)) {
        totalWatchedCalls++;
        if (!fastMeta && isDegenerateEmptyReturn(resolvedTool, callArgs, resultText, isError, hasImage)) {
          emptyReturnCount++;
          const bucket =
            resolvedTool === "codemode"
              ? `codemode:${callArgs?.interpreter ?? "quickjs"}`
              : resolvedTool;
          emptyReturnsByTool[bucket] = (emptyReturnsByTool[bucket] ?? 0) + 1;
          if (
            resolvedTool === "codemode" &&
            (callArgs?.interpreter === "node" || callArgs?.interpreter === "python3")
          ) {
            codemodeNativeEmptyReturns++;
          }
        }
      }

      // Canary 2: Edit Land Rate, 5-Turn Same-Region Re-Edit, Withheld Syntax Diagnostics
      if (resolvedTool === "edit") {
        totalEditCalls++;
        const isSyntaxRefused = fastMeta
          ? fastMeta.hasSyntaxRefused
          : /syntax_regression_refused/i.test(resultText);
        if (isSyntaxRefused) syntaxRegressionRefusedCount++;

        const isWithheld = fastMeta
          ? fastMeta.hasWithheld
          : isWithheldSyntaxDiagnostic(resultText);
        if (isWithheld) withheldSyntaxDiagnosticCount++;

        const failed = isSyntaxRefused || isEditFailure(resultText, isError);
        if (!failed) totalEditLanded++;
        const files = extractEditFiles(callArgs, resultText);
        const hasTsx = files.some(isTsxFile);
        const targetKey = files[0] ?? "__unknown__";
        const prevFailTurn = lastEditFailByFile.get(targetKey);
        const isRetry = prevFailTurn !== undefined && callTurn - prevFailTurn <= 3;

        if (!isRetry) {
          firstTryEditAttempts++;
          if (!failed) firstTryEditLanded++;
          if (hasTsx) {
            tsxFirstTryEditAttempts++;
            if (!failed) tsxFirstTryEditLanded++;
          }
        }

        if (failed) {
          lastEditFailByFile.set(targetKey, callTurn);
        } else {
          lastEditFailByFile.delete(targetKey);
        }

        // Track same-region re-edit within 5 turns
        const ops = parseEditOps(callArgs?.input ?? "");
        const opsByFile = new Map();
        for (const op of ops) {
          const f = op.file ?? files[0];
          if (!f) continue;
          if (!opsByFile.has(f)) opsByFile.set(f, []);
          opsByFile.get(f).push(op);
        }

        for (const [file, fileOps] of opsByFile.entries()) {
          const history = recentEditsByFile.get(file) ?? [];
          let hitSameRegion = false;
          for (const op of fileOps) {
            if (op.start === null && !op.symbol) continue;
            totalEditOpsTracked++;
            for (let h = history.length - 1; h >= 0; h--) {
              const prev = history[h];
              const delta = callTurn - prev.turn;
              if (delta > 5) break;
              if (delta > 0 && rangesOverlap(op, prev, 2)) {
                hitSameRegion = true;
                break;
              }
            }
            history.push({ start: op.start, end: op.end, symbol: op.symbol ?? null, turn: callTurn });
          }
          if (hitSameRegion) {
            sameRegionReEditWithin5Turns++;
            if (isTsxFile(file)) tsxSameRegionReEditWithin5Turns++;
          }
          recentEditsByFile.set(file, history);
        }
      }

      // Canary 3: Track failed/empty/refused jeito calls for subsequent bash escape matching
      if (ESCAPE_JEITO_TOOLS.has(resolvedTool)) {
        const failReason = fastMeta
          ? (isError ? "tool_error" : fastMeta.hasSyntaxRefused || fastMeta.readRefusedCount > 0 ? "refused" : null)
          : classifyJeitoFailureForEscape(resolvedTool, callArgs, resultText, isError);
        if (failReason) {
          const { tokens, paths } = extractTargetTokensFromJeitoCall(resolvedTool, callArgs);
          if (tokens.length > 0) {
            const summary =
              callArgs?.pattern ??
              callArgs?.query ??
              callArgs?.path ??
              (Array.isArray(callArgs?.paths) ? callArgs.paths.join(",") : null) ??
              callArgs?.target ??
              paths[0] ??
              "";
            recentJeitoFailures.push({
              turn: callTurn,
              tool: resolvedTool,
              reason: failReason,
              tokens,
              argsSummary: String(summary).slice(0, 140),
            });
            // Keep bounded window
            if (recentJeitoFailures.length > 24) recentJeitoFailures.shift();
          }
        }
      }

      // Canary 4: Read Not-Found vs [FUZZY-RESOLVED]
      if (resolvedTool === "read") {
        if (fastMeta) {
          readNotFoundCount += fastMeta.readRefusedCount;
          readFuzzyRecoveredCount += fastMeta.fuzzyCount;
        } else {
          const nfMatches = resultText.match(/Read refused:\s*file not found/gi);
          if (nfMatches) readNotFoundCount += nfMatches.length;
          const fuzzyMatches = resultText.match(/\[FUZZY-RESOLVED\]/gi);
          if (fuzzyMatches) readFuzzyRecoveredCount += fuzzyMatches.length;
        }
      }

      // Canary 5: jobs(wait: 0) Spin-Poll Detector
      if (resolvedTool === "jobs") {
        const status = parseJobStatus(resultText);
        const jobId = status.jobId || (typeof callArgs?.id === "string" ? callArgs.id : null);
        if (jobId) {
          const prev = jobPollState.get(jobId);
          if (status.settled) {
            finalizeJobEpisode(jobId, prev);
            jobPollState.delete(jobId);
          } else if (status.unsettled) {
            const isWaitZero = callArgs && Number(callArgs.wait) === 0;
            const sameBody =
              prev && (status.isExplicitNoDelta || status.body === prev.lastBody);
            if (!prev) {
              jobPollState.set(jobId, {
                streak: status.isExplicitNoDelta ? 1 : 1,
                waitZeroCount: isWaitZero ? 1 : 0,
                lastBody: status.body,
                startTurn: callTurn,
                lastTurn: callTurn,
                reported: false,
              });
            } else if (sameBody) {
              prev.streak++;
              if (isWaitZero) prev.waitZeroCount++;
              prev.lastTurn = callTurn;
              prev.lastBody = status.body;
            } else {
              // Real output delta observed: finalize any prior spin episode and restart
              finalizeJobEpisode(jobId, prev);
              jobPollState.set(jobId, {
                streak: 1,
                waitZeroCount: isWaitZero ? 1 : 0,
                lastBody: status.body,
                startTurn: callTurn,
                lastTurn: callTurn,
                reported: false,
              });
            }
          }
        }
      }
    }
  }

  // Finalize any open spin-poll episodes at session EOF
  for (const [jid, st] of jobPollState.entries()) {
    finalizeJobEpisode(jid, st);
  }

  // Pick primary model (highest assistant turn count, fallback to lastModel)
  let primaryModel = lastModel ?? "unknown";
  let bestCount = -1;
  for (const [m, c] of modelCounts.entries()) {
    if (c > bestCount) {
      bestCount = c;
      primaryModel = m;
    }
  }

  const projInfo = extractProjectInfo(sessionCwd, filePath);

  // Attach cohort metadata to friction pairs
  const resolvedRev = jeitoRev ?? "unknown";
  for (const fp of frictionPairs) {
    fp.project = projInfo.project;
    fp.hostKind = projInfo.hostKind;
    fp.model = primaryModel;
    fp.jeitoRev = resolvedRev;
  }

  return {
    sessionId,
    sessionFile: filePath,
    timestamp: sessionTimestamp,
    jeitoRev: resolvedRev,
    model: primaryModel,
    project: projInfo.project,
    hostKind: projInfo.hostKind,
    cwd: projInfo.cwd,
    assistantTurns: assistantTurn,
    toolCounts,
    canary1: {
      totalWatchedCalls,
      emptyReturnCount,
      emptyReturnsByTool,
      codemodeNativeCalls,
      codemodeNativeEmptyReturns,
    },
    canary2: {
      totalEditCalls,
      totalEditLanded,
      firstTryEditAttempts,
      firstTryEditLanded,
      tsxFirstTryEditAttempts,
      tsxFirstTryEditLanded,
      sameRegionReEditWithin5Turns,
      tsxSameRegionReEditWithin5Turns,
      totalEditOpsTracked,
      syntaxRegressionRefusedCount,
      withheldSyntaxDiagnosticCount,
    },
    canary3: {
      escapePairCount: frictionPairs.length,
      frictionPairs,
    },
    canary4: {
      readCalls,
      readNotFoundCount,
      readFuzzyRecoveredCount,
      bashTotalCalls,
      bashCrossWorktreeCdCalls,
    },
    canary5: {
      jobsTotalCalls,
      jobsWaitZeroCalls,
      spinPollEpisodes,
      spinPollEpisodeCount: spinPollEpisodes.length,
      spinPollTotalCalls: spinPollEpisodes.reduce((s, e) => s + e.streakLength, 0),
    },
    needEvents,
  };
}

export function analyzeSessionFile(filePath, options = {}) {
  const buf = readFileSync(filePath);
  return analyzeSessionBuffer(buf, { path: filePath }, options);
}

// ---------------------------------------------------------------------------
// Cohort Aggregation & Canary Alerting
// ---------------------------------------------------------------------------

function safeRate(num, den) {
  if (!den || den <= 0) return null;
  return Number((num / den).toFixed(4));
}

function createEmptyAccumulator(keyParts = {}) {
  return {
    ...keyParts,
    sessions: 0,
    assistantTurns: 0,
    toolCounts: {},
    canary1: {
      totalWatchedCalls: 0,
      emptyReturnCount: 0,
      emptyReturnsByTool: {},
      codemodeNativeCalls: 0,
      codemodeNativeEmptyReturns: 0,
    },
    canary2: {
      totalEditCalls: 0,
      totalEditLanded: 0,
      firstTryEditAttempts: 0,
      firstTryEditLanded: 0,
      tsxFirstTryEditAttempts: 0,
      tsxFirstTryEditLanded: 0,
      sameRegionReEditWithin5Turns: 0,
      tsxSameRegionReEditWithin5Turns: 0,
      totalEditOpsTracked: 0,
      syntaxRegressionRefusedCount: 0,
      withheldSyntaxDiagnosticCount: 0,
    },
    canary3: {
      escapePairCount: 0,
    },
    canary4: {
      readCalls: 0,
      readNotFoundCount: 0,
      readFuzzyRecoveredCount: 0,
      bashTotalCalls: 0,
      bashCrossWorktreeCdCalls: 0,
    },
    canary5: {
      jobsTotalCalls: 0,
      jobsWaitZeroCalls: 0,
      spinPollEpisodeCount: 0,
      spinPollTotalCalls: 0,
    },
  };
}

function mergeSessionInto(acc, s) {
  acc.sessions++;
  acc.assistantTurns += s.assistantTurns;
  for (const [k, v] of Object.entries(s.toolCounts)) {
    acc.toolCounts[k] = (acc.toolCounts[k] ?? 0) + v;
  }

  acc.canary1.totalWatchedCalls += s.canary1.totalWatchedCalls;
  acc.canary1.emptyReturnCount += s.canary1.emptyReturnCount;
  acc.canary1.codemodeNativeCalls += s.canary1.codemodeNativeCalls;
  acc.canary1.codemodeNativeEmptyReturns += s.canary1.codemodeNativeEmptyReturns;
  for (const [k, v] of Object.entries(s.canary1.emptyReturnsByTool)) {
    acc.canary1.emptyReturnsByTool[k] = (acc.canary1.emptyReturnsByTool[k] ?? 0) + v;
  }

  acc.canary2.totalEditCalls += s.canary2.totalEditCalls;
  acc.canary2.totalEditLanded += s.canary2.totalEditLanded;
  acc.canary2.firstTryEditAttempts += s.canary2.firstTryEditAttempts;
  acc.canary2.firstTryEditLanded += s.canary2.firstTryEditLanded;
  acc.canary2.tsxFirstTryEditAttempts += s.canary2.tsxFirstTryEditAttempts;
  acc.canary2.tsxFirstTryEditLanded += s.canary2.tsxFirstTryEditLanded;
  acc.canary2.sameRegionReEditWithin5Turns += s.canary2.sameRegionReEditWithin5Turns;
  acc.canary2.tsxSameRegionReEditWithin5Turns += s.canary2.tsxSameRegionReEditWithin5Turns;
  acc.canary2.totalEditOpsTracked += s.canary2.totalEditOpsTracked;
  acc.canary2.syntaxRegressionRefusedCount += s.canary2.syntaxRegressionRefusedCount;
  acc.canary2.withheldSyntaxDiagnosticCount += s.canary2.withheldSyntaxDiagnosticCount;

  acc.canary3.escapePairCount += s.canary3.escapePairCount;

  acc.canary4.readCalls += s.canary4.readCalls;
  acc.canary4.readNotFoundCount += s.canary4.readNotFoundCount;
  acc.canary4.readFuzzyRecoveredCount += s.canary4.readFuzzyRecoveredCount;
  acc.canary4.bashTotalCalls += s.canary4.bashTotalCalls;
  acc.canary4.bashCrossWorktreeCdCalls += s.canary4.bashCrossWorktreeCdCalls;

  acc.canary5.jobsTotalCalls += s.canary5.jobsTotalCalls;
  acc.canary5.jobsWaitZeroCalls += s.canary5.jobsWaitZeroCalls;
  acc.canary5.spinPollEpisodeCount += s.canary5.spinPollEpisodeCount;
  acc.canary5.spinPollTotalCalls += s.canary5.spinPollTotalCalls;
}

function finalizeMetrics(acc) {
  const c1 = acc.canary1;
  const c2 = acc.canary2;
  const c4 = acc.canary4;
  return {
    ...acc,
    canary1: {
      ...c1,
      emptyReturnRate: safeRate(c1.emptyReturnCount, c1.totalWatchedCalls),
      codemodeNativeEmptyRate: safeRate(c1.codemodeNativeEmptyReturns, c1.codemodeNativeCalls),
    },
    canary2: {
      ...c2,
      overallEditLandRate: safeRate(c2.totalEditLanded, c2.totalEditCalls),
      firstTryEditLandRate: safeRate(c2.firstTryEditLanded, c2.firstTryEditAttempts),
      tsxFirstTryEditLandRate: safeRate(c2.tsxFirstTryEditLanded, c2.tsxFirstTryEditAttempts),
      sameRegionReEditRate: safeRate(c2.sameRegionReEditWithin5Turns, c2.totalEditCalls),
    },
    canary4: {
      ...c4,
      readRecoveryRate: safeRate(
        c4.readFuzzyRecoveredCount,
        c4.readNotFoundCount + c4.readFuzzyRecoveredCount,
      ),
      crossWorktreeCdShare: safeRate(c4.bashCrossWorktreeCdCalls, c4.bashTotalCalls),
    },
  };
}

function evaluateCohortAlerts(cohort, scopeLabel) {
  const alerts = [];

  if (cohort.canary2.withheldSyntaxDiagnosticCount > 0) {
    alerts.push({
      severity: "CRITICAL",
      code: "CANARY_WITHHELD_SYNTAX_DIAGNOSTIC",
      scope: scopeLabel,
      message: `Hard-0 invariant violated: ${cohort.canary2.withheldSyntaxDiagnosticCount} syntax_regression_refused result(s) withheld diagnostics behind text budget`,
    });
  }

  const c1 = cohort.canary1;
  const emptyRate = c1.emptyReturnRate ?? 0;
  const nativeRate = c1.codemodeNativeEmptyRate ?? 0;
  if (
    (c1.codemodeNativeCalls >= 2 && nativeRate >= 0.15) ||
    (c1.totalWatchedCalls >= 20 && emptyRate >= 0.05) ||
    (c1.totalWatchedCalls >= 5 && emptyRate >= 0.10) ||
    (c1.totalWatchedCalls > 0 && c1.totalWatchedCalls < 5 && c1.emptyReturnCount >= 1)
  ) {
    alerts.push({
      severity: "HIGH",
      code: "CANARY_EMPTY_RETURN",
      scope: scopeLabel,
      message: `Abnormal empty/degenerate tool return rate: ${c1.emptyReturnCount}/${c1.totalWatchedCalls} watched (${(emptyRate * 100).toFixed(1)}%), native codemode ${c1.codemodeNativeEmptyReturns}/${c1.codemodeNativeCalls}`,
    });
  }

  if (cohort.canary5.spinPollEpisodeCount > 0) {
    alerts.push({
      severity: "MEDIUM",
      code: "CANARY_JOBS_SPIN_POLL",
      scope: scopeLabel,
      message: `Detected ${cohort.canary5.spinPollEpisodeCount} jobs(wait:0) spin-poll episode(s) (${cohort.canary5.spinPollTotalCalls} consecutive zero-delta polls)`,
    });
  }

  if (
    cohort.canary2.tsxFirstTryEditAttempts >= 3 &&
    (cohort.canary2.tsxFirstTryEditLandRate ?? 1) < 0.7
  ) {
    alerts.push({
      severity: "MEDIUM",
      code: "CANARY_TSX_EDIT_LAND_DROP",
      scope: scopeLabel,
      message: `.tsx first-try edit land rate degraded to ${((cohort.canary2.tsxFirstTryEditLandRate ?? 0) * 100).toFixed(1)}% (${cohort.canary2.tsxFirstTryEditLanded}/${cohort.canary2.tsxFirstTryEditAttempts})`,
    });
  }

  return alerts;
}

export async function buildNeedFitMatrix(sessionReports, options = {}) {
  const matrix = {};
  for (const cls of NEED_CLASSES) {
    matrix[cls] = { totalTurns: 0, jeito: 0, codemode: 0, bash: 0, other: 0 };
  }
  const s1Classifier = typeof options.s1Classifier === "function" ? options.s1Classifier : null;
  let classifierMode = s1Classifier ? "s1" : "heuristic";

  for (const s of sessionReports) {
    for (const ev of s.needEvents ?? []) {
      let need = ev.need;
      if (s1Classifier) {
        try {
          const override = await s1Classifier(ev);
          if (override && NEED_CLASSES.includes(override)) need = override;
        } catch {
          classifierMode = "s1_with_heuristic_fallback";
        }
      }
      const row = matrix[need] ?? (matrix[need] = { totalTurns: 0, jeito: 0, codemode: 0, bash: 0, other: 0 });
      row.totalTurns++;
      for (const fam of ev.families) {
        if (fam in row) row[fam]++;
      }
    }
  }

  for (const row of Object.values(matrix)) {
    row.jeitoOrCodemodeShare = safeRate(row.jeito + row.codemode, Math.max(row.totalTurns, row.jeito + row.codemode + row.bash));
    row.bashShare = safeRate(row.bash, Math.max(row.totalTurns, row.jeito + row.codemode + row.bash));
  }

  return { classifierMode, matrix };
}

export function aggregateCohorts(sessionReports) {
  const totalsAcc = createEmptyAccumulator({ scope: "ALL" });
  const cohortMap = new Map();
  const allFrictionPairs = [];
  const allSpinEpisodes = [];

  for (const s of sessionReports) {
    mergeSessionInto(totalsAcc, s);
    allFrictionPairs.push(...s.canary3.frictionPairs);
    allSpinEpisodes.push(...s.canary5.spinPollEpisodes);

    const key = `${s.jeitoRev}|${s.model}|${s.project}`;
    let acc = cohortMap.get(key);
    if (!acc) {
      acc = createEmptyAccumulator({
        cohortKey: key,
        jeitoRev: s.jeitoRev,
        model: s.model,
        project: s.project,
        hostKind: s.hostKind,
      });
      cohortMap.set(key, acc);
    }
    mergeSessionInto(acc, s);
  }

  const totals = finalizeMetrics(totalsAcc);
  const cohorts = [...cohortMap.values()]
    .map(finalizeMetrics)
    .sort((a, b) => b.sessions - a.sessions || b.assistantTurns - a.assistantTurns);

  const alerts = [];
  alerts.push(...evaluateCohortAlerts(totals, "ALL"));
  for (const c of cohorts) {
    alerts.push(...evaluateCohortAlerts(c, `${c.jeitoRev}/${c.model}/${c.project}`));
  }

  // Deduplicate identical alert codes when only 1 cohort exists
  const seenAlertKeys = new Set();
  const dedupedAlerts = [];
  for (const a of alerts) {
    const k = `${a.code}:${a.message}`;
    if (a.scope !== "ALL" && seenAlertKeys.has(k)) continue;
    seenAlertKeys.add(k);
    dedupedAlerts.push(a);
  }

  return {
    totals,
    cohorts,
    alerts: dedupedAlerts,
    frictionPairs: allFrictionPairs,
    spinPollEpisodes: allSpinEpisodes,
  };
}

// ---------------------------------------------------------------------------
// Parallel Worker Pool & Main Orchestrator
// ---------------------------------------------------------------------------

async function analyzeFilesParallel(files, options) {
  const workerThreshold = options.disableWorkers ? Infinity : 8;
  if (files.length < workerThreshold) {
    return files.map(f => analyzeSessionFile(f.path, options));
  }

  const cpuCount = typeof availableParallelism === "function" ? availableParallelism() : 4;
  const workerCount = Math.min(8, Math.max(2, cpuCount), files.length);
  // Greedy LPT bin packing by file size so 20MB files don't bottleneck one worker
  const sorted = [...files].sort((a, b) => b.size - a.size);
  const buckets = Array.from({ length: workerCount }, () => ({ bytes: 0, files: [] }));
  for (const f of sorted) {
    buckets.sort((a, b) => a.bytes - b.bytes);
    buckets[0].files.push(f.path);
    buckets[0].bytes += f.size;
  }

  const workerUrl = new URL(import.meta.url);
  const workerOpts = {
    classifyNeeds: Boolean(options.classifyNeeds || options.withS1Needs),
  };

  const chunks = await Promise.all(
    buckets
      .filter(b => b.files.length > 0)
      .map(
        b =>
          new Promise((resolvePromise, rejectPromise) => {
            const w = new Worker(workerUrl, {
              workerData: { files: b.files, options: workerOpts },
            });
            w.on("message", resolvePromise);
            w.on("error", rejectPromise);
            w.on("exit", code => {
              if (code !== 0) rejectPromise(new Error(`jeito-pulse worker exited with code ${code}`));
            });
          }),
      ),
  );

  return chunks.flat();
}

export async function scanSessions(options = {}) {
  const t0 = performance.now();
  const files = discoverSessionFiles(options);
  const sessionReports = await analyzeFilesParallel(files, options);
  const aggregated = aggregateCohorts(sessionReports);

  let needFit = null;
  if (options.classifyNeeds || options.withS1Needs) {
    needFit = await buildNeedFitMatrix(sessionReports, options);
  }

  if (options.outFriction) {
    const outPath = resolve(options.outFriction);
    mkdirSync(dirname(outPath), { recursive: true });
    const lines = aggregated.frictionPairs.map(p => JSON.stringify(p)).join("\n");
    writeFileSync(outPath, lines ? `${lines}\n` : "", "utf8");
  }

  const elapsedMs = Math.round(performance.now() - t0);
  return {
    generatedAt: new Date().toISOString(),
    elapsedMs,
    filters: {
      sessionsDir: resolve(options.sessionsDir ?? DEFAULT_SESSIONS_DIR),
      projectFilter: options.projectFilter ?? null,
      since: options.since ?? null,
      limit: options.limit ?? null,
      classifyNeeds: Boolean(options.classifyNeeds || options.withS1Needs),
    },
    scannedFiles: files.length,
    ...aggregated,
    needFit,
  };
}

// ---------------------------------------------------------------------------
// Human-Readable Cohort Table Formatter
// ---------------------------------------------------------------------------

function pct(val) {
  if (val === null || val === undefined) return "  n/a";
  return `${(val * 100).toFixed(1).padStart(5)}%`;
}

export function formatCohortReport(report) {
  const lines = [];
  const t = report.totals;
  lines.push(
    `jeito-pulse · ${report.scannedFiles} sessions · ${t.assistantTurns} turns · ${report.elapsedMs}ms`,
  );
  if (report.filters.projectFilter || report.filters.since) {
    lines.push(
      `  filter: project=${report.filters.projectFilter ?? "*"} since=${report.filters.since ?? "*"} dir=${report.filters.sessionsDir}`,
    );
  }
  lines.push("");

  // Canary alerts banner
  if (report.alerts.length > 0) {
    lines.push("ALERTS:");
    for (const a of report.alerts) {
      lines.push(`  [${a.severity}] ${a.code} (${a.scope}): ${a.message}`);
    }
    lines.push("");
  } else {
    lines.push("ALERTS: none (all hard invariants clean)");
    lines.push("");
  }

  // Cohort table
  lines.push(
    "COHORTS (jeito_rev | model | project | sess | empty% | edit1st% | tsx1st% | reEdit5t | withheld0 | escapes | rdRecov% | cd% | spin):",
  );
  for (const c of report.cohorts) {
    const rev = c.jeitoRev.slice(0, 8).padEnd(8);
    const mod = c.model.slice(0, 28).padEnd(28);
    const proj = c.project.slice(0, 16).padEnd(16);
    const sess = String(c.sessions).padStart(4);
    const emp = pct(c.canary1.emptyReturnRate);
    const e1 = pct(c.canary2.firstTryEditLandRate);
    const t1 = pct(c.canary2.tsxFirstTryEditLandRate);
    const re5 = String(c.canary2.sameRegionReEditWithin5Turns).padStart(4);
    const wh = String(c.canary2.withheldSyntaxDiagnosticCount).padStart(3);
    const esc = String(c.canary3.escapePairCount).padStart(4);
    const rrec = pct(c.canary4.readRecoveryRate);
    const cd = pct(c.canary4.crossWorktreeCdShare);
    const spin = String(c.canary5.spinPollEpisodeCount).padStart(3);
    lines.push(
      `  ${rev} | ${mod} | ${proj} | ${sess} | ${emp} | ${e1} | ${t1} | ${re5} | ${wh} | ${esc} | ${rrec} | ${cd} | ${spin}`,
    );
  }

  lines.push("");
  lines.push("CANARY SUMMARY (ALL):");
  lines.push(
    `  1. Empty/Degenerate Returns: ${t.canary1.emptyReturnCount}/${t.canary1.totalWatchedCalls} (${pct(t.canary1.emptyReturnRate).trim()}) · native codemode(node/py): ${t.canary1.codemodeNativeEmptyReturns}/${t.canary1.codemodeNativeCalls} (${pct(t.canary1.codemodeNativeEmptyRate).trim()})`,
  );
  lines.push(
    `  2. Edit Reliability: 1st-try ${t.canary2.firstTryEditLanded}/${t.canary2.firstTryEditAttempts} (${pct(t.canary2.firstTryEditLandRate).trim()}) · .tsx 1st-try ${t.canary2.tsxFirstTryEditLanded}/${t.canary2.tsxFirstTryEditAttempts} (${pct(t.canary2.tsxFirstTryEditLandRate).trim()}) · 5-turn re-edits: ${t.canary2.sameRegionReEditWithin5Turns} (.tsx: ${t.canary2.tsxSameRegionReEditWithin5Turns}) · withheld syntax diag: ${t.canary2.withheldSyntaxDiagnosticCount} (hard 0)`,
  );
  lines.push(
    `  3. Causal Escape Pairs (T_jeito -> bash <=2t): ${t.canary3.escapePairCount}`,
  );
  lines.push(
    `  4. Read Recovery & Cross-Worktree cd: not-found=${t.canary4.readNotFoundCount} fuzzy-recovered=${t.canary4.readFuzzyRecoveredCount} (${pct(t.canary4.readRecoveryRate).trim()}) · cross-wt cd=${t.canary4.bashCrossWorktreeCdCalls}/${t.canary4.bashTotalCalls} (${pct(t.canary4.crossWorktreeCdShare).trim()})`,
  );
  lines.push(
    `  5. jobs(wait:0) Spin-Polls (>=3 zero-delta): ${t.canary5.spinPollEpisodeCount} episodes (${t.canary5.spinPollTotalCalls} polls, wait:0 calls=${t.canary5.jobsWaitZeroCalls}/${t.canary5.jobsTotalCalls})`,
  );

  if (report.needFit) {
    lines.push("");
    lines.push(`NEED-NORMALIZED TOOL FIT (${report.needFit.classifierMode}):`);
    for (const [need, row] of Object.entries(report.needFit.matrix)) {
      if (row.totalTurns === 0) continue;
      lines.push(
        `  ${need.padEnd(23)} turns=${String(row.totalTurns).padStart(4)}  jeito=${String(row.jeito).padStart(4)}  codemode=${String(row.codemode).padStart(4)}  bash=${String(row.bash).padStart(4)}  jeito+cm=${pct(row.jeitoOrCodemodeShare)}`,
      );
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Worker Thread Entrypoint vs Main CLI Entrypoint
// ---------------------------------------------------------------------------

if (!isMainThread && workerData && Array.isArray(workerData.files)) {
  const results = workerData.files.map(fp => analyzeSessionFile(fp, workerData.options ?? {}));
  parentPort.postMessage(results);
}

function parseCliArgs(argv) {
  const opts = {
    sessionsDir: DEFAULT_SESSIONS_DIR,
    projectFilter: null,
    since: null,
    limit: null,
    classifyNeeds: false,
    withS1Needs: false,
    outFriction: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sessions-dir" && i + 1 < argv.length) opts.sessionsDir = argv[++i];
    else if (a === "--project-filter" && i + 1 < argv.length) opts.projectFilter = argv[++i];
    else if (a === "--since" && i + 1 < argv.length) opts.since = argv[++i];
    else if (a === "--limit" && i + 1 < argv.length) opts.limit = Number(argv[++i]);
    else if (a === "--out-friction" && i + 1 < argv.length) opts.outFriction = argv[++i];
    else if (a === "--with-s1-needs") opts.withS1Needs = true;
    else if (a === "--classify-needs") opts.classifyNeeds = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: jeito-pulse.mjs [options]",
          "  --sessions-dir <dir>     Root sessions folder (default ~/.pi/agent/sessions)",
          "  --project-filter <text>  Filter sessions by project/cwd substring",
          "  --since <YYYY-MM-DD>     Filter sessions since date/ISO timestamp",
          "  --limit <N>              Max newest sessions to scan",
          "  --with-s1-needs          Enable need-normalized intent classification",
          "  --classify-needs         Alias for --with-s1-needs",
          "  --out-friction <path>    Write Canary 3 causal escape pairs to JSONL",
          "  --json                   Emit structured JSON report",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  return opts;
}

const isCli =
  isMainThread &&
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  const report = await scanSessions(cliOpts);
  if (cliOpts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatCohortReport(report));
  }
}
