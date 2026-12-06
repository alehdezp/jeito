import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  cleanupSessionWorlds,
  probeTestInWorld,
  resolvePackageTestRunner,
  runBaselineComparison,
} from "../src/core/world-engine.ts";
import {
  buildProjectMap,
  buildRepoPulseCard,
  resetRepoPulseState,
} from "../src/core/frozen-project-map.ts";
import {
  primeSubfolderConventions,
  resetSubfolderConventionState,
} from "../src/core/subfolder-conventions.ts";
import { buildMarkdownScopePin, renderRead } from "../src/core/read-renderer.ts";
import { evaluateDiffAttackSurfaceReceipt } from "../src/core/seam-digest.ts";
import {
  HOOK_ARBITER_SYMBOL,
  resetLocalHookArbiterClaims,
  tryClaimInlineBonusCue,
} from "../src/core/hook-arbiter-client.ts";
import {
  normalizeContext7Args,
  normalizeDiffArgs,
  normalizeFindArgs,
  normalizeGrepArgs,
  normalizeLsArgs,
  normalizeLspValidateArgs,
  normalizeRefsArgs,
  normalizeWebSearchArgs,
} from "../src/core/intent-normalizer.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { registerReadTool, readParams, resolveJeitoPlaybookUri } from "../src/tools/read.ts";
import { registerLsTool } from "../src/tools/ls.ts";
import { registerFindTool } from "../src/tools/find.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerWriteTool } from "../src/tools/write.ts";
import { registerDiffTool, diffParams } from "../src/tools/diff.ts";
import { registerRefsTool, refsParams } from "../src/tools/refs.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { hydrateUnfreshLspErrorFiles, lspValidateParams, registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { registerWebSearch } from "../../websift/src/tools/web-search.ts";
import { registerWebFetch } from "../../websift/src/tools/web-fetch.ts";
import { registerContext7 } from "../../websift/src/tools/context7-tool.ts";
import { renderStructuredSummary } from "../../websift/src/fetch-handlers/structured.ts";
import { AdapterRegistry } from "../../websift/src/registry.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(tool) { tools.set(tool.name, tool); },
    on() {},
    appendEntry() {},
    getActiveTools() { return [...tools.keys()]; },
    getAllTools() { return [...tools.values()]; },
  };
}

function makeCtx(cwd, sessionId) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initGitRepo(dir) {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
}

function commitAll(dir, msg) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", msg]);
}

