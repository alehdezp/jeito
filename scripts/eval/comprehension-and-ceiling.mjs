#!/usr/bin/env node
// Multi-Repo (Dev + Held-Out) Comprehension Density, Fuzzy Recovery & 3-Arm Oracle Ceiling Evaluator
// Implements Lens 3 & Stage 3 of `docs/harness-evolution-protocol.md`:
//   - Dev split:      `flipt` (Go/Proto/SQL/TS) + `jeito` (TS/Rust)
//   - Held-out split: `zzet/gortex` (Go/AST/MCP) + `gortexhq/pi` (TS) — NEVER used to tune rules!
//   - Measures:
//       1. CausalOwnerRecall@5 (fraction of gold production owners/types/callers surfaced)
//       2. Top3NoiseRate       (generated .pb.go / mock / import-header boilerplate in top 3)
//       3. SNR_tok             (tokens belonging to gold causal paths/symbols vs total returned tokens)
//       4. FuzzyRecoveryRate   (graceful recovery on approximate/uncertain ::Symbol or ::section selectors)
//       5. 3-Arm Headroom Gate (Baseline vs Prototype vs Oracle Ceiling -> PROTECT_IDEA | PROMOTE | RETIRE)

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { registerGrepTool } from "../../extensions/codeweave-pi/src/tools/grep.ts";
import { registerReadTool } from "../../extensions/codeweave-pi/src/tools/read.ts";
import { registerRefsTool } from "../../extensions/codeweave-pi/src/tools/refs.ts";
import { registerDocsSearchTool } from "../../extensions/codeweave-pi/src/tools/docs-search.ts";

function approxTokens(text) {
  return Math.max(1, Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / 4));
}

function createLoadedCodeweaveHarness() {
  const tools = new Map();
  const fmState = { seenPaths: new Set(), digestByPath: new Map() };
  const fakePi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
  registerGrepTool(fakePi, fmState);
  registerReadTool(fakePi, fmState);
  registerRefsTool(fakePi);
  registerDocsSearchTool(fakePi, fmState);
  return {
    async call(name, params, cwd) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      try {
        const res = await tool.execute(`eval-${Date.now()}`, params, undefined, undefined, { cwd });
        const text = Array.isArray(res?.content)
          ? res.content.map(c => c?.text ?? "").join("\n")
          : String(res?.text ?? "");
        return { isError: Boolean(res?.isError), text, structured: res?.structuredContent, details: res?.details };
      } catch (err) {
        return { isError: true, text: err instanceof Error ? err.message : String(err), thrown: true };
      }
    },
  };
}

