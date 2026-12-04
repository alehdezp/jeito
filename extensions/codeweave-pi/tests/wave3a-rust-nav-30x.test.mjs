// Wave 3A Contract & Integration Suite (`extensions/codeweave-pi/**`):
// 1. Subsystem Architecture Topology (`refs(dir)`) with 1-hop barrel attribution
// 2. Multi-Query Co-Connected Subgraph Fusion (`refs({ queries })` + `targets` alias + `[DISJOINT]`)
// 3. Plain-English Concept -> Connected Cluster Pinning (`concept_cluster` + `nodes_fts` + lazy `node_vectors`)
// 4. Unified `computeSignatureCascade` (`0ms` body edit, 1-line additive optional, breaking 1-Hop Break packet)
// 5. All `taste-breaker` & Loop-A debrief seals (`refactor-rename`, `Class.method` slicing, lazy wrapper exclusion,
//    competing definitions & `Did you mean`, `res.content[0]` auto-literal, ShapeDigest rare bools & >=200L jsonl,
//    Markdown `[Scope:]`, `find({})` / `find({ scope })`, `[Repo Pulse]` python/uv, `docs_search` weak-noise cap & claims filter).

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { registerRefsTool } from "../src/tools/refs.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerFindTool } from "../src/tools/find.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { renderRead, buildMarkdownScopePin } from "../src/core/read-renderer.ts";
import { computeSignatureCascade, diffExportedSignatures } from "../src/core/signature-cascade.ts";
import { refactorRenameSymbol } from "../src/core/refactor-rename.ts";
import { computeDataShapeDigest, projectDataSlice } from "../src/core/gcformat.ts";
import { buildRepoPulseCard } from "../src/core/frozen-project-map.ts";
import { isTestLikePath } from "../src/core/doc-code-index.ts";
import { buildDocsClaimsLedger } from "../src/core/docs-claims-view.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { truncateBoundarySummary, readBoundaryDocOneLineSummary } from "../src/core/refs-superpowers.ts";

function makeTools() {
  const map = new Map();
  const pi = { registerTool(def) { map.set(def.name, def); } };
  registerRefsTool(pi);
  registerReadTool(pi);
  registerGrepTool(pi);
  registerFindTool(pi);
  registerDocsSearchTool(pi);
  return map;
}

const makeCtx = (cwd, sessionId = `w3a-${Math.random().toString(36).slice(2)}`) => ({
  cwd,
  sessionManager: {
    getSessionId: () => sessionId,
    getCwd: () => cwd,
    getBranch: () => [],
    buildContextEntries: () => [],
  },
});

async function makeFixtureRepo(t, prefix = "wave3a-") {
  const raw = await mkdtemp(join(tmpdir(), prefix));
  const root = await realpath(raw);
  await mkdir(join(root, ".git"));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  return root;
}

