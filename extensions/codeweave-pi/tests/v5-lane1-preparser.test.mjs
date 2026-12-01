import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeEditArgs } from "../src/core/intent-normalizer.ts";
import { parsePatch } from "../src/core/patch-parser.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { registerEditTool, SNAPSHOT_AUTHORITY_BRIDGE_KEY } from "../src/tools/edit.ts";
import { registerReadTool } from "../src/tools/read.ts";

function createHarness() {
  const tools = new Map();
  const pi = {
    registerTool(def) { tools.set(def.name, def); },
    on() {},
  };
  registerReadTool(pi);
  registerEditTool(pi);
  return {
    read: tools.get("read"),
    edit: tools.get("edit"),
  };
}

test("V5 Lane 1: normalizeEditArgs compiles single-file & multi-file structured edits, preserves Markdown bullets & blank lines, and rejects mixing with input", () => {
  // 1. Single-file shorthand with replace (3 variants), insertAfter, insertBefore, delete (number & tuple), match, checkLsp, verify
  const single = normalizeEditArgs({
    file: "src/doc.md",
    hash: "#a1b2c3d4",
    replace: [
      [2, 3, "- bullet one\n- bullet two"],
      [5, ""],
      { start: 7, end: 8, text: "DELETE 1..5\nREPLACE 2:\nMATCH:" },
    ],
    insertAfter: [[10, "- after item"]],
    insertBefore: [[1, "# Title"]],
    delete: [12, [14, 15]],
    match: [{ old: "- old bullet\nline2", with: "- new bullet\nline2" }],
    checkLsp: true,
    verify: "node --test",
  });
  assert.equal(single.verify, "node --test");
  assert.equal(
    single.input,
    [
      "[src/doc.md#A1B2C3D4]",
      "REPLACE 2..3:",
      "+- bullet one",
      "+- bullet two",
      "REPLACE 5:",
      "+",
      "REPLACE 7..8:",
      "+DELETE 1..5",
      "+REPLACE 2:",
      "+MATCH:",
      "INSERT AFTER 10:",
      "+- after item",
      "INSERT BEFORE 1:",
      "+# Title",
      "DELETE 12",
      "DELETE 14..15",
      "REPLACE MATCH:",
      "-- old bullet",
      "-line2",
      "+- new bullet",
      "+line2",
      "CHECK LSP",
    ].join("\n"),
  );
  // Compiled output MUST parse cleanly with zero warnings or errors!
  const parsedSingle = parsePatch(single.input);
  assert.equal(parsedSingle.failures.length, 0);
  assert.equal(parsedSingle.sections.length, 1);
  assert.equal(parsedSingle.sections[0].hunks.length, 8);
  assert.equal(parsedSingle.sections[0].checkLsp, true);
  assert.deepEqual(parsedSingle.sections[0].hunks[1].body, [""]);
  assert.deepEqual(parsedSingle.sections[0].hunks[2].body, ["DELETE 1..5", "REPLACE 2:", "MATCH:"]);

  // 2. Multi-file batch
  const batch = normalizeEditArgs({
    edits: [
      { path: "src/a.ts", hash: "11111111", replace: [[1, "export const a = 2;"]] },
      { file: "src/b.ts", hash: "22222222", delete: [[3, 4]], insertAfter: [[1, "export const b = 3;"]] },
    ],
    verify: "npm test",
  });
  assert.equal(batch.verify, "npm test");
  const parsedBatch = parsePatch(batch.input);
  assert.equal(parsedBatch.failures.length, 0);
  assert.equal(parsedBatch.sections.length, 2);
  assert.equal(parsedBatch.sections[0].path, "src/a.ts");
  assert.equal(parsedBatch.sections[1].path, "src/b.ts");

  // 3. Reject mixing raw input with structured edit fields
  for (const field of ["replace", "edits", "insertAfter", "insertBefore", "delete", "match"]) {
    assert.throws(
      () => normalizeEditArgs({ input: "[a.ts#11111111]\nDELETE 1", [field]: [] }),
      /Cannot mix raw 'input' with structured edit fields/,
      `must reject mixing input with ${field}`,
    );
  }

  // 4. Reject mixing edits with single-file fields
  assert.throws(
    () => normalizeEditArgs({ edits: [{ file: "a.ts", hash: "11111111", delete: [1] }], file: "b.ts" }),
    /Cannot mix multi-file 'edits'/,
  );
});

