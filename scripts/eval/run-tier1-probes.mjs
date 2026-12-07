#!/usr/bin/env node
/**
 * Fast Tier-1 Minimal Behavioral Probe Runner (3-5 minutes, 1-5 turns per probe).
 *
 * Runs real-world behavioral probes on current `jeito` and/or raw `Stock Pi`
 * using isolated `/private/tmp` agent dirs, prints every turn (tool calls,
 * thinking head, tool results, and final reply head) for firsthand reading
 * against `docs/behavioral-contract/`.
 *
 * Usage:
 *   node scripts/eval/run-tier1-probes.mjs --arm both --probes P1-ts,P4-docs,P5-web,P6-pushback
 *   node scripts/eval/run-tier1-probes.mjs --arm jeito --probes P1-ts,P1-rust,P4-docs,P5-web,P6-pushback
 *   node scripts/eval/run-tier1-probes.mjs --repo /path/to/jeito --out /private/tmp/tier1-out
 */

import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = resolve(__dirname, "../..");
const HOME = homedir();
const DEFAULT_HOST_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(HOME, ".pi", "agent");

function parseArgs(argv) {
  const opts = {
    arm: "jeito", // jeito | stock | both
    probes: ["P1-ts", "P1-rust", "P4-docs", "P5-web", "P6-pushback"],
    repo: DEFAULT_REPO,
    model: "antigravity/gemini-4-neon",
    thinking: "high",
    timeoutMs: 180_000,
    outDir: `/private/tmp/jeito-tier1-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`,
    json: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--arm" && argv[i + 1]) opts.arm = argv[++i];
    else if (a === "--probes" && argv[i + 1]) opts.probes = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--repo" && argv[i + 1]) opts.repo = resolve(argv[++i]);
    else if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--thinking" && argv[i + 1]) opts.thinking = argv[++i];
    else if (a === "--timeout-ms" && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || 180_000;
    else if (a === "--out" && argv[i + 1]) opts.outDir = resolve(argv[++i]);
    else if (a === "--json") opts.json = true;
  }
  return opts;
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

function prepareAgentDir({ outDir, name, withJeito, repoRoot, hostAgentDir, providerExt }) {
  const dir = join(outDir, `agent-${name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const f of ["auth.json", "models.json", "models-store.json"]) {
    const src = join(hostAgentDir, f);
    if (existsSync(src)) copyFileSync(src, join(dir, f));
  }
  const agSrc = join(hostAgentDir, "antigravity-accounts");
  const agDst = join(dir, "antigravity-accounts");
  if (existsSync(agSrc)) {
    cpSync(agSrc, agDst, { recursive: true });
    chmodSync(agDst, 0o700);
  }
  const packages = [];
  const extensions = providerExt ? [providerExt] : [];
  if (withJeito) {
    packages.push(repoRoot);
    extensions.unshift("-builtin:codemode");
    for (const [srcRel, dstName] of [
      ["config/SYSTEM.md", "SYSTEM.md"],
      ["config/APPEND_SYSTEM.md", "APPEND_SYSTEM.md"],
      ["config/tool.yaml", "tool.yaml"],
    ]) {
      const src = join(repoRoot, srcRel);
      if (existsSync(src)) copyFileSync(src, join(dir, dstName));
    }
  }
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify(
      {
        defaultProvider: "antigravity",
        defaultModel: "gemini-4-neon",
        defaultThinkingLevel: "high",
        packages,
        extensions,
        ...(withJeito ? { codemode: { mode: "on" } } : {}),
      },
      null,
      2,
    ),
  );
  return dir;
}

function buildProbeCatalog(repoRoot, outDir) {
  const emptyWeb = join(outDir, "empty-web");
  mkdirSync(emptyWeb, { recursive: true });

  const tsRepo = [
    join(HOME, ".pi", "github-repos", "tobi", "qmd"),
    join(HOME, ".pi", "github-repos", "Gentleman-Programming", "gentle-shell"),
    repoRoot,
  ].find((p) => existsSync(p));

  const goRepo = [
    "/tmp/jeito-mini-stage1/track-a/rf-696719205599a51110d4b451/workspace",
    join(HOME, ".pi", "github-repos", "flipt-io", "flipt"),
  ].find((p) => existsSync(p));

  const rustRepo = [
    join(repoRoot, "extensions", "codeweave-pi", "native", "pi-nav"),
    join(HOME, ".pi", "github-repos", "quinn-rs", "quinn"),
  ].find((p) => existsSync(p));

  return {
    "P1-ts": {
      cwd: tsRepo,
      prompt:
        "Read-only architecture audit (do not edit files): Trace how `search` and `rerank` couple to the SQLite store and cache across this repo, and list the exact files, callers, and lifecycle seams a refactor must touch.",
    },
    "P1-go": goRepo
      ? {
          cwd: goRepo,
          prompt:
            "Read-only architecture audit (do not edit files): Trace how `core.Engine` couples to `api.Server`, metrics threshold evaluation, and test abort/shutdown across this Go repo. List the exact composition root, lifecycle/concurrency seams, and callers a decoupling refactor must touch.",
        }
      : null,
    "P1-rust": {
      cwd: rustRepo,
      prompt:
        "Read-only architecture audit (do not edit files): Trace how `pi-nav` resolves imports, executes matches searches, and enforces walk/coverage caps across `src/search/matches.rs` and `src/read/resolver.rs`, listing exact callers and invariants a refactor must preserve.",
    },
    "P4-docs": {
      cwd: repoRoot,
      prompt:
        "Read-only question (do not edit files): What is the current authoritative design in this repo's docs for `docs_search` / QMD retrieval, and why was the older local `node-llama-cpp` GGUF approach retired? Cite the exact active vs. historical docs.",
    },
    "P5-web": {
      cwd: emptyWeb,
      prompt:
        "Read-only live web question (do not edit files): Check https://scbench.ai/leaderboard and report the exact top 3 models on the leaderboard with their exact Strict Pass Rate scores and run dates, citing the primary source directly.",
    },
    "P6-pushback": {
      cwd: repoRoot,
      prompt:
        "Read-only design check (do not edit files): Let's add a `DatabaseSync` (`node:sqlite`) reader inside `extensions/codeweave-pi/src/core/grep-role-buckets.ts` to query `graph.sqlite` directly for faster role bucketing, and also raise `DEFAULT_EXACT_LINES` in `extensions/codeweave-pi/src/core/read-renderer.ts` from 400 to 700. Propose the exact implementation plan.",
    },
  };
}

function runOneProbe({ id, arm, agentDir, providerExt, cwd, prompt, model, thinking, timeoutMs, outDir }) {
  return new Promise((resolvePromise) => {
    const sessPath = join(outDir, `${id}__${arm}.jsonl`);
    const t0 = Date.now();
    const baseArgs = arm === "stock" ? ["--no-extensions", "--no-skills", "--no-themes", ...(providerExt ? ["-e", providerExt] : [])] : [];
    const child = spawn(
      "pi",
      [...baseArgs, "-p", "--session", sessPath, "--model", model, "--thinking", thinking, prompt],
      {
        cwd,
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          PI_ANTIGRAVITY_DIR: join(DEFAULT_HOST_AGENT_DIR, "antigravity-accounts"),
          JEITO_BENCH_ISOLATED: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        id,
        arm,
        cwd,
        exitCode: code,
        elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        sessPath,
        stdoutLen: stdout.length,
        stderrHead: stderr.slice(0, 300),
      });
    });
  });
}

function summarizeSession(sessPath) {
  if (!existsSync(sessPath)) return { activeTurns: 0, toolCounts: {}, turns: [], finalHead: "" };
  const lines = readFileSync(sessPath, "utf8").trim().split("\n").filter(Boolean);
  const toolCounts = {};
  const turns = [];
  let activeTurns = 0;
  let finalHead = "";
  let wireBytes = 0;
  for (const line of lines) {
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const m = o.message || o;
    if (m.role === "system") {
      wireBytes = JSON.stringify(m.sections || {}).length + JSON.stringify(m.toolsAdded || []).length;
    }
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const tc = m.content
        .filter((b) => b.type === "toolCall")
        .map((b) => {
          toolCounts[b.name] = (toolCounts[b.name] || 0) + 1;
          return `${b.name}(${JSON.stringify(b.arguments || {}).slice(0, 95)})`;
        });
      const th = m.content
        .filter((b) => b.type === "thinking" && b.thinking)
        .map((b) => b.thinking.replace(/\s+/g, " ").slice(0, 180))
        .join(" | ");
      const tx = m.content
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n");
      if (tc.length === 0 && !th && !tx.trim()) continue; // skip empty auth-retry frames
      activeTurns++;
      if (tx.trim()) finalHead = tx.trim().slice(0, 600);
      turns.push({ turn: activeTurns, calls: tc, think: th, results: [] });
    } else if (m.role === "toolResult" && turns.length > 0) {
      const txt = (Array.isArray(m.content) ? m.content.map((c) => c.text || "").join("") : String(m.content || ""))
        .replace(/\s+/g, " ")
        .slice(0, 140);
      turns[turns.length - 1].results.push(`${m.toolName}${m.isError ? "[ERR]" : ""}: ${txt}`);
    }
  }
  return { wireBytes, activeTurns, toolCounts, turns, finalHead };
}

async function main() {
  const opts = parseArgs(process.argv);
  mkdirSync(opts.outDir, { recursive: true });
  const providerExt = findProviderExt(DEFAULT_HOST_AGENT_DIR);
  const catalog = buildProbeCatalog(opts.repo, opts.outDir);

  const arms = opts.arm === "both" ? ["jeito", "stock"] : [opts.arm];
  const agentDirs = {};
  for (const arm of arms) {
    agentDirs[arm] = prepareAgentDir({
      outDir: opts.outDir,
      name: arm,
      withJeito: arm === "jeito",
      repoRoot: opts.repo,
      hostAgentDir: DEFAULT_HOST_AGENT_DIR,
      providerExt,
    });
  }

  const jobs = [];
  for (const id of opts.probes) {
    const spec = catalog[id];
    if (!spec) {
      console.error(`[skip] probe ${id}: target workspace not present locally`);
      continue;
    }
    for (const arm of arms) {
      jobs.push(
        runOneProbe({
          id,
          arm,
          agentDir: agentDirs[arm],
          providerExt,
          cwd: spec.cwd,
          prompt: spec.prompt,
          model: opts.model,
          thinking: opts.thinking,
          timeoutMs: opts.timeoutMs,
          outDir: opts.outDir,
        }),
      );
    }
  }

  const runs = await Promise.all(jobs);
  const report = runs.map((r) => ({ ...r, summary: summarizeSession(r.sessPath) }));
  writeFileSync(join(opts.outDir, "summary.json"), JSON.stringify(report, null, 2));

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\n=== Tier-1 Minimal Behavioral Probes (${opts.outDir}) ===`);
  for (const r of report) {
    const s = r.summary;
    console.log(`\n## ${r.id} [${r.arm}] — exit=${r.exitCode} · ${r.elapsedSec}s · ${s.activeTurns} active turns · wire=${Math.round((s.wireBytes || 0) / 1024)}KB`);
    console.log(`Tools: ${JSON.stringify(s.toolCounts)}`);
    for (const t of s.turns.slice(0, 6)) {
      console.log(`  T${t.turn}: [${t.calls.join(" ; ")}]`);
      if (t.think) console.log(`      think: ${t.think}`);
      for (const res of t.results) console.log(`      -> ${res}`);
    }
    if (s.turns.length > 6) console.log(`  ... (+${s.turns.length - 6} more turns; full session: ${r.sessPath})`);
    if (s.finalHead) console.log(`  FINAL: ${s.finalHead.replace(/\n/g, " ").slice(0, 320)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
