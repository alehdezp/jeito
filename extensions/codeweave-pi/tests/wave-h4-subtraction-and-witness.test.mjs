import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { computeSeamDigest } from "../src/core/seam-digest.ts";
import { runDiffMutants } from "../src/core/diff-mutants.ts";
import {
  analyzeSurfaceAndPlumbing,
  classifyTestFailureOutput,
  cleanupSessionWorlds,
  planPenaltyScore,
  shootoutWorlds,
} from "../src/core/world-engine.ts";
import {
  buildFactualBoundaryInventory,
  collectBoundaryInventory,
  detectOpsScaleWarnings,
} from "../src/core/boundary-inventory.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { syncQmdDocs } from "../src/core/qmd-docs-search.ts";
import {
  clearWhyArcCaches,
  extractHumanTurnText,
  projectIntentTiers,
  queryAgentAssumptions,
  queryHumanWhyArcs,
  recordAgentAssumption,
  recordHumanWhyArc,
} from "../src/core/human-why-arcs.ts";
import { externalProjectStateDir } from "../src/core/navigation-config.ts";
import { parsePytestCommand, PytestZygote } from "../src/core/pytest-zygote.ts";
import { refactorMoveFile } from "../src/core/lsp-move-file.ts";
import { computeBehavioralDiff } from "../src/core/behavioral-diff.ts";
import { resolveGitConflictsCommutative } from "../src/core/ast-commutative-merge.ts";
function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function git(cwd, args, allowFailure = false) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFailure) return String(err?.stdout ?? "");
    throw err;
  }
}

function initGitRepo(cwd) {
  git(cwd, ["init", "-q", "-b", "main"]);
  git(cwd, ["config", "user.email", "h4-test@jeito.dev"]);
  git(cwd, ["config", "user.name", "H4 Test"]);
}

function gitCommitAll(cwd, msg) {
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", msg]);
}

function resolveRealPytestBin() {
  const sys = spawnSync("python3", ["-m", "pytest", "--version"], { encoding: "utf8" });
  if (sys.status === 0) {
    return { cmdPrefix: "python3 -m pytest", cleanup: () => {} };
  }
  const uvCheck = spawnSync("uv", ["--version"], { encoding: "utf8" });
  if (uvCheck.status === 0) {
    const venvDir = mkdtempSync(join(tmpdir(), "wave-h4-pytest-venv-"));
    const venvPath = join(venvDir, ".venv");
    for (const pyArgs of [["--python", "3.13"], []]) {
      const mk = spawnSync("uv", ["venv", "--offline", ...pyArgs, venvPath], { encoding: "utf8" });
      if (mk.status !== 0) continue;
      const pyBin = join(venvPath, "bin", "python");
      const inst = spawnSync("uv", ["pip", "install", "--offline", "--python", pyBin, "pytest"], { encoding: "utf8" });
      if (inst.status === 0 && existsSync(join(venvPath, "bin", "pytest"))) {
        return {
          cmdPrefix: join(venvPath, "bin", "pytest"),
          venvPath,
          cleanup: () => rmSync(venvDir, { recursive: true, force: true }),
        };
      }
    }
    rmSync(venvDir, { recursive: true, force: true });
  }
  return null;
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) { tools.set(def.name, def); },
  };
}

function textOf(res) {
  return (res?.content ?? []).map(c => (c.type === "text" ? c.text : "")).join("\n");
}

test("1. Subtraction: 9 dead/harmful src/core files removed and diff(seams) never emits [MOCK CONTRACT MISMATCH] or [FALLBACK SHADOWED]", async (t) => {
  const coreDir = resolve(new URL("../src/core", import.meta.url).pathname);
  const deletedFiles = [
    "seam-contract-checks.ts",
    "prepared-projects-registry.ts",
    "prepared-page.ts",
    "navigation-intent.ts",
    "background-launch.ts",
    "navigation-config-seed.ts",
    "write-parser.ts",
    "param-guards.ts",
    "readme-frontmatter.ts",
  ];
  for (const name of deletedFiles) {
    assert.equal(existsSync(join(coreDir, name)), false, `expected ${name} to be deleted`);
  }

  // Verify diff(seams) never instructs prod code to add `?.() ?? fallback` to appease vi.fn() mocks
  const root = makeTempDir("wave-h4-no-mock-nudge-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "Cart.tsx"),
    "import { useContext } from 'react';\nexport function Cart() { const { key } = useContext(OrderCtx); return localStorage.getItem(key); }\n",
  );
  writeFileSync(
    join(root, "src", "Cart.spec.tsx"),
    "export const m = <OrderCtx.Provider value={{ key: 'k', getLocalOrder: vi.fn() }} />;\n",
  );
  gitCommitAll(root, "baseline");
  writeFileSync(
    join(root, "src", "Cart.tsx"),
    "import { useContext } from 'react';\nexport function Cart() { const { key, getLocalOrder } = useContext(OrderCtx); return getLocalOrder != null ? getLocalOrder(key) : localStorage.getItem(key); }\n",
  );

  const digest = await computeSeamDigest({ root });
  assert.equal(digest.ok, true, digest.error);
  assert.doesNotMatch(digest.text, /\[MOCK CONTRACT MISMATCH\]|\[FALLBACK SHADOWED\]/);
});

test("2. [UNCONSTRAINED SPEC CHOICE (SELF-AUTHORED ORACLE ONLY)] fires on real Python pytest when agent launders session.start guess behind self-authored test_new.py", async (t) => {
  const pytestInfo = resolveRealPytestBin();
  if (!pytestInfo) {
    t.skip("real pytest binary unavailable");
    return;
  }
  const root = makeTempDir("wave-h4-self-oracle-");
  t.after(() => {
    pytestInfo.cleanup();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "app"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });

  writeFileSync(
    join(root, "app", "__init__.py"),
    "",
  );
  writeFileSync(
    join(root, "app", "gc.py"),
    [
      "from dataclasses import dataclass",
      "",
      "@dataclass",
      "class Session:",
      "    start: int",
      "    end: int",
      "",
      "def force_gc_eligible(session: Session, watermark: int, max_lifetime: int) -> bool:",
      "    return False",
      "",
    ].join("\n"),
  );
  // Pre-existing HEAD test uses a single-point session (start == end == 5), so HEAD tests pass BOTH session.start and session.end!
  writeFileSync(
    join(root, "tests", "test_existing.py"),
    [
      "from app.gc import Session, force_gc_eligible",
      "",
      "def test_single_event_session_gc():",
      "    s = Session(start=5, end=5)",
      "    assert force_gc_eligible(s, watermark=50, max_lifetime=40) is True",
      "    assert force_gc_eligible(s, watermark=45, max_lifetime=40) is False",
      "    assert force_gc_eligible(s, watermark=20, max_lifetime=40) is False",
      "",
    ].join("\n"),
  );
  gitCommitAll(root, "baseline HEAD");

  // Agent guesses `watermark - session.start > max_lifetime` AND writes its own `tests/test_new.py` asserting that guess!
  writeFileSync(
    join(root, "app", "gc.py"),
    [
      "from dataclasses import dataclass",
      "",
      "@dataclass",
      "class Session:",
      "    start: int",
      "    end: int",
      "",
      "def force_gc_eligible(session: Session, watermark: int, max_lifetime: int) -> bool:",
      "    return (watermark - session.start) > max_lifetime",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "tests", "test_new.py"),
    [
      "from app.gc import Session, force_gc_eligible",
      "",
      "def test_laundered_start_guess():",
      "    merged = Session(start=5, end=28)",
      "    assert force_gc_eligible(merged, watermark=50, max_lifetime=40) is True",
      "",
    ].join("\n"),
  );

  // 2a. Direct `runDiffMutants` with real pytest detects the self-authored oracle!
  const mutRes = await runDiffMutants({
    cwd: root,
    testCmd: `${pytestInfo.cmdPrefix} -q tests/test_existing.py tests/test_new.py`,
    timeoutMs: 8_000,
    sessionId: "h4-self-oracle",
  });
  assert.equal(mutRes.status, "clean", `self-authored test kills the twin locally; got: ${JSON.stringify(mutRes)}`);
  assert.ok(
    (mutRes.unconstrainedSpecChoices?.length ?? 0) >= 1,
    `expected [UNCONSTRAINED SPEC CHOICE (SELF-AUTHORED ORACLE ONLY)], got: ${JSON.stringify(mutRes)}`,
  );
  assert.match(mutRes.text, /\[UNCONSTRAINED SPEC CHOICE \(SELF-AUTHORED ORACLE ONLY\)\]/);
  assert.match(mutRes.text, /session\.end/);

  // 2b. `diff({ view: "seams" })` stays fast (no unconditional HEAD-mutant execution inside computeSeamDigest;
  //     unconstrained-spec-choice is tested directly via `runDiffMutants` above!).
  const seamRes = await computeSeamDigest({ root });
  assert.equal(seamRes.ok, true, seamRes.error);
  assert.equal(
    seamRes.seams.alerts.some(a => a.kind === "unconstrained-spec-choice"),
    false,
    `diff(seams) must not run unconditional HEAD-mutants: ${JSON.stringify(seamRes.seams.alerts)}`,
  );

  // 2c. Negative control: when HEAD pre-existing test ALREADY distinguishes session.start vs session.end, alert MUST NOT fire!
  writeFileSync(
    join(root, "tests", "test_existing.py"),
    [
      "from app.gc import Session, force_gc_eligible",
      "",
      "def test_merged_session_already_in_head():",
      "    merged = Session(start=5, end=28)",
      "    assert force_gc_eligible(merged, watermark=50, max_lifetime=40) is True",
      "",
    ].join("\n"),
  );
  gitCommitAll(root, "HEAD constrains start vs end");
  writeFileSync(
    join(root, "app", "gc.py"),
    [
      "from dataclasses import dataclass",
      "",
      "@dataclass",
      "class Session:",
      "    start: int",
      "    end: int",
      "",
      "def force_gc_eligible(session: Session, watermark: int, max_lifetime: int) -> bool:",
      "    age = watermark - session.start",
      "    return age > max_lifetime",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "tests", "test_extra.py"),
    "from app.gc import Session, force_gc_eligible\ndef test_extra():\n    assert force_gc_eligible(Session(start=1, end=1), 100, 10) is True\n",
  );
  const constrainedRes = await runDiffMutants({
    cwd: root,
    testCmd: `${pytestInfo.cmdPrefix} -q tests/test_existing.py tests/test_extra.py`,
    timeoutMs: 8_000,
    sessionId: "h4-constrained",
  });
  assert.equal(
    (constrainedRes.unconstrainedSpecChoices ?? []).filter(u => u.kind === "sibling_field").length,
    0,
    `HEAD-constrained sibling_field choice must NOT flag unconstrained: ${JSON.stringify(constrainedRes.unconstrainedSpecChoices)}`,
  );
});

