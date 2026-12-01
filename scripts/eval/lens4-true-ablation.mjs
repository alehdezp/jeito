#!/usr/bin/env node
// True Auth-Isolated Lens-4 Voluntary Adoption & Prompt-Ablation Runner
// Implements Lens 4 of `docs/harness-evolution-protocol.md` WITHOUT the `APPEND_SYSTEM.md`
// auth-dir leak caught in Turn 3:
//   - Creates a clean temporary `PI_CODING_AGENT_DIR` containing symlinks ONLY to:
//       * `~/.pi/agent/auth.json`
//       * optional `$PI_EVAL_PROVIDER_STATE_DIR` (if configured)
//     (NO `APPEND_SYSTEM.md`, NO `AGENTS.md`, NO `SYSTEM.md`, NO `settings.json`!)
//   - Passes `--no-context-files --no-skills --no-prompt-templates --no-themes --no-extensions`
//     and explicitly loads ONLY the auth provider extension + codeweave-pi + shell
//     with a strictly neutral `--system-prompt` (zero tool-preference steering, `bash`/`rg` open).
//   - Runs two Held-Out `zzet/gortex` voluntary probes:
//       Probe A (Literal-Anchor Multi-Hop): `.pb.go` + `HITS` reranking causal question
//       Probe B (Zero-Identifier Conceptual): hook block/rewrite/fail-open decision question

import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeSessionTranscript } from "./check-evolution-gates.mjs";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const REPO_ROOT = resolve(__dirname, "../..");

const STRIP_ENV_PREFIXES = ["PI_SUBAGENT_", "JEITO_SHELL_"];
const STRIP_ENV_EXACT = new Set([
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
  "PI_HERDR_AGENTS_SESSION",
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_REASONING_LEVEL",
  "PI_CODING_AGENT_DIR",
]);

export const NEUTRAL_SYSTEM_PROMPT =
  "You are a software engineer investigating a repository. " +
  "Answer the user's question accurately and concisely by inspecting the codebase with whichever available tools you prefer. " +
  "Cite exact file paths, symbol names, and line numbers verified from the source.";

export function buildCleanEnv(isolatedAgentDir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (STRIP_ENV_EXACT.has(k)) continue;
    if (STRIP_ENV_PREFIXES.some(p => k.startsWith(p))) continue;
    env[k] = v;
  }
  env.PI_CODING_AGENT_DIR = isolatedAgentDir;
  env.PI_OFFLINE = "1";
  return env;
}

export function createIsolatedAgentDir(sourceAgentDir = join(homedir(), ".pi", "agent")) {
  // Use realpathSync(tmpdir()) so no ancestor is a macOS /var -> /private/var symlink
  // (strict 0700 provider vaults enforce O_NOFOLLOW + no symlink ancestors).
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "jeito-lens4-auth-"));
  chmodSync(dir, 0o700);
  const linked = [];
  const authSrc = join(sourceAgentDir, "auth.json");
  if (existsSync(authSrc)) {
    symlinkSync(authSrc, join(dir, "auth.json"));
    linked.push("auth.json");
  }
  const providerStateName = process.env.PI_EVAL_PROVIDER_STATE_DIR;
  const provSrc = providerStateName ? join(sourceAgentDir, providerStateName) : "";
  if (provSrc && existsSync(provSrc)) {
    const provDst = join(dir, providerStateName);
    cpSync(provSrc, provDst, { recursive: true });
    chmodSync(provDst, 0o700);
    for (const f of readdirSync(provDst)) {
      try {
        chmodSync(join(provDst, f), 0o600);
      } catch {
        // ignore nested dirs if any
      }
    }
    linked.push(`${providerStateName}(0700-copy)`);
  }
  // Copy dynamic provider model catalog cache (read-only metadata; never symlink/mutate host file).
  const modelsStoreSrc = join(sourceAgentDir, "models-store.json");
  if (existsSync(modelsStoreSrc)) {
    copyFileSync(modelsStoreSrc, join(dir, "models-store.json"));
  }
  // Mechanical leak-prevention assertions: zero steering files may exist in isolated dir.
  const forbidden = ["APPEND_SYSTEM.md", "AGENTS.md", "SYSTEM.md", "settings.json"];
  const presentForbidden = forbidden.filter(name => existsSync(join(dir, name)));
  if (presentForbidden.length > 0) {
    throw new Error(`Auth-dir isolation violated; unexpected entries present: ${presentForbidden.join(", ")}`);
  }
  return { dir, linked, entries: readdirSync(dir).sort() };
}

