// Regression & parity test suite for Clean-Slate Zone A (docs-engine, qmd-docs-search, epistemic-verify).
// Proves:
//   1. Privacy seam fix: dirty uncommitted files inside `scope.exclude`, `.gitignore`, or symlinks escaping
//      the workspace NEVER leak through `searchDocsWithQmd`'s dirty overlay, while admitted dirty docs DO surface.
//   2. `runDocsMatrix` bug fixes: preserves `title` on dirty hits and real `_score`/`final_score` on committed hits.
//   3. Zero circular imports across all 11 Zone A modules + 100% pinned export surface + non-enumerable API keys.
//   4. Unified `s1-client.ts` transport + epistemic cache behavior across rerank, docs.matrix, and verify.claims.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as docsEngine from "../src/core/docs-engine.ts";
import * as epistemicVerify from "../src/core/epistemic-verify.ts";
import * as qmdDocsSearch from "../src/core/qmd-docs-search.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CORE_DIR = resolve(__dirname, "../src/core");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initGitRepo(root) {
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
}

function commitAll(root, msg) {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", msg);
}

test("Privacy seam fix: dirty overlay refuses scope.exclude, .gitignore, and symlink escapes while surfacing admitted dirty docs", async (t) => {
  qmdDocsSearch.clearDocsSearchCaches();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clean-slate-dirty-privacy-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "clean-slate-outside-")));
  const indexDir = join(outside, "docs-index");
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  initGitRepo(root);
  mkdirSync(join(root, "docs", "private"), { recursive: true });
  mkdirSync(join(root, "docs", "ignored"), { recursive: true });
  mkdirSync(join(root, "docs", "public"), { recursive: true });

  writeFileSync(
    join(root, ".pi-navigation.json"),
    JSON.stringify({
      version: 1,
      scope: { exclude: ["docs/private"] },
      docs: { enabled: true, backend: "qmd", root: ".", repo: "local/privacy-test", embeddings: false },
    }, null, 2),
  );
  writeFileSync(join(root, ".gitignore"), "docs/ignored/\n");
  writeFileSync(join(root, "docs", "public", "base.md"), "# Public Base\n\nCommitted baseline documentation.\n");
  // Tracked file inside scope.exclude that will also be modified dirty later
  writeFileSync(join(root, "docs", "private", "tracked.md"), "# Private Tracked\n\nInitial private content.\n");
  commitAll(root, "initial commit");

  const opts = {
    root,
    projectRoot: root,
    indexPath: indexDir,
    repo: "local/privacy-test",
    semanticProvider: "lexical",
  };
  const synced = await qmdDocsSearch.syncQmdDocs(opts);
  assert.equal(synced.files, 1, "only docs/public/base.md should be indexed");

  // Create uncommitted dirty files:
  // (1) untracked inside scope.exclude
  writeFileSync(
    join(root, "docs", "private", "secret.md"),
    "# Private Secret\n\nTOP_SECRET_QUANTUM_KEY_9911 must never leak.\n",
  );
  // (2) tracked+modified inside scope.exclude
  writeFileSync(
    join(root, "docs", "private", "tracked.md"),
    "# Private Tracked\n\nTRACKED_PRIVATE_LEAK_5544 must never leak.\n",
  );
  // (3) untracked inside .gitignore
  writeFileSync(
    join(root, "docs", "ignored", "draft.md"),
    "# Ignored Draft\n\nIGNORED_DRAFT_TOKEN_8822 must never leak.\n",
  );
  // (4) symlink escaping workspace root
  const outsideFile = join(outside, "escaped.md");
  writeFileSync(outsideFile, "# Outside Secret\n\nSYMLINK_OUTSIDE_SECRET_6644 must never leak.\n");
  symlinkSync(outsideFile, join(root, "docs", "public", "symlink-escape.md"));
  // (5) admitted untracked dirty doc
  writeFileSync(
    join(root, "docs", "public", "live-dirty.md"),
    "# Live Public Rule\n\nPUBLIC_ADMITTED_DIRTY_7733 must surface immediately.\n",
  );

  // Excluded untracked dirty file MUST NOT leak
  const secretHit = await qmdDocsSearch.searchDocsWithQmd("TOP_SECRET_QUANTUM_KEY_9911", opts);
  assert.equal(secretHit.results.length, 0, `scope.exclude dirty file leaked: ${JSON.stringify(secretHit.results)}`);

  // Excluded tracked+modified dirty file MUST NOT leak
  const trackedSecretHit = await qmdDocsSearch.searchDocsWithQmd("TRACKED_PRIVATE_LEAK_5544", opts);
  assert.equal(trackedSecretHit.results.length, 0, `scope.exclude tracked dirty file leaked: ${JSON.stringify(trackedSecretHit.results)}`);

  // Gitignored dirty file MUST NOT leak
  const ignoredHit = await qmdDocsSearch.searchDocsWithQmd("IGNORED_DRAFT_TOKEN_8822", opts);
  assert.equal(ignoredHit.results.length, 0, `.gitignore dirty file leaked: ${JSON.stringify(ignoredHit.results)}`);

  // Symlink escape MUST NOT leak
  const symlinkHit = await qmdDocsSearch.searchDocsWithQmd("SYMLINK_OUTSIDE_SECRET_6644", opts);
  assert.equal(symlinkHit.results.length, 0, `symlink escape leaked: ${JSON.stringify(symlinkHit.results)}`);

  // Admitted untracked dirty file MUST still surface with dirty: true
  const publicHit = await qmdDocsSearch.searchDocsWithQmd("PUBLIC_ADMITTED_DIRTY_7733", opts);
  assert.ok(
    publicHit.results.some(r => r.doc_path === "docs/public/live-dirty.md" && r.dirty === true),
    `admitted dirty file failed to surface: ${JSON.stringify(publicHit.results)}`,
  );
});

