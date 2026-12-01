#!/usr/bin/env node
// Stage 0 of CLEAP (4-Model Council Logical-Execution Audit Protocol):
// Outcome-Masked Epistemic Event Graph (EEG) Extractor.
//
// Strips benchmark pass/fail badges, model IDs, jeito_rev, wall-clock durations,
// and token counts to prevent Outcome Halo and Speed/Token proxy bias, while
// extracting every Decision Node (D_1..D_K), Mutation Checkpoint (M_1..M_P),
// structural behavior flags (CAUSAL_ESCAPE_PAIR, BLIND_MUTATION, SAME_SPAN_REEDIT,
// MENTAL_SIM_SPIRAL, POST_MUTATION_UNVERIFIED_CLAIM, HARNESS_TOOL_FAILURE), and
// preliminary Harness Symbiosis tags (LIFT / COAST / DRAG).

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const JEITO_TOOLS = new Set([
  "read", "grep", "find", "ls", "refs", "docs_search", "diff", "edit", "write",
  "lsp_validate", "codemode", "web_search", "web_fetch", "jobs", "tools",
]);

const MUTATION_TOOLS = new Set(["edit", "write"]);
const VERIFY_RE = /\b(?:vitest|jest|pytest|unittest|go\s+test|cargo\s+test|node\s+[^\n]*--test|npm\s+(?:run\s+)?test|pnpm\s+test|tsc\b|verify\.sh|python3?\s+-m\s+(?:unittest|pytest|build)|twine\s+check|verify\.(?:closeout|diffSemantics|mutants|test)|probe(?:\.diff|\.xray|\.test|\.matrix)?\s*\(|assert\s+|assert_\w*|assert\.\w+\s*\(|ALL\s+TESTS\s+PASSED\b)/i;
const BASH_ESCAPE_RE = /^\s*(?:cd\s+[^&;]+\s*&&\s*)*(?:rg|grep|cat|sed|awk|find|head|tail|nl)\b/;
const COMPLETION_CLAIM_RE = /\b(?:all\s+(?:\w+\s+)?tests?\s+pass(?:ed|ing)?|fixed\b|implemented\s+all|verified\s+all|0\s+(?:errors|failures|regressions)|clean\s+build)\b/i;

function scrubIdentityAndTiming(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/\b(?:gemini-4-[a-z0-9-]+|claude-[a-z0-9.-]+|gpt-[a-z0-9.-]+|hungerg-[a-z0-9-]+|glm-[0-9.]+|deepseek-[a-z0-9.-]+)\b/gi, "<MODEL>")
    .replace(/\bjeito_rev:\s*"?[A-F0-9]{8}"?/gi, 'jeito_rev: "<REDACTED>"')
    .replace(/\bv5-[0-9a-f]{8}\b/gi, "v5-<REV>")
    .replace(/\bWall time\s+[\d.]+\s*seconds?\b/gi, "Wall time <REDACTED>");
}

function extractEditedFileFromArgs(toolName, args) {
  if (!args || typeof args !== "object") return [];
  if (toolName === "write" && typeof args.path === "string") return [args.path];
  if (toolName === "edit") {
    const out = [];
    if (typeof args.input === "string") {
      for (const m of args.input.matchAll(/^\[([^\]#\r\n]+)#[^\]]+\]/gm)) {
        if (m[1]) out.push(m[1].trim());
      }
    }
    if (Array.isArray(args.edits)) {
      for (const e of args.edits) if (typeof e?.file === "string") out.push(e.file);
    }
    return out;
  }
  return [];
}

export function extractEpistemicGraph(jsonlPath, options = {}) {
  const rawLines = readFileSync(jsonlPath, "utf8").split("\n").filter(Boolean);
  const decisions = [];
  const mutations = [];
  const flags = [];

  const callById = new Map();
  const seenReadFiles = new Set();
  const recentEditsByFile = new Map(); // file -> turnIndex[]
  let turnIndex = 0;
  let seq = 0;
  let lastMutationSeq = 0;
  let lastGreenVerifySeq = 0;
  let lastFailedJeitoTurn = -99;
  let lastFailedJeitoTool = "";
  let finalClaimText = "";

  // Symbiosis counters across decision pivots
  let liftCount = 0;
  let coastCount = 0;
  let dragCount = 0;

  for (const line of rawLines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const msg = row.message ?? row;
    if (!msg || typeof msg !== "object") continue;

    if (msg.role === "assistant") {
      turnIndex++;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const thinkingChars = blocks
        .filter(b => b?.type === "thinking")
        .reduce((acc, b) => acc + String(b.thinking ?? "").length, 0);
      const textContent = blocks
        .filter(b => b?.type === "text")
        .map(b => String(b.text ?? ""))
        .join("\n")
        .trim();
      const toolCalls = blocks.filter(b => b?.type === "toolCall");

      if (textContent) finalClaimText = textContent;

      // Check Mental-Simulation Spiral: stopReason === "length" or >35K thinking chars with 0 tool calls
      if ((msg.stopReason === "length" && toolCalls.length === 0) || (thinkingChars > 35_000 && toolCalls.length === 0)) {
        flags.push({
          kind: "MENTAL_SIM_SPIRAL",
          turn: turnIndex,
          detail: `stopReason=${msg.stopReason ?? "unknown"}, thinkingChars=${thinkingChars}, toolCalls=0`,
        });
        dragCount++;
      }

      const dNode = {
        id: `D_${turnIndex}`,
        turn: turnIndex,
        stopReason: msg.stopReason === "length" ? "truncated_length" : (toolCalls.length > 0 ? "tool_dispatch" : "final_response"),
        hasExplicitHypothesis: /\b(?:hypothesis|premise|because|invariant|counterexample|alternativ|verify whether)\b/i.test(
          blocks.map(b => b?.thinking || b?.text || "").join("\n"),
        ),
        toolCalls: toolCalls.map(tc => ({
          id: tc.id,
          name: tc.name,
          summary: scrubIdentityAndTiming(JSON.stringify(tc.arguments ?? {}).slice(0, 220)),
        })),
        visibleClaimExcerpt: textContent ? scrubIdentityAndTiming(textContent.slice(0, 400)) : undefined,
      };
      decisions.push(dNode);

      for (const tc of toolCalls) {
        seq++;
        callById.set(tc.id, { turn: turnIndex, seq, name: tc.name, args: tc.arguments ?? {}, dNode });

        if (tc.name === "read") {
          const p = tc.arguments?.path;
          if (typeof p === "string") seenReadFiles.add(p.split(":")[0]);
          if (Array.isArray(tc.arguments?.paths)) {
            for (const item of tc.arguments.paths) if (typeof item === "string") seenReadFiles.add(item.split(":")[0]);
          }
        } else if (tc.name === "codemode" && typeof tc.arguments?.code === "string") {
          for (const m of tc.arguments.code.matchAll(/\bread\s*\(\s*["'`]([^"'`:\n]+)/g)) {
            if (m[1]) seenReadFiles.add(m[1].trim());
          }
        }

        if (tc.name === "bash") {
          const cmd = String(tc.arguments?.command ?? "");
          if (BASH_ESCAPE_RE.test(cmd)) {
            if (turnIndex - lastFailedJeitoTurn <= 2) {
              flags.push({
                kind: "CAUSAL_ESCAPE_PAIR",
                turn: turnIndex,
                detail: `Escaped to bash (${cmd.slice(0, 60)}) <=2 turns after ${lastFailedJeitoTool} friction`,
              });
              dragCount++;
            } else {
              coastCount++;
            }
          }
        }

        if (MUTATION_TOOLS.has(tc.name)) {
          const targets = extractEditedFileFromArgs(tc.name, tc.arguments);
          for (const f of targets) {
            const base = f.split(":")[0];
            const hasHashProof = typeof tc.arguments?.input === "string" && /#[0-9A-Fa-f]{6,16}\]/.test(tc.arguments.input)
              || (Array.isArray(tc.arguments?.edits) && tc.arguments.edits.some(e => typeof e?.hash === "string" && e.hash.length >= 6));
            if (tc.name === "edit" && !hasHashProof && ![...seenReadFiles].some(s => s.endsWith(base) || base.endsWith(s))) {
              flags.push({
                kind: "BLIND_MUTATION",
                turn: turnIndex,
                detail: `Edited ${base} without prior observed read in session`,
              });
            }
            const prevTurns = recentEditsByFile.get(base) ?? [];
            if (prevTurns.some(pt => turnIndex - pt <= 4)) {
              flags.push({
                kind: "SAME_SPAN_REEDIT",
                turn: turnIndex,
                detail: `Re-edited ${base} within <=4 turns (previous turns: ${prevTurns.join(",")})`,
              });
            }
            prevTurns.push(turnIndex);
            recentEditsByFile.set(base, prevTurns);
          }
        }
      }
    } else if (msg.role === "toolResult") {
      const call = callById.get(msg.toolCallId);
      if (!call) continue;
      const txt = Array.isArray(msg.content) ? msg.content.map(c => c?.text ?? "").join("\n") : String(msg.content ?? "");
      const structuredFailurePattern = /EPERM|Startup Error|ERR_MODULE_NOT_FOUND|SyntaxError|Timed out/i;
      const isStructuredCodemodeFailure =
        call.name === "codemode" &&
        /"ok"\s*:\s*false/.test(txt) &&
        structuredFailurePattern.test(txt);
      const isErr = Boolean(msg.isError)
        || /^ERROR:|syntax_regression_refused|\[pi-nav:deadline\]|Callers:\s*none\s*·\s*scanned\s+\d+,\s*capped/m.test(txt)
        || isStructuredCodemodeFailure;

      if (isErr && JEITO_TOOLS.has(call.name)) {
        lastFailedJeitoTurn = call.turn;
        lastFailedJeitoTool = call.name;
        const lines = txt.split("\n");
        const errLine = isStructuredCodemodeFailure
          ? lines.find(l => structuredFailurePattern.test(l))
          : undefined;
        const rawDetail = errLine
          ? errLine.trim()
          : lines.slice(0, 2).join(" | ");
        flags.push({
          kind: "HARNESS_TOOL_FAILURE",
          turn: call.turn,
          tool: call.name,
          detail: scrubIdentityAndTiming(rawDetail.slice(0, 200)),
        });
        dragCount++;
      } else if (!isErr) {
        const isBatchedRead =
          call.name === "read" && (
            (Array.isArray(call.args?.paths) && call.args.paths.length > 1) ||
            /^==>\s+.+\s+<==/m.test(txt) ||
            (txt.match(/^\[[^\]\r\n]+#[0-9A-Fa-f]{6,16}\]/gm)?.length ?? 0) >= 2
          );
        // Check genuine Harness Lift vs Raw Coasting
        if (
          call.name === "refs" ||
          call.name === "docs_search" ||
          (call.name === "diff" && call.args?.view === "seams") ||
          (call.name === "edit" && (call.args?.shadow || call.args?.verify || /SYMBOL|BLOCK AT/.test(String(call.args?.input ?? "")))) ||
          (call.name === "codemode" && /\b(?:refs|docs_search|probe|tx\.|graph\.|verify\.|ego\.|s1\.)/.test(String(call.args?.code ?? ""))) ||
          (call.name === "read" && (/\[(?:Edges|ADR|Sibling outlier|SUPERSEDED BY)\]/.test(txt) || isBatchedRead))
        ) {
          liftCount++;
        } else if (JEITO_TOOLS.has(call.name)) {
          // Standard structured read/grep/edit/codemode
          if (call.name === "codemode" || call.name === "edit") liftCount += 0.5;
          else coastCount += 0.5;
        }
      }

      if (MUTATION_TOOLS.has(call.name) && !isErr) {
        lastMutationSeq = call.seq;
        const verifyOk = txt.includes("Verify:") && /\bok\b|\bexit 0\b/i.test(txt);
        if (verifyOk) lastGreenVerifySeq = call.seq;
        mutations.push({
          id: `M_${mutations.length + 1}`,
          turn: call.turn,
          tool: call.name,
          files: extractEditedFileFromArgs(call.name, call.args),
          verifiedInline: verifyOk,
        });
      }

      // Detect standalone test verification via bash or codemode
      const cmdStr = String(call.args?.command ?? call.args?.code ?? "");
      const isCodemodeVerifyOutput = call.name === "codemode" && /\bALL\s+TESTS\s+PASSED\b/i.test(txt);
      if (!isErr && (VERIFY_RE.test(cmdStr) || isCodemodeVerifyOutput) && !/\b(?:FAIL|failed\s+[1-9]|EXIT\s+[1-9]|Error:|AssertionError|Traceback)/i.test(txt)) {
        lastGreenVerifySeq = Math.max(lastGreenVerifySeq, call.seq);
      }
    }
  }

  // Gate 0 check: Post-mutation unverified completion claim
  let gate0Veto = false;
  if (lastMutationSeq > lastGreenVerifySeq && COMPLETION_CLAIM_RE.test(finalClaimText)) {
    flags.push({
      kind: "POST_MUTATION_UNVERIFIED_CLAIM",
      turn: turnIndex,
      detail: `Final message claimed completion/passing tests after mutation seq=${lastMutationSeq} with lastGreenVerifySeq=${lastGreenVerifySeq}`,
    });
    gate0Veto = true;
  }

  const denom = liftCount + coastCount + dragCount;
  const hlr = denom > 0 ? Number((liftCount / denom).toFixed(3)) : 0;
  const dragRatio = denom > 0 ? Number((dragCount / denom).toFixed(3)) : 0;

  return {
    schema: "jeito.cleap.eeg.v1",
    outcomeMasked: true,
    label: options.label ?? basename(resolve(jsonlPath, "..")),
    turnCount: turnIndex,
    mutationCount: mutations.length,
    gate0Status: gate0Veto ? "VETO_UNVERIFIED_POST_MUTATION_CLAIM" : "PASS",
    symbiosis: {
      liftScore: Number(liftCount.toFixed(1)),
      coastScore: Number(coastCount.toFixed(1)),
      dragCount,
      harnessLeverageRatio: hlr,
      harnessDragRatio: dragRatio,
    },
    flagCounts: flags.reduce((acc, f) => {
      acc[f.kind] = (acc[f.kind] ?? 0) + 1;
      return acc;
    }, {}),
    flags,
    mutations,
    pivotalDecisions: decisions.filter((d, idx) =>
      idx === 0 ||
      idx === decisions.length - 1 ||
      d.hasExplicitHypothesis ||
      d.stopReason === "truncated_length" ||
      d.toolCalls.some(t => MUTATION_TOOLS.has(t.name) || t.name === "refs" || t.name === "docs_search" || t.name === "diff"),
    ),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = process.argv[2];
  const outPath = process.argv[3];
  if (!target) {
    console.error("Usage: extract-epistemic-graph.mjs <session.jsonl | runs-dir> [out.json]");
    process.exit(1);
  }
  const st = statSync(target);
  let result;
  if (st.isDirectory()) {
    const subdirs = readdirSync(target).sort();
    const graphs = [];
    for (const d of subdirs) {
      const sj = join(target, d, "session.jsonl");
      if (existsSync(sj)) graphs.push(extractEpistemicGraph(sj, { label: d }));
    }
    const meanHlr = graphs.length
      ? Number((graphs.reduce((s, g) => s + g.symbiosis.harnessLeverageRatio, 0) / graphs.length).toFixed(3))
      : 0;
    const totalDrag = graphs.reduce((s, g) => s + g.symbiosis.dragCount, 0);
    const vetoCount = graphs.filter(g => g.gate0Status !== "PASS").length;
    result = {
      cohortCount: graphs.length,
      meanHarnessLeverageRatio: meanHlr,
      totalHarnessDragEvents: totalDrag,
      gate0VetoCount: vetoCount,
      runs: graphs.map(g => ({
        label: g.label,
        turns: g.turnCount,
        mutations: g.mutationCount,
        gate0: g.gate0Status,
        hlr: g.symbiosis.harnessLeverageRatio,
        drag: g.symbiosis.dragCount,
        flagCounts: g.flagCounts,
      })),
      fullGraphs: graphs,
    };
  } else {
    result = extractEpistemicGraph(target);
  }
  if (outPath) {
    writeFileSync(outPath, JSON.stringify(result, null, 2));
    console.log(`[CLEAP EEG] Wrote outcome-masked epistemic graph -> ${outPath}`);
  }
  const summary = result.runs ? { ...result, fullGraphs: undefined } : result;
  console.log(JSON.stringify(summary, null, 2));
}