export function resolvePiBinary() {
  const candidates = [
    process.env.JEITO_PI_BIN,
    join(dirname(process.execPath), "pi"),
    join(homedir(), ".local", "bin", "pi"),
    join(REPO_ROOT, "node_modules", ".bin", "pi"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "pi";
}

export function defaultProbes(paths = {}) {
  const home = homedir();
  const gortexRoot = paths.gortex ?? process.env.JEITO_EVAL_GORTEX_ROOT ?? join(home, ".pi", "github-repos", "zzet", "gortex");
  const piGortexRoot = paths.piGortex ?? process.env.JEITO_EVAL_PIGORTEX_ROOT ?? join(home, ".pi", "github-repos", "gortexhq", "pi");
  return [
    {
      id: "probe-a-literal-anchor-hits-pbgo",
      label: "Probe A (Literal-Anchor Multi-Hop: .pb.go + HITS)",
      repo: "zzet/gortex",
      cwd: gortexRoot,
      prompt:
        "In this codebase, how does search reranking combine HITS authority/hub damping with generated-file (e.g. `.pb.go`) path penalties, " +
        "and under what exact condition is a `.pb.go` file NOT penalized? Cite exact file paths, symbols, formulas, and line numbers.",
      goldFiles: [
        "internal/search/rerank/signals_hits.go",
        "internal/search/rerank/signals_path_penalty.go",
        "internal/search/rerank/pipeline.go",
      ],
      goldFacts: [/authority\s*\/\s*\(\s*1(?:\.0)?\s*\+\s*hub\s*\)/i, /generatedPeerExists|hand-written|peer|sole definition/i, /0\.4|PathPenaltyGenerated/i],
    },
    {
      id: "probe-b-zero-id-hook-error-decision",
      label: "Probe B (Zero-Identifier Conceptual: hook block/rewrite/fail-open)",
      repo: existsSync(gortexRoot) ? "zzet/gortex" : "gortexhq/pi",
      cwd: existsSync(gortexRoot) ? gortexRoot : piGortexRoot,
      prompt:
        "How does this codebase decide whether a tool call in an agent hook should be blocked, rewritten, or allowed through when an internal error happens? " +
        "Cite exact file paths, symbols, and line numbers.",
      goldFiles: [
        "internal/hooks/pretooluse.go",
        "internal/hooks/pi.go",
        "internal/hooks/hermes.go",
      ],
      goldFacts: [/fail.?open|never block|allow|pass/i, /deny|enrich|passive/i],
    },
  ];
}

function extractTurnSequence(sessionJsonlText) {
  const lines = String(sessionJsonlText ?? "").split(/\r?\n/).filter(Boolean);
  const turns = [];
  let turnIndex = 0;
  let finalAnswerText = "";
  let systemPromptLeakDetected = false;

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const rawLine = line;
    if (/Co-Owner \*WHY\* Gate|jeito_rev|APPEND_SYSTEM/i.test(rawLine)) {
      systemPromptLeakDetected = true;
    }
    const msg = entry?.message ?? entry;
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      turnIndex++;
      const calls = [];
      const texts = [];
      for (const block of msg.content) {
        if (block?.type === "toolCall" || block?.type === "tool_use") {
          const args = block.arguments ?? block.input ?? {};
          calls.push({
            name: String(block.name ?? ""),
            preview: String(
              args.path ??
              (Array.isArray(args.paths) ? args.paths.join(",") : null) ??
              args.pattern ??
              args.target ??
              args.query ??
              args.command ??
              args.code ??
              "",
            ).replace(/\s+/g, " ").slice(0, 100),
          });
        } else if (block?.type === "text" && typeof block.text === "string") {
          texts.push(block.text);
        }
      }
      if (texts.length > 0) finalAnswerText = texts.join("\n");
      turns.push({ turn: turnIndex, calls, textLen: texts.join("\n").length });
    }
  }
  return { turns, finalAnswerText, systemPromptLeakDetected };
}