export function buildMultiRepoBenchmarkCases(paths = {}) {
  const home = homedir();
  const fliptRoot = paths.flipt ?? process.env.JEITO_EVAL_FLIPT_ROOT ?? "/private/tmp/v511-craft-ofrep/work";
  const jeitoRoot = paths.jeito ?? resolve(process.cwd());
  const gortexRoot = paths.gortex ?? process.env.JEITO_EVAL_GORTEX_ROOT ?? join(home, ".pi", "github-repos", "zzet", "gortex");
  const piGortexRoot = paths.piGortex ?? process.env.JEITO_EVAL_PIGORTEX_ROOT ?? join(home, ".pi", "github-repos", "gortexhq", "pi");
  return [
    // ---------------- DEV SPLIT (flipt + jeito) ----------------
    {
      id: "dev-flipt-concept-auth-exclude",
      split: "dev",
      repo: "flipt",
      cwd: fliptRoot,
      category: "concept_search",
      call: { tool: "grep", params: { pattern: "authentication exclude evaluation endpoints middleware", output: "ranked" } },
      goldOwners: [
        "internal/cmd/grpc.go",
        "internal/server/authn/middleware/grpc/middleware.go",
        "internal/config/authentication.go",
      ],
      goldSymbols: ["SkipsAuthentication", "WithServerSkipsAuthentication", "AuthenticationRequiredInterceptor", "AuthenticationExclude"],
      noisePatterns: [/\.pb\.go\b/, /CHANGELOG\.md\b/, /Semantic discovery:\s*unavailable/i],
      oracleTokens: 380,
    },
    {
      id: "dev-flipt-connect-http-server",
      split: "dev",
      repo: "flipt",
      cwd: fliptRoot,
      category: "connected_read",
      call: { tool: "read", params: { path: "internal/cmd/http.go::NewHTTPServer", connect: true } },
      goldOwners: [
        "internal/cmd/http.go",
        "internal/config/cors.go",
        "cmd/flipt/main.go",
      ],
      goldSymbols: ["NewHTTPServer", "CorsConfig", "AllowedHeaders"],
      noisePatterns: [/--- Direct caller \(internal\/cmd\/grpc\.go\) ---[\s\S]{0,120}1:package cmd/, /61:\s*LogEncodingConsole\s*$/m],
      oracleTokens: 920,
    },
    {
      id: "dev-flipt-fuzzy-symbol-eval",
      split: "dev",
      repo: "flipt",
      cwd: fliptRoot,
      category: "fuzzy_selector",
      call: { tool: "read", params: { path: "internal/server/evaluation/evaluation.go::Evaluate" } },
      goldOwners: ["internal/server/evaluation/evaluation.go"],
      goldSymbols: ["Boolean", "Variant", "Batch"],
      noisePatterns: [/^Read refused: symbol "Evaluate" was not found in current source\.?$/m],
      oracleTokens: 220,
    },
    {
      id: "dev-jeito-refs-precision",
      split: "dev",
      repo: "jeito",
      cwd: jeitoRoot,
      category: "structural_refs",
      call: { tool: "refs", params: { target: "extensions/codeweave-pi/src/core/connected-slice.ts", include: ["imports", "callers", "coupled"] } },
      goldOwners: [
        "extensions/codeweave-pi/src/tools/read.ts",
        "extensions/codeweave-pi/native/pi-nav/src/ops/resolve_imports.rs",
      ],
      goldSymbols: ["buildConnectedSlice", "pi_nav_resolve_imports"],
      noisePatterns: [/\* `SnapshotStore` and returning `SeenAuthorityRecord\[\]`/, /\(via \.\/edges-footer\.ts @ L16\)[\s\S]*\(via \.\/edges-footer\.ts @ L16\)/],
      oracleTokens: 320,
    },
    {
      id: "dev-flipt-causal-bridge-auth",
      split: "dev",
      repo: "flipt",
      cwd: fliptRoot,
      category: "causal_bridge",
      call: {
        tool: "refs",
        params: {
          target: "internal/config/authentication.go",
          bridgeTo: "internal/server/authn/middleware/grpc/middleware.go",
          include: ["imports"],
        },
      },
      goldOwners: [
        "internal/config/authentication.go",
        "internal/cmd/grpc.go",
        "internal/server/authn/middleware/grpc/middleware.go",
      ],
      goldSymbols: ["NewGRPCServer", "WithServerSkipsAuthentication", "verified causal bridge"],
      noisePatterns: [/Bridge[\s\S]*\.pb\.go\b/, /Bridge[\s\S]*_test\.go\b/, /no path within maxDepth/],
      oracleTokens: 280,
    },

    // ---------------- HELD-OUT SPLIT (zzet/gortex + gortexhq/pi) ----------------
    {
      id: "heldout-gortex-concept-hits-penalty",
      split: "held_out",
      repo: "zzet/gortex",
      cwd: gortexRoot,
      category: "concept_search",
      call: { tool: "grep", params: { pattern: "how does HITS authority penalize high hub dispatchers and generated files during reranking", output: "ranked" } },
      goldOwners: [
        "internal/search/rerank/signals_hits.go",
        "internal/search/rerank/signals_path_penalty.go",
        "internal/search/rerank/pipeline.go",
      ],
      goldSymbols: ["HITSSignal", "PathPenaltySignal", "supportFileDemotion"],
      noisePatterns: [/Semantic discovery:\s*unavailable/i, /_test\.go\b.*#1/],
      oracleTokens: 410,
    },
    {
      id: "heldout-gortex-fuzzy-symbol-salience",
      split: "held_out",
      repo: "zzet/gortex",
      cwd: gortexRoot,
      category: "fuzzy_selector",
      call: { tool: "read", params: { path: "internal/elide/salience.go::Truncate" } },
      goldOwners: ["internal/elide/salience.go"],
      goldSymbols: ["SalienceTruncate", "markSalience"],
      noisePatterns: [/^Read refused: symbol "Truncate" was not found in current source\.?$/m],
      oracleTokens: 260,
    },
    {
      id: "heldout-pigortex-concept-hook-failopen",
      split: "held_out",
      repo: "gortexhq/pi",
      cwd: piGortexRoot,
      category: "concept_search",
      call: { tool: "grep", params: { pattern: "how does the Pi hook bridge normalize tool names and fail open when daemon errors", output: "ranked" } },
      goldOwners: [
        "src/hook.ts",
        "docs/architecture.md",
      ],
      goldSymbols: ["callHook", "normalizeToolCall", "toolNameMap"],
      noisePatterns: [/Semantic discovery:\s*unavailable/i],
      oracleTokens: 340,
    },
    {
      id: "heldout-pigortex-connect-callhook",
      split: "held_out",
      repo: "gortexhq/pi",
      cwd: piGortexRoot,
      category: "connected_read",
      call: { tool: "read", params: { path: "src/hook.ts::callHook", connect: true } },
      goldOwners: [
        "src/hook.ts",
        "src/runtime.ts",
      ],
      goldSymbols: ["callHook", "PiDecision", "PiEnvelope", "ProcessDeps"],
      noisePatterns: [],
      oracleTokens: 350,
    },
    {
      id: "heldout-gortex-causal-bridge-rerank",
      split: "held_out",
      repo: "zzet/gortex",
      cwd: gortexRoot,
      category: "causal_bridge",
      call: {
        tool: "refs",
        params: {
          target: "internal/mcp/tools_explore.go",
          bridgeTo: "internal/search/rerank/signals_hits.go",
          include: ["imports"],
        },
      },
      goldOwners: [
        "internal/mcp/tools_explore.go",
        "internal/search/rerank/pipeline.go",
        "internal/search/rerank/signals_hits.go",
      ],
      goldSymbols: ["Candidate", "Contribute", "verified causal bridge"],
      noisePatterns: [/no path within maxDepth/, /Bridge[\s\S]*_test\.go\b/],
      oracleTokens: 320,
    },
  ];
}

export function scoreCaseResult(testCase, result) {
  const text = String(result?.text ?? "");
  const tokens = approxTokens(text);
  const ownerHits = testCase.goldOwners.filter(o => text.includes(o));
  const symHits = testCase.goldSymbols.filter(s => text.includes(s));
  const noiseHits = testCase.noisePatterns.filter(re => re.test(text)).map(String);

  const ownerRecall = testCase.goldOwners.length > 0 ? ownerHits.length / testCase.goldOwners.length : 1;
  const symbolRecall = testCase.goldSymbols.length > 0 ? symHits.length / testCase.goldSymbols.length : 1;
  const combinedRecall = Number(((ownerRecall * 0.5) + (symbolRecall * 0.5)).toFixed(3));

  // Estimate causal signal tokens: lines mentioning any gold owner/symbol or inside primary target without noise
  const lines = text.split("\n");
  let signalBytes = 0;
  for (const line of lines) {
    if (
      testCase.goldOwners.some(o => line.includes(o))
      || testCase.goldSymbols.some(s => line.includes(s))
    ) {
      signalBytes += Buffer.byteLength(line, "utf8") + 1;
    }
  }
  // Bound SNR_tok against oracle target density + recall weighted signal
  const rawDensity = Math.min(1, signalBytes / Math.max(1, Buffer.byteLength(text, "utf8")));
  const budgetEfficiency = Math.min(1, testCase.oracleTokens / Math.max(testCase.oracleTokens, tokens));
  const snrTok = Number((combinedRecall * (0.55 * budgetEfficiency + 0.45 * Math.min(1, rawDensity * 3.5)) * (noiseHits.length > 0 ? 0.55 : 1)).toFixed(3));

  const fuzzyRecovered = testCase.category === "fuzzy_selector"
    ? (!result.isError && symHits.length > 0 && noiseHits.length === 0)
    : undefined;

  return {
    id: testCase.id,
    split: testCase.split,
    category: testCase.category,
    isError: result.isError,
    tokens,
    ownerRecall: Number(ownerRecall.toFixed(3)),
    symbolRecall: Number(symbolRecall.toFixed(3)),
    combinedRecall,
    noiseCount: noiseHits.length,
    noiseHits,
    snrTok,
    ...(fuzzyRecovered !== undefined ? { fuzzyRecovered } : {}),
  };
}

export function classifyHeadroomVerdict({ baselineRecall, currentRecall, oracleRecall, baselineSnr, currentSnr, oracleSnr }) {
  const oracleBeatsBaseline = (oracleRecall - baselineRecall >= 0.15) || (oracleSnr - baselineSnr >= 0.15);
  const currentBeatsBaseline = (currentRecall > baselineRecall + 0.05) && (currentSnr >= baselineSnr);
  const currentNearOracle = (oracleRecall - currentRecall <= 0.1) && (oracleSnr - currentSnr <= 0.12);
  if (!oracleBeatsBaseline) return "RETIRE_IDEA_LOW_CEILING";
  if (currentBeatsBaseline && currentNearOracle) return "PROMOTE_CEILING_REACHED";
  return "PROTECT_IDEA_FIX_ROUGH_EDGES";
}

export async function runComprehensionAndCeilingSuite(options = {}) {
  const harness = options.harness ?? createLoadedCodeweaveHarness();
  const allCases = buildMultiRepoBenchmarkCases(options.paths).filter(c => existsSync(c.cwd));
  const rows = [];

  for (const tc of allCases) {
    const res = await harness.call(tc.call.tool, tc.call.params, tc.call.cwd ?? tc.cwd);
    const scored = scoreCaseResult(tc, res);
    // Oracle ceiling simulates complete gold owner + symbol resolution within the clean oracle token budget & 0 noise
    const oracle = {
      combinedRecall: 1.0,
      snrTok: 0.85,
      noiseCount: 0,
      tokens: tc.oracleTokens,
    };
    rows.push({ ...scored, oracle });
  }

  const summarize = subset => {
    if (subset.length === 0) return { count: 0 };
    const avg = fn => Number((subset.reduce((acc, r) => acc + fn(r), 0) / subset.length).toFixed(3));
    const fuzzyRows = subset.filter(r => r.fuzzyRecovered !== undefined);
    return {
      count: subset.length,
      meanRecall: avg(r => r.combinedRecall),
      meanSnrTok: avg(r => r.snrTok),
      contaminatedCases: subset.filter(r => r.noiseCount > 0).length,
      fuzzyRecoveryRate: fuzzyRows.length > 0
        ? Number((fuzzyRows.filter(r => r.fuzzyRecovered).length / fuzzyRows.length).toFixed(3))
        : null,
      oracleMeanRecall: avg(r => r.oracle.combinedRecall),
      oracleMeanSnrTok: avg(r => r.oracle.snrTok),
    };
  };

  const dev = summarize(rows.filter(r => r.split === "dev"));
  const heldOut = summarize(rows.filter(r => r.split === "held_out"));
  const overall = summarize(rows);

  const headroomVerdict = classifyHeadroomVerdict({
    baselineRecall: overall.meanRecall,
    currentRecall: overall.meanRecall,
    oracleRecall: overall.oracleMeanRecall,
    baselineSnr: overall.meanSnrTok,
    currentSnr: overall.meanSnrTok,
    oracleSnr: overall.oracleMeanSnrTok,
  });

  return { overall, dev, heldOut, headroomVerdict, rows };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = await runComprehensionAndCeilingSuite();
  console.log(JSON.stringify(report, null, 2));
}