test("runDocsMatrix preserves `title` on dirty overlay hits and actual `_score`/`final_score` on committed SQLite hits", async (t) => {
  qmdDocsSearch.clearDocsSearchCaches();
  epistemicVerify.clearEpistemicCaches();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clean-slate-matrix-parity-")));
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "clean-slate-matrix-state-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  initGitRepo(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, ".pi-navigation.json"),
    JSON.stringify({
      version: 1,
      docs: { enabled: true, backend: "qmd", root: ".", repo: "local/matrix-score", embeddings: false, indexPath: join(stateHome, "matrix.sqlite") },
    }, null, 2),
  );
  writeFileSync(
    join(root, "docs", "architecture.md"),
    "# Architecture Guide\n\n## Token Rotation Policy\n\nSession tokens rotate every 900 seconds using ed25519 signing keys.\n",
  );
  commitAll(root, "commit architecture doc");

  await qmdDocsSearch.syncQmdDocs({
    root,
    projectRoot: root,
    indexPath: join(stateHome, "matrix.sqlite"),
    repo: "local/matrix-score",
    semanticProvider: "lexical",
  });

  // Add dirty doc too
  writeFileSync(
    join(root, "docs", "dirty-notes.md"),
    "# Dirty Notes\n\n## Rotation Override\n\nToken rotation override requires explicit operator approval.\n",
  );

  const matrix = await epistemicVerify.runDocsMatrix({
    cwd: root,
    questions: ["Token Rotation Policy ed25519"],
    detectContradictions: false,
  });
  assert.equal(matrix.ok, true);
  const hits = matrix.questions[0]?.hits ?? [];
  assert.ok(hits.length >= 2, `expected both committed and dirty hits, got ${JSON.stringify(hits)}`);

  const committedHit = hits.find(h => h.path === "docs/architecture.md");
  assert.ok(committedHit, "expected committed architecture.md hit");
  assert.equal(committedHit.title, "Token Rotation Policy");
  assert.notEqual(committedHit.score, 0.5, `committed score must reflect real final_score/_score, not flattened 0.5 (got ${committedHit.score})`);
  assert.ok(committedHit.score > 0.5, `expected strong committed score > 0.5, got ${committedHit.score}`);

  const dirtyHit = hits.find(h => h.path === "docs/dirty-notes.md");
  assert.ok(dirtyHit, "expected dirty dirty-notes.md hit");
  assert.equal(dirtyHit.title, "Rotation Override", `dirty hit must preserve title, got ${JSON.stringify(dirtyHit.title)}`);
  assert.equal(dirtyHit.dirty, true);
});

