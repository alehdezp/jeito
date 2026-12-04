import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import {
  DOCS_SEARCH_OUTPUT_SCHEMA,
  LSP_VALIDATE_OUTPUT_SCHEMA,
  structuredDocsSearchResult,
  structuredLspResult,
} from "../src/core/structured-output.ts";

const ALL_NINE_TOOLS = ["read", "find", "ls", "docs_search", "lsp_validate", "diff", "grep", "edit", "write"];

const PRIVATE_KEYS = new Set([
  "rawDigest",
  "raw_digest",
  "fileHash",
  "file_hash",
  "source_bytes",
  "native",
  "proof_bytes",
  "source_claims",
  "sourceSnapshots",
]);

function makePi() {
  const tools = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, { ...tool, sourceInfo: { source: "jeito-codeweave-pi-test" } }); },
    on() {},
    getActiveTools() { return []; },
    getAllTools() { return [...tools.values()]; },
    tool(name) {
      const tool = tools.get(name);
      assert.ok(tool, `missing tool ${name}`);
      return tool;
    },
  };
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Exact replica of extensions/tooltap/extensions/index.ts:303-329. */
function describeObjectFields(schema, depth) {
  if (!isRecord(schema)) return undefined;
  if (schema.type !== "object" || !isRecord(schema.properties)) return undefined;
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter(r => typeof r === "string") : []);
  const entries = Object.entries(schema.properties);
  const fields = entries.map(([key, prop]) => {
    const propRecord = isRecord(prop) ? prop : undefined;
    const constValue = propRecord?.const;
    const nested = constValue !== undefined
      ? JSON.stringify(constValue)
      : depth > 0
        ? describeObjectFields(prop, depth - 1)
        : undefined;
    return `${key}${required.has(key) ? "" : "?"}${nested ? `: ${nested}` : ""}`;
  });
  return `{ ${fields.join(", ")} }`;
}

function assertLeanSchema(schema, label) {
  assert.ok(isRecord(schema), `${label} must be a schema object`);
  assert.equal(schema.description, undefined, `${label} must omit description to stay token-lean`);
  assert.notEqual(schema.type, "integer", `${label} must use number, not integer`);
  assert.equal(schema.minimum, undefined, `${label} must omit minimum`);
  assert.equal(schema.maximum, undefined, `${label} must omit maximum`);
  if (schema.type === "object") {
    const isTopLevel = !label.includes(".");
    if (isTopLevel) {
      assert.equal(schema.additionalProperties, false, `${label} object must set additionalProperties: false`);
      assert.ok(isRecord(schema.properties), `${label} object must declare properties`);
    }
    if (isRecord(schema.properties)) {
      for (const [k, prop] of Object.entries(schema.properties)) {
        assertLeanSchema(prop, `${label}.${k}`);
      }
    }
  } else if (schema.type === "array") {
    if (schema.items !== undefined) {
      assertLeanSchema(schema.items, `${label}[]`);
    }
  }
}

