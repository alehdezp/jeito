import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { registerEditTool } from "../src/tools/edit.ts";
import { registerWriteTool } from "../src/tools/write.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { applyPatch, isLspWarmForPath } from "../src/core/patch-apply.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { shutdownLspValidation, validateLspPaths } from "../src/core/lsp-validation.ts";

after(async () => {
  await shutdownLspValidation();
});

function makeRegisteredTools() {
  const tools = new Map();
  const pi = {
    registerTool(tool) { tools.set(tool.name, tool); },
  };
  registerEditTool(pi);
  registerWriteTool(pi);
  return tools;
}

function textOf(result) {
  return result.content.map(p => (p.type === "text" ? p.text : "")).join("\n");
}

function headerOf(text) {
  const match = text.match(/^\[[^\]]+#[0-9A-F]{8}\]/m);
  assert.ok(match, `expected [path#HASH] header in:\n${text}`);
  return match[0];
}

test("Stage 3A.1: editing line 300 of a 400-line file after reading only lines 1..20 lands atomically in 1 turn with zero HELD: unseen", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a-no-unseen-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const lines = Array.from({ length: 400 }, (_, i) => `export const item_${i + 1} = ${i + 1};`);
  const filePath = join(cwd, "big.ts");
  await writeFile(filePath, `${lines.join("\n")}\n`);

  // Read ONLY lines 1..20 (lines 21..400 are never read!)
  const partial = await renderRead({ cwd, path: "big.ts:1..20" });
  const h = headerOf(partial.text);
  assert.doesNotMatch(partial.text, /item_300/);

  const tools = makeRegisteredTools();
  const res = await tools.get("edit").execute("e1", { input: `${h}\nREPLACE 300:\n+export const item_300 = 9999;` }, undefined, undefined, { cwd });
  const out = textOf(res);

  assert.equal(res.isError, false);
  assert.equal(res.details.status, "success");
  assert.equal(res.details.files[0].status, "landed");
  assert.doesNotMatch(out, /HELD:|Held:|RETRY/);
  assert.deepEqual(res.details.residuals, []);
  assert.deepEqual(res.details.retry, { available: false, count: 0 });

  const disk = (await readFile(filePath, "utf8")).split("\n");
  assert.equal(disk[299], "export const item_300 = 9999;");
});

test("Stage 3A.2: stale [path#OLD_HASH] fails cleanly (isError: true, zero disk mutation) with fresh [path#CURRENT_HASH] + target window", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a-stale-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const initial = Array.from({ length: 30 }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n") + "\n";
  const filePath = join(cwd, "stale.ts");
  await writeFile(filePath, initial);

  const read = await renderRead({ cwd, path: "stale.ts:1..30" });
  const oldHeader = headerOf(read.text);

  // External modification changes target line 15 on disk
  const modified = initial.replace("const v15 = 15;", "const v15 = 1500; // modified externally");
  await writeFile(filePath, modified);
  const freshTag = computeTag(modified);

  const tools = makeRegisteredTools();
  const failed = await tools.get("edit").execute("e-stale", { input: `${oldHeader}\nREPLACE 15:\n+const v15 = 42;` }, undefined, undefined, { cwd });
  const out = textOf(failed);

  assert.equal(failed.isError, true);
  assert.equal(failed.details.status, "error");
  assert.equal(failed.details.files[0].status, "failed");
  assert.match(out, /stale_hash/);
  assert.match(out, new RegExp(`\\[stale\\.ts#${freshTag}\\]`));
  // ±5 target window around line 15 includes lines 10..20
  assert.match(out, /10:const v10 = 10;/);
  assert.match(out, /15:const v15 = 1500; \/\/ modified externally/);
  assert.match(out, /20:const v20 = 20;/);
  assert.doesNotMatch(out, /HELD:|RETRY 1/);
  // Zero disk mutation
  assert.equal(await readFile(filePath, "utf8"), modified);

  // Immediate 1-turn retry using the returned [stale.ts#CURRENT_HASH] succeeds
  const retried = await tools.get("edit").execute("e-retry", { input: `[stale.ts#${freshTag}]\nREPLACE 15:\n+const v15 = 42;` }, undefined, undefined, { cwd });
  assert.equal(retried.isError, false);
  assert.equal(retried.details.status, "success");
  assert.match(await readFile(filePath, "utf8"), /const v15 = 42;/);
});

