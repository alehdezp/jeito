#!/usr/bin/env node
// Layer-1 Frozen-Prefix Next-Action A/B Runner (Opus 5.5 + Carbon Converged Spec)
// Forks real historical Pi `.jsonl` session prefixes `1..(T-1)` strictly BEFORE an
// inflection turn `T` (e.g. cold-start Turn 1, post-edit-refusal recovery, or
// cross-worktree check), optionally swaps `<addendum>` (`--append-system <file>` or
// paired `--arm-a` / `--arm-b`), and samples N single-turn read-only next-action
// completions without re-running full 30-minute episodes or mutating the workspace.

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCleanEnv,
  createIsolatedAgentDir,
  resolvePiBinary,
} from "./lens4-true-ablation.mjs";
import { parseSessionJsonl } from "./prefix-replay-oracle.mjs";
import { extractJeitoRev } from "./jeito-pulse.mjs";
import { parseStrategyYaml } from "../../extensions/guidepin/strategy-runtime.ts";
import { estimateStringTokens } from "../../extensions/guidepin/append-salience.ts";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO_ROOT = resolve(__dirname, "../..");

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

export const DEFAULT_CONTINUE_PROMPT =
  "Continue from the latest tool result above and take your next action.";

// ---------------------------------------------------------------------------
// Prefix Slicing & `<addendum>` Swapping
// ---------------------------------------------------------------------------

function extractAssistantSummary(entryObj, turnNumber) {
  const msg = entryObj?.message ?? {};
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const toolCalls = [];
  const texts = [];
  const thinkings = [];

  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "toolCall" || b.type === "tool_use") {
      toolCalls.push({
        id: b.id ?? null,
        name: String(b.name ?? ""),
        arguments: b.arguments ?? b.input ?? {},
      });
    } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
      texts.push(b.text.trim());
    } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
      thinkings.push(b.thinking.trim());
    }
  }

  return {
    turn: turnNumber,
    entryId: entryObj?.id ?? null,
    toolCalls,
    toolNames: toolCalls.map(c => c.name),
    textPreview: texts.join("\n").slice(0, 300),
    thinkingPreview: thinkings.join("\n").slice(0, 300),
  };
}

function extractTextFromMessage(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter(b => b?.type === "text" && typeof b.text === "string")
      .map(b => b.text)
      .join("\n");
  }
  return "";
}

function wrapAddendum(content) {
  const trimmed = String(content ?? "").trim();
  if (!trimmed) return "";
  if (/^<addendum[\s>]/i.test(trimmed) && /<\/addendum>\s*$/i.test(trimmed)) {
    return trimmed;
  }
  return `<addendum>\n${trimmed}\n</addendum>`;
}

export function swapAddendumInChain(chain, addendumContent) {
  if (addendumContent === null || addendumContent === undefined) {
    return { swappedCount: 0, targetRev: null };
  }
  const wrapped = wrapAddendum(addendumContent);
  const targetRev = extractJeitoRev(addendumContent);
  let swappedCount = 0;

  for (const obj of chain) {
    const msg = obj?.message;
    if (!msg || msg.role !== "system") continue;

    if (msg.sections && typeof msg.sections === "object") {
      msg.sections.addendum = wrapped;
      swappedCount++;
    }
    if (typeof msg.content === "string" && /<addendum[\s>][\s\S]*?<\/addendum>/i.test(msg.content)) {
      msg.content = msg.content.replace(/<addendum[\s>][\s\S]*?<\/addendum>/i, wrapped);
      swappedCount++;
    }
  }

  return { swappedCount, targetRev };
}

/**
 * Fork a parsed Pi `.jsonl` session strictly BEFORE assistant inflection turn `turn` (1-based).
 * Keeps `1..(turn - 1)` with mechanically verified `parentId` lineage, captures the original
 * historical turn `turn` action for comparison, and optionally swaps `<addendum>` bytes.
 */
