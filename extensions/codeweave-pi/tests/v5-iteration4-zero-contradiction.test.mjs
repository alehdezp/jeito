import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

import { registerReadTool } from "../src/tools/read.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { normalizeSummaryResult } from "../src/core/summary-normalize.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { buildPostEditTelemetry, resetUnreadDependentsTelemetry } from "../src/core/unread-dependents.ts";
import { filterDocsNoiseTail, formatCanonicalDocsReadSelector } from "../src/core/docs-engine.ts";
import { parseCompactSectionRef } from "../src/core/docs-section-ref.ts";
import { syncQmdDocs } from "../src/core/qmd-docs-search.ts";
import { graphCoupled } from "../src/core/graph-primitives.ts";
import { structuredGrepMatches } from "../src/core/structured-output.ts";
import { createMarkdownFrontmatterExposureState } from "../src/core/markdown-frontmatter.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(cwd) {
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd });
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(spec) { tools.set(spec.name, spec); },
    on() {},
    registerCommand() {},
    registerShortcut() {},
  };
}

// ---------------------------------------------------------------------------
// Item 1: Enforce <=400 lines / <=32 KB full-source promise on Markdown bare reads
// ---------------------------------------------------------------------------
test("Item 1: bare Markdown reads <=400L / <=32KB return complete numbered source with full:true and no clipping", async (t) => {
  const root = makeTempDir("v5-iter4-md-read-");
  t.after(() => {
    snapshots.clear();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);

  // 1a. 225-line / ~10 KB Markdown file -> must return complete numbered source, full: true, never summarized
  const md225Lines = ["# Architecture Guide", ""];
  for (let i = 1; i <= 223; i++) {
    md225Lines.push(i % 20 === 1 ? `## Section ${i}` : `Line ${i}: detailed architectural notes about pipeline invariants.`);
  }
  const md225 = `${md225Lines.join("\n")}\n`;
  assert.ok(md225Lines.length === 225);
  assert.ok(Buffer.byteLength(md225, "utf8") < 16 * 1024);
  writeFileSync(join(root, "guide-225.md"), md225);

  // 1b. 390-line / ~31.4 KB Markdown file (raw <= 32 KB, previously failed wouldRender = len + lines*8 > 32 KB!)
  const md390Lines = ["---", "title: Dense Doc", "---", "# Dense Doc"];
  while (md390Lines.length < 390) {
    md390Lines.push(`Row ${md390Lines.length}: ${"x".repeat(72)}`);
  }
  const md390 = `${md390Lines.join("\n")}\n`;
  const md390Bytes = Buffer.byteLength(md390, "utf8");
  assert.ok(md390Bytes > 29 * 1024 && md390Bytes <= 32 * 1024, `expected 29..32KB, got ${md390Bytes}`);
  writeFileSync(join(root, "dense-390.md"), md390);

  const pi = makeFakePi();
  registerReadTool(pi, createMarkdownFrontmatterExposureState(), { isCodemodeCall: id => id.startsWith("cm-") });
  const readTool = pi.tools.get("read");
  const ctx = { cwd: root, sessionManager: { getSessionId: () => "iter4-item1", getCwd: () => root, getBranch: () => [] } };

  for (const file of ["guide-225.md", "dense-390.md"]) {
    const res = await readTool.execute(`cm-${file}`, { path: file }, undefined, undefined, ctx);
    assert.equal(res.structuredContent.ok, true);
    assert.equal(res.structuredContent.complete, true, `${file} must be complete:true`);
    assert.equal(res.structuredContent.full, true, `${file} must report full:true when whole file delivered`);
    assert.equal(res.structuredContent.summarized, undefined, `${file} must NOT be summarized`);
    assert.doesNotMatch(res.structuredContent.text, /\[clipped;/);
  }

  // 1c. Summarized >32 KB Markdown with unwrapped 1,200-char prose paragraphs does NOT clip prose lines,
  // while non-Markdown minified lines >512 chars still clip safely.
  const longPara = `Paragraph: ${"word ".repeat(240).trim()}`;
  assert.ok(longPara.length > 1000 && longPara.length < 2048);
  const mdOut = normalizeSummaryResult(
    { cwd: root, absolutePath: join(root, "big.md"), displayPath: "big.md", kind: "file", extension: ".md", lines: ["# Title", longPara] },
    { totalLines: 2, entries: [{ start: 1, end: 2, label: "Title", kind: "heading" }] },
  );
  assert.ok(mdOut && mdOut.includes(`2:${longPara}`), "Markdown prose line <=2048 chars should stay unclipped");
  assert.doesNotMatch(mdOut, /\[clipped;/);

  const codeLong = `const minified = "${"a".repeat(600)}";`;
  const codeOut = normalizeSummaryResult(
    { cwd: root, absolutePath: join(root, "min.js"), displayPath: "min.js", kind: "file", extension: ".js", lines: [codeLong] },
    { totalLines: 1, entries: [{ start: 1, end: 1, label: "minified", kind: "variable" }] },
  );
  assert.ok(codeOut && codeOut.includes("[clipped;"), "Minified JS line >512 chars must still clip");
});

// ---------------------------------------------------------------------------
// Item 2: Symbol-scoped r.edges.importers + capped file-wide importers + code-only [unread dependents]
// ---------------------------------------------------------------------------
test("Item 2: symbol-scoped r.edges.importers, top-10 cap + totalImporters on bare read, and AGENTS.md excluded from [unread dependents]", async (t) => {
  const root = makeTempDir("v5-iter4-edges-unread-");
  t.after(() => {
    snapshots.clear();
    clearEdgesFooterShown();
    clearSessionSeenLedger();
    invalidateEdgesCache();
    resetUnreadDependentsTelemetry();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });

  writeFileSync(
    join(root, "src", "hub.ts"),
    [
      "export function targetAlpha(x: number): number {",
      "  return x + 1;",
      "}",
      "",
      "export function targetBeta(x: number): number {",
      "  return x * 2;",
      "}",
    ].join("\n") + "\n",
  );

  // Create 14 importers: 2 reference targetAlpha, 12 reference only targetBeta.
  for (let i = 1; i <= 14; i++) {
    const fn = i <= 2 ? "targetAlpha" : "targetBeta";
    writeFileSync(
      join(root, "src", `consumer-${String(i).padStart(2, "0")}.ts`),
      `import { ${fn} } from "./hub.ts";\nexport const v${i} = ${fn}(${i});\n`,
    );
  }

  // Router AGENTS.md WITH frontmatter code: [src/hub.ts] -> MUST be excluded from [unread dependents]!
  writeFileSync(
    join(root, "AGENTS.md"),
    "---\ntitle: Router\ncode: [src/hub.ts]\n---\n# Agent Router\n\nMentions `src/hub.ts`.\n",
  );
  // Plain reference doc WITHOUT frontmatter code: -> MUST be excluded!
  writeFileSync(
    join(root, "docs", "notes.md"),
    "---\ntitle: Notes\n---\n# Notes\n\nBacktick mention of `src/hub.ts` and `targetAlpha`.\n",
  );
  // Formal governing ADR in docs/decisions/*.md -> MUST be included!
  writeFileSync(
    join(root, "docs", "decisions", "hub-contract.md"),
    "---\ntitle: Hub Contract\ncode: [src/hub.ts]\n---\n# Hub Contract\n\nGoverns `targetAlpha`.\n",
  );

  const pi = makeFakePi();
  registerReadTool(pi, createMarkdownFrontmatterExposureState(), { isCodemodeCall: id => id.startsWith("cm-") });
  registerEditTool(pi);
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");
  const sessionId = "iter4-item2";
  const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId, getCwd: () => root, getBranch: () => [] } };

  // 2a. Symbol-scoped read (`src/hub.ts::targetAlpha`) filters edges.importers to ONLY the 2 Alpha consumers!
  const symAlpha = await readTool.execute("cm-alpha", { path: "src/hub.ts::targetAlpha" }, undefined, undefined, ctx);
  assert.deepEqual(symAlpha.structuredContent.edges.importers.sort(), ["src/consumer-01.ts", "src/consumer-02.ts"]);
  assert.equal(symAlpha.structuredContent.edges.totalImporters, 2);

  // Repeating the exact same symbol selector elides duplicate edges
  const symAlphaDup = await readTool.execute("cm-alpha-dup", { path: "src/hub.ts::targetAlpha" }, undefined, undefined, ctx);
  assert.equal(symAlphaDup.structuredContent.edges, undefined);
  assert.equal(symAlphaDup.structuredContent.edgesElided, true);

  // Reading a DIFFERENT symbol selector (`src/hub.ts::targetBeta`) gets its own symbol-scoped importers (capped at 10, totalImporters: 12)!
  const symBeta = await readTool.execute("cm-beta", { path: "src/hub.ts::targetBeta" }, undefined, undefined, ctx);
  assert.equal(symBeta.structuredContent.edges.importers.length, 10);
  assert.equal(symBeta.structuredContent.edges.totalImporters, 12);
  assert.ok(symBeta.structuredContent.edges.importers.every(p => !p.endsWith("01.ts") && !p.endsWith("02.ts")));

  // 2b. Bare file read caps edges.importers to 10 AND exposes totalImporters: 14!
  const bare = await readTool.execute("cm-bare", { path: "src/hub.ts" }, undefined, undefined, ctx);
  assert.equal(bare.structuredContent.edges.importers.length, 10);
  assert.equal(bare.structuredContent.edges.totalImporters, 14);

  // 2c. Edit targetAlpha -> [unread dependents] includes Alpha importers + formal ADR, EXCLUDES AGENTS.md, notes.md, and Beta importers!
  const editOut = await editTool.execute("e-alpha", {
    input: `[src/hub.ts#${bare.structuredContent.hash}]\nREPLACE 1:\n+export function targetAlpha(x: number, bias = 0): number {`,
  }, undefined, undefined, ctx);
  assert.equal(editOut.structuredContent.ok, true);

  const telemetry = buildPostEditTelemetry({
    toolName: "edit",
    input: { input: `[src/hub.ts#${bare.structuredContent.hash}]\nREPLACE 1:\n+export function targetAlpha(x: number, bias = 0): number {` },
    details: editOut.details,
    structuredContent: editOut.structuredContent,
    content: editOut.content,
    isError: false,
  }, ctx);
  assert.ok(telemetry, "expected unread dependents telemetry");
  assert.ok(telemetry.unreadDependents.includes("src/consumer-01.ts"));
  assert.ok(telemetry.unreadDependents.includes("src/consumer-02.ts"));
  assert.ok(telemetry.unreadDependents.includes("docs/decisions/hub-contract.md"));
  assert.ok(!telemetry.unreadDependents.includes("AGENTS.md"), `AGENTS.md must be excluded: ${JSON.stringify(telemetry.unreadDependents)}`);
  assert.ok(!telemetry.unreadDependents.includes("docs/notes.md"), `docs/notes.md without code: must be excluded: ${JSON.stringify(telemetry.unreadDependents)}`);
  assert.ok(!telemetry.unreadDependents.includes("src/consumer-03.ts"), "Beta-only consumer must be excluded");
});

// ---------------------------------------------------------------------------
// Item 3: docs_search `::` double-colon consistency & relevance floor
// ---------------------------------------------------------------------------
test("Item 3: docs_search emits :: section selectors, preserves :1..N ranges, read accepts both, and noise tail is filtered", async (t) => {
  const root = makeTempDir("v5-iter4-docs-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, "docs", "guide.md"),
    "# Guide\n\n## Selector Parity\n\nExact double-colon selector parity documentation.\n",
  );
  writeFileSync(
    join(root, "docs", "notes.txt"),
    "Plain text log about selector parity line ranges.\nSecond line of plain text log.\n",
  );

  // 3a. Unit checks for formatCanonicalDocsReadSelector & parseCompactSectionRef
  assert.equal(formatCanonicalDocsReadSelector("docs/guide.md:guide/selector-parity#2", "docs/guide.md"), "docs/guide.md::guide/selector-parity#2");
  assert.equal(formatCanonicalDocsReadSelector("docs/guide.md::guide/selector-parity#2", "docs/guide.md"), "docs/guide.md::guide/selector-parity#2");
  assert.equal(formatCanonicalDocsReadSelector("docs/notes.txt:1..2", "docs/notes.txt"), "docs/notes.txt:1..2");
  assert.deepEqual(parseCompactSectionRef("docs/guide.md::guide/selector-parity#2"), { docPath: "docs/guide.md", slugPath: "guide/selector-parity", level: 2 });
  assert.deepEqual(parseCompactSectionRef("docs/guide.md:guide/selector-parity#2"), { docPath: "docs/guide.md", slugPath: "guide/selector-parity", level: 2 });

  // 3b. End-to-end docs_search emits `::` for Markdown sections and `:1..N` for `.txt`, and read accepts both `::` and `:`!
  const indexPath = join(root, ".pi", "navigation", "qmd");
  await syncQmdDocs({ root, indexPath, repo: "local/iter4" });
  writeFileSync(join(root, ".pi-navigation.json"), JSON.stringify({ docs: { enabled: true, backend: "qmd", repo: "local/iter4", root: ".", indexPath: ".pi/navigation/qmd" } }));

  const pi = makeFakePi();
  registerDocsSearchTool(pi, createMarkdownFrontmatterExposureState());
  const docsTool = pi.tools.get("docs_search");
  const res = await docsTool.execute("ds-1", { query: "selector parity" }, undefined, undefined, { cwd: root });
  const mdHit = res.structuredContent.hits.find(h => h.path === "docs/guide.md");
  const txtHit = res.structuredContent.hits.find(h => h.path === "docs/notes.txt");
  assert.ok(mdHit, `expected docs/guide.md hit in ${JSON.stringify(res.structuredContent.hits)}`);
  assert.equal(mdHit.read_selector, "docs/guide.md::guide/selector-parity#2");
  assert.equal(mdHit.selector, "docs/guide.md::guide/selector-parity#2");
  assert.ok(res.content[0].text.includes("docs/guide.md::guide/selector-parity#2"));
  if (txtHit) {
    assert.match(txtHit.read_selector, /^docs\/notes\.txt:\d+\.\.\d+$/);
  }

  // Both `::` and `:` resolve cleanly in read()!
  const readDbl = await renderRead({ cwd: root, path: "docs/guide.md::guide/selector-parity#2" });
  const readSgl = await renderRead({ cwd: root, path: "docs/guide.md:guide/selector-parity#2" });
  assert.equal(Boolean(readDbl.refused), false);
  assert.equal(Boolean(readSgl.refused), false);
  assert.match(readDbl.text, /Exact double-colon selector parity documentation/);
  assert.match(readSgl.text, /Exact double-colon selector parity documentation/);

  // 3c. Relevance floor drops zero-lexical-overlap noise hits (<0.36 dropped completely; <0.38 dropped when strong hits exist; <=5 borderline fallback)
  const makeHit = (docPath, score, snippet, fts = []) => ({
    doc_path: docPath,
    title: docPath,
    _score: score,
    project_navigation: { qmd: { final_score: score, snippet, explain: { ftsScores: fts } } },
  });

  // Pure noise (<0.36, 0 lexical overlap) like fuzz/seeds/README.md at 0.318 for resolveImportsWithPiNav -> dropped completely!
  const pureNoise = Array.from({ length: 20 }, (_, i) => makeHit(`fuzz/seeds/doc-${i}.md`, 0.318 - i * 0.005, "Unrelated fuzzing corpus readme."));
  assert.deepEqual(filterDocsNoiseTail("resolveImportsWithPiNav", pureNoise), []);

  // Strong hits + sub-0.38 noise tail -> keeps only strong hits!
  const mixed = [
    makeHit("docs/imports.md", 0.72, "Calls resolveImportsWithPiNav across workspace.", [0.8]),
    makeHit("docs/semantic.md", 0.45, "Cross-package barrel resolution semantics.", []),
    ...pureNoise,
  ];
  const keptMixed = filterDocsNoiseTail("resolveImportsWithPiNav", mixed);
  assert.equal(keptMixed.length, 2);

  // Borderline 0.36..0.379 when nothing clears 0.38 -> capped at top 5, dropping <0.36
  const borderline = [
    ...Array.from({ length: 8 }, (_, i) => makeHit(`docs/border-${i}.md`, 0.375 - i * 0.001, "Somewhat related topic.")),
    makeHit("fuzz/seeds/README.md", 0.318, "Fuzz corpus."),
  ];
  const keptBorderline = filterDocsNoiseTail("obscureContractPhrase", borderline);
  assert.equal(keptBorderline.length, 5);
  assert.ok(keptBorderline.every(h => h.doc_path.startsWith("docs/border-")));
});

// ---------------------------------------------------------------------------
// Item 4: refs + graph.coupled coordinates, limit=15 parity, auto-ffi_wire, clean status, grep textFilesComplete
// ---------------------------------------------------------------------------
test("Item 4: graph.coupled line/symbol & default limit=15, refs auto-ffi_wire & status:'success', grep textFilesComplete", async (t) => {
  const root = makeTempDir("v5-iter4-refs-grep-");
  t.after(() => {
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src", "core"), { recursive: true });
  mkdirSync(join(root, "native", "src", "ops"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });

  writeFileSync(
    join(root, "src", "core", "bridge.ts"),
    [
      "export function resolveImportsWithPiNav(path: string) {",
      "  return invokeNative('pi_nav_resolve_imports', { path, clearCache: false });",
      "}",
      "",
      "export function pureLocalHelper(n: number): number {",
      "  return n + 42;",
      "}",
    ].join("\n") + "\n",
  );

  // 16 callers so default limit=15 caps callers (testing status:"success" when capped!)
  for (let i = 1; i <= 16; i++) {
    writeFileSync(
      join(root, "src", `caller-${String(i).padStart(2, "0")}.ts`),
      `import { resolveImportsWithPiNav } from "./core/bridge.ts";\nexport const r${i} = resolveImportsWithPiNav("f${i}");\n`,
    );
  }

  // Rust FFI twin with exact wire op on line 6 inside `pub fn handle_resolve_imports`
  writeFileSync(
    join(root, "native", "src", "ops", "resolve_imports.rs"),
    [
      "use serde_json::Value;",
      "",
      "pub fn handle_resolve_imports(args: &Value) -> &'static str {",
      "    let _clear = args.get(\"clearCache\");",
      "    // Dispatch op tag:",
      "    \"pi_nav_resolve_imports\"",
      "}",
    ].join("\n") + "\n",
  );

  // 13 prose citation docs (no frontmatter code:) to verify default limit=15 (not 5 or 10!) + line/symbol coords
  for (let i = 1; i <= 13; i++) {
    writeFileSync(
      join(root, "docs", `ref-${String(i).padStart(2, "0")}.md`),
      `# Reference ${i}\n\n## Wire Notes ${i}\n\nCalls \`resolveImportsWithPiNav\` for \`pi_nav_resolve_imports\`.\n`,
    );
  }

  // 4a. graphCoupled default limit is 15 (returns 14 items: 1 Rust + 13 docs, >10!) and attaches line + symbol!
  const coupledDefault = await graphCoupled("src/core/bridge.ts:resolveImportsWithPiNav", { cwd: root });
  assert.equal(coupledDefault.ok, true);
  assert.equal(coupledDefault.items.length, 14, `expected 14 items under default limit=15, got ${coupledDefault.items.length}`);
  assert.equal(coupledDefault.complete, true);

  const rustHit = coupledDefault.items.find(i => i.path === "native/src/ops/resolve_imports.rs");
  assert.ok(rustHit, "expected Rust FFI twin");
  assert.equal(rustHit.kind, "ffi_wire");
  assert.equal(rustHit.line, 6);
  assert.equal(rustHit.symbol, "handle_resolve_imports");

  const docHit = coupledDefault.items.find(i => i.path === "docs/ref-01.md");
  assert.ok(docHit, "expected doc_citation hit");
  assert.equal(docHit.kind, "doc_citation");
  assert.equal(docHit.line, 5);
  assert.equal(docHit.symbol, "Wire Notes 1");

  // 4b. refs({ target: "src/core/bridge.ts:resolveImportsWithPiNav" }) with default include:
  //     - auto-includes ffi_wire coupled item with line & symbol
  //     - returns status: "success" even when callers (16) is capped at default limit (15)!
  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsTool = pi.tools.get("refs");

  const refsDefault = await refsTool.execute("refs-default", {
    target: "src/core/bridge.ts:resolveImportsWithPiNav",
  }, undefined, undefined, { cwd: root });
  assert.equal(refsDefault.structuredContent.ok, true);
  assert.equal(refsDefault.structuredContent.status, "success", "normal limit capping must keep status:'success'");
  assert.equal(refsDefault.structuredContent.callers.items.length, 15);
  assert.equal(refsDefault.structuredContent.callers.total, 16);
  assert.equal(refsDefault.structuredContent.callers.complete, false);
  assert.ok(refsDefault.structuredContent.coupled, "symbol with pi_nav_* wire token must auto-include ffi_wire");
  assert.equal(refsDefault.structuredContent.coupled.items[0].path, "native/src/ops/resolve_imports.rs");
  assert.equal(refsDefault.structuredContent.coupled.items[0].line, 6);
  assert.equal(refsDefault.structuredContent.coupled.items[0].symbol, "handle_resolve_imports");
  assert.match(refsDefault.content[0].text, /native\/src\/ops\/resolve_imports\.rs:6 \(handle_resolve_imports\)/);

  // Explicit include:["coupled"] with default limit returns all 14 items (not capped at 10!)
  const refsCoupled = await refsTool.execute("refs-coupled", {
    target: "src/core/bridge.ts:resolveImportsWithPiNav",
    include: ["coupled"],
  }, undefined, undefined, { cwd: root });
  assert.equal(refsCoupled.structuredContent.status, "success");
  assert.equal(refsCoupled.structuredContent.coupled.items.length, 14);

  // Pure TS symbol without FFI/wire signal does NOT auto-include coupled
  const refsLocal = await refsTool.execute("refs-local", {
    target: "src/core/bridge.ts:pureLocalHelper",
  }, undefined, undefined, { cwd: root });
  assert.equal(refsLocal.structuredContent.status, "success");
  assert.equal(refsLocal.structuredContent.coupled, undefined);

  // 4c. structuredGrepMatches textFilesComplete semantics
  const binaryOnlySkipped = structuredGrepMatches({
    status: "warning",
    complete: false,
    nativeData: {
      matches: [],
      targets: [{ target: ".", outcome: "partial", candidates: 50, searched: 48, reasons: ["testdata/bin.pb: binary_nul"] }],
      coverage: { more: false },
    },
  });
  assert.equal(binaryOnlySkipped.complete, false);
  assert.equal(binaryOnlySkipped.partialReason, "skipped_oversized_or_binary_files");
  assert.equal(binaryOnlySkipped.textFilesComplete, true);

  const oversizedSkipped = structuredGrepMatches({
    status: "warning",
    complete: false,
    nativeData: {
      matches: [],
      targets: [{ target: ".", outcome: "partial", candidates: 50, searched: 48, reasons: ["big.go: oversized", "testdata/bin.pb: binary_nul"] }],
      coverage: { more: false, nonBinaryIncomplete: true },
    },
  });
  assert.equal(oversizedSkipped.complete, false);
  assert.equal(oversizedSkipped.partialReason, "skipped_oversized_or_binary_files");
  assert.equal(oversizedSkipped.textFilesComplete, false);

  const paginated = structuredGrepMatches({
    status: "warning",
    complete: false,
    nativeData: {
      matches: [{ path: "a.ts", line: 1, text: "x" }],
      cursor: "next-cursor",
      coverage: { more: true },
    },
  });
  assert.equal(paginated.complete, false);
  assert.equal(paginated.textFilesComplete, false);

  const fullComplete = structuredGrepMatches({
    status: "success",
    complete: true,
    nativeData: { matches: [], coverage: { more: false } },
  });
  assert.equal(fullComplete.complete, true);
  assert.equal(fullComplete.textFilesComplete, true);
});

// ---------------------------------------------------------------------------
// Item 5: config/APPEND_SYSTEM.md & extensions/shell/codemode-textbook.ts parity
// ---------------------------------------------------------------------------
test("Item 5: APPEND_SYSTEM.md and codemode-textbook.ts carry :full whole-algorithm guidance, causal-comprehension rule, totalImporters, textFilesComplete, and coupled coords", async () => {
  const appendSystem = readFileSync(join(REPO_ROOT, "config", "APPEND_SYSTEM.md"), "utf8");
  assert.match(appendSystem, /read\("path:full"\)/);
  assert.match(appendSystem, /never trade causal comprehension/i);
  assert.doesNotMatch(appendSystem, /Absence-proof stopping rule/i);
  assert.match(appendSystem, /Authoritative-owner sufficiency/i);
  const textbook = readFileSync(join(REPO_ROOT, "extensions", "shell", "codemode-textbook.ts"), "utf8");
  assert.match(textbook, /totalImporters/);
  assert.match(textbook, /read\('path:full'\)/);
  assert.match(textbook, /textFilesComplete/);
  assert.match(textbook, /graph\.coupled/);
});