function assertMatchesSchema(value, schema, path = "$") {
  if (schema.const !== undefined) {
    assert.equal(value, schema.const, `${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }
  if (Array.isArray(schema.enum)) {
    assert.ok(schema.enum.includes(value), `${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }
  if (schema.type === "string") {
    assert.equal(typeof value, "string", `${path}: expected string, got ${typeof value}`);
    return;
  }
  if (schema.type === "number") {
    assert.ok(typeof value === "number" && Number.isFinite(value), `${path}: expected finite number, got ${JSON.stringify(value)}`);
    return;
  }
  if (schema.type === "boolean") {
    assert.equal(typeof value, "boolean", `${path}: expected boolean, got ${typeof value}`);
    return;
  }
  if (schema.type === "array") {
    assert.ok(Array.isArray(value), `${path}: expected array, got ${typeof value}`);
    for (let i = 0; i < value.length; i++) {
      assertMatchesSchema(value[i], schema.items, `${path}[${i}]`);
    }
    return;
  }
  if (schema.type === "object") {
    assert.ok(isRecord(value), `${path}: expected object, got ${typeof value}`);
    for (const req of schema.required ?? []) {
      assert.ok(Object.prototype.hasOwnProperty.call(value, req) && value[req] !== undefined, `${path}: missing required key ${req}`);
    }
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (schema.additionalProperties === false) {
        assert.ok(Object.prototype.hasOwnProperty.call(schema.properties, k), `${path}: unexpected additional property ${k}`);
      }
      if (schema.properties?.[k]) {
        assertMatchesSchema(v, schema.properties[k], `${path}.${k}`);
      }
    }
  }
}

function assertNoPrivateKeys(value, path = "$") {
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoPrivateKeys(item, `${path}[${i}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    assert.equal(PRIVATE_KEYS.has(key), false, `${path}.${key}: private key leaked into structuredContent`);
    assertNoPrivateKeys(item, `${path}.${key}`);
  }
}

async function execTool(tool, params, cwd) {
  const result = await tool.execute(`so-${tool.name}`, params, undefined, undefined, { cwd });
  assert.ok(result.structuredContent !== undefined, `${tool.name} must attach structuredContent`);
  assertMatchesSchema(result.structuredContent, tool.outputSchema, `${tool.name}.structuredContent`);
  assertNoPrivateKeys(result.structuredContent, `${tool.name}.structuredContent`);
  return result;
}

function git(cwd, ...args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

test("all 9 tools declare flat additionalProperties:false outputSchema rendering cleanly in tooltap", () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  for (const name of ALL_NINE_TOOLS) {
    const tool = pi.tool(name);
    const schema = tool.outputSchema;
    assert.ok(schema, `${name} must declare outputSchema`);
    assert.equal(schema.type, "object", `${name} outputSchema must be top-level object`);
    assert.equal(schema.anyOf, undefined, `${name} outputSchema must not use top-level anyOf`);
    assert.equal(schema.oneOf, undefined, `${name} outputSchema must not use top-level oneOf`);
    assertLeanSchema(schema, `${name}.outputSchema`);
    const rendered = describeObjectFields(schema, 1);
    assert.ok(rendered && rendered.length <= 640, `${name} describeObjectFields length ${rendered?.length} exceeds 640: ${rendered}`);
  }
});

test("read structuredContent handles single text, :raw (no hash), image (not in details), batch, invalid-call, and preserves single-file throws", async (t) => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "so-read-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  await writeFile(join(cwd, "sample.ts"), "export const answer = 42;\nexport const next = 43;\n");
  // Minimal valid 1x1 PNG
  const pngBytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
  await writeFile(join(cwd, "dot.png"), pngBytes);

  const readTool = pi.tool("read");

  // Single text read: hash present
  const single = await execTool(readTool, { path: "sample.ts" }, cwd);
  assert.equal(single.structuredContent.status, "success");
  assert.equal(single.structuredContent.path, "sample.ts");
  assert.match(single.structuredContent.hash, /^[0-9A-F]{8}$/);
  assert.equal(single.structuredContent.hash, single.details.tag);
  assert.equal(single.structuredContent.raw, false);
  assert.equal(single.structuredContent.complete, true);
  assert.match(single.structuredContent.text, /1:export const answer = 42;/);

  // Single :raw read on workspace file: v8.6 includes hash on workspace files (omitted on .cache/web/)
  const raw = await execTool(readTool, { path: "sample.ts:raw" }, cwd);
  assert.equal(raw.structuredContent.status, "success");
  assert.equal(raw.structuredContent.raw, true);
  assert.match(raw.structuredContent.hash, /^[0-9A-F]{8}$/, "v8.6 :raw workspace read carries hash");
  assert.equal(raw.structuredContent.text, "export const answer = 42;\nexport const next = 43;\n");

  // Single image read: image in structuredContent, NOT in details
  const img = await execTool(readTool, { path: "dot.png" }, cwd);
  assert.equal(img.structuredContent.status, "success");
  assert.deepEqual(img.structuredContent.image, {
    type: "image",
    data: pngBytes.toString("base64"),
    mimeType: "image/png",
  });
  assert.equal(img.details.image, undefined, "base64 image must not be duplicated into details");
  assert.equal(img.content[0].type, "image");

  // Batch read: files[] + complete + text, :raw omits hash, missing file reports error
  const batch = await execTool(readTool, { paths: ["sample.ts:1..2", "sample.ts:raw", "missing.ts"] }, cwd);
  assert.equal(batch.structuredContent.status, "warning");
  assert.equal(batch.structuredContent.complete, false);
  assert.ok(Array.isArray(batch.structuredContent.files));
  const shownFile = batch.structuredContent.files.find(f => f.status === "shown" && !f.raw);
  const rawFile = batch.structuredContent.files.find(f => f.raw === true);
  const errFile = batch.structuredContent.files.find(f => f.status === "error");
  assert.ok(shownFile?.hash, "shown non-raw batch file carries hash");
  assert.match(rawFile?.hash ?? "", /^[0-9A-F]{8}$/, "v8.6 raw batch workspace file carries hash");
  assert.ok(errFile?.error, "error batch file carries reason");

  // Invalid call: non-throwing error structuredContent
  const invalid = await execTool(readTool, {}, cwd);
  assert.equal(invalid.structuredContent.status, "error");
  assert.ok(invalid.structuredContent.error.length > 0);

  // Single-file missing file returns structured isError:true without uncaught throw (v8.6)
  const missingRes = await execTool(readTool, { path: "does-not-exist.ts" }, cwd);
  assert.equal(missingRes.isError, true);
  assert.equal(missingRes.structuredContent.ok, false);
  assert.match(missingRes.structuredContent.error ?? "", /file not found|ENOENT/i);
});

test("read.hash === edit.files[0].beforeHash and chaining next edit off edit.files[0].hash", async (t) => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "so-read-edit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  await writeFile(join(cwd, "counter.ts"), "export const count = 1;\n");
  const readTool = pi.tool("read");
  const editTool = pi.tool("edit");

  const r1 = await execTool(readTool, { path: "counter.ts" }, cwd);
  const h1 = r1.structuredContent.hash;
  assert.match(h1, /^[0-9A-F]{8}$/);

  const e1 = await execTool(editTool, { input: `[counter.ts#${h1}]\nREPLACE 1:\n+export const count = 2;` }, cwd);
  assert.equal(e1.structuredContent.status, "success");
  assert.equal(e1.structuredContent.files.length, 1);
  assert.equal(e1.structuredContent.files[0].beforeHash, h1, "read.hash must equal edit.files[0].beforeHash");
  const h2 = e1.structuredContent.files[0].hash;
  assert.match(h2, /^[0-9A-F]{8}$/);
  assert.notEqual(h2, h1);

  // Chain second edit directly from edit1's structuredContent hash
  const e2 = await execTool(editTool, { input: `[counter.ts#${h2}]\nREPLACE 1:\n+export const count = 3;` }, cwd);
  assert.equal(e2.structuredContent.status, "success");
  assert.equal(e2.structuredContent.files[0].beforeHash, h2);
  assert.match(e2.structuredContent.files[0].hash, /^[0-9A-F]{8}$/);

  // Invalid edit call returns structured error
  const invalid = await execTool(editTool, { input: "" }, cwd);
  assert.equal(invalid.structuredContent.status, "error");
  assert.deepEqual(invalid.structuredContent.files, []);
  assert.ok(invalid.structuredContent.error.length > 0);
});

test("write returns structured confirmation with hash and bytes, plus structured error on invalid call", async (t) => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "so-write-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const writeTool = pi.tool("write");
  const created = await execTool(writeTool, { path: "hello.ts", content: "export const hi = 'world';\n" }, cwd);
  assert.equal(created.structuredContent.status, "success");
  assert.equal(created.structuredContent.path, "hello.ts");
  assert.match(created.structuredContent.hash, /^[0-9A-F]{8}$/);
  assert.equal(created.structuredContent.bytes, Buffer.byteLength("export const hi = 'world';\n"));
  assert.match(created.structuredContent.text, /Created hello\.ts/);

  const invalid = await execTool(writeTool, { path: "hello.ts", content: "x", overwrite: false }, cwd);
  assert.equal(invalid.structuredContent.status, "error");
  assert.ok(invalid.structuredContent.error.length > 0);
});

test("find and ls return pure data structuredContent without text on success and error paths", async (t) => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "so-find-ls-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  await mkdir(join(cwd, "sub"));
  await writeFile(join(cwd, "alpha.ts"), "export const a = 1;\n");
  await writeFile(join(cwd, "sub", "beta.ts"), "export const b = 2;\n");

  const findTool = pi.tool("find");
  const found = await execTool(findTool, { pattern: "*.ts", scope: cwd }, cwd);
  assert.equal(found.structuredContent.status, "success");
  assert.equal(found.structuredContent.complete, true);
  assert.equal("text" in found.structuredContent, false, "find structuredContent must be pure data (no text)");
  assert.ok(found.structuredContent.entries.some(e => e.endsWith("alpha.ts")));
  assert.ok(found.structuredContent.entries.some(e => e.endsWith("beta.ts")));

  const findInvalid = await execTool(findTool, { pattern: "x", patterns: ["y"] }, cwd);
  assert.equal(findInvalid.structuredContent.status, "error");
  assert.deepEqual(findInvalid.structuredContent.entries, []);
  assert.ok(findInvalid.structuredContent.error.length > 0);

  const findFileScope = await execTool(findTool, { pattern: "*.ts", scope: join(cwd, "alpha.ts") }, cwd);
  assert.equal(findFileScope.structuredContent.status, "error");

  const lsTool = pi.tool("ls");
  const listed = await execTool(lsTool, { path: cwd, view: "list" }, cwd);
  assert.equal(listed.structuredContent.status, "success");
  assert.equal(listed.structuredContent.complete, true);
  assert.equal("text" in listed.structuredContent, false, "ls structuredContent must be pure data (no text)");
  assert.ok(listed.structuredContent.entries.some(e => e.endsWith("sub/")), "ls suffixes directories with /");
  assert.ok(listed.structuredContent.entries.some(e => e.endsWith("alpha.ts")));

  // DF-12 (v8.6): ls forgives depth when view is "list"; invalid view still returns error
  const lsForgiven = await execTool(lsTool, { path: cwd, view: "list", depth: 3 }, cwd);
  assert.equal(lsForgiven.structuredContent.status, "success");
  const lsInvalid = await execTool(lsTool, { path: cwd, view: "bogus" }, cwd);
  assert.equal(lsInvalid.structuredContent.status, "error");
  assert.deepEqual(lsInvalid.structuredContent.entries, []);
  assert.ok(lsInvalid.structuredContent.error.length > 0);
});