test("Stage 3A.3: REPLACE MATCH: and MATCH:/WITH: land when unique, reject match_not_found and match_ambiguous", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a-match-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const source = [
    "export function config() {",
    "  const limit = 120;",
    "  const dup = 'same';",
    "  const middle = true;",
    "  const dup = 'same';",
    "  return { limit, middle };",
    "}",
  ].join("\n") + "\n";
  const filePath = join(cwd, "config.ts");
  await writeFile(filePath, source);

  const tools = makeRegisteredTools();
  const tag0 = computeTag(source);

  // 1. Unique REPLACE MATCH: lands cleanly without counting lines
  const res1 = await tools.get("edit").execute("m1", {
    input: `[config.ts#${tag0}]\nREPLACE MATCH:\n-  const limit = 120;\n+  const limit = 450;`,
  }, undefined, undefined, { cwd });
  assert.equal(res1.isError, false);
  assert.match(textOf(res1), /REPLACE MATCH → 2/);
  assert.match(await readFile(filePath, "utf8"), /const limit = 450;/);

  // 2. MATCH: ... WITH: ... form lands cleanly with returned #NEW_HASH
  const tag1 = res1.details.files[0].hash;
  const res2 = await tools.get("edit").execute("m2", {
    input: `[config.ts#${tag1}]\nMATCH:\n-  const middle = true;\nWITH:\n+  const middle = false;`,
  }, undefined, undefined, { cwd });
  assert.equal(res2.isError, false);
  assert.match(await readFile(filePath, "utf8"), /const middle = false;/);

  // 3. 0 matches -> clean match_not_found rejection, zero disk mutation
  const tag2 = res2.details.files[0].hash;
  const beforeFailed = await readFile(filePath, "utf8");
  const notFound = await tools.get("edit").execute("m3", {
    input: `[config.ts#${tag2}]\nREPLACE MATCH:\n-  const nonexistent = 999;\n+  const nonexistent = 1000;`,
  }, undefined, undefined, { cwd });
  assert.equal(notFound.isError, true);
  assert.equal(notFound.details.status, "error");
  assert.match(textOf(notFound), /match_not_found/);
  assert.equal(await readFile(filePath, "utf8"), beforeFailed);

  // 4. >=2 matches -> clean match_ambiguous naming exact line ranges, zero disk mutation
  const ambiguous = await tools.get("edit").execute("m4", {
    input: `[config.ts#${tag2}]\nREPLACE MATCH:\n-  const dup = 'same';\n+  const dup = 'different';`,
  }, undefined, undefined, { cwd });
  assert.equal(ambiguous.isError, true);
  assert.equal(ambiguous.details.status, "error");
  assert.match(textOf(ambiguous), /match_ambiguous/);
  assert.match(textOf(ambiguous), /lines 3 and 5/);
  assert.equal(await readFile(filePath, "utf8"), beforeFailed);

  // 5. Adding 1 surrounding context line disambiguates and lands cleanly
  const disambiguated = await tools.get("edit").execute("m5", {
    input: `[config.ts#${tag2}]\nREPLACE MATCH:\n-  const middle = false;\n-  const dup = 'same';\n+  const middle = false;\n+  const dup = 'second';`,
  }, undefined, undefined, { cwd });
  assert.equal(disambiguated.isError, false);
  const finalDisk = await readFile(filePath, "utf8");
  assert.match(finalDisk, /const dup = 'same';[\s\S]*const dup = 'second';/);
});

test("Stage 3A.4: BLOCK AT N resolves live via native pi_nav_outline without prior full-file read", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a-block-live-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const source = [
    "// header comment",
    "export const a = 1;",
    "",
    "export function targetFn(x: number): number {",
    "  const doubled = x * 2;",
    "  return doubled;",
    "}",
    "",
    "export function trailingFn(): string {",
    "  return 'ok';",
    "}",
  ].join("\n") + "\n";
  const filePath = join(cwd, "blocks.ts");
  await writeFile(filePath, source);

  // Read ONLY lines 1..2 so blocks for lines 4..7 were NEVER cached by read!
  const partial = await renderRead({ cwd, path: "blocks.ts:1..2" });
  const h = headerOf(partial.text);

  const edited = await applyPatch({
    cwd,
    patch: `${h}\nREPLACE BLOCK AT 4:\n+export function targetFn(x: number): number {\n+  return x * 3;\n+}`,
  });
  assert.equal(edited.details.status, "success");
  assert.match(edited.text, /Resolved REPLACE BLOCK AT 4 to original lines 4\.\.7/);
  const disk = await readFile(filePath, "utf8");
  assert.match(disk, /return x \* 3;/);
  assert.match(disk, /export function trailingFn/);
});

