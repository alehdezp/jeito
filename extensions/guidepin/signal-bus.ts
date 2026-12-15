// O(1) 64-event SignalRingBuffer & passive cognitive/behavioral telemetry bus for guidepin.
// Feeds compiled conjunctive strategies & Single-Slot Hook Arbiter immunity checks without
// any LLM calls, disk churn, or unbounded memory growth.

import { createHash } from "node:crypto";
import { extractEditedPaths, isBashFailure, isLspValidateFailure, isToolError } from "./append-salience.ts";
import type { HookImmunityContext } from "./hook-arbiter.ts";

export const SIGNAL_RING_CAPACITY = 64;
const MAX_RECENT_SCRIPTS = 8;

export type SignalEventKind =
  | "user_turn"
  | "thinking_delta"
  | "assistant_turn"
  | "tool_call"
  | "tool_result"
  | "before_settle"
  | "compress";

export interface SignalRecord {
  seq: number;
  ts: number;
  kind: SignalEventKind;
  turn: number;
  toolName?: string;
  isError?: boolean;
  lines?: number;
  targetPath?: string;
  summary?: string;
}

export interface ScriptHistoryEntry {
  cellId: string;
  toolName: "codemode" | "bash";
  turn: number;
  lines: number;
  grams: Set<string>;
  hash: string;
}

export interface FileTrackingState {
  path: string;
  isTest: boolean;
  totalLines: number;
  seenLinesInWave: Set<number>;
  editCount: number;
  sessionNetLinesAdded: number;
  shapeDuplicateBlocks: number;
  complexityDeltaTotal: number;
  lastComplexityDelta: number;
  cloneBlockCount: number;
  addedShingles: Set<string>;
  lastHash: string;
}

export interface CoordinatorCohesionSignal {
  file: string;
  totalLines: number;
  beforeLines: number;
  netAddedThisEdit: number;
  sessionNetLinesAdded: number;
  editCount: number;
  shapeDuplicateBlocks: number;
  reason: "shape_duplicates" | "overgrown_growth";
}

export interface ConfigAddedKeySignal {
  file: string;
  keys: string[];
}

export interface ParkedDraftSignal {
  draftId: string;
  parkedFiles: string[];
  failedFiles: string[];
  parkedCount: number;
  parkedAtSeq: number;
  resumed: boolean;
}

export interface BlindGuessLoopSignal {
  file: string;
  editCount: number;
  failingTestCount: number;
  failingTestCmd: string;
  runtimeObservations: number;
}

export type HighRiskCategory = "money" | "persistence";

export interface HighRiskDomainSignal {
  files: string[];
  categories: HighRiskCategory[];
  testsRanAfterEdit: boolean;
  adversarialCheckRanAfterEdit: boolean;
}

export type AdHocParseFormat = "json" | "jsonl" | "csv" | "html" | "yaml" | "jsonc" | "toml";

export interface AdHocParseSignal {
  format: AdHocParseFormat;
  targetPath: string;
  patternKind: string;
}

export interface SignalSnapshot {
  turn: number;
  lastToolName: string;
  lastToolIsError: boolean;
  lastToolTargetPath: string;
  lastToolTargetHash: string;
  // Thinking & fork signals
  lastThinkingChars: number;
  lastThinkingHedgeCount: number;
  lastThinkingHasFork: boolean;
  lastThinkingForkExcerpt: string;
  unprobedThinkingForkBeforeCloseout: boolean;
  probesSinceFork: number;
  multiSectionSpecInContext: boolean;
  // Script duplication & early-line failure signals
  lastScriptTool: "codemode" | "bash" | "";
  lastScriptLines: number;
  lastScriptUsedPatchOrId: boolean;
  lastScriptMaxJaccard: number;
  lastScriptMatchedCell: string;
  lastCodemodeCellLines: number;
  lastCodemodeErrorLine: number;
  earlyLineFailureStreak: number;
  // Greenfield / large write & probes
  lastMutationLines: number;
  lastEditDeltaSloc: number;
  lastMutationIsNonTest: boolean;
  savedProbesCount: number;
  runtimeProbesRun: number;
  runtimeProbesBeforeTool: number;
  // Keyhole & erosion signals
  mutatedFileCount: number;
  mutatedFilesList: string[];
  lastMutatedFileKeyholeRatio: number;
  lastMutatedFileEditCount: number;
  lastMutatedFileComplexityDelta: number;
  lastMutatedFileCloneBlocks: number;
  // Immunity signals
  immunity: HookImmunityContext;
  // Subagent HostReceipt count since last boundary re-anchor
  subagentReceiptsSinceReanchor: number;
  lastSubagentReceiptEvalOrResearch: boolean;
  // Stage 2C 4-signal smart recommender state
  activeParkedDraft: ParkedDraftSignal | null;
  lastReadPaths: string[];
  lastEditPaths: string[];
  lastEditUsedResume: boolean;
  blindGuessLoopTarget: BlindGuessLoopSignal | null;
  highRiskDomainEdits: HighRiskDomainSignal;
  lastAdHocStructuredParse: AdHocParseSignal | null;
  coordinatorCohesionTarget: CoordinatorCohesionSignal | null;
  addedConfigKeys: ConfigAddedKeySignal[];
  consecutiveBashSearchEscapeCount: number;
  // Live V8 virtual worldState (uncommitted Patch files reported deterministically by V8 REPL)
  uncommittedPatchFiles: string[];
  // Last event seq
  seq: number;
}

