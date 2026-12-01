import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  BUILTIN_SERVERS,
  LspConnection,
  primaryServerId,
  resetLSPService,
} from "../src/core/lsp-client.ts";
import { peekWarmDiagnostics } from "../src/core/lsp-validation.ts";
import { applyPatch, computePostEditImpactHint } from "../src/core/patch-apply.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerWriteTool } from "../src/tools/write.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { enumerateNavigationCorpus, invalidateCorpusCache } from "../src/core/navigation-corpus-policy.ts";
import { callPiNav } from "../src/core/pi-nav-native.ts";
import {
  ensureDocsSchema,
  getDocsMeta,
  hasLegacyDocsSchema,
  openDocsDatabase,
  setDocsMeta,
} from "../src/core/docs-engine.ts";
import { searchDocsWithQmd } from "../src/core/qmd-docs-search.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";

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

test("Stage 6C.1a: before-vs-after warm LSP diff highlights new errors + quickfix, resolved counts, and hides unchanged pre-existing noise", async () => {
  const root = makeTempDir("stage6c-lsp-diff-");
  try {
    const file = join(root, "src", "service.ts");
    mkdirSync(join(root, "src"), { recursive: true });
    const initial = "const legacy: number = 'old';\nexport const value = 1;\n";
    writeFileSync(file, initial);

    const legacyDiag = {
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } },
      severity: 1,
      code: 2322,
      source: "typescript",
      message: "Type 'string' is not assignable to type 'number'.",
    };
    const newDiag = {
      range: { start: { line: 1, character: 21 }, end: { line: 1, character: 30 } },
      severity: 1,
      code: 2304,
      source: "typescript",
      message: "Cannot find name 'missingFn'.",
    };

    // 1. Edit introduces 1 new error while 1 pre-existing error stays unchanged.
    const tag1 = computeTag(initial);
    const edit1 = await applyPatch({
      cwd: root,
      patch: `[src/service.ts#${tag1}]\nREPLACE 2:\n+export const value = missingFn();`,
      isLspWarm: () => true,
      peekBeforeDiagnostics: async () => new Map([[file, [legacyDiag]]]),
      lspValidator: async () => ({
        root,
        files: [{ path: file, status: "diagnostics", diagnostics: [legacyDiag, newDiag] }],
        text: "LSP validation: diagnostics",
      }),
      queryQuickfix: async (_cwd, _fp, _range, diags) =>
        diags[0]?.code === 2304 ? "Import 'missingFn' from './utils'" : undefined,
      computeImpactHint: async () => undefined,
    });

    assert.match(edit1.text, /LSP src\/service\.ts: diagnostics; 1 new error\(s\) \(1 pre-existing unchanged\)\./);
    assert.match(edit1.text, /Cannot find name 'missingFn'.*· fix: Import 'missingFn' from '\.\/utils'/);
    assert.doesNotMatch(edit1.text, /Type 'string' is not assignable to type 'number'/);

    // 2. Follow-up edit resolves the newly introduced error while legacy remains unchanged.
    const tag2 = computeTag("const legacy: number = 'old';\nexport const value = missingFn();\n");
    const edit2 = await applyPatch({
      cwd: root,
      patch: `[src/service.ts#${tag2}]\nREPLACE 2:\n+export const value = 42;`,
      isLspWarm: () => true,
      peekBeforeDiagnostics: async () => new Map([[file, [legacyDiag, newDiag]]]),
      lspValidator: async () => ({
        root,
        files: [{ path: file, status: "diagnostics", diagnostics: [legacyDiag] }],
        text: "LSP validation: diagnostics",
      }),
      computeImpactHint: async () => undefined,
    });

    assert.match(edit2.text, /LSP src\/service\.ts: ✓ 1 error\(s\) resolved \(1 pre-existing unchanged\)\./);
    assert.doesNotMatch(edit2.text, /Type 'string' is not assignable to type 'number'/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stage 6C.1b: LspConnection supports peekDiagnostics, queryCodeActions (preferred quickfix), and textDocument/references", async () => {
  const root = makeTempDir("stage6c-lsp-proto-");
  const serverScript = join(root, "fake-lsp.mjs");
  const targetFile = join(root, "app.ts");
  writeFileSync(targetFile, "export const x = 1;\n");
  writeFileSync(serverScript, `#!/usr/bin/env node
let buf = Buffer.alloc(0);
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, sep).toString("ascii"));
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { diagnosticProvider: { interFileDependencies: false }, codeActionProvider: true, referencesProvider: true } } });
    } else if (msg.method === "textDocument/diagnostic") {
      send({ jsonrpc: "2.0", id: msg.id, result: { kind: "full", items: [{ severity: 1, code: 2304, message: "Cannot find name 'foo'", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }] } });
    } else if (msg.method === "textDocument/codeAction") {
      send({ jsonrpc: "2.0", id: msg.id, result: [
        { title: "Add fallback declaration", kind: "quickfix", isPreferred: false },
        { title: "Import 'foo' from './foo'", kind: "quickfix", isPreferred: true },
      ] });
    } else if (msg.method === "textDocument/references") {
      send({ jsonrpc: "2.0", id: msg.id, result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 13 }, end: { line: 0, character: 14 } } }] });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`);
  chmodSync(serverScript, 0o755);

  const spec = {
    id: "fake-ts",
    name: "Fake TS",
    extensions: [".ts"],
    commands: [{ command: serverScript, args: [] }],
    rootMarkers: [],
    languageIdFor: () => "typescript",
  };
  const conn = new LspConnection(spec, root, root);
  try {
    // Cold peekWarmDiagnostics must return empty map immediately without spawning.
    resetLSPService();
    const coldMap = await peekWarmDiagnostics(root, [targetFile]);
    assert.equal(coldMap.size, 0);

    await conn.touchFile(targetFile, "export const x = 1;\n", { maxDiagnosticsWaitMs: 3_000 });
    const peeked = await conn.peekDiagnostics(targetFile, 150);
    assert.equal(peeked?.length, 1);
    assert.equal(peeked?.[0]?.code, 2304);

    const fix = await conn.queryCodeActions(targetFile, peeked[0].range, peeked, 250);
    assert.equal(fix, "Import 'foo' from './foo'");

    const refs = await conn.queryWarm("textDocument/references", targetFile, 0, 13, { timeoutMs: 1_000 });
    assert.ok(Array.isArray(refs) && refs.length === 1);
  } finally {
    await conn.shutdown().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stage 6C.2: BUILTIN_SERVERS covers 14 zero-install polyglot languages cleanly", () => {
  resetLSPService();
  assert.equal(BUILTIN_SERVERS.length, 14);
  const expectations = [
    ["main.ts", "typescript"],
    ["lib.rs", "rust"],
    ["app.py", "python"],
    ["cmd.go", "go"],
    ["engine.c", "clangd"],
    ["engine.h", "clangd"],
    ["engine.cpp", "clangd"],
    ["engine.hpp", "clangd"],
    ["engine.cc", "clangd"],
    ["engine.cxx", "clangd"],
    ["App.java", "java"],
    ["Main.kt", "kotlin"],
    ["build.gradle.kts", "kotlin"],
    ["server.rb", "ruby"],
    ["index.php", "php"],
    ["Package.swift", "swift"],
    ["build.zig", "zig"],
    ["init.lua", "lua"],
    ["app.ex", "elixir"],
    ["mix.exs", "elixir"],
    ["Program.cs", "csharp"],
  ];
  for (const [filename, expectedId] of expectations) {
    assert.equal(primaryServerId(`/repo/${filename}`), expectedId, `expected ${filename} -> ${expectedId}`);
  }
  assert.equal(primaryServerId("/repo/notes.txt"), undefined);
});

test("Stage 6C.3: conditional unchanged re-read guard via path#HASH and ifHash short-circuits in ~12 tokens and falls through on change", async () => {
  const root = makeTempDir("stage6c-ifhash-");
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    const file = join(root, "src", "foo.ts");
    const lines = Array.from({ length: 40 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
    const v1 = `${lines.join("\n")}\n`;
    writeFileSync(file, v1);
    const hash1 = computeTag(v1);

    const readTool = captureTool(registerReadTool);

    // 1. Inline path#HASH (lowercase to verify case-insensitive match).
    const r1 = await readTool.execute("r1", { path: `src/foo.ts#${hash1.toLowerCase()}` }, undefined, undefined, { cwd: root });
    assert.equal(r1.structuredContent.status, "success");
    assert.equal(r1.structuredContent.hash, hash1);
    assert.equal(r1.structuredContent.complete, true);
    assert.equal(
      r1.content[0].text,
      `[src/foo.ts#${hash1}] unchanged (40 lines) — matches current disk bytes.`,
    );
    assert.ok(referenceTokenCount(r1.content[0].text) <= 25, "unchanged guard reply must be ultra-compact");
    assert.equal(snapshots.head(file)?.tag, hash1, "snapshot authority must be refreshed");

    // 2. Normalized ifHash argument (without polluting READ_OUTPUT_SCHEMA).
    const r2 = await readTool.execute("r2", { path: "src/foo.ts", ifHash: hash1 }, undefined, undefined, { cwd: root });
    assert.equal(r2.structuredContent.status, "success");
    assert.equal(r2.structuredContent.hash, hash1);
    assert.match(r2.content[0].text, /unchanged \(40 lines\) — matches current disk bytes\./);

    // 3. Mutate file on disk -> old hash falls through and returns updated numbered source + new hash!
    const v2 = `${v1}export const line_41 = 41;\n`;
    writeFileSync(file, v2);
    const hash2 = computeTag(v2);
    const r3 = await readTool.execute("r3", { path: `src/foo.ts#${hash1}` }, undefined, undefined, { cwd: root });
    assert.equal(r3.structuredContent.status, "success");
    assert.equal(r3.structuredContent.hash, hash2);
    assert.match(r3.content[0].text, new RegExp(`^\\[src/foo\\.ts#${hash2}\\]`));
    assert.match(r3.content[0].text, /41:export const line_41 = 41;/);

    // 4. Markdown section selector (::heading#2) is NOT intercepted by #HASH guard.
    const mdFile = join(root, "guide.md");
    writeFileSync(mdFile, "# Guide\n\n## Intro\nHello section world.\n");
    const rMd = await readTool.execute("r4", { path: "guide.md::guide/intro#2" }, undefined, undefined, { cwd: root });
    assert.equal(rMd.structuredContent.status, "success");
    assert.match(rMd.content[0].text, /Hello section world\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stage 6C.4: write immediately invalidates corpus cache for nested files AND edit appends compact [impact: ...] hint", async () => {
  const root = makeTempDir("stage6c-impact-");
  try {
    // Initialize a real git repo with co-change history and dependents.
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });

    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "core.ts"), "export function computeFee(x: number) { return x * 2; }\n");
    writeFileSync(join(root, "src", "types.ts"), "export type FeeInput = { amount: number };\n");
    writeFileSync(join(root, "src", "controller.ts"), "import { computeFee } from './core.ts';\nexport const a = computeFee(1);\n");
    writeFileSync(join(root, "src", "reconciler.ts"), "import { computeFee } from './core.ts';\nexport const b = computeFee(2);\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

    // 2 commits co-changing core.ts and types.ts
    for (let i = 1; i <= 2; i++) {
      writeFileSync(join(root, "src", "core.ts"), `export function computeFee(x: number) { return x * ${i + 2}; }\n`);
      writeFileSync(join(root, "src", "types.ts"), `export type FeeInput = { amount: number; v: ${i} };\n`);
      execFileSync("git", ["add", "."], { cwd: root });
      execFileSync("git", ["commit", "-q", "-m", `cochange ${i}`], { cwd: root });
    }

    // Part A: Warm corpus cache, create nested file via write tool, verify 0ms invalidation!
    invalidateCorpusCache(root);
    const beforeCensus = await enumerateNavigationCorpus(root, "code", callPiNav, { allowDisabledCode: true, allowCorpusCache: true });
    assert.ok(!beforeCensus.files.includes("src/a/b/new.ts"));

    const writeTool = captureTool(registerWriteTool);
    const writeRes = await writeTool.execute(
      "w1",
      { path: "src/a/b/new.ts", content: "export const freshlyWritten = true;\n" },
      undefined,
      undefined,
      { cwd: root },
    );
    assert.equal(writeRes.isError, false);
    const afterCensus = await enumerateNavigationCorpus(root, "code", callPiNav, { allowDisabledCode: true, allowCorpusCache: true });
    assert.ok(afterCensus.files.includes("src/a/b/new.ts"), "write must invalidate corpus cache immediately for nested new files");

    // Part B: Post-edit impact hint reports dependents and git co-changes!
    const coreContent = "export function computeFee(x: number) { return x * 4; }\n";
    const corePath = join(root, "src", "core.ts");
    const directHint = await computePostEditImpactHint(root, corePath, "src/core.ts");
    assert.ok(directHint, "expected compact impact hint for edited code file");
    assert.match(directHint, /^\s+\[impact: /);
    assert.match(directHint, /cochanges:.*types\.ts/);

    const editRes = await applyPatch({
      cwd: root,
      patch: `[src/core.ts#${computeTag(coreContent)}]\nREPLACE 1:\n+export function computeFee(x: number) { return x * 5; }`,
      isLspWarm: () => false,
    });
    assert.match(editRes.text, /\[impact: [^\]]*cochanges:[^\]]*types\.ts/);
  } finally {
    invalidateCorpusCache(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stage 6C.5: legacy V2 QMD .sqlite lacking docs_meta auto-heals cleanly on open and searchDocsWithQmd", async () => {
  const root = makeTempDir("stage6c-legacy-sqlite-");
  try {
    const dbPath = join(root, "legacy-v2.sqlite");
    // Seed an old V2-style SQLite DB with legacy tables and NO docs_meta table.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE documents (id INTEGER PRIMARY KEY, path TEXT, content TEXT);
      CREATE TABLE content_vectors (hash TEXT PRIMARY KEY, embedding BLOB);
      INSERT INTO documents(path, content) VALUES ('README.md', 'old v2 doc');
    `);
    legacy.close();

    assert.equal(hasLegacyDocsSchema(dbPath), true, "must detect legacy V2 schema without docs_meta");

    // 1. Direct openDocsDatabase({ readonly: false }) auto-heals atomically!
    const db = openDocsDatabase(dbPath, { readonly: false });
    ensureDocsSchema(db);
    setDocsMeta(db, "format", "pi-docs-sections-v4");
    assert.equal(getDocsMeta(db, "format"), "pi-docs-sections-v4");
    db.close();
    assert.equal(hasLegacyDocsSchema(dbPath), false);

    // 2. End-to-end searchDocsWithQmd against a legacy V2 .sqlite with autoIndexIfMissing:true heals & searches!
    const docsDbPath = join(root, "docs-autoheal.sqlite");
    const legacy2 = new DatabaseSync(docsDbPath);
    legacy2.exec("CREATE TABLE documents (id INTEGER PRIMARY KEY, path TEXT); CREATE TABLE content_vectors (id INTEGER);");
    legacy2.close();

    writeFileSync(join(root, "README.md"), "# Order Engine\n\n## Matching Engine\nPrice level matching runs in O(1) time.\n");
    const res = await searchDocsWithQmd("price level matching", {
      root,
      projectRoot: root,
      indexPath: docsDbPath,
      repo: "local/stage6c-test",
      autoIndexIfMissing: true,
    });
    assert.ok(["ready", "lexical_ready"].includes(res.status), `expected ready/lexical_ready, got ${res.status}`);
    assert.ok(Array.isArray(res.results) && res.results.length > 0, "healed DB must return real search results");
    assert.equal(hasLegacyDocsSchema(docsDbPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stage 6C.6: ranked fit() caps native calls at <= 2 and deterministically truncates residual overflow to <= 4,000 tokens", async () => {
  const root = makeTempDir("stage6c-ranked-cap-");
  try {
    let searchCalls = 0;
    const origin = "grep-ranked-cap-origin";
    const bigLines = Array.from(
      { length: 220 },
      (_, i) => `${i + 1}: export function orderBookMatchingEnginePriceLevel_${i}(price: number) { return price + ${i} + "${"payload_".repeat(12)}"; }`,
    ).join("\n");

    const grepTool = captureTool(registerGrepTool, {
      callNative: async (request) => {
        if (request.operation === "pi_nav_search") {
          searchCalls++;
          if (request.args.renderRanked) {
            assert.equal(request.args.renderRanked, origin);
            assert.ok(request.args.rankedRenderAllowance < 4_000);
          }
          // Return slightly-over-budget multi-line ranked output even on refit #1.
          return {
            text: `Ranked matches for order book matching engine price level\n${bigLines}`,
            sourceRoot: root,
            rankedRenderCursor: origin,
            structured: {
              schemaVersion: 1,
              operation: "pi_nav_search",
              data: { mode: "ranked", kind: "fuzzy", query: "order book matching engine price level", scope: root, matches: [], sourceRows: [] },
              completeness: { complete: false, reason: "budget", returned: 220, total: 500 },
              diagnostics: [],
            },
          };
        }
        throw new Error(`Unexpected native op: ${request.operation}`);
      },
    });

    const result = await grepTool.execute(
      "cap-1",
      { pattern: "order book matching engine price level", output: "ranked" },
      undefined,
      undefined,
      { cwd: root },
    );
    assert.equal(searchCalls, 2, "ranked fit() must invoke native search at most 2 times (initial + 1 refit)");
    assert.notEqual(result.details.envelope.status, "error");
    const text = result.content[0].text;
    assert.match(text, /truncated to fit 4,000-token ranked ceiling/);
    assert.ok(referenceTokenCount(text) <= 4_000, `expected <= 4000 tokens, got ${referenceTokenCount(text)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