test("Stage 3A.5: consecutive write -> edit -> edit chain using returned #NEW_HASH succeeds 100%", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a-chain-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const tools = makeRegisteredTools();
  const initialContent = [
    "export function greet(name: string): string {",
    "  return `Hello, ${name}`;",
    "}",
    "",
    "export const version = 1;",
  ].join("\n") + "\n";

  const w = await tools.get("write").execute("w1", { path: "chain.ts", content: initialContent }, undefined, undefined, { cwd });
  assert.equal(w.details.status, "success");
  const hash1 = w.details.files[0].hash;
  assert.match(hash1, /^[0-9A-F]{8}$/);

  // Immediate edit #1 using write's #NEW_HASH (including BLOCK AT 1!)
  const e1 = await tools.get("edit").execute("e1", {
    input: `[chain.ts#${hash1}]\nREPLACE BLOCK AT 1:\n+export function greet(name: string): string {\n+  return \`Hi, \${name}!\`;\n+}`,
  }, undefined, undefined, { cwd });
  assert.equal(e1.isError, false);
  assert.equal(e1.details.status, "success");
  const hash2 = e1.details.files[0].hash;
  assert.notEqual(hash2, hash1);

  // Immediate edit #2 using edit #1's #NEW_HASH
  const e2 = await tools.get("edit").execute("e2", {
    input: `[chain.ts#${hash2}]\nREPLACE 5:\n+export const version = 2;`,
  }, undefined, undefined, { cwd });
  assert.equal(e2.isError, false);
  assert.equal(e2.details.status, "success");

  const finalDisk = await readFile(join(cwd, "chain.ts"), "utf8");
  assert.match(finalDisk, /return `Hi, \$\{name\}!`;/);
  assert.match(finalDisk, /export const version = 2;/);
});