function computeDeadTrailMetrics(sessionJsonlText, finalAnswerText, goldFiles = []) {
  const lines = String(sessionJsonlText ?? "").split(/\r?\n/).filter(Boolean);
  let firstSearchOutput = null;
  const readTargets = [];
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = entry?.message ?? entry;
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if ((block?.type === "toolCall" || block?.type === "tool_use") && String(block.name) === "read") {
          const args = block.arguments ?? block.input ?? {};
          const paths = [
            ...(typeof args.path === "string" ? [args.path] : []),
            ...(Array.isArray(args.paths) ? args.paths.filter(p => typeof p === "string") : []),
          ];
          for (const raw of paths) {
            const clean = raw.split(/[:#]/)[0].trim();
            if (clean) readTargets.push(clean);
          }
        }
      }
    } else if (msg.role === "toolResult" && firstSearchOutput === null) {
      const tName = String(msg.toolName ?? "");
      if (tName === "grep" || tName === "find" || tName === "docs_search") {
        const txt = Array.isArray(msg.content)
          ? msg.content.map(c => c?.text ?? "").join("\n")
          : String(msg.content ?? "");
        firstSearchOutput = txt;
      }
    }
  }
  const firstSearchGoldHits = firstSearchOutput
    ? goldFiles.filter(f => firstSearchOutput.includes(f) || firstSearchOutput.includes(basename(f)))
    : [];
  let citedReadCalls = 0;
  for (const target of readTargets) {
    const base = basename(target);
    if ((target && finalAnswerText.includes(target)) || (base && finalAnswerText.includes(base))) {
      citedReadCalls++;
    }
  }
  const wastedDeadTrailReads = Math.max(0, readTargets.length - citedReadCalls);
  const deadTrailReadRatio = readTargets.length > 0
    ? Number((wastedDeadTrailReads / readTargets.length).toFixed(3))
    : 0;
  return {
    firstSearchGoldHits,
    firstSearchGoldRecall: goldFiles.length > 0 ? Number((firstSearchGoldHits.length / goldFiles.length).toFixed(3)) : null,
    totalReadTargets: readTargets.length,
    citedReadTargets: citedReadCalls,
    wastedDeadTrailReads,
    deadTrailReadRatio,
    highDeadTrailWarning: deadTrailReadRatio > 0.5 && wastedDeadTrailReads >= 4,
  };
}

