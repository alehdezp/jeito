import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { searchDocsWithQmd, syncQmdDocs } from "../src/core/qmd-docs-search.ts";
import { positionAwareBlend } from "../src/core/docs-engine.ts";

import { AdapterRegistry } from "../../websift/src/registry.ts";
import { __setDestinationLookupForTest } from "../../websift/src/destination-policy.ts";
import { registerWebFetch } from "../../websift/src/tools/web-fetch.ts";
import { __setS1ApiKeyForTest, __setS1FetchForTest, clearSystemOneRescueCache, DEFAULT_S1_MODEL } from "../../websift/src/s1-rescue.ts";
import { __setWebclawVersionForTest } from "../../websift/src/webclaw-spawn.ts";
import { cacheRoot, writeCache } from "../../websift/src/fetch-cache.ts";

const extensionRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("Stage 4B: codeweave-pi package.json runtime dependencies contain ONLY diff, js-tiktoken, yaml and native/qmd is deleted", () => {
  const pkg = JSON.parse(readFileSync(join(extensionRoot, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["diff", "js-tiktoken", "yaml"]);
  for (const removed of ["node-llama-cpp", "sqlite-vec", "fast-glob", "picomatch", "better-sqlite3", "@types/better-sqlite3"]) {
    assert.equal(pkg.dependencies[removed], undefined);
    assert.equal(pkg.devDependencies?.[removed], undefined);
  }
  assert.equal(existsSync(join(extensionRoot, "native", "qmd")), false, "vendored native/qmd must be deleted");
});

test("Stage 4B: owned docs_search ranks Markdown sections with read-compatible selectors, enforces scope.exclude, caches liquid/d1.2 S1 rerank, works offline, and extracts .cache/web sourceUrl", async t => {
  const root = mkdtempSync(join(tmpdir(), "stage4b-owned-docs-"));
  const cacheHome = mkdtempSync(join(tmpdir(), "stage4b-xdg-cache-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(cacheHome, { recursive: true, force: true });
  });
  const prevXdg = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cacheHome;
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevXdg;
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "docs", "private"), { recursive: true });
  mkdirSync(join(root, "docs", "plan"), { recursive: true });
  mkdirSync(join(root, ".cache", "web", "docs.example.com"), { recursive: true });

  writeFileSync(join(root, ".gitignore"), ".cache/\n");
  writeFileSync(join(root, ".pi-navigation.json"), JSON.stringify({
    scope: { exclude: ["docs/private"] },
    docs: { enabled: true, backend: "qmd", repo: "local/stage4b", root: "." },
  }));
  writeFileSync(join(root, "docs", "harness-doctrine.md"), [
    "# Harness Doctrine",
    "",
    "## Token Rotation Contract",
    "",
    "AuthTokenManager rotates session credentials every 900 seconds and rejects expired tokens.",
    "",
  ].join("\n"));
  writeFileSync(join(root, "docs", "plan", "legacy-migration.md"), [
    "# Legacy Migration",
    "",
    "## Old Rotation Idea",
    "",
    "Historical plan discussing session credentials rotation before AuthTokenManager existed.",
    "",
  ].join("\n"));
  writeFileSync(join(root, "docs", "private", "secrets.md"), [
    "# Private Secrets",
    "",
    "## Excluded Secret",
    "",
    "PRIVATE_EXCLUDED_TOKEN_SENTINEL must never enter SQLite or OpenRouter.",
    "",
  ].join("\n"));
  writeFileSync(join(root, ".cache", "web", "docs.example.com", "auth-spec.md"), [
    "---",
    "title: External Auth Spec",
    "source: https://docs.example.com/security/auth-spec",
    "---",
    "# External Auth Spec",
    "",
    "## OAuth Refresh Flow",
    "",
    "Cached external documentation describing OAuth PKCE refresh flow.",
    "",
  ].join("\n"));

  const indexPath = join(cacheHome, "stage4b.sqlite");
  const synced = await syncQmdDocs({ root, indexPath, repo: "local/stage4b" });
  assert.equal(synced.files, 2, "only admitted docs (not docs/private and not gitignored .cache/web) are indexed");

  // 1. Mocked OpenRouter System One (`liquid/d1.2`) reranker + SQLite `s1_cache` (0 HTTP calls on 2nd query!)
  let s1HttpCalls = 0;
  const s1Payloads = [];
  const fetchImpl = async (url, init) => {
    s1HttpCalls++;
    const body = JSON.parse(String(init?.body ?? "{}"));
    s1Payloads.push({ url: String(url), body });
    const answers = {};
    for (const [k, cand] of Object.entries(body.state.candidates)) {
      const idx = k.slice(1);
      const isCurrent = cand.path === "docs/harness-doctrine.md";
      answers[`r${idx}`] = { type: "noul", noul: isCurrent ? 0.94 : 0.32 };
      answers[`a${idx}`] = { type: "choice", choice: isCurrent ? "current_normative" : "historical_plan" };
      answers[`n${idx}`] = { type: "noul", noul: 0.02 };
    }
    return new Response(JSON.stringify({ model: DEFAULT_S1_MODEL, answers }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const first = await searchDocsWithQmd("AuthTokenManager session credentials rotation", {
    root,
    indexPath,
    repo: "local/stage4b",
    semanticProvider: "openrouter",
    apiKey: "sk-or-test-key",
    allowCloud: true,
    fetchImpl,
  });
  assert.equal(first.status, "ready");
  assert.equal(s1HttpCalls, 1, "first query sends exactly 1 batched shared-state System One call");
  assert.equal(first.s1_rerank.httpCalls, 1);
  assert.equal(first.s1_rerank.cacheHits, 0);
  assert.doesNotMatch(JSON.stringify(s1Payloads), /PRIVATE_EXCLUDED_TOKEN_SENTINEL/, "excluded docs never leak to OpenRouter");
  assert.equal(first.results[0].doc_path, "docs/harness-doctrine.md");
  const topSelector = first.results[0].project_navigation.qmd.read_selector;
  assert.equal(topSelector, "docs/harness-doctrine.md:harness-doctrine/token-rotation-contract#2");

  // Verify Position-Aware Blending weights directly (Rank 1-3: 0.75/0.25, Rank 4-10: 0.60/0.40, Rank 11+: 0.40/0.60)
  assert.ok(Math.abs(positionAwareBlend(1, 1.0, 0.2) - 0.80) < 1e-9);
  assert.ok(Math.abs(positionAwareBlend(5, 0.5, 1.0) - 0.70) < 1e-9);
  assert.ok(Math.abs(positionAwareBlend(12, 0.2, 1.0) - 0.68) < 1e-9);

  // Verify returned selector resolves verbatim via `read`!
  const tools = new Map();
  const api = { registerTool(def) { tools.set(def.name, def); } };
  registerReadTool(api);
  registerDocsSearchTool(api);
  const readOut = await tools.get("read").execute("r1", { path: topSelector }, undefined, undefined, { cwd: root });
  assert.match(readOut.content[0].text, /AuthTokenManager rotates session credentials every 900 seconds/);

  // 2. Second identical query hits SQLite `s1_cache` with 0 HTTP calls!
  const second = await searchDocsWithQmd("AuthTokenManager session credentials rotation", {
    root,
    indexPath,
    repo: "local/stage4b",
    semanticProvider: "openrouter",
    apiKey: "sk-or-test-key",
    allowCloud: true,
    fetchImpl,
  });
  assert.equal(second.status, "ready");
  assert.equal(s1HttpCalls, 1, "second identical query must make 0 HTTP calls thanks to SQLite s1_cache");
  assert.equal(second.s1_rerank.httpCalls, 0);
  assert.ok(second.s1_rerank.cacheHits >= 2);
  assert.equal(second.results[0].doc_path, "docs/harness-doctrine.md");

  // 3. PI_OFFLINE=1 works 100% deterministically with 0 HTTP calls!
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  try {
    const offline = await searchDocsWithQmd("session credentials rotation", {
      root,
      indexPath,
      repo: "local/stage4b",
      semanticProvider: "openrouter",
      apiKey: "sk-or-test-key",
      allowCloud: true,
      fetchImpl: async () => { throw new Error("must not fetch while PI_OFFLINE=1"); },
    });
    assert.equal(offline.status, "lexical_ready");
    assert.equal(offline.results[0].doc_path, "docs/harness-doctrine.md");
  } finally {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
  }

  // 4. Explicit `.cache/web` scope indexes cached pages & extracts frontmatter `source` into `sourceUrl`!
  const webHit = await tools.get("docs_search").execute(
    "web-cache-1",
    { query: "OAuth PKCE refresh flow", scope: ".cache/web" },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.ok(webHit.details.presentation.items.length >= 1);
  assert.equal(webHit.details.presentation.items[0].sourceUrl, "https://docs.example.com/security/auth-spec");
  assert.match(webHit.content[0].text, /source=https:\/\/docs\.example\.com\/security\/auth-spec/);
});

test("Stage 4B: websift web_fetch invokes lossless s1-rescue (sameSnapshot: true), respects PI_OFFLINE=1 & policy, and reports unitsSkipped on >2-chunk giant pages", async t => {
  clearSystemOneRescueCache();
  __setDestinationLookupForTest(async () => [{ address: "8.8.8.8", family: 4 }]);
  __setWebclawVersionForTest(async () => "webclaw 0.6.16");
  const cwd = mkdtempSync(join(tmpdir(), "stage4b-websift-s1-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(() => {
    clearSystemOneRescueCache();
    __setDestinationLookupForTest(undefined);
    __setWebclawVersionForTest(undefined);
    __setS1FetchForTest(undefined);
    __setS1ApiKeyForTest(undefined);
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(cwd, { recursive: true, force: true });
  });

  const tools = new Map();
  const pi = {
    registerTool(def) { tools.set(def.name, def); },
    appendEntry() {},
    on() {},
  };
  const registry = new AdapterRegistry([]);
  registerWebFetch(pi, registry);
  const webFetch = tools.get("web_fetch");

  // Seed a giant cached page (>5K tokens AND >90 sections = >2 chunks so unitsSkipped > 0).
  const giantSections = Array.from({ length: 100 }, (_, i) =>
    `## Spec Section ${i + 1}\n\n${i === 4 ? "Credentials rotate every 900 seconds via silent renewal." : "Unrelated specification filler paragraph ".repeat(14)}`,
  );
  const giantBody = `# Giant Spec\n\n${giantSections.join("\n\n")}\n`;
  const url = "https://docs.example.com/giant-spec";
  writeCache({ canonicalUrl: url, sourceUrl: url, provider: "fixture", fetchMode: "page", extract: "llm", title: "Giant Spec", body: giantBody }, cacheRoot(cwd));

  let s1Calls = 0;
  __setS1ApiKeyForTest("sk-or-stage4b-test");
  __setS1FetchForTest(async (_endpoint, init) => {
    s1Calls++;
    const payload = JSON.parse(String(init?.body ?? "{}"));
    const answers = { page_type: { type: "choice", choice: "answers_query" }, prompt_injection: { type: "noul", noul: 0.01 } };
    for (const [k, u] of Object.entries(payload.state.units)) {
      answers[k] = { type: "noul", noul: u.heading === "Spec Section 5" ? 0.93 : 0.03 };
    }
    return new Response(JSON.stringify({ model: DEFAULT_S1_MODEL, answers, usage: { input_tokens: 500, output_tokens: 20, cost: 0.00003 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  // 1. Live rescue over cached snapshot with explicit unitsSkipped coverage note
  const okRes = await webFetch.execute("s1-ok", { urls: url, query_terms: "token rotation lifetime" }, undefined, undefined, { cwd });
  assert.equal(s1Calls, 2, "giant page sends 2 bounded parallel chunks");
  const receipt = okRes.details.generations[0];
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.provider, "openrouter");
  assert.equal(receipt.input.sameSnapshot, true);
  assert.equal(receipt.input.unitCount, 100);
  assert.equal(receipt.input.unitsSkipped, 10);
  assert.match(okRes.content[0].text, /Credentials rotate every 900 seconds via silent renewal/);
  assert.match(okRes.content[0].text, /Note: System One evaluated the first 90 of 100 sections \(10 later sections skipped by budget cap\)/);

  // 2. PI_OFFLINE=1 skips cleanly with failureClass="policy" and zero HTTP calls
  clearSystemOneRescueCache();
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  try {
    const offRes = await webFetch.execute("s1-offline", { urls: url, query_terms: "token rotation lifetime" }, undefined, undefined, { cwd });
    assert.equal(offRes.details.generations[0].status, "skipped");
    assert.equal(offRes.details.generations[0].failureClass, "policy");
    assert.equal(s1Calls, 2);
  } finally {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
  }

  // 3. web.yaml providers.openrouter.enabled=false skips cleanly with failureClass="policy" and zero HTTP calls
  clearSystemOneRescueCache();
  writeFileSync(join(cwd, "web.yaml"), "providers:\n  openrouter: { enabled: false }\n", { mode: 0o600 });
  const polRes = await webFetch.execute("s1-policy", { urls: url, query_terms: "token rotation lifetime" }, undefined, undefined, { cwd });
  assert.equal(polRes.details.generations[0].status, "skipped");
  assert.equal(polRes.details.generations[0].failureClass, "policy");
  assert.equal(s1Calls, 2);
});
