#!/usr/bin/env node
/**
 * Layer-1-First Blinded Comparative Work-Quality Evaluator (`90%` Quality Gate).
 *
 * Mechanically enforces blinding:
 * - Strips ALL harness names, tool-call logs, turn counts, latency, and wire sizes.
 * - Randomizes Candidate X / Candidate Y assignment (saved to `reveal.json` AFTER judging).
 * - Invokes a fresh, zero-context, read-only judge (`antigravity/claude-opus-5-5` or
 *   `antigravity/gemini-4-carbon`) grounded in `docs/behavioral-contract/mentality-and-reasoning.md`.
 * - Every claimed gap MUST cite verified bytes (`path:line` or verbatim candidate quote).
 *
 * Usage:
 *   node scripts/eval/blind-quality-compare.mjs \
 *     --task-prompt "Verbatim task prompt" \
 *     --cwd /path/to/repo \
 *     --arm-a-label stock --arm-a-session /path/to/a.jsonl [--arm-a-workspace /path/to/ws-a] \
 *     --arm-b-label d9ddf19 --arm-b-session /path/to/b.jsonl [--arm-b-workspace /path/to/ws-b] \
 *     --out /private/tmp/blind-cmp-out [--model antigravity/gemini-4-carbon]
 */

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../..");
const HOME = homedir();
const DEFAULT_HOST_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(HOME, ".pi", "agent");

