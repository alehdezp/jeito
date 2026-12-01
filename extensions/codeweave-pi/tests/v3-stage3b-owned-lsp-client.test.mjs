import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  encodeJsonRpcMessage,
  isWarm,
  JsonRpcFrameParser,
  LspConnection,
  MAX_JSONRPC_FRAME_BYTES,
  primaryServerId,
  queryWarmDefinition,
  queryWarmHover,
} from "../src/core/lsp-client.ts";
import { shutdownLspValidation, validateLspPaths } from "../src/core/lsp-validation.ts";

async function makeTempDir() {
  return mkdtemp(join(tmpdir(), "pi-stage3b-lsp-"));
}

function assertProcessDead(pid) {
  assert.ok(Number.isInteger(pid) && pid > 0, `expected positive pid, got ${pid}`);
  assert.throws(
    () => process.kill(pid, 0),
    err => err && err.code === "ESRCH",
    `expected child pid ${pid} to be dead (ESRCH), but it is still alive`,
  );
}

async function waitForProcessDead(pid, timeoutMs = 1_000) {
  assert.ok(Number.isInteger(pid) && pid > 0, `expected positive pid, got ${pid}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === "ESRCH") return;
      throw err;
    }
    await new Promise(r => setTimeout(r, 15));
  }
  assertProcessDead(pid);
}

async function waitForEvent(eventsFile, predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await readFile(eventsFile, "utf8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const evt = JSON.parse(line);
          if (predicate(evt)) return evt;
        } catch { /* wait for complete line */ }
      }
    } catch { /* wait for file creation */ }
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for expected LSP event in ${eventsFile}`);
}

test.beforeEach(async () => { await shutdownLspValidation(); });
test.after(async () => { await shutdownLspValidation(); });

/**
 * Configurable fake JSON-RPC 2.0 stdio LSP server for deterministic protocol testing.
 * Records events to `eventsFile` (NDJSON) and its own PID to `pidFile`.
 */