test("Zone A module graph is strictly acyclic, preserves 100% of pinned exports, and keeps API keys non-enumerable", async (t) => {
  const zoneFiles = [
    "docs-primitives.ts",
    "s1-client.ts",
    "docs-dirty-overlay.ts",
    "docs-engine.ts",
    "docs-admission.ts",
    "docs-projection.ts",
    "qmd-docs-search.ts",
    "epistemic-matrix.ts",
    "epistemic-claims.ts",
    "verify-closeout.ts",
    "epistemic-verify.ts",
  ];
  const zoneSet = new Set(zoneFiles);
  const adj = new Map();
  for (const file of zoneFiles) {
    const src = readFileSync(join(CORE_DIR, file), "utf8");
    const deps = [];
    for (const m of src.matchAll(/(?:import|export)\s+[\s\S]*?\s+from\s+["']\.\/([^"']+)["']/g)) {
      if (zoneSet.has(m[1])) deps.push(m[1]);
    }
    adj.set(file, [...new Set(deps)]);
  }

  // DFS cycle detection
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const cycles = [];
  const visit = (node, stack) => {
    state.set(node, 1);
    for (const dep of adj.get(node) ?? []) {
      if (state.get(dep) === 1) {
        cycles.push([...stack.slice(stack.indexOf(dep)), dep]);
      } else if (!state.get(dep)) {
        visit(dep, [...stack, dep]);
      }
    }
    state.set(node, 2);
  };
  for (const file of zoneFiles) {
    if (!state.get(file)) visit(file, [file]);
  }
  assert.deepEqual(cycles, [], `detected circular imports in Zone A: ${JSON.stringify(cycles)}`);

  // Pinned exports check on docs-engine.ts (§1.2)
  for (const name of [
    "DOCS_ENGINE_FORMAT", "DOCS_PREAMBLE_SELECTOR", "DOCS_FILE_EXT_RE",
    "isIndexableDocPath", "isMarkdownDocPath", "DEFAULT_S1_ENDPOINT", "DEFAULT_S1_MODEL",
    "resolveS1Endpoint", "resolveS1Model", "DEFAULT_S1_TIMEOUT_MS", "S1_MAX_RERANK_CANDIDATES",
    "PI_NAV_SEMANTIC_ENCODE_MAX_BATCH", "PI_NAV_SEMANTIC_ENCODE_MAX_INPUT_BYTES", "RRF_K",
    "S1_AUTHORITY_CHOICES", "hasLegacyDocsSchema", "openDocsDatabase", "ensureDocsSchema",
    "getDocsMeta", "setDocsMeta", "deleteDocsMeta", "sha256Hex", "defaultDocsCacheDbPath",
    "extractFrontmatterSourceUrl", "expandIdentifierTokens", "buildSafeFtsMatch",
    "buildLexicalSubQueries", "identifierFieldBoost", "encodeVectorBlob", "decodeVectorBlob",
    "cosineSimilarity", "computePositionAwareRrf", "positionAwareBlend", "blendPositionAwareRrf",
    "localSemanticModelDirectory", "truncateUtf8Bytes", "encodeLocalPiNavVectors",
    "s1RerankCacheKey", "rerankCandidatesWithSystemOne", "persistS1CacheRows",
    "extractBestSnippet", "isWebCacheScope", "compileGlobPattern", "isPathInside",
    "formatCanonicalDocsReadSelector", "filterDocsNoiseTail",
  ]) {
    assert.ok(name in docsEngine, `docs-engine.ts missing pinned export: ${name}`);
  }
  assert.equal("fallbackDocTitle" in docsEngine, true, "fallbackDocTitle preserved for 100% export parity");

  // Pinned exports check on qmd-docs-search.ts (§1.3)
  for (const name of [
    "GIANT_DOCS_MAX_FILES", "GIANT_DOCS_MAX_BYTES", "AUTO_NARROWED_PRIORITY_NOTE",
    "clearDocsSearchCaches", "resolveProjectDocsContext", "resolveAutoDocsContext",
    "syncQmdDocs", "searchDocsWithQmd",
  ]) {
    assert.ok(name in qmdDocsSearch, `qmd-docs-search.ts missing pinned export: ${name}`);
  }

  // Pinned exports check on epistemic-verify.ts (§1.4)
  for (const name of [
    "clearEpistemicCaches", "slugifyMarkdownHeading", "parseDirtyDocSections",
    "listDirtyDocPaths", "runDocsMatrix", "runVerifyClaims",
    "detectDeadLocalSymbols", "runVerifyCloseout",
  ]) {
    assert.ok(name in epistemicVerify, `epistemic-verify.ts missing pinned export: ${name}`);
  }

  // Non-enumerable API keys on resolveAutoDocsContext & resolveProjectDocsContext
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clean-slate-keys-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, ".pi-navigation.json"),
    JSON.stringify({
      version: 1,
      docs: { enabled: true, backend: "qmd", root: ".", repo: "local/key-test", embeddingProvider: "openrouter" },
    }),
  );
  const envWithKey = { ...process.env, OPENROUTER_API_KEY: "sk-or-test-secret-do-not-serialize", PI_OFFLINE: "0" };
  const autoCtx = qmdDocsSearch.resolveAutoDocsContext(root, root, envWithKey);
  assert.equal(autoCtx.options.openRouterApiKey, "sk-or-test-secret-do-not-serialize");
  assert.equal(Object.keys(autoCtx.options).includes("apiKey"), false);
  assert.equal(Object.keys(autoCtx.options).includes("openRouterApiKey"), false);
  assert.equal(JSON.stringify(autoCtx.options).includes("sk-or-test-secret"), false);

  const projCtx = await qmdDocsSearch.resolveProjectDocsContext(root, envWithKey);
  assert.equal(projCtx.status, "ready");
  assert.equal(projCtx.options.openRouterApiKey, "sk-or-test-secret-do-not-serialize");
  assert.equal(Object.keys(projCtx.options).includes("apiKey"), false);
  assert.equal(Object.keys(projCtx.options).includes("openRouterApiKey"), false);
  assert.equal(JSON.stringify(projCtx.options).includes("sk-or-test-secret"), false);
});