const FORK_AND_HEDGE_PATTERNS: readonly RegExp[] = [
  /\bwhether\b[^.\n]{4,140}\bor\s+(?:if|whether)\b/i,
  /\b(?:not\s+sure\s+(?:if|whether)|uncertain\s+(?:if|whether)|probably\s+works?|should\s+pass|assuming\s+that)\b/i,
  /\b(?:ambiguity|ambiguous|unverified\s+assumption|could\s+fail\s+if)\b/i,
];

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$|^test_[^/]+\.py$/i;
const TRIVIAL_ENV_BASH_RE = /^\s*(?:git\s+(?:status|branch|log|rev-parse|diff)|ls\b|pwd\b|which\b|env\b|echo\b|python3?\s+--version\b|node\s+-v\b|pip3?\s+(?:list|show|install)\b|python3?\s+-m\s+(?:venv|pip)\b|source\s+|mkdir\b)/i;
const VERIFY_OR_TEST_BASH_RE = /\b(?:pytest|unittest|vitest|jest|mocha|ava|uvu|cargo\s+test|go\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|node\s+(?:--experimental-strip-types\s+)?--test|python(?:3(?:\.\d+)?)?\b[\s\S]*?(?:assert|test|unittest|pytest))\b/i;
const PROBE_SAVE_OR_TEST_RE = /\bprobe\s*\.\s*(?:save|test|xray|diff|why)\s*\(/i;
const CODEMODE_PATCH_RE = /^\s*\/\/\s*@patch\b/m;
const BASH_PATCH_RE = /^\s*#\s*@patch\b/m;
const EARLY_ERROR_LINE_RES: readonly RegExp[] = [
  /\bat\s+cm-\d+\.[a-z0-9]+:(\d+):\d+/i,
  /\bline\s+(\d+):\d+/i,
  /\(line\s+(\d+)(?::\d+)?\)/i,
  /\bSyntaxError[^\n]*?:(\d+):\d+/i,
];
const BRANCH_COMPLEXITY_RE = /\b(?:if|elif|else\s+if|for|while|case|catch|except|switch)\b|&&|\|\||\?\s*[^:?]+\s*:/g;
const RESUME_DRAFT_INPUT_RE = /(?:^|\n)\s*(?:RESUME\s+(patch_draft_\d+)|\[(patch_draft_\d+)\])/im;
const PARKED_DRAFT_TEXT_RE = /\b(patch_draft_\d+)\b/i;
const RUNTIME_TRACE_OBS_RE = /\b(?:trace(?:\s*\.\s*diff)?|probe(?:\s*\.\s*(?:xray|why|diff|test))?|lab\s*\.\s*bisect)\s*\(|\?rev=/;
const ADVERSARIAL_CHECK_RE = /\b(?:verify\s*\.\s*(?:perturb|race)|probe\s*\.\s*fuzz|fc\s*\.\s*(?:assert|property|check|integer|float|double|string|array|record)|fast-check|new\s+Decimal\b|Decimal\s*\(|decimal\.Decimal|proptest|quickcheck|hypothesis|go\s+test\b[^\n]*(?:-race|-fuzz))/;
const MONEY_DOMAIN_WORD_RE =
  /\b(?:cents?|usd|eur|gbp|currency|prices?|pricing|invoice(?:s|d|Total|Amount|Cents)?|ledger|billing|payouts?|refunds?|settlements?|tax(?:es|Rate|Cents|Amount|Total|able)?|subtotals?|prorat(?:e|es|ed|ing|ion)|discounts?|discountRate|bps|basisPoints|fees?|balances?|credits?|debits?|roundHalf\w*|priceCents|amountCents|exchangeRate|Decimal)\b/i;
// Case-sensitive camelCase financial suffixes (no /i so words like `coffee`, `descents`, `accost`, `caprice` never false-trigger)
const MONEY_CAMEL_SUFFIX_RE =
  /(?<=[a-z0-9])(?:Cents?|Currency|Invoice|Billing|Payout|Refund|Settlement|Subtotal|Discount|Bps|BasisPoints|Prices?|Fees?|Costs?|Tax(?:es|Rate)?|Credit|Debit|Balance)\b/;
const MONEY_SNAKE_TERM_RE =
  /(?:^|[^a-z0-9_])(?:[a-z0-9]+_+(?:cents?|usd|eur|gbp|prices?|fees?|costs?|tax(?:es)?|invoice|billing|payout|refund|settlement|subtotal|discount|bps)|(?:price|fee|tax|cents|invoice|billing|payout|refund|discount|subtotal|currency)_[a-z0-9_]+|(?:amount|credit|debit|balance|total|net|gross|unit|item|line|order|base|list|sale|retail|shipping|platform)_(?:cents?|usd|eur|gbp|prices?|fees?|costs?|tax|amount|total)|(?:tax|discount|fee|interest|exchange)_rate)\b/i;

function hasMoneyDomainTerm(cleaned: string): boolean {
  return (
    MONEY_DOMAIN_WORD_RE.test(cleaned)
    || MONEY_CAMEL_SUFFIX_RE.test(cleaned)
    || MONEY_SNAKE_TERM_RE.test(cleaned)
  );
}
const MONEY_ARITH_OR_ROUNDING_RE = /(?:(?:^|[^/*])(?:\*(?!=|\*)|\/(?![/*])|%)(?!=)|\bMath\s*\.\s*(?:round|floor|ceil|trunc)\s*\(|\.\s*toFixed\s*\(|\.\s*(?:round|floor|ceil|trunc)\s*\(|\b(?:new\s+)?Decimal\b|\broundHalf|\bBigInt\s*\(|\b(?:bps|basisPoints|exchangeRate|taxRate|discountRate)\b[^;\n]{0,40}(?:[+\-*/%]|\bMath\.|\bDecimal\b))/;
const PERSISTENCE_CONCURRENCY_RE = /(?:\bsqlite\b|\bDatabaseSync\b|\bwriteFile(?:Sync)?\b|\bappendFile(?:Sync)?\b|\brenameSync\b|\b(?:class|interface|const|let|var)\s+[A-Za-z0-9_]*Store\b|\bnew\s+[A-Za-z0-9_]*Store\b|\.\s*seq\b|\bnextSeq\b|\blastSeq\b|\bwal\b|\bjournal\b|\bmutex\b|\blockFile\b|\bcheckpoint\b)/;
const SUBAGENT_EVAL_OR_RESEARCH_RE = /\b(?:eval(?:uat\w*)?|audit\w*|review\w*|research\w*|scout|compare|comparison|diff\b|judge|lens|critic|challenger|retrospect|verif\w*|report|findings?|path:line)\b/i;

const NON_CODE_COORDINATOR_EXT_RE = /\.(?:md|mdx|txt|rst|json|jsonl|ndjson|yaml|yml|toml|lock|csv|tsv|xml|svg|html|htm|css|scss|less|ini|cfg|conf|env|snap|map)$/i;
const SHAPE_RECEIPT_RE = /^\[shape\]\s+([^\s(]+)\s+\((\d+)L\):(.*)$/gm;
const SHAPE_DUP_BLOCKS_RE = /(\d+)\s+duplicated\s+>=\s*8L\s+blocks?/i;
const BASH_SEARCH_ESCAPE_RE = /(?:^|[;&|]\s*)(?:git\s+(?:-[A-Za-z]\s+\S+\s+)*grep\b|rg\b(?:\s|$))/;

const CONFIG_BASENAME_RES: readonly RegExp[] = [
  /^(?:docker-)?compose[^/]*\.ya?ml$/i,
  /^\.env(?:\.(?:example|sample|template|defaults?))?$/i,
  /^config\.(?:ya?ml|jsonc?|toml|env|ini|conf|cfg|properties|ts|js|mjs|cjs|py|go|rs)$/i,
];
const CONFIG_KEY_DECL_RE = /^\s*(?:-\s*)?["']?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["']?\s*(?:=|:)/;
const TEST_OR_DOC_CONFIG_KEY_RE = /^(?:TEST|MOCK|DUMMY|EXAMPLE|FIXTURE|DEMO|SAMPLE|FAKE|STUB)_/;
const STANDARD_INFRA_CONFIG_KEYS = new Set([
  "NODE_ENV",
  "NODE_OPTIONS",
  "PYTHONUNBUFFERED",
  "PYTHONDONTWRITEBYTECODE",
  "PYTHONPATH",
  "RUST_LOG",
  "RUST_BACKTRACE",
  "GO_ENV",
  "CGO_ENABLED",
  "DATABASE_URL",
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "POSTGRES_DB",
  "POSTGRES_HOST",
  "POSTGRES_PORT",
  "MYSQL_ROOT_PASSWORD",
  "MYSQL_DATABASE",
  "MYSQL_USER",
  "MYSQL_PASSWORD",
  "REDIS_URL",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "CI_COMMIT_SHA",
  "GITHUB_ACTIONS",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "VIRTUAL_ENV",
  "LD_LIBRARY_PATH",
  "COMPOSE_PROJECT_NAME",
  "DOCKER_BUILDKIT",
  "LOG_LEVEL",
  "APP_ENV",
  "RAILS_ENV",
  "FLASK_ENV",
  "DJANGO_SETTINGS_MODULE",
]);

export function isConfigOrEnvFilePath(filePath: string): boolean {
  const norm = normalizePathKey(filePath);
  if (!norm) return false;
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  return CONFIG_BASENAME_RES.some((re) => re.test(base));
}

export function extractUpperSnakeConfigKeys(lines: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const rawLine of lines) {
    const stripped = String(rawLine ?? "")
      .replace(/(?:^|\s)#.*$/, "")
      .replace(/\/\/.*$/, "");
    const m = CONFIG_KEY_DECL_RE.exec(stripped);
    if (!m?.[1]) continue;
    const key = m[1];
    if (key.length < 5) continue;
    if (STANDARD_INFRA_CONFIG_KEYS.has(key)) continue;
    if (TEST_OR_DOC_CONFIG_KEY_RE.test(key)) continue;
    keys.add(key);
  }
  return keys;
}

function parseShapeReceipts(text: string): Map<string, { afterLines: number; dupBlocks: number }> {
  const out = new Map<string, { afterLines: number; dupBlocks: number }>();
  if (!text || !text.includes("[shape]")) return out;
  SHAPE_RECEIPT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SHAPE_RECEIPT_RE.exec(text)) !== null) {
    const key = normalizePathKey(m[1] ?? "");
    const afterLines = Number(m[2] ?? 0);
    const body = m[3] ?? "";
    const dupMatch = SHAPE_DUP_BLOCKS_RE.exec(body);
    const dupBlocks = dupMatch ? Number(dupMatch[1] ?? 0) : 0;
    if (key && Number.isFinite(afterLines) && afterLines > 0) {
      out.set(key, { afterLines, dupBlocks: Number.isFinite(dupBlocks) ? dupBlocks : 0 });
    }
  }
  return out;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
]);

function stripCommentsAndStringsForOpScan(line: string): string {
  const src = String(line ?? "");
  let out = "";
  let i = 0;
  let lastToken: "start" | "op" | "keyword" | "value" = "start";

  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1] ?? "";

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      const close = src.indexOf("*/", i + 2);
      out += " ";
      if (close < 0) break;
      i = close + 2;
      continue;
    }

    // Line comment // ...
    if (ch === "/" && next === "/") {
      break;
    }

    // String / template literals
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      lastToken = "value";
      continue;
    }

    // JS/TS regex literal /.../flags (only when `/` starts a regex, never division after a value!)
    if (ch === "/" && lastToken !== "value") {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < src.length) {
        const c = src[j]!;
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "[") {
          inClass = true;
          j += 1;
          continue;
        }
        if (c === "]" && inClass) {
          inClass = false;
          j += 1;
          continue;
        }
        if (c === "/" && !inClass) {
          j += 1;
          while (j < src.length && /[dgimsuvy]/.test(src[j]!)) j += 1;
          closed = true;
          break;
        }
        if (c === "\r" || c === "\n") break;
        j += 1;
      }
      if (closed) {
        out += " ";
        i = j;
        lastToken = "value";
        continue;
      }
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]!)) j += 1;
      const word = src.slice(i, j);
      out += word;
      lastToken = REGEX_PRECEDING_KEYWORDS.has(word) ? "keyword" : "value";
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[0-9._xXa-fA-Fn]/.test(src[j]!)) j += 1;
      out += src.slice(i, j);
      lastToken = "value";
      i = j;
      continue;
    }

    // Whitespace preserves previous token context
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }

    // Increment/decrement stay value-ending when following a value
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out += ch + next;
      i += 2;
      if (lastToken !== "value") lastToken = "op";
      continue;
    }

    out += ch;
    lastToken = ch === ")" || ch === "]" ? "value" : "op";
    i += 1;
  }

  return out;
}

/**
 * Require BOTH a money/scaling domain signal AND actual arithmetic, rounding, or scaling
 * operations on a file's added/modified lines — passive property forwarding like
 * `metadata: { amountCents }` or type declarations must never false-trigger money hooks.
 */
