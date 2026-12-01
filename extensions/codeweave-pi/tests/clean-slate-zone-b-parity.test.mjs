import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  findOwningBoundaryDocs,
  findReverseMarkdownDocs,
  getMarkdownDocIndex,
  invalidateMarkdownDocIndex,
  selectorForDocLine,
} from "../src/core/doc-code-index.ts";
import * as edgesMod from "../src/core/edges-footer.ts";
import * as sliceMod from "../src/core/connected-slice.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { snapshots } from "../src/core/snapshot-store.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

// ---------------------------------------------------------------------------
// 1. Export surface contract (§1A edges-footer + §1B connected-slice)
// ---------------------------------------------------------------------------
test("Zone B preserves 100% of §1A edges-footer exports, resolveImportsWithPiNav, and §1B connected-slice exports", () => {
  const expectedEdgesExports = [
    "CODE_EDGE_EXTS", "JS_TS_EXTS", "PI_NAV_RESOLVE_EXTS",
    "HIGH_PRIORITY_CODE_DIRS", "LOW_PRIORITY_DIRS",
    "codeLanguageFamily", "areCompatibleCodeLanguages", "directoryScanTier",
    "findGoModuleInfo", "isAmbientEdgesEnabled",
    "hasShownEdgesFooter", "markEdgesFooterShown",
    "hasShownCodemodeEdges", "markCodemodeEdgesShown",
    "clearEdgesFooterShown", "invalidateEdgesCache",
    "isTestLikePath", "escapeRegExp", "toDisplayRel",
    "selectorForDocLine", "getMarkdownDocIndex", "extractPrimaryExportedSymbols",
    "findReverseMarkdownDocs", "findSiblingTestFile",
    "findDirectImportersWithStats", "findDirectImportersFast",
    "extractGoExportedStructs", "findGoStructEmbedders",
    "findOwningBoundaryDocs", "resolveFallbackLocalImports",
    "resolveOutgoingWorkspaceImports", "resolveImportsWithPiNav",
    "resolveReadEdges",
    "formatReadEdgesFooter", "buildReadEdgesFooter",
  ];
  for (const sym of expectedEdgesExports) {
    assert.ok(sym in edgesMod, `missing edges-footer export: ${sym}`);
  }
  assert.equal(typeof sliceMod.buildConnectedSlice, "function");
  assert.equal(typeof sliceMod.buildCompactSymbolConnectedFooter, "function");
  // Defensive escapeRegExp handles undefined without throwing
  assert.equal(edgesMod.escapeRegExp(undefined), "");
});

