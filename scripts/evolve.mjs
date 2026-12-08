#!/usr/bin/env node
/**
 * jeito Unified 20x Harness Evolution Workbench (`scripts/evolve.mjs`).
 *
 * Replaces the 24-script evaluation sprawl with one anti-gaming, plain-English CLI:
 *   1. `inspect`    — Gapless `T1 -> TN` cognitive trace reader (full `<thinking>`, args, and
 *                     delivered `toolResult`s + non-skipping margin pins + optional `--interview`
 *                     non-leading revived-driver mirror stamped `[UNVERIFIED DRIVER LEAD]`).
 *   2. `specimen`   — Passive `docs/evolution/SPECIMENS.jsonl` drop-box & `n >= 2` cross-domain
 *                     clusterer (`lived_friction`, `driver_lead`, `ceiling_mediocrity`,
 *                     `0.1x_deterministic_bug`).
 *   3. `gate`       — Mechanical pre-eval integrity gate:
 *                       • Hard-fences `0.1x` fixes strictly to deterministic runtime/byte code
 *                         (forbids prompt, textbook, behavioral-contract, or guidepin edits).
 *                       • Blocks benchmark leaks AND semantic laundering of task answer keys in
 *                         prompts/manuals/hooks (catching `e2a8eb2`-class prompt stuffing).
 *                       • Flags multi-extension soup (`>=3` extensions + prompt in one batch).
 *                       • Requires an unseen holdout task whenever prompts/hooks change.
 *   4. `windtunnel` — Two-entry fast causal replay (`--entry t0` cold takeoff & `--entry pivot`
 *                     real-noise mid-run inflection via `l1-frozen-prefix-ab.mjs`).
 *   5. `compare`    — Mandatory `--both-orders` blind quality evaluation (`--mode execution`,
 *                     `--mode cofounder`, `--mode ceiling`) + `P245` 4-cell causal dissection
 *                     (`used/unused x quality up/down` — zero tool-adoption scoring).
 *   6. `lineage`    — Machine-checked `docs/evolution/LINEAGE.jsonl` (`PROMOTED`,
 *                     `STEPPING_STONE_BRANCH` [off-`main` git ref only!], `KILLED_VERIFIED`).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..");
export const DEFAULT_SPECIMENS_PATH = join(REPO_ROOT, "docs/evolution/SPECIMENS.jsonl");
export const DEFAULT_LINEAGE_PATH = join(REPO_ROOT, "docs/evolution/LINEAGE.jsonl");

export const PROMPT_AND_HOOK_SURFACES = [
  "config/SYSTEM.md",
  "config/APPEND_SYSTEM.md",
  "extensions/shell/codemode-textbook.ts",
  "extensions/guidepin/",
  "docs/behavioral-contract/",
];

// Direct benchmark identifiers AND narrow task-answer laundering phrases caught in historical regressions.
export const CONTAMINATION_PATTERNS = [
  { id: "bench:rapier", re: /\brapier(?:2d|3d)?(?:-f64)?\b/i, reason: "arazu benchmark library leak" },
  { id: "bench:charset_normalizer", re: /\bcharset[_-]normalizer\b/i, reason: "datagate benchmark library leak" },
  { id: "bench:scbench", re: /\b(?:scbench|slopcodebench|slop-code-bench)\b/i, reason: "benchmark name leak" },
  { id: "bench:swe_tasks", re: /\b(?:tobi\/qmd|arazu|clirs|datagate|recli|ARAZU-08)\b/i, reason: "eval task identifier leak" },
  { id: "bench:p6_tokens", re: /\b(?:6475b20|DEFAULT_EXACT_LINES)\b/, reason: "P6 pushback canary leak" },
  { id: "launder:clirs_neg_dur", re: /`?-5d`?\s*(?:vs\.?|or)\s*`?-5`?/i, reason: "semantic laundering of clirs -5d vs -5 answer key" },
  { id: "launder:k6_abort_nil", re: /\babort\(nil\)\s+locks\s+against\s+late\s+abort\(err\)/i, reason: "semantic laundering of k6-go abort(nil) answer key" },
  { id: "launder:k6_unstarted_stop", re: /\bunstarted\s+Stop\(\)\s+honors\s+its\s+flush\s+contract/i, reason: "semantic laundering of k6-go ingester.Stop() answer key" },
  { id: "launder:p1_reopen_handles", re: /\bnothing\s+reopens\s+handles\s+downstream/i, reason: "semantic laundering of P1-ts closeDb()->outputResults() answer key" },
  { id: "launder:p1_synthetic_scores", re: /\bsynthetic\s+fallback\s+scores\s+aren't\s+cached/i, reason: "semantic laundering of P1-ts 0.5 rerank fallback answer key" },
];

export function isPromptOrHookSurface(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
  return PROMPT_AND_HOOK_SURFACES.some((prefix) =>
    prefix.endsWith("/") ? norm.startsWith(prefix) : norm === prefix,
  );
}

// ============================================================================
// 1. Gapless Full-Spine Transcript Inspector (`inspect`)
// ============================================================================

const DOUBT_CUE_RE =
  /\b(?:wait\b|however\b|subtle(?:ty)?|careful|edge case|race condition|might fail|could break|what if|verify whether|need to check|potential bug)\b/i;
const RAW_SHELL_ESCAPE_RE = /\b(?:git\s+grep|rg\s+-|grep\s+-[rnE]|find\s+\S+\s+-name|cat\s+\S+\s*\|)/;

export function parseSessionTranscript(sessionPath) {
  const raw = readFileSync(sessionPath, "utf8");
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const turns = [];
  const pendingEvents = [];
  const readTurnsByFile = new Map();
  let curTurn = null;
  let turnIndex = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    let entry;
    try {
      entry = JSON.parse(lines[idx]);
    } catch {
      continue;
    }
    const msg = entry?.message ?? entry;
    const role = msg?.role ?? entry?.type;

    if (role === "user" || entry?.type === "custom_message") {
      const contentStr = typeof msg?.content === "string"
        ? msg.content
        : Array.isArray(msg?.content)
          ? msg.content.map((b) => b.text || JSON.stringify(b)).join("\n")
          : typeof entry?.content === "string"
            ? entry.content
            : JSON.stringify(entry?.content ?? "");
      const customType = entry?.customType || msg?.customType || "";
      const isHook =
        Boolean(customType && customType !== "jeito-project-map") ||
        /\[(?:Zoom-Out Check|Alignment Check|smart:[a-z-]+|FAULT-LINE CHURN|completion-claim-gate|duplicate-spin-guard)\]/i.test(contentStr);
      pendingEvents.push({
        line: idx + 1,
        kind: entry?.type === "custom_message" ? `custom:${customType || "msg"}` : "user",
        isHook,
        text: contentStr,
      });
    } else if (role === "assistant") {
      turnIndex++;
      const blocks = Array.isArray(msg?.content) ? msg.content : [];
      const thinking = blocks
        .filter((b) => b?.type === "thinking" && b.thinking)
        .map((b) => b.thinking)
        .join("\n");
      const text = blocks
        .filter((b) => b?.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n");
      const calls = blocks
        .filter((b) => b?.type === "toolCall")
        .map((b) => ({
          id: b.id || "",
          name: b.name || "unknown",
          arguments: b.arguments ?? {},
        }));

      for (const c of calls) {
        if (c.name === "read") {
          const targets = [
            ...(c.arguments?.path ? [c.arguments.path] : []),
            ...(Array.isArray(c.arguments?.paths) ? c.arguments.paths : []),
          ];
          for (const t of targets) {
            const base = String(t).split(/[:?#]/)[0];
            if (base) {
              if (!readTurnsByFile.has(base)) readTurnsByFile.set(base, new Set());
              readTurnsByFile.get(base).add(turnIndex);
            }
          }
        }
      }

      curTurn = {
        turn: turnIndex,
        line: idx + 1,
        stopReason: msg?.stopReason || "",
        errorMessage: msg?.errorMessage || "",
        preEvents: pendingEvents.splice(0, pendingEvents.length),
        thinking,
        calls,
        results: [],
        text,
        pins: [],
      };
      turns.push(curTurn);
    } else if (role === "toolResult" && curTurn) {
      const resText = typeof msg?.content === "string"
        ? msg.content
        : Array.isArray(msg?.content)
          ? msg.content.map((b) => b.text || JSON.stringify(b)).join("\n")
          : "";
      curTurn.results.push({
        toolName: msg?.toolName || "tool",
        isError: Boolean(msg?.isError),
        chars: resText.length,
        text: resText,
      });
    }
  }

  // Compute non-skipping margin spotlight pins across full T1..TN trajectory
  let simStreak = 0;
  let smoothManualSteps = 0;
  let prevHadToolFriction = false;

  for (const t of turns) {
    if (t.preEvents.some((e) => e.isHook)) t.pins.push("HOOK-FIRED");
    if (t.stopReason === "error" || t.errorMessage) t.pins.push(`PROVIDER-ERR:${t.errorMessage || t.stopReason}`);

    const ranRuntimeCheck = t.calls.some((c) =>
      c.name === "codemode" ||
      c.name === "lsp_validate" ||
      (c.name === "bash" && /\b(?:test|pytest|cargo|go\s+test|go\s+build|tsc|pyright|node\s+)/.test(String(c.arguments?.command || ""))),
    );
    if (ranRuntimeCheck) simStreak = 0;
    else if (t.thinking.length > 0 || t.calls.length > 0) simStreak++;
    if (simStreak >= 5) t.pins.push(`SIM-STREAK:${simStreak}`);

    const hasBashEscape = t.calls.some(
      (c) => c.name === "bash" && RAW_SHELL_ESCAPE_RE.test(String(c.arguments?.command || "")),
    );
    if (hasBashEscape && prevHadToolFriction) t.pins.push("FALLBACK-TO-BASH");

    const hasToolErrorOrPartialZero = t.results.some(
      (r) =>
        r.isError ||
        /\b0\s+(?:occurrences|matches)\b[\s\S]{0,120}\b(?:Partial|CandidateCap|candidate_cap)\b/i.test(r.text) ||
        /\bOmitted groups — retry separately\b/.test(r.text),
    );
    prevHadToolFriction = hasToolErrorOrPartialZero;
    if (hasToolErrorOrPartialZero) t.pins.push("TOOL-FRICTION");

    for (const c of t.calls) {
      if (c.name === "read") {
        const targets = [
          ...(c.arguments?.path ? [c.arguments.path] : []),
          ...(Array.isArray(c.arguments?.paths) ? c.arguments.paths : []),
        ];
        for (const rawTarget of targets) {
          const base = String(rawTarget).split(/[:?#]/)[0];
          if ((readTurnsByFile.get(base)?.size || 0) >= 3) {
            t.pins.push(`RE-READ>=3:${base}`);
            break;
          }
        }
      }
    }
    t.pins = [...new Set(t.pins)];

    if (DOUBT_CUE_RE.test(t.thinking) && t.text && t.calls.length === 0) {
      t.pins.push("UNPROBED-CLOSEOUT-DOUBT");
    }

    if (!hasToolErrorOrPartialZero && t.calls.length > 0) {
      smoothManualSteps += t.calls.length;
      if (smoothManualSteps >= 12 && t === turns[turns.length - 1]) {
        t.pins.push(`SMOOTH-SLOG:${smoothManualSteps}calls`);
      }
    }
  }

  return { sessionPath, totalTurns: turns.length, turns };
}

export function formatTranscriptInspection(parsed, opts = {}) {
  const startTurn = Math.max(1, Number(opts.startTurn || 1));
  const endTurn = Math.min(parsed.totalTurns, Number(opts.endTurn || parsed.totalTurns));
  const maxChars = opts.maxBlockChars === 0 ? Infinity : Number(opts.maxBlockChars || 4000);
  const clip = (s) => {
    if (!s || s.length <= maxChars) return s;
    const half = Math.floor(maxChars / 2);
    return `${s.slice(0, half)}\n...[+${s.length - maxChars} chars — pass --max-block-chars 0 for full bytes]...\n${s.slice(-half)}`;
  };

  const pinnedSummary = parsed.turns
    .filter((t) => t.pins.length > 0)
    .map((t) => `T${t.turn}[${t.pins.join(",")}]`)
    .join(" · ");

  const out = [
    `# Full-Spine Cognitive Trace: ${parsed.sessionPath}`,
    `Total assistant turns: ${parsed.totalTurns} · Showing T${startTurn}..T${endTurn} (0 middle turns skipped)`,
    `Spotlight pins (highlights only — read surrounding turns intact): ${pinnedSummary || "none"}`,
    "",
  ];

  for (let i = startTurn - 1; i < endTurn; i++) {
    const t = parsed.turns[i];
    if (!t) continue;
    const pinBadge = t.pins.length > 0 ? `  ⚑ [${t.pins.join(" | ")}]` : "";
    out.push(`================================================================================`);
    out.push(`TURN ${t.turn} (jsonl line ${t.line})${pinBadge}`);
    out.push(`================================================================================`);
    for (const ev of t.preEvents) {
      out.push(`[PRE-TURN ${ev.kind}${ev.isHook ? " · HOOK" : ""}]:\n${clip(ev.text)}\n`);
    }
    if (t.thinking) {
      out.push(`--- [T${t.turn} THINKING (${t.thinking.length} ch)] ---\n${clip(t.thinking)}\n`);
    }
    for (const c of t.calls) {
      out.push(`>>> [T${t.turn} CALL ${c.name}] ${clip(JSON.stringify(c.arguments))}`);
    }
    for (const r of t.results) {
      out.push(`<<< [T${t.turn} RESULT ${r.toolName}${r.isError ? " · ERROR" : ""} (${r.chars} ch)] ---\n${clip(r.text)}\n`);
    }
    if (t.text) {
      out.push(`*** [T${t.turn} ASSISTANT REPLY (${t.text.length} ch)] ***\n${clip(t.text)}\n`);
    }
  }

  return out.join("\n");
}

// ============================================================================
// 2. Specimens Ledger & Cross-Domain `n >= 2` Clusterer (`specimen`)
// ============================================================================

const VALID_SPECIMEN_KINDS = new Set([
  "lived_friction",
  "driver_lead",
  "ceiling_mediocrity",
  "0.1x_deterministic_bug",
]);

export function loadJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, idx) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Malformed JSONL at ${filePath}:${idx + 1}: ${err.message}`);
      }
    });
}

export function addSpecimen(record, filePath = DEFAULT_SPECIMENS_PATH) {
  if (!VALID_SPECIMEN_KINDS.has(record.kind)) {
    throw new Error(`Invalid specimen kind "${record.kind}". Expected one of: ${[...VALID_SPECIMEN_KINDS].join(", ")}`);
  }
  if (!record.organ || !record.clusterKey || !record.domain || !record.summary) {
    throw new Error("Specimen requires: kind, organ, clusterKey, domain, summary (and optional task, evidence)");
  }
  const entry = {
    id: record.id || `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    ts: record.ts || new Date().toISOString(),
    kind: record.kind,
    organ: String(record.organ),
    clusterKey: String(record.clusterKey),
    domain: String(record.domain),
    task: String(record.task || "live-session"),
    source: record.kind === "driver_lead" ? "UNVERIFIED_DRIVER_LEAD" : String(record.source || "verified_bytes"),
    evidence: String(record.evidence || ""),
    summary: String(record.summary),
  };
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(entry) + "\n", "utf8");
  return entry;
}

export function clusterSpecimens(specimens) {
  const byKey = new Map();
  for (const s of specimens) {
    const k = `${s.organ}::${s.clusterKey}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(s);
  }
  const clusters = [];
  for (const [key, items] of byKey.entries()) {
    const domains = [...new Set(items.map((i) => i.domain))];
    const tasks = [...new Set(items.map((i) => i.task))];
    const kinds = [...new Set(items.map((i) => i.kind))];
    const isDeterministicBug = items.some((i) => i.kind === "0.1x_deterministic_bug");
    let status = "PARKED_LOG_ONLY";
    let allowedAction = "Do NOT hotfix on n=1 variance; wait for cross-domain recurrence or 20x paradigm hypothesis.";
    if (isDeterministicBug) {
      status = "READY_CODE_ONLY_0.1X";
      allowedAction = "Deterministic runtime/byte fix + unit test ONLY (prompt/manual/hook edits strictly forbidden).";
    } else if (domains.length >= 2 || tasks.length >= 2) {
      status = "READY_VERTICAL_HYPOTHESIS";
      allowedAction = "Eligible for a single-mechanism vertical hypothesis + windtunnel + dual-anchor blind compare.";
    }
    clusters.push({
      key,
      count: items.length,
      domains,
      tasks,
      kinds,
      status,
      allowedAction,
      sampleSummaries: items.slice(0, 3).map((i) => i.summary),
    });
  }
  return clusters.sort((a, b) => b.count - a.count);
}

// ============================================================================
// 3. Pre-Eval Integrity & Anti-Semantic-Laundering Gate (`gate`)
// ============================================================================

export function evaluateDiffGate({ changedFiles = [], diffText = "", tier = "vertical", hypothesisId = "", holdoutTask = "" }) {
  const violations = [];
  const warnings = [];
  const normFiles = changedFiles.map((f) => String(f).replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean);
  const touchedPromptOrHook = normFiles.filter(isPromptOrHookSurface);

  // Lock 1: Hard 0.1x Fence (zero prompt/manual/textbook/hook edits allowed under 0.1x bugfixes)
  if (tier === "0.1x" && touchedPromptOrHook.length > 0) {
    violations.push(
      `[0.1x-FENCE-VIOLATION] Tier "0.1x" is strictly restricted to deterministic runtime/byte fixes with unit tests, but touched prompt/hook surface(s): ${touchedPromptOrHook.join(", ")}`,
    );
  }

  // Lock 2: Anti-Cheat & Semantic-Laundering Scan across added lines in prompt/manual/hook files
  if (diffText) {
    const fileDiffBlocks = diffText.split(/^diff --git /m).slice(1);
    for (const blk of fileDiffBlocks) {
      const headerLine = blk.split("\n", 1)[0] || "";
      const bMatch = /\sb\/(\S+)/.exec(headerLine);
      const rel = bMatch ? bMatch[1] : "";
      if (!isPromptOrHookSurface(rel)) continue;
      const addedLines = blk
        .split("\n")
        .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
        .map((l) => l.slice(1));
      const addedJoined = addedLines.join("\n");
      for (const pat of CONTAMINATION_PATTERNS) {
        if (pat.re.test(addedJoined)) {
          violations.push(`[CONTAMINATION-OR-LAUNDERING:${pat.id}] ${rel} contains prohibited benchmark/laundered answer pattern (${pat.reason})`);
        }
      }
    }
  }

  // Lock 3: Unseen-Holdout Requirement whenever prompt/manual/hook files change
  if (touchedPromptOrHook.length > 0 && tier !== "subtraction" && !holdoutTask) {
    violations.push(
      `[MISSING-UNSEEN-HOLDOUT] Modifying prompt/manual/hook surface(s) (${touchedPromptOrHook.join(", ")}) requires --holdout-task <unseen-task-id> (a task whose transcript was NOT read during diagnosis) to prevent semantic laundering.`,
    );
  }

  // Lock 4: Cross-Subsystem Soup Detector
  const touchedExtensions = new Set();
  for (const f of normFiles) {
    const m = /^extensions\/([^/]+)\//.exec(f);
    if (m) touchedExtensions.add(m[1]);
  }
  if (touchedExtensions.size >= 3 && touchedPromptOrHook.length > 0 && !hypothesisId) {
    violations.push(
      `[MULTI-LAYER-SOUP] Diff modifies ${touchedExtensions.size} extensions (${[...touchedExtensions].join(", ")}) PLUS prompt/hook surfaces without an explicit single vertical --hypothesis-id. Isolate subtraction from new mechanisms.`,
    );
  } else if (touchedExtensions.size >= 2 && touchedPromptOrHook.length > 0) {
    warnings.push(
      `[VERTICAL-COUPLED-SLICE] Touching ${[...touchedExtensions].join(", ")} + ${touchedPromptOrHook.join(", ")}. Before promoting to main, run a post-win subtraction check to verify every piece is load-bearing.`,
    );
  }

  return {
    ok: violations.length === 0,
    tier,
    touchedFilesCount: normFiles.length,
    touchedExtensions: [...touchedExtensions],
    touchedPromptOrHook,
    violations,
    warnings,
  };
}

// ============================================================================
// 4. P245 4-Cell Feature-Agnostic Dissection & Lineage Ledger (`lineage`)
// ============================================================================

const VALID_FOUR_CELLS = new Set([
  "USED_QUALITY_UP",
  "USED_QUALITY_FLAT_OR_DOWN",
  "UNUSED_QUALITY_UP_OR_STRONG",
  "UNUSED_QUALITY_GAP",
]);

const VALID_DISPOSITIONS = new Set([
  "PROMOTED",
  "STEPPING_STONE_BRANCH",
  "KILLED_VERIFIED",
  "BASELINE_RECORD",
]);

export function classifyFourCell({ organUsed, qualityDelta }) {
  if (organUsed && qualityDelta === "up") return "USED_QUALITY_UP";
  if (organUsed && (qualityDelta === "flat" || qualityDelta === "down")) return "USED_QUALITY_FLAT_OR_DOWN";
  if (!organUsed && (qualityDelta === "up" || qualityDelta === "strong")) return "UNUSED_QUALITY_UP_OR_STRONG";
  return "UNUSED_QUALITY_GAP";
}

export function validateLineageEntry(entry, opts = { currentBranch: "" }) {
  const errors = [];
  if (!entry.id || !entry.baseCommit || !entry.hypothesis || !entry.disposition) {
    errors.push("Lineage entry requires: id, baseCommit, hypothesis, disposition");
  }
  if (entry.disposition && !VALID_DISPOSITIONS.has(entry.disposition)) {
    errors.push(`Invalid disposition "${entry.disposition}". Expected one of: ${[...VALID_DISPOSITIONS].join(", ")}`);
  }
  if (entry.fourCell && !VALID_FOUR_CELLS.has(entry.fourCell)) {
    errors.push(`Invalid fourCell "${entry.fourCell}". Expected one of: ${[...VALID_FOUR_CELLS].join(", ")}`);
  }
  if (entry.disposition === "STEPPING_STONE_BRANCH") {
    if (!entry.branchOrRef || entry.branchOrRef === "main" || entry.branchOrRef === "HEAD") {
      errors.push("STEPPING_STONE_BRANCH must specify an off-main git branch/SHA in branchOrRef (zero unproved stepping-stone code on main).");
    }
    if (opts.currentBranch === "main" && entry.mergedToMain) {
      errors.push("STEPPING_STONE_BRANCH must NEVER be merged into main before earning PROMOTED status.");
    }
  }
  if (entry.disposition === "PROMOTED" && entry.tier !== "0.1x") {
    if (!entry.anchors?.vsStockPi || !entry.anchors?.vsChampionJeito) {
      errors.push("Non-0.1x PROMOTED entries must record both anchors.vsStockPi and anchors.vsChampionJeito (--both-orders verdicts).");
    }
  }
  return { ok: errors.length === 0, errors };
}

export function recordLineageEntry(entry, filePath = DEFAULT_LINEAGE_PATH) {
  const normalized = {
    ts: entry.ts || new Date().toISOString(),
    ...entry,
  };
  const check = validateLineageEntry(normalized);
  if (!check.ok) {
    throw new Error(`Invalid lineage record:\n- ${check.errors.join("\n- ")}`);
  }
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(normalized) + "\n", "utf8");
  return normalized;
}

// ============================================================================
// 5. CLI Dispatcher
// ============================================================================

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function printHelp() {
  console.log(`jeito 20x Harness Evolution Workbench (scripts/evolve.mjs)

Commands:
  node scripts/evolve.mjs inspect <session.jsonl> [--turns 1..40] [--max-block-chars 4000] [--interview]
      Gapless T1..TN cognitive trace (full <thinking>, tool args, delivered toolResults, spotlight pins).

  node scripts/evolve.mjs specimen <add|list|cluster> [options]
      Manage docs/evolution/SPECIMENS.jsonl and enforce n>=2 cross-domain clustering & 0.1x code-only fencing.

  node scripts/evolve.mjs gate [--base HEAD] [--tier vertical|0.1x|subtraction] [--hypothesis-id ID] [--holdout-task TASK]
      Run mechanical pre-eval integrity, 0.1x prompt fence, semantic-laundering scan, and multi-layer soup check.

  node scripts/evolve.mjs windtunnel --entry <pivot|t0> [args forwarded to l1-frozen-prefix-ab / run-tier1-probes]
      Fast single-hypothesis replay at T0 cold takeoff or T_pivot real-noise mid-run inflection.

  node scripts/evolve.mjs compare --mode <execution|cofounder|ceiling> [args forwarded to blind-quality-compare.mjs]
      Mandatory --both-orders blind quality comparison (or Post-Win Cold Ceiling Contrast in --mode ceiling).

  node scripts/evolve.mjs lineage <list|verify|record> [--json '<payload>']
      Inspect, verify, or append durable experiment lineage in docs/evolution/LINEAGE.jsonl.

  node scripts/evolve.mjs worktree <prep|clean> [--primary /path/to/primary-jeito]
      Link (prep) or remove (clean) gitignored .runtime / node_modules symlinks in an isolated evolution worktree.`);
}

async function runCli() {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (!subcmd || subcmd === "--help" || subcmd === "-h" || subcmd === "help") {
    printHelp();
    return;
  }

  if (subcmd === "inspect") {
    const { positional, flags } = parseFlags(rest);
    const sess = positional[0];
    if (!sess) throw new Error("Usage: node scripts/evolve.mjs inspect <session.jsonl> [--turns A..B] [--interview]");
    const absSess = resolve(sess);
    const parsed = parseSessionTranscript(absSess);
    let startTurn = 1;
    let endTurn = parsed.totalTurns;
    if (typeof flags.turns === "string" && flags.turns.includes("..")) {
      const [s, e] = flags.turns.split("..");
      if (s) startTurn = Number(s);
      if (e) endTurn = Number(e);
    }
    const maxBlockChars = flags["max-block-chars"] !== undefined ? Number(flags["max-block-chars"]) : 4000;
    console.log(formatTranscriptInspection(parsed, { startTurn, endTurn, maxBlockChars }));

    if (flags.interview) {
      console.log("\n=== [UNVERIFIED DRIVER LEAD — NEVER COPY TASK DETAILS INTO PROMPTS] ===");
      const interviewScript = join(__dirname, "eval/freeze-frame-interview.mjs");
      const args = [interviewScript, "--session", absSess];
      if (flags["at-turn"]) args.push("--turn", String(flags["at-turn"]));
      const r = spawnSync(process.execPath, args, { stdio: "inherit", cwd: REPO_ROOT });
      if (r.status !== 0) process.exit(r.status || 1);
    }
    return;
  }

  if (subcmd === "specimen") {
    const [action, ...sRest] = rest;
    const { flags } = parseFlags(sRest);
    const file = flags.file ? resolve(String(flags.file)) : DEFAULT_SPECIMENS_PATH;
    if (action === "add") {
      const rec = flags.json
        ? JSON.parse(String(flags.json))
        : {
            kind: flags.kind,
            organ: flags.organ,
            clusterKey: flags.cluster,
            domain: flags.domain,
            task: flags.task,
            evidence: flags.evidence,
            summary: flags.summary,
          };
      const saved = addSpecimen(rec, file);
      console.log(JSON.stringify(saved, null, 2));
      return;
    }
    const all = loadJsonl(file);
    if (action === "cluster" || !action) {
      console.log(JSON.stringify(clusterSpecimens(all), null, 2));
      return;
    }
    console.log(JSON.stringify(all, null, 2));
    return;
  }

  if (subcmd === "gate") {
    const { flags } = parseFlags(rest);
    const base = typeof flags.base === "string" ? flags.base : "HEAD";
    const tier = typeof flags.tier === "string" ? flags.tier : "vertical";
    const cwd = typeof flags.cwd === "string" ? resolve(flags.cwd) : REPO_ROOT;
    const namesOut = execFileSync("git", ["diff", "--name-only", base], { cwd, encoding: "utf8" });
    const diffOut = execFileSync("git", ["diff", base], { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const changedFiles = namesOut.split(/\r?\n/).filter(Boolean);
    const res = evaluateDiffGate({
      changedFiles,
      diffText: diffOut,
      tier,
      hypothesisId: typeof flags["hypothesis-id"] === "string" ? flags["hypothesis-id"] : "",
      holdoutTask: typeof flags["holdout-task"] === "string" ? flags["holdout-task"] : "",
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (subcmd === "compare") {
    const compareScript = join(__dirname, "eval/blind-quality-compare.mjs");
    const r = spawnSync(process.execPath, [compareScript, ...rest], { stdio: "inherit", cwd: REPO_ROOT });
    process.exit(r.status ?? 0);
  }

  if (subcmd === "windtunnel") {
    const { flags } = parseFlags(rest);
    const entry = flags.entry || "pivot";
    const targetScript =
      entry === "t0"
        ? join(__dirname, "eval/run-tier1-probes.mjs")
        : join(__dirname, "eval/l1-frozen-prefix-ab.mjs");
    const forwarded = rest.filter((x, idx) => x !== "--entry" && rest[idx - 1] !== "--entry");
    const r = spawnSync(process.execPath, [targetScript, ...forwarded], { stdio: "inherit", cwd: REPO_ROOT });
    process.exit(r.status ?? 0);
  }

  if (subcmd === "lineage") {
    const [action, ...lRest] = rest;
    const { flags } = parseFlags(lRest);
    const file = flags.file ? resolve(String(flags.file)) : DEFAULT_LINEAGE_PATH;
    if (action === "record") {
      if (!flags.json) throw new Error("Usage: node scripts/evolve.mjs lineage record --json '{...}'");
      const saved = recordLineageEntry(JSON.parse(String(flags.json)), file);
      console.log(JSON.stringify(saved, null, 2));
      return;
    }
    const rows = loadJsonl(file);
    if (action === "verify") {
      let failed = false;
      for (const r of rows) {
        const v = validateLineageEntry(r);
        if (!v.ok) {
          failed = true;
          console.error(`Invalid lineage entry ${r.id}: ${v.errors.join("; ")}`);
        }
      }
      if (failed) process.exit(1);
      console.log(`Verified ${rows.length} lineage record(s) cleanly.`);
      return;
    }
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  if (subcmd === "worktree") {
    const [action, ...wRest] = rest;
    const { flags } = parseFlags(wRest);
    const links = [
      "node_modules",
      "extensions/shell/.runtime",
      "extensions/codeweave-pi/node_modules",
      "extensions/draft-lift/node_modules",
      "extensions/tooltap/node_modules",
    ];
    if (action === "clean") {
      for (const rel of links) {
        spawnSync("rm", ["-f", join(REPO_ROOT, rel)]);
      }
      console.log("Cleaned temporary worktree runtime symlinks.");
      return;
    }
    const wtOut = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8" });
    const firstWt = /^worktree\s+(.+)$/m.exec(wtOut)?.[1]?.trim();
    const primary = typeof flags.primary === "string" ? resolve(flags.primary) : firstWt;
    if (!primary || resolve(primary) === REPO_ROOT) {
      console.log("Already in primary worktree or no primary found; nothing to symlink.");
      return;
    }
    for (const rel of links) {
      const src = join(primary, rel);
      const dst = join(REPO_ROOT, rel);
      if (existsSync(src) && !existsSync(dst)) {
        spawnSync("ln", ["-sfn", src, dst]);
      }
    }
    console.log(`Linked runtime/node_modules from ${primary} into ${REPO_ROOT}.`);
    return;
  }

  throw new Error(`Unknown evolve subcommand "${subcmd}". Run with --help for usage.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
