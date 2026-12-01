import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerEditTool } from "../src/tools/edit.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerFindTool, findParams } from "../src/tools/find.ts";
import { registerLsTool, lsParams } from "../src/tools/ls.ts";
import { readParams } from "../src/tools/read.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";
import { commitShadowEdit, forkShadowEdits, shadowStore, simulateShadowEdit } from "../src/core/shadow-workspace.ts";
import { openDocsDatabase, ensureDocsSchema, rerankCandidatesWithSystemOne } from "../src/core/docs-engine.ts";
import { getLSPService, initLSPConfig, resetLSPService, shutdownAllLspServices, withVirtualLspOverlay } from "../src/core/lsp-client.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { syncQmdDocs } from "../src/core/qmd-docs-search.ts";
import { defaultDocsCacheDbPath } from "../src/core/docs-engine.ts";
import { findAffectedTests, synthesizeTestRunnerCommand } from "../src/core/affected-tests.ts";
import { buildDocsClaimsLedger, formatDocsClaimsLedger } from "../src/core/docs-claims-view.ts";
import { graphCallers } from "../src/core/graph-primitives.ts";
import { refactorRenameSymbol } from "../src/core/refactor-rename.ts";
import { pathToFileURL } from "node:url";
function makeTempRepo(prefix = "jeito-wave-c1-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

function createHarness(cwd) {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    getActiveTools() {
      return [...tools.keys()];
    },
    setActiveTools() {},
    on() {},
  };
  registerEditTool(pi);
  registerReadTool(pi);
  registerGrepTool(pi);
  registerRefsTool(pi);
  registerDocsSearchTool(pi);
  registerFindTool(pi);
  const ctx = {
    cwd,
    sessionManager: {
      getSessionId: () => `test-session-${cwd}`,
      getBranch: () => [],
      getCwd: () => cwd,
    },
  };
  const call = async (name, args) => {
    const def = tools.get(name);
    assert.ok(def, `tool ${name} registered`);
    return def.execute(`call-${name}-${Math.random().toString(36).slice(2)}`, args, undefined, undefined, ctx);
  };
  return { tools, call, ctx };
}