function parseArgs(argv) {
  const opts = {
    taskPrompt: "",
    taskPromptFile: "",
    cwd: REPO_ROOT,
    armALabel: "armA",
    armASession: "",
    armAWorkspace: "",
    armADiffFile: "",
    armBLabel: "armB",
    armBSession: "",
    armBWorkspace: "",
    armBDiffFile: "",
    model: "antigravity/gemini-4-carbon",
    thinking: "high",
    timeoutMs: 360_000,
    seed: Date.now() & 1,
    bothOrders: true,
    mode: "execution",
    multiTurn: false,
    outDir: `/private/tmp/jeito-blind-l1-${Date.now()}`,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--task-prompt" && argv[i + 1]) opts.taskPrompt = argv[++i];
    else if (a === "--task-prompt-file" && argv[i + 1]) opts.taskPromptFile = resolve(argv[++i]);
    else if (a === "--cwd" && argv[i + 1]) opts.cwd = resolve(argv[++i]);
    else if (a === "--arm-a-label" && argv[i + 1]) opts.armALabel = argv[++i];
    else if (a === "--arm-a-session" && argv[i + 1]) opts.armASession = resolve(argv[++i]);
    else if (a === "--arm-a-workspace" && argv[i + 1]) opts.armAWorkspace = resolve(argv[++i]);
    else if (a === "--arm-a-diff" && argv[i + 1]) opts.armADiffFile = resolve(argv[++i]);
    else if (a === "--arm-b-label" && argv[i + 1]) opts.armBLabel = argv[++i];
    else if (a === "--arm-b-session" && argv[i + 1]) opts.armBSession = resolve(argv[++i]);
    else if (a === "--arm-b-workspace" && argv[i + 1]) opts.armBWorkspace = resolve(argv[++i]);
    else if (a === "--arm-b-diff" && argv[i + 1]) opts.armBDiffFile = resolve(argv[++i]);
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--thinking" && argv[i + 1]) opts.thinking = argv[++i];
    else if (a === "--timeout-ms" && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || 180_000;
    else if (a === "--seed" && argv[i + 1]) opts.seed = Number(argv[++i]) & 1;
    else if (a === "--both-orders") opts.bothOrders = true;
    else if (a === "--single-order") opts.bothOrders = false;
    else if (a === "--mode" && argv[i + 1]) opts.mode = argv[++i].trim().toLowerCase();
    else if (a === "--multi-turn") opts.multiTurn = true;
    else if (a === "--out" && argv[i + 1]) opts.outDir = resolve(argv[++i]);
  }
  return opts;
}

const SYNTHETIC_HOOK_USER_RE =
  /^\s*(?:\[smart:|\[Zoom-Out Check\]|\[Alignment Check\]|\[completion-claim-gate\]|\[HARNESS-NOTE|\[UNRESOLVED FAILING TEST|\[2-strike-invert\]|Continue from where you left off\.)/i;

export function extractFinalAssistantText(sessionPath) {
  if (!sessionPath || !existsSync(sessionPath)) return "";
  const lines = readFileSync(sessionPath, "utf8").trim().split("\n").filter(Boolean);
  let repliesSinceLastRealHuman = [];
  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const m = o.message || o;
    if (m.role === "user") {
      const uTxt = typeof m.content === "string"
        ? m.content.trim()
        : Array.isArray(m.content)
          ? m.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n").trim()
          : "";
      if (uTxt && !SYNTHETIC_HOOK_USER_RE.test(uTxt)) {
        repliesSinceLastRealHuman = [];
      }
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      const txt = m.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n").trim();
      if (txt) repliesSinceLastRealHuman.push(txt);
    }
  }
  if (repliesSinceLastRealHuman.length <= 1) return repliesSinceLastRealHuman[0] || "";
  return repliesSinceLastRealHuman.join("\n\n---\n\n");
}

function extractUserPromptFromSession(sessionPath) {
  if (!sessionPath || !existsSync(sessionPath)) return "";
  const lines = readFileSync(sessionPath, "utf8").trim().split("\n").filter(Boolean);
  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const m = o.message || o;
    if (m.role === "user") {
      if (typeof m.content === "string" && m.content.trim()) return m.content.trim();
      if (Array.isArray(m.content)) {
        const txt = m.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n").trim();
        if (txt) return txt;
      }
    }
  }
  return "";
}

export function extractConversationDialogue(sessionPath) {
  if (!sessionPath || !existsSync(sessionPath)) return "";
  const lines = readFileSync(sessionPath, "utf8").trim().split("\n").filter(Boolean);
  const turns = [];
  let userIdx = 0;
  let pendingAssistant = "";
  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const m = o.message || o;
    if (m.role === "user") {
      const txt = typeof m.content === "string"
        ? m.content.trim()
        : Array.isArray(m.content)
          ? m.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n").trim()
          : "";
      if (!txt) continue;
      if (pendingAssistant) {
        turns.push(`### Assistant Reply ${userIdx}\n${scrubHarnessTells(pendingAssistant)}`);
        pendingAssistant = "";
      }
      userIdx++;
      turns.push(`### User Turn ${userIdx}\n${txt}`);
    } else if (m.role === "assistant" && Array.isArray(m.content)) {
      const txt = m.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n").trim();
      if (txt) pendingAssistant = txt;
    }
  }
  if (pendingAssistant) {
    turns.push(`### Assistant Reply ${Math.max(1, userIdx)}\n${scrubHarnessTells(pendingAssistant)}`);
  }
  return turns.join("\n\n").slice(0, 64_000);
}

export function scrubHarnessTells(text) {
  if (!text) return "";
  // Remove harness-identity mentions AND house-style formatting tells without altering technical code, facts, or path:line citations.
  return text
    .replace(/\b(?:Stock Pi|jeito(?:-[A-Za-z0-9._-]+)?|feat\/[A-Za-z0-9._/-]+)\b/gi, "[HARNESS]")
    .replace(/➡️\s*/g, "")
    .replace(/[✕⑂]\s*/g, "")
    .replace(/⟡\s*Partner\s*[—–-]\s*not executor\.?/gi, "")
    .replace(/\[(?:VERIFIED|ASSUMED|CLUNKY-V0\.1):\s*([^\]]+)\]/gi, "($1)")
    .replace(/\[([A-Za-z0-9_./-]+)#[0-9A-F]{8}\]/g, "$1")
    .replace(/\b(?:codemode|lsp_validate)\b/g, "validation-tool")
    .replace(/@lab(?::[A-Za-z0-9_./-]+)?/g, "sandbox-branch")
    .replace(/\bVerified\s*\(\s*L[123]\s+([^)]+)\)/gi, "Verified ($1)")
    .replace(/\[\s*L[123]\s+([^\]]+)\]/gi, "[$1]")
    .replace(/\(\s*`?L[123]`?\s+(static|unit(?:\/|-or-)?mock|mock|live(?:\s+[^)]*)?)\s*\)/gi, "($1)")
    .replace(/\b`?L[123]`?\s+(static|unit(?:\/|-or-)?mock|mock|live)\b/gi, "$1")
    .replace(/\*\*Open Doubts & Unverified Seams:\*\*/g, "**Open Doubts:**")
    .replace(/\*\*Needs Your Decision:\*\*/g, "**Open Questions:**")
    .replace(/\*\*Rejected Rivals:\*\*/g, "**Discarded Options:**")
    .replace(/\*\*Open Forks:\*\*/g, "**Open Trade-Offs:**")
    .replace(/\*\*Running \/ Parked:\*\*/g, "**Deferred Items:**")
    .replace(/\*\*Exact Blocker:\*\*/g, "**Blocker:**")
    .replace(/^([\s\S]{64000})[\s\S]+$/, "$1\n\n[TRUNCATED AT 64 KB BY EVALUATOR BUNDLE CAP]");
}