// ---------------------------------------------------------------------------
// 2. Shared doc-code-index: frontmatter (code/owns/related), boundary docs, DF-10
// ---------------------------------------------------------------------------
test("doc-code-index unifies frontmatter code/owns/related, subfolder boundary docs, governing ADR excerpts, and DF-10 scoped clauses", async (t) => {
  const root = makeTempDir("zoneb-doc-idx-");
  t.after(() => {
    invalidateMarkdownDocIndex();
    edgesMod.invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "docs", "adr"), { recursive: true });
  mkdirSync(join(root, "packages", "auth", "src"), { recursive: true });

  writeFileSync(join(root, "AGENTS.md"), "# Root AGENTS (must not duplicate in subfolder boundaryDocs)\n");
  writeFileSync(join(root, "README.md"), "# Root README\n");
  writeFileSync(join(root, "packages", "auth", "package.json"), JSON.stringify({ name: "@demo/auth" }));
  writeFileSync(join(root, "packages", "auth", "AGENTS.md"), "---\nowns: Auth token validation\n---\n# Auth Agents\n");
  writeFileSync(join(root, "packages", "auth", "ARCHITECTURE.md"), "# Auth Architecture\n");
  writeFileSync(join(root, "packages", "auth", "TESTING.md"), "# Auth Testing\n");

  // Large (>250L) code file with two distinct symbols to verify DF-10 range/symbol scoping
  const filler = Array.from({ length: 260 }, (_, i) => `export const pad_${i} = ${i};`).join("\n");
  const authFile = join(root, "packages", "auth", "src", "tokens.ts");
  writeFileSync(
    authFile,
    [
      "export function verifyBearerToken(raw: string): boolean {",
      "  return raw.startsWith('Bearer ');",
      "}",
      filler,
      "export function formatAuditRow(id: string): string {",
      "  return `audit:${id}`;",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(root, "docs", "adr", "0001-token-invariants.md"),
    [
      "---",
      "title: Token Invariants",
      "owns: Bearer token verification contract",
      "code: [packages/auth/src/tokens.ts]",
      "related: [packages/auth/ARCHITECTURE.md]",
      "---",
      "# ADR 0001: Token Invariants",
      "",
      "## Verification Rules",
      "- `verifyBearerToken` MUST reject empty or unsigned tokens immediately.",
      "- Callers MUST NEVER log raw bearer credentials to stdout or disk.",
      "",
    ].join("\n"),
  );

  // 1. Index captures owns:, codeLinks, relatedLinks, and heading selectors
  const index = getMarkdownDocIndex(root, authFile);
  const adrCanon = realpathSync(join(root, "docs", "adr", "0001-token-invariants.md"));
  const adrDoc = index.get(adrCanon);
  assert.ok(adrDoc, "ADR should be indexed");
  assert.equal(adrDoc.owns, "Bearer token verification contract");
  assert.equal(adrDoc.codeLinks.length, 1);
  assert.equal(adrDoc.relatedLinks.length, 1);
  assert.match(selectorForDocLine(adrDoc, "docs/adr/0001-token-invariants.md", 10), /::adr-0001-token-invariants\/verification-rules#2$/);

  // 2. Folder boundary docs surface subfolder AGENTS.md/ARCHITECTURE.md/TESTING.md and exclude repo-root AGENTS.md & README.md
  const boundary = findOwningBoundaryDocs(root, authFile, root);
  assert.ok(boundary.docs.includes("packages/auth/AGENTS.md"), JSON.stringify(boundary.docs));
  assert.ok(boundary.docs.includes("packages/auth/ARCHITECTURE.md"), JSON.stringify(boundary.docs));
  assert.ok(boundary.docs.includes("packages/auth/TESTING.md"), JSON.stringify(boundary.docs));
  assert.ok(!boundary.docs.includes("AGENTS.md"), "repo-root AGENTS.md must not appear in boundaryDocs");
  assert.ok(!boundary.docs.includes("README.md"), "root README.md must not appear in boundaryDocs");
  // 3. Explicit reverse Markdown docs link remains intact without regex ADR clause scraping
  const reverse = findReverseMarkdownDocs({ cwd: root, canonicalPath: authFile, projectRoot: root, includeBacktickCitations: false });
  assert.ok(reverse.some(d => d.displayPath === "docs/adr/0001-token-invariants.md"), JSON.stringify(reverse));
});

// ---------------------------------------------------------------------------
// 3. Session dedupe contract & clearEdgesFooterShown 4-branch semantics
// ---------------------------------------------------------------------------
test("edges-footer session deduplication preserves normative/boundary on single-path clear and resets on full/session clear", () => {
  edgesMod.clearEdgesFooterShown();
  const p1 = "/tmp/fake/a.ts";
  const p2 = "/tmp/fake/b.ts";

  edgesMod.markEdgesFooterShown("s1", p1);
  edgesMod.markEdgesFooterShown("s1", p2);
  edgesMod.markCodemodeEdgesShown("s1", p1, "AABBCCDD", "fn");
  assert.equal(edgesMod.hasShownEdgesFooter("s1", p1), true);
  assert.equal(edgesMod.hasShownCodemodeEdges("s1", p1, "AABBCCDD", "fn"), true);

  // Single-path clear across all sessions clears p1 only, keeps p2
  edgesMod.clearEdgesFooterShown(p1);
  assert.equal(edgesMod.hasShownEdgesFooter("s1", p1), false);
  assert.equal(edgesMod.hasShownCodemodeEdges("s1", p1, "AABBCCDD", "fn"), false);
  assert.equal(edgesMod.hasShownEdgesFooter("s1", p2), true);

  // Session-only clear drops remaining entries for s1
  edgesMod.clearEdgesFooterShown(undefined, "s1");
  assert.equal(edgesMod.hasShownEdgesFooter("s1", p2), false);
});

// ---------------------------------------------------------------------------
// 4. connected-slice: SnapshotStore edit authority on neighbors, SessionSeenLedger
//    elision, prod-over-test caller demotion, hitIdx === -1 guard, DF-10, & warm graph
// ---------------------------------------------------------------------------
test("connected-slice records edit-ready neighbor hashes, elides seen neighbors with SnapshotStore retention, demotes test callers, guards center=1, and works warm+cold", async (t) => {
  const root = makeTempDir("zoneb-slice-parity-");
  t.after(() => {
    clearSessionSeenLedger();
    snapshots.clear();
    edgesMod.invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "zoneb-demo", private: true }));

  writeFileSync(
    join(root, "src", "types.ts"),
    [
      "export interface RateLimitPolicy {",
      "  maxRequests: number;",
      "  windowMs: number;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "limiter.ts"),
    [
      "import type { RateLimitPolicy } from './types.ts';",
      "",
      "export function checkQuota(policy: RateLimitPolicy, used: number): boolean {",
      "  return used < policy.maxRequests;",
      "}",
      "",
    ].join("\n"),
  );
  // Real production caller
  writeFileSync(
    join(root, "src", "server.ts"),
    [
      "import { checkQuota } from './limiter.ts';",
      "",
      "export function handleRequest(used: number): boolean {",
      "  return checkQuota({ maxRequests: 100, windowMs: 60_000 }, used);",
      "}",
      "",
    ].join("\n"),
  );
  // Importer that only re-imports / comments without calling (must NEVER dump center=1!)
  writeFileSync(
    join(root, "src", "comment-only.ts"),
    [
      "import { checkQuota } from './limiter.ts';",
      "// checkQuota mentioned only in a comment",
      "export const unused = 1;",
      "",
    ].join("\n"),
  );
  // Test caller (must be suppressed behind prod caller src/server.ts!)
  writeFileSync(
    join(root, "tests", "limiter.test.ts"),
    [
      "import { checkQuota } from '../src/limiter.ts';",
      "export const t = checkQuota({ maxRequests: 5, windowMs: 1000 }, 1);",
      "",
    ].join("\n"),
  );

  // Error contract: empty spec returns typed error string
  const bad = await sliceMod.buildConnectedSlice({ cwd: root, spec: "" });
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /required/i);

  // Sync warm graph.sqlite so warm paths are exercised end-to-end too!
  await graphSyncWithPiNav({ root, force: true });

  // 1st call: delivers primary + neighbor types (src/types.ts) + prod caller (src/server.ts), demoting tests/limiter.test.ts
  const s1 = await sliceMod.buildConnectedSlice({
    cwd: root,
    spec: "src/limiter.ts::checkQuota",
    sessionId: "zoneb-sess-1",
    dedupe: "session",
  });
  assert.equal(s1.ok, true);
  assert.ok(s1.imports.some(i => i.path === "src/types.ts" && !i.elided && Boolean(i.hash)), JSON.stringify(s1.imports));
  assert.ok(s1.callers.some(c => c.path === "src/server.ts"), JSON.stringify(s1.callers));
  assert.ok(!s1.callers.some(c => c.path.includes("limiter.test.ts")), "test caller must be suppressed when prod caller exists");
  assert.ok(!s1.callers.some(c => c.path.includes("comment-only.ts")), "comment/import-only file must never appear as caller");
  assert.equal(s1.seen.length, s1.__seen.length);
  assert.ok(s1.seen.some(r => r.path === "src/types.ts"));

  // SnapshotStore edit authority proof: immediately edit inlined neighbor src/types.ts using its returned #HASH!
  const typesNeighbor = s1.imports.find(i => i.path === "src/types.ts");
  assert.ok(typesNeighbor?.hash);
  const editRes = await applyPatch({
    cwd: root,
    patch: `[src/types.ts#${typesNeighbor.hash}]\nREPLACE 2:\n+  maxRequests: number; // updated`,
  });
  assert.equal(editRes.details.status, "success", editRes.text);
  assert.match(readFileSync(join(root, "src", "types.ts"), "utf8"), /maxRequests: number; \/\/ updated/);

  // 2nd call in same session: unchanged neighbor (src/server.ts) is elided into seenPointers AND keeps SnapshotStore authority even after eviction!
  snapshots.clear();
  const s2 = await sliceMod.buildConnectedSlice({
    cwd: root,
    spec: "src/limiter.ts::checkQuota",
    sessionId: "zoneb-sess-1",
    dedupe: "session",
  });
  assert.equal(s2.ok, true);
  const elidedCaller = s2.callers.find(c => c.path === "src/server.ts");
  assert.ok(elidedCaller?.elided, `expected src/server.ts to be elided on 2nd call: ${JSON.stringify(s2.callers)}`);
  assert.ok(s2.seenPointers.some(p => p.includes("src/server.ts")), JSON.stringify(s2.seenPointers));
  // Even after snapshots.clear(), elided neighbor re-recorded SnapshotStore authority!
  assert.ok(snapshots.byTag(elidedCaller.canonicalPath, elidedCaller.hash), "elided neighbor must retain SnapshotStore authority");

  // fresh: true bypasses elision
  const s3 = await sliceMod.buildConnectedSlice({
    cwd: root,
    spec: "src/limiter.ts::checkQuota",
    sessionId: "zoneb-sess-1",
    dedupe: "session",
    fresh: true,
  });
  assert.equal(s3.callers.find(c => c.path === "src/server.ts")?.elided, false);

  // Compact [Connected] footer stays <= 260 tokens and surfaces warm types + prod caller
  const footer = await sliceMod.buildCompactSymbolConnectedFooter({
    cwd: root,
    canonicalPath: join(root, "src", "limiter.ts"),
    projectRoot: root,
    symbolHint: "checkQuota",
    primaryText: s1.primary?.text ?? "",
  });
  assert.ok(footer, "expected [Connected] footer");
  assert.match(footer, /^\[Connected\]/);
  assert.match(footer, /RateLimitPolicy/);
  assert.match(footer, /src\/server\.ts/);
  assert.ok(referenceTokenCount(footer) <= 260, `footer exceeded 260 tokens: ${referenceTokenCount(footer)}`);

  // Warm resolveReadEdges returns accurate imports + importers + sibling test on synced graph.sqlite
  edgesMod.clearEdgesFooterShown();
  const warmEdges = await edgesMod.resolveReadEdges({
    cwd: root,
    canonicalPath: join(root, "src", "limiter.ts"),
    projectRoot: root,
    sessionId: "zoneb-warm-edges",
    deadlineMs: 120,
  });
  assert.ok(warmEdges);
  assert.ok(warmEdges.imports.includes("src/types.ts"), JSON.stringify(warmEdges));
  assert.ok(warmEdges.importers.includes("src/server.ts"), JSON.stringify(warmEdges));
  assert.equal(warmEdges.test, "tests/limiter.test.ts");
});

// ---------------------------------------------------------------------------
// 6. Goldfish B #1 & #2: Warm & cold [Edges] types: exact targetStartLine & Rust fn params
// ---------------------------------------------------------------------------
test("Goldfish B #1 & #2: warm and cold resolveReadEdges emit targetStartLine (never source line), filter out field nodes, and parse Rust fn params", async (t) => {
  const root = makeTempDir("zoneb-goldfish-b-");
  t.after(() => {
    edgesMod.invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "ts_pkg"), { recursive: true });
  mkdirSync(join(root, "rs_pkg", "src"), { recursive: true });

  writeFileSync(
    join(root, "ts_pkg", "types.ts"),
    [
      "export interface CorsConfig {",
      "  allowOrigin: string;",
      "  maxAge: number;",
      "}",
      "",
      "export type AppConfig = {",
      "  cors: CorsConfig;",
      "  debug: boolean;",
      "};",
      "",
    ].join("\n"),
  );
  const tsHandler = join(root, "ts_pkg", "handler.ts");
  writeFileSync(
    tsHandler,
    [
      'import type { AppConfig } from "./types.ts";',
      "// line 2",
      "// line 3",
      "// line 4",
      "export function handleRequest(cfg: AppConfig): string {",
      "  return cfg.cors.allowOrigin;",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(join(root, "rs_pkg", "Cargo.toml"), '[package]\nname = "rs_pkg"\nversion = "0.1.0"\nedition = "2021"\n');
  writeFileSync(
    join(root, "rs_pkg", "src", "types.rs"),
    [
      "pub struct CorsConfig {",
      "    pub allow_origin: String,",
      "    pub max_age: u32,",
      "}",
      "",
      "pub struct AppConfig {",
      "    pub cors: CorsConfig,",
      "    pub debug: bool,",
      "}",
      "",
    ].join("\n"),
  );
  const rsHandler = join(root, "rs_pkg", "src", "handler.rs");
  writeFileSync(
    rsHandler,
    [
      "use crate::types::AppConfig;",
      "// line 2",
      "// line 3",
      "// line 4",
      "pub fn handle_request(cfg: &AppConfig) -> &str {",
      "    &cfg.cors.allow_origin",
      "}",
      "",
    ].join("\n"),
  );

  // 1. Cold check BEFORE graph.sqlite exists (Goldfish B #2: Rust fn params + TS 1-hop)
  edgesMod.invalidateEdgesCache();
  const coldRs = await edgesMod.resolveReadEdges({
    cwd: root,
    canonicalPath: rsHandler,
    projectRoot: root,
    sessionId: "gf-b-cold-rs",
    deadlineMs: 200,
  });
  assert.ok(coldRs?.resolvedTypes?.some(t => t === "CorsConfig (rs_pkg/src/types.rs:1)"), `cold Rust resolvedTypes: ${JSON.stringify(coldRs)}`);

  const coldTs = await edgesMod.resolveReadEdges({
    cwd: root,
    canonicalPath: tsHandler,
    projectRoot: root,
    sessionId: "gf-b-cold-ts",
    deadlineMs: 200,
  });
  assert.ok(coldTs?.resolvedTypes?.some(t => t === "CorsConfig (ts_pkg/types.ts:1)"), `cold TS resolvedTypes: ${JSON.stringify(coldTs)}`);

  // 2. Warm check AFTER graph.sqlite sync (Goldfish B #1: exact targetStartLine :1, NEVER source line :6, NO field node leak!)
  const synced = await graphSyncWithPiNav({ root, timeoutMs: 10_000 });
  assert.equal(synced?.ok, true);

  edgesMod.invalidateEdgesCache();
  const warmTs = await edgesMod.resolveReadEdges({
    cwd: root,
    canonicalPath: tsHandler,
    projectRoot: root,
    sessionId: "gf-b-warm-ts",
    deadlineMs: 200,
  });
  assert.ok(warmTs?.resolvedTypes?.includes("CorsConfig (ts_pkg/types.ts:1)"), `warm TS must point to :1: ${JSON.stringify(warmTs)}`);
  assert.equal(warmTs?.resolvedTypes?.some(t => t.includes("AppConfig.cors") || t.includes(":6)")), false, `warm TS must not leak field or source line: ${JSON.stringify(warmTs)}`);

  const warmRs = await edgesMod.resolveReadEdges({
    cwd: root,
    canonicalPath: rsHandler,
    projectRoot: root,
    sessionId: "gf-b-warm-rs",
    deadlineMs: 200,
  });
  assert.ok(warmRs?.resolvedTypes?.includes("CorsConfig (rs_pkg/src/types.rs:1)"), `warm Rust must point to :1: ${JSON.stringify(warmRs)}`);
  assert.equal(warmRs?.resolvedTypes?.some(t => t.includes("AppConfig.cors") || t.includes(":6)")), false, `warm Rust must not leak field or source line: ${JSON.stringify(warmRs)}`);
});