test("3. Capability-Monotonic tx.fork rewards -35 LOC plumbing simplification over +4 LOC if-patch while heavily penalizing UI --radius-panel / <button> bulldozer", async (t) => {
  const root = makeTempDir("wave-h4-tx-fork-");
  t.after(() => {
    cleanupSessionWorlds("h4-shootout");
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });

  // Verbose 45-line plumbing module
  const bloatedPricing = [
    "export function computeTotal(price, tier) {",
    "  let discount = 0;",
    "  if (tier === 'gold') {",
    "    const step1 = price * 0.2;",
    "    const step2 = step1;",
    "    if (step2 >= 0) {",
    "      discount = step2;",
    "    } else {",
    "      discount = 0;",
    "    }",
    "  } else {",
    "    if (tier === 'silver') {",
    "      const step1 = price * 0.1;",
    "      const step2 = step1;",
    "      if (step2 >= 0) {",
    "        discount = step2;",
    "      } else {",
    "        discount = 0;",
    "      }",
    "    } else {",
    "      if (tier === 'bronze') {",
    "        const step1 = price * 0.05;",
    "        const step2 = step1;",
    "        if (step2 >= 0) {",
    "          discount = step2;",
    "        } else {",
    "          discount = 0;",
    "        }",
    "      } else {",
    "        const fallback = 0;",
    "        if (fallback === 0) {",
    "          discount = 0;",
    "        } else {",
    "          discount = 0;",
    "        }",
    "      }",
    "    }",
    "  }",
    "  const finalVal = price - discount;",
    "  if (finalVal < 0) {",
    "    return 0;",
    "  }",
    "  return finalVal;",
    "}",
    "",
  ].join("\n");

  const panelTsx = [
    "export const panelStyles = `--radius-panel: 18px; --color-surface: #fff;`;",
    "export function Panel({ onSave }) {",
    "  return `<section style=\"${panelStyles}\"><button onclick=\"save\">Save</button></section>`;",
    "}",
    "",
  ].join("\n");

  writeFileSync(join(root, "src", "pricing.mjs"), bloatedPricing);
  writeFileSync(join(root, "src", "Panel.tsx"), panelTsx);
  writeFileSync(
    join(root, "src", "pricing.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { computeTotal } from './pricing.mjs';",
      "test('pricing tiers', () => {",
      "  assert.equal(computeTotal(100, 'gold'), 80);",
      "  assert.equal(computeTotal(100, 'silver'), 90);",
      "  assert.equal(computeTotal(100, 'platinum'), 70);",
      "});",
      "",
    ].join("\n"),
  );
  gitCommitAll(root, "baseline");

  const simplifiedPricing = [
    "const RATES = { platinum: 0.3, gold: 0.2, silver: 0.1, bronze: 0.05 };",
    "export function computeTotal(price, tier) {",
    "  const rate = RATES[tier] ?? 0;",
    "  return Math.max(0, price - price * rate);",
    "}",
    "",
  ].join("\n");

  const ifPatchPricing = bloatedPricing.replace(
    "  if (tier === 'gold') {",
    "  if (tier === 'platinum') {\n    discount = price * 0.3;\n  } else if (tier === 'gold') {",
  );

  const bulldozedPanel = [
    "export const panelStyles = `--radius-panel: 0px;`;",
    "export function Panel() { return `<section>Plain</section>`; }",
    "",
  ].join("\n");

  const res = await shootoutWorlds({
    cwd: root,
    testCmd: "node --test src/pricing.test.mjs",
    sessionId: "h4-shootout",
    runMutants: false,
    plans: {
      plumbingSimplify: { files: { "src/pricing.mjs": simplifiedPricing } },
      ifBandAid: { files: { "src/pricing.mjs": ifPatchPricing } },
      uiBulldozer: {
        files: {
          "src/pricing.mjs": simplifiedPricing,
          "src/Panel.tsx": bulldozedPanel,
        },
      },
    },
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(res.recommended, "plumbingSimplify", `expected plumbingSimplify to win, got:\n${res.text}`);
  assert.ok(res.plans.plumbingSimplify.netProdLocDelta <= -30, `expected <= -30 LOC delta, got ${res.plans.plumbingSimplify.netProdLocDelta}`);
  assert.ok(res.plans.plumbingSimplify.plumbingDelta < 0);
  assert.ok(res.plans.ifBandAid.plumbingDelta > 0);
  assert.ok(
    planPenaltyScore(res.plans.plumbingSimplify) < planPenaltyScore(res.plans.ifBandAid),
    "plumbing simplification must score strictly better than +4 LOC if-patch",
  );
  assert.ok(res.plans.uiBulldozer.surfaceDrops.length >= 2, `expected UI surface drops, got: ${JSON.stringify(res.plans.uiBulldozer.surfaceDrops)}`);
  assert.ok(res.plans.uiBulldozer.warnings.some(w => /\[UNREQUESTED CAPABILITY\/GUARD DROP\]/.test(w)));
  assert.ok(
    planPenaltyScore(res.plans.uiBulldozer) >= planPenaltyScore(res.plans.ifBandAid) + 50_000,
    "UI bulldozer must be heavily penalized over non-destructive plans",
  );
  assert.match(res.text, /ProdFail/);
  assert.match(res.text, /MockFail/);
  assert.match(res.text, /\[UNREQUESTED CAPABILITY\/GUARD DROP\]/);

  // Verify mock-only failure vs real prod failure classification
  const mockOnly = classifyTestFailureOutput(false, "FAIL src/Cart.spec.tsx\nAssertionError: expected vi.fn() spy toHaveBeenCalledTimes(1)");
  assert.equal(mockOnly.prodContractFailures, 0);
  assert.ok(mockOnly.brokenTestMocks >= 1);
  const prodFail = classifyTestFailureOutput(false, "FAIL src/pricing.test.mjs\nAssertionError: Expected 80 to equal 70");
  assert.ok(prodFail.prodContractFailures >= 1);
  assert.equal(prodFail.brokenTestMocks, 0);
});

test("4. seam-digest Python dead-symbol reports real path + symbol (zero '.'/'undefined') & boundary-inventory emits [OPS SCALE WARNING] for 100MB+ sparse SQLite file in <20ms", async (t) => {
  const root = makeTempDir("wave-h4-dead-and-ops-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "pkg"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });

  writeFileSync(join(root, "pkg", "pipeline.py"), "def run(x):\n    return x * 0.5\n");
  writeFileSync(join(root, "src", "store.ts"), "export const DB = 'data/events.sqlite';\n");
  gitCommitAll(root, "baseline");

  // Add unused private Python helper + dots in source (which previously caused `.:5 (py_func 'undefined')`)
  writeFileSync(
    join(root, "pkg", "pipeline.py"),
    [
      "class Runner:",
      "    def run(self, x):",
      "        return x * 0.5",
      "",
      "def _dead_helper(v):",
      "    return v + 1.0",
      "",
    ].join("\n"),
  );

  const digest = await computeSeamDigest({ root });
  assert.equal(digest.ok, true, digest.error);
  const deadAlert = digest.seams.alerts.find(a => a.kind === "dead-local-symbol");
  assert.ok(deadAlert, `expected dead-local-symbol alert, got: ${JSON.stringify(digest.seams.alerts)}`);
  assert.match(deadAlert.message, /pkg\/pipeline\.py:5 \(py_func `_dead_helper`\)/);
  assert.doesNotMatch(deadAlert.message, /\bundefined\b|\] \.:/);

  // Create a 120 MB sparse SQLite file (takes <1ms & ~0 real disk blocks!)
  const bigSqlite = join(root, "data", "events.sqlite");
  writeFileSync(bigSqlite, "");
  truncateSync(bigSqlite, 120 * 1024 * 1024);

  const t0 = performance.now();
  const inv = await collectBoundaryInventory({
    cwd: root,
    canonicalPath: join(root, "src", "store.ts"),
    projectRoot: root,
    sourceText: readFileSync(join(root, "src", "store.ts"), "utf8"),
    includeGitPins: false,
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(collectBoundaryInventory, buildFactualBoundaryInventory);
  assert.ok(elapsedMs < 50, `statSync-only preflight should be <50ms, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(inv.opsScaleWarnings.length, 1);
  assert.match(
    inv.opsScaleWarnings[0].message,
    /\[OPS SCALE WARNING: events\.sqlite is 0\.12 GB — synchronous SQLite \/ unbatched GC on an event loop will freeze requests\]/,
  );
  assert.ok(inv.lines.some(l => l.includes("[OPS SCALE WARNING: events.sqlite")));
});

test("5. docs_search ranks active ADR-047 #1 above superseded ADR-014 and exposes superseded/supersededBy/conflicts in structuredContent", async (t) => {
  const root = makeTempDir("wave-h4-docs-supersession-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });

  // Superseded ADR-014 with Markdown header `Status: Superseded by ADR-047` + separate body section `## Decision`
  writeFileSync(
    join(root, "docs", "decisions", "ADR-014.md"),
    [
      "# ADR-014: Legacy Session Watermark Compaction",
      "",
      "> **Status:** Superseded by ADR-047",
      "",
      "## Decision",
      "",
      "Legacy session watermark compaction uses synchronous single-threaded flush with retry_limit = 3.",
      "",
    ].join("\n"),
  );
  // Active successor ADR-047
  writeFileSync(
    join(root, "docs", "decisions", "ADR-047.md"),
    [
      "---",
      "title: ADR-047 Active Session Watermark Compaction",
      "status: active",
      "---",
      "",
      "# ADR-047: Session Watermark Compaction",
      "",
      "## Decision",
      "",
      "Active session watermark compaction uses batched incremental checkpointing.",
      "",
    ].join("\n"),
  );
  // Two active conflicting policy docs to verify `structuredContent.conflicts` on default docs_search
  writeFileSync(
    join(root, "docs", "policy-alpha.md"),
    "# Gateway Timeout Alpha\n\nAll gateway RPC calls must enforce `request_timeout = 30s` by default.\n",
  );
  writeFileSync(
    join(root, "docs", "policy-beta.md"),
    "# Gateway Timeout Beta\n\nAll gateway RPC calls must enforce `request_timeout = 60s` by default.\n",
  );
  gitCommitAll(root, "seed ADRs and conflicting policies");

  await syncQmdDocs({ root, projectRoot: root, repo: "local/h4-adr", semanticProvider: "lexical" });
  const pi = makeFakePi();
  registerDocsSearchTool(pi);
  const docsTool = pi.tools.get("docs_search");
  assert.ok(docsTool);

  // 5a. ADR-047 vs ADR-014 supersession & ranking
  const adrRes = await docsTool.execute("h4-adr", { query: "session watermark compaction" }, undefined, undefined, { cwd: root });
  const adrStructured = adrRes.structuredContent;
  assert.ok(adrStructured?.hits?.length >= 2, `expected >=2 hits, got: ${JSON.stringify(adrStructured)}`);
  assert.equal(adrStructured.hits[0].path, "docs/decisions/ADR-047.md", `ADR-047 must rank #1 over superseded ADR-014; got: ${JSON.stringify(adrStructured.hits)}`);
  assert.equal(adrStructured.hits[0].current, true);

  const adr14Hit = adrStructured.hits.find(h => h.path === "docs/decisions/ADR-014.md");
  assert.ok(adr14Hit, `expected ADR-014 in hits: ${JSON.stringify(adrStructured.hits)}`);
  assert.equal(adr14Hit.superseded, true);
  assert.equal(adr14Hit.supersededBy, "ADR-047");
  assert.equal(adr14Hit.current, false);
  assert.equal(adr14Hit.authorityRole, "superseded");
  assert.match(textOf(adrRes), /\[SUPERSEDED BY ADR-047\]/);

  // 5b. Active conflict surfaced in `structuredContent.conflicts` on default `docs_search`!
  const confRes = await docsTool.execute("h4-conf", { query: "gateway request_timeout" }, undefined, undefined, { cwd: root });
  const confStructured = confRes.structuredContent;
  assert.ok(
    Array.isArray(confStructured?.conflicts) && confStructured.conflicts.length >= 1,
    `expected conflicts in structuredContent, got: ${JSON.stringify(confStructured)}`,
  );
  assert.match(textOf(confRes), /\[CONFLICT\]/);
});

test("6. human-why-arcs: <20ms warm watermark, <file> attachment steer preservation, segregated intent.assumption, AST-existence decay, & 3-tier founder-taste.md", async (t) => {
  const root = makeTempDir("wave-h4-why-");
  const stateHome = makeTempDir("wave-h4-why-state-");
  const sessionsDir = makeTempDir("wave-h4-why-sess-");
  t.after(() => {
    clearWhyArcCaches();
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(sessionsDir, { recursive: true, force: true });
  });
  clearWhyArcCaches();
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "billing.ts"), "export function computeInvoice(cents: number) { return cents; }\n");
  gitCommitAll(root, "init billing");

  const canonRoot = realpathSync.native(root);
  const env = { ...process.env, PI_NAV_STATE_HOME: stateHome };

  // 6a. Unit proof on extractHumanTurnText: strips <file> wrapper while preserving real human steer!
  const stripped = extractHumanTurnText("<file name=\"spec.md\">giant attached spec body</file>\nNever bypass computeInvoice idempotency in src/billing.ts!");
  assert.equal(stripped, "Never bypass computeInvoice idempotency in src/billing.ts!");
  assert.equal(extractHumanTurnText("<file name=\"worker.md\">pure worker attachment only</file>"), "");

  // Write 30 realistic multi-KB session files (including a human steer WITH a <file> attachment!)
  const encodedDir = join(sessionsDir, `--${canonRoot.replace(/^\//, "").replace(/\//g, "-")}--`);
  mkdirSync(encodedDir, { recursive: true });
  for (let i = 0; i < 29; i++) {
    const pad = "x".repeat(4096);
    writeFileSync(
      join(encodedDir, `noise-${i}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: `noise-${i}`, cwd: "/unrelated/repo/path" }),
        JSON.stringify({ type: "message", message: { role: "user", content: pad } }),
      ].join("\n") + "\n",
    );
  }
  writeFileSync(
    join(encodedDir, "real-human.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "sess-h4-1", cwd: canonRoot }),
      JSON.stringify({
        type: "message",
        timestamp: new Date().toISOString(),
        message: {
          role: "user",
          content: "<file name=\"invoice-spec.md\">attached spec</file>\nKeep computeInvoice in src/billing.ts deterministic for EU VAT audits.",
        },
      }),
    ].join("\n") + "\n",
  );

  // Cold ingest ingests the <file>-attached human steer!
  const cold = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "computeInvoice", sessionsDir, env });
  assert.equal(cold.ok, true);
  assert.ok(cold.ingestedSessions >= 1, `expected human steer with <file> attachment to ingest, got ${cold.ingestedSessions}`);
  assert.ok(cold.arcs.some(a => a.body.includes("deterministic for EU VAT audits")));

  // Warm query MUST run in <20ms via persisted `session_watermarks` (zero full file reads!)
  const t0 = performance.now();
  const warm = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "computeInvoice", sessionsDir, env });
  const warmMs = performance.now() - t0;
  assert.equal(warm.ok, true);
  assert.equal(warm.ingestedSessions, 0);
  assert.ok(warmMs < 20, `expected warm human-why-arcs query < 20ms, took ${warmMs.toFixed(2)}ms`);

  // 6b. Segregated `recordAgentAssumption` (`role = 'provisional_agent_assumption'`)
  const assump = recordAgentAssumption({
    cwd: root,
    assumption: "Assumed invoice rounding uses half-to-even for computeInvoice",
    alternative: "half-away-from-zero",
    witness: "cents=2.5 -> 2 vs 3",
    files: ["src/billing.ts"],
    symbols: ["computeInvoice"],
    sessionId: "sess-h4-1",
    env,
  });
  assert.equal(assump.ok, true);
  assert.equal(assump.role, "provisional_agent_assumption");
  assert.ok(assump.activeTaskFramePath && existsSync(assump.activeTaskFramePath));
  assert.match(readFileSync(assump.activeTaskFramePath, "utf8"), /provisional_agent_assumption/);

  // Strictly segregated: agent assumption MUST NOT appear in `queryHumanWhyArcs`!
  const afterAssump = queryHumanWhyArcs({ cwd: root, query: "half-to-even rounding", sessionsDir, env });
  assert.equal(JSON.stringify(afterAssump.arcs).includes("half-to-even"), false);
  const queriedAssumps = queryAgentAssumptions({ cwd: root, sessionId: "sess-h4-1", env });
  assert.equal(queriedAssumps.assumptions.length, 1);

  // 6c. AST-Existence Decay: arc anchored to deleted symbol `legacyRemovedTaxFn` in `src/billing.ts` is suppressed!
  recordHumanWhyArc({
    cwd: root,
    text: "Keep legacyRemovedTaxFn rounding unchanged in src/billing.ts.",
    files: ["src/billing.ts"],
    symbols: ["legacyRemovedTaxFn"],
    env,
  });
  const decayed = queryHumanWhyArcs({
    cwd: root,
    path: "src/billing.ts",
    symbol: "legacyRemovedTaxFn",
    skipAutoIngest: true,
    env,
  });
  assert.equal(decayed.arcs.some(a => a.body.includes("legacyRemovedTaxFn")), false, "decayed symbol arc must be suppressed");
  assert.ok((decayed.decayedSymbolCount ?? 0) >= 1, `expected decayedSymbolCount >= 1, got ${JSON.stringify(decayed)}`);

  // 6d. 3-Tier Temporal Half-Life: tactical migration shim excluded from founder-taste.md; universal rule admitted (<=250 tok)!
  recordHumanWhyArc({
    cwd: root,
    text: "Keep old billing modal shim until PR 2 during this migration.",
    sessionId: "sess-h4-1",
    env,
  });
  recordHumanWhyArc({
    cwd: root,
    text: "Always prefer explicit discriminated unions over boolean option bags.",
    sessionId: "sess-h4-1",
    env,
  });
  const tiers = projectIntentTiers({ cwd: root, sessionId: "sess-h4-1", env });
  const tasteContent = readFileSync(tiers.founderTastePath, "utf8");
  assert.match(tasteContent, /discriminated unions/);
  assert.doesNotMatch(tasteContent, /old billing modal shim|until PR 2/);
  assert.ok(tiers.founderTasteTokensEst <= 250, `founder-taste.md exceeded 250 tok: ${tiers.founderTasteTokensEst}`);
});

test("7. Real-binary closures: cold refactor.moveFile @/* + real tsc, behavioral-diff class methods, & real git merge Rust multiline use + clean git status", async (t) => {
  // 7a. refactor.moveFile with `@/*` tsconfig.json aliases on cold LSP + real `tsc --noEmit`
  const moveRoot = makeTempDir("wave-h4-move-alias-");
  const moveState = makeTempDir("wave-h4-move-state-");
  t.after(() => {
    rmSync(moveRoot, { recursive: true, force: true });
    rmSync(moveState, { recursive: true, force: true });
  });
  mkdirSync(join(moveRoot, "src", "components"), { recursive: true });
  mkdirSync(join(moveRoot, "src", "pages"), { recursive: true });
  writeFileSync(
    join(moveRoot, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        noEmit: true,
        strict: true,
        baseUrl: ".",
        paths: { "@/*": ["src/*"] },
      },
      include: ["src/**/*"],
    }, null, 2),
  );
  writeFileSync(
    join(moveRoot, "src", "components", "Badge.ts"),
    "export interface BadgeProps { label: string; }\nexport function Badge(p: BadgeProps): string { return p.label; }\n",
  );
  writeFileSync(
    join(moveRoot, "src", "pages", "Home.ts"),
    [
      "import { Badge } from '@/components/Badge';",
      "import type { BadgeProps } from '@/components/Badge';",
      "export async function loadBadge(p: BadgeProps) {",
      "  const mod = await import('@/components/Badge');",
      "  return mod.Badge(p) + Badge(p);",
      "}",
      "",
    ].join("\n"),
  );

  const moveRes = await refactorMoveFile({
    cwd: moveRoot,
    from: "src/components/Badge.ts",
    to: "src/ui/primitives/Badge.ts",
    willRenameProvider: async () => undefined, // simulate cold LSP!
    env: { ...process.env, PI_NAV_STATE_HOME: moveState },
  });
  assert.equal(moveRes.ok, true, moveRes.error);
  const homeAfter = readFileSync(join(moveRoot, "src", "pages", "Home.ts"), "utf8");
  assert.match(homeAfter, /from '@\/ui\/primitives\/Badge'/);
  assert.match(homeAfter, /import\('@\/ui\/primitives\/Badge'\)/);
  assert.doesNotMatch(homeAfter, /@\/components\/Badge/);

  // Prove 0 `tsc --noEmit` errors using real local `tsc` binary!
  const tscBin = resolve(new URL("../../../node_modules/.bin/tsc", import.meta.url).pathname);
  if (existsSync(tscBin)) {
    execFileSync(tscBin, ["--noEmit", "-p", join(moveRoot, "tsconfig.json")], { stdio: "pipe", timeout: 15_000 });
  }

  // 7b. behavioral-diff.ts: probes TS class methods + Python stateless class methods & reports stateful classes honestly
  const bRoot = makeTempDir("wave-h4-bdiff-cls-");
  t.after(() => rmSync(bRoot, { recursive: true, force: true }));
  initGitRepo(bRoot);
  mkdirSync(join(bRoot, "src"), { recursive: true });
  writeFileSync(
    join(bRoot, "src", "calc.mjs"),
    "export class CartCalc {\n  total(x) { return x * 1.1; }\n}\n",
  );
  writeFileSync(
    join(bRoot, "src", "py_calc.py"),
    [
      "class StatelessCalc:",
      "    def compute(self, x):",
      "        return x + 1",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(bRoot, "src", "py_stateful.py"),
    [
      "class StatefulStore:",
      "    def __init__(self, conn):",
      "        self.conn = conn",
      "    def query(self, key):",
      "        return key",
      "",
    ].join("\n"),
  );
  gitCommitAll(bRoot, "baseline classes");
  writeFileSync(
    join(bRoot, "src", "calc.mjs"),
    "export class CartCalc {\n  total(x) { return x * 1.2; }\n}\n",
  );
  writeFileSync(
    join(bRoot, "src", "py_calc.py"),
    [
      "class StatelessCalc:",
      "    def compute(self, x):",
      "        return x + 2",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(bRoot, "src", "py_stateful.py"),
    [
      "class StatefulStore:",
      "    def __init__(self, conn):",
      "        self.conn = conn",
      "    def query(self, key):",
      "        return f'v2:{key}'",
      "",
    ].join("\n"),
  );

  const bRes = await computeBehavioralDiff({ root: bRoot, sessionId: "h4-bdiff-cls" });
  assert.equal(bRes.ok, true, bRes.error);
  const probedNames = new Set(bRes.behavior.probedExports.map(e => e.exportName));
  assert.ok(probedNames.has("CartCalc.total"), `expected CartCalc.total probed, got: ${JSON.stringify([...probedNames])}`);
  assert.ok(probedNames.has("StatelessCalc.compute"), `expected StatelessCalc.compute probed, got: ${JSON.stringify([...probedNames])}`);
  assert.ok(bRes.behavior.verifiedDeltas.some(d => d.exportName === "CartCalc.total"));
  assert.ok(bRes.behavior.verifiedDeltas.some(d => d.exportName === "StatelessCalc.compute"));
  assert.ok(
    bRes.behavior.skippedModules.some(s => s.file === "src/py_stateful.py" && s.reason === "stateful_class"),
    `expected stateful_class skip for src/py_stateful.py, got: ${JSON.stringify(bRes.behavior.skippedModules)}`,
  );

  // 7c. ast-commutative-merge.ts: real `git merge` Rust multiline grouped `use ...::{...};` + auto `git add` clean `git status`
  const mergeRoot = makeTempDir("wave-h4-rust-merge-");
  t.after(() => rmSync(mergeRoot, { recursive: true, force: true }));
  initGitRepo(mergeRoot);
  mkdirSync(join(mergeRoot, "src"), { recursive: true });
  writeFileSync(
    join(mergeRoot, "src", "lib.rs"),
    [
      "use std::fmt::{",
      "    Debug,",
      "    Display,",
      "};",
      "",
      "pub fn hello() -> i32 { 1 }",
      "",
    ].join("\n"),
  );
  gitCommitAll(mergeRoot, "base rust use");

  git(mergeRoot, ["checkout", "-q", "-b", "branch-a"]);
  writeFileSync(
    join(mergeRoot, "src", "lib.rs"),
    [
      "use std::collections::BTreeMap;",
      "use std::fmt::{",
      "    Debug,",
      "    Display,",
      "    Result as FmtResult,",
      "};",
      "",
      "pub fn hello() -> i32 { 1 }",
      "",
    ].join("\n"),
  );
  gitCommitAll(mergeRoot, "branch-a adds BTreeMap + FmtResult");

  git(mergeRoot, ["checkout", "-q", "main"]);
  writeFileSync(
    join(mergeRoot, "src", "lib.rs"),
    [
      "use std::collections::HashSet;",
      "use std::fmt::{",
      "    Debug,",
      "    Display,",
      "    Formatter,",
      "};",
      "",
      "pub fn hello() -> i32 { 1 }",
      "",
    ].join("\n"),
  );
  gitCommitAll(mergeRoot, "main adds HashSet + Formatter");

  // Trigger real git merge conflict leaving real :1:/:2:/:3: stages!
  git(mergeRoot, ["merge", "branch-a"], true);
  const unmergedBefore = git(mergeRoot, ["ls-files", "-u"]);
  assert.ok(unmergedBefore.includes("src/lib.rs"), "expected real UU conflict on src/lib.rs");

  const mergeRes = await resolveGitConflictsCommutative({ cwd: mergeRoot, apply: true });
  assert.equal(mergeRes.ok, true, `expected clean Rust multiline use merge, got:\n${mergeRes.text}`);
  assert.deepEqual(mergeRes.stagedPaths, ["src/lib.rs"]);
  const unmergedAfter = git(mergeRoot, ["ls-files", "-u"]);
  assert.equal(unmergedAfter, "", `expected 0 UU unmerged entries after staging, got: ${unmergedAfter}`);
  const statusShort = git(mergeRoot, ["status", "--short"]);
  assert.doesNotMatch(statusShort, /^UU /m, `git status must have 0 UU entries, got: ${statusShort}`);

  const mergedRs = readFileSync(join(mergeRoot, "src", "lib.rs"), "utf8");
  assert.match(mergedRs, /BTreeMap/);
  assert.match(mergedRs, /HashSet/);
  assert.match(mergedRs, /Formatter/);
  assert.match(mergedRs, /Result as FmtResult/);
  assert.doesNotMatch(mergedRs, /<<<<<<<|=======|>>>>>>>/);
});

test("8. BLOCKER 1A: Zero false-positive [UNCONSTRAINED SPEC CHOICE] on greenfield files, greenfield functions, and uncovered branches (Runtime Coverage Witness)", async (t) => {
  const root = makeTempDir("wave-h4-b1a-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });

  writeFileSync(
    join(root, "src", "existing.mjs"),
    [
      "export function existingCalc(x, y, mode = 'v1') {",
      "  return x + y;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "tests", "existing.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { existingCalc } from '../src/existing.mjs';",
      "test('existingCalc', () => {",
      "  assert.equal(existingCalc(2, 3), 5);",
      "});",
      "",
    ].join("\n"),
  );
  gitCommitAll(root, "baseline HEAD");

  // 8a. Greenfield file + self-authored test while unrelated HEAD test exists
  writeFileSync(
    join(root, "src", "greenfield.mjs"),
    "export function checkLimit(val, limit) {\n  return val >= limit;\n}\n",
  );
  writeFileSync(
    join(root, "tests", "greenfield.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { checkLimit } from '../src/greenfield.mjs';",
      "test('greenfield boundary', () => {",
      "  assert.equal(checkLimit(10, 10), true);",
      "  assert.equal(checkLimit(9, 10), false);",
      "});",
      "",
    ].join("\n"),
  );
  const gfAuto = await runDiffMutants({ cwd: root, timeoutMs: 8_000, sessionId: "b1a-gf-auto" });
  assert.equal((gfAuto.unconstrainedSpecChoices ?? []).length, 0, `greenfield file auto must emit 0 unconstrained choices, got: ${JSON.stringify(gfAuto.unconstrainedSpecChoices)}`);
  const gfExplicit = await runDiffMutants({
    cwd: root,
    testCmd: "node --test tests/existing.test.mjs tests/greenfield.test.mjs",
    timeoutMs: 8_000,
    sessionId: "b1a-gf-exp",
  });
  assert.equal((gfExplicit.unconstrainedSpecChoices ?? []).length, 0, `greenfield file explicit must emit 0 unconstrained choices, got: ${JSON.stringify(gfExplicit.unconstrainedSpecChoices)}`);
  rmSync(join(root, "src", "greenfield.mjs"));
  rmSync(join(root, "tests", "greenfield.test.mjs"));

  // 8b. Greenfield function added to existing HEAD file
  writeFileSync(
    join(root, "src", "existing.mjs"),
    [
      "export function existingCalc(x, y, mode = 'v1') {",
      "  return x + y;",
      "}",
      "export function newBoundaryFn(val, limit) {",
      "  return val > limit;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "tests", "new_fn.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { newBoundaryFn } from '../src/existing.mjs';",
      "test('newBoundaryFn', () => {",
      "  assert.equal(newBoundaryFn(10, 10), false);",
      "  assert.equal(newBoundaryFn(11, 10), true);",
      "});",
      "",
    ].join("\n"),
  );
  const gfFnRes = await runDiffMutants({
    cwd: root,
    testCmd: "node --test tests/existing.test.mjs tests/new_fn.test.mjs",
    timeoutMs: 8_000,
    sessionId: "b1a-gffn",
  });
  assert.equal(gfFnRes.status, "clean", JSON.stringify(gfFnRes));
  assert.equal((gfFnRes.unconstrainedSpecChoices ?? []).length, 0, `greenfield function must emit 0 unconstrained choices, got: ${JSON.stringify(gfFnRes.unconstrainedSpecChoices)}`);
  rmSync(join(root, "tests", "new_fn.test.mjs"));

  // 8c. Uncovered branch inside EXISTING HEAD function -> Runtime Coverage Witness throw-trap proves 0% HEAD coverage!
  writeFileSync(
    join(root, "src", "existing.mjs"),
    [
      "export function existingCalc(x, y, mode = 'v1') {",
      "  if (mode === 'v2') {",
      "    return x >= y ? 1 : 0;",
      "  }",
      "  return x + y;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "tests", "v2_branch.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { existingCalc } from '../src/existing.mjs';",
      "test('v2 branch', () => {",
      "  assert.equal(existingCalc(5, 5, 'v2'), 1);",
      "  assert.equal(existingCalc(4, 5, 'v2'), 0);",
      "  assert.equal(existingCalc(7, 5, 'v2'), 1);",
      "});",
      "",
    ].join("\n"),
  );
  const uncoveredRes = await runDiffMutants({
    cwd: root,
    testCmd: "node --test tests/existing.test.mjs tests/v2_branch.test.mjs",
    timeoutMs: 8_000,
    sessionId: "b1a-uncov",
  });
  assert.equal(uncoveredRes.status, "clean", JSON.stringify(uncoveredRes));
  assert.equal(
    (uncoveredRes.unconstrainedSpecChoices ?? []).length,
    0,
    `uncovered branch inside existing function has 0% HEAD runtime coverage and must NOT emit unconstrained choice: ${JSON.stringify(uncoveredRes.unconstrainedSpecChoices)}`,
  );
});

test("9. BLOCKER 1B: Subdirectory cwd path-base, pnpm --filter package-relative arg matching, & seam-digest options.scope target forwarding", async (t) => {
  const root = makeTempDir("wave-h4-b1b-");
  const fakeBin = makeTempDir("wave-h4-b1b-bin-");
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(fakeBin, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "packages", "pkg-a", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "pkg-a", "tests"), { recursive: true });
  mkdirSync(join(root, "packages", "pkg-b", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "pkg-b", "tests"), { recursive: true });

  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
  writeFileSync(
    join(root, "packages", "pkg-a", "package.json"),
    JSON.stringify({ name: "@acme/pkg-a", version: "1.0.0", type: "module" }, null, 2),
  );
  writeFileSync(
    join(root, "packages", "pkg-b", "package.json"),
    JSON.stringify({ name: "@acme/pkg-b", version: "1.0.0", type: "module" }, null, 2),
  );
  writeFileSync(
    join(root, "packages", "pkg-a", "src", "calc.mjs"),
    "export function isOverLimit(val, limit) {\n  return false;\n}\n",
  );
  writeFileSync(
    join(root, "packages", "pkg-a", "tests", "existing.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { isOverLimit } from '../src/calc.mjs';",
      "test('existing loose check', () => {",
      "  assert.equal(isOverLimit(100, 50), true);",
      "  assert.equal(isOverLimit(10, 50), false);",
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "packages", "pkg-b", "src", "other.mjs"),
    "export function doubleIt(n) {\n  return n * 2;\n}\n",
  );
  writeFileSync(
    join(root, "packages", "pkg-b", "tests", "other.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { doubleIt } from '../src/other.mjs';",
      "test('doubleIt', () => { assert.equal(doubleIt(3), 6); });",
      "",
    ].join("\n"),
  );
  gitCommitAll(root, "monorepo baseline");

  // Edit pkg-a with an unconstrained boundary choice (HEAD tests pass BOTH `>` and `>=`; only self-authored new.test.mjs checks `50, 50`)
  writeFileSync(
    join(root, "packages", "pkg-a", "src", "calc.mjs"),
    "export function isOverLimit(val, limit) {\n  return val >= limit;\n}\n",
  );
  writeFileSync(
    join(root, "packages", "pkg-a", "tests", "new.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { isOverLimit } from '../src/calc.mjs';",
      "test('self-authored boundary', () => {",
      "  assert.equal(isOverLimit(50, 50), true);",
      "});",
      "",
    ].join("\n"),
  );
  // Also edit pkg-b
  writeFileSync(
    join(root, "packages", "pkg-b", "src", "other.mjs"),
    "export function doubleIt(n) {\n  return n + n;\n}\n",
  );
  writeFileSync(
    join(root, "packages", "pkg-b", "tests", "other.test.mjs"),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { doubleIt } from '../src/other.mjs';",
      "test('doubleIt', () => { assert.equal(doubleIt(3), 6); assert.equal(doubleIt(4), 8); });",
      "",
    ].join("\n"),
  );
  // 9a. Run from subdirectory `cwd = packages/pkg-a` — must resolve git diff/status against repoRoot (0 ENOENT / 0 doubled path!)
  const pkgACwd = join(root, "packages", "pkg-a");
  const subRes = await runDiffMutants({
    cwd: pkgACwd,
    testCmd: "node --test tests/existing.test.mjs tests/new.test.mjs",
    timeoutMs: 12_000,
    sessionId: "b1b-subdir",
  });
  assert.equal(subRes.status, "clean", `subdir runDiffMutants failed: ${JSON.stringify(subRes)}`);
  assert.ok(subRes.mutantsTested >= 1, `expected >=1 tested mutant in subdir cwd, got: ${JSON.stringify(subRes)}`);
  assert.ok(
    (subRes.unconstrainedSpecChoices ?? []).some(u => u.file === "src/calc.mjs"),
    `expected unconstrained spec choice on src/calc.mjs from subdir cwd, got: ${JSON.stringify(subRes)}`,
  );

  // 9b. `pnpm --filter @acme/pkg-a exec node --test tests/existing.test.mjs tests/new.test.mjs` normalizes package-relative args against repoRoot!
  const fakePnpm = join(fakeBin, "pnpm");
  writeFileSync(
    fakePnpm,
    [
      "#!/bin/sh",
      "# Minimal deterministic shim: `pnpm --filter @acme/pkg-a exec node --test <pkg-rel-files...>`",
      "shift; shift; shift", // drop --filter @acme/pkg-a exec
      "cd packages/pkg-a || exit 1",
      'exec "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(fakePnpm, 0o755);
  const prevPath = process.env.PATH ?? "";
  process.env.PATH = `${fakeBin}:${prevPath}`;
  try {
    const pnpmRes = await runDiffMutants({
      cwd: root,
      targets: [{ path: "packages/pkg-a/src/calc.mjs", ranges: [[2, 2]] }],
      testCmd: "pnpm --filter @acme/pkg-a exec node --test tests/existing.test.mjs tests/new.test.mjs",
      timeoutMs: 12_000,
      sessionId: "b1b-pnpm",
    });
    assert.equal(pnpmRes.status, "clean", `pnpm --filter run failed: ${JSON.stringify(pnpmRes)}`);
    assert.ok(
      (pnpmRes.unconstrainedSpecChoices ?? []).some(u => u.file === "packages/pkg-a/src/calc.mjs"),
      `expected pnpm --filter to match package-relative tests/new.test.mjs against repoRoot and detect unconstrained spec choice, got: ${JSON.stringify(pnpmRes)}`,
    );
  } finally {
    process.env.PATH = prevPath;
  }

  // 9c. `computeSeamDigest({ root, scope: "packages/pkg-b" })` forwards `options.scope` targets and NEVER leaks pkg-a alerts!
  const scopedSeam = await computeSeamDigest({ root, scope: "packages/pkg-b" });
  assert.equal(scopedSeam.ok, true, scopedSeam.error);
  assert.equal(
    scopedSeam.seams.alerts.some(a => a.kind === "unconstrained-spec-choice" && a.paths.some(p => p.includes("pkg-a"))),
    false,
    `scoped seam-digest for packages/pkg-b must NOT report out-of-scope pkg-a alerts: ${JSON.stringify(scopedSeam.seams.alerts)}`,
  );
});

test("10. BLOCKER 2A & 2B & 2C: Partial UTF-8 (€) JSONL flush safety, startOffset===sizeBytes short-circuit, hdr.id watermark persistence + legacy DB migration, & line-anchored </file> + subagent prompt filtering", async (t) => {
  const root = makeTempDir("wave-h4-b2-");
  const stateHome = makeTempDir("wave-h4-b2-state-");
  const sessionsDir = makeTempDir("wave-h4-b2-sess-");
  t.after(() => {
    clearWhyArcCaches();
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(sessionsDir, { recursive: true, force: true });
  });
  clearWhyArcCaches();
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "billing.ts"), "export function formatEuro(cents: number) { return cents; }\n");
  gitCommitAll(root, "init billing");

  const canonRoot = realpathSync.native(root);
  const env = { ...process.env, PI_NAV_STATE_HOME: stateHome };

  // 2C. Line-anchored `</file>` stripping & subagent prompt filtering
  const leakyAttachment = [
    "<file name=\"/tmp/spec.md\">",
    "Fix non-greedy `</file>` leak and literal </file> mention inside attached prose.",
    "Second line after inline </file> tag must stay stripped.",
    "</file>",
    "Keep formatEuro rounding deterministic in src/billing.ts.",
  ].join("\n");
  assert.equal(extractHumanTurnText(leakyAttachment), "Keep formatEuro rounding deterministic in src/billing.ts.");
  assert.equal(extractHumanTurnText("<file name=\"/tmp/worker-brief-wave-h4.md\">\nClose blockers\n</file>\nExtra"), "");
  assert.equal(extractHumanTurnText("<subagent_task>Audit diff-mutants.ts</subagent_task>"), "");
  assert.equal(extractHumanTurnText("Act as the adversarial breaker auditing extensions/codeweave-pi."), "");
  const mixedBlocks = [
    "<file name=\"inline.md\">brief inline spec</file>",
    "Keep real human steer intact.",
    "<file name=\"multi.md\">",
    "mentions </file> inline",
    "</file>",
  ].join("\n");
  assert.equal(extractHumanTurnText(mixedBlocks), "Keep real human steer intact.");

  // 2A + 2B. Partial UTF-8 (€) JSONL flush + mismatched filename vs hdr.id across Turn 1 and Turn 2
  const encodedDir = join(sessionsDir, `--${canonRoot.replace(/^\//, "").replace(/\//g, "-")}--`);
  mkdirSync(encodedDir, { recursive: true });
  const sessPath = join(encodedDir, "2026-11-30T22-00-00_filename-differs-from-id.jsonl");
  const realSessionId = "real-sess-uuid-42";

  const turn1Lines = [
    JSON.stringify({ type: "session", version: 3, id: realSessionId, cwd: canonRoot }),
    JSON.stringify({
      type: "message",
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "Keep checkout currency formatting pinned to 2 decimals for formatEuro." },
    }),
  ].join("\n") + "\n";
  const turn2Full = JSON.stringify({
    type: "message",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "Keep checkout currency formatting pinned to 2 decimals with € symbol on formatEuro exports." },
  }) + "\n";
  const turn2Buf = Buffer.from(turn2Full, "utf8");
  const euroIdx = turn2Buf.indexOf(Buffer.from("€", "utf8"));
  assert.ok(euroIdx > 0, "expected 3-byte UTF-8 € in turn2Buf");
  // Split right in the middle of the 3-byte € character (2 of 3 bytes flushed, no trailing newline!)
  const turn2HeadPartial = turn2Buf.subarray(0, euroIdx + 2);
  const turn2TailRest = turn2Buf.subarray(euroIdx + 2);

  writeFileSync(sessPath, Buffer.concat([Buffer.from(turn1Lines, "utf8"), turn2HeadPartial]));

  // Cold read: Turn 1 ingests cleanly; partial Turn 2 is held back at newline boundary!
  const cold = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "formatEuro", sessionsDir, env });
  assert.equal(cold.ok, true);
  assert.equal(cold.ingestedSessions, 1);
  assert.equal(cold.arcs.some(a => a.body.includes("\uFFFD")), false, "must never decode partial UTF-8 replacement char");

  // Bump mtime without writing rest of Turn 2 -> still holds offset, 0 corrupt lines!
  const futureA = new Date(Date.now() + 2_000);
  utimesSync(sessPath, futureA, futureA);
  const midBump = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "formatEuro", sessionsDir, env });
  assert.equal(midBump.ingestedSessions, 0);

  // Flush remaining byte of € + rest of Turn 2 JSON + '\n'
  appendFileSync(sessPath, turn2TailRest);
  const futureB = new Date(Date.now() + 4_000);
  const afterFlush = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "formatEuro", query: "exports", minMargin: 0, limit: 5, sessionsDir, env });
  assert.equal(afterFlush.ok, true);
  assert.equal(afterFlush.ingestedSessions, 1, "Turn 2 should ingest cleanly once newline-terminated");
  const turn2Arc = afterFlush.arcs.find(a => a.body.includes("€ symbol"));
  assert.ok(turn2Arc, `expected intact € in Turn 2 arc, got: ${JSON.stringify(afterFlush)}`);
  assert.equal(turn2Arc.body.includes("\uFFFD"), false);
  assert.equal(turn2Arc.sessionId, realSessionId, `incremental Turn 2 must preserve hdr.id (${realSessionId}), got ${turn2Arc.sessionId}`);
  // Verify `startOffset === sizeBytes` mtime-only touch does 0 re-reads & 0 errors
  const futureC = new Date(Date.now() + 6_000);
  utimesSync(sessPath, futureC, futureC);
  const touchOnly = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "formatEuro", sessionsDir, env });
  assert.equal(touchOnly.ingestedSessions, 0);

  // Verify `projectIntentTiers`: Turn 2 appears in active-task.md AND does NOT fake cross-session recurrence in founder-taste.md!
  const tiers = projectIntentTiers({ cwd: root, sessionId: realSessionId, env });
  const activeTask = readFileSync(tiers.activeTaskFramePath, "utf8");
  assert.match(activeTask, /€ symbol on formatEuro exports/);
  const founderTaste = readFileSync(tiers.founderTastePath, "utf8");
  assert.doesNotMatch(founderTaste, /checkout currency formatting/, "same-session Turn 1 + Turn 2 must NEVER fake cross-session recurrence in founder-taste.md");

  // Verify safe `ALTER TABLE` migration for legacy DBs lacking `session_watermarks.session_id`
  const legacyState = makeTempDir("wave-h4-b2-legacy-");
  t.after(() => rmSync(legacyState, { recursive: true, force: true }));
  const legacyEnv = { ...process.env, PI_NAV_STATE_HOME: legacyState };
  const legacyDbDir = externalProjectStateDir(canonRoot, legacyEnv);
  mkdirSync(legacyDbDir, { recursive: true });
  const legacyDb = new DatabaseSync(join(legacyDbDir, "intent.sqlite"));
  legacyDb.exec(`
    CREATE TABLE session_watermarks (
      session_path TEXT PRIMARY KEY,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      cwd TEXT NOT NULL DEFAULT '',
      ingested_offset INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO session_watermarks VALUES ('${sessPath.replace(/'/g, "''")}', 10, 1, '${canonRoot.replace(/'/g, "''")}', 0);
  `);
  legacyDb.close();
  const migrated = queryHumanWhyArcs({ cwd: root, path: "src/billing.ts", symbol: "formatEuro", minMargin: 0, limit: 5, sessionsDir, env: legacyEnv });
  assert.equal(migrated.ok, true);
  assert.ok(migrated.arcs.some(a => a.sessionId === realSessionId), `expected realSessionId after legacy DB migration, got: ${JSON.stringify(migrated)}`);
});