test("grep returns pure data in matches mode, curated text in ranked mode, and structured error on invalid call", async (t) => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "so-grep-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  await writeFile(join(cwd, "target.ts"), "export function computeNeedle(x: number) {\n  return x + 1;\n}\n");

  const grepTool = pi.tool("grep");

  const matches = await execTool(grepTool, { pattern: "computeNeedle", paths: cwd, output: "matches", syntax: "literal" }, cwd);
  assert.equal(matches.structuredContent.status, "success");
  assert.equal(matches.structuredContent.mode, "matches");
  assert.equal(matches.structuredContent.complete, true);
  assert.equal(matches.structuredContent.text, matches.content[0].text, "grep matches mode includes rendered text for codemode parity");
  assert.equal(matches.structuredContent.matches.length, 1);
  assert.equal(matches.structuredContent.matches[0].line, 1);
  assert.match(matches.structuredContent.matches[0].text, /computeNeedle/);

  const ranked = await execTool(grepTool, { pattern: "computeNeedle", paths: cwd, output: "ranked" }, cwd);
  assert.equal(ranked.structuredContent.mode, "ranked");
  assert.ok(["success", "warning"].includes(ranked.structuredContent.status));
  assert.equal(typeof ranked.structuredContent.text, "string");
  assert.match(ranked.structuredContent.text, /computeNeedle/);

  const invalid = await execTool(grepTool, { pattern: "computeNeedle", output: "matches", syntax: "symbol" }, cwd);
  assert.equal(invalid.structuredContent.status, "error");
  assert.equal(invalid.structuredContent.mode, "matches");
  assert.equal(invalid.structuredContent.complete, false);
  assert.ok(invalid.structuredContent.error.length > 0);
});

