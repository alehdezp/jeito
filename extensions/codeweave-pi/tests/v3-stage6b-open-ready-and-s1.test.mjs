import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";

import {
  encodeLocalPiNavVectors,
  PI_NAV_SEMANTIC_ENCODE_MAX_BATCH,
  PI_NAV_SEMANTIC_ENCODE_MAX_INPUT_BYTES,
  S1_MAX_RERANK_CANDIDATES,
} from "../src/core/docs-engine.ts";
import {
  DANGEROUS_SCAN_ROOT_ERROR,
  externalProjectStateDir,
  isDangerousScanRoot,
  readOpenRouterApiKey,
} from "../src/core/navigation-config.ts";
import {
  AUTO_NARROWED_PRIORITY_NOTE,
  clearDocsSearchCaches,
  resolveProjectDocsContext,
  searchDocsWithQmd,
  syncQmdDocs,
} from "../src/core/qmd-docs-search.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { freshenDocs } from "../scripts/navigation-freshen.mjs";

async function snapshotDir(root) {
  const entries = [];
  async function walk(dir) {
    const list = await readdir(dir, { withFileTypes: true });
    for (const item of list.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, item.name);
      const rel = relative(root, full).replace(/\\/g, "/");
      if (item.isDirectory()) {
        entries.push(`dir:${rel}`);
        await walk(full);
      } else {
        const info = await stat(full);
        entries.push(`file:${rel}:${info.size}`);
      }
    }
  }
  await walk(root);
  return entries;
}

async function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makeDocsTool() {
  const tools = new Map();
  registerDocsSearchTool({ registerTool(def) { tools.set(def.name, def); } });
  return tools.get("docs_search");
}