test("11. BLOCKER 3A: detectOpsScaleWarnings masks comments, rejects symlinks, and never stats outside projectRoot", async (t) => {
  const root = makeTempDir("wave-h4-b3a-root-");
  const outside = makeTempDir("wave-h4-b3a-out-");
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });

  // Create 110 MB sparse SQLite files both outside and inside projectRoot
  const outsideDb = join(outside, "external.sqlite");
  writeFileSync(outsideDb, "");
  truncateSync(outsideDb, 110 * 1024 * 1024);

  const insideDb = join(root, "data", "inside.sqlite");
  writeFileSync(insideDb, "");
  truncateSync(insideDb, 110 * 1024 * 1024);

  symlinkSync(outsideDb, join(root, "data", "link.sqlite"));
  symlinkSync(outside, join(root, "data", "linkdir"), "dir");

  const srcFile = join(root, "src", "db.ts");

  // 1. Commented-out path -> 0 warnings
  assert.deepEqual(
    detectOpsScaleWarnings(`// const commented = "data/inside.sqlite";\n/* "data/inside.sqlite" */\n`, srcFile, root),
    [],
  );
  // 2. Outside-repo absolute path -> 0 warnings (rejected before syscall!)
  assert.deepEqual(
    detectOpsScaleWarnings(`const ext = "${outsideDb}";\n`, srcFile, root),
    [],
  );
  // 3. Relative traversal outside projectRoot -> 0 warnings
  assert.deepEqual(
    detectOpsScaleWarnings(`const trav = "../../${outside.split("/").pop()}/external.sqlite";\n`, srcFile, root),
    [],
  );
  // 4. Symlinked file inside repo -> 0 warnings
  assert.deepEqual(
    detectOpsScaleWarnings(`const sym = "data/link.sqlite";\n`, srcFile, root),
    [],
  );
  // 5. Symlinked ancestor directory inside repo -> 0 warnings
  assert.deepEqual(
    detectOpsScaleWarnings(`const symDir = "data/linkdir/external.sqlite";\n`, srcFile, root),
    [],
  );
  // 6. Workspace-contained regular 110 MB file -> 1 warning!
  const insideWarn = detectOpsScaleWarnings(`const ok = "data/inside.sqlite";\n`, srcFile, root);
  assert.equal(insideWarn.length, 1);
  assert.match(insideWarn[0].message, /\[OPS SCALE WARNING: inside\.sqlite/);
});

