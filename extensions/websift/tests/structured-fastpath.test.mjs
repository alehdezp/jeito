// Black-box tests for the direct HTTP JSON & OpenAPI/YAML fast-path in webclaw + web_fetch.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeGeneric } from "@blackwell-systems/gcf";
import { parse as parseYaml } from "yaml";
import { createWebclawAdapter } from "../src/adapters/webclaw.ts";
import { __setDestinationLookupForTest } from "../src/destination-policy.ts";
import { cacheMetaPath, cacheRoot, readCache, readCachePath, writeCache } from "../src/fetch-cache.ts";
import { __setWebclawSpawnForTest, __setWebclawVersionForTest, extractForUrl, isRawTextUrl } from "../src/webclaw-spawn.ts";
import { AdapterRegistry } from "../src/registry.ts";
import { registerWebFetch } from "../src/tools/web-fetch.ts";

__setDestinationLookupForTest(async () => [{ address: "93.184.216.34", family: 4 }]);
__setWebclawVersionForTest(async () => "webclaw 0.6.16");
test.after(() => {
  __setDestinationLookupForTest(undefined);
  __setWebclawVersionForTest(undefined);
  __setWebclawSpawnForTest(undefined);
});

function setupWebFetch(adapter, cwd) {
  let registered;
  const pi = {
    registerTool(tool) { registered = tool; },
    appendEntry() {},
    on() {},
  };
  registerWebFetch(pi, new AdapterRegistry([adapter]));
  return { tool: registered, ctx: { cwd } };
}