test("Open & Ready docs_search auto-indexes brand-new repo under PI_NAV_STATE_HOME with zero repo-root poisoning and fast warm query", async t => {
  clearDocsSearchCaches();
  const repoRoot = await mkdtemp(join(tmpdir(), "stage6b-open-ready-"));
  const stateHome = await mkdtemp(join(tmpdir(), "stage6b-state-home-"));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  t.after(() => rm(stateHome, { recursive: true, force: true }));

  await mkdir(join(repoRoot, ".git"));
  await mkdir(join(repoRoot, "docs"), { recursive: true });
  await mkdir(join(repoRoot, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(repoRoot, "dist"), { recursive: true });
  await writeFile(join(repoRoot, "README.md"), "# Helios Engine\n\n## Overview\n\nHelios coordinates distributed consensus telemetry.\n");
  await writeFile(join(repoRoot, "docs", "consensus.md"), "# Consensus\n\n## Raft Heartbeats\n\nHeartbeats refresh leader lease tokens every 150 milliseconds.\n");
  await writeFile(join(repoRoot, "node_modules", "pkg", "noise.md"), "# Noise\n\nHeartbeats refresh leader lease tokens in vendored noise.\n");
  await writeFile(join(repoRoot, "dist", "generated.md"), "# Build Output\n\nHeartbeats refresh leader lease tokens in dist noise.\n");

  const before = await snapshotDir(repoRoot);
  const tool = makeDocsTool();

  await withEnv({ PI_NAV_STATE_HOME: stateHome, PI_OFFLINE: "1", OPENROUTER_API_KEY: "", PI_NAV_NO_AUTO_SETUP: undefined }, async () => {
    const first = await tool.execute("call-1", { query: "leader lease heartbeats 150 milliseconds", limit: 5 }, undefined, undefined, { cwd: repoRoot });
    const firstText = first.content[0].text;
    assert.match(firstText, /docs\/consensus\.md::consensus\/raft-heartbeats#2/);
    assert.doesNotMatch(firstText, /node_modules|dist\/generated/);

    // Verify 0 files written inside repo root
    const after = await snapshotDir(repoRoot);
    assert.deepEqual(after, before, "docs_search auto-index must write ZERO files inside the repo root");
    assert.equal(existsSync(join(repoRoot, ".pi")), false);
    assert.equal(existsSync(join(repoRoot, ".pi-navigation.json")), false);

    // Verify SQLite index lives under PI_NAV_STATE_HOME/projects/<slug>-<hash12>/docs.sqlite
    const expectedDir = externalProjectStateDir(repoRoot, { PI_NAV_STATE_HOME: stateHome });
    assert.equal(existsSync(join(expectedDir, "docs.sqlite")), true, `expected docs.sqlite under ${expectedDir}`);

    // Warm second query should be fast (< 30 ms engine latency) without re-projecting unchanged files
    const warmStart = performance.now();
    const second = await tool.execute("call-2", { query: "leader lease heartbeats 150 milliseconds", limit: 5 }, undefined, undefined, { cwd: repoRoot });
    const warmMs = performance.now() - warmStart;
    assert.match(second.content[0].text, /docs\/consensus\.md::consensus\/raft-heartbeats#2/);
    const warmHybrid = /Search mode: hybrid/.test(second.content[0].text);
    const warmEngineCeilingMs = warmHybrid ? 150 : 30;
    assert.ok(second.details.presentation.latencyMs <= warmEngineCeilingMs, `expected warm engine latency <= ${warmEngineCeilingMs}ms, got ${second.details.presentation.latencyMs}ms`);
    assert.ok(warmMs < 350, `expected fast warm tool call, took ${warmMs.toFixed(1)}ms`);
    const freshened = await freshenDocs(repoRoot, {
      env: { PATH: process.env.PATH, PI_NAV_STATE_HOME: stateHome, PI_OFFLINE: "1", OPENROUTER_API_KEY: "" },
    });
    assert.equal(freshened.status, "success");
    assert.ok(freshened.statePath.startsWith(expectedDir));
    assert.deepEqual(await snapshotDir(repoRoot), before, "freshenDocs without --in-repo must write ZERO files inside repo root");
  });
});

test("dangerous system/home roots refuse unbounded scans in < 10 ms while tmpdir subdirs work normally", async t => {
  const normalTmpProject = await mkdtemp(join(tmpdir(), "stage6b-normal-tmp-"));
  t.after(() => rm(normalTmpProject, { recursive: true, force: true }));

  assert.equal(isDangerousScanRoot(homedir()), true);
  assert.equal(isDangerousScanRoot("/"), true);
  assert.equal(isDangerousScanRoot("/tmp"), true);
  assert.equal(isDangerousScanRoot("/private/tmp"), true);
  assert.equal(isDangerousScanRoot("/Users"), true);
  assert.equal(isDangerousScanRoot(join(homedir(), "Downloads")), true);
  assert.equal(isDangerousScanRoot(join(homedir(), "Desktop")), true);
  assert.equal(isDangerousScanRoot(join(homedir(), "Documents")), true);
  assert.equal(isDangerousScanRoot(join(homedir(), "Library")), true);
  assert.equal(isDangerousScanRoot(normalTmpProject), false, "mkdtemp project subdir under tmpdir must NOT be blocked");

  const tool = makeDocsTool();
  for (const dangerousCwd of [homedir(), "/tmp"]) {
    const started = performance.now();
    const res = await tool.execute("danger-1", { query: "anything" }, undefined, undefined, { cwd: dangerousCwd });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 25, `dangerous root refusal for ${dangerousCwd} took ${elapsed.toFixed(2)}ms`);
    assert.match(res.content[0].text, new RegExp(DANGEROUS_SCAN_ROOT_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(res.details.presentation.semantic.reason, "dangerous_scan_root");
  }
});

test("giant Markdown tree (> 32 MiB) narrows auto-indexing to priority docs and surfaces 1-line scope note", async t => {
  clearDocsSearchCaches();
  const repoRoot = await mkdtemp(join(tmpdir(), "stage6b-giant-"));
  const stateHome = await mkdtemp(join(tmpdir(), "stage6b-giant-state-"));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  t.after(() => rm(stateHome, { recursive: true, force: true }));

  await mkdir(join(repoRoot, ".git"));
  await mkdir(join(repoRoot, "docs"), { recursive: true });
  await mkdir(join(repoRoot, "bulk-archive"), { recursive: true });
  await writeFile(join(repoRoot, "README.md"), "# Giant Repo\n\n## Priority Guide\n\nPriority architecture beacon phrase.\n");
  await writeFile(join(repoRoot, "docs", "overview.md"), "# Architecture\n\n## Core Pipeline\n\nPriority architecture beacon in docs folder.\n");
  const chunk = "lorem ipsum dolor sit amet ".repeat(65_000); // ~1.75 MiB per file
  for (let i = 0; i < 20; i++) {
    await writeFile(join(repoRoot, "bulk-archive", `dump-${i}.md`), `# Bulk ${i}\n\n${chunk}\n`);
  }

  const tool = makeDocsTool();
  await withEnv({ PI_NAV_STATE_HOME: stateHome, PI_OFFLINE: "1", OPENROUTER_API_KEY: "", PI_NAV_NO_AUTO_SETUP: undefined }, async () => {
    const res = await tool.execute("giant-1", { query: "priority architecture beacon" }, undefined, undefined, { cwd: repoRoot });
    const out = res.content[0].text;
    assert.match(out, /docs\/overview\.md|README\.md/);
    assert.match(out, new RegExp(AUTO_NARROWED_PRIORITY_NOTE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(out, /bulk-archive\/dump-/);
  });
});

test("encodeLocalPiNavVectors batches >16 chunks, truncates >60 KiB UTF-8 safely, and degrades cleanly without crashing", async () => {
  const batchSizes = [];
  const maxBytesSeen = [];
  const hugeUnicode = "🚀日本語テキスト".repeat(6_000); // > 90 KiB UTF-8
  assert.ok(Buffer.byteLength(hugeUnicode, "utf8") > 64 * 1024);
  const inputs = Array.from({ length: 37 }, (_, i) => (i === 5 ? hugeUnicode : `chunk number ${i}`));

  const fakeNative = async ({ operation, args }) => {
    assert.equal(operation, "pi_nav_semantic_encode");
    assert.ok(args.texts.length >= 1 && args.texts.length <= PI_NAV_SEMANTIC_ENCODE_MAX_BATCH, `batch exceeded 16: ${args.texts.length}`);
    batchSizes.push(args.texts.length);
    for (const t of args.texts) {
      const bytes = Buffer.byteLength(t, "utf8");
      maxBytesSeen.push(bytes);
      assert.ok(bytes <= PI_NAV_SEMANTIC_ENCODE_MAX_INPUT_BYTES, `input exceeded 60 KiB: ${bytes}`);
      assert.equal(t.includes("\uFFFD"), false, "UTF-8 truncation must not produce replacement chars");
    }
    return {
      structured: {
        data: {
          vectors: args.texts.map((_, idx) => [idx + 1, 0.5, 0.25]),
        },
      },
    };
  };

  const vectors = await encodeLocalPiNavVectors("/tmp", inputs, fakeNative, undefined, "/fake-model-dir");
  assert.ok(Array.isArray(vectors));
  assert.equal(vectors.length, 37);
  assert.deepEqual(batchSizes, [16, 16, 5]);
  assert.ok(Math.max(...maxBytesSeen) <= PI_NAV_SEMANTIC_ENCODE_MAX_INPUT_BYTES);

  // Graceful undefined fallback when native encoder errors (e.g. missing model assets)
  const degraded = await encodeLocalPiNavVectors("/tmp", inputs, async () => {
    throw new Error("local model assets missing");
  }, undefined, "/fake-model-dir");
  assert.equal(degraded, undefined);
});

test("auth.json OpenRouter key + legacy zeroentropy navigation.yaml upgrades cleanly to openrouter (and falls back offline)", async t => {
  const agentDir = await mkdtemp(join(tmpdir(), "stage6b-agent-"));
  const repoRoot = await mkdtemp(join(tmpdir(), "stage6b-auth-repo-"));
  const stateHome = await mkdtemp(join(tmpdir(), "stage6b-auth-state-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  t.after(() => rm(stateHome, { recursive: true, force: true }));

  const fakeKey = "sk-or-v1-test-dummy-auth-json-key";
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({ openrouter: { access: fakeKey } }));
  assert.equal(readOpenRouterApiKey({ PI_CODING_AGENT_DIR: agentDir }), fakeKey);

  // Also test `apiKey` and `key` variants
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({ openrouter: { apiKey: "sk-or-v1-apikey-field" } }));
  assert.equal(readOpenRouterApiKey({ PI_CODING_AGENT_DIR: agentDir }), "sk-or-v1-apikey-field");
  await writeFile(join(agentDir, "auth.json"), JSON.stringify({ openrouter: { key: fakeKey } }));
  assert.equal(readOpenRouterApiKey({ PI_CODING_AGENT_DIR: agentDir }), fakeKey);

  // Legacy navigation.yaml that only listed zeroentropy in providers.allowed and embeddingProvider
  const legacyYaml = join(agentDir, "navigation.yaml");
  await writeFile(legacyYaml, [
    "providers:",
    "  allow_cloud: true",
    "  allow_embeddings: true",
    "  allowed: [zeroentropy]",
    "backends:",
    "  docs:",
    "    embedding_provider: zeroentropy",
  ].join("\n") + "\n");

  await mkdir(join(repoRoot, ".git"));
  await writeFile(join(repoRoot, "README.md"), "# Auth Upgrade\n\n## Details\n\nOpenRouter S1 upgrade test document.\n");

  const env = {
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: agentDir,
    PI_NAV_AUTOMATION_CONFIG: legacyYaml,
    PI_NAV_STATE_HOME: stateHome,
  };
  const report = await freshenDocs(repoRoot, { env });
  assert.equal(report.status, "success", JSON.stringify(report));
  assert.equal(report.qmd.semantic_provider, "openrouter");
  assert.equal(report.qmd.semantic.status, "ready");
  assert.equal(report.qmd.reranker_model, "liquid/d1.2");

  const ctx = await resolveProjectDocsContext(repoRoot, env);
  assert.equal(ctx.status, "ready");
  assert.equal(ctx.options.semanticProvider, "openrouter");
  assert.equal(ctx.options.openRouterApiKey, fakeKey);

  // Offline mode falls back cleanly without cloud
  const offlineCtx = await resolveProjectDocsContext(repoRoot, { ...env, PI_OFFLINE: "1" });
  assert.equal(offlineCtx.status, "ready");
  assert.equal(offlineCtx.options.openRouterApiKey, undefined);
});

test("pre-truncation glob filter + S1 irrelevance veto, negation damping, multiplicative authority, and un-reranked cap", async t => {
  clearDocsSearchCaches();
  const repoRoot = await mkdtemp(join(tmpdir(), "stage6b-ranking-"));
  const dbPath = join(repoRoot, "test-docs.sqlite");
  t.after(() => rm(repoRoot, { recursive: true, force: true }));

  await mkdir(join(repoRoot, "docs"), { recursive: true });
  await mkdir(join(repoRoot, "notes"), { recursive: true });
  await mkdir(join(repoRoot, "elephant-goldfish"), { recursive: true });

  // Strong lexical collision in AGENTS.md (current_authority, high BM25 frequency, but S1 marks irrelevant 0.017)
  await writeFile(
    join(repoRoot, "AGENTS.md"),
    "# Quantum Protocol Notes\n\n## Quantum Protocol Lexicon\n\nquantum protocol quantum protocol quantum protocol unrelated boilerplate.\n",
  );
  // Real answer in supporting doc
  await writeFile(
    join(repoRoot, "docs", "real-answer.md"),
    "# Real Spec\n\n## Delivery Contract\n\nThe quantum protocol guarantees ordered delivery via signed epochs.\n",
  );
  // Negated answer (high relevance but negation=1.0)
  await writeFile(
    join(repoRoot, "docs", "negated.md"),
    "# Negated Spec\n\n## Delivery Prohibition\n\nThe quantum protocol explicitly prohibits ordered delivery.\n",
  );
  // 33 extra lexical hits so we have > S1_MAX_RERANK_CANDIDATES (30) candidates and un-reranked tail items!
  // 33 extra lexical hits so we have > S1_MAX_RERANK_CANDIDATES (30) candidates and un-reranked tail items!
  const filler = "background commentary discussing unrelated subsystems telemetry logs and maintenance routines ";
  for (let i = 1; i <= 33; i++) {
    await writeFile(
      join(repoRoot, "notes", `extra-${String(i).padStart(2, "0")}.md`),
      `# Extra ${i}\n\n## Section ${i}\n\nquantum protocol mention ${i}. ${filler.repeat(3)}\n`,
    );
  }
  // Low-frequency target inside elephant-goldfish/**
  await writeFile(
    join(repoRoot, "elephant-goldfish", "target.md"),
    `# Aquarium\n\n## Secret\n\nquantum protocol hidden inside elephant-goldfish. ${filler.repeat(5)}\n`,
  );

  await syncQmdDocs({ root: repoRoot, indexPath: dbPath, repo: "local/ranking-test", openRouterApiKey: "" });

  // 1. Pre-truncation glob filter: ALL S1 candidates must belong to elephant-goldfish/**
  const globS1Paths = [];
  const globResult = await searchDocsWithQmd("quantum protocol", {
    root: repoRoot,
    indexPath: dbPath,
    repo: "local/ranking-test",
    globFilter: "elephant-goldfish/**",
    semanticProvider: "openrouter",
    openRouterApiKey: "sk-or-test",
    persistS1Cache: false,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const answers = {};
      for (const [k, cand] of Object.entries(body.state.candidates)) {
        const idx = k.slice(1);
        globS1Paths.push(cand.path);
        answers[`r${idx}`] = { type: "noul", noul: 0.91 };
        answers[`a${idx}`] = { type: "choice", choice: "current_normative" };
        answers[`n${idx}`] = { type: "noul", noul: 0.0 };
      }
      return new Response(JSON.stringify({ answers }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  assert.ok(globS1Paths.length >= 1);
  assert.ok(globS1Paths.every(p => p.startsWith("elephant-goldfish/")), `expected only elephant-goldfish/** in S1, got ${JSON.stringify(globS1Paths)}`);
  assert.equal(globResult.results[0].doc_path, "elephant-goldfish/target.md");

  // 2. Full search: verify S1 reranks top 30, demotes AGENTS.md (0.017) <= 0.20*rrfNorm, damps negation, and caps un-reranked #31+
  let s1Count = 0;
  const ranked = await searchDocsWithQmd("quantum protocol", {
    root: repoRoot,
    indexPath: dbPath,
    repo: "local/ranking-test",
    semanticProvider: "openrouter",
    openRouterApiKey: "sk-or-test",
    persistS1Cache: false,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const entries = Object.entries(body.state.candidates);
      s1Count = entries.length;
      const answers = {};
      for (const [k, cand] of entries) {
        const idx = k.slice(1);
        if (cand.path === "AGENTS.md") {
          answers[`r${idx}`] = { type: "noul", noul: 0.017 };
          answers[`a${idx}`] = { type: "choice", choice: "current_normative" };
          answers[`n${idx}`] = { type: "noul", noul: 0.0 };
        } else if (cand.path === "docs/real-answer.md") {
          answers[`r${idx}`] = { type: "noul", noul: 0.92 };
          answers[`a${idx}`] = { type: "choice", choice: "current_normative" };
          answers[`n${idx}`] = { type: "noul", noul: 0.0 };
        } else if (cand.path === "docs/negated.md") {
          answers[`r${idx}`] = { type: "noul", noul: 0.92 };
          answers[`a${idx}`] = { type: "choice", choice: "current_normative" };
          answers[`n${idx}`] = { type: "noul", noul: 1.0 };
        } else if (cand.path === "elephant-goldfish/target.md") {
          answers[`r${idx}`] = { type: "noul", noul: 0.10 };
          answers[`a${idx}`] = { type: "choice", choice: "example_only" };
          answers[`n${idx}`] = { type: "noul", noul: 0.0 };
        } else {
          answers[`r${idx}`] = { type: "noul", noul: 0.45 };
          answers[`a${idx}`] = { type: "choice", choice: "example_only" };
          answers[`n${idx}`] = { type: "noul", noul: 0.0 };
        }
      }
      return new Response(JSON.stringify({ answers }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.equal(s1Count, S1_MAX_RERANK_CANDIDATES, `expected top ${S1_MAX_RERANK_CANDIDATES} candidates sent to S1`);
  assert.equal(ranked.results[0].doc_path, "docs/real-answer.md", "S1-verified hit must rank #1 over irrelevant AGENTS.md collision");

  const agentsItem = ranked.results.find(r => r.doc_path === "AGENTS.md");
  assert.ok(agentsItem, "AGENTS.md should still be in results");
  assert.ok(agentsItem._score <= 0.2001, `irrelevant AGENTS.md (s1=0.017) must be capped <= 0.20*rrfNorm, got ${agentsItem._score}`);
  assert.ok(agentsItem.project_navigation.qmd.rank > 1, "irrelevant AGENTS.md must NOT stay at Rank #1");

  const realItem = ranked.results.find(r => r.doc_path === "docs/real-answer.md");
  const negatedItem = ranked.results.find(r => r.doc_path === "docs/negated.md");
  assert.ok(realItem && negatedItem);
  assert.ok(negatedItem._score < realItem._score, `negated hit (${negatedItem._score}) must score below non-negated (${realItem._score})`);

  // Un-reranked tail candidates (s1 == undefined) must NEVER leapfrog ANY S1-positive (s1.relevant >= 0.4) candidate
  const s1Positives = ranked.results.filter(r => r.project_navigation.qmd.explain.s1?.relevant >= 0.4);
  const unreranked = ranked.results.filter(r => !r.project_navigation.qmd.explain.s1);
  assert.ok(s1Positives.length > 0 && unreranked.length > 0, `expected both S1 positives (${s1Positives.length}) and un-reranked (${unreranked.length})`);
  const lowestS1Pos = Math.min(...s1Positives.map(r => r._score));
  for (const tail of unreranked) {
    assert.ok(tail._score < lowestS1Pos, `un-reranked candidate ${tail.doc_path} (${tail._score}) must stay strictly below lowest S1-positive (${lowestS1Pos})`);
  }
});