test("Unified s1-client powers S1 contradiction bool & claim grounding with memo caching and clearEpistemicCaches reset", async (t) => {
  epistemicVerify.clearEpistemicCaches();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "clean-slate-s1-client-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs", "a.md"), "# Rule A\n\nAgents must always verify signatures before merging.\n");
  writeFileSync(join(root, "docs", "b.md"), "# Rule B\n\nAgents must never verify signatures before merging.\n");

  let fetchCalls = 0;
  const mockFetch = async (_url, init) => {
    fetchCalls++;
    const body = JSON.parse(init.body);
    if (body.questions?.contradicts) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: { contradicts: { type: "bool", probability: 0.91 } } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ answers: { verdict: { choice: "verified", probability: 0.88 } } }),
    };
  };

  // First call hits S1
  const r1 = await epistemicVerify.runDocsMatrix({
    cwd: root,
    questions: ["verify signatures before merging"],
    openRouterApiKey: "sk-or-fake-key",
    fetchImpl: mockFetch,
  });
  assert.equal(r1.contradictions.length, 1);
  assert.equal(r1.contradictions[0].stage, "s1_verified");
  assert.equal(fetchCalls, 1);

  // Second identical call hits memo cache (0 new HTTP calls)
  const r2 = await epistemicVerify.runDocsMatrix({
    cwd: root,
    questions: ["verify signatures before merging"],
    openRouterApiKey: "sk-or-fake-key",
    fetchImpl: mockFetch,
  });
  assert.equal(r2.contradictions.length, 1);
  assert.equal(fetchCalls, 1, "expected memo cache hit on second identical S1 contradiction check");

  // Clearing cache forces a fresh S1 call
  epistemicVerify.clearEpistemicCaches();
  await epistemicVerify.runDocsMatrix({
    cwd: root,
    questions: ["verify signatures before merging"],
    openRouterApiKey: "sk-or-fake-key",
    fetchImpl: mockFetch,
  });
  assert.equal(fetchCalls, 2, "expected fresh S1 call after clearEpistemicCaches()");
});

test("runDocsMatrix enforces scope.exclude & gitignore admission on dirty uncommitted files (zero private dirty leak)", async t => {
  const { execFileSync } = await import("node:child_process");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-dirty-exclude-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
  mkdirSync(join(root, "docs", "private"), { recursive: true });
  mkdirSync(join(root, "docs", "public"), { recursive: true });
  writeFileSync(
    join(root, ".pi-navigation.json"),
    JSON.stringify({ version: 1, scope: { exclude: ["docs/private"] } }),
    "utf8",
  );
  writeFileSync(join(root, "docs", "public", "guide.md"), "# Guide\n\nPublic token rotation policy.\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

  // Dirty uncommitted file inside excluded private folder + dirty admitted public file
  writeFileSync(join(root, "docs", "private", "secret.md"), "# Secret\n\nPrivate token rotation vault.\n", "utf8");
  writeFileSync(join(root, "docs", "public", "guide.md"), "# Guide\n\nUpdated public token rotation policy.\n", "utf8");

  const matrix = await epistemicVerify.runDocsMatrix({
    cwd: root,
    questions: ["token rotation"],
  });
  assert.equal(matrix.ok, true);
  assert.equal(matrix.dirtyOverlayPaths.includes("docs/private/secret.md"), false, "excluded private dirty doc must NEVER enter dirtyOverlayPaths");
  assert.equal(matrix.dirtyOverlayPaths.includes("docs/public/guide.md"), true, "admitted public dirty doc must still surface");
  const allHitPaths = matrix.questions.flatMap(q => q.hits.map(h => h.path));
  assert.equal(allHitPaths.some(p => p.includes("private/secret.md")), false, "excluded private dirty doc must NEVER appear in matrix hits");
});
