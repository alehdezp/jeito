// V5 Wave 1B comprehensive contract & regression suite:
//   - oxc_resolver (@scope/pkg, tsconfig paths, barrel re-exports)
//   - read({ connect: true }) & code.slice -> immediate REPLACE N..M: edit + SessionSeenLedger + cold replayBranch
//   - docs.matrix dirty overlay & 2-stage contradictions + verify.claims (paths, anchors, symbols, versions, .cache/web/)
//   - D1 500-dirty-file <500ms diff + all-hunks a/b patch + un-withheld structure
//   - D4 legacy .pi/navigation docs_search + fixtures exclusion + metadata + saturated complete:false
//   - D5-D8 & A9 non-throwing codemode read + :raw hash + <=400L full + redactSecrets + structured params +
//     ls/find items[] + lsp_validate skipped[] + no behavior-coach scolding + tooltap setActiveTools guard +
//     websift web_search lane auto-inference + byte-identical local intent-normalizer.ts copies
//   - edit({ verify }) + REPLACE N..M: primary + ±6L post-edit window

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { resolveImportsWithPiNav } from "../src/core/pi-nav-native.ts";
import { buildConnectedSlice } from "../src/core/connected-slice.ts";
import { clearSessionSeenLedger, getSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { clearEpistemicCaches, runDocsMatrix, runVerifyClaims } from "../src/core/epistemic-verify.ts";
import { structuredDocsSearchResult, structuredFindResult, structuredLsResult, structuredLspResult } from "../src/core/structured-output.ts";
import { normalizeWebSearchArgs } from "../src/core/intent-normalizer.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { compactAuthorityRecord, registerEditTool } from "../src/tools/edit.ts";
import { parsePorcelainStatus, registerDiffTool } from "../src/tools/diff.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
}

function commitAll(dir, message) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: dir });
}

function makeFakePi(activeTools = []) {
  const tools = new Map();
  const commands = new Map();
  const events = new Map();
  let setActiveCalls = 0;
  let active = [...activeTools];
  return {
    tools,
    commands,
    events,
    get setActiveCalls() { return setActiveCalls; },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, cmd) { commands.set(name, cmd); },
    registerShortcut() {},
    registerEntryRenderer() {},
    appendEntry() {},
    getActiveTools() { return [...active]; },
    getAllTools() { return [...tools.values(), ...active.map(name => ({ name }))]; },
    setActiveTools(next) { setActiveCalls++; active = [...next]; },
    on(event, handler) {
      const list = events.get(event) ?? [];
      list.push(handler);
      events.set(event, list);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. oxc_resolver: @scope/pkg + tsconfig paths + barrel re-exports
// ---------------------------------------------------------------------------
test("oxc_resolver resolves @scope/pkg, tsconfig paths, and barrel re-exports via pi_nav_resolve_imports", async (t) => {
  const root = makeTempDir("v5-oxc-resolver-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "packages", "core", "src"), { recursive: true });
  mkdirSync(join(root, "node_modules", "@acme"), { recursive: true });
  mkdirSync(join(root, "src", "types"), { recursive: true });
  mkdirSync(join(root, "src", "app"), { recursive: true });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "v5-test-mono", private: true, workspaces: ["packages/*"] }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      baseUrl: ".",
      paths: {
        "@types/*": ["src/types/*"],
        "@acme/core": ["packages/core/src/index.ts"],
      },
    },
  }));
  writeFileSync(join(root, "packages", "core", "package.json"), JSON.stringify({ name: "@acme/core", main: "src/index.ts" }));
  writeFileSync(join(root, "packages", "core", "src", "origin.ts"), "export interface CoreConfig {\n  timeoutMs: number;\n}\n");
  writeFileSync(join(root, "packages", "core", "src", "index.ts"), "export { CoreConfig } from './origin';\n");
  writeFileSync(join(root, "src", "types", "models.ts"), "export type UserRole = 'owner' | 'guest';\n");
  writeFileSync(join(root, "src", "types", "index.ts"), "export type { UserRole } from './models';\n");
  writeFileSync(
    join(root, "src", "app", "entry.ts"),
    "import type { CoreConfig } from '@acme/core';\nimport type { UserRole } from '@types/index';\nexport function boot(cfg: CoreConfig, role: UserRole) { return [cfg, role]; }\n",
  );

  const res = await resolveImportsWithPiNav({ root, path: join(root, "src", "app", "entry.ts"), clearCache: true });
  assert.equal(res.imports.length, 2);

  const coreImp = res.imports.find(i => i.specifier === "@acme/core");
  assert.ok(coreImp, "should resolve @acme/core workspace package");
  const coreSym = coreImp.symbols?.find(s => s.name === "CoreConfig");
  assert.ok(coreSym?.definedIn?.endsWith("packages/core/src/origin.ts"), `expected barrel chase to origin.ts, got ${JSON.stringify(coreSym)}`);

  const aliasImp = res.imports.find(i => i.specifier === "@types/index");
  assert.ok(aliasImp, "should resolve tsconfig @types/index alias");
  assert.equal(aliasImp.kind, "workspace");
  const roleSym = aliasImp.symbols?.find(s => s.name === "UserRole");
  assert.ok(roleSym?.definedIn?.endsWith("src/types/models.ts"), `expected barrel chase to models.ts, got ${JSON.stringify(roleSym)}`);
});

