import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parsePatch } from "../src/core/patch-parser.ts";
import { buildRepoPulseCard } from "../src/core/frozen-project-map.ts";
import { displayPath } from "../src/core/path-resolve.ts";
import { shutdownAllLspServices } from "../src/core/lsp-client.ts";
import { graphQueryWithPiNav, graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { refactorRenameSymbol } from "../src/core/refactor-rename.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) { tools.set(def.name, def); },
    on() {},
  };
}

function makeCtx(cwd, sessionId = `w5a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
    },
  };
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initGitRepo(dir) {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
}

function commitAll(dir, msg) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", msg]);
}

test.after(async () => {
  await shutdownAllLspServices().catch(() => {});
});

// ============================================================================
// 1. P0 Crash Seal: native `did_you_mean` length-ratio ranking + 20x concurrent
//    `refs(NL)` + `graph_sync` WAL stress test (0 SIGBUS!)
// ============================================================================
test("1. Native did_you_mean ranks computeSnapshotTag #1 over Blocking::compute & 20x concurrent refs(NL)+graph_sync never SIGBUS", async (t) => {
  const root = makeTempDir("w5a-wal-stress-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src/snapshot.ts"),
    [
      "export function computeSnapshotTag(input: string): string {",
      "  return input.slice(0, 8).toUpperCase();",
      "}",
      "export class Blocking {",
      "  compute(x: number): number { return x * 2; }",
      "}",
      "export function parseStudioChoiceUrl(raw: string): string {",
      "  return new URLSearchParams(raw).get('option') ?? '';",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src/consumer.ts"),
    [
      "import { computeSnapshotTag, parseStudioChoiceUrl } from './snapshot.ts';",
      "export function renderTag(s: string) {",
      "  return computeSnapshotTag(parseStudioChoiceUrl(s));",
      "}",
    ].join("\n") + "\n",
  );
  commitAll(root, "init");

  const syncRes = await graphSyncWithPiNav({ root, force: true });
  assert.equal(syncRes?.ok, true, "initial graph_sync must succeed");

  const dym = await graphQueryWithPiNav({
    root,
    op: "did_you_mean",
    query: "computeSnapshotTagg",
    limit: 5,
  });
  assert.equal(dym?.ready, true);
  assert.ok(Array.isArray(dym?.items) && dym.items.length >= 1, `expected did_you_mean hits: ${JSON.stringify(dym)}`);
  assert.equal(dym.items[0].symbol, "computeSnapshotTag", `expected computeSnapshotTag #1, got ${JSON.stringify(dym.items)}`);
  assert.ok(
    !dym.items.some(i => i.symbol === "Blocking::compute" || i.symbol === "compute"),
    `short unrelated Blocking::compute must not pollute did_you_mean: ${JSON.stringify(dym.items)}`,
  );

  // 20x concurrent mixed refs(NL) concept_cluster + did_you_mean + targeted graph_sync writes!
  const tasks = [];
  for (let i = 0; i < 20; i++) {
    if (i % 4 === 0) {
      tasks.push(graphSyncWithPiNav({ root, paths: ["src/snapshot.ts"], force: true }));
    } else if (i % 4 === 1) {
      tasks.push(graphQueryWithPiNav({ root, op: "concept_cluster", query: "studio choice url snapshot tag" }));
    } else if (i % 4 === 2) {
      tasks.push(graphQueryWithPiNav({ root, op: "did_you_mean", query: "computeSnapshotTagg" }));
    } else {
      tasks.push(graphQueryWithPiNav({ root, op: "ranked_nodes", extraArgs: { terms: ["snapshot", "tag"], exactIdentifiers: [] } }));
    }
  }
  const results = await Promise.all(tasks);
  assert.equal(results.length, 20);
  for (const r of results) {
    assert.ok(r && typeof r === "object", "every concurrent op must resolve cleanly without SIGBUS");
  }
});

