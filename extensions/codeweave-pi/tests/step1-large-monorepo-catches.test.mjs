import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { registerRefsTool } from "../src/tools/refs.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import {
  cloneMarkdownFrontmatterExposureState,
  commitMarkdownFrontmatterExposure,
} from "../src/core/markdown-frontmatter.ts";

function makeTempGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function makeFakePi() {
  const tools = new Map();
  return {
    registerTool(def) { tools.set(def.name, def); },
    on() {},
    registerCommand() {},
    tool(name) { return tools.get(name); },
  };
}

test("Catch #1 & #3b: refs resolves dynamic lazy(() => import(...)) callers uncapped + surfaces thin-wrapper same-file CONFIG preview", async (t) => {
  const root = makeTempGitRepo("step1-catch1-");
  const prevDisableGraph = process.env.PI_NAV_DISABLE_AUTO_GRAPH;
  process.env.PI_NAV_DISABLE_AUTO_GRAPH = "1";
  t.after(() => {
    if (prevDisableGraph === undefined) delete process.env.PI_NAV_DISABLE_AUTO_GRAPH;
    else process.env.PI_NAV_DISABLE_AUTO_GRAPH = prevDisableGraph;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src", "workbench", "views"), { recursive: true });
  writeFileSync(
    join(root, "src", "workbench", "OptionSwitcher.tsx"),
    [
      "export interface OptionConfig { entry: string; options: Array<{ name: string }>; }",
      "export function OptionSwitcher({ config }: { config: OptionConfig }) {",
      "  return config.entry;",
      "}",
    ].join("\n") + "\n",
  );
  const configLines = [
    'import { OptionSwitcher } from "../OptionSwitcher";',
    "const CONFIG = {",
    '  entry: "demo-trip",',
    '  liveRoute: "/trips",',
    "  options: [",
    ...Array.from({ length: 40 }, (_, i) => `    { name: "Option ${i + 1}" },`),
    "  ],",
    "};",
    "",
    "export default function TripProposalView() {",
    "  return <OptionSwitcher config={CONFIG} />;",
    "}",
  ];
  writeFileSync(join(root, "src", "workbench", "views", "TripProposalView.tsx"), configLines.join("\n") + "\n");
  writeFileSync(
    join(root, "src", "workbench", "ProposalsTab.tsx"),
    [
      "const lazy = (fn: () => Promise<unknown>) => fn;",
      "export const VIEW_LOADERS = {",
      "  'demo-trip': lazy(() => import('./views/TripProposalView')),",
      "};",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src", "workbench", "views", "catalog.ts"),
    [
      "const lazy = (fn: () => Promise<unknown>) => fn;",
      "export const CATALOG = [",
      "  { id: 'demo-trip', view: lazy(() => import('./TripProposalView')) },",
      "];",
    ].join("\n") + "\n",
  );
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

  const pi = makeFakePi();
  registerRefsTool(pi, {});
  const ctx = { cwd: root, sessionManager: { getSessionId: () => `s1-${Date.now()}`, getBranch: () => [] } };
  const res = await pi.tool("refs").execute("c1", { target: "TripProposalView" }, undefined, undefined, ctx);
  const text = res.content[0].text;
  const sc = res.structuredContent;

  assert.equal(sc.ok, true, text);
  assert.equal(sc.callers.capped, false, text);
  assert.equal(sc.callers.complete, true, text);
  assert.equal(sc.callers.total, 2, text);
  assert.match(text, /src\/workbench\/ProposalsTab\.tsx:3/, text);
  assert.match(text, /src\/workbench\/views\/catalog\.ts:3/, text);
  assert.doesNotMatch(text, /scan_capped|UNPROVEN NEGATIVE/, text);

  // Catch #3b: thin <20L wrapper surfaces bounded <=35L same-file CONFIG preview
  assert.ok(Array.isArray(sc.neighborhood?.sameFileRefs) && sc.neighborhood.sameFileRefs.length === 1, text);
  assert.equal(sc.neighborhood.sameFileRefs[0].symbol, "CONFIG");
  const iv = sc.neighborhood.sameFileRefs[0].intervals[0];
  assert.ok(iv.end - iv.start + 1 <= 35, `expected <=35L bounded preview, got ${iv.start}..${iv.end}`);
  assert.match(text, /Same-file referenced symbol \(CONFIG · L2\.\.47, showing L2\.\.36\)/, text);
  assert.match(text, /\[SYMBOL-RESOLVED: "TripProposalView" → src\/workbench\/views\/TripProposalView\.tsx::TripProposalView\]/, text);
});

test("Catch #2: repeat bare read on unchanged >400L structural-outline file deduplicates to crisp 2-line receipt", async (t) => {
  const root = makeTempGitRepo("step1-catch2-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const pyLines = [
    "import os",
    "import sys",
    ...Array.from({ length: 220 }, (_, i) => [
      `def helper_${i}(x):`,
      `    val = x + ${i}`,
      `    if val > 10:`,
      `        return val * 2`,
      `    return val`,
      "",
    ]).flat(),
  ];
  writeFileSync(join(root, "dev.py"), pyLines.join("\n"));

  const pi = makeFakePi();
  registerReadTool(pi, {});
  const sid = `s2-${Date.now()}`;
  const ctx = { cwd: root, sessionManager: { getSessionId: () => sid, getBranch: () => [] } };

  const first = await pi.tool("read").execute("r1", { path: "dev.py" }, undefined, undefined, ctx);
  const firstText = first.content[0].text;
  assert.equal(first.structuredContent.summarized, true);
  assert.ok(firstText.length > 1000, `expected >1KB structural outline on first read, got ${firstText.length}`);

  const second = await pi.tool("read").execute("r2", { path: "dev.py" }, undefined, undefined, ctx);
  const secondText = second.content[0].text;
  assert.ok(secondText.length < 260, `expected compact ~150-220B receipt on repeat bare read, got ${secondText.length}:\n${secondText}`);
  assert.match(secondText, /structural outline already in active context/, secondText);
  assert.equal(second.structuredContent.hash, first.structuredContent.hash);
  assert.match(secondText, new RegExp(`#${first.structuredContent.hash}`), secondText);

  // Explicit range or fresh:true bypasses outline dedupe
  const ranged = await pi.tool("read").execute("r3", { path: "dev.py:1..10" }, undefined, undefined, ctx);
  assert.match(ranged.content[0].text, /1:import os/);
  const fresh = await pi.tool("read").execute("r4", { path: "dev.py", fresh: true }, undefined, undefined, ctx);
  assert.ok(fresh.content[0].text.length > 1000, "fresh:true must deliver full outline again");
});

test("Catch #3a: refs ranks prod callers first, collapses excess script/bench & test rows, and eliminates double-section duplication", async (t) => {
  const root = makeTempGitRepo("step1-catch3-");
  const prevDisableGraph = process.env.PI_NAV_DISABLE_AUTO_GRAPH;
  process.env.PI_NAV_DISABLE_AUTO_GRAPH = "1";
  t.after(() => {
    if (prevDisableGraph === undefined) delete process.env.PI_NAV_DISABLE_AUTO_GRAPH;
    else process.env.PI_NAV_DISABLE_AUTO_GRAPH = prevDisableGraph;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(
    join(root, "src", "engine.ts"),
    [
      "export function runEngine(input: string): string {",
      "  setTimeout(() => {}, 0);",
      "  return input.trim();",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(join(root, "src", "handler.ts"), 'import { runEngine } from "./engine.ts";\nexport function handle(x: string) { return runEngine(x); }\n');
  for (let i = 1; i <= 3; i++) {
    writeFileSync(join(root, "scripts", `bench-${i}.mjs`), `import { runEngine } from "../src/engine.ts";\nexport const b${i} = runEngine("b");\n`);
    writeFileSync(join(root, "tests", `engine-${i}.test.mjs`), `import { runEngine } from "../src/engine.ts";\nexport const t${i} = runEngine("t");\n`);
  }
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

  const pi = makeFakePi();
  registerRefsTool(pi, {});
  const ctx = { cwd: root, sessionManager: { getSessionId: () => `s3-${Date.now()}`, getBranch: () => [] } };
  const res = await pi.tool("refs").execute("c3", { target: "runEngine" }, undefined, undefined, ctx);
  const text = res.content[0].text;

  // Prod caller ranked first in structuredContent.callers.items
  assert.equal(res.structuredContent.callers.items[0].path, "src/handler.ts");
  // Excess script/bench & test rows collapsed to clean summary line
  assert.match(text, /\+ 3 script\/bench, 3 test callers/, text);
  assert.doesNotMatch(text, /scripts\/bench-1\.mjs:/, text);
  assert.doesNotMatch(text, /tests\/engine-1\.test\.mjs:/, text);
  // Zero duplicate [Boundary: ...] lines or duplicate Callers header in Causal Neighborhood
  const boundaryMatches = text.match(/^\[Boundary:/gm) ?? [];
  assert.equal(boundaryMatches.length, 1, `expected exactly 1 [Boundary:] line:\n${text}`);
  const callersHeaders = text.match(/^Callers \(/gm) ?? [];
  assert.equal(callersHeaders.length, 1, `expected exactly 1 Callers (...) header:\n${text}`);
  // Prod caller still delivered edit-ready in Causal Neighborhood
  assert.match(text, /--- Caller \(src\/handler\.ts:2/, text);
});

test("Catch #4: defensive seenPaths/digestByPath init prevents standalone docs_search crash", async (t) => {
  const partialState = /** @type {any} */ ({});
  assert.doesNotThrow(() => commitMarkdownFrontmatterExposure(partialState, "/tmp/doc.md", "abc"));
  assert.equal(partialState.seenPaths.has("/tmp/doc.md"), true);
  assert.equal(partialState.digestByPath.get("/tmp/doc.md"), "abc");
  const cloned = cloneMarkdownFrontmatterExposureState(/** @type {any} */ ({}));
  assert.equal(cloned.seenPaths.size, 0);
  assert.equal(cloned.digestByPath.size, 0);

  const root = makeTempGitRepo("step1-catch4-");
  const navHome = mkdtempSync(join(tmpdir(), "step1-catch4-nav-"));
  const prevNavHome = process.env.PI_NAV_HOME;
  const prevNoS1 = process.env.PI_NAV_DISABLE_S1;
  process.env.PI_NAV_HOME = navHome;
  process.env.PI_NAV_DISABLE_S1 = "1";
  t.after(() => {
    if (prevNavHome === undefined) delete process.env.PI_NAV_HOME;
    else process.env.PI_NAV_HOME = prevNavHome;
    if (prevNoS1 === undefined) delete process.env.PI_NAV_DISABLE_S1;
    else process.env.PI_NAV_DISABLE_S1 = prevNoS1;
    rmSync(root, { recursive: true, force: true });
    rmSync(navHome, { recursive: true, force: true });
  });

  writeFileSync(join(root, "README.md"), "---\ntitle: Tooltap Guide\nstatus: active\n---\n# Tooltap Guide\n\nTooltap routes lazy tools cleanly.\n");
  const pi = makeFakePi();
  // Deliberately pass `{}` (missing seenPaths/digestByPath) just like standalone callers
  registerDocsSearchTool(pi, /** @type {any} */ ({}));
  const res = await pi.tool("docs_search").execute("d1", { query: "tooltap" }, undefined, undefined, { cwd: root });
  assert.notEqual(res.isError, true, res.content?.[0]?.text);
  assert.match(res.content[0].text, /tooltap-guide|Tooltap routes lazy tools cleanly/i);
});
