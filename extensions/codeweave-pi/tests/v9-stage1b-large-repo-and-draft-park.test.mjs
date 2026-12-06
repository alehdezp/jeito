import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { registerGrepTool } from "../src/tools/grep.ts";
import { registerFindTool } from "../src/tools/find.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { condenseMatchesTextToTokenBudget } from "../src/core/grep-role-buckets.ts";
import { buildProjectMap, buildRepoPulseCard, discoverWorkspaceLibsHintFast, hasInstalledWorktreeDepsFast } from "../src/core/frozen-project-map.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { MAX_PARKED_DRAFTS_PER_SESSION, parkedPatchStore } from "../src/core/parked-patch-store.ts";
import { parseGitDiffChangedLineRanges, validateLspPaths } from "../src/core/lsp-validation.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
}

function makeRegistry() {
  const tools = new Map();
  const pi = { registerTool(t) { tools.set(t.name, t); } };
  registerGrepTool(pi);
  registerFindTool(pi);
  registerReadTool(pi);
  registerEditTool(pi);
  registerLspValidateTool(pi);
  return tools;
}

function makeCtx(cwd, sessionId = `sess-${Date.now()}-${Math.random().toString(36).slice(2)}`) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
}

// ============================================================================
// 1. Adaptive `grep` Condensing (Zero Hard-Empty 4,000-Token Refusals)
// ============================================================================
test("1a. dense multi-file grep adaptively condenses within 4,000 tokens with working cursor (never 0-hit ceiling error)", async (t) => {
  const root = makeTempDir("v9-s1b-grep-dense-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src", "views"), { recursive: true });
  for (let i = 0; i < 36; i++) {
    const lines = [
      `export function ViewComponent${i}(props: { id: string; label: string }) {`,
      `  const onKeyDown = (event: KeyboardEvent) => {`,
      `    if (event.key === "Escape" || event.key === "Enter" || event.key === "ArrowDown") {`,
      `      console.log("keydown handler in view ${i}", props.id, props.label, event.key);`,
      `    }`,
      `  };`,
      `  const onKeyUp = (e: KeyboardEvent) => { if (e.key === "Tab") return props.id; };`,
      `  window.addEventListener("keydown", onKeyDown);`,
      `  window.addEventListener("keydown", (event: KeyboardEvent) => { if (event.key === "0") return; });`,
      `  return { onKeyDown, onKeyUp };`,
      `}`,
    ];
    writeFileSync(join(root, "src", "views", `View${String(i).padStart(2, "0")}.tsx`), lines.join("\n") + "\n");
  }

  const tools = makeRegistry();
  const ctx = makeCtx(root, "v9-s1b-dense");
  const res = await tools.get("grep").execute("g-dense", {
    pattern: "keydown|e\\.key|event\\.key",
    paths: ["src/views"],
  }, undefined, undefined, ctx);

  const text = res.content[0].text;
  assert.notEqual(res.details?.envelope?.status, "error", `must never fail with 0-hit ceiling error: ${text.slice(0, 400)}`);
  assert.doesNotMatch(text, /Matches output incomplete/);
  assert.ok(referenceTokenCount(text) <= 4_000, `reply must stay <= 4,000 tokens (got ${referenceTokenCount(text)})`);
  assert.ok(res.structuredContent?.ok === true, "structuredContent.ok must be true");
  assert.ok(Array.isArray(res.structuredContent?.matches) && res.structuredContent.matches.length > 0, "structured matches preserved");
  assert.ok(res.structuredContent?.cursor, "dense multi-file result should provide continuation cursor");

  const page2 = await tools.get("grep").execute("g-dense-p2", {
    cursor: res.structuredContent.cursor,
  }, undefined, undefined, ctx);
  assert.equal(page2.structuredContent?.ok, true, "continuation cursor must succeed");
  assert.ok(referenceTokenCount(page2.content[0].text) <= 4_000, "page 2 must stay <= 4,000 tokens");
});

