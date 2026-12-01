import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import { visibleWidth as tuiVisibleWidth } from "@earendil-works/pi-tui";

import { applyPatch as applyPatchResult } from "../src/core/patch-apply.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { renderSmartSummary } from "../src/core/summary-renderer.ts";
import { configuredNerdFont, cycleDensity, renderDiffCall, renderDiffResult, renderDocsSearchCall, renderDocsSearchResult, renderEditCall, renderEditResult, renderFindCall, renderFindResult, renderGrepCall, renderGrepResult, renderLspValidateCall, renderLspValidateResult, renderLsResult, renderReadResult, renderWriteCall, renderWriteResult, resetDisplayDensityForTests } from "../src/core/tui-render.ts";
import { loadNavigationConfig, resolvePreparedLane } from "../src/core/navigation-config.ts";
import { executeWrite } from "../src/core/write-core.ts";
const applyPatch = async params => (await applyPatchResult(params)).text;
import { computeDigest, computeTag, SnapshotStore } from "../src/core/snapshot-store.ts";
// Density isolation: the level is a global shared across surfaces, so land every
// test on `normal` (body-visible) unless it opts into another level explicitly
// via setDensityLevel(). Shape/transition claims live in the matrix test.
const DENSITY_LEVELS = ["ultra", "condensed", "normal", "extended"];
function setDensityLevel(name) {
  const state = (globalThis[Symbol.for("pi.agent.jeitoDensity.v1")] ??= { level: 1 });
  const index = DENSITY_LEVELS.indexOf(name);
  assert.ok(index >= 0, `unknown density level: ${name}`);
  state.level = index;
}
afterEach(() => {
  resetDisplayDensityForTests();
  cycleDensity();
  cycleDensity();
});
import { scheduleQmdDocsRefresh } from "../src/core/qmd-docs-refresh.ts";
import { renderNativeResult, runCommand } from "../src/core/navigation-clean.ts";
import { recordPerfEvent } from "../src/core/perf-telemetry.ts";
import { localSourceHeuristicProvider } from "../src/providers/local-source-heuristic-provider.ts";
import { createPiNavSmartSummaryProvider, summaryFromNative } from "../src/providers/pi-nav-smart-summary-provider.ts";
import { editParams } from "../src/tools/edit.ts";
import { readParams } from "../src/tools/read.ts";
import { writeParams } from "../src/tools/write.ts";

const TAG_RE = /^\[(.+)#([0-9A-F]{8})\]/m;
const ANSI_RE = /\x1b\[[0-9;]*m/;
const FULL_ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;

const LEGACY_OR_BACKEND_RE = /range:|\bsections?\b|intent|oldText|newText|files\[\]|\b(?:Tilth|Graphify|Semble|backend|provider)\b/i;

function tagOf(text) {
  const match = TAG_RE.exec(text.replace(/^.* → (?=\[)/gm, ""));
  assert.ok(match, `missing tag in:\n${text}`);
  return { header: match[0], path: match[1], tag: match[2] };
}
function stripAnsi(text) {
  return String(text).replace(FULL_ANSI_RE, "");
}
function docsStateFixture(overrides = {}) {
  const envelopeStatus = overrides.envelopeStatus ?? (overrides.status === "error" ? "error" : overrides.status === "unavailable" ? "warning" : "success");
  const presentation = {
    kind: "docs-search", phase: "complete", status: "ready", query: "fixture", filters: {}, semantic: { status: "ready" },
    generation: "fixture-generation", ranking: { mode: "lexical", currentSelectors: true }, counts: { candidates: 0, filtered: 0, returned: 0 },
    candidateWindow: { limit: 40, returned: 0, saturated: false }, omissions: { count: 0, paths: [] }, diagnostics: [], items: [],
    pageWindows: [{ path: "results", page: 1, total_pages: 1, returned_count: 0, total_count: 0, omitted_before: 0, omitted_after: 0, complete: true }],
    ...overrides,
  };
  delete presentation.envelopeStatus;
  return { content: [{ type: "text", text: "docs fixture" }], details: { envelope: { status: envelopeStatus, summary: "docs fixture", artifacts: [] }, presentation } };
}
function nativeReadOutput(file) {
  return {
    text: "Native smart read",
    structured: {
      schemaVersion: 1,
      operation: "pi_nav_read",
      data: { files: [file] },
      completeness: { complete: true, returned: 1, total: 1, omitted: 0 },
      diagnostics: [],
    },
  };
}



async function fixture() {
  return mkdtemp(join(tmpdir(), "pi-nav-v3-core-"));
}

test("snapshot store evicts old full-text snapshots by byte budget", () => {
  const store = new SnapshotStore({ maxPaths: 10, maxVersionsPerPath: 2, maxBytes: 20 });
  const first = store.record("/tmp/a.txt", "a".repeat(15));
  const second = store.record("/tmp/b.txt", "b".repeat(15));

  assert.equal(store.byTag("/tmp/a.txt", first.tag), undefined);
  assert.equal(store.byTag("/tmp/b.txt", second.tag)?.digest, second.digest);
  assert.ok(store.totalBytes() <= 20);
});

test("TypeScript edit identity normalization covers BOM, line endings, trailing whitespace, final newline, and UTF-8", () => {
  assert.equal(computeDigest(""), computeDigest("\ufeff"), "empty and BOM-only normalize identically");
  const normalized = computeDigest("a\n");
  for (const value of ["a\r\n", "a\r", "\ufeffa   \r\n", "a\t\t\n"]) assert.equal(computeDigest(value), normalized);
  assert.notEqual(computeDigest("a"), normalized, "final newline remains part of edit identity");
  assert.equal(computeDigest("héllo 世界\r\n"), computeDigest("héllo 世界\n"));
});

test("snapshot tags fail closed on an eight-hex collision for one path", () => {
  const firstText = "collision-55045";
  const secondText = "collision-70885";
  assert.equal(computeTag(firstText), computeTag(secondText));
  const store = new SnapshotStore({ maxVersionsPerPath: 4 });
  const first = store.record("/tmp/collision.txt", firstText);
  store.record("/tmp/collision.txt", secondText);
  assert.equal(store.byTag("/tmp/collision.txt", first.tag), undefined);
});

test("QMD live refresh hook only schedules configured Markdown paths", async () => {
  const root = await fixture();
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "live-index-fixture" }));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "guide.md"), "# Guide\n");

  assert.deepEqual(scheduleQmdDocsRefresh({ cwd: root, paths: ["docs/guide.md"], env: { PATH: "" } }), {
    scheduled: 0,
    skipped: 1,
    reason: "docs lane not enabled",
  });

  await writeFile(join(root, ".pi-navigation.json"), JSON.stringify({
    docs: { enabled: true, backend: "qmd", repo: "local/live-index", indexPath: ".pi/navigation/qmd" },
  }));

  assert.deepEqual(scheduleQmdDocsRefresh({ cwd: root, paths: ["package.json"], env: { PATH: "" } }), {
    scheduled: 0,
    skipped: 1,
    reason: "no indexable docs changed",
  });
  const scheduled = scheduleQmdDocsRefresh({ cwd: root, paths: ["docs/guide.md"], env: { PATH: "" } });
  assert.equal(scheduled.scheduled, 1);
  assert.equal(scheduled.skipped, 0);
  const scheduledDelete = scheduleQmdDocsRefresh({ cwd: root, paths: ["docs/deleted.md"], env: { PATH: "" } });
  assert.equal(scheduledDelete.scheduled, 1, "deleted docs paths should schedule incremental reconciliation so QMD can prune them");
  assert.equal(scheduledDelete.skipped, 0);
});

test("opt-in perf telemetry records redacted query command metrics without changing output", async () => {
  const root = await fixture();
  const logPath = join(root, "perf.jsonl");
  const secret = "super-secret-token-value";
  const script = "setTimeout(() => console.log('visible-output'), 250)";
  const result = await runCommand(process.execPath, ["-e", script, secret], {
    cwd: root,
    timeoutMs: 10_000,
    env: { PI_NAV_PERF_LOG: logPath, SECRET_API_KEY: secret },
    telemetry: { tool: "grep", backend: "tilth", lane: "tilth", mode: "content" },
  });

  assert.equal(result.ok, true);
  assert.equal(result.stdout, "visible-output\n");
  assert.equal(result.stderr, "");

  const raw = await readFile(logPath, "utf8");
  assert.doesNotMatch(raw, new RegExp(secret));
  const event = JSON.parse(raw.trim());
  assert.equal(event.kind, "query_command");
  assert.equal(event.tool, "grep");
  assert.equal(event.backend, "tilth");
  assert.equal(event.status, "success");
  assert.equal(event.childCount, 1);
  assert.equal(event.commandFamily, process.platform === "win32" ? "node" : "node");
  assert.equal(event.stdoutBytes, Buffer.byteLength("visible-output\n"));
  assert.equal(event.stderrBytes, 0);
  assert.match(raw, /REDACTED/);
  assert.equal(typeof event.durationMs, "number");
  if (process.platform !== "win32") {
    assert.ok(event.resourceSamples >= 1, JSON.stringify(event));
    assert.ok(event.peakProcessCount >= 1, JSON.stringify(event));
    assert.ok(event.peakRssKb > 0, JSON.stringify(event));
  }
});

test("perf telemetry rotates bounded JSONL logs without affecting callers", async () => {
  const root = await fixture();
  const logPath = join(root, "perf-rotate.jsonl");
  const env = { PI_NAV_PERF_LOG: logPath, PI_NAV_PERF_MAX_BYTES: "1" };

  recordPerfEvent({ kind: "unit", command: "first" }, { root, env });
  recordPerfEvent({ kind: "unit", command: "second" }, { root, env });

  const current = await readFile(logPath, "utf8");
  const rotated = await readFile(`${logPath}.1`, "utf8");
  assert.match(current, /second/);
  assert.match(rotated, /first/);
});
async function readyDocsFixture(root, _repo, docsRootRel = "docs") {
  await mkdir(join(root, docsRootRel), { recursive: true });
  await mkdir(join(root, ".pi", "navigation", "qmd"), { recursive: true });
  await writeFile(join(root, docsRootRel, "README.md"), "# Docs\n");
  return { backend: "qmd", indexPath: ".pi/navigation/qmd" };
}

function r2DocsState() {
  return { backend: "qmd", generationId: "fixture-g1", refreshStatus: "ready", qmd: { status: "lexical_ready", generation: "fixture-g1", health: { needsEmbedding: 0 } } };
}



function assertNavigationSummary(text, label) {
  assert.match(text, TAG_RE, `${label} structural summary should mint one whole-file hash:\n${text}`);
  assert.doesNotMatch(text, ANSI_RE, `${label} leaked ANSI`);
  assert.doesNotMatch(text, LEGACY_OR_BACKEND_RE, `${label} leaked legacy/backend term:\n${text}`);
  assert.match(text, /Structural source summary/, `${label} should identify the source summary`);
  assert.match(text, /^\d+:/m, `${label} should expose complete editable source rows`);
  assert.match(text, /read all needed distant regions at once with .*:\d+\.\.\d+/, `${label} should teach one grouped range read:\n${text}`);
}

// Measure rendered lines with the SAME width function the TUI's over-width crash
// guard uses (pi-tui visibleWidth). The previous hand-rolled ruler disagreed with
// the terminal on glyphs like ✓/⚠ (counted 2 vs the terminal's 1), so it both
// false-failed safe output and could not catch the real over-width crash class.
function testDisplayWidth(text) {
  return tuiVisibleWidth(text);
}

test("custom TUI renderers clamp ANSI, tabs, and CJK output to narrow terminal width", () => {
  const width = 52;
  const crashShape = "\x1b[48;2;24;33;27m20:\treturn readJsonFile(join(home, \".pi\", \"agent\", \"settings.json\"));\x1b[49m\x1b[0m\x1b]8;;\x07";
  const cjkShape = "\x1b[48;2;24;33;27m344:- **경로 정규화** — 22개 이상의 파일에서 통합 `normalizePath` 처리\x1b[49m\x1b[0m\x1b]8;;\x07";
  const emojiBoundaryShape = `${"x".repeat(49)}✅`;
  const editEmojiBoundaryShape = `${"x".repeat(42)}✅`;
  const blocks = [
    renderReadResult({ content: [{ type: "text", text: `[src/a.md#ABCD1234]\n${crashShape}\n${cjkShape}\n${emojiBoundaryShape}` }] }, { expanded: true }, {}, {}),
    renderEditResult({ content: [{ type: "text", text: `[src/a.ts#ABCD1234]\nEdited src/a.ts: 1 hunk, first changed line 1.\n\nDiff: first changed region only.\n-1:${editEmojiBoundaryShape}\n+1:${editEmojiBoundaryShape}` }] }, { expanded: true }, {}, {}),
    renderFindResult({ content: [{ type: "text", text: `OK: 1 path from live filesystem. Paths only, not edit authority.\n${crashShape}` }] }, { expanded: true }, {}, {}),
    renderGrepResult({ content: [{ type: "text", text: `1 returned matches in 1 matched files.\n${crashShape}` }] }, { expanded: true }, {}, {}),
    renderWriteResult({ content: [{ type: "text", text: `[src/a.md#ABCD1234]\n${crashShape}` }] }, { expanded: true }, {}, {}),
    renderDiffResult({ content: [{ type: "text", text: `diff --git a/a b/a\n+${crashShape}` }] }, { expanded: true }, {}, {}),
  ];
  for (const block of blocks) {
    for (const line of block.render(width)) {
      assert.ok(testDisplayWidth(line) <= width, `line width ${testDisplayWidth(line)} > ${width}: ${line}`);
      assert.doesNotMatch(line, /\x1b\]/, `OSC escape should not survive clamped overlong lines: ${line}`);
    }
  }
  const coloredNarrow = renderEditResult({ content: [{ type: "text", text: `[src/a.ts#ABCD1234]\nEdited src/a.ts: 1 hunk, first changed line 1.\n\nDiff: first changed region only.\n-1:${"old ".repeat(40)}\n+1:${"new ".repeat(40)}` }] }, { expanded: false }, {}, {}).render(width).join("\n");
  assert.match(coloredNarrow, /\x1b\[[0-9;]*m/, `narrow clamping should preserve SGR colors:\n${coloredNarrow}`);
});

test("diff TUI renders semantic diff evidence without fake +0 -0 patch stats", () => {
  const rendered = renderDiffResult({ content: [{ type: "text", text: "Diff review\nsummary=Analyzed 1 changed file(s)\nrisk_score=0.91\nreview_priorities[1]: changedSymbol" }] }, { expanded: false }, {}, {}).render(160).join("\n");
  const plain = stripAnsi(rendered);
  assert.match(plain, /diff review/);
  assert.doesNotMatch(plain, /diff \+0 -0/);
  assert.match(plain, /risk_score=0\.91/);
});

test("find TUI uses native Tilth result totals instead of counting wrapper lines", () => {
  const noMatches = stripAnsi(renderFindResult({ content: [{ type: "text", text: "Path search\nScope: docs\nPattern: guidance → **/*guidance*\n# Glob: \"**/*guidance*\" in /tmp/project/docs — 0 files\n\nNo matches. Available extensions in scope: json, md" }] }, { expanded: false }, {}, {}).render(160).join("\n"));
  assert.match(noMatches, /0 files/);
  assert.doesNotMatch(noMatches, /2 files/);
  assert.match(noMatches, /No matches\./);

  const matches = stripAnsi(renderFindResult({ content: [{ type: "text", text: "Path search\nScope: .\nPattern: *.ts\n# Glob: \"*.ts\" in /tmp/project — 12 files\n\nProject files\n  src/a.ts" }] }, { expanded: false }, {}, {}).render(160).join("\n"));
  assert.match(matches, /12 files/);
});