// ============================================================================
// 2. REPLACE MATCH pure insertions (4 large-monorepo hunks PASS, D5 trap FAILS)
// ============================================================================
test("2. REPLACE MATCH allows 4 large-monorepo pure-insertion sibling hunks while still rejecting unanchored & D5 omitted-minus traps", () => {
  const hash = "AABBCCDD";
  // 2a. large-monorepo: useLayoutEffect sibling block
  const p1 = parsePatch([
    `[src/OptionSwitcher.tsx#${hash}]`,
    "REPLACE MATCH:",
    " useLayoutEffect(() => {",
    "   syncInitial();",
    " }, [entry]);",
    "+",
    "+useLayoutEffect(() => {",
    "+  syncReset();",
    "+}, [proposalId]);",
  ].join("\n"));
  assert.equal(p1.failures.length, 0, `useLayoutEffect pure insertion must succeed: ${JSON.stringify(p1.failures)}`);

  // 2b. large-monorepo: userEvent.setup() sibling test
  const p2 = parsePatch([
    `[src/studio.test.tsx#${hash}]`,
    "REPLACE MATCH:",
    " it('first case', async () => {",
    "   const user = userEvent.setup();",
    "   await user.click(btn);",
    " });",
    "+",
    "+it('second case', async () => {",
    "+  const user = userEvent.setup();",
    "+  await user.click(resetBtn);",
    "+});",
  ].join("\n"));
  assert.equal(p2.failures.length, 0, `userEvent.setup() pure insertion must succeed: ${JSON.stringify(p2.failures)}`);

  // 2c. large-monorepo: type="button" sibling JSX button
  const p3 = parsePatch([
    `[src/OptionSwitcher.tsx#${hash}]`,
    "REPLACE MATCH:",
    " <button",
    '   type="button"',
    "   onClick={handlePrimary}",
    " >Primary</button>",
    "+<button",
    '+  type="button"',
    "+  onClick={handleReset}",
    "+>Reset</button>",
  ].join("\n"));
  assert.equal(p3.failures.length, 0, `type="button" pure insertion must succeed: ${JSON.stringify(p3.failures)}`);

  // 2d. large-monorepo: expect(search.get('compare')).toBe('single')
  const p4 = parsePatch([
    `[src/studio.test.tsx#${hash}]`,
    "REPLACE MATCH:",
    " expect(search.get('compare')).toBe('single');",
    " expect(search.get('c.p1.k')).toBe('1');",
    "+",
    "+it('preserves compare param after clear', () => {",
    "+  expect(search.get('compare')).toBe('single');",
    "+});",
  ].join("\n"));
  assert.equal(p4.failures.length, 0, `expect(...) pure insertion must succeed: ${JSON.stringify(p4.failures)}`);

  // 2e. Unanchored pure insertion (0 context, 0 minus) -> MUST REJECT
  const pUnanchored = parsePatch([
    `[src/a.ts#${hash}]`,
    "REPLACE MATCH:",
    "+export const x = 1;",
  ].join("\n"));
  assert.equal(pUnanchored.failures.length, 1, "unanchored REPLACE MATCH must fail");

  // 2f. D5 omitted-'-' return trap -> MUST REJECT
  const pD5Return = parsePatch([
    `[src/planner.py#${hash}]`,
    "REPLACE MATCH:",
    "   return _plan_internal(cfg)",
    "+  return _plan_internal(cfg, strict=True)",
  ].join("\n"));
  assert.equal(pD5Return.failures.length, 1, "D5 omitted-'-' return trap must be rejected");
  assert.match(String(pD5Return.failures[0].message ?? ""), /omitted '-'/);

  // 2g. Sole context anchor duplicated verbatim as replacement -> MUST REJECT
  const pVerbatimDup = parsePatch([
    `[src/planner.py#${hash}]`,
    "REPLACE MATCH:",
    "   const total = computeSubtotal(items);",
    "+  const total = computeSubtotal(items);",
  ].join("\n"));
  assert.equal(pVerbatimDup.failures.length, 1, "verbatim immediate anchor duplication must be rejected");
});

