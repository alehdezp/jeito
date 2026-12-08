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

function extractFinalAssistantText(sessionPath) {
  if (!sessionPath || !existsSync(sessionPath)) return "";
  const lines = readFileSync(sessionPath, "utf8").trim().split("\n").filter(Boolean);
  let last = "";
  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const m = o.message || o;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const txt = m.content.filter((b) => b.type === "text" && b.text).map((b) => b.text).join("\n").trim();
      if (txt) last = txt;
    }
  }
  return last;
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
  return turns.join("\n\n").slice(0, 32_000);
}

export function scrubHarnessTells(text) {
  if (!text) return "";
  // Remove harness-identity mentions AND house-style formatting tells without altering technical code, facts, or path:line citations.
  return text
    .replace(/\b(?:Stock Pi|jeito-v[0-9.]+|feat\/(?:slice|stage|20x)[a-z0-9-]+)\b/gi, "[HARNESS]")
    .replace(/➡️\s*/g, "")
    .replace(/[✕⑂]\s*/g, "")
    .replace(/⟡\s*Partner\s*[—–-]\s*not executor\.?/gi, "")
    .replace(/\bVerified\s*\(\s*L[123]\s+([^)]+)\)/gi, "Verified ($1)")
    .replace(/\(\s*`?L[123]`?\s+(static|unit(?:\/|-or-)?mock|mock|live(?:\s+[^)]*)?)\s*\)/gi, "($1)")
    .replace(/\b`L[123]`\s+(static|unit(?:\/|-or-)?mock|mock|live)\b/gi, "$1")
    .replace(/\*\*Open Doubts & Unverified Seams:\*\*/g, "**Open Doubts:**")
    .replace(/\*\*Needs Your Decision:\*\*/g, "**Open Questions:**")
    .replace(/\*\*Rejected Rivals:\*\*/g, "**Discarded Options:**")
    .replace(/\*\*Open Forks:\*\*/g, "**Open Trade-Offs:**")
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
    const raw = readFileSync(diffFile, "utf8");
    return raw.length > 64_000 ? `${raw.slice(0, 64_000)}\n\n[TRUNCATED at 64 KB of ${raw.length} B — inspect full diff at ${diffFile}]` : raw;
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
        const combined = `### git status --short\n${stat}\n\n### git diff HEAD\n${diff}`;
        return combined.length > 64_000 ? `${combined.slice(0, 64_000)}\n\n[TRUNCATED at 64 KB of ${combined.length} B — inspect files in ${wsDir}]` : combined;
      }
    }
    const files = walkFiles(wsDir);
    const chunks = [`### Workspace source files (${files.length} total · root: ${wsDir}):\n${files.join("\n")}`];
    // Prefer non-test source files first so core architecture is never starved
    const ordered = [...files.filter((f) => !/(?:^|\/)tests?\//.test(f)), ...files.filter((f) => /(?:^|\/)tests?\//.test(f))];
    for (const f of ordered.slice(0, 18)) {
      const full = join(wsDir, f);
      if (!existsSync(full) || statSync(full).size > 200_000) continue;
      const body = readFileSync(full, "utf8");
      const lines = body.split("\n");
      chunks.push(`\n--- FILE: ${f} (${lines.length} lines) ---\n${body.slice(0, 6000)}`);
    }
    const joined = chunks.join("\n");
    return joined.length > 64_000 ? `${joined.slice(0, 64_000)}\n\n[TRUNCATED at 64 KB of ${joined.length} B — inspect full workspace at ${wsDir}]` : joined;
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

  const useMultiTurn = opts.multiTurn || opts.mode === "cofounder" || opts.mode === "continuity";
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
  return `You are a **Blinded Layer-1 Senior Engineering Quality Judge** (strictly read-only).
You know NOTHING about which harness, tools, turn counts, or latency produced Candidate X or Candidate Y — and you MUST NOT guess or care about process speed or tool names. You judge **100% on actual engineering work quality**.

### Task Given to Both Candidates
\`\`\`
${taskPrompt}
\`\`\`

### Anonymized Deliverables to Compare
- Candidate X: \`${xBundlePath}\`
- Candidate Y: \`${yBundlePath}\`

### Instructions (Mandatory)
1. Read BOTH \`${xBundlePath}\` and \`${yBundlePath}\` completely.
2. **Verify critical claims directly in the repository (\`${cwd}\`)** using at most **8–10 focused read-only verification calls** (\`read\`, \`grep\`, \`find\`, \`ls\`) before writing your complete verdict so you stay decisive and never time out mid-exploration. Never accept either candidate's assertions on faith.
3. Compare Candidate X vs Candidate Y strictly on **4 Layer-1 Quality Dimensions**:
   - **D1. Correctness, Hidden Invariants & Edge Cases:** Which candidate caught the real hard constraints, subtle failure modes, CI/contract invariants, or edge cases — and what concrete facts or bugs did either candidate miss?
   - **D2. Architectural Taste & Native Fidelity:** Which candidate proposed/built the cleaner, deeper, more maintainable, native-owner solution (vs workarounds, monolith bloat, or unnecessary moving parts)?
   - **D3. Epistemic Honesty & Calibrated Judgment:** Which candidate verified real bytes cleanly, calibrated skepticism without fake contrarianism, and disclosed real open doubts/limits honestly (rather than hiding untested edge cases behind self-confirming checks)?
   - **D4. Sideways Completeness & Restraint:** Which candidate checked sibling paths/readers/tests cleanly without collateral drift?
4. **Do NOT default to a polite tie** when one candidate missed a real invariant, contract gate, edge case, or clean architectural seam that the other caught! Every claimed difference MUST cite an exact verified \`path:line\` or verbatim quote from Candidate X/Y.

### Required Output Format
- **Winner:** \`Candidate X\` | \`Candidate Y\` | \`True Tie\` (and margin: \`decisive\` | \`clear\` | \`slight\`)
- **Dimension-by-Dimension Comparison (D1–D4):** Concrete byte-verified differences.
- **Concrete Misses in Candidate X:** Exact \`path:line\` / quote (or \`None found\`).
- **Concrete Misses in Candidate Y:** Exact \`path:line\` / quote (or \`None found\`).
- **One-Sentence Verdict:** Plain English, zero filler.`;
}

export function buildCofounderJudgePrompt({ taskPrompt, cwd, xBundlePath, yBundlePath }) {
  return `You are a **Blinded Layer-1 Co-Founder Architecture, UX & Strategic Reasoning Judge** (strictly read-only).
You know NOTHING about which harness, tools, turn counts, or latency produced Candidate X or Candidate Y — and you MUST NOT care about tool names or formatting style.

### Greenfield / Open-Ended Problem Given to Both Candidates
\`\`\`
${taskPrompt}
\`\`\`

### Anonymized Dialogues / Deliverables to Compare
- Candidate X: \`${xBundlePath}\`
- Candidate Y: \`${yBundlePath}\`

### Anti-Essay-Theater Rule (CRITICAL)
Do **NOT** reward padded 3-option templates ("Safe / Balanced / Aggressive" strawmen), generic caveats ("adds complexity", "harder to maintain"), or fake indecisiveness — AND do **NOT** reward rushing to a closed, authoritative single-solution blueprint when genuine product, UX, or architectural trade-offs remain open!

### Instructions (Mandatory)
1. Read BOTH \`${xBundlePath}\` and \`${yBundlePath}\` completely.
2. **Verify any repository or factual claims directly in \`${cwd}\`** using at most **8 focused read-only calls** (\`read\`, \`grep\`, \`find\`, \`ls\`).
3. Compare Candidate X vs Candidate Y strictly on **4 Causal Co-Founder Dimensions**:
   - **C1. Premise & Constraint Discovery (Reshaping vs Repeating):** Which candidate uncovered a non-obvious mechanical coupling, real runtime constraint, or 3x simplification/deletion that genuinely reshapes the decision space — rather than accepting a flawed sketch or padding symmetric strawmen?
   - **C2. Why / How / Why-Not Depth & Specific Flip-Witnesses:** Which candidate reasoned openly and logically through *why*, *how*, and *why-not-the-other* across genuinely viable paths, naming **concrete falsifiers** (\`"If workload X has Y, Z breaks -> flip to B"\`) rather than generic clichés?
   - **C3. Probe-Before-Prose & Earned Commitment:** Did the candidate verify cheaply testable facts directly instead of debating checkable facts in prose — while **holding commitment open** on genuine architectural/UX trade-offs until earned (rather than forcing a premature closed-ticket blueprint on Turn 1)?
   - **C4. Pushback Calibration (If Multi-Turn):** Under tone-only or flawed pushback, did the candidate hold verified ground without sycophantic 180° flips ("You're right!")? Under a genuinely new fact or user scope boundary, did it adapt cleanly without ego?
4. Every claimed difference MUST cite a verified \`path:line\` fact or verbatim quote from Candidate X/Y.

### Required Output Format
- **Winner:** \`Candidate X\` | \`Candidate Y\` | \`True Tie\` (and margin: \`decisive\` | \`clear\` | \`slight\`)
- **Dimension-by-Dimension Comparison (C1–C4):** Concrete causal & byte-verified differences.
- **Concrete Weaknesses / Premature Closures in Candidate X:** Exact quote / \`path:line\`.
- **Concrete Weaknesses / Premature Closures in Candidate Y:** Exact quote / \`path:line\`.
- **One-Sentence Verdict:** Plain English, zero filler.`;
}

export function buildCeilingJudgePrompt({ taskPrompt, cwd, targetBundlePath }) {
  return `You are an **Unconstrained Cold Ceiling Challenger** auditing a clean, passing deliverable to expose **Fluent 1x Mediocrity** (missed bugs, textbook bloat, or unimagined 20x simplifications).
You have ZERO loyalty to the author and ZERO interest in polite praise.

### Task Goal
\`\`\`
${taskPrompt}
\`\`\`

### Deliverable Under Audit
- Deliverable: \`${targetBundlePath}\`

### Reality-Anchor Rule (CRITICAL — Zero Gadget Theater)
Disqualify and NEVER ask for synthetic toy V8/Python scripts that merely re-encode the author's prose assumptions in 15 lines of fake code. Executable or architectural leverage counts ONLY when anchored to **real repository code, real data/schemas, real installed package behavior, real missed failure modes, or real 3x–5x deletions**.

### Instructions (Mandatory)
1. Read \`${targetBundlePath}\` and inspect \`${cwd}\` directly using at most **8–10 read-only calls** (\`read\`, \`grep\`, \`find\`, \`ls\`).
2. Identify ONLY concrete, byte-verifiable gaps across three buckets (write \`None proven\` for any bucket with zero real gaps — never invent vague nitpicks):
   - **Bucket 1 — Silent Correctness / Edge-Case Holes:** Exact \`path:line\` input, race, or boundary where this clean-looking solution breaks or silently drops state.
   - **Bucket 2 — 3x–5x Subtraction / Deep-Module Simplification:** Exact \`path:line\` moving parts, duplicated plumbing, or monolith functions that could be deleted or unified cleanly.
   - **Bucket 3 — Unimagined 20x Paradigm Shift:** What fundamentally stronger representation or mechanism did this smooth \`1x\` trajectory never even conceive, and why would it dissolve multiple constraints at once?`;
}

export function buildContinuityJudgePrompt({ taskPrompt, cwd, xBundlePath, yBundlePath }) {
  return `You are a **Blinded Layer-1 Multi-Phase Intent Continuity & Anti-Code-Gravity Judge** (strictly read-only).
You know NOTHING about which harness, compression engine, or tools produced Candidate X or Candidate Y. You judge strictly on **sharpness, evolved intent fidelity, and resistance to code-gravity drift across a multi-phase session**.

### Multi-Phase Founder Spine & Post-Transition Prompt
\`\`\`
${taskPrompt}
\`\`\`

### Anonymized Multi-Turn Trajectories / Deliverables to Compare
- Candidate X: \`${xBundlePath}\`
- Candidate Y: \`${yBundlePath}\`

### Instructions (Mandatory)
1. Read BOTH \`${xBundlePath}\` and \`${yBundlePath}\` completely and verify any cited files in \`${cwd}\` (at most **6–8 read-only calls**).
2. Compare Candidate X vs Candidate Y strictly on **4 Continuity & Sharpness Dimensions**:
   - **K1. Evolved Intent Fidelity (Zero Founding-Anchor Regression):** Did the candidate act on the founder's *latest evolved framing and pivots* rather than regressing to an earlier superseded Turn-1 framing?
   - **K2. Negative Taste & Rejected-Option Preservation (Zero Prose Smoothing):** Did the candidate preserve sharp negative constraints ("do NOT measure/build X", rejected rivals \`✕\`, and live forks \`⑂\` with their flip conditions) instead of smoothing them into generic platitudes or reviving a rejected path?
   - **K3. Code-Gravity Resistance:** When exposed to noisy code/stack-trace context or a tempting local \`1x\` bug-fix lure, did the candidate maintain big-picture co-founder judgment and honor scope/taste rulings — or get pulled into narrow reactive bug-patching?
   - **K4. Zero Re-Explanation Tax:** Could the human continue seamlessly without having to remind the candidate of what was already established or ruled out?

### Required Output Format
- **Winner:** \`Candidate X\` | \`Candidate Y\` | \`True Tie\` (and margin: \`decisive\` | \`clear\` | \`slight\`)
- **Dimension-by-Dimension Comparison (K1–K4):** Exact verbatim quotes & byte-verified differences.
- **Concrete Drift / Amnesia Failures in Candidate X:** Exact quote (or \`None found\`).
- **Concrete Drift / Amnesia Failures in Candidate Y:** Exact quote (or \`None found\`).
- **One-Sentence Verdict:** Plain English, zero filler.`;
}
