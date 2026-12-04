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
  complexityDeltaTotal: number;
  lastComplexityDelta: number;
  cloneBlockCount: number;
  addedShingles: Set<string>;
  lastHash: string;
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
const VERIFY_OR_TEST_BASH_RE = /\b(?:pytest|unittest|vitest|jest|mocha|ava|uvu|cargo\s+test|go\s+test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|node\s+(?:--experimental-strip-types\s+)?--test|python3?\b[\s\S]*?(?:assert|test|unittest|pytest))\b/i;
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

function parseEditDeltaMetrics(editInput: string): {
  files: string[];
  addedLines: string[];
  removedLines: string[];
  deltaSloc: number;
  complexityDelta: number;
} {
  const text = String(editInput ?? "");
  const files: string[] = [];
  for (const m of text.matchAll(/^\[([^\]#]+)(?:#[0-9A-Za-z]+)?\]/gm)) {
    const p = normalizePathKey(m[1] ?? "");
    if (p) files.push(p);
  }
  const addedLines: string[] = [];
  const removedLines: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      addedLines.push(line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removedLines.push(line.slice(1));
    }
  }
  const deltaSloc = addedLines.length - removedLines.length;
  const complexityDelta = countComplexity(addedLines.join("\n")) - countComplexity(removedLines.join("\n"));
  return { files, addedLines, removedLines, deltaSloc, complexityDelta };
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
  private readonly capacity: number;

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

    // 1. Track subagent HostReceipts for boundary-reanchor-capsule
    if (!failed && isSubagentHostReceipt(toolName, text, event)) {
      this.subagentReceiptsSinceReanchor += 1;
    }
    if (!failed && (toolName === "compress" || (toolName === "tools" && input.request === "compress"))) {
      this.subagentReceiptsSinceReanchor = 0;
    }

    // 2. Track refs / lsp_validate / verify for Golden-Turn Immunity
    if (toolName === "refs" || (toolName === "lsp_validate" && !isLspValidateFailure(event))) {
      this.lastVerifyOrGraphTurn = this.turn;
      this.consecutiveEditTurns = 0;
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
      this.consecutiveEditTurns = 0;
    }

    // 4. Track write mutations
    if (toolName === "write" && !failed) {
      const p = normalizePathKey(typeof input.path === "string" ? input.path : "");
      const body = typeof input.content === "string" ? input.content : "";
      const lines = body ? body.split(/\r?\n/) : [];
      const lineCount = lines.length;
      if (p) {
        const f = this.getOrCreateFile(p);
        f.totalLines = Math.max(f.totalLines, lineCount);
        for (let ln = 1; ln <= Math.min(lineCount, 5000); ln += 1) f.seenLinesInWave.add(ln);
        f.editCount += 1;
        f.lastHash = shortHash(body);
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
      }
      this.lastMutationLines = lineCount;
      this.lastEditDeltaSloc = lineCount;
      this.consecutiveEditTurns += 1;
    }

    // 5. Track edit mutations (Keyhole Ratio + complexity/clone delta)
    if (toolName === "edit" && !failed) {
      const editInput = typeof input.input === "string" ? input.input : "";
      const metrics = parseEditDeltaMetrics(editInput);
      const editedPaths = metrics.files.length > 0 ? metrics.files : extractEditedPaths(event);
      this.lastEditDeltaSloc = metrics.deltaSloc;
      this.lastMutationLines = metrics.addedLines.length;
      const newShingles = extractAddedShingles(metrics.addedLines);
      let anyNonTest = false;
      for (const rawP of editedPaths) {
        const p = normalizePathKey(rawP);
        if (!p) continue;
        const f = this.getOrCreateFile(p);
        f.editCount += 1;
        f.totalLines = Math.max(f.totalLines, f.totalLines + Math.max(0, metrics.deltaSloc));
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
        if (!f.isTest) anyNonTest = true;
      }
      this.lastMutationIsNonTest = anyNonTest;
      this.consecutiveEditTurns += 1;
    }

    // 6. Track codemode scripts, probes, early-line failures, and 3-gram Jaccard
    if (toolName === "codemode") {
      const code = typeof input.code === "string" ? input.code : "";
      const det = event.details && typeof event.details === "object" ? (event.details as Record<string, unknown>) : undefined;
      const usedPatchSym = Symbol.for("pi.agent.codemode.usedPatchDirective.v1");
      const patchMetaSym = Symbol.for("pi.agent.codemode.patchMeta.v1");
      const usedPatchOrId =
        Boolean(input.id)
        || Boolean((input as any)[usedPatchSym])
        || Boolean((input as any)[patchMetaSym])
        || det?.patched === true
        || det?.usedPatchDirective === true
        || CODEMODE_PATCH_RE.test(code);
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
      if (/\b(?:verify|probe|lsp_validate)\b/i.test(code) && !failed) {
        this.lastVerifyOrGraphTurn = this.turn;
      }
      if (codeLines > 0) {
        this.runtimeProbesRun += 1;
        if (this.lastForkTurn >= 0 && this.turn >= this.lastForkTurn) {
          this.probesSinceFork += 1;
        }
      }

      // Compute 3-gram Jaccard vs recent script history for >=15L codemode cells
      this.lastScriptTool = "codemode";
      this.lastScriptLines = codeLines;
      this.lastScriptUsedPatchOrId = usedPatchOrId;
      this.lastToolTargetPath = cellId;
      this.lastToolTargetHash = shortHash(code.slice(0, 512));

      if (codeLines >= 15) {
        if (usedPatchOrId) {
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
      this.consecutiveEditTurns = 0;
    }

    // 7. Track bash scripts, 3-gram Jaccard, and runtime probes
    if (toolName === "bash") {
      const cmd = typeof input.command === "string" ? input.command : "";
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
      }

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
      seq: this.seq,
    };
  }
}