// ============================================================================
// 3. Cold tsserver refactor.rename with `{ character: 0 }` on `export function`
// ============================================================================
test("3. Cold tsserver refactor.rename handles explicit character:0 on export keyword and updates all importers on first call", async (t) => {
  const root = makeTempDir("w5a-cold-rename-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", moduleResolution: "bundler", noEmit: true } }, null, 2),
  );
  writeFileSync(
    join(root, "src/index.ts"),
    "export function computeTotal(price: number): number {\n  return price * 100;\n}\n",
  );
  writeFileSync(
    join(root, "src/caller.ts"),
    "import { computeTotal } from './index';\nexport const demo = computeTotal(42);\n",
  );
  commitAll(root, "init");

  const res = await refactorRenameSymbol({
    cwd: root,
    path: "src/index.ts",
    line: 1,
    character: 0,
    newName: "calculateTotalCents",
  });
  assert.equal(res.ok, true, `cold rename failed: ${res.text}`);
  assert.ok(res.files.length >= 2, `expected both src/index.ts and src/caller.ts updated on cold start, got: ${res.text}`);
  assert.match(readFileSync(join(root, "src/index.ts"), "utf8"), /export function calculateTotalCents/);
  assert.match(readFileSync(join(root, "src/caller.ts"), "utf8"), /import \{ calculateTotalCents \} from '\.\/index'/);
  assert.match(readFileSync(join(root, "src/caller.ts"), "utf8"), /calculateTotalCents\(42\)/);
});