test("1b. condenseMatchesTextToTokenBudget condenses dense 2-file match page cleanly within tight token budget", () => {
  const fileBlocks = [];
  for (let f = 0; f < 2; f++) {
    const rows = [`### [src/big${f}.ts#A1B2C3D4] (400L) · 60 matches`];
    for (let l = 1; l <= 60; l++) {
      rows.push(`${l * 3}:   const handler_${f}_${l} = (event: KeyboardEvent) => event.key === "Enter" ? handleKeyDown(event, ${l}) : null;`);
    }
    fileBlocks.push(rows.join("\n"));
  }
  const rawText = [
    '# Search: "event\\.key" · [EXHAUSTIVE] · Resolved: regex',
    "",
    ...fileBlocks,
    "",
    "Coverage: complete · 120 occurrences",
  ].join("\n\n");

  const condensed = condenseMatchesTextToTokenBudget({
    text: rawText,
    query: "event\\.key",
    sourceRoot: "/tmp/fake",
    fileMeta: new Map(),
    isNativeComplete: true,
    maxTokens: 600,
    countTokens: referenceTokenCount,
  });
  assert.ok(condensed, "must return condensed result");
  assert.ok(referenceTokenCount(condensed.text) <= 600, `condensed text must fit <= 600 tokens (got ${referenceTokenCount(condensed.text)})`);
  assert.ok(condensed.bucketCursor?.startsWith("grep-bucket-"), "must attach working bucket cursor");
  assert.match(condensed.text, /more match/);
});