export function hasMoneyScalingArithmetic(lines: readonly string[]): boolean {
  const moneyLineIndices: number[] = [];
  const arithLineIndices: number[] = [];
  const localMoneyAliases = new Set<string>();

  const stripParamAndJsxPassThrough = (line: string): string =>
    line
      .replace(/\b[A-Za-z_$][\w$-]*\s*=\s*\{\s*[A-Za-z_$][\w$?.]*\s*\}/g, "")
      .replace(/((?:export\s+)?function\s+[A-Za-z_$][\w$]*\s*)\(\s*\{[^)]*\}\s*(?::\s*[^)]+)?\)/g, "$1()")
      .replace(/((?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?)\(\s*\{[^)]*\}\s*(?::\s*[^)]+)?\)\s*=>/g, "$1() =>");

  // First pass: capture local variable aliases destructured or assigned from money fields
  // (e.g. `const { amountCents: amt } = order;` or `const amt = item.priceCents;`)
  for (const rawLn of lines) {
    const cleaned = stripCommentsAndStringsForOpScan(rawLn ?? "").trim();
    if (!cleaned) continue;
    const aliasScan = stripParamAndJsxPassThrough(cleaned);
    for (const m of aliasScan.matchAll(/\b([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)\b/g)) {
      if (hasMoneyDomainTerm(m[1]!) && !/^(?:number|string|boolean|bigint|any|unknown)$/.test(m[2]!)) {
        localMoneyAliases.add(m[2]!);
      }
    }
    for (const m of aliasScan.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;=]+)/g)) {
      if (!/^\s*\(\s*\{/.test(m[2]!) && hasMoneyDomainTerm(m[2]!)) {
        localMoneyAliases.add(m[1]!);
      }
    }
  }

  const lineReferencesMoneyAlias = (line: string): boolean => {
    if (localMoneyAliases.size === 0) return false;
    for (const alias of localMoneyAliases) {
      const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(?<![A-Za-z0-9_$])${esc}(?![A-Za-z0-9_$])`).test(line)) return true;
    }
    return false;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const cleaned = stripCommentsAndStringsForOpScan(lines[idx] ?? "").trim();
    if (!cleaned) continue;
    const isPureTypeLine = /^(?:export\s+)?(?:interface|type)\s+[A-Za-z_$][\w$]*/.test(cleaned);
    const domainScanLine = isPureTypeLine ? "" : stripParamAndJsxPassThrough(cleaned);
    const hasDomain = Boolean(domainScanLine.trim()) && (hasMoneyDomainTerm(domainScanLine) || lineReferencesMoneyAlias(domainScanLine));
    const hasArith = MONEY_ARITH_OR_ROUNDING_RE.test(cleaned);
    if (hasDomain && hasArith) return true;
    if (hasDomain) moneyLineIndices.push(idx);
    if (hasArith) arithLineIndices.push(idx);
  }
  for (const mIdx of moneyLineIndices) {
    for (const aIdx of arithLineIndices) {
      if (Math.abs(mIdx - aIdx) <= 2) return true;
    }
  }
  return false;
}
const STRUCTURED_HELPER_ALREADY_USED_RE = /(?:\.\s*(?:sql|tables|table|jsonLd|yaml|jsonc|toml)\s*\(|\.\s*\$\s*\(|(?<![.\w])sql\s*\(|fs\s*\.\s*readJsonl\s*\(|::rows\[)/;
const STRUCTURED_FILE_PATH_RE = /["'`]?([A-Za-z0-9_./-]+\.(?:jsonl|ndjson|jsonc|json|csv|html|htm|yaml|yml|toml)|\.cache\/web\/[A-Za-z0-9_./-]+)["'`]?/i;

function detectAdHocStructuredParse(rawSource: string): AdHocParseSignal | null {
  const src = String(rawSource ?? "");
  if (!src.trim()) return null;
  if (STRUCTURED_HELPER_ALREADY_USED_RE.test(src)) return null;

  const fileMatch = STRUCTURED_FILE_PATH_RE.exec(src);
  if (!fileMatch?.[1]) return null;
  const targetPath = fileMatch[1].replace(/^\.\//, "");
  const lower = targetPath.toLowerCase();

  const isHtml = lower.endsWith(".html") || lower.endsWith(".htm") || lower.includes(".cache/web/");
  const isYaml = lower.endsWith(".yaml") || lower.endsWith(".yml");
  const isJsonc = lower.endsWith(".jsonc");
  const isToml = lower.endsWith(".toml");
  const isCsv = lower.endsWith(".csv");
  const isJsonl = lower.endsWith(".jsonl") || lower.endsWith(".ndjson");
  const isJson = lower.endsWith(".json");

  if (isHtml) {
    if (
      /\.match(?:All)?\s*\(\s*\/<|new\s+RegExp\s*\(\s*['"]<|\/<(?:table|tr|td|th|div|a|h[1-6]|script|meta|span|li|p)[^/\n]*\/|\bgrep\s+-[a-zA-Z]*[oPE][^|\n]*</i.test(src)
    ) {
      return { format: "html", targetPath, patternKind: "manual HTML regex scraping" };
    }
    return null;
  }

  if (isYaml || isJsonc || isToml) {
    if (
      /\.split\s*\(\s*(?:['"](?:\\r)?\\n['"]|\/\\r\?\\n\/)\s*\)[\s\S]{0,240}(?:\.match|\.exec|\.split\s*\(\s*['"]:['"]\s*\)|startsWith)|new\s+RegExp|\/^\s*\\s\*\[?\\w|\bgrep\s+-[a-zA-Z]*\s+['"]\^/i.test(src)
    ) {
      const format: AdHocParseFormat = isYaml ? "yaml" : isJsonc ? "jsonc" : "toml";
      return { format, targetPath, patternKind: `manual ${format.toUpperCase()} line/regex parsing` };
    }
    return null;
  }

  if (isJsonl || isJson || isCsv) {
    const hasSplitJsonLoop =
      /\.split\s*\(\s*(?:['"](?:\\r)?\\n['"]|\/\\r\?\\n\/)\s*\)[\s\S]{0,280}(?:JSON\.parse|\.split\s*\(\s*['"],['"]\s*\))/.test(src)
      || /\bfor\b[\s\S]{0,180}(?:json\.loads|JSON\.parse|\.split\s*\(\s*['"],['"]\s*\))/.test(src)
      || /\bawk\b[\s\S]{0,120}-F|\bpython3?\s+-c\b[\s\S]{0,260}(?:json\.loads|csv\.reader|split\(['"](?:\\r)?\\n['"]\))/.test(src);
    if (hasSplitJsonLoop) {
      const format: AdHocParseFormat = isJsonl ? "jsonl" : isCsv ? "csv" : "json";
      return { format, targetPath, patternKind: `manual split/${format === "csv" ? "column" : "JSON.parse"} loop` };
    }
  }

  return null;
}

function shortHash(text: string): string {
  return createHash("sha256").update(String(text ?? "")).digest("hex").toUpperCase().slice(0, 8);
}

export function extractNormalized3Grams(code: string): Set<string> {
  const cleaned = String(code ?? "")
    .replace(/\/\/.*$/gm, "")
    .replace(/^\s*#.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = cleaned.split(/[^A-Za-z0-9_]+/).filter(Boolean);
  const grams = new Set<string>();
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    grams.add(`${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`);
  }
  return grams;
}

export function compute3GramJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const g of smaller) {
    if (larger.has(g)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export function analyzeThinkingForForks(thinkingText: string): {
  chars: number;
  hedgeCount: number;
  hasFork: boolean;
  excerpt: string;
} {
  const text = String(thinkingText ?? "");
  const chars = text.length;
  if (chars === 0) {
    return { chars: 0, hedgeCount: 0, hasFork: false, excerpt: "" };
  }
  let hedgeCount = 0;
  let matchedExcerpt = "";
  for (const re of FORK_AND_HEDGE_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      hedgeCount += 1;
      if (!matchedExcerpt) {
        const start = Math.max(0, m.index - 40);
        const end = Math.min(text.length, m.index + m[0].length + 100);
        matchedExcerpt = text.slice(start, end).replace(/\s+/g, " ").trim();
      }
    }
  }
  return {
    chars,
    hedgeCount,
    hasFork: hedgeCount > 0,
    excerpt: matchedExcerpt || text.slice(-140).replace(/\s+/g, " ").trim(),
  };
}

export function detectMultiSectionSpec(promptText: string): boolean {
  const text = String(promptText ?? "");
  if (text.length < 300) return false;
  const headings = text.match(/^#{1,4}\s+\S+/gm) ?? [];
  if (headings.length >= 2) return true;
  const bullets = text.match(/^\s*(?:[-*]|\d+\.)\s+\S+/gm) ?? [];
  if (bullets.length >= 4 && text.length >= 600) return true;
  return text.length >= 1500 && /\b(?:specification|requirements?|checkpoint|endpoints?|validation|schema)\b/i.test(text);
}

function extractResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c: any) => (c && typeof c === "object" && typeof c.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractErrorLineFromText(text: string): number {
  for (const re of EARLY_ERROR_LINE_RES) {
    const m = re.exec(text);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n >= 1) return n;
    }
  }
  return 0;
}

function normalizePathKey(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/\?\/.+\/[ims]*$/, "")
    .replace(/(?:::|:).*$/, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function parseLineRangeSelectors(rawSelector: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const colonIdx = rawSelector.indexOf(":");
  if (colonIdx < 0) return out;
  const suffix = rawSelector.slice(colonIdx + 1);
  if (suffix.startsWith(":")) return out; // symbol selector
  for (const part of suffix.split(",")) {
    const mRange = /^(\d+)(?:\.\.|-)(\d+)$/.exec(part.trim());
    if (mRange) {
      const a = Number(mRange[1]);
      const b = Number(mRange[2]);
      if (Number.isFinite(a) && Number.isFinite(b) && b >= a) out.push([a, b]);
      continue;
    }
    const mPlus = /^(\d+)\+(\d+)$/.exec(part.trim());
    if (mPlus) {
      const a = Number(mPlus[1]);
      const count = Number(mPlus[2]);
      if (Number.isFinite(a) && Number.isFinite(count) && count > 0) out.push([a, a + count - 1]);
    }
  }
  return out;
}

function countComplexity(code: string): number {
  const matches = String(code ?? "").match(BRANCH_COMPLEXITY_RE);
  return matches ? matches.length : 0;
}

function extractAddedShingles(lines: readonly string[]): string[] {
  const normLines = lines
    .map((l) => l.trim())
    .filter((l) => l.length >= 8 && !l.startsWith("#") && !l.startsWith("//"));
  const shingles: string[] = [];
  for (let i = 0; i + 3 < normLines.length; i += 1) {
    shingles.push(normLines.slice(i, i + 4).join(" | "));
  }
  return shingles;
}

function parseEditDeltaMetrics(
  editInput: string,
  structuredEdits?: unknown,
): {
  files: string[];
  addedLines: string[];
  removedLines: string[];
  addedLinesByFile: Map<string, string[]>;
  removedLinesByFile: Map<string, string[]>;
  deltaSloc: number;
  complexityDelta: number;
} {
  const text = String(editInput ?? "");
  const files: string[] = [];
  const addedLines: string[] = [];
  const removedLines: string[] = [];
  const addedLinesByFile = new Map<string, string[]>();
  const removedLinesByFile = new Map<string, string[]>();
  let currentFile = "";
  const pushAdded = (fileKey: string, lineText: string) => {
    addedLines.push(lineText);
    if (!fileKey) return;
    let list = addedLinesByFile.get(fileKey);
    if (!list) {
      list = [];
      addedLinesByFile.set(fileKey, list);
    }
    list.push(lineText);
  };
  const pushRemoved = (fileKey: string, lineText: string) => {
    removedLines.push(lineText);
    if (!fileKey) return;
    let list = removedLinesByFile.get(fileKey);
    if (!list) {
      list = [];
      removedLinesByFile.set(fileKey, list);
    }
    list.push(lineText);
  };

  for (const line of text.split(/\r?\n/)) {
    const hdr = /^\[([^\]#]+)(?:#[0-9A-Za-z]+)?\]/.exec(line);
    if (hdr) {
      const p = normalizePathKey(hdr[1] ?? "");
      if (p) {
        currentFile = p;
        if (!files.includes(p)) files.push(p);
        if (!addedLinesByFile.has(p)) addedLinesByFile.set(p, []);
        if (!removedLinesByFile.has(p)) removedLinesByFile.set(p, []);
      }
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      pushAdded(currentFile, line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      pushRemoved(currentFile, line.slice(1));
    }
  }

  if (Array.isArray(structuredEdits)) {
    for (const item of structuredEdits) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const p = normalizePathKey(String(rec.file ?? rec.path ?? ""));
      if (!p) continue;
      if (!files.includes(p)) files.push(p);
      if (!addedLinesByFile.has(p)) addedLinesByFile.set(p, []);
      if (!removedLinesByFile.has(p)) removedLinesByFile.set(p, []);
      const pushSnippet = (snippet: unknown) => {
        if (typeof snippet !== "string" || !snippet) return;
        for (const l of snippet.split(/\r?\n/)) pushAdded(p, l);
      };
      if (Array.isArray(rec.replace)) {
        for (const r of rec.replace) {
          if (Array.isArray(r) && typeof r[2] === "string") pushSnippet(r[2]);
        }
      }
      if (Array.isArray(rec.insertAfter)) {
        for (const r of rec.insertAfter) {
          if (Array.isArray(r) && typeof r[1] === "string") pushSnippet(r[1]);
        }
      }
      if (Array.isArray(rec.insertBefore)) {
        for (const r of rec.insertBefore) {
          if (Array.isArray(r) && typeof r[1] === "string") pushSnippet(r[1]);
        }
      }
    }
  }
  const deltaSloc = addedLines.length - removedLines.length;
  const complexityDelta = countComplexity(addedLines.join("\n")) - countComplexity(removedLines.join("\n"));
  return { files, addedLines, removedLines, addedLinesByFile, removedLinesByFile, deltaSloc, complexityDelta };
}

function isSubagentEvalOrResearchReceipt(toolName: string, input: Record<string, unknown>, text: string): boolean {
  const meta = [
    typeof input.name === "string" ? input.name : "",
    typeof input.agent === "string" ? input.agent : "",
    typeof input.task === "string" ? input.task.slice(0, 400) : "",
    typeof input.prompt === "string" ? input.prompt.slice(0, 400) : "",
    text.slice(0, 1200),
  ].join("\n");
  if (SUBAGENT_EVAL_OR_RESEARCH_RE.test(meta)) return true;
  // Any subagent report citing concrete file:line or diff verdicts benefits from firsthand verification.
  return /\b[A-Za-z0-9_./-]+\.[a-z0-9]{1,5}:\d+\b/.test(text.slice(0, 1500));
}

function isSubagentHostReceipt(toolName: string, text: string, event: any): boolean {
  const tn = String(toolName ?? "");
  const isSubagentTool =
    tn === "subagent"
    || tn === "subagent_send"
    || tn === "subagent_resume"
    || tn === "mcp__t3-code__delegate_task"
    || tn === "t3_thread_send";
  if (!isSubagentTool) {
    return Boolean(event?.details?.hostReceipt || event?.structuredContent?.hostReceipt);
  }
  if (event?.details?.hostReceipt || event?.structuredContent?.hostReceipt) return true;
  if (/<subagent_report\b/i.test(text)) return true;
  if (/\bSub-agent\s+"[^"]+"\s+(?:completed|pinged)\b/i.test(text)) return true;
  if (
      /\bsa:[a-z0-9_.-]+\b/i.test(text)
      || /\b(?:HostReceipt|done\s*\||status["']?\s*[:=]\s*["']?completed)\b/i.test(text)
  ) {
    return true;
  }
  return false;
}

export class SignalRingBuffer {
  private readonly buffer: Array<SignalRecord | undefined>;
  private writeIdx = 0;
  private count = 0;
  private seq = 0;
  private turn = 0;

  // Cognitive & thinking state
  private streamThinkingBuf = "";
  private lastThinkingChars = 0;
  private lastThinkingHedgeCount = 0;
  private lastThinkingHasFork = false;
  private lastThinkingForkExcerpt = "";
  private lastForkTurn = -1;
  private probesSinceFork = 0;
  private multiSectionSpecInContext = false;

  // Tool & script state
  private lastToolName = "";
  private lastToolIsError = false;
  private lastToolTargetPath = "";
  private lastToolTargetHash = "";
  private readonly recentScripts: ScriptHistoryEntry[] = [];
  private codemodeCellCounter = 0;
  private bashCellCounter = 0;
  private lastCodemodeCellLines = 0;
  private lastCodemodeErrorLine = 0;
  private lastCodemodeInterpreter = "";
  private lastCodemodeFailed = false;
  private earlyLineFailureStreak = 0;
  private lastScriptTool: "codemode" | "bash" | "" = "";
  private lastScriptLines = 0;
  private lastScriptUsedPatchOrId = false;
  private lastScriptMaxJaccard = 0;
  private lastScriptMatchedCell = "";

  // Mutation, keyhole & probe state
  private lastMutationLines = 0;
  private lastEditDeltaSloc = 0;
  private lastMutationIsNonTest = false;
  private savedProbesCount = 0;
  private runtimeProbesRun = 0;
  private runtimeProbesBeforeTool = 0;
  private readonly files = new Map<string, FileTrackingState>();
  private readonly mutatedFiles = new Set<string>();
  private lastMutatedFileKey = "";

  // Immunity & reanchor state
  private inFlightParallelCalls = 0;
  private consecutiveEditTurns = 0;
  private lastVerifyOrGraphTurn = -999;
  private subagentReceiptsSinceReanchor = 0;
  private lastSubagentReceiptEvalOrResearch = false;
  private readonly capacity: number;

  // Stage 2C 4-signal smart recommender state
  private activeParkedDraft: ParkedDraftSignal | null = null;
  private lastReadPaths: string[] = [];
  private lastEditPaths: string[] = [];
  private lastEditUsedResume = false;
  private readonly editsInGuessLoopByFile = new Map<string, number>();
  private failingTestsInGuessLoop = 0;
  private lastFailingTestCmd = "";
  private lastGuessLoopFile = "";
  private runtimeObsInGuessLoop = 0;
  private readonly highRiskFiles = new Map<string, Set<HighRiskCategory>>();
  private highRiskTestsRanAfterEdit = false;
  private highRiskAdversarialRanAfterEdit = false;
  private lastAdHocStructuredParse: AdHocParseSignal | null = null;
  private coordinatorCohesionTarget: CoordinatorCohesionSignal | null = null;
  private readonly addedConfigKeysByFile = new Map<string, Set<string>>();
  private consecutiveBashSearchEscapeCount = 0;
  private uncommittedPatchFiles: string[] = [];

  constructor(capacity = SIGNAL_RING_CAPACITY) {
    this.capacity = capacity;
    this.buffer = new Array<SignalRecord | undefined>(capacity);
  }

  private push(rec: Omit<SignalRecord, "seq" | "ts" | "turn">): SignalRecord {
    this.seq += 1;
    const full: SignalRecord = {
      seq: this.seq,
      ts: Date.now(),
      turn: this.turn,
      ...rec,
    };
    this.buffer[this.writeIdx] = full;
    this.writeIdx = (this.writeIdx + 1) % this.capacity;
    if (this.count < this.capacity) this.count += 1;
    return full;
  }

  reset(): void {
    this.buffer.fill(undefined);
    this.writeIdx = 0;
    this.count = 0;
    this.seq = 0;
    this.turn = 0;
    this.streamThinkingBuf = "";
    this.lastThinkingChars = 0;
    this.lastThinkingHedgeCount = 0;
    this.lastThinkingHasFork = false;
    this.lastThinkingForkExcerpt = "";
    this.lastForkTurn = -1;
    this.probesSinceFork = 0;
    this.multiSectionSpecInContext = false;
    this.lastToolName = "";
    this.lastToolIsError = false;
    this.lastToolTargetPath = "";
    this.lastToolTargetHash = "";
    this.recentScripts.length = 0;
    this.codemodeCellCounter = 0;
    this.bashCellCounter = 0;
    this.lastCodemodeCellLines = 0;
    this.lastCodemodeErrorLine = 0;
    this.lastCodemodeInterpreter = "";
    this.lastCodemodeFailed = false;
    this.earlyLineFailureStreak = 0;
    this.lastScriptTool = "";
    this.lastScriptLines = 0;
    this.lastScriptUsedPatchOrId = false;
    this.lastScriptMaxJaccard = 0;
    this.lastScriptMatchedCell = "";
    this.lastMutationLines = 0;
    this.lastEditDeltaSloc = 0;
    this.lastMutationIsNonTest = false;
    this.savedProbesCount = 0;
    this.runtimeProbesRun = 0;
    this.runtimeProbesBeforeTool = 0;
    this.files.clear();
    this.mutatedFiles.clear();
    this.lastMutatedFileKey = "";
    this.inFlightParallelCalls = 0;
    this.consecutiveEditTurns = 0;
    this.lastVerifyOrGraphTurn = -999;
    this.subagentReceiptsSinceReanchor = 0;
    this.lastSubagentReceiptEvalOrResearch = false;
    this.activeParkedDraft = null;
    this.lastReadPaths = [];
    this.lastEditPaths = [];
    this.lastEditUsedResume = false;
    this.editsInGuessLoopByFile.clear();
    this.failingTestsInGuessLoop = 0;
    this.lastFailingTestCmd = "";
    this.lastGuessLoopFile = "";
    this.runtimeObsInGuessLoop = 0;
    this.highRiskFiles.clear();
    this.highRiskTestsRanAfterEdit = false;
    this.highRiskAdversarialRanAfterEdit = false;
    this.lastAdHocStructuredParse = null;
    this.coordinatorCohesionTarget = null;
    this.addedConfigKeysByFile.clear();
    this.consecutiveBashSearchEscapeCount = 0;
    this.uncommittedPatchFiles = [];
  }

  size(): number {
    return this.count;
  }

  recent(limit = this.capacity): SignalRecord[] {
    const n = Math.min(limit, this.count);
    const out: SignalRecord[] = [];
    for (let i = 0; i < n; i += 1) {
      const idx = (this.writeIdx - 1 - i + this.capacity * 2) % this.capacity;
      const item = this.buffer[idx];
      if (item) out.push(item);
    }
    return out.reverse();
  }

  observeUserTurn(promptText: string): void {
    if (detectMultiSectionSpec(promptText)) {
      this.multiSectionSpecInContext = true;
    }
    // New wave: reset per-wave seenLinesInWave (preserving known totalLines & edit history!)
    for (const f of this.files.values()) {
      f.seenLinesInWave.clear();
    }
    this.inFlightParallelCalls = 0;
    this.consecutiveEditTurns = 0;
    this.lastAdHocStructuredParse = null;
    this.lastReadPaths = [];
    this.lastEditPaths = [];
    this.lastEditUsedResume = false;
    this.push({ kind: "user_turn", summary: String(promptText ?? "").slice(0, 80) });
  }

  observeThinkingDelta(delta: string): void {
    if (!delta || typeof delta !== "string") return;
    // Keep bounded stream buffer (last 24KB) for live streaming observation
    this.streamThinkingBuf += delta;
    if (this.streamThinkingBuf.length > 24_576) {
      this.streamThinkingBuf = this.streamThinkingBuf.slice(-24_576);
    }
  }

  observeAssistantMessage(msg: any): void {
    this.turn += 1;
    const blocks = Array.isArray(msg?.content) ? msg.content : [];
    let thinking = "";
    let toolCallCount = 0;
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "thinking" && typeof b.thinking === "string") {
        thinking += b.thinking;
      } else if (b.type === "toolCall" || b.type === "tool_use") {
        toolCallCount += 1;
      }
    }
    if (!thinking && this.streamThinkingBuf) {
      thinking = this.streamThinkingBuf;
    }
    this.streamThinkingBuf = "";

    const analyzed = analyzeThinkingForForks(thinking);
    // Preserve previous fork metadata across pure tool-free closeout turn if immediately preceded by a fork turn
    if (analyzed.chars > 0) {
      this.lastThinkingChars = analyzed.chars;
      this.lastThinkingHedgeCount = analyzed.hedgeCount;
      this.lastThinkingHasFork = analyzed.hasFork;
      this.lastThinkingForkExcerpt = analyzed.excerpt;
      if (analyzed.hasFork) {
        this.lastForkTurn = this.turn;
        this.probesSinceFork = 0;
      }
    } else if (toolCallCount > 0) {
      // Fresh tool turn with 0 thinking resets lastThinkingChars so old think-wall doesn't re-fire
      this.lastThinkingChars = 0;
      this.lastThinkingHedgeCount = 0;
      this.lastThinkingHasFork = false;
    }

    this.inFlightParallelCalls = toolCallCount;
    this.push({
      kind: "assistant_turn",
      summary: `think=${analyzed.chars} calls=${toolCallCount}`,
    });
  }

  observeToolCall(event: any): void {
    const toolName = String(event?.toolName ?? event?.name ?? "");
    const batchCount = typeof event?.parallelCallCount === "number" ? event.parallelCallCount : undefined;
    if (batchCount !== undefined && batchCount >= 1) {
      this.inFlightParallelCalls = batchCount;
    }
    this.push({ kind: "tool_call", toolName });
  }

  private getOrCreateFile(pathKey: string): FileTrackingState {
    let f = this.files.get(pathKey);
    if (!f) {
      f = {
        path: pathKey,
        isTest: TEST_PATH_RE.test(pathKey),
        totalLines: 0,
        seenLinesInWave: new Set<number>(),
        editCount: 0,
        sessionNetLinesAdded: 0,
        shapeDuplicateBlocks: 0,
        complexityDeltaTotal: 0,
        lastComplexityDelta: 0,
        cloneBlockCount: 0,
        addedShingles: new Set<string>(),
        lastHash: shortHash(pathKey),
      };
      this.files.set(pathKey, f);
    }
    return f;
  }

  observeToolResult(event: any): SignalSnapshot {
    const toolName = String(event?.toolName ?? "");
    const input = (event?.input && typeof event.input === "object" ? event.input : {}) as Record<string, unknown>;
    const text = extractResultText(event?.content);
    const failed = isToolError(event) || (toolName === "bash" && isBashFailure(event));

    this.lastToolName = toolName;
    this.lastToolIsError = failed;
    this.coordinatorCohesionTarget = null;
    if (toolName !== "bash") {
      this.consecutiveBashSearchEscapeCount = 0;
    }
    this.lastToolTargetPath = "";
    this.lastToolTargetHash = shortHash(`${toolName}:${this.seq}`);
    this.lastScriptTool = "";
    this.lastScriptLines = 0;
    this.lastScriptUsedPatchOrId = false;
    this.lastScriptMaxJaccard = 0;
    this.lastScriptMatchedCell = "";
    this.lastMutationLines = 0;
    this.lastEditDeltaSloc = 0;
    this.lastMutationIsNonTest = false;
    this.runtimeProbesBeforeTool = this.runtimeProbesRun;
    this.lastReadPaths = [];
    this.lastEditPaths = [];
    this.lastEditUsedResume = false;
    this.lastAdHocStructuredParse = null;
    this.lastSubagentReceiptEvalOrResearch = false;

    // 1. Track subagent HostReceipts for boundary-reanchor-capsule
    if (!failed && isSubagentHostReceipt(toolName, text, event)) {
      this.subagentReceiptsSinceReanchor += 1;
      if (isSubagentEvalOrResearchReceipt(toolName, input, text)) {
        this.lastSubagentReceiptEvalOrResearch = true;
      }
    }
    if (!failed && (toolName === "compress" || (toolName === "tools" && input.request === "compress"))) {
      this.subagentReceiptsSinceReanchor = 0;
    }

    // 2. Track refs / lsp_validate / verify for Golden-Turn Immunity
    if (toolName === "refs" || (toolName === "lsp_validate" && !isLspValidateFailure(event))) {
      this.lastVerifyOrGraphTurn = this.turn;
      this.consecutiveEditTurns = 0;
      if (toolName === "lsp_validate") {
        this.editsInGuessLoopByFile.clear();
        this.failingTestsInGuessLoop = 0;
        this.lastFailingTestCmd = "";
        this.runtimeObsInGuessLoop = 0;
      }
    }

    // 3. Track read slices for Keyhole Ratio
    if (toolName === "read" && !failed) {
      const rawPaths: string[] = [];
      if (typeof input.path === "string") rawPaths.push(input.path);
      if (Array.isArray(input.paths)) {
        for (const p of input.paths) if (typeof p === "string") rawPaths.push(p);
      }
      // Also inspect header tags `[path#HASH]` and numbered lines in output
      for (const rawSel of rawPaths) {
        const key = normalizePathKey(rawSel);
        if (!key) continue;
        this.lastReadPaths.push(key);
        const f = this.getOrCreateFile(key);
        const ranges = parseLineRangeSelectors(rawSel);
        if (ranges.length > 0) {
          for (const [a, b] of ranges) {
            const capB = Math.min(b, a + 5000);
            for (let ln = a; ln <= capB; ln += 1) f.seenLinesInWave.add(ln);
            if (b > f.totalLines) f.totalLines = b;
          }
        } else {
          // Bare read or :full — count numbered lines shown
          const lineNums = [...text.matchAll(/^(\d+):/gm)].map((m) => Number(m[1]));
          for (const ln of lineNums) {
            f.seenLinesInWave.add(ln);
            if (ln > f.totalLines) f.totalLines = ln;
          }
        }
      }
      // Extract explicit total line counts `(1264L)` from read output headers if present
      for (const m of text.matchAll(/\[([^\]#]+)(?:#([0-9A-Fa-f]{8}))?\](?:\s*\((\d+)L\))?/g)) {
        const key = normalizePathKey(m[1] ?? "");
        if (!key) continue;
        const f = this.getOrCreateFile(key);
        if (m[2]) f.lastHash = m[2].toUpperCase();
        if (m[3]) {
          const tot = Number(m[3]);
          if (Number.isFinite(tot) && tot > f.totalLines) f.totalLines = tot;
        }
      }
      // Also capture outline summary line count (`680 lines.`) when reading a single file
      if (this.lastReadPaths.length === 1) {
        const summaryLines = /^(\d+)\s+lines\./m.exec(text);
        if (summaryLines?.[1]) {
          const tot = Number(summaryLines[1]);
          const f = this.getOrCreateFile(this.lastReadPaths[0]!);
          if (Number.isFinite(tot) && tot > f.totalLines) f.totalLines = tot;
        }
      }
      this.consecutiveEditTurns = 0;
    }

    // 4. Track write mutations
    if (toolName === "write" && !failed) {
      const p = normalizePathKey(typeof input.path === "string" ? input.path : "");
      const body = typeof input.content === "string" ? input.content : "";
      const lines = body ? body.split(/\r?\n/) : [];
      const lineCount = lines.length;
      const shapeByFile = parseShapeReceipts(text);
      if (p) {
        const f = this.getOrCreateFile(p);
        const beforeLines = f.totalLines;
        const shapeInfo = shapeByFile.get(p) ?? [...shapeByFile.values()][0];
        const netDelta = beforeLines > 0 ? Math.max(0, lineCount - beforeLines) : lineCount;
        f.totalLines = Math.max(f.totalLines, lineCount, shapeInfo?.afterLines ?? 0);
        for (let ln = 1; ln <= Math.min(lineCount, 5000); ln += 1) f.seenLinesInWave.add(ln);
        f.editCount += 1;
        if (beforeLines > 0) f.sessionNetLinesAdded += netDelta;
        if (shapeInfo && shapeInfo.dupBlocks > f.shapeDuplicateBlocks) {
          f.shapeDuplicateBlocks = shapeInfo.dupBlocks;
        }
        f.lastHash = shortHash(body);
        if (isConfigOrEnvFilePath(p)) {
          const keys = extractUpperSnakeConfigKeys(lines);
          if (keys.size > 0) {
            const set = this.addedConfigKeysByFile.get(p) ?? new Set<string>();
            for (const k of keys) set.add(k);
            this.addedConfigKeysByFile.set(p, set);
          }
        }
        if (!f.isTest && !NON_CODE_COORDINATOR_EXT_RE.test(p)) {
          const dupBlocks = shapeInfo?.dupBlocks ?? 0;
          if (f.totalLines > 600 && dupBlocks >= 3) {
            this.coordinatorCohesionTarget = {
              file: p,
              totalLines: f.totalLines,
              beforeLines,
              netAddedThisEdit: netDelta,
              sessionNetLinesAdded: f.sessionNetLinesAdded,
              editCount: f.editCount,
              shapeDuplicateBlocks: dupBlocks,
              reason: "shape_duplicates",
            };
          } else if (
            beforeLines > 600
            && f.editCount >= 2
            && (netDelta >= 25 || (f.sessionNetLinesAdded >= 25 && netDelta > 0))
          ) {
            this.coordinatorCohesionTarget = {
              file: p,
              totalLines: f.totalLines,
              beforeLines,
              netAddedThisEdit: netDelta,
              sessionNetLinesAdded: f.sessionNetLinesAdded,
              editCount: f.editCount,
              shapeDuplicateBlocks: f.shapeDuplicateBlocks,
              reason: "overgrown_growth",
            };
          }
        }
        const addedShingles = extractAddedShingles(lines);
        for (const s of addedShingles) {
          if (f.addedShingles.has(s)) f.cloneBlockCount += 1;
          else if (f.addedShingles.size < 2000) f.addedShingles.add(s);
        }
        const cc = countComplexity(body);
        f.lastComplexityDelta = cc;
        f.complexityDeltaTotal += cc;
        this.mutatedFiles.add(p);
        this.lastMutatedFileKey = p;
        this.lastToolTargetPath = p;
        this.lastToolTargetHash = f.lastHash;
        this.lastMutationIsNonTest = !f.isTest;
        if (!f.isTest) {
          this.editsInGuessLoopByFile.set(p, (this.editsInGuessLoopByFile.get(p) ?? 0) + 1);
          this.lastGuessLoopFile = p;
          if (!/\.(?:md|mdx|txt|rst|json|jsonl|ya?ml|toml|lock|csv)$/i.test(p)) {
            const cats = this.highRiskFiles.get(p) ?? new Set<HighRiskCategory>();
            let addedHighRisk = false;
            if (hasMoneyScalingArithmetic(body.split(/\r?\n/))) { cats.add("money"); addedHighRisk = true; }
            if (PERSISTENCE_CONCURRENCY_RE.test(body)) { cats.add("persistence"); addedHighRisk = true; }
            if (addedHighRisk) {
              this.highRiskFiles.set(p, cats);
              this.highRiskTestsRanAfterEdit = false;
              this.highRiskAdversarialRanAfterEdit = false;
            }
          }
        } else if (ADVERSARIAL_CHECK_RE.test(body)) {
          this.highRiskAdversarialRanAfterEdit = true;
        }
      }
      this.lastMutationLines = lineCount;
      this.lastEditDeltaSloc = lineCount;
      this.consecutiveEditTurns += 1;
    }

    // 5. Track edit mutations (Keyhole Ratio + complexity/clone delta)
    if (toolName === "edit") {
      const editInput = typeof input.input === "string" ? input.input : "";
      const resumeMatch = RESUME_DRAFT_INPUT_RE.exec(editInput);
      const det = event.details && typeof event.details === "object" ? (event.details as Record<string, unknown>) : undefined;
      const sc = event.structuredContent && typeof event.structuredContent === "object"
        ? (event.structuredContent as Record<string, unknown>)
        : undefined;
      const resumedDraftId =
        (typeof det?.resumedDraftId === "string" && det.resumedDraftId)
        || (typeof sc?.resumedDraftId === "string" && sc.resumedDraftId)
        || resumeMatch?.[1]
        || resumeMatch?.[2]
        || "";
      this.lastEditUsedResume = Boolean(resumedDraftId);
      const metrics = parseEditDeltaMetrics(editInput, input.edits);
      const editedPaths = metrics.files.length > 0 ? metrics.files : extractEditedPaths(event);
      this.lastEditPaths = editedPaths.map((p) => normalizePathKey(p)).filter(Boolean);

      // Track auto-parked patch_draft_N on atomic multi-file preflight/syntax failure
      const parkedDraftId =
        (typeof det?.parkedDraftId === "string" && det.parkedDraftId)
        || (typeof sc?.parkedDraftId === "string" && sc.parkedDraftId)
        || (failed && /\b(?:parked|RESUME)\b/i.test(text) ? (PARKED_DRAFT_TEXT_RE.exec(text)?.[1] ?? "") : "");
      if (parkedDraftId && !resumedDraftId) {
        const rawFilesList = Array.isArray(det?.files)
          ? (det!.files as Array<Record<string, unknown>>)
          : Array.isArray(sc?.files)
            ? (sc!.files as Array<Record<string, unknown>>)
            : [];
        const failedSet = new Set<string>();
        const parkedSet = new Set<string>();
        for (const item of rawFilesList) {
          const fp = normalizePathKey(typeof item?.path === "string" ? item.path : "");
          if (!fp) continue;
          const st = String(item?.status ?? "").toLowerCase();
          if (st === "error" || st === "failed" || st === "rejected") failedSet.add(fp);
          else if (st === "parked" || st === "validated" || st === "staged" || st === "ok") parkedSet.add(fp);
        }
        for (const m of text.matchAll(/(?:failed|error|stale|syntax\s+error)[^\n]{0,40}?([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/gi)) {
          const fp = normalizePathKey(m[1] ?? "");
          if (fp) failedSet.add(fp);
        }
        if (parkedSet.size === 0) {
          for (const ep of this.lastEditPaths) {
            if (!failedSet.has(ep)) parkedSet.add(ep);
          }
        }
        const countFromDetails =
          typeof det?.parkedCount === "number"
            ? det.parkedCount
            : typeof sc?.parkedCount === "number"
              ? sc.parkedCount
              : 0;
        const countFromText = Number(/(\d+)\s+(?:valid|validated|parked)\s+file/i.exec(text)?.[1] ?? 0);
        const parkedCount = Math.max(countFromDetails, countFromText, parkedSet.size);
        this.activeParkedDraft = {
          draftId: parkedDraftId,
          parkedFiles: [...parkedSet],
          failedFiles: [...failedSet],
          parkedCount,
          parkedAtSeq: this.seq + 1,
          resumed: false,
        };
      } else if (!failed && resumedDraftId && this.activeParkedDraft) {
        if (this.activeParkedDraft.draftId.toLowerCase() === resumedDraftId.toLowerCase()) {
          this.activeParkedDraft = null;
        }
      }

      if (!failed) {
        const addedBody = metrics.addedLines.join("\n");
        this.lastEditDeltaSloc = metrics.deltaSloc;
        this.lastMutationLines = metrics.addedLines.length;
        const newShingles = extractAddedShingles(metrics.addedLines);
        const shapeByFile = parseShapeReceipts(text);
        let anyNonTest = false;
        for (const rawP of editedPaths) {
          const p = normalizePathKey(rawP);
          if (!p) continue;
          const f = this.getOrCreateFile(p);
          const fileAddedLines = metrics.addedLinesByFile.has(p)
            ? metrics.addedLinesByFile.get(p)!
            : (editedPaths.length === 1 ? metrics.addedLines : []);
          const fileRemovedLines = metrics.removedLinesByFile.has(p)
            ? metrics.removedLinesByFile.get(p)!
            : (editedPaths.length === 1 ? metrics.removedLines : []);
          const fileNetDelta = fileAddedLines.length - fileRemovedLines.length;
          const beforeLines = f.totalLines;
          const shapeInfo = shapeByFile.get(p) ?? (editedPaths.length === 1 ? [...shapeByFile.values()][0] : undefined);
          f.editCount += 1;
          f.totalLines = Math.max(f.totalLines + Math.max(0, fileNetDelta), shapeInfo?.afterLines ?? 0);
          if (fileNetDelta > 0) f.sessionNetLinesAdded += fileNetDelta;
          if (shapeInfo && shapeInfo.dupBlocks > f.shapeDuplicateBlocks) {
            f.shapeDuplicateBlocks = shapeInfo.dupBlocks;
          }
          f.lastComplexityDelta = metrics.complexityDelta;
          f.complexityDeltaTotal += Math.max(0, metrics.complexityDelta);
          for (const s of newShingles) {
            if (f.addedShingles.has(s)) f.cloneBlockCount += 1;
            else if (f.addedShingles.size < 2000) f.addedShingles.add(s);
          }
          f.lastHash = shortHash(`${p}:${f.editCount}:${metrics.addedLines.length}`);
          this.mutatedFiles.add(p);
          this.lastMutatedFileKey = p;
          this.lastToolTargetPath = p;
          this.lastToolTargetHash = f.lastHash;
          if (isConfigOrEnvFilePath(p)) {
            const addedKeys = extractUpperSnakeConfigKeys(fileAddedLines);
            const removedKeys = extractUpperSnakeConfigKeys(fileRemovedLines);
            const existingSet = this.addedConfigKeysByFile.get(p) ?? new Set<string>();
            for (const rk of removedKeys) {
              if (!addedKeys.has(rk)) existingSet.delete(rk);
            }
            for (const ak of addedKeys) {
              if (!removedKeys.has(ak)) existingSet.add(ak);
            }
            if (existingSet.size > 0) this.addedConfigKeysByFile.set(p, existingSet);
            else this.addedConfigKeysByFile.delete(p);
          }
          if (!f.isTest && !NON_CODE_COORDINATOR_EXT_RE.test(p)) {
            const dupBlocks = shapeInfo?.dupBlocks ?? 0;
            if (f.totalLines > 600 && dupBlocks >= 3) {
              this.coordinatorCohesionTarget = {
                file: p,
                totalLines: f.totalLines,
                beforeLines,
                netAddedThisEdit: fileNetDelta,
                sessionNetLinesAdded: f.sessionNetLinesAdded,
                editCount: f.editCount,
                shapeDuplicateBlocks: dupBlocks,
                reason: "shape_duplicates",
              };
            } else if (
              beforeLines > 600
              && f.editCount >= 2
              && (fileNetDelta >= 25 || (f.sessionNetLinesAdded >= 25 && fileNetDelta > 0))
            ) {
              this.coordinatorCohesionTarget = {
                file: p,
                totalLines: f.totalLines,
                beforeLines,
                netAddedThisEdit: fileNetDelta,
                sessionNetLinesAdded: f.sessionNetLinesAdded,
                editCount: f.editCount,
                shapeDuplicateBlocks: f.shapeDuplicateBlocks,
                reason: "overgrown_growth",
              };
            }
          }
          // Strictly scope high-risk detection to THIS file's added/modified diff lines
          // so a multi-file batch never cross-taints sibling files (e.g. audit.ts).
          const fileAddedBody = fileAddedLines.join("\n");
          if (!f.isTest) {
            anyNonTest = true;
            this.editsInGuessLoopByFile.set(p, (this.editsInGuessLoopByFile.get(p) ?? 0) + 1);
            this.lastGuessLoopFile = p;
            if (!/\.(?:md|mdx|txt|rst|json|jsonl|ya?ml|toml|lock|csv)$/i.test(p)) {
              const cats = this.highRiskFiles.get(p) ?? new Set<HighRiskCategory>();
              let addedHighRisk = false;
              if (hasMoneyScalingArithmetic(fileAddedLines)) { cats.add("money"); addedHighRisk = true; }
              if (PERSISTENCE_CONCURRENCY_RE.test(fileAddedBody)) { cats.add("persistence"); addedHighRisk = true; }
              if (addedHighRisk) {
                this.highRiskFiles.set(p, cats);
                this.highRiskTestsRanAfterEdit = false;
                this.highRiskAdversarialRanAfterEdit = false;
              }
            }
          } else if (ADVERSARIAL_CHECK_RE.test(addedBody)) {
            this.highRiskAdversarialRanAfterEdit = true;
          }
        }
        const verifyObj = det?.verify && typeof det.verify === "object" ? (det.verify as Record<string, unknown>) : undefined;
        if (verifyObj?.ok === true && this.highRiskFiles.size > 0) {
          this.highRiskTestsRanAfterEdit = true;
        }
        if (verifyObj?.ok === true) {
          this.editsInGuessLoopByFile.clear();
          this.failingTestsInGuessLoop = 0;
          this.lastFailingTestCmd = "";
          this.runtimeObsInGuessLoop = 0;
        }
        if (det?.lspClean === true || sc?.lspClean === true) {
          this.lastVerifyOrGraphTurn = this.turn;
        }
        this.lastMutationIsNonTest = anyNonTest;
        this.consecutiveEditTurns += 1;
      }
    }

    // 6. Track codemode scripts, probes, early-line failures, and 3-gram Jaccard
    if (toolName === "codemode") {
      const code = typeof input.code === "string" ? input.code : "";
      const det = event.details && typeof event.details === "object" ? (event.details as Record<string, unknown>) : undefined;
      const worldState = det?.worldState && typeof det.worldState === "object"
        ? (det.worldState as Record<string, unknown>)
        : undefined;
      if (worldState && Array.isArray(worldState.uncommittedPatchFiles)) {
        this.uncommittedPatchFiles = worldState.uncommittedPatchFiles
          .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
          .map(normalizePathKey)
          .filter(Boolean);
      }
      const usedPatchSym = Symbol.for("pi.agent.codemode.usedPatchDirective.v1");
      const patchMetaSym = Symbol.for("pi.agent.codemode.patchMeta.v1");
      const usedPatchOrId =
        Boolean(input.id)
        || Boolean((input as any)[usedPatchSym])
        || Boolean((input as any)[patchMetaSym])
        || det?.patched === true
        || det?.usedPatchDirective === true
        || CODEMODE_PATCH_RE.test(code);
      const curInterpreter = (
        typeof input.interpreter === "string" && input.interpreter.trim()
          ? input.interpreter.trim().toLowerCase()
          : typeof det?.interpreter === "string" && det.interpreter.trim()
            ? det.interpreter.trim().toLowerCase()
            : "v8"
      );
      const switchedInterpreterAfterFail =
        this.lastCodemodeFailed
        && Boolean(this.lastCodemodeInterpreter)
        && curInterpreter !== this.lastCodemodeInterpreter;
      const suppressReuse = usedPatchOrId || switchedInterpreterAfterFail;
      const codeLines = code ? code.split(/\r?\n/).length : 0;
      const cellMatch = /\b(cm-\d+)\b/.exec(text);
      if (!usedPatchOrId && codeLines > 0) {
        this.codemodeCellCounter += 1;
      }
      const cellId = cellMatch?.[1] ?? `cm-${Math.max(1, this.codemodeCellCounter)}`;

      if (PROBE_SAVE_OR_TEST_RE.test(code)) {
        if (!failed) {
          this.savedProbesCount += 1;
          this.lastVerifyOrGraphTurn = this.turn;
        }
      }
      if (!failed && det?.subCallVerifyOk === true) {
        this.lastVerifyOrGraphTurn = this.turn;
        this.editsInGuessLoopByFile.clear();
        this.failingTestsInGuessLoop = 0;
        this.lastFailingTestCmd = "";
        this.runtimeObsInGuessLoop = 0;
        if (this.highRiskFiles.size > 0) {
          this.highRiskTestsRanAfterEdit = true;
        }
      }
      if (/\b(?:verify|probe|lsp_validate)\b/i.test(code) && !failed) {
        this.lastVerifyOrGraphTurn = this.turn;
      }
      if (!failed && RUNTIME_TRACE_OBS_RE.test(code)) {
        this.runtimeObsInGuessLoop += 1;
        this.editsInGuessLoopByFile.clear();
        this.failingTestsInGuessLoop = 0;
      }
      if (!failed && ADVERSARIAL_CHECK_RE.test(code)) {
        this.highRiskAdversarialRanAfterEdit = true;
      }
      if (!failed && this.highRiskFiles.size > 0 && (VERIFY_OR_TEST_BASH_RE.test(code) || PROBE_SAVE_OR_TEST_RE.test(code))) {
        this.highRiskTestsRanAfterEdit = true;
      }
      this.lastAdHocStructuredParse = detectAdHocStructuredParse(code);
      if (codeLines > 0) {
        this.runtimeProbesRun += 1;
        if (this.lastForkTurn >= 0 && this.turn >= this.lastForkTurn) {
          this.probesSinceFork += 1;
        }
      }

      // Compute 3-gram Jaccard vs recent script history for >=15L codemode cells
      this.lastScriptTool = "codemode";
      this.lastScriptLines = codeLines;
      this.lastScriptUsedPatchOrId = suppressReuse;
      this.lastToolTargetPath = cellId;
      this.lastToolTargetHash = shortHash(code.slice(0, 512));

      if (codeLines >= 15) {
        if (suppressReuse) {
          this.lastScriptMaxJaccard = 0;
          this.lastScriptMatchedCell = "";
        } else {
          const grams = extractNormalized3Grams(code);
          let bestJ = 0;
          let bestId = "";
          for (const prev of this.recentScripts) {
            const j = compute3GramJaccard(grams, prev.grams);
            if (j > bestJ) {
              bestJ = j;
              bestId = prev.cellId;
            }
          }
          this.lastScriptMaxJaccard = Number(bestJ.toFixed(4));
          this.lastScriptMatchedCell = bestId;
          this.recentScripts.push({
            cellId,
            toolName: "codemode",
            turn: this.turn,
            lines: codeLines,
            grams,
            hash: shortHash(code),
          });
          if (this.recentScripts.length > MAX_RECENT_SCRIPTS) this.recentScripts.shift();
        }
      }

      // Early-line failure streak on >=80L cells (including @patch targeting an >=80L cell)
      const effectiveCellLines = usedPatchOrId
        ? Math.max(codeLines, this.lastCodemodeCellLines)
        : codeLines;
      if (!usedPatchOrId && codeLines > 0) {
        this.lastCodemodeCellLines = codeLines;
      }
      if (failed) {
        const errLine = extractErrorLineFromText(text);
        this.lastCodemodeErrorLine = errLine;
        if (effectiveCellLines >= 80 && errLine >= 1 && errLine <= Math.ceil(effectiveCellLines * 0.1)) {
          this.earlyLineFailureStreak += 1;
          this.lastCodemodeCellLines = effectiveCellLines;
        } else if (effectiveCellLines < 80) {
          // Small probe failed -> don't inflate >=80L streak
          this.earlyLineFailureStreak = 0;
        }
      } else {
        this.earlyLineFailureStreak = 0;
        this.lastCodemodeErrorLine = 0;
      }
      this.lastCodemodeInterpreter = curInterpreter;
      this.lastCodemodeFailed = failed;
      this.consecutiveEditTurns = 0;
    }

    // 7. Track bash scripts, 3-gram Jaccard, and runtime probes
    if (toolName === "bash") {
      const cmd = typeof input.command === "string" ? input.command : "";
      if (BASH_SEARCH_ESCAPE_RE.test(cmd) && !VERIFY_OR_TEST_BASH_RE.test(cmd)) {
        this.consecutiveBashSearchEscapeCount += 1;
      } else {
        this.consecutiveBashSearchEscapeCount = 0;
      }
      const det = event.details && typeof event.details === "object" ? (event.details as Record<string, unknown>) : undefined;
      const usedPatchSym = Symbol.for("pi.agent.codemode.usedPatchDirective.v1");
      const usedPatchOrId =
        Boolean(input.id)
        || Boolean((input as any)[usedPatchSym])
        || det?.patched === true
        || det?.usedPatchDirective === true
        || BASH_PATCH_RE.test(cmd);
      const cmdLines = cmd ? cmd.split(/\r?\n/).length : 0;
      const shMatch = /\b(sh-\d+)\b/.exec(text);
      if (!usedPatchOrId && cmdLines >= 5) {
        this.bashCellCounter += 1;
      }
      const cellId = shMatch?.[1] ?? `sh-${Math.max(1, this.bashCellCounter)}`;

      // Count real runtime probes / test runs (excluding trivial env checks like ls / git status)
      const isTrivialEnv = cmdLines <= 2 && TRIVIAL_ENV_BASH_RE.test(cmd);
      if (!isTrivialEnv && (VERIFY_OR_TEST_BASH_RE.test(cmd) || cmdLines >= 5)) {
        this.runtimeProbesRun += 1;
        if (this.lastForkTurn >= 0 && this.turn >= this.lastForkTurn) {
          this.probesSinceFork += 1;
        }
      }
      if (!failed && VERIFY_OR_TEST_BASH_RE.test(cmd)) {
        this.lastVerifyOrGraphTurn = this.turn;
        this.editsInGuessLoopByFile.clear();
        this.failingTestsInGuessLoop = 0;
        this.lastFailingTestCmd = "";
        this.runtimeObsInGuessLoop = 0;
        if (this.highRiskFiles.size > 0) {
          this.highRiskTestsRanAfterEdit = true;
        }
        if (ADVERSARIAL_CHECK_RE.test(cmd)) {
          this.highRiskAdversarialRanAfterEdit = true;
        }
      } else if (failed && VERIFY_OR_TEST_BASH_RE.test(cmd)) {
        this.lastFailingTestCmd = cmd.trim();
        if (this.editsInGuessLoopByFile.size > 0) {
          this.failingTestsInGuessLoop += 1;
        }
      }
      this.lastAdHocStructuredParse = detectAdHocStructuredParse(cmd);

      this.lastScriptTool = "bash";
      this.lastScriptLines = cmdLines;
      this.lastScriptUsedPatchOrId = usedPatchOrId;
      this.lastToolTargetPath = cellId;
      this.lastToolTargetHash = shortHash(cmd.slice(0, 512));

      if (cmdLines >= 20) {
        if (usedPatchOrId) {
          this.lastScriptMaxJaccard = 0;
          this.lastScriptMatchedCell = "";
        } else {
          const grams = extractNormalized3Grams(cmd);
          let bestJ = 0;
          let bestId = "";
          for (const prev of this.recentScripts) {
            const j = compute3GramJaccard(grams, prev.grams);
            if (j > bestJ) {
              bestJ = j;
              bestId = prev.cellId;
            }
          }
          this.lastScriptMaxJaccard = Number(bestJ.toFixed(4));
          this.lastScriptMatchedCell = bestId;
          this.recentScripts.push({
            cellId,
            toolName: "bash",
            turn: this.turn,
            lines: cmdLines,
            grams,
            hash: shortHash(cmd),
          });
          if (this.recentScripts.length > MAX_RECENT_SCRIPTS) this.recentScripts.shift();
        }
      }
      this.consecutiveEditTurns = 0;
    }

    this.push({
      kind: "tool_result",
      toolName,
      isError: failed,
      lines: this.lastScriptLines || this.lastMutationLines || undefined,
      targetPath: this.lastToolTargetPath || undefined,
    });

    return this.snapshot();
  }

  consumeSubagentReanchorThreshold(threshold = 2): boolean {
    if (this.subagentReceiptsSinceReanchor >= threshold) {
      this.subagentReceiptsSinceReanchor = 0;
      return true;
    }
    return false;
  }

  snapshot(): SignalSnapshot {
    const mutatedFile = this.lastMutatedFileKey ? this.files.get(this.lastMutatedFileKey) : undefined;
    const keyholeRatio =
      mutatedFile && mutatedFile.totalLines > 0
        ? Math.min(1, mutatedFile.seenLinesInWave.size / mutatedFile.totalLines)
        : 1;

    const turnsSinceFork = this.lastForkTurn >= 0 ? this.turn - this.lastForkTurn : 999;
    const unprobedThinkingForkBeforeCloseout =
      this.mutatedFiles.size > 0
      && this.lastForkTurn >= 0
      && turnsSinceFork <= 2
      && this.probesSinceFork === 0;

    const turnsSinceVerifyOrGraph =
      this.lastVerifyOrGraphTurn >= 0 ? Math.max(0, this.turn - this.lastVerifyOrGraphTurn) : 999;

    const guessEditCount = this.lastGuessLoopFile ? (this.editsInGuessLoopByFile.get(this.lastGuessLoopFile) ?? 0) : 0;
    const blindGuessLoopTarget: BlindGuessLoopSignal | null =
      this.lastGuessLoopFile && guessEditCount >= 2 && this.failingTestsInGuessLoop >= 2 && this.lastFailingTestCmd
        ? {
            file: this.lastGuessLoopFile,
            editCount: guessEditCount,
            failingTestCount: this.failingTestsInGuessLoop,
            failingTestCmd: this.lastFailingTestCmd,
            runtimeObservations: this.runtimeObsInGuessLoop,
          }
        : null;

    const highRiskCategorySet = new Set<HighRiskCategory>();
    for (const cats of this.highRiskFiles.values()) {
      for (const c of cats) highRiskCategorySet.add(c);
    }

    return {
      turn: this.turn,
      lastToolName: this.lastToolName,
      lastToolIsError: this.lastToolIsError,
      lastToolTargetPath: this.lastToolTargetPath,
      lastToolTargetHash: this.lastToolTargetHash,
      lastThinkingChars: this.lastThinkingChars,
      lastThinkingHedgeCount: this.lastThinkingHedgeCount,
      lastThinkingHasFork: this.lastThinkingHasFork,
      lastThinkingForkExcerpt: this.lastThinkingForkExcerpt,
      unprobedThinkingForkBeforeCloseout,
      probesSinceFork: this.probesSinceFork,
      multiSectionSpecInContext: this.multiSectionSpecInContext,
      lastScriptTool: this.lastScriptTool,
      lastScriptLines: this.lastScriptLines,
      lastScriptUsedPatchOrId: this.lastScriptUsedPatchOrId,
      lastScriptMaxJaccard: this.lastScriptMaxJaccard,
      lastScriptMatchedCell: this.lastScriptMatchedCell,
      lastCodemodeCellLines: this.lastCodemodeCellLines,
      lastCodemodeErrorLine: this.lastCodemodeErrorLine,
      earlyLineFailureStreak: this.earlyLineFailureStreak,
      lastMutationLines: this.lastMutationLines,
      lastEditDeltaSloc: this.lastEditDeltaSloc,
      lastMutationIsNonTest: this.lastMutationIsNonTest,
      savedProbesCount: this.savedProbesCount,
      runtimeProbesRun: this.runtimeProbesRun,
      runtimeProbesBeforeTool: this.runtimeProbesBeforeTool,
      mutatedFileCount: this.mutatedFiles.size,
      mutatedFilesList: [...this.mutatedFiles],
      lastMutatedFileKeyholeRatio: Number(keyholeRatio.toFixed(4)),
      lastMutatedFileEditCount: mutatedFile?.editCount ?? 0,
      lastMutatedFileComplexityDelta: mutatedFile?.complexityDeltaTotal ?? 0,
      lastMutatedFileCloneBlocks: mutatedFile?.cloneBlockCount ?? 0,
      immunity: {
        inFlightParallelCalls: this.inFlightParallelCalls,
        midEditBatch: this.consecutiveEditTurns >= 2 && this.inFlightParallelCalls >= 2,
        turnsSinceVerifyOrGraph,
      },
      subagentReceiptsSinceReanchor: this.subagentReceiptsSinceReanchor,
      lastSubagentReceiptEvalOrResearch: this.lastSubagentReceiptEvalOrResearch,
      activeParkedDraft: this.activeParkedDraft
        ? {
            ...this.activeParkedDraft,
            parkedFiles: [...this.activeParkedDraft.parkedFiles],
            failedFiles: [...this.activeParkedDraft.failedFiles],
          }
        : null,
      lastReadPaths: [...this.lastReadPaths],
      lastEditPaths: [...this.lastEditPaths],
      lastEditUsedResume: this.lastEditUsedResume,
      blindGuessLoopTarget,
      highRiskDomainEdits: {
        files: [...this.highRiskFiles.keys()],
        categories: [...highRiskCategorySet],
        testsRanAfterEdit: this.highRiskTestsRanAfterEdit,
        adversarialCheckRanAfterEdit: this.highRiskAdversarialRanAfterEdit,
      },
      lastAdHocStructuredParse: this.lastAdHocStructuredParse ? { ...this.lastAdHocStructuredParse } : null,
      coordinatorCohesionTarget: this.coordinatorCohesionTarget ? { ...this.coordinatorCohesionTarget } : null,
      addedConfigKeys: [...this.addedConfigKeysByFile.entries()]
        .filter(([, set]) => set.size > 0)
        .map(([file, set]) => ({ file, keys: [...set].sort() })),
      consecutiveBashSearchEscapeCount: this.consecutiveBashSearchEscapeCount,
      uncommittedPatchFiles: [...this.uncommittedPatchFiles],
      seq: this.seq,
    };
  }
}