// ============================================================================
// 4. Bare-file seeds fusion (never false [DISJOINT]) + clue-spine logic anchoring
//    + SavedGuides arrow component & React.lazy JSX render windows
//    + implicit query-param/history.replaceState trace + gibberish floor
// ============================================================================
test("4. refs elevations: bare-file fusion, clue-spine logic anchoring, SavedGuides arrow/lazy JSX, implicit query-param, gibberish abstention, /private/tmp displayPath", async (t) => {
  const root = makeTempDir("w5a-refs-30x-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "frontend/src/workbench"), { recursive: true });
  mkdirSync(join(root, "frontend/src/pages"), { recursive: true });

  writeFileSync(
    join(root, "frontend/src/workbench/studioUrl.ts"),
    [
      "export function studioChoiceKey(slot: string): string { return `c.${slot}`; }",
      "export function replaceStudioOptionUrl(opt: string): void {",
      "  const params = new URLSearchParams(window.location.search);",
      "  params.set('option', opt);",
      "  window.history.replaceState(null, '', `?${params.toString()}`);",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "frontend/src/workbench/useStudioChoice.ts"),
    [
      "import { studioChoiceKey, replaceStudioOptionUrl } from './studioUrl';",
      "export interface StudioChoiceResult { active: string; select: (v: string) => void }",
      "export type StudioChoiceMode = 'single' | 'compare';",
      "export function useStudioChoice(slot: string): StudioChoiceResult {",
      "  const [opt, setOpt] = useQueryState('option');",
      "  return {",
      "    active: studioChoiceKey(slot) + opt,",
      "    select: (v: string) => { setOpt(v); replaceStudioOptionUrl(v); },",
      "  };",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "frontend/src/workbench/OptionSwitcher.tsx"),
    [
      "import { useState } from 'react';",
      "import { useStudioChoice } from './useStudioChoice';",
      "import { workbenchContext } from './studioUrl';",
      "export function OptionSwitcher({ slots }: { slots: string[] }) {",
      "  const choice = useStudioChoice('main');",
      "  const [showEliminated, setShowEliminated] = useState(false);",
      "  const eliminatedSlots = slots.filter(s => s.startsWith('x-'));",
      "  const onEliminateOption = (id: string) => {",
      "    setShowEliminated(eliminatedSlots.length > 0);",
      "    choice.select(id);",
      "  };",
      "  return <button onClick={() => onEliminateOption('1')}>{String(showEliminated)}</button>;",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "frontend/src/pages/SavedGuides.tsx"),
    [
      "export const SavedGuides = ({ active }: { active: boolean }) => {",
      "  return <section data-active={String(active)}>Saved Guides</section>;",
      "};",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "frontend/src/pages/SavedPage.tsx"),
    [
      "import { lazy } from 'react';",
      "const SavedGuides = lazy(() => import('./SavedGuides').then(m => ({ default: m.SavedGuides })));",
      "export function SavedPage({ tab }: { tab: string }) {",
      "  const padding1 = 1;",
      "  const padding2 = 2;",
      "  const padding3 = 3;",
      "  const padding4 = 4;",
      "  if (tab === 'guides') {",
      "    return <SavedGuides active={true} />;",
      "  }",
      "  return <SavedGuides active={false} />;",
      "}",
    ].join("\n") + "\n",
  );
  commitAll(root, "init");
  await graphSyncWithPiNav({ root, force: true });

  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsTool = pi.tools.get("refs");
  const ctx = makeCtx(root);

  // 4a. Bare-file 3-seed fusion MUST link directly (zero false [DISJOINT]!)
  const fusion = await refsTool.execute("f1", {
    queries: [
      "frontend/src/workbench/studioUrl.ts",
      "frontend/src/workbench/useStudioChoice.ts",
      "frontend/src/workbench/OptionSwitcher.tsx",
    ],
  }, undefined, undefined, ctx);
  const fusionText = fusion.content[0].text;
  assert.doesNotMatch(fusionText, /\[DISJOINT\]/, `coupled bare files must never be [DISJOINT]:\n${fusionText}`);
  assert.match(fusionText, /Direct Seed Links/, `expected Direct Seed Links:\n${fusionText}`);

  // 4b. Clue-spine anchors on logic body (showEliminated / eliminatedSlots / onEliminateOption), NOT import lines!
  const clue = await refsTool.execute("c1", { target: "eliminated option workbench" }, undefined, undefined, makeCtx(root));
  const clueText = clue.content[0].text;
  assert.match(clueText, /showEliminated|eliminatedSlots|onEliminateOption/, `expected logic body anchor:\n${clueText}`);
  assert.doesNotMatch(clueText, /@ L[123]\b/, `clue spine must not anchor on top-of-file imports:\n${clueText}`);
  assert.match(clueText, /Related clue hits:\n\s+- .* — /, `expected 1-line snippets on Related clue hits:\n${clueText}`);

  // 4c. Exported arrow component `SavedGuides` routes to cross-file callers + lazy JSX render callsites (NOT local value-trace!)
  const sg = await refsTool.execute("sg1", { target: "SavedGuides" }, undefined, undefined, ctx);
  const sgText = sg.content[0].text;
  assert.doesNotMatch(sgText, /\| value-trace\]/, `SavedGuides arrow component must NOT route to value-trace:\n${sgText}`);
  assert.match(sgText, /SavedPage\.tsx/, `expected SavedPage.tsx caller:\n${sgText}`);
  assert.match(sgText, /<SavedGuides active=/, `expected lazy JSX render callsite window:\n${sgText}`);

  // 4d. Implicit query-param & browser-global traces
  const qp = await refsTool.execute("qp1", { target: "?option=" }, undefined, undefined, ctx);
  const qpText = qp.content[0].text;
  assert.match(qpText, /implicit-contract/, `expected implicit-contract header:\n${qpText}`);
  assert.match(qpText, /useStudioChoice\.ts/, `expected useQueryState('option') consumer:\n${qpText}`);
  assert.match(qpText, /studioUrl\.ts/, `expected params.set('option') producer:\n${qpText}`);

  const hist = await refsTool.execute("h1", { target: "history.replaceState" }, undefined, undefined, ctx);
  assert.match(hist.content[0].text, /studioUrl\.ts/, `expected history.replaceState site:\n${hist.content[0].text}`);

  // 4e. Gibberish floor: cleanly abstains (pinnedHighConfidence = false, lowConfidence = true)
  const gib = await refsTool.execute("g1", { target: "purple elephants quantum waffles" }, undefined, undefined, ctx);
  assert.match(gib.content[0].text, /low-confidence|Abstained|not found/i, `expected gibberish abstention:\n${gib.content[0].text}`);
  assert.notEqual(gib.structuredContent?.conceptCluster?.pinnedHighConfidence, true);

  // 4f. displayPath canonicalizes /tmp -> /private/tmp symlink mismatch
  const canonRoot = realpathSync(root);
  const absFile = join(canonRoot, "frontend/src/workbench/studioUrl.ts");
  assert.equal(displayPath(root, absFile), "frontend/src/workbench/studioUrl.ts");
});

