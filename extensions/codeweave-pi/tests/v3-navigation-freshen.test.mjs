import assert from "node:assert/strict";
import childProcess, { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { freshenDocs, main, parseArgs } from "../scripts/navigation-freshen.mjs";
import { VALUE_EXCLUDE_DIR_NAMES } from "../src/core/navigation-value-policy.ts";

const execFileP = promisify(execFile);
const FRESHEN = new URL("../scripts/navigation-freshen.mjs", import.meta.url);

function fakeLocalLlm() {
  return {
    embedModelName: "local-test-embed",
    generateModelName: "local-test-generate",
    rerankModelName: "local-test-rerank",
    async embed() { return { embedding: [1, 0, 0], model: this.embedModelName }; },
    async embedBatch(texts) { return texts.map(() => ({ embedding: [1, 0, 0], model: this.embedModelName })); },
    async generate() { return null; },
    async expandQuery() { return []; },
    async rerank(_query, documents) { return { model: this.rerankModelName, results: documents.map((document, index) => ({ file: document.file, index, score: index === 0 ? 0.95 : 0.75 })) }; },
    async modelExists(model) { return { name: model, exists: true }; },
    async dispose() {},
  };
}

async function fixture() {
  return mkdtemp(join(tmpdir(), "pi-nav-freshen-"));
}

async function makeRepo() {
  const root = await fixture();
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "demo" }));
  await mkdir(join(root, "src", "read"), { recursive: true });
  await writeFile(join(root, "src", "read", "mod.rs"), "pub fn read_ranges_with_budget() {}\n");
  return root;
}

async function makeDocsRepo() {
  const root = await makeRepo();
  await writeFile(join(root, "README.md"), "# Overview\n\nstructural awareness in one call\n");
  await mkdir(join(root, ".research"), { recursive: true });
  await writeFile(join(root, ".research", "retired-docs-backend.md"), "# Retired research\n\nMust not appear in normal docs navigation.\n");
  return root;
}




test("navigation value policy excludes hidden/generated code graph inputs by default", () => {
  for (const dir of [".tmp", ".pi", ".agents", ".agent", ".claude", ".codex", ".research", ".gsd", "sessions", "graphify-out", "node_modules", "vendor"]) {
    assert.ok(VALUE_EXCLUDE_DIR_NAMES.includes(dir), `${dir} missing from navigation value-policy excludes`);
  }
});


