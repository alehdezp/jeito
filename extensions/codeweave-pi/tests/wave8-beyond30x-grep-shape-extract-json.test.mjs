import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { registerGrepTool } from "../src/tools/grep.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { executeWrite } from "../src/core/write-core.ts";
import { refactorExtractModule } from "../src/core/refactor-extract.ts";
import { analyzeFileShape, buildCliEntrypointReassurance, resetShapeSessionTracking } from "../src/core/shape-proprioception.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { resetSubfolderConventionState } from "../src/core/subfolder-conventions.ts";
import { shutdownAllLspServices } from "../src/core/lsp-client.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { checkBridgeOpCapability } from "../../shell/codemode-node-bridge.ts";
import { CARDS_TEXTBOOK } from "../../shell/codemode-textbook.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "wave8@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Wave8 Tester"], { cwd: root });
}

function makeRegistry() {
  const tools = new Map();
  const pi = {
    registerTool(def) { tools.set(def.name, def); },
    on() {},
    registerCommand() {},
  };
  registerGrepTool(pi, { splitRefsMode: true });
  registerReadTool(pi);
  registerEditTool(pi);
  registerDiffTool(pi);
  return tools;
}

function makeCtx(cwd, sessionId) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Invention 1: Role-Bucketed Sibling-Collapsed grep + Shape Outliers + Pagination
// ---------------------------------------------------------------------------
test("1. Role-bucketed grep ranks Owners -> Core/Shape Outliers -> Collapsed Sibling Family (+cursor) -> Collapsed Tests/Locales, keeping <=3 files zero-ceremony", async (t) => {
  const root = makeTempDir("w8-grep-buckets-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);

  mkdirSync(join(root, "src/hooks"), { recursive: true });
  mkdirSync(join(root, "src/views"), { recursive: true });
  mkdirSync(join(root, "src/i18n"), { recursive: true });
  mkdirSync(join(root, "src/__tests__"), { recursive: true });

  // Owner definition
  writeFileSync(
    join(root, "src/hooks/useStudioChoice.ts"),
    [
      "export function useStudioChoice<T extends string>(view: string, key: string, opts: readonly T[], def: T, legacyParams?: Record<string, string>): [T, (v: T) => void] {",
      "  return [def, () => {}];",
      "}",
      "",
    ].join("\n"),
  );

  // 10 identical-shape sibling views
  for (let i = 1; i <= 10; i++) {
    const pad = String(i).padStart(2, "0");
    writeFileSync(
      join(root, `src/views/View${pad}.tsx`),
      [
        'import { useStudioChoice } from "../hooks/useStudioChoice";',
        `export function View${pad}() {`,
        `  const [tab, setTab] = useStudioChoice("view-${pad}", "tab", ["a", "b"], "a");`,
        "  return <div>{tab}</div>;",
        "}",
        "",
      ].join("\n"),
    );
  }

  // 1 SHAPE OUTLIER in the SAME src/views/ directory passing extra `legacyParams` (5 args vs 4)
  writeFileSync(
    join(root, "src/views/LegacyView.tsx"),
    [
      'import { useStudioChoice } from "../hooks/useStudioChoice";',
      "export function LegacyView(legacyParams: Record<string, string>) {",
      '  const [tab, setTab] = useStudioChoice("legacy", "tab", ["a", "b"], "a", legacyParams);',
      "  return <div>{tab}</div>;",
      "}",
      "",
    ].join("\n"),
  );

  // Large >500L locale JSON file matching `useStudioChoice` in strings
  const localeObj = {};
  for (let i = 0; i < 620; i++) {
    localeObj[`key_${String(i).padStart(3, "0")}`] = i % 150 === 0
      ? `Hint about useStudioChoice option ${i}`
      : `Localized copy line ${i}`;
  }
  writeFileSync(join(root, "src/i18n/en.json"), `${JSON.stringify(localeObj, null, 2)}\n`);

  // 2 test files
  writeFileSync(
    join(root, "src/__tests__/studio.test.tsx"),
    'import { useStudioChoice } from "../hooks/useStudioChoice";\ntest("works", () => { useStudioChoice("t", "k", ["a"], "a"); });\n',
  );
  writeFileSync(
    join(root, "src/views/View01.test.tsx"),
    'import { View01 } from "./View01";\n// tests useStudioChoice integration\n',
  );

  const tools = makeRegistry();
  const ctx = makeCtx(root, "w8-grep-sess");
  const grepTool = tools.get("grep");

  const res = await grepTool.execute("g-w8-1", { pattern: "useStudioChoice", paths: ["src"] }, undefined, undefined, ctx);
  const text = res.content[0].text;

  // Verify 4 architectural roles & exact ordering
  const ownersIdx = text.indexOf("## Owners / Definitions");
  const coreIdx = text.indexOf("## Core & Unique-Shape Callers");
  const familyIdx = text.indexOf("## Sibling Family (src/views/**");
  const tailIdx = text.indexOf("## Tests & Data/Locales (collapsed");

  assert.ok(ownersIdx >= 0, `expected Owners section:\n${text}`);
  assert.ok(coreIdx > ownersIdx, `Core callers must follow Owners:\n${text}`);
  assert.ok(familyIdx > coreIdx, `Sibling Family must follow Core callers:\n${text}`);
  assert.ok(tailIdx > familyIdx, `Tests & Data/Locales must come last:\n${text}`);

  assert.match(text, /src\/hooks\/useStudioChoice\.ts#[A-F0-9]{8}/, text);
  assert.match(text, /LegacyView\.tsx#[A-F0-9]{8}.*\[SHAPE OUTLIER: passes legacyParams \(5 args vs 4\)\]/, text);
  assert.match(text, /## Sibling Family \(src\/views\/\*\* · 10 files, identical shape: useStudioChoice\(4 args\)\)/, text);
  assert.match(text, /Also \(9\):/, text);
  assert.match(text, /src\/i18n\/en\.json \(622L · 5 hits/, text);
  assert.match(text, /src\/__tests__\/studio\.test\.tsx/, text);
  assert.match(text, /\[SELECTED\]/, "collapsed matches must honestly use [SELECTED] badge");

  // Verify continuation cursor expands collapsed siblings & tests/locales until complete: true!
  assert.equal(res.structuredContent?.complete, false);
  let cursor = res.structuredContent?.cursor;
  assert.ok(cursor && cursor.startsWith("grep-bucket-"), `expected grep-bucket cursor, got ${cursor}`);
  const expandedTexts = [];
  let finalComplete = false;
  for (let hop = 0; hop < 8 && cursor; hop++) {
    const page = await grepTool.execute(`g-w8-c-${hop}`, { cursor }, undefined, undefined, ctx);
    expandedTexts.push(page.content[0].text);
    cursor = page.structuredContent?.cursor;
    finalComplete = Boolean(page.structuredContent?.complete);
  }
  const allExpanded = expandedTexts.join("\n");
  assert.equal(finalComplete, true, "cursor pagination must reach complete: true");
  assert.match(allExpanded, /View10\.tsx/, "cursor must retrieve collapsed sibling View10.tsx");
  assert.match(allExpanded, /en\.json/, "cursor must retrieve collapsed locale en.json");

  // Verify small <=3-file grep stays zero-ceremony (no ## Owners / ## Sibling Family headers!)
  const smallRes = await grepTool.execute("g-w8-small", { pattern: "LegacyView", paths: ["src"] }, undefined, undefined, ctx);
  const smallText = smallRes.content[0].text;
  assert.doesNotMatch(smallText, /## Owners \/ Definitions|## Sibling Family/, `small <=3 file grep must stay zero-ceremony:\n${smallText}`);
  assert.equal(smallRes.structuredContent?.complete, true);
});

// ---------------------------------------------------------------------------
// 2. Invention 2A: Anti-Slop `[shape]` Proprioception + Strict Silence + diff Summary
// ---------------------------------------------------------------------------
test("2. [shape] proprioception fires on >=3 imperative clones and deep nesting (>=4 with +40L); stays silent on clean/small/complexity-reducing edits; diff(summary) omits Shape health", async (t) => {
  const root = makeTempDir("w8-shape-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "app"), { recursive: true });

  // 2a. Clean small edit -> STRICT SILENCE (0 [shape] lines)
  const cleanFile = join(root, "app/clean.py");
  const cleanBefore = "def add(a, b):\n    return a + b\n";
  writeFileSync(cleanFile, cleanBefore);
  const cleanHash = computeTag(cleanBefore);
  const cleanEdit = await applyPatch({
    cwd: root,
    patch: `[app/clean.py#${cleanHash}]\nREPLACE MATCH:\n-    return a + b\n+    return int(a) + int(b)\n`,
  });
  assert.equal(cleanEdit.details.status, "success");
  assert.doesNotMatch(cleanEdit.text, /\[shape\]/, `clean small edit must stay silent:\n${cleanEdit.text}`);

  // 2b. Growing a 400L Python monolith with duplicated >=8L blocks + 2 decoupled clusters -> [shape] fires!
  const dupBlock = (prefix) => [
    `    ${prefix}_total = 0`,
    `    for ${prefix}_item in items:`,
    `        if ${prefix}_item.get("active"):`,
    `            ${prefix}_val = ${prefix}_item.get("amount", 0)`,
    `            if ${prefix}_val > 0:`,
    `                ${prefix}_fee = ${prefix}_val * 0.05`,
    `                ${prefix}_total += ${prefix}_val + ${prefix}_fee`,
    `            else:`,
    `                ${prefix}_total += 0`,
    `    return round(${prefix}_total, 2)`,
  ].join("\n");

  const makeBranchyBody = (branches) => {
    const lines = ["    acc = 0"];
    for (let i = 0; i < branches; i++) {
      lines.push(`    if code == ${i}:`);
      lines.push(`        acc += ${i + 1}`);
    }
    lines.push("    return acc");
    return lines.join("\n");
  };

  // Cluster A (billing): billing_a, billing_b, billing_c (calling each other)
  // Cluster B (metrics): metrics_a, metrics_b, metrics_c (calling each other, 0 cross-edges to Cluster A!)
  const padComments = (n) => Array.from({ length: n }, (_, i) => `    x_${i} = ${i}`).join("\n");
  const monolithPy = [
    "def billing_a(items):",
    dupBlock("a"),
    "",
    "def billing_b(items):",
    "    base = billing_a(items)",
    dupBlock("b"),
    "",
    "def billing_c(items, code):",
    "    sub = billing_b(items)",
    dupBlock("c"),
    "",
    "def metrics_a(code):",
    makeBranchyBody(20),
    "",
    "def metrics_b(code):",
    "    first = metrics_a(code)",
    padComments(140),
    "    return first + x_0",
    "",
    "def metrics_c(code):",
    "    second = metrics_b(code)",
    padComments(150),
    "    return second + x_0",
    "",
  ].join("\n");

  const writeRes = await executeWrite({
    cwd: root,
    path: "app/monolith.py",
    content: monolithPy,
  });
  assert.equal(writeRes.details.status, "success");
  assert.match(writeRes.text, /\[shape\] app\/monolith\.py/, `>300L monolith write must fire [shape]:\n${writeRes.text}`);
  assert.match(writeRes.text, /3 duplicated >=8L blocks \(L\d+\.\.L\d+/, writeRes.text);
  assert.match(writeRes.text, /split seam \(0 cross-edges\): cluster A: .*cluster B: .*refactor\.extract/, writeRes.text);

  // 2c. Small <=15-line bugfix on the 350L+ file that does NOT add clones or cross CC>=16 delta -> STRICT SILENCE!
  const monoHash = writeRes.details.files[0].hash;
  const tinyFix = await applyPatch({
    cwd: root,
    patch: `[app/monolith.py#${monoHash}]\nREPLACE MATCH:\n-    return first + x_0\n+    return first + x_0 + 1\n`,
  });
  assert.equal(tinyFix.details.status, "success");
  assert.doesNotMatch(tinyFix.text, /\[shape\]/, `<=15L bugfix without CC/clone growth must stay silent:\n${tinyFix.text}`);

  // 2d. Edit that REDUCES complexity (removes branches from metrics_a) -> STRICT SILENCE!
  const monoHash2 = tinyFix.details.files[0].hash;
  const shrinkEdit = await applyPatch({
    cwd: root,
    patch: `[app/monolith.py#${monoHash2}]\nREPLACE MATCH:\n-    if code == 18:\n-        acc += 19\n-    if code == 19:\n-        acc += 20\n+    # simplified\n`,
  });
  assert.equal(shrinkEdit.details.status, "success");
  assert.doesNotMatch(shrinkEdit.text, /\[shape\]/, `complexity-reducing edit must stay silent:\n${shrinkEdit.text}`);

  // 2e. Edit that develops deep nesting (depth >= 4 with >= +40L) in session-created monolith -> [shape] fires!
  const monoHash3 = shrinkEdit.details.files[0].hash;
  const deepBlock = [
    "    if code > 0:",
    "        for item in range(code):",
    "            if item % 2 == 0:",
    "                for sub in range(item):",
    "                    if sub > 1:",
    ...Array.from({ length: 38 }, (_, i) => `                        acc += sub + ${i}`),
  ].join("\n");
  const growEdit = await applyPatch({
    cwd: root,
    patch: `[app/monolith.py#${monoHash3}]\nREPLACE MATCH:\n-    # simplified\n${deepBlock.split("\n").map(l => `+${l}`).join("\n")}\n`,
  });
  assert.equal(growEdit.details.status, "success");
  assert.match(growEdit.text, /\[shape\].*deep nesting: metrics_a \(\d+L, depth=5\)/, `deep nesting growth must fire [shape]:\n${growEdit.text}`);

  // 2f. `diff({ view: "summary" })` omits Goodhart `Shape health:` line
  execFileSync("git", ["add", "app/clean.py"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
  const tools = makeRegistry();
  const diffRes = await tools.get("diff").execute("d-shape", { view: "summary" }, undefined, undefined, makeCtx(root, "w8-diff"));
  const diffText = diffRes.content[0].text;
  assert.doesNotMatch(diffText, /Shape health:/, `diff summary must not emit Goodhart Shape health:\n${diffText}`);
});

// ---------------------------------------------------------------------------
// 3. Invention 2B: 1-Call Behavior-Locked `refactor.extract` (Python, TS, Atomic Rollback, Capability)
// ---------------------------------------------------------------------------
test("3. refactor.extract splits Python & TS modules with imports/re-exports, seeds SnapshotStore, rolls back atomically on failed verify, & enforces mutating capability", async (t) => {
  // Capability & textbook byte-budget checks
  assert.equal(checkBridgeOpCapability("refactor.extract", [{ name: "read" }]).ok, false, "refactor.extract must be mutating");
  assert.equal(checkBridgeOpCapability("refactor.extract", [{ name: "read" }, { name: "edit" }]).ok, true);
  assert.ok(CARDS_TEXTBOOK.includes("refactor.extract"), "CARDS_TEXTBOOK must document refactor.extract");

  const root = makeTempDir("w8-extract-");
  t.after(async () => {
    await shutdownAllLspServices();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);

  // --- 3a. Python extraction + real python3 verification ---
  mkdirSync(join(root, "pypkg"), { recursive: true });
  writeFileSync(join(root, "pypkg/__init__.py"), "");
  const pySource = [
    "import math",
    "import json",
    "",
    "def calc_tax(cents: int) -> int:",
    "    return math.ceil(cents * 0.21)",
    "",
    "def format_invoice(cents: int) -> str:",
    "    tax = calc_tax(cents)",
    '    return f"total={cents + tax}"',
    "",
    "def dump_payload(obj: dict) -> str:",
    "    return json.dumps(obj, sort_keys=True)",
    "",
    "def checkout_summary(cents: int) -> str:",
    '    return dump_payload({"summary": format_invoice(cents)})',
    "",
  ].join("\n");
  writeFileSync(join(root, "pypkg/monolith.py"), pySource);
  writeFileSync(
    join(root, "test_pypkg.py"),
    [
      "from pypkg.monolith import calc_tax, format_invoice, checkout_summary",
      "assert calc_tax(100) == 21",
      'assert format_invoice(100) == "total=121"',
      'assert checkout_summary(100) == \'{"summary": "total=121"}\'',
      'print("PY_OK")',
      "",
    ].join("\n"),
  );

  // First prove ATOMIC ROLLBACK when `verify` fails!
  const rollbackRes = await refactorExtractModule({
    cwd: root,
    from: "pypkg/monolith.py::[calc_tax,format_invoice]",
    to: "pypkg/billing.py",
    verify: "python3 -c 'import sys; sys.exit(2)'",
    skipLsp: true,
  });
  assert.equal(rollbackRes.ok, false);
  assert.equal(rollbackRes.rolledBack, true);
  assert.equal(rollbackRes.verify?.exitCode, 2);
  assert.equal(readFileSync(join(root, "pypkg/monolith.py"), "utf8"), pySource, "from must roll back byte-identically");
  assert.equal(existsSync(join(root, "pypkg/billing.py")), false, "newly created `to` must be removed on rollback");

  // Now perform real behavior-locked Python extraction with passing verify!
  const pyRes = await refactorExtractModule({
    cwd: root,
    from: "pypkg/monolith.py::[calc_tax,format_invoice]",
    to: "pypkg/billing.py",
    verify: "python3 test_pypkg.py",
    skipLsp: true,
  });
  assert.equal(pyRes.ok, true, `Python extract failed: ${pyRes.text}`);
  assert.deepEqual(pyRes.to.extractedSymbols.sort(), ["calc_tax", "format_invoice"]);
  assert.ok(pyRes.from.hash && pyRes.to.hash, "both file hashes must be returned");
  assert.equal(pyRes.verify?.ok, true);
  const billingPy = readFileSync(join(root, "pypkg/billing.py"), "utf8");
  const updatedMonoPy = readFileSync(join(root, "pypkg/monolith.py"), "utf8");
  assert.match(billingPy, /import math/, "billing.py must inherit needed `import math`");
  assert.doesNotMatch(billingPy, /import json/, "billing.py must NOT copy unused `import json`");
  assert.match(updatedMonoPy, /from \.billing import /, "monolith.py must import/re-export from .billing");
  assert.doesNotMatch(updatedMonoPy, /import math/, "monolith.py must drop now-unused `import math`");
  // Verify SnapshotStore was seeded for both files
  const billingEdit = await applyPatch({
    cwd: root,
    patch: `[pypkg/billing.py#${pyRes.to.hash}]\nREPLACE MATCH:\n-    return math.ceil(cents * 0.21)\n+    return math.ceil(cents * 0.21)  # seeded hash\n`,
  });
  assert.equal(billingEdit.details.status, "success", "SnapshotStore must authorize immediate edit on extracted `to` file");

  // --- 3b. TypeScript extraction + LSP validation + node --test verify ---
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
      },
      include: ["src/**/*"],
    }, null, 2),
  );
  writeFileSync(
    join(root, "src/monolith.ts"),
    [
      'import { basename } from "node:path";',
      "",
      "export function parseSlug(raw: string): string {",
      '  return raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-");',
      "}",
      "",
      "export function formatTitle(raw: string): string {",
      "  return parseSlug(raw).toUpperCase();",
      "}",
      "",
      "export function labelFile(filePath: string): string {",
      "  return `${basename(filePath)}:${formatTitle(basename(filePath))}`;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src/caller.ts"),
    [
      'import { parseSlug, formatTitle, labelFile } from "./monolith.ts";',
      'if (parseSlug("Hello World") !== "hello-world") throw new Error("slug");',
      'if (formatTitle("Hello World") !== "HELLO-WORLD") throw new Error("title");',
      'if (labelFile("/a/b/foo.ts") !== "foo.ts:FOO-TS") throw new Error("label");',
      'console.log("TS_OK");',
      "",
    ].join("\n"),
  );

  const tsRes = await refactorExtractModule({
    cwd: root,
    from: "src/monolith.ts::[parseSlug,formatTitle]",
    to: "src/slug.ts",
    verify: "node src/caller.ts",
  });
  assert.equal(tsRes.ok, true, `TS extract failed: ${tsRes.text}`);
  assert.equal(tsRes.verify?.ok, true);
  assert.equal(tsRes.lsp?.clean, true, `LSP must be clean: ${JSON.stringify(tsRes.lsp)}`);
  const slugTs = readFileSync(join(root, "src/slug.ts"), "utf8");
  const updatedMonoTs = readFileSync(join(root, "src/monolith.ts"), "utf8");
  assert.doesNotMatch(slugTs, /node:path/, "slug.ts must not carry unused node:path import");
  assert.match(updatedMonoTs, /export \{ parseSlug, formatTitle \} from "\.\/slug\.ts";/, updatedMonoTs);
});

// ---------------------------------------------------------------------------
// 4. Invention 3: Structural JSON Outline, React useContext Batch Shared-State, & Subfolder Card + Hub Fan-In
// ---------------------------------------------------------------------------
test("4. Bare read(big.json) renders Structural JSON Key-Map, batch read detects React useContext, & first-entry subfolder card includes AGENTS.md + >20-importer local hub warning", async (t) => {
  const root = makeTempDir("w8-inv3-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);

  // 4a. 47 KB hub-data.json -> Structural JSON Key-Map Outline
  const bigHubData = {
    meta: { version: "2.4", updatedAt: "2026-12-04", region: "EU" },
    hubs: Array.from({ length: 120 }, (_, i) => ({
      id: `hub-${String(i).padStart(3, "0")}`,
      name: `Station Hub ${i}`,
      city: `City ${i}`,
      description: "x".repeat(260),
    })),
    routes: Array.from({ length: 40 }, (_, i) => ({
      id: `rt-${String(i).padStart(2, "0")}`,
      title: `Route ${i}`,
      durationMin: 90 + i,
    })),
  };
  const bigJsonStr = `${JSON.stringify(bigHubData, null, 2)}\n`;
  assert.ok(Buffer.byteLength(bigJsonStr, "utf8") > 40_000, "hub-data.json must exceed 32KB inline threshold");
  writeFileSync(join(root, "hub-data.json"), bigJsonStr);

  const tools = makeRegistry();
  const readTool = tools.get("read");
  const ctx = makeCtx(root, "w8-inv3-sess");

  const jsonRead = await readTool.execute("r-big-json", { path: "hub-data.json" }, undefined, undefined, ctx);
  const jsonText = jsonRead.content[0].text;
  assert.match(jsonText, /\[hub-data\.json · Structural JSON Key-Map/, jsonText);
  assert.match(jsonText, /meta \(L\d+\.\.L\d+ · object \{3\}: version, updatedAt, region\)/, jsonText);
  assert.match(jsonText, /hubs \(L\d+\.\.L\d+ · array\[120\]\):/, jsonText);
  assert.match(jsonText, /\[0\] L\d+\.\.L\d+ · id="hub-000", name="Station Hub 0"/, jsonText);
  assert.match(jsonText, /\[2\] L\d+\.\.L\d+ · id="hub-002", name="Station Hub 2"/, jsonText);
  assert.match(jsonText, /… \(\+117 more items\)/, jsonText);
  assert.match(jsonText, /Narrow: read\("hub-data\.json::key"\) or read\("hub-data\.json::\?term"\)/, jsonText);

  // 4b. React `useContext` + `<Ctx.Provider>` in batch read + First-entry subfolder AGENTS.md + >20-importer hub warning
  mkdirSync(join(root, "frontend/src/studio"), { recursive: true });
  writeFileSync(
    join(root, "frontend/src/studio/AGENTS.md"),
    "# Studio Local Rules\n- Always route studio choices through StudioContext.\n",
  );
  writeFileSync(
    join(root, "frontend/src/studio/StudioContext.tsx"),
    [
      'import React, { createContext } from "react";',
      "export const StudioContext = createContext({ mode: 'grid' });",
      "export function StudioProvider({ children }: { children: React.ReactNode }) {",
      "  return <StudioContext.Provider value={{ mode: 'grid' }}>{children}</StudioContext.Provider>;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "frontend/src/studio/ViewA.tsx"),
    [
      'import { useContext } from "react";',
      'import { StudioContext } from "./StudioContext";',
      "export function ViewA() { const ctx = useContext(StudioContext); return <div>{ctx.mode}</div>; }",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "frontend/src/studio/ViewB.tsx"),
    [
      'import { useContext } from "react";',
      'import { StudioContext } from "./StudioContext";',
      "export function ViewB() { const ctx = useContext(StudioContext); return <span>{ctx.mode}</span>; }",
      "",
    ].join("\n"),
  );

  // Create 22 external view importers (+ ViewA & ViewB = 24 total importers) and sync via native pi-nav (zero node:sqlite!)
  mkdirSync(join(root, "frontend/src/views"), { recursive: true });
  for (let i = 1; i <= 22; i++) {
    writeFileSync(
      join(root, `frontend/src/views/V${i}.tsx`),
      `import { StudioContext } from "../studio/StudioContext";\nexport const V${i} = () => StudioContext;\n`,
    );
  }
  await graphSyncWithPiNav({ root });

  const batchSess = "w8-inv3-batch-sess";
  resetSubfolderConventionState(batchSess);
  const batchCtx = makeCtx(root, batchSess);
  const batchRes = await readTool.execute(
    "r-batch-ctx",
    { paths: ["frontend/src/studio/StudioContext.tsx", "frontend/src/studio/ViewA.tsx", "frontend/src/studio/ViewB.tsx"] },
    undefined,
    undefined,
    batchCtx,
  );
  const batchText = batchRes.content[0].text;
  assert.match(batchText, /\[Shared State Across Batch\]/, batchText);
  assert.match(batchText, /useContext\(StudioContext\).*writers: StudioContext\.tsx:\d+.*readers: ViewA\.tsx:\d+, ViewB\.tsx:\d+/, batchText);
  assert.match(batchText, /\[Subfolder Conventions · frontend\/src\/studio\/AGENTS\.md#[A-F0-9]{8}\]/, batchText);
  assert.doesNotMatch(batchText, /⚠ Local hub fan-in/, "read-only batch read must suppress Local hub fan-in warning");

  // Second read in same session must NOT re-emit subfolder card or hub warning!
  const secondRead = await readTool.execute("r-batch-ctx-2", { path: "frontend/src/studio/ViewA.tsx" }, undefined, undefined, batchCtx);
  assert.doesNotMatch(secondRead.content[0].text, /\[Subfolder Conventions|⚠ Local hub fan-in/, "must emit once per subfolder per session");

  // Mutating edit in the subfolder DOES surface Local hub fan-in once
  const editTool = tools.get("edit");
  const viewAHash = secondRead.structuredContent.hash;
  const editRes = await editTool.execute(
    "e-batch-ctx",
    { input: `[frontend/src/studio/ViewA.tsx#${viewAHash}]\nREPLACE MATCH:\n-export function ViewA() { const ctx = useContext(StudioContext); return <div>{ctx.mode}</div>; }\n+export function ViewA() { const ctx = useContext(StudioContext); return <section>{ctx.mode}</section>; }` },
    undefined,
    undefined,
    batchCtx,
  );
  assert.match(editRes.content[0].text, /⚠ Local hub fan-in \(>20 importers\): frontend\/src\/studio\/StudioContext\.tsx \(24\)/, editRes.content[0].text);
});

// ---------------------------------------------------------------------------
// 5. sith + quinn fixes: Birth-Time write span map, Giant-Class method clustering, & Modified-Only diff Shape health
// ---------------------------------------------------------------------------
test("5. sith+quinn fixes: write >350L shows un-truncated class/fn span map, giant-class method clustering fires with CLI reassurance, and diff(summary) ignores untouched 588L legacy functions", async (t) => {
  const root = makeTempDir("w8-sith-quinn-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });
  initGitRepo(root);

  // 5a. 600L+ Python `class Analyzer` with 3 coherent method subsystems (scope, type_infer, stub_load) + ubiquitous self.errors
  const padMethod = (n, prefix) => Array.from({ length: n }, (_, i) => `        ${prefix}_${i} = ${i}`).join("\n");
  const sithPy = [
    "import sys",
    "",
    "class Analyzer:",
    "    def __init__(self):",
    "        self.errors = []",
    "        self.scope_stack = []",
    "        self.scope_map = {}",
    "        self.type_env = {}",
    "        self.type_cache = {}",
    "        self.stub_paths = []",
    "        self.stub_index = {}",
    "",
    "    def resolve_scope_enter(self, name):",
    "        self.errors.append(name)",
    "        self.scope_stack.append(name)",
    padMethod(48, "sc_a"),
    "        return self.resolve_scope_lookup(name)",
    "",
    "    def resolve_scope_lookup(self, name):",
    "        self.errors.append(name)",
    padMethod(48, "sc_b"),
    "        return self.scope_map.get(name, self.scope_stack)",
    "",
    "    def resolve_scope_exit(self):",
    "        self.errors.append('exit')",
    padMethod(48, "sc_c"),
    "        return self.scope_stack.pop()",
    "",
    "    def infer_type_expr(self, expr):",
    "        self.errors.append(expr)",
    "        self.type_env[expr] = 'int'",
    padMethod(55, "ty_a"),
    "        return self.infer_type_call(expr)",
    "",
    "    def infer_type_call(self, expr):",
    "        self.errors.append(expr)",
    padMethod(55, "ty_b"),
    "        return self.type_cache.get(expr, self.type_env)",
    "",
    "    def infer_type_return(self, expr):",
    "        self.errors.append(expr)",
    padMethod(55, "ty_c"),
    "        return self.type_cache.get(expr)",
    "",
    "    def load_stub_file(self, path):",
    "        self.errors.append(path)",
    "        self.stub_paths.append(path)",
    padMethod(55, "st_a"),
    "        return self.parse_stub_index(path)",
    "",
    "    def parse_stub_index(self, path):",
    "        self.errors.append(path)",
    padMethod(55, "st_b"),
    "        return self.stub_index.get(path, self.stub_paths)",
    "",
    "    def find_stub_symbol(self, sym):",
    "        self.errors.append(sym)",
    padMethod(55, "st_c"),
    "        return self.stub_index.get(sym)",
    "",
    ...Array.from({ length: 20 }, (_, i) => `def helper_${i}(x):\n    return x + ${i}\n`),
    "def main():",
    "    return Analyzer()",
    "",
  ].join("\n");

  const wRes = await executeWrite({ cwd: root, path: "sith.py", content: sithPy });
  assert.equal(wRes.details.status, "success");
  // Birth-time un-truncated span map sorted by size (Analyzer first, zero `+N more symbols` hiding!)
  assert.match(wRes.text, /class Analyzer L\d+\.\.L\d+ \[\d+L, CC=\d+, 10 methods\]/, `expected un-truncated class Analyzer span map:\n${wRes.text}`);
  assert.doesNotMatch(wRes.text, /\+\d+ more symbols/, "write >350L must never hide symbols behind +N more symbols");
  // Giant-class method-group seam attaches alongside detected duplicated imperative blocks + CLI reassurance
  assert.match(wRes.text, /class Analyzer \(\d+L, 10 methods\) split seams/, `expected giant-class method split seam:\n${wRes.text}`);
  assert.match(wRes.text, /vs/, "expected multiple named method groups separated by 'vs'");
  assert.match(wRes.text, /Keeping sith\.py as a thin CLI entrypoint importing sibling modules \(sith\/\*\.py\) preserves "python sith\.py" 100%/);

  // 5b. quinn-style Rust file with pre-existing untouched 588L/high-CC `poll_transmit` + tiny surgical edit in `is_allowed_in_0rtt`
  const connRsBefore = [
    "pub struct Connection;",
    "impl Connection {",
    "    pub fn poll_transmit(&mut self, x: i32) -> i32 {",
    "        let mut acc = 0;",
    ...Array.from({ length: 195 }, (_, i) => `        if x == ${i} {\n            acc += ${i};\n        }`),
    "        acc",
    "    }",
    "",
    "    pub fn is_allowed_in_0rtt(&self, ty: u8) -> bool {",
    "        ty == 1",
    "    }",
    "}",
    "",
  ].join("\n");
  mkdirSync(join(root, "src/connection"), { recursive: true });
  writeFileSync(join(root, "src/connection/mod.rs"), connRsBefore);
  execFileSync("git", ["add", "sith.py", "src/connection/mod.rs"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "baseline with legacy poll_transmit"], { cwd: root });

  // Modify ONLY small `is_allowed_in_0rtt` (+4 lines); leave 588L `poll_transmit` completely untouched!
  const connRsAfter = connRsBefore.replace(
    "        ty == 1",
    "        match ty {\n            1 | 2 | 3 => true,\n            _ => false,\n        }",
  );
  writeFileSync(join(root, "src/connection/mod.rs"), connRsAfter);

  const tools = makeRegistry();
  const diffRes = await tools.get("diff").execute("d-quinn", { view: "summary" }, undefined, undefined, makeCtx(root, "w8-quinn"));
  const diffText = diffRes.content[0].text;
  assert.doesNotMatch(diffText, /poll_transmit/, `untouched 588L legacy poll_transmit MUST NEVER appear in diff(summary) Shape health:\n${diffText}`);
  assert.doesNotMatch(diffText, /Shape health:/, `diff(summary) must omit Goodhart Shape health line:\n${diffText}`);
});

// ---------------------------------------------------------------------------
// 6. Tier-1 Anti-Goodhart Precision: >=350L write floor, 0 dispatch hints, flat 18-variant switch & declarative tables silent, untouched 920L legacy silent
// ---------------------------------------------------------------------------
test("6. Anti-Goodhart [shape]: >=350L write floor, 0 dispatch hints, 18-variant TS switch + declarative tables + untouched 920L legacy stay strictly silent, while >=350L deep nesting fires", async (t) => {
  const root = makeTempDir("w8-lane-a-");
  t.after(() => { resetShapeSessionTracking(); snapshots.clear(); rmSync(root, { recursive: true, force: true }); });
  initGitRepo(root);
  mkdirSync(join(root, "sith"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });

  // 6a. Root-only buildCliEntrypointReassurance
  assert.match(buildCliEntrypointReassurance("sith.py", "python"), /preserves "python sith\.py" 100%/);
  assert.equal(buildCliEntrypointReassurance("sith/engine.py", "python"), "", "submodule must emit empty CLI reassurance");
  assert.equal(buildCliEntrypointReassurance("./sith/engine.py", "python"), "", "dot-prefixed submodule must emit empty CLI reassurance");

  // 6b. Write a <350L submodule with CC=17 -> STRICT SILENCE (no >=350L breach, no dispatch hint!)
  const smallSubmodule = [
    "def complete_source(kind):",
    "    out = []",
    ...Array.from({ length: 16 }, (_, i) => `    ${i === 0 ? "if" : "elif"} kind == ${i}:\n        out.append(${i})`),
    "    return out",
    "",
  ].join("\n");
  const wSub = await executeWrite({ cwd: root, path: "sith/completer.py", content: smallSubmodule, sessionId: "w8-lane-a" });
  assert.equal(wSub.details.status, "success");
  assert.doesNotMatch(wSub.text, /\[shape\]/, `<350L submodule must stay silent (no Goodhart CC dispatch hint):\n${wSub.text}`);

  // 6c. Writing an 18-variant exhaustive TypeScript switch with assertNever(ev) (>350L too!) -> STRICT SILENCE!
  const switchVariants = Array.from({ length: 18 }, (_, i) => [
    `    case "event_${i}":`,
    `      return {`,
    `        category: "lifecycle",`,
    `        severity: "info",`,
    `        retryable: false,`,
    `        notifyCustomer: false,`,
    `        accountingAction: "none",`,
    `        summary: \`Handled \${ev.id} (#${i})\`,`,
    `      };`,
  ].join("\n"));
  const exhaustiveSwitchTs = [
    `export type PaymentEvent = ${Array.from({ length: 18 }, (_, i) => `{ kind: "event_${i}"; id: string }`).join(" | ")};`,
    `export function assertNever(x: never): never { throw new Error(String(x)); }`,
    `export function classifyPaymentEvent(ev: PaymentEvent) {`,
    `  switch (ev.kind) {`,
    ...switchVariants,
    `    default:`,
    `      return assertNever(ev);`,
    `  }`,
    `}`,
    ...Array.from({ length: 200 }, (_, i) => `export const META_${i} = { code: ${i}, active: true };`),
  ].join("\n");
  const wSwitch = await executeWrite({ cwd: root, path: "src/classifier.ts", content: exhaustiveSwitchTs, sessionId: "w8-lane-a" });
  assert.equal(wSwitch.details.status, "success");
  assert.doesNotMatch(wSwitch.text, /\[shape\]/, `18-variant exhaustive TS switch with assertNever must stay strictly silent:\n${wSwitch.text}`);

  // 6d. Declarative EVENT_HANDLERS object table (>=350L) -> 0 false clones!
  const handlerTableTs = [
    "export const EVENT_HANDLERS = {",
    ...Array.from({ length: 40 }, (_, i) => [
      `  event_${i}: (ev: { id: string }) => ({`,
      `    category: "lifecycle",`,
      `    severity: "info",`,
      `    retryable: false,`,
      `    notifyCustomer: false,`,
      `    accountingAction: "none",`,
      `    summary: \`Event ${i}: \${ev.id}\`,`,
      `    code: ${i},`,
      `  }),`,
    ].join("\n")),
    "};",
  ].join("\n");
  const tableShape = analyzeFileShape(join(root, "src/handlers.ts"), handlerTableTs, "src/handlers.ts");
  assert.equal(tableShape.clones.length, 0, `declarative object literal table must produce 0 clones, got: ${JSON.stringify(tableShape.clones)}`);
  const wTable = await executeWrite({ cwd: root, path: "src/handlers.ts", content: handlerTableTs, sessionId: "w8-lane-a" });
  assert.doesNotMatch(wTable.text, /\[shape\]/, `declarative EVENT_HANDLERS table must stay strictly silent:\n${wTable.text}`);

  // 6e. 3-line bugfix in a repo containing an untouched 920L/CC=49 legacy file -> STRICT SILENCE!
  const legacyLines = [
    "export function runLegacyBatch(items: number[]): number {",
    "  let acc = 0;",
    ...Array.from({ length: 48 }, (_, i) => `  if (items.length === ${i}) { acc += ${i}; }`),
    ...Array.from({ length: 860 }, (_, i) => `  const pad_${i} = ${i};`),
    "  return acc;",
    "}",
    "export function parseDateRange(end: string): string {",
    "  return `${end}T00:00:00Z`;",
    "}",
  ].join("\n");
  writeFileSync(join(root, "src/legacyEngine.ts"), legacyLines);
  const legacyHash = computeTag(legacyLines);
  const bugfixEdit = await applyPatch({
    cwd: root,
    sessionId: "w8-lane-a",
    patch: `[src/legacyEngine.ts#${legacyHash}]\nREPLACE MATCH:\n-  return \`\${end}T00:00:00Z\`;\n+  return \`\${end}T23:59:59.999Z\`;\n`,
  });
  assert.equal(bugfixEdit.details.status, "success");
  assert.doesNotMatch(bugfixEdit.text, /\[shape\]/, `3-line bugfix in 920L/CC=49 legacy file must stay strictly silent:\n${bugfixEdit.text}`);

  // 6f. Genuine >=350L write with 5-deep tangled nesting (>=40L) -> fires [shape] with deep nesting!
  const tangledTs = [
    "export function tangledProcessor(batches: Array<{ active: boolean; rows: Array<{ valid: boolean; tags: string[] }> }>) {",
    "  let count = 0;",
    "  for (const batch of batches) {",
    "    if (batch.active) {",
    "      for (const row of batch.rows) {",
    "        if (row.valid) {",
    "          for (const tag of row.tags) {",
    ...Array.from({ length: 42 }, (_, i) => `            if (tag === "t${i}") { count += ${i + 1}; }`),
    "          }",
    "        }",
    "      }",
    "    }",
    "  }",
    "  return count;",
    "}",
    ...Array.from({ length: 320 }, (_, i) => `export const VAL_${i} = ${i};`),
  ].join("\n");
  const wTangled = await executeWrite({ cwd: root, path: "src/tangled.ts", content: tangledTs, sessionId: "w8-lane-a" });
  assert.equal(wTangled.details.status, "success");
  assert.match(wTangled.text, /\[shape\] src\/tangled\.ts \(\d+L\): deep nesting: tangledProcessor \(\d+L, depth=[56]\)/, wTangled.text);
  assert.doesNotMatch(wTangled.text, /dispatch hint|HANDLERS\[kind\]/, "must never emit deleted dispatch hint");
});