test("Wave 3A #1 & #2 & #3: refs(dir) topology with barrel attribution, refs({ queries }) subgraph fusion with [DISJOINT], and concept_cluster pinning", async t => {
  const root = await makeFixtureRepo(t, "w3a-graph-");
  await mkdir(join(root, "src/workbench/hooks"), { recursive: true });
  await mkdir(join(root, "src/workbench/components"), { recursive: true });
  await mkdir(join(root, "src/isolated"), { recursive: true });

  await writeFile(join(root, "src/workbench/AGENTS.md"), "---\ndescription: Workbench option switching and studio URL state.\n---\n# Workbench\n");
  await writeFile(
    join(root, "src/workbench/studioUrl.ts"),
    "export function parseStudioUrl(search: string) { return new URLSearchParams(search).get('opt'); }\n"
      + "export function writeStudioUrl(opt: string) { return `?opt=${opt}`; }\n",
  );
  await writeFile(
    join(root, "src/workbench/hooks/useStudioChoice.ts"),
    "import { parseStudioUrl, writeStudioUrl } from '../studioUrl.ts';\n"
      + "export function useStudioChoice(search: string) {\n"
      + "  const cur = parseStudioUrl(search);\n"
      + "  return { cur, nextUrl: writeStudioUrl(cur ?? 'a') };\n"
      + "}\n",
  );
  await writeFile(
    join(root, "src/workbench/components/OptionSwitcher.tsx"),
    "import { useStudioChoice } from '../hooks/useStudioChoice.ts';\n"
      + "export function OptionSwitcher(props: { search: string }) {\n"
      + "  const { cur, nextUrl } = useStudioChoice(props.search);\n"
      + "  return `${cur}:${nextUrl}`;\n"
      + "}\n",
  );
  await writeFile(
    join(root, "src/workbench/index.ts"),
    "export { OptionSwitcher } from './components/OptionSwitcher.tsx';\n"
      + "export { useStudioChoice } from './hooks/useStudioChoice.ts';\n",
  );
  await writeFile(
    join(root, "src/App.tsx"),
    "import { OptionSwitcher } from './workbench/index.ts';\n"
      + "export function App() { return OptionSwitcher({ search: '?opt=1' }); }\n",
  );
  await writeFile(
    join(root, "src/isolated/orphan.ts"),
    "export function totallyUnrelatedOrphan() { return 42; }\n",
  );

  await graphSyncWithPiNav({ root, force: true });
  const tools = makeTools();
  const ctx = makeCtx(root);

  // 1. Subsystem Architecture Topology on directory target
  const topoRes = await tools.get("refs").execute("topo", { target: "src/workbench" }, undefined, undefined, ctx);
  const topoText = topoRes.content[0].text;
  assert.match(topoText, /\[refs: src\/workbench \| topology/, topoText);
  assert.match(topoText, /Boundary Docs:/, topoText);
  assert.match(topoText, /AGENTS\.md — Workbench option switching/, topoText);
  assert.match(topoText, /Entrypoints/, topoText);
  assert.match(topoText, /OptionSwitcher\.tsx.*via index\.ts/, `expected 1-hop barrel attribution:\n${topoText}`);
  assert.match(topoText, /External Boundary & Cycles:/, topoText);
  assert.ok(topoRes.structuredContent.topology?.ready === true);

  // 2. Multi-Query Subgraph Fusion (`queries` + `targets` alias + `[DISJOINT]`)
  const fuseRes = await tools.get("refs").execute(
    "fuse",
    { targets: ["OptionSwitcher", "studioUrl.ts", "totallyUnrelatedOrphan"] },
    undefined,
    undefined,
    ctx,
  );
  const fuseText = fuseRes.content[0].text;
  assert.match(fuseText, /\[refs: fusion \(3 queries:/, fuseText);
  assert.match(fuseText, /★ src\/workbench\/hooks\/useStudioChoice\.ts:/, `expected bridge junction:\n${fuseText}`);
  assert.match(fuseText, /\[DISJOINT\].*S3/, `expected S3 marked [DISJOINT]:\n${fuseText}`);
  assert.match(fuseText, /Edit-Ready Islands:/, fuseText);

  // 3. Plain-English Concept -> Connected Cluster Pinning
  const conceptRes = await tools.get("refs").execute(
    "concept",
    { target: "how studio option choices sync into URL query params" },
    undefined,
    undefined,
    ctx,
  );
  const conceptText = conceptRes.content[0].text;
  assert.match(conceptText, /concept-cluster/, conceptText);
  assert.match(conceptText, /useStudioChoice|parseStudioUrl|OptionSwitcher/, conceptText);
});

test("Wave 3A #4: Unified computeSignatureCascade (0ms body edit, additive optional 1-liner, breaking 1-Hop Break with seeded SnapshotStore)", async t => {
  const root = await makeFixtureRepo(t, "w3a-cascade-");
  await mkdir(join(root, "src"), { recursive: true });
  const libPath = join(root, "src/pricing.ts");
  const callerPath = join(root, "src/checkout.ts");

  const initialLib = "export interface PriceInput { cents: number; }\nexport function computeTotal(input: PriceInput, taxBps: number): number {\n  return Math.round(input.cents * (1 + taxBps / 10000));\n}\n";
  await writeFile(libPath, initialLib);
  await writeFile(
    callerPath,
    "import { computeTotal } from './pricing.ts';\nexport function runCheckout() {\n  return computeTotal({ cents: 500 }, 800);\n}\n",
  );
  await graphSyncWithPiNav({ root, force: true });

  // Body-only edit -> kind === "none", 0 lines!
  const bodyAfter = initialLib.replace("10000", "10_000");
  const bodyDelta = diffExportedSignatures(libPath, initialLib, bodyAfter);
  assert.equal(bodyDelta.kind, "none");
  const bodyCascade = await computeSignatureCascade({
    cwd: root,
    absolutePath: libPath,
    canonicalPath: libPath,
    display: "src/pricing.ts",
    beforeText: initialLib,
    afterText: bodyAfter,
  });
  assert.equal(bodyCascade.packetText, undefined);

  // Additive optional param -> 1-line non-breaking summary
  const optAfter = initialLib.replace("taxBps: number)", "taxBps: number, discountBps?: number)");
  const optCascade = await computeSignatureCascade({
    cwd: root,
    absolutePath: libPath,
    canonicalPath: libPath,
    display: "src/pricing.ts",
    beforeText: initialLib,
    afterText: optAfter,
  });
  assert.equal(optCascade.delta.kind, "additive_optional");
  assert.match(optCascade.packetText ?? "", /\+optional param discountBps\? on computeTotal \(non-breaking\)/);

  // Breaking required param -> 1-Hop Break packet seeding SnapshotStore!
  const breakAfter = initialLib.replace("taxBps: number)", "taxBps: number, currency: string)");
  const breakCascade = await computeSignatureCascade({
    cwd: root,
    absolutePath: libPath,
    canonicalPath: libPath,
    display: "src/pricing.ts",
    beforeText: initialLib,
    afterText: breakAfter,
  });
  assert.equal(breakCascade.delta.kind, "breaking");
  assert.match(breakCascade.packetText ?? "", /\[1-Hop Break · src\/checkout\.ts:3#[0-9A-F]{8}\]/, breakCascade.packetText ?? "");
  assert.equal(breakCascade.seededCallers, 1);
});

test("Wave 3A Part 2 seals: refactor-rename keyword/cwd/path::Symbol, Class.method slicing, lazy wrapper exclusion, res.content[0] auto-literal, ShapeDigest rare bools, Markdown Scope, Repo Pulse, docs_search claims", async t => {
  const root = await makeFixtureRepo(t, "w3a-seals-");
  await mkdir(join(root, "src"), { recursive: true });
  const calcPath = join(root, "src/calc.ts");
  await writeFile(calcPath, "export async function computePrice(n: number) {\n  return n * 2;\n}\n");

  // 1. refactor-rename: never picks `export` col 0, parses `path::Symbol`, canonicalizes cwd
  let seenPos = null;
  const renRes = await refactorRenameSymbol({
    cwd: root,
    path: "src/calc.ts::computePrice",
    newName: "calculatePrice",
    dryRun: true,
    renameProvider: async (filePath, line0, char0, newName) => {
      seenPos = { filePath, line0, char0 };
      return {
        changes: {
          [filePath]: [{ range: { start: { line: line0, character: char0 }, end: { line: line0, character: char0 + "computePrice".length } }, newText: newName }],
        },
      };
    },
  });
  assert.equal(renRes.ok, true, renRes.error);
  assert.equal(seenPos.line0, 0);
  assert.equal(seenPos.char0, "export async function ".length, "must point at `computePrice`, not `export`");
  assert.equal(renRes.files[0].path, "src/calc.ts", "must not leak ../../../../private/tmp/ paths");

  // 2. Class.method exact AST span slicing (NOT enclosing class)
  const clsPath = join(root, "src/store.ts");
  const clsBody = [
    "export class SnapshotStore {",
    ...Array.from({ length: 50 }, (_, i) => `  private f${i} = ${i};`),
    "  record(key: string) {",
    "    const x = key.trim();",
    "    return x;",
    "  }",
    "}",
  ].join("\n") + "\n";
  await writeFile(clsPath, clsBody);
  const methodRead = await renderRead({ cwd: root, path: "src/store.ts::SnapshotStore.record" });
  assert.ok(methodRead.intervals?.length === 1);
  const spanLen = methodRead.intervals[0].end - methodRead.intervals[0].start + 1;
  assert.ok(spanLen <= 6, `expected exact method span (~4L), got ${spanLen}L:\n${methodRead.text}`);

  // 3. Rust `.../tests.rs` classified as test
  assert.equal(isTestLikePath("native/pi-nav/src/search/declarations/tests.rs"), true);

  // 4. `res.content[0]` auto-literal (not regex accident!)
  const tools = makeTools();
  const ctx = makeCtx(root);
  await writeFile(join(root, "src/caller.ts"), "const a = res.content[0];\nconst b = res_content0;\n");
  const grepRes = await tools.get("grep").execute("g-sub", { pattern: "res.content[0]" }, undefined, undefined, ctx);
  assert.match(grepRes.content[0].text, /Resolved: auto→literal/, grepRes.content[0].text);
  assert.match(grepRes.content[0].text, /res\.content\[0\]/, grepRes.content[0].text);
  assert.match(grepRes.content[0].text, /1 occurrence/, grepRes.content[0].text);
  assert.doesNotMatch(grepRes.content[0].text, /^2:.*res_content0/m, grepRes.content[0].text);

  // 5. Markdown `[Scope:]` includes startLine heading
  const mdLines = ["# Top", "intro", "## Section Two", "body line"];
  assert.equal(buildMarkdownScopePin(mdLines, 3), "[Scope: # Top > ## Section Two (L3)]");

  // 6. ShapeDigest v2: >=200L .jsonl even <32KB, rare boolean outlier (`ok: false` @r42), no `GCF profile=generic`
  const jsonlRows = Array.from({ length: 210 }, (_, i) => JSON.stringify({ id: i, ok: i !== 42, kind: "tick" })).join("\n") + "\n";
  assert.ok(Buffer.byteLength(jsonlRows, "utf8") < 32 * 1024, "fixture must be <32KB");
  await writeFile(join(root, "events.jsonl"), jsonlRows);
  const jsonlRead = await tools.get("read").execute("r-jsonl", { path: "events.jsonl" }, undefined, undefined, ctx);
  const jsonlText = jsonlRead.content[0].text;
  assert.match(jsonlText, /ok:bool\(true:209, rare:false:1 @r42\)/, jsonlText);
  assert.doesNotMatch(jsonlText, /GCF profile=generic/, jsonlText);
  const digest = computeDataShapeDigest(Array.from({ length: 210 }, (_, i) => ({ id: i, ok: i !== 42 })));
  assert.ok(digest.anomalyRows?.some(a => a.rowIndex === 42), "row 42 must be flagged as anomaly");
  const sliced = projectDataSlice(Array.from({ length: 5 }, (_, i) => ({ id: i })));
  assert.doesNotMatch(sliced.gcf, /GCF profile=generic/);

  // 7. [Repo Pulse] detects uv/pytest when package.json has no scripts.test and pyproject.toml exists
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "polyglot", scripts: { build: "vite build" } }));
  await writeFile(join(root, "pyproject.toml"), "[project]\nname = 'polyglot'\n");
  await writeFile(join(root, "uv.lock"), "version = 1\n");
  const pulse = buildRepoPulseCard(root);
  assert.ok(pulse);
  assert.equal(pulse.pm, "uv", pulse.text);
  assert.match(pulse.testScript, /pytest/, pulse.text);

  // 8. docs_claims_view skips YAML frontmatter `tags:` and markdown image `![...]` lines
  const ledger = buildDocsClaimsLedger("retry policy", [{
    path: "docs/policy.md",
    readSelector: "docs/policy.md:1..10",
    label: "Policy",
    startLine: 1,
    endLine: 10,
    finalScore: 0.9,
    snippet: "---\ntitle: Retry Policy\ntags: [retry, policy, production]\n---\n![diagram](assets/retry.png)\nRetries must cap at 3 attempts with exponential backoff.",
  }], root);
  assert.equal(ledger.activeNormative.length, 1);
  assert.doesNotMatch(ledger.activeNormative[0].claim, /^tags:|!\[diagram\]/);
  assert.match(ledger.activeNormative[0].claim, /Retries must cap at 3 attempts/);

  // 9. find({ scope }) includes Scope header & find({}) condenses cleanly
  const findScopeRes = await tools.get("find").execute("f-scope", { pattern: "*.ts", scope: "src" }, undefined, undefined, ctx);
  assert.match(findScopeRes.content[0].text, /Scope: src\//, findScopeRes.content[0].text);
  const findBareRes = await tools.get("find").execute("f-bare", {}, undefined, undefined, ctx);
  assert.doesNotMatch(findBareRes.content[0].text, /withheld|INVALID CALL/i, findBareRes.content[0].text);

  // 10. Lazy import wrapper excluded as competing symbol declaration in refs("SavedGuides")
  await writeFile(join(root, "src/SavedGuides.tsx"), "export function SavedGuides() { return null; }\n");
  await writeFile(join(root, "src/routes.tsx"), "const SavedGuides = lazyWithChunkRetry(() => import('./SavedGuides.tsx'));\nexport const routes = [SavedGuides];\n");
  const sgRes = await tools.get("refs").execute("r-sg", { target: "SavedGuides" }, undefined, undefined, ctx);
  assert.match(sgRes.content[0].text, /\[SYMBOL-RESOLVED: "SavedGuides" → src\/SavedGuides\.tsx::SavedGuides\]/, sgRes.content[0].text);
});

test("Wave 3 Integration: bare file-stem seed resolution, Class.method bare value_ref filtering, and concept-to-spine Edit-Ready Islands", async t => {
  const root = await makeFixtureRepo(t, "w3-int-");
  await mkdir(join(root, "src/workbench"), { recursive: true });
  await mkdir(join(root, "src/core"), { recursive: true });

  await writeFile(
    join(root, "src/workbench/studioUrl.ts"),
    "export const STUDIO_PREFIX = 'c.';\nexport function parseStudioParam(q: string) { return q.startsWith(STUDIO_PREFIX); }\n",
  );
  await writeFile(
    join(root, "src/workbench/useStudioChoice.ts"),
    "import { parseStudioParam } from './studioUrl.ts';\nexport function useStudioChoice(q: string) { return parseStudioParam(q); }\n",
  );
  await writeFile(
    join(root, "src/workbench/OptionSwitcher.tsx"),
    "export function OptionSwitcher(props: { q: string }) { return props.q; }\n",
  );
  await writeFile(
    join(root, "src/workbench/Panel.tsx"),
    "import { OptionSwitcher } from './OptionSwitcher.tsx';\nimport { useStudioChoice } from './useStudioChoice.ts';\nexport function Panel(q: string) { return useStudioChoice(q) ? OptionSwitcher({ q }) : ''; }\n",
  );
  // Class.method target + caller file with BOTH real `store.record(...)` and unrelated bare local `record`
  await writeFile(
    join(root, "src/core/store.ts"),
    "export class SnapshotStore {\n  record(k: string, v: string) { return `${k}:${v}`; }\n}\n",
  );
  await writeFile(
    join(root, "src/core/consumer.ts"),
    "import { SnapshotStore } from './store.ts';\nfunction logIt(x: unknown) { return x; }\nexport function run(store: SnapshotStore) {\n  const record = { id: 1 };\n  logIt(record);\n  return store.record('a', 'b');\n}\n",
  );

  await graphSyncWithPiNav({ root, force: true });
  const tools = makeTools();
  const ctx = makeCtx(root);

  // 1. Bare extensionless stem `"studioUrl"` resolves in single refs() AND 3/3 seeds in refs({ queries })
  const stemSingle = await tools.get("refs").execute("stem-1", { target: "studioUrl" }, undefined, undefined, ctx);
  assert.match(stemSingle.content[0].text, /\[STEM-RESOLVED: "studioUrl" → src\/workbench\/studioUrl\.ts\]/, stemSingle.content[0].text);

  const fuse3 = await tools.get("refs").execute(
    "fuse-3",
    { queries: ["OptionSwitcher", "useStudioChoice", "studioUrl"] },
    undefined,
    undefined,
    ctx,
  );
  const fuseText = fuse3.content[0].text;
  assert.equal(fuse3.structuredContent.fusion.seeds.filter(s => s.resolved).length, 3, fuseText);
  assert.match(fuseText, /S3 "studioUrl" → src\/workbench\/studioUrl\.ts/, fuseText);
  assert.match(fuseText, /★ src\/workbench\/Panel\.tsx:/, fuseText);

  // 2. Class.method caller filtering drops bare local variable `logIt(record)` and retains `store.record('a', 'b')`
  const recRefs = await tools.get("refs").execute("rec-1", { target: "src/core/store.ts::SnapshotStore.record" }, undefined, undefined, ctx);
  const callerLines = (recRefs.structuredContent.callers?.items ?? []).map(c => c.line);
  assert.ok(callerLines.includes(6), `expected store.record call at line 6, got ${JSON.stringify(recRefs.structuredContent.callers?.items)}`);
  assert.equal(callerLines.includes(5), false, `bare local value_ref logIt(record) at line 5 must not pollute SnapshotStore.record callers`);

  // 3. High-confidence concept_cluster (`margin >= 0.15`) attaches Edit-Ready Islands seeded in SnapshotStore
  const ccRes = await tools.get("refs").execute(
    "cc-1",
    { target: "how studio option choices sync into URL query params" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(ccRes.structuredContent.conceptCluster.pinnedHighConfidence, true);
  assert.ok(ccRes.structuredContent.conceptCluster.margin >= 0.15);
  assert.match(ccRes.content[0].text, /Edit-Ready Islands:/, ccRes.content[0].text);
  assert.ok((ccRes.structuredContent.conceptCluster.seen ?? []).length >= 1);
});

test("Wave 3C Precision Polish: exact symbol startLine islands, co-localized ambiguous seed disambiguation, dirty/new-file incremental sync + nodes_fts refresh, and clean boundary-doc truncation", async t => {
  const root = await makeFixtureRepo(t, "w3c-polish-");
  await mkdir(join(root, "src/workbench"), { recursive: true });
  await mkdir(join(root, "src/workbench/sub/deep"), { recursive: true });
  await mkdir(join(root, "src/other"), { recursive: true });

  // Boundary doc with >140 chars and inline backticks near the truncation edge
  await writeFile(
    join(root, "src/workbench/AGENTS.md"),
    [
      "---",
      "description: Dev-only two-tab Studio mounted behind `import.meta.env.DEV` in `frontend/src/App.tsx` with `useStudioChoice` and `OptionSwitcher` URL query synchronization rules.",
      "---",
      "# Workbench",
    ].join("\n"),
  );
  const summary = readBoundaryDocOneLineSummary(join(root, "src/workbench/AGENTS.md"));
  assert.ok(summary.length <= 141, `expected <=141 chars, got ${summary.length}: ${summary}`);
  assert.equal((summary.match(/`/g) ?? []).length % 2, 0, `must never leave unclosed backtick: ${summary}`);
  assert.ok(!summary.endsWith("`useStudio"), `must not slice mid-word: ${summary}`);

  const multiWordBacktick = truncateBoundarySummary(
    "Verify every workspace check by running `npm --prefix extensions/codeweave-pi run test:nav-behavior -- --filter studioUrl-roundtrip-contract` before committing changes.",
    100,
  );
  assert.equal((multiWordBacktick.match(/`/g) ?? []).length % 2, 0, `unclosed backtick in: ${multiWordBacktick}`);
  assert.ok(multiWordBacktick.endsWith("…"), multiWordBacktick);

  // Competing `copy.ts` files + local `const copy = ...` noise in unrelated dir
  await writeFile(join(root, "src/other/copy.ts"), "export const OTHER_COPY = { title: 'Other' };\n");
  await writeFile(join(root, "src/other/unrelated.ts"), "export function noise() { const copy = 'local'; return copy; }\n");
  await writeFile(join(root, "src/workbench/sub/deep/copy.ts"), "export const DEEP_COPY = { title: 'Deep' };\n");
  await writeFile(join(root, "src/workbench/copy.ts"), "export type Lang = 'en' | 'es';\nexport const COPY = { en: { ok: 'OK' } };\n");

  await writeFile(
    join(root, "src/workbench/studioUrl.ts"),
    "export const STUDIO_PREFIX = 'c.';\nexport function studioChoiceKey(scope: string, name: string) { return `${STUDIO_PREFIX}${scope}.${name}`; }\n",
  );
  // Put OptionSwitcher at ~L26 after imports/types so L1..4 would only show imports!
  const fillerLines = Array.from({ length: 22 }, (_, i) => `// workbench header comment line ${i + 1}`).join("\n");
  await writeFile(
    join(root, "src/workbench/OptionSwitcher.tsx"),
    [
      "import { COPY } from './copy.ts';",
      fillerLines,
      "export function OptionSwitcher(props: { label: string }) {",
      "  return `${COPY.en.ok}:${props.label}`;",
      "}",
    ].join("\n") + "\n",
  );
  await writeFile(
    join(root, "src/workbench/WorkbenchPage.tsx"),
    [
      "import { OptionSwitcher } from './OptionSwitcher.tsx';",
      "import { COPY } from './copy.ts';",
      "import { studioChoiceKey } from './studioUrl.ts';",
      "export function WorkbenchPage() {",
      "  return OptionSwitcher({ label: studioChoiceKey('s', COPY.en.ok) });",
      "}",
    ].join("\n") + "\n",
  );

  // Warm initial graph BEFORE creating `useStudioChoice.ts` (simulating stale worktree DB!)
  await graphSyncWithPiNav({ root, force: true });

  // Now create a brand-new branch file `useStudioChoice.ts` + edit `WorkbenchPage.tsx` WITHOUT manual graphSync!
  const hookFiller = Array.from({ length: 16 }, (_, i) => `// hook helper doc line ${i + 1}`).join("\n");
  await writeFile(
    join(root, "src/workbench/useStudioChoice.ts"),
    [
      "import { studioChoiceKey } from './studioUrl.ts';",
      hookFiller,
      "export function useStudioChoice(scope: string, name: string) {",
      "  return studioChoiceKey(scope, name);",
      "}",
      "export function coordinateBeaconTelemetryChannel(channel: string) {",
      "  return `beacon:${channel}:${studioChoiceKey('b', channel)}`;",
      "}",
    ].join("\n") + "\n",
  );
  await writeFile(
    join(root, "src/workbench/WorkbenchPage.tsx"),
    [
      "import { OptionSwitcher } from './OptionSwitcher.tsx';",
      "import { COPY } from './copy.ts';",
      "import { useStudioChoice } from './useStudioChoice.ts';",
      "export function WorkbenchPage() {",
      "  return OptionSwitcher({ label: useStudioChoice('s', COPY.en.ok) });",
      "}",
    ].join("\n") + "\n",
  );

  const tools = makeTools();
  const ctx = makeCtx(root);

  // 1. Subgraph fusion auto-syncs dirty/new `useStudioChoice.ts`, co-localizes `copy` -> `src/workbench/copy.ts`,
  //    and renders exact symbol startLine islands (`export function OptionSwitcher` & `export function useStudioChoice`)!
  const fuseRes = await tools.get("refs").execute(
    "w3c-fuse",
    { queries: ["OptionSwitcher", "copy", "useStudioChoice", "studioUrl"] },
    undefined,
    undefined,
    ctx,
  );
  const fuseText = fuseRes.content[0].text;
  const seeds = fuseRes.structuredContent.fusion.seeds;
  assert.equal(seeds[1].path, "src/workbench/copy.ts", `expected co-localized src/workbench/copy.ts, got:\n${fuseText}`);
  assert.equal(seeds[1].colocalized, true, fuseText);
  assert.equal(fuseRes.structuredContent.fusion.disjointSeeds.length, 0, `new branch file must NOT be [DISJOINT]:\n${fuseText}`);
  assert.ok(seeds[0].line >= 24, `OptionSwitcher startLine should be >=24, got ${seeds[0].line}`);
  assert.ok(seeds[2].line >= 18, `useStudioChoice startLine should be >=18, got ${seeds[2].line}`);
  assert.match(fuseText, /export function OptionSwitcher/, `Edit-Ready Islands must show OptionSwitcher header, not L1..4 imports:\n${fuseText}`);
  assert.match(fuseText, /export function useStudioChoice/, `Edit-Ready Islands must show useStudioChoice header, not L1..4 imports:\n${fuseText}`);

  // 2. dir_topology reflects the newly created file automatically
  const topoRes = await tools.get("refs").execute("w3c-topo", { target: "src/workbench" }, undefined, undefined, ctx);
  assert.match(topoRes.content[0].text, /useStudioChoice\.ts/, topoRes.content[0].text);
  assert.equal((topoRes.content[0].text.match(/`/g) ?? []).length % 2, 0, `boundary summary backticks must stay balanced:\n${topoRes.content[0].text}`);

  // 3. Incremental `nodes_fts` refresh: concept_cluster immediately finds the newly added symbol!
  const ccRes = await tools.get("refs").execute(
    "w3c-cc",
    { target: "coordinate beacon telemetry channel studio choice" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(ccRes.content[0].text, /coordinateBeaconTelemetryChannel|useStudioChoice/, `expected incrementally refreshed nodes_fts hit:\n${ccRes.content[0].text}`);
});