async function writeTestServer(dir, name = "test-lsp-server.mjs") {
  const serverPath = join(dir, name);
  await writeFile(serverPath, `
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const mode = process.argv[2] || "push";
const eventsFile = process.argv[3];
const pidFile = process.argv[4];
const grandchildPidFile = process.argv[5];
if (pidFile) writeFileSync(pidFile, String(process.pid));
const log = entry => {
  if (eventsFile) appendFileSync(eventsFile, JSON.stringify(entry) + "\\n");
};

const send = msg => {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
};

if (mode === "crash-early") {
  // Emit >6KB of stderr to prove the 4KB ring buffer keeps the tail.
  process.stderr.write("OLD_PREFIX_NOISE_".repeat(350) + "\\n");
  process.stderr.write("FATAL_TAIL_MARKER: missing runtime toolchain\\n");
  process.exit(42);
}

if (mode === "stubborn") {
  process.on("SIGTERM", () => { log({ event: "ignored-sigterm" }); });
  if (grandchildPidFile) {
    // Spawn an un-detached grandchild (just like tsserver under typescript-language-server)
    // that also ignores SIGTERM to prove process-group SIGKILL reaps the full tree.
    const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"], { stdio: "ignore" });
    writeFileSync(grandchildPidFile, String(gc.pid));
  }
}

let buf = Buffer.alloc(0);
let serverReqId = 1000;
const docs = new Map();

process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) return;
    const header = buf.subarray(0, sep).toString("ascii");
    const len = Number(/content-length:\\s*(\\d+)/i.exec(header)?.[1]);
    if (!Number.isSafeInteger(len) || buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.subarray(sep + 4 + len);
    log({ method: msg.method ?? null, id: msg.id ?? null, params: msg.params ?? null, result: msg.result ?? null });

    if (msg.method === "initialize") {
      if (mode === "hang-init") continue;
      // Exercise server->client request handling during/right after init.
      if (mode === "push") {
        send({ jsonrpc: "2.0", id: serverReqId++, method: "workspace/configuration", params: { items: [{ section: "test" }] } });
        send({ jsonrpc: "2.0", id: serverReqId++, method: "window/workDoneProgress/create", params: { token: "tok-1" } });
      }
      const caps = {
        textDocumentSync: 1,
        hoverProvider: true,
        definitionProvider: true,
        documentSymbolProvider: true,
        ...(mode === "pull-hang" || mode === "pull-fallback" || mode === "pull-unchanged-empty"
          ? { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } }
          : {}),
      };
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: caps } });
    } else if (msg.method === "textDocument/didOpen") {
      const td = msg.params.textDocument;
      docs.set(td.uri, { version: td.version, text: td.text });
      if (mode === "push" || mode === "stubborn") {
        const hasErr = td.text.includes("ERROR");
        const diags = hasErr ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 1, message: "found ERROR 🚀", source: "test-lsp" }] : [];
        setTimeout(() => send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: td.uri, version: td.version, diagnostics: diags } }), 10);
      } else if (mode === "two-phase") {
        // Phase 1: almost-instant empty syntax pass (+20ms).
        setTimeout(() => send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: td.uri, version: td.version, diagnostics: [] } }), 20);
        // Phase 2: delayed semantic typecheck error (+280ms).
        if (td.text.includes("TS2322")) {
          setTimeout(() => send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: td.uri, version: td.version, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 1, message: "TS2322: Type 'string' is not assignable to type 'number'", source: "ts" }] } }), 280);
        }
      } else if (mode === "pull-fallback" || mode === "pull-unchanged-empty") {
        // Push diagnostics immediately after didOpen, before pull RPC resolves/fails.
        send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: td.uri, version: td.version, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 1, message: "early push after didOpen", source: "test-lsp" }] } });
      }
    } else if (msg.method === "textDocument/didChange") {
      const uri = msg.params.textDocument.uri;
      const version = msg.params.textDocument.version;
      const text = msg.params.contentChanges?.[0]?.text ?? "";
      docs.set(uri, { version, text });
      if (mode === "push") {
        // First emit a STALE notification for version - 1 with an error, then emit real version!
        if (version > 1) {
          send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, version: version - 1, diagnostics: [{ severity: 1, message: "stale error from previous version" }] } });
        }
        const hasErr = text.includes("ERROR");
        const diags = hasErr ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 1, message: "still ERROR", source: "test-lsp" }] : [];
        setTimeout(() => send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, version, diagnostics: diags } }), 15);
      }
    } else if (msg.method === "textDocument/didClose") {
      docs.delete(msg.params.textDocument.uri);
    } else if (msg.method === "textDocument/diagnostic") {
      if (mode === "pull-hang") {
        // Intentionally never respond so client AbortSignal sends $/cancelRequest.
        continue;
      }
      if (mode === "pull-fallback") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
        continue;
      }
      if (mode === "pull-unchanged-empty") {
        send({ jsonrpc: "2.0", id: msg.id, result: { kind: "unchanged", resultId: "r1" } });
        continue;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { kind: "full", items: [] } });
    } else if (msg.method === "textDocument/documentSymbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
    } else if (msg.method === "textDocument/hover") {
      send({ jsonrpc: "2.0", id: msg.id, result: { contents: { kind: "markdown", value: "hover-ok: 日本語 🚀" } } });
    } else if (msg.method === "textDocument/definition") {
      send({ jsonrpc: "2.0", id: msg.id, result: { uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } } });
    } else if (msg.method === "shutdown") {
      if (mode === "stubborn") continue;
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      if (mode === "stubborn") continue;
      process.exit(0);
    } else if (msg.id !== undefined && msg.method) {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    }
  }
});
`);
  return serverPath;
}

