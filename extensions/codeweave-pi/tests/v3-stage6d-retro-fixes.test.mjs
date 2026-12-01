import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { normalizeDocsSearchArgs } from "../src/core/intent-normalizer.ts";
import { CODEMODE_MAX_OUTPUT_BYTES, enforceCodemodeOutputCap } from "../../shell/codemode-adapter.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { validateLandedSyntax } from "../src/core/syntax-validation.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerLsTool } from "../src/tools/ls.ts";
import { registerReadTool } from "../src/tools/read.ts";

function makeTempDir(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  mkdirSync(join(dir, ".git"));
  return dir;
}

function captureTool(registerFn, ...args) {
  let tool;
  registerFn({ registerTool(def) { tool = def; } }, ...args);
  return tool;
}

test("Stage 6D.1: structuredGrepMatches includes text matching rendered content[0].text", async (t) => {
  const cwd = makeTempDir("stage6d-grep-text-");
  t.after(() => { snapshots.clear(); rmSync(cwd, { recursive: true, force: true }); });
  writeFileSync(join(cwd, "fee.go"), "package fee\n\nfunc CalculateFee(amount int) int {\n\treturn amount * 2\n}\n");

  const grepTool = captureTool(registerGrepTool);
  const res = await grepTool.execute("g1", {
    pattern: "CalculateFee",
    output: "matches",
    syntax: "literal",
  }, undefined, undefined, { cwd });

  const rendered = res.content[0].text;
  assert.equal(res.structuredContent.status, "success");
  assert.equal(res.structuredContent.mode, "matches");
  assert.equal(typeof res.structuredContent.text, "string");
  assert.equal(res.structuredContent.text, rendered);
  assert.match(res.structuredContent.text, /CalculateFee/);
  assert.ok(res.structuredContent.matches.length >= 1);
});

test("Stage 6D.2: codemode output firewall spills >88KB output to Evidence store and summarizes ==> text N/M <== sections", (t) => {
  const small = { content: [{ type: "text", text: "==> text 1/2 <==\nhello\n==> text 2/2 <==\nworld" }] };
  assert.strictEqual(enforceCodemodeOutputCap(small), small, "under-cap output preserves exact reference with zero overhead");
  const blocks = [
    `==> text 1/6 <==\n${"A".repeat(20_000)}\n`,
    `==> text 2/6 <==\n${"B".repeat(28_000)}\n`,
    `==> text 3/6 <==\n${"C".repeat(20_000)}\n`,
    `==> text 4/6 <==\n${"D".repeat(20_000)}\n`,
    `==> text 5/6 <==\n${"E".repeat(28_000)}\n`,
    `==> text 6/6 <==\n${"F".repeat(20_000)}\n`,
  ];
  const full = blocks.join("");
  const capped = enforceCodemodeOutputCap({ content: [{ type: "text", text: full }] });
  const text = capped.content[0].text;
  assert.ok(Buffer.byteLength(text, "utf8") <= CODEMODE_MAX_OUTPUT_BYTES, "capped output stays within 88KB budget");

  const spillMatch = /Full output saved to: ([^\s\n]+)/.exec(text);
  assert.ok(spillMatch, `expected spill path in truncation banner, got:\n${text.slice(0, 1200)}`);
  const spillPath = spillMatch[1];
  t.after(() => { try { unlinkSync(spillPath); } catch {} });

  assert.equal(existsSync(spillPath), true);
  const rawSpill = readFileSync(spillPath, "utf8");
  const spilledData = spillPath.endsWith(".json") ? JSON.parse(rawSpill).data : rawSpill;
  assert.equal(spilledData, full, "Evidence spill preserves complete untruncated output");
  assert.match(text, /\[evidence: ev_[a-z0-9]+/i);
  assert.match(text, /sections: 1\/6 \([^)]+ kept\),.*3\/6 \([^)]+ omitted\), 4\/6 \([^)]+ omitted\),.*6\/6 \([^)]+ kept\)/);
});