test("find TUI groups structured pattern buckets and keeps zero buckets visible", () => {
  const result = {
    content: [{ type: "text", text: "native find output" }],
    details: { native: { completeness: { returned: 2 }, data: {
      patterns: [{ input: "*navigation*.ts" }, { input: "*grep*.ts" }, { input: "*.mjs" }],
      entries: [
        { path: "src/core/navigation-clean.ts", kind: "file", tokenEstimate: 7845, matchedPatterns: ["*navigation*.ts"] },
        { path: "src/tools/grep.ts", kind: "file", tokenEstimate: 817, matchedPatterns: ["*grep*.ts"] },
      ],
    } } },
  };
  const plain = stripAnsi(renderFindResult(result, { expanded: false }, {}, {}).render(160).join("\n"));
  assert.match(plain, /\*navigation\*\.ts \(1\)/);
  assert.match(plain, /\*grep\*\.ts \(1\)/);
  assert.match(plain, /\*\.mjs \(0\)/);
  assert.match(plain, /src\/core\/navigation-clean\.ts/);
  assert.match(plain, /navigation-clean\.ts  ~7845 tokens/);
  assert.match(plain, /grep\.ts  ~817 tokens/);
  assert.doesNotMatch(plain, /navigation-clean\.ts.*\[\*navigation/);
});

test("ls tree uses typed colored connectors and entry decoration instead of raw native prose", () => {
  const result = {
    content: [{ type: "text", text: "# Directory: /tmp/project\nraw uncolored tree" }],
    details: { native: { completeness: { complete: true, returned: 4 }, data: { entries: [
      { path: "docs", kind: "directory", depth: 1, tokenEstimate: 0 },
      { path: "docs/guide.md", kind: "file", depth: 2, tokenEstimate: 12 },
      { path: "src", kind: "directory", depth: 1, tokenEstimate: 0 },
      { path: "src/main.ts", kind: "file", depth: 2, tokenEstimate: 20 },
    ] } } },
  };
  const theme = { fg: (_style, text) => `\x1b[38;5;45m${text}\x1b[0m`, bold: text => text };
  const rendered = renderLsResult(result, { expanded: false }, theme, { args: { view: "tree" } }).render(120).join("\n");
  const plain = stripAnsi(rendered);
  assert.match(rendered, /\x1b\[/);
  assert.match(plain, /├─ .*docs/);
  assert.match(plain, /guide\.md.*~12/);
  assert.match(plain, /└─ .*src/);
  assert.match(plain, /main\.ts.*~20/);
  assert.doesNotMatch(plain, /# Directory:|raw uncolored tree/);
});

test("Nerd Font decoration is frontend-only and fails closed when the terminal font is unknown", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-tui-font-"));
  await mkdir(join(home, ".config", "ghostty"), { recursive: true });
  await writeFile(join(home, ".config", "ghostty", "config"), "font-family = JetBrains Mono Nerd Font\n");
  assert.equal(configuredNerdFont({ TERM_PROGRAM: "ghostty" }, home), true);
  assert.equal(configuredNerdFont({ TERM_PROGRAM: "unknown" }, home), false);
  assert.equal(configuredNerdFont({ PI_NAV_NERD_FONT: "off", TERM_PROGRAM: "ghostty" }, home), false);
});

test("partial results with useful evidence use a partial marker instead of a warning triangle", () => {
  const result = {
    content: [{ type: "text", text: "partial native listing" }],
    details: {
      envelope: { status: "warning" },
      native: {
        completeness: { complete: false, returned: 1 },
        data: { patterns: [{ input: "*.ts" }], entries: [{ path: "src/a.ts", kind: "file", matchedPatterns: ["*.ts"] }] },
      },
    },
  };
  const plain = stripAnsi(renderFindResult(result, { expanded: false }, {}, {}).render(120).join("\n"));
  assert.match(plain, /╰── ◐ 1 file/);
  assert.doesNotMatch(plain, /⚠/);

  const ls = stripAnsi(renderLsResult({ content: [{ type: "text", text: "empty partial" }], details: { envelope: { status: "warning" }, native: { completeness: { complete: false, returned: 0 }, data: { entries: [] } } } }, { expanded: false }, {}, { args: { view: "list" } }).render(120).join("\n"));
  assert.match(ls, /⚠/);
});

test("lsp_validate renders shared colored frames with typed per-file statuses", () => {
  const args = { paths: ["src/a.ts", "notes.txt"], includeWarnings: false, limit: 20 };
  const result = {
    content: [{ type: "text", text: "LSP validation\nClean: src/a.ts\nUnsupported: notes.txt" }],
    details: { files: [
      { path: "src/a.ts", status: "clean", diagnostics: [] },
      { path: "notes.txt", status: "unsupported", diagnostics: [], note: "No primary server." },
    ], envelope: { status: "warning" } },
  };
  const theme = { fg: (_style, text) => `\x1b[38;5;45m${text}\x1b[0m`, bold: text => `\x1b[1m${text}\x1b[22m` };
  const normal = renderLspValidateResult(result, { expanded: false }, theme, { args }).render(120).join("\n");
  const plain = stripAnsi(normal);
  assert.match(normal, /\x1b\[/);
  assert.match(plain, /Clean: src\/a\.ts/);
  assert.match(plain, /Unsupported: notes\.txt · No primary server\./);
  assert.match(plain, /◐ 1 clean • 1 unsupported/);
});

test("density levels preserve typed evidence ordering and ignore ctx.expanded", () => {
  // Shape claims (one-line ultra, header/footer at wider levels, spacer matrix,
  // no-throw transitions) are owned by tests/jeito-density-matrix.test.mjs.
  // This test owns what the matrix cannot: codeweave-pi's CONTENT ordering across
  // levels and that Pi's ctx.expanded never advances jeito density.
  setDensityLevel("ultra");
  const args = { pattern: "needle", paths: "src", syntax: "literal", output: "matches", case: "smart", visibility: "project", contextLines: 10 };
  const sourceRows = Array.from({ length: 40 }, (_, index) => ({ path: "src/a.ts", line: index + 1, text: index === 19 ? "const needle = true;" : `const row${index + 1} = ${index + 1};` }));
  const result = {
    content: [{ type: "text", text: "native matches result" }],
    details: {
      envelope: { status: "success", artifacts: ["[src/a.ts#ABCD1234] lines 1-40"] },
      native: { completeness: { complete: true, returned: 1 }, data: {
        mode: "matches",
        resolved: { syntax: "literal", output: "matches", requestedCase: "smart", effectiveCase: "sensitive", contextLines: 10 },
        coverage: { complete: true, occurrences: 1, groups: 1, returnedGroups: 1, more: false },
        groups: [{ path: "src/a.ts", range: { start: 1, end: 40 }, owner: { kind: "function", name: "run", start: 1, end: 40 }, matches: [{ line: 20, text: "const needle = true;" }] }],
        sourceRows,
        targets: [{ requested: "src", outcome: "searched", occurrences: 1 }],
      } },
    },
  };
  const theme = { fg: (_style, text) => `\x1b[38;5;45m${text}\x1b[0m`, bold: text => `\x1b[1m${text}\x1b[22m` };
  const contextA = { args, state: {}, expanded: false, cwd: "/tmp/project" };
  const render = context => {
    const call = renderGrepCall(args, theme, context);
    renderGrepResult(result, { expanded: context.expanded }, theme, context);
    return call.render(100);
  };

  setDensityLevel("condensed");
  const condensedA = render(contextA);
  setDensityLevel("normal");
  const normalA = render(contextA);
  const freshToolCtx = { args, state: {}, expanded: false, cwd: "/tmp/project" };
  const newToolAtNormal = render(freshToolCtx);
  // Toggling Pi's ctx.expanded must NOT advance jeito density — only Ctrl+U does.
  freshToolCtx.expanded = true;
  const stillNormal = render(freshToolCtx);
  setDensityLevel("extended");
  const extendedA = render(contextA);

  assert.ok(condensedA.length > 1, `condensed shows header+preview, not bare chrome: ${condensedA.length}`);
  assert.ok(normalA.length > condensedA.length, `normal should show more typed evidence than condensed: ${normalA.length} <= ${condensedA.length}`);
  assert.match(stripAnsi(normalA.join("\n")), /function run/, "normal should preserve typed owner evidence");
  assert.equal(newToolAtNormal.length, normalA.length, "a new tool inherits the current global level");
  assert.equal(stillNormal.length, normalA.length, "toggling ctx.expanded (Ctrl+O) must not advance jeito density");
  assert.ok(extendedA.length >= normalA.length, `extended should show at least as much as normal: ${extendedA.length} < ${normalA.length}`);
  const targetArgs = { target: "src/worker.ts:Worker.flush", focus: ["callers", "documentation"] };
  const targetCall = renderGrepCall(targetArgs, theme, { args: targetArgs, state: {}, cwd: "/tmp/project" });
  assert.match(stripAnsi(targetCall.render(100).join("\n")), /Worker\.flush/, "target-only requests must not render as an empty pattern");
});

test("grep TUI request labels retain target question and focus without normalizing inputs", () => {
  setDensityLevel("normal");
  const cases = [
    { args: { output: "ranked", target: "docs/grep-design.md", pattern: "Why did a code-understanding request select Markdown instead of the implementation?", focus: ["callers", "documentation"] }, rows: ['Target: "docs/grep-design.md"', 'Focus: ["callers","documentation"]', 'Question: "Why did a code-understanding request'] },
    { args: { query: "Explain the selected declaration", focus: { target: "src/worker.ts:Worker.flush", evidence: "callees" } }, rows: ['Focus target: "src/worker.ts:Worker.flush"', 'Focus evidence: "callees"', 'Query alias: "Explain the selected declaration"'] },
    { args: { target: "Gamma", pattern: "Explain gamma", focus: "callers" }, rows: ['Target: "Gamma"', 'Focus: "callers"', 'Question: "Explain gamma"'] },
    { args: { query: "Explain delta", focus: { target: "Delta", evidence: ["callees", "uses"] } }, rows: ['Focus target: "Delta"', 'Focus evidence: ["callees","uses"]', 'Query alias: "Explain delta"'] },
    { args: { target: "Gamma", focus: [" CALLERS ", "not-a-category"] }, rows: ['Focus: [" CALLERS ","not-a-category"]'] },
    { args: { target: "Alpha", pattern: "first", query: "conflicting", focus: { target: "Beta", evidence: ["uses", 42], unknown: true }, paths: ["src", "tests"] }, rows: ['Target: "Alpha"', 'Focus target: "Beta"', 'Focus evidence: ["uses",42]', 'Focus (raw):', 'Question: "first"', 'Query alias: "conflicting"', 'Paths: ["src","tests"]'] },
    { args: { target: "Alpha", focus: ["callers", 42] }, rows: ['Target: "Alpha"', 'Focus: ["callers",42]'] },
    { args: { target: "Alpha", focus: 17 }, rows: ['Focus: 17'] },
  ];
  for (const { args, rows } of cases) {
    const before = JSON.stringify(args);
    const result = { content: [{ type: "text", text: "Prepared connections unavailable for this request." }], details: { envelope: { status: "error" }, native: { data: { mode: "ranked" } } } };
    const resultBefore = JSON.stringify(result);
    const context = { args, state: {}, width: 160 };
    const call = renderGrepCall(args, {}, context);
    const pending = stripAnsi(call.render(160).join("\n"));
    assert.doesNotMatch(pending, / in \.|Paths: "\."/, "an explicit target is not a resolved current-directory scope");
    if (args.target) {
      const targetAt = pending.indexOf(args.target);
      const questionAt = pending.indexOf(args.pattern ?? args.query ?? "\u0000");
      assert.ok(targetAt >= 0 && (questionAt < 0 || targetAt < questionAt), "target leads any question visible in the width-limited title");
    }
    const stub = renderGrepResult(result, {}, {}, context);
    assert.deepEqual(stub.render(160), [], "result stays attached to the existing card");
    const rendered = stripAnsi(call.render(160).join("\n"));
    for (const row of rows) assert.ok(rendered.includes(row), `${row} missing:\n${rendered}`);
    assert.equal(JSON.stringify(args), before);
    assert.equal(JSON.stringify(result), resultBefore);
  }
});

test("grep TUI long Markdown-target diagnostic keeps fields separate at normal and narrow widths", () => {
  const args = { target: "docs/grep-design.md", output: "ranked", pattern: "Explain why this long natural-language question about code understanding returned Markdown declarations and unresolved caller names rather than selecting the implementing code owner.", focus: ["callers", "documentation"] };
  const context = { args, state: {}, width: 160 };
  const call = renderGrepCall(args, {}, context);
  const result = { content: [{ type: "text", text: "Prepared connections unavailable; no whole-project relationship coverage." }], details: { envelope: { status: "error" }, native: { data: { mode: "ranked" } } } };
  renderGrepResult(result, {}, {}, context);
  for (const width of [160, 80, 42]) {
    for (const density of ["condensed", "normal", "extended"]) {
      setDensityLevel(density);
      const lines = call.render(width).map(stripAnsi);
      const text = lines.join("\n");
      assert.ok(lines.every(line => tuiVisibleWidth(line) <= width));
      assert.match(lines[0], /docs\/grep-design\.md/, "target must precede the long question even in a narrow title");
      for (const label of ["Target:", "Question:", "Focus:"]) assert.match(text, new RegExp(`^│ ${label}`, "m"), `independent ${label} row at ${density}/${width}`);
      assert.match(text, /callers.*documentation/);
      assert.match(text, /ranked search failed/);
      if (width === 42) assert.match(text, /…/, "narrow clipping must remain explicit, not claimed as full visibility");
    }
  }
  setDensityLevel("ultra");
  assert.equal(call.render(42).length, 1, "ultra is intentionally lossy");
});

test("grep TUI pending and failure labels use typed mode or stay neutral", () => {
  setDensityLevel("normal");
  const cases = [
    { native: { mode: "ranked" }, args: { output: "matches" }, expected: "ranked search" },
    { native: { mode: "matches" }, args: { output: "ranked" }, expected: "matches search" },
    { native: { resolved: { output: "ranked" } }, args: {}, expected: "ranked search" },
    { args: { output: "ranked" }, expected: "ranked search" },
    { args: { output: "matches" }, expected: "matches search" },
    { args: { cursor: "retained-page" }, expected: "search" },
    { args: { output: "invalid" }, expected: "search" },
    { native: { mode: "invalid" }, args: { output: "matches" }, expected: "search" },
  ];
  for (const { native, args, expected } of cases) {
    const result = { content: [{ type: "text", text: "ranked matches exact search failed: prose is not mode metadata" }], details: { envelope: { status: "error" }, ...(native ? { native: { data: native } } : {}) } };
    const before = JSON.stringify({ result, args });
    const error = stripAnsi(renderGrepResult(result, {}, {}, { args }).render(160).at(-1));
    assert.ok(error.includes(`✗ ${expected} failed`), error);
    const pending = stripAnsi(renderGrepResult(result, { isPartial: true }, {}, { args }).render(160).at(-1));
    assert.ok(pending.includes(`… pending ${expected}`), pending);
    assert.equal(JSON.stringify({ result, args }), before);
  }
  const cursor = renderGrepCall({ cursor: "retained-page", contextLines: 3 }, {}, { state: {} });
  assert.match(stripAnsi(cursor.render(160).join("\n")), /continue retained-page · C3/);
});

test("grep TUI request rows survive partial validation and typed success projections", () => {
  setDensityLevel("normal");
  const args = { target: "src/worker.ts:run", pattern: "Explain the actual return", focus: ["callers", "documentation"] };
  const fixtures = [
    { result: { content: [{ type: "text", text: "warming" }], details: { native: { data: { mode: "ranked" } } } }, options: { isPartial: true } },
    { result: { content: [{ type: "text", text: "validation" }], details: { validation: { kind: "tool-call-validation", issue: "invalid focus", execution: "Nothing executed." } } }, expected: /Issue: invalid focus/ },
    { result: { content: [{ type: "text", text: "definition body" }], details: { native: { data: { mode: "ranked", matches: [{ role: "definition", symbol: "run" }] } } } }, expected: /definition body/ },
    { result: { content: [{ type: "text", text: "exact groups" }], details: { native: { data: { mode: "matches", resolved: { syntax: "literal" }, groups: [], sourceRows: [], coverage: { occurrences: 0, complete: true } } } } }, expected: /0 occurrences/ },
  ];
  for (const { result, options = {}, expected } of fixtures) {
    const before = JSON.stringify({ args, result });
    const context = { args, state: {} };
    const card = renderGrepCall(args, {}, context);
    renderGrepResult(result, options, {}, context);
    const text = stripAnsi(card.render(160).join("\n"));
    for (const label of ["Target:", "Question:", "Focus:"]) assert.match(text, new RegExp(`^│ ${label}`, "m"));
    if (expected) assert.match(text, expected);
    assert.equal(JSON.stringify({ args, result }), before);
  }
});

test("grep TUI supplied target cannot replace an existing ultra failure reason", () => {
  const args = { target: "run", output: "ranked" };
  const result = { content: [{ type: "text", text: "Reason: missing parser\nAction: read src/run.ts:1-8\nCoverage: no result page delivered" }], details: { envelope: { status: "error" }, native: { data: { mode: "ranked" } } } };
  const context = { args, state: {} };
  const before = JSON.stringify({ args, result });
  const card = renderGrepCall(args, {}, context);
  renderGrepResult(result, {}, {}, context);
  setDensityLevel("ultra");
  const text = stripAnsi(card.render(160).join("\n"));
  assert.match(text, /Reason: missing parser/, "a previously visible real failure cause must not be displaced by supplied Target metadata");
  assert.doesNotMatch(text, /· Target:/);
  assert.equal(JSON.stringify({ args, result }), before);
});

test("grep TUI condensed conflicts preserve actionable failure source and coverage before request annotations", () => {
  const args = { target: "Alpha", pattern: "Explain the real code path", query: "conflicting question", focus: { target: "Beta", evidence: ["uses", 42], unknown: true }, paths: ["src", "tests"] };
  const text = "Reason: missing parser\nAction: read src/run.ts:1-8\nCoverage: no result page delivered\nSource: src/run.ts:1-2\n1:export function run() {\n2:  return parser();";
  const fixtures = [
    { content: [{ type: "text", text }], details: { envelope: { status: "error" }, native: { data: { mode: "ranked" } } } },
    { content: [{ type: "text", text: "Reason: missing parser\nAction: read src/run.ts:1-8\n1:export function run() {\n2:  return parser();" }], details: { envelope: { status: "warning" }, native: { completeness: { complete: false, reason: "error", returned: 1, total: 1 }, data: { mode: "ranked", matches: [{ role: "definition", symbol: "run" }] } } } },
  ];
  for (const result of fixtures) {
    const before = JSON.stringify({ args, result });
    const context = { args, state: {} };
    const card = renderGrepCall(args, {}, context);
    renderGrepResult(result, {}, {}, context);
    setDensityLevel("condensed");
    const condensed = stripAnsi(card.render(160).join("\n"));
    for (const fact of ["Reason: missing parser", "Action: read src/run.ts:1-8", "Coverage:", "1:export function run()", "2:  return parser();"]) assert.ok(condensed.includes(fact), `${fact} displaced:\n${condensed}`);
    assert.doesNotMatch(condensed, /^│ (?:Target:|Focus target:|Focus evidence:|Focus \(raw\):|Question:|Query alias:|Paths:)/m, "secondary request annotations cannot consume six already-useful body slots");
    setDensityLevel("normal");
    const normal = stripAnsi(card.render(160).join("\n"));
    assert.match(normal, /Focus evidence: \["uses",42\]/, "malformed members remain raw when annotation budget is available");
    assert.match(normal, /Query alias: "conflicting question"/);
    assert.equal(JSON.stringify({ args, result }), before);
  }
});

test("grep TUI request annotations cannot displace typed Matches context and exception selection", () => {
  const result = matchesPageFixture([{ owner: { kind: "function", name: "run", start: 1, end: 3 }, delivered: [{ line: 1, text: "before", matched: false }, { line: 2, text: "needle", matched: true }, { line: 3, text: "after", matched: false }] }], 1);
  result.details.native.data.exceptions = [{ path: "missing.ts", outcome: "error", reason: "missing parser" }];
  const compare = args => {
    const context = { args, state: {} };
    const card = renderGrepCall(args, {}, context);
    renderGrepResult(result, {}, {}, context);
    return card;
  };
  const plain = compare({ output: "matches", pattern: "needle" });
  const supplied = compare({ output: "matches", pattern: "needle", target: "run", focus: { target: "other", evidence: ["callers", 42], extra: true }, query: "conflict", paths: ["src", "tests"] });
  for (const density of ["condensed", "normal", "extended"]) {
    setDensityLevel(density);
    const original = plain.render(160).map(stripAnsi).slice(1, -1);
    const current = supplied.render(160).map(stripAnsi).slice(1, -1);
    assert.deepEqual(current.slice(0, original.length), original, `${density}: preserve all originally selected typed facts before lower-priority request annotations`);
  }
});

test("batch read TUI pins failed groups and marks usable partial evidence", () => {
  const result = {
    content: [{ type: "text", text: "[src/a.ts#ABCD1234]\n1:alpha\n\n[missing.ts:1-2]\nRead failed: file not found" }],
    details: {
      counts: { groups: 2, shown: 2, errors: 1 },
      files: [
        { status: "shown", path: "src/a.ts", tag: "ABCD1234" },
        { status: "error", retrySelector: "missing.ts:1-2", reason: "Read refused: file not found: missing.ts" },
      ],
    },
  };
  const plain = stripAnsi(renderReadResult(result, { expanded: false }, {}, {}).render(160).join("\n"));
  assert.match(plain, /Failed: missing\.ts:1-2 · Read refused: file not found: missing\.ts/);
  assert.match(plain, /◐ 1\/2 shown • 1 failed • 1 hash/);
  assert.doesNotMatch(plain, /✓ 2\/2/);
});

test("batch read TUI renders per-file headers, ranges and highlighted source for every file", () => {
  const longBody = Array.from({ length: 24 }, (_value, index) => `${index + 1}:line ${index + 1}`).join("\n");
  const result = {
    content: [{ type: "text", text: `[src/a.ts#AAAA1111]\n${longBody}\n\n[src/b.ts#BBBB2222]\n5:beta\n6:gamma\n\n[docs/c.md#CCCC3333]\n3:# heading` }],
    details: {
      counts: { groups: 3, shown: 3, errors: 0, omitted: 0 },
      files: [
        { status: "shown", path: "src/a.ts", tag: "AAAA1111", intervals: [{ start: 1, end: 24 }] },
        { status: "shown", path: "src/b.ts", tag: "BBBB2222", intervals: [{ start: 5, end: 6 }] },
        { status: "shown", path: "docs/c.md", tag: "CCCC3333", intervals: [{ start: 3, end: 3 }] },
      ],
    },
  };
  const collapsed = stripAnsi(renderReadResult(result, { expanded: false }, {}, {}).render(160).join("\n"));
  // Every file keeps its own header (path + ranges + hash) instead of a flat dump.
  for (const path of ["src/a.ts", "src/b.ts", "docs/c.md"]) assert.match(collapsed, new RegExp(path.replace(/\//g, "\\/")));
  // Ranges render as bracket spans: [1-24] for multi-line, [3] for a single line.
  assert.match(collapsed, /\[1-24\]/);
  assert.match(collapsed, /\[5-6\]/);
  assert.match(collapsed, /\[3\]/);
  assert.match(collapsed, /#AAAA1111/);
  assert.match(collapsed, /#CCCC3333/);
  // Highlighted source rows render with the read gutter, and a long file is
  // Highlighted source rows render with the read gutter, and a long file is
  // truncated per file rather than hiding the later files entirely.
  assert.match(collapsed, /│/);
  assert.doesNotMatch(collapsed, /line 24/);
  assert.match(collapsed, /line 19/);
  assert.match(collapsed, /✓ 3\/3 shown • 3 hashes/);
  // Extended mode reveals the full long file.
  setDensityLevel("extended");
  const extended = stripAnsi(renderReadResult(result, { expanded: false }, {}, {}).render(160).join("\n"));
  assert.match(extended, /line 24/);
});

test("diff summary TUI renders typed changed-symbol units instead of expanding function bodies", () => {
  const result = {
    content: [{ type: "text", text: "# Diff: src/a.ts — 2 symbols touched\nlarge body that should not drive the summary" }],
    details: { native: { data: {
      files: [{ path: "src/a.ts", change: "modified" }],
      symbols: [
        { name: "run", change: "signature_changed", location: { path: "src/a.ts", start: 10, end: 30 } },
        { name: "helper", change: "added", location: { path: "src/a.ts", start: 32, end: 38 } },
        { name: "import x", change: "unchanged", location: { path: "src/a.ts", start: 1, end: 1 } },
      ],
    } } },
  };
  const plain = stripAnsi(renderDiffResult(result, { expanded: false }, {}, { args: { view: "summary" } }).render(160).join("\n"));
  assert.match(plain, /signature changed · src\/a\.ts:10-30 · run/);
  assert.match(plain, /added · src\/a\.ts:32-38 · helper/);
  assert.match(plain, /1 file • 2 changed symbols/);
  assert.doesNotMatch(plain, /large body/);
  assert.doesNotMatch(plain, /import x/);
});

test("ranked grep TUI reveals delivered implementation and evidence on the same live card", () => {
  const implementation = Array.from({ length: 16 }, (_, index) => ({ path: "src/worker.ts", line: index + 1,
    text: index === 0 ? "export function run() {" : index === 1 ? "  helper();" : index === 15 ? "}" : `  const row${index + 1} = ${index + 1};`,
    transformation: "verbatim", visibility: "visible_complete" }));
  const cursor = "grep-ranked-02008f738cf629a5-00f540a1b61535104930ed09a27ee93b08c4a3607cba8cebed836f5a0c75b60e";
  assert.equal(cursor.length, 93);
  const text = [
    'Ranked behavior search: "run"', 'Scope: src · Coverage: partial', 'Filter: project · glob *.ts',
    '# run — src/worker.ts #A38A03BB :1:1', '[1-16]: export function run() {',
    ...implementation.slice(1).map(row => `${row.line}: ${row.text}`),
    'callers — name/alias candidates; target binding unverified:',
    '  src/caller.ts:', '    [30-32]: function caller() {', '31:   run();', '32: }',
    '    caller [30-32]: call "run()" at 31:3',
    'tests: 4 caller candidate(s) excluded by default',
    'call evidence — direct origin:', '    run [1-16]: call "helper()" at 2:3',
    ...Array.from({ length: 40 }, (_, index) => `supporting delivered evidence ${index + 1}`),
    'Prepared connections unavailable: indexed status is not compatible; live candidates only.',
    'Prepared connections unavailable in this retained live capture; no new search or enrichment was run.',
    'Documentation attachment withheld by the final output allowance; no documentation rows credited.',
    "Documentation attachment not delivered within this reply's allowance. Use docs_search with the original question; the code cursor does not page this attachment.",
    "Structured key context withheld within this reply's allowance; exact matches retained.",
    'Connection coverage remains limited to the retained selection; unsupported or partial relationships are not completed by advancing source groups.',
    `More: cursor ${cursor}`, 'Live source authority', '[src/worker.ts#A38A03BB] lines 1-16',
  ].join("\n");
  const result = { content: [{ type: "text", text }], details: {
    envelope: { status: "warning", artifacts: ["[src/worker.ts#A38A03BB]"] },
    native: { completeness: { complete: false, returned: 1, total: 2, reason: "budget" }, data: {
      mode: "ranked", definitions: 1, usages: 0, totalFound: 2, cursor,
      matches: [{ role: "definition", symbol: "run", location: { path: "src/worker.ts", start: 1, end: 16 } }],
      sourceRows: [...implementation, { path: "src/secret.ts", line: 99, text: "UNDELIVERED_NATIVE_CONTEXT" }],
    } },
  } };
  setDensityLevel("ultra");
  const context = { args: { target: "src/worker.ts:run" }, state: {} };
  const card = renderGrepCall(context.args, {}, context);
  renderGrepResult(result, {}, {}, context);
  const draw = (density, width = 160) => { setDensityLevel(density); return card.render(width); };
  assert.equal(draw("ultra").length, 1);
  assert.ok(draw("condensed").length <= 8);
  const normal = draw("normal"), extended = draw("extended");
  const plain = stripAnsi(normal.join("\n")), all = stripAnsi(extended.join("\n"));
  assert.ok(normal.length <= 30); assert.ok(extended.length <= 120);
  assert.ok(extended.length > normal.length, "the existing card must reveal delivered evidence without renderer reinvocation");
  for (const expected of [/export function run/, /const row3 = 3/, /Prepared connections unavailable:/, /Prepared connections unavailable in this retained live capture/, /Documentation attachment withheld/, /Documentation attachment not delivered/, /Structured key context withheld/, /Connection coverage remains limited/, /selected matches: 1 def · 0 use/, new RegExp(`More: cursor ${cursor}`), /incomplete: budget/, /Filter: project/]) {
    assert.match(plain, expected); assert.match(all, expected);
  }
  const callerSection = ['callers — name/alias candidates; target binding unverified:', '  src/caller.ts:',
    '    [30-32]: function caller() {', '31:   run();', '32: }', '    caller [30-32]: call "run()" at 31:3'];
  assert.ok(all.includes(callerSection.map(line => `│ ${line}`).join("\n")), "extended preserves the complete delivered caller section in order");
  assert.match(all, /4 caller candidate/);
  assert.doesNotMatch(all, /src\/caller\.ts: caller/);
  for (const row of implementation.slice(1)) assert.ok(all.includes(`${row.line}: ${row.text}`), `extended must retain exact delivered implementation row ${row.line}`);
  assert.match(all, /helper\(\)/); assert.match(all, /supporting delivered evidence 40/);
  assert.match(normal.join("\n"), /\x1b\[/, "source highlighting survives framing");
  assert.doesNotMatch(all, /UNDELIVERED_NATIVE_CONTEXT/);
  assert.doesNotMatch(all, /\[src\/worker\.ts#A38A03BB\] lines/, "UI must not certify model ranges after hiding or clipping rows");
  assert.match(all, /Source identity: \[src\/worker\.ts#A38A03BB\]/);
  const narrow = draw("extended", 42);
  assert.ok(narrow.every(line => tuiVisibleWidth(line) <= 42));
  assert.doesNotMatch(stripAnsi(narrow.join("\n")), /\] lines 1-16/);
  const empty = structuredClone(result); empty.content = [];
  const emptyText = stripAnsi(renderGrepResult(empty, {}, {}, {}).render(160).join("\n"));
  assert.match(emptyText, /Delivered body unavailable/);
  assert.doesNotMatch(emptyText, /export function run|UNDELIVERED_NATIVE_CONTEXT/);
  assert.equal(draw("ultra").length, 1);
});

test("ranked grep TUI treats numbered and ranged source as data before caller metadata", () => {
  const literal = `    9: const example = 'caller [30-32]: call "run()" at 31:3';`;
  const ranged = `    [9-9]: const example = 'caller [30-32]: call "run()" at 31:3';`;
  const pathLiteral = "  14: // src/not-the-owner.ts:";
  const text = ["callers — name/alias candidates; target binding unverified:", "  src/test.ts:",
    literal, ranged, pathLiteral, '    test [8-11]: call "run()" at 10:1'].join("\n");
  const result = { content: [{ type: "text", text }], details: { native: {
    completeness: { complete: true, returned: 1, total: 1 },
    data: { mode: "ranked", definitions: 1, usages: 0, totalFound: 1, sourceRows: [],
      matches: [{ role: "definition", symbol: "run", location: { path: "src/worker.ts", start: 1, end: 16 } }] },
  } } };
  // These delivered rows intentionally have no structured authority. They still
  // remain literal display, never a caller caption or an enclosing file path.
  for (const density of ["normal", "extended"]) {
    setDensityLevel(density);
    const plain = stripAnsi(renderGrepResult(result, {}, {}, {}).render(160).join("\n"));
    assert.match(plain, /src\/test\.ts:/);
    assert.ok(plain.indexOf("  src/test.ts:") < plain.indexOf('    test [8-11]: call "run()" at 10:1'));
    assert.match(plain, /test \[8-11\]: call "run\(\)" at 10:1/);
    assert.match(plain, /binding unverified/);
    for (const row of [literal, ranged, pathLiteral]) assert.ok(plain.includes(`│ ${row}`), "literal source stays in the body unchanged after the shared frame rail");
    assert.doesNotMatch(plain, /src\/test\.ts: (?:test|9:|\[9-9\]:)/);
    assert.doesNotMatch(plain, /src\/not-the-owner\.ts: test/);
    assert.doesNotMatch(plain, /Source identity:|\] lines/);
  }
});

test("ranked grep TUI preserves section switches without inventing caller attribution", () => {
  const delivered = ["callers — name/alias candidates; target binding unverified:", "  src/old-caller.ts:",
    "connections for Other — src/other.ts:7:1", '    Other [7-10]: call "run()" at 8:1'];
  const result = { content: [{ type: "text", text: delivered.join("\n") }], details: { native: {
    completeness: { complete: true, returned: 1, total: 1 }, data: { mode: "ranked", matches: [], sourceRows: [] },
  } } };
  setDensityLevel("extended");
  const plain = stripAnsi(renderGrepResult(result, {}, {}, {}).render(160).join("\n"));
  assert.ok(plain.includes(delivered.map(line => `│ ${line}`).join("\n")), "delivered section boundaries and annotation stay together in order");
  assert.doesNotMatch(plain, /src\/old-caller\.ts: Other/);
});

test("ranked grep TUI surfaces truncation cause when completeness.reason marks the response incomplete", () => {
  const result = {
    content: [{ type: "text", text: "# Search: error" }],
    details: {
      envelope: { status: "success", artifacts: ["[src/core/tui-render.ts#91AA62C3]"] },
      native: {
        completeness: { complete: false, returned: 10, total: 31, omitted: 21, reason: "candidate_cap" },
        data: {
          kind: "literal", case: "insensitive", totalFound: 31, definitions: 0, usages: 10,
          facetTotals: { definitions: 0, implementations: 0, tests: 0 },
          matches: Array.from({ length: 10 }, (_, index) => ({
            role: "usage", symbol: "error", location: { path: "src/core/tui-render.ts", start: index + 1, end: index + 1 },
          })),
          sourceRows: [],
        },
      },
    },
  };
  const plain = stripAnsi(renderGrepResult(result, { expanded: false }, {}, {}).render(160).join("\n"));
  assert.match(plain, /Coverage: ranked page · 10\/31 structured matches shown · incomplete: candidate-cap/);
});

test("ranked grep TUI stays silent when completeness.complete is true even when some matches were dropped", () => {
  const result = {
    content: [{ type: "text", text: "# Search: registerGrepTool" }],
    details: {
      envelope: { status: "success", artifacts: ["[src/tools/grep.ts#A38A03BB]"] },
      native: {
        completeness: { complete: true, returned: 1, total: 2 },
        data: {
          kind: "symbol", case: "sensitive", totalFound: 2, definitions: 2, usages: 0,
          facetTotals: { definitions: 2, implementations: 0, tests: 0 },
          matches: [{ role: "definition", symbol: "registerGrepTool", location: { path: "src/tools/grep.ts", start: 38, end: 162 } }],
          sourceRows: [{ path: "src/tools/grep.ts", line: 38, text: "export function registerGrepTool(" }],
        },
      },
    },
  };
  const plain = stripAnsi(renderGrepResult(result, { expanded: false }, {}, {}).render(160).join("\n"));
  assert.match(plain, /Coverage: ranked page · 1\/2 structured matches shown$/m);
  assert.doesNotMatch(plain, /incomplete:/);
});


test("grep TUI preserves structured exceptions, clipping, cursor, filter, and authority evidence", () => {
  setDensityLevel("extended");
  const result = {
    content: [{ type: "text", text: "native matches output" }],
    details: {
      envelope: { status: "warning", artifacts: ["[src/a.ts#ABCD1234]"] },
      native: {
        completeness: { returned: 1 },
        data: {
          mode: "matches",
          resolved: { syntax: "literal", case: "smart", effectiveCase: "sensitive", contextLines: 1 },
          filter: [{ customOverride: true, excluded: 3 }],
          groups: [{
            path: "src/a.ts",
            owner: { kind: "function", name: "run", start: 2, end: 8 },
            outline: [
              { kind: "function", name: "before", start: 1, end: 1, selected: false },
              { kind: "function", name: "run", start: 2, end: 8, selected: true },
              { kind: "function", name: "after", start: 9, end: 9, selected: false },
            ],
            matches: [{ line: 4, text: "needle", textClipped: false }],
          }],
          sourceRows: [
            { path: "src/a.ts", line: 3, text: "const before = 1;" },
            { path: "src/a.ts", line: 4, text: "const needle = true;" },
            { path: "src/a.ts", line: 5, text: "return needle;" },
          ],
          exceptions: [{ path: "binary.dat", outcome: "skipped", reason: "binary_nul" }],
          targets: [{ requested: ".", outcome: "partial", reasons: ["binary.dat: binary_nul"] }],
          coverage: { complete: false, occurrences: 7, clippedSourceLines: 1 },
          cursor: "grep-next",
      },
    },
    },
  };
  const plain = stripAnsi(renderGrepResult(result, { expanded: true }, {}, {}).render(160).join("\n"));
  assert.match(plain, /custom nav/);
  assert.match(plain, /src\/a\.ts:2-8 \[function run\]/);
  assert.match(plain, /\[1-1\] function before/);
  assert.match(plain, /→ \[2-8\] function run/);
  assert.match(plain, /3 ┆ const before = 1/);
  assert.match(plain, /4 │ const needle = true/);
  assert.match(plain, /Exceptional: binary\.dat · skipped · binary_nul/);
  assert.match(plain, /Target: \. · partial · binary\.dat: binary_nul/);
  assert.match(plain, /oversized source line clipped · exact spans preserved/);
  assert.match(plain, /Authority: clipped source rows are not certified/);
  assert.match(plain, /\[src\/a\.ts#ABCD1234\] lines 3-5/);
  assert.match(plain, /7 occurrences · partial/);
  assert.match(plain, /More matches: continue with grep\(\{cursor:"grep-next"/);
  assert.match(plain, /1 exception/);
  for (const line of renderGrepResult(result, { expanded: false }, {}, {}).render(52)) {
    assert.ok(testDisplayWidth(line) <= 52, `line width ${testDisplayWidth(line)} > 52: ${line}`);
  }
});

test("grep TUI does not label a complete zero target as an exception", () => {
  const result = { content: [{ type: "text", text: "zero" }], details: { envelope: { status: "success", summary: "complete zero", artifacts: [] }, native: { completeness: { returned: 0, total: 0, complete: true }, data: { mode: "matches", resolved: { syntax: "literal", case: "smart", effectiveCase: "sensitive", contextLines: 0 }, groups: [], exceptions: [], targets: [{ requested: "src", outcome: "zero", occurrences: 0, reasons: [] }], coverage: { complete: true, occurrences: 0 }, sourceRows: [] } } } };
  const plain = stripAnsi(renderGrepResult(result, { expanded: false }, {}, {}).render(120).join("\n"));
  assert.match(plain, /0 matches/);
  assert.doesNotMatch(plain, /exception/);
});


test("edit TUI keeps legacy receipts conservative: outcome text preserved, no computed prose counts", () => {
  const editText = [
    "[src/a.ts#ABCD1234]",
    "Edited src/a.ts: 1 hunk, first changed line 10.",
    "",
    "10:const answer = 42;",
    "",
    "Diff: first changed region only; increase expand or use git diff for a full file comparison.",
    " 8:const before = 1;",
    "-9:const answer = 41;",
    "+9:const answer = 42;",
    ...Array.from({ length: 80 }, (_, index) => ` ${index + 10}:context ${index}`),
  ].join("\n");
  setDensityLevel("normal");
  const rendered = renderEditResult({ content: [{ type: "text", text: editText }] }, { expanded: false }, {}, {}).render(160);
  const plain = stripAnsi(rendered.join("\n"));
  // Legacy receipts keep their outcome text and identity but never compute
  // ±counts from parseSimpleDiff prose.
  assert.match(plain, /edited src\/a\.ts/);
  assert.match(plain, /hash ABCD1234/);
  assert.match(plain, /hash ABCD1234 \(legacy\)/);
  assert.doesNotMatch(plain, /\+1 -1/);
  assert.match(plain, /-9:const answer = 41;/);
  // UI truncation is a footer indicator, never a muted body row.
  assert.match(plain, /UI truncated to 30 lines/);
  assert.ok(rendered.slice(1, -1).every(line => !/UI truncated|more UI lines hidden/.test(line)), plain);
  assert.ok(rendered.length <= 30, plain);
});

test("write TUI keeps legacy receipts conservative with footer-only truncation", () => {
  const writeText = [
    "[/workspace/project/src/generated/demo.ts#BEEF5678]",
    "Created /workspace/project/src/generated/demo.ts (500 bytes).",
    "",
    ...Array.from({ length: 40 }, (_, index) => `${index + 1}:export const value${index + 1} = ${index + 1};`),
  ].join("\n");
  setDensityLevel("normal");
  const normal = renderWriteResult({ content: [{ type: "text", text: writeText }] }, { expanded: false }, {}, { cwd: "/workspace/project" }).render(180);
  const normalPlain = stripAnsi(normal.join("\n"));
  assert.match(normalPlain, /1:export const value1 = 1;/);
  assert.doesNotMatch(normalPlain, /40:export const value40 = 40;/);
  assert.match(normalPlain, /╰── ✓ created src\/generated\/demo\.ts • hash BEEF5678/);
  assert.match(normalPlain, /hash BEEF5678 \(legacy\)/);
  assert.doesNotMatch(normalPlain, /• 40 lines/);
  assert.match(normalPlain, /UI truncated to 30 lines/);
  assert.ok(normal.slice(1, -1).every(line => !/UI truncated|more UI lines hidden/.test(line)), normalPlain);
  assert.ok(normal.length <= 30, normalPlain);

  setDensityLevel("extended");
  const extended = renderWriteResult({ content: [{ type: "text", text: writeText }] }, { expanded: false }, {}, { cwd: "/workspace/project" }).render(180);
  const extendedPlain = stripAnsi(extended.join("\n"));
  assert.match(extendedPlain, /40:export const value40 = 40;/);
  assert.doesNotMatch(extendedPlain, /UI truncated|more UI lines hidden/);
  assert.ok(extended.length > normal.length && extended.length <= 120, extendedPlain);
});

test("native navigation rendering does not append handoff identities", () => {
  const text = renderNativeResult("Code map", { results: [{ path: "src/a.ts", start: 1, end: 80, summary: "native row" }] }, [{ path: "src/a.ts", start: 1, end: 80, label: "a" }], { contextLabel: "Code structure" });
  assert.match(text, /Code structure[\s\S]*## results/);
  assert.doesNotMatch(text, /Handoff identities/);
  assert.doesNotMatch(text, /^\d+\.\s+src\/a\.ts/m);
});

test("docs_search TUI presents active ranking, provenance, selectors, snippets, validity, and paging", () => {
  setDensityLevel("extended");
  const result = {
    content: [{ type: "text", text: "model-visible docs evidence" }],
    details: {
      envelope: { status: "success", summary: "Returned 2 current QMD section leads.", artifacts: [] },
      presentation: {
        kind: "docs-search", phase: "complete", status: "ready", query: "displayed source safely editable",
        filters: { glob: "docs/**/*.md" }, provider: "qmd-local+zeroentropy", semantic: { status: "ready" },
        generation: "ABCDEF0123456789", privacy: "local_index_cloud_inference", latencyMs: 734,
        health: { totalDocs: 900, needsEmbedding: 0 }, ranking: { mode: "hybrid", embeddingModel: "zeroentropy/zembed-1", rerankerModel: "zeroentropy/zerank-2", currentSelectors: true },
        counts: { candidates: 12, filtered: 7, returned: 2 }, candidateWindow: { limit: 40, returned: 12, saturated: false }, omissions: { count: 0, paths: [] }, diagnostics: [],
        items: [
          { rank: 1, retrievalRank: 2, label: "Unified source authority", authorityRole: "current_authority", readSelector: "docs/automatic-workflow.md:implemented-runtime-flows/3-unified-source-authority#2", startLine: 67, endLine: 81, snippet: "Complete displayed current rows become editable under one whole-file hash.", retrievalScore: 0.82, nativeScore: 0.77, titlePrior: 0, authorityPrior: 0.35, finalScore: 1.17, explain: { ftsScores: [0.82], vectorScores: [0.71], rerankScore: 0.93, rrf: { contributions: [{}, {}] } } },
          { rank: 2, retrievalRank: 4, label: "2. Live-source authority", authorityRole: "current_authority", readSelector: "docs/evidence.md:current-evidence-map/live-source-authority#2", startLine: 51, endLine: 59, snippet: "Locator-only evidence remains non-editable until current bytes are certified.", retrievalScore: 0.74, nativeScore: 0.69, titlePrior: 0, authorityPrior: 0.35, finalScore: 1.09, explain: { ftsScores: [0.74], vectorScores: [0.67], rerankScore: 0.88, rrf: { contributions: [{}] } } },
        ],
        pageWindows: [{ path: "results", page: 1, total_pages: 4, returned_count: 2, total_count: 7, omitted_before: 0, omitted_after: 5, complete: false, next_page: 2 }],
      },
    },
  };
  const plain = stripAnsi(renderDocsSearchResult(result, { expanded: false }, {}, {}).render(180).join("\n"));
  assert.match(plain, /Search mode: hybrid · current document-section evidence active/);
  assert.match(plain, /lexical \+ vector \+ reranker \+ title\/authority priors · current Markdown selectors/);
  assert.match(plain, /Generation: ABCDEF0123456789 · current selectors · 734ms/);
  assert.match(plain, /1\. Unified source authority · current authority · retrieval #2/);
  assert.match(plain, /2\. Live-source authority/);
  assert.doesNotMatch(plain, /2\. 2\. Live-source authority/);
  assert.match(plain, /read docs\/automatic-workflow\.md:implemented-runtime-flows\/3-unified-source-authority#2/);
  assert.match(plain, /Complete displayed current rows become editable/);
  assert.match(plain, /Page 1\/4 · 2\/7 shown · next 2 · omitted 0\/5/);
  assert.match(plain, /2 ranked sections · hybrid/);
  const expanded = stripAnsi(renderDocsSearchResult(result, { expanded: true }, {}, {}).render(200).join("\n"));
  assert.match(expanded, /Retrieval score 0\.8200 · title \+0\.0000 · authority \+0\.3500 · final 1\.1700 · native 0\.7700/);
  assert.match(expanded, /Provenance: BM25 0\.8200 · vector 0\.7100 · rerank 0\.9300 · RRF 2 lists/);
  assert.match(expanded, /Privacy: local_index_cloud_inference/);
  assert.doesNotMatch(expanded, /qmd-local|zembed|zerank|pi-nav/i);
  assert.match(expanded, /Index coverage: 900\/900 section vectors/);
});

test("docs_search TUI covers active lexical and hybrid modes plus zero, filtered, partial, unavailable, and error results", () => {
  setDensityLevel("extended");
  const call = renderDocsSearchCall({ query: "query purity", path: "docs/harness-doctrine.md", page: 2, limit: 3 }, {}, { width: 140 }).render(140).join("\n");
  assert.match(call, /\x1b\[38;2;79;195;247m/);
  assert.match(stripAnsi(call), /docs_search "query purity" · path docs\/harness-doctrine\.md · page 2 · limit 3/);
  const progress = stripAnsi(renderDocsSearchResult({ content: [{ type: "text", text: "searching" }], details: { presentation: { kind: "docs-search", phase: "searching", status: "pending", query: "query purity", filters: { path: "docs/harness-doctrine.md" }, items: [] } } }, { isPartial: true }, {}, {}).render(140).join("\n"));
  assert.match(progress, /Query: "query purity"/);
  assert.match(progress, /… searching document sections/);
  const zero = docsStateFixture({ status: "lexical_ready", semantic: { status: "unavailable", reason: "provider_not_configured" }, items: [], counts: { candidates: 0, filtered: 0, returned: 0 } });
  assert.match(stripAnsi(renderDocsSearchResult(zero, {}, {}, {}).render(140).join("\n")), /✓ 0 ranked sections · lexical/);
  const semanticWeakLeads = docsStateFixture({ envelopeStatus: "warning", status: "ready", semantic: { status: "ready" }, ranking: { mode: "hybrid" }, items: [{ rank: 1, retrievalRank: 1, label: "Nearest section", authorityRole: "supporting_documentation", readSelector: "docs/guide.md:nearest#2", snippet: "A ranked but weakly supported section.", answerability: { status: "weak_lead", reasons: ["low_reranker_signal"] } }], counts: { candidates: 2, filtered: 2, returned: 1 }, candidateWindow: { limit: 40, returned: 2, saturated: false }, answerability: { status: "weak_leads_only", answer_bearing_count: 0, weak_lead_count: 2, low_rerank_weak: 2, weak_vector_weak: 0, max_rerank_score: 0.31 } });
  const weakPlain = stripAnsi(renderDocsSearchResult(semanticWeakLeads, {}, {}, {}).render(240).join("\n"));
  assert.match(weakPlain, /Answerability: 0 answer-bearing · 2 weak lead\(s\) · scores rank candidates, not confidence probabi/);
  assert.match(weakPlain, /Weak leads only: inspect the ranked sections, but do not treat them as an answer or universal abs/);
  assert.match(weakPlain, /Nearest section.*weak lead/);
  assert.match(weakPlain, /◐ 1 ranked section · hybrid/);
  const filtered = docsStateFixture({ status: "lexical_ready", semantic: { status: "unavailable", reason: "provider_not_configured" }, filters: { glob: "runbooks\/**" }, items: [], counts: { candidates: 8, filtered: 0, returned: 0 } });
  assert.match(stripAnsi(renderDocsSearchResult(filtered, {}, {}, {}).render(140).join("\n")), /No current candidates survived the requested path\/glob filter/);
  const degraded = docsStateFixture({ status: "lexical_ready", semantic: { status: "degraded", reason: "provider_query_failed: 503" }, items: [{ rank: 1, retrievalRank: 1, label: "Lexical fallback", authorityRole: "current_authority", readSelector: "docs/guide.md:lexical-fallback#2", snippet: "Useful lexical evidence remains visible.", retrievalScore: 0.8, authorityPrior: 0.35, finalScore: 1.15 }], counts: { candidates: 40, filtered: 1, returned: 1 }, candidateWindow: { limit: 40, returned: 40, saturated: true }, omissions: { count: 1, paths: [{ path: "docs/stale.md", reason: "indexed_section_stale" }] } });
  const degradedPlain = stripAnsi(renderDocsSearchResult(degraded, {}, {}, {}).render(160).join("\n"));
  assert.match(degradedPlain, /Candidate window: 40\/40 · lower bound/);
  assert.match(degradedPlain, /Selector omissions: 1/);
  assert.match(degradedPlain, /◐ 1 ranked section · lexical/);
  const unavailable = docsStateFixture({ envelopeStatus: "warning", status: "unavailable", semantic: { status: "unavailable", reason: "qmd_section_index_missing" }, items: [] });
  assert.match(stripAnsi(renderDocsSearchResult(unavailable, {}, {}, {}).render(140).join("\n")), /⚠ 0 ranked sections · lexical/);
  const error = docsStateFixture({ envelopeStatus: "error", status: "error", semantic: { status: "unknown" }, diagnostics: ["database failed"], items: [] });
  assert.match(stripAnsi(renderDocsSearchResult(error, {}, {}, {}).render(140).join("\n")), /✗ 0 ranked sections · lexical/);
});

test("navigation config resolves docs, refuses graph and retired lanes without modifying legacy bytes", async () => {
  const cwd = await fixture();
  const nested = join(cwd, "src", "feature");
  const docsReady = await readyDocsFixture(cwd, "local/demo-docs", "docs");
  await mkdir(nested, { recursive: true });
  await mkdir(join(cwd, ".pi", "navigation"), { recursive: true });
  await mkdir(join(cwd, "graphify-out"), { recursive: true });
  await writeFile(join(cwd, "graphify-out", "graph.json"), JSON.stringify({ nodes: [], links: [] }));
  const retiredStore = join(cwd, ".code-review-graph", "graph.db");
  await mkdir(join(cwd, ".code-review-graph"), { recursive: true });
  const retiredBytes = Buffer.from([0, 255, 1, 67, 82, 71]);
  await writeFile(retiredStore, retiredBytes);
  const configPath = join(cwd, ".pi-navigation.json");
  const statePath = join(cwd, ".pi", "navigation", "state.json");
  await writeFile(configPath, JSON.stringify({
    preparedIntelligence: { maxAgeMs: 60_000 },
    architecture: { enabled: true, backend: "crg", indexPath: ".code-review-graph/graph.db" },
    docs: { enabled: true, backend: "QMD", repo: "local/demo-docs", root: "docs", ...docsReady },
    graph: { enabled: true, backend: "Graphify", graphPath: "graphify-out/graph.json" },
  }, null, 2));
  await writeFile(statePath, JSON.stringify({ indexes: {
    architecture: { indexPath: ".code-review-graph/graph.db" },
    docs: { repo: "local/demo-docs", root: "docs", indexPath: ".pi/navigation/qmd", indexedAt: "2026-06-17T00:00:10.000Z", ...r2DocsState() },
    graph: { graphPath: "graphify-out/graph.json", updatedAt: "2026-06-17T00:00:20.000Z" },
  } }, null, 2));
  const before = await Promise.all([retiredStore, configPath, statePath].map(path => readFile(path)));

  const bundle = await loadNavigationConfig(nested);
  assert.equal(bundle.root, cwd);
  assert.equal(bundle.configPath, configPath);
  assert.equal(bundle.statePath, statePath);

  const now = new Date("2026-06-17T00:00:40.000Z");
  for (const lane of ["architecture", "semantic", "tilth"]) {
    await assert.rejects(resolvePreparedLane(nested, lane, { now }), /Unknown prepared lane; code navigation uses Core maintenance/);
  }
  const docs = await resolvePreparedLane(nested, "docs", { now });
  assert.equal(docs.ok, true, docs.reason);
  assert.equal(docs.repo, "local/demo-docs");
  assert.equal(docs.root, join(cwd, "docs"));
  assert.match(docs.reason, /qmd repo local\/demo-docs/i);

  const graph = await resolvePreparedLane(nested, "graph", { now });
  assert.equal(graph.ok, false);
  assert.match(graph.reason, /Graphify.*retired/i);
  for (const [i, path] of [retiredStore, configPath, statePath].entries()) {
    assert.deepEqual(await readFile(path), before[i], `resolution must not alter ${path}`);
  }
  assert.deepEqual(await readFile(retiredStore), retiredBytes);
});

test("navigation config inherits docs from a covering parent, refuses graph and honors child docs opt-out", async () => {
  const cwd = await fixture();
  const childRel = "agent/extensions/codeweave-pi";
  const child = join(cwd, ...childRel.split("/"));
  const docsReady = await readyDocsFixture(cwd, "local/parent-docs", childRel);
  await mkdir(join(cwd, ".pi", "navigation"), { recursive: true });
  await mkdir(join(child, ".pi", "navigation"), { recursive: true });
  await mkdir(join(child, "graphify-out"), { recursive: true });
  await writeFile(join(child, "graphify-out", "graph.json"), JSON.stringify({ nodes: [], links: [] }));
  const retiredStore = join(child, ".code-review-graph", "graph.db");
  await mkdir(join(child, ".code-review-graph"), { recursive: true });
  const retiredBytes = Buffer.from([0, 255, 2, 67, 82, 71]);
  await writeFile(retiredStore, retiredBytes);
  const parentConfig = join(cwd, ".pi-navigation.json");
  const parentState = join(cwd, ".pi", "navigation", "state.json");
  const childConfig = join(child, ".pi-navigation.json");
  const childState = join(child, ".pi", "navigation", "state.json");
  await writeFile(parentConfig, JSON.stringify({
    preparedIntelligence: { maxAgeMs: 60_000 },
    docs: { enabled: true, backend: "QMD", repo: "local/parent-docs", root: childRel, ...docsReady },
    graph: { enabled: true, backend: "Graphify", root: childRel, graphPath: `${childRel}/graphify-out/graph.json` },
    architecture: { enabled: true, backend: "crg", indexPath: `${childRel}/.code-review-graph/graph.db` },
  }, null, 2));
  await writeFile(parentState, JSON.stringify({ indexes: {
    docs: { repo: "local/parent-docs", root: childRel, indexPath: ".pi/navigation/qmd", indexedAt: "2026-06-17T00:00:00.000Z", ...r2DocsState() },
    graph: { root: childRel, graphPath: `${childRel}/graphify-out/graph.json`, updatedAt: "2026-06-17T00:00:00.000Z" },
    architecture: { indexPath: `${childRel}/.code-review-graph/graph.db` },
  } }, null, 2));
  await writeFile(childConfig, JSON.stringify({
    preparedIntelligence: { maxAgeMs: 60_000 },
    tilth: { enabled: true, backend: "Tilth", glob: "src/**/*.ts" },
  }, null, 2));
  await writeFile(childState, JSON.stringify({ indexes: {
    tilth: { root: ".", updatedAt: "2026-06-17T00:00:00.000Z" },
  } }, null, 2));
  const tracked = [retiredStore, parentConfig, parentState, childConfig, childState];
  const before = await Promise.all(tracked.map(path => readFile(path)));
  const now = new Date("2026-06-17T00:00:01.000Z");

  for (const lane of ["architecture", "semantic", "tilth"]) {
    await assert.rejects(resolvePreparedLane(child, lane, { now }), /Unknown prepared lane; code navigation uses Core maintenance/);
  }
  const docs = await resolvePreparedLane(child, "docs", { now });
  const graph = await resolvePreparedLane(child, "graph", { now });
  assert.equal(docs.ok, true, docs.reason);
  assert.equal(docs.configPath, parentConfig);
  assert.equal(graph.ok, false);
  assert.match(graph.reason, /Graphify.*retired/i);
  for (const [i, path] of tracked.entries()) assert.deepEqual(await readFile(path), before[i], `resolution must not alter ${path}`);
  assert.deepEqual(await readFile(retiredStore), retiredBytes);

  await writeFile(childConfig, JSON.stringify({ docs: { enabled: false } }, null, 2));
  const disabledDocs = await resolvePreparedLane(child, "docs", { now });
  assert.equal(disabledDocs.ok, false);
  assert.match(disabledDocs.reason, /docs disabled/);
  const inheritedGraph = await resolvePreparedLane(child, "graph", { now });
  assert.equal(inheritedGraph.ok, false);
  assert.match(inheritedGraph.reason, /Graphify.*retired/i);
  assert.deepEqual(await readFile(retiredStore), retiredBytes);
});

test("navigation config does not reject usable prepared lanes based on age", async () => {
  const cwd = await fixture();
  const docsFixture = await readyDocsFixture(cwd, "local/old-docs");
  await writeFile(join(cwd, ".pi-navigation.json"), JSON.stringify({
    preparedIntelligence: { maxAgeMs: 1 },
    docs: { enabled: true, repo: "local/old-docs", ...docsFixture },
    graph: { enabled: false },
  }, null, 2));
  await writeFile(join(cwd, ".pi", "navigation", "state.json"), JSON.stringify({
    indexes: { docs: { ...docsFixture, repo: "local/old-docs", indexedAt: "2026-06-17T00:00:00.000Z", ...r2DocsState() } },
  }, null, 2));

  const docs = await resolvePreparedLane(cwd, "docs", { now: new Date("2026-06-17T00:00:05.000Z") });
  assert.equal(docs.ok, true, docs.reason);
  assert.match(docs.reason, /qmd/i);
  const graph = await resolvePreparedLane(cwd, "graph", { now: new Date("2026-06-17T00:00:05.000Z") });
  assert.equal(graph.ok, false);
  assert.match(graph.reason, /Graphify.*retired/i);

  const noDocs = await resolvePreparedLane(await fixture(), "docs", { now: new Date("2026-06-17T00:00:00.000Z"), env: {} });
  assert.equal(noDocs.ok, false);
  assert.match(noDocs.reason, /docs lane not configured/);
});


test("old graph stores are never query-ready, without changing their bytes", async () => {
  const root = await fixture();
  const graphPath = join(root, ".pi", "navigation", "graphify", "graphify-out", "graph.json");
  await mkdir(join(root, ".pi", "navigation", "graphify", "graphify-out"), { recursive: true });
  await writeFile(graphPath, JSON.stringify({ nodes: [], edges: [] }));
  await writeFile(join(root, ".pi-navigation.json"), JSON.stringify({
    graph: { enabled: true, backend: "Graphify", graphPath: ".pi/navigation/graphify/graphify-out/graph.json" },
  }, null, 2));
  await writeFile(join(root, ".pi", "navigation", "state.json"), JSON.stringify({
    indexes: { graph: { graphPath: ".pi/navigation/graphify/graphify-out/graph.json", updatedAt: "2020-01-01T00:00:00.000Z" } },
  }, null, 2));

  const before = await readFile(graphPath);
  const lane = await resolvePreparedLane(root, "graph", { now: new Date("2026-07-11T00:00:00.000Z") });
  assert.equal(lane.ok, false);
  assert.match(lane.reason, /Graphify.*retired/i);
  assert.deepEqual(await readFile(graphPath), before);
});

test("public schemas expose only current hashline read/edit/write fields", () => {
  assert.deepEqual(Object.keys(readParams.properties).sort(), ["path", "paths"]);
  assert.equal(readParams.properties.paths.maxItems, 8);
  assert.deepEqual(Object.keys(editParams.properties).sort(), ["cwd", "input", "verify"]);
  assert.deepEqual(Object.keys(writeParams.properties).sort(), ["content", "cwd", "overwrite", "path"]);
  const schemas = { readParams: [readParams.properties], editParams: [editParams.properties], writeParams: [writeParams.properties] };
  for (const [name, variants] of Object.entries(schemas)) {
    for (const properties of variants) for (const forbidden of ["range", "budget", "changes", "files", "section", "sections", "oldText", "newText", "intent", "offset", "limit", "heading"]) {
      assert.equal(Object.hasOwn(properties, forbidden), false, `${name} legacy schema field leaked: ${forbidden}`);
    }
  }
});

test("write/read/edit/stale/multihunk/raw/malformed gates", async () => {
  const cwd = await fixture();
  const path = join(cwd, "smoke.txt");

  const writeOut = (await executeWrite({ cwd, path, content: "alpha\nbeta\ngamma\n" })).text;
  assert.match(writeOut, TAG_RE);
  assert.doesNotMatch(writeOut, ANSI_RE);
  const old = tagOf(writeOut);

  const readOut = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  assert.match(readOut, TAG_RE);
  assert.match(readOut, /1:alpha\n2:beta/);
  assert.doesNotMatch(readOut, ANSI_RE);

  const editOut = await applyPatch({ cwd, patch: `${old.header}\nREPLACE 2:\n+BETA` });
  assert.match(editOut, TAG_RE);
  assert.match(editOut, /2:BETA/);
  assert.doesNotMatch(editOut, ANSI_RE);
  const fresh = tagOf(editOut);
  assert.notEqual(fresh.tag, old.tag);
  assert.equal(await readFile(path, "utf8"), "alpha\nBETA\ngamma\n");

  assert.match(
    await applyPatch({ cwd, patch: `${old.header}\nREPLACE 2:\n+SECOND` }),
    /REPLACE 2 → HELD: stale/,
  );
  assert.equal(await readFile(path, "utf8"), "alpha\nBETA\ngamma\n");

  const multiOut = await applyPatch({ cwd, patch: `${fresh.header}\nREPLACE 1:\n+ALPHA\nINSERT AFTER 3:\n+delta` });
  assert.match(multiOut, TAG_RE);
  assert.equal(await readFile(path, "utf8"), "ALPHA\nBETA\ngamma\ndelta\n");

  const raw = (await renderRead({ cwd, path: `${path}:1-2:raw` })).text;
  assert.equal(raw, "ALPHA\nBETA\n");
  assert.doesNotMatch(raw, TAG_RE);

  assert.match(
    await applyPatch({ cwd, patch: `${tagOf(multiOut).header}\nREPLACE 2:\n-BETA` }),
    /'-' rows are not valid/,
  );

  await assert.rejects(
    executeWrite({ cwd, path, content: "oops\n" }),
    /Write refused:[\s\S]*already exists[\s\S]*overwrite:true/,
  );
  assert.equal(await readFile(path, "utf8"), "ALPHA\nBETA\ngamma\ndelta\n");
  const overwriteOut = (await executeWrite({ cwd, path, content: "replacement\n", overwrite: true })).text;
  assert.match(overwriteOut, /Overwrote/);
  assert.match(overwriteOut, TAG_RE);
  assert.equal(await readFile(path, "utf8"), "replacement\n");
});

test("overlapping natural edit operations reject their conflict group before writing", async () => {
  const cwd = await fixture();
  const path = join(cwd, "overlap.txt");
  const header = tagOf((await executeWrite({ cwd, path, content: "one\ntwo\nthree\n" })).text).header;
  assert.match(
    await applyPatch({ cwd, patch: `${header}\nREPLACE 1..2:\n+ONE\n\nREPLACE 2..3:\n+TWO` }),
    /REPLACE 1\.\.2 → REJECTED: [^\n]*conflicts[\s\S]*REPLACE 2\.\.3 → REJECTED: [^\n]*conflicts/,
  );
  assert.equal(await readFile(path, "utf8"), "one\ntwo\nthree\n");
});

test("oh-my-pi path selectors support first lines, from-line-to-EOF, and multi-range", async () => {
  const cwd = await fixture();
  const path = join(cwd, "selectors.txt");
  await writeFile(path, "one\ntwo\nthree\nfour\nfive\n");
  assert.match((await renderRead({ cwd, path: `${path}:1+2` })).text, /1:one\n2:two/);
  assert.match((await renderRead({ cwd, path: `${path}:4-` })).text, /4:four\n5:five/);
  assert.match((await renderRead({ cwd, path: `${path}:1-1,5-5` })).text, /1:one\n…\n5:five/);
});

test("markdown section selectors support compact QMD refs, mixed ranges, and slug collisions", async () => {
  const cwd = await fixture();
  const path = join(cwd, "guide.md");
  await writeFile(path, [
    "# Parent ✨",
    "intro",
    "## Section One",
    "alpha",
    "```",
    "## Fake",
    "```",
    "### Child Header",
    "child",
    "## Repeat",
    "first repeat",
    "## Repeat",
    "second repeat",
    "",
    "Other Title",
    "-----------",
    "setext body",
    "",
  ].join("\n"));

  const section = (await renderRead({ cwd, path: `${path}:parent/section-one#2` })).text;
  assert.match(section, TAG_RE);
  assert.match(section, /3:## Section One\n4:alpha[\s\S]*8:### Child Header\n9:child/);
  assert.match(section, /Within: Parent ✨/);
  assert.doesNotMatch(section, /10:## Repeat/);

  const mixed = (await renderRead({ cwd, path: `${path}:parent/section-one#2,12-,parent/repeat-2#2` })).text;
  assert.match(mixed, /3:## Section One[\s\S]*9:child\n…\n12:## Repeat[\s\S]*17:setext body/);

  const setext = (await renderRead({ cwd, path: `${path}:parent/other-title#2` })).text;
  assert.match(setext, /15:Other Title\n16:-----------\n17:setext body/);

  const ownedRange = (await renderRead({ cwd, path: `${path}:8-9` })).text;
  assert.match(ownedRange, /Within: Parent ✨ > Section One > Child Header/);
  assert.match(ownedRange, /8:### Child Header\n9:child/);

  await assert.rejects(
    renderRead({ cwd, path: `${path}:30-20` }),
    /end must be >= start/,
  );

  await assert.rejects(
    renderRead({ cwd, path: `${path}:parent/section-one` }),
    /not a valid selector|file not found|unsupported selector/,
  );
});

test("bare reads of large docs/source return hashed structural source while directories remain navigation", async () => {
  const cwd = await fixture();
  const md = join(cwd, "README.md");
  const mdLines = ["# Intro", "text", "```", "# Fake Heading", "```", "## Install", ...Array.from({ length: 140 }, (_, i) => `detail ${i}`)];
  await writeFile(md, `${mdLines.join("\n")}\n`);
  const mdSummary = (await renderRead({ cwd, path: md })).text;
  assert.match(mdSummary, TAG_RE);
  assert.match(mdSummary, /Structural source summary/);
  assert.match(mdSummary, /^1:# Intro/m);
  assert.match(mdSummary, /^6:## Install/m);

  const code = join(cwd, "auth.ts");
  const codeLines = [
    "import express from 'express'",
    "",
    "export function handleAuth(req, res) {",
    "  return req.user",
    "}",
    "",
    ...Array.from({ length: 140 }, (_, i) => `// filler ${i}`),
  ];
  await writeFile(code, `${codeLines.join("\n")}\n`);
  const codeSummary = (await renderRead({ cwd, path: code })).text;
  assert.match(codeSummary, TAG_RE);
  assert.match(codeSummary, /Structural source summary/);
  assert.match(codeSummary, /^3:export function handleAuth/m);
  assert.match(codeSummary, /^4:  return req\.user/m);

  // The bare structural read already displayed the function body, so edit it
  // directly under the summary hash instead of issuing a second range read.
  const summaryTag = tagOf(codeSummary);
  await applyPatch({ cwd, patch: `${summaryTag.header}\nREPLACE 4:\n+  return req.account` });
  assert.match(await readFile(code, "utf8"), /return req\.account/);

  const dir = join(cwd, "src");
  await mkdir(dir);
  await writeFile(join(dir, "index.ts"), "export const value = 1\n");
  await assert.rejects(
    () => renderRead({ cwd, path: dir }),
    /is a directory\. Use ls for directory listing\./,
  );
});

test("representative smart summary matrix covers code docs config and directory workflows", async () => {
  const cwd = await fixture();
  const filler = (prefix, count = 135) => Array.from({ length: count }, (_, i) => `${prefix} ${i}`);
  const cases = [
    {
      label: "TS/JSX",
      file: "component.tsx",
      content: ["import React from 'react'", "interface Props { name: string }", "export function Widget(props: Props) {", "  return <div>{props.name}</div>", "}", ...filler("// filler")].join("\n") + "\n",
      selector: "3-5",
      patch: "REPLACE 4:\n+  return <span>{props.name}</span>",
      verify: /<span>/,
    },
    {
      label: "Python",
      file: "worker.py",
      content: ["import os", "import sys as system", "from pathlib import Path", "class Worker:", "    def run(self, value):", "        return value", "def helper(name):", "    return name", ...filler("# filler")].join("\n") + "\n",
      selector: "4-8",
      patch: "REPLACE 6:\n+        return str(value)",
      verify: /str\(value\)/,
    },
    {
      label: "Go",
      file: "server.go",
      content: ["package main", "", "import (", "  \"fmt\"", "  alias \"net/http\"", ")", "", "type Server struct {", "  Name string", "}", "", "func (s *Server) Serve(port int) {", "  fmt.Println(port)", "}", ...filler("// filler")].join("\n") + "\n",
      selector: "12-14",
      patch: "REPLACE 13:\n+  fmt.Println(\"port\", port)",
      verify: /"port"/,
    },
    {
      label: "Rust",
      file: "lib.rs",
      content: ["use std::fmt;", "pub struct Worker {", "  name: String,", "}", "impl Worker {", "  pub fn run(&self) -> String {", "    self.name.clone()", "  }", "}", ...filler("// filler")].join("\n") + "\n",
      selector: "5-9",
      patch: "REPLACE 7:\n+    format!(\"{}\", self.name)",
      verify: /format!\(/,
    },
    {
      label: "Kotlin",
      file: "Worker.kt",
      content: ["package demo", "", "import kotlin.collections.List", "", "object Registry {", "  fun load(name: String): String {", "    return name", "  }", "}", "", "class Worker {", "  fun run(value: String): String {", "    return value", "  }", "}", "", "fun topLevel(flag: Boolean): Boolean {", "  return flag", "}", ...filler("// filler")].join("\n") + "\n",
      selector: "17-19",
      patch: "REPLACE 18:\n+  return !flag",
      verify: /return !flag/,
    },
    {
      label: "Markdown",
      file: "GUIDE.md",
      content: ["# Intro", "", "```", "# Not a heading", "```", "## Install", "details", "## Usage", ...filler("paragraph")].join("\n") + "\n",
      selector: "6-7",
      patch: "REPLACE 7:\n+installation details",
      verify: /installation details/,
    },
    {
      label: "YAML",
      file: "config.yaml",
      content: ["server:", "  host: localhost", "  port: 8080", "database:", "  url: postgres://localhost", "  pool:", "    max: 10", "features:", "  auth: true", ...filler("# filler")].join("\n") + "\n",
      selector: "1-3",
      patch: "REPLACE 2:\n+  host: 127.0.0.1",
      verify: /127\.0\.0\.1/,
    },
    {
      label: "TOML",
      file: "settings.toml",
      content: ["[server]", "host = \"localhost\"", "port = 8080", "", "[database.pool]", "max = 10", ...filler("# filler")].join("\n") + "\n",
      selector: "1-3",
      patch: "REPLACE 2:\n+host = \"127.0.0.1\"",
      verify: /127\.0\.0\.1/,
    },
    {
      label: "JSON",
      file: "package.json",
      content: JSON.stringify({ scripts: { test: "node --test" }, dependencies: { react: "latest" }, private: true, items: Array.from({ length: 130 }, (_, i) => i) }, null, 2) + "\n",
      selector: "2-4",
      patch: "REPLACE 3:\n+    \"test\": \"node --test --watch=false\"",
      verify: /watch=false/,
    },
  ];

  for (const item of cases) {
    const filePath = join(cwd, item.file);
    await writeFile(filePath, item.content);
    const summary = (await renderRead({ cwd, path: filePath })).text;
    if (/smart read unavailable/.test(summary)) {
      assert.match(summary, /Native smart-read is required/, `${item.label} should fail closed when native smart-read is unavailable`);
      assert.doesNotMatch(summary, TAG_RE);
    } else {
      assertNavigationSummary(summary, item.label);
    }

    const exact = (await renderRead({ cwd, path: `${filePath}:${item.selector}` })).text;
    assert.match(exact, TAG_RE, `${item.label} exact selector should mint a hash`);
    const header = tagOf(exact).header;
    await applyPatch({ cwd, patch: `${header}\n${item.patch}` });
    assert.match(await readFile(filePath, "utf8"), item.verify, `${item.label} exact-read edit path failed`);
  }

  const dir = join(cwd, "overview");
  await mkdir(dir);
  await writeFile(join(dir, "index.ts"), "export const value = 1\n");
  await writeFile(join(dir, "README.md"), "# Overview\n");
  await assert.rejects(
    () => renderRead({ cwd, path: dir }),
    /is a directory\. Use ls for directory listing\./,
  );
  const childExact = (await renderRead({ cwd, path: `${join(dir, "index.ts")}:1-1` })).text;
  assert.match(childExact, TAG_RE);
});

test("native smart-read provider preserves editable structural source rows", async () => {
  const cwd = await fixture();
  const source = join(cwd, "native-large.ts");
  const lines = [
    "import express from 'express'",
    "import fs from 'node:fs'",
    "import { EventEmitter } from 'node:events'",
    "",
    "interface Props { name: string }",
    "export function Widget(props: Props) {",
    "  return props.name",
    "}",
    "export class Service {",
    "  run(value: string) {",
    "    return value",
    "  }",
    "}",
    ...Array.from({ length: 2400 }, (_, i) => `// filler ${i}`),
  ];
  await writeFile(source, `${lines.join("\n")}\n`);

  const calls = [];
  const provider = createPiNavSmartSummaryProvider({
    callNative: async request => {
      calls.push(request);
      return nativeReadOutput({
        outlineEntries: [
          { start: 1, end: 3, label: "imports: express, node:fs, node:events", kind: "import" },
          { start: 5, end: 5, label: "interface Props", kind: "interface" },
          { start: 6, end: 8, label: "fn Widget(props: Props)", kind: "function" },
          { start: 9, end: 13, label: "class Service", kind: "class" },
          { start: 10, end: 12, label: "fn run(value: string)", kind: "method" },
        ],
        completeness: { complete: true, returned: lines.length, total: lines.length },
      });
    },
  });

  const summary = await renderSmartSummary({ cwd, absolutePath: source, displayPath: source, normalized: `${lines.join("\n")}\n`, lines, kind: "file", sizeBytes: 48_000 }, {
    providers: [provider, localSourceHeuristicProvider],
  });

  assert.ok(summary, "expected native smart-read summary");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].operation, "pi_nav_read");
  assert.equal(calls[0].args.mode, "auto");
  assert.match(calls[0].root, /pi-nav-v3-core-/);
  assert.match(summary, /Structural source summary/);
  assert.match(summary, /1:import express/);
  assert.match(summary, /6:export function Widget/);
  assert.match(summary, /9:export class Service/);
  assert.match(summary, /read all needed distant regions at once with .*native-large\.ts:\d+\.\.\d+/);
  assert.doesNotMatch(summary, TAG_RE, "renderSmartSummary returns the body; renderRead owns the file hash header");
  assert.doesNotMatch(summary, LEGACY_OR_BACKEND_RE);

  const exact = (await renderRead({ cwd, path: `${source}:6-8` })).text;
  const exactTag = tagOf(exact);
  await applyPatch({ cwd, patch: `${exactTag.header}\nREPLACE 7:\n+  return props.name.toUpperCase()` });
  assert.match(await readFile(source, "utf8"), /toUpperCase/);
});

test("native smart-read entry caps keep grouped follow-up guidance", async () => {
  const cwd = await fixture();
  const source = join(cwd, "many-functions.ts");
  const lines = Array.from({ length: 140 }, (_, i) => `export function f${i + 1}() { return ${i + 1} }`);
  await writeFile(source, `${lines.join("\n")}\n`);

  const provider = createPiNavSmartSummaryProvider({
    callNative: async () => nativeReadOutput({
      outlineEntries: lines.map((_, i) => ({ start: i + 1, end: i + 1, label: `fn f${i + 1}()`, kind: "function" })),
      completeness: { complete: true, returned: lines.length, total: lines.length },
    }),
  });

  const summary = await renderSmartSummary({ cwd, absolutePath: source, displayPath: source, normalized: `${lines.join("\n")}\n`, lines, kind: "file", sizeBytes: 48_000 }, { providers: [provider] });

  assert.ok(summary, "expected native smart-read summary");
  assert.match(summary, /120:export function f120/);
  assert.doesNotMatch(summary, /121:export function f121/);
  assert.match(summary, /Structural outline was capped/);
  assert.match(summary, /read all needed distant regions at once with .*:\d+\.\.\d+/);
});

test("native smart-read typed metadata rejects invalid ranges and uses bounded local structural fallback", async () => {
  const cwd = await fixture();
  const source = join(cwd, "native-unavailable.ts");
  const lines = ["export function target() {", "  return 1", "}", ...Array.from({ length: 2400 }, (_, i) => `// filler ${i}`)];
  await writeFile(source, `${lines.join("\n")}\n`);
  const input = { cwd, absolutePath: source, displayPath: source, kind: "file", lines, text: `${lines.join("\n")}\n`, sizeBytes: 48_000, extension: ".ts" };

  assert.equal(summaryFromNative({ files: [{ outlineEntries: [], completeness: { complete: true, total: lines.length } }] }, input), null);
  assert.equal(summaryFromNative({ files: [{ outlineEntries: [{ start: 9999, end: 10000, label: "nope", kind: "function" }], completeness: { complete: true, total: lines.length } }] }, input), null);
  const lineCountMismatch = summaryFromNative({ files: [{ totalLines: 444, outlineEntries: [{ start: 400, end: 410, label: "late function", kind: "function" }], completeness: { complete: true, total: 43 } }] }, { ...input, lines: Array.from({ length: 444 }, (_, index) => `// ${index + 1}`) });
  assert.equal(lineCountMismatch?.entries[0]?.start, 400, "outline-entry totals must not be treated as source-line totals");

  const fullProvider = createPiNavSmartSummaryProvider({ callNative: async () => nativeReadOutput({ outlineEntries: [], completeness: { complete: true, total: lines.length } }) });
  const invalidProvider = createPiNavSmartSummaryProvider({ callNative: async () => nativeReadOutput({ outlineEntries: [{ start: 9999, end: 10000, label: "nope", kind: "function" }], completeness: { complete: true, total: lines.length } }) });

  for (const provider of [fullProvider, invalidProvider]) {
    const result = await renderSmartSummary({ cwd, absolutePath: source, displayPath: source, normalized: `${lines.join("\n")}\n`, lines, kind: "file", sizeBytes: 48_000 }, {
      providers: [provider, localSourceHeuristicProvider],
      timeoutMs: 5,
    });
    assert.match(result ?? "", /Structural source summary/);
    assert.match(result ?? "", /1:export function target\(\)/);
    assert.match(result ?? "", /read all needed distant regions at once/);
    assert.doesNotMatch(result ?? "", TAG_RE, "renderSmartSummary returns the body; renderRead owns the hash header");
  }
});

test("native smart-read is tried whenever smart summary is invoked for supported files", async () => {
  const cwd = await fixture();
  const source = join(cwd, "small-supported.ts");
  const lines = ["export function target() {", "  return 1", "}"];
  await writeFile(source, `${lines.join("\n")}\n`);
  let called = false;
  const provider = createPiNavSmartSummaryProvider({ callNative: async () => { called = true; return nativeReadOutput({ outlineEntries: [{ start: 1, end: 3, label: "fn target()", kind: "function" }], completeness: { complete: true, total: lines.length } }); } });

  const summary = await renderSmartSummary({ cwd, absolutePath: source, displayPath: source, normalized: `${lines.join("\n")}\n`, lines, kind: "file", sizeBytes: 80 }, { providers: [provider, localSourceHeuristicProvider] });

  assert.equal(called, true);
  assert.match(summary ?? "", /1:export function target\(\)/);
});

test("smart summary providers degrade to local fallback and normalize public output", async () => {
  const cwd = await fixture();
  const source = join(cwd, "fallback.ts");
  const lines = ["export function target() {", "  return 1", "}", ...Array.from({ length: 130 }, (_, i) => `// filler ${i}`)];
  await writeFile(source, `${lines.join("\n")}\n`);

  const unavailable = { name: "hidden-unavailable", priority: 1, canHandle: () => true, summarize: async () => null };
  const timeout = { name: "hidden-timeout", priority: 2, canHandle: () => true, summarize: async () => new Promise(() => {}) };
  const invalidRanges = { name: "hidden-invalid", priority: 3, canHandle: () => true, summarize: async () => ({ title: "backend provider outline", entries: [{ start: 9999, end: 10000, label: "target" }], totalLines: lines.length }) };

  const fallback = await renderSmartSummary({ cwd, absolutePath: source, displayPath: source, normalized: `${lines.join("\n")}\n`, lines, kind: "file" }, {
    providers: [unavailable, timeout, invalidRanges, localSourceHeuristicProvider],
    timeoutMs: 5,
  });
  assert.ok(fallback, "expected local fallback summary");
  assert.match(fallback, /Structural source summary/);
  assert.match(fallback, /1:export function target\(\)/);
  assert.match(fallback, /read all needed distant regions at once with .*fallback\.ts:\d+\.\.\d+/);
  assert.doesNotMatch(fallback, TAG_RE, "renderSmartSummary returns the body; renderRead owns the hash header");
  assert.doesNotMatch(fallback, LEGACY_OR_BACKEND_RE);

  const leakyValid = { name: "hidden-leaky", priority: 1, canHandle: () => true, summarize: async () => ({ title: "Tilth provider outline", entries: [{ start: 1, end: 3, label: "backend provider target" }], totalLines: lines.length }) };
  const normalized = await renderSmartSummary({ cwd, absolutePath: source, displayPath: source, normalized: `${lines.join("\n")}\n`, lines, kind: "file" }, {
    providers: [leakyValid],
    timeoutMs: 5,
  });
  assert.ok(normalized, "expected valid provider output to normalize");
  assert.match(normalized, /Structural source summary/);
  assert.doesNotMatch(normalized, LEGACY_OR_BACKEND_RE);
  assert.match(normalized, /read all needed distant regions at once with .*fallback\.ts:\d+\.\.\d+/);
});

test("diff TUI preserves typed omissions and patch truncation", () => {
  setDensityLevel("extended");
  const incomplete = {
    content: [{ type: "text", text: "# Diff: many files" }],
    details: {
      envelope: { status: "warning", summary: "partial" },
      native: { data: { files: [{ path: "src/a.ts", change: "modified" }], symbols: [] }, completeness: { complete: false, returned: 1, total: 80, omitted: 79, unit: "files", reason: "budget" } },
    },
  };
  const typed = stripAnsi(renderDiffResult(incomplete, { expanded: false }, {}, { args: { view: "structure" } }).render(160).join("\n"));
  assert.match(typed, /80 files/);
  assert.match(typed, /79 files omitted \(budget\)/);

  const patch = { content: [{ type: "text", text: "diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n[Output truncated at 100 chars; rerun narrower.]" }], details: { envelope: { status: "warning" } } };
  const rendered = stripAnsi(renderDiffResult(patch, { expanded: false }, {}, { args: { view: "patch" } }).render(160).join("\n"));
  assert.match(rendered, /output truncated; narrow scope or raise budget/);
  assert.match(rendered, /◐/);
});

test("diff TUI uses typed prepared impact rows instead of noisy prose", () => {
  const result = {
    content: [{ type: "text", text: "noisy backend prose that should not drive the preview" }],
    details: { envelope: { status: "success" }, prepared: { impact: { impacted_nodes: [{ name: "caller", file_path: "src/caller.ts" }] } } },
  };
  const rendered = stripAnsi(renderDiffResult(result, { expanded: false }, {}, { args: { view: "impact" } }).render(160).join("\n"));
  assert.match(rendered, /caller · src\/caller\.ts/);
  assert.doesNotMatch(rendered, /noisy backend prose/);
});

test("no-state fallback renders classic framed card (≥2 lines with footer)", () => {
  setDensityLevel("normal");
  const theme = { fg: (_s, t) => `\x1b[38;5;45m${t}\x1b[0m`, bold: (t) => t };
  const plain = stripAnsi(renderGrepResult({
    content: [{ type: "text", text: "native matches output" }],
    details: { envelope: { status: "success", artifacts: [] }, native: { completeness: { returned: 1 }, data: { mode: "matches", resolved: {}, groups: [], sourceRows: [], targets: [], coverage: { occurrences: 0 } } } },
  }, { expanded: false }, theme, {}).render(100).join("\n"));
  assert.match(plain, /╰──/);
});

test("ultra edit line carries hash when informative", () => {
  setDensityLevel("ultra");
  const theme = { fg: (_s, t) => t, bold: (t) => t };
  const ctx = { state: {} };
  const args = { input: "[src/a.ts#ABCD1234]\nREPLACE 1:\n+new" };
  const call = renderEditCall(args, theme, ctx);
  const text = "[src/a.ts#ABCD1234]\nEdited src/a.ts: 1 hunk, first changed line 1.\n\nDiff: first changed region only.\n-1:old\n+1:new";
  renderEditResult({ content: [{ type: "text", text }] }, { expanded: false }, theme, ctx);
  const line = stripAnsi(call.render(120)[0]);
  assert.match(line, /edit/);
  assert.match(line, /ABCD1234|hash/i);
  assert.match(line, /✓|…|◐|⚠|✗/);
});

// Hook one real call/result pair, then exercise the retained mounted component.
// No result re-extraction is allowed to rescue a row discarded at hook time.
function mountedPreview(call, resultRenderer, result, args = {}) {
  setDensityLevel("condensed");
  const context = { state: {}, args, width: 160, cwd: "/fixture" };
  const theme = { fg: (_style, text) => `\x1b[36m${text}\x1b[0m`, bold: text => `\x1b[1m${text}\x1b[0m` };
  const card = call(args, theme, context);
  resultRenderer(result, {}, theme, context);
  return (density, width = 160) => {
    setDensityLevel(density);
    const lines = card.render(width).map(stripAnsi);
    const budget = { ultra: 1, condensed: 8, normal: 30, extended: 120 }[density];
    assert.ok(lines.length <= budget, `${density}: ${lines.length} > ${budget}`);
    assert.ok(lines.every(line => testDisplayWidth(line) <= width));
    assert.ok(lines.slice(1, -1).every(line => !/UI truncated|UI \d+-line|more .* hidden|Ctrl\+U/.test(line)), lines.join("\n"));
    return lines;
  };
}

test("Find retains typed paths for mounted cycling with footer-only UI omissions", () => {
  const entries = Array.from({ length: 45 }, (_, index) => ({ path: `src/path-${index + 1}.ts`, kind: "file", tokenEstimate: 100 + index, matchedPatterns: ["*.ts", "src/*"] }));
  const result = { content: [{ type: "text", text: "path results" }], details: { envelope: { status: "success" }, native: { data: { entries, patterns: [{ input: "*.ts" }, { input: "src/*" }, { input: "*.missing" }] }, completeness: { returned: entries.length, complete: true } } } };
  const draw = mountedPreview(renderFindCall, renderFindResult, result, { patterns: ["*.ts", "src/*", "*.missing"] });
  for (const density of ["condensed", "normal"]) {
    const lines = draw(density);
    assert.equal(lines.length, density === "condensed" ? 8 : 30);
    assert.match(lines.at(-1), /…/);
    assert.doesNotMatch(lines.join("\n"), /path-45\.ts/);
  }
  const extended = draw("extended").join("\n");
  assert.match(extended, /path-45\.ts.*~144 tokens.*\*\.ts, src\/\*/);
  assert.match(extended, /\*\.missing \(0\)/);
  assert.doesNotMatch(draw("extended").at(-1), /UI .*limit|Ctrl\+U/);
  assert.deepEqual(draw("condensed"), draw("condensed"), "cached repeat is stable");
});

test("Matches retains nearest context, complete outlines and source group identities", () => {
  const path = "src/context.ts";
  const result = { content: [{ type: "text", text: "match rows" }], details: { envelope: { status: "success", artifacts: ["[src/context.ts#ABCD1234]"] }, native: {
    completeness: { returned: 1, complete: false, reason: "budget" }, data: {
      mode: "matches", resolved: { syntax: "literal", contextLines: 20 },
      groups: [{ path, owner: { kind: "function", name: "target", start: 1, end: 41 }, matches: [{ line: 21, text: "needle-21" }],
        outline: Array.from({ length: 35 }, (_, index) => ({ kind: "function", name: `outline-${index + 1}`, start: index + 1, end: index + 1, selected: index === 20 })) }],
      sourceRows: Array.from({ length: 41 }, (_, index) => ({ path, line: index + 1, text: index === 20 ? "needle-21" : `context-${index + 1}` })),
      coverage: { occurrences: 1, complete: false }, cursor: "retained-next",
    },
  } } };
  const draw = mountedPreview(renderGrepCall, renderGrepResult, result, { pattern: "needle", syntax: "literal", contextLines: 20 });
  const condensed = draw("condensed").join("\n");
  assert.match(condensed, /src\/context\.ts:1-41 \[function target\]/);
  assert.match(condensed, /21 │ needle-21/);
  assert.doesNotMatch(condensed, /1 ┆ context-1\b/);
  const normal = draw("normal").join("\n");
  assert.match(normal, /20 ┆ context-20/);
  assert.match(normal, /22 ┆ context-22/);
  assert.ok(normal.indexOf("20 ┆") < normal.indexOf("21 │") && normal.indexOf("21 │") < normal.indexOf("22 ┆"));
  const extended = draw("extended").join("\n");
  assert.match(extended, /41 ┆ context-41/);
  assert.match(extended, /outline-35/);
  assert.match(extended, /\[src\/context\.ts#ABCD1234\] lines 1-41/);
  assert.match(extended, /incomplete: budget/);
  assert.match(extended, /More matches:.*retained-next/);
});

test("Matches retains later groups and never drops their owner headings", () => {
  const groups = Array.from({ length: 36 }, (_, index) => ({ path: `src/group-${index + 1}.ts`, owner: { kind: "function", name: `owner-${index + 1}`, start: 1, end: 2 }, matches: [{ line: 1, text: `match-${index + 1}` }], outline: [] }));
  const result = { content: [{ type: "text", text: "groups" }], details: { envelope: { status: "success" }, native: { data: { mode: "matches", resolved: { syntax: "literal" }, groups, sourceRows: [], coverage: { occurrences: 36 } } } } };
  const draw = mountedPreview(renderGrepCall, renderGrepResult, result, { pattern: "match", syntax: "literal" });
  assert.doesNotMatch(draw("normal").join("\n"), /match-36/);
  const extended = draw("extended").join("\n");
  for (let index = 1; index <= 36; index++) {
    assert.match(extended, new RegExp(`group-${index}\\.ts:1-2 \\[function owner-${index}\\]`));
    assert.match(extended, new RegExp(`1 │ match-${index}\\b`));
  }
});

test("Docs Search retains later typed sections, long snippets and optional detail without rehook", () => {
  const items = Array.from({ length: 35 }, (_, index) => ({ rank: index + 1, label: `Section ${index + 1}`, readSelector: `docs/guide.md::section-${index + 1}#2`, snippet: `snippet-${index + 1}`, authorityRole: "current_authority", startLine: index + 1, endLine: index + 2, finalScore: 0.7, retrievalScore: 0.6, titlePrior: 0.1, authorityPrior: 0 }));
  const result = { content: [{ type: "text", text: "docs result" }], details: { envelope: { status: "success" }, presentation: {
    kind: "docs-search", status: "success", ranking: { mode: "lexical" }, items,
    candidateWindow: { saturated: true, returned: 35, limit: 35 },
    omissions: { count: 2, paths: [{ path: "docs/old.md", reason: "selector_not_current" }, { path: "docs/gone.md", reason: "deleted" }] },
    diagnostics: ["producer detail"], pageWindows: [{ path: "results", page: 1, total_pages: 2, returned_count: 35, total_count: 70, complete: false, next_page: 2, omitted_after: 35 }],
  } } };
  const draw = mountedPreview(renderDocsSearchCall, renderDocsSearchResult, result, { query: "sections" });
  for (const density of ["condensed", "normal"]) {
    const lines = draw(density);
    assert.match(lines.at(-1), /…/);
    assert.doesNotMatch(lines.join("\n"), /Section 35/);
  }
  const extended = draw("extended").join("\n");
  assert.match(extended, /35\. Section 35 · current authority/);
  assert.match(extended, /read docs\/guide\.md::section-35#2 · L35-36/);
  assert.match(extended, /snippet-35/);
  assert.match(extended, /additional candidates omitted before paging/);
  assert.match(extended, /Selector omissions: 2/);
  assert.match(extended, /docs\/gone\.md · deleted/);
  assert.match(extended, /Page 1\/2 · 35\/70 shown · next 2/);
  assert.match(draw("extended").at(-1), /120-line limit/);
  assert.doesNotMatch(draw("extended").at(-1), /Ctrl\+U/);

  // A small result lets every formerly extended-only detail surface. Width
  // exceeds the old snippet cap so horizontal clipping cannot mask its loss.
  const detail = structuredClone(result);
  detail.details.presentation.items = [{ ...items[0], snippet: `${"x".repeat(450)} tail-evidence`, explain: { lexical: 0.7 } }];
  detail.details.presentation.privacy = "local only";
  detail.details.presentation.health = { totalDocs: 10, needsEmbedding: 2 };
  detail.details.presentation.answerability = { status: "answer_bearing", answer_bearing_count: 1, weak_lead_count: 0 };
  detail.details.presentation.diagnostics = Array.from({ length: 10 }, (_, index) => `diagnostic-${index + 1}`);
  const detailsDraw = mountedPreview(renderDocsSearchCall, renderDocsSearchResult, detail, { query: "detail" });
  const complete = detailsDraw("extended", 600).join("\n");
  assert.match(complete, /tail-evidence/);
  assert.match(complete, /Privacy: local only/);
  assert.match(complete, /Index coverage: 8\/10/);
  assert.match(complete, /Answerability: 1 answer-bearing/);
  assert.match(complete, /diagnostic-10/);
  assert.match(complete, /#1 Retrieval score/);
});

test("Diff retains changed/context symbols and fallback files on one mounted card", () => {
  const symbols = Array.from({ length: 45 }, (_, index) => ({ name: `symbol-${index + 1}`, change: index < 35 ? "modified" : "unchanged", location: { path: "src/diff.ts", start: index + 1, end: index + 1 } }));
  const files = Array.from({ length: 45 }, (_, index) => ({ path: `src/diff-${index + 1}.ts`, change: "modified" }));
  const result = { content: [{ type: "text", text: "typed diff" }], details: { envelope: { status: "success" }, native: { data: { symbols, files }, completeness: { total: 50, returned: 45, complete: false, omitted: 5, unit: "files", reason: "budget" } } } };
  const draw = mountedPreview(renderDiffCall, renderDiffResult, result, { view: "summary" });
  assert.doesNotMatch(draw("normal").join("\n"), /symbol-45/);
  const extended = draw("extended").join("\n");
  assert.match(extended, /modified · src\/diff\.ts:35-35 · symbol-35/);
  assert.match(extended, /unchanged · src\/diff\.ts:45-45 · symbol-45/);
  assert.match(extended, /5 files omitted \(budget\)/);
  const fallback = structuredClone(result); fallback.details.native.data.symbols = [];
  const fileDraw = mountedPreview(renderDiffCall, renderDiffResult, fallback, { view: "structure" });
  assert.doesNotMatch(fileDraw("normal").join("\n"), /diff-45\.ts/);
  assert.match(fileDraw("extended").join("\n"), /src\/diff-45\.ts/);
});

test("prepared Diff retains impact and both review streams beyond every old cap", () => {
  const impacted_nodes = Array.from({ length: 40 }, (_, index) => ({ name: `caller-${index + 1}`, file_path: `src/caller-${index + 1}.ts` }));
  for (const view of ["impact", "review"]) {
    const prepared = view === "impact" ? { impact: { impacted_nodes } } : { detect: { review: { changed_functions: impacted_nodes } }, context: { review_context: { review_priorities: [{ name: "review-tail", path: "src/tail.ts" }] } } };
    const result = { content: [{ type: "text", text: "unused prose" }], details: { envelope: { status: "success" }, prepared } };
    const draw = mountedPreview(renderDiffCall, renderDiffResult, result, { view });
    assert.doesNotMatch(draw("normal").join("\n"), /caller-40/);
    assert.match(draw("extended").join("\n"), /caller-40 · src\/caller-40\.ts/);
    if (view === "review") assert.match(draw("extended").join("\n"), /review-tail · src\/tail\.ts/);
  }
});

function mutationUiFile(path, effect = "landed", changes = [{ status: "accepted", application: "applied", operationLine: 1 }]) {
  return { path, operation: "edit", effect, status: effect === "landed" ? "landed" : "failed", changes,
    confirmation: { snapshot: effect === "landed" ? "recorded" : "not-requested", syntax: "not-requested", lsp: "not-requested", refresh: "not-requested", presentation: "recorded" },
    ...(effect === "landed" ? { hash: "12345678", delta: { comparison: "complete", added: 5, removed: 0, groups: [{ oldStart: 1, newStart: 1, oldRows: [], newRows: ["alpha", "bravo", "charlie", "delta", "echo"] }], writtenBasis: "operation/final-content", writtenRows: ["alpha", "bravo", "charlie", "delta", "echo"].map((text, index) => ({ line: index + 1, text })), writtenTotal: 5 } } : {}),
  };
}

test("mutation footer protects mixed physical state at 56/88/120 without inventing net totals", () => {
  // Source-achievable DTO shapes, not filesystem fault injection.
  const result = { content: [{ type: "text", text: "mixed outcome" }], details: { schemaVersion: 1, status: "partial", files: [
    mutationUiFile("a.ts"),
    mutationUiFile("b.ts", "restored-after-failure", [{ status: "accepted", application: "prepared-only", operationLine: 8 }]),
    mutationUiFile("c.ts", "final-state-unconfirmed", [{ status: "accepted", application: "unconfirmed", operationLine: 13 }]),
  ] } };
  const draw = mountedPreview(renderEditCall, renderEditResult, result, { input: "" });
  for (const width of [56, 88, 120]) {
    const lines = draw("condensed", width);
    assert.equal(lines.length, 8);
    const footer = lines.at(-1);
    assert.match(footer, /1 file unconfirmed/);
    assert.match(footer, /1 file failed/);
    assert.doesNotMatch(footer, /\+5|\+\d+ -\d+/);
    assert.match(footer, /…/);
    if (width >= 88) assert.match(footer, /1 change not applied/);
  }
  assert.match(draw("ultra", 56)[0], /1 file unconfirmed/);
  assert.match(draw("extended").join("\n"), /restored after failure; change not applied/);
  assert.match(draw("extended").join("\n"), /final state unconfirmed/);
});

test("mutation critical summary preserves exact unknown count with cancelled/rejected/held counts", () => {
  const result = { content: [{ type: "text", text: "mixed outcome" }], details: { schemaVersion: 1, status: "partial", files: [
    mutationUiFile("a.ts"), mutationUiFile("unknown.ts", "final-state-unconfirmed", [{ status: "accepted", application: "unconfirmed", operationLine: 1 }]),
    mutationUiFile("failed.ts", "not-landed", [{ status: "rejected", application: "rejected", operationLine: 2, reason: "invalid" }]),
    { ...mutationUiFile("cancelled.ts", "unchanged-at-preparation", [{ status: "held", application: "held", operationLine: 3, reason: "stale" }]), status: "cancelled" },
  ] } };
  const draw = mountedPreview(renderEditCall, renderEditResult, result, { input: "" });
  assert.match(draw("condensed", 56).at(-1), /1 file unconfirmed/);
  assert.match(draw("ultra", 56)[0], /1 file unconfirmed/);
  const wide = draw("extended", 220);
  const footer = wide.at(-1);
  for (const expected of [/1 file unconfirmed/, /1 file failed/, /1 file cancelled/, /1 change rejected/, /1 change held/]) assert.match(footer, expected);
  assert.doesNotMatch(footer, /\+\d+ -\d+/);
  assert.match(wide.join("\n"), /cancelled/);
  assert.match(wide.join("\n"), /rejected invalid/);
  assert.match(wide.join("\n"), /held stale/);
});

test("mutation footer skips oversized optional paths but retains authority and short metrics", () => {
  const file = mutationUiFile(`src/${"long-optional-path/".repeat(30)}result.ts`);
  file.confirmation.snapshot = "unconfirmed";
  const result = { content: [{ type: "text", text: "written rows" }], details: { schemaVersion: 1, status: "success", files: [file] } };
  const draw = mountedPreview(renderWriteCall, renderWriteResult, result, { path: file.path, content: "alpha" });
  const footer = draw("extended", 88).at(-1);
  assert.match(footer, /rows unconfirmed/);
  assert.match(footer, /hash 12345678/);
  assert.match(footer, /\+5 -0 lines/);
  assert.doesNotMatch(footer, /long-optional-path/);
});

test("ordinary errors and legacy hash receipts survive mounted density cycling", () => {
  const error = { isError: true, content: [{ type: "text", text: "find failed: permission denied" }] };
  const errorDraw = mountedPreview(renderFindCall, renderFindResult, error, { patterns: ["*.ts"] });
  for (const density of ["condensed", "normal", "extended"]) {
    assert.match(errorDraw(density).join("\n"), /permission denied/);
    assert.match(errorDraw(density).at(-1), /path search failed/);
  }
  const legacy = { content: [{ type: "text", text: "[src/legacy.ts#ABCD1234]\nEdited src/legacy.ts: first changed line 1.\n\n1:old receipt" }] };
  const legacyDraw = mountedPreview(renderEditCall, renderEditResult, legacy, { input: "" });
  for (const density of ["condensed", "normal", "extended"]) {
    const lines = legacyDraw(density);
    assert.match(lines.at(-1), /hash ABCD1234 \(legacy\)/);
    assert.doesNotMatch(lines.at(-1), /\+\d+ -\d+/);
  }
});

function matchesPageFixture(blocks, contextLines) {
  const path = "src/matches.ts";
  const groups = blocks.map(block => ({ path, owner: block.owner, outline: block.outline ?? [], matches: block.delivered.filter(row => row.matched).map(row => ({ path, line: row.line, text: row.text, textClipped: Boolean(row.clipped), spans: [{ startByte: 0, endByte: 6 }], role: "use", owner: block.owner, outline: block.outline ?? [], enrichment: "parsed" })) }));
  const sourceRows = blocks.flatMap(block => block.delivered.filter(row => !row.clipped).map(row => ({ path, line: row.line, text: row.text, visibility: "visible_complete", transformation: "verbatim" })));
  const clipped = blocks.flatMap(block => block.delivered).filter(row => row.clipped).length;
  const text = blocks.map((block, index) => {
    const header = groups[index].outline.length ? `### ${path} · ${groups[index].matches.length} matches`
      : `### ${path}:${block.owner.start}-${block.owner.end} [${block.owner.kind} ${block.owner.name} · ${groups[index].matches.length} matches]`;
    const outline = groups[index].outline.map(item => `[${item.start}-${item.end}]: ${item.kind} ${item.name}`).join("\n");
    return `${header}\n${outline}\n${block.delivered.map(row => `${row.line}${row.matched ? ":" : "-"} ${row.text}`).join("\n")}\n`;
  }).join("\n");
  const count = groups.reduce((sum, group) => sum + group.matches.length, 0);
  const tier = contextLines ?? 2;
  return { content: [{ type: "text", text }], details: { envelope: { status: "success", artifacts: [`[${path}#ABCD1234]`] }, native: { schemaVersion: 1, operation: "pi_nav_search", diagnostics: [], completeness: { returned: count, total: count, complete: true }, data: {
    mode: "matches", groups, sourceRows, filter: [], targets: [], exceptions: [], cursor: null, executionDiagnostics: [],
    resolved: { pattern: "needle", syntax: "literal", case: "smart", effectiveCase: "sensitive", contextLines, contextMode: contextLines === null ? "auto" : "explicit", contextDefaultTier: tier, contextWindows: { c2: tier === 2 ? blocks.length : 0, c1: tier === 1 ? blocks.length : 0, c0: tier === 0 ? blocks.length : 0 } },
    coverage: { complete: true, occurrences: count, groups: groups.length, returnedGroups: groups.length, pageStartGroup: 0, pageStartMatch: 0, nextMatch: 0, more: false, clippedSourceLines: clipped, omittedExceptions: 0 },
  } } } };
}

test("Matches auto context retains delivered useful rows under their true same-path owners", () => {
  const result = matchesPageFixture([
    { owner: { kind: "function", name: "alpha", start: 1, end: 90 }, delivered: [10, 40, 50, 60, 80].map(line => ({ line, text: `${line === 50 ? "needle " : ""}alpha-${line}`, matched: line === 50 })) },
    { owner: { kind: "function", name: "beta", start: 91, end: 180 }, delivered: [100, 120, 130, 140, 160].map(line => ({ line, text: `${line === 130 ? "needle " : ""}beta-${line}`, matched: line === 130 })) },
  ], null);
  const draw = mountedPreview(renderGrepCall, renderGrepResult, result, { pattern: "needle", syntax: "literal" });
  const extended = draw("extended").join("\n");
  for (const line of [10, 40, 60, 80]) assert.match(extended, new RegExp(`${line} ┆ alpha-${line}`));
  for (const line of [100, 120, 140, 160]) assert.match(extended, new RegExp(`${line} ┆ beta-${line}`));
  const alpha = extended.slice(extended.indexOf("[function alpha]"), extended.indexOf("src/matches.ts:91-180"));
  const beta = extended.slice(extended.indexOf("[function beta]"));
  assert.doesNotMatch(alpha, /beta-\d+/);
  assert.doesNotMatch(beta, /alpha-\d+/);
  const condensed = draw("condensed").join("\n");
  assert.match(condensed, /50 │ needle alpha-50/);
  assert.match(condensed, /130 │ needle beta-130/);
});

test("Matches clipped match remains beside complete context without certifying its fragment", () => {
  const result = matchesPageFixture([{ owner: { kind: "function", name: "clipped", start: 1, end: 40 }, delivered: [
    { line: 20, text: "before" }, { line: 21, text: "…[100 bytes omitted] needle fragment", matched: true, clipped: true }, { line: 22, text: "after" },
  ] }], 1);
  const draw = mountedPreview(renderGrepCall, renderGrepResult, result, { pattern: "needle", syntax: "literal", contextLines: 1 });
  const extended = draw("extended").join("\n");
  assert.match(extended, /20 ┆ before/);
  assert.match(extended, /21 │ .*needle fragment/);
  assert.match(extended, /21 │ \[clipped; not source authority\].*needle fragment/);
  assert.match(extended, /22 ┆ after/);
  assert.match(extended, /Presentation: 1 oversized source line clipped/);
  assert.match(extended, /Authority: clipped source rows are not certified/);
  assert.match(extended, /\[src\/matches\.ts#ABCD1234\] lines 20,22/);
  assert.doesNotMatch(extended, /lines 20-22/);
});

test("Matches explicit C2 preserves blank-gap context and first-block ownership after coalescing splits", () => {
  const owner = { kind: "function", name: "flood", start: 1, end: 100 };
  const outline = [{ ...owner, selected: true }];
  // Native groups cap at 20 matches even within the SAME owner. C2 counts
  // useful rows, not numerical distance; shared 45/50 context is emitted once.
  const first = [10, 15, ...Array.from({ length: 20 }, (_, index) => index + 20), 45, 50].map(line => ({ line, text: line >= 20 && line <= 39 ? `needle-${line}` : `context-${line}`, matched: line >= 20 && line <= 39 }));
  const second = [...Array.from({ length: 20 }, (_, index) => index + 60), 90, 95].map(line => ({ line, text: line <= 79 ? `needle-${line}` : `context-${line}`, matched: line <= 79 }));
  const result = matchesPageFixture([{ owner, outline, delivered: first }, { owner, outline, delivered: second }], 2);
  const draw = mountedPreview(renderGrepCall, renderGrepResult, result, { pattern: "needle", syntax: "literal", contextLines: 2 });
  const extended = draw("extended").join("\n");
  const headers = [...extended.matchAll(/src\/matches\.ts:1-100 \[function flood\]/g)].map(match => match.index);
  assert.equal(headers.length, 2);
  const firstBlock = extended.slice(headers[0], headers[1]);
  const secondBlock = extended.slice(headers[1]);
  for (const line of [10, 15, 45, 50]) assert.match(firstBlock, new RegExp(`${line} ┆ context-${line}`));
  for (const line of [90, 95]) assert.match(secondBlock, new RegExp(`${line} ┆ context-${line}`));
  assert.doesNotMatch(firstBlock, /needle-60|context-90/);
  assert.doesNotMatch(secondBlock, /needle-20|context-45|context-50/);
  assert.equal((extended.match(/45 ┆ context-45/g) ?? []).length, 1);
  assert.match(firstBlock, /39 │ needle-39/);
  assert.match(secondBlock, /79 │ needle-79/);
  assert.doesNotMatch(extended, /clipped; not source authority/);
});

test("Matches saved same-path data without delivered block identity falls back without guessed owners", () => {
  const result = matchesPageFixture([
    { owner: { kind: "function", name: "alpha", start: 1, end: 40 }, delivered: [{ line: 20, text: "needle alpha", matched: true }] },
    { owner: { kind: "function", name: "beta", start: 41, end: 80 }, delivered: [{ line: 60, text: "needle beta", matched: true }] },
  ], null);
  result.content[0].text = "Saved source context without group attribution\n20:needle alpha\n60:needle beta";
  const draw = mountedPreview(renderGrepCall, renderGrepResult, result, { pattern: "needle", syntax: "literal" });
  const extended = draw("extended").join("\n");
  assert.match(extended, /20:needle alpha/);
  assert.match(extended, /60:needle beta/);
  assert.doesNotMatch(extended, /\[function alpha\]|\[function beta\]/);
});

test("mutation mounted width reflow restores the whole outcome after a compact critical footer", () => {
  const result = { content: [{ type: "text", text: "mixed outcome" }], details: { schemaVersion: 1, status: "partial", files: [
    mutationUiFile("a.ts"), mutationUiFile("b.ts", "restored-after-failure", [{ status: "accepted", application: "prepared-only", operationLine: 8 }]),
    mutationUiFile("c.ts", "final-state-unconfirmed", [{ status: "accepted", application: "unconfirmed", operationLine: 13 }]),
  ] } };
  const draw = mountedPreview(renderEditCall, renderEditResult, result, { input: "" });
  const narrow = draw("condensed", 56).at(-1);
  assert.match(narrow, /1 file unconfirmed/);
  assert.match(narrow, /1 file failed/);
  assert.doesNotMatch(narrow, /\+\d+ -\d+/);
  for (const width of [88, 120]) {
    const footer = draw("condensed", width).at(-1);
    assert.match(footer, /1 file unconfirmed/);
    assert.match(footer, /1 file failed/);
    assert.match(footer, /edited 1\/3 files/);
    assert.doesNotMatch(footer, /\+\d+ -\d+/);
  }
  assert.equal(draw("condensed", 56).at(-1), narrow, "width reflow returns to the same compact result without rehook");
});

test("mutation many-category footer keeps exact unknown count and rows marker before long optional paths", () => {
  const path = `src/${"long-optional-path/".repeat(30)}unknown.ts`;
  const file = mutationUiFile(path, "final-state-unconfirmed", [
    { status: "accepted", application: "prepared-only", operationLine: 1 },
    { status: "held", application: "held", operationLine: 2, reason: "stale" },
    { status: "rejected", application: "rejected", operationLine: 3, reason: "invalid" },
  ]);
  file.confirmation.snapshot = "unconfirmed";
  const result = { content: [{ type: "text", text: "unconfirmed outcome" }], details: { schemaVersion: 1, status: "partial", files: [file] } };
  const draw = mountedPreview(renderEditCall, renderEditResult, result, { input: `[${path}#12345678]\nREPLACE 1:\n+new` });
  const narrow = draw("condensed", 56).at(-1);
  assert.match(narrow, /1 file unconfirmed/);
  assert.match(narrow, /rows unconfirmed/);
  assert.doesNotMatch(narrow, /long-optional-path|\+\d+ -\d+/);
  const wide = draw("extended", 220).at(-1);
  for (const fact of [/1 file unconfirmed/, /rows unconfirmed/, /edit unconfirmed/, /1 change held/, /1 change rejected/, /1 change not applied/]) assert.match(wide, fact);
  assert.doesNotMatch(wide, /long-optional-path|\+\d+ -\d+/);
});

test("mutation compact physical summary keeps larger file counts inside the published details bound", () => {
  const files = Array.from({ length: 512 }, (_, index) => {
    const file = mutationUiFile(`unknown-${index}.ts`, "final-state-unconfirmed", []);
    file.confirmation.snapshot = "unconfirmed";
    return file;
  });
  files.push(mutationUiFile("failed.ts", "not-landed", []));
  const result = { content: [{ type: "text", text: "bounded many-file outcome" }], details: { schemaVersion: 1, status: "partial", files } };
  assert.ok(Buffer.byteLength(JSON.stringify(result.details)) < 256 * 1024, "fixture stays within the producer details ceiling");
  const draw = mountedPreview(renderEditCall, renderEditResult, result, { input: "" });
  const narrow = draw("condensed", 56).at(-1);
  assert.match(narrow, /512 files unconfirmed/);
  assert.match(narrow, /rows unconfirmed/);
  assert.doesNotMatch(narrow, /\+\d+ -\d+/);
  const wide = draw("condensed", 120).at(-1);
  assert.match(wide, /512 files unconfirmed/);
  assert.match(wide, /1 file failed/);
  assert.match(wide, /edit unconfirmed/);
});

test("ordinary typed failed and cancelled mutation footers retain clear outcome wording", () => {
  for (const [tool, call, render] of [["edit", renderEditCall, renderEditResult], ["write", renderWriteCall, renderWriteResult]]) {
    for (const state of ["failed", "cancelled"]) {
      const file = mutationUiFile(`${state}.ts`, "not-landed", [{ status: "accepted", application: "prepared-only", operationLine: 1 }]);
      file.status = state;
      const result = { content: [{ type: "text", text: `${tool} ${state}` }], details: { schemaVersion: 1, status: "error", files: [file] } };
      const draw = mountedPreview(call, render, result, tool === "edit" ? { input: "" } : { path: file.path, content: "new" });
      for (const width of [56, 88, 120]) {
        const footer = draw("condensed", width).at(-1);
        assert.match(footer, new RegExp(`${tool} ${state}`));
        assert.match(footer, new RegExp(`1 file ${state}`));
        assert.doesNotMatch(footer, /\+\d+ -\d+/);
      }
    }
  }
});

test("Matches retains complete Unicode line/paragraph separator context suffixes", () => {
  for (const separator of ["\u2028", "\u2029"]) {
    const suffix = `prefix${separator}UNICODE_TAIL`;
    const result = matchesPageFixture([{ owner: { kind: "function", name: "unicode", start: 1, end: 40 }, delivered: [
      { line: 20, text: "needle match", matched: true }, { line: 21, text: suffix }, { line: 22, text: "after" },
    ] }], 2);
    const draw = mountedPreview(renderGrepCall, renderGrepResult, result, { pattern: "needle", syntax: "literal", contextLines: 2 });
    const extended = draw("extended").join("\n");
    assert.ok(extended.includes(suffix), `complete U+${separator.codePointAt(0).toString(16)} context suffix survives`);
    assert.match(extended, /21 ┆ prefix/);
    assert.doesNotMatch(extended, /clipped; not source authority|oversized source line clipped/);
    assert.match(extended, /\[src\/matches\.ts#ABCD1234\] lines 20-22/);
  }
});

test("Matches clipped fragment notice stays visible before long payload at 56/88 columns", () => {
  // Native bounded_line retains a 2,000-byte window around this match in a
  // 4,006-byte ASCII source row; the complete row is absent from sourceRows.
  const fragment = `…[1000 bytes omitted] ${"x".repeat(1000)}needle${"x".repeat(994)} …[1006 bytes omitted]`;
  const result = matchesPageFixture([{ owner: { kind: "function", name: "long_fragment", start: 1, end: 40 }, delivered: [
    { line: 20, text: "before" }, { line: 21, text: fragment, matched: true, clipped: true }, { line: 22, text: "after" },
  ] }], 1);
  result.details.native.data.groups[0].matches[0].spans = [{ startByte: 2000, endByte: 2006 }];
  const draw = mountedPreview(renderGrepCall, renderGrepResult, result, { pattern: "needle", syntax: "literal", contextLines: 1 });
  for (const width of [56, 88]) {
    const lines = draw("extended", width);
    const row = lines.find(line => /21 │/.test(line));
    assert.ok(row, `clipped match is selected at width ${width}`);
    assert.match(row, /21 │ \[clipped; not source authority\]/);
    const authority = lines.find(line => /\[src\/matches\.ts#ABCD1234\]/.test(line));
    assert.match(authority, /lines 20,22/);
    assert.doesNotMatch(authority, /lines 20-22/);
  }
});

test("real diagnostic text mentioning the density shortcut keeps its original body role", () => {
  setDensityLevel("normal");
  const theme = { fg: (role, text) => `«${role}»${text}«/${role}»`, bold: text => text };
  const result = { content: [{ type: "text", text: "note Ctrl+U to show here\nplain second line" }] };
  const lines = renderGrepResult(result, { expanded: false, width: 120 }, theme, { isError: true, width: 120 }).render(120);
  const note = lines.find(line => line.includes("note Ctrl+U to show here"));
  assert.ok(note);
  assert.doesNotMatch(note, /«muted»note Ctrl/u, "source words are not a generated omission notice");
  assert.ok(lines.some(line => line.includes("plain second line")));
});
