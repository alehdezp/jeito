import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { invalidateMarkdownDocIndex } from "../src/core/doc-code-index.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { runDocsMatrix } from "../src/core/epistemic-matrix.ts";
import { clearEpistemicCaches } from "../src/core/epistemic-verify.ts";
import { createMarkdownFrontmatterExposureState } from "../src/core/markdown-frontmatter.ts";
import { clearDocsSearchCaches } from "../src/core/qmd-docs-search.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";

import { cacheMetaPath, cacheRoot, estimateTokens, smartView, smartViewAsync, writeCache } from "../../websift/src/fetch-cache.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeToolHost() {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
  registerReadTool(pi, createMarkdownFrontmatterExposureState());
  registerRefsTool(pi);
  registerDocsSearchTool(pi, createMarkdownFrontmatterExposureState());
  registerGrepTool(pi, { splitRefsMode: true });
  return tools;
}

function initGit(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
}

test("Vault graph: ICM/Obsidian [[wikilinks]], [md](link#sec), and .txt backlinks surface on read [Edges] and refs", async (t) => {
  const root = makeTempDir("wave-b2-vault-links-");
  t.after(() => {
    invalidateMarkdownDocIndex();
    invalidateEdgesCache();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "vault", "sub"), { recursive: true });

  writeFileSync(
    join(root, "vault", "target.md"),
    [
      "---",
      "title: Target Architecture",
      "owns: Vault graph core",
      "---",
      "# Target Architecture",
      "",
      "## Overview",
      "Canonical target design note.",
      "",
      "## Decision",
      "Use unified doc-code indexing.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "vault", "roadmap.md"),
    [
      "# Roadmap",
      "",
      "See [[target#decision|Target Architecture]] for the core graph contract.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "vault", "sub", "notes.md"),
    [
      "# Subfolder Notes",
      "",
      "Cross-reference [the target overview](../target.md#overview) before refactoring.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "vault", "scratch.txt"),
    [
      "Quick meeting scratchpad referencing [[target]] directly.",
      "",
    ].join("\n"),
  );

  const tools = makeToolHost();
  const ctx = { cwd: root, sessionId: "wave-b2-s1" };

  const readRes = await tools.get("read").execute("call-read-1", { path: "vault/target.md" }, undefined, undefined, ctx);
  const readText = readRes.content[0].text;
  assert.match(readText, /\[Edges\] referencedBy:/, `expected referencedBy in [Edges]:\n${readText}`);
  assert.match(readText, /vault\/roadmap\.md/, `expected wikilink backlink roadmap.md:\n${readText}`);
  assert.match(readText, /vault\/sub\/notes\.md/, `expected markdown link backlink notes.md:\n${readText}`);
  assert.match(readText, /vault\/scratch\.txt/, `expected .txt wikilink backlink scratch.txt:\n${readText}`);

  const refsRes = await tools.get("refs").execute("call-refs-1", { target: "vault/target.md" }, undefined, undefined, ctx);
  const refsText = refsRes.content[0].text;
  assert.equal(refsRes.structuredContent.ok, true);
  assert.match(refsText, /Referenced By \(3\/3\):/, `expected 3 incoming backlinks:\n${refsText}`);
  assert.match(refsText, /vault\/roadmap\.md:3 \(wikilink/, `expected wikilink backlink detail:\n${refsText}`);
  assert.match(refsText, /vault\/sub\/notes\.md:3 \(markdown_link/, `expected markdown_link backlink detail:\n${refsText}`);
  assert.match(refsText, /vault\/scratch\.txt:1 \(wikilink/, `expected .txt wikilink backlink detail:\n${refsText}`);
  assert.deepEqual(
    [...refsRes.structuredContent.vault.referencedBy].sort(),
    ["vault/roadmap.md", "vault/scratch.txt", "vault/sub/notes.md"],
  );
});

test("Vault graph: [SUPERSEDED BY adr-002.md] surfaces prominently on read [Edges] and refs when adr-002 supersedes adr-001", async (t) => {
  const root = makeTempDir("wave-b2-superseded-");
  t.after(() => {
    invalidateMarkdownDocIndex();
    invalidateEdgesCache();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "vault"), { recursive: true });

  writeFileSync(
    join(root, "vault", "adr-001.md"),
    [
      "---",
      "title: ADR 001 Legacy Auth",
      "status: active",
      "---",
      "# ADR 001: Legacy Auth",
      "",
      "Original cookie auth specification.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "vault", "adr-002.md"),
    [
      "---",
      "title: ADR 002 Token Auth",
      "supersedes: [adr-001.md]",
      "---",
      "# ADR 002: Token Auth",
      "",
      "Replaces [[adr-001]] with signed bearer tokens.",
      "",
    ].join("\n"),
  );

  const tools = makeToolHost();
  const ctx = { cwd: root, sessionId: "wave-b2-s2" };

  const readRes = await tools.get("read").execute("call-read-sup", { path: "vault/adr-001.md" }, undefined, undefined, ctx);
  const readText = readRes.content[0].text;
  assert.match(readText, /\[SUPERSEDED BY vault\/adr-002\.md\]/, `expected prominent SUPERSEDED BY warning on read:\n${readText}`);

  const refsRes = await tools.get("refs").execute("call-refs-sup", { target: "vault/adr-001.md" }, undefined, undefined, ctx);
  const refsText = refsRes.content[0].text;
  assert.match(refsText, /\[SUPERSEDED BY vault\/adr-002\.md\]/, `expected prominent SUPERSEDED BY warning on refs:\n${refsText}`);
  assert.deepEqual(refsRes.structuredContent.vault.supersededBy, ["vault/adr-002.md"]);
  assert.equal(refsRes.structuredContent.vault.status, "superseded");
});

test("Vault graph: deterministic code-anchor verification flags missing ::Symbol and missing files while passing valid symbols", async (t) => {
  const root = makeTempDir("wave-b2-broken-anchors-");
  t.after(() => {
    invalidateMarkdownDocIndex();
    invalidateEdgesCache();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "vault"), { recursive: true });

  writeFileSync(
    join(root, "src", "auth.ts"),
    [
      "export function verifySessionToken(token: string): boolean {",
      "  return token.length > 10;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "vault", "auth-adr.md"),
    [
      "# Auth ADR",
      "",
      "Active entry point: `src/auth.ts::verifySessionToken`.",
      "Legacy removed helper: `src/auth.ts::deletedHelper`.",
      "Removed module anchor: `old/foo.ts::removedFn`.",
      "",
    ].join("\n"),
  );

  const tools = makeToolHost();
  const ctx = { cwd: root, sessionId: "wave-b2-s3" };

  const readRes = await tools.get("read").execute("call-read-broken", { path: "vault/auth-adr.md" }, undefined, undefined, ctx);
  const readText = readRes.content[0].text;
  assert.match(readText, /\[broken code refs:[^\]]*src\/auth\.ts::deletedHelper/, `expected deletedHelper in broken code refs:\n${readText}`);
  assert.match(readText, /old\/foo\.ts::removedFn/, `expected removedFn in broken code refs:\n${readText}`);
  assert.doesNotMatch(readText, /broken code refs:[^\]]*verifySessionToken/, `valid symbol must NOT be flagged broken:\n${readText}`);

  const refsRes = await tools.get("refs").execute("call-refs-broken", { target: "vault/auth-adr.md" }, undefined, undefined, ctx);
  const refsText = refsRes.content[0].text;
  assert.match(refsText, /\[broken code refs:[^\]]*src\/auth\.ts::deletedHelper/, `expected broken code refs in refs:\n${refsText}`);
  assert.deepEqual(
    refsRes.structuredContent.vault.brokenCodeRefs,
    ["src/auth.ts::deletedHelper", "old/foo.ts::removedFn"],
  );
});

test("Vault graph: stale anchors on a status:superseded ADR are historical code refs (do not rewrite history), while an active architecture.md keeps [broken code refs:]", async (t) => {
  const root = makeTempDir("wave-b2-historical-refs-");
  t.after(() => {
    invalidateMarkdownDocIndex();
    invalidateEdgesCache();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });

  writeFileSync(
    join(root, "src", "currency.ts"),
    [
      "export function formatCents(cents: number): string {",
      "  return `$${(cents / 100).toFixed(2)}`;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "docs", "adr-001-currency.md"),
    [
      "---",
      "title: ADR 001 Legacy Currency Formatting",
      "status: superseded",
      "---",
      "# ADR 001: Legacy Currency Formatting",
      "",
      "Frozen historical record: legacy cents were rendered by `src/currency.ts::formatLegacyCents`.",
      "The active path remains `src/currency.ts::formatCents`.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "docs", "architecture.md"),
    [
      "# Architecture",
      "",
      "Active doc citing a removed helper: `src/currency.ts::removedHelper`.",
      "Valid anchor that must never be flagged: `src/currency.ts::formatCents`.",
      "",
    ].join("\n"),
  );

  const tools = makeToolHost();
  const ctx = { cwd: root, sessionId: "wave-b2-hist" };

  const adrRead = await tools.get("read").execute("call-read-hist", { path: "docs/adr-001-currency.md" }, undefined, undefined, ctx);
  const adrText = adrRead.content[0].text;
  assert.match(
    adrText,
    /\[historical code refs \(superseded doc — do not rewrite history\):[^\]]*src\/currency\.ts::formatLegacyCents/,
    `expected historical code refs on the superseded ADR:\n${adrText}`,
  );
  assert.doesNotMatch(adrText, /\[broken code refs:/, `superseded ADR must NOT be flagged as broken:\n${adrText}`);

  const archRead = await tools.get("read").execute("call-read-arch", { path: "docs/architecture.md" }, undefined, undefined, ctx);
  const archText = archRead.content[0].text;
  assert.match(
    archText,
    /\[broken code refs:[^\]]*src\/currency\.ts::removedHelper/,
    `active architecture.md must keep the hard broken-code-refs signal:\n${archText}`,
  );
  assert.doesNotMatch(archText, /historical code refs/, `active doc must NOT emit historical refs:\n${archText}`);

  const refsRes = await tools.get("refs").execute("call-refs-hist", { target: "docs/adr-001-currency.md" }, undefined, undefined, ctx);
  const refsText = refsRes.content[0].text;
  assert.match(
    refsText,
    /\[historical code refs \(superseded doc — do not rewrite history\):[^\]]*src\/currency\.ts::formatLegacyCents/,
    `expected historical code refs section on refs:\n${refsText}`,
  );
  assert.deepEqual(refsRes.structuredContent.vault.historicalCodeRefs, ["src/currency.ts::formatLegacyCents"]);
  assert.deepEqual(refsRes.structuredContent.vault.brokenCodeRefs, []);
  assert.equal(refsRes.structuredContent.vault.status, "superseded");
});

test("websift fetch-cache writes .meta.json for .md and emits ready-to-read ::heading#LEVEL selectors", async (t) => {
  const root = makeTempDir("wave-b2-websift-cache-");
  t.after(() => {
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  const body = [
    "# Streaming Protocol Guide",
    "",
    "## Backpressure Handling",
    "Always bound in-flight queue depth using highWaterMark.",
    "",
    "### Retry Jitter",
    "Use full jitter on exponential backoff.",
    "",
  ].join("\n");

  const entry = writeCache(
    {
      canonicalUrl: "https://docs.example.com/streaming-guide",
      sourceUrl: "https://docs.example.com/streaming-guide",
      provider: "webclaw",
      fetchMode: "page",
      extract: "llm",
      title: "Streaming Protocol Guide",
      body,
    },
    cacheRoot(root),
  );

  assert.ok(entry.path.endsWith(".md"), `expected .md cache path, got ${entry.path}`);
  const metaPath = cacheMetaPath(entry.path);
  assert.ok(existsSync(metaPath), `expected .meta.json sidecar at ${metaPath}`);
  const sidecar = JSON.parse(readFileSync(metaPath, "utf8"));
  assert.equal(sidecar.url, "https://docs.example.com/streaming-guide");
  assert.equal(sidecar.title, "Streaming Protocol Guide");
  assert.equal(typeof sidecar.fetchedAt, "string");

  const smartOpts = {
    title: entry.meta.title,
    url: entry.meta.sourceUrl,
    path: entry.path,
    status: "fresh",
    tokens: estimateTokens(body),
    body,
    bodyStartLine: entry.bodyStartLine,
    fetchedAt: entry.meta.fetchedAt,
  };
  const viewSync = smartView(smartOpts);
  const viewAsync = await smartViewAsync(smartOpts);
  assert.match(viewSync, /Sections: .*::streaming-protocol-guide\/backpressure-handling#2/, `expected ::heading#LEVEL selector in smartView:\n${viewSync}`);
  assert.match(viewAsync, /Sections: .*::streaming-protocol-guide\/backpressure-handling#2/, `expected ::heading#LEVEL selector in smartViewAsync:\n${viewAsync}`);

  // Prove the emitted selector jumps straight into `read`!
  const selMatch = /Sections:\s*([^,\n]+)/.exec(viewSync);
  assert.ok(selMatch?.[1], "expected first section selector");
  const tools = makeToolHost();
  const readRes = await tools.get("read").execute("call-read-web-sec", { path: selMatch[1] }, undefined, undefined, { cwd: root, sessionId: "wave-b2-s4" });
  assert.match(readRes.content[0].text, /highWaterMark/, `expected read to resolve emitted web_fetch section selector:\n${readRes.content[0].text}`);
});

test(".cache/web/ is searchable via docs_search & runDocsMatrix with mandatory [untrusted web · ...] badge, while default [EXHAUSTIVE] grep returns 0 .cache/web/ hits", async (t) => {
  clearDocsSearchCaches();
  clearEpistemicCaches();
  const root = makeTempDir("wave-b2-web-graph-");
  const outside = makeTempDir("wave-b2-outside-");
  t.after(() => {
    clearDocsSearchCaches();
    clearEpistemicCaches();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  // Intentionally NO .gitignore for .cache/ to prove grep isolation does not depend on .gitignore alone!
  initGit(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });

  writeFileSync(
    join(root, "docs", "internal.md"),
    "# Internal Service Notes\n\n## Rate Limiter\nInternal rate limiter token bucket runs at 100 RPS.\n",
  );
  writeFileSync(
    join(root, "src", "service.ts"),
    "export const SERVICE_NAME = 'wave-b2-demo';\n",
  );

  // Write cached web page via websift writeCache (creates .md + .md.meta.json under .cache/web/)
  const cached = writeCache(
    {
      canonicalUrl: "https://docs.example.com/quasar/streaming",
      sourceUrl: "https://docs.example.com/quasar/streaming",
      provider: "webclaw",
      fetchMode: "page",
      extract: "llm",
      title: "Quasar Streaming Spec",
      body: [
        "# Quasar Streaming Spec",
        "",
        "## Frame Multiplexing",
        "QUASAR_STREAM_TOKEN_9942 enables multiplexed binary framing with zero-copy backpressure.",
        "",
      ].join("\n"),
    },
    cacheRoot(root),
  );
  // Remove .git/info/exclude /.cache/ entry momentarily to test worst-case grep isolation when git exclude is absent!
  const excludeFile = join(root, ".git", "info", "exclude");
  if (existsSync(excludeFile)) writeFileSync(excludeFile, "");

  // Also add an escaping symlink inside .cache/web/ that MUST NEVER be admitted by docs_search!
  const outsideSecret = join(outside, "escaped-web.md");
  writeFileSync(outsideSecret, "# Escaped\n\nESCAPED_SYMLINK_SECRET_8877 must never appear.\n");
  symlinkSync(outsideSecret, join(cacheRoot(root), "docs.example.com", "symlink-escape.md"));

  const tools = makeToolHost();
  const ctx = { cwd: root, sessionId: "wave-b2-s5" };

  // 1. Default workspace docs_search excludes .cache/web/ unless includeWebCache:true or scope:'.cache/web' is requested
  const dsDefaultNoWeb = await tools.get("docs_search").execute(
    "call-ds-0",
    { query: "QUASAR_STREAM_TOKEN_9942" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(
    dsDefaultNoWeb.structuredContent.hits.filter(h => h.path.includes(".cache/web")).length,
    0,
    `default workspace docs_search must exclude .cache/web/: ${JSON.stringify(dsDefaultNoWeb.structuredContent.hits)}`,
  );

  // 1b. Explicit includeWebCache:true finds .cache/web/ page WITH mandatory [untrusted web · docs.example.com] badge
  const dsRes = await tools.get("docs_search").execute(
    "call-ds-1",
    { query: "QUASAR_STREAM_TOKEN_9942", includeWebCache: true },
    undefined,
    undefined,
    ctx,
  );
  const dsText = dsRes.content[0].text;
  assert.match(dsText, /\[untrusted web · docs\.example\.com\]/, `expected [untrusted web · docs.example.com] badge in docs_search:\n${dsText}`);
  assert.match(dsText, /source=https:\/\/docs\.example\.com\/quasar\/streaming/, `expected sourceUrl from .meta.json in docs_search:\n${dsText}`);
  assert.ok(dsRes.structuredContent.hits.some(h => h.path.includes(".cache/web/") && h.snippet.includes("[untrusted web · docs.example.com]")));

  // 2. includeWebCache: false suppresses .cache/web/ hits
  const dsNoWeb = await tools.get("docs_search").execute(
    "call-ds-2",
    { query: "QUASAR_STREAM_TOKEN_9942", includeWebCache: false },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(
    dsNoWeb.structuredContent.hits.filter(h => h.path.includes(".cache/web")).length,
    0,
    `includeWebCache:false must exclude .cache/web/ hits: ${JSON.stringify(dsNoWeb.structuredContent.hits)}`,
  );

  // 3. Escaping symlink inside .cache/web/ MUST NEVER leak
  const dsSymlink = await tools.get("docs_search").execute(
    "call-ds-3",
    { query: "ESCAPED_SYMLINK_SECRET_8877", includeWebCache: true },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(dsSymlink.structuredContent.hits.length, 0, "symlink escaping .cache/web/ must be refused");

  // 4. runDocsMatrix surfaces .cache/web/ page with origin="web_cache", sourceUrl, fetchedAt, and mandatory [untrusted web · ...] badge
  const matrix = await runDocsMatrix({
    cwd: root,
    questions: ["QUASAR_STREAM_TOKEN_9942 Frame Multiplexing"],
    detectContradictions: false,
  });
  assert.equal(matrix.ok, true);
  const webHit = matrix.questions[0]?.hits.find(h => h.path.includes(".cache/web/"));
  assert.ok(webHit, `expected .cache/web/ hit in runDocsMatrix: ${JSON.stringify(matrix.questions[0]?.hits)}`);
  assert.equal(webHit.origin, "web_cache");
  assert.equal(webHit.sourceUrl, "https://docs.example.com/quasar/streaming");
  assert.equal(typeof webHit.fetchedAt, "string");
  assert.equal(webHit.untrustedBadge, "[untrusted web · docs.example.com]");
  assert.ok(
    webHit.quoteSpans.every(q => q.quote.includes("[untrusted web · docs.example.com]")),
    `expected badged quoteSpans: ${JSON.stringify(webHit.quoteSpans)}`,
  );

  // 5. Default [EXHAUSTIVE] code grep (output: "matches", no explicit .cache/web paths) MUST return 0 .cache/web/ hits!
  const grepDefault = await tools.get("grep").execute(
    "call-grep-default",
    { pattern: "QUASAR_STREAM_TOKEN_9942", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const grepDefaultText = grepDefault.content[0].text;
  assert.doesNotMatch(grepDefaultText, /\.cache\/web\//, `default [EXHAUSTIVE] grep MUST NEVER include .cache/web/:\n${grepDefaultText}`);
  assert.equal(
    (grepDefault.structuredContent.matches ?? []).filter(m => m.path.includes(".cache/web")).length,
    0,
    `expected 0 .cache/web/ structured matches in default grep: ${JSON.stringify(grepDefault.structuredContent.matches)}`,
  );

  // 6. Explicit grep({ pattern, paths: ".cache/web" }) DOES search .cache/web/ AND emits [untrusted web · docs.example.com] badge!
  const grepExplicit = await tools.get("grep").execute(
    "call-grep-explicit",
    { pattern: "QUASAR_STREAM_TOKEN_9942", paths: ".cache/web", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const grepExplicitText = grepExplicit.content[0].text;
  assert.match(grepExplicitText, /QUASAR_STREAM_TOKEN_9942/, `explicit paths:'.cache/web' grep should find cached match:\n${grepExplicitText}`);
  assert.match(grepExplicitText, /\[untrusted web · docs\.example\.com\]/, `explicit .cache/web grep MUST carry [untrusted web · ...] badge:\n${grepExplicitText}`);
  assert.ok(existsSync(cached.path));
});

test("B2-1 regression (council-hungerg): explicit grep({ paths: '.cache/web' }) honors .pi-navigation.json scope.exclude without revoking admission", async (t) => {
  const root = makeTempDir("wave-b2-cache-scope-exclude-");
  t.after(() => {
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  initGit(root);
  mkdirSync(join(root, ".cache", "web", "docs.example.com", "private"), { recursive: true });
  writeFileSync(
    join(root, ".cache", "web", "docs.example.com", "public.html"),
    "<html><body>NEEDLE_PUBLIC_4411</body></html>\n",
  );
  writeFileSync(
    join(root, ".cache", "web", "docs.example.com", "private", "secret.html"),
    "<html><body>NEEDLE_PRIVATE_9922</body></html>\n",
  );
  writeFileSync(
    join(root, ".pi-navigation.json"),
    JSON.stringify({ version: 1, scope: { exclude: [".cache/web/docs.example.com/private"] } }),
  );

  const tools = makeToolHost();
  const ctx = { cwd: root, sessionId: "wave-b2-b2-1" };

  // Case A: `.gitignore` ignores `.cache/` -> runs natively through walk_explicit_ignored_dir (project visibility)
  writeFileSync(join(root, ".gitignore"), "/.cache/\n");
  const withGitignore = await tools.get("grep").execute(
    "call-grep-cache-exclude-gi",
    { pattern: "NEEDLE_", paths: ".cache/web", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const giText = withGitignore.content[0].text;
  assert.equal(withGitignore.structuredContent.ok, true, `expected ok=true without admission revocation:\n${giText}`);
  assert.doesNotMatch(giText, /admission was revoked/i, `must not revoke admission:\n${giText}`);
  assert.match(giText, /NEEDLE_PUBLIC_4411/, `expected public.html hit:\n${giText}`);
  assert.match(giText, /\[untrusted web · docs\.example\.com\]/, `expected untrusted web badge:\n${giText}`);
  assert.doesNotMatch(giText, /NEEDLE_PRIVATE_9922/, `scope.exclude private path must be skipped:\n${giText}`);
  assert.equal(
    (withGitignore.structuredContent.matches ?? []).some(m => m.path.includes("private")),
    false,
    `structured matches must exclude private/: ${JSON.stringify(withGitignore.structuredContent.matches)}`,
  );

  // Case B: NO `.gitignore` (only `.git/info/exclude` / global ignore suppresses `.cache/`) -> still returns public.html and skips private/ without revocation
  writeFileSync(join(root, ".gitignore"), "");
  writeFileSync(join(root, ".git", "info", "exclude"), "/.cache/\n");
  const withoutGitignore = await tools.get("grep").execute(
    "call-grep-cache-exclude-nogi",
    { pattern: "NEEDLE_", paths: ".cache/web", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const noGiText = withoutGitignore.content[0].text;
  assert.equal(withoutGitignore.structuredContent.ok, true, `expected ok=true without .gitignore:\n${noGiText}`);
  assert.doesNotMatch(noGiText, /admission was revoked/i, `must not revoke admission without .gitignore:\n${noGiText}`);
  assert.match(noGiText, /NEEDLE_PUBLIC_4411/, `expected public.html hit without .gitignore:\n${noGiText}`);
  assert.match(noGiText, /\[untrusted web · docs\.example\.com\]/, `expected untrusted web badge without .gitignore:\n${noGiText}`);
  assert.doesNotMatch(noGiText, /NEEDLE_PRIVATE_9922/, `scope.exclude private path must be skipped without .gitignore:\n${noGiText}`);

  // Case C: Directly targeting the excluded subtree itself returns 0 hits and never leaks private/
  const directExcluded = await tools.get("grep").execute(
    "call-grep-cache-exclude-direct",
    { pattern: "NEEDLE_PRIVATE_9922", paths: ".cache/web/docs.example.com/private", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal((directExcluded.structuredContent.matches ?? []).length, 0, `directly targeting excluded dir must return 0 matches: ${JSON.stringify(directExcluded.structuredContent.matches)}`);
  assert.doesNotMatch(directExcluded.content[0].text, /secret\.html/, `directly targeting excluded dir must not leak secret.html:\n${directExcluded.content[0].text}`);
  assert.match(directExcluded.content[0].text, /0 occurrences/, `expected 0 occurrences for excluded dir:\n${directExcluded.content[0].text}`);
});

test("B2-2 regression (council-hungerg): qualified code anchors Parent.member / A.B.member never match unrelated top-level declarations outside Parent", async (t) => {
  const root = makeTempDir("wave-b2-qualified-anchors-");
  t.after(() => {
    invalidateMarkdownDocIndex();
    invalidateEdgesCache();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "vault"), { recursive: true });

  writeFileSync(
    join(root, "src", "auth.ts"),
    [
      "export namespace Auth { export function valid() {} }",
      "export function missing() {}",
      "",
      "export class Session {",
      "  refresh() { return missing(); }",
      "}",
      "",
      "export namespace A {",
      "  export namespace B {",
      "    export function nestedOk() {}",
      "  }",
      "}",
      "export function nestedMiss() {}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "vault", "qualified-adr.md"),
    [
      "# Qualified Anchor ADR",
      "",
      "Valid namespace member: `src/auth.ts::Auth.valid`.",
      "Broken namespace member (unrelated top-level exists): `src/auth.ts::Auth.missing`.",
      "Valid top-level function: `src/auth.ts::missing`.",
      "Valid class method: `src/auth.ts::Session.refresh`.",
      "Broken class method (only called inside refresh, defined top-level): `src/auth.ts::Session.missing`.",
      "Valid deeply qualified member: `src/auth.ts::A.B.nestedOk`.",
      "Broken deeply qualified member (top-level exists): `src/auth.ts::A.B.nestedMiss`.",
      "Broken missing parent (top-level exists): `src/auth.ts::Ghost.missing`.",
      "",
    ].join("\n"),
  );

  const tools = makeToolHost();
  const ctx = { cwd: root, sessionId: "wave-b2-b2-2" };

  const readRes = await tools.get("read").execute("call-read-qual", { path: "vault/qualified-adr.md" }, undefined, undefined, ctx);
  const readText = readRes.content[0].text;
  assert.match(readText, /\[broken code refs:[^\]]*src\/auth\.ts::Auth\.missing/, `expected Auth.missing in broken code refs:\n${readText}`);
  assert.doesNotMatch(readText, /broken code refs:[^\]]*Auth\.valid/, `Auth.valid must NOT be flagged broken:\n${readText}`);
  assert.doesNotMatch(readText, /broken code refs:[^\]]*Session\.refresh/, `Session.refresh must NOT be flagged broken:\n${readText}`);
  assert.doesNotMatch(readText, /broken code refs:[^\]]*A\.B\.nestedOk/, `A.B.nestedOk must NOT be flagged broken:\n${readText}`);

  const refsRes = await tools.get("refs").execute("call-refs-qual", { target: "vault/qualified-adr.md" }, undefined, undefined, ctx);
  const refsText = refsRes.content[0].text;
  assert.match(refsText, /\[broken code refs:[^\]]*src\/auth\.ts::Auth\.missing/, `expected Auth.missing in refs broken code refs:\n${refsText}`);
  assert.deepEqual(
    refsRes.structuredContent.vault.brokenCodeRefs,
    [
      "src/auth.ts::Auth.missing",
      "src/auth.ts::Session.missing",
      "src/auth.ts::A.B.nestedMiss",
      "src/auth.ts::Ghost.missing",
    ],
  );
});

test("council-carbon probes 1-4: symlinked /tmp cwd, explicit visibility:'all', direct excluded file target, and 75+ sibling .cache/web files", async (t) => {
  const unRealpathedBase = existsSync("/tmp") ? "/tmp" : tmpdir();
  const unRealpathedRoot = mkdtempSync(join(unRealpathedBase, "wave-b2-carbon-probes-"));
  const realRoot = realpathSync(unRealpathedRoot);
  t.after(() => {
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(realRoot, { recursive: true, force: true });
  });

  initGit(realRoot);
  mkdirSync(join(realRoot, ".cache", "web", "docs.example.com", "private"), { recursive: true });
  // 75 sibling files sorting lexicographically BEFORE public.html (defeats any <=64 target cap)
  for (let i = 0; i < 75; i++) {
    writeFileSync(
      join(realRoot, ".cache", "web", "docs.example.com", `a-${String(i).padStart(2, "0")}.html`),
      `<html><body>filler page ${i}</body></html>\n`,
    );
  }
  writeFileSync(
    join(realRoot, ".cache", "web", "docs.example.com", "public.html"),
    "<html><body>NEEDLE_PUBLIC_7588</body></html>\n",
  );
  writeFileSync(
    join(realRoot, ".cache", "web", "docs.example.com", "private", "secret.html"),
    "<html><body>NEEDLE_SECRET_FORBIDDEN</body></html>\n",
  );
  writeFileSync(join(realRoot, ".git", "info", "exclude"), ".cache/\n");
  writeFileSync(
    join(realRoot, ".pi-navigation.json"),
    JSON.stringify({ version: 1, scope: { exclude: [".cache/web/docs.example.com/private"] } }),
  );

  const tools = makeToolHost();
  // Deliberately pass un-realpathed `/tmp/...` cwd (symlinked to `/private/tmp/...` on macOS)
  const ctx = { cwd: unRealpathedRoot, sessionId: "wave-b2-carbon-1-4" };

  // Probe 1 & 4: un-realpathed /tmp cwd + .git/info/exclude + 75 sibling files + scope.exclude
  const probe1 = await tools.get("grep").execute(
    "call-carbon-probe-1",
    { pattern: "NEEDLE_", paths: ".cache/web", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const probe1Text = probe1.content[0].text;
  assert.equal(probe1.structuredContent.ok, true, `probe 1/4 expected ok=true:\n${probe1Text}`);
  assert.doesNotMatch(probe1Text, /admission was revoked/i, `probe 1/4 must not revoke admission:\n${probe1Text}`);
  assert.match(probe1Text, /NEEDLE_PUBLIC_7588/, `probe 1/4 must find public.html past 75 siblings:\n${probe1Text}`);
  assert.match(probe1Text, /\[untrusted web · docs\.example\.com\]/, `probe 1/4 must keep untrusted web badge:\n${probe1Text}`);
  assert.doesNotMatch(probe1Text, /NEEDLE_SECRET_FORBIDDEN/, `probe 1/4 must never leak private/secret.html:\n${probe1Text}`);
  assert.equal((probe1.structuredContent.matches ?? []).some(m => m.path.includes("private")), false);

  // Also verify absolute un-realpathed path ending in `/.cache/web` (no trailing slash)
  const probe1Abs = await tools.get("grep").execute(
    "call-carbon-probe-1-abs",
    { pattern: "NEEDLE_PUBLIC_7588", paths: join(unRealpathedRoot, ".cache/web"), output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(probe1Abs.structuredContent.ok, true, `probe 1 abs expected ok=true:\n${probe1Abs.content[0].text}`);
  assert.match(probe1Abs.content[0].text, /NEEDLE_PUBLIC_7588/);
  assert.match(probe1Abs.content[0].text, /\[untrusted web · docs\.example\.com\]/);

  // Probe 2: explicit visibility: "all" on .cache/web MUST enforce scope.exclude natively
  const probe2 = await tools.get("grep").execute(
    "call-carbon-probe-2",
    { pattern: "NEEDLE_", paths: ".cache/web", output: "matches", visibility: "all" },
    undefined,
    undefined,
    ctx,
  );
  const probe2Text = probe2.content[0].text;
  assert.equal(probe2.structuredContent.ok, true, `probe 2 expected ok=true:\n${probe2Text}`);
  assert.doesNotMatch(probe2Text, /admission was revoked/i, `probe 2 must not revoke admission:\n${probe2Text}`);
  assert.match(probe2Text, /NEEDLE_PUBLIC_7588/, `probe 2 must find public.html:\n${probe2Text}`);
  assert.doesNotMatch(probe2Text, /NEEDLE_SECRET_FORBIDDEN/, `probe 2 visibility:all must still enforce scope.exclude:\n${probe2Text}`);
  assert.equal((probe2.structuredContent.matches ?? []).some(m => m.path.includes("private")), false);

  // Probe 3: direct explicit file target inside scope.exclude MUST return 0 hits (0 leak!) under both project & all
  for (const vis of [undefined, "all"]) {
    const probe3 = await tools.get("grep").execute(
      `call-carbon-probe-3-${vis ?? "default"}`,
      {
        pattern: "NEEDLE_",
        paths: ".cache/web/docs.example.com/private/secret.html",
        output: "matches",
        ...(vis ? { visibility: vis } : {}),
      },
      undefined,
      undefined,
      ctx,
    );
    const probe3Text = probe3.content[0].text;
    assert.equal(probe3.structuredContent.ok, true, `probe 3 (${vis ?? "default"}) expected ok=true:\n${probe3Text}`);
    assert.equal((probe3.structuredContent.matches ?? []).length, 0, `probe 3 (${vis ?? "default"}) must return 0 matches: ${JSON.stringify(probe3.structuredContent.matches)}`);
    assert.match(probe3Text, /0 occurrences/, `probe 3 (${vis ?? "default"}) expected 0 occurrences:\n${probe3Text}`);
    assert.doesNotMatch(probe3Text, /NEEDLE_SECRET_FORBIDDEN/, `probe 3 (${vis ?? "default"}) must never leak secret contents:\n${probe3Text}`);
    assert.doesNotMatch(probe3Text, /secret\.html/, `probe 3 (${vis ?? "default"}) must not return secret.html match rows:\n${probe3Text}`);
  }
});

test("council-carbon probe 5: Go receiver-method qualified anchors (Server.Handle) pass while missing/standalone symbols flag in brokenCodeRefs", async (t) => {
  const root = makeTempDir("wave-b2-carbon-go-anchors-");
  t.after(() => {
    invalidateMarkdownDocIndex();
    invalidateEdgesCache();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "vault"), { recursive: true });

  writeFileSync(
    join(root, "src", "server.go"),
    [
      "package server",
      "",
      "type Server struct {",
      "\tport int",
      "}",
      "",
      "func (s *Server) Handle() {}",
      "",
      "func (Server) Ping() {}",
      "",
      "func Standalone() {}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "vault", "server-adr.md"),
    [
      "# Server ADR",
      "",
      "Pointer receiver method: `src/server.go::Server.Handle`.",
      "Value receiver method: `src/server.go::Server.Ping`.",
      "Missing method: `src/server.go::Server.Missing`.",
      "Unrelated top-level function: `src/server.go::Server.Standalone`.",
      "Missing struct receiver: `src/server.go::Ghost.Handle`.",
      "",
    ].join("\n"),
  );

  const tools = makeToolHost();
  const ctx = { cwd: root, sessionId: "wave-b2-carbon-5" };

  const readRes = await tools.get("read").execute("call-read-go", { path: "vault/server-adr.md" }, undefined, undefined, ctx);
  const readText = readRes.content[0].text;
  assert.doesNotMatch(readText, /broken code refs:[^\]]*Server\.Handle/, `Server.Handle must NOT flag broken:\n${readText}`);
  assert.doesNotMatch(readText, /broken code refs:[^\]]*Server\.Ping/, `Server.Ping must NOT flag broken:\n${readText}`);
  assert.match(readText, /\[broken code refs:[^\]]*src\/server\.go::Server\.Missing/, `Server.Missing MUST flag broken:\n${readText}`);

  const refsRes = await tools.get("refs").execute("call-refs-go", { target: "vault/server-adr.md" }, undefined, undefined, ctx);
  assert.deepEqual(
    refsRes.structuredContent.vault.brokenCodeRefs,
    [
      "src/server.go::Server.Missing",
      "src/server.go::Server.Standalone",
      "src/server.go::Ghost.Handle",
    ],
  );
});