test("Stage 3A.6: warm LSP server automatically reports inline TS2322 without CHECK LSP, and cold project does not cold-spawn", async (t) => {
  // Ensure completely cold LSP pool first
  await shutdownLspValidation();

  const coldDir = await mkdtemp(join(tmpdir(), "stage3a-cold-lsp-"));
  const warmDir = await mkdtemp(join(tmpdir(), "stage3a-warm-lsp-"));
  t.after(async () => {
    snapshots.clear();
    await shutdownLspValidation();
    await rm(coldDir, { recursive: true, force: true });
    await rm(warmDir, { recursive: true, force: true });
  });

  // 1. Cold project: editing WITHOUT CHECK LSP MUST NOT cold-spawn a server!
  const coldFile = join(coldDir, "cold.ts");
  await mkdir(join(coldDir, "node_modules"), { recursive: true });
  await writeFile(join(coldDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }));
  await writeFile(coldFile, "export const count: number = 1;\n");
  const coldTag = computeTag("export const count: number = 1;\n");
  assert.equal(isLspWarmForPath(coldDir, coldFile), false, "LSP must start cold");

  const coldEdit = await applyPatch({
    cwd: coldDir,
    patch: `[cold.ts#${coldTag}]\nREPLACE 1:\n+export const count: number = "oops";`,
  });
  assert.equal(coldEdit.details.status, "success");
  assert.equal(coldEdit.details.files[0].confirmation.lsp, "not-requested", "cold edit must not spawn LSP");
  assert.equal(isLspWarmForPath(coldDir, coldFile), false, "LSP must remain cold after edit without CHECK LSP");

  // 2. Warm project: warm up typescript-language-server once via validateLspPaths
  await mkdir(join(warmDir, "src"), { recursive: true });
  await mkdir(join(warmDir, "node_modules"), { recursive: true });
  await writeFile(join(warmDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext" } }));
  const warmFile = join(warmDir, "src", "typed.ts");
  const validCode = "export const count: number = 1;\n";
  await writeFile(warmFile, validCode);

  const warmCheck = await validateLspPaths({ cwd: warmDir, root: warmDir, paths: [warmFile] });
  if (warmCheck.files[0]?.status === "unavailable") {
    t.skip(`typescript-language-server unavailable in environment: ${warmCheck.files[0]?.note}`);
    return;
  }
  assert.equal(warmCheck.files[0]?.status, "clean");
  assert.equal(isLspWarmForPath(warmDir, warmFile), true, "TypeScript LSP server must now be warm");

  // Now edit WITHOUT CHECK LSP introducing a TS2322 type error!
  const warmTag = computeTag(validCode);
  const brokenEdit = await applyPatch({
    cwd: warmDir,
    patch: `[src/typed.ts#${warmTag}]\nREPLACE 1:\n+export const count: number = "not-a-number";`,
  });
  assert.equal(brokenEdit.details.status, "success");
  assert.equal(brokenEdit.details.files[0].confirmation.lsp, "diagnostics");
  assert.match(brokenEdit.text, /LSP src\/typed\.ts: diagnostics;/);
  assert.match(brokenEdit.text, /TS2322/);
  assert.match(brokenEdit.text, /not assignable to type 'number'/);
});

test("Stage 3A.1.1: MATCH:/WITH: and REPLACE MATCH: preserve Markdown bullets verbatim and keep trailing blank rows", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a1-bullets-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const initial = [
    "# Flags",
    "item one",
    "  subtext",
    "- item one",
    "  subtext",
    "- item two",
    "",
    "tail",
  ].join("\n") + "\n";
  const filePath = join(cwd, "notes.md");
  await writeFile(filePath, initial);

  const tools = makeRegisteredTools();
  const tag0 = computeTag(initial);

  // 1. Bare MATCH:/WITH: with a Markdown bullet MUST NOT strip leading '-' and hit plain 'item one'
  const r1 = await tools.get("edit").execute("md1", {
    input: `[notes.md#${tag0}]\nMATCH:\n- item one\n  subtext\nWITH:\n- item one updated\n  subtext`,
  }, undefined, undefined, { cwd });
  assert.equal(r1.isError, false);
  const disk1 = await readFile(filePath, "utf8");
  assert.match(disk1, /^item one\n  subtext$/m, "non-bullet row must remain untouched");
  assert.match(disk1, /^- item one updated\n  subtext$/m, "bullet row must be targeted verbatim");

  // 2. Canonical '+'-prefixed MATCH:/WITH: ('+- item') + explicit trailing blank row '+'
  const tag1 = r1.details.files[0].hash;
  const r2 = await tools.get("edit").execute("md2", {
    input: `[notes.md#${tag1}]\nMATCH:\n+- item two\n+\nWITH:\n+- item two updated\n+`,
  }, undefined, undefined, { cwd });
  assert.equal(r2.isError, false);
  const disk2 = await readFile(filePath, "utf8");
  assert.match(disk2, /- item two updated\n\ntail\n/, "explicit trailing '+' blank line must be preserved");

  // 3. REPLACE MATCH: with mandatory diff sigil ('--' for literal '-', '-'/'+' alone for blank line)
  const tag2 = r2.details.files[0].hash;
  const r3 = await tools.get("edit").execute("md3", {
    input: `[notes.md#${tag2}]\nREPLACE MATCH:\n-- item two updated\n-\n+- item two final\n+`,
  }, undefined, undefined, { cwd });
  assert.equal(r3.isError, false);
  const disk3 = await readFile(filePath, "utf8");
  assert.match(disk3, /- item two final\n\ntail\n/);
});

test("Stage 3A.1.2: three_way stale recovery refuses duplicate pre-image blocks instead of mis-relocating", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a1-dup-preimage-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const initial = [
    "// top",
    "function blockA() {",
    "  const x = 1;",
    "  return x;",
    "}",
    "// end",
  ].join("\n") + "\n";
  const filePath = join(cwd, "dup.ts");
  await writeFile(filePath, initial);

  const read = await renderRead({ cwd, path: "dup.ts:1..6" });
  const oldHeader = headerOf(read.text);

  // External edit duplicates the identical pre-image block elsewhere in the file
  const duplicated = [
    "// inserted header",
    "function blockCopy() {",
    "  const x = 1;",
    "  return x;",
    "}",
    "// top",
    "function blockA() {",
    "  const x = 1;",
    "  return x;",
    "}",
    "// end",
  ].join("\n") + "\n";
  await writeFile(filePath, duplicated);

  const res = await applyPatch({
    cwd,
    patch: `${oldHeader}\nREPLACE 3:\n+  const x = 99;`,
  });
  assert.equal(res.details.status, "error");
  assert.equal(res.details.files[0].status, "failed");
  assert.match(res.text, /stale_hash/);
  assert.match(res.text, /ambiguous_three_way|pre-image/);
  assert.equal(await readFile(filePath, "utf8"), duplicated, "must not apply onto an ambiguous duplicate block");
});