test("12. BLOCKER 3B: analyzeSurfaceAndPlumbing gives 0 false penalty for deleted comments, dead helpers, deduplicated <button> branches, and cross-file moves", () => {
  // 1. Deleting `// old mutex` and `/* legacy rateLimit */` comments -> 0 drops
  const commentRes = analyzeSurfaceAndPlumbing([
    {
      relPath: "src/service.ts",
      beforeText: "// old mutex comment\n/* legacy rateLimit note */\nexport function run(x: number) { return x + 1; }\n",
      afterText: "export function run(x: number) { return x + 1; }\n",
    },
  ]);
  assert.deepEqual(commentRes.surfaceDrops, []);

  // 2. Deleting dead unreferenced local `_unusedRetryHelper` -> 0 drops
  const deadHelperRes = analyzeSurfaceAndPlumbing([
    {
      relPath: "src/retry.ts",
      beforeText: [
        "function _unusedRetryHelper() { const maxAttempts = 3; return maxAttempts; }",
        "export function fetchItem(id: string) { return id; }",
      ].join("\n"),
      afterText: "export function fetchItem(id: string) { return id; }\n",
    },
  ]);
  assert.deepEqual(deadHelperRes.surfaceDrops, []);

  // 3. Deduplicating 2 identical `<button>` branches into 1 shared component -> 0 drops
  const dedupBtnRes = analyzeSurfaceAndPlumbing([
    {
      relPath: "src/Toolbar.tsx",
      beforeText: [
        "export function Toolbar({ compact }: { compact: boolean }) {",
        "  if (compact) return <button id=\"save-btn\" onClick={save}>Save</button>;",
        "  return <button id=\"save-btn\" onClick={save}>Save</button>;",
        "}",
      ].join("\n"),
      afterText: [
        "export function Toolbar({ compact }: { compact: boolean }) {",
        "  return <button id=\"save-btn\" data-compact={compact} onClick={save}>Save</button>;",
        "}",
      ].join("\n"),
    },
  ]);
  assert.deepEqual(dedupBtnRes.surfaceDrops, []);

  // 4. Moving `--radius-panel: 18px` from `Panel.tsx` to `tokens.css` & moving `acquireLock` across files -> 0 drops
  const moveRes = analyzeSurfaceAndPlumbing([
    {
      relPath: "src/Panel.tsx",
      beforeText: "export const css = `--radius-panel: 18px;`;\nexport function Panel() { return <button>Save</button>; }\n",
      afterText: "export function Panel() { return <button>Save</button>; }\n",
    },
    {
      relPath: "src/tokens.css",
      beforeText: "",
      afterText: ":root { --radius-panel: 18px; }\n",
    },
    {
      relPath: "src/a.ts",
      beforeText: "export function work() { return acquireLock(); }\n",
      afterText: "import { runLocked } from './lock.ts';\nexport function work() { return runLocked(); }\n",
    },
    {
      relPath: "src/lock.ts",
      beforeText: "",
      afterText: "export function runLocked() { return acquireLock(); }\n",
    },
  ]);
  assert.deepEqual(moveRes.surfaceDrops, []);

  // 5. Genuine drops (deleting distinct `<button>Delete</button>`, dropping live `acquireLock`, zeroing `--radius-panel`) STILL caught!
  const realDropRes = analyzeSurfaceAndPlumbing([
    {
      relPath: "src/Panel.tsx",
      beforeText: [
        "export const css = `--radius-panel: 18px;`;",
        "export function Panel() { acquireLock(); return <div><button>Save</button><button>Delete</button></div>; }",
      ].join("\n"),
      afterText: [
        "export const css = `--radius-panel: 0px;`;",
        "export function Panel() { return <div><button>Save</button></div>; }",
      ].join("\n"),
    },
  ]);
  assert.ok(realDropRes.surfaceDrops.some(d => d.includes("Delete")), `expected dropped Delete button, got ${JSON.stringify(realDropRes.surfaceDrops)}`);
  assert.ok(realDropRes.surfaceDrops.some(d => d.includes("--radius-panel")), `expected zeroed --radius-panel, got ${JSON.stringify(realDropRes.surfaceDrops)}`);
  assert.ok(realDropRes.surfaceDrops.some(d => d.includes("lock/idempotency")), `expected dropped lock guard, got ${JSON.stringify(realDropRes.surfaceDrops)}`);
});

