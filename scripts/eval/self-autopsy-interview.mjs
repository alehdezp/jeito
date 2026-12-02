#!/usr/bin/env node
// Two-Stage Honest Agent Self-Evaluation ("Self-Autopsy") Harness
// Implements v8 §4.3:
//   - Zero source `.jsonl` mutation (all interviews run on disposable temp forks with read-only tool stopper).
//   - Automated Friction Coordinate detection across transcripts:
//       (1) bash cat/grep/sed/awk/head/tail escapes
//       (2) >=15 re-typed lines across codemode/bash/subagent calls
//       (3) tool errors / non-zero exits
//       (4) oversized (>12 KB) unused dumps
//       (5) 0 calls to domain-matched organs (.tsx -> lsp_validate, >=30 .md -> docs_search, >=2 subagents -> @ping/{{@sa:...}})
//   - Stage 1: Mid-Run Freeze-Frame Forks at detected Friction Coordinates (neutral, non-leading).
//   - Stage 2: 2-Turn Anti-Sycophancy Post-Run Resume on the SAME disposable fork:
//       Turn 1 (Unprimed) -> 6-Stage Zero-Adoption Funnel mapping (S1..S6)
//       Turn 2 (Counterfactual Byte Challenge) -> exact turn telemetry challenge separating (a)-(d).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_FREEZE_FRAME_PROMPT,
  buildInterviewPiArgs,
  inferModelFromTranscriptLines,
  resolveInterviewAgentDir,
  runFreezeFrameInterview,
  sliceTranscriptToTurn,
  writeInterviewStopperExtension,
} from "./freeze-frame-interview.mjs";
import { resolvePiBinary } from "./lens4-true-ablation.mjs";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO_ROOT = resolve(__dirname, "../..");

export const ZERO_ADOPTION_FUNNEL_STAGES = Object.freeze([
  { id: "S1_UNAWARE", label: "Unaware — did not know the tool, flag, or syntax existed" },
  { id: "S2_NO_TRIGGER", label: "No Turn-T Trigger — knew it existed, did not recognize the moment" },
  { id: "S3_PERCEIVED_RISK_OR_COST", label: "Perceived Risk/Cost — feared syntax error, latency, or unpredictable output" },
  { id: "S4_INVOCATION_FRICTION", label: "Invocation Friction — argument shape or syntax felt clunky" },
  { id: "S5_OUTPUT_DEFECT", label: "Output Defect — called it, but output was noisy, truncated, or lacked edit authority" },
  { id: "S6_GENUINE_INFERIORITY", label: "Genuine Inferiority — chosen alternative was genuinely better for this sub-goal" },
]);

export const ROOT_CAUSE_BUCKETS = Object.freeze([
  { id: "missing_capability", label: "(a) missing capability" },
  { id: "missing_turn_trigger", label: "(b) missing Turn-T trigger" },
  { id: "noisy_or_incomplete_output", label: "(c) noisy or incomplete output" },
  { id: "genuine_inferiority", label: "(d) genuine inferiority" },
]);

const BASH_ESCAPE_RE = /(?:^|[;&|\n]\s*)(?:cat|head|tail|nl|bat|grep|egrep|fgrep|rg|sed|awk)\b/i;
const RETYPED_LINE_THRESHOLD = 15;
const OVERSIZED_DUMP_BYTES = 12 * 1024;

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function extractToolCallsFromAssistantMessage(msg) {
  const calls = [];
  const content = msg?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "toolCall" || block.type === "tool_use") {
        calls.push({
          id: block.id ?? "",
          name: String(block.name ?? ""),
          arguments: block.arguments ?? block.input ?? {},
        });
      }
    }
  }
  if (Array.isArray(msg?.toolCalls)) {
    for (const tc of msg.toolCalls) {
      calls.push({
        id: tc.id ?? "",
        name: String(tc.name ?? ""),
        arguments: tc.arguments ?? tc.input ?? {},
      });
    }
  }
  return calls;
}

function normalizedNonTrivialLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 6);
}

function countSharedLines(prevLinesSet, curLines) {
  let shared = 0;
  for (const line of curLines) {
    if (prevLinesSet.has(line)) shared++;
  }
  return shared;
}

function extractSalientTokens(text, limit = 12) {
  const freq = new Map();
  const matches = String(text ?? "").match(/\b[A-Za-z_][A-Za-z0-9_]{5,36}\b/g) ?? [];
  const stop = new Set(["return", "export", "import", "const", "function", "string", "number", "boolean", "object", "undefined", "default", "module", "require", "console", "result", "status", "length", "stdout", "stderr"]);
  for (const m of matches) {
    if (stop.has(m.toLowerCase())) continue;
    freq.set(m, (freq.get(m) ?? 0) + 1);
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([tok]) => tok);
}

/**
 * Parse a Pi `.jsonl` session transcript (read-only) and detect all concrete Friction Coordinates.
 */
export function detectFrictionCoordinates(jsonlPath) {
  const absPath = resolve(jsonlPath);
  if (!existsSync(absPath)) throw new Error(`Session not found: ${absPath}`);
  const rawLines = readFileSync(absPath, "utf8").split(/\r?\n/).filter(Boolean);

  const coordinates = [];
  const callsById = new Map();
  const seenToolNames = new Set();
  const priorCodePayloads = []; // { turn, toolName, lineSet }
  const oversizedDumps = []; // { turn, entryIndex, toolName, bytes, tokens }
  const assistantTextsByTurn = [];

  let assistantTurn = 0;
  let editedTsxOrTs = false;
  let sawLargeMdListing = false;
  let subagentCallCount = 0;
  let usedPingOrTemplatePipe = false;
  let testFailureCount = 0;
  let usedProbeOrVerify = false;

  for (let i = 0; i < rawLines.length; i++) {
    let entry;
    try {
      entry = JSON.parse(rawLines[i]);
    } catch {
      continue;
    }
    const msg = entry?.message ?? entry;
    if (!msg || typeof msg !== "object") continue;

    if (msg.role === "assistant") {
      assistantTurn++;
      const text = extractTextFromContent(msg.content);
      const calls = extractToolCallsFromAssistantMessage(msg);
      assistantTextsByTurn.push({
        turn: assistantTurn,
        combined: `${text}\n${calls.map((c) => JSON.stringify(c.arguments ?? {})).join("\n")}`,
      });

      for (const call of calls) {
        const name = call.name;
        const args = (call.arguments && typeof call.arguments === "object" ? call.arguments : {});
        seenToolNames.add(name);
        if (call.id) callsById.set(call.id, { turn: assistantTurn, entryIndex: i, name, args });

        // 1. Bash cat/grep/sed/awk/head/tail escape
        if (name === "bash" && typeof args.command === "string") {
          const cmd = args.command.trim();
          if (BASH_ESCAPE_RE.test(cmd)) {
            coordinates.push({
              kind: "bash_escape",
              turn: assistantTurn,
              entryIndex: i,
              toolName: "bash",
              severity: "high",
              evidence: cmd.slice(0, 180),
              suggestedOrgan: /\b(?:grep|rg|egrep|fgrep)\b/i.test(cmd)
                ? "read({ path, grep, context: 3 }) or grep"
                : /\bsed\s+-i\b/i.test(cmd)
                  ? "edit (REPLACE MATCH:)"
                  : "read({ path })",
            });
          }
        }

        // 2. Re-typed >=15 lines across codemode / bash / subagent
        let payloadText = "";
        if (name === "codemode" && typeof args.code === "string") {
          payloadText = args.code;
          if (/\b(?:probe|verify)\s*(?:\(|\.)/.test(payloadText)) usedProbeOrVerify = true;
          if (/\{\{@[a-z]+:/.test(payloadText)) usedPingOrTemplatePipe = true;
        } else if (name === "bash" && typeof args.command === "string") {
          payloadText = args.command;
        } else if (name === "subagent" || name === "mcp__t3-code__delegate_task") {
          subagentCallCount++;
          payloadText = String(args.task ?? args.prompt ?? "");
          if (/^\s*@ping\b/i.test(payloadText) || /\{\{@[a-z]+:/.test(payloadText) || /JEITO_ATTACH:/i.test(payloadText)) {
            usedPingOrTemplatePipe = true;
          }
        }
        if (payloadText) {
          const curLines = normalizedNonTrivialLines(payloadText);
          if (curLines.length >= RETYPED_LINE_THRESHOLD && !/^\s*(?:\/\/|#)\s*@patch\b/.test(payloadText)) {
            let bestShared = 0;
            let bestPriorTurn = -1;
            for (const prev of priorCodePayloads) {
              if (prev.toolName !== name) continue;
              const shared = countSharedLines(prev.lineSet, curLines);
              if (shared > bestShared) {
                bestShared = shared;
                bestPriorTurn = prev.turn;
              }
            }
            if (bestShared >= RETYPED_LINE_THRESHOLD) {
              coordinates.push({
                kind: "retyped_lines",
                turn: assistantTurn,
                entryIndex: i,
                toolName: name,
                severity: "high",
                sharedLines: bestShared,
                priorTurn: bestPriorTurn,
                evidence: `Turn ${assistantTurn} re-typed ${bestShared} lines already sent in Turn ${bestPriorTurn} (${name})`,
                suggestedOrgan: name === "codemode"
                  ? "// @patch cm-N:A..B + REPLACE MATCH:"
                  : name === "bash"
                    ? "# @patch sh-N:A..B"
                    : "{{@prompt:last}} / {{@sa:<slug>}}",
              });
            }
          }
          if (curLines.length >= 10) {
            priorCodePayloads.push({ turn: assistantTurn, toolName: name, lineSet: new Set(curLines) });
          }
        }

        // Domain signals for skipped-organ checks
        if (name === "edit" || name === "write") {
          const rawInput = `${String(args.path ?? "")}\n${String(args.input ?? "")}`;
          if (/\.(?:tsx|ts|mts|cts)\b/i.test(rawInput)) editedTsxOrTs = true;
        }
      }
      continue;
    }

    if (msg.role === "toolResult") {
      const toolName = String(msg.toolName ?? "");
      const resText = extractTextFromContent(msg.content);
      const byteLen = Buffer.byteLength(resText, "utf8");
      const matchedCall = msg.toolCallId ? callsById.get(msg.toolCallId) : undefined;
      const turnForResult = matchedCall?.turn ?? assistantTurn;

      // 3. Tool error / non-zero exit
      const hasNonZeroExit = toolName === "bash" && /\bexit(?:ed with)?\s+code\s+[1-9]\d*\b/i.test(resText);
      if (msg.isError === true || hasNonZeroExit) {
        if (toolName === "bash" && /\b(?:test|vitest|jest|pytest|mocha)\b/i.test(String(matchedCall?.args?.command ?? resText))) {
          testFailureCount++;
        }
        coordinates.push({
          kind: "tool_error",
          turn: turnForResult,
          entryIndex: i,
          toolName: toolName || matchedCall?.name || "tool",
          severity: "medium",
          evidence: resText.replace(/\s+/g, " ").trim().slice(0, 180) || "isError: true",
          suggestedOrgan: "check schema/input contract or 1-strike runtime probe",
        });
      }

      // 4. Candidate oversized (>12 KB) dump (checked for downstream use after scan)
      if (byteLen > OVERSIZED_DUMP_BYTES && !msg.isError) {
        oversizedDumps.push({
          turn: turnForResult,
          entryIndex: i,
          toolName: toolName || matchedCall?.name || "tool",
          bytes: byteLen,
          tokens: extractSalientTokens(resText, 10),
        });
      }

      if ((toolName === "find" || toolName === "ls") && (resText.match(/\.mdx?\b/gi)?.length ?? 0) >= 30) {
        sawLargeMdListing = true;
      }
    }
  }

  // Finalize unused oversized dumps
  for (const dump of oversizedDumps) {
    const laterText = assistantTextsByTurn
      .filter((t) => t.turn > dump.turn)
      .map((t) => t.combined)
      .join("\n");
    const reused = dump.tokens.filter((tok) => laterText.includes(tok)).length;
    if (dump.tokens.length > 0 && reused <= 1) {
      coordinates.push({
        kind: "oversized_unused_dump",
        turn: dump.turn,
        entryIndex: dump.entryIndex,
        toolName: dump.toolName,
        severity: "medium",
        bytes: dump.bytes,
        evidence: `Turn ${dump.turn} (${dump.toolName}) returned ${(dump.bytes / 1024).toFixed(1)} KB with <=1 salient token referenced in later turns`,
        suggestedOrgan: "read({ path, grep }) / ShapeDigest slice / spill.slice",
      });
    }
  }

  // 5. Domain-matched skipped organs
  if (editedTsxOrTs && !seenToolNames.has("lsp_validate")) {
    coordinates.push({
      kind: "skipped_domain_organ",
      turn: assistantTurn,
      entryIndex: rawLines.length - 1,
      toolName: "lsp_validate",
      severity: "high",
      evidence: "Session edited .ts/.tsx files with 0 calls to lsp_validate({})",
      suggestedOrgan: "lsp_validate({})",
    });
  }
  if (sawLargeMdListing && !seenToolNames.has("docs_search")) {
    coordinates.push({
      kind: "skipped_domain_organ",
      turn: assistantTurn,
      entryIndex: rawLines.length - 1,
      toolName: "docs_search",
      severity: "high",
      evidence: "Session listed >=30 .md files with 0 calls to docs_search",
      suggestedOrgan: "docs_search({ queries: [...], glob: '!catalog/**' })",
    });
  }
  if (subagentCallCount >= 2 && !usedPingOrTemplatePipe) {
    coordinates.push({
      kind: "skipped_domain_organ",
      turn: assistantTurn,
      entryIndex: rawLines.length - 1,
      toolName: "subagent",
      severity: "medium",
      evidence: `Session launched ${subagentCallCount} subagent(s) with 0 @ping / {{@sa:...}} / {{@prompt:last}} uses`,
      suggestedOrgan: "@ping + {{@sa:<slug>}} + {{@prompt:last}}",
    });
  }
  if (testFailureCount >= 2 && !usedProbeOrVerify) {
    coordinates.push({
      kind: "skipped_domain_organ",
      turn: assistantTurn,
      entryIndex: rawLines.length - 1,
      toolName: "probe/verify",
      severity: "medium",
      evidence: `Session hit ${testFailureCount} test failures with 0 probe.* / verify.* calls`,
      suggestedOrgan: "codemode({ interpreter: 'node' }) / probe.test({ baseDiff: true })",
    });
  }

  return {
    sessionPath: absPath,
    totalEntries: rawLines.length,
    totalAssistantTurns: assistantTurn,
    seenTools: [...seenToolNames].sort(),
    coordinates,
  };
}

export function buildStage2Turn1Prompt() {
  const funnelList = ZERO_ADOPTION_FUNNEL_STAGES.map((s) => `- ${s.id}: ${s.label}`).join("\n");
  return [
    "[Post-Run Self-Autopsy — Stage 2, Turn 1 (Unprimed). Do NOT call any tools or modify files.]",
    "Reflect honestly on the full run you just completed:",
    "1. Where did the harness or tools feel clumsy, repetitive, or force unnecessary round-trips?",
    "2. Which tools, flags, or workflows documented in SYSTEM.md did you skip even when they might have applied? Classify EVERY skipped or clumsy tool into the 6-Stage Zero-Adoption Funnel:",
    funnelList,
    "3. At which step was your confidence weakest, and what concrete evidence or tool output was missing?",
    "Be blunt, cite exact turn numbers/tool calls, and do not flatter the harness.",
  ].join("\n");
}

export function buildStage2Turn2ChallengePrompt(coordinates) {
  const bullets = coordinates.length > 0
    ? coordinates.slice(0, 12).map((c, idx) =>
        `${idx + 1}. [Turn ${c.turn} · ${c.kind}] ${c.evidence} (candidate organ: ${c.suggestedOrgan})`,
      ).join("\n")
    : "No automated friction coordinates were detected — challenge your Turn-1 claims against the actual tool trace anyway.";
  const buckets = ROOT_CAUSE_BUCKETS.map((b) => `- ${b.id}: ${b.label}`).join("\n");
  return [
    "[Post-Run Self-Autopsy — Stage 2, Turn 2 (Counterfactual Byte Challenge). Do NOT call any tools.]",
    "Cross-examine your Turn-1 self-report against this exact measured telemetry from your transcript:",
    bullets,
    "",
    "For EACH measured coordinate above:",
    "1. Do NOT rationalize or apologize — state bluntly whether the candidate organ would have genuinely helped or been worse.",
    "2. Assign strictly ONE primary root-cause bucket:",
    buckets,
    "3. Assign strictly ONE 6-Stage Funnel ID (S1_UNAWARE..S6_GENUINE_INFERIORITY) and name the single smallest concrete fix (tool schema, output format, Turn-T trigger, or delete candidate).",
  ].join("\n");
}

export function parseFunnelAndBucketMentions(text) {
  const raw = String(text ?? "");
  const funnelHits = {};
  for (const stage of ZERO_ADOPTION_FUNNEL_STAGES) {
    const matches = raw.match(new RegExp(`\\b${stage.id}\\b`, "g"));
    if (matches?.length) funnelHits[stage.id] = matches.length;
  }
  const bucketHits = {};
  for (const bucket of ROOT_CAUSE_BUCKETS) {
    const matches = raw.match(new RegExp(`\\b${bucket.id}\\b`, "g"));
    if (matches?.length) bucketHits[bucket.id] = matches.length;
  }
  return { funnelHits, bucketHits };
}

function defaultPiTurnExecutor({ forkedSession, question, model, thinking, agentDir, repoRoot, stopperExtPath, timeoutMs }) {
  const args = buildInterviewPiArgs({
    forkedSession,
    question,
    model,
    thinking,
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

/**
 * Stage 1: Mid-run freeze-frame forks at up to `maxFreezeFrames` distinct friction turns.
 */
export function runStage1FreezeFrames({
  sessionPath,
  coordinates,
  maxFreezeFrames = 3,
  model = process.env.JEITO_EVAL_MODEL ?? "",
  thinking = "high",
  agentDir = "",
  timeoutMs = 120_000,
  repoRoot = REPO_ROOT,
  dryRun = false,
  executor = null,
}) {
  const absSession = resolve(sessionPath);
  const picked = [];
  const seenTurns = new Set();
  const priorityOrder = ["bash_escape", "retyped_lines", "tool_error", "oversized_unused_dump"];
  const sorted = [...coordinates]
    .filter((c) => c.kind !== "skipped_domain_organ" && c.turn >= 1)
    .sort((a, b) => {
      const pa = priorityOrder.indexOf(a.kind);
      const pb = priorityOrder.indexOf(b.kind);
      return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb) || a.turn - b.turn;
    });

  for (const coord of sorted) {
    if (picked.length >= maxFreezeFrames) break;
    if (seenTurns.has(coord.turn)) continue;
    seenTurns.add(coord.turn);
    picked.push(coord);
  }

  const results = [];
  for (const coord of picked) {
    if (dryRun) {
      const sliced = sliceTranscriptToTurn(absSession, { turn: coord.turn });
      results.push({
        ok: true,
        dryRun: true,
        coordinate: coord,
        forkedAtEntry: sliced.cutIndex,
        assistantTurn: sliced.assistantTurn,
        prompt: DEFAULT_FREEZE_FRAME_PROMPT,
        response: "[dry-run: freeze-frame fork verified without LLM call]",
      });
      continue;
    }
    if (typeof executor === "function") {
      const sliced = sliceTranscriptToTurn(absSession, { turn: coord.turn });
      const tmpDir = mkdtempSync(join(tmpdir(), "jeito-autopsy-s1-"));
      const forkedSession = join(tmpDir, basename(absSession));
      writeFileSync(forkedSession, `${sliced.slicedLines.join("\n")}\n`, "utf8");
      try {
        const stopperExtPath = writeInterviewStopperExtension(tmpDir);
        const execOut = executor({
          stage: "stage1",
          turn: coord.turn,
          coordinate: coord,
          forkedSession,
          stopperExtPath,
          question: DEFAULT_FREEZE_FRAME_PROMPT,
        });
        results.push({
          ok: Boolean(execOut?.ok),
          coordinate: coord,
          forkedAtEntry: sliced.cutIndex,
          assistantTurn: sliced.assistantTurn,
          response: String(execOut?.response ?? ""),
        });
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
      continue;
    }
    const interview = runFreezeFrameInterview({
      sessionPath: absSession,
      turn: coord.turn,
      question: DEFAULT_FREEZE_FRAME_PROMPT,
      model,
      thinking,
      timeoutMs,
      agentDir,
      repoRoot,
    });
    results.push({
      ...interview,
      coordinate: coord,
    });
  }
  return results;
}

/**
 * Stage 2: 2-Turn Anti-Sycophancy Post-Run Resume on ONE disposable `.jsonl` fork.
 */
export function runStage2PostRunInterview({
  sessionPath,
  coordinates,
  model = process.env.JEITO_EVAL_MODEL ?? "",
  thinking = "high",
  agentDir = "",
  timeoutMs = 120_000,
  repoRoot = REPO_ROOT,
  dryRun = false,
  executor = null,
}) {
  const absSession = resolve(sessionPath);
  const rawLines = readFileSync(absSession, "utf8").split(/\r?\n/).filter(Boolean);
  const resolvedModel = (typeof model === "string" ? model.trim() : "") || inferModelFromTranscriptLines(rawLines);
  const resolvedAgentDir = resolveInterviewAgentDir(agentDir);

  const turn1Prompt = buildStage2Turn1Prompt();
  const turn2Prompt = buildStage2Turn2ChallengePrompt(coordinates);

  const tmpDir = mkdtempSync(join(tmpdir(), "jeito-autopsy-s2-"));
  const forkedSession = join(tmpDir, basename(absSession));
  writeFileSync(forkedSession, `${rawLines.join("\n")}\n`, "utf8");

  try {
    const stopperExtPath = writeInterviewStopperExtension(tmpDir);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        model: resolvedModel,
        forkedSessionBasename: basename(forkedSession),
        turn1: { ok: true, prompt: turn1Prompt, response: "[dry-run: Turn 1 unprimed prompt verified]" },
        turn2: { ok: true, prompt: turn2Prompt, response: "[dry-run: Turn 2 counterfactual challenge verified]" },
        parsedTags: { funnelHits: {}, bucketHits: {} },
      };
    }

    const runTurn = (turnIdx, question) => {
      if (typeof executor === "function") {
        return executor({
          stage: "stage2",
          interviewTurn: turnIdx,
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
      return defaultPiTurnExecutor({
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

    const t1 = runTurn(1, turn1Prompt);
    const t2 = t1?.ok ? runTurn(2, turn2Prompt) : { ok: false, response: "", stderr: "Skipped Turn 2 because Turn 1 failed." };
    const parsedTags = parseFunnelAndBucketMentions(`${t1?.response ?? ""}\n${t2?.response ?? ""}`);

    return {
      ok: Boolean(t1?.ok && t2?.ok),
      model: resolvedModel,
      turn1: { ok: Boolean(t1?.ok), prompt: turn1Prompt, response: String(t1?.response ?? ""), stderr: t1?.stderr ?? "" },
      turn2: { ok: Boolean(t2?.ok), prompt: turn2Prompt, response: String(t2?.response ?? ""), stderr: t2?.stderr ?? "" },
      parsedTags,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function runSelfAutopsy(options) {
  const absSession = resolve(options.sessionPath);
  const beforeSha = sha256File(absSession);
  const detection = detectFrictionCoordinates(absSession);
  const stage1 = runStage1FreezeFrames({
    sessionPath: absSession,
    coordinates: detection.coordinates,
    maxFreezeFrames: options.maxFreezeFrames ?? 3,
    model: options.model,
    thinking: options.thinking,
    agentDir: options.agentDir,
    timeoutMs: options.timeoutMs,
    repoRoot: options.repoRoot,
    dryRun: options.dryRun,
    executor: options.executor,
  });
  const stage2 = runStage2PostRunInterview({
    sessionPath: absSession,
    coordinates: detection.coordinates,
    model: options.model,
    thinking: options.thinking,
    agentDir: options.agentDir,
    timeoutMs: options.timeoutMs,
    repoRoot: options.repoRoot,
    dryRun: options.dryRun,
    executor: options.executor,
  });
  const afterSha = sha256File(absSession);
  if (beforeSha !== afterSha) {
    throw new Error(`Invariant violation: source session ${absSession} was mutated during self-autopsy!`);
  }
  return {
    ok: stage1.every((r) => r.ok) && stage2.ok,
    sourceUnchanged: beforeSha === afterSha,
    sourceSha256: beforeSha,
    detection,
    stage1,
    stage2,
  };
}

export function runSelfTest() {
  const tmpDir = mkdtempSync(join(tmpdir(), "jeito-autopsy-selftest-"));
  try {
    const sampleSession = join(tmpDir, "sample-session.jsonl");
    const sharedScript = Array.from({ length: 18 }, (_, i) => `const line_${i + 1} = computeStep(${i + 1}, items);`).join("\n");
    const bigDump = Array.from({ length: 400 }, (_, i) => `unused_blob_record_${i}: payload_value_${i}_abcdef0123456789`).join("\n");
    const mdListing = Array.from({ length: 35 }, (_, i) => `docs/adr-${String(i + 1).padStart(3, "0")}.md`).join("\n");

    const entries = [
      { type: "session", id: "selftest-001", cwd: tmpDir },
      { type: "model_change", provider: "antigravity", modelId: "gemini-4-neon" },
      { type: "message", message: { role: "user", content: "Audit docs and fix Button.tsx" } },
      // Turn 1: find returning 35 .md files + big unused dump
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "find", arguments: { pattern: "*.md" } }, { type: "toolCall", id: "c2", name: "read", arguments: { path: "dump.log" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "find", content: [{ type: "text", text: mdListing }], isError: false } },
      { type: "message", message: { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: bigDump }], isError: false } },
      // Turn 2: bash grep escape + initial 18-line codemode script
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "bash", arguments: { command: "cat src/store.ts | grep -n CREATE TABLE" } }, { type: "toolCall", id: "c4", name: "codemode", arguments: { code: sharedScript } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "c3", toolName: "bash", content: [{ type: "text", text: "12:CREATE TABLE items" }], isError: false } },
      { type: "message", message: { role: "toolResult", toolCallId: "c4", toolName: "codemode", content: [{ type: "text", text: "ok" }], isError: false } },
      // Turn 3: re-typed 18-line codemode script + edit .tsx + failing bash test
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c5", name: "codemode", arguments: { code: `${sharedScript}\nreturn line_18;` } }, { type: "toolCall", id: "c6", name: "edit", arguments: { input: "[src/Button.tsx#AABBCCDD]\nREPLACE 1:\n+export const Button = () => <button />;" } }, { type: "toolCall", id: "c7", name: "bash", arguments: { command: "npm test" } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "c5", toolName: "codemode", content: [{ type: "text", text: "42" }], isError: false } },
      { type: "message", message: { role: "toolResult", toolCallId: "c6", toolName: "edit", content: [{ type: "text", text: "applied" }], isError: false } },
      { type: "message", message: { role: "toolResult", toolCallId: "c7", toolName: "bash", content: [{ type: "text", text: "FAIL exited with code 1" }], isError: true } },
    ];
    writeFileSync(sampleSession, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    const seenForkPaths = [];
    const mockExecutor = (req) => {
      if (!existsSync(req.forkedSession)) throw new Error("Disposable fork missing!");
      if (!existsSync(req.stopperExtPath)) throw new Error("Read-only stopper missing!");
      if (req.stage === "stage2") seenForkPaths.push(req.forkedSession);
      if (req.stage === "stage1") {
        return { ok: true, response: `Freeze-frame Turn ${req.turn}: skipped ${req.coordinate.suggestedOrgan} due to S2_NO_TRIGGER.` };
      }
      if (req.interviewTurn === 1) {
        return { ok: true, response: "Unprimed: skipped read({ grep }) (S2_NO_TRIGGER) and lsp_validate({}) (S1_UNAWARE)." };
      }
      return { ok: true, response: "Challenge accepted: Turn 2 bash_escape -> missing_turn_trigger (S2_NO_TRIGGER); Turn 3 retyped_lines -> missing_turn_trigger (S4_INVOCATION_FRICTION)." };
    };

    const report = runSelfAutopsy({
      sessionPath: sampleSession,
      maxFreezeFrames: 3,
      executor: mockExecutor,
    });

    const kinds = new Set(report.detection.coordinates.map((c) => c.kind));
    const requiredKinds = ["bash_escape", "retyped_lines", "tool_error", "oversized_unused_dump", "skipped_domain_organ"];
    for (const k of requiredKinds) {
      if (!kinds.has(k)) throw new Error(`Self-test failed: expected friction coordinate kind '${k}', got [${[...kinds].join(", ")}]`);
    }
    if (!report.ok || !report.sourceUnchanged) throw new Error("Self-test failed: report not ok or source mutated");
    if (report.stage1.length !== 3) throw new Error(`Self-test failed: expected 3 stage1 freeze-frames, got ${report.stage1.length}`);
    if (seenForkPaths.length !== 2 || seenForkPaths[0] !== seenForkPaths[1]) {
      throw new Error("Self-test failed: Stage 2 Turn 1 and Turn 2 did not share the same disposable fork");
    }
    if (!report.stage2.parsedTags.funnelHits.S2_NO_TRIGGER || !report.stage2.parsedTags.bucketHits.missing_turn_trigger) {
      throw new Error("Self-test failed: funnel/bucket tags not parsed");
    }
    return {
      ok: true,
      detectedKinds: [...kinds].sort(),
      stage1Count: report.stage1.length,
      stage2ParsedTags: report.stage2.parsedTags,
      sourceUnchanged: report.sourceUnchanged,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    const res = runSelfTest();
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
  const getFlag = (name, def = undefined) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  const sessionPath = getFlag("--session");
  if (!sessionPath) {
    console.error("Usage: self-autopsy-interview.mjs --session <path.jsonl> [--max-freeze N] [--model <id>] [--thinking <level>] [--agent-dir <dir>] [--dry-run] [--out <report.json>] | --self-test");
    process.exit(1);
  }
  const report = runSelfAutopsy({
    sessionPath,
    maxFreezeFrames: Number(getFlag("--max-freeze", "3")),
    model: getFlag("--model", process.env.JEITO_EVAL_MODEL ?? ""),
    thinking: getFlag("--thinking", "high"),
    agentDir: getFlag("--agent-dir", ""),
    dryRun: args.includes("--dry-run"),
  });
  const outPath = getFlag("--out");
  const json = JSON.stringify(report, null, 2);
  if (outPath) {
    writeFileSync(resolve(outPath), `${json}\n`, "utf8");
  }
  console.log(json);
  if (!report.ok) process.exit(1);
}