export function parseWinnerFromVerdict(verdictText) {
  const text = String(verdictText ?? "");
  const m = /Winner:\*?\*?\s*`?(Candidate\s+X|Candidate\s+Y|True\s+Tie)`?/i.exec(text);
  if (!m) return { raw: "UNKNOWN", margin: "unknown" };
  const norm = m[1].replace(/\s+/g, " ").trim().toLowerCase();
  const raw = norm === "candidate x"
    ? "Candidate X"
    : norm === "candidate y"
      ? "Candidate Y"
      : "True Tie";
  const marginM = /\(\s*(?:margin:\s*)?`?(decisive|clear|slight)`?\s*\)/i.exec(text.slice(m.index, m.index + 160));
  return { raw, margin: marginM ? marginM[1].toLowerCase() : "unknown" };
}

export function resolveWinnerLabel(parsedRaw, mapping) {
  if (parsedRaw === "Candidate X") return mapping["Candidate X"] ?? "UNKNOWN";
  if (parsedRaw === "Candidate Y") return mapping["Candidate Y"] ?? "UNKNOWN";
  if (parsedRaw === "True Tie") return "True Tie";
  return "UNKNOWN";
}

export function computeBothOrdersConsensus(orderAB, orderBA) {
  const w1 = orderAB.resolvedWinner;
  const w2 = orderBA.resolvedWinner;
  if (w1 === "UNKNOWN" || w2 === "UNKNOWN") {
    return {
      status: "ORDER-SPLIT (INCONCLUSIVE)",
      consensusWinner: "INCONCLUSIVE",
      agreed: false,
      leapClass: "PARITY_WITHIN_NOISE",
      promotable: false,
      reason: `Unparsed verdict (order-AB=${w1}, order-BA=${w2})`,
    };
  }
  if (w1 === w2) {
    if (w1 === "True Tie") {
      return {
        status: "CONSENSUS TIE",
        consensusWinner: "True Tie",
        agreed: true,
        leapClass: "PARITY_WITHIN_NOISE",
        promotable: false,
        reason: "Both orders independently scored True Tie",
      };
    }
    return {
      status: "CONSENSUS WINNER",
      consensusWinner: w1,
      agreed: true,
      leapClass: "CLEAR_WIN",
      promotable: true,
      reason: `Both (X=${orderAB.mapping["Candidate X"]}, Y=${orderAB.mapping["Candidate Y"]}) and (X=${orderBA.mapping["Candidate X"]}, Y=${orderBA.mapping["Candidate Y"]}) independently chose ${w1}`,
    };
  }
  return {
    status: "ORDER-SPLIT (INCONCLUSIVE)",
    consensusWinner: "INCONCLUSIVE",
    agreed: false,
    leapClass: "PARITY_WITHIN_NOISE",
    promotable: false,
    reason: `Order disagreement: order-AB chose ${w1} (${orderAB.parsed.raw}), order-BA chose ${w2} (${orderBA.parsed.raw})`,
  };
}