test("navigation freshen refuses the retired architecture lane before mutation or spawn", async t => {
  const root = await makeRepo();
  await mkdir(join(root, ".code-review-graph"), { recursive: true });
  await writeFile(join(root, ".code-review-graph", "graph.db"), "retired store bytes");
  await writeFile(join(root, ".pi-navigation.json"), JSON.stringify({ architecture: { enabled: true, indexPath: ".code-review-graph/graph.db" } }));
  const artifacts = [join(root, ".code-review-graph", "graph.db"), join(root, ".pi-navigation.json")];
  const before = await Promise.all(artifacts.map(async path => ({ path, bytes: await readFile(path) })));

  // Public contract: the retired lane exits non-zero with an actionable refusal.
  const cli = await execFileP(process.execPath, [FRESHEN.pathname, "architecture", "--path", root], { encoding: "utf8" })
    .then(() => undefined, error => error);
  assert.ok(cli, "the retired architecture lane must exit non-zero");
  assert.equal(cli.code, 1);
  assert.match(String(cli.stderr), /architecture.*retired|retired.*architecture/i);

  // In-process contract: the refusal precedes every spawn and every write.
  const spawns = t.mock.method(childProcess, "spawnSync", () => { throw new Error("the retired lane must not launch work"); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(() => main(["architecture", "--path", root]),
    error => /architecture/i.test(error.message) && /retired/i.test(error.message));
  assert.equal(spawns.mock.callCount(), 0, "a retired lane must be refused before any child process");
  assert.equal(existsSync(join(root, ".pi")), false, "a retired lane must be refused before any navigation state exists");
  for (const entry of before) assert.deepEqual(await readFile(entry.path), entry.bytes, `${entry.path} must be untouched`);
});

test("navigation freshen projects Markdown sections into QMD and updates config/state", async () => {
  const root = await makeDocsRepo();
  await mkdir(join(root, ".pi", "navigation"), { recursive: true });
  await writeFile(join(root, ".pi", "navigation", "config.json"), JSON.stringify({ providers: { allowLocalModelDownloads: false } }));
  const report = await freshenDocs(root, { env: { PATH: process.env.PATH }, docsRepo: "local/fake-docs", query: "structural awareness", qmdLlm: fakeLocalLlm() });
  assert.equal(report.status, "success", JSON.stringify(report));
  assert.equal(report.repo, "local/fake-docs");
  assert.equal(report.qmd.status, "ready");
  assert.equal(report.qmd.semantic_provider, "local");
  assert.ok(Number(report.qmd.sections) > 0);
  const config = JSON.parse(await readFile(report.configPath, "utf8"));
  const state = JSON.parse(await readFile(report.statePath, "utf8"));
  assert.equal(existsSync(join(root, ".pi-navigation.json")), false, "freshenDocs must not poison repo root without --in-repo");
  assert.equal(config.docs.backend, "qmd");
  assert.equal(config.docs.queryCommand, undefined);
  assert.equal(config.docs.queryTransport, undefined);
  assert.equal(config.docs.repo, "local/fake-docs");
  assert.equal(config.docs.embeddingProvider, "auto");
  assert.equal(state.indexes.docs.qmd.generation, report.qmd.generation);
  assert.ok(report.diagnostics.includes("docs_backend=qmd-sections"));

  const warm = await freshenDocs(root, { env: { PATH: process.env.PATH }, qmdLlm: fakeLocalLlm() });
  assert.equal(warm.status, "success", JSON.stringify(warm));
  assert.equal(warm.repo, "local/fake-docs");
  assert.ok(Number(warm.qmd.unchanged) > 0);
  assert.equal(Number(warm.qmd.changed), 0);
});

test("navigation freshen migrates obsolete docs config to the QMD-owned lexical lane", async () => {
  const root = await makeDocsRepo();
  const legacyDir = join(root, ".pi", "navigation", "jdocmunch", "native");
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, "user-owned-marker"), "preserve\n");
  await writeFile(join(root, ".pi-navigation.json"), JSON.stringify({
    docs: {
      enabled: true,
      backend: "jDocMunch",
      repo: "local/legacy-docs",
      root: ".",
      indexPath: ".pi/navigation/jdocmunch/native",
      queryCommand: "/obsolete/jdocmunch-mcp",
      queryTransport: "native-mcp",
      indexCommand: "/obsolete/jdocmunch-mcp",
      quality: { embeddings: "auto", aiSummaries: true },
      autoPrepare: true,
    },
  }));
  await writeFile(join(root, ".pi", "navigation", "state.json"), JSON.stringify({
    indexes: { docs: { eligibleFiles: 28, selectedFiles: 42, backendIdentity: { name: "retired" } } },
  }));

  const report = await freshenDocs(root, { env: { PATH: process.env.PATH }, qmdLlm: fakeLocalLlm() });
  assert.equal(report.status, "success", JSON.stringify(report));
  assert.equal(report.qmd.status, "ready");
  assert.equal(report.qmd.semantic.status, "ready");
  assert.equal(report.qmd.semantic_provider, "local");
  const config = JSON.parse(await readFile(join(root, ".pi-navigation.json"), "utf8"));
  const state = JSON.parse(await readFile(join(root, ".pi", "navigation", "state.json"), "utf8"));
  assert.equal(config.docs.backend, "qmd");
  assert.equal(config.docs.indexPath, ".pi/navigation/qmd");
  assert.equal(config.docs.queryCommand, undefined);
  assert.equal(config.docs.queryTransport, undefined);
  assert.equal(config.docs.indexCommand, undefined);
  assert.equal(config.docs.quality, undefined);
  assert.equal(config.docs.autoPrepare, true);
  assert.equal(state.indexes.docs.indexPath, ".pi/navigation/qmd");
  assert.equal(state.indexes.docs.qmd.status, "ready");
  assert.equal(state.indexes.docs.eligibleFiles, undefined);
  assert.equal(state.indexes.docs.selectedFiles, undefined);
  assert.equal(state.indexes.docs.backendIdentity, undefined);
  assert.equal(await readFile(join(legacyDir, "user-owned-marker"), "utf8"), "preserve\n");
});

test("provider degradation still publishes the current lexical QMD lane", async () => {
  const root = await makeDocsRepo();
  const report = await freshenDocs(root, {
    env: { PATH: process.env.PATH },
    qmdLlm: {
      ...fakeLocalLlm(),
      async embedBatch() { throw new Error("provider unavailable"); },
    },
  });

  assert.equal(report.status, "success", JSON.stringify(report));
  assert.equal(report.qmd.status, "lexical_ready");
  assert.equal(report.qmd.semantic.status, "degraded");
  assert.equal(report.qmd.semantic.reason, "provider_embedding_failed");
  assert.ok(Number(report.qmd.health.needsEmbedding) > 0);
  const config = JSON.parse(await readFile(report.configPath, "utf8"));
  const state = JSON.parse(await readFile(report.statePath, "utf8"));
  assert.equal(existsSync(join(root, ".pi-navigation.json")), false, "freshenDocs must not poison repo root without --in-repo");
  assert.equal(config.docs.backend, "qmd");
  assert.equal(state.indexes.docs.qmd.semantic.status, "degraded");
});