// ---------------------------------------------------------------------------
// 2. read({ connect: true }) & code.slice -> immediate REPLACE N..M: edit +
//    SessionSeenLedger + cold replayBranch
// ---------------------------------------------------------------------------
test("read({ connect: true }) & code.slice -> immediate REPLACE N..M: edit + SessionSeenLedger + cold replayBranch", async (t) => {
  const root = makeTempDir("v5-connected-slice-");
  t.after(() => {
    clearSessionSeenLedger();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs", "adr"), { recursive: true });

  writeFileSync(join(root, "src", "types.ts"), "export interface Invoice {\n  id: string;\n  totalCents: number;\n}\n");
  writeFileSync(join(root, "src", "billing.ts"), "import type { Invoice } from './types.ts';\n\nexport function formatTotal(inv: Invoice): string {\n  return `$${(inv.totalCents / 100).toFixed(2)}`;\n}\n");
  writeFileSync(join(root, "src", "checkout.ts"), "import { formatTotal } from './billing.ts';\n\nexport function renderReceipt(inv: any) {\n  return formatTotal(inv);\n}\n");
  writeFileSync(join(root, "src", "billing.test.ts"), "import { formatTotal } from './billing.ts';\n// sibling test for billing\nexport const ok = formatTotal({ id: '1', totalCents: 500 });\n");
  writeFileSync(join(root, "docs", "adr", "0001-billing.md"), "# ADR 0001: Billing Formatting\n\nAll billing totals must format using formatTotal with 2 decimal places.\n");
  commitAll(root, "initial");

  const sessionId = "v5-slice-session";
  clearSessionSeenLedger(sessionId);

  const pi = makeFakePi();
  registerReadTool(pi);
  registerEditTool(pi);
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");
  const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId, getCwd: () => root, getBranch: () => [] } };

  // First connected read pulls primary + types + caller + sibling test + governing ADR
  const first = await readTool.execute("r1", { path: "src/billing.ts", connect: true }, undefined, undefined, ctx);
  assert.equal(first.structuredContent.ok, true);
  assert.match(first.content[0].text, /formatTotal/);
  assert.match(first.content[0].text, /interface Invoice/);
  assert.match(first.content[0].text, /renderReceipt/);
  assert.match(first.content[0].text, /sibling test for billing/);
  assert.match(first.content[0].text, /ADR 0001: Billing Formatting/);
  assert.ok(Array.isArray(first.details.seen) && first.details.seen.length >= 4);

  // Second connected read: primary is NEVER elided, neighbors ARE elided into seenPointers
  const second = await readTool.execute("r2", { path: "src/billing.ts", connect: true }, undefined, undefined, ctx);
  assert.match(second.content[0].text, /formatTotal/);
  assert.ok(second.details.seenPointers.length >= 2, `expected elided neighbor pointers, got ${JSON.stringify(second.details.seenPointers)}`);
  assert.ok(second.details.seenPointers.every(p => p.startsWith("[already in context: ")));

  // fresh: true bypasses neighbor elision
  const fresh = await readTool.execute("r3", { path: "src/billing.ts", connect: true, fresh: true }, undefined, undefined, ctx);
  assert.equal(fresh.details.seenPointers.length, 0);
  assert.match(fresh.content[0].text, /interface Invoice/);

  // code.slice returns __seen for __jeito_rt + SnapshotStore authority -> immediate REPLACE N..M: edit works!
  const sliceRes = await buildConnectedSlice({ cwd: root, spec: "src/billing.ts", sessionId, dedupe: "none" });
  assert.equal(sliceRes.ok, true);
  assert.ok(Array.isArray(sliceRes.__seen) && sliceRes.__seen.length >= 3);
  const typesSeen = sliceRes.__seen.find(s => s.path.endsWith("src/types.ts"));
  assert.ok(typesSeen?.tag);

  // Simulate cold session restart: forgetAuthority() + replayBranch from __jeito_rt / read details.seen!
  snapshots.forgetAuthority();
  const coldBranch = [
    {
      type: "message",
      id: "m-rt-1",
      message: {
        role: "toolResult",
        toolName: "__jeito_rt",
        isError: false,
        details: { seen: sliceRes.__seen },
      },
    },
  ];
  // Verify compactAuthorityRecord preserves __jeito_rt details.seen for codemode cold recovery
  const compacted = compactAuthorityRecord("__jeito_rt", false, { seen: sliceRes.__seen });
  assert.ok(compacted?.details?.seen);

  const coldCtx = { cwd: root, sessionManager: { getSessionId: () => sessionId, getCwd: () => root, getBranch: () => coldBranch } };
  const editRes = await editTool.execute(
    "e1",
    { input: `[src/types.ts#${typesSeen.tag}]\nREPLACE 3:\n+  totalCents: number;\n+  currency?: string;` },
    undefined,
    undefined,
    coldCtx,
  );
  assert.equal(editRes.structuredContent.ok, true);
  assert.match(readFileSync(join(root, "src", "types.ts"), "utf8"), /currency\?: string;/);

  // Mutation invalidated SessionSeenLedger for src/types.ts -> next connected read re-delivers updated types.ts!
  const ledger = getSessionSeenLedger(sessionId);
  assert.equal(ledger.has(typesSeen.canonicalPath), false);
});