test("diff returns structured view, changed files, and curated text across direct, git, and error paths", async (t) => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "so-diff-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  await writeFile(join(cwd, "a.txt"), "one\ntwo\n");
  await writeFile(join(cwd, "b.txt"), "one\nthree\n");

  const diffTool = pi.tool("diff");

  const direct = await execTool(diffTool, { a: "a.txt", b: "b.txt", view: "patch" }, cwd);
  assert.equal(direct.structuredContent.status, "success");
  assert.equal(direct.structuredContent.view, "patch");
  assert.equal(direct.structuredContent.complete, true);
  assert.deepEqual(direct.structuredContent.changed, ["a.txt", "b.txt"]);
  assert.match(direct.structuredContent.text, /three/);

  const nonGit = await execTool(diffTool, { root: cwd, view: "summary" }, cwd);
  assert.equal(nonGit.structuredContent.status, "error");
  assert.deepEqual(nonGit.structuredContent.changed, []);
  assert.ok(nonGit.structuredContent.error.length > 0);

  const invalid = await execTool(diffTool, { a: "a.txt", view: "patch" }, cwd);
  assert.equal(invalid.structuredContent.status, "error");
  assert.ok(invalid.structuredContent.error.length > 0);

  // Initialize git repo and verify summary + patch + review
  git(cwd, "init");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  await writeFile(join(cwd, "tracked.ts"), "export const x = 1;\n");
  git(cwd, "add", "tracked.ts");
  git(cwd, "commit", "-m", "init");
  await writeFile(join(cwd, "tracked.ts"), "export const x = 2;\n");

  const summary = await execTool(diffTool, { root: cwd, view: "summary", source: "uncommitted" }, cwd);
  assert.equal(summary.structuredContent.view, "summary");
  assert.ok(summary.structuredContent.changed.includes("tracked.ts"));

  const patch = await execTool(diffTool, { root: cwd, view: "patch", source: "uncommitted" }, cwd);
  assert.equal(patch.structuredContent.status, "success");
  assert.equal(patch.structuredContent.view, "patch");
  assert.deepEqual(patch.structuredContent.changed, ["tracked.ts"]);
});