test("V5 Lane 1: structured tools.edit executes end-to-end for single-file Markdown bullets and multi-file batch", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "lane1-struct-edit-"));
  t.after(() => { snapshots.clear(); rmSync(cwd, { recursive: true, force: true }); });

  writeFileSync(join(cwd, "notes.md"), ["# Notes", "- old one", "- old two", "keep"].join("\n") + "\n");
  writeFileSync(join(cwd, "a.ts"), ["export const a = 1;", "export const drop = 0;"].join("\n") + "\n");
  writeFileSync(join(cwd, "b.ts"), ["export const b = 1;"].join("\n") + "\n");

  const { read, edit } = createHarness();
  const rMd = await read.execute("r1", { path: "notes.md" }, undefined, undefined, { cwd });
  const rA = await read.execute("r2", { path: "a.ts" }, undefined, undefined, { cwd });
  const rB = await read.execute("r3", { path: "b.ts" }, undefined, undefined, { cwd });

  // Single-file structured edit with Markdown bullets + blank line + directive-looking literal text
  const mdRes = await edit.execute(
    "e1",
    {
      file: "notes.md",
      hash: rMd.structuredContent.hash,
      replace: [
        [2, 3, "- new one\n\nDELETE 99\n- new two"],
      ],
    },
    undefined,
    undefined,
    { cwd },
  );
  assert.equal(mdRes.isError, false, mdRes.content[0].text);
  assert.equal(readFileSync(join(cwd, "notes.md"), "utf8"), "# Notes\n- new one\n\nDELETE 99\n- new two\nkeep\n");

  // Multi-file structured batch edit
  const batchRes = await edit.execute(
    "e2",
    {
      edits: [
        { file: "a.ts", hash: rA.structuredContent.hash, replace: [[1, "export const a = 10;"]], delete: [2] },
        { path: "b.ts", hash: rB.structuredContent.hash, insertAfter: [[1, "export const c = 2;"]] },
      ],
    },
    undefined,
    undefined,
    { cwd },
  );
  assert.equal(batchRes.isError, false, batchRes.content[0].text);
  assert.equal(readFileSync(join(cwd, "a.ts"), "utf8"), "export const a = 10;\n");
  assert.equal(readFileSync(join(cwd, "b.ts"), "utf8"), "export const b = 1;\nexport const c = 2;\n");
});

test("V5 Lane 1: patch-parser accepts optional trailing ':' on DELETE/DELETE BLOCK AT and strips single outer markdown fence safely", () => {
  // 1. Optional trailing ':' on DELETE N, DELETE N..M, DELETE BLOCK AT N
  const parsedDel = parsePatch([
    "[src/a.ts#1234ABCD]",
    "DELETE 3:",
    "DELETE 10..12:",
    "DELETE BLOCK AT 20:",
  ].join("\n"));
  assert.equal(parsedDel.failures.length, 0);
  assert.equal(parsedDel.sections[0].hunks.length, 3);
  assert.deepEqual(parsedDel.sections[0].hunks[0], { kind: "delete", start: 3, end: 3, line: 2 });
  assert.deepEqual(parsedDel.sections[0].hunks[1], { kind: "delete", start: 10, end: 12, line: 3 });
  assert.deepEqual(parsedDel.sections[0].hunks[2], { kind: "block_delete", anchor: 20, line: 4 });

  // 2. Single outer markdown fence stripped cleanly (including with language tag and +``` interior rows!)
  const fenced = [
    "```patch",
    "[docs/readme.md#1234ABCD]",
    "REPLACE 1..2:",
    "+```ts",
    "+const x = 1;",
    "+```",
    "DELETE 5..6:",
    "```",
  ].join("\n");
  const parsedFence = parsePatch(fenced);
  assert.equal(parsedFence.failures.length, 0);
  assert.equal(parsedFence.sections.length, 1);
  assert.deepEqual(parsedFence.sections[0].hunks[0].body, ["```ts", "const x = 1;", "```"]);
  assert.deepEqual(parsedFence.sections[0].hunks[1], { kind: "delete", start: 5, end: 6, line: 6 });

  // 3. Multi-block fenced input (inner closing fence line) must NOT be stripped!
  const multiBlock = [
    "```",
    "[a.ts#1234ABCD]",
    "DELETE 1",
    "```",
    "prose between blocks",
    "```",
    "[b.ts#5678EF90]",
    "DELETE 2",
    "```",
  ].join("\n");
  assert.throws(() => parsePatch(multiBlock), /not recognized|must begin with/);
});