test("1. Symbol-addressed edit (REPLACE/INSERT/DELETE SYMBOL + Parent.method + ambiguity refusal) & post-edit [Symbols:] map", async () => {
  const dir = makeTempRepo("wave-c1-sym-");
  try {
    const srcDir = join(dir, "src");
    mkdirSync(srcDir, { recursive: true });
    const file = join(srcDir, "calc.ts");
    const initial = [
      "export function alpha(x: number): number {",
      "  return x + 1;",
      "}",
      "",
      "export class Calc {",
      "  add(a: number, b: number): number {",
      "    return a + b;",
      "  }",
      "  sub(a: number, b: number): number {",
      "    return a - b;",
      "  }",
      "}",
      "",
      "export function omega(): number {",
      "  return 99;",
      "}",
      "",
    ].join("\n");
    writeFileSync(file, initial, "utf8");

    const { call } = createHarness(dir);
    const readRes = await call("read", { path: "src/calc.ts" });
    const tag = readRes.structuredContent.hash;
    assert.ok(tag);

    // REPLACE SYMBOL alpha + REPLACE SYMBOL Calc.add
    const editRes = await call("edit", {
      input: [
        `[src/calc.ts#${tag}]`,
        "REPLACE SYMBOL alpha:",
        "+export function alpha(x: number): number {",
        "+  const doubled = x * 2;",
        "+  return doubled + 1;",
        "+}",
        "REPLACE SYMBOL Calc.add:",
        "+  add(a: number, b: number): number {",
        "+    return a + b + 10;",
        "+  }",
      ].join("\n"),
    });
    assert.equal(editRes.isError, false, editRes.content[0].text);
    const text = editRes.content[0].text;
    assert.match(text, /\[Symbols:.*alpha 1\.\.4.*Calc\.add/s, `expected updated [Symbols:] map in receipt:\n${text}`);

    const after1 = readFileSync(file, "utf8");
    assert.ok(after1.includes("const doubled = x * 2;"));
    assert.ok(after1.includes("return a + b + 10;"));

    // INSERT AFTER SYMBOL omega + DELETE SYMBOL Calc.sub
    const tag2 = editRes.structuredContent.files[0].hash;
    const editRes2 = await call("edit", {
      input: [
        `[src/calc.ts#${tag2}]`,
        "DELETE SYMBOL Calc.sub",
        "INSERT AFTER SYMBOL omega:",
        "+export function tail(): string {",
        "+  return \"done\";",
        "+}",
      ].join("\n"),
    });
    assert.equal(editRes2.isError, false, editRes2.content[0].text);
    const after2 = readFileSync(file, "utf8");
    assert.ok(!after2.includes("sub(a: number"));
    assert.ok(after2.includes("export function tail()"));
    assert.match(editRes2.content[0].text, /\[Symbols:.*tail /);

    // Ambiguity refusal with candidate line ranges
    const dupFile = join(srcDir, "dup.ts");
    writeFileSync(
      dupFile,
      "class A {\n  run() { return 1; }\n}\nclass B {\n  run() { return 2; }\n}\n",
      "utf8",
    );
    const dupRead = await call("read", { path: "src/dup.ts" });
    const dupEdit = await call("edit", {
      input: `[src/dup.ts#${dupRead.structuredContent.hash}]\nREPLACE SYMBOL run:\n+  run() { return 3; }`,
    });
    assert.equal(dupEdit.isError, true);
    assert.match(dupEdit.content[0].text, /symbol_ambiguous/i);
    assert.match(dupEdit.content[0].text, /A\.run \(2\.\.2\)/);
    assert.match(dupEdit.content[0].text, /B\.run \(5\.\.5\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. Counterfactual Shadow Workspace (shadow:true 0 disk writes, brokenCallers, cycle delta, fork, commitShadow, stale refusal)", async () => {
  const dir = makeTempRepo("wave-c1-shadow-");
  try {
    const srcDir = join(dir, "src");
    mkdirSync(srcDir, { recursive: true });
    const aPath = join(srcDir, "a.ts");
    const bPath = join(srcDir, "b.ts");
    const aOrig = "import { helper } from './b.ts';\nexport function runA() {\n  return helper();\n}\n";
    const bOrig = "export function helper() {\n  return 42;\n}\n";
    writeFileSync(aPath, aOrig, "utf8");
    writeFileSync(bPath, bOrig, "utf8");

    await graphSyncWithPiNav({ root: dir, force: true });

    const { call } = createHarness(dir);
    const readB = await call("read", { path: "src/b.ts" });
    const bHash = readB.structuredContent.hash;
    const mtimeBefore = statSync(bPath).mtimeMs;

    // 2a. Shadow edit introducing BOTH a broken caller (renaming helper) AND a runtime cycle (b -> a -> b)
    const simBad = await call("edit", {
      shadow: true,
      input: [
        `[src/b.ts#${bHash}]`,
        "REPLACE 1..3:",
        "+import { runA } from './a.ts';",
        "+export function renamedHelper() {",
        "+  return runA();",
        "+}",
      ].join("\n"),
    });
    assert.equal(simBad.isError, false, simBad.content[0].text);
    // Zero disk writes!
    assert.equal(readFileSync(bPath, "utf8"), bOrig, "shadow:true must NOT mutate disk");
    assert.equal(statSync(bPath).mtimeMs, mtimeBefore, "shadow:true must NOT touch mtime");
    assert.match(simBad.structuredContent.shadowId, /^shd_[0-9a-f]{8}$/);
    const sc = simBad.structuredContent.scorecard;
    assert.equal(sc.syntax.ok, true);
    assert.equal(sc.brokenCallers.length, 1, `expected broken caller for removed helper: ${JSON.stringify(sc)}`);
    assert.equal(sc.brokenCallers[0].callerFile, "src/a.ts");
    assert.equal(sc.brokenCallers[0].symbol, "helper");
    assert.equal(sc.cycles.cyclesAdded.length, 1, `expected counterfactual runtime cycle added: ${JSON.stringify(sc.cycles)}`);

    // 2b. shadow.fork comparing risky planA (breaks caller + adds cycle) vs clean planB
    const forked = await forkShadowEdits({
      cwd: dir,
      sessionId: `test-session-${dir}`,
      plans: {
        planA: `[src/b.ts#${bHash}]\nREPLACE 1..3:\n+import { runA } from './a.ts';\n+export function renamedHelper() { return runA(); }`,
        planB: `[src/b.ts#${bHash}]\nREPLACE 1..3:\n+export function helper() {\n+  return 100;\n+}`,
      },
      prewarmColdLsp: false,
    });
    assert.equal(forked.ok, true);
    assert.equal(forked.recommended, "planB", `expected planB recommended over cyclic/broken planA:\n${forked.text}`);
    assert.equal(readFileSync(bPath, "utf8"), bOrig, "fork must perform 0 disk writes");

    // 2c. Commit clean planB via edit({ commitShadow })
    const planBShadowId = forked.plans.find(p => p.name === "planB").shadowId;
    const committed = await call("edit", { commitShadow: planBShadowId });
    assert.equal(committed.isError, false, committed.content[0].text);
    assert.ok(readFileSync(bPath, "utf8").includes("return 100;"));

    // 2d. Stale pre-image refusal: planA's pre-image #HASH is now stale after planB landed!
    const planAShadowId = forked.plans.find(p => p.name === "planA").shadowId;
    const staleCommit = await call("edit", { commitShadow: planAShadowId });
    assert.equal(staleCommit.isError, true);
    assert.match(staleCommit.content[0].text, /stale_preimage/);
    assert.ok(readFileSync(bPath, "utf8").includes("return 100;"), "stale commit must NOT write disk");
  } finally {
    shadowStore.clearSession(`test-session-${dir}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Virtual LSP overlay unconditionally restores openDocs to real disk bytes (even when fn throws) & skips cold cleanly", async () => {
  const dir = makeTempRepo("wave-c1-vlsp-");
  try {
    // 3a. Cold skip check (no warm server registered)
    resetLSPService();
    const coldFile = join(dir, "cold.ts");
    writeFileSync(coldFile, "export const x: number = 1;\n", "utf8");
    const coldResult = await withVirtualLspOverlay(
      [{ filePath: coldFile, content: "export const x: number = 'bad';\n", beforeContent: "export const x: number = 1;\n" }],
      async (ov) => ov.status,
      { root: dir, prewarmCold: false },
    );
    assert.equal(coldResult, "cold_skipped");

    // 3b. Warm fake stdio LSP server: verifies virtual error detection + unconditional openDocs restore in finally!
    mkdirSync(join(dir, ".pi"), { recursive: true });
    const fakeServer = join(dir, "fake-lsp.mjs");
    writeFileSync(
      fakeServer,
      [
        "let buf = Buffer.alloc(0);",
        "const docs = new Map();",
        "function send(msg) {",
        "  const body = Buffer.from(JSON.stringify(msg), 'utf8');",
        "  process.stdout.write(`Content-Length: ${body.length}\\r\\n\\r\\n`);",
        "  process.stdout.write(body);",
        "}",
        "function publish(uri, text) {",
        "  const diags = text.includes('BROKEN_TYPE') ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } }, severity: 1, message: 'virtual type error' }] : [];",
        "  send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: diags } });",
        "}",
        "process.stdin.on('data', chunk => {",
        "  buf = Buffer.concat([buf, chunk]);",
        "  while (true) {",
        "    const idx = buf.indexOf('\\r\\n\\r\\n');",
        "    if (idx < 0) break;",
        "    const hdr = buf.slice(0, idx).toString('utf8');",
        "    const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);",
        "    if (!m) break;",
        "    const len = Number(m[1]);",
        "    if (buf.length < idx + 4 + len) break;",
        "    const msg = JSON.parse(buf.slice(idx + 4, idx + 4 + len).toString('utf8'));",
        "    buf = buf.slice(idx + 4 + len);",
        "    if (msg.method === 'initialize') {",
        "      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true } } });",
        "    } else if (msg.method === 'shutdown') {",
        "      send({ jsonrpc: '2.0', id: msg.id, result: null });",
        "    } else if (msg.method === 'exit') {",
        "      process.exit(0);",
        "    } else if (msg.method === 'textDocument/documentSymbol') {",
        "      send({ jsonrpc: '2.0', id: msg.id, result: [] });",
        "    } else if (msg.method === 'textDocument/didOpen') {",
        "      docs.set(msg.params.textDocument.uri, msg.params.textDocument.text);",
        "      publish(msg.params.textDocument.uri, msg.params.textDocument.text);",
        "    } else if (msg.method === 'textDocument/didChange') {",
        "      const t = msg.params.contentChanges[0].text;",
        "      docs.set(msg.params.textDocument.uri, t);",
        "      publish(msg.params.textDocument.uri, t);",
        "    } else if (msg.method === 'textDocument/didClose') {",
        "      docs.delete(msg.params.textDocument.uri);",
        "    }",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, ".pi", "lsp.json"),
      JSON.stringify({
        servers: {
          fakelsp: {
            name: "FakeLSP",
            command: process.execPath,
            args: [fakeServer],
            extensions: [".flsp"],
            rootMarkers: [".git"],
          },
        },
      }),
      "utf8",
    );
    const targetFile = join(dir, "sample.flsp");
    const realDiskContent = "export const ok = 1;\n";
    writeFileSync(targetFile, realDiskContent, "utf8");

    resetLSPService();
    await initLSPConfig(dir);
    // Warm up the server with real disk bytes
    const warmDiags = await getLSPService().touchFile(targetFile, realDiskContent, { settleMs: 10, maxDiagnosticsWaitMs: 1_000 });
    assert.equal(warmDiags.length, 0);

    const conn = getLSPService().findWarmConnection(targetFile, dir);
    assert.ok(conn, "expected warm fake LSP connection");
    assert.equal(conn.getOpenDocText(targetFile), realDiskContent);

    // Run virtual overlay with broken virtual content AND throw inside fn
    let sawVirtualError = false;
    await assert.rejects(
      withVirtualLspOverlay(
        [{ filePath: targetFile, content: "const x = BROKEN_TYPE;\n", beforeContent: realDiskContent }],
        async (ov) => {
          assert.equal(ov.status, "warm");
          const d = ov.diagnosticsByPath.get(targetFile) ?? [];
          sawVirtualError = d.some(item => item.message.includes("virtual type error"));
          throw new Error("boom inside shadow callback");
        },
        { root: dir, settleMs: 15, maxDiagnosticsWaitMs: 500 },
      ),
      /boom inside shadow callback/,
    );
    assert.equal(sawVirtualError, true, "expected virtual LSP error to be detected");
    // Unconditional restore in finally: openDocs MUST match real disk bytes, NOT BROKEN_TYPE!
    assert.equal(conn.getOpenDocText(targetFile), realDiskContent, "openDocs must be restored to real disk bytes");
    // Subsequent real CHECK LSP sees clean real disk (0 errors)!
    const postDiags = await getLSPService().touchFile(targetFile, realDiskContent, { settleMs: 15, maxDiagnosticsWaitMs: 1_000 });
    assert.equal(postDiags.length, 0, "subsequent real CHECK LSP must NOT be poisoned by shadow overlay");
  } finally {
    await getLSPService().shutdown().catch(() => {});
    resetLSPService();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. Affected-Test Oracle (verify:'auto' + untested_surface + Tier-1 hint on unverified edits)", async () => {
  const dir = makeTempRepo("wave-c1-aff-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "aff-fixture",
        type: "module",
        scripts: { test: "node --experimental-strip-types --test" },
      }),
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "math.ts"),
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "untested.ts"),
      "export function lonely(): number {\n  return 7;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "tests", "math.test.ts"),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.ts';\ntest('add', () => { assert.equal(add(2, 3), 5); });\n",
      "utf8",
    );

    await graphSyncWithPiNav({ root: dir, force: true });

    const { call } = createHarness(dir);
    // 4a. Unverified edit on tested file appends `[Affected tests: ... — pass verify:"auto" to run]`
    const readMath = await call("read", { path: "src/math.ts" });
    const unverifiedEdit = await call("edit", {
      input: `[src/math.ts#${readMath.structuredContent.hash}]\nREPLACE 2:\n+  return a + b + 0;`,
    });
    assert.equal(unverifiedEdit.isError, false);
    assert.match(unverifiedEdit.content[0].text, /\[Affected tests:.*tests\/math\.test\.ts.*verify:"auto"/);

    // 4b. verify: "auto" runs synthesized `node --experimental-strip-types --test tests/math.test.ts` and passes!
    const hash2 = unverifiedEdit.structuredContent.files[0].hash;
    const autoEdit = await call("edit", {
      input: `[src/math.ts#${hash2}]\nREPLACE 2:\n+  return a + b;`,
      verify: "auto",
    });
    assert.equal(autoEdit.isError, false, autoEdit.content[0].text);
    assert.equal(autoEdit.structuredContent.verify.ok, true, autoEdit.content[0].text);
    assert.match(autoEdit.structuredContent.verify.command, /--experimental-strip-types/);
    assert.match(autoEdit.structuredContent.verify.command, /tests\/math\.test\.ts/);

    // 4c. verify: "auto" on untested file returns status: "untested_surface" (NEVER fake green!)
    const readLonely = await call("read", { path: "src/untested.ts" });
    const untestedEdit = await call("edit", {
      input: `[src/untested.ts#${readLonely.structuredContent.hash}]\nREPLACE 2:\n+  return 8;`,
      verify: "auto",
    });
    assert.equal(untestedEdit.structuredContent.verify.ok, false);
    assert.equal(untestedEdit.structuredContent.verify.status, "untested_surface");
    assert.match(untestedEdit.content[0].text, /untested_surface/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. Ambient Graph sibling outlier on read + expect: on read/grep/refs + grep auto-literal + find(visibility:'all') scope.exclude", async () => {
  const dir = makeTempRepo("wave-c1-ambient-");
  try {
    mkdirSync(join(dir, "src", "inputs"), { recursive: true });
    mkdirSync(join(dir, "private", "secrets"), { recursive: true });
    writeFileSync(
      join(dir, ".pi-navigation.json"),
      JSON.stringify({ scope: { exclude: ["private"] } }),
      "utf8",
    );
    writeFileSync(join(dir, "private", "secrets", "keys.ts"), "export const API_SECRET = 'hidden';\n", "utf8");

    // 4 sibling TSX components: 3 have `onCurrencyReset`, `SplitShareInput.tsx` lacks it!
    writeFileSync(
      join(dir, "src", "inputs", "AmountInput.tsx"),
      "export interface AmountInputProps { value: number; onCurrencyReset?: () => void; }\nexport function AmountInput(p: AmountInputProps) { return p.value; }\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "inputs", "PercentInput.tsx"),
      "export interface PercentInputProps { value: number; onCurrencyReset?: () => void; }\nexport function PercentInput(p: PercentInputProps) { return p.value; }\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "inputs", "TaxInput.tsx"),
      "export interface TaxInputProps { value: number; onCurrencyReset?: () => void; }\nexport function TaxInput(p: TaxInputProps) { return p.value; }\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src", "inputs", "SplitShareInput.tsx"),
      "export interface SplitShareInputProps { value: number; }\nexport function SplitShareInput(p: SplitShareInputProps) { return p.value; }\n// created (unclosed paren sample)\n",
      "utf8",
    );

    await graphSyncWithPiNav({ root: dir, force: true });
    invalidateEdgesCache(dir);
    clearEdgesFooterShown(join(dir, "src", "inputs", "SplitShareInput.tsx"));
    clearSessionSeenLedger();

    const { call } = createHarness(dir);

    // 5a. Ambient Graph on read surfaces `[Sibling outlier: SplitShareInput.tsx lacks common prop onCurrencyReset]`
    //     + expect: "contains SplitShareInputProps" -> CONFIRMED!
    const readOutlier = await call("read", {
      path: "src/inputs/SplitShareInput.tsx",
      expect: "contains SplitShareInputProps",
    });
    const readText = readOutlier.content[0].text;
    assert.match(readText, /^\[Expectation CONFIRMED:/);
    assert.match(
      readText,
      /\[Sibling outlier: SplitShareInput\.tsx lacks common prop onCurrencyReset\]/,
      `expected ambient sibling outlier alert in read footer:\n${readText}`,
    );

    // 5b. grep("created (") auto-literal fallback + expect: "1 matches"
    const grepRes = await call("grep", {
      pattern: "created (",
      expect: "1 matches",
    });
    assert.equal(grepRes.isError, undefined);
    const grepText = grepRes.content[0].text;
    assert.match(grepText, /^\[Expectation CONFIRMED:/);
    assert.match(grepText, /Resolved: auto→literal \(unclosed regex meta\)/);
    assert.match(grepText, /SplitShareInput\.tsx/);

    // 5c. refs expect: "0 callers" CONFIRMED and "2 callers" VIOLATED
    const refsOk = await call("refs", { target: "src/inputs/SplitShareInput.tsx", expect: "0 callers" });
    assert.match(refsOk.content[0].text, /^\[Expectation CONFIRMED:/);
    assert.equal(refsOk.structuredContent.expectation.matched, true);

    const refsBad = await call("refs", { target: "src/inputs/SplitShareInput.tsx", expect: "2 callers" });
    assert.match(refsBad.content[0].text, /^\[Expectation VIOLATED:/);
    assert.equal(refsBad.structuredContent.expectation.matched, false);

    // 5d. PMR-06: find({ visibility: "all" }) enforces .pi-navigation.json scope.exclude
    const findAll = await call("find", { pattern: "*.ts", visibility: "all" });
    assert.ok(!findAll.structuredContent.entries.some(e => e.includes("private/")), `must exclude private/: ${JSON.stringify(findAll.structuredContent.entries)}`);
    assert.match(findAll.content[0].text, /excluded by scope\.exclude/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. docs_search(view:'claims') Claims Ledger + Resilient s1 fallback (402/offline/missing key) + Anti-Advertising Scrub", async () => {
  const dir = makeTempRepo("wave-c1-docs-");
  try {
    mkdirSync(join(dir, "docs", "historical"), { recursive: true });
    mkdirSync(join(dir, ".cache", "web"), { recursive: true });

    writeFileSync(
      join(dir, "docs", "timeout-policy.md"),
      "# Timeout Policy\n\n## Retry Timeout\n\nAll HTTP workers must enforce `timeout = 30s` on outbound requests.\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "docs", "worker-limits.md"),
      "# Worker Limits\n\n## Retry Timeout\n\nAll HTTP workers must not exceed `timeout = 90s` on outbound requests.\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "docs", "historical", "legacy-timeout.md"),
      "---\nstatus: superseded\n---\n# Legacy Timeout\n\nHistorically retry timeout was 120s before v2.\n",
      "utf8",
    );
    writeFileSync(
      join(dir, ".cache", "web", "rfc-retry.md"),
      "---\nsource_url: https://example.com/rfc-retry\n---\n# External Retry Guidance\n\nExternal blog recommends retry timeout 45s.\n",
      "utf8",
    );

    const indexPath = defaultDocsCacheDbPath(dir, "repo");
    await syncQmdDocs({ root: dir, projectRoot: dir, indexPath, repo: "repo", offline: true });

    const { call } = createHarness(dir);
    const claimsRes = await call("docs_search", {
      query: "retry timeout outbound requests",
      view: "claims",
      includeWebCache: true,
    });
    assert.equal(claimsRes.isError, undefined);
    const ledger = claimsRes.structuredContent.claimsLedger;
    assert.ok(ledger, "expected claimsLedger on structuredContent");
    assert.ok(ledger.activeNormative.length >= 2, `expected active normative claims: ${JSON.stringify(ledger)}`);
    assert.ok(ledger.supersededHistorical.length >= 1, `expected superseded/historical claim: ${JSON.stringify(ledger)}`);
    assert.ok(ledger.untrustedWeb.length >= 1, `expected untrusted web claim: ${JSON.stringify(ledger)}`);
    assert.ok(ledger.conflicts.length >= 1, `expected explicit numerical/rule conflict across active docs: ${JSON.stringify(ledger)}`);
    assert.match(claimsRes.content[0].text, /Conflicts Across Active Docs/);
    assert.match(claimsRes.content[0].text, /Active Normative Claims/);
    assert.match(claimsRes.content[0].text, /Superseded \/ Historical Claims/);
    assert.match(claimsRes.content[0].text, /Untrusted Web Claims/);

    // 6b. Resilient s1 fallback on 402 Insufficient credits, network offline, and empty key (0 thrown errors!)
    const db = openDocsDatabase(":memory:", { readonly: false });
    ensureDocsSchema(db);
    const candidates = [
      { id: 1, docPath: "docs/timeout-policy.md", title: "Retry Timeout", hierarchy: "Timeout Policy", contentHash: "h1", snippet: "All HTTP workers must enforce timeout = 30s." },
      { id: 2, docPath: "docs/historical/old.md", title: "Unrelated", hierarchy: "Archive", contentHash: "h2", snippet: "Deprecated unrelated notes." },
    ];
    const r402 = await rerankCandidatesWithSystemOne({
      db,
      query: "retry timeout",
      candidates,
      apiKey: "test-key",
      fetchImpl: async () => new Response(JSON.stringify({ error: "Insufficient credits" }), { status: 402 }),
    });
    assert.ok(r402.scores.size === 2, "402 fallback must still score all candidates");
    assert.ok(r402.fallbackUsed === "potion_cosine" || r402.fallbackUsed === "lexical_authority");
    assert.ok(r402.scores.get(1).relevant > r402.scores.get(2).relevant);

    const rOffline = await rerankCandidatesWithSystemOne({
      db,
      query: "retry timeout",
      candidates,
      apiKey: "test-key",
      fetchImpl: async () => { throw new Error("ENOTFOUND openrouter.ai"); },
    });
    assert.ok(rOffline.scores.size === 2);
    assert.ok(rOffline.fallbackUsed);

    const rNoKey = await rerankCandidatesWithSystemOne({
      db,
      query: "retry timeout",
      candidates,
      apiKey: "",
    });
    assert.ok(rNoKey.scores.size === 2);
    assert.ok(rNoKey.fallbackUsed);
    db.close();

    // 6c. Anti-Advertising Scrub verification
    assert.ok(!readParams.properties.path.description.includes("reserve :full for when whole-file control flow over >400 lines is genuinely needed"));
    assert.ok(!findParams.properties.budget.description.includes("raise only after an explicit truncation"));
    assert.ok(!lsParams.properties.budget.description.includes("raise only after truncation"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("7. __jeito_rt codemode bridge exposes shadow.simulate / shadow.fork / shadow.commit / verify.affected & startup banner omits .pi/navigation-setup.log.jsonl", async () => {
  const dir = makeTempRepo("wave-c1-bridge-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "src", "svc.ts"), "export function ping() {\n  return 'pong';\n}\n", "utf8");
    writeFileSync(join(dir, "tests", "svc.test.ts"), "import { ping } from '../src/svc.ts';\nexport const out = ping();\n", "utf8");
    await graphSyncWithPiNav({ root: dir, force: true });

    const { default: registerCodeweave } = await import("../index.ts");
    const registeredTools = new Map();
    const pi = {
      registerTool(def) { registeredTools.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      getActiveTools() { return [...registeredTools.keys()]; },
      getAllTools() { return [...registeredTools.values()]; },
      setActiveTools() {},
      on() {},
    };
    registerCodeweave(pi);
    const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
    assert.ok(bridge instanceof Map, "expected global codemode bridge map");
    for (const op of ["shadow.simulate", "shadow.fork", "shadow.commit", "verify.affected"]) {
      assert.equal(typeof bridge.get(op), "function", `expected __jeito_rt op ${op}`);
    }

    const ctx = { cwd: dir, sessionManager: { getSessionId: () => `bridge-${dir}`, getBranch: () => [], getCwd: () => dir } };
    const aff = await bridge.get("verify.affected")({ paths: ["src/svc.ts"], cwd: dir }, ctx);
    assert.equal(aff.status, "ok");
    assert.ok(aff.tier1.some(t => t.path === "tests/svc.test.ts"), JSON.stringify(aff));

    const hash = computeTag(readFileSync(join(dir, "src", "svc.ts"), "utf8"));
    const sim = await bridge.get("shadow.simulate")({
      cwd: dir,
      input: `[src/svc.ts#${hash}]\nREPLACE SYMBOL ping:\n+export function ping() {\n+  return 'pong2';\n+}`,
    }, ctx);
    assert.equal(sim.ok, true, sim.text);
    assert.match(sim.shadowId, /^shd_[0-9a-f]{8}$/);
    assert.ok(readFileSync(join(dir, "src", "svc.ts"), "utf8").includes("'pong'"), "shadow.simulate must NOT write disk");

    const committed = await bridge.get("shadow.commit")({ cwd: dir, shadowId: sim.shadowId }, ctx);
    assert.equal(committed.ok, true, JSON.stringify(committed));
    assert.ok(readFileSync(join(dir, "src", "svc.ts"), "utf8").includes("'pong2'"));

    // Verify index.ts startup banner helper never names .pi/navigation-setup.log.jsonl
    const idxSource = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const setupNotifBlock = idxSource.slice(idxSource.indexOf("function setupNotification("), idxSource.indexOf("function prepareLockPath("));
    assert.ok(setupNotifBlock.includes("setup.log.jsonl"));
    assert.ok(!setupNotifBlock.includes("\".pi/navigation-setup.log.jsonl\""));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("8. BLOCKER 1A & 1B: shadow.simulate / shadow.fork accept { ops } (edit + virtual write) & flag de-exported symbols in brokenCallers", async () => {
  const dir = makeTempRepo("wave-c1-blocker-1ab-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "lib.ts"), "export function helper(n: number): number {\n  return n + 1;\n}\n", "utf8");
    writeFileSync(join(dir, "src", "consumer.ts"), "import { helper } from './lib.ts';\nexport const val = helper(5);\n", "utf8");
    await graphSyncWithPiNav({ root: dir, force: true });

    const { default: registerCodeweave } = await import("../index.ts");
    const pi = {
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      getActiveTools() { return []; },
      getAllTools() { return []; },
      setActiveTools() {},
      on() {},
    };
    registerCodeweave(pi);
    const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => `b1ab-${dir}`, getBranch: () => [], getCwd: () => dir } };

    // 1B: de-exporting `export function helper` -> `function helper` via `{ ops }` MUST flag consumer.ts in brokenCallers!
    const libHash = computeTag(readFileSync(join(dir, "src", "lib.ts"), "utf8"));
    const deExportSim = await bridge.get("shadow.simulate")({
      cwd: dir,
      ops: [
        { kind: "edit", arg: { file: "src/lib.ts", hash: libHash, replace: [[1, 1, "function helper(n: number): number {"]] } },
        { kind: "write", path: "src/extra.ts", content: "export const EXTRA = 42;\n" },
      ],
    }, ctx);
    assert.equal(deExportSim.ok, true, deExportSim.text);
    assert.ok(
      deExportSim.scorecard.brokenCallers.some(c => c.callerFile === "src/consumer.ts" && c.symbol === "helper"),
      `expected de-exported helper to flag src/consumer.ts in brokenCallers, got ${JSON.stringify(deExportSim.scorecard.brokenCallers)}`,
    );
    assert.equal(
      readFileSync(join(dir, "src", "lib.ts"), "utf8").startsWith("export function helper"),
      true,
      "shadow.simulate must NOT modify src/lib.ts on disk",
    );
    assert.throws(() => statSync(join(dir, "src", "extra.ts")), "virtual write must NOT touch disk during shadow.simulate");

    // 1A: shadow.fork with { plans: { risky: { ops }, clean: { ops } } } ranks clean ahead of risky!
    const forked = await bridge.get("shadow.fork")({
      cwd: dir,
      plans: {
        risky: {
          ops: [
            { kind: "edit", arg: { file: "src/lib.ts", hash: libHash, replace: [[1, 1, "function helper(n: number): number {"]] } },
          ],
        },
        clean: {
          ops: [
            { kind: "edit", arg: { file: "src/lib.ts", hash: libHash, replace: [[2, 2, "  return n + 2;"]] } },
            { kind: "write", path: "src/new-helper.ts", content: "export const BONUS = 7;\n" },
          ],
        },
      },
    }, ctx);
    assert.equal(forked.ok, true, forked.text);
    assert.equal(forked.recommended, "clean", forked.text);
    const cleanPlan = forked.plans.find(p => p.name === "clean");
    assert.ok(cleanPlan?.shadowId);

    // Committing clean plan lands BOTH the edit and the virtual write atomically!
    const committed = await bridge.get("shadow.commit")({ shadowId: cleanPlan.shadowId }, ctx);
    assert.equal(committed.ok, true, JSON.stringify(committed));
    assert.ok(readFileSync(join(dir, "src", "lib.ts"), "utf8").includes("return n + 2;"));
    assert.equal(readFileSync(join(dir, "src", "new-helper.ts"), "utf8"), "export const BONUS = 7;\n");
  } finally {
    shadowStore.clearAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("9. BLOCKER 1C: ShadowStore session isolation, commitShadow preserves entry.cwd, & multi-file virtual LSP sync order", async () => {
  const dir = makeTempRepo("wave-c1-blocker-1c-");
  try {
    const subDir = join(dir, "packages", "sub");
    mkdirSync(join(subDir, "src"), { recursive: true });
    writeFileSync(join(subDir, "src", "a.ts"), "export const A = 1;\n", "utf8");
    const { call } = createHarness(dir);

    // Simulate with explicit cwd: "packages/sub"
    const hashA = computeTag(readFileSync(join(subDir, "src", "a.ts"), "utf8"));
    const simRes = await call("edit", {
      cwd: "packages/sub",
      input: `[src/a.ts#${hashA}]\nREPLACE 1:\n+export const A = 2;`,
      shadow: true,
    });
    assert.equal(simRes.isError, false, simRes.content[0].text);
    const shadowId = simRes.structuredContent.shadowId;
    assert.ok(shadowId);

    // Cross-session commit MUST be refused!
    const wrongSess = await commitShadowEdit({ shadowId, sessionId: "foreign-session-id" });
    assert.equal(wrongSess.ok, false, "foreign session must not commit another session's shadow");

    // Same-session commit WITHOUT explicit cwd must honor original entry.cwd (`packages/sub`)!
    const commitRes = await call("edit", { commitShadow: shadowId });
    assert.equal(commitRes.isError, false, commitRes.content[0].text);
    assert.equal(readFileSync(join(subDir, "src", "a.ts"), "utf8"), "export const A = 2;\n");

    // Multi-file virtual LSP sync order: [app.ts, types.ts] must sync types.ts BEFORE checking app.ts!
    const lspDir = join(dir, "lsp-order");
    mkdirSync(join(lspDir, ".pi"), { recursive: true });
    const fakeServer = join(lspDir, "fake-order-lsp.mjs");
    writeFileSync(fakeServer, `
import { fileURLToPath } from "node:url";
let buf = Buffer.alloc(0);
const docs = new Map();
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
function checkApp(uri) {
  const appText = docs.get(uri) || "";
  const typesUri = uri.replace(/app\\.ts$/, "types.ts");
  const typesText = docs.get(typesUri) || "";
  const diags = [];
  if (appText.includes("NEW_FLAG") && !typesText.includes("NEW_FLAG")) {
    diags.push({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } }, severity: 1, message: "NEW_FLAG missing in types.ts" });
  }
  send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: diags } });
}
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.slice(0, sep).toString("utf8"));
    const len = Number(m?.[1] || 0);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.slice(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true } } });
    } else if (msg.method === "textDocument/didOpen") {
      docs.set(msg.params.textDocument.uri, msg.params.textDocument.text);
    } else if (msg.method === "textDocument/didChange") {
      docs.set(msg.params.textDocument.uri, msg.params.contentChanges[0].text);
    } else if (msg.method === "textDocument/documentSymbol") {
      if (msg.params.textDocument.uri.endsWith("app.ts")) checkApp(msg.params.textDocument.uri);
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`, "utf8");
    writeFileSync(join(lspDir, ".pi", "lsp.json"), JSON.stringify({
      servers: { fakeorder: { name: "FakeOrder", command: process.execPath, args: [fakeServer], extensions: [".ts"], rootMarkers: ["package.json"] } },
    }), "utf8");
    writeFileSync(join(lspDir, "package.json"), JSON.stringify({ name: "lsp-order" }), "utf8");
    const appFile = join(lspDir, "app.ts");
    const typesFile = join(lspDir, "types.ts");
    writeFileSync(appFile, "export const x = 1;\n", "utf8");
    writeFileSync(typesFile, "export const OLD = 1;\n", "utf8");

    await shutdownAllLspServices();
    await initLSPConfig(lspDir);
    await getLSPService().touchFile(appFile, "export const x = 1;\n", { maxDiagnosticsWaitMs: 2_000 });
    await getLSPService().touchFile(typesFile, "export const OLD = 1;\n", { maxDiagnosticsWaitMs: 2_000 });

    // Order: [app.ts, types.ts] where app.ts depends on types.ts exporting NEW_FLAG!
    const overlayRes = await withVirtualLspOverlay(
      [
        { filePath: appFile, content: "import { NEW_FLAG } from './types.ts';\nexport const x = NEW_FLAG;\n", beforeContent: "export const x = 1;\n" },
        { filePath: typesFile, content: "export const NEW_FLAG = 2;\n", beforeContent: "export const OLD = 1;\n" },
      ],
      async (res) => res,
      { root: lspDir, settleMs: 30, maxDiagnosticsWaitMs: 1_000 },
    );
    assert.equal(overlayRes.status, "warm");
    assert.deepEqual(overlayRes.diagnosticsByPath.get(appFile) ?? [], [], "types.ts must sync BEFORE app.ts diagnostics settle");
  } finally {
    await shutdownAllLspServices();
    shadowStore.clearAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("10. BLOCKER 2A & 2B: shell-injection rejection in test flags, leading-dash test paths, & no short-stem fake-green affected_tests", async () => {
  const dir = makeTempRepo("wave-c1-blocker-2ab-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      name: "inj-test",
      scripts: {
        test: "node --import=./good.mjs --import=bad;touch/tmp/pwn --loader=$(id) --conditions=dev|cat --test tests/*.mjs",
      },
    }), "utf8");
    const cmd = synthesizeTestRunnerCommand(dir, dir, [
      { path: "-leading-dash.test.mjs", tier: 1, hops: 1 },
    ]);
    assert.ok(cmd.command, "expected synthesized command");
    assert.ok(cmd.command.includes("--import=./good.mjs"), cmd.command);
    assert.ok(!cmd.command.includes(";"), `shell injection leaked: ${cmd.command}`);
    assert.ok(!cmd.command.includes("$("), `command substitution leaked: ${cmd.command}`);
    assert.ok(!cmd.command.includes("|"), `pipe leaked: ${cmd.command}`);
    assert.ok(cmd.command.includes("./-leading-dash.test.mjs"), `leading dash path must be ./ prefixed: ${cmd.command}`);

    // 2B: src/io.ts MUST NOT match tests/session.test.ts (`"session".includes("io")`!) -> honest "untested_surface"
    writeFileSync(join(dir, "src", "io.ts"), "export function readBuf() { return 1; }\n", "utf8");
    writeFileSync(join(dir, "tests", "session.test.ts"), "export const s = 1;\n", "utf8");
    await graphSyncWithPiNav({ root: dir, force: true });
    const affUntested = await findAffectedTests({ cwd: dir, paths: ["src/io.ts"] });
    assert.equal(affUntested.status, "untested_surface", JSON.stringify(affUntested));
    assert.equal(affUntested.allTests.length, 0);

    // Exact/delimiter-bounded sibling test `tests/io.test.ts` DOES match!
    writeFileSync(join(dir, "tests", "io.test.ts"), "export const t = 1;\n", "utf8");
    await graphSyncWithPiNav({ root: dir, force: true });
    const affTested = await findAffectedTests({ cwd: dir, paths: ["src/io.ts"] });
    assert.equal(affTested.status, "ok", JSON.stringify(affTested));
    assert.ok(affTested.allTests.some(t => t.path === "tests/io.test.ts"), JSON.stringify(affTested));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("11. BLOCKER 3A: REPLACE SYMBOL works on multiline const arrow functions & JSX arrow components", async () => {
  const dir = makeTempRepo("wave-c1-blocker-3a-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    const file = join(dir, "src", "arrows.tsx");
    writeFileSync(file, [
      "export const arrowMid = (x: number): number => {",
      "  return x * 10;",
      "};",
      "",
      "export const Card = ({ title }: { title: string }) => (",
      "  <section>",
      "    <h1>{title}</h1>",
      "  </section>",
      ");",
      "",
    ].join("\n"), "utf8");

    const { call } = createHarness(dir);
    const r1 = await call("read", { path: "src/arrows.tsx" });
    const h1 = r1.structuredContent.hash;

    const e1 = await call("edit", {
      input: `[src/arrows.tsx#${h1}]\nREPLACE SYMBOL arrowMid:\n+export const arrowMid = (x: number): number => {\n+  return x * 20;\n+};`,
    });
    assert.equal(e1.isError, false, e1.content[0].text);
    const after1 = readFileSync(file, "utf8");
    assert.ok(after1.includes("return x * 20;"));
    assert.ok(after1.includes("export const Card ="), "Card must remain intact");

    const h2 = computeTag(after1);
    const e2 = await call("edit", {
      input: `[src/arrows.tsx#${h2}]\nREPLACE SYMBOL Card:\n+export const Card = ({ title }: { title: string }) => (\n+  <article>{title}</article>\n+);`,
    });
    assert.equal(e2.isError, false, e2.content[0].text);
    assert.ok(readFileSync(file, "utf8").includes("<article>{title}</article>"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("12. BLOCKER 4A & 4B: ls(visibility:'all') enforces scope.exclude & docs_search(view:'claims') dedupes conflicts, confines paths, & bounds budget", async () => {
  const dir = makeTempRepo("wave-c1-blocker-4ab-");
  try {
    mkdirSync(join(dir, "secret-area"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, ".pi-navigation.json"), JSON.stringify({ scope: { exclude: ["secret-area"] } }), "utf8");
    writeFileSync(join(dir, "secret-area", "hidden.txt"), "top secret\n", "utf8");
    writeFileSync(join(dir, "src", "visible.ts"), "export const ok = true;\n", "utf8");

    const tools = new Map();
    const pi = {
      registerTool(def) { tools.set(def.name, def); },
      getActiveTools() { return [...tools.keys()]; },
      setActiveTools() {},
      on() {},
    };
    registerLsTool(pi);
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => `ls-${dir}`, getBranch: () => [], getCwd: () => dir } };
    const lsRes = await tools.get("ls").execute("ls-1", { visibility: "all", view: "tree", depth: 3 }, undefined, undefined, ctx);
    const lsText = lsRes.content[0].text;
    assert.ok(lsText.includes("visible.ts"), lsText);
    assert.ok(!lsText.includes("secret-area") && !lsText.includes("hidden.txt"), `scope.exclude leaked in ls(visibility:'all'): ${lsText}`);

    // 4B: buildDocsClaimsLedger dedupes repeated numeric conflicts on same key & blocks path traversal
    const outsideDir = makeTempRepo("wave-c1-outside-");
    try {
      writeFileSync(join(outsideDir, "secret.md"), "timeout = 9999s\n", "utf8");
      const docA = join(dir, "docs-a.md");
      const docB = join(dir, "docs-b.md");
      writeFileSync(docA, "timeout = 30s\n", "utf8");
      writeFileSync(docB, "timeout = 60s\nAnd again timeout = 60s\n", "utf8");
      const ledger = buildDocsClaimsLedger("timeout", [
        { path: "docs-a.md", readSelector: "docs-a.md:1..1", startLine: 1, endLine: 1, snippet: "timeout = 30s", authorityRole: "current", finalScore: 0.9 },
        { path: "docs-b.md", readSelector: "docs-b.md:1..2", startLine: 1, endLine: 2, snippet: "timeout = 60s", authorityRole: "current", finalScore: 0.8 },
        { path: `../${outsideDir.split("/").pop()}/secret.md`, readSelector: "escape.md:1..1", startLine: 1, endLine: 1, snippet: "safe fallback snippet", authorityRole: "current", finalScore: 0.5 },
      ], dir);
      const timeoutConflicts = ledger.conflicts.filter(c => c.key === "timeout");
      assert.equal(timeoutConflicts.length, 1, `expected deduplicated 1 conflict, got ${JSON.stringify(timeoutConflicts)}`);
      const escapedItem = ledger.activeNormative.find(i => i.readSelector === "escape.md:1..1");
      assert.equal(escapedItem?.claim, "safe fallback snippet", "path traversal must NOT read outside root");
      const trimmed = formatDocsClaimsLedger(ledger, { maxConflicts: 1, maxActive: 1, maxClaimChars: 20 });
      assert.ok(trimmed.includes("omitted for reply budget"), trimmed);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("13. BLOCKER 4C: expect cycles auto-enables in refs, UNVERIFIED in read, raw un-elided edges on repeat read, & batch read expect", async () => {
  const dir = makeTempRepo("wave-c1-blocker-4c-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "import { b } from './b.ts';\nexport function a() { return b(); }\n", "utf8");
    writeFileSync(join(dir, "src", "b.ts"), "import { a } from './a.ts';\nexport function b() { return a(); }\n", "utf8");
    await graphSyncWithPiNav({ root: dir, force: true });
    clearEdgesFooterShown();
    invalidateEdgesCache();

    const { call } = createHarness(dir);

    // refs({ target, expect: "no cycles" }) MUST auto-enable cycles:true and VIOLATE on cyclic graph!
    const refsRes = await call("refs", { target: "src/a.ts", expect: "no cycles" });
    assert.equal(refsRes.structuredContent.expectation?.matched, false, refsRes.content[0].text);
    assert.ok(refsRes.content[0].text.includes("[Expectation VIOLATED:"), refsRes.content[0].text);

    // read({ path, expect: "no cycles" }) MUST report UNVERIFIED (never false CONFIRMED!)
    const readCyc = await call("read", { path: "src/a.ts", expect: "no cycles" });
    assert.equal(readCyc.structuredContent.expectation?.matched, false, readCyc.content[0].text);
    assert.equal(readCyc.structuredContent.expectation?.unverified, true);
    assert.ok(readCyc.content[0].text.includes("[Expectation UNVERIFIED: cycle check requires refs({ target, cycles: true })]"), readCyc.content[0].text);

    // Repeat read after [Edges] was already shown MUST STILL evaluate `expect: ">=1 callers"` against raw un-elided edges!
    const readRepeat = await call("read", { path: "src/a.ts", expect: ">=1 callers" });
    assert.equal(readRepeat.structuredContent.expectation?.matched, true, readRepeat.content[0].text);
    assert.ok(readRepeat.content[0].text.includes("[Expectation CONFIRMED:"), readRepeat.content[0].text);

    // Batch read({ paths, expect }) evaluates expect cleanly!
    const batchRead = await call("read", { paths: ["src/a.ts", "src/b.ts"], expect: "contains export function b" });
    assert.equal(batchRead.structuredContent.expectation?.matched, true, batchRead.content[0].text);
    assert.ok(batchRead.content[0].text.includes("[Expectation CONFIRMED:"), batchRead.content[0].text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("14. Part B: cold-repo refs pre-filter, grep effectiveSyntax on 0-match, docs.frontmatter/links, *.stories.tsx [Edges], & refactor.renameSymbol", async () => {
  const dir = makeTempRepo("wave-c1-part-b-");
  try {
    mkdirSync(join(dir, "src", "ui"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    // Create 180 filler files + 1 deep caller WITHOUT graph.sqlite (cold repo!)
    for (let i = 0; i < 180; i++) {
      writeFileSync(join(dir, "src", `pad_${String(i).padStart(3, "0")}.ts`), `export const pad${i} = ${i};\n`, "utf8");
    }
    writeFileSync(join(dir, "src", "settings-contract.ts"), "export const UNIQUE_COLD_TOKEN = 'abc';\n", "utf8");
    writeFileSync(join(dir, "src", "ui", "shortcuts-dialog.tsx"), "import { UNIQUE_COLD_TOKEN } from '../settings-contract.ts';\nexport const Dialog = () => UNIQUE_COLD_TOKEN;\n", "utf8");
    writeFileSync(join(dir, "src", "ui", "Button.tsx"), "export function Button() { return null; }\n", "utf8");
    writeFileSync(join(dir, "src", "ui", "Button.stories.tsx"), "export default { title: 'Button' };\n", "utf8");
    writeFileSync(join(dir, "docs", "guide.md"), "---\ntitle: Guide\nstatus: active\nowns: src/settings-contract.ts\n---\n# Guide\nSee [[notes]] and `src/settings-contract.ts` and `src/missing-file.ts`.\n", "utf8");
    writeFileSync(join(dir, "docs", "notes.md"), "---\ntitle: Notes\nstatus: superseded\n---\n# Notes\nLinks back to [[guide]].\n", "utf8");

    // 10: Cold-repo graphCallers uses pi_nav_search literal pre-filter and finds shortcuts-dialog.tsx!
    const coldCallers = await graphCallers("src/settings-contract.ts:UNIQUE_COLD_TOKEN", { cwd: dir });
    assert.equal(coldCallers.ok, true);
    assert.ok(
      coldCallers.items.some(c => c.path.includes("shortcuts-dialog.tsx")),
      `expected cold-repo pre-filter to find shortcuts-dialog.tsx, got ${JSON.stringify(coldCallers)}`,
    );

    const { call } = createHarness(dir);
    // 11a: grep effectiveSyntax on 0-match
    const g0Lit = await call("grep", { pattern: "NON_EXISTENT_NEEDLE_XYZ_999", output: "matches", syntax: "literal" });
    assert.equal(g0Lit.structuredContent.matches.length, 0);
    assert.equal(g0Lit.structuredContent.effectiveSyntax, "literal", JSON.stringify(g0Lit.structuredContent));
    const g0Re = await call("grep", { pattern: "NON_EXISTENT_.*_999", output: "matches", syntax: "regex" });
    assert.equal(g0Re.structuredContent.matches.length, 0);
    assert.equal(g0Re.structuredContent.effectiveSyntax, "regex", JSON.stringify(g0Re.structuredContent));

    // 13a: *.stories.tsx in [Edges] footer
    clearEdgesFooterShown();
    invalidateEdgesCache();
    const btnRead = await call("read", { path: "src/ui/Button.tsx" });
    assert.ok(btnRead.content[0].text.includes("stories: src/ui/Button.stories.tsx"), btnRead.content[0].text);

    // 11b: docs.frontmatter & docs.links bridge ops
    const { default: registerCodeweave } = await import("../index.ts");
    const pi = {
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      getActiveTools() { return []; },
      getAllTools() { return []; },
      setActiveTools() {},
      on() {},
    };
    registerCodeweave(pi);
    const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
    assert.equal(typeof bridge.get("docs.frontmatter"), "function");
    assert.equal(typeof bridge.get("docs.links"), "function");
    assert.equal(typeof bridge.get("refactor.renameSymbol"), "function");

    const ctx = { cwd: dir, sessionManager: { getSessionId: () => `pb-${dir}`, getBranch: () => [], getCwd: () => dir } };
    const fmRes = await bridge.get("docs.frontmatter")({ cwd: dir, path: "docs" }, ctx);
    assert.equal(fmRes.ok, true);
    assert.equal(fmRes.docs.length, 2, JSON.stringify(fmRes));
    const guideFm = fmRes.docs.find(d => d.path === "docs/guide.md");
    assert.equal(guideFm?.frontmatter?.title, "Guide");
    assert.equal(guideFm?.headings?.[0]?.text, "Guide");

    const linksRes = await bridge.get("docs.links")({ cwd: dir, target: "docs/guide.md" }, ctx);
    assert.equal(linksRes.ok, true, JSON.stringify(linksRes));
    assert.equal(linksRes.docs.length, 1);
    assert.ok(linksRes.docs[0].outgoing.some(o => o.displayPath.includes("notes.md")), JSON.stringify(linksRes.docs[0]));
    assert.ok(linksRes.docs[0].incoming.some(i => i.displayPath.includes("notes.md")), JSON.stringify(linksRes.docs[0]));
    assert.ok(linksRes.docs[0].brokenCodeRefs.some(b => b.filePath.includes("missing-file.ts")), JSON.stringify(linksRes.docs[0]));

    // 13b: refactorRenameSymbol applies WorkspaceEdit atomically across multiple files & updates SnapshotStore
    const f1 = join(dir, "src", "settings-contract.ts");
    const f2 = join(dir, "src", "ui", "shortcuts-dialog.tsx");
    const renameRes = await refactorRenameSymbol({
      cwd: dir,
      path: "src/settings-contract.ts",
      line: 1,
      symbolName: "UNIQUE_COLD_TOKEN",
      newName: "RENAMED_COLD_TOKEN",
      renameProvider: async () => ({
        changes: {
          [pathToFileURL(f1).href]: [{ range: { start: { line: 0, character: 13 }, end: { line: 0, character: 30 } }, newText: "RENAMED_COLD_TOKEN" }],
          [pathToFileURL(f2).href]: [
            { range: { start: { line: 0, character: 9 }, end: { line: 0, character: 26 } }, newText: "RENAMED_COLD_TOKEN" },
            { range: { start: { line: 1, character: 28 }, end: { line: 1, character: 45 } }, newText: "RENAMED_COLD_TOKEN" },
          ],
        },
      }),
    });
    assert.equal(renameRes.ok, true, renameRes.text);
    assert.equal(renameRes.totalEdits, 3);
    assert.ok(readFileSync(f1, "utf8").includes("export const RENAMED_COLD_TOKEN = 'abc';"));
    assert.ok(readFileSync(f2, "utf8").includes("import { RENAMED_COLD_TOKEN }"));
    assert.ok(readFileSync(f2, "utf8").includes("=> RENAMED_COLD_TOKEN;"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("16. Real typescript-language-server virtual shadow catches TS2322 and leaves 0 phantom diagnostics after rollback", async (t) => {
  const { execFileSync } = await import("node:child_process");
  let hasTsls = false;
  try {
    execFileSync("which", ["typescript-language-server"], { stdio: "ignore" });
    hasTsls = true;
  } catch {}
  if (!hasTsls) {
    t.skip("typescript-language-server not found in PATH");
    return;
  }

  const dir = makeTempRepo("wave-c1-real-tsls-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          noEmit: true,
        },
        include: ["src/**/*.ts"],
      }, null, 2),
      "utf8",
    );
    const mathFile = join(dir, "src", "math.ts");
    const initialText = [
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "",
    ].join("\n");
    writeFileSync(mathFile, initialText, "utf8");

    await shutdownAllLspServices();
    resetLSPService();
    await initLSPConfig(dir);

    const { realpathSync } = await import("node:fs");
    const canonMathFile = realpathSync(mathFile);

    // Warm up real typescript-language-server on src/math.ts
    const baseline = await getLSPService().touchFile(canonMathFile, initialText, { maxDiagnosticsWaitMs: 15_000 });
    const baselineErrors = baseline.filter(d => (d.severity ?? 1) === 1);
    assert.equal(baselineErrors.length, 0, `expected 0 baseline errors, got: ${JSON.stringify(baselineErrors)}`);

    const tag = computeTag(initialText);
    snapshots.record(canonMathFile, initialText, [1, 2, 3, 4]);

    // Counterfactual shadow simulation introducing a real TS2322 type error (0 disk writes!)
    const sim = await simulateShadowEdit({
      cwd: dir,
      input: [
        `[src/math.ts#${tag}]`,
        "REPLACE 2:",
        '+  return "not-a-number";',
      ].join("\n"),
      sessionId: `real-tsls-${dir}`,
    });
    assert.equal(sim.status, "ready", sim.text);
    assert.equal(sim.scorecard?.lsp.status, "warm", `expected warm real tsls, got: ${JSON.stringify(sim.scorecard?.lsp)}`);
    assert.ok(
      (sim.scorecard?.lsp.newErrors.length ?? 0) >= 1,
      `expected real TS2322 diagnostic in shadow scorecard, got: ${JSON.stringify(sim.scorecard?.lsp)}`,
    );
    assert.ok(
      sim.scorecard.lsp.newErrors.some(e => /not assignable to type 'number'|TS2322/i.test(e.message)),
      `expected TS2322 message, got: ${JSON.stringify(sim.scorecard?.lsp.newErrors)}`,
    );
    // Verify zero disk writes occurred
    assert.equal(readFileSync(mathFile, "utf8"), initialText, "shadow simulation must not touch disk");

    // Verify zero phantom diagnostics remain on real disk bytes after rollback
    const postRollback = await getLSPService().touchFile(canonMathFile, initialText, { maxDiagnosticsWaitMs: 5_000 });
    const postErrors = postRollback.filter(d => (d.severity ?? 1) === 1);
    assert.equal(postErrors.length, 0, `expected 0 phantom diagnostics after rollback, got: ${JSON.stringify(postErrors)}`);
  } finally {
    await shutdownAllLspServices();
    resetLSPService();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("17. Subpackage commitShadow + verify (appliedCwd + virtual write status:'landed' + canonical display + shadow.commit bridge invalidation)", async () => {
  const dir = makeTempRepo("wave-c1-subpkg-shadow-");
  try {
    const subDir = join(dir, "packages", "sub");
    mkdirSync(join(subDir, "src"), { recursive: true });
    mkdirSync(join(subDir, "tests"), { recursive: true });
    writeFileSync(join(subDir, "package.json"), JSON.stringify({ name: "sub", type: "module" }), "utf8");
    const helper1 = join(subDir, "src", "helper.ts");
    const initial1 = "export const base = 1;\n";
    writeFileSync(helper1, initial1, "utf8");
    writeFileSync(
      join(subDir, "tests", "helper.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { base } from "../src/helper.ts";',
        'import { extra } from "../src/helper2.ts";',
        'test("subpkg helper + helper2", () => {',
        '  assert.equal(base + extra, 42);',
        '});',
        "",
      ].join("\n"),
      "utf8",
    );

    // Parent harness cwd is repo root `dir`, NOT `packages/sub`!
    const { call, ctx } = createHarness(dir);
    const readRes = await call("read", { path: "src/helper.ts", cwd: subDir });
    const tag = readRes.structuredContent.hash;
    assert.ok(tag);

    // Simulate inside subpackage cwd with BOTH edit + virtual write
    const sim = await simulateShadowEdit({
      cwd: subDir,
      sessionId: ctx.sessionManager.getSessionId(),
      ops: [
        { kind: "edit", arg: `[src/helper.ts#${tag}]\nREPLACE 1:\n+export const base = 20;` },
        { kind: "write", path: "src/helper2.ts", content: "export const extra = 22;\n" },
      ],
    });
    assert.equal(sim.ok, true, sim.text);
    assert.ok(sim.shadowId);
    // Display paths must be clean relative paths (never "../../../../private/var/...")
    assert.deepEqual(sim.files.map(f => f.path).sort(), ["src/helper.ts", "src/helper2.ts"]);

    // Commit via edit({ commitShadow, verify }) WITHOUT passing cwd -> must run verify in appliedCwd (subDir)!
    const commitRes = await call("edit", {
      commitShadow: sim.shadowId,
      verify: "node --test tests/helper.test.mjs",
    });
    assert.equal(commitRes.isError, false, commitRes.content[0].text);
    assert.equal(commitRes.structuredContent.status, "success");
    assert.equal(commitRes.structuredContent.files.length, 2);
    for (const f of commitRes.structuredContent.files) {
      assert.equal(f.status, "landed", JSON.stringify(f));
      assert.equal(f.effect, "landed", JSON.stringify(f));
    }
    assert.equal(commitRes.structuredContent.verify?.ok, true, `expected verify to run in subDir and pass: ${JSON.stringify(commitRes.structuredContent)}`);
    assert.equal(readFileSync(join(subDir, "src", "helper2.ts"), "utf8"), "export const extra = 22;\n");

    // Verify shadow.commit bridge op invalidates caches cleanly after virtual write
    const { default: registerCodeweave } = await import("../index.ts");
    const pi = {
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      getActiveTools() { return []; },
      getAllTools() { return []; },
      setActiveTools() {},
      on() {},
    };
    registerCodeweave(pi);
    const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
    const sim2 = await bridge.get("shadow.simulate")(
      { cwd: subDir, writes: [{ path: "src/helper3.ts", content: "export const bonus = 7;\n" }] },
      ctx,
    );
    assert.equal(sim2.ok, true, sim2.text);
    const committed2 = await bridge.get("shadow.commit")({ shadowId: sim2.shadowId }, ctx);
    assert.equal(committed2.ok, true, JSON.stringify(committed2));
    assert.equal(committed2.files[0]?.status, "landed");
    assert.equal(committed2.files[0]?.effect, "landed");
    assert.equal(readFileSync(join(subDir, "src", "helper3.ts"), "utf8"), "export const bonus = 7;\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("18. Unparenthesized multiline JSX arrow in REPLACE SYMBOL + expect: UNVERIFIED guards for cycles/callers", async () => {
  const dir = makeTempRepo("wave-c1-jsx-expect-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    const cardFile = join(dir, "src", "Card.tsx");
    const initialCard = [
      "export const JsxBare = ({ label }: { label: string }) =>",
      "  <aside>",
      "    <b>{label}</b>",
      "  </aside>;",
      "",
      "export const KeepMe = () => <footer>keep</footer>;",
      "",
    ].join("\n");
    writeFileSync(cardFile, initialCard, "utf8");
    writeFileSync(join(dir, "src", "other.ts"), "export const other = 1;\n", "utf8");

    const { call } = createHarness(dir);
    const readCard = await call("read", { path: "src/Card.tsx" });
    const tag = readCard.structuredContent.hash;

    // REPLACE SYMBOL on unparenthesized multiline JSX arrow component
    const editRes = await call("edit", {
      input: [
        `[src/Card.tsx#${tag}]`,
        "REPLACE SYMBOL JsxBare:",
        "+export const JsxBare = ({ label }: { label: string }) =>",
        "+  <section>",
        "+    <strong>{label}</strong>",
        "+  </section>;",
      ].join("\n"),
    });
    assert.equal(editRes.isError, false, editRes.content[0].text);
    const updatedCard = readFileSync(cardFile, "utf8");
    assert.ok(updatedCard.includes("<section>") && updatedCard.includes("</section>;"), updatedCard);
    assert.ok(!updatedCard.includes("<aside>") && !updatedCard.includes("</aside>"), `stale JSX tail leaked:\n${updatedCard}`);
    assert.ok(updatedCard.includes("export const KeepMe = () => <footer>keep</footer>;"), updatedCard);

    // refs(missing, expect: "no cycles") -> UNVERIFIED (never false CONFIRMED!)
    const missingCycles = await call("refs", { target: "src/does-not-exist.ts", expect: "no cycles" });
    assert.equal(missingCycles.structuredContent.expectation?.matched, false);
    assert.equal(missingCycles.structuredContent.expectation?.unverified, true);
    assert.match(missingCycles.content[0].text, /Expectation UNVERIFIED/);

    // refs(missing, expect: "0 callers") -> UNVERIFIED
    const missingCallers = await call("refs", { target: "src/does-not-exist.ts", expect: "0 callers" });
    assert.equal(missingCallers.structuredContent.expectation?.matched, false);
    assert.equal(missingCallers.structuredContent.expectation?.unverified, true);
    assert.match(missingCallers.content[0].text, /Expectation UNVERIFIED/);

    // refs(existing, include: ["imports"], expect: "0 callers") -> auto-includes callers & CONFIRMS!
    const autoCallers = await call("refs", { target: "src/other.ts", include: ["imports"], expect: "0 callers" });
    assert.equal(autoCallers.structuredContent.expectation?.unverified, undefined);
    assert.equal(autoCallers.structuredContent.expectation?.matched, true, autoCallers.content[0].text);
    assert.match(autoCallers.content[0].text, /Expectation CONFIRMED/);

    // Batch read(expect: "0 callers") -> UNVERIFIED with explicit message!
    const batchReadCallers = await call("read", { paths: ["src/Card.tsx", "src/other.ts"], expect: "0 callers" });
    assert.equal(batchReadCallers.structuredContent.expectation?.matched, false);
    assert.equal(batchReadCallers.structuredContent.expectation?.unverified, true);
    assert.equal(
      batchReadCallers.structuredContent.expectation?.summary,
      "[Expectation UNVERIFIED: caller count unavailable for this call — use refs({ target }) or single-file read]",
    );
    assert.match(batchReadCallers.content[0].text, /Expectation UNVERIFIED: caller count unavailable/);

    // grep(expect: "0 callers") -> UNVERIFIED!
    const grepCallers = await call("grep", { pattern: "KeepMe", expect: "0 callers" });
    assert.equal(grepCallers.structuredContent.expectation?.matched, false);
    assert.equal(grepCallers.structuredContent.expectation?.unverified, true);
    assert.match(grepCallers.content[0].text, /Expectation UNVERIFIED: caller count unavailable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("19. Single-file ls (lineLabel + scope.exclude) & SEAM-R3 nav.docs_search bridge op", async () => {
  const dir = makeTempRepo("wave-c1-ls-nav-docs-");
  try {
    mkdirSync(join(dir, "excluded-zone"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, ".pi-navigation.json"), JSON.stringify({ scope: { exclude: ["excluded-zone"] } }), "utf8");
    writeFileSync(join(dir, "excluded-zone", "secret.txt"), "top secret\nline 2\n", "utf8");
    writeFileSync(join(dir, "src", "visible.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
    writeFileSync(
      join(dir, "docs", "architecture.md"),
      "---\ntitle: \"Bridge Architecture\"\n---\n\n# Bridge Architecture\n\nQuantum widget routing uses deterministic tokens.\n",
      "utf8",
    );

    const { default: registerCodeweave } = await import("../index.ts");
    const registeredTools = new Map();
    const pi = {
      registerTool(def) { registeredTools.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      getActiveTools() { return [...registeredTools.keys()]; },
      getAllTools() { return [...registeredTools.keys()]; },
      setActiveTools() {},
      on() {},
    };
    registerCodeweave(pi);
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => `ls-nav-${dir}`, getBranch: () => [], getCwd: () => dir } };

    // 19a. Single-file ls works without ReferenceError: lineLabel is not defined
    const singleOk = await registeredTools.get("ls").execute("ls-single-ok", { path: "src/visible.ts" }, undefined, undefined, ctx);
    assert.equal(singleOk.isError, undefined, singleOk.content[0].text);
    assert.equal(singleOk.structuredContent.ok, true);
    assert.match(singleOk.content[0].text, /src\/visible\.ts\s+file · 2L · /);

    // 19b. Single-file ls refuses scope.exclude even with visibility: "all"
    const singleExcluded = await registeredTools.get("ls").execute(
      "ls-single-excl",
      { path: "excluded-zone/secret.txt", visibility: "all" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(singleExcluded.isError, true, singleExcluded.content[0].text);
    assert.equal(singleExcluded.structuredContent.ok, false);
    assert.match(singleExcluded.content[0].text, /scope\.exclude/i);
    assert.doesNotMatch(singleExcluded.content[0].text, /2L ·/, "must not leak line count of excluded file");

    // 19c. SEAM-R3: nav.docs_search bridge op works in restricted subagents
    const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
    assert.equal(typeof bridge.get("nav.docs_search"), "function", "nav.docs_search must be registered on codemode bridge");
    const docsRes = await bridge.get("nav.docs_search")({ query: "Quantum widget routing" }, ctx);
    assert.equal(docsRes.ok, true, JSON.stringify(docsRes));
    assert.ok(
      Array.isArray(docsRes.hits) && docsRes.hits.some(h => String(h.path).includes("architecture.md")),
      `expected architecture.md hit via nav.docs_search, got: ${JSON.stringify(docsRes)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