test("webclaw direct structured fast-path handles application/json, +json, yaml, and .json/.yaml URLs without spawning webclaw", async () => {
  let spawnCalls = 0;
  __setWebclawSpawnForTest(async () => {
    spawnCalls += 1;
    return { ok: true, ms: 5, stdout: "> URL: https://fallback.example\n> Title: HTML\n\n# Fallback HTML\n\n" + "word ".repeat(60), stderr: "" };
  });

  const greenhousePayload = {
    jobs: [
      { id: 101, title: "Staff Engineer", location: { name: "Remote" } },
      { id: 102, title: "Principal Architect", location: { name: "Madrid" } },
    ],
    meta: { total: 2 },
  };
  const problemPayload = { type: "https://example.com/probs/rate-limit", title: "Rate Limit", status: 429 };
  const openapiYaml = [
    "openapi: 3.1.0",
    "info:",
    "  title: OFREP Event Streams",
    "  version: 0.3.0",
    "paths:",
    "  /ofrep/v1/events:",
    "    get:",
    "      summary: Subscribe to flag events",
    "components:",
    "  schemas:",
    "    FlagChangeEvent:",
    "      type: object",
  ].join("\n");

  const adapter = createWebclawAdapter({
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes("boards-api.greenhouse.io")) {
        return new Response(JSON.stringify(greenhousePayload), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      if (href.includes("api.example.com/errors/rate")) {
        return new Response(JSON.stringify(problemPayload), {
          status: 200,
          headers: { "content-type": "application/problem+json" },
        });
      }
      if (href.includes("event-streams.yaml")) {
        return new Response(openapiYaml, {
          status: 200,
          headers: { "content-type": "application/yaml" },
        });
      }
      if (href.includes("api.example.com/docs-html")) {
        return new Response("<html><head><title>API Docs</title></head><body><h1>Docs</h1></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const root = mkdtempSync(join(tmpdir(), "jeito-websift-structured-"));
  try {
    // 1. Extension-less JSON API (Greenhouse jobs)
    const [gh] = await adapter.fetch(
      { operation: "fetch", url: "https://boards-api.greenhouse.io/v1/boards/acme/jobs", mode: "page" },
      { timeoutMs: 5000, persist() {}, root: cacheRoot(root) },
    );
    assert.equal(spawnCalls, 0, "JSON API must bypass webclaw HTML readability");
    assert.equal(gh.contentType, "application/json");
    assert.deepEqual(JSON.parse(gh.content), greenhousePayload);
    assert.match(gh.content, /\n  "jobs": \[/, "JSON is pretty-printed for readable line-addressable cache");

    // 2. application/problem+json (+json media type)
    const [prob] = await adapter.fetch(
      { operation: "fetch", url: "https://api.example.com/errors/rate", mode: "page" },
      { timeoutMs: 5000, persist() {}, root: cacheRoot(root) },
    );
    assert.equal(spawnCalls, 0);
    assert.equal(prob.contentType, "application/json");
    assert.equal(prob.title, "Rate Limit");
    assert.deepEqual(JSON.parse(prob.content), problemPayload);

    // 3. OpenAPI YAML (.yaml + application/yaml)
    const [spec] = await adapter.fetch(
      { operation: "fetch", url: "https://spec.example.com/service/event-streams.yaml", mode: "page" },
      { timeoutMs: 5000, persist() {}, root: cacheRoot(root) },
    );
    assert.equal(spawnCalls, 0);
    assert.equal(spec.contentType, "application/yaml");
    assert.equal(spec.title, "OFREP Event Streams (0.3.0)");
    assert.match(spec.content, /\/ofrep\/v1\/events:/);

    // 4. Heuristic API URL returning text/html falls through cleanly to webclaw
    const [htmlPage] = await adapter.fetch(
      { operation: "fetch", url: "https://api.example.com/docs-html", mode: "page" },
      { timeoutMs: 5000, persist() {}, root: cacheRoot(root) },
    );
    assert.equal(spawnCalls, 1, "HTML response on /api/ URL falls through to webclaw");
    assert.equal(htmlPage.contentType, "text/markdown");

    // 5. .json is recognized as raw text extract
    assert.equal(isRawTextUrl("https://example.com/openapi.json"), true);
    assert.equal(extractForUrl("https://example.com/openapi.json"), "raw");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("structured fast-path enforces SSRF destination policy and responseBytes cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-websift-structured-policy-"));
  try {
    const adapter = createWebclawAdapter({
      responseBytes: 64,
      fetchImpl: async () => new Response(JSON.stringify({ payload: "x".repeat(200) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });

    await assert.rejects(
      () => adapter.fetch({ operation: "fetch", url: "http://169.254.169.254/api/jobs.json", mode: "page" }, { timeoutMs: 5000, persist() {}, root: cacheRoot(root) }),
      (err) => err?.failureClass === "policy",
      "cloud metadata / private destination must be rejected by SSRF guard",
    );

    await assert.rejects(
      () => adapter.fetch({ operation: "fetch", url: "https://api.example.com/huge.json", mode: "page" }, { timeoutMs: 5000, persist() {}, root: cacheRoot(root) }),
      (err) => err?.failureClass === "unavailable" && /responseBytes/.test(err.message),
      "response exceeding responseBytes cap must be rejected",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("web_fetch retains lossless cached JSON/YAML and returns top-level keys + cachePath for >5K-token payloads", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-structured-fetch-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;

  const largeJobs = {
    jobs: Array.from({ length: 180 }, (_, idx) => ({
      id: 1000 + idx,
      title: `Senior Distributed Systems Engineer #${idx}`,
      department: "Platform",
      location: { name: "Remote - Europe" },
      description: `Detailed role specification and requirements for team ${idx}.`.repeat(2),
    })),
    meta: { total: 180, board: "acme" },
  };
  const largeOpenApiLines = [
    "openapi: 3.1.0",
    "info:",
    "  title: Large Event Spec",
    "  version: 0.4.0",
    "paths:",
    "  /ofrep/v1/evaluate/flags:",
    "    post:",
    "      summary: Bulk evaluate flags",
    "  /ofrep/v1/events:",
    "    get:",
    "      summary: Event stream",
    "components:",
    "  schemas:",
    "    EvaluationResponse:",
    "      type: object",
    "      description: " + "Detailed OpenAPI schema prose. ".repeat(750),
  ];
  const largeOpenApi = largeOpenApiLines.join("\n");

  const smallJson = { ok: true, count: 2 };

  const adapter = createWebclawAdapter({
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes("/large-jobs")) {
        return new Response(JSON.stringify(largeJobs), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (href.includes("/large-spec.yaml")) {
        return new Response(largeOpenApi, { status: 200, headers: { "content-type": "text/yaml" } });
      }
      if (href.includes("/small.json")) {
        return new Response(JSON.stringify(smallJson), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    const { tool, ctx } = setupWebFetch(adapter, cwd);

    // Description discloses GitHub clone reuse and JSON/YAML cache retention
    assert.match(tool.description, /~\/\.pi\/github-repos\/<owner>\/<repo>/);
    assert.match(tool.description, /JSON\/YAML endpoints retain lossless cached files under `\.cache\/web\/`/);

    // 1. Large >5K JSON writes pure .json (no frontmatter) + .meta.json sidecar, and returns summary + cachePath
    const largeJsonRes = await tool.execute("id-1", { urls: "https://boards-api.greenhouse.io/v1/boards/acme/large-jobs" }, undefined, undefined, ctx);
    const largeJsonText = largeJsonRes.content[0].text;
    assert.match(largeJsonText, /Cache: .*\.cache\/web\/.*\.json/);
    assert.match(largeJsonText, /Format: JSON \(lossless cached file · \d+ body lines · read lines 1-\d+\)/);
    assert.match(largeJsonText, /## Top-level keys \(2\)/);
    assert.match(largeJsonText, /- jobs \(cache line 2\): array\[180\]/);
    assert.match(largeJsonText, /- meta \(cache line \d+\): object\{2 keys/);
    const jsonPath = largeJsonRes.details.cache[0].path;
    assert.ok(jsonPath.endsWith(".json"), `expected .json cache path, got ${jsonPath}`);
    const rawJsonDisk = readFileSync(jsonPath, "utf8");
    assert.doesNotMatch(rawJsonDisk, /^---\n/, "cached .json must never start with Markdown frontmatter");
    assert.deepEqual(JSON.parse(rawJsonDisk), largeJobs, "JSON.parse(readFileSync(cachePath)) must succeed directly");
    const jsonSidecar = JSON.parse(readFileSync(cacheMetaPath(jsonPath), "utf8"));
    assert.equal(jsonSidecar.source_url, "https://boards-api.greenhouse.io/v1/boards/acme/large-jobs");
    assert.equal(jsonSidecar.content_type, "application/json");
    assert.equal(typeof jsonSidecar.fetched_at, "string");
    assert.equal(typeof jsonSidecar.sha256, "string");
    const jsonCacheEntry = readCachePath(jsonPath);
    assert.ok(jsonCacheEntry);
    assert.equal(jsonCacheEntry.bodyStartLine, 1);
    assert.deepEqual(JSON.parse(jsonCacheEntry.body), largeJobs, "readCachePath must round-trip pure .json via sidecar");

    // Repeat fetch of extension-less JSON API hits the .json cache directly (cache_hit)
    const largeJsonHit = await tool.execute("id-1b", { urls: "https://boards-api.greenhouse.io/v1/boards/acme/large-jobs" }, undefined, undefined, ctx);
    assert.equal(largeJsonHit.details.cache[0].status, "cache_hit");
    assert.equal(largeJsonHit.details.cache[0].path, jsonPath);

    // 2. Large >5K OpenAPI YAML writes pure .yaml (no frontmatter) + .meta.json sidecar
    const largeYamlRes = await tool.execute("id-2", { urls: "https://spec.example.com/large-spec.yaml" }, undefined, undefined, ctx);
    const largeYamlText = largeYamlRes.content[0].text;
    assert.match(largeYamlText, /Cache: .*\.cache\/web\/.*\.yaml/);
    assert.match(largeYamlText, /Format: YAML/);
    assert.match(largeYamlText, /## OpenAPI paths \(2\)/);
    assert.match(largeYamlText, /\/ofrep\/v1\/evaluate\/flags \[POST\]/);
    assert.match(largeYamlText, /## Schemas \(1\): EvaluationResponse/);
    const yamlPath = largeYamlRes.details.cache[0].path;
    assert.ok(yamlPath.endsWith(".yaml"), `expected .yaml cache path, got ${yamlPath}`);
    const rawYamlDisk = readFileSync(yamlPath, "utf8");
    assert.doesNotMatch(rawYamlDisk, /^---\n/, "cached .yaml must never start with Markdown frontmatter");
    const parsedYaml = parseYaml(rawYamlDisk);
    assert.equal(parsedYaml.openapi, "3.1.0");
    assert.equal(parsedYaml.info.title, "Large Event Spec");
    assert.ok(parsedYaml.paths["/ofrep/v1/events"]);
    const yamlSidecar = JSON.parse(readFileSync(cacheMetaPath(yamlPath), "utf8"));
    assert.equal(yamlSidecar.content_type, "application/yaml");
    assert.equal(yamlSidecar.source_url, "https://spec.example.com/large-spec.yaml");
    assert.equal(readCachePath(yamlPath)?.bodyStartLine, 1);

    // 3. Small JSON stays lossless GCF AND carries pure .json cachePath
    const smallJsonRes = await tool.execute("id-3", { urls: "https://api.example.com/small.json" }, undefined, undefined, ctx);
    const smallJsonText = smallJsonRes.content[0].text;
    assert.deepEqual(decodeGeneric(smallJsonText).records[0].data, smallJson);
    assert.match(smallJsonText, /Cache: .*\.cache\/web\/.*\.json/);
    assert.deepEqual(JSON.parse(readFileSync(smallJsonRes.details.cache[0].path, "utf8")), smallJson);
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("writeCache keeps git status clean via local info/exclude in both standard repos and worktrees without touching .gitignore", () => {
  const parent = mkdtempSync(join(tmpdir(), "jeito-websift-git-hygiene-"));
  const repoDir = join(parent, "main-repo");
  const wtDir = join(parent, "wt-repo");
  try {
    execFileSync("git", ["init", repoDir], { stdio: "pipe" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], { stdio: "pipe" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test User"], { stdio: "pipe" });
    execFileSync("git", ["-C", repoDir, "commit", "--allow-empty", "-m", "init"], { stdio: "pipe" });

    // 1. Standard repo: writing cache appends /.cache/ to .git/info/exclude and keeps git status clean
    const root1 = cacheRoot(repoDir);
    const entry1 = writeCache({
      canonicalUrl: "https://api.example.com/spec.json",
      sourceUrl: "https://api.example.com/spec.json",
      provider: "webclaw",
      fetchMode: "page",
      extract: "raw",
      title: "Spec",
      contentType: "application/json",
      body: "{\"ok\":true}\n",
    }, root1);
    assert.ok(entry1.path.endsWith(".json"));
    assert.equal(existsSync(join(repoDir, ".gitignore")), false, ".gitignore must never be created or modified");
    assert.equal(execFileSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" }).trim(), "");
    const excludePath = join(repoDir, ".git", "info", "exclude");
    const excludeFirst = readFileSync(excludePath, "utf8");
    assert.equal(excludeFirst.split(/\r?\n/).filter((l) => l.trim() === "/.cache/").length, 1);

    // Idempotency: second write does not duplicate /.cache/
    writeCache({
      canonicalUrl: "https://api.example.com/spec2.yaml",
      sourceUrl: "https://api.example.com/spec2.yaml",
      provider: "webclaw",
      fetchMode: "page",
      extract: "raw",
      title: "Spec 2",
      contentType: "application/yaml",
      body: "ok: true\n",
    }, root1);
    const excludeSecond = readFileSync(excludePath, "utf8");
    assert.equal(excludeSecond.split(/\r?\n/).filter((l) => l.trim() === "/.cache/").length, 1);
    assert.ok(readCache("https://api.example.com/spec2.yaml", "raw", root1));

    // 2. Git worktree (.git file pointer -> commondir): writing cache in worktree also keeps git status clean
    execFileSync("git", ["-C", repoDir, "worktree", "add", "-b", "wt-branch", wtDir], { stdio: "pipe" });
    // Reset info/exclude first so the worktree write itself proves commondir resolution
    execFileSync("sh", ["-c", `grep -v '^/\\.cache/$' "${excludePath}" > "${excludePath}.tmp" && mv "${excludePath}.tmp" "${excludePath}"`]);
    const wtEntry = writeCache({
      canonicalUrl: "https://api.example.com/wt.json",
      sourceUrl: "https://api.example.com/wt.json",
      provider: "webclaw",
      fetchMode: "page",
      extract: "raw",
      title: "WT",
      contentType: "application/json",
      body: "{\"wt\":true}\n",
    }, cacheRoot(wtDir));
    assert.deepEqual(JSON.parse(readFileSync(wtEntry.path, "utf8")), { wt: true });
    assert.equal(existsSync(join(wtDir, ".gitignore")), false);
    assert.equal(execFileSync("git", ["-C", wtDir, "status", "--porcelain"], { encoding: "utf8" }).trim(), "");
    const excludeAfterWt = readFileSync(excludePath, "utf8");
    assert.equal(excludeAfterWt.split(/\r?\n/).filter((l) => l.trim() === "/.cache/").length, 1);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
