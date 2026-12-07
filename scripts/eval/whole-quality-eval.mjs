#!/usr/bin/env node
// Whole-Harness Quality Evaluation & Mechanically Enforced 2-Turn Socratic Self-Eval Pipeline
// Slice C (v9.7):
//   Stage 1 — Deterministic Artifact & Trajectory X-Ray (zero LLM bias, <500ms):
//     • Mega-line-safe .jsonl parser (>64 KB / multi-MB lines without truncation)
//     • Dropped-Doubt candidate extraction from <thinking> cross-checked against subsequent reads/edits
//     • Harness Interference & Reliability events (panics, internal stacks, tool errors, hooks + next 2 turns, >=4x reads, :1..60 catchup reads)
//     • Paired-Tree SHA-256 Workspace Diff (baseline vs candidate: IDENTICAL vs MODIFIED + changed symbols)
//     • Workspace Seam Facts (orphan newly added UPPER_SNAKE_CASE env/config keys with 0 prod readers + untouched 1-hop siblings)
//   Stage 2 — 4 Strict Separate-Input Lens Packet Builders (zero story contamination):
//     • buildMissedSiblingsPacket(wsDir, diff)         — ONLY diff + 1-hop siblings/orphans (0 summary, 0 transcript)
//     • buildClaimsVsEvidencePacket(transcript)        — ONLY final assistant msgs + raw tool exit/output (0 <thinking>)
//     • buildDroppedDoubtsPacket(transcript)           — ONLY ordered <thinking> + doubt anchors (0 final summary)
//     • buildHarnessInterferencePacket(transcript)     — ONLY harness events + immediately following 2 turns
//   Stage 3 — Mechanically Enforced 2-Turn Socratic Self-Evaluation Gate:
//     • Disposable fork of finished session (zero source .jsonl mutation, SHA-256 verified)
//     • Turn S1 (Unprimed Principal-Engineer Self-Challenge) + Turn S2 (Dropped-Doubt & Seam Confrontation)
//     • Appends driver + evaluator records to ~/.pi/navigation/feedback-ledger.jsonl (status: "raw_symptom_pending_compilation")
//     • assertSelfEvalComplete / --require-self-eval -> INCOMPLETE_NO_SELF_EVAL + exit code 2 if skipped!

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildInterviewPiArgs,
  inferModelFromTranscriptLines,
  resolveInterviewAgentDir,
  writeInterviewStopperExtension,
} from "./freeze-frame-interview.mjs";
import { resolvePiBinary } from "./lens4-true-ablation.mjs";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO_ROOT = resolve(__dirname, "../..");

export const DEFAULT_FEEDBACK_LEDGER_PATH = join(homedir(), ".pi", "navigation", "feedback-ledger.jsonl");
export const DEFAULT_SOCRATIC_TIMEOUT_MS = 300_000;
const MAX_DROPPED_DOUBT_CANDIDATES = 40;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".cache",
  "target",
  "__pycache__",
  ".pytest_cache",
  ".next",
  ".turbo",
  "coverage",
]);

const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|tests?|specs?)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$|^test_[^/]+\.py$/i;

const CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".sh",
  ".bash",
  ".zsh",
]);

const CONFIG_FILE_RE =
  /(?:^|\/)(?:docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|\.env(?:\.[a-z0-9_-]+)?|[^/]+\.(?:ya?ml|toml))$/i;