test("Stage 6D.3: numbered Markdown headings match fuzzily and misses list nearest valid ::selectors with line ranges", async (t) => {
  const cwd = makeTempDir("stage6d-md-num-");
  t.after(() => { snapshots.clear(); rmSync(cwd, { recursive: true, force: true }); });
  writeFileSync(join(cwd, "manual.md"), [
    "# 1. Overview",
    "General merchant fee schedule.",
    "",
    "# 5.1.3 Risk management",
    "Policy introduction.",
    "",
    "## 6. Chargeback dispute rules",
    "Evidence window is 14 days.",
    "",
    "## 7. Reducing fraud-related fees",
    "Keep monthly fraud volume below 8.3% to avoid surcharge tier 2.",
    "",
    "## 8. Settlement timing",
    "Funds settle T+2.",
  ].join("\n") + "\n");

  const readTool = captureTool(registerReadTool);

  // Matches both ::slug#LEVEL and bare ::slug against "## 7. Reducing fraud-related fees"
  const withLevel = await readTool.execute("r1", { path: "manual.md::reducing-fraud-related-fees#2" }, undefined, undefined, { cwd });
  assert.match(withLevel.content[0].text, /10:## 7\. Reducing fraud-related fees/);
  assert.match(withLevel.content[0].text, /below 8\.3%/);

  const withoutLevel = await readTool.execute("r2", { path: "manual.md::reducing-fraud-related-fees" }, undefined, undefined, { cwd });
  assert.match(withoutLevel.content[0].text, /10:## 7\. Reducing fraud-related fees/);
  assert.match(withoutLevel.content[0].text, /below 8\.3%/);

  // Approximate ::selector#LEVEL recovers nearest valid section(s) under [FUZZY-RESOLVED] without throwing
  const fuzzyLevel = await readTool.execute("r3", { path: "manual.md::fraud-surcharge-rules#2" }, undefined, undefined, { cwd });
  assert.notEqual(fuzzyLevel.isError, true);
  assert.match(fuzzyLevel.content[0].text, /\[FUZZY-RESOLVED: section "fraud-surcharge-rules#2"/);
  assert.match(fuzzyLevel.content[0].text, /7-reducing-fraud-related-fees#2/);
  assert.match(fuzzyLevel.content[0].text, /below 8\.3%/);

  // Miss on plain fuzzy ::selector also recovers top section(s) under [FUZZY-RESOLVED]
  const fuzzyPlain = await readTool.execute("r4", { path: "manual.md::completely-missing-topic" }, undefined, undefined, { cwd });
  assert.notEqual(fuzzyPlain.isError, true);
  assert.match(fuzzyPlain.content[0].text, /\[FUZZY-RESOLVED: section "completely-missing-topic"/);
  assert.match(fuzzyPlain.content[0].text, /1-overview#1/);

  // Ambiguous numbered headings still refuse cleanly with exact matching selectors
  writeFileSync(join(cwd, "dup.md"), [
    "# Section A",
    "## 1. Summary",
    "Alpha summary.",
    "# Section B",
    "## 2. Summary",
    "Beta summary.",
  ].join("\n") + "\n");
  const dupRes = await readTool.execute("r5", { path: "dup.md::summary#2" }, undefined, undefined, { cwd });
  assert.equal(dupRes.isError, true);
  assert.match(dupRes.content[0].text, /ambiguous/i);
  assert.match(dupRes.content[0].text, /1-summary#2/);
  assert.match(dupRes.content[0].text, /2-summary#2/);
});

test("Stage 6D.4: docs_search advertises zero-setup speed and normalizes plural queries cleanly", async (t) => {
  assert.deepEqual(normalizeDocsSearchArgs({ queries: ["fraud policy"] }), { query: "fraud policy" });
  assert.deepEqual(normalizeDocsSearchArgs({ queries: ["fraud", "surcharge fees"] }), { query: "fraud surcharge fees" });
  assert.deepEqual(normalizeDocsSearchArgs({ q: "settlement", dir: "docs" }), { query: "settlement", scope: "docs" });
  // >2 queries are not silently dropped or mutated into something misleading
  const tooMany = normalizeDocsSearchArgs({ queries: ["a", "b", "c"] });
  assert.deepEqual(tooMany.queries, ["a", "b", "c"]);

  const docsSearch = captureTool(registerDocsSearchTool);
  assert.match(docsSearch.description, /Search documentation, ADRs, notes, and transcripts by meaning or topic/i);
  assert.match(docsSearch.description, /3–4 line inline excerpts/i);
  assert.deepEqual(docsSearch.prepareArguments({ queries: ["fraud", "fees"] }), { queries: ["fraud", "fees"] });

  // End-to-end execution on a fresh folder with plural queries (no .pi-navigation.json)
  const cwd = makeTempDir("stage6d-docs-zero-setup-");
  const navHome = makeTempDir("stage6d-docs-nav-home-");
  const prevNavHome = process.env.PI_NAV_HOME;
  const prevNoS1 = process.env.PI_NAV_DISABLE_S1;
  process.env.PI_NAV_HOME = navHome;
  process.env.PI_NAV_DISABLE_S1 = "1";
  t.after(() => {
    if (prevNavHome === undefined) delete process.env.PI_NAV_HOME;
    else process.env.PI_NAV_HOME = prevNavHome;
    if (prevNoS1 === undefined) delete process.env.PI_NAV_DISABLE_S1;
    else process.env.PI_NAV_DISABLE_S1 = prevNoS1;
    rmSync(cwd, { recursive: true, force: true });
    rmSync(navHome, { recursive: true, force: true });
  });
  writeFileSync(join(cwd, "manual.md"), "# Merchant Manual\n\n## 7. Reducing fraud-related fees\nKeep fraud rate under threshold to reduce monthly fees.\n");

  const updates = [];
  const res = await docsSearch.execute("ds1", { queries: ["fraud", "fees"] }, undefined, (u) => updates.push(u.content[0].text), { cwd });
  assert.equal(res.structuredContent.status, "success");
  assert.ok(res.structuredContent.hits.length >= 1);
  assert.match(res.content[0].text, /7-reducing-fraud-related-fees#2/);
  assert.ok(updates.every(u => !/prepared document section index/i.test(u)));
});

test("Stage 6D.5: edit uses unambiguous (edit input line N) attribution, silences unsupported syntax warnings, and ls clarifies string[] entries", async (t) => {
  const cwd = makeTempDir("stage6d-edit-ls-");
  t.after(() => { snapshots.clear(); rmSync(cwd, { recursive: true, force: true }); });

  // Silent syntax check on .yml / .cue / .txt
  assert.equal(await validateLandedSyntax({ path: "ci.yml", before: "a: 1\n", after: "a: 2\n" }), undefined);
  assert.equal(await validateLandedSyntax({ path: "schema.cue", before: "a: 1\n", after: "a: 2\n" }), undefined);

  const ymlPath = join(cwd, "config.yml");
  const ymlText = "mode: dev\nretries: 2\n";
  writeFileSync(ymlPath, ymlText);
  const ymlTag = computeTag(ymlText);
  const ymlEdit = await applyPatch({
    cwd,
    patch: `[config.yml#${ymlTag}]\nREPLACE 2:\n+retries: 5`,
  });
  assert.equal(ymlEdit.details.status, "success");
  assert.doesNotMatch(ymlEdit.text, /Syntax check unavailable/);

  // match_not_found & match_ambiguous report (edit input line N) without duplicating "input line 1:"
  const dupPath = join(cwd, "sample.ts");
  const dupText = "const x = 1;\nconst y = 2;\nconst x = 1;\n";
  writeFileSync(dupPath, dupText);
  const dupTag = computeTag(dupText);

  const notFound = await applyPatch({
    cwd,
    patch: `[sample.ts#${dupTag}]\nREPLACE MATCH:\n-const missing = 99;\n+const missing = 100;`,
  });
  assert.equal(notFound.details.status, "error");
  assert.match(notFound.text, /match_not_found; sample\.ts \(edit input line 2\):/);
  assert.doesNotMatch(notFound.text, /input line 1: match_not_found/);

  const ambiguous = await applyPatch({
    cwd,
    patch: `[sample.ts#${dupTag}]\nREPLACE MATCH:\n-const x = 1;\n+const x = 2;`,
  });
  assert.equal(ambiguous.details.status, "error");
  assert.match(ambiguous.text, /match_ambiguous; sample\.ts \(edit input line 2\): matched at lines 1 and 3/);
  assert.doesNotMatch(ambiguous.text, /input line 1: match_ambiguous/);

  // Tool descriptions clarify atomic per-file sections (edit) and ls returns compact string[] entries
  const editTool = captureTool(registerEditTool);
  assert.match(editTool.description, /each \[path#HASH\] section lands atomically/i);

  const lsTool = captureTool(registerLsTool);
  const lsRes = await lsTool.execute("ls-6d5", { path: "." }, undefined, undefined, { cwd });
  assert.ok(Array.isArray(lsRes.structuredContent.entries) && lsRes.structuredContent.entries.every(e => typeof e === "string"));
});