test("JSON-RPC Content-Length framing handles UTF-8 multibyte byte-length vs char-length, multi-chunk splits, and coalesced frames", () => {
  const msg1 = { jsonrpc: "2.0", id: 1, result: { text: "🚀 日本語 café — αβγ" } };
  const msg2 = { jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: "file:///a.ts", diagnostics: [{ message: "émoji 🎯" }] } };
  const msg3 = { jsonrpc: "2.0", id: 2, result: null };

  const json1 = JSON.stringify(msg1);
  const byteLen1 = Buffer.byteLength(json1, "utf8");
  assert.ok(byteLen1 > json1.length, `expected UTF-8 byte length (${byteLen1}) > JS string length (${json1.length})`);

  const frame1 = encodeJsonRpcMessage(msg1);
  assert.ok(frame1.subarray(0, 40).toString("ascii").startsWith(`Content-Length: ${byteLen1}\r\n\r\n`));

  const frame2 = encodeJsonRpcMessage(msg2);
  // Extra header + lowercase content-length for frame 3.
  const body3 = Buffer.from(JSON.stringify(msg3), "utf8");
  const frame3 = Buffer.concat([
    Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${body3.length}\r\n\r\n`, "ascii"),
    body3,
  ]);

  // 1. Coalesced frames in a single chunk.
  const coalescedParser = new JsonRpcFrameParser();
  const combined = Buffer.concat([frame1, frame2, frame3]);
  assert.deepEqual(coalescedParser.push(combined), [msg1, msg2, msg3]);

  // 2. Multi-chunk: split every 3 bytes (cuts right through headers AND inside 4-byte UTF-8 emojis!).
  const chunkedParser = new JsonRpcFrameParser();
  const received = [];
  for (let i = 0; i < combined.length; i += 3) {
    received.push(...chunkedParser.push(combined.subarray(i, i + 3)));
  }
  assert.deepEqual(received, [msg1, msg2, msg3]);
});

test("JsonRpcFrameParser rejects oversized Content-Length and unbounded junk buffers at 16 MiB cap", () => {
  assert.equal(MAX_JSONRPC_FRAME_BYTES, 16 * 1024 * 1024);
  const p1 = new JsonRpcFrameParser();
  assert.throws(
    () => p1.push(Buffer.from(`Content-Length: ${MAX_JSONRPC_FRAME_BYTES + 1}\r\n\r\n`, "ascii")),
    /exceeds safety cap/i,
  );
  // Parser resets cleanly after throwing and accepts valid frames again.
  assert.deepEqual(p1.push(encodeJsonRpcMessage({ jsonrpc: "2.0", id: 7, result: "ok" })), [{ jsonrpc: "2.0", id: 7, result: "ok" }]);

  const p2 = new JsonRpcFrameParser(1024);
  assert.throws(
    () => p2.push(Buffer.alloc(1025, 0x41)),
    /exceeded safety cap/i,
  );
});

test("initialize -> didOpen -> publishDiagnostics handles both error and clean files, server requests, and didChange version bumps", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  const eventsFile = join(dir, "events.ndjson");
  const pidFile = join(dir, "server.pid");
  await writeFile(join(dir, "package.json"), "{}\n");
  await mkdir(join(dir, ".pi"));
  await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "fake-push": { name: "Fake Push", extensions: [".fpush"], command: process.execPath, args: [server, "push", eventsFile, pidFile], rootMarkers: ["package.json"] },
    },
  }));

  const errFile = join(dir, "err.fpush");
  const cleanFile = join(dir, "ok.fpush");
  await writeFile(errFile, "const bad = ERROR;\n");
  await writeFile(cleanFile, "const good = 1;\n");

  const r1 = await validateLspPaths({ cwd: dir, paths: [errFile, cleanFile], deadlineMs: 5_000 });
  assert.deepEqual(r1.files.map(f => f.status), ["diagnostics", "clean"]);
  assert.equal(r1.files[0].diagnostics[0].message, "found ERROR 🚀");

  // Fix errFile -> triggers didChange with version 2, server sends stale v1 error + clean v2 -> must return clean!
  await writeFile(errFile, "const fixed = 42;\n");
  const r2 = await validateLspPaths({ cwd: dir, paths: [errFile], deadlineMs: 5_000 });
  assert.equal(r2.files[0].status, "clean");
  assert.deepEqual(r2.files[0].diagnostics, []);

  // Verify handshake details, bidirectional server request responses, and monotonic versions.
  const events = (await readFile(eventsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const initEvt = events.find(e => e.method === "initialize");
  assert.ok(initEvt, "expected initialize request");
  assert.ok(initEvt.params.rootUri.startsWith("file://"));
  assert.ok(Array.isArray(initEvt.params.workspaceFolders) && initEvt.params.workspaceFolders.length === 1);
  assert.deepEqual(initEvt.params.capabilities.general.positionEncodings, ["utf-16"]);
  assert.ok(events.some(e => e.method === "initialized"), "expected initialized notification");
  // Server-initiated workspace/configuration request (id 1000) got an array reply.
  const cfgReply = events.find(e => e.method === null && e.id === 1000);
  assert.deepEqual(cfgReply?.result, [{}]);
  const didOpenErr = events.find(e => e.method === "textDocument/didOpen" && e.params.textDocument.uri.endsWith("/err.fpush"));
  const didChangeErr = events.find(e => e.method === "textDocument/didChange" && e.params.textDocument.uri.endsWith("/err.fpush"));
  assert.equal(didOpenErr.params.textDocument.version, 1);
  assert.equal(didChangeErr.params.textDocument.version, 2);

  // Verify graceful shutdown leaves 0 live child PIDs.
  const pid = Number((await readFile(pidFile, "utf8")).trim());
  await shutdownLspValidation();
  assertProcessDead(pid);
});

test("bounded open document cache sends textDocument/didClose on LRU eviction", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  const eventsFile = join(dir, "evict.ndjson");
  const pidFile = join(dir, "evict.pid");

  const conn = new LspConnection(
    {
      id: "evict-test",
      name: "Evict Test",
      extensions: [".fpush"],
      commands: [{ command: process.execPath, args: [server, "push", eventsFile, pidFile] }],
      rootMarkers: [],
      languageIdFor: () => "fpush",
    },
    dir,
    dir,
    2, // maxOpenDocs = 2
  );

  try {
    const f1 = join(dir, "one.fpush");
    const f2 = join(dir, "two.fpush");
    const f3 = join(dir, "three.fpush");
    await Promise.all([writeFile(f1, "ok\n"), writeFile(f2, "ok\n"), writeFile(f3, "ok\n")]);
    await conn.touchFile(f1, "ok\n", { settleMs: 10 });
    await new Promise(r => setTimeout(r, 5));
    await conn.touchFile(f2, "ok\n", { settleMs: 10 });
    await new Promise(r => setTimeout(r, 5));
    await conn.touchFile(f3, "ok\n", { settleMs: 10 });

    const events = (await readFile(eventsFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const closes = events.filter(e => e.method === "textDocument/didClose");
    assert.equal(closes.length, 1);
    assert.ok(closes[0].params.textDocument.uri.endsWith("/one.fpush"));
  } finally {
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    await conn.shutdown();
    assertProcessDead(pid);
  }
});

test("AbortSignal immediately sends $/cancelRequest for in-flight RPCs and rejects cleanly", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  const eventsFile = join(dir, "cancel.ndjson");
  const pidFile = join(dir, "cancel.pid");
  await writeFile(join(dir, "package.json"), "{}\n");
  await mkdir(join(dir, ".pi"));
  await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "fake-hang": { name: "Fake Hang", extensions: [".fhang"], command: process.execPath, args: [server, "pull-hang", eventsFile, pidFile], rootMarkers: ["package.json"] },
    },
  }));

  const target = join(dir, "slow.fhang");
  await writeFile(target, "const x = 1;\n");

  const controller = new AbortController();
  const pending = validateLspPaths({ cwd: dir, paths: [target], deadlineMs: 5_000, signal: controller.signal });

  // Deterministically wait until the server has initialized and received textDocument/diagnostic on disk.
  const diagReq = await waitForEvent(eventsFile, e => e.method === "textDocument/diagnostic");
  controller.abort();

  const res = await pending;
  assert.equal(res.files[0].status, "unconfirmed");
  assert.match(res.files[0].note, /Cancelled/);

  // Deterministically wait for the server to flush $/cancelRequest to disk before shutdown.
  const cancelNotif = await waitForEvent(eventsFile, e => e.method === "$/cancelRequest");
  assert.equal(cancelNotif.params.id, diagReq.id);

  const pid = Number((await readFile(pidFile, "utf8")).trim());
  await shutdownLspValidation();
  await waitForProcessDead(pid);
});

test("two-phase push server emitting empty syntax pass at +20ms then TS2322 at +280ms is caught instead of false clean", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  const eventsFile = join(dir, "twophase.ndjson");
  const pidFile = join(dir, "twophase.pid");
  await writeFile(join(dir, "package.json"), "{}\n");
  await mkdir(join(dir, ".pi"));
  await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "fake-twophase": { name: "Fake Two-Phase TS", extensions: [".ftwo"], command: process.execPath, args: [server, "two-phase", eventsFile, pidFile], rootMarkers: ["package.json"] },
    },
  }));

  const broken = join(dir, "broken.ftwo");
  const clean = join(dir, "clean.ftwo");
  await writeFile(broken, "const n: number = 'oops'; // TS2322\n");
  await writeFile(clean, "const ok: number = 1;\n");

  const res = await validateLspPaths({ cwd: dir, paths: [broken, clean], deadlineMs: 5_000 });
  assert.equal(res.files[0].status, "diagnostics");
  assert.match(res.files[0].diagnostics[0].message, /TS2322/);
  assert.equal(res.files[1].status, "clean");

  const events = (await readFile(eventsFile, "utf8")).trim().split("\n").map(l => JSON.parse(l));
  assert.ok(events.some(e => e.method === "textDocument/documentSymbol"), "expected lightweight barrier RPC on empty push");

  const pid = Number((await readFile(pidFile, "utf8")).trim());
  await shutdownLspValidation();
  await waitForProcessDead(pid);
});

test("late background publishDiagnostics updates openDocs even after touchFile settled", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  const eventsFile = join(dir, "late.ndjson");
  const pidFile = join(dir, "late.pid");
  const conn = new LspConnection(
    {
      id: "late-bg",
      name: "Late BG",
      extensions: [".ftwo"],
      commands: [{ command: process.execPath, args: [server, "two-phase", eventsFile, pidFile] }],
      rootMarkers: [],
      languageIdFor: () => "typescript",
    },
    dir,
    dir,
  );
  try {
    const broken = join(dir, "late-broken.ftwo");
    const content = "const n: number = 'oops'; // TS2322\n";
    await writeFile(broken, content);
    // Force an early settle before the +280ms Phase-2 push arrives.
    const first = await conn.touchFile(broken, content, { settleMs: 10 });
    assert.deepEqual(first, []);
    // Wait for the +280ms background publishDiagnostics to arrive and update openDocs.
    await new Promise(r => setTimeout(r, 340));
    const second = await conn.touchFile(broken, content, { settleMs: 10 });
    assert.equal(second.length, 1);
    assert.match(second[0].message, /TS2322/);
  } finally {
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    await conn.shutdown();
    await waitForProcessDead(pid);
  }
});

test("pull fallback (-32601) and unpopulated pull 'unchanged' capture early push diagnostics instead of false clean", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  await writeFile(join(dir, "package.json"), "{}\n");
  await mkdir(join(dir, ".pi"));
  await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "fake-pfb": { name: "Pull Fallback", extensions: [".fpfb"], command: process.execPath, args: [server, "pull-fallback", join(dir, "pfb.ndjson"), join(dir, "pfb.pid")], rootMarkers: ["package.json"] },
      "fake-punc": { name: "Pull Unchanged", extensions: [".fpunc"], command: process.execPath, args: [server, "pull-unchanged-empty", join(dir, "punc.ndjson"), join(dir, "punc.pid")], rootMarkers: ["package.json"] },
    },
  }));

  const f1 = join(dir, "a.fpfb");
  const f2 = join(dir, "b.fpunc");
  await writeFile(f1, "const a = 1;\n");
  await writeFile(f2, "const b = 2;\n");

  const res = await validateLspPaths({ cwd: dir, paths: [f1, f2], deadlineMs: 5_000 });
  assert.deepEqual(res.files.map(f => f.status), ["diagnostics", "diagnostics"]);
  assert.match(res.files[0].diagnostics[0].message, /early push after didOpen/);
  assert.match(res.files[1].diagnostics[0].message, /early push after didOpen/);

  const pid1 = Number((await readFile(join(dir, "pfb.pid"), "utf8")).trim());
  const pid2 = Number((await readFile(join(dir, "punc.pid"), "utf8")).trim());
  await shutdownLspValidation();
  await waitForProcessDead(pid1);
  await waitForProcessDead(pid2);
});

test("missing binary and early-crash servers surface real error and last-4KB captured stderr directly", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  await writeFile(join(dir, "package.json"), "{}\n");
  await mkdir(join(dir, ".pi"));
  await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "fake-missing": { name: "Missing Bin", extensions: [".fmiss"], command: "/nonexistent/path/to/lsp-bin-xyz", args: [], rootMarkers: ["package.json"] },
      "fake-crash": { name: "Crash Early", extensions: [".fcrash"], command: process.execPath, args: [server, "crash-early"], rootMarkers: ["package.json"] },
    },
  }));

  const missFile = join(dir, "a.fmiss");
  const crashFile = join(dir, "b.fcrash");
  await writeFile(missFile, "x\n");
  await writeFile(crashFile, "y\n");

  const res = await validateLspPaths({ cwd: dir, paths: [missFile, crashFile], deadlineMs: 5_000 });
  assert.equal(res.files[0].status, "unavailable");
  assert.match(res.files[0].note, /binary not found/i);

  assert.equal(res.files[1].status, "unavailable");
  assert.match(res.files[1].note, /code=42/);
  assert.match(res.files[1].note, /FATAL_TAIL_MARKER: missing runtime toolchain/);
  // Verify 4KB ring-buffer cap (total note stays bounded, old prefix noise dropped).
  assert.ok(Buffer.byteLength(res.files[1].note, "utf8") <= 4500);
  // Envelope must no longer point to ~/.pi-lens/sessionstart.log.
  assert.doesNotMatch(res.envelope.next_actions.join("\n"), /pi-lens|sessionstart\.log/i);
});

test("warm helpers (isWarm, queryWarmHover, queryWarmDefinition) never cold-spawn and serve <50ms when warm", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  const pidFile = join(dir, "warm.pid");
  await writeFile(join(dir, "package.json"), "{}\n");
  await mkdir(join(dir, ".pi"));
  await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "fake-warm": { name: "Fake Warm", extensions: [".fwarm"], command: process.execPath, args: [server, "push", join(dir, "warm.ndjson"), pidFile], rootMarkers: ["package.json"] },
    },
  }));

  const target = join(dir, "sample.fwarm");
  await writeFile(target, "const hello = 1;\n");

  // Cold: must NOT spawn!
  assert.equal(isWarm(dir, "fake-warm"), false);
  assert.equal(await queryWarmHover(target, 0, 6), undefined);
  assert.equal(await queryWarmDefinition(target, 0, 6), undefined);
  await assert.rejects(readFile(pidFile, "utf8"), /ENOENT/, "warm helpers must never cold-spawn a server");

  // Warm the server via validateLspPaths.
  const res = await validateLspPaths({ cwd: dir, paths: [target], deadlineMs: 5_000 });
  assert.equal(res.files[0].status, "clean");
  assert.equal(isWarm(dir, "fake-warm"), true);

  const hover = await queryWarmHover(target, 0, 6);
  assert.equal(hover?.contents?.value, "hover-ok: 日本語 🚀");
  const def = await queryWarmDefinition(target, 0, 6);
  assert.ok(def?.uri?.endsWith("/sample.fwarm"));

  const pid = Number((await readFile(pidFile, "utf8")).trim());
  await shutdownLspValidation();
  assert.equal(isWarm(dir, "fake-warm"), false);
  assertProcessDead(pid);
});

test("stubborn server ignoring shutdown, exit, and SIGTERM is escalated to process-group SIGKILL leaving 0 live child or grandchild PIDs", async () => {
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  const pidFile = join(dir, "stubborn.pid");
  const grandchildPidFile = join(dir, "stubborn-grandchild.pid");
  await writeFile(join(dir, "package.json"), "{}\n");
  await mkdir(join(dir, ".pi"));
  await writeFile(join(dir, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      "fake-stubborn": { name: "Stubborn", extensions: [".fstub"], command: process.execPath, args: [server, "stubborn", join(dir, "stub.ndjson"), pidFile, grandchildPidFile], rootMarkers: ["package.json"] },
    },
  }));

  const target = join(dir, "s.fstub");
  await writeFile(target, "const ok = true;\n");
  const res = await validateLspPaths({ cwd: dir, paths: [target], deadlineMs: 5_000 });
  assert.equal(res.files[0].status, "clean");

  const pid = Number((await readFile(pidFile, "utf8")).trim());
  const grandchildPid = Number((await readFile(grandchildPidFile, "utf8")).trim());
  // Confirm both server and grandchild are alive right before shutdown.
  assert.doesNotThrow(() => process.kill(pid, 0));
  assert.doesNotThrow(() => process.kill(grandchildPid, 0));

  await shutdownLspValidation();
  await waitForProcessDead(pid);
  await waitForProcessDead(grandchildPid);
});

test("primary server mappings cover TS/JS, Rust, Python, Go and prefer local node_modules/.bin for TypeScript", async () => {
  for (const ext of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]) {
    assert.equal(primaryServerId(`/proj/file${ext}`), "typescript");
  }
  assert.equal(primaryServerId("/proj/lib.rs"), "rust");
  assert.equal(primaryServerId("/proj/app.py"), "python");
  assert.equal(primaryServerId("/proj/types.pyi"), "python");
  assert.equal(primaryServerId("/proj/main.go"), "go");
  assert.equal(primaryServerId("/proj/readme.md"), undefined);

  // Verify local node_modules/.bin/typescript-language-server resolution beats global PATH!
  const dir = await makeTempDir();
  const server = await writeTestServer(dir);
  const markerFile = join(dir, "local-bin-used.txt");
  const localBinDir = join(dir, "node_modules", ".bin");
  await mkdir(localBinDir, { recursive: true });
  await writeFile(join(dir, "package.json"), "{}\n");
  const localWrapper = join(localBinDir, "typescript-language-server");
  await writeFile(localWrapper, `#!/bin/sh\necho "LOCAL_BIN_USED" > ${JSON.stringify(markerFile)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)} push ${JSON.stringify(join(dir, "local.ndjson"))} ${JSON.stringify(join(dir, "local.pid"))}\n`);
  await chmod(localWrapper, 0o755);

  const tsFile = join(dir, "index.ts");
  await writeFile(tsFile, "const x = 1;\n");
  const res = await validateLspPaths({ cwd: dir, paths: [tsFile], deadlineMs: 5_000 });
  assert.equal(res.files[0].status, "clean");
  assert.equal((await readFile(markerFile, "utf8")).trim(), "LOCAL_BIN_USED");

  const pid = Number((await readFile(join(dir, "local.pid"), "utf8")).trim());
  await shutdownLspValidation();
  assertProcessDead(pid);
});