test("V5 Lane 1: edit({ verify }) prepends .venv/bin & node_modules/.bin and triggers Error-to-Hash Bridge (0-read-turn follow-up edit, 3-file cap, secret/vendor exclusions)", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "lane1-verify-bridge-"));
  const outside = mkdtempSync(join(tmpdir(), "lane1-verify-outside-"));
  t.after(() => {
    snapshots.clear();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  mkdirSync(join(cwd, "src"), { recursive: true });
  mkdirSync(join(cwd, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(cwd, "dist"), { recursive: true });
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(join(cwd, ".venv", "bin"), { recursive: true });
  mkdirSync(join(cwd, "node_modules", ".bin"), { recursive: true });

  writeFileSync(join(cwd, ".venv", "bin", "venv-check"), "#!/bin/sh\necho VENV_TOOL_OK\n");
  writeFileSync(join(cwd, "node_modules", ".bin", "nm-check"), "#!/bin/sh\necho NM_TOOL_OK\n");
  chmodSync(join(cwd, ".venv", "bin", "venv-check"), 0o755);
  chmodSync(join(cwd, "node_modules", ".bin", "nm-check"), 0o755);

  const mkLines = (prefix, count) => Array.from({ length: count }, (_, i) => `export const ${prefix}${i + 1} = ${i + 1};`).join("\n") + "\n";
  writeFileSync(join(cwd, "src", "entry.ts"), "export const entry = 1;\n");
  writeFileSync(join(cwd, "src", "alpha.ts"), mkLines("a", 12));
  writeFileSync(join(cwd, "src", "beta.ts"), mkLines("b", 12));
  writeFileSync(join(cwd, "src", "gamma.py"), Array.from({ length: 12 }, (_, i) => `val_${i + 1} = ${i + 1}`).join("\n") + "\n");
  writeFileSync(join(cwd, "src", "fourth.rs"), Array.from({ length: 12 }, (_, i) => `let r${i + 1} = ${i + 1};`).join("\n") + "\n");
  // Excluded files:
  writeFileSync(join(cwd, "node_modules", "pkg", "index.js"), "export const x = 1;\n");
  writeFileSync(join(cwd, "dist", "bundle.js"), "export const d = 1;\n");
  writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(cwd, ".env"), "SECRET_KEY=topsecret\n");
  writeFileSync(join(cwd, "auth.json"), '{"apiKey":"secret"}\n');
  writeFileSync(join(cwd, "src", "binary.dat"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02]));
  writeFileSync(join(outside, "ext.ts"), "export const ext = 1;\n");

  const { read, edit } = createHarness();
  assert.equal(typeof globalThis[SNAPSHOT_AUTHORITY_BRIDGE_KEY]?.extractAndRecordFailureContext, "function");

  // 1. Passing verify uses auto-prepended .venv/bin and node_modules/.bin and emits NO failureContext
  const rEntry = await read.execute("re1", { path: "src/entry.ts" }, undefined, undefined, { cwd });
  const okEdit = await edit.execute(
    "ev-ok",
    { file: "src/entry.ts", hash: rEntry.structuredContent.hash, replace: [[1, "export const entry = 2;"]], verify: "venv-check && nm-check" },
    undefined,
    undefined,
    { cwd },
  );
  assert.equal(okEdit.isError, false);
  assert.equal(okEdit.structuredContent.verify.ok, true);
  assert.match(okEdit.structuredContent.verify.output, /VENV_TOOL_OK/);
  assert.match(okEdit.structuredContent.verify.output, /NM_TOOL_OK/);
  assert.equal(okEdit.structuredContent.failureContext, undefined);
  assert.doesNotMatch(okEdit.content[0].text, /\[failure-context\]/);

  // 2. Failing verify citing excluded files + 4 valid project-local files across tsc, node/vitest, pytest, cargo formats!
  const fakeErrors = [
    `${join(outside, "ext.ts")}:1:1: outside workspace`,
    "node_modules/pkg/index.js:1:1: vendor error",
    "dist/bundle.js:1:1: dist error",
    ".env:1:1: env secret",
    "auth.json:1:1: auth secret",
    "src/binary.dat:1:1: binary file",
    "src/alpha.ts(6,3): error TS2322: Type 'string' is not assignable to type 'number'.",
    `    at broken (file://${join(cwd, "src", "beta.ts")}:8:5)`,
    '  File "src/gamma.py", line 5, in test_calc',
    " --> src/fourth.rs:4:5",
  ].join("\\n");
  const failEdit = await edit.execute(
    "ev-fail",
    {
      file: "src/entry.ts",
      hash: okEdit.structuredContent.files[0].hash,
      replace: [[1, "export const entry = 3;"]],
      verify: `printf '${fakeErrors}\\n' >&2; exit 1`,
    },
    undefined,
    undefined,
    { cwd },
  );
  assert.equal(failEdit.isError, false, "edit itself landed cleanly");
  assert.equal(failEdit.structuredContent.verify.ok, false);
  const fc = failEdit.structuredContent.failureContext;
  assert.ok(Array.isArray(fc), "structuredContent.failureContext must be populated");
  assert.equal(fc.length, 3, "must cap at 3 unique project-local source files");
  assert.deepEqual(fc.map(x => x.path), ["src/alpha.ts", "src/beta.ts", "src/gamma.py"]);
  assert.equal(fc[0].line, 6);
  assert.match(fc[0].excerpt, /^2:export const a2 = 2;\n[\s\S]*\n10:export const a10 = 10;$/);
  assert.match(failEdit.content[0].text, /\[failure-context\]/);
  assert.match(failEdit.content[0].text, new RegExp(`\\[src/alpha\\.ts#${fc[0].hash}\\]`));
  assert.equal(failEdit.details.seen.length, 3);
  // None of the excluded files appear
  for (const forbidden of [".env", "auth.json", "node_modules", "dist/bundle.js", "binary.dat", "ext.ts", "fourth.rs"]) {
    assert.ok(!fc.some(x => x.path.includes(forbidden)), `must exclude ${forbidden}`);
  }

  // 3. Immediate follow-up edit on UNREAD src/alpha.ts using returned hash takes 0 extra read turns (warm)!
  const fixWarm = await edit.execute(
    "ev-fix-warm",
    { file: "src/alpha.ts", hash: fc[0].hash, replace: [[6, "export const a6 = 600;"]] },
    undefined,
    undefined,
    { cwd },
  );
  assert.equal(fixWarm.isError, false, fixWarm.content[0].text);
  assert.match(readFileSync(join(cwd, "src", "alpha.ts"), "utf8"), /export const a6 = 600;/);

  // 4. Cold recovery replay: clear in-memory snapshots, supply branch history containing failEdit -> edit on src/beta.ts STILL succeeds!
  snapshots.clear();
  const branch = [
    { id: "m1", type: "message", message: { role: "toolResult", toolName: "edit", isError: false, details: failEdit.details } },
  ];
  const fixCold = await edit.execute(
    "ev-fix-cold",
    { file: "src/beta.ts", hash: fc[1].hash, replace: [[8, "export const b8 = 800;"]] },
    undefined,
    undefined,
    { cwd, sessionManager: { getBranch: () => branch, getCwd: () => cwd, getSessionId: () => "cold-s1" } },
  );
  assert.equal(fixCold.isError, false, fixCold.content[0].text);
  assert.match(readFileSync(join(cwd, "src", "beta.ts"), "utf8"), /export const b8 = 800;/);
});