// ============================================================================
// 2. Non-Recursive `dir/*.{ts,tsx}` Glob Scoping vs Bare `*.tsx`
// ============================================================================
test("2. non-recursive dir/*.{ts,tsx} matches ONLY direct children while bare *.tsx and dir/**/*.{ts,tsx} match recursively", async (t) => {
  const root = makeTempDir("v9-s1b-glob-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "frontend/src/workbench/views"), { recursive: true });
  mkdirSync(join(root, "frontend/src/workbench/shelf/arc"), { recursive: true });

  writeFileSync(join(root, "frontend/src/workbench/OptionSwitcher.tsx"), "export const STAGE1B_GLOB_MARKER = 1;\n");
  writeFileSync(join(root, "frontend/src/workbench/studioUrl.ts"), "export const STAGE1B_GLOB_MARKER = 2;\n");
  writeFileSync(join(root, "frontend/src/workbench/views/CalmHome.tsx"), "export const STAGE1B_GLOB_MARKER = 3;\n");
  writeFileSync(join(root, "frontend/src/workbench/shelf/arc/Nested.tsx"), "export const STAGE1B_GLOB_MARKER = 4;\n");

  const tools = makeRegistry();
  const ctx = makeCtx(root, "v9-s1b-glob");

  // Non-recursive path glob: ONLY direct children of frontend/src/workbench/
  const direct = await tools.get("grep").execute("g-direct", {
    pattern: "STAGE1B_GLOB_MARKER",
    glob: "frontend/src/workbench/*.{ts,tsx}",
  }, undefined, undefined, ctx);
  const directPaths = [...new Set((direct.structuredContent?.groups ?? []).map(g => g.path))].sort();
  assert.deepEqual(directPaths, [
    "frontend/src/workbench/OptionSwitcher.tsx",
    "frontend/src/workbench/studioUrl.ts",
  ], `non-recursive glob must exclude views/ and shelf/: got ${JSON.stringify(directPaths)}`);

  // Bare filename glob: recursive anywhere in tree
  const bare = await tools.get("grep").execute("g-bare", {
    pattern: "STAGE1B_GLOB_MARKER",
    glob: "*.tsx",
  }, undefined, undefined, ctx);
  const barePaths = [...new Set((bare.structuredContent?.groups ?? []).map(g => g.path))].sort();
  assert.deepEqual(barePaths, [
    "frontend/src/workbench/OptionSwitcher.tsx",
    "frontend/src/workbench/shelf/arc/Nested.tsx",
    "frontend/src/workbench/views/CalmHome.tsx",
  ], `bare *.tsx must remain recursive: got ${JSON.stringify(barePaths)}`);

  // Explicit recursive glob: matches direct + nested
  const rec = await tools.get("grep").execute("g-rec", {
    pattern: "STAGE1B_GLOB_MARKER",
    glob: "frontend/src/workbench/**/*.{ts,tsx}",
  }, undefined, undefined, ctx);
  const recPaths = [...new Set((rec.structuredContent?.groups ?? []).map(g => g.path))].sort();
  assert.equal(recPaths.length, 4, `recursive **/*.{ts,tsx} must match all 4 files: got ${JSON.stringify(recPaths)}`);

  // `find` honors the exact same non-recursive path glob contract
  const foundDirect = await tools.get("find").execute("f-direct", {
    pattern: "frontend/src/workbench/*.{ts,tsx}",
    type: "file",
  }, undefined, undefined, ctx);
  const foundDirectPaths = [...(foundDirect.structuredContent?.entries ?? [])].sort();
  assert.deepEqual(foundDirectPaths, [
    "frontend/src/workbench/OptionSwitcher.tsx",
    "frontend/src/workbench/studioUrl.ts",
  ], `find non-recursive path glob must match only direct children: got ${JSON.stringify(foundDirectPaths)}`);
});

// ============================================================================
// 3. `read` `.js`/`.mjs`/`.cjs` Re-Export Stub Unwrap Prefers Runtime JS
// ============================================================================
test("3. read on .js/.mjs re-export stubs prefers runtime .js sibling over .d.ts while .d.ts still prefers .d.ts", async (t) => {
  const root = makeTempDir("v9-s1b-reexport-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "node_modules/nuqs/dist/adapters/react-router"), { recursive: true });

  writeFileSync(
    join(root, "node_modules/nuqs/dist/adapters/react-router/v8.js"),
    '"use client";\nimport { NuqsAdapter } from "./v7.js";\nexport { NuqsAdapter };\n',
  );
  writeFileSync(
    join(root, "node_modules/nuqs/dist/adapters/react-router/v7.js"),
    'export function NuqsAdapter() { window.history.replaceState(null, "", "?ok=1"); return null; }\n',
  );
  writeFileSync(
    join(root, "node_modules/nuqs/dist/adapters/react-router/v7.d.ts"),
    "export declare const NuqsAdapter: () => unknown;\n",
  );
  writeFileSync(
    join(root, "node_modules/nuqs/dist/adapters/react-router/v8.d.ts"),
    'export { NuqsAdapter } from "./v7.js";\n',
  );

  const tools = makeRegistry();
  const ctx = makeCtx(root, "v9-s1b-reexport");

  const jsRes = await tools.get("read").execute("r-js", {
    path: "node_modules/nuqs/dist/adapters/react-router/v8.js",
  }, undefined, undefined, ctx);
  assert.match(jsRes.content[0].text, /\[Auto-unwrapped re-export stub -> node_modules\/nuqs\/dist\/adapters\/react-router\/v7\.js\]/);
  assert.match(jsRes.content[0].text, /window\.history\.replaceState/);

  const dtsRes = await tools.get("read").execute("r-dts", {
    path: "node_modules/nuqs/dist/adapters/react-router/v8.d.ts",
  }, undefined, undefined, ctx);
  assert.match(dtsRes.content[0].text, /\[Auto-unwrapped re-export stub -> node_modules\/nuqs\/dist\/adapters\/react-router\/v7\.d\.ts\]/);
  assert.match(dtsRes.content[0].text, /declare const NuqsAdapter/);
});

// ============================================================================
// 4. Monorepo Worktree `node_modules` Fix + Turn-1 `ws.*` Hint in `Project Map`
// ============================================================================
test("4. monorepo worktree suppresses false node_modules: missing alarm and surfaces ws.* libs in Turn-1 Project Map", (t) => {
  const baseRepo = makeTempDir("v9-s1b-mono-main-");
  const wtParent = makeTempDir("v9-s1b-mono-wt-");
  const fakeHome = makeTempDir("v9-s1b-home-");
  const wtDir = join(wtParent, "wt-feature");
  t.after(() => {
    rmSync(baseRepo, { recursive: true, force: true });
    rmSync(wtParent, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });

  initGitRepo(baseRepo);
  writeFileSync(join(baseRepo, "package.json"), JSON.stringify({ name: "mono-root", private: true }) + "\n");
  mkdirSync(join(baseRepo, "frontend"), { recursive: true });
  writeFileSync(join(baseRepo, "frontend", "package.json"), JSON.stringify({ name: "frontend" }) + "\n");
  mkdirSync(join(baseRepo, "lib"), { recursive: true });
  writeFileSync(
    join(baseRepo, "lib", "gmail.ts"),
    "export async function fetchMail(limit = 10) { return limit; }\nexport function parseThread(id: string) { return id; }\n",
  );
  mkdirSync(join(baseRepo, "scripts"), { recursive: true });
  writeFileSync(
    join(baseRepo, "scripts", "unsafeCli.mjs"),
    "#!/usr/bin/env node\nexport function run() {}\nprocess.exit(0);\n",
  );
  execFileSync("git", ["add", "."], { cwd: baseRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: baseRepo });
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/mono", wtDir], { cwd: baseRepo });

  // Before installing frontend/node_modules, standalone missing deps still warns
  assert.equal(hasInstalledWorktreeDepsFast(wtDir), false);
  const beforeMap = buildProjectMap(wtDir, { sessionId: "mono-before", homeDir: fakeHome });
  assert.match(beforeMap.mapText, /worktree node_modules: missing/);

  // Once frontend/node_modules exists (monorepo layout), warning disappears!
  mkdirSync(join(wtDir, "frontend", "node_modules"), { recursive: true });
  assert.equal(hasInstalledWorktreeDepsFast(wtDir), true);

  // Also plant a saved project tool under ~/.pi/navigation/projects/<slug>-<hash>/tools/
  const commonGitDir = realpathSync(join(baseRepo, ".git"));
  const repoSlug = basename(baseRepo).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const hash12 = createHash("sha256").update(commonGitDir).digest("hex").slice(0, 12);
  const savedToolsDir = join(fakeHome, ".pi", "navigation", "projects", `${repoSlug}-${hash12}`, "tools");
  mkdirSync(savedToolsDir, { recursive: true });
  writeFileSync(join(savedToolsDir, "audit.ts"), "export function runAudit(scope: string) { return scope; }\n");

  const afterMap = buildProjectMap(wtDir, { sessionId: "mono-after", homeDir: fakeHome });
  assert.ok(afterMap, "Project Map should build cleanly");
  assert.doesNotMatch(afterMap.mapText, /worktree node_modules: missing/, `monorepo must not emit false alarm: ${afterMap.mapText}`);
  assert.match(afterMap.mapText, /\[Workspace libs: [^\]]*ws\.audit\(runAudit\)[^\]]*ws\.gmail\(fetchMail, parseThread\)\]/, afterMap.mapText);
  assert.doesNotMatch(afterMap.mapText, /ws\.unsafeCli/, "unguarded CLI script with shebang+process.exit must be skipped from ws.*");

  const pulse = buildRepoPulseCard(wtDir, { homeDir: fakeHome });
  assert.ok(pulse);
  assert.doesNotMatch(pulse.text, /worktree node_modules: missing/);

  const hint = discoverWorkspaceLibsHintFast(wtDir, wtDir, fakeHome);
  assert.match(hint ?? "", /ws\.audit\(runAudit\)/);
  assert.match(hint ?? "", /ws\.gmail\(fetchMail, parseThread\)/);
});

// ============================================================================
// 5. Auto-Parked `patch_draft_N` on Partial Multi-File `edit` Refusal
// ============================================================================
test("5a. partial multi-file edit parks valid sections as patch_draft_1 with 0 disk writes, then RESUME commits all files atomically", async (t) => {
  const root = makeTempDir("v9-s1b-park-");
  const sessionId = `park-sess-${Date.now()}`;
  t.after(() => {
    parkedPatchStore.clear(sessionId);
    rmSync(root, { recursive: true, force: true });
  });

  const aPath = join(root, "a.ts");
  const bPath = join(root, "b.ts");
  const cPath = join(root, "c.ts");
  const dPath = join(root, "d.ts");
  const aOrig = "export const a = 1;\n";
  const bOrig = "export const b = 2;\n";
  const cOrig = "export function broken(x: number) {\n  return x + 1;\n}\n";
  const dOrig = "export const d = 4;\n";
  writeFileSync(aPath, aOrig);
  writeFileSync(bPath, bOrig);
  writeFileSync(cPath, cOrig);
  writeFileSync(dPath, dOrig);

  // Record snapshot authority for all 4 files
  for (const [p, txt] of [[aPath, aOrig], [bPath, bOrig], [cPath, cOrig], [dPath, dOrig]]) {
    snapshots.record(p, txt, [1, 2, 3]);
  }
  const hA = computeTag(aOrig);
  const hB = computeTag(bOrig);
  const hC = computeTag(cOrig);
  const hD = computeTag(dOrig);

  // 4-file batch where c.ts has a Tree-sitter syntax error while a.ts, b.ts, d.ts are valid!
  const firstRes = await applyPatch({
    cwd: root,
    sessionId,
    patch: [
      `[a.ts#${hA}]`,
      "REPLACE 1:",
      "+export const a = 10;",
      "",
      `[b.ts#${hB}]`,
      "REPLACE 1:",
      "+export const b = 20;",
      "",
      `[c.ts#${hC}]`,
      "REPLACE 2:",
      "+  return x + ((;",
      "",
      `[d.ts#${hD}]`,
      "REPLACE 1:",
      "+export const d = 40;",
    ].join("\n"),
  });

  assert.equal(firstRes.details.status, "error");
  assert.equal(firstRes.details.changedPaths.length, 0, "0 files must touch disk on atomic abort");
  assert.equal(readFileSync(aPath, "utf8"), aOrig, "a.ts untouched on disk");
  assert.equal(readFileSync(bPath, "utf8"), bOrig, "b.ts untouched on disk");
  assert.equal(readFileSync(cPath, "utf8"), cOrig, "c.ts untouched on disk");
  assert.equal(readFileSync(dPath, "utf8"), dOrig, "d.ts untouched on disk");

  assert.equal(firstRes.details.parkedDraftId, "patch_draft_1");
  assert.equal(firstRes.details.parkedCount, 3);
  assert.match(firstRes.text, /\[0 files written · 3\/4 valid sections parked as patch_draft_1 — retry passing ONLY the fixed section\(s\) prefixed with RESUME patch_draft_1/);

  // Retry passing ONLY RESUME patch_draft_1 + fixed c.ts!
  const resumeRes = await applyPatch({
    cwd: root,
    sessionId,
    patch: [
      "RESUME patch_draft_1",
      `[c.ts#${hC}]`,
      "REPLACE 2:",
      "+  return x + 100;",
    ].join("\n"),
  });

  assert.equal(resumeRes.details.status, "success", resumeRes.text);
  assert.equal(resumeRes.details.resumedDraftId, "patch_draft_1");
  assert.match(resumeRes.text, /\[Resumed patch_draft_1 · 3 parked \+ 1 updated section\(s\) committed\]/);
  assert.equal(readFileSync(aPath, "utf8"), "export const a = 10;\n");
  assert.equal(readFileSync(bPath, "utf8"), "export const b = 20;\n");
  assert.equal(readFileSync(cPath, "utf8"), "export function broken(x: number) {\n  return x + 100;\n}\n");
  assert.equal(readFileSync(dPath, "utf8"), "export const d = 40;\n");
  assert.equal(parkedPatchStore.get(sessionId, "patch_draft_1"), undefined, "consumed draft must be deleted");
});

test("5b. [patch_draft_N] bracket header + DROP <path> + stale-hash drift check + 16-draft session LRU cap", async (t) => {
  const root = makeTempDir("v9-s1b-park-drop-");
  const sessionId = `park-drop-${Date.now()}`;
  t.after(() => {
    parkedPatchStore.clear(sessionId);
    rmSync(root, { recursive: true, force: true });
  });

  const xPath = join(root, "x.ts");
  const yPath = join(root, "y.ts");
  const zPath = join(root, "z.ts");
  writeFileSync(xPath, "export const x = 1;\n");
  writeFileSync(yPath, "export const y = 2;\n");
  writeFileSync(zPath, "export const z = 3;\n");
  const hX = computeTag("export const x = 1;\n");
  const hY = computeTag("export const y = 2;\n");

  // z.ts fails preflight with stale hash while x.ts and y.ts validate cleanly
  const fail1 = await applyPatch({
    cwd: root,
    sessionId,
    patch: [
      `[x.ts#${hX}]`,
      "REPLACE 1:",
      "+export const x = 11;",
      "",
      `[y.ts#${hY}]`,
      "REPLACE 1:",
      "+export const y = 22;",
      "",
      `[z.ts#DEADBEEF]`,
      "REPLACE 1:",
      "+export const z = 33;",
    ].join("\n"),
  });
  assert.equal(fail1.details.parkedDraftId, "patch_draft_1");
  assert.equal(readFileSync(xPath, "utf8"), "export const x = 1;\n");

  // Drift x.ts on disk -> RESUME must refuse cleanly with stale hash (never blindly overwrite!)
  writeFileSync(xPath, "export const x = 999;\n");
  const drifted = await applyPatch({
    cwd: root,
    sessionId,
    patch: [
      "[patch_draft_1]",
      "DROP y.ts",
    ].join("\n"),
  });
  assert.equal(drifted.details.status, "error");
  assert.equal(readFileSync(xPath, "utf8"), "export const x = 999;\n");

  // Restore x.ts, then resume with [patch_draft_1] + DROP y.ts -> commits ONLY x.ts!
  writeFileSync(xPath, "export const x = 1;\n");
  const resDrop = await applyPatch({
    cwd: root,
    sessionId,
    patch: [
      "[patch_draft_1]",
      "DROP y.ts",
    ].join("\n"),
  });
  assert.equal(resDrop.details.status, "success", resDrop.text);
  assert.equal(readFileSync(xPath, "utf8"), "export const x = 11;\n");
  assert.equal(readFileSync(yPath, "utf8"), "export const y = 2;\n", "DROP y.ts must skip y.ts");

  // Verify 16-draft per-session LRU eviction cap
  const lruSession = `park-lru-${Date.now()}`;
  t.after(() => parkedPatchStore.clear(lruSession));
  for (let i = 0; i < MAX_PARKED_DRAFTS_PER_SESSION + 2; i++) {
    parkedPatchStore.park({
      sessionId: lruSession,
      cwd: root,
      totalSections: 2,
      failedPaths: ["bad.ts"],
      files: [{
        canonicalPath: xPath,
        absolutePath: xPath,
        display: "x.ts",
        operation: "edit",
        beforeHash: hX,
        beforeDigest: "0".repeat(64),
        afterNormalized: `export const x = ${i};\n`,
        rawSectionText: `[x.ts#${hX}]\nREPLACE 1:\n+export const x = ${i};`,
      }],
    });
  }
  assert.equal(parkedPatchStore.list(lruSession).length, MAX_PARKED_DRAFTS_PER_SESSION);
  assert.equal(parkedPatchStore.get(lruSession, "patch_draft_1"), undefined, "oldest draft evicted");
  assert.equal(parkedPatchStore.get(lruSession, "patch_draft_2"), undefined, "second oldest draft evicted");
  assert.ok(parkedPatchStore.get(lruSession, `patch_draft_${MAX_PARKED_DRAFTS_PER_SESSION + 2}`), "newest draft retained");
});

// ============================================================================
// 6. Diff-Intersected `lsp_validate({ changedOnly: true })`
// ============================================================================
test("6a. parseGitDiffChangedLineRanges expands hunks by ±2 context lines and merges adjacent ranges", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,0 +11,2 @@",
    "+const x = 1;",
    "+const y = 2;",
    "@@ -14,1 +16,0 @@",
    "-const deleted = true;",
    "@@ -40,1 +41,1 @@",
    "-const oldVal = 1;",
    "+const newVal = 2;",
  ].join("\n");
  const ranges = parseGitDiffChangedLineRanges(diff, 2);
  assert.deepEqual(ranges.get("src/a.ts"), [
    { start: 9, end: 18 },
    { start: 39, end: 43 },
  ]);
});