// ---------------------------------------------------------------------------
// 3. docs.matrix contradictions + verify.claims
// ---------------------------------------------------------------------------
test("docs.matrix dirty overlay & 2-stage contradictions + verify.claims deterministic & cached s1 grounding", async (t) => {
  const root = makeTempDir("v5-epistemic-");
  t.after(() => {
    clearEpistemicCaches();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".cache", "web"), { recursive: true });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo-epistemic", version: "2.3.4", dependencies: { diff: "9.0.0" } }));
  writeFileSync(join(root, "Cargo.toml"), '[package]\nname = "demo-crate"\nversion = "0.1.0"\n\n[dependencies]\noxc_resolver = "11.24.3"\n');
  writeFileSync(join(root, "src", "engine.ts"), "export function computeTokenBudget(n: number): number {\n  return n * 2;\n}\n");
  writeFileSync(join(root, "docs", "policy-a.md"), "# Policy A\n\n## Cache Policy\n\nAgents must always enable cache writes with token_cap = 5000.\n");
  commitAll(root, "base docs");

  // Dirty untracked doc that actively contradicts policy-a.md!
  writeFileSync(join(root, "docs", "policy-b.md"), "# Policy B\n\n## Cache Policy\n\nAgents must never enable cache writes and token_cap = 2000.\n");
  writeFileSync(join(root, ".cache", "web", "vendor.md"), "---\nsource_url: https://example.com/spec\n---\n# Vendor Spec\n\nThe vendor spec requires token_cap = 5000.\n");

  let s1BoolCalls = 0;
  const matrix = await runDocsMatrix({
    cwd: root,
    questions: ["cache writes token_cap policy"],
    s1Bool: async () => {
      s1BoolCalls++;
      return { contradicts: true, probability: 0.94, reason: "policy-a requires cache writes (5000) while policy-b forbids them (2000)" };
    },
  });
  assert.equal(matrix.ok, true);
  assert.ok(matrix.dirtyOverlayPaths.includes("docs/policy-b.md"), `expected dirty overlay for policy-b.md, got ${JSON.stringify(matrix.dirtyOverlayPaths)}`);
  assert.ok(matrix.contradictions.length >= 1, "expected at least one active normative contradiction");
  assert.equal(matrix.contradictions[0].stage, "s1_verified");
  assert.ok(s1BoolCalls >= 1);

  const verified = await runVerifyClaims({
    cwd: root,
    claims: [
      "The function `src/engine.ts::computeTokenBudget` exists and [Policy A](docs/policy-a.md#cache-policy) documents `oxc_resolver = \"11.24.3\"` and `diff = 9.0.0`.",
      "Broken claim referencing `src/nonexistent.ts` and [Missing Anchor](docs/policy-a.md#no-such-heading) with `oxc_resolver = \"9.9.9\"`.",
      "Vendor spec token_cap 5000",
    ],
    s1Ground: async ({ claim, evidence }) => {
      const hasWebUrl = evidence.some(e => e.sourceKind === "web_cache" && e.source_url === "https://example.com/spec");
      return { status: hasWebUrl || claim.includes("computeTokenBudget") ? "verified" : "unverified", confidence: 0.91 };
    },
  });

  assert.equal(verified.ok, true);
  assert.equal(verified.results[0].status, "verified");
  assert.ok(verified.results[0].deterministicChecks.every(c => c.ok));
  assert.equal(verified.results[1].status, "contradicted");
  assert.ok(verified.results[1].deterministicChecks.some(c => c.kind === "repo_path" && !c.ok));
  assert.ok(verified.results[1].deterministicChecks.some(c => c.kind === "markdown_anchor" && !c.ok));
  assert.ok(verified.results[1].deterministicChecks.some(c => c.kind === "package_version" && !c.ok));
  assert.equal(verified.results[2].status, "verified");
  assert.ok(verified.results[2].evidence.some(e => e.sourceKind === "web_cache" && e.source_url === "https://example.com/spec"));
});

// ---------------------------------------------------------------------------
// 5. D1: 500-dirty-file <500ms diff + all changed hunks on diff({ a, b, view: "patch" })
// ---------------------------------------------------------------------------
test("D1: diff handles 500 dirty files in <500ms and diff({ a, b, view: 'patch' }) emits all changed hunks", async (t) => {
  const root = makeTempDir("v5-diff-d1-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  writeFileSync(join(root, "base.txt"), "base\n");
  commitAll(root, "init");

  mkdirSync(join(root, "dirty"), { recursive: true });
  for (let i = 0; i < 500; i++) {
    writeFileSync(join(root, "dirty", `file-${String(i).padStart(3, "0")}.txt`), `line ${i}\n`);
  }

  const pi = makeFakePi();
  registerDiffTool(pi);
  const diffTool = pi.tools.get("diff");

  const t0 = performance.now();
  const summary = await diffTool.execute("d1", { view: "summary", source: "uncommitted" }, undefined, undefined, { cwd: root });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `500-dirty-file diff summary took ${elapsedMs.toFixed(1)}ms (expected <500ms)`);
  assert.match(summary.content[0].text, /Untracked files \(500\)/);

  // Direct a/b patch must show BOTH early and late changed hunks (not just first changed region!)
  const linesA = Array.from({ length: 40 }, (_, i) => `row-${i + 1}`);
  const linesB = [...linesA];
  linesB[2] = "row-3-CHANGED";
  linesB[35] = "row-36-CHANGED";
  writeFileSync(join(root, "a.txt"), `${linesA.join("\n")}\n`);
  writeFileSync(join(root, "b.txt"), `${linesB.join("\n")}\n`);
  const abPatch = await diffTool.execute("d2", { a: "a.txt", b: "b.txt", view: "patch" }, undefined, undefined, { cwd: root });
  assert.match(abPatch.content[0].text, /row-3-CHANGED/);
  assert.match(abPatch.content[0].text, /row-36-CHANGED/);
});

// ---------------------------------------------------------------------------
// 6. D4 / #8 / A8: legacy .pi/navigation docs_search + fixtures exclusion + metadata
// ---------------------------------------------------------------------------
test("D4 & A8: legacy .pi/navigation never blocks externalized docs_search; fixtures excluded; structured metadata retained", async (t) => {
  const root = makeTempDir("v5-docs-d4-");
  const navHome = makeTempDir("v5-docs-home-");
  const prevHome = process.env.PI_NAV_STATE_DIR;
  process.env.PI_NAV_STATE_DIR = navHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.PI_NAV_STATE_DIR;
    else process.env.PI_NAV_STATE_DIR = prevHome;
    rmSync(root, { recursive: true, force: true });
    rmSync(navHome, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".git"), { recursive: true });
  // Create a legacy in-repo .pi/navigation folder WITHOUT docs.sqlite!
  mkdirSync(join(root, ".pi", "navigation"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, "fixtures"), { recursive: true });
  writeFileSync(join(root, "docs", "real.md"), "---\nsource_url: https://docs.example.com/real\n---\n# Real Architecture\n\nQuantum flux capacitor protocol.\n");
  writeFileSync(join(root, "fixtures", "noise.md"), "# Fixture Noise\n\nQuantum flux capacitor protocol fixture.\n");

  const pi = makeFakePi();
  registerDocsSearchTool(pi);
  const docsTool = pi.tools.get("docs_search");
  const res = await docsTool.execute("ds1", { query: "quantum flux capacitor" }, undefined, undefined, { cwd: root });
  assert.equal(res.structuredContent.ok, true);
  assert.ok(res.structuredContent.hits.length >= 1, "expected docs_search to auto-index even with legacy .pi/navigation dir");
  assert.ok(res.structuredContent.hits.every(h => !h.path.startsWith("fixtures/")), "fixtures/ should be excluded by default");
  const hit = res.structuredContent.hits[0];
  assert.equal(hit.selector, hit.read_selector);
  assert.equal(hit.sourceUrl, "https://docs.example.com/real");
  assert.equal(typeof hit.authorityRole, "string");
  assert.equal(typeof hit.current, "boolean");
  assert.equal(typeof hit.contentHash, "string");

  // Verify saturated candidate_window never reports complete: true via structuredDocsSearchResult contract
  const sat = structuredDocsSearchResult({ status: "success", complete: false, page: 1, totalPages: 1, items: [] });
  assert.equal(sat.complete, false);
});

