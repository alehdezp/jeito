import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

import { analysisSemanticModelDirectory, callPiNav } from "../src/core/pi-nav-native.ts";
import { enumerateNavigationCorpus, invalidateCorpusCache } from "../src/core/navigation-corpus-policy.ts";
import { LspConnection } from "../src/core/lsp-client.ts";
import { registerGrepTool } from "../src/tools/grep.ts";

function makeTempProject(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  mkdirSync(join(dir, ".git"));
  return dir;
}

function captureGrepTool() {
  let tool;
  registerGrepTool({ registerTool(def) { tool = def; } });
  return tool;
}

test("oversized MatchGroup (>64 KiB) splits cleanly into bounded chunks without crashing grep", async () => {
  const root = makeTempProject("stage6a-oversized-group-");
  try {
    // Build a single Rust impl OrderBook block with 25 matches and long lines (>80 KiB in one group).
    const lines = [
      "pub struct OrderBook { pub bids: Vec<u64>, pub asks: Vec<u64> }",
      "impl OrderBook {",
    ];
    for (let i = 0; i < 25; i++) {
      const pad = "v".repeat(3200);
      lines.push(`    pub fn update_order_book_${i}(book: &mut OrderBook) -> &'static str { let _ = book; "${pad}" }`);
    }
    lines.push("}");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "book.rs"), `${lines.join("\n")}\n`);

    const grep = captureGrepTool();
    const res = await grep.execute(
      "stage6a-group",
      { pattern: "OrderBook", output: "matches" },
      undefined,
      undefined,
      { cwd: root },
    );
    const text = res?.content?.[0]?.text ?? "";
    assert.ok(!res.isError, `expected success, got error: ${text}`);
    assert.doesNotMatch(text, /response safety limit/i);
    assert.match(text, /book\.rs/);
    assert.ok((res.structuredContent?.matches?.length ?? 0) > 0 || text.includes("OrderBook"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ranked search stays cleanly under native structured output bounds on high-density matches", async () => {
  const root = makeTempProject("stage6a-ranked-bounds-");
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    for (let f = 0; f < 30; f++) {
      const body = [];
      for (let fn = 0; fn < 6; fn++) {
        body.push(
          `export function orderBookMatchingEnginePriceLevel_${f}_${fn}(price: number, level: number): number {`,
          `  const note = "order book matching engine price level ${"data_".repeat(40)}";`,
          `  return price + level + note.length;`,
          `}`,
        );
      }
      writeFileSync(join(root, "src", `engine_${f}.ts`), `${body.join("\n")}\n`);
    }

    const grep = captureGrepTool();
    const res = await grep.execute(
      "stage6a-ranked",
      { pattern: "order book matching engine price level", output: "ranked" },
      undefined,
      undefined,
      { cwd: root },
    );
    const text = res?.content?.[0]?.text ?? "";
    assert.ok(!res.isError, `expected success, got error: ${text}`);
    assert.doesNotMatch(text, /response_too_large|payload withheld/i);
    assert.match(text, /orderBookMatchingEnginePriceLevel/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function findLocalSemanticModelDir() {
  const direct = analysisSemanticModelDirectory();
  if (existsSync(join(direct, "model.safetensors"))) return realpathSync(direct);
  const releasesRoot = join(homedir(), ".local", "share", "jeito", "codeweave-pi", "releases");
  if (existsSync(releasesRoot)) {
    for (const entry of readdirSync(releasesRoot)) {
      const candidate = join(releasesRoot, entry, "jeito-codeweave-pi", "native", "analysis", "runtime", "semantic-model");
      if (existsSync(join(candidate, "model.safetensors"))) return realpathSync(candidate);
    }
  }
  return undefined;
}

test("StaticModel supports batch=64, rejects >128, and caches Arc<StaticModel> for fast warm encode", async (t) => {
  const modelDir = findLocalSemanticModelDir();
  if (!modelDir) {
    t.skip("local semantic model not provisioned on this machine");
    return;
  }
  const root = makeTempProject("stage6a-semantic-");
  try {
    const batch64 = Array.from({ length: 64 }, (_, i) => `order book matching engine price level entry ${i}`);
    const coldStart = performance.now();
    const cold = await callPiNav({
      root,
      operation: "pi_nav_semantic_encode",
      args: { modelDirectory: modelDir, texts: batch64 },
      timeoutMs: 15_000,
    });
    const coldMs = performance.now() - coldStart;
    const vectors = cold.structured.data.vectors;
    assert.equal(Array.isArray(vectors), true);
    assert.equal(vectors.length, 64);
    assert.equal(vectors[0].length, 256);

    // Warm single-query encode should reuse cached Arc<StaticModel> (< 100ms, typically < 5ms).
    const warmStart = performance.now();
    const warm = await callPiNav({
      root,
      operation: "pi_nav_semantic_encode",
      args: { modelDirectory: modelDir, texts: ["order book matching engine"] },
      timeoutMs: 5_000,
    });
    const warmMs = performance.now() - warmStart;
    assert.equal(warm.structured.data.vectors.length, 1);
    assert.ok(warmMs < 100, `expected warm cached encode < 100ms, got ${warmMs.toFixed(1)}ms (cold=${coldMs.toFixed(1)}ms)`);

    // 129 inputs must still be rejected cleanly with the updated 1-128 bound.
    const tooMany = Array.from({ length: 129 }, (_, i) => `item ${i}`);
    await assert.rejects(
      callPiNav({
        root,
        operation: "pi_nav_semantic_encode",
        args: { modelDirectory: modelDir, texts: tooMany },
        timeoutMs: 5_000,
      }),
      /1-128/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("corpus cache accelerates repeated census calls and invalidates with 0ms staleness on policy edits", async () => {
  const root = makeTempProject("stage6a-corpus-cache-");
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "public.ts"), "export const ok = 1;\n");
    writeFileSync(join(root, "src", "secret.ts"), "export const secret = 2;\n");

    let nativeCalls = 0;
    const countingCaller = async (req) => {
      if (req.operation === "pi_nav_files") nativeCalls++;
      return callPiNav(req);
    };

    const first = await enumerateNavigationCorpus(root, "code", countingCaller, { allowDisabledCode: true, allowCorpusCache: true });
    assert.ok(first.files.includes("src/public.ts"));
    assert.ok(first.files.includes("src/secret.ts"));
    assert.equal(nativeCalls, 1);

    // Immediate second call with unchanged policy & directory must hit cache (0 extra native walks).
    const second = await enumerateNavigationCorpus(root, "code", countingCaller, { allowDisabledCode: true, allowCorpusCache: true });
    assert.deepEqual(second.files, first.files);
    assert.equal(nativeCalls, 1);

    // Mutating .pi-navigation.json immediately revokes src/secret.ts with 0ms staleness.
    writeFileSync(join(root, ".pi-navigation.json"), JSON.stringify({ scope: { exclude: ["src/secret.ts"] } }));
    const revoked = await enumerateNavigationCorpus(root, "code", countingCaller, { allowDisabledCode: true, allowCorpusCache: true });
    assert.ok(revoked.files.includes("src/public.ts"));
    assert.ok(!revoked.files.includes("src/secret.ts"), "policy change must take effect immediately");
    assert.equal(nativeCalls, 2);

    // Explicit invalidateCorpusCache forces a fresh native walk on next lookup.
    invalidateCorpusCache(root);
    await enumerateNavigationCorpus(root, "code", countingCaller, { allowDisabledCode: true, allowCorpusCache: true });
    assert.equal(nativeCalls, 3);
  } finally {
    invalidateCorpusCache(root);
    rmSync(root, { recursive: true, force: true });
  }
});

test("clean-to-clean LSP edit with zero publishDiagnostics confirms <2s via documentSymbol barrier while broken edits still report TS2345", async () => {
  const root = makeTempProject("stage6a-lsp-barrier-");
  const serverPath = join(root, "fake-clean-tsserver.mjs");
  const eventsPath = join(root, "events.ndjson");

  // Fake push-only LSP mirroring typescript-language-server behavior:
  // - Advertises documentSymbolProvider: true
  // - On clean didOpen / didChange: emits ZERO publishDiagnostics (clean stayed clean!)
  // - On broken didChange containing "TS2345": emits publishDiagnostics after 120ms
  // - Responds to textDocument/documentSymbol in 20ms
  writeFileSync(
    serverPath,
    `import { appendFileSync } from "node:fs";
const eventsFile = process.argv[2];
const mode = process.argv[3] || "clean-silent";
let buf = Buffer.alloc(0);
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write(Buffer.concat([Buffer.from(\`Content-Length: \${body.length}\\r\\n\\r\\n\`, "ascii"), body]));
}
function log(ev) { appendFileSync(eventsFile, JSON.stringify(ev) + "\\n"); }
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) break;
    const header = buf.subarray(0, sep).toString("ascii");
    const m = header.match(/Content-Length:\\s*(\\d+)/i);
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    if (msg.method) log({ method: msg.method });
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: mode === "clean-silent" } } });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    } else if (msg.method === "textDocument/documentSymbol") {
      if (mode === "clean-silent") {
        setTimeout(() => send({ jsonrpc: "2.0", id: msg.id, result: [] }), 20);
      } else {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } });
      }
    } else if (msg.method === "textDocument/didOpen" || msg.method === "textDocument/didChange") {
      const uri = msg.params.textDocument.uri;
      const version = msg.params.textDocument.version;
      const text = msg.params.textDocument.text ?? msg.params.contentChanges?.[0]?.text ?? "";
      if (text.includes("TS2345")) {
        setTimeout(() => send({
          jsonrpc: "2.0",
          method: "textDocument/publishDiagnostics",
          params: {
            uri,
            version,
            diagnostics: [{ severity: 1, code: 2345, source: "ts", message: "Argument of type 'string' is not assignable to parameter of type 'number' (TS2345).", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } } }],
          },
        }), 120);
      }
      // Deliberately emit ZERO publishDiagnostics for clean content!
    }
  }
});
`,
  );

  const file = join(root, "sample.fts");
  writeFileSync(file, "export const a: number = 1;\n");

  const conn = new LspConnection(
    {
      id: "fake-clean-ts",
      name: "Fake Clean TS",
      extensions: [".fts"],
      commands: [{ command: process.execPath, args: [serverPath, eventsPath, "clean-silent"] }],
      rootMarkers: [],
      languageIdFor: () => "typescript",
    },
    root,
    root,
  );

  try {
    // 1. Cold open of clean file with 0 publishDiagnostics confirms cleanly < 2s.
    const t0 = performance.now();
    const openDiags = await conn.touchFile(file, "export const a: number = 1;\n", { maxDiagnosticsWaitMs: 10_000 });
    const openMs = performance.now() - t0;
    assert.equal(openDiags.inconclusive, undefined, "clean didOpen must be confirmed, not inconclusive");
    assert.deepEqual([...openDiags], []);
    assert.ok(openMs < 2_000, `clean didOpen took ${openMs.toFixed(1)}ms, expected < 2000ms`);

    // 2. Warm clean -> clean edit with 0 publishDiagnostics confirms cleanly < 1.5s (not 30s timeout!).
    const t1 = performance.now();
    const cleanEditDiags = await conn.touchFile(file, "export const a: number = 2;\n", { maxDiagnosticsWaitMs: 10_000 });
    const editMs = performance.now() - t1;
    assert.equal(cleanEditDiags.inconclusive, undefined, "warm clean edit must be confirmed, not inconclusive");
    assert.deepEqual([...cleanEditDiags], []);
    assert.ok(editMs < 1_500, `warm clean edit took ${editMs.toFixed(1)}ms, expected < 1500ms`);

    // 3. Broken edit emitting TS2345 at +120ms is still caught reliably!
    const brokenDiags = await conn.touchFile(file, "const bad: number = 'oops'; // TS2345\n", { maxDiagnosticsWaitMs: 10_000 });
    assert.equal(brokenDiags.length, 1);
    assert.match(brokenDiags[0].message, /TS2345/);

    // 4. Server without documentSymbolProvider that never publishes diagnostics must stay inconclusive.
    const silentConn = new LspConnection(
      {
        id: "fake-truly-silent",
        name: "Fake Truly Silent",
        extensions: [".fts"],
        commands: [{ command: process.execPath, args: [serverPath, eventsPath, "truly-silent"] }],
        rootMarkers: [],
        languageIdFor: () => "typescript",
      },
      root,
      root,
    );
    try {
      const silentDiags = await silentConn.touchFile(file, "export const a: number = 3;\n", { maxDiagnosticsWaitMs: 300 });
      assert.equal(silentDiags.inconclusive, true, "unsupported silent server must remain inconclusive on deadline");
    } finally {
      await silentConn.shutdown();
    }
  } finally {
    await conn.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