test("Stage 3A.1.3: repeated_no_change rolls back sibling files atomically by default and isolates under ALLOW PARTIAL", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a1-noop-isolate-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const noopPath = join(cwd, "noop.txt");
  const goodPath = join(cwd, "good.txt");
  await writeFile(noopPath, "same\n");
  await writeFile(goodPath, "before\n");

  const noopHeader = headerOf((await renderRead({ cwd, path: "noop.txt:1" })).text);
  const goodHeader = headerOf((await renderRead({ cwd, path: "good.txt:1" })).text);

  // Two prior no-ops on noop.txt
  assert.equal((await applyPatch({ cwd, patch: `${noopHeader}\nREPLACE 1:\n+same` })).details.status, "success");
  assert.equal((await applyPatch({ cwd, patch: `${noopHeader}\nREPLACE 1:\n+same` })).details.status, "success");

  // 1. Default atomic multi-file rollback: third no-op on noop.txt aborts valid sibling good.txt (0 disk writes)
  const atomic = await applyPatch({
    cwd,
    patch: `${noopHeader}\nREPLACE 1:\n+same\n${goodHeader}\nREPLACE 1:\n+AFTER`,
  });
  assert.equal(atomic.details.status, "error");
  assert.equal(atomic.details.files.find(f => f.path === "noop.txt")?.status, "failed");
  assert.match(atomic.text, /repeated_no_change/);
  assert.equal(await readFile(goodPath, "utf8"), "before\n", "default multi-file atomic mode must keep sibling untouched on failure");
  assert.equal(await readFile(noopPath, "utf8"), "same\n");

  // 2. Explicit ALLOW PARTIAL opt-in: noop.txt fails only its section while good.txt lands
  const multi = await applyPatch({
    cwd,
    patch: `ALLOW PARTIAL\n${noopHeader}\nREPLACE 1:\n+same\n${goodHeader}\nREPLACE 1:\n+AFTER`,
  });
  assert.equal(multi.details.status, "partial");
  assert.equal(multi.details.files.find(f => f.path === "noop.txt")?.status, "failed");
  assert.equal(multi.details.files.find(f => f.path === "good.txt")?.status, "landed");
  assert.match(multi.text, /repeated_no_change/);
  assert.equal(await readFile(goodPath, "utf8"), "AFTER\n", "valid sibling file must land under ALLOW PARTIAL despite repeated_no_change on noop.txt");
  assert.equal(await readFile(noopPath, "utf8"), "same\n");
});

test("Stage 3A.1.4: stale REPLACE MATCH: centers [path#CURRENT_HASH] retry window on actual match neighborhood instead of line 1", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "stage3a1-match-window-"));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });

  const lines = Array.from({ length: 300 }, (_, i) => `export const row_${i + 1} = ${i + 1};`);
  const filePath = join(cwd, "big.ts");
  await writeFile(filePath, `${lines.join("\n")}\n`);
  const oldTag = computeTag(`${lines.join("\n")}\n`);

  // External edit modifies line 240 while line 241 stays intact
  lines[239] = "export const row_240 = 2400; // changed externally";
  const updated = `${lines.join("\n")}\n`;
  await writeFile(filePath, updated);
  const freshTag = computeTag(updated);

  const failed = await applyPatch({
    cwd,
    patch: `[big.ts#${oldTag}]\nREPLACE MATCH:\n-export const row_240 = 240;\n-export const row_241 = 241;\n+export const row_240 = 999;\n+export const row_241 = 241;`,
  });
  assert.equal(failed.details.status, "error");
  assert.match(failed.text, new RegExp(`\\[big\\.ts#${freshTag}\\]`));
  assert.match(failed.text, /240:export const row_240 = 2400; \/\/ changed externally/);
  assert.match(failed.text, /241:export const row_241 = 241;/);
  assert.doesNotMatch(failed.text, /^1:export const row_1 = 1;/m, "must center around line 240..241, not fall back to line 1");
});
