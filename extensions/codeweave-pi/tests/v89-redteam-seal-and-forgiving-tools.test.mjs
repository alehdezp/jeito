import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { applyPatch } from "../src/core/patch-apply.ts";
import { resolveFrameRead } from "../src/core/frame-read.ts";
import { isDangerousScanRoot } from "../src/core/navigation-config.ts";
import { shutdownLspValidation, validateLspPaths } from "../src/core/lsp-validation.ts";
import { computeTag } from "../src/core/snapshot-store.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerWriteTool } from "../src/tools/write.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { buildImplicitContractTrace, parseImplicitContractQuery } from "../src/core/spine-trace.ts";
import { callPiNav } from "../src/core/pi-nav-native.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) { tools.set(def.name, def); },
    on() {},
    appendEntry() {},
  };
}

function createFakeFrameDir(stateHome, sessionId, frameId, content, format = "text") {
  const dir = join(stateHome, "frames", sessionId);
  mkdirSync(dir, { recursive: true });
  const blobPath = join(dir, `${frameId.replace(/[^A-Za-z0-9_-]/g, "_")}.txt`);
  writeFileSync(blobPath, content, "utf8");
  const dbPath = join(dir, "frames.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS frames (
      canonical_id TEXT PRIMARY KEY,
      meta_json TEXT,
      aliases TEXT,
      created_ms INTEGER
    );
  `);
  const metaJson = JSON.stringify({
    canonicalId: frameId,
    format,
    storage: "file",
    blobPath,
    bytes: Buffer.byteLength(content, "utf8"),
  });
  db.prepare("INSERT OR REPLACE INTO frames (canonical_id, meta_json, aliases, created_ms) VALUES (?, ?, ?, ?)")
    .run(frameId, metaJson, "[]", Date.now());
  db.close();
  return { dir, blobPath };
}

test.after(async () => {
  await shutdownLspValidation();
});

test("RT-01 & RT-02: AST REPLACE BODY survives regex /['\"]/ & /\\}/g and never splits sequential { ... }\\n{ ... } blocks", async (t) => {
  const cwd = makeTempDir("v89-rt01-02-");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const filePath = join(cwd, "regex-and-blocks.ts");
  const original = [
    "export function parseToken(x: string): number {",
    "  if (/['\"]/.test(x) || /\\}/g.test(x)) {",
    "    return 1;",
    "  }",
    "  const tpl = `nested:${({ a: 1 }).a}`;",
    "  return tpl.length;",
    "}",
    "",
  ].join("\n");
  writeFileSync(filePath, original, "utf8");
  const tag1 = computeTag(original);

  // RT-01: AST body locator ignores regex quotes & closing braces inside regexes
  const res1 = await applyPatch({
    cwd,
    patch: [
      `[regex-and-blocks.ts#${tag1}]`,
      "REPLACE BODY parseToken:",
      "+  if (/['\"`]/.test(x)) return 42;",
      "+  return x.length;",
    ].join("\n"),
    computeImpactHint: async () => undefined,
    isLspWarm: () => false,
  });
  assert.equal(res1.details.status, "success", res1.text);
  const after1 = readFileSync(filePath, "utf8");
  assert.match(after1, /export function parseToken\(x: string\): number \{\n  if \(\/\['"`\]\/\.test\(x\)\) return 42;\n  return x\.length;\n\}/);

  // RT-02: sequential top-level blocks in replacement body MUST NOT be unwrapped as a single outer `{ ... }`
  const tag2 = computeTag(after1);
  const res2 = await applyPatch({
    cwd,
    patch: [
      `[regex-and-blocks.ts#${tag2}]`,
      "REPLACE BODY parseToken:",
      "+  {",
      "+    const stage1 = x.trim();",
      "+    void stage1;",
      "+  }",
      "+  {",
      "+    return 2;",
      "+  }",
    ].join("\n"),
    computeImpactHint: async () => undefined,
    isLspWarm: () => false,
  });
  assert.equal(res2.details.status, "success", res2.text);
  const after2 = readFileSync(filePath, "utf8");
  assert.match(after2, /export function parseToken\(x: string\): number \{\n  \{\n    const stage1 = x\.trim\(\);\n    void stage1;\n  \}\n  \{\n    return 2;\n  \}\n\}/);
});

test("RT-07: REPLACE BODY works cleanly on @decorator TS methods and overloaded TypeScript functions", async (t) => {
  const cwd = makeTempDir("v89-rt07-");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const filePath = join(cwd, "decorated-and-overloaded.ts");
  const original = [
    "function log(_t: unknown, _k: string, d: PropertyDescriptor) { return d; }",
    "",
    "export class Service {",
    "  @log",
    "  handle(x: string): number {",
    "    return x.length;",
    "  }",
    "}",
    "",
    "export function parse(x: string): number;",
    "export function parse(x: number): string;",
    "export function parse(x: string | number): number | string {",
    "  return typeof x === 'string' ? x.length : String(x);",
    "}",
    "",
  ].join("\n");
  writeFileSync(filePath, original, "utf8");
  const tag1 = computeTag(original);

  // 1. Decorated TS method
  const decRes = await applyPatch({
    cwd,
    patch: [
      `[decorated-and-overloaded.ts#${tag1}]`,
      "REPLACE BODY Service.handle:",
      "+    return x.trim().length + 1;",
    ].join("\n"),
    computeImpactHint: async () => undefined,
    isLspWarm: () => false,
  });
  assert.equal(decRes.details.status, "success", decRes.text);
  const afterDec = readFileSync(filePath, "utf8");
  assert.match(afterDec, /@log\n  handle\(x: string\): number \{\n    return x\.trim\(\)\.length \+ 1;\n  \}/);

  // 2. Overloaded TS function
  const tag2 = computeTag(afterDec);
  const ovRes = await applyPatch({
    cwd,
    patch: [
      `[decorated-and-overloaded.ts#${tag2}]`,
      "REPLACE BODY parse:",
      "+  return typeof x === 'string' ? x.length * 2 : `n:${x}`;",
    ].join("\n"),
    computeImpactHint: async () => undefined,
    isLspWarm: () => false,
  });
  assert.equal(ovRes.details.status, "success", ovRes.text);
  const afterOv = readFileSync(filePath, "utf8");
  assert.match(afterOv, /export function parse\(x: string\): number;\nexport function parse\(x: number\): string;\nexport function parse\(x: string \| number\): number \| string \{\n  return typeof x === 'string' \? x\.length \* 2 : `n:\$\{x\}`;\n\}/);
});

test("RT-03: looksLikeFrameUri fails closed on traversal URIs (frame:../../.env, sa:../../../../etc/passwd) with 0 #HASH minted", async (t) => {
  const root = makeTempDir("v89-rt03-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sub = join(root, "a", "b");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(root, ".env"), "SECRET_TOKEN=super-secret-value\n", "utf8");
  writeFileSync(join(sub, "ok.txt"), "hello world\n", "utf8");

  const pi = makeFakePi();
  registerReadTool(pi);
  const readTool = pi.tools.get("read");

  for (const badUri of ["frame:../../.env", "sa:../../../../etc/passwd", "ev_../../.env"]) {
    const res = await readTool.execute("rt03-single", { path: badUri }, undefined, undefined, { cwd: sub });
    assert.equal(res.isError, true, `expected error for ${badUri}`);
    const text = res.content[0].text;
    assert.match(text, /Invalid or out-of-bounds frame URI/i, text);
    assert.doesNotMatch(text, /SECRET_TOKEN|root:/);
    assert.doesNotMatch(text, /#[A-F0-9]{8}\]/, "must mint ZERO edit #HASH");
  }

  // Batch paths[] must also fail closed on bad frame URIs while still delivering sibling ok.txt
  const batchRes = await readTool.execute(
    "rt03-batch",
    { paths: ["frame:../../.env", "sa:../../../../etc/passwd", "ok.txt"] },
    undefined,
    undefined,
    { cwd: sub },
  );
  const batchText = batchRes.content[0].text;
  assert.match(batchText, /Invalid or out-of-bounds frame URI/i);
  assert.doesNotMatch(batchText, /SECRET_TOKEN|root:/);
  assert.match(batchText, /hello world/);
});

test("RT-06: CommonMark 4-backtick outer fence suppresses nested 3-backtick fake # heading in frame markdown", async (t) => {
  const cwd = makeTempDir("v89-rt06-cwd-");
  const stateHome = makeTempDir("v89-rt06-state-");
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  const md = [
    "# Report",
    "",
    "````markdown",
    "```md",
    "# Fake Heading Inside Nested Fence",
    "fake body",
    "```",
    "````",
    "",
    "## Real Section",
    "real content line",
    "",
  ].join("\n");
  createFakeFrameDir(stateHome, "rt06-sess", "sa:report", md, "text");

  const fakeRes = resolveFrameRead({
    rawPath: "sa:report::fake-heading-inside-nested-fence#1",
    cwd,
    sessionId: "rt06-sess",
    stateHome,
  });
  assert.ok(fakeRes);
  assert.doesNotMatch(fakeRes.text, /Within: # Fake Heading/i);
  assert.match(fakeRes.text, /was not found|real-section/i);
  assert.doesNotMatch(fakeRes.text, /fake-heading-inside-nested-fence#1.*\(5\.\./);

  const realRes = resolveFrameRead({
    rawPath: "sa:report::report/real-section#2",
    cwd,
    sessionId: "rt06-sess",
    stateHome,
  });
  assert.equal(realRes?.kind, "handled");
  assert.match(realRes?.text ?? "", /real content line/);
});

test("4d9ac75 wire: buildImplicitContractTrace queries native SQLite @contract graph first (including const-folded keys)", async (t) => {
  const cwd = makeTempDir("v89-contract-wire-");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(
    join(cwd, "src", "reader.ts"),
    [
      'const TAB_PARAM = "panelTab";',
      "export function readTab() {",
      "  const sp = new URLSearchParams(globalThis.location?.search ?? '');",
      "  return sp.get(TAB_PARAM);",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(cwd, "src", "writer.ts"),
    [
      "export function setTab(val: string) {",
      "  const params = new URLSearchParams(globalThis.location?.search ?? '');",
      '  params.set("panelTab", val);',
      "  return params.toString();",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  await callPiNav({ root: cwd, operation: "pi_nav_graph_sync", args: {}, timeoutMs: 10_000 }).catch(() => undefined);
  const spec = parseImplicitContractQuery("?panelTab");
  assert.ok(spec);
  const trace = await buildImplicitContractTrace({ contract: spec, cwd });
  assert.equal(trace.ok, true, trace.text);
  assert.ok(trace.writers.some(w => w.path.includes("writer.ts")), `writers: ${JSON.stringify(trace.writers)}`);
  assert.ok(trace.readers.some(r => r.path.includes("reader.ts")), `readers: ${JSON.stringify(trace.readers)}`);
});

test("Part 2: Forgiving edit (Markdown bullets + [Issue #123] links), write(overwrite:false + fromFrame), read/lsp globs, refs target[] & non-git cross-folder", async (t) => {
  const cwd = makeTempDir("v89-forgiving-main-");
  const extDir = makeTempDir("v89-forgiving-ext-");
  const stateHome = makeTempDir("v89-forgiving-state-");
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(extDir, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  // 1. Markdown `- bullet` & `[Issue #123](...)` in edit (INSERT AFTER, MATCH/WITH, unprefixed REPLACE N..M:)
  const mdPath = join(cwd, "CHANGELOG.md");
  const mdOrig = "# Notes\n- old item\nSee [Issue #100](https://example.com/100)\n";
  writeFileSync(mdPath, mdOrig, "utf8");
  const mdTag = computeTag(mdOrig);
  const mdEdit = await applyPatch({
    cwd,
    patch: [
      `[CHANGELOG.md#${mdTag}]`,
      "MATCH:",
      "See [Issue #100](https://example.com/100)",
      "WITH:",
      "See [Issue #123](https://example.com/123)",
      "INSERT AFTER 2:",
      "- added bullet without plus",
    ].join("\n"),
    computeImpactHint: async () => undefined,
    isLspWarm: () => false,
  });
  assert.equal(mdEdit.details.status, "success", mdEdit.text);
  const mdAfter = readFileSync(mdPath, "utf8");
  assert.match(mdAfter, /See \[Issue #123\]\(https:\/\/example\.com\/123\)/);
  assert.match(mdAfter, /- old item\n- added bullet without plus/);

  const mdTag2 = computeTag(mdAfter);
  const mdReplaceBullet = await applyPatch({
    cwd,
    patch: [
      `[CHANGELOG.md#${mdTag2}]`,
      "REPLACE 2:",
      "- replaced bullet cleanly",
    ].join("\n"),
    computeImpactHint: async () => undefined,
    isLspWarm: () => false,
  });
  assert.equal(mdReplaceBullet.details.status, "success", mdReplaceBullet.text);
  assert.match(readFileSync(mdPath, "utf8"), /- replaced bullet cleanly/);

  // 2. write({ overwrite: false }) creates when absent, refuses when exists without mutating
  const pi = makeFakePi();
  registerWriteTool(pi);
  registerReadTool(pi);
  registerRefsTool(pi);
  registerDocsSearchTool(pi);
  const writeTool = pi.tools.get("write");
  const readTool = pi.tools.get("read");
  const refsTool = pi.tools.get("refs");

  const w1 = await writeTool.execute("w1", { path: "fresh.txt", content: "v1\n", overwrite: false }, undefined, undefined, { cwd });
  assert.equal(w1.isError, false, w1.content[0].text);
  assert.equal(readFileSync(join(cwd, "fresh.txt"), "utf8"), "v1\n");

  const w2 = await writeTool.execute("w2", { path: "fresh.txt", content: "v2\n", overwrite: false }, undefined, undefined, { cwd });
  assert.equal(w2.isError, true);
  assert.match(w2.content[0].text, /already exists/i);
  assert.equal(readFileSync(join(cwd, "fresh.txt"), "utf8"), "v1\n");

  // 3. read("src/*.ts:skeleton") glob expansion preserving :skeleton
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "alpha.ts"), "export function alphaFn(x: number): number {\n  return x + 1;\n}\n", "utf8");
  writeFileSync(join(cwd, "src", "beta.ts"), "import { alphaFn } from './alpha.ts';\nexport function betaFn(y: number): number {\n  return alphaFn(y) * 2;\n}\n", "utf8");

  const globRead = await readTool.execute("r-glob", { path: "src/*.ts:skeleton" }, undefined, undefined, { cwd });
  assert.equal(globRead.isError ?? false, false, globRead.content[0].text);
  assert.match(globRead.content[0].text, /alphaFn/);
  assert.match(globRead.content[0].text, /betaFn/);
  assert.match(globRead.content[0].text, /Skeleton/);

  // 4. lsp_validate glob expansion + non-throwing overflow cap
  const lspGlob = await validateLspPaths({ cwd, paths: ["src/**/*.ts"], limit: 1 });
  assert.equal(lspGlob.files.length, 1);
  assert.match(lspGlob.text, /exceeded limit=1/i);

  // 5. refs({ target: ["src/alpha.ts", "src/beta.ts"] }) promotes to queries[] subgraph fusion
  const refsBatch = await refsTool.execute(
    "refs-arr",
    { target: ["src/alpha.ts", "src/beta.ts"] },
    undefined,
    undefined,
    { cwd },
  );
  assert.equal(refsBatch.isError ?? false, false, refsBatch.content[0].text);
  assert.equal(refsBatch.details.mode, "subgraph_fusion");

  // 6. Cross-folder non-git refs without explicit cwd + isDangerousScanRoot allows /tmp subdirs
  assert.equal(isDangerousScanRoot(extDir), false);
  writeFileSync(join(extDir, "util.ts"), "export function extHelper(n: number) { return n + 10; }\n", "utf8");
  writeFileSync(join(extDir, "main.ts"), "import { extHelper } from './util.ts';\nexport const out = extHelper(5);\n", "utf8");

  const extRefs = await refsTool.execute(
    "refs-ext",
    { target: `${join(extDir, "util.ts")}::extHelper` },
    undefined,
    undefined,
    { cwd },
  );
  assert.equal(extRefs.isError ?? false, false, extRefs.content[0].text);
  assert.match(extRefs.content[0].text, /main\.ts|extHelper/);

  // 7. write({ fromFrame }) transfers frame content directly without crashing on obsolete param check
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = stateHome;
  try {
    createFakeFrameDir(stateHome, "v89-wf-sess", "sa:draft", "export const fromFrameOk = true;\n", "text");
    const wfRes = await writeTool.execute(
      "w-frame",
      { path: "from-frame.ts", fromFrame: "sa:draft" },
      undefined,
      undefined,
      { cwd, sessionManager: { getSessionId: () => "v89-wf-sess" } },
    );
    assert.equal(wfRes.isError, false, wfRes.content[0].text);
    assert.equal(readFileSync(join(cwd, "from-frame.ts"), "utf8"), "export const fromFrameOk = true;\n");
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
  }
});