test("6b. lsp_validate({ changedOnly: true }) separates New on changed lines from Pre-existing outside diff and accepts tool param without touching intent-normalizer", async (t) => {
  const root = makeTempDir("v9-s1b-lsp-diff-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);

  const fileA = join(root, "a.ts");
  const fileB = join(root, "b.ts");
  const fileC = join(root, "untracked.ts");

  const makeLines = (n, tag) => Array.from({ length: n }, (_, i) => `export const ${tag}_${i + 1} = ${i + 1};`).join("\n") + "\n";
  writeFileSync(fileA, makeLines(30, "a"));
  writeFileSync(fileB, makeLines(30, "b"));
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: root });

  // Edit line 25 of a.ts (introducing a new error on line 25, while line 2 has a pre-existing error)
  const aLines = readFileSync(fileA, "utf8").split("\n");
  aLines[24] = "export const a_25: number = 'broken';";
  writeFileSync(fileA, aLines.join("\n"));

  // Edit line 25 of b.ts cleanly (while line 2 has a pre-existing error)
  const bLines = readFileSync(fileB, "utf8").split("\n");
  bLines[24] = "export const b_25 = 250;";
  writeFileSync(fileB, bLines.join("\n"));

  // Untracked new file with an error on line 3 (must count as NEW!)
  writeFileSync(fileC, "export const c1 = 1;\nexport const c2 = 2;\nexport const c3: number = 'bad';\n");

  const diagsByFile = new Map([
    [fileA, [
      { severity: 1, message: "Pre-existing legacy error on line 2", range: { start: { line: 1, character: 0 } } },
      { severity: 1, message: "New diff error on line 25", range: { start: { line: 24, character: 13 } } },
    ]],
    [fileB, [
      { severity: 1, message: "Pre-existing legacy error in b.ts line 2", range: { start: { line: 1, character: 0 } } },
    ]],
    [fileC, [
      { severity: 1, message: "Untracked new file error on line 3", range: { start: { line: 2, character: 13 } } },
    ]],
  ]);

  const mockDeps = {
    initConfig: async () => {},
    getService: () => ({
      supportsLSP: () => true,
      touchFile: async (p) => diagsByFile.get(realpathSync(p)) ?? [],
      shutdown: async () => {},
    }),
    groupFiles: (paths) => [{ id: "typescript", files: paths }],
    runGroups: async (groups, _c, worker) => { for (const g of groups) await worker(g); },
    resetService: () => {},
  };

  const res = await validateLspPaths({
    cwd: root,
    paths: ["a.ts", "b.ts", "untracked.ts"],
    changedOnly: true,
    dependencies: mockDeps,
  });

  assert.equal(res.changedOnly, true);
  assert.equal(res.preExistingErrorCount, 2, "must count both pre-existing errors outside diff");
  const resA = res.files.find(f => f.path === fileA);
  const resB = res.files.find(f => f.path === fileB);
  const resC = res.files.find(f => f.path === fileC);

  assert.equal(resA.status, "diagnostics");
  assert.equal(resA.diagnostics.length, 1);
  assert.match(resA.diagnostics[0].message, /New diff error on line 25/);
  assert.equal(resA.preExistingDiagnostics?.length, 1);

  assert.equal(resB.status, "clean", "b.ts has 0 errors on changed lines so status becomes clean");
  assert.equal(resB.diagnostics.length, 0);
  assert.equal(resB.preExistingDiagnostics?.length, 1);

  assert.equal(resC.status, "diagnostics", "untracked file errors count as new");
  assert.equal(resC.diagnostics.length, 1);

  assert.match(res.text, /New on changed lines \(2 diagnostic\(s\) in 2 file\(s\)\):/);
  assert.match(res.text, /Pre-existing outside diff \(2 diagnostic\(s\) in 2 file\(s\) — excluded from failure verdict\):/);
  assert.match(res.text, /\[LSP:.*changedOnly\]/);

  // Verify tool registration prepareArguments preserves changedOnly cleanly!
  const tools = makeRegistry();
  const lspTool = tools.get("lsp_validate");
  const prepared = lspTool.prepareArguments({ paths: ["a.ts"], changedOnly: true });
  assert.equal(prepared.changedOnly, true, "prepareArguments must preserve changedOnly");
});