export async function runLens4Probe(probe, options = {}) {
  const model = options.model ?? process.env.JEITO_EVAL_MODEL ?? "";
  const thinking = options.thinking ?? "high";
  const timeoutMs = options.timeoutMs ?? 240_000;
  const keepTmp = Boolean(options.keepTmp);
  const piBin = options.piBin ?? resolvePiBinary();
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const arm = options.arm ?? "jeito"; // "jeito" | "stock"
  if (!existsSync(probe.cwd)) {
    return { id: probe.id, skipped: true, reason: `Missing cwd: ${probe.cwd}` };
  }

  const isolated = createIsolatedAgentDir();
  const sessionsDir = mkdtempSync(join(tmpdir(), `jeito-lens4-sess-${probe.id}-`));
  const providerExt = process.env.PI_EVAL_PROVIDER_EXT ?? "";
  const codeweaveExt = join(repoRoot, "extensions", "codeweave-pi", "index.ts");
  const shellExt = join(repoRoot, "extensions", "shell", "index.ts");

  const args = [
    "--model", model,
    "--thinking", thinking,
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-extensions",
    "--no-approve",
    ...(providerExt && existsSync(providerExt) ? ["-e", providerExt] : []),
    ...(arm === "stock" ? [] : ["-e", codeweaveExt, "-e", shellExt]),
    "--system-prompt", NEUTRAL_SYSTEM_PROMPT,
    "--session-dir", sessionsDir,
    "--mode", "json",
    "-p", probe.prompt,
  ];

  const t0 = Date.now();
  const stdoutChunks = [];
  const stderrChunks = [];

  const exitInfo = await new Promise(resolvePromise => {
    const child = spawn(piBin, args, {
      cwd: probe.cwd,
      env: buildCleanEnv(isolated.dir),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, timeoutMs);

    child.stdout.on("data", chunk => stdoutChunks.push(chunk));
    child.stderr.on("data", chunk => stderrChunks.push(chunk));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code, signal, timedOut });
    });
    child.on("error", err => {
      clearTimeout(timer);
      resolvePromise({ exitCode: -1, error: err.message, timedOut });
    });
  });

  const wallSec = Number(((Date.now() - t0) / 1000).toFixed(2));
  const sessionFiles = readdirSync(sessionsDir).filter(f => f.endsWith(".jsonl")).map(f => join(sessionsDir, f));
  const sessionPath = sessionFiles[0] ?? null;
  const sessionText = sessionPath ? readFileSync(sessionPath, "utf8") : "";
  const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
  const stderrText = Buffer.concat(stderrChunks).toString("utf8");

  const telemetry = analyzeSessionTranscript(sessionText);
  const { turns, finalAnswerText, systemPromptLeakDetected } = extractTurnSequence(sessionText);
  const stdoutLeakDetected = /Co-Owner \*WHY\* Gate|jeito_rev|APPEND_SYSTEM\.md/i.test(stdoutText);

  const turn1To3Tools = turns
    .slice(0, 3)
    .flatMap(t => t.calls.map(c => c.name));

  const goldFileHits = (probe.goldFiles ?? []).filter(f => finalAnswerText.includes(f) || finalAnswerText.includes(basename(f)));
  const goldFactHits = (probe.goldFacts ?? []).filter(re => re.test(finalAnswerText));

  const leadAndDeadTrails = computeDeadTrailMetrics(sessionText, finalAnswerText, probe.goldFiles ?? []);

  const result = {
    id: probe.id,
    arm,
    label: probe.label,
    repo: probe.repo,
    cwd: probe.cwd,
    model,
    thinking,
    wallSec,
    exitCode: exitInfo.exitCode,
    timedOut: exitInfo.timedOut,
    authIsolation: {
      isolatedAgentDirEntries: isolated.entries,
      appendSystemPresent: existsSync(join(isolated.dir, "APPEND_SYSTEM.md")),
      agentsMdPresent: existsSync(join(isolated.dir, "AGENTS.md")),
      steeringLeakDetected: systemPromptLeakDetected || stdoutLeakDetected,
    },
    turnCount: turns.length,
    turn1To3Tools,
    turns: turns.map(t => ({ turn: t.turn, tools: t.calls })),
    telemetry,
    leadAndDeadTrails,
    answerQuality: {
      answerLength: finalAnswerText.length,
      goldFilesMatched: goldFileHits,
      goldFileCoverage: probe.goldFiles?.length ? Number((goldFileHits.length / probe.goldFiles.length).toFixed(3)) : null,
      goldFactsMatched: goldFactHits.length,
      goldFactsTotal: probe.goldFacts?.length ?? 0,
      answerExcerpt: finalAnswerText.slice(0, 700),
    },
    stderrHead: stderrText.slice(0, 400),
    ...(keepTmp ? { sessionPath, isolatedDir: isolated.dir } : {}),
  };

  if (!keepTmp) {
    rmSync(isolated.dir, { recursive: true, force: true });
    rmSync(sessionsDir, { recursive: true, force: true });
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getFlag = (name, def = undefined) => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const hasFlag = name => args.includes(name);

  const model = getFlag("--model", process.env.JEITO_EVAL_MODEL ?? "");
  const thinking = getFlag("--thinking", "high");
  const probeFilter = getFlag("--probe", null);
  const outPath = getFlag("--out", null);
  const keepTmp = hasFlag("--keep-tmp");
  const probeBRepo = getFlag("--probe-b-repo", null);
  const armFlag = getFlag("--arm", "both");
  const arms = armFlag === "both" ? ["stock", "jeito"] : [armFlag];
  let probes = defaultProbes();
  if (probeBRepo) {
    const pB = probes.find(p => p.id.startsWith("probe-b"));
    if (pB) {
      pB.cwd = resolve(probeBRepo);
      pB.repo = basename(pB.cwd);
    }
  }
  if (probeFilter) {
    probes = probes.filter(p => p.id.includes(probeFilter));
  }

  const results = [];
  for (const probe of probes) {
    for (const arm of arms) {
      console.error(`[lens4-true-ablation] Running ${probe.label} [${arm}] in ${probe.cwd} (model=${model}, thinking=${thinking})...`);
      const res = await runLens4Probe(probe, { model, thinking, keepTmp, arm });
      results.push(res);
      console.error(
        `[lens4-true-ablation] Done ${probe.id} [${arm}]: wall=${res.wallSec}s turns=${res.turnCount} ` +
        `turn1SearchRecall=${res.leadAndDeadTrails?.firstSearchGoldRecall} deadTrailRatio=${res.leadAndDeadTrails?.deadTrailReadRatio} ` +
        `(${res.leadAndDeadTrails?.wastedDeadTrailReads}/${res.leadAndDeadTrails?.totalReadTargets}) leak=${res.authIsolation?.steeringLeakDetected}`,
      );
    }
  }

  const summary = {
    timestamp: new Date().toISOString(),
    model,
    thinking,
    neutralSystemPrompt: NEUTRAL_SYSTEM_PROMPT,
    probes: results,
  };
  const serialized = JSON.stringify(summary, null, 2);
  if (outPath) {
    mkdirSync(resolve(outPath, ".."), { recursive: true });
    writeFileSync(outPath, serialized);
  }
  console.log(serialized);
}