// ---------------------------------------------------------------------------
// 7. D5-D8 & A9: non-throwing codemode read + :raw hash + <=400L full +
//    redactSecrets + structured params + ls/find items[] + lsp skipped[] +
//    no scolding + tooltap setActiveTools guard + websift lane inference + byte-identical copies
// ---------------------------------------------------------------------------
test("D5-D8 & A9: read non-throwing missing, :raw hash (omitted on .cache/web/), <=400L full, redactSecrets, items[], skipped[], tooltap guard, lane inference", async (t) => {
  const root = makeTempDir("v5-read-defects-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".cache", "web"), { recursive: true });

  const lines400 = Array.from({ length: 400 }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n") + "\n";
  const lines401 = Array.from({ length: 401 }, (_, i) => `export function fn${i + 1}() { return ${i + 1}; }`).join("\n") + "\n";
  const lines1001 = Array.from({ length: 1001 }, (_, i) => `export function fn${i + 1}() { return ${i + 1}; }`).join("\n") + "\n";
  writeFileSync(join(root, "ok400.ts"), lines400);
  writeFileSync(join(root, "big401.ts"), lines401);
  writeFileSync(join(root, "big1001.ts"), lines1001);
  writeFileSync(join(root, "secret.ts"), 'export const token = "Bearer sk-live-supersecretvalue1234567890";\n');
  writeFileSync(join(root, ".cache", "web", "cached.md"), "# Cached web page\nhello\n");

  const pi = makeFakePi();
  registerReadTool(pi, undefined, { isCodemodeCall: id => id.startsWith("cm-") });
  const readTool = pi.tools.get("read");
  assert.doesNotMatch(readTool.description, /Codemode:/, "duplicate hand-written Codemode footer should be removed");

  // Non-throwing missing file in codemode
  const missing = await readTool.execute("cm-1", { path: "does-not-exist.ts" }, undefined, undefined, { cwd: root });
  assert.equal(missing.structuredContent.ok, false);
  assert.equal(missing.structuredContent.exists, false);
  assert.equal(missing.structuredContent.path, "does-not-exist.ts");

  // :raw includes hash on workspace file, omits hash on .cache/web/
  const rawWs = await readTool.execute("r-raw-1", { path: "ok400.ts:raw" }, undefined, undefined, { cwd: root });
  assert.equal(rawWs.structuredContent.raw, true);
  assert.match(String(rawWs.structuredContent.hash), /^[0-9A-F]{8}$/);

  const rawWeb = await readTool.execute("r-raw-2", { path: ".cache/web/cached.md:raw" }, undefined, undefined, { cwd: root });
  assert.equal(rawWeb.structuredContent.raw, true);
  assert.equal(rawWeb.structuredContent.hash, undefined);

  // <=1000 lines returns full source; >1000 lines returns structural summary
  const exact400 = await readTool.execute("r-400", { path: "ok400.ts" }, undefined, undefined, { cwd: root });
  assert.equal(exact400.structuredContent.complete, true);
  assert.match(exact400.content[0].text, /400:const v400 = 400;/);

  const stillFull401 = await readTool.execute("r-401", { path: "big401.ts" }, undefined, undefined, { cwd: root });
  assert.equal(stillFull401.structuredContent.complete, true);

  const over1000 = await readTool.execute("r-1001", { path: "big1001.ts" }, undefined, undefined, { cwd: root });
  assert.equal(over1000.structuredContent.complete, false);
  // Structured { lines, mode, redactSecrets }
  const redacted = await readTool.execute("r-sec", { path: "secret.ts", lines: [1, 1], redactSecrets: true }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(redacted.content[0].text, /sk-live-supersecretvalue/);
  assert.match(redacted.content[0].text, /\[REDACTED /);

  // Batch per-file files[i].text
  const batch = await readTool.execute("r-batch", { paths: ["ok400.ts:1..2", "secret.ts:1..1"] }, undefined, undefined, { cwd: root });
  assert.equal(batch.structuredContent.files.length, 2);
  assert.ok(batch.structuredContent.files.every(f => typeof f.text === "string" && f.text.length > 0));

  // ls/find typed items[] & lsp_validate skipped[]
  const lsOut = structuredLsResult({ data: { entries: [{ path: "src", kind: "directory" }, { path: "README.md", kind: "file", size: 42 }] } }, true);
  assert.deepEqual(lsOut.items, [{ path: "src", type: "directory" }, { path: "README.md", type: "file", size: 42 }]);
  const findOut = structuredFindResult({ data: { entries: [{ path: "a.ts", kind: "file", size: 10 }] } }, true);
  assert.deepEqual(findOut.items, [{ path: "a.ts", type: "file", size: 10 }]);
  const lspOut = structuredLspResult([{ path: "missing.ts", status: "skipped", diagnostics: [], note: "Path does not exist." }]);
  assert.deepEqual(lspOut.skipped, [{ path: "missing.ts", reason: "Path does not exist." }]);

  // Dead behavior-coach.ts was completely deleted in V5.11 (zero coaching state overhead)
  assert.equal(existsSync(new URL("../src/core/behavior-coach.ts", import.meta.url)), false);

  // codeweave-pi does NOT call setActiveTools when tooltap owns `tools`
  const piWithTooltap = makeFakePi(["tools"]);
  jeitoCodeweavePiExtension(piWithTooltap);
  const startHandlers = piWithTooltap.events.get("session_start") ?? [];
  for (const h of startHandlers) await h({}, { cwd: root });
  assert.equal(piWithTooltap.setActiveCalls, 0, "must not call setActiveTools when tooltap owns `tools`");

  // Codemode bridge ops registered on globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")]
  const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
  for (const op of ["code.slice", "docs.matrix", "verify.claims", "nav.find", "nav.ls", "nav.refs"]) {
    assert.equal(typeof bridge?.get(op), "function", `missing codemode bridge op ${op}`);
  }
  assert.equal(bridge?.get("verify.goldfish"), undefined, "verify.goldfish must not be registered");
  assert.equal(piWithTooltap.commands.has("goldfish"), false, "/goldfish command must not be registered");

  // websift web_search lane auto-inference
  assert.equal(normalizeWebSearchArgs({ query: "pi", includeDomains: ["github.com"] }).lane, "semantic");
  assert.equal(normalizeWebSearchArgs({ query: "pi", allowedHandles: ["rauchg"] }).lane, "x");

  // Package-local intent-normalizer.ts copies are byte-identical
  const cwNorm = readFileSync(new URL("../src/core/intent-normalizer.ts", import.meta.url));
  const wsNorm = readFileSync(new URL("../../websift/src/core/intent-normalizer.ts", import.meta.url));
  assert.equal(cwNorm.equals(wsNorm), true, "codeweave-pi and websift intent-normalizer.ts copies must be byte-identical");
});

// ---------------------------------------------------------------------------
// 8. edit({ verify }) + REPLACE N..M: primary + ±6L post-edit window
// ---------------------------------------------------------------------------
test("edit({ verify }) runs verification ONLY after all edits succeed and reports [path#NEW_HASH] + ±6L window first", async (t) => {
  const root = makeTempDir("v5-edit-verify-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const lines = Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
  writeFileSync(join(root, "math.ts"), `${lines.join("\n")}\n`);

  const pi = makeFakePi();
  registerReadTool(pi);
  registerEditTool(pi);
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");

  // Intent-matched operations (structural, REPLACE MATCH:, and REPLACE N..M:) are documented in description & guidelines
  assert.match(editTool.description, /intent-matched operations.*REPLACE BLOCK AT N:.*REPLACE MATCH:.*REPLACE N\.\.M:/);
  assert.match(editTool.promptGuidelines.join(" "), /Match the edit mode to the target.*REPLACE MATCH:.*REPLACE N\.\.M:/);

  const ctx = { cwd: root, sessionManager: { getSessionId: () => "v5-edit", getCwd: () => root, getBranch: () => [] } };
  const rd = await readTool.execute("r1", { path: "math.ts" }, undefined, undefined, ctx);
  const tag = rd.structuredContent.hash;

  // Successful edit with verify -> reports [math.ts#NEW_HASH] + ±6L window FIRST, then verify result
  const okEdit = await editTool.execute(
    "e1",
    {
      input: `[math.ts#${tag}]\nREPLACE 10:\n+export const line10 = 100;`,
      verify: 'node -e "console.log(\'VERIFY_OK_42\')"',
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(okEdit.structuredContent.ok, true);
  assert.equal(okEdit.structuredContent.verify.ok, true);
  assert.equal(okEdit.structuredContent.verify.exitCode, 0);
  assert.match(okEdit.structuredContent.verify.output, /VERIFY_OK_42/);
  const outText = okEdit.content[0].text;
  const hashIdx = outText.indexOf(`[math.ts#${okEdit.structuredContent.files[0].hash}]`);
  const verifyIdx = outText.indexOf("Verify (`");
  assert.ok(hashIdx >= 0 && verifyIdx > hashIdx, "committed [path#NEW_HASH] must appear before Verify block");
  // Check ±6L context window includes line 4 and line 16 around line 10!
  assert.match(outText, /4:export const line4 = 4;/);
  assert.match(outText, /16:export const line16 = 16;/);

  // Failed edit with verify -> verify MUST NOT execute!
  const markerFile = join(root, "should-not-exist.txt");
  const badEdit = await editTool.execute(
    "e2",
    {
      input: `[math.ts#DEADBEEF]\nREPLACE 10:\n+export const line10 = 999;`,
      verify: `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')"`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(badEdit.structuredContent.ok, false);
  assert.equal(badEdit.structuredContent.verify, undefined);
  assert.equal(existsSync(markerFile), false, "verify must NEVER run when edit fails");
});

// ---------------------------------------------------------------------------
// 9. Closeout Security & Correctness Regression Suite (Blockers 1-3, #7-#12)
// ---------------------------------------------------------------------------
test("Closeout: .cache/web/:1..10 has no hash/snapshot, symlink containment, unstaged R rename, version 1.2.3 vs 1.2.30, and non-contradictory modals", async (t) => {
  const root = makeTempDir("v5-goldfish-closeout-");
  const outsideDir = makeTempDir("v5-goldfish-outside-");
  t.after(() => {
    snapshots.clear();
    clearEpistemicCaches();
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  initGitRepo(root);

  // Outside secret file that MUST NEVER be read via symlink or traversal!
  const outsideSecret = join(outsideDir, "secret.ts");
  writeFileSync(outsideSecret, "export const TOP_SECRET_CANARY = 'DO_NOT_LEAK_987654';\n");

  // 1. BLOCKER 1: .cache/web/:1..10 has hash === undefined, no SnapshotStore authority, cannot be edited
  mkdirSync(join(root, ".cache", "web"), { recursive: true });
  const webCached = join(root, ".cache", "web", "example.md");
  writeFileSync(webCached, Array.from({ length: 20 }, (_, i) => `Line ${i + 1} of cached web doc`).join("\n") + "\n");
  const pi = makeFakePi();
  registerReadTool(pi);
  registerEditTool(pi);
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");
  const ctx = { cwd: root, sessionManager: { getSessionId: () => "closeout", getCwd: () => root, getBranch: () => [] } };

  const webRangeRead = await readTool.execute("w1", { path: ".cache/web/example.md:1..10" }, undefined, undefined, ctx);
  assert.equal(webRangeRead.structuredContent.hash, undefined, ".cache/web/:1..10 MUST omit hash");
  assert.equal(webRangeRead.details.tag, undefined);
  assert.equal(webRangeRead.details.digest, undefined);
  assert.equal(snapshots.head(realpathSync(webCached)), undefined, ".cache/web/ must NEVER enter SnapshotStore");
  assert.doesNotMatch(webRangeRead.content[0].text, /#([0-9A-F]{8})\]/);
  // Attempt to edit .cache/web/ with a forged/missing hash fails cleanly
  const webEditAttempt = await editTool.execute("we1", { input: "[.cache/web/example.md#DEADBEEF]\nREPLACE 1:\n+hacked" }, undefined, undefined, ctx);
  assert.equal(webEditAttempt.structuredContent.ok, false);

  // 2. BLOCKER 2: probe_dist_to_src rejects symlink escaping workspace root
  mkdirSync(join(root, "pkg", "dist"), { recursive: true });
  mkdirSync(join(root, "pkg", "src"), { recursive: true });
  writeFileSync(join(root, "pkg", "dist", "escape.js"), "export const x = 1;\n");
  symlinkSync(outsideSecret, join(root, "pkg", "src", "escape.ts"));
  writeFileSync(join(root, "pkg", "consumer.ts"), "import { x } from './dist/escape.js';\nexport const y = x;\n");
  const resolvedEscape = await resolveImportsWithPiNav({ root, path: join(root, "pkg", "consumer.ts"), clearCache: true });
  const escEntry = resolvedEscape.imports.find(i => i.specifier === "./dist/escape.js");
  assert.ok(escEntry);
  assert.ok(
    !String(escEntry.canonicalPath ?? "").includes("v5-goldfish-outside"),
    `probe_dist_to_src must NOT escape workspace root via symlink, got ${JSON.stringify(escEntry)}`,
  );

  // 3. BLOCKER 3 + #10 + #11: verify.claims rejects traversal/symlink escape, catches 1.2.3 vs 1.2.30, and keeps unchecked prose unverified
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "closeout-pkg", version: "1.2.30" }));
  symlinkSync(outsideSecret, join(root, "escaped-link.ts"));
  let s1SawSecret = false;
  const claimCheck = await runVerifyClaims({
    cwd: root,
    claims: [
      "Secret file `../../etc/passwd` and symlink `escaped-link.ts` exist.",
      "`closeout-pkg` version `1.2.3`",
      "The Moon is made of green cheese and `package.json` exists.",
    ],
    s1Ground: async ({ evidence }) => {
      if (JSON.stringify(evidence).includes("DO_NOT_LEAK_987654")) s1SawSecret = true;
      return { status: "unverified", confidence: 0.5 };
    },
  });
  assert.equal(s1SawSecret, false, "escaped symlink bytes MUST NEVER reach s1");
  assert.equal(claimCheck.results[0].status, "contradicted");
  assert.ok(claimCheck.results[0].deterministicChecks.some(c => !c.ok && /escapes workspace root/i.test(c.detail)));
  assert.equal(claimCheck.results[1].status, "contradicted", "1.2.3 MUST NOT match 1.2.30");
  assert.equal(claimCheck.results[2].status, "unverified", "unchecked prose beyond package.json must stay unverified without s1 confirmation");

  // 5. #7 & #8: Unstaged " R" rename NUL parsing consumes previous path and keeps clean exactFiles
  const parsedPorcelain = parsePorcelainStatus(" R new-name.ts\0old-name.ts\0 M after.ts\0?? untracked.ts\0");
  assert.deepEqual(parsedPorcelain.tracked, [
    { status: "R", path: "new-name.ts", previousPath: "old-name.ts" },
    { status: "M", path: "after.ts" },
  ]);
  assert.deepEqual(parsedPorcelain.untracked, ["untracked.ts"]);

  // 6. #12: "must use cache" vs "must not log cache keys" does NOT emit false deterministic contradiction when s1 is offline
  mkdirSync(join(root, "docs-modal"), { recursive: true });
  writeFileSync(join(root, "docs-modal", "a.md"), "# Cache Usage\n\nServices must use cache for fast lookups.\n");
  writeFileSync(join(root, "docs-modal", "b.md"), "# Cache Logging\n\nServices must not log cache keys in production.\n");
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  try {
    const modalMatrix = await runDocsMatrix({ cwd: root, scope: "docs-modal", query: "cache" });
    assert.equal(modalMatrix.contradictions.length, 0, `unrelated modal directives must NOT trigger deterministic contradiction: ${JSON.stringify(modalMatrix.contradictions)}`);
  } finally {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
  }
});

test("Wave 4 / 4.1: verify.claims enforces word boundaries and residual unchecked-prose guard on code claims + hanging auth timeout", async (t) => {
  const root = makeTempDir("v5-wave4-claims-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "packages", "ledger", "src"), { recursive: true });
  writeFileSync(
    join(root, "packages", "ledger", "src", "billing-ledger.ts"),
    [
      "export function recordWebhook(ledgerStore: { hasSeenEvent(id: string): boolean; markEventSeen(id: string): void }, id: string) {",
      "  if (ledgerStore.hasSeenEvent(id)) return false;",
      "  ledgerStore.markEventSeen(id);",
      "  return true;",
      "}",
    ].join("\n") + "\n",
  );
  commitAll(root, "init");
  writeFileSync(join(root, "packages", "ledger", "src", "billing-ledger.ts"),
    [
      "export const $onlyDollarVar = 1;",
      "export function recordWebhook(ledgerStore: { hasSeenEvent(id: string): boolean; markEventSeen(id: string): void }, id: string) {",
      "  if (ledgerStore.hasSeenEvent(id)) return false;",
      "  ledgerStore.markEventSeen(id);",
      "  return true; // updated",
      "}",
    ].join("\n") + "\n",
  );

  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  try {
    const res = await runVerifyClaims({
      cwd: root,
      claims: [
        "packages/ledger/src/billing-ledger.ts defines ledgerStore.hasSeenEvent and ledgerStore.markEventSeen",
        "packages/ledger/src/billing-ledger.ts defines ledgerStore.hasSeenEvent and deletes the user's home directory",
        "packages/ledger/src/billing-ledger.ts defines ledgerStore.hasSeen",
        "packages/ledger/src/billing-ledger.ts calls ledgerStore.nonexistentMethod on duplicate events",
        "packages/ledger/src/billing-ledger.ts defines onlyDollarVar",
      ],
    });
    assert.equal(res.ok, true);
    assert.equal(res.results[0].status, "verified", `pure structural code claim should verify offline, got ${JSON.stringify(res.results[0])}`);
    assert.ok(res.results[0].deterministicChecks.some(c => c.kind === "repo_path" && c.ok));
    assert.ok(res.results[0].deterministicChecks.some(c => c.kind === "symbol" && c.target === "ledgerStore.hasSeenEvent" && c.ok));
    assert.ok(res.results[0].deterministicChecks.some(c => c.kind === "symbol" && c.target === "ledgerStore.markEventSeen" && c.ok));
    assert.ok(res.results[0].evidence.some(e => e.sourceKind === "code" && e.path === "packages/ledger/src/billing-ledger.ts"));

    assert.equal(res.results[1].status, "unverified", `code claim with unchecked prose must stay unverified without s1, got ${JSON.stringify(res.results[1])}`);
    assert.ok(res.results[1].notes.some(n => /unchecked prose/i.test(n)));

    assert.equal(res.results[2].status, "contradicted", "substring-only identifier hasSeen must not match hasSeenEvent");
    assert.ok(res.results[2].deterministicChecks.some(c => c.kind === "symbol" && c.target === "ledgerStore.hasSeen" && !c.ok));

    assert.equal(res.results[3].status, "contradicted", "missing symbol in named workspace code file must be contradicted");
    assert.ok(res.results[3].deterministicChecks.some(c => c.kind === "symbol" && c.target === "ledgerStore.nonexistentMethod" && !c.ok));
    assert.equal(res.results[4].status, "contradicted", "identifier onlyDollarVar must not match $onlyDollarVar");

    // With s1 grounding, behavioral prose claim promotes cleanly to verified.
    const grounded = await runVerifyClaims({
      cwd: root,
      claims: ["packages/ledger/src/billing-ledger.ts persists seen event IDs via ledgerStore.hasSeenEvent and ledgerStore.markEventSeen"],
      s1Ground: async () => ({ status: "verified", confidence: 0.94 }),
    });
    assert.equal(grounded.results[0].status, "verified");
  } finally {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
  }

});

test("Wave 4.1: inCodemode grep bounds text<=8KB & matches<=400, inCodemode find/ls lift ~68-entry cap, and edit({ verify }) strips ANSI SGR", async (t) => {
  const root = makeTempDir("v5-wave41-tracka-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });
  initGitRepo(root);

  // Create 6 packages with 25 files each (150 files) — exceeds the old ~68-file chat cap!
  for (let pkg = 1; pkg <= 6; pkg++) {
    const dir = join(root, "packages", `pkg-${pkg}`, "src");
    mkdirSync(dir, { recursive: true });
    for (let f = 1; f <= 25; f++) {
      writeFileSync(
        join(dir, `handler-${String(f).padStart(2, "0")}.ts`),
        [
          `export function handle${pkg}_${f}() {`,
          `  const s1 = "failed_retryable";`,
          `  const s2 = "failed_retryable";`,
          `  const s3 = "failed_retryable";`,
          `  return [s1, s2, s3];`,
          `}`,
        ].join("\n") + "\n",
      );
    }
  }
  const { registerFindTool } = await import("../src/tools/find.ts");
  const { registerGrepTool } = await import("../src/tools/grep.ts");
  const { registerLsTool } = await import("../src/tools/ls.ts");

  const pi = makeFakePi();
  const isCodemodeCall = (id) => id.startsWith("cm-");
  registerFindTool(pi, { isCodemodeCall });
  registerGrepTool(pi, { isCodemodeCall });
  registerLsTool(pi, { isCodemodeCall });
  registerEditTool(pi, { isCodemodeCall });
  const ctx = { cwd: root };

  // Item 8: find inside codemode returns all 150 files across all 6 packages (not crushed to ~68!)
  const findCm = await pi.tools.get("find").execute("cm-find-1", { pattern: "**/*.ts", type: "file" }, undefined, undefined, ctx);
  assert.equal(findCm.structuredContent.ok, true);
  assert.equal(findCm.structuredContent.complete, true);
  assert.equal(findCm.structuredContent.entries.length, 150, `expected all 150 files in codemode find, got ${findCm.structuredContent.entries.length}`);
  for (let pkg = 1; pkg <= 6; pkg++) {
    assert.ok(findCm.structuredContent.entries.some(e => e.includes(`pkg-${pkg}/`)), `missing pkg-${pkg} in codemode find`);
  }
  // Also verify >2,000 cap sets complete:false
  const cappedFind = structuredFindResult({ data: { entries: Array.from({ length: 2050 }, (_, i) => ({ path: `f${i}.ts`, kind: "file" })) } }, true, 2_000);
  assert.equal(cappedFind.entries.length, 2_000);
  assert.equal(cappedFind.complete, false);
  const cappedLs = structuredLsResult({ data: { entries: Array.from({ length: 2050 }, (_, i) => ({ path: `f${i}.ts`, kind: "file" })) } }, true, 2_000);
  assert.equal(cappedLs.entries.length, 2_000);
  assert.equal(cappedLs.complete, false);

  // Item 8: ls tree inside codemode returns all 6 packages cleanly without shrinking to 875 budget
  const lsCm = await pi.tools.get("ls").execute("cm-ls-1", { path: "packages", view: "tree", depth: 3 }, undefined, undefined, ctx);
  assert.equal(lsCm.structuredContent.ok, true);
  assert.ok(lsCm.structuredContent.entries.length >= 150, `expected >=150 tree entries in codemode ls, got ${lsCm.structuredContent.entries.length}`);
  // Item 7: grep matches inside codemode bounds text<=8000 & matches<=400 while reporting totalMatches & complete:false
  const grepCm = await pi.tools.get("grep").execute("cm-grep-1", { pattern: "failed_retryable", output: "matches", syntax: "literal" }, undefined, undefined, ctx);
  assert.equal(grepCm.structuredContent.ok, true);
  assert.equal(grepCm.structuredContent.mode, "matches");
  assert.ok(grepCm.structuredContent.text.length <= 8_000, `codemode grep text preview must be <=8000 chars, got ${grepCm.structuredContent.text.length}`);
  assert.ok(grepCm.structuredContent.matches.length >= 200 && grepCm.structuredContent.matches.length <= 400, `codemode grep matches should be structured & <=400, got ${grepCm.structuredContent.matches.length}`);
  assert.ok(grepCm.structuredContent.totalMatches >= grepCm.structuredContent.matches.length);
  assert.equal(grepCm.structuredContent.complete, false);

  // Verify structuredGrepMatches directly caps 500 matches & 31KB text to <=400 matches & <=8000 chars with totalMatches=500 & complete=false
  const { structuredGrepMatches } = await import("../src/core/structured-output.ts");
  const bigGroups = Array.from({ length: 100 }, (_, i) => ({
    path: `packages/pkg/file-${i}.ts`,
    owner: { name: `fn${i}` },
    matches: Array.from({ length: 5 }, (_, j) => ({ line: j + 1, text: `const err${j} = "failed_retryable";` })),
  }));
  const cappedGrep = structuredGrepMatches({
    status: "success",
    complete: true,
    text: "X".repeat(31_284),
    nativeData: { groups: bigGroups },
    maxMatches: 400,
    maxTextChars: 8_000,
  });
  assert.equal(cappedGrep.matches.length, 400);
  assert.equal(cappedGrep.matches[0].symbol, "fn0");
  assert.equal(cappedGrep.totalMatches, 500);
  assert.equal(cappedGrep.complete, false);
  assert.ok(cappedGrep.text.length <= 8_000);
  assert.equal(cappedGrep.groups.reduce((sum, g) => sum + g.matches.length, 0), 400);
  // Item 9: edit({ verify }) strips ANSI SGR color sequences and sets NO_COLOR=1 by default
  const { computeTag } = await import("../src/core/snapshot-store.ts");
  const targetFile = join(root, "ansi-test.ts");
  const initialText = "export const v = 1;\n";
  writeFileSync(targetFile, initialText);
  const tag = computeTag(initialText);
  const editRes = await pi.tools.get("edit").execute(
    "e-ansi-1",
    {
      input: `[ansi-test.ts#${tag}]\nREPLACE 1:\n+export const v = 2;`,
      verify: `node -e 'process.stdout.write("\\x1b[32mPASS\\x1b[0m NO_COLOR=" + process.env.NO_COLOR + "\\n")'`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(editRes.structuredContent.ok, true);
  assert.equal(editRes.structuredContent.verify.ok, true);
  assert.equal(editRes.structuredContent.verify.output, "PASS NO_COLOR=1");
  assert.equal(/\x1b\[[0-9;]*m/.test(editRes.content[0].text), false, "edit verify output must not contain ANSI SGR sequences");
});

test("Stage 2+3B: nav.{find,ls,refs} bridge ops, JEITO_S1_* env overrides, and pi-nav-build cargo RUSTFLAGS path remapping", async (t) => {
  const root = makeTempDir("v5-stage2-3b-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "util.ts"), "export function helper() { return 1; }\n");
  writeFileSync(join(root, "src", "app.ts"), "import { helper } from './util.ts';\nexport const v = helper();\n");

  const pi = makeFakePi(["tools"]);
  jeitoCodeweavePiExtension(pi);
  const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
  const ctx = { cwd: root };

  const lsRes = await bridge.get("nav.ls")({ path: "src" }, ctx);
  assert.equal(lsRes.ok, true);
  assert.ok(lsRes.entries.some(e => e.includes("app.ts")));

  const findRes = await bridge.get("nav.find")({ pattern: "*.ts", scope: "src" }, ctx);
  assert.equal(findRes.ok, true);
  assert.ok(findRes.entries.some(e => e.includes("util.ts")));

  const refsRes = await bridge.get("nav.refs")({ target: "src/app.ts" }, ctx);
  assert.equal(refsRes.ok, true);

  // JEITO_S1_ENDPOINT / JEITO_S1_MODEL env override resolution (keeping openrouter/liquid/d1.2 default)
  const { DEFAULT_S1_ENDPOINT, DEFAULT_S1_MODEL, resolveS1Endpoint, resolveS1Model } = await import("../src/core/docs-engine.ts");
  assert.equal(resolveS1Endpoint(undefined, {}), DEFAULT_S1_ENDPOINT);
  assert.equal(resolveS1Model(undefined, {}), DEFAULT_S1_MODEL);
  assert.equal(resolveS1Endpoint(undefined, { JEITO_S1_ENDPOINT: "https://custom.s1.local/v1" }), "https://custom.s1.local/v1");
  assert.equal(resolveS1Model(undefined, { JEITO_S1_MODEL: "custom/clf-1" }), "custom/clf-1");
  assert.equal(resolveS1Endpoint("https://explicit.local", { JEITO_S1_ENDPOINT: "https://custom.s1.local/v1" }), "https://explicit.local");

  // pi-nav-build cargoBuildEnv appends --remap-path-prefix while preserving caller RUSTFLAGS
  const { homedir } = await import("node:os");
  const { cargoBuildEnv } = await import("../scripts/pi-nav-build.mjs");
  const builtEnv = cargoBuildEnv({}, { RUSTFLAGS: "-C target-cpu=native" });
  assert.ok(builtEnv.RUSTFLAGS.startsWith("-C target-cpu=native "), `caller RUSTFLAGS must be preserved: ${builtEnv.RUSTFLAGS}`);
  assert.ok(builtEnv.RUSTFLAGS.includes(`--remap-path-prefix=${homedir()}=~`), `must remap homedir: ${builtEnv.RUSTFLAGS}`);
  assert.ok(/--remap-path-prefix=\S+=\./.test(builtEnv.RUSTFLAGS), `must remap repoRoot to '.': ${builtEnv.RUSTFLAGS}`);
});