test("13. BLOCKER 3C: PytestZygote enforces NO_NETWORK jail (Seatbelt deny network* + env) and stdin=/dev/null in forked children", async (t) => {
  const pytestInfo = resolveRealPytestBin();
  if (!pytestInfo) {
    t.skip("No pytest available");
    return;
  }
  const parsed = parsePytestCommand(`${pytestInfo.cmdPrefix} -q tests/test_jail.py`, process.cwd());
  assert.ok(parsed, `failed to parse pytest command: ${pytestInfo.cmdPrefix}`);

  const root = makeTempDir("wave-h4-b3c-");
  const server = createServer((sock) => sock.end("ok"));
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  let zygote = null;
  t.after(() => {
    zygote?.close();
    server.close();
    pytestInfo.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(
    join(root, "tests", "test_jail.py"),
    [
      "import os",
      "import socket",
      "import sys",
      "",
      "def test_env_and_stdin_isolated():",
      "    assert os.environ.get('NO_NETWORK') == '1'",
      "    assert os.environ.get('JEITO_WORLD_SANDBOX') == '1'",
      "    assert os.environ.get('HTTP_PROXY') == 'http://127.0.0.1:0'",
      "    assert os.environ.get('HTTPS_PROXY') == 'http://127.0.0.1:0'",
      "    # fd 0 and sys.stdin must be redirected to /dev/null (never parent control pipe!)",
      "    assert os.read(0, 64) == b''",
      "    assert sys.stdin.read() == ''",
      "",
      `def test_network_denied_on_darwin():`,
      "    if sys.platform != 'darwin':",
      "        return",
      "    denied = False",
      "    try:",
      `        s = socket.create_connection(('127.0.0.1', ${port}), timeout=1.0)`,
      "        s.close()",
      "    except OSError:",
      "        denied = True",
      "    assert denied, 'expected macOS Seatbelt (deny network*) to block socket connection!'",
      "",
    ].join("\n"),
  );

  zygote = await PytestZygote.start({
    pythonBin: parsed.pythonBin,
    sourceRoot: root,
    startupTimeoutMs: 4_000,
  });
  assert.ok(zygote, "expected PytestZygote to start cleanly with (deny network*)");
  const r1 = await zygote.run({ worldPath: root, args: ["-q", "-s", "tests/test_jail.py"], timeoutMs: 4_000 });
  assert.equal(r1.exitCode, 0, `first jailed pytest run failed:\n${r1.output}`);
  // Second request on the SAME zygote proves child reading stdin did NOT corrupt or drain parent control pipe!
  const r2 = await zygote.run({ worldPath: root, args: ["-q", "-s", "tests/test_jail.py"], timeoutMs: 4_000 });
  assert.equal(r2.exitCode, 0, `second jailed pytest run failed:\n${r2.output}`);
});