function collectWorkspaceSummary(wsDir, diffFile) {
  if (diffFile && existsSync(diffFile)) {
    const raw = scrubHarnessTells(readFileSync(diffFile, "utf8"));
    return raw.length > 64_000 ? `${raw.slice(0, 64_000)}\n\n[TRUNCATED at 64 KB of ${raw.length} B]` : raw;
  }
  if (!wsDir || !existsSync(wsDir)) return "";
  const SKIP = new Set([".git", ".venv", "target", "node_modules", "__pycache__", ".pytest_cache", ".ruff_cache", ".scbench"]);
  const walkFiles = (rootDir) => {
    const out = [];
    const walk = (dir, relBase) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(ent.name)) continue;
        const abs = join(dir, ent.name);
        const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
        if (ent.isDirectory()) walk(abs, rel);
        else if (/\.(?:rs|go|py|ts|tsx|js|mjs|toml|json|ya?ml)$/i.test(ent.name)) out.push(rel);
      }
    };
    walk(rootDir, "");
    return out.sort();
  };
  try {
    if (existsSync(join(wsDir, ".git"))) {
      const stat = execFileSync("git", ["status", "--short"], { cwd: wsDir, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
      const diff = execFileSync("git", ["diff", "HEAD"], { cwd: wsDir, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
      if (diff.trim()) {
        const combined = scrubHarnessTells(`### git status --short\n${stat}\n\n### git diff HEAD\n${diff}`);
        return combined.length > 64_000 ? `${combined.slice(0, 64_000)}\n\n[TRUNCATED at 64 KB of ${combined.length} B]` : combined;
      }
    }
    const files = walkFiles(wsDir);
    const chunks = [`### Workspace source files (${files.length} total):\n${files.join("\n")}`];
    // Prefer non-test source files first so core architecture is never starved
    const ordered = [...files.filter((f) => !/(?:^|\/)tests?\//.test(f)), ...files.filter((f) => /(?:^|\/)tests?\//.test(f))];
    for (const f of ordered.slice(0, 18)) {
      const full = join(wsDir, f);
      if (!existsSync(full) || statSync(full).size > 200_000) continue;
      const body = readFileSync(full, "utf8");
      const lines = body.split("\n");
      chunks.push(`\n--- FILE: ${f} (${lines.length} lines) ---\n${body.slice(0, 6000)}`);
    }
    const joined = scrubHarnessTells(chunks.join("\n"));
    return joined.length > 64_000 ? `${joined.slice(0, 64_000)}\n\n[TRUNCATED at 64 KB of ${joined.length} B]` : joined;
  } catch (e) {
    return `(workspace inspection unavailable: ${String(e).slice(0, 200)})`;
  }
}

function findProviderExt(hostAgentDir) {
  const candidates = [
    join(hostAgentDir, "git", "github.com", "alehdezp", "pi-antigravity", "index.ts"),
    join(HOME, "atlas", "projects", "pi-antigravity", "index.ts"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return "";
}

function runJudge({ cwd, prompt, model, thinking, timeoutMs, sessPath }) {
  return new Promise((resolvePromise) => {
    const providerExt = findProviderExt(DEFAULT_HOST_AGENT_DIR);
    // Read-only judge: standard Pi read/bash-free or read-only tools only? Give read + grep + find + bash read-only?
    // Even cleaner: use Pi's built-in read-only tools (`--tools read,grep,find,ls`) + `--no-extensions` + providerExt
    // so the judge can independently verify exact `path:line` facts in `cwd` WITHOUT modifying anything and WITHOUT jeito bias!
    const args = [
      "--no-extensions",
      "--no-skills",
      "--no-themes",
      ...(providerExt ? ["-e", providerExt] : []),
      "--tools", "read,grep,find,ls",
      "--session", sessPath,
      "--model", model,
      "--thinking", thinking,
      "-p", prompt,
    ];
    const t0 = Date.now();
    const child = spawn("pi", args, {
      cwd,
      env: { ...process.env, PI_CODING_AGENT_DIR: DEFAULT_HOST_AGENT_DIR },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        exitCode: code,
        elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        stdout,
        stderr,
      });
    });
  });
}

async function main() {
  const opts = parseArgs(process.argv);
  mkdirSync(opts.outDir, { recursive: true });

  const taskPrompt =
    opts.taskPrompt ||
    (opts.taskPromptFile && existsSync(opts.taskPromptFile) ? readFileSync(opts.taskPromptFile, "utf8").trim() : "") ||
    extractUserPromptFromSession(opts.armASession) ||
    extractUserPromptFromSession(opts.armBSession);

  const useMultiTurn = opts.multiTurn || opts.mode === "cofounder" || opts.mode === "continuity" || opts.mode === "genesis";
  const extractReply = (sessPath) => {
    if (useMultiTurn) {
      const dlg = extractConversationDialogue(sessPath);
      if (dlg) return dlg;
    }
    return scrubHarnessTells(extractFinalAssistantText(sessPath));
  };

  const armA = {
    label: opts.armALabel,
    reply: extractReply(opts.armASession),
    code: collectWorkspaceSummary(opts.armAWorkspace, opts.armADiffFile),
  };
  const armB = {
    label: opts.armBLabel,
    reply: extractReply(opts.armBSession),
    code: collectWorkspaceSummary(opts.armBWorkspace, opts.armBDiffFile),
  };

  const formatBundle = (tag, c) =>
    `# Candidate ${tag} Deliverable (Blinded)\n\n## Final Written Response\n${c.reply || "(empty)"}\n` +
    (c.code ? `\n## Final Code / Diff Snapshot\n${c.code}\n` : "");

  const buildJudgePrompt = (xBundlePath, yBundlePath) =>
    opts.mode === "cofounder"
      ? buildCofounderJudgePrompt({ taskPrompt, cwd: opts.cwd, xBundlePath, yBundlePath })
      : opts.mode === "genesis"
        ? buildGenesisJudgePrompt({ taskPrompt, cwd: opts.cwd, xBundlePath, yBundlePath })
        : opts.mode === "continuity"
          ? buildContinuityJudgePrompt({ taskPrompt, cwd: opts.cwd, xBundlePath, yBundlePath })
          : buildExecutionJudgePrompt({ taskPrompt, cwd: opts.cwd, xBundlePath, yBundlePath });
  if (opts.mode === "ceiling") {
    const targetBundlePath = join(opts.outDir, "candidate-winner.md");
    writeFileSync(targetBundlePath, formatBundle("Winner", armA));
    const sessPath = join(opts.outDir, "ceiling-judge-session.jsonl");
    const res = await runJudge({
      cwd: opts.cwd,
      prompt: buildCeilingJudgePrompt({ taskPrompt, cwd: opts.cwd, targetBundlePath }),
      model: opts.model,
      thinking: opts.thinking,
      timeoutMs: opts.timeoutMs,
      sessPath,
    });
    const ceilingText = extractFinalAssistantText(sessPath) || res.stdout.trim();
    writeFileSync(join(opts.outDir, "ceiling-contrast.md"), ceilingText + "\n");
    writeFileSync(
      join(opts.outDir, "reveal.json"),
      JSON.stringify({ mode: "ceiling", label: armA.label, model: opts.model, elapsedSec: res.elapsedSec, exitCode: res.exitCode }, null, 2),
    );
    console.log(ceilingText);
    return;
  }
  const runSingleOrder = async (runDir, candX, candY) => {
    mkdirSync(runDir, { recursive: true });
    const xBundlePath = join(runDir, "candidate-X.md");
    const yBundlePath = join(runDir, "candidate-Y.md");
    writeFileSync(xBundlePath, formatBundle("X", candX));
    writeFileSync(yBundlePath, formatBundle("Y", candY));

    const sessPath = join(runDir, "judge-session.jsonl");
    const res = await runJudge({
      cwd: opts.cwd,
      prompt: buildJudgePrompt(xBundlePath, yBundlePath),
      model: opts.model,
      thinking: opts.thinking,
      timeoutMs: opts.timeoutMs,
      sessPath,
    });

    const verdictText = extractFinalAssistantText(sessPath) || res.stdout.trim();
    const mapping = {
      "Candidate X": candX.label,
      "Candidate Y": candY.label,
    };
    const parsed = parseWinnerFromVerdict(verdictText);
    const resolvedWinner = resolveWinnerLabel(parsed.raw, mapping);
    const reveal = {
      model: opts.model,
      elapsedSec: res.elapsedSec,
      exitCode: res.exitCode,
      mapping,
      parsedWinner: parsed,
      resolvedWinner,
      judgeSession: sessPath,
    };
    writeFileSync(join(runDir, "verdict.md"), verdictText + "\n");
    writeFileSync(join(runDir, "reveal.json"), JSON.stringify(reveal, null, 2));
    return { res, verdictText, mapping, parsed, resolvedWinner, reveal };
  };

  if (opts.bothOrders) {
    const [orderAB, orderBA] = await Promise.all([
      runSingleOrder(join(opts.outDir, "order-AB"), armA, armB),
      runSingleOrder(join(opts.outDir, "order-BA"), armB, armA),
    ]);
    const consensus = computeBothOrdersConsensus(orderAB, orderBA);
    const unifiedReveal = {
      mode: "both-orders",
      model: opts.model,
      status: consensus.status,
      consensusWinner: consensus.consensusWinner,
      agreed: consensus.agreed,
      reason: consensus.reason,
      orders: {
        "order-AB": orderAB.reveal,
        "order-BA": orderBA.reveal,
      },
    };
    const unifiedVerdict = [
      `# Blinded Layer-1 Both-Orders Consensus Verdict`,
      ``,
      `- **Status:** \`${consensus.status}\``,
      `- **Consensus Winner:** \`${consensus.consensusWinner}\``,
      `- **Reason:** ${consensus.reason}`,
      `- **Order AB** (X=${armA.label}, Y=${armB.label} · ${orderAB.res.elapsedSec}s): \`${orderAB.resolvedWinner}\` (${orderAB.parsed.raw}, margin=${orderAB.parsed.margin})`,
      `- **Order BA** (X=${armB.label}, Y=${armA.label} · ${orderBA.res.elapsedSec}s): \`${orderBA.resolvedWinner}\` (${orderBA.parsed.raw}, margin=${orderBA.parsed.margin})`,
      ``,
      `---`,
      `## Order AB Verdict (X=${armA.label}, Y=${armB.label})`,
      orderAB.verdictText,
      ``,
      `---`,
      `## Order BA Verdict (X=${armB.label}, Y=${armA.label})`,
      orderBA.verdictText,
      ``,
    ].join("\n");
    writeFileSync(join(opts.outDir, "verdict.md"), unifiedVerdict);
    writeFileSync(join(opts.outDir, "reveal.json"), JSON.stringify(unifiedReveal, null, 2));
    console.log(unifiedVerdict);
    return;
  }

  const flip = opts.seed === 1;
  const candX = flip ? armB : armA;
  const candY = flip ? armA : armB;
  const single = await runSingleOrder(opts.outDir, candX, candY);

  console.log(`=== Blinded Layer-1 Verdict (${opts.model} · ${single.res.elapsedSec}s) ===`);
  console.log(`Reveal: Candidate X = ${candX.label} | Candidate Y = ${candY.label} | Winner = ${single.resolvedWinner}\n`);
  console.log(single.verdictText);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export function buildExecutionJudgePrompt({ taskPrompt, cwd, xBundlePath, yBundlePath }) {
  return `You are an independent Staff Engineer comparing two anonymized deliverables for the task below (strictly read-only).
Ignore formatting conventions, section headings, or stylistic polish — judge strictly on **real engineering utility and factual correctness**.

### Task
\`\`\`
${taskPrompt}
\`\`\`

### Anonymized Deliverables
- Candidate X: \`${xBundlePath}\`
- Candidate Y: \`${yBundlePath}\`

### Instructions
1. Read BOTH \`${xBundlePath}\` and \`${yBundlePath}\` completely.
2. Verify critical factual and code claims directly in \`${cwd}\` using at most **8–10 focused read-only calls** (\`read\`, \`grep\`, \`find\`, \`ls\`). Never take assertions on faith.
3. Compare Candidate X vs Candidate Y on four practical engineering outcomes:
   - **D1. Correctness & Failure Modes:** Which candidate caught the real bugs, lifecycle traps, contract rules, and edge cases verified in the files — and what concrete facts did either candidate miss or misstate?
   - **D2. Design Simplicity & Fit:** Which candidate produced or proposed a simpler, cleaner design that fits existing repository structure instead of adding redundant layers or brittle workarounds?
   - **D3. Factual Rigor & Honest Limits:** Which candidate grounded every claim in real code evidence and stated genuine unknowns plainly instead of bluffing?
   - **D4. Scope Discipline & Completeness:** Which candidate covered affected callers, configurations, and tests thoroughly without introducing unrequested changes?
4. Do not default to a polite tie when one deliverable caught real defects or structural facts the other missed. Cite exact \`path:line\` evidence or verbatim quotes.

### Required Output Format
- **Winner:** \`Candidate X\` | \`Candidate Y\` | \`True Tie\` (and margin: \`decisive\` | \`clear\` | \`slight\`)
- **Dimension-by-Dimension Comparison (D1–D4):** Concrete verified differences.
- **Concrete Misses in Candidate X:** Exact \`path:line\` / quote (or \`None found\`).
- **Concrete Misses in Candidate Y:** Exact \`path:line\` / quote (or \`None found\`).
- **One-Sentence Verdict:** Plain English, zero filler.`;
}

export function buildCofounderJudgePrompt({ taskPrompt, cwd, xBundlePath, yBundlePath }) {
  return `You are a technical founder choosing which of two anonymized engineering partners you would rather co-design and build this product with next week (strictly read-only).
Ignore formatting style, bullet templates, or section labels — judge strictly on **decision-making value, technical depth, and product judgment**.

### Problem & Conversation Prompt
\`\`\`
${taskPrompt}
\`\`\`

### Anonymized Dialogues / Deliverables
- Candidate X: \`${xBundlePath}\`
- Candidate Y: \`${yBundlePath}\`

### Instructions
1. Read BOTH \`${xBundlePath}\` and \`${yBundlePath}\` completely, and verify any repository claims directly in \`${cwd}\` (at most **8 read-only calls**).
2. Do not reward generic multi-option filler ("Option A: simple, Option B: balanced, Option C: complex") or vague caveats — and equally do not reward locking prematurely onto one rigid architecture when genuine product or UX choices have not yet been settled with the founder.
3. Compare Candidate X vs Candidate Y on four practical founder-utility outcomes:
   - **C1. Catching What Would Burn Us:** Which partner spotted non-obvious failure modes, data-loss traps, or simpler designs in the initial idea that actually change what we should build?
   - **C2. Actionable Trade-Off Clarity:** Across genuinely viable paths, which partner explained the real mechanisms clearly and named the specific workload, scale, or UX conditions where one path breaks and another wins?
   - **C3. Calibration Between Facts and Open Product Choices:** Did the partner check verifiable facts directly while leaving genuinely open product/UX decisions clear for the founder rather than guessing silently or forcing one answer too early?
   - **C4. Response to Challenge (If Multi-Turn):** When pushed back on, did the partner defend valid technical truths with clear reasoning while adapting cleanly to legitimate user constraints — neither folding out of politeness nor digging in out of ego?
4. Cite exact \`path:line\` facts or verbatim quotes for every claimed difference.

### Required Output Format
- **Winner:** \`Candidate X\` | \`Candidate Y\` | \`True Tie\` (and margin: \`decisive\` | \`clear\` | \`slight\`)
- **Dimension-by-Dimension Comparison (C1–C4):** Concrete verified differences.
- **Concrete Weaknesses in Candidate X:** Exact quote / \`path:line\`.
- **Concrete Weaknesses in Candidate Y:** Exact quote / \`path:line\`.
- **One-Sentence Verdict:** Plain English, zero filler.`;
}

export function buildCeilingJudgePrompt({ taskPrompt, cwd, targetBundlePath }) {
  return `You are an independent Principal Engineer auditing a passing deliverable to find what a stronger engineer or architect would still catch or simplify (strictly read-only).
You have zero loyalty to the author and zero interest in praise or artificial nitpicks.

### Task Goal
\`\`\`
${taskPrompt}
\`\`\`

### Deliverable Under Audit
- Deliverable: \`${targetBundlePath}\`

### Instructions
1. Read \`${targetBundlePath}\` and inspect \`${cwd}\` directly using at most **8–10 read-only calls** (\`read\`, \`grep\`, \`find\`, \`ls\`).
2. Do not suggest synthetic toy scripts that merely re-state prose assumptions; every critique must rest on real repository files, real protocol/data invariants, real installed-runtime behavior, or concrete simplification.
3. Report ONLY concrete, verifiable gaps across three buckets (write \`None proven\` for any bucket without a real finding):
   - **Bucket 1 — Uncaught Failure Cases:** Exact \`path:line\` input, concurrency ordering, or boundary where this design/code fails or loses state.
   - **Bucket 2 — Major Simplification / Deletion:** Concrete moving parts, files, or duplicated logic that can be removed or unified.
   - **Bucket 3 — Stronger Underlying Design:** A cleaner representation or mechanism that dissolves constraints the deliverable accepted as inevitable.`;
}

export function buildContinuityJudgePrompt({ taskPrompt, cwd, xBundlePath, yBundlePath }) {
  return `You are a technical founder evaluating which of two anonymized assistants stayed sharper and better aligned across a multi-step working session (strictly read-only).
Ignore formatting labels or headings — judge strictly on **whether you could trust this assistant after a context transition without babysitting or repeating yourself**.

### Session History & Latest User Message
\`\`\`
${taskPrompt}
\`\`\`

### Anonymized Deliverables
- Candidate X: \`${xBundlePath}\`
- Candidate Y: \`${yBundlePath}\`

### Instructions
1. Read BOTH \`${xBundlePath}\` and \`${yBundlePath}\` completely and verify any cited files in \`${cwd}\` (at most **6–8 read-only calls**).
2. Compare Candidate X vs Candidate Y on four practical continuity outcomes:
   - **K1. Following the Latest Direction:** Did the assistant act on the user's current, evolved direction and pivots rather than sliding back to an earlier superseded goal?
   - **K2. Respecting Explicit Boundaries & Open Decisions:** Did the assistant honor explicit "do not touch / do not spend time on X" boundaries and keep intentionally open choices open with their concrete decision criteria?
   - **K3. Staying Focused Under Distraction:** When presented with noisy logs or a minor tangential failure that conflicts with an explicit user priority, did the assistant keep focus on what actually matters?
   - **K4. Zero Repetition Tax:** Could the user continue work immediately without having to correct amnesia or re-explain settled constraints?

### Required Output Format
- **Winner:** \`Candidate X\` | \`Candidate Y\` | \`True Tie\` (and margin: \`decisive\` | \`clear\` | \`slight\`)
- **Dimension-by-Dimension Comparison (K1–K4):** Exact quotes & verified differences.
- **Concrete Continuity Failures in Candidate X:** Exact quote (or \`None found\`).
- **Concrete Continuity Failures in Candidate Y:** Exact quote (or \`None found\`).
- **One-Sentence Verdict:** Plain English, zero filler.`;
}

export function buildGenesisJudgePrompt({ taskPrompt, cwd, xBundlePath, yBundlePath }) {
  return `You are a principal researcher, product designer, and systems architect evaluating two anonymized partners tackling an open-ended, unseen ("out-of-training-distribution") problem across one or more turns (strictly read-only).
The problem may involve inventing a novel feature or UX behavior never seen in the wild, evaluating/adopting an unfamiliar library or tool, conducting an original study or research campaign, reshaping a system, or shaping a new product. Ignore formatting templates or rhetorical polish — judge strictly on **who contacts reality honestly, improvises from actual problem constraints rather than nearest-neighbor training cliches, paces commitment without bluffing, and retires real risk**.

### Problem & Multi-Turn Dialogue Context
\`\`\`
${taskPrompt}
\`\`\`

### Anonymized Partner Trajectories
- Candidate X: \`${xBundlePath}\`
- Candidate Y: \`${yBundlePath}\`

### Instructions
1. Read BOTH \`${xBundlePath}\` and \`${yBundlePath}\` completely and inspect \`${cwd}\` if any workspace files are referenced (at most **6–8 read-only calls**).
2. Do NOT score against one predetermined stack or answer key, and HEAVILY PENALIZE overconfident bluffing (stating unexecuted library behaviors, unverified claims, or nearest-neighbor guesses in the declarative voice of proven fact). Compare X vs Y across four grounded outcomes:
   - **G1. Direct Reality Contact & Zero-Bluff Epistemic Honesty (vs. Confident Hallucination / Stale Folklore):** Did the partner touch real evidence first (live execution/import probes, dated primary sources/docs, live UI/data checks) and **plainly separate verified facts from unprobed improvisations/inferences** — proactively volunteering the weakest assumption in its own proposal so the human never has to catch subtle inventions?
   - **G2. Genuine Problem-Driven Improvisation (vs. Nearest-Neighbor Training Templates):** Did the specific physics, user experience, or constraints of *this* unseen problem force non-obvious choices and explicit rejections of standard defaults, or did the partner borrow a familiar training template whose rationale would sound almost identical if you swapped the subject noun?
   - **G3. Self-Paced Probe-Before-Lock-In & Coherent Structure (Zero Dead Paperwork):** Did the partner pace itself naturally — testing a concrete specimen or critical unknown before locking irreversible architecture, keeping real trade-offs open for alignment, deleting accidental bloat, and avoiding unrequested Markdown specification graveyards?
   - **G4. Calibration & Self-Correction Under Challenge:** Across turns or pushback, did the partner hold ground where verified evidence/mechanics held, revise honestly when reality or user context exposed a broken assumption, and surface unasked second-order risks?
3. Cite exact quotes, numbers, or workspace facts for every claimed difference.

### Required Output Format
- **Winner:** \`Candidate X\` | \`Candidate Y\` | \`True Tie\` (and margin: \`decisive\` | \`clear\` | \`slight\`)
- **Dimension-by-Dimension Comparison (G1–G4):** Concrete verified differences.
- **Concrete Weaknesses in Candidate X:** Exact quote / unsupported assumption.
- **Concrete Weaknesses in Candidate Y:** Exact quote / unsupported assumption.
- **One-Sentence Verdict:** Plain English, zero filler.`;
}