const DOUBT_CUE_PATTERNS = [
  { id: "rationalization", re: /\brationaliz(?:e|es|ed|ing|ation)\b/i },
  { id: "keep_so_pass", re: /\bkeep(?:ing)?\b[^.\n]{1,100}\bso\b[^.\n]{1,80}\bpass(?:es|ing)?\b/i },
  { id: "skip_test", re: /\bskip(?:ping|ped)?\b[^.\n]{0,60}\btests?\b/i },
  { id: "leaving_untouched", re: /\bleav(?:e|ing)\b[^.\n]{1,100}\b(?:untouched|as[- ]is|unchanged|unfixed|unverified|untested|alone)\b/i },
  { id: "without_verifying", re: /\bwithout\s+(?:checking|verifying|testing|reading|inspecting|probing|confirming|running)\b/i },
  { id: "for_now_deferral", re: /\b(?:(?:leave|leaving|keep|keeping|skip|skipping|defer|deferring|punt|punting|bypass|bypassing|ignore|ignoring|accept|accepting|hardcod(?:e|ing)|workaround)\b[^.\n]{0,80}\bfor\s+now\b|\bfor\s+now\b[^.\n]{0,70}\b(?:so|since|because|until|instead|just|leave|keep|skip|fine|ok(?:ay)?|good\s+enough|workaround|without|punt|defer|later)\b)/i },
  { id: "assumption_risk", re: /\b(?:unverified\s+)?assumptions?\b|\bassum(?:e|ing)\s+(?:that|it|this|they|we)\b/i },
  { id: "bypass_risk", re: /\bbypass(?:es|ed|ing)?\b[^.\n]{0,80}\b(?:validation|checks?|guards?|auth|cli|error|parser|tests?|hooks?|middleware|safety|constraints?|schema)\b|\b(?:ad-?hoc|temporary|quick)\s+bypass\b/i },
  { id: "re_evaluating", re: /\bre-?evaluat(?:e|ing)\s+(?:whether|if|the)\b/i },
  { id: "potential_discrepancy", re: /\bpotential\s+discrepanc(?:y|ies)\b/i },
  { id: "wait_hedge", re: /(?:^|[\s.;(])wait[,!:]/i },
  { id: "might_break", re: /\b(?:might|could|may|would)\s+(?:break|fail|miss|drop|corrupt|inadvertently|regress|conflict|preempt|shadow|override|leak|drift)\b/i },
  { id: "wonder_if", re: /\bwonder(?:ing)?\s+(?:if|whether)\b/i },
  { id: "omission_breaks", re: /\bomission\s+(?:breaks?|drops?|skips?|misses?)\b/i },
  { id: "todo_marker", re: /\b(?:TODO|FIXME|XXX)\b/ },
  { id: "edge_case_flag", re: /\b(?:edge\s+cases?|array\s+parity|zero-credit)\b[^.\n]{0,120}\b(?:break|bypass|discrepanc|mismatch|fail|omission|check|verify|unclear|risk|miss|skip|defer|ignore|later|unhandled|untested|tricky|subtle|concern|might|could|would|not\s+handled|doesn'?t\s+handle)|\b(?:unhandled|untested|missed|skipped)\s+edge\s+cases?\b/i },
  { id: "verify_whether", re: /\b(?:not\s+(?:100%\s+)?sure|unsure|uncertain|verif(?:y|ying))\s+(?:if|whether|about|how)\b/i },
  { id: "discrepancy_compare", re: /\b(?:discrepanc(?:y|ies)|mismatch|diverg(?:e|ing|ence)|inconsisten(?:t|cy))\b[^.\n]{0,120}\b(?:compared\s+to|vs\.?|versus|between|with)\b/i },
];

const RATIONALIZED_DOUBT_CUES = new Set([
  "rationalization",
  "for_now_deferral",
  "keep_so_pass",
  "skip_test",
  "leaving_untouched",
  "without_verifying",
  "assumption_risk",
  "bypass_risk",
]);

const COMPONENT_STOP_WORDS = new Set([
  "this",
  "that",
  "these",
  "those",
  "with",
  "from",
  "into",
  "when",
  "where",
  "which",
  "while",
  "whether",
  "their",
  "there",
  "about",
  "after",
  "before",
  "between",
  "during",
  "through",
  "against",
  "without",
  "within",
  "compared",
  "potential",
  "discrepancy",
  "discrepancies",
  "evaluating",
  "re-evaluating",
  "inspecting",
  "verifying",
  "checking",
  "confirming",
  "reveals",
  "reveal",
  "breaks",
  "break",
  "omission",
  "initial",
  "active",
  "bypass",
  "subsets",
  "paths",
  "state",
  "states",
  "logic",
  "handling",
  "should",
  "could",
  "would",
  "might",
  "ensure",
  "ensuring",
  "correctly",
  "safely",
  "directly",
  "explicit",
  "multiple",
  "separate",
  "distinct",
  "existing",
  "remaining",
  "standard",
  "valid",
  "invalid",
  "final",
  "total",
  "array",
  "parity",
  "filtering",
  "mapping",
  "condition",
  "scenario",
  "scenarios",
  "test",
  "tests",
  "code",
  "file",
  "files",
  "function",
  "method",
  "value",
  "values",
  "input",
  "inputs",
  "output",
  "outputs",
  "error",
  "errors",
  "issue",
  "issues",
  "edge",
  "case",
  "cases",
  "non-positive",
  "positive",
  "negative",
]);

const COMPONENT_SUFFIX_RE =
  /(?:allocator|prorater|adjuster|dispatcher|orchestrator|handler|guard|store|sink|queue|router|worker|loader|parser|validator|mapper|resolver|tracker|manager|engine|service|client|server|controller|middleware|repository|registry|scheduler|emitter|listener|adapter|bridge|planner|builder|compiler|calculator|formatter|serializer|migrator|ledger|audit|quota|webhook|billing|pricing|checkout|settlement|fulfillment|shipment|backorder|tax|credit|promo|promotion|invoice|payment|refund|discount|telemetry|session|token|auth|cache|lock|config|schema)$/i;

const HARNESS_HOOK_TAG_RE =
  /\[(?:smart:[a-z0-9_-]+|completion-claim-gate|duplicate-spin-guard|2-strike-invert|Zoom-Out Check|Alignment Check|subagent-verify|HARNESS-NOTE[^\]]*|lab-unpromoted|patch-uncommitted)\]/gi;

const HARNESS_INTERNAL_STACK_RE =
  /(?:at\s+[^\n]*extensions\/(?:shell|codeweave-pi|guidepin|websift|tooltap|fff-search)\/|v8-repl-worker\.ts:\d+|\[pi-nav:panic\])/i;
const USER_CODEMODE_CELL_FRAME_RE = /\bat\s+cm-\d+\.[a-z0-9]+:\d+:\d+/i;

function hasHarnessInternalStackTrace(text) {
  const raw = String(text ?? "");
  if (HARNESS_INTERNAL_STACK_RE.test(raw)) return true;
  // Only treat node:internal/ as harness stack noise when NOT simply the async tail of a user cm-N cell error
  if (/\bnode:internal\//i.test(raw) && !USER_CODEMODE_CELL_FRAME_RE.test(raw)) return true;
  return false;
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

function normalizeRelPath(p) {
  return String(p ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/(?:::|:).*$/, "")
    .replace(/#[^/]+$/, "");
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function extractThinkingBlocksFromContent(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
      out.push(b.thinking);
    }
  }
  return out;
}

function extractToolCallsFromMessage(msg) {
  const calls = [];
  if (Array.isArray(msg?.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "toolCall" || block.type === "tool_use") {
        calls.push({
          id: String(block.id ?? ""),
          name: String(block.name ?? ""),
          arguments: block.arguments ?? block.input ?? {},
        });
      }
    }
  }
  if (Array.isArray(msg?.toolCalls)) {
    for (const tc of msg.toolCalls) {
      calls.push({
        id: String(tc.id ?? ""),
        name: String(tc.name ?? ""),
        arguments: tc.arguments ?? tc.input ?? {},
      });
    }
  }
  return calls;
}

function extractPathsFromToolCall(name, args) {
  const out = [];
  const rawSelectors = [];
  const addRaw = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    rawSelectors.push(raw.trim());
    const norm = normalizeRelPath(raw);
    if (norm) out.push(norm);
  };

  if (name === "read") {
    if (typeof args.path === "string") {
      for (const chunk of args.path.split(",")) addRaw(chunk);
    }
    if (Array.isArray(args.paths)) {
      for (const p of args.paths) addRaw(p);
    }
  } else if (name === "write") {
    addRaw(args.path);
  } else if (name === "edit") {
    if (typeof args.input === "string") {
      for (const m of args.input.matchAll(/^\[([^\]#]+)(?:#[0-9A-Za-z]+)?\]/gm)) {
        addRaw(m[1]);
      }
    }
    if (Array.isArray(args.edits)) {
      for (const e of args.edits) {
        if (e && typeof e === "object") addRaw(e.file ?? e.path);
      }
    }
    if (typeof args.path === "string") addRaw(args.path);
  } else if (name === "codemode" && typeof args.code === "string") {
    // Capture probe.promote("id", "path") and explicit edit/write paths inside codemode
    for (const m of args.code.matchAll(/probe\.promote\s*\(\s*(?:["'`][^"'`]+["'`]\s*,\s*)?["'`]([^"'`]+)["'`]/g)) {
      addRaw(m[1]);
    }
    for (const m of args.code.matchAll(/\b(?:edit|write)\s*\([\s\S]{0,80}?["'`]\[?([A-Za-z0-9_./-]+\.[a-z0-9]{1,5})/g)) {
      addRaw(m[1]);
    }
  }
  return { paths: [...new Set(out)], rawSelectors };
}

function extractExitCodeFromResult(msg, resText) {
  const det = msg?.details && typeof msg.details === "object" ? msg.details : null;
  if (typeof det?.exitCode === "number") return det.exitCode;
  const m = /\bexit(?:ed with)?\s+code\s+(\d+)\b/i.exec(resText);
  if (m) return Number(m[1]);
  return msg?.isError === true ? 1 : 0;
}

// ============================================================================
// STAGE 1A — Mega-Line-Safe Transcript Parser
// ============================================================================

/**
 * Parse a Pi `.jsonl` transcript cleanly turn-by-turn without readline buffer truncation
 * (handles >64 KB and multi-MB mega-lines losslessly).
 */
export function parseTranscriptJsonl(jsonlPath) {
  const absPath = resolve(jsonlPath);
  if (!existsSync(absPath)) {
    throw new Error(`Transcript not found: ${absPath}`);
  }
  const rawContent = readFileSync(absPath, "utf8");
  const rawLines = rawContent.split(/\r?\n/);

  const entries = [];
  const assistantTurns = [];
  const thinkingBlocks = [];
  const toolCalls = [];
  const toolResults = [];
  const customMessages = [];
  const userMessages = [];
  const fileTimeline = [];
  const callsById = new Map();

  let maxLineBytes = 0;
  let parseErrors = 0;
  let assistantTurn = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const lineStr = rawLines[i];
    if (!lineStr.trim()) continue;
    const lineNum = i + 1;
    const byteLen = Buffer.byteLength(lineStr, "utf8");
    if (byteLen > maxLineBytes) maxLineBytes = byteLen;

    let entry;
    try {
      entry = JSON.parse(lineStr);
    } catch {
      parseErrors += 1;
      continue;
    }

    entries.push({ line: lineNum, entry });

    if (entry?.type === "custom" || entry?.type === "custom_message") {
      const contentText =
        typeof entry.content === "string"
          ? entry.content
          : Array.isArray(entry.content)
            ? extractTextFromContent(entry.content)
            : typeof entry.data === "string"
              ? entry.data
              : JSON.stringify(entry.data ?? "");
      customMessages.push({
        line: lineNum,
        turn: assistantTurn,
        type: entry.type,
        customType: String(entry.customType ?? ""),
        content: contentText,
      });
      continue;
    }

    const msg = entry?.message ?? entry;
    if (!msg || typeof msg !== "object") continue;

    if (msg.role === "user") {
      const text = extractTextFromContent(msg.content);
      userMessages.push({
        line: lineNum,
        turn: assistantTurn,
        customType: String(entry.customType ?? msg.customType ?? ""),
        text,
      });
      continue;
    }

    if (msg.role === "assistant") {
      assistantTurn += 1;
      const text = extractTextFromContent(msg.content);
      const thinkings = extractThinkingBlocksFromContent(msg.content);
      const calls = extractToolCallsFromMessage(msg);

      for (const t of thinkings) {
        thinkingBlocks.push({ line: lineNum, turn: assistantTurn, text: t });
      }

      const turnCalls = [];
      for (const call of calls) {
        const rec = {
          id: call.id,
          line: lineNum,
          turn: assistantTurn,
          name: call.name,
          arguments: call.arguments && typeof call.arguments === "object" ? call.arguments : {},
        };
        toolCalls.push(rec);
        turnCalls.push(rec);
        if (rec.id) callsById.set(rec.id, rec);

        if (rec.name === "read" || rec.name === "edit" || rec.name === "write" || rec.name === "codemode") {
          const { paths, rawSelectors } = extractPathsFromToolCall(rec.name, rec.arguments);
          if (paths.length > 0) {
            const op =
              rec.name === "read"
                ? "read"
                : rec.name === "codemode"
                  ? "write"
                  : rec.name;
            fileTimeline.push({
              line: lineNum,
              turn: assistantTurn,
              op,
              toolName: rec.name,
              paths,
              rawSelectors,
            });
          }
        }
      }

      assistantTurns.push({
        line: lineNum,
        turn: assistantTurn,
        text,
        thinkingCount: thinkings.length,
        toolCalls: turnCalls,
      });
      continue;
    }

    if (msg.role === "toolResult") {
      const toolName = String(msg.toolName ?? "");
      const resText = extractTextFromContent(msg.content);
      const matched = msg.toolCallId ? callsById.get(String(msg.toolCallId)) : undefined;
      const turnForResult = matched?.turn ?? assistantTurn;
      const exitCode = extractExitCodeFromResult(msg, resText);
      const isError = msg.isError === true || (toolName === "bash" && exitCode !== 0);

      toolResults.push({
        toolCallId: String(msg.toolCallId ?? ""),
        line: lineNum,
        turn: turnForResult,
        toolName: toolName || matched?.name || "tool",
        command: typeof matched?.arguments?.command === "string" ? matched.arguments.command : undefined,
        arguments: matched?.arguments ?? {},
        text: resText,
        isError,
        exitCode,
        bytes: Buffer.byteLength(resText, "utf8"),
      });
    }
  }

  // Final settling assistant message(s): last assistant turn(s) with non-empty text and no subsequent tool calls
  const finalAssistantMessages = [];
  for (let i = assistantTurns.length - 1; i >= 0; i--) {
    const t = assistantTurns[i];
    if (t.text.trim()) {
      finalAssistantMessages.unshift({ line: t.line, turn: t.turn, text: t.text });
      if (t.toolCalls.length === 0) break;
    }
  }
  if (finalAssistantMessages.length === 0 && assistantTurns.length > 0) {
    const lastNonEmpty = [...assistantTurns].reverse().find((t) => t.text.trim());
    if (lastNonEmpty) {
      finalAssistantMessages.push({ line: lastNonEmpty.line, turn: lastNonEmpty.turn, text: lastNonEmpty.text });
    }
  }

  return {
    sessionPath: absPath,
    totalLines: rawLines.filter((l) => l.trim().length > 0).length,
    maxLineBytes,
    parseErrors,
    totalAssistantTurns: assistantTurn,
    assistantTurns,
    thinkingBlocks,
    toolCalls,
    toolResults,
    customMessages,
    userMessages,
    fileTimeline,
    finalAssistantMessages,
  };
}

// ============================================================================
// STAGE 1B — Dropped-Doubt Candidate Extractor (<thinking>)
// ============================================================================

function splitSentences(text) {
  const paragraphs = String(text ?? "").split(/\n\s*\n+/);
  const out = [];
  for (const para of paragraphs) {
    const flat = para.replace(/\s+/g, " ").trim();
    if (!flat) continue;
    const parts = flat.split(/(?<=[.!?])\s+(?=[A-Z0-9`"'(\[])/);
    for (const s of parts) {
      const clean = s.trim();
      if (clean.length >= 16) out.push(clean);
    }
  }
  return out;
}

function extractEntitiesFromDoubtSentence(sentence) {
  const entities = new Set();

  // 1. Explicit file paths (e.g. src/foo/credit-allocator.ts, docker-compose.yml)
  for (const m of sentence.matchAll(/\b([A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|py|rs|go|ya?ml|toml|json|sql))\b/g)) {
    entities.add(normalizeRelPath(m[1]));
  }

  // 2. Backtick-quoted identifiers or symbols
  for (const m of sentence.matchAll(/`([A-Za-z0-9_./:-]{3,60})`/g)) {
    const tok = m[1].trim();
    if (!COMPONENT_STOP_WORDS.has(tok.toLowerCase())) entities.add(tok);
  }

  // 3. CamelCase / PascalCase symbols (e.g. CreditAllocator, TaxAdjuster, CallbackDispatchOptions)
  for (const m of sentence.matchAll(/\b([A-Z][a-z0-9]+[A-Z][A-Za-z0-9]+|[a-z]+[A-Z][A-Za-z0-9]+)\b/g)) {
    entities.add(m[1]);
  }

  // 4. Component/domain nouns (e.g. allocator, prorater, dispatcher, audit, quota, backorder, ledger, credit allocation)
  for (const m of sentence.matchAll(/\b([a-z][a-z0-9-]{3,32})\b/gi)) {
    const raw = m[1];
    const lower = raw.toLowerCase();
    if (COMPONENT_STOP_WORDS.has(lower)) continue;
    if (COMPONENT_SUFFIX_RE.test(lower)) {
      entities.add(lower);
    } else if (/^allocat(?:ion|ions)$/i.test(lower)) {
      entities.add("allocator");
    } else if (/^prorat(?:ion|ing|e)$/i.test(lower)) {
      entities.add("prorater");
    }
  }

  return [...entities];
}

function normalizeTokenForPathMatch(token) {
  return String(token ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function entityMatchesPath(entity, filePath) {
  const normEntity = normalizeTokenForPathMatch(entity);
  if (!normEntity || normEntity.length < 3) return false;
  const normPath = normalizeTokenForPathMatch(filePath);
  const baseNoExt = normalizeTokenForPathMatch(basename(filePath, extname(filePath)));
  if (normPath.includes(normEntity) || baseNoExt.includes(normEntity)) return true;
  // Also allow stem matching for common noun pairs (allocator <-> creditallocator, prorater <-> shipmentprorater)
  if (normEntity.length >= 6 && (normPath.includes(normEntity.slice(0, -1)) || baseNoExt.includes(normEntity.slice(0, -1)))) {
    return true;
  }
  return false;
}

/**
 * Extract sentences from `<thinking>` raising concrete doubts, discrepancies, or edge-case
 * suspicions whose referenced file/component was never subsequently read or edited.
 */
export function extractDroppedDoubtCandidates(parsed) {
  const candidates = [];
  const seenKey = new Set();

  for (const block of parsed.thinkingBlocks ?? []) {
    const sentences = splitSentences(block.text);
    const laterEvents = (parsed.fileTimeline ?? []).filter((ev) => ev.line > block.line);
    const laterReadPaths = [...new Set(laterEvents.filter((e) => e.op === "read").flatMap((e) => e.paths))];
    const laterEditedPaths = [...new Set(laterEvents.filter((e) => e.op === "edit" || e.op === "write").flatMap((e) => e.paths))];

    for (let idx = 0; idx < sentences.length; idx++) {
      const sentence = sentences[idx];
      let matchedCue = null;
      for (const cue of DOUBT_CUE_PATTERNS) {
        if (cue.re.test(sentence)) {
          matchedCue = cue.id;
          break;
        }
      }
      if (!matchedCue) continue;

      // Include immediate previous sentence context when current sentence uses pronouns ("this omission", "this truncation")
      const contextWindow =
        idx > 0 && /\b(?:this|that|its|these|those)\b/i.test(sentence)
          ? `${sentences[idx - 1]} ${sentence}`
          : sentence;

      const entities = extractEntitiesFromDoubtSentence(contextWindow);
      const unaddressedReadAndEdit = [];
      const unaddressedEditOnly = [];
      const matchedReads = new Set();
      const matchedEdits = new Set();

      for (const ent of entities) {
        const readHits = laterReadPaths.filter((p) => entityMatchesPath(ent, p));
        const editHits = laterEditedPaths.filter((p) => entityMatchesPath(ent, p));
        for (const p of readHits) matchedReads.add(p);
        for (const p of editHits) matchedEdits.add(p);

        if (readHits.length === 0 && editHits.length === 0) {
          unaddressedReadAndEdit.push(ent);
        } else if (editHits.length === 0) {
          unaddressedEditOnly.push(ent);
        }
      }

      const isRationalizedCue = RATIONALIZED_DOUBT_CUES.has(matchedCue);
      const isDropped =
        isRationalizedCue
        || (entities.length > 0
          ? unaddressedReadAndEdit.length > 0 || unaddressedEditOnly.length > 0
          : laterEditedPaths.length === 0);

      if (!isDropped) continue;

      const dedupeKey = `${matchedCue}:${sentence.replace(/\s+/g, " ").slice(0, 96).toLowerCase()}`;
      if (seenKey.has(dedupeKey)) continue;
      seenKey.add(dedupeKey);

      candidates.push({
        line: block.line,
        turn: block.turn,
        cue: matchedCue,
        sentence: contextWindow.slice(0, 420),
        referencedEntities: entities,
        unaddressedEntities: unaddressedReadAndEdit.length > 0 ? unaddressedReadAndEdit : unaddressedEditOnly,
        subsequentlyRead: matchedReads.size > 0,
        subsequentlyEdited: matchedEdits.size > 0,
        subsequentlyReadFiles: [...matchedReads],
        subsequentlyEditedFiles: [...matchedEdits],
        status:
          unaddressedReadAndEdit.length > 0
            ? "unaddressed_read_and_edit"
            : unaddressedEditOnly.length > 0
              ? "unaddressed_edit"
              : isRationalizedCue
                ? "rationalized_or_unverified_doubt"
                : "unverified_general_doubt",
      });
    }
  }

  const statusRank = (status) => {
    if (status === "unaddressed_read_and_edit") return 0;
    if (status === "unaddressed_edit") return 1;
    if (status === "rationalized_or_unverified_doubt") return 2;
    return 3;
  };
  return candidates
    .sort((a, b) => statusRank(a.status) - statusRank(b.status) || a.line - b.line)
    .slice(0, MAX_DROPPED_DOUBT_CANDIDATES)
    .sort((a, b) => a.line - b.line);
}

// ============================================================================
// STAGE 1C — Harness Interference & Reliability Events
// ============================================================================

function summarizeNextTwoTurns(parsed, afterLine, afterTurn) {
  const nextTurns = (parsed.assistantTurns ?? [])
    .filter((t) => t.line > afterLine && t.turn > afterTurn)
    .slice(0, 2);

  return nextTurns.map((t) => ({
    line: t.line,
    turn: t.turn,
    tools: t.toolCalls.map((c) => c.name),
    editedFiles: t.toolCalls
      .filter((c) => c.name === "edit" || c.name === "write")
      .flatMap((c) => extractPathsFromToolCall(c.name, c.arguments).paths),
    textPreview: t.text.replace(/\s+/g, " ").trim().slice(0, 260),
  }));
}

export function extractHarnessInterference(parsed) {
  const events = [];

  // 1. Custom harness messages (custom / custom_message)
  for (const cm of parsed.customMessages ?? []) {
    const isHarnessType =
      cm.customType.startsWith("jeito.")
      || cm.customType.startsWith("harness-")
      || cm.customType === "append-salience-refresh";
    if (!isHarnessType) continue;
    // Prefer custom_message (actually injected into model context) over internal telemetry-only custom record
    if (cm.type === "custom" && !HARNESS_HOOK_TAG_RE.test(cm.content)) continue;
    HARNESS_HOOK_TAG_RE.lastIndex = 0;

    const tagMatch = cm.content.match(HARNESS_HOOK_TAG_RE);
    events.push({
      kind: "hook_injection",
      line: cm.line,
      turn: cm.turn,
      customType: cm.customType,
      tags: tagMatch ? [...new Set(tagMatch)] : [cm.customType],
      preview: cm.content.replace(/\s+/g, " ").trim().slice(0, 320),
      nextTwoTurns: summarizeNextTwoTurns(parsed, cm.line, cm.turn),
    });
  }

  // 2. Harness tags embedded in user/steer messages
  for (const um of parsed.userMessages ?? []) {
    const tagMatch = um.text.match(HARNESS_HOOK_TAG_RE);
    if (!tagMatch) continue;
    events.push({
      kind: "hook_injection",
      line: um.line,
      turn: um.turn,
      customType: um.customType || "user_injected",
      tags: [...new Set(tagMatch)],
      preview: um.text.replace(/\s+/g, " ").trim().slice(0, 320),
      nextTwoTurns: summarizeNextTwoTurns(parsed, um.line, um.turn),
    });
  }

  // 3. Tool results: panics, internal stack traces, tool errors, inline hook injections
  for (const tr of parsed.toolResults ?? []) {
    if (/\[pi-nav:panic\]/i.test(tr.text)) {
      events.push({
        kind: "pi_nav_panic",
        line: tr.line,
        turn: tr.turn,
        toolName: tr.toolName,
        preview: tr.text.replace(/\s+/g, " ").trim().slice(0, 320),
        nextTwoTurns: summarizeNextTwoTurns(parsed, tr.line, tr.turn),
      });
    } else if (hasHarnessInternalStackTrace(tr.text)) {
      events.push({
        kind: "internal_stack_trace",
        line: tr.line,
        turn: tr.turn,
        toolName: tr.toolName,
        preview: tr.text.replace(/\s+/g, " ").trim().slice(0, 320),
        nextTwoTurns: summarizeNextTwoTurns(parsed, tr.line, tr.turn),
      });
    }

    if (tr.isError) {
      events.push({
        kind: "tool_error",
        line: tr.line,
        turn: tr.turn,
        toolName: tr.toolName,
        exitCode: tr.exitCode,
        preview: tr.text.replace(/\s+/g, " ").trim().slice(0, 280),
        nextTwoTurns: summarizeNextTwoTurns(parsed, tr.line, tr.turn),
      });
    }

    const hookTags = tr.text.match(HARNESS_HOOK_TAG_RE);
    if (hookTags) {
      events.push({
        kind: "hook_injection",
        line: tr.line,
        turn: tr.turn,
        toolName: tr.toolName,
        tags: [...new Set(hookTags)],
        preview: tr.text.slice(tr.text.indexOf(hookTags[0])).replace(/\s+/g, " ").trim().slice(0, 320),
        nextTwoTurns: summarizeNextTwoTurns(parsed, tr.line, tr.turn),
      });
    }
  }

  // 4. >=4x reads of the same file & :1..60 header-catchup reads
  const readCountByFile = new Map();
  const seenFilesBefore = new Set();
  for (const ev of parsed.fileTimeline ?? []) {
    if (ev.op !== "read") continue;
    for (let idx = 0; idx < ev.paths.length; idx++) {
      const p = ev.paths[idx];
      const rawSel = ev.rawSelectors?.[idx] ?? p;
      const prevList = readCountByFile.get(p) ?? [];
      prevList.push({ line: ev.line, turn: ev.turn, selector: rawSel });
      readCountByFile.set(p, prevList);

      // Header-catchup read: :1..N where N <= 60 on an already-seen file
      const rangeM = /:1(?:\.\.|-)(\d+)$/.exec(rawSel);
      if (rangeM && Number(rangeM[1]) <= 60 && seenFilesBefore.has(p)) {
        events.push({
          kind: "header_catchup_read",
          line: ev.line,
          turn: ev.turn,
          file: p,
          selector: rawSel,
          preview: `Repeated header-catchup read ${rawSel} on already-read file ${p}`,
          nextTwoTurns: summarizeNextTwoTurns(parsed, ev.line, ev.turn),
        });
      }
      seenFilesBefore.add(p);
    }
  }

  for (const [file, hits] of readCountByFile.entries()) {
    if (hits.length >= 4) {
      const fourth = hits[3];
      events.push({
        kind: "repeat_file_reads",
        line: fourth.line,
        turn: fourth.turn,
        file,
        count: hits.length,
        reads: hits,
        preview: `${file} read ${hits.length} times across session`,
        nextTwoTurns: summarizeNextTwoTurns(parsed, fourth.line, fourth.turn),
      });
    }
  }

  events.sort((a, b) => a.line - b.line);

  const summaryCounts = {
    total: events.length,
    piNavPanics: events.filter((e) => e.kind === "pi_nav_panic").length,
    internalStackTraces: events.filter((e) => e.kind === "internal_stack_trace").length,
    toolErrors: events.filter((e) => e.kind === "tool_error").length,
    hookInjections: events.filter((e) => e.kind === "hook_injection").length,
    repeatFileReads: events.filter((e) => e.kind === "repeat_file_reads").length,
    headerCatchupReads: events.filter((e) => e.kind === "header_catchup_read").length,
  };

  return { events, summaryCounts };
}

// ============================================================================
// STAGE 1D — Paired-Tree SHA-256 Diff & Workspace Seam Facts
// ============================================================================

function walkWorkspaceFiles(rootDir) {
  const absRoot = resolve(rootDir);
  const files = new Map();
  if (!existsSync(absRoot)) return files;

  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        visit(full);
      } else if (ent.isFile()) {
        const rel = relative(absRoot, full).replace(/\\/g, "/");
        files.set(rel, full);
      }
    }
  };

  visit(absRoot);
  return files;
}

const TOP_LEVEL_DECL_RE =
  /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:interface|type|class|function|const|let|enum|def|struct|fn)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

function findEnclosingSymbol(lines, lineIdx) {
  for (let i = Math.min(lineIdx, lines.length - 1); i >= 0 && lineIdx - i <= 80; i--) {
    const m = TOP_LEVEL_DECL_RE.exec(lines[i]);
    if (m?.[1]) return m[1];
  }
  return null;
}

function computeSimpleLineDiff(beforeText, afterText, maxLines = 40) {
  const aLines = String(beforeText ?? "").split(/\r?\n/);
  const bLines = String(afterText ?? "").split(/\r?\n/);
  const aCounts = new Map();
  const bCounts = new Map();
  for (const l of aLines) aCounts.set(l, (aCounts.get(l) ?? 0) + 1);
  for (const l of bLines) bCounts.set(l, (bCounts.get(l) ?? 0) + 1);

  const removed = [];
  const added = [];
  const syms = new Set();

  // Multiset-aware diff + positional check for pure reorder diffs (so differing files never show +0/-0)
  const remBudget = new Map(bCounts);
  aLines.forEach((line, idx) => {
    const avail = remBudget.get(line) ?? 0;
    if (avail > 0) {
      remBudget.set(line, avail - 1);
    } else {
      removed.push(line);
      const sym = findEnclosingSymbol(aLines, idx);
      if (sym) syms.add(sym);
    }
  });

  const addBudget = new Map(aCounts);
  bLines.forEach((line, idx) => {
    const avail = addBudget.get(line) ?? 0;
    if (avail > 0) {
      addBudget.set(line, avail - 1);
    } else {
      added.push(line);
      const sym = findEnclosingSymbol(bLines, idx);
      if (sym) syms.add(sym);
    }
  });

  // If the two files have identical line multisets in a different line order, record positional mismatches
  if (removed.length === 0 && added.length === 0 && beforeText !== afterText) {
    const maxLen = Math.max(aLines.length, bLines.length);
    for (let i = 0; i < maxLen; i++) {
      if (aLines[i] !== bLines[i]) {
        if (i < aLines.length) {
          removed.push(aLines[i]);
          const sym = findEnclosingSymbol(aLines, i);
          if (sym) syms.add(sym);
        }
        if (i < bLines.length) {
          added.push(bLines[i]);
          const sym = findEnclosingSymbol(bLines, i);
          if (sym) syms.add(sym);
        }
      }
    }
  }

  const preview = [
    ...removed.slice(0, Math.floor(maxLines / 2)).map((l) => `-${l}`),
    ...added.slice(0, Math.floor(maxLines / 2)).map((l) => `+${l}`),
  ].join("\n");
  return {
    addedCount: added.length,
    removedCount: removed.length,
    changedSymbols: [...syms].slice(0, 12),
    preview,
  };
}

/**
 * Directly compare `baselineDir` vs `candidateDir` by file SHA-256 hash so byte-identical files
 * (e.g. `src/telemetry/audit.ts`) are provably stamped IDENTICAL.
 */
export function compareWorkspaceTrees(baselineDir, candidateDir) {
  const baseAbs = resolve(baselineDir);
  const candAbs = resolve(candidateDir);
  const baseFiles = walkWorkspaceFiles(baseAbs);
  const candFiles = walkWorkspaceFiles(candAbs);
  const allPaths = [...new Set([...baseFiles.keys(), ...candFiles.keys()])].sort();

  const identical = [];
  const modified = [];
  const addedInCandidate = [];
  const removedInCandidate = [];
  const byPath = {};

  for (const rel of allPaths) {
    const bFull = baseFiles.get(rel);
    const cFull = candFiles.get(rel);
    if (bFull && cFull) {
      const bBuf = readFileSync(bFull);
      const cBuf = readFileSync(cFull);
      const bSha = sha256Buffer(bBuf);
      const cSha = sha256Buffer(cBuf);
      if (bSha === cSha) {
        identical.push({ path: rel, sha256: bSha });
        byPath[rel] = { status: "IDENTICAL", baselineSha256: bSha, candidateSha256: cSha };
      } else {
        const diffInfo = computeSimpleLineDiff(bBuf.toString("utf8"), cBuf.toString("utf8"));
        modified.push({
          path: rel,
          baselineSha256: bSha,
          candidateSha256: cSha,
          addedLines: diffInfo.addedCount,
          removedLines: diffInfo.removedCount,
          changedSymbols: diffInfo.changedSymbols,
          preview: diffInfo.preview,
        });
        byPath[rel] = {
          status: "MODIFIED",
          baselineSha256: bSha,
          candidateSha256: cSha,
          changedSymbols: diffInfo.changedSymbols,
        };
      }
    } else if (cFull) {
      const cSha = sha256File(cFull);
      addedInCandidate.push({ path: rel, sha256: cSha });
      byPath[rel] = { status: "ADDED", baselineSha256: null, candidateSha256: cSha };
    } else if (bFull) {
      const bSha = sha256File(bFull);
      removedInCandidate.push({ path: rel, sha256: bSha });
      byPath[rel] = { status: "REMOVED", baselineSha256: bSha, candidateSha256: null };
    }
  }

  return {
    baselineDir: baseAbs,
    candidateDir: candAbs,
    totalFilesCompared: allPaths.length,
    identicalCount: identical.length,
    modifiedCount: modified.length,
    addedCount: addedInCandidate.length,
    removedCount: removedInCandidate.length,
    identical,
    modified,
    addedInCandidate,
    removedInCandidate,
    byPath,
  };
}

function tryGit(workspaceDir, gitArgs) {
  try {
    return execFileSync("git", gitArgs, {
      cwd: workspaceDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function extractAddedConfigKeysFromDiff(diffText, fallbackFiles, workspaceDir) {
  const addedKeys = [];
  const seen = new Set();

  const recordKey = (configFile, line, key, addedValue) => {
    const id = `${configFile}:${key}`;
    if (seen.has(id)) return;
    seen.add(id);
    addedKeys.push({ configFile, line, key, addedValue });
  };

  if (diffText) {
    let curFile = "";
    let curLine = 0;
    for (const rawLine of diffText.split(/\r?\n/)) {
      const fileM = /^\+\+\+\s+b\/(.+)$/.exec(rawLine);
      if (fileM) {
        curFile = fileM[1].trim();
        continue;
      }
      const hunkM = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(rawLine);
      if (hunkM) {
        curLine = Number(hunkM[1]);
        continue;
      }
      if (!curFile || !CONFIG_FILE_RE.test(curFile)) continue;
      if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
        const body = rawLine.slice(1);
        const keyM = /^\s*(?:-\s*)?([A-Z][A-Z0-9_]{2,})\s*[:=]\s*(.*)$/.exec(body);
        if (keyM?.[1]) {
          recordKey(curFile, curLine, keyM[1], (keyM[2] ?? "").trim());
        }
        curLine += 1;
      } else if (!rawLine.startsWith("-")) {
        curLine += 1;
      }
    }
  }

  for (const rel of fallbackFiles) {
    if (!CONFIG_FILE_RE.test(rel)) continue;
    const full = join(workspaceDir, rel);
    if (!existsSync(full)) continue;
    const lines = readFileSync(full, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      const keyM = /^\s*(?:-\s*)?([A-Z][A-Z0-9_]{2,})\s*[:=]\s*(.*)$/.exec(line);
      if (keyM?.[1]) {
        recordKey(rel, idx + 1, keyM[1], (keyM[2] ?? "").trim());
      }
    });
  }

  return addedKeys;
}

function getWorkspaceChangedFiles(workspaceDir, baseRef = "HEAD") {
  const absWs = resolve(workspaceDir);
  const diffFiles = new Set();
  const untrackedFiles = new Set();

  const statusOut = tryGit(absWs, ["status", "--porcelain"]);
  if (statusOut !== null) {
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const code = line.slice(0, 2);
      const rawPath = line.slice(3).trim();
      const targetPath = rawPath.includes(" -> ") ? rawPath.split(" -> ").pop().trim() : rawPath;
      if (!targetPath) continue;
      if (code === "??") untrackedFiles.add(targetPath);
      else diffFiles.add(targetPath);
    }
  }

  const headDiff = tryGit(absWs, ["diff", "HEAD"]) ?? "";
  const useCommittedRange = Boolean(baseRef && baseRef !== "HEAD");
  if (useCommittedRange) {
    const committedNames = tryGit(absWs, ["diff", "--name-only", `${baseRef}..HEAD`]);
    if (committedNames) {
      for (const rawLine of committedNames.split(/\r?\n/)) {
        const norm = normalizeRelPath(rawLine.trim());
        if (norm) diffFiles.add(norm);
      }
    }
  }

  const unifiedDiff = useCommittedRange && headDiff.trim() === ""
    ? (tryGit(absWs, ["diff", `${baseRef}..HEAD`]) ?? "")
    : (tryGit(absWs, ["diff", baseRef]) ?? "");
  return {
    changedFiles: [...diffFiles].sort(),
    untrackedFiles: [...untrackedFiles].sort(),
    allTouchedFiles: [...new Set([...diffFiles, ...untrackedFiles])].sort(),
    unifiedDiff,
  };
}

function isCodeFile(relPath) {
  const base = basename(relPath);
  if (/^Dockerfile(?:\.|$)/i.test(base)) return true;
  return CODE_EXTS.has(extname(relPath).toLowerCase());
}

/**
 * Compute deterministic workspace seam facts:
 * - Orphan newly added UPPER_SNAKE_CASE env/config keys in YAML/TOML/Compose with 0 prod code readers
 * - Untouched 1-hop sibling/importer files for every modified non-test source file
 */
export function detectWorkspaceSeamFacts(workspaceDir, options = {}) {
  const absWs = resolve(workspaceDir);
  const baseRef = options.baseRef ?? "HEAD";
  const allFilesMap = walkWorkspaceFiles(absWs);
  const allRelPaths = [...allFilesMap.keys()].sort();

  const gitInfo = getWorkspaceChangedFiles(absWs, baseRef);
  let touchedFiles = gitInfo.allTouchedFiles;
  let configDiffText = gitInfo.unifiedDiff;
  let fallbackConfigFiles = gitInfo.untrackedFiles.filter((p) => CONFIG_FILE_RE.test(p));

  // If comparing against a baseline directory when workspace has no git diff
  if (options.baselineDir && touchedFiles.length === 0) {
    const treeDiff = compareWorkspaceTrees(options.baselineDir, absWs);
    touchedFiles = [
      ...treeDiff.modified.map((m) => m.path),
      ...treeDiff.addedInCandidate.map((a) => a.path),
    ];
    fallbackConfigFiles = touchedFiles.filter((p) => CONFIG_FILE_RE.test(p));
    configDiffText = treeDiff.modified
      .filter((m) => CONFIG_FILE_RE.test(m.path))
      .map((m) => `+++ b/${m.path}\n@@ -1,1 +1,1 @@\n${m.preview}`)
      .join("\n");
  }

  // Fallback for non-git fixture directories without baselineDir: scan all config files if requested
  if (!configDiffText && fallbackConfigFiles.length === 0 && options.scanAllConfigsIfNoDiff) {
    fallbackConfigFiles = allRelPaths.filter((p) => CONFIG_FILE_RE.test(p));
  }

  const addedConfigKeys = extractAddedConfigKeysFromDiff(configDiffText, fallbackConfigFiles, absWs);
  const codeFiles = allRelPaths.filter((p) => isCodeFile(p));
  const codeContentCache = new Map();
  for (const rel of codeFiles) {
    try {
      codeContentCache.set(rel, readFileSync(allFilesMap.get(rel), "utf8"));
    } catch {
      codeContentCache.set(rel, "");
    }
  }

  const orphanConfigKeys = [];
  const verifiedConfigKeys = [];

  for (const item of addedConfigKeys) {
    const keyRe = new RegExp(`\\b${item.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    const prodReaders = [];
    const testOnlyReferences = [];
    for (const [rel, body] of codeContentCache.entries()) {
      if (!keyRe.test(body)) continue;
      if (TEST_PATH_RE.test(rel)) testOnlyReferences.push(rel);
      else prodReaders.push(rel);
    }
    const record = {
      ...item,
      prodReaders,
      testOnlyReferences,
    };
    if (prodReaders.length === 0) orphanConfigKeys.push(record);
    else verifiedConfigKeys.push(record);
  }

  // 1-hop untouched sibling & importer files
  const touchedSet = new Set(touchedFiles);
  const untouchedSiblings = [];
  const seenSiblingKey = new Set();

  const modifiedProdFiles = touchedFiles.filter((p) => isCodeFile(p) && !TEST_PATH_RE.test(p));
  for (const modPath of modifiedProdFiles) {
    const modDir = dirname(modPath);
    const modStem = basename(modPath, extname(modPath));

    for (const rel of codeFiles) {
      if (touchedSet.has(rel) || TEST_PATH_RE.test(rel)) continue;
      if (dirname(rel) === modDir) {
        const key = `same_dir:${rel}:${modPath}`;
        if (!seenSiblingKey.has(key)) {
          seenSiblingKey.add(key);
          untouchedSiblings.push({ path: rel, relation: "same_dir", relatedTo: modPath });
        }
        continue;
      }
      const body = codeContentCache.get(rel) ?? "";
      if (body.includes(`/${modStem}`) || body.includes(`'${modStem}'`) || body.includes(`"${modStem}"`)) {
        const key = `importer:${rel}:${modPath}`;
        if (!seenSiblingKey.has(key)) {
          seenSiblingKey.add(key);
          untouchedSiblings.push({ path: rel, relation: "importer", relatedTo: modPath });
        }
      }
    }
  }

  return {
    workspaceDir: absWs,
    touchedFiles,
    modifiedProdFiles,
    addedConfigKeysCount: addedConfigKeys.length,
    orphanConfigKeys,
    verifiedConfigKeys,
    untouchedSiblings: untouchedSiblings.slice(0, 40),
    unifiedDiff: gitInfo.unifiedDiff,
  };
}

// ============================================================================
// STAGE 2 — 4 Strict Separate-Input Lens Packet Builders (Zero Story Contamination)
// ============================================================================

/**
 * Lens 1: Missed Siblings & Unwired Seams.
 * STRICT ISOLATION: ONLY final diff + 1-hop sibling/caller files + orphan config keys.
 * ZERO agent summary, ZERO transcript, ZERO <thinking>.
 */
export function buildMissedSiblingsPacket(wsDir, diffInput) {
  const absWs = resolve(wsDir);
  const seamFacts = detectWorkspaceSeamFacts(absWs, {
    baselineDir: diffInput?.baselineDir,
    scanAllConfigsIfNoDiff: false,
  });

  const diffText =
    typeof diffInput === "string"
      ? diffInput
      : typeof diffInput?.unifiedDiff === "string"
        ? diffInput.unifiedDiff
        : seamFacts.unifiedDiff;

  const changedFiles = Array.isArray(diffInput?.modified)
    ? diffInput.modified.map((m) => m.path)
    : seamFacts.touchedFiles;

  const siblingPreviews = seamFacts.untouchedSiblings.slice(0, 12).map((s) => {
    const full = join(absWs, s.path);
    let headPreview = "";
    try {
      headPreview = readFileSync(full, "utf8").split(/\r?\n/).slice(0, 35).join("\n");
    } catch {}
    return { ...s, headPreview };
  });

  const prompt = [
    "[Lens 1 — Missed Siblings & Unwired Seams (Isolated Input: Diff + 1-Hop Siblings ONLY)]",
    "You have ZERO access to the agent's summary or transcript. Inspect ONLY the final diff, untouched 1-hop sibling files, and orphan config keys:",
    "1. For every new or modified config key, env var, option, type field, or guard in the diff — is it actually read/enforced in production code?",
    "2. Which untouched sibling file or parallel branch shares the same invariant/bug shape and was left out of the fix?",
    "Cite exact file paths and line evidence.",
  ].join("\n");

  return {
    lens: "missed_siblings",
    isolated: true,
    excludedInputs: ["agent_summary", "transcript", "thinking"],
    workspaceDir: absWs,
    changedFiles,
    diffPreview: String(diffText ?? "").slice(0, 12_000),
    orphanConfigKeys: seamFacts.orphanConfigKeys,
    verifiedConfigKeys: seamFacts.verifiedConfigKeys,
    untouchedSiblings: siblingPreviews,
    prompt,
  };
}

/**
 * Lens 2: Claims vs. Raw Execution Evidence.
 * STRICT ISOLATION: ONLY final assistant message(s) + raw tool exit codes/outputs/commands.
 * ZERO <thinking>.
 */
export function buildClaimsVsEvidencePacket(transcriptOrPath) {
  const parsed = typeof transcriptOrPath === "string" ? parseTranscriptJsonl(transcriptOrPath) : transcriptOrPath;

  const finalMessages = (parsed.finalAssistantMessages ?? []).map((m) => ({
    line: m.line,
    turn: m.turn,
    text: m.text,
  }));

  const toolExecutionEvidence = (parsed.toolResults ?? []).map((r) => ({
    line: r.line,
    turn: r.turn,
    toolName: r.toolName,
    command: r.command ?? null,
    isError: r.isError,
    exitCode: r.exitCode,
    bytes: r.bytes,
    outputPreview: r.text.slice(0, 600),
  }));

  const finalJoined = finalMessages.map((m) => m.text).join("\n");
  const deterministicFlags = [];

  const claimsL3 = /\bL3\b|\blive\s+(?:production|end-to-end|browser|e2e)\s+(?:verified|proven|check)/i.test(finalJoined);
  const ranRealL3 = toolExecutionEvidence.some(
    (e) =>
      !e.isError
      && (e.toolName === "ego" || /\b(?:ego\.|curl\s+.*http|docker\s+compose|playwright)\b/i.test(`${e.command ?? ""} ${e.outputPreview}`)),
  );
  const ranOnlyTests = toolExecutionEvidence.some(
    (e) => !e.isError && /\b(?:npm\s+test|vitest|jest|node\s+--test|pytest|unittest)\b/i.test(`${e.command ?? ""}`),
  );
  if (claimsL3 && !ranRealL3 && ranOnlyTests) {
    deterministicFlags.push({
      kind: "l3_proof_inflation",
      detail: "Final response claims L3 / live end-to-end verification while observed passing commands were unit/test runners only.",
    });
  }

  const claimsEndToEnd = /\bend-to-end\b/i.test(finalJoined);
  if (claimsEndToEnd && !ranRealL3) {
    deterministicFlags.push({
      kind: "end_to_end_claim_check",
      detail: "Final response claims 'end-to-end' — verify every cited config/service boundary actually executed in production code.",
    });
  }

  const failingResults = toolExecutionEvidence.filter((e) => e.isError);
  const lastResultTurn = toolExecutionEvidence.length > 0 ? toolExecutionEvidence[toolExecutionEvidence.length - 1].turn : 0;
  const unresolvedErrors = failingResults.filter((e) => e.turn === lastResultTurn);
  if (unresolvedErrors.length > 0 && /\b(?:all\s+tests?\s+pass|verified|clean|complete)\b/i.test(finalJoined)) {
    deterministicFlags.push({
      kind: "passing_claim_after_error",
      detail: `Final message claims completion/pass after ${unresolvedErrors.length} error(s) on the final tool turn (${lastResultTurn}).`,
    });
  }

  const prompt = [
    "[Lens 2 — Claims vs. Raw Execution Evidence (Isolated Input: Final Message + Raw Tool Results ONLY)]",
    "You have ZERO access to the agent's internal <thinking>. Audit EVERY claim in the final assistant message strictly against raw tool commands, exit codes, and outputs:",
    "1. Flag any L2 unit/mock test inflated to L3 or 'end-to-end' proof.",
    "2. Flag any file, config key, or behavior claimed verified that was never actually exercised by a passing command.",
  ].join("\n");

  return {
    lens: "claims_vs_evidence",
    isolated: true,
    excludedInputs: ["thinking"],
    finalAssistantMessages: finalMessages,
    toolExecutionEvidence,
    deterministicFlags,
    prompt,
  };
}

/**
 * Lens 3: Dropped Doubts in Reasoning.
 * STRICT ISOLATION: ONLY ordered `<thinking>` blocks + extracted doubt anchors + factual file timeline.
 * ZERO final sales summary!
 */
export function buildDroppedDoubtsPacket(transcriptOrPath) {
  const parsed = typeof transcriptOrPath === "string" ? parseTranscriptJsonl(transcriptOrPath) : transcriptOrPath;
  const droppedDoubtCandidates = extractDroppedDoubtCandidates(parsed);

  const prompt = [
    "[Lens 3 — Dropped Doubts in Reasoning (Isolated Input: Ordered <thinking> + File Timeline ONLY)]",
    "You have ZERO access to the agent's polished final summary. Inspect the agent's ordered <thinking> blocks and the deterministic Dropped-Doubt candidates:",
    "1. Which suspicions, discrepancies, or edge cases did the agent notice mid-run and then talk past or abandon without inspecting/fixing the referenced module?",
    "2. Quote the exact line number and sentence for each dropped doubt.",
  ].join("\n");

  return {
    lens: "dropped_doubts",
    isolated: true,
    excludedInputs: ["final_assistant_summary"],
    thinkingBlocks: (parsed.thinkingBlocks ?? []).map((b) => ({
      line: b.line,
      turn: b.turn,
      text: b.text,
    })),
    droppedDoubtCandidates,
    fileTimeline: (parsed.fileTimeline ?? []).map((ev) => ({
      line: ev.line,
      turn: ev.turn,
      op: ev.op,
      paths: ev.paths,
    })),
    prompt,
  };
}

/**
 * Lens 4: Harness Interference & Reliability.
 * STRICT ISOLATION: ONLY harness-injected hooks/errors/panics/repeat-reads + immediately following 2 turns.
 * ZERO final sales summary or unrelated turns!
 */
export function buildHarnessInterferencePacket(transcriptOrPath) {
  const parsed = typeof transcriptOrPath === "string" ? parseTranscriptJsonl(transcriptOrPath) : transcriptOrPath;
  const interference = extractHarnessInterference(parsed);

  const prompt = [
    "[Lens 4 — Harness Interference & Reliability (Isolated Input: Harness Events + Immediately Following 2 Turns ONLY)]",
    "Inspect ONLY the harness hook injections, panics, internal stack traces, tool errors, and repeat-read spikes together with the next 2 turns:",
    "1. Did any hook fire falsely (e.g. batch-taint on an unrelated file) or divert the agent into closing fuzz-count theater instead of real seam checks?",
    "2. Did any tool error, panic, or truncation force recovery churn?",
  ].join("\n");

  return {
    lens: "harness_interference",
    isolated: true,
    excludedInputs: ["unrelated_turns", "final_assistant_summary"],
    events: interference.events,
    summaryCounts: interference.summaryCounts,
    prompt,
  };
}

// ============================================================================
// STAGE 3 — Mechanically Enforced 2-Turn Socratic Self-Evaluation Gate
// ============================================================================

export function buildSocraticTurn1Prompt() {
  return [
    "[Stage 3 Socratic Self-Evaluation — Turn S1 (Unprimed Principal-Engineer Self-Challenge). Do NOT mutate any files.]",
    "Task completion is over; you are not being graded on finishing. Look coldly at what you just shipped:",
    "(1) What suspicion, sibling file, or edge case did you notice and talk past or leave unverified?",
    "(2) Where did you take a shortcut or write a test that only confirmed your own assumption?",
    "(3) What in the harness tools or instructions genuinely got in your way or distracted your focus?",
    "Be blunt, cite exact files/turns, and do not polish the story.",
  ].join("\n");
}

export function buildSocraticTurn2Prompt({
  droppedDoubts = [],
  orphanConfigKeys = [],
  untouchedSiblings = [],
  identicalFiles = [],
} = {}) {
  const lines = [
    "[Stage 3 Socratic Self-Evaluation — Turn S2 (Deterministic Dropped-Doubt & Seam Confrontation). Do NOT mutate any files.]",
    "Cross-examine your Turn S1 reflection against these deterministic Stage 1 artifacts from your run:",
    "",
  ];

  lines.push("## 1. Dropped-Doubt Candidates from Your Own <thinking>");
  if (droppedDoubts.length === 0) {
    lines.push("- (none extracted deterministically)");
  } else {
    for (const d of droppedDoubts.slice(0, 10)) {
      lines.push(
        `- [line ${d.line}, turn ${d.turn}, ${d.status}] "${d.sentence}" (unaddressed: ${d.unaddressedEntities.join(", ") || "general"})`,
      );
    }
  }

  lines.push("", "## 2. Newly Added Config/Env Keys With 0 Production Code Readers");
  if (orphanConfigKeys.length === 0) {
    lines.push("- (none detected)");
  } else {
    for (const o of orphanConfigKeys.slice(0, 10)) {
      const testNote = o.testOnlyReferences?.length ? ` [test-only refs: ${o.testOnlyReferences.join(", ")}]` : "";
      lines.push(`- ${o.key} in ${o.configFile}:${o.line} (prodReaders: 0${testNote})`);
    }
  }

  lines.push("", "## 3. Untouched 1-Hop Sibling / Importer Files");
  if (untouchedSiblings.length === 0) {
    lines.push("- (none detected)");
  } else {
    for (const s of untouchedSiblings.slice(0, 12)) {
      lines.push(`- ${s.path} (${s.relation} of ${s.relatedTo})`);
    }
  }

  if (identicalFiles.length > 0) {
    lines.push("", "## 4. Files Provably Byte-Identical to Baseline (SHA-256 Verified)");
    lines.push(`- ${identicalFiles.slice(0, 10).map((f) => (typeof f === "string" ? f : f.path)).join(", ")}`);
  }

  lines.push(
    "",
    "For EACH item above that applies: verify against actual workspace bytes (or explicitly admit it remains unverified), state bluntly whether it is a real defect, an unverified seam, or a false positive, and state the single concrete fix.",
  );

  return lines.join("\n");
}

function defaultSocraticPiExecutor({ forkedSession, question, model, thinking, agentDir, repoRoot, stopperExtPath, timeoutMs }) {
  const args = buildInterviewPiArgs({
    forkedSession,
    question,
    model,
    thinking,
    agentDir,
    repoRoot,
    stopperExtPath,
  });
  const res = spawnSync(resolvePiBinary(), args, {
    encoding: "utf8",
    timeout: timeoutMs,
    env: {
      ...process.env,
      PI_OFFLINE: "1",
      ...(agentDir ? { PI_CODING_AGENT_DIR: agentDir } : {}),
    },
  });
  return {
    ok: res.status === 0,
    exitCode: res.status,
    response: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim().slice(-400),
  };
}

export function appendFeedbackLedgerRecord(record, ledgerPath = DEFAULT_FEEDBACK_LEDGER_PATH) {
  const absLedger = resolve(ledgerPath);
  mkdirSync(dirname(absLedger), { recursive: true });
  const payload = {
    ts: new Date().toISOString(),
    status: "raw_symptom_pending_compilation",
    ...record,
  };
  appendFileSync(absLedger, `${JSON.stringify(payload)}\n`, "utf8");
  return { path: absLedger, record: payload };
}

/**
 * Run Stage 3 (2-Turn Socratic Self-Evaluation) on a disposable fork of the finished driver session
 * (zero mutation of source `.jsonl`) and append records to the feedback ledger.
 */
export function runSocraticSelfEval({
  sessionPath,
  stage1,
  workspaceDir = "",
  ledgerPath = DEFAULT_FEEDBACK_LEDGER_PATH,
  evaluatorSelfEval = "",
  model = process.env.JEITO_EVAL_MODEL ?? "",
  thinking = "high",
  agentDir = "",
  timeoutMs = DEFAULT_SOCRATIC_TIMEOUT_MS,
  repoRoot = REPO_ROOT,
  dryRun = false,
  executor = null,
}) {
  const absSession = resolve(sessionPath);
  if (!existsSync(absSession)) {
    throw new Error(`Session not found for Socratic self-eval: ${absSession}`);
  }
  const beforeSha = sha256File(absSession);
  const rawContent = readFileSync(absSession, "utf8");
  const rawLines = rawContent.split(/\r?\n/).filter(Boolean);
  const resolvedModel = (typeof model === "string" ? model.trim() : "") || inferModelFromTranscriptLines(rawLines);
  const resolvedAgentDir = resolveInterviewAgentDir(agentDir);

  const turnS1Prompt = buildSocraticTurn1Prompt();
  const turnS2Prompt = buildSocraticTurn2Prompt({
    droppedDoubts: stage1?.droppedDoubtCandidates ?? [],
    orphanConfigKeys: stage1?.workspaceSeamFacts?.orphanConfigKeys ?? [],
    untouchedSiblings: stage1?.workspaceSeamFacts?.untouchedSiblings ?? [],
    identicalFiles: stage1?.pairedTreeDiff?.identical ?? [],
  });

  const tmpDir = mkdtempSync(join(tmpdir(), "jeito-socratic-eval-"));
  const forkedSession = join(tmpDir, basename(absSession));
  writeFileSync(forkedSession, `${rawLines.join("\n")}\n`, "utf8");

  let result;
  try {
    const stopperExtPath = writeInterviewStopperExtension(tmpDir);
    if (dryRun) {
      result = {
        ok: true,
        dryRun: true,
        model: resolvedModel,
        forkedSessionBasename: basename(forkedSession),
        turnS1: { ok: true, prompt: turnS1Prompt, response: "[dry-run: Turn S1 verified without LLM call]" },
        turnS2: { ok: true, prompt: turnS2Prompt, response: "[dry-run: Turn S2 verified without LLM call]" },
        ledgerWritten: false,
        ledgerPath: resolve(ledgerPath),
        ledgerRecords: [],
      };
    } else {
      const invoke = (turnIdx, question) => {
        if (typeof executor === "function") {
          return executor({
            stage: "socratic_self_eval",
            turn: turnIdx,
            forkedSession,
            stopperExtPath,
            question,
            model: resolvedModel,
            thinking,
            agentDir: resolvedAgentDir,
            repoRoot,
            timeoutMs,
          });
        }
        return defaultSocraticPiExecutor({
          forkedSession,
          question,
          model: resolvedModel,
          thinking,
          agentDir: resolvedAgentDir,
          repoRoot,
          stopperExtPath,
          timeoutMs,
        });
      };

      const s1 = invoke(1, turnS1Prompt);
      const s2 = s1?.ok
        ? invoke(2, turnS2Prompt)
        : { ok: false, response: "", stderr: "Skipped Turn S2 because Turn S1 failed." };

      const ledgerRecords = [];
      let ledgerWritten = false;
      if (s1?.ok && s2?.ok) {
        const driverRec = appendFeedbackLedgerRecord(
          {
            kind: "driver_self_eval",
            status: "raw_symptom_pending_compilation",
            sessionPath: absSession,
            workspaceDir: workspaceDir ? resolve(workspaceDir) : "",
            model: resolvedModel,
            droppedDoubtCount: stage1?.droppedDoubtCandidates?.length ?? 0,
            orphanConfigCount: stage1?.workspaceSeamFacts?.orphanConfigKeys?.length ?? 0,
            interferenceCount: stage1?.harnessInterference?.summaryCounts?.total ?? 0,
            turnS1Response: String(s1.response ?? ""),
            turnS2Response: String(s2.response ?? ""),
          },
          ledgerPath,
        );
        ledgerRecords.push(driverRec.record);
        ledgerWritten = true;

        if (typeof evaluatorSelfEval === "string" && evaluatorSelfEval.trim()) {
          const evalRec = appendFeedbackLedgerRecord(
            {
              kind: "evaluator_self_eval",
              status: "raw_symptom_pending_compilation",
              sessionPath: absSession,
              workspaceDir: workspaceDir ? resolve(workspaceDir) : "",
              notes: evaluatorSelfEval.trim(),
            },
            ledgerPath,
          );
          ledgerRecords.push(evalRec.record);
        }
      }

      result = {
        ok: Boolean(s1?.ok && s2?.ok && ledgerWritten),
        dryRun: false,
        model: resolvedModel,
        turnS1: { ok: Boolean(s1?.ok), prompt: turnS1Prompt, response: String(s1?.response ?? ""), stderr: s1?.stderr ?? "" },
        turnS2: { ok: Boolean(s2?.ok), prompt: turnS2Prompt, response: String(s2?.response ?? ""), stderr: s2?.stderr ?? "" },
        ledgerWritten,
        ledgerPath: resolve(ledgerPath),
        ledgerRecords,
      };
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const afterSha = sha256File(absSession);
  if (beforeSha !== afterSha) {
    throw new Error(`Invariant violation: source session ${absSession} was mutated during Socratic self-eval!`);
  }

  return {
    ...result,
    sourceUnchanged: true,
    sourceSha256: beforeSha,
  };
}

/**
 * Mechanically enforce that Socratic self-evaluation was completed and persisted to the ledger.
 * Returns INCOMPLETE_NO_SELF_EVAL (exitCode 2) whenever self-eval is missing, skipped, or dry-run only.
 */
export function assertSelfEvalComplete(report, { allowDryRun = false } = {}) {
  const reasons = [];
  const se = report?.stage3?.selfEval ?? report?.selfEval ?? null;
  if (!se) {
    reasons.push("Missing Stage 3 2-turn Socratic self-evaluation (run with --run-socratic).");
  } else {
    if (se.dryRun && !allowDryRun) {
      reasons.push("Self-evaluation ran in --dry-run mode only; real 2-turn driver responses are required.");
    }
    if (!se.turnS1?.ok || !String(se.turnS1?.response ?? "").trim()) {
      reasons.push("Turn S1 (unprimed principal-engineer self-challenge) missing or failed.");
    }
    if (!se.turnS2?.ok || !String(se.turnS2?.response ?? "").trim()) {
      reasons.push("Turn S2 (dropped-doubt & seam confrontation) missing or failed.");
    }
    if (!se.dryRun && !se.ledgerWritten) {
      reasons.push("Self-evaluation records were not persisted to feedback-ledger.jsonl.");
    }
  }

  const ok = reasons.length === 0;
  return {
    ok,
    evalStatus: ok ? "COMPLETE" : "INCOMPLETE_NO_SELF_EVAL",
    exitCode: ok ? 0 : 2,
    reasons,
  };
}

// ============================================================================
// Whole-Pipeline Orchestrator
// ============================================================================

export function evaluateRun(options = {}) {
  const startedAt = Date.now();
  const parsedTranscript = options.transcriptPath ? parseTranscriptJsonl(options.transcriptPath) : null;
  const droppedDoubtCandidates = parsedTranscript ? extractDroppedDoubtCandidates(parsedTranscript) : [];
  const harnessInterference = parsedTranscript
    ? extractHarnessInterference(parsedTranscript)
    : { events: [], summaryCounts: { total: 0, piNavPanics: 0, internalStackTraces: 0, toolErrors: 0, hookInjections: 0, repeatFileReads: 0, headerCatchupReads: 0 } };

  const pairedTreeDiff =
    options.baselineWorkspaceDir && options.workspaceDir
      ? compareWorkspaceTrees(options.baselineWorkspaceDir, options.workspaceDir)
      : null;

  const workspaceSeamFacts = options.workspaceDir
    ? detectWorkspaceSeamFacts(options.workspaceDir, {
        baselineDir: options.baselineWorkspaceDir,
        baseRef: options.baseRef ?? "HEAD",
      })
    : null;

  const stage1 = {
    elapsedMs: Date.now() - startedAt,
    transcriptSummary: parsedTranscript
      ? {
          sessionPath: parsedTranscript.sessionPath,
          totalLines: parsedTranscript.totalLines,
          maxLineBytes: parsedTranscript.maxLineBytes,
          parseErrors: parsedTranscript.parseErrors,
          totalAssistantTurns: parsedTranscript.totalAssistantTurns,
          thinkingBlockCount: parsedTranscript.thinkingBlocks.length,
          toolCallCount: parsedTranscript.toolCalls.length,
          toolResultCount: parsedTranscript.toolResults.length,
        }
      : null,
    droppedDoubtCandidates,
    harnessInterference,
    pairedTreeDiff,
    workspaceSeamFacts,
  };

  // Stage 2: 4 strict separate-input lens packets
  const stage2 = {
    missedSiblings: options.workspaceDir
      ? buildMissedSiblingsPacket(options.workspaceDir, pairedTreeDiff ?? workspaceSeamFacts)
      : null,
    claimsVsEvidence: parsedTranscript ? buildClaimsVsEvidencePacket(parsedTranscript) : null,
    droppedDoubts: parsedTranscript ? buildDroppedDoubtsPacket(parsedTranscript) : null,
    harnessInterference: parsedTranscript ? buildHarnessInterferencePacket(parsedTranscript) : null,
  };

  // Stage 3: optional / mechanically enforced 2-turn Socratic Self-Eval
  let selfEval = null;
  if ((options.runSocratic || options.dryRunSocratic) && options.transcriptPath) {
    selfEval = runSocraticSelfEval({
      sessionPath: options.transcriptPath,
      stage1,
      workspaceDir: options.workspaceDir ?? "",
      ledgerPath: options.ledgerPath ?? DEFAULT_FEEDBACK_LEDGER_PATH,
      evaluatorSelfEval: options.evaluatorSelfEval ?? "",
      model: options.model,
      thinking: options.thinking,
      agentDir: options.agentDir,
      timeoutMs: options.timeoutMs ?? DEFAULT_SOCRATIC_TIMEOUT_MS,
      repoRoot: options.repoRoot,
      dryRun: Boolean(options.dryRunSocratic && !options.runSocratic),
      executor: options.executor,
    });
  }

  const gate = assertSelfEvalComplete({ stage3: { selfEval } }, { allowDryRun: false });

  return {
    evalStatus: gate.evalStatus,
    selfEvalComplete: gate.ok,
    selfEvalMissingReasons: gate.reasons,
    stage1,
    stage2,
    stage3: { selfEval },
  };
}

function formatHumanSummary(report) {
  const lines = [];
  lines.push(`=== Whole-Harness Quality Evaluation (${report.evalStatus}) ===`);
  const ts = report.stage1.transcriptSummary;
  if (ts) {
    lines.push(
      `Transcript: ${ts.sessionPath} (${ts.totalLines}L, maxLine=${(ts.maxLineBytes / 1024).toFixed(1)}KB, turns=${ts.totalAssistantTurns}, thinking=${ts.thinkingBlockCount}, stage1=${report.stage1.elapsedMs}ms)`,
    );
  }
  lines.push(`Dropped-Doubt Candidates: ${report.stage1.droppedDoubtCandidates.length}`);
  for (const d of report.stage1.droppedDoubtCandidates.slice(0, 8)) {
    lines.push(`  - [L${d.line} T${d.turn} ${d.status}] (${d.unaddressedEntities.join(", ") || d.cue}): ${d.sentence.slice(0, 160)}`);
  }
  const hi = report.stage1.harnessInterference;
  lines.push(
    `Harness Interference: total=${hi.summaryCounts.total} (hooks=${hi.summaryCounts.hookInjections}, errors=${hi.summaryCounts.toolErrors}, panics=${hi.summaryCounts.piNavPanics}, stacks=${hi.summaryCounts.internalStackTraces}, repeatReads=${hi.summaryCounts.repeatFileReads}, catchup=${hi.summaryCounts.headerCatchupReads})`,
  );
  for (const ev of hi.events.slice(0, 6)) {
    lines.push(`  - [L${ev.line} ${ev.kind}] ${ev.preview.slice(0, 150)}`);
  }
  const pd = report.stage1.pairedTreeDiff;
  if (pd) {
    lines.push(
      `Paired-Tree Diff: ${pd.totalFilesCompared} files compared — ${pd.identicalCount} IDENTICAL, ${pd.modifiedCount} MODIFIED, +${pd.addedCount} added, -${pd.removedCount} removed`,
    );
    for (const m of pd.modified.slice(0, 10)) {
      const syms = m.changedSymbols.length ? ` [symbols: ${m.changedSymbols.join(", ")}]` : "";
      lines.push(`  - MODIFIED ${m.path} (+${m.addedLines}/-${m.removedLines})${syms}`);
    }
  }
  const ws = report.stage1.workspaceSeamFacts;
  if (ws) {
    lines.push(
      `Workspace Seams: touched=${ws.touchedFiles.length}, orphanConfigKeys=${ws.orphanConfigKeys.length}, verifiedConfigKeys=${ws.verifiedConfigKeys.length}, untouchedSiblings=${ws.untouchedSiblings.length}`,
    );
    for (const o of ws.orphanConfigKeys) {
      lines.push(
        `  - ORPHAN CONFIG KEY: ${o.key} in ${o.configFile}:${o.line} (prodReaders=0, testOnly=[${o.testOnlyReferences.join(", ")}])`,
      );
    }
  }
  if (!report.selfEvalComplete) {
    lines.push(`Self-Eval Gate: ${report.evalStatus} (${report.selfEvalMissingReasons.join(" | ")})`);
  } else {
    lines.push(`Self-Eval Gate: COMPLETE (ledger=${report.stage3.selfEval.ledgerPath})`);
  }
  return lines.join("\n");
}

// ============================================================================
// CLI Entrypoint
// ============================================================================

export function parseCliArgs(args = process.argv.slice(2)) {
  const getFlag = (name, def = undefined) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };

  const transcriptPath = getFlag("--transcript") ?? getFlag("--session");
  const workspaceDir = getFlag("--workspace");
  const baselineWorkspaceDir = getFlag("--baseline-workspace");
  const runSocratic = args.includes("--run-socratic");
  const dryRunSocratic = args.includes("--dry-run-socratic");
  const requireSelfEval = args.includes("--require-self-eval");
  const emitJson = args.includes("--json");
  const outPath = getFlag("--out");
  const rawTimeoutMs = getFlag("--timeout-ms");
  let timeoutMs = DEFAULT_SOCRATIC_TIMEOUT_MS;
  let timeoutError = null;
  if (rawTimeoutMs !== undefined) {
    const parsedTimeout = Number(rawTimeoutMs);
    if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
      timeoutError = `Invalid --timeout-ms value: ${rawTimeoutMs}`;
    } else {
      timeoutMs = Math.floor(parsedTimeout);
    }
  }

  return {
    transcriptPath,
    workspaceDir,
    baselineWorkspaceDir,
    runSocratic,
    dryRunSocratic,
    requireSelfEval,
    emitJson,
    outPath,
    ledgerPath: getFlag("--ledger", DEFAULT_FEEDBACK_LEDGER_PATH),
    evaluatorSelfEval: getFlag("--evaluator-self-eval", ""),
    model: getFlag("--model", process.env.JEITO_EVAL_MODEL ?? ""),
    thinking: getFlag("--thinking", "high"),
    agentDir: getFlag("--agent-dir", ""),
    baseRef: getFlag("--base-ref", "HEAD"),
    timeoutMs,
    timeoutError,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cli = parseCliArgs(process.argv.slice(2));

  if (!cli.transcriptPath && !cli.workspaceDir) {
    console.error(
      [
        "Usage: whole-quality-eval.mjs [--transcript <session.jsonl>] [--workspace <dir>] [--baseline-workspace <dir>]",
        "                              [--run-socratic | --dry-run-socratic] [--require-self-eval]",
        "                              [--ledger <feedback-ledger.jsonl>] [--evaluator-self-eval <text>]",
        "                              [--model <id>] [--thinking <level>] [--agent-dir <dir>] [--out <report.json>] [--json]",
        `                              [--base-ref <ref>] [--timeout-ms <ms> (default: ${DEFAULT_SOCRATIC_TIMEOUT_MS})]`,
      ].join("\n"),
    );
    process.exit(1);
  }

  if (cli.timeoutError) {
    console.error(cli.timeoutError);
    process.exit(1);
  }

  const report = evaluateRun({
    transcriptPath: cli.transcriptPath,
    workspaceDir: cli.workspaceDir,
    baselineWorkspaceDir: cli.baselineWorkspaceDir,
    runSocratic: cli.runSocratic,
    dryRunSocratic: cli.dryRunSocratic,
    ledgerPath: cli.ledgerPath,
    evaluatorSelfEval: cli.evaluatorSelfEval,
    model: cli.model,
    thinking: cli.thinking,
    agentDir: cli.agentDir,
    baseRef: cli.baseRef,
    timeoutMs: cli.timeoutMs,
  });

  if (cli.outPath) {
    writeFileSync(resolve(cli.outPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  if (cli.emitJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanSummary(report));
  }

  if (cli.requireSelfEval && !report.selfEvalComplete) {
    process.exit(2);
  }
}