test("lsp_validate and docs_search return valid structuredContent on execution, error, and projection paths", async (t) => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "so-lsp-docs-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  await writeFile(join(cwd, "notes.txt"), "hello\n");

  // lsp_validate invalid call & start error & unsupported file
  const lspTool = pi.tool("lsp_validate");
  const lspInvalid = await execTool(lspTool, { paths: [] }, cwd);
  assert.equal(lspInvalid.structuredContent.status, "error");
  assert.equal(lspInvalid.structuredContent.clean, false);
  assert.equal(lspInvalid.structuredContent.checked, 0);
  assert.ok(lspInvalid.structuredContent.error.length > 0);

  const lspBadRoot = await execTool(lspTool, { paths: ["notes.txt"], root: join(cwd, "nonexistent-root") }, cwd);
  assert.equal(lspBadRoot.structuredContent.status, "error");
  assert.equal(lspBadRoot.structuredContent.clean, false);
  assert.ok(lspBadRoot.structuredContent.error.length > 0);

  // Unit-check structuredLspResult projection for clean + diagnostics
  const lspClean = structuredLspResult([{ path: "a.ts", status: "clean", diagnostics: [] }]);
  assertMatchesSchema(lspClean, LSP_VALIDATE_OUTPUT_SCHEMA);
  assertNoPrivateKeys(lspClean);
  assert.deepEqual(lspClean, { ok: true, status: "success", clean: true, checked: 1, errors: 0, files: [{ path: "a.ts", status: "clean" }], skipped: [] });

  const lspDiag = structuredLspResult([
    {
      path: "b.ts",
      status: "diagnostics",
      diagnostics: [{ severity: 1, message: "Cannot find name 'x'", range: { start: { line: 4, character: 2 } } }],
    },
  ]);
  assertMatchesSchema(lspDiag, LSP_VALIDATE_OUTPUT_SCHEMA);
  assertNoPrivateKeys(lspDiag);
  assert.equal(lspDiag.ok, false);
  assert.equal(lspDiag.status, "error");
  assert.equal(lspDiag.clean, false);
  assert.equal(lspDiag.checked, 1);
  assert.equal(lspDiag.errors, 1);
  assert.deepEqual(lspDiag.files[0].diagnostics, [{ line: 5, column: 3, severity: 1, message: "Cannot find name 'x'" }]);

  // docs_search invalid call & unavailable index
  const docsTool = pi.tool("docs_search");
  const docsInvalid = await execTool(docsTool, { query: "" }, cwd);
  assert.equal(docsInvalid.structuredContent.status, "error");
  assert.deepEqual(docsInvalid.structuredContent.hits, []);
  assert.ok(docsInvalid.structuredContent.error.length > 0);

  // v8.6: zero-config owned docs index auto-indexes plain workspace dirs and proves literal absence cleanly
  const docsAutoEmpty = await execTool(docsTool, { query: "test concept", scope: cwd }, cwd);
  assert.equal(docsAutoEmpty.structuredContent.status, "success");
  assert.deepEqual(docsAutoEmpty.structuredContent.hits, []);
  assert.equal(docsAutoEmpty.structuredContent.corpus?.exhaustiveLiteralZero, true);

  // Unit-check structuredDocsSearchResult preserves exact read_selector
  const docsProjected = structuredDocsSearchResult({
    status: "success",
    complete: true,
    page: 1,
    totalPages: 1,
    items: [
      {
        path: "docs/harness-doctrine.md",
        readSelector: "docs/harness-doctrine.md::navigation-harness-doctrine/evidence#2",
        label: "Evidence",
        startLine: 10,
        endLine: 45,
        finalScore: 0.91234,
      },
    ],
  });
  assertMatchesSchema(docsProjected, DOCS_SEARCH_OUTPUT_SCHEMA);
  assertNoPrivateKeys(docsProjected);
  assert.equal(docsProjected.hits[0].selector, "docs/harness-doctrine.md::navigation-harness-doctrine/evidence#2");
  assert.equal(docsProjected.hits[0].lines, "10..45");
  assert.equal(docsProjected.hits[0].score, 0.9123);
});