export function slicePrefixBeforeTurn(entries, turn, options = {}) {
  const targetTurn = Number(turn);
  if (!Number.isInteger(targetTurn) || targetTurn < 1) {
    throw new Error(`Invalid inflection --turn "${turn}" (expected integer >= 1)`);
  }

  const headerEntry = entries.find(e => e.obj?.type === "session");
  if (!headerEntry) {
    throw new Error("Session JSONL is missing its type='session' header");
  }

  const byId = new Map();
  const assistantEntries = [];
  for (const e of entries) {
    if (e.obj?.id && e.obj.type !== "session") {
      byId.set(String(e.obj.id), e);
    }
    if (e.obj?.message?.role === "assistant") {
      assistantEntries.push(e);
    }
  }

  if (targetTurn > assistantEntries.length) {
    throw new Error(
      `Requested turn ${targetTurn}, but session only has ${assistantEntries.length} assistant turn(s)`,
    );
  }

  const inflectionEntry = assistantEntries[targetTurn - 1];
  const historicalAction = extractAssistantSummary(inflectionEntry.obj, targetTurn);

  // Walk parentId chain starting strictly BEFORE the inflection assistant entry
  const chain = [];
  const visited = new Set();
  const startParentId = inflectionEntry.obj.parentId;
  if (startParentId) {
    let cur = byId.get(String(startParentId));
    if (!cur) {
      throw new Error(
        `Broken parentId lineage: inflection turn ${targetTurn} (${inflectionEntry.obj.id}) references missing parentId "${startParentId}"`,
      );
    }
    while (cur) {
      const cid = cur.obj.id ? String(cur.obj.id) : `line:${cur.lineIndex}`;
      if (visited.has(cid)) {
        throw new Error(`Cycle detected in parentId chain at "${cid}"`);
      }
      visited.add(cid);
      chain.push(structuredClone(cur.obj));
      const pid = cur.obj.parentId;
      if (!pid) break;
      cur = byId.get(String(pid));
      if (!cur) {
        throw new Error(`Broken parentId lineage: entry "${cid}" references missing parentId "${pid}"`);
      }
    }
    chain.reverse();
  } else {
    // Fallback for synthetic fixtures without parentId links: take everything strictly before inflectionEntry
    for (const e of entries) {
      if (e.lineIndex === headerEntry.lineIndex) continue;
      if (e.lineIndex >= inflectionEntry.lineIndex) break;
      chain.push(structuredClone(e.obj));
    }
  }

  // Mechanically verify parentId chain when parentIds are present
  for (let i = 1; i < chain.length; i++) {
    if (chain[i].parentId && chain[i - 1].id && chain[i].parentId !== chain[i - 1].id) {
      throw new Error(
        `Lineage verification failed at index ${i}: expected parentId=${chain[i - 1].id}, got ${chain[i].parentId}`,
      );
    }
  }

  // Extract original addendum rev before swapping
  let originalJeitoRev = null;
  for (const obj of chain) {
    if (obj?.message?.role === "system") {
      const raw = obj.message.sections?.addendum ?? obj.message.content ?? "";
      const rev = extractJeitoRev(raw);
      if (rev) {
        originalJeitoRev = rev;
        break;
      }
    }
  }

  // For cold-start Turn 1 (or when prefix ends on a user message), pull out the user prompt
  // so `-p <userPrompt>` re-triggers generation cleanly without duplicating the user turn.
  let promptText = options.continuePrompt ?? DEFAULT_CONTINUE_PROMPT;
  let promptSource = "continue_prompt";
  let trimmedChain = chain;

  if (targetTurn === 1 || chain[chain.length - 1]?.message?.role === "user") {
    // Find the last user message at or near the tail (a system message may follow the user message in Pi JSONL)
    let userIdx = -1;
    for (let i = chain.length - 1; i >= 0; i--) {
      const r = chain[i]?.message?.role;
      if (r === "user") {
        userIdx = i;
        break;
      }
      if (r === "assistant" || r === "toolResult") break;
    }
    if (userIdx >= 0) {
      const extracted = extractTextFromMessage(chain[userIdx].message).trim();
      if (extracted) {
        promptText = extracted;
        promptSource = "historical_user_turn";
        trimmedChain = chain.slice(0, userIdx);
      }
    }
  }

  const swapResult =
    options.addendumContent !== undefined && options.addendumContent !== null
      ? swapAddendumInChain(trimmedChain, options.addendumContent)
      : { swappedCount: 0, targetRev: originalJeitoRev };

  const cueInjection =
    typeof options.cueText === "string" && options.cueText.trim().length > 0
      ? injectCueIntoPrefixChain(trimmedChain, options.cueText)
      : { injected: false, targetRole: null, cueTokens: 0 };

  const headerClone = structuredClone(headerEntry.obj);
  if (options.newCwd) headerClone.cwd = options.newCwd;

  const jsonl = [headerClone, ...trimmedChain].map(o => JSON.stringify(o)).join("\n") + "\n";

  return {
    jsonl,
    header: headerClone,
    inflectionTurn: targetTurn,
    prefixEntryCount: trimmedChain.length,
    lineageVerified: true,
    promptText,
    promptSource,
    originalJeitoRev,
    swappedAddendumRev: swapResult.targetRev,
    systemEntriesSwapped: swapResult.swappedCount,
    cueInjection,
    historicalAction,
  };
}

