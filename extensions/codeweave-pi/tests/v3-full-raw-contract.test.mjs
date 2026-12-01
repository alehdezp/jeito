import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renderRead, renderReadBatch } from "../src/core/read-renderer.ts";
import { splitSourceReference } from "../src/core/source-selector.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";
import { createMarkdownFrontmatterExposureState, MARKDOWN_FRONTMATTER_BUDGET } from "../src/core/markdown-frontmatter.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerWriteTool } from "../src/tools/write.ts";

async function fixture(t) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-full-raw-")));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });
  return cwd;
}

test("full mode is explicit while symbols and literal filenames retain their meaning", async t => {
  assert.deepEqual(splitSourceReference("a.ts:full"), { filePath: "a.ts", raw: false, full: true, explicitSelector: true });
  assert.deepEqual(splitSourceReference("a.ts::full"), { filePath: "a.ts", selector: "full", raw: false, explicitSelector: true });
  assert.equal(splitSourceReference("a.cpp::Owner::full").full, undefined);
  const cwd = await fixture(t);
  const source = "export function full() {\n  return 1;\n}\nconst outside = 2;\n";
  await writeFile(join(cwd, "a.ts"), source);
  await writeFile(join(cwd, "literal:full"), "literal filename\n");
  const literal = await renderRead({ cwd, path: "literal:full" });
  assert.match(literal.text, /1:literal filename/);
  assert.equal(literal.full, undefined);
  const symbol = await renderRead({ cwd, path: "a.ts::full" });
  assert.match(symbol.text, /1:export function full/);
  assert.doesNotMatch(symbol.text, /outside/);
  assert.equal(symbol.full, undefined);
  const full = await renderRead({ cwd, path: "a.ts:full" });
  assert.match(full.text, /4:const outside = 2/);
  assert.equal(full.full, true);
});

test("batching never rewrites the symbol full into whole-file mode", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "a.ts");
  await writeFile(path, "export function full() {\n  return 1;\n}\nconst outside = 2;\n");
  const result = await renderReadBatch({ cwd, paths: ["a.ts::full", "a.ts:full", "a.ts"] });
  assert.equal(result.files.length, 3);
  assert.equal(result.files[0].retrySelector, "a.ts::full");
  assert.deepEqual(result.files[0].intervals, [{ start: 1, end: 3 }]);
  assert.equal(result.files[1].retrySelector, "a.ts:full");
  assert.equal(result.files[1].full, true);
  assert.deepEqual(result.files[1].intervals, [{ start: 1, end: 4 }]);
});

test("an empty full read is edit-ready without inventing line 1", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "empty.txt");
  await writeFile(path, "");
  const result = await renderRead({ cwd, path: "empty.txt:full" });
  assert.equal(result.full, true);
  assert.ok(result.tag);
  assert.deepEqual(result.intervals, []);
  const edit = await applyPatch({ cwd, patch: `[empty.txt#${result.tag}]\nINSERT AT START:\n+first` });
  assert.equal(edit.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "first");
});

for (const newline of ["\n", "\r\n", "\r"]) {
  test(`raw preserves BOM, whitespace and ${JSON.stringify(newline)} terminators`, async t => {
    const cwd = await fixture(t);
    const path = join(cwd, "exact.txt");
    const rows = ["\ufefffirst  ", "second\t", "third", "last  "];
    const source = rows.join(newline);
    await writeFile(path, source);
    const whole = await renderRead({ cwd, path: "exact.txt:raw" });
    assert.equal(whole.text, source);
    assert.equal(whole.raw, true);
    assert.equal(whole.tag, computeTag(source.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n")));
    assert.equal(snapshots.byTag(path, computeTag(source)), undefined);
    const range = await renderRead({ cwd, path: "exact.txt:1-2:raw" });
    assert.equal(range.text, `${rows[0]}${newline}${rows[1]}${newline}`);
    const disjoint = await renderRead({ cwd, path: "exact.txt:1-1,4-4:raw" });
    assert.equal(disjoint.text, `${rows[0]}${newline}${rows[3]}`);
    const one = await renderReadBatch({ cwd, paths: ["exact.txt:raw"] });
    assert.equal(one.text, source);
    assert.equal(one.files[0].raw, true);
    assert.equal(one.files[0].tag, whole.tag);
    assert.equal(one.files[0].status, "shown_no_authority");
  });
}

test("raw preserves an empty payload and a final newline", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "empty.txt");
  await writeFile(path, "");
  assert.equal((await renderRead({ cwd, path: "empty.txt:raw" })).text, "");
  await writeFile(path, "first\nlast\n");
  assert.equal((await renderRead({ cwd, path: "empty.txt:2-2:raw" })).text, "last\n");
});

