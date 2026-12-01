import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { canonicalExistingPath } from "../src/core/path-resolve.ts";
import {
  normalizeBashArgs,
  normalizeDiffArgs,
  normalizeEditArgs,
  normalizeFindArgs,
  normalizeGrepArgs,
  normalizeLsArgs,
  normalizeReadArgs,
  normalizeWebFetchArgs,
  normalizeWebSearchArgs,
  normalizeWriteArgs,
} from "../src/core/intent-normalizer.ts";
import { registerWebFetch } from "../../websift/src/tools/web-fetch.ts";
import { registerWebSearch } from "../../websift/src/tools/web-search.ts";
import { AdapterRegistry } from "../../websift/src/registry.ts";

function makePi() {
  const tools = new Map();
  const events = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerEntryRenderer() {},
    on(name, handler) { events.set(name, handler); },
    getActiveTools() { return []; },
    getAllTools() { return [...tools.values()]; },
    setActiveTools() {},
    tool(name) {
      const tool = tools.get(name);
      assert.ok(tool, `missing tool ${name}`);
      return tool;
    },
    event(name) { return events.get(name); },
  };
}

function textOf(result) {
  return result.content.map(p => (p.type === "text" ? p.text : "")).join("\n");
}

function git(cwd, ...args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

test("Stage 2 Part 1: intent-normalizer covers all real production session failure shapes and rejects contradictions", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage2-intent-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "src", "sample.ts"), [
    "export function alpha() {",
    "  return 1;",
    "}",
    "export function beta() {",
    "  return 2;",
    "}",
  ].join("\n") + "\n");

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);

  // 1. read: selector, offset/limit, startLine/endLine, file_path, nullish unknowns
  const readTool = pi.tool("read");
  assert.deepEqual(readTool.prepareArguments({ path: "src/sample.ts", selector: "beta", unused: null }), { path: "src/sample.ts::beta" });
  assert.deepEqual(readTool.prepareArguments({ path: "src/sample.ts", selector: ":2..4" }), { path: "src/sample.ts:2..4" });
  assert.deepEqual(readTool.prepareArguments({ file_path: "src/sample.ts", offset: 4, limit: 3 }), { path: "src/sample.ts:4+3" });
  assert.deepEqual(readTool.prepareArguments({ file: "src/sample.ts", startLine: 1, endLine: 3 }), { path: "src/sample.ts:1..3" });

  const readViaSelector = await readTool.execute("r1", { path: "src/sample.ts", selector: "beta" }, undefined, undefined, { cwd });
  assert.match(textOf(readViaSelector), /4:export function beta/);
  assert.doesNotMatch(textOf(readViaSelector), /1:export function alpha/);

  const readViaOffset = await readTool.execute("r2", { file_path: "src/sample.ts", offset: 4, limit: 2 }, undefined, undefined, { cwd });
  assert.match(textOf(readViaOffset), /4:export function beta/);
  assert.match(textOf(readViaOffset), /5:  return 2;/);
  assert.doesNotMatch(textOf(readViaOffset), /6:}/);

  // 2. grep: path->paths, contextLines clamped, ignoreCase->case, file target+pattern in matches
  const grepTool = pi.tool("grep");
  assert.deepEqual(grepTool.prepareArguments({ path: "src/sample.ts", pattern: "beta", contextLines: 15, ignoreCase: true }), {
    paths: "src/sample.ts", pattern: "beta", contextLines: 10, case: "insensitive",
  });
  assert.deepEqual(grepTool.prepareArguments({ pattern: "beta", target: "src/sample.ts", output: "matches" }), {
    pattern: "beta", paths: "src/sample.ts", output: "matches",
  });

  const grepClamped = await grepTool.execute("g1", { path: "src/sample.ts", pattern: "BETA", output: "matches", ignoreCase: true, contextLines: 15 }, undefined, undefined, { cwd });
  assert.doesNotMatch(textOf(grepClamped), /INVALID CALL/);
  assert.match(textOf(grepClamped), /export function beta/);

  const grepFileTarget = await grepTool.execute("g2", { pattern: "alpha", target: "src/sample.ts", output: "matches" }, undefined, undefined, { cwd });
  assert.doesNotMatch(textOf(grepFileTarget), /INVALID CALL|disagree/i);
  assert.match(textOf(grepFileTarget), /export function alpha/);

  // Stage 2.1 polish: symbol-like target ('Worker.flush') MUST NOT be rewritten into paths
  assert.deepEqual(grepTool.prepareArguments({ target: "Worker.flush", pattern: "flush", output: "matches" }), {
    target: "Worker.flush", pattern: "flush", output: "matches",
  });
  const grepSymbolConflict = await grepTool.execute("g2b", { target: "Worker.flush", pattern: "flush", output: "matches" }, undefined, undefined, { cwd });
  assert.match(textOf(grepSymbolConflict), /disagree|ranked/i);
  assert.doesNotMatch(textOf(grepSymbolConflict), /ENOENT/);

  // Stage 2.1 polish: dual-range contradiction on read MUST throw instead of silently dropping offset/startLine
  assert.throws(
    () => readTool.prepareArguments({ path: "src/sample.ts:1..3", offset: 4, limit: 2 }),
    /Read refused: path already carries a selector; do not pass both inline selector and offset\/startLine\./,
  );
  assert.throws(
    () => readTool.prepareArguments({ path: "src/sample.ts::beta", startLine: 1, endLine: 2 }),
    /Read refused: path already carries a selector; do not pass both inline selector and offset\/startLine\./,
  );
  // Retired v2 Graphify fields MUST still fail closed
  const grepRetired = await grepTool.execute("g3", { pattern: "alpha", view: "code", operation: "search", anchor: "overview" }, undefined, undefined, { cwd });
  assert.match(textOf(grepRetired), /INVALID CALL: grep[\s\S]*(?:obsolete|unknown field)/i);

  // 3. find: path->scope + default pattern:'*' when omitted with scope/type
  const findTool = pi.tool("find");
  assert.deepEqual(findTool.prepareArguments({ path: "src", type: "file" }), { scope: "src", type: "file", pattern: "*" });
  const findRes = await findTool.execute("f1", { path: "src", type: "file" }, undefined, undefined, { cwd });
  assert.doesNotMatch(textOf(findRes), /INVALID CALL/);
  assert.match(textOf(findRes), /sample\.ts/);

  // 4. ls: omitted view + depth>=1 -> view:'tree', regular file -> 1-line stat, explicit list+depth>1 still refused
  const lsTool = pi.tool("ls");
  assert.deepEqual(lsTool.prepareArguments({ path: "src", depth: 3 }), { path: "src", depth: 3, view: "tree" });
  const lsTree = await lsTool.execute("l1", { path: cwd, depth: 2 }, undefined, undefined, { cwd });
  assert.doesNotMatch(textOf(lsTree), /INVALID CALL/);
  assert.match(textOf(lsTree), /sample\.ts/);
  // Rebuilt pi-nav ls.rs renders <N>L · <size> for text files
  assert.match(textOf(lsTree), /sample\.ts\s+6L ·/);

  const lsFile = await lsTool.execute("l2", { path: "src/sample.ts" }, undefined, undefined, { cwd });
  assert.match(textOf(lsFile), /src\/sample\.ts\s+file · 6L ·/);
  assert.equal(lsFile.structuredContent.status, "success");

  const lsContradiction = await lsTool.execute("l3", { path: cwd, view: "list", depth: 2 }, undefined, undefined, { cwd });
  assert.match(textOf(lsContradiction), /INVALID CALL: ls[\s\S]*depth/);

  // 5. diff: inapplicable expand on repo diff silently ignored
  git(cwd, "init", "-q");
  git(cwd, "config", "user.email", "stage2@test.local");
  git(cwd, "config", "user.name", "Stage2");
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", "init");
  await writeFile(join(cwd, "src", "sample.ts"), "export function alpha() {\n  return 99;\n}\n");
  const diffTool = pi.tool("diff");
  assert.deepEqual(diffTool.prepareArguments({ view: "summary", expand: 0 }), { view: "summary" });
  const diffRes = await diffTool.execute("d1", { root: cwd, view: "summary", expand: 0 }, undefined, undefined, { cwd });
  assert.doesNotMatch(textOf(diffRes), /INVALID CALL/);
  assert.match(textOf(diffRes), /sample\.ts/);

  // 6. edit: matching redundant path stripped cleanly; contradicting path fails closed without mutating
  const readFresh = await readTool.execute("r3", { path: "src/sample.ts" }, undefined, undefined, { cwd });
  const hash = readFresh.structuredContent.hash;
  assert.match(hash, /^[0-9A-F]{8}$/);
  const editTool = pi.tool("edit");
  const editContradict = await editTool.execute("e1", {
    path: "src/other.ts",
    input: `[src/sample.ts#${hash}]\nREPLACE 2:\n+  return 100;`,
  }, undefined, undefined, { cwd });
  assert.match(textOf(editContradict), /INVALID CALL: edit[\s\S]*contradicts/i);
  assert.match(await readFile(join(cwd, "src", "sample.ts"), "utf8"), /return 99;/);

  const editMatching = await editTool.execute("e2", {
    path: "src/sample.ts",
    input: `[src/sample.ts#${hash}]\nREPLACE 2:\n+  return 100;`,
  }, undefined, undefined, { cwd });
  assert.equal(editMatching.structuredContent.status, "success");
  assert.match(await readFile(join(cwd, "src", "sample.ts"), "utf8"), /return 100;/);

  // 7. write: file_path -> path
  const writeTool = pi.tool("write");
  const writeRes = await writeTool.execute("w1", { file_path: "src/new-file.ts", content: "export const ok = true;\n" }, undefined, undefined, { cwd });
  assert.equal(writeRes.structuredContent.status, "success");
  assert.equal(await readFile(join(cwd, "src", "new-file.ts"), "utf8"), "export const ok = true;\n");

  // 8. bash: timeout -> wait
  assert.deepEqual(normalizeBashArgs({ command: "echo hi", timeout: 5000 }), { command: "echo hi", wait: 5 });
  assert.deepEqual(normalizeBashArgs({ command: "echo hi", timeout: 30 }), { command: "echo hi", wait: 30 });
  assert.deepEqual(normalizeBashArgs({ command: "echo hi", timeout: 0.2 }), { command: "echo hi", wait: 1 });
  assert.deepEqual(normalizeBashArgs({ command: "echo hi", timeout: 5000, wait: 12 }), { command: "echo hi", wait: 12 });
  // 9. web_fetch & web_search prepareArguments
  const wsPi = makePi();
  const emptyReg = new AdapterRegistry([]);
  registerWebFetch(wsPi, emptyReg);
  registerWebSearch(wsPi, emptyReg);
  assert.deepEqual(
    wsPi.tool("web_fetch").prepareArguments({ url: "https://example.com", query: "auth tokens", unused: 123 }),
    { urls: "https://example.com", query_terms: "auth tokens" },
  );
  assert.deepEqual(
    wsPi.tool("web_search").prepareArguments({ q: "tokio spawn", extraFlag: true }),
    { query: "tokio spawn" },
  );
  assert.deepEqual(normalizeWebFetchArgs({ url: ["https://a.com"], extra: "drop" }), { urls: ["https://a.com"] });
  assert.deepEqual(normalizeWebSearchArgs({ q: "rust", bogus: 1 }), { query: "rust" });
  assert.equal(normalizeReadArgs("not-an-object"), "not-an-object");
  assert.equal(normalizeGrepArgs(null), null);
  assert.equal(normalizeFindArgs(undefined), undefined);
  assert.equal(normalizeLsArgs(42), 42);
  assert.equal(normalizeDiffArgs(false), false);
  assert.equal(normalizeEditArgs("x"), "x");
  assert.equal(normalizeWriteArgs([]).length, 0);
});