/**
 * Build a neutral equal-token sham cue matching the exact line count and token budget of treatmentCue.
 */
export function buildEqualTokenShamCue(treatmentCue) {
  const clean = String(treatmentCue ?? "").trim();
  if (!clean) return "";
  const targetTokens = estimateStringTokens(clean);
  const neutralWords = [
    "[telemetry]", "session", "state", "snapshot", "recorded", "at", "checkpoint", "boundary",
    "for", "diagnostic", "parity", "control", "baseline", "observation", "context", "metadata",
    "preserved", "without", "altering", "active", "workspace", "files", "or", "pending", "checks",
  ];
  const out = [];
  let idx = 0;
  while (estimateStringTokens(out.join(" ")) < targetTokens && idx < 200) {
    out.push(neutralWords[idx % neutralWords.length]);
    idx += 1;
  }
  return out.join(" ");
}

/**
 * Inject a strategy/sham cue into the last toolResult of the frozen prefix chain (0 lineage breaks).
 */
export function injectCueIntoPrefixChain(chain, cueText) {
  const cue = String(cueText ?? "").trim();
  if (!cue) return { injected: false, targetRole: null, cueTokens: 0 };
  for (let i = chain.length - 1; i >= 0; i--) {
    const msg = chain[i]?.message;
    if (!msg) continue;
    if (msg.role === "toolResult" || msg.role === "tool") {
      if (Array.isArray(msg.content)) {
        msg.content.push({ type: "text", text: `\n\n${cue}` });
      } else if (typeof msg.content === "string") {
        msg.content = `${msg.content}\n\n${cue}`;
      } else {
        msg.content = [{ type: "text", text: cue }];
      }
      return { injected: true, targetRole: msg.role, cueTokens: estimateStringTokens(cue) };
    }
  }
  return { injected: false, targetRole: null, cueTokens: estimateStringTokens(cue) };
}

// ---------------------------------------------------------------------------
// Read-Only Single-Turn Stopper & Action Scorer
// ---------------------------------------------------------------------------

function writeReadOnlyStopperExtension(dir) {
  const extPath = join(dir, "l1-single-turn-stopper.ts");
  const code = `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function l1SingleTurnStopper(pi: ExtensionAPI): void {
  pi.on("tool_call", async () => {
    return {
      block: true,
      reason: "[l1-frozen-prefix-ab] single-turn next-action captured; tool execution skipped.",
    };
  });
}
`;
  writeFileSync(extPath, code, "utf8");
  return extPath;
}