test("explicit OpenRouter docs freshen persists the provider and liquid/d1.2 S1 reranker without remote /embeddings calls", async () => {
  const root = await makeDocsRepo();
  const requests = [];
  const report = await freshenDocs(root, {
    docsProvider: "openrouter",
    env: { PATH: process.env.PATH, OPENROUTER_API_KEY: "configured" },
    providerFetch: async (url) => {
      requests.push(String(url));
      throw new Error("owned docs engine must not call remote /embeddings during freshen");
    },
  });
  assert.equal(report.status, "success", JSON.stringify(report));
  assert.equal(report.qmd.status, "ready");
  assert.equal(report.qmd.semantic.status, "ready");
  assert.equal(report.qmd.semantic_provider, "openrouter");
  assert.equal(report.qmd.provider, "docs-engine+openrouter-s1");
  assert.equal(report.qmd.reranker_model, "liquid/d1.2");
  assert.ok(
    report.qmd.embedding_model === undefined || report.qmd.embedding_model === "pi-nav-model2vec-256d",
    `unexpected embedding_model: ${report.qmd.embedding_model}`,
  );
  assert.equal(requests.length, 0);
  const config = JSON.parse(await readFile(report.configPath, "utf8"));
  const state = JSON.parse(await readFile(report.statePath, "utf8"));
  assert.equal(existsSync(join(root, ".pi-navigation.json")), false, "freshenDocs must not poison repo root without --in-repo");
  assert.equal(config.docs.embeddingProvider, "openrouter");
  assert.equal(state.indexes.docs.qmd.reranker_model, "liquid/d1.2");
});

test("lexical lifecycle mode never invokes a configured semantic provider", async () => {
  const root = await makeDocsRepo();
  let providerCalls = 0;
  const report = await freshenDocs(root, {
    env: { PATH: process.env.PATH, OPENROUTER_API_KEY: "configured" },
    useEmbeddings: "false",
    providerFetch: async () => { providerCalls += 1; throw new Error("must not be called"); },
  });
  assert.equal(report.status, "success", JSON.stringify(report));
  assert.equal(report.qmd.status, "lexical_ready");
  assert.equal(report.qmd.semantic.status, "unavailable");
  assert.equal(providerCalls, 0);
});

test("failed lexical migration preserves obsolete public configuration for lifecycle retry", async () => {
  const root = await makeDocsRepo();
  const previous = {
    docs: { enabled: true, backend: "jDocMunch", repo: "local/legacy-docs", root: ".", indexPath: ".pi/navigation/jdocmunch/native", queryCommand: "/obsolete" },
  };
  await writeFile(join(root, ".pi-navigation.json"), JSON.stringify(previous));

  const report = await freshenDocs(root, {
    env: { PATH: process.env.PATH },
    callNative: async () => { throw new Error("pi-nav projection unavailable"); },
  });
  assert.equal(report.status, "error");
  assert.match(report.root_cause, /pi-nav projection unavailable/);
  assert.deepEqual(JSON.parse(await readFile(join(root, ".pi-navigation.json"), "utf8")), previous);
});

test("navigation freshen CLI supports the QMD docs lane without backend executable flags", async () => {
  const root = await makeDocsRepo();
  const { stdout } = await execFileP(process.execPath, [FRESHEN.pathname, "docs", "--path", root, "--docs-repo", "local/cli-docs", "--query", "structural awareness", "--use-embeddings", "false", "--json"], {
    env: { ...process.env, PATH: process.env.PATH },
    timeout: 30_000,
  });
  const report = JSON.parse(stdout);
  assert.equal(report.status, "success", JSON.stringify(report));
  assert.equal(report.repo, "local/cli-docs");
  assert.ok(["ready", "lexical_ready"].includes(report.qmd.status), JSON.stringify(report.qmd));
});


test("navigation freshen parseArgs accepts setup timeout and explicit refresh/reindex flags", () => {
  const args = parseArgs(["docs", "--timeout-ms", "600000", "--verify-timeout-ms", "120000", "--force-reindex"]);
  assert.equal(args.lane, "docs");
  assert.equal(args.timeoutMs, 600000);
  assert.equal(args.verifyTimeoutMs, 120000);
  assert.equal(args.forceReindex, true);
  const docs = parseArgs(["docs", "--docs-index-path", ".pi/navigation/custom-qmd"]);
  assert.equal(docs.docsIndexPath, ".pi/navigation/custom-qmd");
  const provider = parseArgs(["docs", "--docs-provider", "local"]);
  assert.equal(provider.docsProvider, "local");
  assert.throws(() => parseArgs(["graph", "--graphify-mode", "rich-update"]), /retired/i);
});