test("raw Markdown neither injects metadata nor marks it as exposed", async t => {
  const cwd = await fixture(t);
  const source = "---\r\ntitle: Original\r\n---\r\n# Heading\r\nbody  \r\n";
  const path = join(cwd, "doc.md");
  await writeFile(path, source);
  const state = createMarkdownFrontmatterExposureState();
  const raw = await renderRead({ cwd, path: "doc.md:5-5:raw", frontmatterExposureState: state, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET });
  assert.equal(raw.text, "body  \r\n");
  assert.equal(state.seenPaths.size, 0);
  assert.equal(snapshots.byTag(path, computeTag(source)), undefined);
  const ordinary = await renderRead({ cwd, path: "doc.md:5-5", frontmatterExposureState: state, frontmatterMaxBytes: MARKDOWN_FRONTMATTER_BUDGET });
  assert.match(ordinary.text, /title: Original/);
});

test("oversized full reads safely stream a 45 KB complete-line prefix with exact partial authority", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "large.ts");
  // Scale fixture > 45 KB / > 24,000 tokens so :full streams a safe complete-line prefix instead of refusing.
  const source = Array.from({ length: 450 }, (_, i) => `export function item${i}() {\n  return ${i}; // ${"😅".repeat(30)}\n}\n`).join("");
  await writeFile(path, source);
  const result = await renderRead({ cwd, path: "large.ts:full" });
  assert.equal(result.full, false);
  assert.equal(result.complete, false);
  assert.ok(Buffer.byteLength(result.text, "utf8") <= 45_000, "streamed prefix must stay within 45 KB wire ceiling");
  assert.ok(referenceTokenCount(result.text) <= 24_000);
  assert.match(result.text, /Delivered lines 1\.\.(\d+) of 1350 \(\[#([0-9A-F]{8})\]\); continue: read\("large\.ts:\d+\.\.1350"\)/);
  const match = result.text.match(/Delivered lines 1\.\.(\d+) of 1350/);
  const deliveredEnd = Number(match[1]);
  assert.ok(deliveredEnd >= 1 && deliveredEnd < 1350);
  const retained = snapshots.byTag(path, computeTag(source));
  assert.ok(retained, "streamed prefix must record partial SnapshotStore authority for delivered lines");
  assert.equal(retained.seenLines.size, deliveredEnd, "authority must cover ONLY delivered lines 1..K");
  assert.ok(retained.seenLines.has(deliveredEnd));
  assert.ok(!retained.seenLines.has(deliveredEnd + 1), "undelivered line K+1 must NOT receive authority");
  await assert.rejects(renderRead({ cwd, path: "large.ts:raw" }), /Raw extraction is too large/);
});

test("full requests omitted by a batch do not create hidden whole-file authority", async t => {
  const cwd = await fixture(t);
  // Two files together exceed Stage 2's 16,000-token direct batch ceiling while one file fits.
  const source = Array.from({ length: 200 }, (_, i) => `// ${i} ${"😅".repeat(25)}`).join("\n") + "\n";
  for (const name of ["one.ts", "two.ts"]) await writeFile(join(cwd, name), source);
  const result = await renderReadBatch({ cwd, paths: ["one.ts:full", "two.ts:full"] });
  assert.ok(referenceTokenCount(result.text) <= 16_000);
  assert.equal(result.complete, false);
  const omitted = result.files.find(file => file.status === "omitted");
  assert.ok(omitted);
  assert.equal(omitted.tag, undefined);
  assert.equal(snapshots.byTag(join(cwd, omitted.path), computeTag(source)), undefined);
  assert.match(result.text, /Omitted groups/);
});

test("normal large-file reads (>1000L) remain summarized, while <=1000L fits bare", async t => {
  const cwd = await fixture(t);
  // Raised DEFAULT_EXACT_LINES to 1,000 for hand-written source; 1,200 lines triggers summary.
  const source = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  await writeFile(join(cwd, "many.txt"), source);
  const ordinary = await renderRead({ cwd, path: "many.txt" });
  assert.match(ordinary.text, /Structural source summary|summary.*no edit hash/);
  assert.ok(ordinary.text.split("\n").filter(row => /^\d+:/.test(row)).length < 1200, "a summary may show the last row without showing the whole file");
  const full = await renderRead({ cwd, path: "many.txt:full" });
  assert.equal(full.full, true);
  assert.match(full.text, /1200:line 1200/);
});

test("loaded tool instructions expose the split without replacing normal selection advice", () => {
  const tools = new Map();
  const pi = { registerTool(tool) { tools.set(tool.name, tool); } };
  registerReadTool(pi);
  registerEditTool(pi);
  registerWriteTool(pi);
  const read = tools.get("read");
  assert.match(read.parameters.properties.path.description, /use :full whenever you want the complete numbered file/);
  assert.match(read.parameters.properties.path.description, /:raw plain text \(includes hash on workspace files, omitted on \.cache\/web\/\)/);
  assert.doesNotMatch(read.description, /:full|full-file edit authority|short advisory/);
  assert.match(read.description, /a bare path returns numbered source when small enough.*or a navigable summary/);
  assert.match(read.description, /Numbered source with an edit hash is ready to edit/);
  assert.match(read.promptGuidelines.join("\n"), /batch several files|selector correction/);
  const edit = tools.get("edit");
  assert.match(edit.description, /REPLACE N\.\.M:/);
  assert.match(edit.description, /REPLACE MATCH:/);
  assert.doesNotMatch(edit.description, /explore, trace|numbers you saw|HELD: unseen|RETRY/);
  assert.doesNotMatch(edit.parameters.properties.input.description, /count unnumbered|full raw read grants/);
  assert.match(edit.promptGuidelines.join("\n"), /Use the current \[path#HASH\] from read, grep, write, or a prior edit result/);
  assert.match(tools.get("write").description, /already observed source/);
});

test("large-file raw ranges preserve CRLF chunk boundaries and lone CR", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "stream.txt");
  const prefix = `${"x".repeat(65_535)}\r\ntwo  \rlast\n`;
  await writeFile(path, prefix + "x".repeat(16 * 1024 * 1024));
  const result = await renderRead({ cwd, path: "stream.txt:2-3:raw" });
  assert.equal(result.text, "two  \rlast\n");
  assert.equal(result.raw, true);
  assert.equal(result.tag, undefined);
  await assert.rejects(renderRead({ cwd, path: "stream.txt:raw" }), /Raw extraction is too large/);
  const full = await renderRead({ cwd, path: "stream.txt:full" });
  assert.equal(full.full, false);
  assert.equal(full.tag, undefined);
  assert.match(full.text, /whole file was not delivered/);
});

test("numbered outline rows from a refused full batch remain recoverable", async t => {
  const cwd = await fixture(t);
  const source = Array.from({ length: 400 }, (_, i) => `export function item${i}() {\n  return ${i}; // ${"😅".repeat(30)}\n}\n`).join("");
  const path = join(cwd, "large.ts");
  await writeFile(path, source);
  await writeFile(join(cwd, "plain.txt"), "plain\n");
  const tools = new Map();
  const pi = { registerTool(tool) { tools.set(tool.name, tool); } };
  registerReadTool(pi);
  registerEditTool(pi);
  const entries = [];
  const ctx = { cwd, sessionManager: { getSessionId: () => cwd, getCwd: () => cwd, getBranch: () => entries } };
  const read = await tools.get("read").execute("full-batch", { paths: ["large.ts:full", "plain.txt:raw"] }, undefined, undefined, ctx);
  const file = read.details.files[0];
  assert.equal(file.full, false);
  assert.equal(read.details.complete, false);
  assert.ok(file.tag && file.intervals.length, "the available outline supplies certified numbered rows");
  const line = file.intervals[0].start;
  const replacement = `${source.split("\n")[line - 1]} // observed`;
  entries.push({ type: "message", message: { role: "toolResult", toolName: "read", ...read } });
  snapshots.clear();
  const edit = await tools.get("edit").execute("outline-edit", { input: `[large.ts#${file.tag}]\nREPLACE ${line}:\n+${replacement}` }, undefined, undefined, ctx);
  assert.equal(edit.details.status, "success");
  assert.equal((await readFile(path, "utf8")).split("\n")[line - 1], replacement);
});

test("an appended raw modifier keeps complete extraction out of numbered-full mode", async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "plain.txt"), "plain\n");
  await writeFile(join(cwd, "peer.txt"), "peer\n");
  const batch = await renderReadBatch({ cwd, paths: ["plain.txt:full:raw", "peer.txt:raw"] });
  assert.equal(batch.complete, true);
  assert.equal(batch.text, "plain\n\n\npeer\n");
  assert.ok(batch.files.every(file => file.raw === true && file.full === undefined && /^[0-9A-F]{8}$/.test(String(file.tag)) && file.textSpan === undefined));
});