// ============================================================================
// 5. diff({}) Python class/method dedupe + read("hub-data.json::?X-Team")
//    + lsp_validate({}) denominator + [Repo Pulse] Python/AGENTS/scale
//    + docs_search single-number backlink guard
// ============================================================================
test("5. diff({}) Python dedupe, read('hub-data.json::?X-Team'), lsp_validate denominator, [Repo Pulse] Python, docs_search numeric guard", async (t) => {
  const root = makeTempDir("w5a-sec3-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);

  // 5a. Heterogeneous hub-data.json
  mkdirSync(join(root, "interviews"), { recursive: true });
  const hubJson = JSON.stringify({
    meta: { owner: "demo", updated: "2026-12-04" },
    scheduleDays: [
      { day: "Mon", slots: [{ company: "Acme", time: "10:00" }] },
      { day: "Fri", slots: [{ company: "Stripe", time: "11:00" }, { company: "X-Team", time: "23:00 CET", status: "scheduled" }] },
    ],
    companies: [
      { name: "Stripe", stage: "onsite" },
      { name: "X-Team", stage: "final", note: "Friday 23:00 CET late slot" },
    ],
  }, null, 2) + "\n";
  writeFileSync(join(root, "interviews/hub-data.json"), hubJson);

  // 5b. Small Python service with tests/test_*.py + engine/AGENTS.md
  mkdirSync(join(root, "engine"), { recursive: true });
  mkdirSync(join(root, "workers"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "engine/AGENTS.md"), "# Engine Invariants\n- Bounded retries.\n");
  writeFileSync(
    join(root, "engine/queue.py"),
    [
      "class RetryQueue:",
      "    def __init__(self):",
      "        self._items = []",
      "",
      "    def push(self, item):",
      "        self._items.append(item)",
      "",
      "    def pop_due(self):",
      "        return self._items.pop(0) if self._items else None",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "workers/poller.py"),
    "def poll_once(cursor: int) -> int:\n    return cursor + 1\n",
  );
  writeFileSync(
    join(root, "tests/test_delivery.py"),
    "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): self.assertTrue(True)\n",
  );

  // 5c. Docs vault for single-number backlink guard
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "docs/index.md"), "# Index\nSee [[other]] and [[unrelated]].\nItem 999.\n");
  writeFileSync(join(root, "docs/other.md"), "# Other\nReferenced by [[index]].\n");
  writeFileSync(join(root, "docs/unrelated.md"), "# Unrelated\nBacklinked from [[index]].\n");

  commitAll(root, "init");

  // Mutate both RetryQueue methods AND workers/poller.py
  writeFileSync(
    join(root, "engine/queue.py"),
    [
      "class RetryQueue:",
      "    def __init__(self):",
      "        self._items = []",
      "        self._attempts = {}",
      "",
      "    def push(self, item):",
      "        self._attempts[item] = self._attempts.get(item, 0) + 1",
      "        self._items.append(item)",
      "",
      "    def pop_due(self):",
      "        return self._items.pop(0) if self._items else None",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "workers/poller.py"),
    "def poll_once(cursor: int) -> int:\n    return max(0, cursor) + 1\n",
  );

  const pi = makeFakePi();
  registerReadTool(pi);
  registerDiffTool(pi);
  registerDocsSearchTool(pi);
  registerGrepTool(pi);
  const ctx = makeCtx(root);

  // Check read("interviews/hub-data.json::?X-Team")
  const jsonRes = await pi.tools.get("read").execute("r-json", { path: "interviews/hub-data.json::?X-Team" }, undefined, undefined, ctx);
  const jsonText = jsonRes.content[0].text;
  assert.match(jsonText, /scheduleDays\[1\]\.slots\[1\]/, `expected exact nested jsonPath:\n${jsonText}`);
  assert.match(jsonText, /companies\[1\]/, `expected companies[1] jsonPath:\n${jsonText}`);
  assert.match(jsonText, /L\d+\.\.L\d+/, `expected exact line range:\n${jsonText}`);
  assert.match(jsonText, /#[0-9A-F]{8}/, `expected #HASH edit authority:\n${jsonText}`);

  // Check diff({}) dedupe: must include workers/poller.py and NOT duplicate RetryQueue + child method lines!
  const diffRes = await pi.tools.get("diff").execute("d1", {}, undefined, undefined, ctx);
  const diffText = diffRes.content[0].text;
  assert.match(diffText, /workers\/poller\.py/, `workers/poller.py must not be evicted:\n${diffText}`);
  const attemptsAddedCount = (diffText.match(/\+\s+old:.*self\._attempts = \{\}/g) ?? []).length;
  assert.equal(attemptsAddedCount, 1, `expected self._attempts = {} printed exactly ONCE (no class+method duplication), got ${attemptsAddedCount}:\n${diffText}`);

  // Check [Repo Pulse] Python unittest + nested engine/AGENTS.md + small repo scale
  const pulse = buildRepoPulseCard(root);
  assert.ok(pulse);
  assert.match(pulse.text, /test: "python3 -m unittest discover -s tests"/, `expected unittest runner:\n${pulse.text}`);
  assert.match(pulse.text, /AGENTS\.md: engine\/AGENTS\.md/, `expected nested engine/AGENTS.md:\n${pulse.text}`);
  assert.match(pulse.text, /3 py · \d+L/, `expected small repo file/line scale:\n${pulse.text}`);

  // Check docs_search single-number ("999") does NOT trigger backlink closure expansion
  const docRes = await pi.tools.get("docs_search").execute("ds1", { query: "999", path: "docs" }, undefined, undefined, ctx);
  assert.doesNotMatch(docRes.content[0].text, /\[CLOSURE · .* -> (?:backlink|link)\]/, `single-number query must not trigger backlink closure:\n${docRes.content[0].text}`);

  // 5d. lsp_validate({}) direct-importer denominator (`12/15 direct 1-hop importers checked; 3 omitted`)
  const lspDir = makeTempDir("w5a-lsp-denom-");
  t.after(() => rmSync(lspDir, { recursive: true, force: true }));
  initGitRepo(lspDir);
  mkdirSync(join(lspDir, "src"), { recursive: true });
  writeFileSync(join(lspDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", noEmit: true } }));
  writeFileSync(join(lspDir, "src/core.ts"), "export function helper(a: number): number { return a + 1; }\n");
  for (let i = 0; i < 15; i++) {
    writeFileSync(join(lspDir, `src/imp_${String(i).padStart(2, "0")}.ts`), `import { helper } from './core';\nexport const v${i} = helper(${i});\n`);
  }
  commitAll(lspDir, "init");
  writeFileSync(join(lspDir, "src/core.ts"), "export function helper(a: number): number { return a + 2; }\n");

  const piLsp = makeFakePi();
  registerLspValidateTool(piLsp);
  const lspRes = await piLsp.tools.get("lsp_validate").execute("lsp1", {}, undefined, undefined, makeCtx(lspDir));
  assert.match(
    lspRes.content[0].text,
    /\+ 12\/15 direct 1-hop importers checked; 3 omitted/,
    `expected denominator with omitted count:\n${lspRes.content[0].text}`,
  );
});

// ============================================================================
// 6. Outgoing-callee concept_cluster enrichment: multi-line function calling
//    URL/choice helpers ranks in Pinned Cluster above shallow options interfaces
// ============================================================================
test("6. concept_cluster enriches function/method FTS + embeddings with outgoing edges.target_symbol (cold + incremental)", async (t) => {
  const root = makeTempDir("w5a-callee-enrich-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src/workbench"), { recursive: true });
  writeFileSync(
    join(root, "src/workbench/studioUrl.ts"),
    [
      "export const STUDIO_CHOICE_PREFIX = 'c.';",
      "export function studioChoiceKey(scope: string, name: string): string {",
      "  return `${STUDIO_CHOICE_PREFIX}${scope}.${name}`;",
      "}",
      "export function isStudioChoiceParam(key: string): boolean {",
      "  return key.startsWith(STUDIO_CHOICE_PREFIX);",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src/workbench/useStudioChoice.ts"),
    [
      "import { studioChoiceKey } from './studioUrl';",
      "export interface StudioChoiceOptions {",
      "  readonly history?: 'push' | 'replace';",
      "}",
      "export interface StudioIntChoiceOptions extends StudioChoiceOptions {",
      "  readonly min?: number;",
      "  readonly max?: number;",
      "}",
      "export function useStudioChoice<T extends string>(",
      "  scope: string,",
      "  name: string,",
      "  defaultValue: T,",
      "  options?: StudioChoiceOptions,",
      "): readonly [T, (next: T) => void] {",
      "  const key = studioChoiceKey(scope, name);",
      "  const history = options?.history ?? 'push';",
      "  return [defaultValue, () => void `${key}:${history}`] as const;",
      "}",
    ].join("\n") + "\n",
  );
  commitAll(root, "init");

  const syncRes = await graphSyncWithPiNav({ root, force: true });
  assert.equal(syncRes?.ok, true);

  const coldRes = await graphQueryWithPiNav({
    root,
    op: "concept_cluster",
    query: "how studio option choices sync into URL query params",
    limit: 4,
  });
  assert.equal(coldRes?.ready, true);
  const coldNodes = coldRes?.clusters?.[0]?.nodes ?? [];
  assert.ok(
    coldNodes.some((n) => n.name === "useStudioChoice" && n.kind === "function"),
    `expected useStudioChoice function in cold Pinned Cluster, got: ${JSON.stringify(coldNodes)}`,
  );
  const fnIdx = coldNodes.findIndex((n) => n.name === "useStudioChoice");
  const ifaceIdx = coldNodes.findIndex((n) => n.name === "StudioChoiceOptions");
  if (ifaceIdx !== -1) {
    assert.ok(fnIdx < ifaceIdx, `useStudioChoice (idx=${fnIdx}) must rank above StudioChoiceOptions (idx=${ifaceIdx})`);
  }

  // Incremental targeted sync must preserve callee-enriched FTS tokens!
  writeFileSync(
    join(root, "src/workbench/useStudioChoice.ts"),
    readFileSync(join(root, "src/workbench/useStudioChoice.ts"), "utf8").replace(
      "const history = options?.history ?? 'push';",
      "const history = options?.history ?? 'replace';",
    ),
  );
  const incRes = await graphSyncWithPiNav({ root, paths: ["src/workbench/useStudioChoice.ts"], force: true });
  assert.equal(incRes?.ok, true);
  const warmRes = await graphQueryWithPiNav({
    root,
    op: "concept_cluster",
    query: "how studio option choices sync into URL query params",
    limit: 4,
  });
  const warmNodes = warmRes?.clusters?.[0]?.nodes ?? [];
  assert.ok(
    warmNodes.some((n) => n.name === "useStudioChoice" && n.kind === "function"),
    `expected useStudioChoice function in incremental Pinned Cluster, got: ${JSON.stringify(warmNodes)}`,
  );
});