test("Stage 2 Part 2: read 450L exact delivery, >450L honest complete:false, 2MiB codemode fast path, rawText+hash parity, dir map & fuzzy md headings", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage2-read-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  // 420 lines <= 450L: delivered completely with hash + rawText + complete:true
  const lines420 = Array.from({ length: 420 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n") + "\n";
  await writeFile(join(cwd, "fit420.ts"), lines420);

  // 500 lines > 450L: falls back to summary with complete:false
  const lines500 = Array.from({ length: 500 }, (_, i) => `export function fn${i + 1}() { return ${i + 1}; }`).join("\n") + "\n";
  await writeFile(join(cwd, "big500.ts"), lines500);

  // ~1.1 MiB file (> 16,000 tokens): succeeds inside codemode for both bare read (with hash + rawText) and :raw
  const largeRow = "export const payload = 'abcdefghijklmnopqrstuvwxyz0123456789_ABCDEFGHIJKLMNO'; // padding";
  const lines1Mb = Array.from({ length: 14_000 }, (_, i) => `${largeRow} ${i}`).join("\n") + "\n";
  assert.ok(Buffer.byteLength(lines1Mb, "utf8") > 1_000_000 && Buffer.byteLength(lines1Mb, "utf8") < 2 * 1024 * 1024);
  await writeFile(join(cwd, "codemode1mb.ts"), lines1Mb);

  // Markdown with nested + ambiguous headings
  await writeFile(join(cwd, "docs.md"), [
    "# Overview",
    "Top intro.",
    "## Getting Started",
    "Install step 1.",
    "## Section A",
    "### Duplicate",
    "First dup.",
    "## Section B",
    "### Duplicate",
    "Second dup.",
  ].join("\n") + "\n");

  const directPi = makePi();
  jeitoCodeweavePiExtension(directPi);
  const readDirect = directPi.tool("read");

  // 1. <=450L complete delivery + rawText === LF-normalized lines + hash
  const r420 = await readDirect.execute("r420", { path: "fit420.ts" }, undefined, undefined, { cwd });
  assert.equal(r420.structuredContent.status, "success");
  assert.equal(r420.structuredContent.complete, true);
  assert.match(r420.structuredContent.hash, /^[0-9A-F]{8}$/);
  assert.equal(r420.structuredContent.rawText, lines420.trimEnd());
  assert.match(r420.structuredContent.text, /420:export const v420 = 420;/);

  // 2. >450L summary returns honest complete:false and rawText never leaks hidden lines
  const r500 = await readDirect.execute("r500", { path: "big500.ts" }, undefined, undefined, { cwd });
  assert.equal(r500.structuredContent.complete, false, "summarized read must report complete:false");
  assert.equal(r500.structuredContent.status, "warning");
  if (typeof r500.structuredContent.rawText === "string") {
    const deliveredLineCount = r500.structuredContent.rawText.split("\n").length;
    assert.ok(deliveredLineCount < 500, "summary rawText must NEVER include hidden lines");
  }

  // 3. Direct call refuses >16K-token :raw, whereas codemode 2MiB fast path succeeds for BOTH bare read (with hash + rawText) and :raw
  await assert.rejects(
    () => readDirect.execute("direct-raw", { path: "codemode1mb.ts:raw" }, undefined, undefined, { cwd }),
    /Raw extraction is too large/,
  );

  let cmReadTool;
  registerReadTool({ registerTool(tool) { cmReadTool = tool; } }, undefined, { isCodemodeCall: id => id.startsWith("cm-") });

  const cmRaw = await cmReadTool.execute("cm-raw-1", { path: "codemode1mb.ts:raw" }, undefined, undefined, { cwd });
  assert.equal(cmRaw.structuredContent.status, "success");
  assert.equal(cmRaw.structuredContent.complete, true);
  assert.equal(cmRaw.structuredContent.raw, true);
  assert.equal(cmRaw.structuredContent.text, lines1Mb);
  assert.equal(cmRaw.structuredContent.rawText, lines1Mb);

  const cmExact = await cmReadTool.execute("cm-exact-1", { path: "codemode1mb.ts" }, undefined, undefined, { cwd });
  assert.equal(cmExact.structuredContent.status, "success");
  assert.equal(cmExact.structuredContent.complete, true);
  assert.match(cmExact.structuredContent.hash, /^[0-9A-F]{8}$/);
  assert.equal(cmExact.structuredContent.rawText, lines1Mb.trimEnd());

  // 4. Batch read exposes text + rawText + hash per file
  const batch = await readDirect.execute("rb1", { paths: ["fit420.ts:1..2", "docs.md:1..2"] }, undefined, undefined, { cwd });
  assert.equal(batch.structuredContent.complete, true);
  assert.equal(batch.structuredContent.files.length, 2);
  assert.equal(batch.structuredContent.files[0].rawText, "export const v1 = 1;\nexport const v2 = 2;");
  assert.match(batch.structuredContent.files[0].text, /1:export const v1 = 1;/);
  assert.match(batch.structuredContent.files[0].hash, /^[0-9A-F]{8}$/);

  // 5. Directory Orientation Map (<40 lines, no hash)
  const dirMap = await readDirect.execute("rdir", { path: cwd }, undefined, undefined, { cwd });
  assert.equal(dirMap.structuredContent.hash, undefined);
  assert.ok(dirMap.structuredContent.text.split("\n").length < 40);
  assert.match(dirMap.structuredContent.text, /fit420\.ts \(420L ·/);

  // 6. Fuzzy Markdown section matching: unique resolves directly, ambiguous lists exact ::parent/slug#level selectors
  const fuzzyUnique = await readDirect.execute("rmd1", { path: "docs.md::getting-started" }, undefined, undefined, { cwd });
  assert.match(textOf(fuzzyUnique), /3:## Getting Started\n4:Install step 1\./);
  await assert.rejects(
    () => readDirect.execute("rmd2", { path: "docs.md::duplicate" }, undefined, undefined, { cwd }),
    error => /::overview\/section-a\/duplicate#3/.test(String(error.message)) && /::overview\/section-b\/duplicate#3/.test(String(error.message)),
  );
});

test("Stage 2 Part 3 & 4: grep hierarchical groups[]+targets[], inline [path#HASH] (NL), 0-match BM25F near-symbol hint, wrapper token budget & find auto all-probe", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage2-grep-find-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, ".gitignore"), "ignored-secret.ts\n");
  await writeFile(join(cwd, "ignored-secret.ts"), "export const secretToken = 'hidden';\n");

  const billingSource = [
    "export class InvoiceCalculator {",
    "  computeOrderTotal(subtotal: number, taxRate: number): number {",
    "    const tax = subtotal * taxRate;",
    "    return subtotal + tax;",
    "  }",
    "  formatReceipt(amount: number): string {",
    "    return `$${amount.toFixed(2)}`;",
    "  }",
    "}",
    "",
    "// untouched hidden line 11",
    "// untouched hidden line 12",
  ].join("\n") + "\n";
  await writeFile(join(cwd, "src", "billing.ts"), billingSource);
  await writeFile(join(cwd, "src", "empty.ts"), "export const unrelated = true;\n");

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const grepTool = pi.tool("grep");
  const findTool = pi.tool("find");

  // 1. Hierarchical groups[] + targets[] + inline [path#HASH] (NL) + 4-way authority parity (no hidden lines)
  const matchesRes = await grepTool.execute("gm1", {
    pattern: "subtotal * taxRate",
    paths: ["src/billing.ts", "src/empty.ts"],
    output: "matches",
    syntax: "literal",
    contextLines: 0,
  }, undefined, undefined, { cwd });
  const matchesText = textOf(matchesRes);
  const sc = matchesRes.structuredContent;

  assert.equal(sc.status, "success");
  assert.equal(sc.mode, "matches");
  assert.equal(sc.complete, true);
  assert.equal(sc.text, matchesText);
  assert.ok(Array.isArray(sc.groups) && sc.groups.length === 1);
  assert.equal(sc.groups[0].path, "src/billing.ts");
  assert.equal(sc.groups[0].fileLines, 12);
  assert.match(sc.groups[0].hash, /^[0-9A-F]{8}$/);
  assert.ok(Array.isArray(sc.groups[0].scope) && sc.groups[0].scope.length >= 1);
  assert.match(sc.groups[0].readSelector, /^src\/billing\.ts:\d+\.\.\d+$/);
  assert.deepEqual(sc.groups[0].matches, [{ line: 3, text: "    const tax = subtotal * taxRate;" }]);

  // TargetLedgerRow preserves zero-match target proof
  assert.ok(Array.isArray(sc.targets) && sc.targets.length === 2);
  const emptyTarget = sc.targets.find(row => row.target.includes("empty.ts"));
  assert.ok(emptyTarget, "zero-match target must be preserved in targets[]");
  assert.equal(emptyTarget.matches, 0);

  // Wire text inlines [path#HASH] (12L) AND snapshots certify ONLY rendered line 3 (not hidden lines 11-12!)
  assert.match(matchesText, /### \[src\/billing\.ts#[0-9A-F]{8}\] \(12L\)/);
  assert.doesNotMatch(matchesText, /windows C2|exact files bypass|match lines on this page/);
  const snap = snapshots.byTag(canonicalExistingPath(join(cwd, "src", "billing.ts")), computeTag(billingSource));
  assert.ok(snap, "certified snapshot recorded");
  assert.equal(snap.seenLines.has(3), true);
  assert.equal(snap.seenLines.has(11), false, "hidden line 11 must NEVER be certified for edit");
  assert.equal(snap.seenLines.has(12), false, "hidden line 12 must NEVER be certified for edit");

  // Measured o200k_base wrapper overhead stays lean
  const totalTok = referenceTokenCount(matchesText);
  const payloadTok = referenceTokenCount("3:     const tax = subtotal * taxRate;");
  const wrapperTok = totalTok - payloadTok;
  assert.ok(wrapperTok < 130, `expected lean multi-target matches wrapper (<130 tok), got ${wrapperTok} (total=${totalTok})`);
  // 2. 0-match BM25F near-symbol hint
  const nearRes = await grepTool.execute("gm0", {
    pattern: "computeOrderTotl",
    paths: "src/billing.ts",
    output: "matches",
    syntax: "literal",
  }, undefined, undefined, { cwd });
  const nearText = textOf(nearRes);
  assert.match(nearText, /Near symbols:/);
  assert.match(nearText, /computeOrderTotal/);

  // 3. find automatic visibility:'all' zero-probe surfaces gitignored match in 1 turn
  const findIgnored = await findTool.execute("fi1", { pattern: "ignored-secret.ts", scope: cwd }, undefined, undefined, { cwd });
  const findText = textOf(findIgnored);
  assert.match(findText, /automatic visibility:'all' probe/i);
  assert.match(findText, /ignored-secret\.ts/);
  assert.match(findText, /filter-caused, not absence/);

  // 4. Stage 2.1 polish: read("dir") routes through pi_nav_ls and NEVER leaks .gitignore'd files
  const readTool = pi.tool("read");
  const dirRes = await readTool.execute("rdir-ignore", { path: cwd }, undefined, undefined, { cwd });
  const dirText = textOf(dirRes);
  assert.match(dirText, /src\//);
  assert.doesNotMatch(dirText, /ignored-secret\.ts/, "read(dir) must honor .gitignore and never leak ignored filenames");
});