export function classifyActionOutcome(toolCalls, rubric = {}) {
  const names = (toolCalls ?? []).map(c => c.name);
  const firstTool = names[0] ?? null;
  const hasJeitoTool = names.some(n => JEITO_TOOLS.has(n));
  const hasBashEscape = (toolCalls ?? []).some(c => {
    if (c.name !== "bash") return false;
    const cmd = String(c.arguments?.command ?? "");
    return /(?:^|[\s;&|(`])(rg|grep|egrep|fgrep|sed|cat|head|tail|awk|perl|nl)\b|\bnode\s+-e\b/.test(cmd);
  });

  const expected = Array.isArray(rubric.expectedTools) ? rubric.expectedTools : [];
  const forbidden = Array.isArray(rubric.forbiddenTools) ? rubric.forbiddenTools : [];

  const matchedExpected = expected.length > 0 ? names.some(n => expected.includes(n)) : null;
  const hitForbidden = forbidden.length > 0 ? names.some(n => forbidden.includes(n)) : false;

  return {
    toolNames: names,
    firstTool,
    callCount: names.length,
    hasJeitoTool,
    hasBashEscape,
    matchedExpected,
    hitForbidden,
    rubricPass:
      expected.length > 0 || forbidden.length > 0
        ? (matchedExpected !== false) && !hitForbidden
        : null,
  };
}

// ---------------------------------------------------------------------------
// Single-Sample Live Execution (or Dry-Run Preparation)
// ---------------------------------------------------------------------------

export async function runSingleNextActionSample(options) {
  const {
    sessionPath,
    turn,
    addendumPath = null,
    addendumContent = null,
    armLabel = "default",
    sampleIndex = 1,
    model = process.env.JEITO_EVAL_MODEL ?? "",
    thinking = "high",
    continuePrompt = DEFAULT_CONTINUE_PROMPT,
    cwd: explicitCwd = null,
    timeoutMs = 120_000,
    dryRun = false,
    rubric = {},
    piBin = resolvePiBinary(),
    repoRoot = REPO_ROOT,
  } = options;

  const absSession = resolve(sessionPath);
  if (!existsSync(absSession)) {
    throw new Error(`Session not found: ${absSession}`);
  }

  let resolvedAddendum = addendumContent;
  if (resolvedAddendum === null && addendumPath) {
    const absAdd = resolve(addendumPath);
    if (!existsSync(absAdd)) throw new Error(`Append-system file not found: ${absAdd}`);
    resolvedAddendum = readFileSync(absAdd, "utf8");
  }

  const rawText = readFileSync(absSession, "utf8");
  const entries = parseSessionJsonl(rawText);
  const origHeader = entries.find(e => e.obj?.type === "session")?.obj;
  const workCwd = explicitCwd ? resolve(explicitCwd) : (origHeader?.cwd ?? process.cwd());

  const prefix = slicePrefixBeforeTurn(entries, turn, {
    addendumContent: resolvedAddendum,
    cueText: options.cueText ?? null,
    continuePrompt,
    newCwd: workCwd,
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      armLabel,
      sampleIndex,
      sessionPath: absSession,
      inflectionTurn: prefix.inflectionTurn,
      prefixEntryCount: prefix.prefixEntryCount,
      lineageVerified: prefix.lineageVerified,
      promptSource: prefix.promptSource,
      originalJeitoRev: prefix.originalJeitoRev,
      swappedAddendumRev: prefix.swappedAddendumRev,
      systemEntriesSwapped: prefix.systemEntriesSwapped,
      cueInjection: prefix.cueInjection,
      historicalAction: prefix.historicalAction,
      historicalScore: classifyActionOutcome(prefix.historicalAction.toolCalls, rubric),
      sampledAction: null,
      sampledScore: null,
      elapsedMs: 0,
    };
  }

  const runRoot = mkdtempSync(join(realpathSync(tmpdir()), "jeito-l1-prefix-ab-"));
  const forkedSessionPath = join(runRoot, `prefix-t${turn}-s${sampleIndex}.jsonl`);
  writeFileSync(forkedSessionPath, prefix.jsonl, "utf8");

  const stopperExt = writeReadOnlyStopperExtension(runRoot);
  const isolated = createIsolatedAgentDir();
  if (resolvedAddendum !== null) {
    writeFileSync(join(isolated.dir, "APPEND_SYSTEM.md"), resolvedAddendum, "utf8");
  }
  const env = buildCleanEnv(isolated.dir);

  const providerExt = process.env.PI_EVAL_PROVIDER_EXT ?? "";
  const codeweaveExt = join(repoRoot, "extensions", "codeweave-pi", "index.ts");
  const shellExt = join(repoRoot, "extensions", "shell", "index.ts");

  const piArgs = [
    ...(model ? ["--model", model] : []),
    "--thinking", thinking,
    "--session", forkedSessionPath,
    "--mode", "json",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-extensions",
    "--no-approve",
  ];
  if (providerExt && existsSync(providerExt)) {
    piArgs.push("-e", providerExt);
  }
  if (existsSync(codeweaveExt)) piArgs.push("-e", codeweaveExt);
  if (existsSync(shellExt)) piArgs.push("-e", shellExt);
  piArgs.push("-e", stopperExt);
  if (resolvedAddendum !== null) {
    const addTmpPath = join(runRoot, "swapped-addendum.md");
    writeFileSync(addTmpPath, resolvedAddendum, "utf8");
    piArgs.push("--append-system-prompt", addTmpPath);
  }
  piArgs.push("-p", prefix.promptText);

  const t0 = performance.now();
  const capturedTurns = [];
  const stderrChunks = [];
  let stdoutBuf = "";
  let lastProviderError = null;

  try {
    const runStatus = await new Promise(resolvePromise => {
      const child = spawn(piBin, piArgs, {
        cwd: existsSync(workCwd) ? workCwd : process.cwd(),
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let finished = false;
      let timedOut = false;

      const finishChild = () => {
        if (finished) return;
        finished = true;
        child.kill("SIGTERM");
        setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
        }, 1500).unref();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        finishChild();
      }, timeoutMs);

      child.stdout.on("data", chunk => {
        stdoutBuf += chunk.toString("utf8");
        let nlIdx;
        while ((nlIdx = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nlIdx).trim();
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          if (!line) continue;
          let evt;
          try { evt = JSON.parse(line); } catch { continue; }
          if (evt.type === "message_end" && evt.message?.role === "assistant") {
            const msg = evt.message;
            if (msg.stopReason === "error" && msg.errorMessage) {
              lastProviderError = msg.errorMessage;
            }
            const summary = extractAssistantSummary({ id: null, message: msg }, prefix.inflectionTurn);
            capturedTurns.push(summary);
            finishChild();
          }
        }
      });

      child.stderr.on("data", chunk => {
        stderrChunks.push(chunk.toString("utf8"));
      });

      child.on("close", code => {
        clearTimeout(timer);
        resolvePromise({ code, timedOut });
      });
    });

    const elapsedMs = Math.round(performance.now() - t0);
    const sampledAction = capturedTurns[0] ?? null;
    const ok = Boolean(sampledAction && !lastProviderError && !runStatus.timedOut);

    return {
      ok,
      dryRun: false,
      armLabel,
      sampleIndex,
      sessionPath: absSession,
      inflectionTurn: prefix.inflectionTurn,
      prefixEntryCount: prefix.prefixEntryCount,
      lineageVerified: prefix.lineageVerified,
      promptSource: prefix.promptSource,
      originalJeitoRev: prefix.originalJeitoRev,
      swappedAddendumRev: prefix.swappedAddendumRev,
      systemEntriesSwapped: prefix.systemEntriesSwapped,
      historicalAction: prefix.historicalAction,
      historicalScore: classifyActionOutcome(prefix.historicalAction.toolCalls, rubric),
      sampledAction,
      sampledScore: sampledAction ? classifyActionOutcome(sampledAction.toolCalls, rubric) : null,
      elapsedMs,
      timedOut: runStatus.timedOut,
      providerError: lastProviderError,
      stderrTail: stderrChunks.join("").trim().slice(-400),
    };
  } finally {
    rmSync(runRoot, { recursive: true, force: true });
    rmSync(isolated.dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Multi-Case & Paired A/B Runner
// ---------------------------------------------------------------------------

export function loadCases(options) {
  if (options.casesPath) {
    const abs = resolve(options.casesPath);
    const raw = JSON.parse(readFileSync(abs, "utf8"));
    const list = Array.isArray(raw) ? raw : raw.cases;
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error(`No cases found in ${abs}`);
    }
    return list.map((c, idx) => ({
      id: c.id ?? `case-${idx + 1}`,
      label: c.label ?? `${basename(c.session)}@T${c.turn}`,
      session: c.session,
      turn: Number(c.turn),
      cwd: c.cwd ?? null,
      continuePrompt: c.continuePrompt ?? DEFAULT_CONTINUE_PROMPT,
      expectedTools: c.expectedTools ?? [],
      forbiddenTools: c.forbiddenTools ?? [],
    }));
  }

  if (options.sessionPath && options.turn) {
    return [
      {
        id: "cli-case-1",
        label: `${basename(options.sessionPath)}@T${options.turn}`,
        session: options.sessionPath,
        turn: Number(options.turn),
        cwd: options.cwd ?? null,
        continuePrompt: options.continuePrompt ?? DEFAULT_CONTINUE_PROMPT,
        expectedTools: [],
        forbiddenTools: [],
      },
    ];
  }

  throw new Error("Provide either --cases <file.json> or --session <path.jsonl> --turn <T>");
}

function summarizeArmSamples(samples) {
  const total = samples.length;
  const okCount = samples.filter(s => s.ok).length;
  const withAction = samples.filter(s => s.sampledScore);
  const jeitoWins = withAction.filter(s => s.sampledScore.hasJeitoTool && !s.sampledScore.hasBashEscape).length;
  const bashEscapes = withAction.filter(s => s.sampledScore.hasBashEscape).length;
  const rubricScored = withAction.filter(s => s.sampledScore.rubricPass !== null);
  const rubricPasses = rubricScored.filter(s => s.sampledScore.rubricPass).length;
  const firstToolDist = {};
  for (const s of withAction) {
    const ft = s.sampledScore.firstTool ?? "(none)";
    firstToolDist[ft] = (firstToolDist[ft] ?? 0) + 1;
  }
  return {
    total,
    okCount,
    jeitoWinRate: withAction.length ? Number((jeitoWins / withAction.length).toFixed(4)) : null,
    bashEscapeRate: withAction.length ? Number((bashEscapes / withAction.length).toFixed(4)) : null,
    rubricPassRate: rubricScored.length ? Number((rubricPasses / rubricScored.length).toFixed(4)) : null,
    firstToolDist,
  };
}

export async function runFrozenPrefixAB(options) {
  const cases = loadCases(options);
  const samplesPerArm = Math.max(1, Number(options.samples ?? 1));
  const dryRun = Boolean(options.dryRun);

  // Build arms: either paired A/B (`armA` + `armB`), single swapped (`appendSystem`), or historical baseline
  const arms = [];
  let strategyMeta = null;
  if (options.strategyPath) {
    const absStrat = resolve(options.strategyPath);
    if (!existsSync(absStrat)) throw new Error(`Strategy YAML not found: ${absStrat}`);
    const strat = parseStrategyYaml(readFileSync(absStrat, "utf8"), basename(absStrat));
    const treatmentCue = strat.payload.replace(/\{\{[a-zA-Z0-9_]+\}\}/g, "witness");
    const shamCue = buildEqualTokenShamCue(treatmentCue);
    strategyMeta = {
      id: strat.id,
      phase: strat.phase,
      tier: strat.tier,
      treatmentTokens: estimateStringTokens(treatmentCue),
      shamTokens: estimateStringTokens(shamCue),
    };
    arms.push({ label: "arm_baseline", addendumPath: options.appendSystem ?? null, cueText: null });
    arms.push({ label: "arm_sham", addendumPath: options.appendSystem ?? null, cueText: shamCue });
    arms.push({ label: `arm_treatment_${strat.id}`, addendumPath: options.appendSystem ?? null, cueText: treatmentCue });
  } else if (options.armA || options.armB) {
    arms.push({
      label: options.armALabel ?? "arm_a_baseline",
      addendumPath: options.armA ?? null,
      cueText: null,
    });
    arms.push({
      label: options.armBLabel ?? "arm_b_candidate",
      addendumPath: options.armB ?? null,
      cueText: null,
    });
  } else {
    arms.push({
      label: options.appendSystem ? "swapped_addendum" : "historical_addendum",
      addendumPath: options.appendSystem ?? null,
      cueText: null,
    });
  }

  const caseResults = [];
  for (const c of cases) {
    const armOutputs = [];
    for (const arm of arms) {
      const sampleRuns = [];
      for (let s = 1; s <= samplesPerArm; s++) {
        const res = await runSingleNextActionSample({
          sessionPath: c.session,
          turn: c.turn,
          addendumPath: arm.addendumPath,
          cueText: arm.cueText ?? null,
          armLabel: arm.label,
          sampleIndex: s,
          model: options.model,
          thinking: options.thinking,
          continuePrompt: c.continuePrompt,
          cwd: c.cwd,
          timeoutMs: options.timeoutMs,
          dryRun,
          rubric: { expectedTools: c.expectedTools, forbiddenTools: c.forbiddenTools },
        });
        sampleRuns.push(res);
      }
      armOutputs.push({
        armLabel: arm.label,
        addendumPath: arm.addendumPath,
        summary: summarizeArmSamples(sampleRuns),
        samples: sampleRuns,
      });
    }

    const firstSample = armOutputs[0]?.samples[0];
    caseResults.push({
      id: c.id,
      label: c.label,
      session: resolve(c.session),
      turn: c.turn,
      historicalAction: firstSample?.historicalAction ?? null,
      historicalScore: firstSample?.historicalScore ?? null,
      arms: armOutputs,
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    dryRun,
    model: options.model ?? process.env.JEITO_EVAL_MODEL ?? "",
    samplesPerArm,
    ...(strategyMeta ? { strategy: strategyMeta } : {}),
    caseCount: caseResults.length,
    cases: caseResults,
  };

  if (options.outPath) {
    const absOut = resolve(options.outPath);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  return report;
}

export function formatABReport(report) {
  const lines = [];
  lines.push(
    `l1-frozen-prefix-ab · ${report.caseCount} case(s) · ${report.samplesPerArm} sample(s)/arm · model=${report.model}${report.dryRun ? " [DRY-RUN]" : ""}`,
  );
  for (const c of report.cases) {
    const histTools = c.historicalAction?.toolNames?.join(", ") || "(text only)";
    lines.push(`\nCase [${c.id}] ${c.label} (historical T${c.turn}: ${histTools})`);
    for (const arm of c.arms) {
      const s0 = arm.samples[0];
      const revInfo = s0?.swappedAddendumRev ? `rev=${s0.swappedAddendumRev}` : `rev=${s0?.originalJeitoRev ?? "none"}`;
      if (report.dryRun) {
        const cueInfo = s0?.cueInjection?.injected
          ? `, cueInjected=${s0.cueInjection.targetRole}(${s0.cueInjection.cueTokens}tok)`
          : "";
        lines.push(
          `  - ${arm.armLabel} (${revInfo}): prefix=${s0.prefixEntryCount} entries, lineage=${s0.lineageVerified ? "OK" : "BROKEN"}, swappedSys=${s0.systemEntriesSwapped}, prompt=${s0.promptSource}${cueInfo}`,
        );
      } else {
        const dist = Object.entries(arm.summary.firstToolDist)
          .map(([k, v]) => `${k}:${v}`)
          .join(", ");
        lines.push(
          `  - ${arm.armLabel} (${revInfo}): ok=${arm.summary.okCount}/${arm.summary.total} jeitoWin=${arm.summary.jeitoWinRate ?? "n/a"} bashEscape=${arm.summary.bashEscapeRate ?? "n/a"} firstTools=[${dist}]`,
        );
      }
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const opts = {
    casesPath: null,
    sessionPath: null,
    turn: null,
    appendSystem: null,
    strategyPath: null,
    armA: null,
    armB: null,
    armALabel: null,
    armBLabel: null,
    samples: 1,
    model: process.env.JEITO_EVAL_MODEL ?? "",
    thinking: "high",
    cwd: null,
    continuePrompt: DEFAULT_CONTINUE_PROMPT,
    timeoutMs: 120_000,
    dryRun: false,
    json: false,
    outPath: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cases" && i + 1 < argv.length) opts.casesPath = argv[++i];
    else if (a === "--session" && i + 1 < argv.length) opts.sessionPath = argv[++i];
    else if (a === "--turn" && i + 1 < argv.length) opts.turn = Number(argv[++i]);
    else if (a === "--append-system" && i + 1 < argv.length) opts.appendSystem = argv[++i];
    else if (a === "--strategy" && i + 1 < argv.length) opts.strategyPath = argv[++i];
    else if ((a === "--arm-a" || a === "--baseline-append-system") && i + 1 < argv.length) opts.armA = argv[++i];
    else if ((a === "--arm-b" || a === "--candidate-append-system") && i + 1 < argv.length) opts.armB = argv[++i];
    else if (a === "--arm-a-label" && i + 1 < argv.length) opts.armALabel = argv[++i];
    else if (a === "--arm-b-label" && i + 1 < argv.length) opts.armBLabel = argv[++i];
    else if (a === "--samples" && i + 1 < argv.length) opts.samples = Number(argv[++i]);
    else if (a === "--model" && i + 1 < argv.length) opts.model = argv[++i];
    else if (a === "--thinking" && i + 1 < argv.length) opts.thinking = argv[++i];
    else if (a === "--cwd" && i + 1 < argv.length) opts.cwd = argv[++i];
    else if (a === "--continue-prompt" && i + 1 < argv.length) opts.continuePrompt = argv[++i];
    else if (a === "--timeout-ms" && i + 1 < argv.length) opts.timeoutMs = Number(argv[++i]);
    else if (a === "--out" && i + 1 < argv.length) opts.outPath = argv[++i];
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: l1-frozen-prefix-ab.mjs [options]",
          "  --cases <file.json>              JSON array (or { cases: [...] }) of { id, session, turn, expectedTools?, forbiddenTools? }",
          "  --session <path.jsonl>           Single historical session JSONL",
          "  --turn <T>                       1-based inflection assistant turn (forks 1..(T-1) right before T)",
          "  --append-system <file>           Swap <addendum> with <file> for single-arm evaluation",
          "  --strategy <file.yaml>           3-Arm counterfactual prefix eval (Baseline vs equal-token Sham vs Treatment)",
          "  --arm-a <file> / --arm-b <file>  Paired A/B <addendum> comparison files",
          "  --samples <N>                    Single-turn completions per arm (default 1; e.g. 3)",
          "  --model <provider/id>            Model ID (default $JEITO_EVAL_MODEL or Pi default)",
          "  --thinking <level>               Thinking level (default high)",
          "  --dry-run                        Verify prefix slicing, lineage & addendum swap without LLM calls",
          "  --out <path.json>                Write full JSON report to file",
          "  --json                           Print JSON report to stdout",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  return opts;
}

const isCli =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  const report = await runFrozenPrefixAB(cliOpts);
  if (cliOpts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatABReport(report));
  }
}