// ============================================================================
// 1. Universal resolvePackageTestRunner (no hardcoded vp / vite-plus)
// ============================================================================
test("1. resolvePackageTestRunner extracts custom ./node_modules/.bin runner & flags generically with zero hardcoded vite-plus/vp branches", () => {
  const worldEngineSrc = readFileSync(new URL("../src/core/world-engine.ts", import.meta.url), "utf8");
  assert.doesNotMatch(worldEngineSrc, /vite-plus/, "world-engine.ts must not contain hardcoded vite-plus");
  assert.doesNotMatch(worldEngineSrc, /hasViteConfigWithTestBlock/, "world-engine.ts must not contain hardcoded Vite test-block helper");
  assert.doesNotMatch(worldEngineSrc, /runnerHint\s*===\s*["']vp["']/, "world-engine.ts must not special-case vp");

  const root = makeTempDir("v85-runner-");
  try {
    mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
    const customBin = join(root, "node_modules", ".bin", "acme-runner");
    writeFileSync(customBin, "#!/bin/sh\nexit 0\n");
    chmodSync(customBin, 0o755);

    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "demo-app",
      scripts: {
        "test:run": "acme-runner exec --single --bail",
        test: "acme-runner watch",
      },
    }));

    const resolved = resolvePackageTestRunner(root);
    assert.equal(resolved.runner, "acme-runner");
    assert.equal(resolved.source, "package_script");
    assert.equal(resolved.scriptName, "test:run");
    assert.equal(resolved.binPath, customBin);
    assert.deepEqual(resolved.subcommandArgs, ["exec", "--single", "--bail"]);

    // Explicit command override always wins
    const override = resolvePackageTestRunner(root, { command: "custom-cmd --fast" });
    assert.equal(override.source, "command_override");
    assert.equal(override.command, "custom-cmd --fast");

    // Non-JS ecosystem fallbacks
    const pyDir = makeTempDir("v85-runner-py-");
    const rsDir = makeTempDir("v85-runner-rs-");
    const goDir = makeTempDir("v85-runner-go-");
    try {
      writeFileSync(join(pyDir, "pyproject.toml"), "[project]\nname = 'p'\n");
      writeFileSync(join(rsDir, "Cargo.toml"), "[package]\nname = 'r'\n");
      writeFileSync(join(goDir, "go.mod"), "module example.com/g\n");
      assert.equal(resolvePackageTestRunner(pyDir).runner, "pytest");
      assert.equal(resolvePackageTestRunner(rsDir).runner, "cargo");
      assert.equal(resolvePackageTestRunner(goDir).runner, "go");
    } finally {
      rmSync(pyDir, { recursive: true, force: true });
      rmSync(rsDir, { recursive: true, force: true });
      rmSync(goDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Typed headEquivalence receipt on probeTestInWorld + runBaselineComparison
// ============================================================================
test("2. world-engine attaches typed headEquivalence receipt on baseDiff and runBaselineComparison", async (t) => {
  const sess = "v85-head-eq-sess";
  t.after(() => cleanupSessionWorlds(sess));

  const repo = makeTempDir("v85-head-eq-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "eq-test", type: "module", scripts: { test: "node --test src/preexisting.test.mjs" } }));
  writeFileSync(join(repo, "src", "calc.mjs"), "export function add(a, b) { return a - b; }\n");
  writeFileSync(join(repo, "src", "preexisting.test.mjs"), "import test from 'node:test'; import assert from 'node:assert/strict'; test('broken on HEAD', () => { assert.equal(1, 2); });\n");
  commitAll(repo, "initial commit with buggy calc and broken preexisting test");
  const expectedHeadSha = git(repo, ["rev-parse", "HEAD"]).trim();

  // Fix calc.mjs in worktree (preexisting.test.mjs remains untouched and failing on BOTH HEAD and worktree)
  writeFileSync(join(repo, "src", "calc.mjs"), "export function add(a, b) { return a + b; }\n");

  // 2a. Discriminating fix probe: HEAD fails (1), worktree passes (0) -> matchesFailure: false
  const fixRes = await probeTestInWorld({
    cwd: repo,
    near: "src/calc.mjs",
    baseDiff: true,
    sessionId: sess,
    code: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add } from './calc.mjs';",
      "test('add sums', () => { assert.equal(add(2, 3), 5); });",
    ].join("\n"),
  });
  assert.equal(fixRes.ok, true, fixRes.text);
  assert.ok(fixRes.headEquivalence, "headEquivalence receipt must be present on baseDiff:true");
  assert.equal(fixRes.headEquivalence.headSha, expectedHeadSha);
  assert.deepEqual(fixRes.headEquivalence.verifiedFiles, ["src/calc.mjs"]);
  assert.notEqual(fixRes.headEquivalence.headExitCode, 0);
  assert.equal(fixRes.headEquivalence.worktreeExitCode, 0);
  assert.equal(fixRes.headEquivalence.matchesFailure, false);

  // 2b. runBaselineComparison on untouched failing suite: BOTH HEAD and worktree fail -> matchesFailure: true
  const baseRes = await runBaselineComparison({
    cwd: repo,
    command: "node --test src/preexisting.test.mjs",
    sessionId: sess,
  });
  assert.ok(baseRes.headEquivalence, "runBaselineComparison must emit typed headEquivalence");
  assert.equal(baseRes.headEquivalence.headSha, expectedHeadSha);
  assert.deepEqual(baseRes.headEquivalence.verifiedFiles, ["src/calc.mjs"]);
  assert.notEqual(baseRes.headEquivalence.headExitCode, 0);
  assert.notEqual(baseRes.headEquivalence.worktreeExitCode, 0);
  assert.equal(baseRes.headEquivalence.matchesFailure, true);
});

// ============================================================================
// 3. Logical jeito:playbooks/* URI resolution + traversal block + zero host leak
// ============================================================================
test("3. read resolves jeito:playbooks/* from any temp cwd without leaking host install paths and refuses traversal", async () => {
  const isolatedDir = makeTempDir("v85-playbooks-cwd-");
  try {
    const pi = makeFakePi();
    registerReadTool(pi);
    const readTool = pi.tools.get("read");
    const ctx = makeCtx(isolatedDir, "v85-pb-sess");

    // 3a. Valid playbook with and without .md + range selector
    const res1 = await readTool.execute("pb-1", { path: "jeito:playbooks/code-and-debugging.md:1..15" }, undefined, undefined, ctx);
    assert.notEqual(res1.isError, true, res1.content[0].text);
    const txt1 = res1.content[0].text;
    assert.match(txt1, /\[jeito:playbooks\/code-and-debugging\.md#[A-F0-9]{8}\]/);
    assert.doesNotMatch(txt1, /\/Users\/|\/home\/|\/var\/|\/private\//, "playbook output must never leak host install paths");
    assert.equal(res1.structuredContent.path, "jeito:playbooks/code-and-debugging.md");

    const res2 = await readTool.execute("pb-2", { path: "jeito:playbooks/browser-and-ui:1..10" }, undefined, undefined, ctx);
    assert.notEqual(res2.isError, true, res2.content[0].text);
    assert.match(res2.content[0].text, /\[jeito:playbooks\/browser-and-ui\.md#[A-F0-9]{8}\]/);

    // 3b. Traversal & invalid scheme attempts fail closed without leaking paths
    for (const badUri of [
      "jeito:playbooks/../AGENTS.md",
      "jeito:playbooks/%2e%2e/AGENTS.md",
      "jeito:playbooks/../../etc/passwd",
      "jeito:playbooks/sub/escape.md",
      "jeito:secrets/auth.json",
    ]) {
      const check = resolveJeitoPlaybookUri(badUri);
      assert.equal(check.kind, "error", `${badUri} must be refused`);
      assert.equal(check.refused, true, `${badUri} must mark refused:true`);
      const toolRes = await readTool.execute("pb-bad", { path: badUri }, undefined, undefined, ctx);
      assert.equal(toolRes.isError, true);
      assert.match(toolRes.content[0].text, /Read refused:/);
      assert.doesNotMatch(toolRes.content[0].text, /\/Users\/|\/home\//);
    }
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Phase-0 [Repo Pulse] Card (once per session+cwd + worktree node_modules)
// ============================================================================
test("4. Turn-1 Project Map folds dirtyCount + test/py + missing worktree node_modules and ls/find emit 0 [Repo Pulse] banners", async () => {
  const baseRepo = makeTempDir("v85-pulse-main-");
  const wtParent = makeTempDir("v85-pulse-wt-");
  const wtDir = join(wtParent, "feature-wt");
  try {
    initGitRepo(baseRepo);
    writeFileSync(join(baseRepo, "package.json"), JSON.stringify({
      name: "pulse-demo",
      scripts: { "test:run": "vitest run" },
    }));
    writeFileSync(join(baseRepo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(baseRepo, "AGENTS.md"), "# Root rules\n");
    writeFileSync(join(baseRepo, "index.ts"), "export const x = 1;\n");
    commitAll(baseRepo, "init");

    // Create a real git worktree lacking node_modules
    git(baseRepo, ["worktree", "add", "-q", "-b", "feat/pulse", wtDir]);
    writeFileSync(join(wtDir, "dirty.ts"), "export const d = 2;\n");

    const pulse = buildRepoPulseCard(wtDir);
    assert.ok(pulse, "buildRepoPulseCard should succeed in git worktree");
    assert.match(pulse.text, /^\[Repo Pulse · feat\/pulse \(1 dirty\) · 2 ts · 2L · pnpm · test: "vitest run" · py: system · AGENTS\.md: yes · worktree node_modules: missing\]$/);

    // Turn-1 frozen Project Map carries dirtyCount, test, py, and missing worktree node_modules once
    const projMap = buildProjectMap(wtDir, { sessionId: "v85-pulse-map-1" });
    assert.ok(projMap, "expected Turn-1 Project Map snapshot");
    assert.match(projMap.mapText, /- Runtime: feat\/pulse \(1 dirty\) · .*test: "vitest run" · py: system · worktree node_modules: missing/);

    // Neither ls nor find repeats [Repo Pulse]
    const sessId = "v85-pulse-sess-1";
    resetRepoPulseState(sessId);
    const pi = makeFakePi();
    registerLsTool(pi);
    registerFindTool(pi);
    const ctx = makeCtx(wtDir, sessId);

    const lsRes = await pi.tools.get("ls").execute("ls-1", {}, undefined, undefined, ctx);
    assert.doesNotMatch(lsRes.content[0].text, /\[Repo Pulse/, "ls must not repeat [Repo Pulse] footer");

    const findRes = await pi.tools.get("find").execute("find-1", { pattern: "*.ts" }, undefined, undefined, ctx);
    assert.doesNotMatch(findRes.content[0].text, /\[Repo Pulse/, "find must not repeat [Repo Pulse] footer");
  } finally {
    try { git(baseRepo, ["worktree", "remove", "--force", wtDir]); } catch {}
    rmSync(wtParent, { recursive: true, force: true });
    rmSync(baseRepo, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. JIT Subfolder Convention Auto-Prime (read/edit/write, <=45L, SnapshotStore)
// ============================================================================
test("5. JIT subfolder convention auto-prime seeds SnapshotStore and attaches <=45L once per session (excluding root AGENTS.md)", async () => {
  const repo = makeTempDir("v85-subconv-");
  try {
    initGitRepo(repo);
    writeFileSync(join(repo, "AGENTS.md"), "# Root AGENTS must NOT auto-prime\n");
    mkdirSync(join(repo, "packages", "billing", "locales"), { recursive: true });
    const subAgentsLines = Array.from({ length: 60 }, (_, i) => `- Billing rule ${i + 1}`);
    const subAgentsPath = join(repo, "packages", "billing", "AGENTS.md");
    writeFileSync(subAgentsPath, `# Billing Rules\n${subAgentsLines.join("\n")}\n`);
    const leafReadmePath = join(repo, "packages", "billing", "locales", "README.md");
    writeFileSync(leafReadmePath, "# Locales README\nKeep keys sorted.\n");
    const targetFile = join(repo, "packages", "billing", "locales", "en.json");
    writeFileSync(targetFile, '{"hello":"world"}\n');
    const rootFile = join(repo, "top.ts");
    writeFileSync(rootFile, "export const top = 1;\n");

    const sess = "v85-subconv-sess";
    resetSubfolderConventionState(sess);
    const pi = makeFakePi();
    registerReadTool(pi);
    const readTool = pi.tools.get("read");
    const ctx = makeCtx(repo, sess);

    // 5a. Reading a root-level file does NOT auto-prime root AGENTS.md
    const rootRead = await readTool.execute("r-root", { path: "top.ts" }, undefined, undefined, ctx);
    assert.doesNotMatch(rootRead.content[0].text, /\[Subfolder Conventions/);

    // 5b. First read inside packages/billing/locales/ auto-primes locales/README.md + packages/billing/AGENTS.md (<=45L)
    const subRead1 = await readTool.execute("r-sub-1", { path: "packages/billing/locales/en.json" }, undefined, undefined, ctx);
    const txt1 = subRead1.content[0].text;
    assert.match(txt1, /\[Subfolder Conventions · packages\/billing\/locales\/README\.md#[A-F0-9]{8}\]/);
    assert.match(txt1, /\[Subfolder Conventions · packages\/billing\/AGENTS\.md#[A-F0-9]{8}\]/);
    assert.match(txt1, /45:- Billing rule 44/);
    assert.doesNotMatch(txt1, /46:- Billing rule 45/, "must cap inline convention prime at <=45 lines");
    assert.ok(snapshots.head(realpathSync(subAgentsPath)), "SnapshotStore must be seeded with subfolder AGENTS.md");
    assert.ok(snapshots.head(realpathSync(leafReadmePath)), "SnapshotStore must be seeded with leaf locales/README.md");

    // 5c. Second read in same session does NOT re-emit already primed docs
    const subRead2 = await readTool.execute("r-sub-2", { path: "packages/billing/locales/en.json" }, undefined, undefined, ctx);
    assert.doesNotMatch(subRead2.content[0].text, /\[Subfolder Conventions/);

    // 5d. Also works via primeSubfolderConventions directly on write/edit in a fresh session
    const sess2 = "v85-subconv-sess-2";
    resetSubfolderConventionState(sess2);
    const primedDirect = await primeSubfolderConventions({ sessionId: sess2, cwd: repo, targetPath: targetFile, projectRoot: repo });
    assert.ok(primedDirect && primedDirect.hits.length === 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Markdown Parent-Heading Scope Pin (path:A..B, A > 1)
// ============================================================================
test("6. Markdown line-range read (A > 1) prepends [Scope: # H1 > ## H2 > ### H3 (L<line>)] and ignores fenced # comments", async () => {
  const dir = makeTempDir("v85-md-scope-");
  try {
    const mdLines = [
      "---",
      "title: Security Policy",
      "status: active",
      "---",
      "# Security",
      "Intro paragraph.",
      "## Token Lifecycle",
      "```bash",
      "# Not a heading inside fence",
      "echo ok",
      "```",
      "### Rotation Rules",
      "Line 13 rule text.",
      "Line 14 clause must stay scoped.",
      "Line 15 final clause.",
    ];
    writeFileSync(join(dir, "policy.md"), `${mdLines.join("\n")}\n`);

    const pin = buildMarkdownScopePin(mdLines, 14);
    assert.equal(pin, "[Scope: # Security > ## Token Lifecycle > ### Rotation Rules (L12)]");

    const res = await renderRead({ cwd: dir, path: "policy.md:13..15" });
    assert.match(res.text, /\[Scope: # Security > ## Token Lifecycle > ### Rotation Rules \(L12\)\]/);

    // Reading from line 1 does NOT emit [Scope: ...]
    const fromTop = await renderRead({ cwd: dir, path: "policy.md:1..10" });
    assert.doesNotMatch(fromTop.text, /\[Scope:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. lsp_validate #HASH Hydrator + Post-Edit 1-Hop Break Prefetch + broad_catch demotion + Hook Arbiter
// ============================================================================
test("7. lsp_validate hydrates up to 2 unfresh failing files, applyPatch prefetches 1-hop broken consumer #HASH, and broad_catch demotes out of inline edit", async () => {
  const dir = makeTempDir("v85-lsp-hydrate-");
  try {
    // 7a. lsp_validate #HASH hydrator
    const bad1 = join(dir, "bad1.ts");
    const bad2 = join(dir, "bad2.ts");
    const bad3 = join(dir, "bad3.ts");
    writeFileSync(bad1, "const a = 1;\nconst b = 2;\nconst c: number = 'oops';\nconst d = 4;\n");
    writeFileSync(bad2, "export const x: string = 123;\n");
    writeFileSync(bad3, "export const y: boolean = 'nope';\n");

    const files = [
      { path: bad1, status: "diagnostics", diagnostics: [{ severity: 1, message: "Type 'string' is not assignable to type 'number'.", range: { start: { line: 2, character: 6 } } }] },
      { path: bad2, status: "diagnostics", diagnostics: [{ severity: 1, message: "Type 'number' is not assignable to type 'string'.", range: { start: { line: 0, character: 13 } } }] },
      { path: bad3, status: "diagnostics", diagnostics: [{ severity: 1, message: "Type 'string' is not assignable to type 'boolean'.", range: { start: { line: 0, character: 13 } } }] },
    ];
    const hydrated = hydrateUnfreshLspErrorFiles(dir, files, 2);
    assert.equal(hydrated.blocks.length, 2, "must cap hydration to 2 failing files");
    assert.match(hydrated.blocks[0], /\[Hydrated · bad1\.ts:3#[A-F0-9]{8}\]/);
    assert.match(hydrated.blocks[0], /3:const c: number = 'oops';/);
    assert.ok(snapshots.head(realpathSync(bad1)), "bad1 must be seeded in SnapshotStore");
    assert.ok(snapshots.head(realpathSync(bad2)), "bad2 must be seeded in SnapshotStore");

    // Re-running now that bad1 & bad2 are fresh skips them and hydrates bad3
    const hydrated2 = hydrateUnfreshLspErrorFiles(dir, files, 2);
    assert.equal(hydrated2.blocks.length, 1);
    assert.match(hydrated2.blocks[0], /\[Hydrated · bad3\.ts:1#[A-F0-9]{8}\]/);

    // 7b. Post-edit 1-hop consumer #HASH prefetch via warm LSP in applyPatch
    const libPath = join(dir, "lib.ts");
    const consumerPath = join(dir, "consumer.ts");
    const libSrc = "export function greet(name: string): string {\n  return `hi ${name}`;\n}\n";
    const consumerSrc = "import { greet } from './lib.ts';\nexport const msg = greet('world');\n";
    writeFileSync(libPath, libSrc);
    writeFileSync(consumerPath, consumerSrc);
    const libSnap = snapshots.record(realpathSync(libPath), libSrc, [1, 2, 3]);

    const patchRes = await applyPatch({
      cwd: dir,
      patch: `[lib.ts#${libSnap.tag}]\nREPLACE MATCH:\n-export function greet(name: string): string {\n+export function greet(name: string, times: number): string {\n`,
      isLspWarm: () => true,
      peekBeforeDiagnostics: async () => new Map(),
      lspValidator: async ({ paths }) => ({
        root: dir,
        text: "",
        files: paths.map(p => (
          realpathSync(p) === realpathSync(consumerPath)
            ? {
                path: p,
                status: "diagnostics",
                diagnostics: [{ severity: 1, code: 2554, message: "Expected 2 arguments, but got 1.", range: { start: { line: 1, character: 19 } } }],
              }
            : { path: p, status: "clean", diagnostics: [] }
        )),
      }),
    });
    assert.equal(patchRes.details.status, "success");
    assert.match(patchRes.text, /\[1-Hop Break · consumer\.ts:2#[A-F0-9]{8}\]/, `expected 1-Hop Break card:\n${patchRes.text}`);
    assert.match(patchRes.text, /Expected 2 arguments, but got 1/);
    assert.match(patchRes.text, /2:export const msg = greet\('world'\);/);
    assert.ok(snapshots.head(realpathSync(consumerPath)), "broken 1-hop consumer must be seeded in SnapshotStore");

    // 7c. broad_catch_before_write demoted in inline_edit, retained in explicit seams mode
    const stateWriter = [
      "import { writeFileSync, readFileSync } from 'node:fs';",
      "function load(p: string) {",
      "  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; }",
      "}",
      "export function save(p: string) {",
      "  const data = load(p);",
      "  writeFileSync(p, JSON.stringify(data));",
      "}",
    ].join("\n");
    const inlineReceipt = evaluateDiffAttackSurfaceReceipt({
      cwd: dir,
      files: [{ path: "state.ts", content: stateWriter, changedRanges: [[1, 8]] }],
      mode: "inline_edit",
    });
    assert.equal(inlineReceipt, undefined, "broad_catch_before_write must be demoted out of inline_edit");
    const seamsReceipt = evaluateDiffAttackSurfaceReceipt({
      cwd: dir,
      files: [{ path: "state.ts", content: stateWriter, changedRanges: [[1, 8]] }],
      mode: "seams",
    });
    assert.ok(seamsReceipt && seamsReceipt.triggers.includes("broad_catch_before_write"), "explicit seams mode must retain broad_catch_before_write");

    // 7d. Anti-stacking hook arbiter client: Tier-1 factual cues pass through without consuming the Tier-2 behavioral nudge slot
    resetLocalHookArbiterClaims();
    const seenClaims = [];
    globalThis[HOOK_ARBITER_SYMBOL] = {
      claim(req) {
        seenClaims.push(req.kind);
        return seenClaims.length === 1;
      },
    };
    try {
      // Tier-1 deterministic workspace facts MUST never suppress each other or consume the Tier-2 slot
      assert.equal(tryClaimInlineBonusCue({ kind: "fact_a", tier: 1, sessionId: "s1", toolCallId: "tc1" }), true);
      assert.equal(tryClaimInlineBonusCue({ kind: "fact_b", tier: 1, sessionId: "s1", toolCallId: "tc1" }), true);
      assert.deepEqual(seenClaims, [], "Tier-1 facts must not consume external Tier-2 behavioral slot");
      // Tier-2 behavioral nudges still honor single-slot cap and external arbiter
      assert.equal(tryClaimInlineBonusCue({ kind: "cue_a", tier: 2, sessionId: "s1", toolCallId: "tc1" }), true);
      assert.equal(tryClaimInlineBonusCue({ kind: "cue_b", tier: 2, sessionId: "s1", toolCallId: "tc1" }), false);
      assert.equal(tryClaimInlineBonusCue({ kind: "fact_c", tier: 1, sessionId: "s1", toolCallId: "tc1" }), true);
      assert.deepEqual(seenClaims, ["cue_a"]);
    } finally {
      delete globalThis[HOOK_ARBITER_SYMBOL];
      resetLocalHookArbiterClaims();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. Input Forgiveness (limit on find/ls/diff/grep) + Duplicate Schema Alias Removal
// ============================================================================
test("8. find/ls/diff/grep forgive limit softly (marking partial) & duplicate alias keys are removed from public JSON schemas while silent aliases keep working", async () => {
  // 8a. Public JSON Schema cleanup (zero duplicate alias keys)
  assert.equal("root" in diffParams.properties, false, "diffParams must omit duplicate 'root'");
  assert.equal("root" in lspValidateParams.properties, false, "lspValidateParams must omit duplicate 'root'");
  assert.equal("to" in refsParams.properties, false, "refsParams must omit duplicate 'to'");
  const wsPi = makeFakePi();
  registerContext7(wsPi, new AdapterRegistry([]));
  const c7SchemaProps = wsPi.tools.get("context7").parameters.properties;
  assert.equal("libraryId" in c7SchemaProps, false, "context7 schema must omit duplicate 'libraryId'");

  // 8b. Silent backward-compatible aliases still normalize cleanly in intent-normalizer.ts
  assert.equal(normalizeDiffArgs({ root: "/tmp/repo", limit: 3 }).cwd, "/tmp/repo");
  assert.equal(normalizeDiffArgs({ root: "/tmp/repo", limit: 3 }).maxEntries, 3);
  assert.equal(normalizeLspValidateArgs({ root: "/tmp/repo", paths: ["a.ts"] }).cwd, "/tmp/repo");
  assert.equal(normalizeRefsArgs({ target: "a.ts", to: "b.ts" }).bridgeTo, "b.ts");
  assert.equal(normalizeContext7Args({ libraryId: "/colinhacks/zod", query: "email" }).library, "/colinhacks/zod");
  assert.equal(normalizeFindArgs({ pattern: "*.ts", limit: 2 }).maxEntries, 2);
  assert.equal(normalizeLsArgs({ limit: 2 }).maxEntries, 2);
  assert.equal(normalizeGrepArgs({ pattern: "foo", limit: 2 }).maxEntries, 2);

  // 8c. Live execution of find/ls/diff with limit caps items and marks complete:false honestly
  const repo = makeTempDir("v85-limit-forgive-");
  try {
    initGitRepo(repo);
    for (let i = 1; i <= 5; i++) {
      writeFileSync(join(repo, `file${i}.ts`), `export const v${i} = ${i};\n`);
    }
    commitAll(repo, "init 5 files");
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(repo, `file${i}.ts`), `export const v${i} = ${i * 10};\n`);
    }

    const pi = makeFakePi();
    registerFindTool(pi);
    registerLsTool(pi);
    registerDiffTool(pi);
    const ctx = makeCtx(repo, "v85-limit-sess");

    const findTool = pi.tools.get("find");
    const findPrep = findTool.prepareArguments({ pattern: "*.ts", limit: 2 });
    assert.equal("maxEntries" in findPrep, false, "prepareArguments must strip non-schema maxEntries before Ajv");
    const findRes = await findTool.execute("f-lim", findPrep, undefined, undefined, ctx);
    assert.equal(findRes.structuredContent.ok, true);
    assert.equal(findRes.structuredContent.entries.length, 2);
    assert.equal(findRes.structuredContent.complete, false, "capped find must honestly mark complete:false");

    const lsTool = pi.tools.get("ls");
    const lsPrep = lsTool.prepareArguments({ limit: 2 });
    assert.equal("maxEntries" in lsPrep, false, "prepareArguments must strip non-schema maxEntries before Ajv");
    const lsRes = await lsTool.execute("l-lim", lsPrep, undefined, undefined, ctx);
    assert.equal(lsRes.structuredContent.ok, true);
    assert.equal(lsRes.structuredContent.entries.length, 2);
    assert.equal(lsRes.structuredContent.complete, false, "capped ls must honestly mark complete:false");

    const diffTool = pi.tools.get("diff");
    const diffPrep = diffTool.prepareArguments({ view: "summary", limit: 2, root: repo });
    assert.equal("maxEntries" in diffPrep, false, "prepareArguments must strip non-schema maxEntries before Ajv");
    assert.equal("root" in diffPrep, false, "prepareArguments must normalize root -> cwd");
    const diffRes = await diffTool.execute("d-lim", diffPrep, undefined, undefined, ctx);
    assert.equal(diffRes.structuredContent.ok, true);
    assert.equal(diffRes.structuredContent.files.length, 2);
    assert.equal(diffRes.structuredContent.complete, false, "capped diff must honestly mark complete:false");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. websift parallel web_search({ queries: [...] }) + Tool Descriptions & Handoffs
// ============================================================================
test("9. web_search({ queries }) runs concurrently with URL dedupe + sharp descriptions & handoffs stay aligned", async () => {
  // 9a. normalizeWebSearchArgs supports parallel queries[] (2..4)
  const normMulti = normalizeWebSearchArgs({ queries: ["alpha", "beta", "alpha", "gamma", "delta", "epsilon"] });
  assert.deepEqual(normMulti.queries, ["alpha", "beta", "gamma", "delta"], "should dedupe and cap queries[] to 4");
  assert.equal(normMulti.query, undefined);

  // 9b. Live parallel web_search execution + URL deduplication
  const dispatched = [];
  const fakeTinyfish = {
    capability: {
      id: "tinyfish",
      operations: ["search"],
      credentials: [],
      strengths: ["general"],
      returns: ["leads"],
      timeoutMs: 1_000,
      concurrency: 4,
      fallbackEligible: false,
      provenance: "test",
    },
    async search(intent) {
      dispatched.push(intent.query);
      if (intent.query === "q1") {
        return [
          { title: "Shared Doc", url: "https://example.com/shared/", snippet: "from q1", provider: "tinyfish" },
          { title: "Only Q1", url: "https://example.com/q1", snippet: "only q1", provider: "tinyfish" },
        ];
      }
      return [
        { title: "Shared Doc Dup", url: "https://example.com/shared", snippet: "from q2", provider: "tinyfish" },
        { title: "Only Q2", url: "https://example.com/q2", snippet: "only q2", provider: "tinyfish" },
      ];
    },
  };
  const wsPi = makeFakePi();
  registerWebSearch(wsPi, { tinyfish: fakeTinyfish });
  registerWebFetch(wsPi, new AdapterRegistry([]));
  const searchTool = wsPi.tools.get("web_search");
  const fetchTool = wsPi.tools.get("web_fetch");

  const multiRes = await searchTool.execute("ws-multi", { queries: ["q1", "q2"] });
  assert.notEqual(multiRes.isError, true, multiRes.content[0].text);
  assert.deepEqual(dispatched.sort(), ["q1", "q2"]);
  assert.equal(multiRes.structuredContent.results.length, 3, "duplicate URLs across parallel queries must be deduped");
  assert.match(multiRes.content[0].text, /Parallel web_search \(2 queries · 3 unique results, 1 duplicate\(s\) removed\)/);

  // 9c. web_fetch description Example uses focus + structured JSON/YAML summary emits exact read(".cache/web/...?/key/") handoff
  assert.match(fetchTool.description, /focus:/);
  const jsonSummary = renderStructuredSummary({
    head: "Cache: .cache/web/spec.json",
    body: JSON.stringify({ openapi: "3.1.0", paths: { "/v1/items": { get: {} } } }, null, 2),
    bodyStartLine: 5,
    kind: "json",
    path: ".cache/web/spec.json",
  });
  assert.match(jsonSummary, /read\("\.cache\/web\/spec\.json\?\/openapi\/"\)/);

  // 9d. Description & handoff alignment across codeweave-pi tools
  const cwPi = makeFakePi();
  registerReadTool(cwPi);
  registerGrepTool(cwPi);
  registerEditTool(cwPi);
  registerWriteTool(cwPi);
  registerRefsTool(cwPi);
  registerDiffTool(cwPi);
  registerDocsSearchTool(cwPi);
  registerLspValidateTool(cwPi);

  // read.ts: consistent <=1,000 lines / <=45 KB in BOTH description & path param (no 64KB vs 32KB contradiction)
  const readTool = cwPi.tools.get("read");
  assert.match(readTool.description, /<=1,000 lines \/ <=45 KB/);
  assert.match(readParams.properties.path.description, /<=1,000 lines \/ <=45 KB/);
  assert.doesNotMatch(readTool.description, /64 KB|32 KB/);
  assert.match(readTool.description, /ShapeDigest v2/);
  assert.match(readTool.description, /\?\/regex\//);

  // edit.ts: canonical REPLACE MATCH: + REPLACE SYMBOL + verify:'auto'
  const editTool = cwPi.tools.get("edit");
  assert.match(editTool.description, /REPLACE MATCH:/);
  assert.match(editTool.description, /REPLACE SYMBOL/);
  assert.match(editTool.description, /verify:'auto'/);

  // write.ts: documents {{@sa:slug}} / fromFrame
  assert.match(cwPi.tools.get("write").description, /\{\{@sa:slug\}\}/);
  assert.match(cwPi.tools.get("write").description, /fromFrame/);

  // refs.ts: crisp 5-mode description
  assert.match(cwPi.tools.get("refs").description, /5 modes/);
  assert.match(cwPi.tools.get("refs").description, /view:\s*'compare'/);
  assert.match(cwPi.tools.get("refs").description, /view:\s*'state'/);

  // diff.ts: promotes diff({}) / seams / behavior
  assert.match(cwPi.tools.get("diff").description, /diff\(\{\}\)/);
  assert.match(cwPi.tools.get("diff").description, /diff\(\{view:'seams'\}\)/);
  assert.match(cwPi.tools.get("diff").description, /diff\(\{view:'behavior'\}\)/);

  // docs_search: surfaces queries[], view:'claims', closureComplete, supersededBy, exhaustiveLiteralZero
  const docsDesc = cwPi.tools.get("docs_search").description;
  for (const token of ["queries[]", "view: 'claims'", "closureComplete", "supersededBy", "exhaustiveLiteralZero"]) {
    assert.ok(docsDesc.includes(token), `docs_search description missing ${token}`);
  }

  // grep.ts: >=5 matches in a >400L file appends -> read("<file>?/<pattern>/") handoff
  const bigDir = makeTempDir("v85-grep-handoff-");
  try {
    const bigLines = Array.from({ length: 450 }, (_, i) =>
      i % 50 === 0 ? `export function targetMarker${i}() { return "targetMarker"; }` : `const pad_${i} = ${i};`,
    );
    writeFileSync(join(bigDir, "huge.ts"), `${bigLines.join("\n")}\n`);
    const gRes = await cwPi.tools.get("grep").execute("g-big", { pattern: "targetMarker", paths: "huge.ts" }, undefined, undefined, makeCtx(bigDir, "v85-g-sess"));
    assert.match(gRes.content[0].text, /-> read\("huge\.ts\?\/targetMarker\/"\)/);
  } finally {
    rmSync(bigDir, { recursive: true, force: true });
  }
});
